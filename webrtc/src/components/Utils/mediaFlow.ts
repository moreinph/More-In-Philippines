// Tells whether sound and picture actually go out to each other person in a call and come back.
// This runs when the user is in a video call. It explains a call that looks connected while
// someone still cannot be seen or heard.

export type Flow = "send+recv" | "send" | "recv" | "none" | "unknown";

export type VideoCodec = "vp8" | "vp9" | "h264" | "av1" | "-";
export type VideoDecode = "ok" | "stuck" | "-";
export type VideoQualityLimit = "none" | "cpu" | "bandwidth" | "other" | "-";
export type VideoPlayback = "ok" | "paused" | "blank" | "-";

export interface FlowBaseline {
  atMs?: number;
  audio: { sent: number; recv: number };
  video: { sent: number; recv: number; framesDecoded: number };
}

export interface MediaFlow {
  audio: Flow;
  video: Flow;
  vcodec: VideoCodec;
  vdec: VideoDecode;
  vfps: number | null;
  vfreeze: number | null;
  qlim: VideoQualityLimit;
}

const CODECS: readonly VideoCodec[] = ["vp8", "vp9", "h264", "av1"];
const QLIM_REASONS: readonly VideoQualityLimit[] = ["none", "cpu", "bandwidth", "other"];

type Stat = Record<string, unknown>;
type Kind = "audio" | "video";

function read(report: RTCStatsReport): {
  totals: FlowBaseline;
  vcodec: VideoCodec;
  vfps: number | null;
  vfreeze: number | null;
  qlim: VideoQualityLimit;
} {
  const t: FlowBaseline = { audio: { sent: 0, recv: 0 }, video: { sent: 0, recv: 0, framesDecoded: 0 } };
  const byId = new Map<string, Stat>();
  let codecId: string | null = null;
  let vfps: number | null = null;
  let vfreeze: number | null = null;
  let qlim: VideoQualityLimit = "-";
  report.forEach((r: Stat) => {
    if (typeof r.id === "string") byId.set(r.id, r);
    const kind = r.kind as Kind;
    if (kind !== "audio" && kind !== "video") return;
    if (r.type === "outbound-rtp" && typeof r.packetsSent === "number") t[kind].sent += r.packetsSent;
    if (r.type === "outbound-rtp" && kind === "video" && typeof r.qualityLimitationReason === "string") {
      const reason = QLIM_REASONS.find((q) => q === r.qualityLimitationReason);
      if (reason && (qlim === "-" || qlim === "none")) qlim = reason;
    }
    if (r.type === "inbound-rtp" && typeof r.packetsReceived === "number") t[kind].recv += r.packetsReceived;
    if (r.type === "inbound-rtp" && kind === "video") {
      if (typeof r.framesDecoded === "number") t.video.framesDecoded += r.framesDecoded;
      if (typeof r.framesPerSecond === "number" && Number.isFinite(r.framesPerSecond)) {
        vfps = Math.max(vfps ?? 0, Math.round(r.framesPerSecond));
      }
      if (typeof r.freezeCount === "number" && Number.isFinite(r.freezeCount)) {
        vfreeze = (vfreeze ?? 0) + Math.max(0, Math.round(r.freezeCount));
      }
      if (codecId === null && typeof r.codecId === "string") codecId = r.codecId;
    }
  });
  const mime = codecId ? byId.get(codecId)?.mimeType : undefined;
  const sub = typeof mime === "string" ? mime.split("/")[1]?.toLowerCase() : undefined;
  const vcodec = CODECS.find((c) => c === sub) ?? "-";
  return { totals: t, vcodec, vfps, vfreeze, qlim };
}

const flowOf = (sent: boolean, recv: boolean): Flow =>
  sent && recv ? "send+recv" : sent ? "send" : recv ? "recv" : "none";

/** Checks whether a remote `<video>` element is actually painting frames when video arrives. */
export function videoPlaybackOf(
  el: Pick<HTMLVideoElement, "srcObject" | "videoWidth" | "readyState" | "paused"> | null | undefined,
  videoFlow: Flow,
): VideoPlayback {
  if (videoFlow !== "recv" && videoFlow !== "send+recv") return "-";
  if (!el || !el.srcObject || el.videoWidth === 0 || el.readyState < 2) return "blank";
  return el.paused ? "paused" : "ok";
}

/** Packet counters, not track or transceiver state: a negotiated "sendrecv" that carries
 *  nothing was exactly the link nobody could see in the 2026-11-24 three-person call.
 *  `vdec` goes one step further, because arriving packets still say nothing about whether
 *  this browser can play them. */
export function mediaFlowFromReport(
  peerId: string,
  report: RTCStatsReport,
  baselines: Map<string, FlowBaseline>,
  nowMs: number = Date.now(),
): MediaFlow {
  const { totals: cur, vcodec, vfps: statFps, vfreeze, qlim } = read(report);
  cur.atMs = nowMs;
  const prev = baselines.get(peerId);
  baselines.set(peerId, cur);
  if (!prev) {
    return { audio: "unknown", video: "unknown", vcodec, vdec: "-", vfps: statFps, vfreeze, qlim };
  }
  const of = (k: Kind) => flowOf(cur[k].sent > prev[k].sent, cur[k].recv > prev[k].recv);
  const videoArrived = cur.video.recv > prev.video.recv;
  const framesDelta = cur.video.framesDecoded - prev.video.framesDecoded;
  const vdec: VideoDecode =
    framesDelta > 0 ? "ok" : videoArrived ? "stuck" : "-";
  let vfps: number | null = null;
  if (videoArrived) {
    if (statFps !== null) {
      vfps = statFps;
    } else if (prev.atMs !== undefined && nowMs > prev.atMs) {
      vfps = Math.max(0, Math.round(framesDelta / ((nowMs - prev.atMs) / 1000)));
    }
  }
  return {
    audio: of("audio"),
    video: of("video"),
    vcodec,
    vdec,
    vfps,
    vfreeze: videoArrived ? vfreeze : null,
    qlim,
  };
}
