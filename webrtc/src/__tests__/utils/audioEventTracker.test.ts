import { createAudioEventTracker, isWarnEvent } from "../../components/Video/audioEventTracker";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; }, start };
}

describe("audioEventTracker", () => {
  it("records events with time since join, drains in order", () => {
    const c = clock();
    const tr = createAudioEventTracker({ now: c.now, startedAt: c.start });
    c.advance(5_000);
    tr.record("tab-hidden");
    c.advance(1_000);
    tr.record("self-muted");
    const { events, dropped } = tr.drain();
    expect(events.map((e) => [e.t, e.e])).toEqual([[5_000, "tab-hidden"], [6_000, "self-muted"]]);
    expect(dropped).toBe(0);
    expect(tr.drain().events).toEqual([]);
  });

  it("paired unmute/resume/visible carry gap_ms from their start event", () => {
    const c = clock();
    const tr = createAudioEventTracker({ now: c.now, startedAt: c.start });
    tr.record("mic-track-muted");
    c.advance(5_100);
    tr.record("mic-track-unmuted");
    tr.record("remote-track-muted", undefined, "22-1733050000000-0f8fad5b-aaaaaaaa");
    c.advance(700);
    tr.record("remote-track-unmuted", undefined, "22-1733050000000-0f8fad5b-aaaaaaaa");
    const ev = tr.drain().events;
    expect(ev[1]).toMatchObject({ e: "mic-track-unmuted", d: { gap_ms: 5_100 } });
    expect(ev[3]).toMatchObject({ e: "remote-track-unmuted", p: "aaaaaaaa", d: { gap_ms: 700 } });
  });

  it("keeps trailing 8 chars of peer ids so same-room peers do not collide", () => {
    const tr = createAudioEventTracker();
    tr.record("remote-track-muted", undefined, "22-1733050000000-0f8fad5b-41f79ca6");
    tr.record("remote-track-muted", undefined, "22-1733050000000-0f8fad5b-aba341ae");
    expect(tr.drain().events.map((e) => e.p)).toEqual(["41f79ca6", "aba341ae"]);
  });

  it("caps at 20 per minute and counts the rest as dropped", () => {
    const c = clock();
    const tr = createAudioEventTracker({ now: c.now, startedAt: c.start });
    for (let i = 0; i < 25; i++) tr.record("devices-changed", { audio_in: 1 });
    let out = tr.drain();
    expect(out.events).toHaveLength(20);
    expect(out.dropped).toBe(5);
    c.advance(60_000);
    tr.record("devices-changed", { audio_in: 2 });
    out = tr.drain();
    expect(out.events).toHaveLength(1);
    expect(out.dropped).toBe(0);
  });

  it("devices-changed carries counts only, never labels", () => {
    const tr = createAudioEventTracker();
    tr.record("devices-changed", { audio_in: 2, audio_out: 1, label: "Juan's AirPods Pro" });
    expect(tr.drain().events[0].d).toEqual({ audio_in: 2, audio_out: 1 });
  });

  it("a throwing listener body never escapes (record is safe to call from any handler)", () => {
    const tr = createAudioEventTracker({ onEvent: () => { throw new Error("boom"); } });
    expect(() => tr.record("tab-hidden")).not.toThrow();
  });

  it("classifies warn events, including state-dependent ones", () => {
    expect(isWarnEvent({ e: "mic-track-muted" })).toBe(true);
    expect(isWarnEvent({ e: "mic-track-unmuted" })).toBe(false);
    expect(isWarnEvent({ e: "ice-state", d: { state: "disconnected" } })).toBe(true);
    expect(isWarnEvent({ e: "ice-state", d: { state: "connected" } })).toBe(false);
    expect(isWarnEvent({ e: "cpu-pressure", d: { state: "critical" } })).toBe(true);
    expect(isWarnEvent({ e: "cpu-pressure", d: { state: "fair" } })).toBe(false);
  });
});
