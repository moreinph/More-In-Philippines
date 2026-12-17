import { MlsChatSocket } from "./mlsChatSocket";
import type { ChatSocketHandlers, ChatMessage } from "./chatSocket";
import { idCompare } from "./chatMessageOrder";
import {
  getRoomChatHistory,
  appendRoomChatMessage,
  resolveRoomChatOwnerKey,
  sweepStaleRoomChatHistory,
} from "./roomChatCache";
import { convertToHex } from "./NostrUtilsGlobal";
import { forgetChatLine } from "./chatDiagnostics";
import { SIGNER_REFUSED } from "./chatSignerAccount";
import { serverNowMs } from "./serverClock";

/**
 * roomMlsManager — pairwise MLS fan-out for video-room chat (AD-100-ish room
 * chat migration). A room holds up to 5 participants, so each person opens at
 * most 4 private MLS lines (one per other current participant), reusing the
 * exact same `MlsChatSocket` the 1:1 client↔lawyer chat already uses — this
 * module only adds "which lines exist right now" and "how do N lines' worth
 * of messages become one displayed conversation" on top of it.
 *
 * Lines are keyed by the other participant's npub (not their ephemeral PeerJS
 * peerId), so a reconnect for the same person reuses the existing line
 * instead of opening a redundant one.
 */

const log = (...args: unknown[]) => console.debug("[room-chat]", ...args);

const short = (npub: string) => (npub.length > 14 ? `${npub.slice(0, 12)}…` : npub);

/** 5-participant room cap (SessionPage.tsx) → at most 4 *other* participants.
 * Exported so the UI can clamp its "how many lines should be up?" expectation
 * to what this manager will actually open — a roster bigger than the cap must
 * not make that target unreachable by construction. */
export const MAX_LINES = 4;

/** How long one own utterance is remembered for cross-line echo dedup, keyed
 * by `echoKey` (created_at + body), not body alone.
 *
 * Must exceed `MlsChatSocket`'s handshake timeout (60s): a line still
 * handshaking queues the send and flushes it on ready, so its echo can arrive
 * long after the others. Because `MlsChatSocket.send` captures `sentAtSecs`
 * at send time and threads it into the event's `created_at`, every fan-out
 * copy of one utterance carries an identical key however late it lands —
 * which is what makes a window this wide safe, and what a body-only key could
 * never express without also swallowing a deliberate repeat. */
const OWN_ECHO_DEDUP_WINDOW_MS = 120_000;

/** Identifies one utterance across all the lines it fanned out to. */
const echoKey = (m: { created_at: string; body: string }) => `${m.created_at}|${m.body}`;

export type LineStatus = "connecting" | "open" | "failed";

/** The only `onError` codes that actually stop a line for good: `MlsChatSocket` gives up
 * after them (bad peer, bad stored key, or no usable signer, e.g. no extension). Every
 * other code (`MLS_SETUP_FAILED`, `MLS_HANDSHAKE_TIMEOUT`, `SIGNER_REFUSED`, …) is raised
 * from inside a loop that carries on trying, so it must not be treated as final. */
const TERMINAL_LINE_ERRORS = new Set(["INVALID_PEER_NPUB", "INVALID_NSEC"]);
const isTerminalLineError = (code: string) =>
  TERMINAL_LINE_ERRORS.has(code) || (code.startsWith("SIGNER_") && code !== SIGNER_REFUSED);

export interface RoomChatMessage extends ChatMessage {
  /** Which pairwise line (the other participant's npub) this message arrived
   * on. Not meaningful for the local user's own optimistic entries. */
  sourceNpub: string;
  /** Whether the local user authored this. Decided from the sender's pubkey,
   * never from its text or the author's display name — see `toRoomMessage`.
   * Optional only because records cached before this field existed restore
   * without it; the UI falls back for those. */
  isOwn?: boolean;
  /** The sender's roster name at the moment the message arrived. Stamped then
   * (and saved with the row) because the roster forgets a participant as soon
   * as they leave, and a restored history has no roster entry to look up at all. */
  senderName?: string;
  /** Own messages only, and only while someone hasn't got it yet — a message
   * everyone has received carries no `delivery` at all. Session-only: never
   * persisted, so restored history renders as ordinary messages. */
  delivery?: RoomChatDelivery;
}

/** Who an own message hasn't reached yet, by peer npub. */
export interface RoomChatDelivery {
  /** Still being published to their line. */
  pending: string[];
  /** Publishing to their line failed; `retry` can re-send. */
  failed: string[];
  /** They left before it was delivered, so there is nothing to retry. */
  left: string[];
}

/** Live bookkeeping behind `RoomChatDelivery`, keyed by the message's clientId. */
interface DeliveryState {
  body: string;
  /** The original send time. A retry reuses it so its echo carries the same
   * `created_at`, and therefore the same `echoKey`, as the first copy. */
  sentAtSecs: number;
  pending: Set<string>;
  failed: Set<string>;
  left: Set<string>;
}

/** Where a lawyer's room history is saved: one room, one session of it. The
 * epoch is what makes a session that ended while the lawyer was away count as
 * ended — see `roomChatCache.ts`. */
export interface RoomChatPersistTarget {
  roomId: string;
  epoch: number;
}

export interface RoomMlsManagerHandlers {
  onMessagesChanged: (messages: RoomChatMessage[]) => void;
  /** Per-line status, keyed by peer npub. */
  onStatusChanged: (perLine: Map<string, LineStatus>) => void;
  /** The display name for a sender's pubkey hex, if the roster knows it. Read
   * as each message arrives and stamped onto it as `senderName`. */
  resolveSenderName?: (hex: string) => string | undefined;
}

interface Line {
  socket: MlsChatSocket;
  status: LineStatus;
  messages: RoomChatMessage[];
  /** The peer's pubkey hex, resolved once when the line opens. Ownership of
   * every message on this line is decided against this — see `toRoomMessage`. */
  peerHex: string;
}

const sortMessages = (list: RoomChatMessage[]): RoomChatMessage[] => {
  const next = [...list];
  next.sort((a, b) => {
    const t = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    return t !== 0 ? t : idCompare(a.id, b.id);
  });
  return next;
};

export class RoomMlsManager {
  private lines = new Map<string, Line>();
  /** Messages from a peer's line that has since closed, kept for display —
   * this device's own view of "what was said" persists across that peer
   * leaving and rejoining, even though the underlying encrypted line itself
   * is a genuinely fresh one each time (see MlsChatSocket's resumeExisting).
   * A rejoining CLIENT still ends up seeing nothing old, simply because
   * their own browser/tab reloaded and started this whole manager from
   * scratch — this archive only matters for whoever's device kept running
   * (typically the room's host) through the other party's leave/rejoin. */
  private archivedMessages = new Map<string, RoomChatMessage[]>();
  private optimistic: RoomChatMessage[] = [];
  /** Own utterances displayed recently, keyed by `echoKey`, so the same
   * utterance arriving on a second/third line isn't shown again as a new
   * message — see OWN_ECHO_DEDUP_WINDOW_MS. */
  private recentOwnEchoes = new Map<string, number>();
  /** Per own message (by clientId), which lines haven't confirmed it yet. An
   * entry is dropped once every line has; see `RoomChatDelivery`. */
  private deliveries = new Map<string, DeliveryState>();
  private nextTempId = -1;
  private handlers: RoomMlsManagerHandlers;
  private closed = false;
  /** Set only for the lawyer role (gated by the caller) — when present, every
   * confirmed message is written to local IndexedDB storage for this room's
   * current session, and that session's prior history is loaded and shown
   * immediately on construction, independent of any line's handshake. */
  private persist: RoomChatPersistTarget | undefined;
  /** The account persisted rows are filed under — see `resolveRoomChatOwnerKey`.
   * Null disables persistence rather than pooling rows under a shared name. */
  private persistOwnerKey: string | null = null;
  /** Our own pubkey hex — the single source of truth for "did I write this?".
   * Resolved synchronously from the stored account key, so unlike the npub in
   * the in-memory auth store it is available before any message can arrive. */
  private ownHex: string | null = null;

  constructor(handlers: RoomMlsManagerHandlers, persist?: RoomChatPersistTarget) {
    this.handlers = handlers;
    this.ownHex = resolveRoomChatOwnerKey();
    if (!this.ownHex) {
      log("own identity unresolved — every message will be shown as incoming");
    }
    this.persistOwnerKey = persist ? this.ownHex : null;
    this.persist = this.persistOwnerKey ? persist : undefined;
    if (persist && !this.persistOwnerKey) {
      log(`persistence disabled for room ${persist.roomId} — no account key to file history under`);
    }
    if (this.persist && this.persistOwnerKey) {
      const { roomId, epoch } = this.persist;
      log(`lawyer session — loading persisted history for room ${roomId}, session epoch ${epoch}`);
      // Not awaited before the restore: the sweep only ever touches OTHER
      // epochs' databases, so the two can't interfere, and history shouldn't
      // wait on enumerating every database in the origin.
      void sweepStaleRoomChatHistory(this.persistOwnerKey, roomId, epoch);
      getRoomChatHistory(this.persistOwnerKey, roomId, epoch).then((history) => {
        if (this.closed || history.length === 0) {
          return;
        }
        log(`restored ${history.length} persisted message(s) into UI before any line opened`);
        // Seeded as a synthetic "restored" bucket alongside archivedMessages
        // (both are folded into emitMessages() the same way) so it renders
        // immediately, before any line opens or the MLS handshake completes.
        this.archivedMessages.set("__restored__", sortMessages(history));
        this.emitMessages();
      });
    }
  }

  /** Best-effort local persistence for this room's confirmed messages. No-op
   * unless this manager was constructed for the lawyer role. */
  private persistIfEnabled(message: RoomChatMessage): void {
    if (this.persist && this.persistOwnerKey) {
      void appendRoomChatMessage(this.persistOwnerKey, this.persist.roomId, this.persist.epoch, message);
    }
  }

  /** Opens a private line to `peerNpub` if one isn't already open. No-op past the 4-line cap. */
  openLine(peerNpub: string): void {
    if (this.closed || this.lines.has(peerNpub)) {
      return;
    }
    if (this.lines.size >= MAX_LINES) {
      log(`refusing to open line for ${short(peerNpub)} — already at ${MAX_LINES}/${MAX_LINES} lines`);
      return;
    }
    // Ownership of every message on this line is decided against the peer's
    // pubkey, so a line whose peer can't be resolved has no way to tell our
    // own echo from theirs. Refuse it rather than open one that would
    // mis-attribute — `MlsChatSocket` rejects the same input anyway, so this
    // only makes the failure immediate and explicit.
    const peerHex = convertToHex(peerNpub);
    if (!peerHex) {
      log(`refusing to open line for ${short(peerNpub)} — not a valid npub`);
      return;
    }
    log(`line opening for ${short(peerNpub)} (${this.lines.size + 1}/${MAX_LINES} lines)`);

    const line: Line = { socket: null as unknown as MlsChatSocket, status: "connecting", messages: [], peerHex };
    const socketHandlers: ChatSocketHandlers = {
      onOpen: () => {
        line.status = "open";
        log(`line open: ${short(peerNpub)}`);
        this.emitStatus();
      },
      onClose: () => {
        // Deliberate closes go through closeLine(), which already removes the
        // line — this only fires for a socket-initiated close, logged for
        // visibility but not otherwise acted on (MlsChatSocket has no
        // reconnect state of its own to recover).
        log(`line closed unexpectedly: ${short(peerNpub)}`);
      },
      onHistory: (history) => {
        // Routed through mergeMessage rather than assigned wholesale: this is
        // dead under `resumeExisting: false` (below), but a wholesale assign
        // would resurrect already-deduped echoes if that flag ever flips.
        history.forEach((m) => this.mergeMessage(line, peerNpub, this.toRoomMessage(line, peerNpub, m)));
      },
      onMessage: (m) => {
        this.mergeMessage(line, peerNpub, this.toRoomMessage(line, peerNpub, m));
      },
      onError: (code) => {
        log(`line error (${short(peerNpub)}): ${code}`);
        // MlsChatSocket's onError is mostly a SOFT signal -- its own docs call
        // it "a soft timeout signal, not a stop condition", and the handshake
        // loop keeps retrying (and often succeeds) afterwards. Only the
        // constructor's abort codes actually stop the socket for good.
        //
        // Treating every code as terminal marked genuinely working lines
        // "failed": the line then never returned to "open", so the header read
        // "Can't reach the other participants" and, with all-peers gating, the
        // composer stayed locked while messages were flowing perfectly well.
        // An already-open line is never downgraded for the same reason.
        if (line.status === "open" || !isTerminalLineError(code)) {
          return;
        }
        line.status = "failed";
        this.emitStatus();
      },
    };
    // Room lines never resume a prior conversation with this peer and never
    // replay its history — every join is a genuinely fresh, empty line, even
    // if this exact pair has talked before in an earlier session.
    line.socket = new MlsChatSocket(peerNpub, socketHandlers, { resumeExisting: false });
    this.lines.set(peerNpub, line);
    this.emitStatus();
  }

  /** Closes the private line to `peerNpub`, if open. No-op otherwise. */
  closeLine(peerNpub: string): void {
    const line = this.lines.get(peerNpub);
    if (!line) {
      return;
    }
    log(`line closed: ${short(peerNpub)} (participant left)`);
    // Before the socket closes: closing reports every still-queued send as
    // failed, and by then there is no line left to retry on. Moving the peer to
    // `left` first means those late callbacks find nothing pending and do nothing.
    this.deliveries.forEach((d) => {
      if (d.pending.delete(peerNpub) || d.failed.delete(peerNpub)) {
        d.left.add(peerNpub);
      }
    });
    line.socket.close();
    // Drop the diagnostics record too, so if they rejoin the panel times the
    // new handshake rather than showing the old one's elapsed clock.
    forgetChatLine(line.peerHex);
    // Archive rather than discard — this device's own view of the
    // conversation shouldn't lose history just because the other party
    // stepped away. Appends onto any earlier archive from a previous
    // leave/rejoin cycle with this same peer, rather than overwriting it.
    const archived = this.archivedMessages.get(peerNpub) ?? [];
    this.archivedMessages.set(peerNpub, sortMessages([...archived, ...line.messages]));
    this.lines.delete(peerNpub);
    this.emitMessages();
    this.emitStatus();
  }

  /** Closes every open line — call on leaving the room. */
  closeAll(): void {
    for (const peerNpub of [...this.lines.keys()]) {
      this.closeLine(peerNpub);
    }
  }

  /**
   * Sends `text` down every currently open line — the mechanism that turns N
   * pairwise lines into something that reads like group delivery. A line
   * still mid-handshake queues the send internally (MlsChatSocket.send) and
   * flushes once it's ready, so a just-joined line still gets the message.
   */
  sendMessage(text: string): boolean {
    const trimmed = text.trim();
    if (this.closed || !trimmed) {
      return false;
    }

    // No open lines (e.g. still alone in the room) isn't a failure — you
    // should always see your own message locally, the same way the old Yjs
    // chat did. There's simply no one to deliver it to yet, so it's shown
    // immediately as sent rather than left pending forever waiting for an
    // echo that will never arrive.
    const hasLines = this.lines.size > 0;
    // Every own message gets a clientId, solo sends included: it is the React
    // key, and a solo send's numeric temp id restarts at -1 on every reload, so
    // it collides with restored rows that were saved under the same counter.
    // Only a send with lines to deliver to carries `status`, which is what
    // marks it reconcilable in `mergeMessage`.
    const clientId = crypto.randomUUID();
    // Server time, so every screen orders and shows the message the same way whatever this
    // device's clock says.
    const sentAtMs = serverNowMs();
    const sentAtSecs = Math.floor(sentAtMs / 1000);
    const optimistic: RoomChatMessage = {
      id: this.nextTempId--,
      conversation_id: -1,
      sender_user_id: -1,
      body: trimmed,
      created_at: new Date(sentAtMs).toISOString(),
      clientId,
      ...(hasLines ? { status: "sending" as const } : {}),
      sourceNpub: "__self__",
      isOwn: true,
    };
    this.optimistic.push(optimistic);

    if (!hasLines) {
      this.emitMessages();
      log("message shown locally only — no other participant in the room yet");
      // No echo will ever arrive to reconcile this via mergeMessage (there's
      // no one to send it to), so persist it here directly.
      this.persistIfEnabled(optimistic);
      return true;
    }

    const delivery: DeliveryState = {
      body: trimmed,
      sentAtSecs,
      pending: new Set(),
      failed: new Set(),
      left: new Set(),
    };
    this.deliveries.set(clientId, delivery);
    this.lines.forEach((line, peerNpub) => {
      // Marked pending before sending, so a callback that fires synchronously
      // still finds it.
      delivery.pending.add(peerNpub);
      const accepted = line.socket.send(trimmed, undefined, {
        sentAtSecs,
        onPublished: (ok) => this.onLinePublished(clientId, peerNpub, ok),
      });
      if (!accepted) {
        delivery.pending.delete(peerNpub);
        delivery.failed.add(peerNpub);
      }
    });
    const targets = [...this.lines.keys()].filter((npub) => !delivery.failed.has(npub));
    log(`message sent to ${targets.length} line(s): ${targets.map(short).join(", ") || "(none)"}`);

    if (targets.length === 0) {
      this.deliveries.delete(clientId);
      this.optimistic = this.optimistic.filter((m) => m.clientId !== clientId);
      this.emitMessages();
      return false;
    }
    this.emitMessages();
    return true;
  }

  /**
   * Re-sends an own message to the lines it failed on, keeping its original
   * send time so the copies still collapse into one bubble here. Lines that
   * already have it are not sent it again, and a peer who has left is skipped —
   * there is nothing to retry to. Returns whether anything was re-sent.
   */
  retry(clientId: string): boolean {
    const delivery = this.deliveries.get(clientId);
    if (this.closed || !delivery || delivery.failed.size === 0) {
      return false;
    }
    // A retry can land long after the first copy's echo, past the dedup window,
    // and would then show as a second bubble. Re-arm it for this utterance.
    const createdAt = new Date(delivery.sentAtSecs * 1000).toISOString();
    this.recentOwnEchoes.set(echoKey({ created_at: createdAt, body: delivery.body }), Date.now());

    let resent = 0;
    for (const peerNpub of [...delivery.failed]) {
      const line = this.lines.get(peerNpub);
      if (!line || line.status !== "open") {
        continue;
      }
      delivery.failed.delete(peerNpub);
      delivery.pending.add(peerNpub);
      const accepted = line.socket.send(delivery.body, undefined, {
        sentAtSecs: delivery.sentAtSecs,
        onPublished: (ok) => this.onLinePublished(clientId, peerNpub, ok),
      });
      if (accepted) {
        resent++;
      } else {
        delivery.pending.delete(peerNpub);
        delivery.failed.add(peerNpub);
      }
    }
    log(`retry re-sent to ${resent} line(s); ${delivery.failed.size} still failed`);
    this.emitMessages();
    return resent > 0;
  }

  /** One line's publish outcome for one own message. Ignored once that peer is
   * no longer pending for it — they left, or it has already been settled. */
  private onLinePublished(clientId: string, peerNpub: string, ok: boolean): void {
    const delivery = this.deliveries.get(clientId);
    if (!delivery || !delivery.pending.delete(peerNpub)) {
      return;
    }
    if (!ok) {
      delivery.failed.add(peerNpub);
      log(`message not delivered to ${short(peerNpub)}`);
    }
    if (delivery.pending.size === 0 && delivery.failed.size === 0 && delivery.left.size === 0) {
      this.deliveries.delete(clientId);
    }
    this.emitMessages();
  }

  private pruneRecentOwnEchoes(): void {
    const cutoff = Date.now() - OWN_ECHO_DEDUP_WINDOW_MS;
    for (const [key, sentAt] of this.recentOwnEchoes) {
      if (sentAt < cutoff) {
        this.recentOwnEchoes.delete(key);
      }
    }
  }

  /**
   * Tags an incoming message with who wrote it, by matching the sender against
   * OUR OWN pubkey — positively, never by elimination.
   *
   * The tempting shortcut is "a room line is a two-member group, so not-the-peer
   * is me". It is true in principle and wrong to rely on: anything unexpected —
   * a message routed onto the wrong line, a sender field in an unexpected
   * shape — then reads as our own echo, and the dedup below DELETES it. Failing
   * that direction silently loses other people's messages, which is the worst
   * outcome this class has. Matching our own key instead means the same
   * surprises produce a visible, possibly mis-labelled message rather than a
   * missing one.
   */
  private toRoomMessage(line: Line, peerNpub: string, m: ChatMessage): RoomChatMessage {
    const sender = String(m.sender_user_id);
    const isOwn = this.ownHex !== null && sender === this.ownHex;
    if (!isOwn && sender !== line.peerHex) {
      // Neither us nor the peer this line belongs to. Treated as an incoming
      // message (shown, not dropped) and surfaced, because it means routing or
      // identity isn't what this code assumes.
      log(
        `unexpected sender on line ${short(peerNpub)}: sender=${sender.slice(0, 12)}… ` +
          `peer=${line.peerHex.slice(0, 12)}… own=${this.ownHex?.slice(0, 12) ?? "(unresolved)"} — showing as incoming`,
      );
    }
    const senderName = isOwn ? undefined : this.handlers.resolveSenderName?.(sender);
    return { ...m, sourceNpub: peerNpub, isOwn, ...(senderName ? { senderName } : {}) };
  }

  /**
   * A message we send fans out as N distinct real MLS events (one per open
   * line), so our own text comes back once per line, not once total. The
   * first echo (from whichever line responds first) reconciles the single
   * optimistic entry into a real, displayed message; later echoes of the same
   * utterance on other lines are dropped, not shown as repeats.
   *
   * Ownership is decided FIRST, from the sender's pubkey, and only then is
   * anything matched on content — the same two-stage gate `useChat.ts` uses
   * for 1:1 DMs. Matching content first (as this used to) meant a peer who
   * happened to send the same short text as you — "ok", "yes", "thanks" —
   * either had their message silently swallowed as a duplicate of yours, or
   * consumed your still-pending bubble and took its place. Peer text can no
   * longer reach either path.
   */
  private mergeMessage(line: Line, peerNpub: string, incoming: RoomChatMessage): void {
    this.pruneRecentOwnEchoes();

    // Applies to every path, own or not: a message already on this line is
    // never a candidate for reconciliation or for a second render.
    if (line.messages.some((m) => m.id === incoming.id)) {
      return;
    }

    const display = () => {
      line.messages = sortMessages([...line.messages, incoming]);
      this.persistIfEnabled(incoming);
      this.emitMessages();
    };

    if (!incoming.isOwn) {
      display();
      return;
    }

    // Only a genuinely in-flight send can be reconciled. The solo-send path
    // ("alone in the room") deliberately leaves a statusless entry in
    // `optimistic` for the rest of the session; without this filter a later
    // echo would splice away that already-displayed, already-persisted
    // message and leave the new one pending in its place.
    const optimisticIdx = this.optimistic.findIndex(
      (m) => m.status === "sending" && m.body === incoming.body,
    );
    if (optimisticIdx !== -1) {
      const [reconciled] = this.optimistic.splice(optimisticIdx, 1);
      // The real message takes over the optimistic entry's clientId: it keeps
      // the bubble's React key stable across the swap, and it is what the
      // delivery bookkeeping is keyed on.
      incoming.clientId = reconciled.clientId;
      this.recentOwnEchoes.set(echoKey(incoming), Date.now());
      display();
      return;
    }
    // Checked after the optimistic match, never before, so deliberately
    // repeating yourself still produces a second bubble.
    if (this.recentOwnEchoes.has(echoKey(incoming))) {
      log(`duplicate message ignored (own echo on another line), line ${short(peerNpub)}`);
      return;
    }
    display();
  }

  private emitMessages(): void {
    const all: RoomChatMessage[] = [...this.optimistic];
    this.archivedMessages.forEach((messages) => all.push(...messages));
    this.lines.forEach((line) => all.push(...line.messages));
    // Decorated on copies, never on the stored objects, so delivery state can't
    // leak into anything persisted.
    const decorated = all.map((m) => {
      const d = m.isOwn && m.clientId ? this.deliveries.get(m.clientId) : undefined;
      if (!d || (d.pending.size === 0 && d.failed.size === 0 && d.left.size === 0)) {
        return m;
      }
      return { ...m, delivery: { pending: [...d.pending], failed: [...d.failed], left: [...d.left] } };
    });
    this.handlers.onMessagesChanged(sortMessages(decorated));
  }

  private emitStatus(): void {
    const statuses = new Map<string, LineStatus>();
    this.lines.forEach((line, peerNpub) => statuses.set(peerNpub, line.status));
    this.handlers.onStatusChanged(statuses);
  }
}
