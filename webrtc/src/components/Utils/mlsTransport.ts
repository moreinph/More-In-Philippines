/**
 * mlsTransport — Nostr relay I/O for Marmot/MLS events (AD-65 / M3).
 *
 * Split of responsibilities: the wasm `mlsEngine` does all MLS crypto and
 * produces/consumes MLS events as JSON; this module moves those events over
 * Nostr relays and does the NIP-59 gift-wrapping of welcomes. It holds no MLS
 * state.
 *
 * Wire protocol (Marmot / NIP-EE):
 *  - Key package  — kind 30443, published to the user's relays.
 *  - Welcome      — kind 444 rumor, NIP-59 gift-wrapped as kind 1059 to the peer.
 *  - Group message— kind 445 (built + signed by mdk), tagged `h` = nostr group id.
 *
 * Functions take the relay `pool` and `relays` explicitly (and the chat signer
 * where signing or sealing is needed) so they're pure and testable with an
 * in-memory fake relay. The signer may be a NIP-07 extension: nothing here ever
 * holds the account's secret key.
 */
import { SimplePool, type Event as NostrEvent, type Filter, type UnsignedEvent } from "nostr-tools";
import type { MlsSession } from "./mlsEngine";
import { SignerRefusedError, type ChatSigner, type Rumor } from "./chatSigner.ts";
import { rankRelays } from "./relayScoring.ts";
import { ensureServerClock, serverNowS } from "./serverClock.ts";

const KIND_KEY_PACKAGE = 30443;
const KIND_WELCOME = 444;
const KIND_GROUP_MESSAGE = 445;
const KIND_GIFT_WRAP = 1059;

const EOSE_TIMEOUT_MS = 4_000;
/**
 * Per-relay publish cap. `pool.publish` returns one promise per relay, and a
 * relay that never settles (e.g. an unreachable LAN relay) would otherwise pin
 * `Promise.all`/`allSettled` to the browser's ~30s+ default WebSocket connect
 * timeout. We treat any relay that doesn't settle within this window as a
 * rejection so publishing proceeds as soon as the reachable relays answer.
 */
const PUBLISH_RELAY_TIMEOUT_MS = 4_500;
/**
 * Bounds how long a recipient can be offline/unopened before a sender's
 * welcome becomes permanently undeliverable — a live client test found a
 * lawyer's genuinely-first welcome silently dropped at 836s old under the
 * previous 180s (3 minute) threshold, because their session simply hadn't
 * reconnected yet. 24h covers a recipient offline overnight or through a
 * workday, while still filtering genuinely ancient dev/test leftovers (the
 * same test also correctly dropped a ~29-day-old welcome at this threshold).
 *
 * Widening this is safe: rejecting an old welcome here only avoids ever
 * calling `joinGroup` on it, and a welcome whose conversation really IS dead
 * would just fail that call once and get cached as a permanent failure by
 * mdk-core anyway (see the rejection site below) — this constant doesn't
 * change that outcome, it only changes whether we make the attempt at all.
 * `STALE_KEY_PACKAGE_MAX_AGE_S` (mlsChatSocket.ts) is a different, unrelated
 * threshold — it governs whether a *sender* can start a NEW handshake against
 * a peer's key package, which does require the peer's session to be live
 * right now, and is intentionally left tight.
 *
 * NOTE: this MUST be checked on the UNWRAPPED RUMOR's `created_at`, never on
 * the outer kind-1059 gift-wrap event's own timestamp. NIP-59 deliberately
 * randomizes the wrap's `created_at` up to ~2 days in the past (see nip59.js's
 * `randomNow`) as an anti-correlation privacy measure — a relay-side `since`
 * filter on the wrap itself would discard genuinely fresh welcomes essentially
 * at random (confirmed by a failing verify:mls-relay run before this comment
 * was written). The rumor's own `created_at`, set by mdk-core's `EventBuilder`
 * to the real time the group was created, is unaffected by that randomization
 * and only visible after decryption — hence a client-side check here, not a
 * relay filter.
 */
const STALE_WELCOME_MAX_AGE_S = 24 * 60 * 60;
/**
 * How far back a (re)opened invite subscription asks relays for gift wraps.
 *
 * A relay-side `since` close to "now" drops fresh welcomes at random (see
 * above): NIP-59 back-dates each wrap by up to 2 days. But every welcome this
 * inbox would ACCEPT has a rumor no older than STALE_WELCOME_MAX_AGE_S, and its
 * wrap is at most 2 days older than that -- so this bound loses nothing we'd
 * keep. The extra hour covers nip59's rounding and other Marmot clients that
 * randomize a little wider.
 *
 * It exists because of a reconnect bug in nostr-tools (2.25.1,
 * abstract-relay.js `onopen`): on reconnect the library re-sends every
 * subscription with `since = newest event seen + 1`. For gift wraps that newest
 * timestamp is a random point up to 2 days back, so after one reconnect almost
 * every NEW wrap is older than it and gets filtered out, on the relay and in the
 * client. New conversations then never arrive until a reload -- the likely cause
 * of the "chat stops working after an idle laptop/phone" reports. So the inbox
 * re-opens this subscription itself, with this explicit bound (`openInbox`).
 */
const welcomeLookbackS = (welcomeMaxAgeS: number) => welcomeMaxAgeS + 2 * 24 * 60 * 60 + 60 * 60;
/**
 * The invitation window when 1:1 offline delivery is on: someone away for days can still join
 * a room built while they were gone. Passed in by the caller (`mlsInboxShared`) rather than
 * read from config here, because the verify scripts load this module under plain Node.
 */
export const OFFLINE_WELCOME_MAX_AGE_S = 7 * 24 * 60 * 60;
/**
 * How far back a RE-opened group-message subscription asks for kind-445 events.
 * The same reconnect bug hits these too: a queued send or a resend keeps its
 * original send time (`sentAtSecs`), so it can be older than the library's
 * `since`. Only used when re-opening after a reconnect; `seen` skips anything
 * already processed, before decryption.
 */
const GROUP_MESSAGE_LOOKBACK_S = 7 * 24 * 60 * 60;
/** How often the inbox checks whether any relay has just reconnected. */
const RECONNECT_POLL_MS = 30_000;
/** Safety re-open of the invite subscription, for reconnects the poll can't see. */
const WELCOME_RESUBSCRIBE_MS = 10 * 60_000;
/** A superseded subscription is closed once its replacement has caught up (EOSE),
 * or after this long if it never says so -- never before, so there is no gap. */
const SUPERSEDED_SUB_CLOSE_MS = 10_000;
/** Bursts of triggers (online + visible + reconnect at once) collapse into one. */
const RESUBSCRIBE_DEBOUNCE_MS = 5_000;
/** How often the inbox re-logs its relay connection status while open — see
 * the recurring `logConnectionStatus` call in `openInbox`. */
const CONNECTION_STATUS_LOG_INTERVAL_MS = 5 * 60_000;
/**
 * How long `fetchPeerKeyPackage` keeps listening after seeing a key package
 * that clears `minCreatedAtSec`, in case a genuinely newer one from another
 * relay is still in flight. Without this, the fetch resolved on the FIRST
 * event to pass the freshness bar, and relay delivery order is not
 * newest-first — so right after a peer's logout/relogin, their stale
 * pre-logout package (still under the freshness threshold) could win the
 * race against their brand-new one simply by arriving first, even though the
 * old package's private key material no longer exists on the peer's fresh
 * engine. Re-armed on every improving candidate, so this only adds latency
 * while a race is actually in progress — a single relay with one matching
 * package still resolves as soon as it arrives plus this window's worth of
 * quiet.
 */
const KEY_PACKAGE_SETTLE_MS = 700;

/** The slice of SimplePool this module uses — lets tests inject a fake relay. */
export interface RelayPool {
  publish(relays: string[], event: NostrEvent): Promise<string>[];
  subscribeMany(
    relays: string[],
    filter: Filter,
    handlers: { onevent: (e: NostrEvent) => void; oneose?: () => void },
  ): { close: () => void };
}

let sharedPool: RelayPool | null = null;
/**
 * Process-wide SimplePool (default); tests pass their own {@link RelayPool}.
 *
 * `enableReconnect`/`enablePing` turn on the library's own exponential-backoff
 * reconnection and ping/pong health-checks for every relay this pool touches
 * — matches `nostrDmSocket.ts`'s pool (T3). Without this, a relay connection
 * that goes idle-dead (e.g. a NAT/mobile-carrier silently dropping a long-idle
 * WebSocket with no close frame) never gets detected or redialed: the pool
 * still thinks it's live, subscriptions on it never fire again, and publishes
 * against it silently hang/fail. Since the gift-wrap inbox subscription
 * (`mlsInboxShared.ts`) is opened once per login and never re-issued on its
 * own, a message that only ever landed on that one dropped relay would
 * otherwise sit there unread for the rest of the session, even after that
 * relay becomes reachable again. This was the root cause of a real report — a
 * client's backgrounded tab going silent after ~20-30min idle while the
 * lawyer's actively-used tab kept working, because only the backgrounded
 * side's connection ever went idle long enough to hit this.
 */
export function defaultPool(): RelayPool {
  if (!sharedPool) {
    sharedPool = new SimplePool({ enableReconnect: true, enablePing: true }) as unknown as RelayPool;
  }
  return sharedPool;
}

/**
 * How many relays to keep after ranking. Every publish/subscribe fan-out then
 * runs against the few fastest reachable relays instead of the full unranked
 * union (which could be ~12, including slow or dead ones), so no single slow
 * relay pins the whole operation.
 */
const MLS_RELAY_COUNT = 4;

/**
 * The relay-discovery half of {@link resolveMlsRelays}, injected by the caller
 * rather than imported directly -- `fetchDmRelays`/`DEFAULT_RELAYS` live in
 * `NostrUtilsGlobal`, which also statically imports the Zustand `NostrStates`
 * store and `AuthContext`. This module's own doc comment promises its
 * functions are "pure and testable"; a static import of that module would
 * break that (and did break `verify-relay.ts`, which loads this module under
 * plain Node with no browser globals available).
 */
export interface RelayDiscovery {
  fetchDmRelays: (pubkeyHex: string) => Promise<string[]>;
  defaultRelays: string[];
}

/**
 * Shared relay-resolution logic for anything MLS-related: discover each given
 * pubkey's published DM relays, union with `discovery.defaultRelays`, then
 * rank to the fastest reachable subset. `MlsChatSocket` calls this with
 * `[own, peer]` for a 1:1 line (so both parties' key packages/welcomes/messages
 * land on overlapping relays) or `[]` for a room-chat line (skips the
 * per-party lookup entirely — pure overhead there, see its own caller for
 * why); `MlsPresence` calls this with just `[own]`, since it has no specific
 * peer to discover relays for. `discovery.defaultRelays` is always included,
 * not just a last-resort fallback — a brand-new account has never published a
 * relay list (`fetchDmRelays` returns `[]`), so without this a lone
 * unreachable/rejecting relay from a peer's list could silently stall
 * everything.
 */
export async function resolveMlsRelays(pubkeyHexes: string[], discovery: RelayDiscovery): Promise<string[]> {
  const perPubkey = await Promise.all(pubkeyHexes.map((hex) => discovery.fetchDmRelays(hex)));
  const candidates = [...new Set([...perPubkey.flat(), ...discovery.defaultRelays])];
  return rankRelays(defaultPool() as unknown as SimplePool, candidates, MLS_RELAY_COUNT);
}

const isAccepted = (r: PromiseSettledResult<string>): boolean =>
  r.status === "fulfilled" && !r.value.startsWith("connection failure:");

const anyAccepted = (results: PromiseSettledResult<string>[]): boolean => results.some(isAccepted);

/**
 * `anyAccepted`, but resolved the moment the FIRST relay accepts instead of
 * after every relay has answered. Resolves false only once all have settled
 * without one accepting. Takes `settleWithTimeout`'s output, so it can't hang.
 */
const firstAccepted = (settled: Promise<PromiseSettledResult<string>>[]): Promise<boolean> =>
  new Promise((resolve) => {
    let remaining = settled.length;
    if (remaining === 0) {
      resolve(false);
      return;
    }
    settled.forEach((p) =>
      p.then((r) => {
        if (isAccepted(r)) resolve(true);
        else if (--remaining === 0) resolve(false);
      }),
    );
  });

/**
 * Settles every per-relay publish promise with a hard timeout, so one dead
 * relay can't stall the whole fan-out on the browser's default WS timeout.
 * A promise that doesn't settle within `timeoutMs` is reported as a rejection
 * with a `"connection failure:"`-prefixed reason (the same convention
 * `anyAccepted` already ignores), and the returned promises never reject — so
 * the caller's `Promise.all` resolves within the cap. The underlying publishes
 * keep running in the background for relays that are merely slow.
 */
function settleWithTimeout(
  promises: Promise<string>[],
  timeoutMs: number,
): Promise<PromiseSettledResult<string>>[] {
  return promises.map((p) =>
    Promise.race<PromiseSettledResult<string>>([
      p.then(
        (value): PromiseSettledResult<string> => ({ status: "fulfilled", value }),
        (reason): PromiseSettledResult<string> => ({ status: "rejected", reason }),
      ),
      new Promise<PromiseSettledResult<string>>((res) =>
        setTimeout(() => res({ status: "rejected", reason: "connection failure: publish timeout" }), timeoutMs),
      ),
    ]),
  );
}

/**
 * Diagnostic only (AD-65 M2 live-retest follow-up), zero behavior change: logs
 * which SPECIFIC relay(s) accepted/rejected a publish, not just the aggregate
 * boolean. A welcome can be "accepted" by one relay while the recipient's inbox
 * has no live connection to that exact relay — invisible with only the
 * aggregate result, which is all `anyAccepted` on its own can tell us.
 */
function logPerRelayPublishResult(label: string, relays: string[], results: PromiseSettledResult<string>[]): void {
  results.forEach((r, i) => {
    const relay = relays[i] ?? "?";
    if (r.status === "fulfilled") {
      console.debug(`[mls] ${label} -> ${relay}: OK (${r.value})`);
    } else {
      console.debug(`[mls] ${label} -> ${relay}: REJECTED (${String(r.reason)})`);
    }
  });
}

/**
 * Diagnostic only, zero behavior change: logs which relays a pool actually has
 * a live WebSocket connection to, when available (the real `SimplePool` from
 * `defaultPool()` exposes this; the `RelayPool` test-fake interface doesn't,
 * so this silently no-ops there).
 */
function logConnectionStatus(label: string, pool: RelayPool): void {
  const withStatus = pool as unknown as { listConnectionStatus?: () => Map<string, boolean> };
  if (typeof withStatus.listConnectionStatus !== "function") {
    return;
  }
  // Log the pool's own (normalized) URLs directly, rather than looking ours up
  // in it -- SimplePool normalizes relay URLs (e.g. strips trailing slashes),
  // so comparing against our un-normalized `relays` strings could miss a match.
  const status = withStatus.listConnectionStatus();
  const summary = [...status.entries()].map(([url, connected]) => `${url}=${connected}`).join(", ") || "(no relays tracked yet)";
  console.debug(`[mls] ${label} connection status: ${summary}`);
}

/**
 * Live per-relay connection state, for the chat diagnostics panel. Reads the
 * same `listConnectionStatus()` the debug logging above already consults —
 * this is the only real-time view of relay reachability there is, as opposed
 * to `relayScoring.checkRelayHealth`, which is a cached one-shot probe.
 *
 * Returns an empty array when the pool doesn't expose it (the test fake), so
 * callers must treat "no entries" as "unknown", not as "nothing connected".
 */
export function getRelayConnectionStatus(pool: RelayPool = defaultPool()): { url: string; connected: boolean }[] {
  const withStatus = pool as unknown as { listConnectionStatus?: () => Map<string, boolean> };
  if (typeof withStatus.listConnectionStatus !== "function") {
    return [];
  }
  try {
    return [...withStatus.listConnectionStatus().entries()].map(([url, connected]) => ({ url, connected }));
  } catch {
    return [];
  }
}

/**
 * Publish this user's key-package event (kind 30443) to their relays: the engine builds it
 * unsigned and the chat signer signs it.
 */
export async function publishKeyPackage(
  session: MlsSession,
  signer: ChatSigner,
  relays: string[],
  pool: RelayPool = defaultPool(),
): Promise<boolean> {
  // Measured first so the engine stamps this package with the server's time (see createEngine):
  // stamped with a clock minutes off, every peer dropped it as stale.
  await ensureServerClock();
  const unsigned = JSON.parse(await session.createUnsignedKeyPackage(relays)) as UnsignedEvent;
  const { kind, tags, content, created_at } = unsigned;
  const event = await signer.signEvent({ kind, tags, content, created_at });
  // The key package binds the MLS credential to the engine's pubkey. Signed by any other account
  // (an extension switched mid-session), peers would build rooms this engine can never join.
  if (event.pubkey !== unsigned.pubkey) {
    throw new Error("key package was signed by a different account than the chat engine's");
  }
  const settled = settleWithTimeout(pool.publish(relays, event), PUBLISH_RELAY_TIMEOUT_MS);
  // First accept, as in sendGroupMessage: chat setup awaits this, and one relay holding
  // the package is all a peer needs, so the slowest relay must not set the pace.
  void Promise.all(settled).then((results) => logPerRelayPublishResult("key package publish", relays, results));
  return firstAccepted(settled);
}

/**
 * Asks relays to drop one device's mailbox key (a NIP-09 deletion of `30443:<pubkey>:<deviceId>`).
 * A relay that ignores deletions keeps serving it until it ages out of the 7-day window, which only
 * costs a room an unused member.
 */
export async function retireDeviceKeyPackage(
  signer: ChatSigner,
  deviceId: string,
  relays: string[],
  pool: RelayPool = defaultPool(),
): Promise<boolean> {
  const event = await signer.signEvent({
    kind: 5,
    created_at: serverNowS(),
    tags: [
      ["a", `${KIND_KEY_PACKAGE}:${signer.pubkeyHex}:${deviceId}`],
      ["k", String(KIND_KEY_PACKAGE)],
    ],
    content: "",
  });
  return firstAccepted(settleWithTimeout(pool.publish(relays, event), PUBLISH_RELAY_TIMEOUT_MS));
}

export interface FetchedKeyPackage {
  eventJson: string;
  /** Unix seconds — lets callers reject key packages too old to plausibly
   * belong to the peer's current (unpersisted, session-only) MLS store. */
  createdAt: number;
}

/**
 * Fetch a peer's newest key-package event (kind 30443) from their relays.
 * Resolves the event (JSON + created_at), or null if none arrives before
 * EOSE/timeout.
 */
export function fetchPeerKeyPackage(
  peerPubkeyHex: string,
  relays: string[],
  pool: RelayPool = defaultPool(),
  minCreatedAtSec?: number,
): Promise<FetchedKeyPackage | null> {
  return new Promise((resolve) => {
    let newest: NostrEvent | null = null;
    let done = false;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    // Deferred so it runs after `subscribeMany` returns (a fast/in-memory relay
    // can fire `oneose` synchronously, before `sub` is assigned).
    const finish = () => {
      if (done) return;
      done = true;
      if (settleTimer) clearTimeout(settleTimer);
      queueMicrotask(() => sub.close());
      resolve(newest ? { eventJson: JSON.stringify(newest), createdAt: newest.created_at } : null);
    };
    const sub = pool.subscribeMany(
      // `limit` caps the per-relay backlog: mdk mints a fresh `d` tag on every
      // key-package publish, so without it every historical package is
      // re-downloaded on each attempt.
      relays,
      { kinds: [KIND_KEY_PACKAGE], authors: [peerPubkeyHex], limit: 5 },
      {
        onevent: (e) => {
          const improved = !newest || e.created_at > newest.created_at;
          if (improved) newest = e;
          // Once a fresh-enough package has arrived, don't resolve on it
          // immediately (see KEY_PACKAGE_SETTLE_MS) — arm/re-arm a short
          // settle window instead, so a genuinely newer package still in
          // flight on another relay gets a chance to overtake it. This still
          // avoids waiting out the full EOSE_TIMEOUT_MS once nothing more is
          // coming (a dead relay no longer pins every attempt to 4s), it just
          // no longer trusts the very first arrival as the final answer.
          if (minCreatedAtSec !== undefined && e.created_at >= minCreatedAtSec && improved) {
            if (settleTimer) clearTimeout(settleTimer);
            settleTimer = setTimeout(finish, KEY_PACKAGE_SETTLE_MS);
          }
        },
        // Fires once, after every relay in the group has reached EOSE — at
        // that point no relay has more backlog to send, so there is nothing
        // left for a pending settle window to wait for; resolving right away
        // is correct, not a shortcut.
        oneose: finish,
      },
    );
    setTimeout(finish, EOSE_TIMEOUT_MS);
  });
}

export interface DeviceKeyPackage extends FetchedKeyPackage {
  pubkey: string;
  /** The device's id, or null for an old-style key posted before devices had ids. */
  deviceId: string | null;
}

/**
 * Every current device of each person in `pubkeys`, one mailbox key each: the newest per
 * `["device", id]`, minus this device (`skipDeviceId`) and anything older than
 * `minCreatedAtSec`. A person with no device keys yet (an older app) gets their newest
 * old-style key; once they have any, their old-style keys are left out, or each would count as
 * another device and leave a member nobody can use.
 */
export function fetchDeviceKeyPackages(
  pubkeys: string[],
  relays: string[],
  pool: RelayPool = defaultPool(),
  { minCreatedAtSec, skipDeviceId }: { minCreatedAtSec: number; skipDeviceId?: string | null },
): Promise<DeviceKeyPackage[]> {
  return new Promise((resolve) => {
    const events: NostrEvent[] = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      void Promise.resolve().then(() => sub.close());
      resolve(newestPerDevice(events, pubkeys, minCreatedAtSec, skipDeviceId ?? null));
    };
    const sub = pool.subscribeMany(
      relays,
      // One current key per device is what relays hold once devices post under their own `d`;
      // the limit only bounds old-style keys still around from before.
      { kinds: [KIND_KEY_PACKAGE], authors: pubkeys, limit: 100 },
      { onevent: (e) => events.push(e), oneose: finish },
    );
    setTimeout(finish, EOSE_TIMEOUT_MS);
  });
}

function newestPerDevice(
  events: NostrEvent[],
  pubkeys: string[],
  minCreatedAtSec: number,
  skipDeviceId: string | null,
): DeviceKeyPackage[] {
  const result: DeviceKeyPackage[] = [];
  for (const pubkey of pubkeys) {
    const own = events.filter((e) => e.pubkey === pubkey && e.created_at >= minCreatedAtSec);
    const deviceOf = (e: NostrEvent) => e.tags.find((t) => t[0] === "device")?.[1] ?? null;
    const newest = new Map<string | null, NostrEvent>();
    const tagged = own.some((e) => deviceOf(e) !== null);
    for (const e of own) {
      const device = deviceOf(e);
      if ((tagged && device === null) || (device !== null && device === skipDeviceId)) continue;
      const current = newest.get(device);
      if (!current || e.created_at > current.created_at) newest.set(device, e);
    }
    newest.forEach((e, deviceId) =>
      result.push({ eventJson: JSON.stringify(e), createdAt: e.created_at, pubkey, deviceId }),
    );
  }
  return result;
}

/**
 * Gift-wrap a welcome rumor (kind 444) to the peer via NIP-59, sealed by the
 * chat signer, and publish the kind-1059 wrap to their DM relays.
 */
export async function sendWelcome(
  welcomeRumorJson: string,
  peerPubkeyHex: string,
  signer: ChatSigner,
  relays: string[],
  pool: RelayPool = defaultPool(),
): Promise<boolean> {
  const rumor = JSON.parse(welcomeRumorJson);
  const wrap = await signer.wrapGift(rumor, peerPubkeyHex);
  const results = await Promise.all(settleWithTimeout(pool.publish(relays, wrap), PUBLISH_RELAY_TIMEOUT_MS));
  logPerRelayPublishResult("welcome publish", relays, results);
  return anyAccepted(results);
}

/** Publish an MLS group message (kind 445, already built+signed by mdk). */
export async function sendGroupMessage(
  messageEventJson: string,
  relays: string[],
  pool: RelayPool = defaultPool(),
): Promise<boolean> {
  const event = JSON.parse(messageEventJson) as NostrEvent;
  const settled = settleWithTimeout(pool.publish(relays, event), PUBLISH_RELAY_TIMEOUT_MS);
  // Returns on the first accept, not the last answer. One relay holding the
  // event is all a recipient needs, and it reaches them as soon as that relay
  // forwards it, so waiting for the rest only kept the sender's own bubble on
  // "Sending…" for up to PUBLISH_RELAY_TIMEOUT_MS after everyone already had
  // it — the slowest or deadest relay in the list set the pace. The per-relay
  // log still records every answer, just off the send path.
  void Promise.all(settled).then((results) => logPerRelayPublishResult("group message publish", relays, results));
  return firstAccepted(settled);
}

export interface InboxHandlers {
  /** `nostrGroupId` is the relay-visible `#h` tag value the message arrived on —
   * callers that multiplex several groups (see mlsInboxShared.ts) use it to
   * route to the right conversation without needing a second lookup. */
  onMessage?: (
    msg: { id: string; sender: string; content: string; tags?: string[][]; createdAt: number },
    nostrGroupId: string,
  ) => void;
  /**
   * `welcomeCreatedAt` is the UNWRAPPED RUMOR's `created_at` (unix seconds) —
   * the real time the peer created the group, not the NIP-59-randomized outer
   * wrap timestamp (see STALE_WELCOME_MAX_AGE_S). Room-chat lines use it to
   * reject replayed backlog; `undefined` means the welcome carried no usable
   * timestamp, which callers must treat as "unknown", never as "stale".
   * `welcomeFrom` is who built the room: the account's own pubkey means one of its other devices.
   */
  onGroupJoined?: (info: { mlsGroupId: string; welcomeCreatedAt?: number; welcomeFrom?: string }) => void;
  /**
   * A room the other person built that holds none of this device's keys, so this device is not
   * in it and its messages there reach nobody. `createdAt` is the invitation's own time.
   */
  onInvitationForOtherDevice?: (info: { from: string; createdAt?: number }) => void;
  onError?: (code: string) => void;
  /** The extension refused or never answered while opening an invitation; `retryRefused` tries it again. */
  onSignerRefused?: (err: SignerRefusedError) => void;
}

export interface Inbox {
  /** Re-scan the engine's groups and subscribe to any new ones' kind-445 feed. */
  refresh: () => Promise<void>;
  /** Re-open every invitation the extension refused or ignored, e.g. after "Try again". */
  retryRefused: () => void;
  close: () => void;
}

/**
 * Gift wraps this account already opened (see `mlsStateCache`), so a reload's replay of them
 * doesn't open each again: two extension round trips apiece for a NIP-07 login. `get` returns
 * the invitation, null for a wrap that wasn't ours, or undefined if it hasn't been opened.
 */
export interface UnwrapCache {
  get(wrapId: string): Promise<Rumor | null | undefined>;
  put(wrapId: string, wrapCreatedAt: number, rumor: Rumor | null): Promise<void>;
  /** Forget wraps older than `sinceS`, which the inbox no longer asks relays for. */
  prune(sinceS: number): Promise<void>;
}

/** OpenMLS's text when a Welcome carries no secrets for any of this device's keys. */
const NOT_OUR_INVITATION = "No matching key package";

/** mls-wasm's `INVITER_NOT_IN_ROOM`: the sender built a room naming people other than
 * themselves, i.e. posed as one of them (H-06). Anyone can send one, so it is no join error. */
const INVITER_NOT_IN_ROOM = "the person who sent it is not in the room";

/**
 * Subscribe to this user's inbox:
 *  - kind 1059 `#p:[own]` gift wraps → unwrap → if kind 444, join the group and
 *    subscribe to its message feed → `onGroupJoined`.
 *  - kind 445 `#h:[groupId]` for each joined group → decrypt → `onMessage`.
 *
 * Call `refresh()` after locally creating/joining a group so its message feed is
 * subscribed. Deduplicates by event id. Returns an {@link Inbox} closer.
 */
export function openInbox(
  session: MlsSession,
  signer: ChatSigner,
  relays: string[],
  handlers: InboxHandlers,
  pool: RelayPool = defaultPool(),
  options: { welcomeMaxAgeS?: number; unwrapCache?: UnwrapCache } = {},
): Inbox {
  type Closer = { close: () => void };
  const ownPubkeyHex = signer.pubkeyHex;
  const welcomeMaxAgeS = options.welcomeMaxAgeS ?? STALE_WELCOME_MAX_AGE_S;
  const seen = new Set<string>();
  /** Invitations the extension refused or ignored, kept so "Try again" can re-open them. */
  const refused = new Map<string, NostrEvent>();
  /** One live kind-445 subscription per group, keyed by nostr group id. */
  const groupSubs = new Map<string, Closer>();
  let welcomeSub: Closer | null = null;
  let closed = false;

  const onGroupMessage = async (e: NostrEvent) => {
    if (seen.has(e.id)) return;
    seen.add(e.id);
    // `seen` is empty after a reload, when relays replay each room's whole history. Processing an
    // event again changes nothing but costs a full save of the engine, about 2,000 saves for a
    // 1,000-message chat.
    try {
      if (await session.alreadyProcessed(e.id)) return;
    } catch {
      // Unknown: process it as usual.
    }
    const nostrGroupId = e.tags.find((t) => t[0] === "h")?.[1] ?? "";
    try {
      const res = await session.processMessage(JSON.stringify(e));
      if (res.type !== "message") {
        console.debug("[mls] group message event processed", res.type);
      }
      if (res.type === "message") handlers.onMessage?.(res, nostrGroupId);
    } catch (err) {
      // console.warn so this reaches clientLogBuffer.ts's ring buffer -- a
      // message that arrived but couldn't be decrypted is a real failure, not
      // routine noise (unlike the "not addressed to us" gift-wrap case below).
      console.warn("[mls] group message event failed to process", e.id, err);
      handlers.onError?.("PROCESS_FAILED");
    }
  };

  const onWelcomeEvent = async (e: NostrEvent) => {
    if (seen.has(e.id)) return;
    seen.add(e.id);

    // Unwrap on its own: failure here is expected steady-state noise
    // (someone else's DM / not addressed to us). Not logged — an opened
    // inbox subscription replays the last welcomeLookbackS() of gift wraps
    // relays hold for this pubkey, so most of what arrives here is backlog
    // that was never meant for MLS in the first place.
    const cache = options.unwrapCache;
    let rumor: Rumor | null | undefined = await cache?.get(e.id).catch(() => undefined);
    if (rumor === undefined) {
      try {
        rumor = await signer.unwrapGift(e);
      } catch (err) {
        if (err instanceof SignerRefusedError) {
          // Not "not ours": the extension never got to look. Forget it was seen so a relay
          // re-delivery or retryRefused() opens it again, and never record it.
          seen.delete(e.id);
          refused.set(e.id, e);
          handlers.onSignerRefused?.(err);
          return;
        }
        rumor = null;
      }
      // Only invitations are kept; another app's DM to this account is stored as "not ours".
      void cache?.put(e.id, e.created_at, rumor?.kind === KIND_WELCOME ? rumor : null).catch(() => {});
    }
    refused.delete(e.id);
    if (rumor === null) {
      return;
    }
    if (rumor.kind !== KIND_WELCOME) {
      return; // e.g. a NIP-17 kind-14 DM sharing the 1059 gift-wrap kind
    }
    console.debug("[mls] gift wrap unwrapped — welcome", e.id);

    // Reject stale welcomes BEFORE attempting to join: mdk-core caches a
    // failed join ("previously failed to process") forever, so a dead
    // welcome from an earlier (unpersisted) session would otherwise
    // permanently poison retries of that exact event. Checked on the
    // rumor's own created_at (real time), never the outer wrap's
    // (NIP-59-randomized) timestamp — see STALE_WELCOME_MAX_AGE_S.
    const createdAt = typeof rumor.created_at === "number" ? rumor.created_at : null;
    await ensureServerClock();
    if (createdAt !== null && serverNowS() - createdAt > welcomeMaxAgeS) {
      console.debug("[mls] welcome is STALE (age", serverNowS() - createdAt, "s), ignoring");
      return;
    }

    // A welcome addressed to us: a failure joining is a REAL error, not
    // noise — surface it instead of swallowing it as "not a welcome".
    // Pass the REAL gift-wrap event id (`e.id`) as the join's dedup key
    // -- see joinGroup's doc comment; every welcome on a shared/persisted
    // engine must get its own real id or later ones silently reuse the
    // first one's result.
    try {
      const res = await session.joinGroup(JSON.stringify(rumor), e.id);
      await refresh();
      console.debug("[mls] joined group via welcome", res.mlsGroupId);
      handlers.onGroupJoined?.({
        ...res,
        welcomeCreatedAt: createdAt ?? undefined,
        welcomeFrom: typeof rumor.pubkey === "string" ? rumor.pubkey : undefined,
      });
    } catch (err) {
      if (String(err).includes(INVITER_NOT_IN_ROOM)) {
        console.warn(
          "[mls] refused an invitation from someone who is not in the room",
          e.id,
          typeof rumor.pubkey === "string" ? rumor.pubkey.slice(0, 8) : "unknown sender",
        );
        return;
      }
      // An invitation reaches every device of the account it is addressed to, including the
      // device that built the room. One whose room holds none of this device's keys is not ours.
      if (String(err).includes(NOT_OUR_INVITATION)) {
        const builder = typeof rumor.pubkey === "string" ? rumor.pubkey : undefined;
        console.debug(
          "[mls] invitation holds none of this device's keys (built here, or for another device); skipped",
          e.id,
          builder === ownPubkeyHex ? "built by this account" : `built by ${builder?.slice(0, 8)}`,
        );
        // An invitation the other person built, not one of this account's own devices: they moved
        // to a room this device isn't in, and only this device can bring it back into one.
        if (builder && builder !== ownPubkeyHex) {
          handlers.onInvitationForOtherDevice?.({ from: builder, createdAt: createdAt ?? undefined });
        }
        return;
      }
      // console.warn so this reaches clientLogBuffer.ts's ring buffer --
      // a welcome addressed to us that fails to join is a real error.
      console.warn("[mls] welcome received but joinGroup FAILED", err);
      handlers.onError?.("MLS_JOIN_FAILED");
    }
  };

  /**
   * Opens a replacement for `prev` and closes `prev` only once the replacement has
   * caught up (its EOSE), or after SUPERSEDED_SUB_CLOSE_MS -- so there is never a
   * moment with neither listening. Duplicates from the overlap are dropped by
   * `seen` before any unwrap or decrypt.
   */
  const replaceSub = (prev: Closer | null, open: (onCaughtUp: () => void) => Closer): Closer => {
    let retired = false;
    const retire = () => {
      if (retired) return;
      retired = true;
      prev?.close();
    };
    const next = open(retire);
    if (prev) setTimeout(retire, SUPERSEDED_SUB_CLOSE_MS);
    return next;
  };

  const openWelcomeSub = (onCaughtUp?: () => void): Closer =>
    pool.subscribeMany(
      relays,
      {
        kinds: [KIND_GIFT_WRAP],
        "#p": [ownPubkeyHex],
        since: serverNowS() - welcomeLookbackS(welcomeMaxAgeS),
      },
      { onevent: (e) => void onWelcomeEvent(e), oneose: onCaughtUp },
    );

  const openGroupSub = (nostrGroupId: string, since?: number, onCaughtUp?: () => void): Closer =>
    pool.subscribeMany(
      relays,
      { kinds: [KIND_GROUP_MESSAGE], "#h": [nostrGroupId], ...(since !== undefined ? { since } : {}) },
      { onevent: onGroupMessage, oneose: onCaughtUp },
    );

  const refresh = async () => {
    const groups = await session.getGroups();
    if (closed) return;
    for (const g of groups) {
      if (groupSubs.has(g.nostrGroupId)) continue;
      groupSubs.set(g.nostrGroupId, openGroupSub(g.nostrGroupId));
    }
  };

  void options.unwrapCache?.prune(serverNowS() - welcomeLookbackS(welcomeMaxAgeS)).catch(() => {});
  welcomeSub = openWelcomeSub();

  /**
   * Re-opens subscriptions with explicit lookbacks -- see welcomeLookbackS for
   * the nostr-tools reconnect bug this works around. Group feeds are re-opened
   * only after a real reconnect or coming back online (they are what replays
   * could make expensive); the invite feed on every trigger.
   */
  let lastResubscribeAtMs = 0;
  const resubscribe = (reason: string, includeGroups: boolean) => {
    if (closed) return;
    const now = Date.now();
    if (!includeGroups && now - lastResubscribeAtMs < RESUBSCRIBE_DEBOUNCE_MS) return;
    lastResubscribeAtMs = now;
    console.debug(`[mls] re-opening inbox subscriptions (${reason})${includeGroups ? ", including group feeds" : ""}`);
    welcomeSub = replaceSub(welcomeSub, (onCaughtUp) => openWelcomeSub(onCaughtUp));
    if (includeGroups) {
      const since = Math.floor(now / 1000) - GROUP_MESSAGE_LOOKBACK_S;
      for (const [nostrGroupId, prev] of groupSubs) {
        groupSubs.set(
          nostrGroupId,
          replaceSub(prev, (onCaughtUp) => openGroupSub(nostrGroupId, since, onCaughtUp)),
        );
      }
    }
  };

  // Subscribe to any groups already joined this session (e.g. as the creator).
  void refresh();

  // Diagnostic only: log which relays the gift-wrap subscription actually has
  // a live connection to, once immediately and once after connections have
  // had time to establish -- a welcome can be accepted by a relay the SENDER
  // is connected to while the RECIPIENT's inbox has no live connection to that
  // same relay, which silently looks identical to "the welcome never arrived."
  logConnectionStatus("inbox subscribed", pool);
  setTimeout(() => logConnectionStatus("inbox subscribed (+3s)", pool), 3000);
  // Recurring, not just at open: a connection that dies hours into an idle
  // conversation (the original motivation for this whole diagnostic) is
  // invisible to a one-time check at startup. This is pure introspection of
  // the pool's own bookkeeping (no network calls of its own), so it's cheap
  // enough to run indefinitely for as long as the inbox is open.
  const statusInterval = setInterval(() => logConnectionStatus("inbox periodic check", pool), CONNECTION_STATUS_LOG_INTERVAL_MS);

  // Reconnect detection: any relay going disconnected -> connected is exactly when
  // the library re-sends our subscriptions with a `since` that filters new events.
  let lastStatus = new Map(getRelayConnectionStatus(pool).map((r) => [r.url, r.connected]));
  const reconnectPoll = setInterval(() => {
    const current = getRelayConnectionStatus(pool);
    const reconnected = current.some((r) => r.connected && lastStatus.get(r.url) === false);
    lastStatus = new Map(current.map((r) => [r.url, r.connected]));
    if (reconnected) resubscribe("a relay reconnected", true);
  }, RECONNECT_POLL_MS);
  // Also covers relays that failed their FIRST connect, which the library never retries.
  const welcomeTick = setInterval(() => resubscribe("periodic", false), WELCOME_RESUBSCRIBE_MS);

  const onOnline = () => resubscribe("browser back online", true);
  const onVisible = () => {
    if (document.visibilityState === "visible") resubscribe("tab visible again", false);
  };
  // Guarded: the verify scripts run this module under plain Node.
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);

  return {
    refresh,
    retryRefused: () => {
      if (closed) return;
      const pending = [...refused.values()];
      refused.clear();
      for (const e of pending) void onWelcomeEvent(e);
    },
    close: () => {
      closed = true;
      clearInterval(statusInterval);
      clearInterval(reconnectPoll);
      clearInterval(welcomeTick);
      if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
      welcomeSub?.close();
      welcomeSub = null;
      groupSubs.forEach((sub) => sub.close());
      groupSubs.clear();
    },
  };
}
