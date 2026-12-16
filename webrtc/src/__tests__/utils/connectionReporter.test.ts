import {
  createConnectionReporter,
  detectBrowserVersion,
  detectDevice,
  type ConnSnapshot,
  type LinkReport,
} from "../../components/Video/connectionReporter";

const link = (o: Partial<LinkReport> = {}): LinkReport => ({
  p: "22-15-57aa-1111", state: "connected", ice: "connected", path: "direct",
  audio: "send+recv", video: "send+recv", vcodec: "vp8", vdec: "ok", dials: 1, offer: "ours",
  verdict: "connected-lan", pair: "host/host/udp",
  cand: { l: { h: 1, s: 0, p: 0, r: 0, m: 1 }, r: { h: 1, s: 0, p: 0, r: 0, m: 0 } }, ...o,
});

describe("connectionReporter", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const setup = (initial: ConnSnapshot) => {
    let snap = initial;
    const sent: Record<string, unknown>[] = [];
    const r = createConnectionReporter((json) => { sent.push(JSON.parse(json)); }, () => snap);
    return { sent, r, set: (s: ConnSnapshot) => { snap = s; } };
  };

  it("sends a change once a new link state holds for two ticks", () => {
    const { sent, r } = setup({ signaling: "open", links: [link()] });
    jest.advanceTimersByTime(3_000);
    expect(sent).toHaveLength(0);
    jest.advanceTimersByTime(3_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "conn-report", v: 1, trigger: "change", signaling: "open" });
    jest.advanceTimersByTime(30_000);
    expect(sent).toHaveLength(1);
    r.stop();
  });

  it("names the device type next to the browser", () => {
    const { sent, r } = setup({ signaling: "open", links: [link()] });
    jest.advanceTimersByTime(6_000);
    expect(sent[0].browser).toEqual({ ...detectBrowserVersion(), device: detectDevice() });
    r.stop();
  });

  it("does not send for a one-tick flicker", () => {
    const { sent, r, set } = setup({ signaling: "open", links: [link()] });
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(1);
    set({ signaling: "open", links: [link({ state: "disconnected" })] });
    jest.advanceTimersByTime(3_000);
    set({ signaling: "open", links: [link()] });
    jest.advanceTimersByTime(30_000);
    expect(sent).toHaveLength(1);
    r.stop();
  });

  it("defers a change inside the 10 s gap rather than dropping it", () => {
    const { sent, r, set } = setup({ signaling: "connecting", links: [] });
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(1);
    set({ signaling: "open", links: [link({ state: "connecting" })] });
    jest.advanceTimersByTime(3_000);
    expect(sent).toHaveLength(1);
    jest.advanceTimersByTime(3_000);
    expect(sent).toHaveLength(1);
    jest.advanceTimersByTime(4_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ trigger: "change", links: [{ state: "connecting" }] });
    r.stop();
  });

  it("sends a periodic report every 5 min with no change", () => {
    const { sent, r } = setup({ signaling: "open", links: [link()] });
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(1);
    jest.advanceTimersByTime(300_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ trigger: "periodic" });
    r.stop();
  });

  it("counts a vdec change as a change", () => {
    const { sent, r, set } = setup({ signaling: "open", links: [link()] });
    jest.advanceTimersByTime(6_000);
    set({ signaling: "open", links: [link({ vcodec: "h264" })] });
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(1);
    jest.advanceTimersByTime(4_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ links: [{ vcodec: "h264" }] });
    r.stop();
  });

  it("sends vdec=stuck only after it holds 2 ticks; a one-tick stuck goes out as the last value", () => {
    const { sent, r, set } = setup({ signaling: "open", links: [link()] });
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(1);
    set({ signaling: "open", links: [link({ vdec: "stuck" })] });
    jest.advanceTimersByTime(3_000);
    r.stop();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ trigger: "leave", links: [{ vdec: "ok" }] });
  });

  it("sends vdec=stuck once it has held 2 ticks", () => {
    const { sent, r, set } = setup({ signaling: "open", links: [link()] });
    jest.advanceTimersByTime(6_000);
    set({ signaling: "open", links: [link({ vdec: "stuck" })] });
    jest.advanceTimersByTime(12_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ trigger: "change", links: [{ vdec: "stuck" }] });
    r.stop();
  });

  it("sends leave on stop and nothing after", () => {
    const { sent, r } = setup({ signaling: "open", links: [link()] });
    r.stop();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ trigger: "leave" });
    r.stop();
    jest.advanceTimersByTime(600_000);
    expect(sent).toHaveLength(1);
  });

  it("retries a change the socket could not take yet, instead of counting it as sent", () => {
    let open = false;
    const sent: string[] = [];
    const r = createConnectionReporter(
      (json) => { if (!open) return false; sent.push(json); return true; },
      () => ({ signaling: "connecting", links: [] }),
    );
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(0);
    open = true;
    jest.advanceTimersByTime(3_000);
    expect(sent).toHaveLength(1);
    r.stop();
  });

  it("never throws out of the reporter when send or the snapshot throws", () => {
    const r = createConnectionReporter(
      () => { throw new Error("socket gone"); },
      () => { throw new Error("peer torn down"); },
    );
    expect(() => jest.advanceTimersByTime(600_000)).not.toThrow();
    expect(() => r.stop()).not.toThrow();
  });

  it("sends only the fields it defines, so a display name in the snapshot never leaves", () => {
    const named = { ...link(), name: "Juan Dela Cruz" } as LinkReport;
    const { sent, r } = setup({ signaling: "open", links: [named] });
    r.stop();
    expect(JSON.stringify(sent)).not.toContain("Juan");
  });

  it("sends verdict, pair, cand and turn", () => {
    const { sent, r } = setup({ signaling: "open", turn: "yes", links: [link()] });
    r.stop();
    expect(sent[0]).toMatchObject({
      turn: "yes",
      links: [{
        verdict: "connected-lan",
        pair: "host/host/udp",
        cand: { l: { h: 1, s: 0, p: 0, r: 0, m: 1 }, r: { h: 1, s: 0, p: 0, r: 0, m: 0 } },
      }],
    });
  });

  it("drops unknown fields such as addresses", () => {
    const withAddr = { ...link(), addresses: ["192.168.1.20"], srflxAddresses: ["203.0.113.7"] } as LinkReport;
    const { sent, r } = setup({ signaling: "open", links: [withAddr] });
    r.stop();
    const json = JSON.stringify(sent);
    expect(json).not.toContain("192.168");
    expect(json).not.toContain("203.0.113");
  });

  it("a verdict change triggers a change report", () => {
    const { sent, r, set } = setup({ signaling: "open", links: [link({ state: "connecting", verdict: "connecting", pair: null })] });
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(1);
    set({ signaling: "open", links: [link({ state: "connecting", verdict: "no-stun-reflexive", pair: null })] });
    jest.advanceTimersByTime(12_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ trigger: "change", links: [{ verdict: "no-stun-reflexive" }] });
    r.stop();
  });

  it("sends vplay=blank only after it holds 2 ticks and carries qlim/vfps/vfreeze/drops", () => {
    const { sent, r, set } = setup({ signaling: "open", links: [link({ vplay: "ok", qlim: "none", vfps: 24, vfreeze: 0, drops: 0 })] });
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(1);
    set({ signaling: "open", links: [link({ vplay: "blank", qlim: "none", vfps: 24, vfreeze: 0, drops: 0 })] });
    jest.advanceTimersByTime(3_000);
    // One tick of blank does not fire yet; a second tick does.
    set({ signaling: "open", links: [link({ vplay: "blank", qlim: "bandwidth", vfps: 12, vfreeze: 1, drops: 2 })] });
    jest.advanceTimersByTime(12_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      trigger: "change",
      links: [{ vplay: "blank", qlim: "bandwidth", vfps: 12, vfreeze: 1, drops: 2 }],
    });
    r.stop();
  });

  it("qlim changes alone do not trigger a change report", () => {
    const { sent, r, set } = setup({ signaling: "open", links: [link({ qlim: "none" })] });
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(1);
    set({ signaling: "open", links: [link({ qlim: "bandwidth" })] });
    jest.advanceTimersByTime(30_000);
    expect(sent).toHaveLength(1);
    r.stop();
    expect(sent[1]).toMatchObject({ trigger: "leave", links: [{ qlim: "bandwidth" }] });
  });

  it("candidate-count changes alone do not", () => {
    const { sent, r, set } = setup({ signaling: "open", links: [link()] });
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(1);
    set({ signaling: "open", links: [link({ cand: { l: { h: 3, s: 2, p: 0, r: 0, m: 1 }, r: { h: 2, s: 1, p: 0, r: 0, m: 0 } } })] });
    jest.advanceTimersByTime(30_000);
    expect(sent).toHaveLength(1);
    r.stop();
  });
});

describe("detectBrowserVersion", () => {
  const cases: Array<[string, string, { name: string; major: number | null }]> = [
    ["desktop Chrome",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36",
      { name: "chrome", major: 131 }],
    ["Edge",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.70",
      { name: "edge", major: 131 }],
    ["Firefox",
      "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
      { name: "firefox", major: 133 }],
    ["macOS Safari",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15",
      { name: "safari", major: 17 }],
    ["iPhone Safari",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      { name: "safari", major: 18 }],
    ["Chrome on iPhone",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
      { name: "chrome-ios", major: 131 }],
    ["Firefox on iPhone",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15",
      { name: "firefox-ios", major: 133 }],
    ["Facebook in-app",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/488.0.0.43.109;FBBV/650000000]",
      { name: "facebook", major: 17 }],
    ["Instagram in-app",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 355.0.0.20.108",
      { name: "instagram", major: 17 }],
    ["bare iOS webview",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
      { name: "ios-webview", major: 16 }],
    ["Samsung Internet",
      "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
      { name: "samsung", major: 26 }],
    ["unknown", "curl/8.5.0", { name: "other", major: null }],
  ];

  it.each(cases)("%s", (_label, ua, expected) => {
    expect(detectBrowserVersion(ua)).toEqual(expected);
  });
});

describe("detectDevice", () => {
  const cases: Array<[string, string, number, "phone" | "tablet" | "desktop"]> = [
    ["Android phone",
      "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
      5, "phone"],
    ["Android tablet (no Mobile token)",
      "Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      5, "tablet"],
    ["iPhone",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      5, "phone"],
    ["old iPad UA",
      "Mozilla/5.0 (iPad; CPU OS 15_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1",
      5, "tablet"],
    ["iPadOS posing as a Mac, told apart by touch",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
      5, "tablet"],
    ["real Mac",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15",
      0, "desktop"],
    ["Windows touch laptop",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36",
      10, "desktop"],
    ["Linux desktop",
      "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
      0, "desktop"],
  ];

  it.each(cases)("%s", (_label, ua, touch, expected) => {
    expect(detectDevice(ua, touch)).toBe(expected);
  });
});
