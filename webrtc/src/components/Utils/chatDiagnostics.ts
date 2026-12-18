/**
 * chatDiagnostics — what each encrypted chat line is actually doing, and for
 * how long.
 *
 * The MLS handshake has several stages that can each stall for their own
 * reasons, and until now every one of them looked identical from the outside:
 * the header said "Connecting…" and nothing else. A participant taking a
 * minute to become reachable (normal, if their key package hasn't reached the
 * relays yet) was indistinguishable from one who never would.
 *
 * Deliberately modelled on `Video/sessionDiagnostics.ts`: module-level state,
 * no React, a pure clock-injected classifier, and recorders that swallow their
 * own errors and never touch a live connection. Recording is fire-and-forget —
 * a diagnostics bug must never break chat.
 */

/** Bounded so a long session can't grow this without limit (room cap is 5, but
 * the 1:1 DM sockets record here too). Oldest-first eviction. */
const MAX_TRACKED_LINES = 24;

/** Mirrors `HANDSHAKE_TIMEOUT_MS` in mlsChatSocket.ts. Duplicated rather than
 * imported because that module imports this one — importing back would cycle. */
const HANDSHAKE_TIMEOUT_MS = 60_000;

/** The handshake's real stages, in the order they occur. Each corresponds to an
 * existing log point in `mlsChatSocket.ts` — no new control flow was invented
 * to produce them. */
export type ChatLineStage =
  | "engine"
  | "relays"
  | "publishing-key-package"
  | "awaiting-invite"
  | "fetching-peer-key-package"
  | "creating-group"
  | "sending-welcome"
  /** Room lines only: in a group, waiting for the peer to answer our live
   * challenge. A line is never "open" until they do — see mlsChatSocket's
   * ROOM_HELLO_TAG. */
  | "confirming"
  | "open"
  | "failed";

export type ChatVerdict =
  | "connected"
  | "establishing"
  | "confirming-peer"
  | "awaiting-invite"
  | "waiting-for-peer"
  | "peer-key-package-stale"
  | "publishing-identity"
  | "relays-unreachable"
  | "timed-out"
  | "failed"
  /** 1:1 only: open, but the peer is writing in a different group with us, so their
   * messages reach only the background notification, never this chat. */
  | "split"
  | "unknown";

/** Why a 1:1 line sits on its current group. */
export type ChatGroupChoice =
  | "only-one"
  | "recorded"
  | "most-recent-activity"
  | "invite"
  | "created"
  /** Moved to the group where the peer most recently typed something. */
  | "followed-peer"
  /** Both built a room at once; this is the one both sides agree on. */
  | "tie-break";

export interface ChatLineDiag {
  peerPubkeyHex: string;
  stage: ChatLineStage;
  /** When the CURRENT stage began — drives "stuck here for 47s". */
  stageStartedAt: number;
  /** When this line was first seen — drives total time-to-connect. */
  firstSeenAt: number;
  openedAt: number | null;
  timeToConnectMs: number | null;
  lastError: string | null;
  keyPackageFetchAttempts: number;
  welcomeSendAttempts: number;
  /** The peer's key package was found but too old to use — a real failure mode
   * that is otherwise completely silent. */
  peerKeyPackageStale: boolean;
  groupId: string | null;
  /** Groups this line joined but abandoned because the peer never answered in
   * them — stale invites the relays were still serving. Nonzero means recovery
   * happened, not that anything is wrong now. */
  ghostsDropped: number;
  /** 1:1 groups with this peer when the line resolved one; null until then. */
  groupsWithPeer: number | null;
  groupChosenBy: ChatGroupChoice | null;
  /** Peer messages that arrived on another 1:1 group since the current one was set. */
  strayMessages: number;
  lastStrayGroupId: string | null;
  /** Invites from this peer dropped for being older than the stale window. On a
   * line stuck waiting for an invite, nonzero means a device clock is off: the
   * invites arrive, they just look too old. */
  staleInvites: number;
}

export interface ChatStageDetail {
  attempt?: number;
  stale?: boolean;
  groupId?: string;
  error?: string;
}

const lines = new Map<string, ChatLineDiag>();

const blank = (peerPubkeyHex: string, now: number): ChatLineDiag => ({
  peerPubkeyHex,
  stage: "engine",
  stageStartedAt: now,
  firstSeenAt: now,
  openedAt: null,
  timeToConnectMs: null,
  lastError: null,
  keyPackageFetchAttempts: 0,
  welcomeSendAttempts: 0,
  peerKeyPackageStale: false,
  groupId: null,
  ghostsDropped: 0,
  groupsWithPeer: null,
  groupChosenBy: null,
  strayMessages: 0,
  lastStrayGroupId: null,
  staleInvites: 0,
});

const lineFor = (peerPubkeyHex: string, now: number): ChatLineDiag => {
  let rec = lines.get(peerPubkeyHex);
  if (!rec) {
    if (lines.size >= MAX_TRACKED_LINES) {
      const oldest = [...lines.entries()].sort((a, b) => a[1].firstSeenAt - b[1].firstSeenAt)[0];
      if (oldest) lines.delete(oldest[0]);
    }
    rec = blank(peerPubkeyHex, now);
    lines.set(peerPubkeyHex, rec);
  }
  return rec;
};

/**
 * Records a handshake stage transition. Safe to call from anywhere, including
 * inside a catch — it never throws and never returns anything a caller must
 * handle.
 */
export function recordChatStage(
  peerPubkeyHex: string,
  stage: ChatLineStage,
  detail: ChatStageDetail = {},
): void {
  try {
    if (!peerPubkeyHex) return;
    const now = Date.now();
    const rec = lineFor(peerPubkeyHex, now);
    // Once a line has a group ("confirming") or is open, only a move between
    // those two, or an outright failure, may change its stage. The
    // welcome-send retry loop legitimately runs AFTER the group is ready, so
    // without this an established line was dragged back to "sending-welcome"
    // and the panel showed the sender stuck on "establishing" forever. Detail
    // below (attempt counts, group id) is still recorded either way. Leaving a
    // group that never confirmed goes through `recordChatGhostDropped`.
    const settled = rec.stage === "open" || rec.stage === "confirming";
    const stageAllowed = !settled || stage === "failed" || stage === "open" || stage === "confirming";
    if (stageAllowed && rec.stage !== stage) {
      rec.stage = stage;
      rec.stageStartedAt = now;
    }
    if (stage === "fetching-peer-key-package") {
      rec.keyPackageFetchAttempts = detail.attempt ?? rec.keyPackageFetchAttempts + 1;
      // Sticky only until the next non-stale fetch reports in.
      rec.peerKeyPackageStale = detail.stale ?? false;
    }
    if (stage === "sending-welcome") {
      rec.welcomeSendAttempts = detail.attempt ?? rec.welcomeSendAttempts + 1;
    }
    if (stage === "open" && rec.openedAt === null) {
      rec.openedAt = now;
      rec.timeToConnectMs = now - rec.firstSeenAt;
      rec.lastError = null;
    }
    if (detail.groupId && detail.groupId !== rec.groupId) {
      rec.groupId = detail.groupId;
      rec.strayMessages = 0;
      rec.lastStrayGroupId = null;
    }
    if (detail.error) rec.lastError = detail.error;
  } catch {
    // Diagnostics must never break chat.
  }
}

/**
 * Records a line abandoning a group whose peer never answered — a stale invite.
 * Moves the line back to "awaiting-invite" explicitly, since the normal
 * recorder deliberately won't let a line with a group slide backwards.
 */
export function recordChatGhostDropped(peerPubkeyHex: string): void {
  try {
    const rec = lines.get(peerPubkeyHex);
    if (!rec) return;
    rec.ghostsDropped += 1;
    rec.stage = "awaiting-invite";
    rec.stageStartedAt = Date.now();
    rec.groupId = null;
  } catch {
    // Diagnostics must never break chat.
  }
}

/** Records how a 1:1 line picked its current group. */
export function recordChatGroupChoice(peerPubkeyHex: string, chosenBy: ChatGroupChoice, groupsWithPeer?: number): void {
  try {
    if (!peerPubkeyHex) return;
    const rec = lineFor(peerPubkeyHex, Date.now());
    rec.groupChosenBy = chosenBy;
    if (groupsWithPeer !== undefined) rec.groupsWithPeer = groupsWithPeer;
  } catch {
    // Diagnostics must never break chat.
  }
}

/** Records a peer message that arrived on a 1:1 group other than the line's current one. */
export function recordChatStrayMessage(peerPubkeyHex: string, groupId: string): void {
  try {
    const rec = lines.get(peerPubkeyHex);
    if (!rec || groupId === rec.groupId) return;
    rec.strayMessages += 1;
    rec.lastStrayGroupId = groupId;
  } catch {
    // Diagnostics must never break chat.
  }
}

/** Relays keep invites from earlier calls, and those are dropped as too old every
 * time two returning participants meet: normal, and days old. A fresh invite only
 * looks a few minutes old when one device's clock is off by that much, so only
 * those count. Skew beyond this shows in the server's clock check instead. */
export const STALE_INVITE_COUNT_MAX_AGE_S = 30 * 60;

/** Records an invite from this peer dropped as too old, if it is young enough to
 * mean a clock is off rather than a replay from an earlier call. */
export function recordChatStaleInvite(peerPubkeyHex: string, ageS: number): void {
  try {
    if (!peerPubkeyHex || !(ageS <= STALE_INVITE_COUNT_MAX_AGE_S)) return;
    lineFor(peerPubkeyHex, Date.now()).staleInvites += 1;
  } catch {
    // Diagnostics must never break chat.
  }
}

export type ChatSignerState = "ok" | "refused" | "missing" | "mismatch" | "-";
export type ChatRelaysState = "ok" | "degraded" | "-";
export interface ChatRoomState {
  signer: ChatSignerState;
  relays: ChatRelaysState;
}

let roomState: ChatRoomState = { signer: "-", relays: "-" };

/** What the room chat knows about the whole chat rather than one line, kept here
 * so the call's chat report can read it without reaching into the Chat component. */
export function recordChatRoomState(state: ChatRoomState): void {
  roomState = { ...state };
}

export function getChatRoomState(): ChatRoomState {
  return { ...roomState };
}

/** Forgets a line — called when it closes, so a rejoin starts its clock over. */
export function forgetChatLine(peerPubkeyHex: string): void {
  try {
    lines.delete(peerPubkeyHex);
  } catch {
    /* no-op */
  }
}

export function getChatLineDiag(peerPubkeyHex: string): ChatLineDiag | null {
  return lines.get(peerPubkeyHex) ?? null;
}

export interface ClassifyOpts {
  /** How many relays are currently connected. `undefined` means unknown, which
   * never yields a relay verdict — the same tri-state discipline the video
   * classifier uses for TURN provisioning. */
  relaysConnected?: number;
}

/**
 * Turns a line's raw stage into a diagnosis. Pure and clock-injected so it can
 * be unit-tested without any MLS or relay involvement.
 */
export function classifyChatVerdict(
  rec: ChatLineDiag,
  now: number = Date.now(),
  opts: ClassifyOpts = {},
): ChatVerdict {
  if (rec.stage === "open") return rec.strayMessages > 0 ? "split" : "connected";
  if (rec.stage === "failed") return "failed";
  // A dead relay set explains every other stalled stage, so it outranks them —
  // but only when we actually know the relay count.
  if (opts.relaysConnected === 0) return "relays-unreachable";
  if (rec.peerKeyPackageStale) return "peer-key-package-stale";

  switch (rec.stage) {
    case "publishing-key-package":
      return "publishing-identity";
    case "awaiting-invite":
      return "awaiting-invite";
    case "confirming":
      return "confirming-peer";
    case "fetching-peer-key-package":
      // Past the handshake timeout this is no longer "just starting up" — the
      // loop keeps retrying, but the user deserves to be told it's overdue.
      return now - rec.firstSeenAt > HANDSHAKE_TIMEOUT_MS ? "timed-out" : "waiting-for-peer";
    case "engine":
    case "relays":
    case "creating-group":
    case "sending-welcome":
      return "establishing";
    default:
      return "unknown";
  }
}

/** Developer-facing, for the panel and the console dump. */
export const CHAT_VERDICT_TEXT: Record<ChatVerdict, string> = {
  connected: "encrypted line open",
  establishing: "setting up the encrypted line",
  "confirming-peer": "encrypted line built, waiting for them to confirm",
  "awaiting-invite": "waiting for them to start the handshake",
  "waiting-for-peer": "their key package isn't on the relays yet",
  "peer-key-package-stale": "their key package is too old to use",
  "publishing-identity": "publishing our own key package",
  "relays-unreachable": "no chat relay is reachable",
  "timed-out": "handshake overdue — still retrying",
  failed: "handshake failed",
  split: "they're writing in a different encrypted group, so their messages won't show here",
  unknown: "state not yet known",
};

/** Plain-English, for anything a participant reads directly. */
export const CHAT_VERDICT_USER_COPY: Record<ChatVerdict, string> = {
  connected: "Connected",
  establishing: "Connecting…",
  "confirming-peer": "Confirming…",
  "awaiting-invite": "Waiting for them",
  "waiting-for-peer": "They're not online for chat yet",
  "peer-key-package-stale": "Their chat identity is out of date",
  "publishing-identity": "Setting up your chat identity",
  "relays-unreachable": "Can't reach the chat network",
  "timed-out": "Taking longer than expected",
  failed: "Couldn't connect",
  split: "Out of sync with them",
  unknown: "Checking…",
};

const secs = (ms: number) => `${Math.round(ms / 1000)}s`;

/** One line per peer — what `__chatDiag()` prints and the copy button copies. */
export function formatChatDiagnostics(
  peers: { peerPubkeyHex: string; label: string }[],
  opts: ClassifyOpts = {},
  now: number = Date.now(),
): string {
  if (peers.length === 0) return "chat diagnostics: no peers in this room";
  return peers
    .map(({ peerPubkeyHex, label }) => {
      const rec = lines.get(peerPubkeyHex);
      if (!rec) return `${label} (${peerPubkeyHex.slice(0, 8)}) — no line yet`;
      const verdict = classifyChatVerdict(rec, now, opts);
      const timing =
        rec.timeToConnectMs !== null
          ? `connected in ${secs(rec.timeToConnectMs)}`
          : `${secs(now - rec.stageStartedAt)} in ${rec.stage}`;
      const extras = [
        rec.keyPackageFetchAttempts > 0 ? `kpFetch×${rec.keyPackageFetchAttempts}` : null,
        rec.welcomeSendAttempts > 0 ? `welcome×${rec.welcomeSendAttempts}` : null,
        rec.ghostsDropped > 0 ? `ghost×${rec.ghostsDropped}` : null,
        rec.lastError ? `err=${rec.lastError}` : null,
        rec.groupId ? `group=${rec.groupId.slice(0, 8)}` : null,
        rec.groupsWithPeer !== null ? `groups=${rec.groupsWithPeer}` : null,
        rec.groupChosenBy ? `chosen=${rec.groupChosenBy}` : null,
        rec.strayMessages > 0 ? `stray×${rec.strayMessages}@${(rec.lastStrayGroupId ?? "").slice(0, 8)}` : null,
      ].filter(Boolean);
      return (
        `${label} (${peerPubkeyHex.slice(0, 8)}) — ${verdict}: ${CHAT_VERDICT_TEXT[verdict]} · ${timing}` +
        (extras.length ? ` · ${extras.join(" ")}` : "")
      );
    })
    .join("\n");
}
