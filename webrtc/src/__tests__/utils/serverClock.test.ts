import {
  ensureServerClock,
  serverNowS,
  serverNowMs,
  withServerTime,
  onServerTime,
  __resetServerClockForTest,
  SERVER_CLOCK_TIMEOUT_MS,
  SERVER_CLOCK_MAX_RTT_MS,
  SERVER_CLOCK_REMEASURE_MS,
  SERVER_CLOCK_RETRY_MS,
} from "../../components/Utils/serverClock";

const T0 = Date.UTC(2026, 11, 16, 7, 0, 0);

describe("server clock", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T0);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("measures the offset, halving the round trip", async () => {
    // Answers after 200 ms with the server's time at the midpoint, 300 s ahead of this clock.
    const fetchNowMs = jest.fn(async () => {
      jest.advanceTimersByTime(100);
      const serverMs = Date.now() + 300_000;
      jest.advanceTimersByTime(100);
      return serverMs;
    });
    __resetServerClockForTest({ fetchNowMs });

    await ensureServerClock();

    expect(serverNowS()).toBe(Math.floor((Date.now() + 300_000) / 1000));
  });

  it("gives the server's time to the millisecond, so two messages sent in one second keep their order", async () => {
    __resetServerClockForTest({ fetchNowMs: async () => Date.now() + 300_000 });
    await ensureServerClock();

    expect(serverNowMs()).toBe(Date.now() + 300_000);
  });

  it("stays at 0 when the server is unreachable", async () => {
    __resetServerClockForTest({ fetchNowMs: () => Promise.reject(new Error("offline")) });

    await expect(ensureServerClock()).resolves.toBeUndefined();

    expect(serverNowS()).toBe(Math.floor(Date.now() / 1000));
  });

  it("stays at 0 when the server answers slower than the timeout", async () => {
    __resetServerClockForTest({ fetchNowMs: () => new Promise<number>(() => {}) });

    const done = ensureServerClock();
    jest.advanceTimersByTime(SERVER_CLOCK_TIMEOUT_MS);
    await done;

    expect(serverNowS()).toBe(Math.floor(Date.now() / 1000));
  });

  it("discards a sample with a long round trip and keeps the previous offset", async () => {
    let call = 0;
    const fetchNowMs = jest.fn(async () => {
      call += 1;
      if (call === 1) return Date.now() + 300_000;
      // Second sample claims 1 h ahead but took longer than the round-trip limit.
      jest.advanceTimersByTime(SERVER_CLOCK_MAX_RTT_MS + 1);
      return Date.now() + 3_600_000;
    });
    __resetServerClockForTest({ fetchNowMs });

    await ensureServerClock();
    jest.advanceTimersByTime(SERVER_CLOCK_REMEASURE_MS + 1);
    await ensureServerClock();

    expect(fetchNowMs).toHaveBeenCalledTimes(2);
    expect(serverNowS()).toBe(Math.floor((Date.now() + 300_000) / 1000));
  });

  it("re-measures after the interval, not before", async () => {
    const fetchNowMs = jest.fn(async () => Date.now() + 300_000);
    __resetServerClockForTest({ fetchNowMs });

    await ensureServerClock();
    await ensureServerClock();
    expect(fetchNowMs).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(SERVER_CLOCK_REMEASURE_MS + 1);
    await ensureServerClock();
    expect(fetchNowMs).toHaveBeenCalledTimes(2);
  });

  it("retries a failed measurement soon, but not on every call", async () => {
    let call = 0;
    const fetchNowMs = jest.fn(async () => {
      call += 1;
      if (call === 1) throw new Error("offline");
      return Date.now() + 300_000;
    });
    __resetServerClockForTest({ fetchNowMs });

    await ensureServerClock();
    await ensureServerClock();
    expect(fetchNowMs).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(SERVER_CLOCK_RETRY_MS + 1);
    await ensureServerClock();
    expect(fetchNowMs).toHaveBeenCalledTimes(2);
    expect(serverNowS()).toBe(Math.floor((Date.now() + 300_000) / 1000));
  });

  it("shares one measurement between callers that arrive together", async () => {
    const fetchNowMs = jest.fn(async () => Date.now() + 300_000);
    __resetServerClockForTest({ fetchNowMs });

    await Promise.all([ensureServerClock(), ensureServerClock()]);

    expect(fetchNowMs).toHaveBeenCalledTimes(1);
  });

  describe("a clock changed after chat connected", () => {
    // The server's true time runs on the steady clock; the device's wall clock is what someone changes.
    const P0 = performance.now();
    const trueNowMs = () => T0 + (performance.now() - P0);
    const HOUR = 3_600_000;

    it("set back 2 h: still gives the server's time, at once", async () => {
      __resetServerClockForTest({ fetchNowMs: async () => trueNowMs() });
      await ensureServerClock();

      jest.setSystemTime(Date.now() - 2 * HOUR);

      expect(Math.abs(serverNowS() * 1000 - trueNowMs())).toBeLessThan(1_000);
      expect(Math.abs(withServerTime(() => Date.now()) - trueNowMs())).toBeLessThan(1_000);
    });

    it("set forward 2 h: measured again straight away", async () => {
      const fetchNowMs = jest.fn(async () => trueNowMs());
      __resetServerClockForTest({ fetchNowMs });
      await ensureServerClock();

      jest.setSystemTime(Date.now() + 2 * HOUR);
      serverNowS();
      await jest.advanceTimersByTimeAsync(0);

      expect(fetchNowMs).toHaveBeenCalledTimes(2);
      expect(Math.abs(serverNowS() * 1000 - trueNowMs())).toBeLessThan(1_000);
    });

    it("fixed mid-chat (was 2 h slow, set right): back to the server's time", async () => {
      jest.setSystemTime(T0 - 2 * HOUR);
      __resetServerClockForTest({ fetchNowMs: async () => trueNowMs() });
      await ensureServerClock();

      jest.setSystemTime(trueNowMs());
      serverNowS();
      await jest.advanceTimersByTimeAsync(0);

      expect(Math.abs(serverNowS() * 1000 - trueNowMs())).toBeLessThan(1_000);
      expect(Math.abs(withServerTime(() => Date.now()) - trueNowMs())).toBeLessThan(1_000);
    });

    it("set back 2 h: the 10-minute re-measure still happens on time", async () => {
      const fetchNowMs = jest.fn(async () => trueNowMs());
      __resetServerClockForTest({ fetchNowMs });
      await ensureServerClock();
      jest.setSystemTime(Date.now() - 2 * HOUR);
      serverNowS();
      await jest.advanceTimersByTimeAsync(0);
      const callsAfterJump = fetchNowMs.mock.calls.length;

      jest.advanceTimersByTime(SERVER_CLOCK_REMEASURE_MS + 1);
      await ensureServerClock();

      expect(fetchNowMs).toHaveBeenCalledTimes(callsAfterJump + 1);
    });
  });

  it("withServerTime shows the server's time inside and the device's after", async () => {
    __resetServerClockForTest({ fetchNowMs: async () => Date.now() + 7_200_000 });
    await ensureServerClock();
    const device = Date.now();

    const inside = withServerTime(() => Date.now());

    expect(inside - device).toBe(7_200_000);
    expect(Date.now()).toBe(device);
  });

  it("withServerTime puts the device's clock back when the call throws", async () => {
    __resetServerClockForTest({ fetchNowMs: async () => Date.now() + 7_200_000 });
    await ensureServerClock();
    const before = Date.now;

    expect(() => withServerTime(() => { throw new Error("boom"); })).toThrow("boom");

    expect(Date.now).toBe(before);
  });

  it("onServerTime runs every method on the server's time, keeping `this`", async () => {
    __resetServerClockForTest({ fetchNowMs: async () => Date.now() - 300_000 });
    await ensureServerClock();
    const target = { base: 5, read(add: number) { return this.base + add + Date.now(); } };

    const wrapped = onServerTime(target);

    expect(wrapped.read(1) - (5 + 1 + Date.now())).toBe(-300_000);
    expect(wrapped.base).toBe(5);
  });
});
