/**
 * Structured event recorder for one video-room session.
 *
 * ## Why this exists
 *
 * `chrome://webrtc-internals` is the tool this replaces for the failure we actually have, and
 * it caps out in four ways that matter here:
 *
 *   - **One side only.** It shows this browser's connections. Diagnosing "A and B could never
 *     see each other" needs both ends' timelines together — A's log alone cannot distinguish
 *     "B never sent candidates" from "B sent candidates we rejected".
 *   - **One browser.** Chrome only. Nothing equivalent on Safari/Firefox, and mobile Safari is
 *     exactly where several reported problems live.
 *   - **Nothing above the transport.** It has no idea who dialed whom, who won a glare race,
 *     what the presence roster said, or why the reconciliation sweep scheduled a redial. Those
 *     decisions are this app's, and several plausible failure modes live entirely in them.
 *   - **Gone when the tab closes.** No export, nothing to attach to a ticket, nothing to
 *     compare against last week.
 *
 * So: an append-only ring of structured events plus a rolling per-peer summary, exportable as
 * JSON from every participant and merged after the fact on `roomId` + wall-clock.
 *
 * ## Invariants
 *
 * **Recording must never break a call.** Every public entry point swallows its own errors —
 * a diagnostics bug that took down video would be worse than the bug it was added to find.
 * Nothing here calls `setParameters`, `applyConstraints`, `replaceTrack` or `close`, and
 * nothing mutates a peer connection; it only observes.
 *
 * Redaction reuses `ErrorHandling/logRedaction`, the same helper the client log buffer uses,
 * because both can end up attached to a filed ticket and from there in a GitHub issue.
 *
 * ## Address handling (deliberate)
 *
 * `exportJson()` keeps candidate addresses: knowing whether two peers share a subnet is the
 * whole point of the LAN-tier diagnosis, and the reflexive address is one the remote peer was
 * told anyway. `toEscalationDigest()` does **not** — it carries counts and types only, because
 * that path ends up in a GitHub issue that may be public.
 */

import { redact, trimToByteBudget } from "../ErrorHandling/logRedaction";
import { getAppVersion } from "../ErrorHandling/appVersion";

export type DiagCategory = "signal" | "ice" | "media" | "roster" | "stats" | "error" | "audio";

/** One recorded event. Deliberately flat and JSON-safe — this is the wire shape. */
export interface VideoDiagEvent {
  /** ISO-8601 wall-clock. Skewed between machines, but the only field that can align two
   * participants' exports, so it is always recorded. */
  ts: string;
  /** Milliseconds since this session started. Exact within one log; use for ordering. */
  t: number;
  cat: DiagCategory;
  /** The remote peer this concerns, when it concerns one. */
  peerId?: string;
  /** Short stable verb: "dial", "glare-lost", "ice-candidate", "ice-state", … */
  event: string;
  /** Already redacted and size-capped. */
  data?: Record<string, unknown>;
}

/** Per-peer tally of gathered ICE candidates. The LAN-vs-STUN diagnosis reads straight off this. */
export interface CandidateTally {
  host: number;
  srflx: number;
  prflx: number;
  relay: number;
  /** Host candidates whose address is an mDNS `<uuid>.local` name. If a same-network pair
   * failed and this is all it gathered, the network is blocking mDNS resolution. */
  mdns: number;
  udp: number;
  tcp: number;
  /** Deduped, capped. Omitted from the escalation digest — see the module header. */
  addresses: string[];
  /** Reflexive (public) addresses only, tracked separately from `addresses` because comparing
   * the two sides' *public* addresses is the one same-NAT test that still works when Chrome's
   * mDNS obfuscation has hidden every host address behind a `.local` name. Two peers reporting
   * the same reflexive address are behind the same NAT — so a pair that then connects
   * `srflx`/`srflx` is demonstrably hairpinning rather than taking the direct local path. */
  srflxAddresses: string[];
}

/** Which tier of connectivity a pair actually achieved. */
export type ConnectionTier = "lan" | "stun" | "relay" | "connecting" | "failed";

/**
 * Named diagnosis for one pair, derived from its candidate inventory.
 *
 * This is the step that used to be manual: reading `local[h2 s0 mdns] remote[h0 s0]` off a
 * report and deciding for yourself what it meant. The rules are mechanical, so the recorder
 * applies them itself — and, importantly, distinguishes an ICE/NAT failure (no usable path
 * between two peers) from a *signaling* failure (the far side's candidates never arrived at
 * all), which have different causes and different fixes.
 */
export type FailureVerdict =
  /** `host`/`host` — direct on the local network. Best case. */
  | "connected-lan"
  /** `srflx`/`srflx` across genuinely different networks. Working as designed. */
  | "connected-stun"
  /** Connected, but both peers are behind the same NAT and still went out through reflexive
   *  addresses — media is leaving the building and coming back. Works; costs latency. */
  | "connected-hairpinned"
  /** A relay carried it. Works, at the cost of routing all media through the TURN server —
   *  expected for a peer on a network that permits nothing better (CGNAT/symmetric NAT). */
  | "connected-relay"
  /** A relay candidate was gathered and the pair still never bound. Rules TURN provisioning
   *  *out* as the cause — the relay did its job, so look elsewhere. */
  | "relay-allocated-still-failed"
  /** TURN was provisioned for this session but no relay candidate ever gathered: the allocation
   *  itself failed. Points at coturn reachability, the shared secret, or the firewall — not at
   *  either participant's network. */
  | "relay-never-allocated"
  /** Too early to judge; the handshake is still plausibly in flight. */
  | "connecting"
  /** The far side never sent a single candidate. That's a signaling failure — their
   *  OFFER/CANDIDATE messages never arrived — not an ICE one. See the signaling-socket
   *  head-of-line-blocking mechanism this codebase's dial staggering addresses. */
  | "no-remote-candidates"
  /** Only `.local` mDNS host candidates gathered and no reflexive fallback: the network is
   *  blocking mDNS resolution, so same-LAN peers cannot resolve each other's host candidates. */
  | "mdns-blocked"
  /** Neither side obtained a reflexive candidate — STUN itself was unreachable (UDP blocked
   *  outright, or every configured STUN server failed). Outranks the relay verdicts below:
   *  "both transports dead" says more than "relay dead". Check the `ice-config` and
   *  `candidate-error` events in the same export. */
  | "no-stun-reflexive"
  /** Both sides gathered reflexive candidates and still could not pair — symmetric NAT or a
   *  router that won't hairpin — *and* no relay tier was available to rescue it. With TURN
   *  provisioned this case resolves to `relay-never-allocated` instead. */
  | "symmetric-nat-or-hairpin"
  /** Inventory doesn't match any known pattern. */
  | "unknown";

/** One-line, plain-language gloss per verdict — shared by the console output, the on-screen
 *  panel and the docs so all three say the same thing. */
export const VERDICT_TEXT: Record<FailureVerdict, string> = {
  "connected-lan": "Direct on the local network",
  "connected-stun": "Direct across networks via STUN",
  "connected-hairpinned": "Same network, but routed out and back — adds latency",
  "connected-relay": "Relayed via TURN — connected, but all media traverses the relay",
  "relay-allocated-still-failed":
    "Relay allocated and the pair still never bound — not a TURN provisioning problem",
  "relay-never-allocated":
    "TURN was provisioned but no relay candidate ever gathered — allocation failed (check coturn reachability, shared secret, firewall)",
  connecting: "Still negotiating",
  "no-remote-candidates": "Far side sent no candidates — a signaling failure, not a NAT one",
  "mdns-blocked": "Network blocks mDNS, so local host candidates never resolved",
  "no-stun-reflexive": "No reflexive candidate on either side — STUN unreachable",
  "symmetric-nat-or-hairpin":
    "Both sides had reflexive candidates and still couldn't pair, with no relay available",
  unknown: "Inventory doesn't match a known pattern",
};

/** Friendly, non-technical gloss for the subset of verdicts that represent a genuine, durable
 *  network limitation (as opposed to "still connecting" or already-healthy). Written for the
 *  stuck-tile caption and the one-shot room toast in VideoConference.tsx — contrast with
 *  VERDICT_TEXT above, which is developer-toned for the diagnostics panel. Deliberately a
 *  Partial: it covers only the verdicts worth a better explanation, so a future addition to
 *  FailureVerdict doesn't force copy to be invented for e.g. "connected-lan". Callers must fall
 *  back to their own generic copy for every key not present here.
 *
 *  These stay static strings even though TURN is now optional, because the provisioning split is
 *  carried by the *verdict* rather than by the copy -- but this only holds when provisioning is
 *  actually known. classifyVerdict's `opts?.turnProvisioned !== true` check reaches
 *  "symmetric-nat-or-hairpin" for both a confirmed `false` AND the tri-state `undefined`
 *  ("nobody has told us yet", e.g. before primeIceServers first resolves) -- so its "no relay
 *  server" wording can show, briefly and rarely, while provisioning is merely still unknown
 *  rather than genuinely absent. */
export const STUCK_PEER_USER_COPY: Partial<Record<FailureVerdict, string>> = {
  "no-stun-reflexive": "Their network (or yours) may be blocking the kind of connection this call needs.",
  "symmetric-nat-or-hairpin":
    "Couldn't find a direct path between you two, and this call has no relay server to fall back on, so a restrictive network on either side can block it entirely.",
  "mdns-blocked": "Their network appears to be blocking local device discovery, which is preventing the connection.",
  "no-remote-candidates": "We haven't heard back from their device at all — this is usually a network or firewall issue on their end.",
  "relay-never-allocated":
    "We couldn't reach the relay server this call uses to get around restrictive networks. This one is likely on our side — please report it if it keeps happening.",
  "relay-allocated-still-failed":
    "We routed this call through our relay server and still couldn't reach their device. Their network may be blocking video calls entirely.",
};

/**
 * Room-level, one-shot toast shown the first time any peer in the session resolves to one of the
 * STUCK_PEER_USER_COPY verdicts — see VideoConference.tsx's reconciliation sweep.
 *
 * A function rather than a constant because it fires before any per-peer nuance exists, so it is
 * the one piece of copy that cannot know from a verdict whether a relay is in play — and it must
 * never promise a relay that isn't there. Defaults to the live session's provisioning state so
 * the common call site stays a bare `stuckPeerRoomToastText()`.
 */
export function stuckPeerRoomToastText(
  turnProvisioned: boolean = isTurnKnownProvisioned() === true,
): string {
  return turnProvisioned
    ? "Having trouble reaching one or more participants. We're falling back to a relay server, but a very restrictive network on either side can still block the call."
    : "Having trouble reaching one or more participants. This call connects directly between devices with no relay server, so a restrictive network on either side can block it.";
}

export interface PeerDiagSummary {
  peerId: string;
  firstSeenAt: string;
  /** Reset on every redial/rebuild for this peer id -- unlike firstSeenAt, this describes the
   *  CURRENT connection attempt, which is what the grace-window checks in classifyVerdict need.
   *  See beginConnectionGeneration. */
  generationStartedAt: string;
  /** null while still connecting or if it never connected. */
  connectedAt: string | null;
  /** Milliseconds from first dial to ICE connected. */
  timeToConnectMs: number | null;
  tier: ConnectionTier;
  local: CandidateTally;
  remote: CandidateTally;
  selectedPair: { local: string; remote: string; protocol: string } | null;
  /** ICE/connection state transitions in order, deduped against repeats. */
  states: string[];
  dialAttempts: number;
  iceDrops: number;
  lastError: string | null;
}

/** Capped so a long session can't grow unbounded. ICE bursts at join plus a 2s stats digest
 * means a 1-hour call lands well inside this; the oldest events are the least interesting. */
export const MAX_DIAG_EVENTS = 1_000;
const MAX_ADDRESSES_PER_PEER = 12;
const MAX_DATA_CHARS = 1_000;
/**
 * Ceiling on tracked peers, evicting oldest-first.
 *
 * A room holds at most 5 people, so this is not about room size — it's about churn. Every peer
 * rebuild mints a fresh uuid, and the abandoned id is only cleared when the presence server's
 * liveness reap eventually emits "user-left". Until then the old summary lingers, and a session
 * with repeated reconnects would otherwise accumulate them (plus a `seenCandidates` Set each)
 * for as long as the call lasts. 24 leaves several rebuild generations visible — which is
 * deliberate, since a failed peer's record is exactly the evidence worth keeping — while
 * bounding growth the way `MAX_DIAG_EVENTS` already bounds the event ring.
 */
const MAX_TRACKED_PEERS = 24;

let events: VideoDiagEvent[] = [];
let peers = new Map<string, PeerDiagSummary>();
/** Per-peer set of `side|type|protocol|address` keys already counted, so the stats poller
 * re-reporting the same candidates every tick doesn't inflate the tallies. */
let seenCandidates = new Map<string, Set<string>>();
let sessionStart = 0;
let sessionMeta: { roomId: string; ownPeerId: string | null; startedAt: string } | null = null;
/** Set by `endDiagSession` when the user actually leaves. Distinguishes a peer rebuild (same
 *  session continues) from a leave-and-rejoin of the same room in one tab (new session). */
let sessionEnded = false;
/** Tri-state on purpose: `undefined` means nobody has told us yet, which is NOT the same as
 *  "TURN is absent" and must never be reported as a provisioning failure. */
let turnProvisioned: boolean | undefined;

const emptyTally = (): CandidateTally => ({
  host: 0,
  srflx: 0,
  prflx: 0,
  relay: 0,
  mdns: 0,
  udp: 0,
  tcp: 0,
  addresses: [],
  srflxAddresses: [],
});

const isIpv4 = (addr: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(addr);

/** RFC1918 private ranges. A host candidate in one of these is a LAN address. */
const isPrivateIpv4 = (addr: string) => {
  if (!isIpv4(addr)) return false;
  const [a, b] = addr.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};

/**
 * True when the two sides are demonstrably behind the same NAT.
 *
 * Two independent signals, either of which is sufficient:
 *   1. A shared *reflexive* address — the strongest test, and the only one that survives
 *      Chrome's mDNS obfuscation, since reflexive candidates are never `.local`.
 *   2. Private host addresses sharing a /24 — weaker, and frequently unavailable precisely
 *      when it would be most useful (mDNS hides them), so it is a fallback, not the primary.
 */
const behindSameNat = (a: CandidateTally, b: CandidateTally): boolean => {
  if (a.srflxAddresses.some((addr) => b.srflxAddresses.includes(addr))) return true;
  const prefix = (addr: string) => addr.split(".").slice(0, 3).join(".");
  const aPrefixes = new Set(a.addresses.filter(isPrivateIpv4).map(prefix));
  return b.addresses.filter(isPrivateIpv4).some((addr) => aPrefixes.has(prefix(addr)));
};

/**
 * How long a still-connecting pair may report zero remote candidates before that counts as
 * evidence of a signaling failure.
 *
 * This exists because of an asymmetry that is easy to miss and was got wrong once: *local*
 * candidates arrive event-driven (`icecandidate`, within milliseconds), but *remote* candidates
 * are only visible through `getStats()`, which the poller samples every 2s. So "no remote
 * candidates yet" is the completely normal state of a healthy connection for its first couple of
 * seconds. Three poll cycles gives the far side room to report before we accuse it of silence.
 */
export const REMOTE_CANDIDATE_GRACE_MS = 6_000;

/**
 * Records whether this session was actually handed TURN servers, so a failed pair can be told
 * apart from one that never had a relay to begin with. Called once the ICE config is resolved.
 */
export function recordTurnProvisioning(provisioned: boolean): void {
  turnProvisioned = provisioned;
}

/** `undefined` until the ICE config resolves — see the tri-state note on the backing field. */
export function isTurnKnownProvisioned(): boolean | undefined {
  return turnProvisioned;
}

/**
 * Names the failure (or success) mode for one pair from its candidate inventory.
 *
 * Pure and side-effect free (the clock is injected), so it is directly unit-testable and can be
 * re-run over an old export without the live session. Deliberately conservative: an inventory
 * that doesn't match a known pattern returns "unknown" rather than guessing, because a
 * confidently wrong diagnosis costs more than an honest "don't know" — it sends someone off
 * fixing the wrong layer.
 */
export interface VerdictOptions {
  /** Whether TURN servers were actually offered to this session. Tri-state by omission: leaving
   *  it undefined means "unknown", which never yields a relay-provisioning verdict. An export
   *  recorded before TURN existed therefore classifies exactly as it always did. */
  turnProvisioned?: boolean;
}

export function classifyVerdict(
  s: PeerDiagSummary,
  now: number = Date.now(),
  opts?: VerdictOptions,
): FailureVerdict {
  if (s.tier === "lan") return "connected-lan";
  if (s.tier === "relay") return "connected-relay";
  if (s.tier === "stun") {
    return behindSameNat(s.local, s.remote) ? "connected-hairpinned" : "connected-stun";
  }

  // Not connected -- either still spinning, or formally failed.
  const remoteTotal = s.remote.host + s.remote.srflx + s.remote.prflx + s.remote.relay;
  if (remoteTotal === 0) {
    // A pair that has already failed is evidence now; there is nothing left to wait for. One
    // that is still connecting gets the grace window above, because the poller may simply not
    // have sampled yet.
    if (s.tier === "failed") return "no-remote-candidates";
    const ageMs = now - Date.parse(s.generationStartedAt);
    // Number.isFinite guards a malformed timestamp from a hand-edited export.
    if (!Number.isFinite(ageMs) || ageMs < REMOTE_CANDIDATE_GRACE_MS) return "connecting";
    return "no-remote-candidates";
  }

  // A gathered relay candidate is the most decisive fact available, so it is read before the
  // NAT-shaped patterns below: once the relay allocated, "mdns-blocked" and
  // "symmetric-nat-or-hairpin" are both wrong-layer answers. Inferred from the tally rather than
  // taken from `opts` — it is self-evidencing, and old exports carry relay: 0 either way.
  if (s.local.relay > 0 || s.remote.relay > 0) return "relay-allocated-still-failed";

  const localHostAllMdns = s.local.host > 0 && s.local.mdns === s.local.host;
  if (localHostAllMdns && s.local.srflx === 0 && s.remote.srflx === 0) return "mdns-blocked";
  // prflx counts as proof STUN worked: a peer-reflexive candidate is *derived from* a successful
  // binding request, so "no reflexive candidate at all" must consider it too.
  const localReflexive = s.local.srflx + s.local.prflx;
  const remoteReflexive = s.remote.srflx + s.remote.prflx;
  if (localReflexive === 0 && remoteReflexive === 0) return "no-stun-reflexive";
  if (localReflexive > 0 && remoteReflexive > 0) {
    // Without a relay on offer this is the classic symmetric-NAT dead end. With one, the same
    // inventory means the relay never allocated -- a server-side fault, not a network verdict.
    if (opts?.turnProvisioned !== true) return "symmetric-nat-or-hairpin";
    // TURN allocation lags srflx by an auth round-trip, so a young pair has not failed yet;
    // without this gate a one-second-old pair gets accused of a coturn outage.
    const ageMs = now - Date.parse(s.generationStartedAt);
    if (s.tier !== "failed" && Number.isFinite(ageMs) && ageMs < REMOTE_CANDIDATE_GRACE_MS) {
      return "connecting";
    }
    return "relay-never-allocated";
  }
  return s.tier === "connecting" ? "connecting" : "unknown";
}

export interface CandTally { h: number; s: number; p: number; r: number; m: number }

export interface LinkDiagnosis {
  verdict: FailureVerdict | "-";
  pair: { local: string; remote: string; protocol: string } | null;
  cand: { l: CandTally; r: CandTally } | null;
}

const countsOf = (t: CandidateTally): CandTally => ({ h: t.host, s: t.srflx, p: t.prflx, r: t.relay, m: t.mdns });

/** The verdict and the counts behind it, for the server log. Counts only: this goes to Cloud
 *  Logging, which must never hold a participant's address (see the module header). */
export function linkDiagnosis(
  s: PeerDiagSummary | undefined,
  now: number = Date.now(),
  turnProvisioned?: boolean,
): LinkDiagnosis {
  if (!s) return { verdict: "-", pair: null, cand: null };
  return {
    verdict: classifyVerdict(s, now, { turnProvisioned }),
    pair: s.selectedPair ? { ...s.selectedPair } : null,
    cand: { l: countsOf(s.local), r: countsOf(s.remote) },
  };
}

/** Serializes a value for the `data` bag: JSON-safe, circular-safe, redacted, size-capped. */
function safeData(data?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!data) return undefined;
  try {
    // An ancestor STACK, not a flat seen-set. A set that is never unwound flags any object
    // referenced twice as *siblings* -- `{a: x, b: x}`, or an array holding one object twice --
    // as "[circular]", which it isn't. Only a value that contains itself is circular, and that
    // means checking the current path, not everything visited so far.
    const ancestors: unknown[] = [];
    const json = JSON.stringify(data, function (this: unknown, _k, v) {
      // `this` is the object currently being serialized; JSON.stringify walks depth-first, so
      // unwinding to it before each check keeps `ancestors` exactly the current path.
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
      if (typeof v === "object" && v !== null) {
        if (ancestors.includes(v)) return "[circular]";
        ancestors.push(v);
      }
      if (typeof v === "string") return redact(v);
      return v;
    });
    if (json === undefined) return undefined;
    // Over budget: keep the prefix as an opaque string rather than trying to re-close the
    // JSON by hand, which would produce something that no longer parses.
    if (json.length > MAX_DATA_CHARS) {
      return { truncated: json.slice(0, MAX_DATA_CHARS) + "…" };
    }
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return { unserializable: true };
  }
}

function push(cat: DiagCategory, event: string, peerId?: string, data?: Record<string, unknown>) {
  const now = Date.now();
  events.push({
    ts: new Date(now).toISOString(),
    t: sessionStart ? now - sessionStart : 0,
    cat,
    ...(peerId ? { peerId } : {}),
    event,
    ...(data ? { data: safeData(data) } : {}),
  });
  if (events.length > MAX_DIAG_EVENTS) events.shift();
}

function summaryFor(peerId: string): PeerDiagSummary {
  let s = peers.get(peerId);
  if (!s) {
    s = {
      peerId,
      firstSeenAt: new Date().toISOString(),
      generationStartedAt: new Date().toISOString(),
      connectedAt: null,
      timeToConnectMs: null,
      tier: "connecting",
      local: emptyTally(),
      remote: emptyTally(),
      selectedPair: null,
      states: [],
      dialAttempts: 0,
      iceDrops: 0,
      lastError: null,
    };
    peers.set(peerId, s);
    evictOldestPeersIfNeeded();
  }
  return s;
}

/** Keeps `peers` (and its parallel `seenCandidates` entries) bounded. Map iteration order is
 *  insertion order, so the first keys are the oldest-seen — no sort needed. */
function evictOldestPeersIfNeeded(): void {
  while (peers.size > MAX_TRACKED_PEERS) {
    const oldest = peers.keys().next();
    if (oldest.done) return;
    peers.delete(oldest.value);
    seenCandidates.delete(oldest.value);
  }
}

/** Begins a session. Idempotent per room: calling again for the same room keeps the buffer, so
 * a React StrictMode double-mount doesn't wipe the first mount's events. */
export function startDiagSession(roomId: string, ownPeerId?: string): void {
  try {
    // Resume only a session for this room that has not been ended. `!sessionEnded` is what
    // separates the two cases that otherwise look identical: a peer REBUILD re-enters the same
    // room mid-call and must keep its history, whereas leaving and rejoining the same room in one
    // tab is a genuinely new session -- resuming there would carry stale peers forward and leave
    // `t` offsets measured from the *previous* join, making the whole export unreadable.
    if (sessionMeta?.roomId === roomId && !sessionEnded) {
      if (ownPeerId && !sessionMeta.ownPeerId) sessionMeta.ownPeerId = ownPeerId;
      return;
    }
    events = [];
    peers = new Map();
    seenCandidates = new Map();
    sessionEnded = false;
    sessionStart = Date.now();
    sessionMeta = {
      roomId,
      ownPeerId: ownPeerId ?? null,
      startedAt: new Date(sessionStart).toISOString(),
    };
    push("signal", "session-start", undefined, { roomId });
  } catch {
    /* never break the call */
  }
}

/**
 * Marks the session finished when the user leaves the room.
 *
 * Deliberately does NOT clear anything: someone may well hit "export diagnostics" after a call
 * ends, and that is often exactly when they think to. The flag only ensures the next
 * `startDiagSession` for the same room starts fresh instead of resuming this one.
 */
export function endDiagSession(): void {
  try {
    if (!sessionMeta || sessionEnded) return;
    push("signal", "session-end", undefined, { peers: peers.size });
    sessionEnded = true;
  } catch {
    /* ignore */
  }
}

/** Records our own PeerJS id once the signaling server assigns it. */
export function setOwnPeerId(ownPeerId: string): void {
  try {
    if (sessionMeta) sessionMeta.ownPeerId = ownPeerId;
    push("signal", "peer-open", undefined, { ownPeerId });
  } catch {
    /* ignore */
  }
}

/** Generic breadcrumb for app-level decisions webrtc-internals cannot see. */
export function recordDiag(
  cat: DiagCategory,
  event: string,
  peerId?: string,
  data?: Record<string, unknown>,
): void {
  try {
    push(cat, event, peerId, data);
  } catch {
    /* ignore */
  }
}

/** A dial attempt toward `peerId`, with why it was made. */
export function recordDial(peerId: string, reason: string, data?: Record<string, unknown>): void {
  try {
    const s = summaryFor(peerId);
    s.dialAttempts += 1;
    push("signal", "dial", peerId, { reason, attempt: s.dialAttempts, ...data });
  } catch {
    /* ignore */
  }
}

/**
 * Records one candidate from already-extracted fields.
 *
 * Two sources feed this: the `icecandidate` event (local candidates, as they are gathered) and
 * the `local-candidate`/`remote-candidate` entries in an `RTCStatsReport` (the only way to see
 * the *remote* side's candidates, since PeerJS owns the signaling channel and never surfaces
 * the ones it applies). Both converge here so the tally logic exists once.
 *
 * De-duplicates because the stats path re-reports the same candidates on every poll tick —
 * without that the counts would climb forever and mean nothing. The key includes the **port**:
 * one address legitimately yields several distinct candidates (separate m-lines, TCP
 * active/passive/so), and collapsing them under-counts the very `host`/`srflx` totals that the
 * `mdns-blocked` verdict and the `h2 s0` display read off.
 */
export function recordCandidateFields(
  peerId: string,
  side: "local" | "remote",
  fields: { type: string; protocol: string; address: string; port?: string },
): void {
  try {
    const { type, protocol, address, port } = fields;
    const key = `${side}|${type}|${protocol}|${address}|${port ?? ""}`;
    const s = summaryFor(peerId);
    const seen = seenCandidates.get(peerId) ?? new Set<string>();
    if (seen.has(key)) return;
    seen.add(key);
    seenCandidates.set(peerId, seen);

    const isMdns = address.endsWith(".local");
    const tally = side === "local" ? s.local : s.remote;
    if (type === "host" || type === "srflx" || type === "prflx" || type === "relay") {
      tally[type] += 1;
    }
    if (isMdns) tally.mdns += 1;
    if (protocol === "udp") tally.udp += 1;
    else if (protocol === "tcp") tally.tcp += 1;
    if (address && !tally.addresses.includes(address) && tally.addresses.length < MAX_ADDRESSES_PER_PEER) {
      tally.addresses.push(address);
    }
    if (type === "srflx" && address && !tally.srflxAddresses.includes(address)
      && tally.srflxAddresses.length < MAX_ADDRESSES_PER_PEER) {
      tally.srflxAddresses.push(address);
    }

    push("ice", "candidate", peerId, { side, type, protocol, address, mdns: isMdns });
  } catch {
    /* ignore */
  }
}

/**
 * Parses one gathered ICE candidate into the per-peer tally.
 *
 * Prefers the structured `RTCIceCandidate` fields and falls back to parsing the raw SDP
 * `candidate:` line, because `type`/`address`/`protocol` are nullable and older Safari
 * populates only the string.
 */
export function recordIceCandidate(
  peerId: string,
  candidate: RTCIceCandidate | null,
  side: "local" | "remote",
): void {
  try {
    if (!candidate) {
      // A null candidate is the end-of-gathering signal, which is itself worth having: a pair
      // that failed after gathering *nothing* is a very different bug from one that gathered.
      push("ice", "gathering-complete", peerId, { side });
      return;
    }
    const raw = candidate.candidate ?? "";
    if (!raw) return;

    // SDP shape: `candidate:<foundation> <component> <protocol> <priority> <address> <port> typ …`
    const parts = raw.split(/\s+/);
    const typIdx = parts.indexOf("typ");
    recordCandidateFields(peerId, side, {
      type: (candidate.type ?? (typIdx >= 0 ? parts[typIdx + 1] : undefined) ?? "unknown") as string,
      protocol: (candidate.protocol ?? parts[2] ?? "unknown").toLowerCase(),
      address: candidate.address ?? parts[4] ?? "",
      port: candidate.port != null ? String(candidate.port) : parts[5],
    });
  } catch {
    /* ignore */
  }
}

/** An ICE/connection state transition. Repeats of the same state are not re-recorded. */
export function recordIceState(
  peerId: string,
  connectionState: string,
  iceState: string,
): void {
  try {
    const s = summaryFor(peerId);
    const label = `${connectionState}/${iceState}`;
    const prev = s.states[s.states.length - 1];
    if (prev === label) return;
    s.states.push(label);
    const isDown =
      connectionState === "failed"
      || iceState === "failed"
      || connectionState === "disconnected"
      || iceState === "disconnected";
    const wasDown = prev !== undefined && (prev.includes("failed") || prev.includes("disconnected"));
    if (isDown && !wasDown) s.iceDrops += 1;

    if ((connectionState === "connected" || iceState === "connected" || iceState === "completed") && !s.connectedAt) {
      const now = Date.now();
      s.connectedAt = new Date(now).toISOString();
      // Measured from when THIS peer first appeared (firstSeenAt), not from our own session
      // start: sessionStart is fixed once, when we join the room, so a staggered joiner (e.g.
      // the lawyer waits 20 minutes before a client arrives) reported the client's connect
      // time as "20 minutes" when the real dial-to-connected span was under a second.
      s.timeToConnectMs = now - Date.parse(s.firstSeenAt);
    }
    if (connectionState === "failed" || iceState === "failed") {
      s.tier = "failed";
    } else if (connectionState === "disconnected" || iceState === "disconnected") {
      // Unlike "failed", this pair may still self-heal within the sweep's grace window -- but a
      // stale "connected-*" tier from a prior selected pair must not keep reporting healthy while
      // it's actually sitting dead in the redial loop. recordSelectedPair restores the real tier
      // once (and if) a fresh pair is selected.
      s.tier = "connecting";
    }
    push("ice", "state", peerId, { connectionState, iceState });
  } catch {
    /* ignore */
  }
}

/** Derives the achieved tier from the selected candidate pair's types. */
export function recordSelectedPair(
  peerId: string,
  localType: string,
  remoteType: string,
  protocol: string,
): void {
  try {
    const s = summaryFor(peerId);
    s.selectedPair = { local: localType, remote: remoteType, protocol };
    if (localType === "relay" || remoteType === "relay") s.tier = "relay";
    else if (localType === "host" && remoteType === "host") s.tier = "lan";
    else s.tier = "stun";
    push("ice", "selected-pair", peerId, { localType, remoteType, protocol, tier: s.tier });
  } catch {
    /* ignore */
  }
}

/** Marks the start of a fresh connection generation (new RTCPeerConnection) for this peer id.
 *  A redial/rebuild reuses the same peer id's summary, but the grace-window checks and
 *  candidate tallies in classifyVerdict must describe the CURRENT connection, not a stale one
 *  from potentially an hour ago -- otherwise a genuinely fresh pair with no candidates yet gets
 *  judged against an hour-old clock and misdiagnosed as a real failure. */
export function beginConnectionGeneration(peerId: string): void {
  try {
    const s = summaryFor(peerId);
    s.generationStartedAt = new Date().toISOString();
    s.local = emptyTally();
    s.remote = emptyTally();
    s.selectedPair = null;
    s.tier = "connecting";
    seenCandidates.delete(peerId);
    push("signal", "connection-generation-start", peerId);
  } catch {
    /* ignore */
  }
}

/** A peer-scoped error, kept on the summary so a failed pair carries its reason. */
export function recordPeerError(peerId: string, message: string): void {
  try {
    const s = summaryFor(peerId);
    s.lastError = redact(message).slice(0, 300);
    push("error", "peer-error", peerId, { message: s.lastError });
  } catch {
    /* ignore */
  }
}

/** Drops a peer's summary when they genuinely leave (not on a transient media failure). */
export function forgetPeer(peerId: string): void {
  try {
    peers.delete(peerId);
    seenCandidates.delete(peerId);
    push("roster", "peer-forgotten", peerId);
  } catch {
    /* ignore */
  }
}

export function getDiagEvents(): VideoDiagEvent[] {
  return events.map((e) => ({ ...e }));
}

export function getPeerSummaries(): PeerDiagSummary[] {
  return Array.from(peers.values()).map((s) => ({
    ...s,
    local: { ...s.local, addresses: [...s.local.addresses], srflxAddresses: [...s.local.srflxAddresses] },
    remote: { ...s.remote, addresses: [...s.remote.addresses], srflxAddresses: [...s.remote.srflxAddresses] },
  }));
}

export interface DiagnosticsExport {
  schema: 1;
  session: {
    roomId: string;
    ownPeerId: string | null;
    startedAt: string;
    exportedAt: string;
    userAgent: string;
    appVersion: string;
    /** Whether TURN was offered this session; absent in exports written before TURN existed,
     *  which is exactly the "unknown" that keeps them classifying as they always did. */
    turnProvisioned?: boolean;
  };
  /** Each carries a computed `verdict` — see classifyVerdict. */
  peers: Array<PeerDiagSummary & { verdict: FailureVerdict }>;
  events: VideoDiagEvent[];
}

/** Full export, addresses included — for download and side-by-side merging. */
export function exportDiagnostics(): DiagnosticsExport {
  return {
    schema: 1,
    session: {
      roomId: sessionMeta?.roomId ?? "unknown",
      ownPeerId: sessionMeta?.ownPeerId ?? null,
      startedAt: sessionMeta?.startedAt ?? new Date(0).toISOString(),
      exportedAt: new Date().toISOString(),
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "unknown",
      appVersion: getAppVersion(),
      turnProvisioned,
    },
    // Verdict is computed at export rather than stored, so a re-read of an old export can be
    // re-classified by newer rules without the original session.
    peers: getPeerSummaries().map((s) => ({
      ...s,
      verdict: classifyVerdict(s, Date.now(), { turnProvisioned }),
    })),
    events: getDiagEvents(),
  };
}

/** One-line-per-peer verdict, the thing you actually read first. */
export function formatPeerSummaries(summaries: PeerDiagSummary[] = getPeerSummaries()): string {
  if (summaries.length === 0) return "(no peers seen this session)";
  return summaries
    .map((s) => {
      const pair = s.selectedPair ? `${s.selectedPair.local}/${s.selectedPair.remote}` : "—";
      const t = s.timeToConnectMs !== null ? `${s.timeToConnectMs}ms` : "—";
      const mdns = s.local.mdns > 0 || s.remote.mdns > 0 ? " mdns" : "";
      const verdict = classifyVerdict(s, Date.now(), { turnProvisioned });
      return (
        `${s.peerId}  tier=${s.tier}  pair=${pair}  connect=${t}  dials=${s.dialAttempts}` +
        `  local[h${s.local.host} s${s.local.srflx}${mdns}]` +
        `  remote[h${s.remote.host} s${s.remote.srflx}]` +
        (s.lastError ? `  err="${s.lastError}"` : "") +
        `\n    → ${verdict}: ${VERDICT_TEXT[verdict]}`
      );
    })
    .join("\n");
}

/**
 * Compact, address-free digest for attaching to a filed ticket.
 *
 * Deliberately narrower than `exportDiagnostics()`: this path can reach a public GitHub issue
 * via the escalation widget, so it carries candidate *counts and types* but no addresses and
 * no raw event bag. `budget` is applied with the same trimmer the client log buffer uses.
 */
export function toEscalationDigest(budget = 8_000): string {
  try {
    const stripped = getPeerSummaries().map((s) => ({
      peerId: s.peerId,
      tier: s.tier,
      verdict: classifyVerdict(s, Date.now(), { turnProvisioned }),
      selectedPair: s.selectedPair,
      timeToConnectMs: s.timeToConnectMs,
      dialAttempts: s.dialAttempts,
      iceDrops: s.iceDrops,
      states: s.states,
      lastError: s.lastError,
      // Addresses stripped on both tallies — this path can reach a public GitHub issue.
      local: { ...s.local, addresses: undefined, srflxAddresses: undefined },
      remote: { ...s.remote, addresses: undefined, srflxAddresses: undefined },
    }));
    const trimmed = trimToByteBudget(stripped, budget);
    return JSON.stringify({ roomId: sessionMeta?.roomId ?? "unknown", peers: trimmed });
  } catch {
    return "";
  }
}

/**
 * Triggers a browser download of the full export. Shared by the console handle
 * (`window.__videoDiagSave`) and the on-screen `VideoDiagPanel`'s Export button, so there is
 * exactly one implementation of the Blob/anchor dance rather than two copies drifting apart.
 */
export function downloadDiagnosticsFile(): string {
  try {
    const payload = exportDiagnostics();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    // Room + own peer id in the filename so merging several participants' files is
    // unambiguous without opening each one.
    a.download = `video-diag_${payload.session.roomId}_${(payload.session.ownPeerId ?? "unknown").slice(0, 8)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // Revoke on the next tick: revoking synchronously can race the download in Safari.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return `saved ${a.download} (${payload.peers.length} peers, ${payload.events.length} events)`;
  } catch (e) {
    return `could not save diagnostics: ${String(e)}`;
  }
}

/** Test helper / explicit end-of-session reset. */
export function clearDiagnostics(): void {
  events = [];
  peers = new Map();
  seenCandidates = new Map();
  sessionEnded = false;
  sessionStart = 0;
  sessionMeta = null;
  turnProvisioned = undefined;
}
