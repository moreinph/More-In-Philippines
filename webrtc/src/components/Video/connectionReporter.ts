// Records who each person in a video call is connected to and whether each link works.
// This runs when the user is in a video call, without them doing anything. It explains two
// people in the same call never seeing or hearing each other, or one person's picture missing
// for the others. Sends link states and the browser name only, never names or addresses.
import type { Flow, VideoCodec, VideoDecode, VideoPlayback, VideoQualityLimit } from "../Utils/mediaFlow";
import type { CandTally, FailureVerdict } from "./sessionDiagnostics";

export type LinkState = "parked" | "none" | "awaiting-answer" | RTCPeerConnectionState;

export interface LinkReport {
  p: string;
  state: LinkState;
  ice: RTCIceConnectionState | "-";
  path: "direct" | "relay" | "unknown";
  audio: Flow;
  video: Flow;
  vcodec: VideoCodec;
  vdec: VideoDecode;
  vfps?: number | null;
  vfreeze?: number | null;
  qlim?: VideoQualityLimit;
  vplay?: VideoPlayback;
  dials: number;
  drops?: number;
  offer: "ours" | "theirs";
  verdict: FailureVerdict | "-";
  /** `local/remote/protocol` of the selected candidate pair; null before one is selected. */
  pair: string | null;
  cand: { l: CandTally; r: CandTally } | null;
}

export type TurnState = "yes" | "no" | "unknown";

export interface ConnSnapshot {
  signaling: "open" | "connecting" | "down";
  turn?: TurnState;
  links: LinkReport[];
}

export type ConnTrigger = "change" | "periodic" | "leave";

export interface ConnReport extends ConnSnapshot {
  type: "conn-report";
  turn: TurnState;
  v: 1;
  trigger: ConnTrigger;
  browser: { name: string; major: number | null; device: DeviceType };
}

export type DeviceType = "phone" | "tablet" | "desktop";

const majorOf = (ua: string, re: RegExp): number | null => {
  const m = re.exec(ua);
  return m ? Number(m[1]) : null;
};

/** iPadOS reports itself as a Mac, so a Mac with a touch screen is an iPad; no real Mac has one.
 *  Android tablets drop the `Mobile` token that Android phones carry. */
export function detectDevice(
  ua: string = typeof navigator !== "undefined" ? navigator.userAgent : "",
  maxTouchPoints: number = typeof navigator !== "undefined" ? navigator.maxTouchPoints ?? 0 : 0,
): DeviceType {
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1)) return "tablet";
  if (/iPhone|iPod/.test(ua)) return "phone";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "phone" : "tablet";
  return "desktop";
}

/** Name and major version only. Order matters: in-app browsers and iOS wrappers also carry
 *  the Safari or Chrome tokens of the engine underneath. */
export function detectBrowserVersion(
  ua: string = typeof navigator !== "undefined" ? navigator.userAgent : "",
): { name: string; major: number | null } {
  const ios = /iPhone|iPad|iPod/.test(ua);
  const iosMajor = majorOf(ua, /OS (\d+)_/);
  const hostMajor = ios ? iosMajor : majorOf(ua, /Chrome\/(\d+)/);
  const inApp: Array<[RegExp, string]> = [
    [/FBAN|FBAV|FB_IAB/, "facebook"],
    [/Instagram/, "instagram"],
    [/\bLine\//, "line"],
    [/\bGSA\//, "google-app"],
  ];
  for (const [re, name] of inApp) if (re.test(ua)) return { name, major: hostMajor };
  const tokens: Array<[RegExp, string]> = [
    [/SamsungBrowser\/(\d+)/, "samsung"],
    [/EdgiOS\/(\d+)/, "edge-ios"],
    [/Edg(?:e|A)?\/(\d+)/, "edge"],
    [/OPR\/(\d+)/, "opera"],
    [/CriOS\/(\d+)/, "chrome-ios"],
    [/FxiOS\/(\d+)/, "firefox-ios"],
    [/Firefox\/(\d+)/, "firefox"],
    [/(?:Chrome|Chromium)\/(\d+)/, "chrome"],
  ];
  for (const [re, name] of tokens) {
    const major = majorOf(ua, re);
    if (major !== null) return { name, major };
  }
  if (/Safari\//.test(ua)) return { name: "safari", major: majorOf(ua, /Version\/(\d+)/) };
  if (ios) return { name: "ios-webview", major: iosMajor };
  return { name: "other", major: null };
}

const signature = (s: ConnSnapshot) =>
  [
    s.signaling,
    ...s.links.map((l) =>
      [
        l.p, l.state, l.ice, l.path, l.audio, l.video, l.vcodec, l.vdec,
        l.vplay ?? "-", l.verdict, l.pair,
      ].join("|"),
    ),
  ].join(";");

const cleanTally = (t: CandTally): CandTally => ({ h: t.h, s: t.s, p: t.p, r: t.r, m: t.m });
const cleanCand = (c: LinkReport["cand"]): LinkReport["cand"] =>
  c ? { l: cleanTally(c.l), r: cleanTally(c.r) } : null;

/** Picks fields by name, so whatever else a snapshot carries never reaches the wire. */
const cleanLink = (l: LinkReport): LinkReport => ({
  p: l.p, state: l.state, ice: l.ice, path: l.path, audio: l.audio, video: l.video,
  vcodec: l.vcodec, vdec: l.vdec, vfps: l.vfps ?? null, vfreeze: l.vfreeze ?? null,
  qlim: l.qlim ?? "-", vplay: l.vplay ?? "-", dials: l.dials, drops: l.drops ?? 0,
  offer: l.offer, verdict: l.verdict, pair: l.pair, cand: cleanCand(l.cand),
});

/**
 * `send` returns false when the socket could not take the report (before join, or reconnecting);
 * that report is then retried rather than counted, since the state at join is the one a "never
 * connected" call most needs.
 */
export function createConnectionReporter(
  send: (json: string) => boolean | void,
  getSnapshot: () => ConnSnapshot,
  opts: { tickMs?: number; periodicMs?: number; minGapMs?: number; now?: () => number } = {},
) {
  const tickMs = opts.tickMs ?? 3_000;
  const periodicMs = opts.periodicMs ?? 300_000;
  const minGapMs = opts.minGapMs ?? 10_000;
  const now = opts.now ?? Date.now;
  const browser = { ...detectBrowserVersion(), device: detectDevice() };
  let sentSig: string | null = null;
  let candidateSig: string | null = null;
  let candidateTicks = 0;
  let lastSent = -Infinity;
  let pending: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let stuckTicks = new Map<string, number>();
  const reportedVdec = new Map<string, VideoDecode>();
  let badPlayTicks = new Map<string, number>();
  const reportedVplay = new Map<string, VideoPlayback>();

  // One stuck or blank sample is routine while a keyframe or first paint is awaited after a
  // join or resolution switch; only a stall that holds two ticks is reported.
  const settle = (s: ConnSnapshot): ConnSnapshot => ({
    signaling: s.signaling,
    turn: s.turn,
    links: s.links.map((l) => {
      const vdec = l.vdec === "stuck" && (stuckTicks.get(l.p) ?? 0) < 2
        ? reportedVdec.get(l.p) ?? "-"
        : l.vdec;
      const rawPlay = l.vplay ?? "-";
      const vplay = (rawPlay === "blank" || rawPlay === "paused") && (badPlayTicks.get(l.p) ?? 0) < 2
        ? reportedVplay.get(l.p) ?? "-"
        : rawPlay;
      return { ...l, vdec, vplay };
    }),
  });

  const flush = (trigger: ConnTrigger) => {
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
      const snap = settle(getSnapshot());
      const report: ConnReport = {
        type: "conn-report",
        v: 1,
        trigger,
        signaling: snap.signaling,
        turn: snap.turn ?? "unknown",
        browser,
        links: snap.links.map(cleanLink),
      };
      if (send(JSON.stringify(report)) === false) return;
      sentSig = signature(snap);
      reportedVdec.clear();
      reportedVplay.clear();
      for (const l of snap.links) {
        reportedVdec.set(l.p, l.vdec);
        reportedVplay.set(l.p, l.vplay ?? "-");
      }
      candidateSig = null;
      lastSent = t;
    } catch {
      /* a lost report must never break the call */
    }
  };

  const tick = () => {
    try {
      const raw = getSnapshot();
      const nextStuck = new Map<string, number>();
      const nextBadPlay = new Map<string, number>();
      for (const l of raw.links) {
        if (l.vdec === "stuck") nextStuck.set(l.p, (stuckTicks.get(l.p) ?? 0) + 1);
        if (l.vplay === "blank" || l.vplay === "paused") nextBadPlay.set(l.p, (badPlayTicks.get(l.p) ?? 0) + 1);
      }
      stuckTicks = nextStuck;
      badPlayTicks = nextBadPlay;
      const sig = signature(settle(raw));
      if (sig === sentSig) {
        candidateSig = null;
        return;
      }
      if (sig === candidateSig) candidateTicks += 1;
      else {
        candidateSig = sig;
        candidateTicks = 1;
      }
      // Two ticks filters the handshake's passing states; a flicker that reverts is never sent.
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

export type ConnectionReporter = ReturnType<typeof createConnectionReporter>;
