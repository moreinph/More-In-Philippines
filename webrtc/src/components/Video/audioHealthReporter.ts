// Sends a short summary of how the call's sound behaved to our server once a minute, and at
// once when sound drops, so a report of "the audio kept cutting out" can be checked without
// anyone in the call exporting anything. This runs during every video call. Numbers only:
// no names, addresses or audio.
import type { AudioDropoutKind, AudioSample } from "../Utils/audioStats";
import { audioDropouts } from "../Utils/audioStats";
import type { DspCutSummary } from "../Utils/dspCutMonitor";
import { isWarnEvent, type AudioEvent, type AudioEventTracker } from "./audioEventTracker";

export type ReportTrigger = "periodic" | "dropout" | "event" | "leave";

export interface PeerAudioReport {
  p: string;
  dropouts: Partial<Record<AudioDropoutKind, number>>;
  worstConcealedPct: number;
  worstAudibleConcealedPct: number;
  inLossPct: number;
  remoteLossPct: number;
  rttMs: number;
  playoutSynthMs: number;
  jitterMs: number;
  latePct: number;
  path: AudioSample["path"];
}

export interface AudioHealthReport {
  type: "audio-health";
  v: 1;
  trigger: ReportTrigger;
  periodSec: number;
  nc: boolean;
  voiceEq: boolean;
  sharingScreen: boolean;
  selfMuted: boolean;
  browser: "chrome" | "firefox" | "safari" | "other";
  peers: PeerAudioReport[];
  mic: { cuts: number; cutMs: number; speechMs: number; rawP10Db: number | null } | null;
  events: AudioEvent[];
  droppedEvents: number;
}

export interface ReporterContext {
  nc: boolean;
  voiceEq: boolean;
  sharingScreen: boolean;
  selfMuted: boolean;
}

export function detectBrowser(ua: string = typeof navigator !== "undefined" ? navigator.userAgent : ""): AudioHealthReport["browser"] {
  if (/firefox\//i.test(ua)) return "firefox";
  if (/(chrome|chromium|crios|edg)\//i.test(ua)) return "chrome";
  if (/safari\//i.test(ua)) return "safari";
  return "other";
}

export function createAudioHealthReporter(
  send: (json: string) => void,
  opts: {
    periodMs?: number;
    /** Floor between two reports, so a flapping connection cannot flood the log. */
    minGapMs?: number;
    events?: AudioEventTracker;
    now?: () => number;
  } = {},
) {
  const periodMs = opts.periodMs ?? 60_000;
  const minGapMs = opts.minGapMs ?? 10_000;
  const now = opts.now ?? Date.now;
  let ctx: ReporterContext = { nc: false, voiceEq: false, sharingScreen: false, selfMuted: false };
  let peers = new Map<string, PeerAudioReport>();
  let mic: AudioHealthReport["mic"] = null;
  let windowStart = now();
  let lastSent = -Infinity;
  let pending: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const browser = detectBrowser();

  const flush = (trigger: ReportTrigger) => {
    if (stopped) return;
    const t = now();
    if (trigger !== "periodic" && trigger !== "leave" && t - lastSent < minGapMs) {
      // Deferred, not dropped: the dropout still reaches the log, just bundled with whatever
      // follows it inside the gap.
      if (pending === null) {
        pending = setTimeout(() => {
          pending = null;
          flush(trigger);
        }, minGapMs - (t - lastSent));
      }
      return;
    }
    if (pending !== null) {
      clearTimeout(pending);
      pending = null;
    }
    const drained = opts.events?.drain() ?? { events: [], dropped: 0 };
    const report: AudioHealthReport = {
      type: "audio-health",
      v: 1,
      trigger,
      periodSec: Math.round((t - windowStart) / 1000),
      ...ctx,
      browser,
      peers: [...peers.values()],
      mic,
      events: drained.events,
      droppedEvents: drained.dropped,
    };
    peers = new Map();
    mic = null;
    windowStart = t;
    lastSent = t;
    try {
      send(JSON.stringify(report));
    } catch {
      /* a lost report must never break the call */
    }
  };

  const interval = setInterval(() => flush("periodic"), periodMs);

  return {
    setContext(c: Partial<ReporterContext>) {
      ctx = { ...ctx, ...c };
    },
    onAudioSample(s: AudioSample) {
      try {
        // Trailing 8 chars match the server's short_id and conn-monitor; real ids share a <room>-<epoch> prefix.
        const p = s.peerId.slice(-8);
        const cur = peers.get(p) ?? {
          p, dropouts: {}, worstConcealedPct: 0, worstAudibleConcealedPct: 0, inLossPct: 0, remoteLossPct: 0,
          rttMs: 0, playoutSynthMs: 0, jitterMs: 0, latePct: 0, path: s.path,
        };
        cur.worstConcealedPct = Math.max(cur.worstConcealedPct, s.concealedPct);
        cur.worstAudibleConcealedPct = Math.max(cur.worstAudibleConcealedPct, s.audibleConcealedPct);
        cur.jitterMs = Math.max(cur.jitterMs, s.jitterMs);
        cur.latePct = Math.max(cur.latePct, s.latePct);
        cur.inLossPct = Math.max(cur.inLossPct, s.inLossPct);
        cur.remoteLossPct = Math.max(cur.remoteLossPct, s.remoteLossPct);
        cur.rttMs = Math.max(cur.rttMs, s.rttMs);
        cur.playoutSynthMs += s.playoutSynthMs;
        cur.path = s.path;
        // Muted means nothing is sent on purpose; that is not a dropout.
        const kinds = audioDropouts(s).filter((k) => !(k === "no-outbound-packets" && ctx.selfMuted));
        for (const k of kinds) cur.dropouts[k] = (cur.dropouts[k] ?? 0) + 1;
        peers.set(p, cur);
        if (kinds.length > 0) flush("dropout");
      } catch {
        /* never break the call */
      }
    },
    onMicCut(s: DspCutSummary) {
      mic = {
        cuts: (mic?.cuts ?? 0) + s.cuts,
        cutMs: (mic?.cutMs ?? 0) + s.cutMs,
        speechMs: (mic?.speechMs ?? 0) + s.speechMs,
        rawP10Db: s.rawP10Db ?? mic?.rawP10Db ?? null,
      };
      if (s.cuts > 0) flush("dropout");
    },
    onEvent(ev: AudioEvent) {
      if (isWarnEvent(ev)) flush("event");
    },
    flush,
    stop() {
      if (stopped) return;
      flush("leave");
      stopped = true;
      clearInterval(interval);
      if (pending !== null) clearTimeout(pending);
      pending = null;
    },
  };
}

export type AudioHealthReporter = ReturnType<typeof createAudioHealthReporter>;
