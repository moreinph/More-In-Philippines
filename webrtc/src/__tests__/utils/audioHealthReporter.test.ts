import { createAudioHealthReporter, detectBrowser } from "../../components/Video/audioHealthReporter";
import { createAudioEventTracker } from "../../components/Video/audioEventTracker";
import type { AudioSample } from "../../components/Utils/audioStats";

const sample = (o: Partial<AudioSample> = {}): AudioSample => ({
  peerId: "peer-1234567890abcdef", outPackets: 100, outLevelDb: -30, remoteLossPct: 0, rttMs: 40,
  inPackets: 100, inLossPct: 0, inLevelDb: -30, concealedPct: 0, silentConcealedPct: 0,
  audibleConcealedPct: 0, concealmentEvents: 0, playoutSynthMs: 0, jitterMs: 2, latePct: 0, path: "direct", ...o,
});

describe("audioHealthReporter", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const setup = () => {
    const sent: Record<string, unknown>[] = [];
    const events = createAudioEventTracker();
    const r = createAudioHealthReporter((json) => sent.push(JSON.parse(json)), { events });
    return { sent, r, events };
  };

  it("sends a periodic report every 60 s", () => {
    const { sent, r } = setup();
    r.onAudioSample(sample());
    jest.advanceTimersByTime(60_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "audio-health", v: 1, trigger: "periodic", periodSec: 60 });
    jest.advanceTimersByTime(60_000);
    expect(sent).toHaveLength(2);
    r.stop();
  });

  it("sends immediately on a dropout, but not twice within 10 s", () => {
    const { sent, r } = setup();
    r.onAudioSample(sample({ inLossPct: 20 }));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ trigger: "dropout" });
    r.onAudioSample(sample({ inLossPct: 20 }));
    expect(sent).toHaveLength(1);
    jest.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(2);
    r.stop();
  });

  it("report carries no addresses and keeps trailing 8 chars so same-room peers do not collide", () => {
    const { sent, r } = setup();
    r.onAudioSample(sample({ peerId: "22-1733050000000-0f8fad5b-41f79ca6" }));
    r.onAudioSample(sample({ peerId: "22-1733050000000-0f8fad5b-aba341ae" }));
    r.flush("leave");
    const json = JSON.stringify(sent[0]);
    expect((sent[0].peers as { p: string }[]).map((p) => p.p)).toEqual(["41f79ca6", "aba341ae"]);
    expect(json).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    expect(json).not.toContain("22-1733050000000");
    r.stop();
  });

  it("a throwing send does not throw out of the reporter", () => {
    const r = createAudioHealthReporter(() => { throw new Error("socket closed"); });
    expect(() => r.flush("leave")).not.toThrow();
    expect(() => r.onAudioSample(sample({ inLossPct: 50 }))).not.toThrow();
    r.stop();
  });

  it('flush("leave") sends once on stop and nothing more after', () => {
    const { sent, r } = setup();
    r.stop();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ trigger: "leave" });
    jest.advanceTimersByTime(180_000);
    r.onAudioSample(sample({ inLossPct: 50 }));
    expect(sent).toHaveLength(1);
  });

  it("a WARN event flushes immediately, respecting the 10 s gap", () => {
    const sent: Record<string, unknown>[] = [];
    const holder: { reporter?: ReturnType<typeof createAudioHealthReporter> } = {};
    const events = createAudioEventTracker({ onEvent: (ev) => holder.reporter?.onEvent(ev) });
    const reporter = createAudioHealthReporter((json) => sent.push(JSON.parse(json)), { events });
    holder.reporter = reporter;
    events.record("tab-hidden");
    expect(sent).toHaveLength(0);
    events.record("mic-track-muted");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ trigger: "event" });
    expect((sent[0].events as { e: string }[]).map((e) => e.e)).toEqual(["tab-hidden", "mic-track-muted"]);
    events.record("mic-track-ended");
    expect(sent).toHaveLength(1);
    jest.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(2);
    reporter.stop();
  });

  it("events ride along in the periodic report", () => {
    const { sent, r, events } = setup();
    events.record("self-muted");
    jest.advanceTimersByTime(60_000);
    expect((sent[0].events as { e: string }[])[0].e).toBe("self-muted");
    r.stop();
  });

  it("no outbound packets while self-muted is not a dropout", () => {
    const { sent, r } = setup();
    r.setContext({ selfMuted: true });
    r.onAudioSample(sample({ outPackets: 0 }));
    expect(sent).toHaveLength(0);
    r.stop();
  });

  it("send loss counts under send-loss; jitter, late and audible gaps keep the window's worst", () => {
    const { sent, r } = setup();
    r.onAudioSample(sample({ jitterMs: 40, latePct: 2, concealedPct: 20, audibleConcealedPct: 3 }));
    r.onAudioSample(sample({ jitterMs: 10, latePct: 0, concealedPct: 5, audibleConcealedPct: 1, remoteLossPct: 6 }));
    expect(sent).toHaveLength(1);
    expect((sent[0].peers as unknown[])[0]).toMatchObject({
      dropouts: { "send-loss": 1 },
      jitterMs: 40,
      latePct: 2,
      worstConcealedPct: 20,
      worstAudibleConcealedPct: 3,
      remoteLossPct: 6,
    });
    r.stop();
  });

  it("mic cuts are summed across monitor windows and trigger a report", () => {
    const { sent, r } = setup();
    r.onMicCut({ windowMs: 10_000, speechMs: 6_000, cutMs: 0, cuts: 0, rawP50Db: -30, rawP10Db: -45 });
    expect(sent).toHaveLength(0);
    r.onMicCut({ windowMs: 10_000, speechMs: 5_000, cutMs: 800, cuts: 3, rawP50Db: -31, rawP10Db: -50 });
    expect(sent[0]).toMatchObject({ mic: { cuts: 3, cutMs: 800, speechMs: 11_000, rawP10Db: -50 } });
    r.stop();
  });

  it("detectBrowser", () => {
    expect(detectBrowser("Mozilla/5.0 Chrome/131.0 Safari/537.36")).toBe("chrome");
    expect(detectBrowser("Mozilla/5.0 Firefox/133.0")).toBe("firefox");
    expect(detectBrowser("Mozilla/5.0 Version/17.0 Safari/605.1.15")).toBe("safari");
  });
});
