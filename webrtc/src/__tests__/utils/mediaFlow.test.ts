import { mediaFlowFromReport, videoPlaybackOf, type FlowBaseline } from "../../components/Utils/mediaFlow";

type Entry = Record<string, unknown> & { id: string; type: string };
const report = (entries: Entry[]) => new Map(entries.map((e) => [e.id, e])) as unknown as RTCStatsReport;

const rtp = (kind: "audio" | "video", sent: number, recv: number): Entry[] => [
  { id: `out-${kind}`, type: "outbound-rtp", kind, packetsSent: sent },
  { id: `in-${kind}`, type: "inbound-rtp", kind, packetsReceived: recv },
];

function twoSamples(first: Entry[], second: Entry[]) {
  const baselines = new Map<string, FlowBaseline>();
  mediaFlowFromReport("p", report(first), baselines);
  return mediaFlowFromReport("p", report(second), baselines);
}

describe("mediaFlowFromReport", () => {
  it("is unknown on the first sample", () => {
    expect(mediaFlowFromReport("p", report([...rtp("audio", 10, 10)]), new Map())).toMatchObject({
      audio: "unknown",
      video: "unknown",
    });
  });

  it("is send+recv when both counters rise", () => {
    expect(twoSamples(rtp("audio", 10, 10), rtp("audio", 60, 55)).audio).toBe("send+recv");
  });

  it("is recv only when the outbound counter is flat", () => {
    expect(twoSamples(rtp("audio", 10, 10), rtp("audio", 10, 55)).audio).toBe("recv");
  });

  it("is none when both counters are flat", () => {
    expect(twoSamples(rtp("audio", 10, 10), rtp("audio", 10, 10)).audio).toBe("none");
  });

  it("reads each kind separately", () => {
    const flow = twoSamples(
      [...rtp("audio", 10, 10), ...rtp("video", 5, 5)],
      [...rtp("audio", 60, 60), ...rtp("video", 5, 5)],
    );
    expect(flow).toMatchObject({ audio: "send+recv", video: "none" });
  });

  it("sums several outbound entries of one kind, as simulcast layers report", () => {
    const layers = (a: number, b: number): Entry[] => [
      { id: "v1", type: "outbound-rtp", kind: "video", packetsSent: a },
      { id: "v2", type: "outbound-rtp", kind: "video", packetsSent: b },
    ];
    expect(twoSamples(layers(10, 10), layers(10, 40)).video).toBe("send");
  });

  it("is none for a kind with no rtp entries at all", () => {
    expect(twoSamples(rtp("audio", 1, 1), rtp("audio", 2, 2)).video).toBe("none");
  });
});

describe("mediaFlowFromReport inbound video decode", () => {
  const video = (recv: number, framesDecoded: number, codecId: string | null = "c1"): Entry[] => [
    {
      id: "in-video", type: "inbound-rtp", kind: "video", packetsReceived: recv, framesDecoded,
      ...(codecId ? { codecId } : {}),
    },
    { id: "c1", type: "codec", mimeType: "video/VP8", payloadType: 96 },
    { id: "c2", type: "codec", mimeType: "audio/opus", payloadType: 111 },
  ];

  it("is ok when framesDecoded rises", () => {
    expect(twoSamples(video(10, 5), video(60, 40)).vdec).toBe("ok");
  });

  it("is stuck when video packets rise and framesDecoded is flat", () => {
    expect(twoSamples(video(10, 5), video(60, 5)).vdec).toBe("stuck");
  });

  it("is - for vdec and vcodec with no inbound video", () => {
    const flow = twoSamples(rtp("audio", 1, 1), rtp("audio", 2, 2));
    expect(flow.vdec).toBe("-");
    expect(flow.vcodec).toBe("-");
  });

  it("is - for vdec when video packets stopped, as with a camera turned off", () => {
    expect(twoSamples(video(60, 40), video(60, 40)).vdec).toBe("-");
  });

  it("looks the codec up through codecId", () => {
    expect(twoSamples(video(10, 5), video(60, 40)).vcodec).toBe("vp8");
  });

  it("is - for vcodec on a Firefox-shaped report without codecId", () => {
    expect(twoSamples(video(10, 5, null), video(60, 40, null)).vcodec).toBe("-");
  });

  it("is - for vdec on the first sample", () => {
    expect(mediaFlowFromReport("p", report(video(10, 5)), new Map()).vdec).toBe("-");
  });

  it("reads vfps, vfreeze, and outbound qlim from stats", () => {
    const baselines = new Map<string, FlowBaseline>();
    const first: Entry[] = [
      { id: "in-v", type: "inbound-rtp", kind: "video", packetsReceived: 10, framesDecoded: 10, freezeCount: 1 },
      { id: "out-v", type: "outbound-rtp", kind: "video", packetsSent: 10, qualityLimitationReason: "cpu" },
    ];
    const second: Entry[] = [
      { id: "in-v", type: "inbound-rtp", kind: "video", packetsReceived: 60, framesDecoded: 58, framesPerSecond: 24.4, freezeCount: 2 },
      { id: "out-v", type: "outbound-rtp", kind: "video", packetsSent: 60, qualityLimitationReason: "bandwidth" },
    ];
    mediaFlowFromReport("p", report(first), baselines, 1_000);
    const flow = mediaFlowFromReport("p", report(second), baselines, 3_000);
    expect(flow).toMatchObject({ vdec: "ok", vfps: 24, vfreeze: 2, qlim: "bandwidth" });
  });

  it("derives vfps from framesDecoded delta when framesPerSecond is absent", () => {
    const baselines = new Map<string, FlowBaseline>();
    mediaFlowFromReport("p", report(video(10, 10)), baselines, 1_000);
    const flow = mediaFlowFromReport("p", report(video(60, 40)), baselines, 3_000);
    expect(flow.vfps).toBe(15);
  });
});

describe("videoPlaybackOf", () => {
  it("returns - when no remote video is arriving", () => {
    expect(videoPlaybackOf(null, "none")).toBe("-");
    expect(videoPlaybackOf(null, "send")).toBe("-");
  });

  it("detects blank, paused, and ok video elements when video arrives", () => {
    expect(videoPlaybackOf(null, "recv")).toBe("blank");
    expect(videoPlaybackOf({ srcObject: null, videoWidth: 640, readyState: 4, paused: false }, "send+recv")).toBe("blank");
    expect(videoPlaybackOf({ srcObject: {} as MediaStream, videoWidth: 0, readyState: 4, paused: false }, "send+recv")).toBe("blank");
    expect(videoPlaybackOf({ srcObject: {} as MediaStream, videoWidth: 640, readyState: 1, paused: false }, "send+recv")).toBe("blank");
    expect(videoPlaybackOf({ srcObject: {} as MediaStream, videoWidth: 640, readyState: 4, paused: true }, "send+recv")).toBe("paused");
    expect(videoPlaybackOf({ srcObject: {} as MediaStream, videoWidth: 640, readyState: 4, paused: false }, "send+recv")).toBe("ok");
  });
});
