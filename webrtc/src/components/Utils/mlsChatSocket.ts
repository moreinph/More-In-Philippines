// Runs one chat with another person: finds or builds the shared encrypted room, then sends and receives messages.
// This runs when the user opens a chat. If it fails, messages never arrive or the chat never connects. If the
// other person's app moved to a room without this device, or they reinstalled the app or got a new phone,
// it builds a new room that includes every device.
import { nip19 } from "nostr-tools";
import { parseImetaTag, type ChatAttachment, type ChatSocketHandlers } from "./chatSocket";
import { convertToHex, fetchDmRelays, DEFAULT_RELAYS } from "./NostrUtilsGlobal";
import { CHAT_BLOSSOM_URL, CHAT_MULTI_DEVICE, CHAT_OFFLINE_DELIVERY } from "../../config/api";
import { ciphertextHashFromUrl, fetchEncryptedBlob, uploadAttachmentBlob } from "./blossomBlob";
import { resolveAttachmentType } from "./attachmentPolicy";
import { showAlert } from "./AlertContext";
import type { EncryptedAttachment, MlsGroup, MlsGroupInfo, MlsMessage, MlsSession } from "./mlsEngine";
import {
  ACK_OF_TAG,
  ROOM_HELLO_ACK_TAG,
  ROOM_HELLO_TAG,
  isAckMessage,
  isRoomControlMessage,
  isRoomGroupForDm,
  isRoomName,
} from "./mlsGroupKind";
import {
  getSharedMlsSession,
  ensureOwnKeyPackagePublished,
  getOwnDeviceId,
  getPreSessionGroupIds,
  KEY_PACKAGE_REFRESH_MS,
} from "./mlsEngineShared";
import { getSharedInbox, type SharedInbox } from "./mlsInboxShared";
import type { ChatSigner } from "./chatSigner";
import {
  SIGNER_REFUSED,
  getChatSigner,
  isChatSignerPaused,
  signerUnavailableCode,
  subscribeChatSignerPaused,
} from "./chatSignerAccount";
import { RESENT_OF_TAG, mlsToChatMessage } from "./mlsChatMessage";
import {
  getCachedActiveGroupId,
  getCachedCreatedGroup,
  getCachedPeerInvite,
  getLeftOut,
  getRoomDevices,
  markLeftOutAnswered,
  putCachedActiveGroupId,
  putCachedCreatedGroup,
  putCachedPeerInvite,
  putLeftOut,
  putRoomDevices,
} from "./mlsStateCache";
import {
  recordChatGhostDropped,
  recordChatGroupChoice,
  recordChatStage,
  recordChatStaleInvite,
  recordChatStrayMessage,
} from "./chatDiagnostics";
import {
  fetchDeviceKeyPackages,
  fetchPeerKeyPackage,
  sendWelcome,
  sendGroupMessage,
  resolveMlsRelays,
  type DeviceKeyPackage,
} from "./mlsTransport";

/**
 * Marmot/MLS chat transport (AD-65 / M5). Implements the same
 * constructor/handlers contract as {@link ChatSocket} / {@link NostrDmSocket} so
 * `useChat` can select it via `CHAT_TRANSPORT="mls"` with no UI change.
 *
 * Unlike the WebSocket/NIP-17 transports it must first run an MLS **group
 * handshake**: both peers publish key packages, the deterministic initiator (the
 * lexicographically-smaller hex pubkey) creates a 1:1 group and gift-wraps a
 * welcome, and the other side joins via its inbox. `onOpen` fires once the group
 * exists; sends before then are queued and flushed on ready.
 *
 * MLS crypto is in the wasm `mlsEngine`; relay I/O + NIP-59 gift-wrap is
 * `mlsTransport`. Engine state survives reloads (`mlsEngineShared` /
 * `mlsStateCache`), so an existing conversation resumes. With offline delivery
 * on (CHAT_OFFLINE_DELIVERY), a NEW one can start from the other person's
 * week-old key (DM_KEY_PACKAGE_MAX_AGE_S); with it off, both must be online
 * within STALE_KEY_PACKAGE_MAX_AGE_S. Connection-state polling /
 * `onReconnected` parity is left to M6. Everything that needs the account's key
 * goes through the chat signer, so a NIP-07 extension login works the same as
 * an nsec one.
 */

const KEY_PACKAGE_RETRY_MS = 3_000;
/**
 * If the handshake hasn't completed by this point, fire onError once so the
 * caller has *something* observable — but keep retrying after it (transient
 * relay/propagation delays can still resolve later; there is no hard give-up).
 */
const HANDSHAKE_TIMEOUT_MS = 60_000;
/**
 * mdk-core mints a fresh random `d` tag on every key-package publish (NIP-33
 * addressable, so it never replaces the previous one — old key packages stay
 * fetchable forever). MLS state survives a reload, but logging out deletes it,
 * and the peer may since have switched device or cleared their browser, so an
 * older key package can belong to keys that no longer exist. We can't tell
 * which, so only a package young enough to come from a session that is live
 * right now is trusted; anything older is "not found yet" rather than a group
 * the peer may never be able to join. Generous enough for a peer who opened
 * slightly before us.
 *
 * Video-room lines always use this limit. 1:1 chats use it only with offline
 * delivery switched off; otherwise DM_KEY_PACKAGE_MAX_AGE_S applies, and the
 * follow and invitation rules recover from a room built on a deleted key.
 */
const STALE_KEY_PACKAGE_MAX_AGE_S = 180;
/**
 * With offline delivery on (CHAT_OFFLINE_DELIVERY), a 1:1 chat trusts a key this old: the
 * person has been away, not necessarily gone, so a first message or a rebuilt room no longer
 * waits for both people to be online at once. A key that a logout has since deleted builds a
 * room they can't read; their app rebuilds on their next login and the invitation rule moves
 * this side there, re-sending anything stuck. Video-room lines keep STALE_KEY_PACKAGE_MAX_AGE_S.
 */
const DM_KEY_PACKAGE_MAX_AGE_S = 7 * 24 * 60 * 60;
/**
 * How long the non-deterministic-initiator side waits, doing nothing but
 * listening on its inbox, before also becoming an active fetcher/creator
 * (see `establishGroup()`). 3x KEY_PACKAGE_RETRY_MS: long enough that a
 * genuinely-active initiator would very likely already have succeeded (3
 * independent 3s-spaced attempts), short enough that a brand-new peer isn't
 * left waiting on an unlucky pubkey draw. Deliberately NOT HANDSHAKE_TIMEOUT_MS
 * (60s) — that constant's job is UX pacing ("tell the user we're still
 * trying"), unrelated to how fast this retry loop actually converges.
 */
const SELF_PROMOTION_DELAY_MS = 3 * KEY_PACKAGE_RETRY_MS;

/**
 * How long after establishing a group a second, competing welcome from the
 * same peer is read as glare (both sides created one at once) rather than as
 * that peer having restarted. Comfortably longer than the whole handshake can
 * take (`SELF_PROMOTION_DELAY_MS` + a few key-package retries), so a genuine
 * race is always caught, while a restart minutes later still switches.
 */
const GROUP_GLARE_WINDOW_MS = 90_000;
/**
 * How old a welcome may be and still be accepted by a ROOM-chat line
 * (`resumeExisting: false`). Matches STALE_KEY_PACKAGE_MAX_AGE_S rather than
 * the transport's 24h STALE_WELCOME_MAX_AGE_S, and for the same reason: both
 * govern whether we may start a handshake against material that requires the
 * peer's session to be live *right now*.
 *
 * Why room lines need their own, much tighter bound than the transport's:
 * the inbox's gift-wrap subscription has no `since` filter, so opening it
 * replays every welcome the relays have held for this pubkey within 24h (see
 * the comment on STALE_WELCOME_MAX_AGE_S). A DM line legitimately wants that
 * breadth — its conversation persists, and a peer who was offline overnight
 * must still be able to reach us. A room line never resumes a prior
 * conversation and always creates a brand-new group the moment it opens, so
 * ANY welcome predating this room session is, by construction, a dead group.
 *
 * Accepting one was a real split-brain bug, not a theoretical one. A line
 * would join a replayed group at 0s -- before the peer had even created the
 * session's real one -- and the glare tie-break below would then permanently
 * discard the live welcome whenever the dead group's id happened to sort
 * smaller. Both sides reported "encrypted line open" while sitting in
 * different groups, so every message was encrypted to an audience of nobody.
 * Observed live with one pair holding 4d382d27 against 7032ec53.
 *
 * 180s is generous: a room group is created within seconds of the line
 * opening, so the only slack this needs to cover is relay delivery plus
 * whatever clock skew the peer has. A peer whose clock is more than three
 * minutes slow will fail to connect -- the same exposure
 * STALE_KEY_PACKAGE_MAX_AGE_S already accepts deliberately.
 */
const STALE_ROOM_WELCOME_MAX_AGE_S = 180;

/**
 * Groups a room line in THIS page session has already abandoned — recorded when
 * the line closes, because a room line never reuses its group: the next line to
 * this peer builds a brand-new one.
 *
 * This is the same-session half of the replay problem.
 * `getPreSessionGroupIds()` covers groups inherited from a previous page
 * session (a reload); this covers a participant leaving and rejoining without
 * one, where the engine is never rebuilt and so remembers the dead group as
 * happily as the live one.
 *
 * Module-level rather than per-socket on purpose: the socket that knew about
 * the group is exactly the one being destroyed, so the knowledge has to outlive
 * it. Bounded, oldest-first, since a long session cycles through many.
 */
const retiredRoomGroupIds = new Set<string>();
const MAX_RETIRED_ROOM_GROUPS = 64;

function retireRoomGroup(mlsGroupId: string): void {
  if (retiredRoomGroupIds.has(mlsGroupId)) {
    return;
  }
  if (retiredRoomGroupIds.size >= MAX_RETIRED_ROOM_GROUPS) {
    const oldest = retiredRoomGroupIds.values().next();
    if (!oldest.done) {
      retiredRoomGroupIds.delete(oldest.value);
    }
  }
  retiredRoomGroupIds.add(mlsGroupId);
}

/** Whether a room line in this page session has already abandoned this group. Used by
 * the background inbox (`MlsPresence`) so a retired line's late traffic is never taken
 * for a 1:1 message. */
export function isRetiredRoomGroup(mlsGroupId: string): boolean {
  return retiredRoomGroupIds.has(mlsGroupId);
}

/** Test-only reset, so retirements can't leak between cases. */
export function __resetRetiredRoomGroups(): void {
  retiredRoomGroupIds.clear();
}
/** Spacing between each auto-resent message in `resendUndelivered`, so a
 * conversation with many carried-over messages doesn't fire them all as one
 * burst and trip the same relay rate-limiting a rapid manual resend would. */
const RESEND_THROTTLE_MS = 400;
/**
 * Ceiling on how many of an abandoned group's messages a single group switch
 * redelivers. The set is normally tiny (what we sent while the peer was away),
 * but a group the peer never joined at all can accumulate arbitrarily many
 * one-sided messages — without a cap, one switch could turn into a
 * minutes-long publish storm (`RESEND_THROTTLE_MS` apart) of messages so old
 * they're no longer worth redelivering. The newest ones are kept.
 */
const MAX_ABANDONED_RESEND = 50;

const peerDeviceIds = (devices: DeviceKeyPackage[], peerHex: string): string[] =>
  devices.flatMap((d) => (d.pubkey === peerHex && d.deviceId !== null ? [d.deviceId] : []));
// RESENT_OF_TAG (a resend's pointer back to its original event) lives in
// mlsChatMessage.ts, next to the conversion that resolves it.
/**
 * Tag naming the id of the message this (otherwise-empty) event acknowledges
 * receipt of. Sent automatically, live, the moment a peer-authored message is
 * decrypted and surfaced (see markReady()'s group listener) -- never replayed
 * from loadHistory as a chat entry, and never sent for our own echoed-back
 * messages. Intercepted before mlsToChatMessage/onMessage/onHistory ever see it:
 * unlike RESENT_OF_TAG this is not a real message under a different identity,
 * it carries no content and must never render as a bubble.
 *
 * (`ACK_OF_TAG` itself is defined in mlsGroupKind.ts: only DM lines ever send one, which
 * makes it evidence of a group's kind.)
 */

/**
 * Room lines only: the live challenge that proves the peer is reading the SAME
 * group we are. `[ROOM_HELLO_TAG, nonce]` asks; `[ROOM_HELLO_ACK_TAG, nonce]`
 * answers with the nonce it was asked. A room line is not "open", and carries
 * no messages, until the peer has answered OUR current nonce.
 *
 * Why this exists instead of more filtering: every new page's inbox replays
 * every invite the relays hold for it (no `since` bound — see
 * STALE_ROOM_WELCOME_MAX_AGE_S), so a line can join a group from a page that no
 * longer exists and report itself open while talking to nobody. The invites
 * can't be deleted (a gift wrap is signed by a throwaway key), and guessing
 * which ones are stale from clocks and saved state has already leaked twice.
 * A dead group cannot answer, so the challenge exposes it whatever the reason
 * it went stale. The nonce is fresh per attempt, so a replayed old answer can
 * never match. Observed live, 3 people: CD sat in 52df9b33 and 9044a8ad while
 * hotdog and Saul were in 79837534 and a90ef487, every panel saying "open".
 *
 * Carried as empty-body tagged messages, like ACK_OF_TAG, and stripped before
 * they could ever render. (`ROOM_HELLO_TAG` / `ROOM_HELLO_ACK_TAG` are defined in
 * mlsGroupKind.ts, which also uses them to recognise a pre-kind room group.)
 */
/** How often an unanswered challenge is repeated. */
const ROOM_HELLO_INTERVAL_MS = KEY_PACKAGE_RETRY_MS;
/** The slower repeat once our own group has gone unjoined for ROOM_CONFIRM_TIMEOUT_MS. */
const ROOM_HELLO_SLOW_INTERVAL_MS = 15_000;
/**
 * How long a room line waits for the peer to answer before deciding its group
 * is dead. Five challenge rounds: long enough for relay delivery and a slow
 * join on the other side, short enough that recovering from a stale invite
 * costs seconds rather than a broken session. A group WE created is never
 * dropped for this alone — the peer may simply not have joined yet — see
 * `onRoomConfirmTimeout`.
 */
const ROOM_CONFIRM_TIMEOUT_MS = 15_000;

/** Thrown by {@link MlsChatSocket.encryptForUpload}/{@link MlsChatSocket.decryptDownload} when
 * the group handshake hasn't completed yet -- callers can match on this instead of duplicating
 * the message string. */
export const MLS_GROUP_NOT_READY_MESSAGE = "MLS group is not ready yet";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Something a person typed, as opposed to traffic an app sends on its own. */
const isTypedMessage = (m: { tags?: string[][] }): boolean =>
  !isAckMessage(m) && !isRoomControlMessage(m) && !(m.tags ?? []).some((t) => t[0] === RESENT_OF_TAG);

const log = (...args: unknown[]) => console.debug("[mls]", ...args);

export class MlsChatSocket {
  private handlers: ChatSocketHandlers;
  private peerPubkeyHex: string | null;
  private signer: ChatSigner | null = null;
  private unsubscribeSignerPaused: (() => void) | null = null;
  private ownPubkeyHex: string | null = null;
  /** Own npub — the key `mlsStateCache` stores this identity's MLS state
   * under. Derived from `ownPubkeyHex` (the engine's own key) rather than read
   * from localStorage, so it always names the same database as the snapshot
   * that engine was restored from. */
  private ownNpub: string | null = null;
  private session: MlsSession | null = null;
  private sharedInbox: SharedInbox | null = null;
  private unregisterWelcome: (() => void) | null = null;
  private unregisterGroup: (() => void) | null = null;
  private unregisterUnrouted: (() => void) | null = null;
  private relays: string[] = [];
  private groupId: string | null = null;
  /** When `groupId` was last set — distinguishes glare from a real restart in
   * `acceptWelcomeIfMine`. */
  private groupEstablishedAtMs = 0;
  /**
   * Room lines only: true once this line has retired its group into
   * `retiredRoomGroupIds`, so a double close can't retire a group a later line
   * has since legitimately created.
   */
  private retiredOwnGroup = false;
  /** Room lines only: the peer has answered our challenge in the CURRENT group
   * (see ROOM_HELLO_TAG). Reset whenever the group changes. */
  private peerConfirmed = false;
  /** Room lines only: the challenge for the current group. */
  private helloNonce: string | null = null;
  /** Room lines only: whether we built the current group or joined someone
   * else's. Only a joined group can be a stale invite, so only a joined group
   * is dropped for going unanswered. */
  private groupOrigin: "created" | "joined" = "joined";
  private helloTimer: ReturnType<typeof setInterval> | null = null;
  private confirmTimer: ReturnType<typeof setTimeout> | null = null;
  /** Room lines only: a competing invite the glare tie-break passed over in
   * favour of our own still-unconfirmed group — the fallback if ours never
   * confirms, i.e. our invite was the one that got lost. */
  private ignoredWelcomeGroupId: string | null = null;
  /** Guards `establishGroup` so recovery from a dropped group can restart it
   * without two loops racing each other. */
  private establishing = false;
  /** DM lines: a `recheckDmGroup` is running, so a burst of challenges triggers one. */
  private dmRecheckInFlight = false;
  /** DM lines: the room this socket built itself, for the two-rooms tie-break. */
  private dmBuiltGroupId: string | null = null;
  /** Whether that room was built from the peer's live key; see `PeerRoomRecord.liveKey`. */
  private dmBuiltFromLiveKey = false;
  /** DM lines: a `followPeerIfMoved` is running, so a burst of their messages moves us once. */
  private followInFlight = false;
  /** DM lines: `answerLeftOutInvitation` or `answerNewPeerDevice` is building a room, so a burst of
   * triggers builds one. Shared because each would otherwise build its own. */
  private rebuildInFlight = false;
  /** Set by `answerNewPeerDevice` for the move it starts: re-send only own messages newer than this. */
  private resendOnlyAfterSec: number | null = null;
  private opened = false;
  private closed = false;
  /** Keeps this user's own key package fresh for as long as this socket stays
   * open, even if no *new* conversation is opened to re-trigger the lazy
   * staleness check in `ensureOwnKeyPackagePublished`. Started once the first
   * publish succeeds in `setup()`, cleared in `close()`. */
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** Forces an immediate key-package refresh check when the tab regains
   * foreground — see the registration site in `setup()` for why this exists
   * alongside the interval-based heartbeat. Cleared in `close()`. */
  private visibilityHandler: (() => void) | null = null;
  private pending: Array<{
    text: string;
    attachments?: ChatAttachment[];
    sentAtSecs: number;
    onPublished?: (ok: boolean) => void;
  }> = [];
  /** When false (room-chat lines), never resume a prior conversation with
   * this peer and never replay its history — every join starts a genuinely
   * fresh, empty conversation. Defaults to true (the 1:1 DM chat's existing,
   * intended behavior: resume across reloads). */
  private resumeExisting: boolean;
  /**
   * A background catch-up (`Chat/dmCatchUp.ts`) rather than a chat on screen: it builds at
   * once instead of waiting for the other side, since waiting only delays delivery after a
   * logout and the two-rooms tie-break settles a simultaneous build.
   */
  private readonly catchUp: boolean;
  /** Nostr event ids of our own messages that were created but never got a confirmed relay
   * accept -- still in flight, or the publish failed/was rejected/threw. Populated and cleared
   * in `publish()`. Purely a local relay-accept/in-flight tracker now -- consulted only by
   * `loadHistory`'s own-echo dedup-race guard, to avoid rendering a not-yet-confirmed own send
   * as an untracked duplicate before its real echo arrives. Has nothing to do with whether the
   * peer ever received a message -- see `deliveredMessageIds` for that. */
  private unconfirmedMessageIds: Set<string> = new Set();
  /** Canonical ids (RESENT_OF_TAG already resolved, same as `mlsToChatMessage`/`canonicalId`) of
   * our own sent messages the peer has acknowledged. Ground truth for "delivered" -- populated
   * from a live ack (markReady's listener) or discovered retroactively by scanning a group's
   * message log (loadHistory), both writing through here so it's authoritative regardless of
   * which path saw it first. Consulted by `collectUndeliveredOwnMessages` in place of the old
   * peer-ever-posted-anything proxy. */
  private deliveredMessageIds: Set<string> = new Set();

  constructor(
    peerNpub: string,
    handlers: ChatSocketHandlers,
    options: { resumeExisting?: boolean; catchUp?: boolean } = {},
  ) {
    this.handlers = handlers;
    this.resumeExisting = options.resumeExisting ?? true;
    this.catchUp = options.catchUp ?? false;
    this.peerPubkeyHex = convertToHex(peerNpub);
    log("constructing socket; peerNpub set:", !!peerNpub, "peerPubkeyHex resolved:", !!this.peerPubkeyHex);

    if (!this.peerPubkeyHex) {
      log("aborted: missing peer pubkey");
      this.handlers.onError?.("INVALID_PEER_NPUB");
      return;
    }

    log("constructor OK, starting setup()");
    void this.setup();
  }

  /**
   * Runs setup as independently-retried phases: get the shared engine,
   * resolve relays, ensure the key package is published, open the inbox.
   * Each phase retries only itself on failure (every `KEY_PACKAGE_RETRY_MS`,
   * while the socket is open) — matching the "no permanent give-up" treatment
   * used everywhere else in this file — but a later phase's failure NEVER
   * re-runs an already-succeeded earlier one. In particular, `this.session`
   * (the engine) is fetched **at most once** per socket: if it were
   * re-fetched after a key package had already been published, that
   * publish's private key material would be silently orphaned relative to
   * this socket's reference, and the peer would fail to join with "no
   * matching key package" even though a fresh-looking package is on the
   * relays — the same class of bug the staleness filter guards against, via
   * a different path. The engine itself is shared across every open
   * conversation's socket (AD-65 M2 phase 4), so most sockets after the first
   * just borrow an already-created one instead of loading the wasm again.
   */
  private async setup(): Promise<void> {
    const signerResult = await getChatSigner();
    if (this.closed) {
      return;
    }
    if (!signerResult.ok) {
      log("aborted: no chat signer:", signerResult.reason);
      this.handlers.onError?.(signerUnavailableCode(signerResult.reason));
      return;
    }
    const signer = signerResult.signer;
    this.signer = signer;
    this.unsubscribeSignerPaused = subscribeChatSignerPaused((paused) => this.onSignerPausedChange(signer, paused));
    if (isChatSignerPaused()) {
      this.handlers.onError?.(SIGNER_REFUSED);
    }

    while (!this.session && !this.closed) {
      try {
        log("getting shared engine (loading wasm on first call)…");
        recordChatStage(this.peerPubkeyHex ?? "", "engine");
        this.session = await getSharedMlsSession(signer);
        this.ownPubkeyHex = await this.session.publicKeyHex();
        try {
          this.ownNpub = nip19.npubEncode(this.ownPubkeyHex);
        } catch (e) {
          // Non-fatal: only costs the persisted active-group pointer, which
          // `resolveResumableGroup` already treats as optional.
          log("could not derive own npub from engine pubkey:", e);
        }
        log("engine ready, own pubkey", this.ownPubkeyHex);
      } catch (e) {
        log("engine creation failed, retrying:", e);
        if (!this.closed) {
          recordChatStage(this.peerPubkeyHex ?? "", "failed", { error: "MLS_SETUP_FAILED" });
          this.handlers.onError?.("MLS_SETUP_FAILED");
        }
        await delay(KEY_PACKAGE_RETRY_MS);
      }
    }
    if (this.closed || !this.peerPubkeyHex || !this.session) {
      return;
    }
    const session = this.session;
    const ownPubkeyHex = this.ownPubkeyHex as string;

    while (this.relays.length === 0 && !this.closed) {
      try {
        recordChatStage(this.peerPubkeyHex ?? "", "relays");
        this.relays = await this.resolveRelays();
        log("relays resolved", this.relays);
      } catch (e) {
        log("relay resolution failed, retrying:", e);
        if (!this.closed) {
          recordChatStage(this.peerPubkeyHex ?? "", "failed", { error: "MLS_SETUP_FAILED" });
          this.handlers.onError?.("MLS_SETUP_FAILED");
        }
        await delay(KEY_PACKAGE_RETRY_MS);
      }
    }
    if (this.closed) {
      return;
    }

    // Our key package only lets a peer start a NEW group with us, so resuming from local
    // state must not wait on its publish (up to PUBLISH_RELAY_TIMEOUT_MS, or retrying
    // forever while relays reject it). DM lines wait only before establishGroup. Room
    // lines never resume, so they wait up front.
    const keyPackageReady = this.publishOwnKeyPackage(signer).then(() => this.startKeyPackageHeartbeat(signer));
    if (!this.resumeExisting) {
      await keyPackageReady;
    }
    if (this.closed) {
      return;
    }

    this.sharedInbox = getSharedInbox(session, signer, this.relays);
    // Every welcome this user's shared inbox sees is broadcast to every open
    // socket's welcome listener (the underlying join only ever runs once,
    // regardless of listener count — see mlsInboxShared.ts) — so this checks
    // group membership before accepting a welcome as its own, same as the
    // restored-snapshot check below.
    this.unregisterWelcome = this.sharedInbox.registerWelcomeListener({
      onGroupJoined: (g) => {
        void this.acceptWelcomeIfMine(session, ownPubkeyHex, g.mlsGroupId, g.welcomeCreatedAt, g.welcomeFrom);
      },
      onInvitationForOtherDevice: ({ from, createdAt }) => {
        if (!this.resumeExisting || from !== this.peerPubkeyHex || !this.ownNpub) return;
        void putLeftOut(this.ownNpub, from, createdAt ?? Math.floor(Date.now() / 1000)).then(() =>
          this.answerLeftOutInvitation(),
        );
      },
      onError: (code) => {
        log("inbox error", code);
        this.handlers.onError?.(code);
      },
    });
    if (this.resumeExisting) {
      this.unregisterUnrouted = this.sharedInbox.registerUnroutedListener((msg, mlsGroupId) => {
        if (msg.sender === this.peerPubkeyHex && !isAckMessage(msg) && !isRoomControlMessage(msg)) {
          void this.noteStrayMessage(session, ownPubkeyHex, mlsGroupId, msg);
        }
      });
    }

    // A group with this peer may already exist in a restored snapshot (AD-65
    // M2) -- e.g. this exact chat, from before a reload. `this.groupId` is
    // per-socket-instance and starts null every time regardless, so without
    // this check `establishGroup()` would fetch-and-create a brand new
    // (redundant) group instead of recognizing the one it already has, and
    // this socket would never call `onOpen` even though the inbox's own
    // `refresh()` is already decrypting this group's incoming messages fine.
    //
    // Skipped entirely when `resumeExisting` is false (room-chat lines): a
    // room line must always start a genuinely fresh conversation, never pick
    // back up whatever this pair last had — `establishGroup()` below will
    // unconditionally create/join a brand new group instead.
    if (this.resumeExisting) {
      const existing = await this.resolveResumableGroup(session, ownPubkeyHex);
      if (existing) {
        log("found existing group with this peer from restored session", existing.groupId);
        this.markReady(existing.groupId, "joined", existing.carryOverFrom);
      }
      await keyPackageReady;
      if (this.closed) {
        return;
      }
      // The invitation that left this device out was usually heard before this chat opened, by
      // the background inbox, which wrote it down.
      void this.answerLeftOutInvitation().then(() => this.answerNewPeerDevice());
    } else {
      // Room lines: adopt a group this SESSION already joined with this peer.
      //
      // The shared inbox broadcasts each welcome exactly once, to whichever
      // lines exist at that moment, and `registerWelcomeListener` replays
      // nothing. So a line created after its own invite was handled — a peer
      // who rejoins invites us immediately, while our roster update lags —
      // never hears about the group it is already in. It would then wait out
      // the self-promotion backoff and build a SECOND group, leaving the pair
      // split with both sides reporting a healthy line. Observed live: hotdog
      // on 78fb3006 at 2s, CD on 882a1368 at 13s, each having created its own.
      //
      // Deliberately narrower than `resolveResumableGroup`: that resumes any
      // prior conversation, which a room line must never do. This adopts only a
      // group that is neither inherited from a previous page session nor
      // retired by an earlier line, i.e. one this session genuinely joined.
      const liveGroupId = await this.resolveLiveRoomGroup(session, ownPubkeyHex);
      if (liveGroupId) {
        log("adopting group this session already joined with this peer", liveGroupId);
        this.markReady(liveGroupId);
      }
    }

    void this.establishGroup();
  }

  /**
   * The extension refused or ignored a request (paused), or the person pressed Try again
   * (resumed): on resume, republish the mailbox and re-open the invitations it refused.
   */
  private onSignerPausedChange(signer: ChatSigner, paused: boolean): void {
    if (this.closed) {
      return;
    }
    if (paused) {
      this.handlers.onError?.(SIGNER_REFUSED);
      return;
    }
    this.sharedInbox?.retryRefused();
    if (this.relays.length > 0) {
      void ensureOwnKeyPackagePublished(signer, this.relays);
    }
  }

  private startKeyPackageHeartbeat(signer: ChatSigner): void {
    if (this.closed) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      void this.answerNewPeerDevice();
      log("heartbeat: refreshing own key package");
      void ensureOwnKeyPackagePublished(signer, this.relays)
        .then(() => log("heartbeat: key package refresh check done"))
        .catch((e) => log("heartbeat: key package refresh check threw:", e));
    }, KEY_PACKAGE_REFRESH_MS);

    // A backgrounded tab's timers (this heartbeat included) can be throttled
    // by the browser to well under KEY_PACKAGE_REFRESH_MS, so relying on the
    // interval alone means a tab that was hidden for a while doesn't catch up
    // until its next (possibly delayed) tick. Forcing a check the moment the
    // tab is foregrounded again closes that gap immediately instead of
    // waiting on the throttled interval. The underlying relay connection
    // itself no longer needs a manual kick here -- `defaultPool()`'s
    // `enableReconnect`/`enablePing` (mlsTransport.ts) already detects a dead
    // connection and re-fires every open subscription on reconnect.
    this.visibilityHandler = () => {
      if (document.visibilityState !== "visible") return;
      void this.answerNewPeerDevice();
      log("tab foregrounded -- forcing key package refresh check");
      void ensureOwnKeyPackagePublished(signer, this.relays)
        .then(() => log("foreground refresh check done"))
        .catch((e) => log("foreground refresh check threw:", e));
    };
    document.addEventListener("visibilitychange", this.visibilityHandler);
  }

  /**
   * Every group this app creates is a 1:1 direct message with both parties
   * passed as admins (see `MlsEngine::create_group`), so a group's admin set
   * being exactly `{own, peer}` reliably identifies "a group with this peer"
   * -- there is no dedicated membership field to check instead.
   *
   * There can be SEVERAL, though: every time this peer logs back in with wiped
   * local state they create a brand-new group and abandon the previous one,
   * and the abandoned one stays in our engine forever with the identical
   * member set. So this returns all candidates and lets
   * `resolveResumableGroup` decide which is live.
   *
   * Video-room lines with this peer have the identical member set too, and are
   * left out here (see `isRoomGroupForThisDm`). Resuming one is how a 1:1 chat got
   * split: the line's group won the pointer or the most-recent-activity ranking, and
   * each side sat in a different group. Filtering here -- before the
   * single-candidate shortcut and the pointer check -- is also what recovers a chat
   * already stuck that way: its pinned room group is simply no longer a candidate.
   */
  private async candidateGroupsWithPeer(session: MlsSession, ownPubkeyHex: string): Promise<string[]> {
    const groups = await session.getGroups();
    const withPeer = groups.filter((g) => {
      const members = new Set(g.memberPubkeys);
      return members.size === 2 && members.has(ownPubkeyHex) && members.has(this.peerPubkeyHex as string);
    });
    const candidates: string[] = [];
    for (const g of withPeer) {
      if (await this.isRoomGroupForThisDm(session, g)) {
        log("not resuming", g.mlsGroupId, "-- it is a video-room chat group, not this conversation");
        continue;
      }
      candidates.push(g.mlsGroupId);
    }
    return candidates;
  }

  /**
   * DM lines: whether `group` belongs to a video-room line rather than this 1:1
   * conversation (see `isRoomGroupForDm`). Also true for a group a room line in this
   * session already retired. Reads the group's history for a pre-kind group, which
   * is why room lines never call this -- they check the name only (`isRoomName`).
   * A failed read counts as "not a room group": the old behavior, never worse.
   */
  private async isRoomGroupForThisDm(session: MlsSession, group: MlsGroupInfo): Promise<boolean> {
    if (isRoomName(group) || retiredRoomGroupIds.has(group.mlsGroupId)) {
      return true;
    }
    try {
      const messages = await session.getMessages(group.mlsGroupId);
      return isRoomGroupForDm(group, messages, this.peerPubkeyHex as string);
    } catch (e) {
      log("could not read history while classifying group", group.mlsGroupId, e);
      return false;
    }
  }

  /**
   * Which of this peer's groups to resume on startup.
   *
   * Picking arbitrarily (what a plain `find` over `getGroups()` does) is not
   * safe once more than one candidate exists: `getGroups()`' order comes from
   * an LRU cache that a snapshot round-trip rebuilds out of a `HashMap`
   * (`mls-wasm/src/storage/snapshot.rs`), so after a reload it is effectively
   * random. Resuming an abandoned group yields a chat that reports itself
   * open while silently delivering nothing in either direction: incoming
   * messages arrive on the live group and are dropped for having no listener
   * (`mlsInboxShared`), and outgoing ones are published to a group the peer
   * isn't reading (and may never have joined) yet still collect a relay
   * accept. It self-heals only when the peer next welcomes us into a newer
   * group, and gets likelier with every abandoned group that accumulates.
   *
   * So: trust the pointer we persisted the last time a group was actually
   * resolved for this peer, and fall back to "the candidate with the most
   * recent message" only when there's no usable pointer (a conversation from
   * before this pointer existed). A tie there (same `lastActivityAt`, down to
   * the millisecond) is still arbitrary -- `sort` is stable, so it resolves to
   * whatever order `candidates` happened to come back in, i.e. the same
   * effectively-random `getGroups()` order described above -- but that can
   * only be as bad as the old behavior, never worse, and an exact-millisecond
   * tie between two genuinely distinct abandoned groups should be rare.
   */
  private async resolveResumableGroup(
    session: MlsSession,
    ownPubkeyHex: string,
  ): Promise<{ groupId: string; carryOverFrom?: string } | null> {
    const resolved = await this.resolveByPointerAndActivity(session, ownPubkeyHex);
    return resolved && CHAT_OFFLINE_DELIVERY ? this.followRecordedInvite(session, ownPubkeyHex, resolved) : resolved;
  }

  /**
   * Offline delivery: the peer rebuilt the room (typically after a logout) while this chat was
   * closed, so nothing here saw the invitation live. A remembered invitation newer than their
   * last typed message in the resolved room moves the chat there, carrying over and re-sending
   * whatever got stuck. When both sides built a room at once from each other's live keys and
   * neither has been written in, both pick the room of whoever has the smaller key, so nobody
   * has to type to settle it. A room built from an older key is never kept that way: the peer may
   * have logged out since, leaving it unreadable to them.
   */
  private async followRecordedInvite(
    session: MlsSession,
    ownPubkeyHex: string,
    resolved: { groupId: string; carryOverFrom?: string },
  ): Promise<{ groupId: string; carryOverFrom?: string }> {
    const peerHex = this.peerPubkeyHex as string;
    if (!this.ownNpub) return resolved;
    const invite = await getCachedPeerInvite(this.ownNpub, peerHex);
    if (!invite || invite.groupId === resolved.groupId) return resolved;
    const candidates = await this.candidateGroupsWithPeer(session, ownPubkeyHex);
    if (!candidates.includes(invite.groupId)) return resolved;
    const spokeHere = await this.peerLastSpokeAt(session, resolved.groupId);
    if (invite.at <= spokeHere) return resolved;
    const created = await getCachedCreatedGroup(this.ownNpub, peerHex);
    const bothUnwritten = spokeHere === Number.NEGATIVE_INFINITY &&
      (await this.peerLastSpokeAt(session, invite.groupId)) === Number.NEGATIVE_INFINITY;
    if (bothUnwritten && created?.groupId === resolved.groupId && created.liveKey === true && ownPubkeyHex < peerHex) {
      console.warn("[mls] both built a room at once; keeping ours, the smaller key's", resolved.groupId);
      recordChatGroupChoice(peerHex, "tie-break", candidates.length);
      return resolved;
    }
    console.warn(`[mls] following the invitation into ${invite.groupId}, newer than anything they wrote in ${resolved.groupId}`);
    recordChatGroupChoice(peerHex, "invite", candidates.length);
    return { groupId: invite.groupId, carryOverFrom: resolved.carryOverFrom ?? resolved.groupId };
  }

  /** Keeps only the newest invitation from this peer, so a replayed older one can't overwrite it. */
  private async rememberInvite(groupId: string, at: number): Promise<void> {
    if (!this.ownNpub || !CHAT_OFFLINE_DELIVERY) return;
    const peerHex = this.peerPubkeyHex as string;
    const existing = await getCachedPeerInvite(this.ownNpub, peerHex);
    if (!existing || at > existing.at) {
      await putCachedPeerInvite(this.ownNpub, peerHex, { groupId, at });
    }
  }

  /**
   * DM lines, live: both sides built a room at once and each sees the other's invitation. Only
   * the side with the smaller key keeps its own, so both end in the same room. Limited to a room
   * this socket built moments ago, from the peer's live key, that nobody has written in; a later
   * invitation, or one replacing a room built from an older key, is followed as before.
   *
   * Two devices of this same person building at once share a key, so the smaller room id decides
   * instead, whatever the key's age: following each other's invitation would swap them apart.
   */
  private async keepOwnRoomAgainstInvite(
    session: MlsSession,
    invitedGroupId: string,
    welcomeFrom?: string,
  ): Promise<boolean> {
    const current = this.groupId;
    if (
      !CHAT_OFFLINE_DELIVERY ||
      !current ||
      current !== this.dmBuiltGroupId ||
      Date.now() - this.groupEstablishedAtMs >= GROUP_GLARE_WINDOW_MS ||
      !this.ownPubkeyHex ||
      !this.peerPubkeyHex
    ) {
      return false;
    }
    const fromMyOtherDevice = CHAT_MULTI_DEVICE && welcomeFrom === this.ownPubkeyHex;
    const oursWins = fromMyOtherDevice
      ? current < invitedGroupId
      : this.dmBuiltFromLiveKey && this.ownPubkeyHex < this.peerPubkeyHex;
    if (!oursWins) {
      return false;
    }
    return (await this.peerLastSpokeAt(session, current)) === Number.NEGATIVE_INFINITY;
  }

  private async resolveByPointerAndActivity(
    session: MlsSession,
    ownPubkeyHex: string,
  ): Promise<{ groupId: string; carryOverFrom?: string } | null> {
    const candidates = await this.candidateGroupsWithPeer(session, ownPubkeyHex);
    const peerHex = this.peerPubkeyHex as string;
    if (candidates.length <= 1) {
      if (candidates.length === 1) recordChatGroupChoice(peerHex, "only-one", 1);
      return candidates[0] ? { groupId: candidates[0] } : null;
    }
    log(`${candidates.length} groups exist with this peer; resolving which one is live`);

    if (this.ownNpub) {
      const pinned = await getCachedActiveGroupId(this.ownNpub, this.peerPubkeyHex as string);
      if (pinned && candidates.includes(pinned)) {
        // The pointer only records where WE last were. A peer who started fresh (logout,
        // new browser) invites us into a new group, and if this chat wasn't open then, the
        // pointer still names the old one, which the peer no longer reads.
        const moved = await this.groupPeerMovedTo(session, candidates, pinned);
        if (moved) {
          log(`the peer last wrote in ${moved}, not in the recorded ${pinned}; following them`);
          recordChatGroupChoice(peerHex, "followed-peer", candidates.length);
          return { groupId: moved, carryOverFrom: pinned };
        }
        log("resuming the group last recorded as active for this peer", pinned);
        recordChatGroupChoice(peerHex, "recorded", candidates.length);
        return { groupId: pinned };
      }
      if (pinned) {
        // Pointer names a group this engine no longer has -- e.g. the snapshot
        // it described was lost/replaced. Fall through rather than trust it.
        log("recorded active group is not among the candidates, ignoring it", pinned);
      }
    }

    const byActivity = await Promise.all(
      candidates.map(async (mlsGroupId) => ({
        mlsGroupId,
        lastActivityAt: await this.lastActivityAt(session, mlsGroupId),
      })),
    );
    byActivity.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    log("no usable pointer; resuming the most recently active candidate", byActivity[0].mlsGroupId);
    recordChatGroupChoice(peerHex, "most-recent-activity", candidates.length);
    return { groupId: byActivity[0].mlsGroupId };
  }

  /**
   * Newest `createdAt` of something the peer typed in a group. Receipts, automatic re-sends
   * and room traffic are left out: apps send those on their own, and letting them move a
   * chat would let two apps bounce each other between groups.
   */
  private async peerLastSpokeAt(session: MlsSession, mlsGroupId: string): Promise<number> {
    try {
      const messages = await session.getMessages(mlsGroupId);
      return messages
        .filter((m) => m.sender === this.peerPubkeyHex && isTypedMessage(m))
        .reduce((latest, m) => Math.max(latest, m.createdAt), Number.NEGATIVE_INFINITY);
    } catch (e) {
      log("could not read messages while looking for the peer's latest", mlsGroupId, e);
      return Number.NEGATIVE_INFINITY;
    }
  }

  /** The candidate where the peer typed something more recently than in `current`, if any. */
  private async groupPeerMovedTo(session: MlsSession, candidates: string[], current: string): Promise<string | null> {
    const spokeAt = await Promise.all(
      candidates.map(async (mlsGroupId) => ({ mlsGroupId, at: await this.peerLastSpokeAt(session, mlsGroupId) })),
    );
    const currentAt = spokeAt.find((c) => c.mlsGroupId === current)?.at ?? Number.NEGATIVE_INFINITY;
    const newest = spokeAt.reduce((best, c) => (c.at > best.at ? c : best));
    return newest.at > currentAt ? newest.mlsGroupId : null;
  }

  /** Newest real message `createdAt` in a group, or `-Infinity` if it has none.
   * Receipts and room challenges don't count: they say nothing about where the
   * conversation lives, and a room line's challenges arrive every few seconds. */
  private async lastActivityAt(session: MlsSession, mlsGroupId: string): Promise<number> {
    try {
      const messages = await session.getMessages(mlsGroupId);
      return messages
        .filter((m) => !isAckMessage(m) && !isRoomControlMessage(m))
        .reduce((latest, m) => Math.max(latest, m.createdAt), Number.NEGATIVE_INFINITY);
    } catch (e) {
      log("could not read messages while ranking candidate group", mlsGroupId, e);
      return Number.NEGATIVE_INFINITY;
    }
  }

  /**
   * Checks a SPECIFIC group id's membership, rather than searching every
   * group for "any" match like `candidateGroupsWithPeer` does. That
   * distinction matters once a peer can have more than one past group (which
   * is exactly what room-chat's "always start fresh" behavior produces on
   * repeat joins) — a member-set search would find whichever one happens to
   * come first and could wrongly reject (or wrongly accept) a genuinely new
   * welcome because an unrelated OLD group with the identical two members
   * still exists.
   */
  /**
   * Room lines only: the group this session has already joined with this peer,
   * if any — excluding groups inherited from a previous page session and ones
   * an earlier line already retired, which is exactly what separates a group we
   * are genuinely in from a ghost whose invite the relays still serve.
   *
   * Returns the newest match when several qualify, so a pair that legitimately
   * rebuilt mid-session lands on the most recent one rather than an arbitrary
   * earlier one.
   *
   * Only room-named groups qualify: a 1:1 group with the same peer, created or
   * joined this session, has the identical member set and would otherwise be
   * adopted as a room line.
   */
  private async resolveLiveRoomGroup(session: MlsSession, ownPubkeyHex: string): Promise<string | null> {
    try {
      const groups = await session.getGroups();
      const preSession = getPreSessionGroupIds();
      const mine = groups.filter((g) => {
        const members = new Set(g.memberPubkeys);
        return (
          isRoomName(g) &&
          members.size === 2 &&
          members.has(ownPubkeyHex) &&
          members.has(this.peerPubkeyHex as string) &&
          !preSession.has(g.mlsGroupId) &&
          !retiredRoomGroupIds.has(g.mlsGroupId)
        );
      });
      return mine.length > 0 ? mine[mine.length - 1].mlsGroupId : null;
    } catch (e) {
      // Non-fatal: falling through to establishGroup() is the pre-existing
      // behaviour, which still converges, just via the slower backoff.
      log("could not scan for a live room group with this peer:", e);
      return null;
    }
  }

  /** The group's info if it is a 2-member group of exactly {own, this peer}, else
   * null. Returns the info (not just a yes/no) so callers can check its kind from
   * this same single `getGroups()` read, with no further await. */
  private async groupMatchesPeer(
    session: MlsSession,
    ownPubkeyHex: string,
    mlsGroupId: string,
  ): Promise<MlsGroupInfo | null> {
    const groups = await session.getGroups();
    const group = groups.find((g) => g.mlsGroupId === mlsGroupId);
    if (!group) {
      return null;
    }
    const members = new Set(group.memberPubkeys);
    return members.size === 2 && members.has(ownPubkeyHex) && members.has(this.peerPubkeyHex as string)
      ? group
      : null;
  }

  /**
   * Called for every welcome the shared inbox sees, not just ones addressed to
   * this socket's peer (see the comment where the welcome listener is
   * registered in `setup`). Confirms `mlsGroupId`'s membership is actually
   * `{own, this peer}` before accepting it — otherwise every open room-chat
   * line would react to every other line's welcome.
   *
   * A welcome for a DIFFERENT group id than the one we already resolved is
   * not a duplicate — it means the peer restarted their session (e.g. a page
   * reload) and created a brand-new group, since room lines never resume a
   * prior conversation (see `resumeExisting`). Dropping it here would leave
   * this socket listening on a group the peer has abandoned, forever unaware
   * a fresh one exists — messages the peer sends afterward would be accepted
   * by relays but never reach us. So a same-peer welcome for a new group id
   * always wins over whatever group we were previously on.
   */
  private async acceptWelcomeIfMine(
    session: MlsSession,
    ownPubkeyHex: string,
    mlsGroupId: string,
    welcomeCreatedAt?: number,
    welcomeFrom?: string,
  ): Promise<void> {
    if (this.closed || this.groupId === mlsGroupId) {
      return; // closed, or already on this exact group
    }
    // Backlog guards, room lines only. Both must run BEFORE the glare
    // tie-break below, whose id comparison is only sound when both candidates
    // are groups from this session: a dead group that sorts smaller would
    // otherwise win outright and strand this line.
    //
    // First the exact tests, which involve no clocks at all. A group is dead if
    // it came out of a previous page session's restored snapshot (a reload), or
    // if a room line in this session already abandoned it (a participant
    // leaving and rejoining, where the engine is never rebuilt and so remembers
    // the dead group as happily as the live one). These are the cases the age
    // check below structurally cannot catch: both replay an invite that is only
    // seconds old, well inside any window wide enough to tolerate clock skew.
    //
    // Neither can misfire on genuine glare, nor on a group this session joined
    // moments ago: both boundaries are fixed at events strictly earlier than
    // the group's creation, so a live group is never inside them.
    if (!this.resumeExisting && (getPreSessionGroupIds().has(mlsGroupId) || retiredRoomGroupIds.has(mlsGroupId))) {
      log(
        `ignoring replayed welcome for ${mlsGroupId}: that group is from an earlier session ` +
          "or was already abandoned by a previous line to this peer",
      );
      return;
    }
    // Then the approximate one, which still covers a replay whose group the
    // engine no longer remembers (cleared IndexedDB, or a snapshot that never
    // persisted) — see STALE_ROOM_WELCOME_MAX_AGE_S.
    // Tri-state on purpose, matching the video classifier's `turnProvisioned`
    // discipline — an absent timestamp is UNKNOWN and must never be read as
    // stale, or a welcome carrying no created_at would be dropped outright.
    if (!this.resumeExisting && welcomeCreatedAt !== undefined) {
      const ageS = Math.round(Date.now() / 1000 - welcomeCreatedAt);
      if (ageS > STALE_ROOM_WELCOME_MAX_AGE_S) {
        if (welcomeFrom && welcomeFrom === this.peerPubkeyHex) recordChatStaleInvite(welcomeFrom, ageS);
        log(
          `ignoring replayed welcome for ${mlsGroupId} (age ${ageS}s > ${STALE_ROOM_WELCOME_MAX_AGE_S}s): ` +
            "a room line's group is always created fresh, so this is a dead group from an earlier session",
        );
        return;
      }
    }
    const group = await this.groupMatchesPeer(session, ownPubkeyHex, mlsGroupId);
    if (!group) {
      return; // this welcome belongs to a different open line
    }
    // Each chat only follows invites into its own kind of group. The same peer's
    // 1:1 conversation and video-room line produce welcomes for identical-looking
    // 2-member groups, all broadcast to every open socket.
    if (!this.resumeExisting) {
      // Name only, from the read above -- no further await, so this line's welcome
      // ordering (which the glare tie-break below depends on) is unchanged.
      if (!isRoomName(group)) {
        log(`room line: ignoring welcome for ${mlsGroupId} -- not a video-room chat group`);
        return;
      }
    } else {
      if (await this.isRoomGroupForThisDm(session, group)) {
        log(`ignoring welcome for ${mlsGroupId} -- it is a video-room chat group, not this conversation`);
        return;
      }
      await this.rememberInvite(mlsGroupId, welcomeCreatedAt ?? Math.floor(Date.now() / 1000));
      if (this.groupId && (await this.isReplayedDmWelcome(session, this.groupId, welcomeCreatedAt))) {
        log(
          `ignoring replayed welcome for ${mlsGroupId} -- older than the peer's latest message in ` +
            `${this.groupId}, so it isn't a restart`,
        );
        return;
      }
      if (this.closed || this.groupId === mlsGroupId) {
        return; // moved on while the checks above were awaiting
      }
    }
    if (this.groupId && !this.resumeExisting) {
      if (!this.shouldFollowRoomWelcome(mlsGroupId)) {
        return;
      }
    } else if (this.groupId) {
      if (await this.keepOwnRoomAgainstInvite(session, mlsGroupId, welcomeFrom)) {
        console.warn("[mls] both built a room at once; keeping ours, the smaller key's", this.groupId);
        recordChatGroupChoice(this.peerPubkeyHex as string, "tie-break");
        return;
      }
      // DM lines keep the original follow-the-welcome behaviour: that is the
      // peer-restart path, and the abandoned-group carryover, ack retry and
      // resend machinery built on top of it all live behind `resumeExisting`.
      console.warn(`[mls] the other person rebuilt the room; switching to ${mlsGroupId}`);
    } else {
      log("joined group via welcome", mlsGroupId);
    }
    if (this.resumeExisting) recordChatGroupChoice(this.peerPubkeyHex as string, "invite");
    this.markReady(mlsGroupId);
  }

  /**
   * DM lines, diagnostics only: the peer wrote on another 1:1 group with us, so this chat
   * and theirs are on different groups and their messages never reach it. Warned (not
   * debug) so it lands in support-ticket logs.
   */
  private async noteStrayMessage(
    session: MlsSession,
    ownPubkeyHex: string,
    mlsGroupId: string,
    msg: { sender: string; tags?: string[][]; createdAt: number },
  ): Promise<void> {
    if (this.closed || mlsGroupId === this.groupId) {
      return;
    }
    try {
      const group = await this.groupMatchesPeer(session, ownPubkeyHex, mlsGroupId);
      if (!group || (await this.isRoomGroupForThisDm(session, group))) {
        return;
      }
      console.warn(`[mls] the peer wrote on ${mlsGroupId}, but this chat is on ${this.groupId}: the chat is split`);
      recordChatStrayMessage(this.peerPubkeyHex as string, mlsGroupId);
      await this.followPeerIfMoved(session, mlsGroupId, msg);
    } catch (e) {
      log("could not check a message from another group", mlsGroupId, e);
    }
  }

  /**
   * DM lines: the peer just typed something on `mlsGroupId`, a 1:1 group with us other than
   * the one this chat is on. If it is newer than anything they typed here, they have moved
   * (typically after starting fresh), so follow them. `markReady` re-reads the new group's
   * history and re-sends whatever they never acknowledged here.
   */
  private async followPeerIfMoved(
    session: MlsSession,
    mlsGroupId: string,
    msg: { sender: string; tags?: string[][]; createdAt: number },
  ): Promise<void> {
    const current = this.groupId;
    if (this.followInFlight || !current || !isTypedMessage(msg)) {
      return;
    }
    this.followInFlight = true;
    try {
      if (msg.createdAt <= (await this.peerLastSpokeAt(session, current))) {
        return;
      }
      if (this.closed || this.groupId !== current) {
        return;
      }
      console.warn(`[mls] following the peer from ${current} to ${mlsGroupId}, where they just wrote`);
      recordChatGroupChoice(this.peerPubkeyHex as string, "followed-peer");
      this.markReady(mlsGroupId);
    } finally {
      this.followInFlight = false;
    }
  }

  /**
   * DM lines: whether a welcome is a replay rather than the peer restarting.
   *
   * The inbox replays every welcome the relays hold (up to 24h), and a DM line used
   * to treat each one as "peer restarted, switch". A genuine restart creates its group
   * -- and so its welcome -- after everything the peer sent in the group we're on; a
   * welcome older than the peer's newest real message there predates that
   * conversation's latest activity and can't be the restart. Both timestamps are the
   * peer's own clock, so clock skew between us can't trip this. Unknown age (no
   * `welcomeCreatedAt`) or no peer messages yet: not judged a replay.
   */
  private async isReplayedDmWelcome(
    session: MlsSession,
    currentGroupId: string,
    welcomeCreatedAt: number | undefined,
  ): Promise<boolean> {
    if (welcomeCreatedAt === undefined) {
      return false;
    }
    try {
      const messages = await session.getMessages(currentGroupId);
      const peerNewest = messages
        .filter((m) => m.sender === this.peerPubkeyHex && !isAckMessage(m) && !isRoomControlMessage(m))
        .reduce((latest, m) => Math.max(latest, m.createdAt), Number.NEGATIVE_INFINITY);
      return peerNewest > welcomeCreatedAt;
    } catch (e) {
      log("could not read current group while checking a welcome's age", currentGroupId, e);
      return false;
    }
  }

  /**
   * Room lines: whether a new invite from this peer should replace the group
   * we're already in. Whether the current group has been CONFIRMED decides it,
   * not id order alone.
   *
   * The old rule — inside the glare window, the smaller group id wins — only
   * converges when both machines compare the same two invites. A stale invite
   * reaches just one of them, so it could win on one side while the other side
   * never saw it: CD kept a dead 52df9b33 over hotdog's live 79837534 that way.
   *
   *  - Confirmed: the peer has proven they're here, so a competing invite inside
   *    the glare window is a leftover or a replay — keep. Outside it, the peer
   *    genuinely rebuilt — follow.
   *  - Unconfirmed, and someone else's group: it may be a stale invite — follow.
   *    If the new one is stale instead, it goes unanswered and the timeout
   *    recovers to this one (`resolveLiveRoomGroup`).
   *  - Unconfirmed, and our own group: both sides may have built one at once
   *    (glare), and both then see both invites, so the smaller-id rule still
   *    converges. The loser is remembered: if our group still hasn't confirmed
   *    by the timeout, our invite is the one that was lost, and we follow theirs.
   *    Past the timeout, follow straight away.
   */
  private shouldFollowRoomWelcome(mlsGroupId: string): boolean {
    const current = this.groupId as string;
    const age = Date.now() - this.groupEstablishedAtMs;
    if (this.peerConfirmed) {
      if (age < GROUP_GLARE_WINDOW_MS) {
        log(`keeping confirmed group ${current}, ignoring competing welcome for ${mlsGroupId}`);
        return false;
      }
      log("peer rebuilt — switching from confirmed group to their new one", mlsGroupId);
      return true;
    }
    if (this.groupOrigin === "joined") {
      log(`current group ${current} never confirmed (possibly a stale invite) — following welcome`, mlsGroupId);
      return true;
    }
    if (age < ROOM_CONFIRM_TIMEOUT_MS && current < mlsGroupId) {
      this.ignoredWelcomeGroupId = mlsGroupId;
      log(
        `glare: keeping our group ${current}, ignoring welcome for ${mlsGroupId} ` +
          "(smaller id wins); will follow it if ours never confirms",
      );
      return false;
    }
    log(
      age < ROOM_CONFIRM_TIMEOUT_MS
        ? `glare: adopting peer's group ${mlsGroupId} over our ${current} (smaller id wins)`
        : `our group ${current} never confirmed — following peer's welcome`,
      mlsGroupId,
    );
    return true;
  }

  /**
   * Ensure this user's own key package has been published, retrying
   * indefinitely (every `KEY_PACKAGE_RETRY_MS`, while the socket is open)
   * until it's actually accepted by a relay. The publish itself is shared
   * across every open conversation's `MlsChatSocket` (AD-65 M2 phase 4) — at
   * most one publish per session, not one per conversation — so a later
   * socket's call here typically resolves instantly against an
   * already-accepted publish instead of firing a new one.
   */
  private async publishOwnKeyPackage(signer: ChatSigner): Promise<void> {
    for (let attempt = 1; !this.closed; attempt++) {
      try {
        recordChatStage(this.peerPubkeyHex ?? "", "publishing-key-package", { attempt });
        const accepted = await ensureOwnKeyPackagePublished(signer, this.relays);
        log(`own key package publish attempt ${attempt}:`, accepted ? "accepted" : "rejected by all relays, retrying");
        if (accepted) {
          return;
        }
      } catch (e) {
        log(`own key package publish attempt ${attempt} threw, retrying:`, e);
        if (!this.closed) {
          this.handlers.onError?.("MLS_SETUP_FAILED");
        }
      }
      await delay(KEY_PACKAGE_RETRY_MS);
    }
  }

  /**
   * Shared relay set for both parties: the union of both users' DM relays (both
   * sides compute the same set since both know both npubs), so key packages,
   * welcomes and group messages all land on overlapping relays. DEFAULT_RELAYS
   * is always included, not just a last-resort fallback -- a brand-new account
   * has never published a relay list (fetchDmRelays returns []), so without
   * this it would rely entirely on the peer's relay set with zero redundancy
   * of its own, and a single unreachable/rejecting relay there silently stalls
   * the whole handshake. (Per-purpose relay routing is a later refinement.)
   */
  private async resolveRelays(): Promise<string[]> {
    if (!this.resumeExisting) {
      // Room-chat lines: every participant must resolve to the exact same
      // relay set, or the initiator's publish (key package/welcome) and the
      // receiver's inbox subscription can land on non-overlapping relays and
      // the handshake hangs forever. `resolveMlsRelays`'s ranking picks
      // per-session by live latency -- exactly the kind of independent,
      // non-deterministic choice that causes that divergence -- so room-chat
      // lines use the static pool directly instead of ranking it. Also skips
      // the per-party NIP-17 relay discovery (fetchDmRelays), which costs up to
      // ~6s on a cache miss (two 3s lookups) and would only be unioned into
      // DEFAULT_RELAYS anyway.
      //
      // Trade-off worth knowing when debugging a delivery complaint: because
      // this list is never latency-ranked, a room-chat line can end up
      // routing through a slow/flaky relay for the whole session in a way a
      // 1:1 DM line (ranked below) would have dropped in favor of a faster
      // one -- so "messages are slower in room chat than in 1:1 DMs" can be
      // this, not a regression.
      return [...DEFAULT_RELAYS];
    }
    // 1:1 DM lines: discover each party's published DM relays, unioned with
    // the defaults, then rank to the fastest reachable ones. A dead relay
    // (e.g. an unreachable LAN relay) scores Infinity and is dropped;
    // rankRelays falls back to the full list if fewer than 2 relays probe
    // reachable, so this never starves the handshake of relays.
    return resolveMlsRelays([this.ownPubkeyHex as string, this.peerPubkeyHex as string], {
      fetchDmRelays,
      defaultRelays: DEFAULT_RELAYS,
    });
  }

  /**
   * Deterministic initiator = the smaller hex pubkey: that side starts fetching
   * the peer's key package immediately, minimizing duplicate-group races when
   * both sides happen to be online at once. The other side isn't left waiting
   * passively forever, though — after `SELF_PROMOTION_DELAY_MS` with no welcome,
   * it self-promotes into the exact same fetch/create/welcome loop. This is what
   * makes first contact with a brand-new peer work regardless of which side of
   * the pubkey comparison either party lands on: without it, a client whose
   * pubkey happens to be "larger" than a lawyer they've never talked to could
   * never have their message delivered, since nothing would ever construct a
   * socket on the lawyer's side for that unknown peer.
   *
   * No fixed give-up: the peer may open the chat well after we do (their own
   * relay-resolution + key-package publish can legitimately take a few
   * seconds), and there is no persistence (M2 deferred) to resume from later —
   * so this session's only chance to connect is to keep trying. `onError` fires
   * once as a soft timeout signal, not a stop condition, for whichever side
   * ends up running the loop (immediately, or after self-promoting).
   */
  private async establishGroup(): Promise<void> {
    if (!this.session || !this.peerPubkeyHex || !this.ownPubkeyHex || this.establishing) {
      return;
    }
    this.establishing = true;
    try {
      await this.runEstablishGroup();
    } finally {
      this.establishing = false;
    }
  }

  private async runEstablishGroup(): Promise<void> {
    if (!this.session || !this.peerPubkeyHex || !this.ownPubkeyHex) {
      return;
    }
    const isInitiator = this.ownPubkeyHex < this.peerPubkeyHex;
    if (!isInitiator && !this.catchUp) {
      log("not the deterministic initiator; waiting", SELF_PROMOTION_DELAY_MS, "ms before self-promoting");
      recordChatStage(this.peerPubkeyHex, "awaiting-invite");
      await delay(SELF_PROMOTION_DELAY_MS);
      if (this.closed || this.groupId) {
        return; // welcome already arrived via inbox — nothing to do
      }
      log("no welcome yet; self-promoting to active fetcher/creator");
    }

    const startedAt = Date.now();
    let timedOut = false;
    for (let attempt = 1; !this.closed && !this.groupId; attempt++) {
      // Let the fetch itself short-circuit as soon as a non-stale package
      // arrives, instead of always waiting out its EOSE timeout. The post-fetch
      // stale re-check below stays as a guard (belt and suspenders).
      const maxAgeS = this.resumeExisting && CHAT_OFFLINE_DELIVERY ? DM_KEY_PACKAGE_MAX_AGE_S : STALE_KEY_PACKAGE_MAX_AGE_S;
      const minCreatedAtSec = Math.floor(Date.now() / 1000) - maxAgeS;
      const devices = this.resumeExisting && CHAT_MULTI_DEVICE ? await this.fetchRoomDevices(minCreatedAtSec) : null;
      const fetched = devices
        ? (devices[0] ?? null)
        : await fetchPeerKeyPackage(this.peerPubkeyHex, this.relays, undefined, minCreatedAtSec);
      const ageS = fetched ? Math.round(Date.now() / 1000 - fetched.createdAt) : null;
      const stale = fetched !== null && ageS !== null && ageS > maxAgeS;
      log(
        `fetch peer key package attempt ${attempt}:`,
        !fetched ? "not found yet" : stale ? `found but STALE (age ${ageS}s), ignoring` : "found",
      );
      recordChatStage(this.peerPubkeyHex, "fetching-peer-key-package", { attempt, stale });
      if (fetched && !stale) {
        // Re-check right before creating: a welcome may have arrived from the
        // true initiator (or, for the self-promoted case, from whichever side
        // got there first) while this fetch was in flight — markReady() runs
        // asynchronously off the inbox listener, independent of this loop's
        // own turn. Creating a now-redundant group here is exactly the
        // duplicate-group race this guard exists to shrink.
        if (this.closed || this.groupId) {
          return;
        }
        recordChatStage(this.peerPubkeyHex, "creating-group");
        let group: MlsGroup;
        try {
          group = devices
            ? await this.session.createGroupWithMembers(
                devices.map((d) => d.eventJson),
                this.relays,
                "dm",
              )
            : await this.session.createGroup(fetched.eventJson, this.relays, this.resumeExisting ? "dm" : "room");
        } catch (e) {
          // An older key is likelier to be unusable. Uncaught, this rejected the whole loop and
          // the chat never connected until a reload.
          console.warn("[mls] could not build a room from the peer's key package; retrying", e);
          await delay(KEY_PACKAGE_RETRY_MS);
          continue;
        }
        await this.adoptBuiltRoom(group, devices, ageS);
        return;
      }
      if (!timedOut && Date.now() - startedAt > HANDSHAKE_TIMEOUT_MS) {
        timedOut = true;
        // Not recorded as "failed": the loop keeps retrying, and the
        // classifier derives its own "overdue" verdict from elapsed time.
        this.handlers.onError?.("MLS_HANDSHAKE_TIMEOUT");
      }
      await delay(KEY_PACKAGE_RETRY_MS);
    }
  }

  /** Takes a room this socket just built: records it, moves the chat there and sends the invitations. */
  private async adoptBuiltRoom(group: MlsGroup, devices: DeviceKeyPackage[] | null, ageS: number | null): Promise<void> {
    const peerHex = this.peerPubkeyHex as string;
    log("group created", group.mlsGroupId);
    if (this.resumeExisting) {
      console.warn(`[mls] built a new 1:1 room ${group.mlsGroupId} with ${peerHex.slice(0, 8)}…`);
      recordChatGroupChoice(peerHex, "created");
      this.dmBuiltGroupId = group.mlsGroupId;
      this.dmBuiltFromLiveKey = ageS !== null && ageS <= STALE_KEY_PACKAGE_MAX_AGE_S;
      if (this.ownNpub) {
        void putCachedCreatedGroup(this.ownNpub, peerHex, {
          groupId: group.mlsGroupId,
          at: Math.floor(Date.now() / 1000),
          liveKey: this.dmBuiltFromLiveKey,
        });
      }
    }
    recordChatStage(peerHex, "creating-group", { groupId: group.mlsGroupId });
    this.markReady(group.mlsGroupId, "created"); // registers this group's listener + refreshes the shared inbox
    if (this.resumeExisting && devices && this.ownNpub) {
      // Every live device of both people is in it now, so any invitation that left this one out is settled.
      void markLeftOutAnswered(this.ownNpub, peerHex, Number.MAX_SAFE_INTEGER);
      void putRoomDevices(this.ownNpub, peerHex, { groupId: group.mlsGroupId, deviceIds: peerDeviceIds(devices, peerHex) });
    }
    // One per person: every invitation from one build holds the same Welcome, which all of
    // that person's devices join from.
    const invitations: [rumor: string, to: string][] = [[group.welcomeRumors[0], peerHex]];
    const firstOwn = devices?.findIndex((d) => d.pubkey === this.ownPubkeyHex) ?? -1;
    if (firstOwn >= 0) invitations.push([group.welcomeRumors[firstOwn], this.ownPubkeyHex as string]);
    await Promise.all(invitations.map(([rumor, to]) => this.sendInvitation(rumor, to)));
    if (this.resumeExisting && devices && this.ownNpub) {
      // Every live device of both people is in it now, so any invitation that left this one out is settled.
      void markLeftOutAnswered(this.ownNpub, this.peerPubkeyHex as string, Number.MAX_SAFE_INTEGER);
    }
  }

  /**
   * DM lines: the other person built a room this device is not in (the phone app invites one
   * device per person), so everything written here reaches nobody and nothing they write
   * reaches this device. Only this device can fix that, by building a newer room with every live
   * device of both people. Skipped if they have written here since inviting, because then this
   * room still works for them. Replays of the same invitation are settled by the stored record.
   */
  private async answerLeftOutInvitation(): Promise<void> {
    const session = this.session;
    const peerHex = this.peerPubkeyHex;
    const ownNpub = this.ownNpub;
    if (!this.resumeExisting || !CHAT_MULTI_DEVICE || this.closed || this.rebuildInFlight || !session || !peerHex || !ownNpub) {
      return;
    }
    const current = this.groupId;
    if (!current) return; // no room yet: building one already includes every device
    this.rebuildInFlight = true;
    try {
      const record = await getLeftOut(ownNpub, peerHex);
      if (!record || record.answered || this.closed) return;
      if (record.at <= (await this.peerLastSpokeAt(session, current))) {
        await markLeftOutAnswered(ownNpub, peerHex, record.at);
        return;
      }
      const maxAgeS = CHAT_OFFLINE_DELIVERY ? DM_KEY_PACKAGE_MAX_AGE_S : STALE_KEY_PACKAGE_MAX_AGE_S;
      const devices = await this.fetchRoomDevices(Math.floor(Date.now() / 1000) - maxAgeS);
      if (this.closed || this.groupId !== current) return;
      if (devices.length === 0) {
        log("left out of the peer's room, but they have no live key yet; trying again next time");
        return;
      }
      console.warn(`[mls] the other person's room ${current} does not include this device; building one that does`);
      recordChatStage(peerHex, "creating-group");
      let group: MlsGroup;
      try {
        group = await session.createGroupWithMembers(
          devices.map((d) => d.eventJson),
          this.relays,
          "dm",
        );
      } catch (e) {
        console.warn("[mls] could not build a room with every device; will try again next time", e);
        return;
      }
      await this.adoptBuiltRoom(group, devices, Math.round(Date.now() / 1000 - devices[0].createdAt));
    } finally {
      this.rebuildInFlight = false;
    }
  }

  /**
   * DM lines: the other person has a device the current room wasn't built with, typically a phone
   * that reinstalled the app. The reinstall deleted the keys that room was built for, so nothing
   * written there reaches them, and a client can't start a new conversation to fix it. So this side
   * builds a room with every live device. The room itself doesn't say which devices it holds, so
   * the first check of a room it didn't build only records the devices live at that moment.
   */
  private async answerNewPeerDevice(): Promise<void> {
    const session = this.session;
    const peerHex = this.peerPubkeyHex;
    const ownNpub = this.ownNpub;
    const current = this.groupId;
    if (!this.resumeExisting || !CHAT_MULTI_DEVICE || this.closed || this.rebuildInFlight || !session || !peerHex || !ownNpub || !current) {
      return;
    }
    this.rebuildInFlight = true;
    try {
      const maxAgeS = CHAT_OFFLINE_DELIVERY ? DM_KEY_PACKAGE_MAX_AGE_S : STALE_KEY_PACKAGE_MAX_AGE_S;
      const devices = await this.fetchRoomDevices(Math.floor(Date.now() / 1000) - maxAgeS);
      if (this.closed || this.groupId !== current) return;
      // Nothing to compare with yet; recording an empty list would make the next key look new.
      const peerIds = peerDeviceIds(devices, peerHex);
      if (peerIds.length === 0) return;
      const record = await getRoomDevices(ownNpub, peerHex);
      if (!record || record.groupId !== current) {
        await putRoomDevices(ownNpub, peerHex, { groupId: current, deviceIds: peerIds });
        return;
      }
      if (peerIds.every((id) => record.deviceIds.includes(id))) return;
      console.warn(`[mls] ${peerHex.slice(0, 8)}… has a device room ${current} was not built with; building one that does`);
      recordChatStage(peerHex, "creating-group");
      const lastSpoke = await this.peerLastSpokeAt(session, current);
      let group: MlsGroup;
      try {
        group = await session.createGroupWithMembers(
          devices.map((d) => d.eventJson),
          this.relays,
          "dm",
        );
      } catch (e) {
        console.warn("[mls] could not build a room with the other person's new device; will try again on the next check", e);
        return;
      }
      if (this.closed || this.groupId !== current) return;
      // Anything older most likely reached their old install. Their phone never sends receipts, so
      // the usual rule would re-send, and notify, up to MAX_ABANDONED_RESEND messages they already saw.
      this.resendOnlyAfterSec = lastSpoke;
      await this.adoptBuiltRoom(group, devices, Math.round(Date.now() / 1000 - devices[0].createdAt));
    } finally {
      this.resendOnlyAfterSec = null;
      this.rebuildInFlight = false;
    }
  }

  /**
   * Every live device of both people, for a new 1:1 room: the other person's first, newest
   * first, then this person's other devices. Empty while the other person has no key, so the
   * caller waits exactly as it does for a single key.
   */
  private async fetchRoomDevices(minCreatedAtSec: number): Promise<DeviceKeyPackage[]> {
    const peer = this.peerPubkeyHex as string;
    const keys = await fetchDeviceKeyPackages([peer, this.ownPubkeyHex as string], this.relays, undefined, {
      minCreatedAtSec,
      skipDeviceId: getOwnDeviceId(),
    });
    const theirs = keys.filter((k) => k.pubkey === peer).sort((a, b) => b.createdAt - a.createdAt);
    return theirs.length ? [...theirs, ...keys.filter((k) => k.pubkey !== peer)] : [];
  }

  private async sendInvitation(rumor: string, to: string): Promise<void> {
    // Welcomes carry the group's ratchet tree and are large — a single relay
    // rejection (e.g. size limit) would leave the peer unable to join, so
    // retry until at least one relay accepts, checking the real result.
    for (let w = 1; !this.closed; w++) {
      let accepted = false;
      try {
        accepted = await sendWelcome(rumor, to, this.signer as ChatSigner, this.relays);
      } catch (e) {
        // The extension refused or ignored sealing it: the signer is paused (no new prompts),
        // so this loop just waits out "Try again" at the usual retry pace.
        log(`welcome send attempt ${w} could not be sealed, retrying:`, e);
      }
      log(`welcome send attempt ${w}:`, accepted ? "accepted" : "rejected by all relays, retrying");
      recordChatStage(this.peerPubkeyHex as string, "sending-welcome", { attempt: w });
      if (accepted) {
        return;
      }
      await delay(KEY_PACKAGE_RETRY_MS);
    }
  }

  /**
   * `origin` says whether we built this group or joined someone else's; only
   * room lines use it (see `groupOrigin`).
   */
  private markReady(groupId: string, origin: "created" | "joined" = "joined", carryOverFrom?: string): void {
    if (this.closed || this.groupId === groupId) {
      return;
    }
    const previousGroupId = this.groupId;
    // Switching away from a previously-resolved group (peer restarted and
    // welcomed us into a new one) — drop the stale listener first, or the
    // guard below would see `unregisterGroup` already set and skip
    // registering the new group entirely, leaving us listening to nothing
    // the peer still sends to.
    if (this.unregisterGroup) {
      this.unregisterGroup();
      this.unregisterGroup = null;
    }
    this.groupId = groupId;
    this.groupEstablishedAtMs = Date.now();
    // A DM line is open the moment it has a group. A room line only once the
    // peer answers in it — see ROOM_HELLO_TAG and `beginRoomConfirmation`.
    if (this.resumeExisting) {
      recordChatStage(this.peerPubkeyHex ?? "", "open", { groupId });
    }
    if (this.sharedInbox && !this.unregisterGroup) {
      this.unregisterGroup = this.sharedInbox.registerGroupListener(groupId, {
        onMessage: (m) => {
          log(
            `group message received: "${m.content}", createdAt=${m.createdAt} (${new Date(m.createdAt * 1000).toLocaleTimeString()})`,
            m,
          );
          // Ack markers are never real chat entries -- see ACK_OF_TAG. Gated on
          // resumeExisting since this listener is shared with room-chat lines
          // (registered unconditionally by markReady), which must never send or
          // react to acks at all.
          // Room challenge traffic is never a chat entry either. Our own echo is
          // ignored; the peer's is answered or credited.
          if (!this.resumeExisting && isRoomControlMessage(m)) {
            if (m.sender === this.peerPubkeyHex) {
              this.handleRoomControl(groupId, m.tags ?? []);
            }
            return;
          }
          // A DM line never shows room challenge traffic either. The PEER sending some
          // here means this may be a video-room line's group that the welcome check
          // couldn't recognise yet (a pre-kind group joined with no history) -- re-check
          // it now the challenge is in its history, and move off it if so.
          if (this.resumeExisting && isRoomControlMessage(m)) {
            if (m.sender === this.peerPubkeyHex) {
              void this.recheckDmGroup(groupId);
            }
            return;
          }
          if (this.resumeExisting && isAckMessage(m)) {
            if (m.sender === this.peerPubkeyHex) {
              // Every matching tag, not just the first -- the peer's ack can batch several
              // targets into one event (see sendAck), so crediting only the first would
              // silently drop the rest as still-undelivered forever.
              for (const t of m.tags ?? []) {
                if (t[0] !== ACK_OF_TAG || !t[1]) continue;
                this.deliveredMessageIds.add(t[1]);
                this.handlers.onAck?.(t[1]);
              }
            }
            return;
          }
          const chatMessage = mlsToChatMessage(m);
          // A room line never renders an entry with nothing in it. Nothing the
          // composer sends is empty, so a blank one is control traffic of a kind
          // this build doesn't know — without this, a newer peer's protocol
          // message would show up here as an empty bubble.
          if (!this.resumeExisting && !chatMessage.body.trim() && !chatMessage.attachments?.length) {
            log("dropping an empty room message (unrecognised control traffic)", m.tags);
            return;
          }
          this.handlers.onMessage?.(chatMessage);
          if (this.resumeExisting && m.sender === this.peerPubkeyHex) {
            // Canonical id -- resent-of is already resolved by mlsToChatMessage, so a
            // redelivery's ack still names the ORIGINAL sender's own bookkeeping id.
            this.sendAck([String(chatMessage.id)]);
          }
        },
        onError: (code) => {
          log("inbox error", code);
          this.handlers.onError?.(code);
        },
      });
      void this.sharedInbox.refresh();
    }
    if (this.resumeExisting) {
      this.openAndFlush();
    } else {
      this.beginRoomConfirmation(groupId, origin);
    }
    // Room-chat lines (resumeExisting: false) never replay history — this
    // conversation is meant to start genuinely empty every join, not surface
    // whatever an abandoned prior group happened to contain. They also never
    // record an active-group pointer: a room line deliberately starts a fresh
    // group every join, so a pointer would only ever name a group it will
    // never resume (and would fight the DM line's own pointer for this peer).
    if (this.resumeExisting) {
      if (this.ownNpub) {
        void putCachedActiveGroupId(this.ownNpub, this.peerPubkeyHex as string, groupId);
      }
      void this.replayAndRecover(groupId, previousGroupId ?? carryOverFrom ?? null);
    }
  }

  /**
   * DM lines: moves off `groupId` if it turns out to be a video-room line's group
   * (see `isRoomGroupForThisDm`), onto the real conversation -- or starts one if
   * there is none. Re-checks rather than reacting to the challenge itself, so a
   * genuine conversation that an older build's room line challenged into (it
   * carries the peer's receipts) is never abandoned. Nothing is carried over: the
   * group being left holds room chat.
   */
  private async recheckDmGroup(groupId: string): Promise<void> {
    if (this.dmRecheckInFlight || this.closed || this.groupId !== groupId || !this.session || !this.ownPubkeyHex) {
      return;
    }
    this.dmRecheckInFlight = true;
    const session = this.session;
    const ownPubkeyHex = this.ownPubkeyHex;
    try {
      const group = await this.groupMatchesPeer(session, ownPubkeyHex, groupId);
      if (!group || !(await this.isRoomGroupForThisDm(session, group))) {
        return;
      }
      if (this.closed || this.groupId !== groupId) {
        return;
      }
      console.warn(`[mls] leaving ${groupId}: the peer uses it as a video-room chat line, so it isn't this conversation`);
      this.unregisterGroup?.();
      this.unregisterGroup = null;
      this.groupId = null;
      const next = await this.resolveResumableGroup(session, ownPubkeyHex);
      if (this.closed || this.groupId) {
        return;
      }
      if (next) {
        this.markReady(next.groupId, "joined", next.carryOverFrom);
      } else {
        void this.establishGroup();
      }
    } catch (e) {
      log("could not re-check group", groupId, e);
    } finally {
      this.dmRecheckInFlight = false;
    }
  }

  /**
   * Replay this group's history, then redeliver anything the peer never got
   * from the group we just switched away from.
   *
   * Sequential, not concurrent: the replay is what the user is waiting to see,
   * and running it first means it reads the new group's store *before* any
   * resend commits a copy into it — so the two can't race over the same
   * message the way they used to (that race is what `loadHistory`'s
   * unconfirmed-own-message filter exists to absorb).
   */
  private async replayAndRecover(groupId: string, previousGroupId: string | null): Promise<void> {
    const resendAfterSec = this.resendOnlyAfterSec ?? Number.NEGATIVE_INFINITY;
    this.resendOnlyAfterSec = null;
    let abandonedGroupId = previousGroupId && previousGroupId !== groupId ? previousGroupId : null;
    // Leaving a video-room line's group (this socket had been wrongly sitting in one)
    // carries nothing over: its contents are room chat, and resending our own lines
    // from it would post room conversation into this 1:1 one.
    if (abandonedGroupId && this.session && this.ownPubkeyHex) {
      const previous = await this.groupMatchesPeer(this.session, this.ownPubkeyHex, abandonedGroupId).catch(() => null);
      if (previous && (await this.isRoomGroupForThisDm(this.session, previous))) {
        log("carrying nothing over from", abandonedGroupId, "-- it is a video-room chat group");
        abandonedGroupId = null;
      }
    }
    let undelivered: MlsMessage[] = [];
    if (abandonedGroupId) {
      try {
        undelivered = await this.collectUndeliveredOwnMessages(abandonedGroupId, resendAfterSec);
      } catch (e) {
        log("failed to inspect abandoned group for undelivered messages", abandonedGroupId, e);
      }
    }
    try {
      await this.loadHistory(groupId, abandonedGroupId);
      await this.resendUndelivered(undelivered, abandonedGroupId);
    } finally {
      this.handlers.onRecovered?.();
    }
  }

  /** RESENT_OF_TAG-resolved id: a message's original identity, whether or not it is
   * itself a redelivery. Shared by `resendUndelivered` and the ack bookkeeping below,
   * instead of duplicating the tag lookup in both places. */
  private canonicalId(m: { id: string; tags?: string[][] }): string {
    return m.tags?.find((t) => t[0] === RESENT_OF_TAG)?.[1] || m.id;
  }

  /** Ack-of tag targets found in messages from `sender` within one array -- i.e.
   * which of `sender`'s own messages does THIS side's ack log claim to have
   * acknowledged. */
  private extractAckTargets(messages: { sender: string; tags?: string[][] }[], sender: string): Set<string> {
    const ids = new Set<string>();
    for (const m of messages) {
      if (m.sender !== sender) continue;
      // Every matching tag, not just the first -- an ack event can now batch several
      // ack-of targets into one (see sendAck), so a single message here can legitimately
      // acknowledge many of ours at once.
      for (const t of m.tags ?? []) {
        if (t[0] === ACK_OF_TAG && t[1]) ids.add(t[1]);
      }
    }
    return ids;
  }

  /** Fires `onOpen` once, then publishes anything queued while not ready. */
  private openAndFlush(): void {
    if (!this.opened) {
      this.opened = true;
      this.handlers.onOpen?.();
    }
    if (this.pending.length > 0) {
      const queued = this.pending;
      this.pending = [];
      queued.forEach(({ text, attachments, sentAtSecs, onPublished }) =>
        this.publish(text, attachments, sentAtSecs, undefined, onPublished),
      );
    }
  }

  /**
   * Room lines: starts proving the peer is in `groupId` with us. Sends a fresh
   * challenge now and every ROOM_HELLO_INTERVAL_MS until they answer it, and
   * arms the timeout that drops the group if they never do. Nothing is opened
   * or flushed until then.
   */
  private beginRoomConfirmation(groupId: string, origin: "created" | "joined"): void {
    this.stopRoomConfirmation();
    this.peerConfirmed = false;
    this.groupOrigin = origin;
    const nonce = crypto.randomUUID();
    this.helloNonce = nonce;
    recordChatStage(this.peerPubkeyHex ?? "", "confirming", { groupId });
    log(`room line: confirming peer in ${origin} group`, groupId);
    this.sendRoomHello(groupId);
    this.helloTimer = setInterval(() => this.sendRoomHello(groupId), ROOM_HELLO_INTERVAL_MS);
    this.confirmTimer = setTimeout(() => void this.onRoomConfirmTimeout(groupId), ROOM_CONFIRM_TIMEOUT_MS);
  }

  /** Sends the current challenge into `groupId`, unless it no longer needs one. */
  private sendRoomHello(groupId: string): void {
    if (this.closed || this.peerConfirmed || this.groupId !== groupId || !this.helloNonce) return;
    this.sendRoomControl(groupId, [[ROOM_HELLO_TAG, this.helloNonce]]);
  }

  private stopRoomConfirmation(): void {
    if (this.helloTimer) {
      clearInterval(this.helloTimer);
      this.helloTimer = null;
    }
    if (this.confirmTimer) {
      clearTimeout(this.confirmTimer);
      this.confirmTimer = null;
    }
  }

  /** The peer's challenge traffic on `groupId`'s listener. */
  private handleRoomControl(groupId: string, tags: string[][]): void {
    if (this.closed || this.groupId !== groupId) {
      return;
    }
    for (const t of tags) {
      if (!t[1]) continue;
      if (t[0] === ROOM_HELLO_TAG) {
        // Answered every time, not once: their loop repeats until one of our
        // answers lands, so a lost answer costs one round, not the line.
        // While we're unconfirmed ourselves, our own challenge rides along in
        // the same message: the peer is demonstrably here right now, so there's
        // no reason to wait for our next (possibly slowed) round.
        const reply = [[ROOM_HELLO_ACK_TAG, t[1]]];
        if (!this.peerConfirmed && this.helloNonce) reply.push([ROOM_HELLO_TAG, this.helloNonce]);
        this.sendRoomControl(groupId, reply);
      } else if (t[0] === ROOM_HELLO_ACK_TAG && t[1] === this.helloNonce) {
        this.confirmPeer(groupId);
      }
    }
  }

  private confirmPeer(groupId: string): void {
    if (this.peerConfirmed) {
      return;
    }
    this.peerConfirmed = true;
    this.ignoredWelcomeGroupId = null;
    this.stopRoomConfirmation();
    log("room line: peer confirmed in group", groupId);
    recordChatStage(this.peerPubkeyHex ?? "", "open", { groupId });
    this.openAndFlush();
  }

  /**
   * The peer never answered in `groupId`. A group someone ELSE built that no one
   * answers in is a stale invite: it is retired, so nothing adopts it again, and
   * the line recovers — to the competing invite it passed over, else to another
   * group this session joined with the peer, else by starting the handshake
   * again. A group WE built is kept (the peer may just not have joined yet),
   * unless the peer has meanwhile invited us into theirs, which means ours was
   * the invite that got lost.
   */
  private async onRoomConfirmTimeout(groupId: string): Promise<void> {
    this.confirmTimer = null;
    if (this.closed || this.peerConfirmed || this.groupId !== groupId || !this.session || !this.ownPubkeyHex) {
      return;
    }
    const fallback = this.ignoredWelcomeGroupId;
    if (this.groupOrigin === "created" && !fallback) {
      // Keep challenging, but slowly: a peer who never joins (closed tab, old
      // build) must not cost a relay publish every 3s for the rest of the call.
      // A peer who does join sends their own challenge, which our reply answers
      // with ours straight away (see `handleRoomControl`), so this slower pace
      // doesn't delay a late joiner.
      log(`room line: peer hasn't joined our group ${groupId} yet; still waiting, challenging less often`);
      if (this.helloTimer) clearInterval(this.helloTimer);
      this.helloTimer = setInterval(() => this.sendRoomHello(groupId), ROOM_HELLO_SLOW_INTERVAL_MS);
      return;
    }
    log(
      this.groupOrigin === "joined"
        ? `room line: dropping ${groupId} — no answer in ${ROOM_CONFIRM_TIMEOUT_MS / 1000}s, so it's a stale invite`
        : `room line: our group ${groupId} was never joined; following the peer's invite instead`,
    );
    this.stopRoomConfirmation();
    retireRoomGroup(groupId);
    this.unregisterGroup?.();
    this.unregisterGroup = null;
    this.groupId = null;
    this.helloNonce = null;
    this.ignoredWelcomeGroupId = null;
    recordChatGhostDropped(this.peerPubkeyHex ?? "");

    const session = this.session;
    const ownPubkeyHex = this.ownPubkeyHex;
    // Caught, not left to reject: this runs from a timer with the group already
    // cleared, so a throw here would strand the line with no group and nothing
    // left to recover it. Falling through still converges.
    const fallbackGroup =
      fallback && !retiredRoomGroupIds.has(fallback)
        ? await this.groupMatchesPeer(session, ownPubkeyHex, fallback).catch((e) => {
            log("could not check the passed-over invite's group:", e);
            return null;
          })
        : null;
    const fallbackUsable = !!fallbackGroup && isRoomName(fallbackGroup);
    if (fallback && fallbackUsable) {
      if (!this.closed && !this.groupId) this.markReady(fallback, "joined");
      return;
    }
    const live = await this.resolveLiveRoomGroup(session, ownPubkeyHex);
    if (this.closed || this.groupId) {
      return;
    }
    if (live) {
      log("room line: trying another group this session joined with the peer", live);
      this.markReady(live, "joined");
      return;
    }
    void this.establishGroup();
  }

  /**
   * Fire-and-forget challenge traffic, modelled on `sendAck`: never calls
   * `onError`, so a hiccup here can't fail a real send. Targets `groupId`
   * explicitly rather than the current group, so a late send can't land in a
   * group the line has since moved to.
   */
  private sendRoomControl(groupId: string, tags: string[][]): void {
    if (!this.session) {
      return;
    }
    this.session
      .createMessage(groupId, "", JSON.stringify(tags), undefined)
      .then((eventJson) => sendGroupMessage(eventJson, this.relays))
      .then((ok) => {
        if (!ok) log("room control publish rejected by all relays", tags[0]?.[0]);
      })
      .catch((e) => log("room control publish threw", tags[0]?.[0], e));
  }

  /**
   * Acknowledges one or more peer-authored messages, in a single event, so their client can
   * flip them to "delivered" (see `deliveredMessageIds`, `ACK_OF_TAG`). Batched rather than
   * one `createMessage` call per id: each call triggers a full MLS engine-state export +
   * IndexedDB persist (`withPersistence` in `mlsEngineShared.ts`), and `loadHistory`'s
   * retroactive-ack scan can otherwise find a long backlog of unacked messages at once (P9) --
   * one event covering all of them avoids firing that many concurrent engine mutations.
   * Deliberately NOT built on `publish()`: a failed/rejected ack must never call
   * `handlers.onError` -- `useChat.ts`'s error handler blindly fails the FIRST "sending"
   * message in the whole conversation, and a hiccup acking the PEER's message(s) must not fail
   * our OWN unrelated in-flight send. Fire-and-forget, no retry loop of its own -- but the ack
   * event's id is tracked in `unconfirmedMessageIds` exactly like a real message's (added
   * here, deleted on relay accept), so a rejected ack is NOT treated as delivered by
   * `loadHistory`'s retroactive-ack scan (see the `isUnconfirmedOwnMessage` filter there) --
   * if this socket gets another chance to run that scan later in the same session (e.g. the
   * peer restarts and we switch groups), every id in this batch is retried together instead
   * of being silently lost. This does not survive a full page reload -- a fresh socket's
   * `unconfirmedMessageIds` starts empty, the same limitation real messages already have --
   * since there's no relay-visible ground truth for "was my ack itself received" to
   * reconstruct after that.
   */
  private sendAck(originalIds: string[]): void {
    if (!this.session || !this.groupId || originalIds.length === 0) {
      return;
    }
    const tagsJson = JSON.stringify(originalIds.map((id) => [ACK_OF_TAG, id]));
    this.session
      .createMessage(this.groupId, "", tagsJson, undefined)
      .then((eventJson) => {
        let eventId: string | null = null;
        try {
          eventId = (JSON.parse(eventJson) as { id?: string }).id ?? null;
        } catch {
          // Ignored -- see the analogous parse in publish(); this only costs
          // the confirmation-tracking for this one ack, not the ack itself.
        }
        if (eventId) this.unconfirmedMessageIds.add(eventId);
        return sendGroupMessage(eventJson, this.relays).then((ok) => ({ ok, eventId }));
      })
      .then(({ ok, eventId }) => {
        if (!ok) {
          log("ack publish rejected by all relays for", originalIds);
        } else if (eventId) {
          this.unconfirmedMessageIds.delete(eventId);
        }
      })
      .catch((e) => log("ack publish threw for", originalIds, e));
  }

  /**
   * Our own messages in an abandoned group the peer never acknowledged, so
   * `resendUndelivered` can redeliver them into the group that superseded it.
   *
   * Delivery is decided per message, from ground truth: an own message counts as
   * delivered iff the peer sent back a matching `ack-of` for its canonical id (see
   * `canonicalId` -- a resend's ack always targets the original id, so a resend
   * that itself gets abandoned again is still tracked correctly). No group-level
   * trust decision is needed:
   *
   *  - A group the peer never actually joined (dead key material after both sides
   *    wipe local state) never produces a single ack for anything in it, regardless
   *    of how many relay accepts its messages collected -- every message in it is,
   *    correctly, undelivered.
   *  - A group that worked fine but the peer just hadn't replied yet: every message
   *    they actually received got acked automatically (`markReady`'s live listener,
   *    or `loadHistory`'s retroactive scan) the moment their client saw it, whether
   *    or not they ever typed a reply -- so nothing here gets resent.
   *  - This is strictly MORE precise than the old peer-ever-posted-anything
   *    heuristic this method used to use: a peer who acked most messages then went
   *    offline right before one more arrived is now correctly identified as having
   *    that ONE message undelivered -- the old heuristic would have trusted the
   *    group-wide relay-accept signal for all of them the moment it saw ANY peer
   *    activity, silently losing this one.
   *
   * Being wrong in the redelivering direction is cheap: a resend preserves the
   * original message's identity (`RESENT_OF_TAG`), so a peer who already has the
   * message dedups the copy away rather than showing it twice. But it is not FREE
   * -- an unnecessary resend still visibly re-flashes/reorders a message the peer
   * already read, so this is a real design goal here, not an afterthought excused
   * by the dedup safety net.
   *
   * Messages with files are included: `resendUndelivered` re-locks each file for the new
   * group. Only messages WE sent -- resending something the peer sent US back to them is
   * pointless, they already have it.
   */
  private async collectUndeliveredOwnMessages(
    abandonedGroupId: string,
    afterSec = Number.NEGATIVE_INFINITY,
  ): Promise<MlsMessage[]> {
    if (!this.session || this.closed || !this.ownPubkeyHex) {
      return [];
    }
    const messages = await this.session.getMessages(abandonedGroupId);
    this.extractAckTargets(messages, this.peerPubkeyHex as string).forEach((id) =>
      this.deliveredMessageIds.add(id),
    );
    // Checks specifically for an `imeta` tag, not "any tag" -- a bare RESENT_OF_TAG must not
    // disqualify a message from being resent again (a redelivery can itself land in a group
    // that later gets abandoned).
    const hasAttachment = (m: MlsMessage) => (m.tags ?? []).some((t) => t[0] === "imeta");
    const ownUnacked = messages.filter(
      (m) =>
        m.sender === this.ownPubkeyHex &&
        m.createdAt > afterSec &&
        (m.content.trim().length > 0 || hasAttachment(m)) &&
        !isAckMessage(m) &&
        !this.deliveredMessageIds.has(this.canonicalId(m)),
    );
    const undelivered = ownUnacked
      // getMessages returns newest-first; resend oldest-first so publishing order
      // matches the original send order too (each one also carries its own
      // original createdAt -- see resendUndelivered -- so this ordering is
      // belt-and-suspenders, not the only thing preserving it).
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-MAX_ABANDONED_RESEND);
    if (undelivered.length > 0) {
      log(`${undelivered.length} own message(s) in abandoned group ${abandonedGroupId} were never acknowledged by the peer`);
    }
    return undelivered;
  }

  /**
   * Republish `messages` into the current group, each tagged as a redelivery
   * of its original event (see `RESENT_OF_TAG`) and carrying its ORIGINAL send
   * time -- a resend is a delivery-recovery mechanism, not a new message, so
   * it should neither look newly-sent nor read as a second message.
   *
   * Spaced out with a short delay between each publish so a burst of
   * genuinely-undelivered messages doesn't trigger the same relay
   * rate-limiting a rapid manual resend would.
   */
  private async resendUndelivered(messages: MlsMessage[], abandonedGroupId: string | null): Promise<void> {
    if (messages.length === 0 || this.closed) {
      return;
    }
    log(`resending ${messages.length} undelivered own message(s) into group`, this.groupId);
    let toldAboutAFile = false;
    for (const m of messages) {
      if (this.closed) {
        return;
      }
      let attachments: ChatAttachment[] | undefined;
      const fileTags = (m.tags ?? []).filter((t) => t[0] === "imeta");
      if (fileTags.length > 0) {
        try {
          attachments = await Promise.all(fileTags.map((tag) => this.relockFile(tag, abandonedGroupId)));
        } catch (e) {
          // console.warn so it reaches the support-ticket log buffer. Not sent without its file:
          // a caption arriving alone would read as if the file were never meant to be there.
          console.warn(`[mls] a file in message ${m.id} could not be sent again into the new room`, e);
          if (!toldAboutAFile) {
            toldAboutAFile = true;
            showAlert(
              "A file you sent couldn't be delivered after the other person signed back in. Please send it again.",
              "warning",
            );
          }
          continue;
        }
        if (this.closed) {
          return;
        }
      }
      // A message that is itself already a redelivery keeps pointing at the
      // FIRST event id, so repeated recoveries all collapse onto one message
      // rather than forming a chain of near-duplicates. The eventual ack for
      // THIS resend (once the peer actually receives it) will also name
      // `originalId`, not the resend's own new event id -- mlsToChatMessage
      // resolves resent-of back to originalId before the recipient's sendAck
      // ever runs, so this needs no special-casing beyond canonicalId.
      const originalId = this.canonicalId(m);
      this.publish(m.content, attachments, m.createdAt, originalId);
      await delay(RESEND_THROTTLE_MS);
    }
  }

  /**
   * A file from the abandoned group, locked again for the current one: the encrypted copy is
   * downloaded, opened with the old group's keys (still on this device; only the other side
   * lost them) and uploaded again under the new group's.
   */
  private async relockFile(tag: string[], abandonedGroupId: string | null): Promise<ChatAttachment> {
    const old = parseImetaTag(tag);
    const signer = this.signer;
    const session = this.session;
    const groupId = this.groupId;
    const peerHex = this.peerPubkeyHex;
    if (!old || !signer || !session || !groupId || !peerHex || !abandonedGroupId) {
      throw new Error("can't re-send this file here");
    }
    const ciphertext = await fetchEncryptedBlob(old.url, CHAT_BLOSSOM_URL, ciphertextHashFromUrl(old.url), signer);
    const bytes = await session.decryptAttachment(abandonedGroupId, old.imetaTagJson, ciphertext);
    const type = resolveAttachmentType(old.filename, bytes);
    if (!type.ok) {
      throw new Error(type.reason);
    }
    const relocked = await session.encryptAttachment(groupId, bytes, type.mime, old.filename, type.maxBytes);
    const url = await uploadAttachmentBlob(relocked.ciphertext, relocked.ciphertextSha256(), signer, peerHex);
    const fresh = parseImetaTag(JSON.parse(await session.imetaTag(groupId, relocked, url)) as string[]);
    if (!fresh) {
      throw new Error("the new file reference was malformed");
    }
    return fresh;
  }

  /**
   * Replay this group's decrypted message history from the (possibly
   * reload-restored) MLS engine. Without this, a reload mid-conversation
   * left the chat connected and able to send/receive new messages, but with
   * an empty message list -- the engine's own persisted MessageStorage had
   * the history the whole time, it just was never plumbed to the UI. Safe
   * to call every time `markReady` fires (fresh group, restored group, or a
   * rejoin via welcome): an empty history is harmless, and `onHistory`'s
   * handler in useChat.ts does a full-replace, not an append, so repeat
   * calls don't accumulate duplicates.
   *
   * `previousGroupId`, when given, is the group we were just switched away
   * from (see `markReady`'s "peer restarted" path). That switch almost
   * always means the PEER's local state was lost -- a different browser/
   * device, or its own snapshot got cleared -- not that this conversation's
   * actual history is gone; the old group and everything sent into it still
   * exists right here, in our own engine, it's just no longer the one new
   * traffic flows through. Folding its messages in here means a reload-mid-
   * conversation-history bug on the OTHER side doesn't erase what WE can see.
   */
  private async loadHistory(groupId: string, previousGroupId: string | null = null): Promise<void> {
    if (!this.session || this.closed) {
      return;
    }
    try {
      // Skip our own messages that are still unconfirmed (never got a relay accept) -- most
      // importantly for `rawMessages` (this GROUP's own messages, not just the abandoned one
      // below): a resend commits into this group's local store the instant it calls
      // createMessage, well before that publish's relay confirmation (if any) resolves. If this
      // read lands in that window, it would surface the resend as a plain, untracked message
      // BEFORE its real echo arrives. useChat.ts's onMessage dedup then sees that id already
      // present and skips reconciling the still-"failed" optimistic bubble away, leaving both
      // permanently: one stuck "failed", one untracked "successful" copy of the same message.
      // `replayAndRecover` now runs this before any resend rather than concurrently with them,
      // which closes that window for the resends it drives itself -- but a plain send racing
      // this read can hit it just the same, so the filter stays. Leaving such a message out
      // costs nothing: it shows up once either a later loadHistory call finds it confirmed, or
      // its own relay echo arrives and reconciles normally.
      const isUnconfirmedOwnMessage = (m: { sender: string; id: string }) =>
        m.sender === this.ownPubkeyHex && this.unconfirmedMessageIds.has(m.id);
      // Ack markers are never real chat entries (see ACK_OF_TAG) -- must be stripped
      // before mlsToChatMessage sees them, same reasoning as the live listener. Room
      // challenge traffic neither: replayed, it rendered as empty bubbles, counted as
      // unread, and got acked as if it were the peer's message.
      const shouldExclude = (m: { sender: string; id: string; tags?: string[][] }) =>
        isAckMessage(m) || isRoomControlMessage(m) || isUnconfirmedOwnMessage(m);

      const rawMessages = await this.session.getMessages(groupId);
      let merged = rawMessages.filter((m) => !shouldExclude(m));
      let abandonedMessages: MlsMessage[] = [];
      if (previousGroupId && previousGroupId !== groupId) {
        try {
          abandonedMessages = await this.session.getMessages(previousGroupId);
          // Same filter here: `resendUndelivered` redelivers these into the new group, where
          // their own echo will show up as a proper, tracked message once confirmed. Carrying
          // them over here too would duplicate them a second way.
          const carriedOver = abandonedMessages.filter((m) => !shouldExclude(m));
          log(`carrying over ${carriedOver.length} message(s) from abandoned group`, previousGroupId);
          merged = [...carriedOver, ...merged];
        } catch (e) {
          log("failed to load abandoned group's history for carryover", previousGroupId, e);
        }
      }
      // Dedup by the id `mlsToChatMessage` resolves, not by raw event id: a
      // redelivered message (RESENT_OF_TAG) deliberately reports its
      // original's id, so the carryover and the current group can legitimately
      // hold the same logical message under one id -- exactly what makes it a
      // duplicate to render, and what makes it safe to collapse here.
      const chatMessages = merged.map((m) => mlsToChatMessage(m));
      const deduped = chatMessages.filter((m, i) => chatMessages.findIndex((x) => x.id === m.id) === i);

      // Retroactively reconcile acks in both directions -- this closes the "recipient's
      // socket wasn't running yet when the message first arrived" gap: MLS state persists
      // across a reload, loadHistory runs on every markReady, and this scan guarantees
      // every previously-unacknowledged peer message eventually gets acked without any new
      // persisted bookkeeping (the ack events are already part of the durable message log).
      const allSeen = [...rawMessages, ...abandonedMessages];
      this.extractAckTargets(allSeen, this.peerPubkeyHex as string).forEach((id) =>
        this.deliveredMessageIds.add(id),
      );
      const withDeliveredStatus = deduped.map((m) =>
        m.sender_user_id === this.ownPubkeyHex && this.deliveredMessageIds.has(String(m.id))
          ? { ...m, status: "delivered" as const }
          : m,
      );
      log(`loaded ${withDeliveredStatus.length} message(s) of history for group`, groupId);
      this.handlers.onHistory?.(withDeliveredStatus);

      if (this.resumeExisting) {
        // Exclude our own not-yet-relay-confirmed ack events here: a rejected ack must not
        // count as "already acked" or it would never get a chance to retry -- see sendAck's
        // unconfirmedMessageIds tracking. Doesn't affect deliveredMessageIds above (the
        // PEER's acks of OUR messages), only this scan of OUR acks of the peer's messages.
        const alreadyAckedByUs = this.extractAckTargets(
          allSeen.filter((m) => !isUnconfirmedOwnMessage(m)),
          this.ownPubkeyHex as string,
        );
        // Batched into one ack event rather than one createMessage call (+ full MLS
        // engine-snapshot persist) per message -- opening a thread with a long unacked
        // backlog used to fire that many concurrent, unthrottled engine mutations at once (P9).
        const unackedIds = withDeliveredStatus
          .filter((m) => m.sender_user_id === this.peerPubkeyHex && !alreadyAckedByUs.has(String(m.id)))
          .map((m) => String(m.id));
        this.sendAck(unackedIds);
      }
    } catch (e) {
      log("failed to load message history", e);
    }
  }


  /**
   * `tagsJson` wraps each attachment's already-built `imeta` tag (itself a JSON array of
   * strings, `imetaTagJson`) into the outer JSON-array-of-tags `createMessage` expects --
   * `imetaTag()` returns one tag's worth of values, not the outer wrapper.
   *
   * `resentOfEventId` marks this publish as a redelivery of an earlier message
   * rather than a new one -- see `RESENT_OF_TAG` and `resendUndelivered`.
   *
   * `onPublished` reports this one publish's outcome: true once a relay accepted
   * it, false if every relay rejected it or it never got that far. It fires
   * exactly once. `onError("PUBLISH_FAILED")` is a soft, socket-wide signal that
   * can't say WHICH message failed; this can.
   */
  private publish(
    text: string,
    attachments?: ChatAttachment[],
    sentAtSecs?: number,
    resentOfEventId?: string,
    onPublished?: (ok: boolean) => void,
  ): void {
    if (!this.session || !this.groupId) {
      log("publish no-op: socket not ready (session:", !!this.session, "groupId:", !!this.groupId, ")");
      onPublished?.(false);
      return;
    }
    const tags: string[][] = attachments?.length
      ? attachments.map((a) => JSON.parse(a.imetaTagJson) as string[])
      : [];
    if (resentOfEventId) {
      tags.push([RESENT_OF_TAG, resentOfEventId]);
    }
    const tagsJson = JSON.stringify(tags);
    log(
      sentAtSecs !== undefined
        ? `creating message, sentAtSecs=${sentAtSecs} (${new Date(sentAtSecs * 1000).toLocaleTimeString()})`
        : "creating message, no sentAtSecs given (event will use wall-clock now)",
    );
    this.session
      .createMessage(this.groupId, text, tagsJson, sentAtSecs)
      .then((eventJson) => {
        // Best-effort: if this doesn't parse (or has no `id`), we simply can't track this
        // message's confirmation state -- the recovery pass only loses its confirmed-relay-
        // accept signal for it, which only matters for a group the peer has already joined
        // (see `collectUndeliveredOwnMessages`); a group they never joined resends regardless.
        let eventId: string | null = null;
        try {
          eventId = (JSON.parse(eventJson) as { id?: string }).id ?? null;
        } catch {
          // Ignored -- see comment above.
        }
        if (eventId) this.unconfirmedMessageIds.add(eventId);
        return sendGroupMessage(eventJson, this.relays).then((ok) => ({ ok, eventId }));
      })
      .then(({ ok, eventId }) => {
        if (!ok) {
          // console.warn so this reaches clientLogBuffer.ts's ring buffer (and
          // hence a support ticket) -- the console.debug `log` helper never does.
          console.warn("[mls] message publish rejected by all relays");
          this.handlers.onError?.("PUBLISH_FAILED");
        } else {
          log("publish accepted");
          if (eventId) this.unconfirmedMessageIds.delete(eventId);
        }
        onPublished?.(ok);
      })
      .catch((e) => {
        console.warn("[mls] message publish threw:", e);
        this.handlers.onError?.("PUBLISH_FAILED");
        onPublished?.(false);
      });
  }

  /**
   * Queue the message if the group handshake hasn't completed yet (flushed on
   * ready), otherwise publish immediately. Returns false only for empty/unusable
   * state, mirroring ChatSocket.send. `attachments` alone (empty `body`) is valid --
   * an attachment-only message is a normal case (M4), not an error.
   *
   * `opts.onPublished` reports whether this message reached a relay (see
   * `publish`); it also fires false if the socket closes while the message is
   * still queued. `opts.sentAtSecs` overrides the send time, so a retry of an
   * earlier message carries that message's `created_at` rather than a new one.
   * Only called back when `send` returned true.
   */
  send(
    body: string,
    attachments?: ChatAttachment[],
    opts?: { onPublished?: (ok: boolean) => void; sentAtSecs?: number },
  ): boolean {
    const text = body.trim();
    if ((!text && !attachments?.length) || !this.session) {
      return false;
    }
    // Captured now, at the moment the user actually hit send -- not when this
    // eventually gets flushed/published, which can be much later if the group
    // handshake is still in progress (see the `!this.groupId` branch below).
    // Threaded through to `createMessage` so the resulting event's own
    // `created_at` reflects this instant, not whenever publish() finally runs.
    const sentAtSecs = opts?.sentAtSecs ?? Math.floor(Date.now() / 1000);
    const onPublished = opts?.onPublished;
    // A room line only publishes into a group the peer has proven they're in.
    if (!this.groupId || (!this.resumeExisting && !this.peerConfirmed)) {
      this.pending.push({ text, attachments, sentAtSecs, onPublished });
      return true;
    }
    this.publish(text, attachments, sentAtSecs, undefined, onPublished);
    return true;
  }

  /**
   * Encrypts `bytes` against this conversation's active MLS group (AD-101 M4) so the compose
   * UI can upload it to Blossom -- this class holds no Blossom-transport code itself, so the
   * caller uploads the returned ciphertext and then calls `buildImetaTag` once it knows the
   * blob's URL, to get the tag to pass into `send()`. Throws if the group handshake hasn't
   * completed yet; callers should gate the attach button on `status === "open"`, same as
   * sending text.
   */
  async encryptForUpload(
    bytes: Uint8Array,
    mime: string,
    filename: string,
    maxSizeBytes: number,
  ): Promise<{ attachment: EncryptedAttachment; buildImetaTag: (url: string) => Promise<string> }> {
    if (!this.session || !this.groupId) {
      throw new Error(MLS_GROUP_NOT_READY_MESSAGE);
    }
    const session = this.session;
    const groupId = this.groupId;
    const attachment = await session.encryptAttachment(groupId, bytes, mime, filename, maxSizeBytes);
    return { attachment, buildImetaTag: (url: string) => session.imetaTag(groupId, attachment, url) };
  }

  /**
   * Decrypts a downloaded Blossom blob against this conversation's active MLS group
   * (AD-101 M4). `imetaTagJson` is a {@link ChatAttachment.imetaTagJson} value, i.e. the exact
   * tag the message carried.
   */
  async decryptDownload(imetaTagJson: string, ciphertext: Uint8Array): Promise<Uint8Array> {
    if (!this.session || !this.groupId) {
      throw new Error(MLS_GROUP_NOT_READY_MESSAGE);
    }
    return this.session.decryptAttachment(this.groupId, imetaTagJson, ciphertext);
  }

  close(): void {
    log("closing socket");
    this.closed = true;
    this.unsubscribeSignerPaused?.();
    this.unsubscribeSignerPaused = null;
    this.stopRoomConfirmation();
    // Anything still queued for the handshake will never be published now.
    const dropped = this.pending;
    this.pending = [];
    dropped.forEach(({ onPublished }) => onPublished?.(false));
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.visibilityHandler) {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      this.visibilityHandler = null;
    }
    // A room line's group dies with the line: the next line to this peer builds
    // a fresh one. Recording it here is what stops the relays' replay of its
    // invite from luring a later line back into it — see `retiredRoomGroupIds`.
    // DM lines are excluded because resuming their group is the entire point.
    if (!this.resumeExisting && this.groupId && !this.retiredOwnGroup) {
      this.retiredOwnGroup = true;
      retireRoomGroup(this.groupId);
      log(`retired room group ${this.groupId}; a replayed welcome for it will be ignored`);
    }
    this.unregisterWelcome?.();
    this.unregisterGroup?.();
    this.unregisterUnrouted?.();
    this.handlers.onClose?.();
  }
}
