// Records whether each person in a video call can message the others in the call's chat, and
// where it stalls. This runs when the user is in a video call, without them doing anything. It
// explains a chat stuck on "Waiting for … to connect" while video works, which two browsers on
// one machine never reproduce. Sends stages, counts and the browser's clock, never names or keys.
import {
  classifyChatVerdict,
  getChatLineDiag,
  getChatRoomState,
  type ChatLineStage,
  type ChatRelaysState,
  type ChatSignerState,
  type ChatVerdict,
} from "../Utils/chatDiagnostics";

/** Mirrors the server's `MAX_LINES`: a room chat has at most 4 other people. */
const MAX_LINES = 4;
/** Mirrors the server's `STUCK_S` and the 60 s handshake timeout. */
const STUCK_S = 60;

export interface ChatLineReport {
  p: string;
  stage: ChatLineStage;
  verdict: ChatVerdict;
  forS: number;
  err: string | null;
  kp: number;
  welcome: number;
  stale: boolean;
  staleInvites: number;
  ghosts: number;
}

export interface ChatSnapshot {
  signer: ChatSignerState;
  relays: ChatRelaysState;
  lines: ChatLineReport[];
}

export type ChatTrigger = "change" | "periodic" | "leave";

interface ChatReport extends ChatSnapshot {
  type: "chat-report";
  v: 1;
  trigger: ChatTrigger;
  sentAt: number;
}

/** Error codes are upper-case constants (`MLS_HANDSHAKE_TIMEOUT`); a thrown message could carry a
 *  relay address, so anything not code-shaped goes as `other`. */
const errCode = (e: string | null): string | null => {
  if (!e) return null;
  const code = e.toLowerCase().replace(/_/g, "-");
  return /^[a-z0-9-]{1,24}$/.test(code) ? code : "other";
};

/** One line per other participant whose chat has started, named by their call id. */
export function chatLinesFrom(
  roster: Record<string, string | null>,
  selfPeerId: string | null,
  now: number,
  toHex: (npub: string) => string,
): ChatLineReport[] {
  const out: ChatLineReport[] = [];
  for (const [peerId, npub] of Object.entries(roster)) {
    if (out.length >= MAX_LINES) break;
    if (!npub || peerId === selfPeerId) continue;
    const diag = getChatLineDiag(toHex(npub));
    if (!diag) continue;
    out.push({
      p: peerId,
      stage: diag.stage,
      verdict: classifyChatVerdict(diag, now),
      forS: Math.max(0, Math.round((now - diag.stageStartedAt) / 1000)),
      err: errCode(diag.lastError),
      kp: diag.keyPackageFetchAttempts,
      welcome: diag.welcomeSendAttempts,
      stale: diag.peerKeyPackageStale,
      staleInvites: diag.staleInvites,
      ghosts: diag.ghostsDropped,
    });
  }
  return out;
}

export function chatSnapshotFrom(
  roster: Record<string, string | null>,
  selfPeerId: string | null,
  toHex: (npub: string) => string,
  now: number = Date.now(),
): ChatSnapshot {
  return { ...getChatRoomState(), lines: chatLinesFrom(roster, selfPeerId, now, toHex) };
}

/** What counts as a change. Time in stage is left out, or every tick would send; crossing the
 *  stuck mark is kept in, so the log shows a line the moment it becomes stuck. */
const signature = (s: ChatSnapshot): string =>
  JSON.stringify([
    s.signer,
    s.relays,
    s.lines.map((l) => [l.p, l.stage, l.verdict, l.err, l.stale, l.staleInvites, l.ghosts, l.stage !== "open" && l.forS >= STUCK_S]),
  ]);

/**
 * Same timing as the connection reporter. `send` returns false when the socket could not take
 * the report; it is then retried rather than counted.
 */
export function createChatReporter(
  send: (json: string) => boolean | void,
  getSnapshot: () => ChatSnapshot,
  opts: { tickMs?: number; periodicMs?: number; minGapMs?: number; now?: () => number } = {},
) {
  const tickMs = opts.tickMs ?? 3_000;
  const periodicMs = opts.periodicMs ?? 300_000;
  const minGapMs = opts.minGapMs ?? 10_000;
  // The server compares this against its own clock, so it must be the browser's real one.
  const now = opts.now ?? Date.now;
  let sentSig: string | null = null;
  let candidateSig: string | null = null;
  let candidateTicks = 0;
  let lastSent = -Infinity;
  let pending: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const flush = (trigger: ChatTrigger) => {
    if (stopped) return;
    try {
      const t = now();
      if (trigger === "change" && t - lastSent < minGapMs) {
        pending ??= setTimeout(() => {
          pending = null;
          flush("change");
        }, minGapMs - (t - lastSent));
        return;
      }
      const snap = getSnapshot();
      const report: ChatReport = {
        type: "chat-report",
        v: 1,
        trigger,
        sentAt: t,
        signer: snap.signer,
        relays: snap.relays,
        lines: snap.lines.slice(0, MAX_LINES),
      };
      if (send(JSON.stringify(report)) === false) return;
      sentSig = signature(snap);
      candidateSig = null;
      lastSent = t;
    } catch {
      /* a lost report must never break the call */
    }
  };

  const tick = () => {
    try {
      const sig = signature(getSnapshot());
      if (sig === sentSig) {
        candidateSig = null;
        return;
      }
      if (sig === candidateSig) candidateTicks += 1;
      else {
        candidateSig = sig;
        candidateTicks = 1;
      }
      if (candidateTicks >= 2) flush("change");
    } catch {
      /* never break the call */
    }
  };

  const tickTimer = setInterval(tick, tickMs);
  const periodicTimer = setInterval(() => flush("periodic"), periodicMs);

  return {
    stop() {
      if (stopped) return;
      flush("leave");
      stopped = true;
      clearInterval(tickTimer);
      clearInterval(periodicTimer);
      if (pending !== null) clearTimeout(pending);
      pending = null;
    },
  };
}
