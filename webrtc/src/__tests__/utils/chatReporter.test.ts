import { chatLinesFrom, createChatReporter, type ChatSnapshot } from "../../components/Video/chatReporter";
import {
  forgetChatLine,
  recordChatStage,
  recordChatStaleInvite,
} from "../../components/Utils/chatDiagnostics";

const HEX_B = "bb".repeat(32);
const HEX_C = "cc".repeat(32);
const toHex = (npub: string) => ({ npub1b: HEX_B, npub1c: HEX_C, npub1self: "aa".repeat(32) }[npub] ?? "");

describe("chatLinesFrom", () => {
  afterEach(() => {
    forgetChatLine(HEX_B);
    forgetChatLine(HEX_C);
  });

  it("names each line by the peer's call id, skipping self and peers with no key", () => {
    recordChatStage(HEX_B, "awaiting-invite");
    recordChatStaleInvite(HEX_B, 245);
    recordChatStage(HEX_C, "open");
    const roster = { "me-1": "npub1self", "b-2": "npub1b", "c-3": "npub1c", "d-4": null };
    const lines = chatLinesFrom(roster, "me-1", Date.now(), toHex);
    expect(lines.map((l) => l.p)).toEqual(["b-2", "c-3"]);
    expect(lines[0]).toMatchObject({ stage: "awaiting-invite", verdict: "awaiting-invite", staleInvites: 1, stale: false });
    expect(lines[1]).toMatchObject({ stage: "open", verdict: "connected" });
  });

  it("reports how long the line has been in its stage, in seconds", () => {
    const t0 = Date.now();
    recordChatStage(HEX_B, "awaiting-invite");
    const [line] = chatLinesFrom({ "b-2": "npub1b" }, "me-1", t0 + 247_000, toHex);
    expect(line.forS).toBe(247);
  });

  it("sends error codes as short lowercase words and anything else as other", () => {
    recordChatStage(HEX_B, "failed", { error: "MLS_HANDSHAKE_TIMEOUT" });
    recordChatStage(HEX_C, "failed", { error: "Error: relay wss://x.example closed" });
    const lines = chatLinesFrom({ "b-2": "npub1b", "c-3": "npub1c" }, "me-1", Date.now(), toHex);
    expect(lines[0].err).toBe("mls-handshake-timeout");
    expect(lines[1].err).toBe("other");
  });

  it("skips a peer whose chat has not started", () => {
    expect(chatLinesFrom({ "b-2": "npub1b" }, "me-1", Date.now(), toHex)).toEqual([]);
  });

  it("caps the lines at four", () => {
    const hexes = ["11", "22", "33", "44", "55"].map((h) => h.repeat(32));
    hexes.forEach((h) => recordChatStage(h, "open"));
    const roster = Object.fromEntries(hexes.map((_h, i) => [`p-${i}`, `npub1x${i}`]));
    const lines = chatLinesFrom(roster, "me-1", Date.now(), (n) => hexes[Number(n.slice(-1))]);
    expect(lines).toHaveLength(4);
    hexes.forEach(forgetChatLine);
  });
});

describe("chatReporter", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const line = (o: Partial<ChatSnapshot["lines"][number]> = {}): ChatSnapshot["lines"][number] => ({
    p: "b-2", stage: "awaiting-invite", verdict: "awaiting-invite", forS: 5, err: null,
    kp: 1, welcome: 0, stale: false, staleInvites: 0, ghosts: 0, ...o,
  });

  const setup = (initial: ChatSnapshot) => {
    let snap = initial;
    const sent: Record<string, unknown>[] = [];
    const r = createChatReporter((json) => { sent.push(JSON.parse(json)); }, () => snap);
    return { sent, r, set: (s: ChatSnapshot) => { snap = s; } };
  };

  it("sends once a state holds for two ticks, with the browser's own clock", () => {
    const { sent, r } = setup({ signer: "ok", relays: "ok", lines: [line()] });
    jest.advanceTimersByTime(3_000);
    expect(sent).toHaveLength(0);
    jest.advanceTimersByTime(3_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "chat-report", v: 1, trigger: "change", signer: "ok", relays: "ok" });
    expect(sent[0].sentAt).toBe(Date.now());
    r.stop();
  });

  it("does not resend while only the time in stage grows", () => {
    const { sent, r, set } = setup({ signer: "ok", relays: "ok", lines: [line()] });
    jest.advanceTimersByTime(6_000);
    set({ signer: "ok", relays: "ok", lines: [line({ forS: 40 })] });
    jest.advanceTimersByTime(30_000);
    expect(sent).toHaveLength(1);
    r.stop();
  });

  it("sends again when a line passes a minute without opening", () => {
    const { sent, r, set } = setup({ signer: "ok", relays: "ok", lines: [line({ forS: 50 })] });
    jest.advanceTimersByTime(6_000);
    set({ signer: "ok", relays: "ok", lines: [line({ forS: 61 })] });
    jest.advanceTimersByTime(12_000);
    expect(sent).toHaveLength(2);
    expect((sent[1].lines as Array<{ forS: number }>)[0].forS).toBe(61);
    r.stop();
  });

  it("sends when a stage, a stale invite or the signer changes", () => {
    const { sent, r, set } = setup({ signer: "ok", relays: "ok", lines: [line()] });
    jest.advanceTimersByTime(6_000);
    set({ signer: "ok", relays: "ok", lines: [line({ stage: "open", verdict: "connected" })] });
    jest.advanceTimersByTime(12_000);
    set({ signer: "ok", relays: "ok", lines: [line({ stage: "open", verdict: "connected", staleInvites: 1 })] });
    jest.advanceTimersByTime(12_000);
    set({ signer: "refused", relays: "ok", lines: [line({ stage: "open", verdict: "connected", staleInvites: 1 })] });
    jest.advanceTimersByTime(12_000);
    expect(sent.map((s) => s.trigger)).toEqual(["change", "change", "change", "change"]);
    r.stop();
  });

  it("sends with no lines yet, so the clock is checked before the chat starts", () => {
    const { sent, r } = setup({ signer: "-", relays: "-", lines: [] });
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(1);
    expect(sent[0].lines).toEqual([]);
    r.stop();
  });

  it("sends every five minutes and once on leave", () => {
    const { sent, r } = setup({ signer: "ok", relays: "ok", lines: [line({ stage: "open", verdict: "connected" })] });
    jest.advanceTimersByTime(300_000);
    expect(sent.map((s) => s.trigger)).toEqual(["change", "periodic"]);
    r.stop();
    expect(sent.map((s) => s.trigger)).toEqual(["change", "periodic", "leave"]);
    r.stop();
    expect(sent).toHaveLength(3);
  });

  it("retries a report the socket could not take", () => {
    let accept = false;
    const sent: unknown[] = [];
    const r = createChatReporter((json) => { if (!accept) return false; sent.push(json); }, () => ({ signer: "ok", relays: "ok", lines: [] }));
    jest.advanceTimersByTime(6_000);
    expect(sent).toHaveLength(0);
    accept = true;
    jest.advanceTimersByTime(3_000);
    expect(sent).toHaveLength(1);
    r.stop();
  });

  it("a throwing snapshot never breaks the call", () => {
    const r = createChatReporter(() => {}, () => { throw new Error("boom"); });
    expect(() => jest.advanceTimersByTime(400_000)).not.toThrow();
    expect(() => r.stop()).not.toThrow();
  });
});
