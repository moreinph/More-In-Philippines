import { readFileSync } from "fs";
import { join } from "path";

const seen: { during: number[] } = { during: [] };

jest.mock("../../mls-wasm-pkg/mls_wasm.js", () => {
  class MlsEngine {
    static createForPubkey() {
      return new MlsEngine();
    }
    setDeviceId() {}
    // Three declared parameters: assertWasmUpToDate refuses an engine whose createGroup takes fewer.
    createGroup(kp: string, relays: string[], kind: string) {
      return JSON.stringify({ kp, relays, kind });
    }
    createGroupWithMembers() {}
    addMembers() {}
    mergePendingCommit() {}
    alreadyProcessed() {}
    createUnsignedKeyPackage() {
      seen.during.push(Date.now());
      return JSON.stringify({ created_at: Math.floor(Date.now() / 1000) });
    }
    processMessage() {
      seen.during.push(Date.now());
      throw new Error("bad event");
    }
  }
  return { __esModule: true, default: () => Promise.resolve(), MlsEngine };
});

import { createEngine } from "../../components/Utils/mlsEngine";
import { __resetServerClockForTest, __setServerClockOffsetForTest, serverNowS } from "../../components/Utils/serverClock";

// The engine's encryption libraries read the clock themselves; on a device minutes or hours off,
// their key and message checks refused the other side even after invites were fixed.
describe("the chat engine runs on the server's time", () => {
  const realDateNow = Date.now;
  beforeEach(() => {
    seen.during = [];
    __setServerClockOffsetForTest(2 * 3600_000);
  });
  afterEach(() => {
    Date.now = realDateNow;
  });

  test("engine calls see the server's time", async () => {
    const engine = await createEngine("ab".repeat(32));
    const before = Date.now();

    const kp = JSON.parse(await engine.createUnsignedKeyPackage(["wss://r"])) as { created_at: number };

    expect(seen.during[0] - before).toBeGreaterThanOrEqual(2 * 3600_000);
    expect(seen.during[0] - before).toBeLessThan(2 * 3600_000 + 1_000);
    expect(kp.created_at).toBeGreaterThanOrEqual(Math.floor((before + 2 * 3600_000) / 1000));
  });

  test("the real clock is back after a call, even one that throws", async () => {
    const engine = await createEngine("ab".repeat(32));

    await expect(engine.processMessage("{}")).rejects.toThrow("bad event");

    expect(seen.during).toHaveLength(1);
    expect(Date.now).toBe(realDateNow);
    expect(Math.abs(Date.now() - new Date().getTime())).toBeLessThan(1_000);
  });

  test("starting the engine measures the server's time, for a conversation that needs no new invitation", async () => {
    // Reopening an existing conversation publishes no key and receives no invitation, which were
    // the only other places the time was measured; that page then stamped messages with its own clock.
    const fetchNowMs = jest.fn(async () => realDateNow() + 2 * 3600_000);
    __resetServerClockForTest({ fetchNowMs });

    await createEngine("ab".repeat(32));

    expect(fetchNowMs).toHaveBeenCalledTimes(1);
    expect(serverNowS() - Math.floor(realDateNow() / 1000)).toBeGreaterThanOrEqual(2 * 3600 - 1);
  });

  test("the engine reads the time only through Date.now", () => {
    // A rebuild that adds another clock source (performance.now, new Date) would escape the swap
    // above and quietly bring back the failure on badly set clocks.
    const glue = readFileSync(join(__dirname, "../../mls-wasm-pkg/mls_wasm.js"), "utf8");
    const reads = glue.match(/Date\.now\(\)|performance\.now|new Date\b|timeOrigin|getTime\(\)/g) ?? [];
    expect(reads).toEqual(["Date.now()"]);
  });
});
