/**
 * chatDiagnostics — the verdict classifier and the stage recorder.
 *
 * `classifyChatVerdict` is pure and clock-injected, so every diagnosis can be
 * asserted from a synthetic record with no MLS engine, relay or socket
 * involved. That is where the real logic lives; the panel on top is
 * presentational.
 */
import {
  classifyChatVerdict,
  recordChatStage,
  recordChatGhostDropped,
  recordChatGroupChoice,
  recordChatStrayMessage,
  recordChatStaleInvite,
  recordChatRoomState,
  getChatRoomState,
  STALE_INVITE_COUNT_MAX_AGE_S,
  forgetChatLine,
  getChatLineDiag,
  formatChatDiagnostics,
  type ChatLineDiag,
} from "../../components/Utils/chatDiagnostics";

const PEER = "ab".repeat(32);

const record = (over: Partial<ChatLineDiag> = {}): ChatLineDiag => ({
  peerPubkeyHex: PEER,
  stage: "fetching-peer-key-package",
  stageStartedAt: 1_000,
  firstSeenAt: 1_000,
  openedAt: null,
  timeToConnectMs: null,
  lastError: null,
  keyPackageFetchAttempts: 0,
  welcomeSendAttempts: 0,
  peerKeyPackageStale: false,
  groupId: null,
  ghostsDropped: 0,
  groupsWithPeer: null,
  groupChosenBy: null,
  strayMessages: 0,
  lastStrayGroupId: null,
  staleInvites: 0,
  ...over,
});

afterEach(() => forgetChatLine(PEER));

describe("classifyChatVerdict", () => {
  test("an open line is connected", () => {
    expect(classifyChatVerdict(record({ stage: "open" }), 5_000)).toBe("connected");
  });

  test("a failed line is failed", () => {
    expect(classifyChatVerdict(record({ stage: "failed" }), 5_000)).toBe("failed");
  });

  test("waiting on the peer's key package reads as waiting-for-peer while still young", () => {
    expect(classifyChatVerdict(record(), 10_000)).toBe("waiting-for-peer");
  });

  test("the same wait becomes timed-out once past the handshake timeout", () => {
    // 60s handshake timeout; the loop keeps retrying but the user is owed the truth.
    expect(classifyChatVerdict(record(), 1_000 + 61_000)).toBe("timed-out");
  });

  test("a stale peer key package is called out rather than looking like an ordinary wait", () => {
    expect(classifyChatVerdict(record({ peerKeyPackageStale: true }), 10_000)).toBe("peer-key-package-stale");
  });

  test("no relay connected outranks whatever stage the line is stuck in", () => {
    const verdict = classifyChatVerdict(record({ peerKeyPackageStale: true }), 10_000, { relaysConnected: 0 });
    expect(verdict).toBe("relays-unreachable");
  });

  test("unknown relay count never produces a relay verdict", () => {
    // The pool doesn't always expose connection state; "unknown" must not be
    // reported as "nothing connected".
    expect(classifyChatVerdict(record(), 10_000, {})).toBe("waiting-for-peer");
  });

  test("an open line stays connected even with no relays reported", () => {
    expect(classifyChatVerdict(record({ stage: "open" }), 10_000, { relaysConnected: 0 })).toBe("connected");
  });

  test("waiting inside the non-initiator window is distinguished from waiting on their key", () => {
    expect(classifyChatVerdict(record({ stage: "awaiting-invite" }), 5_000)).toBe("awaiting-invite");
  });

  test("our own key-package publish is distinguished from theirs", () => {
    expect(classifyChatVerdict(record({ stage: "publishing-key-package" }), 5_000)).toBe("publishing-identity");
  });

  test("a room line with a group that the peer hasn't answered in yet reads as confirming", () => {
    expect(classifyChatVerdict(record({ stage: "confirming" }), 5_000)).toBe("confirming-peer");
  });

  test.each(["engine", "relays", "creating-group", "sending-welcome"] as const)(
    "transient stage %s reads as establishing",
    (stage) => {
      expect(classifyChatVerdict(record({ stage }), 5_000)).toBe("establishing");
    },
  );
});

describe("recordChatStage", () => {
  test("a stage change restarts the stage clock but keeps first-seen", () => {
    recordChatStage(PEER, "engine");
    const first = getChatLineDiag(PEER)!;
    const firstSeen = first.firstSeenAt;
    recordChatStage(PEER, "fetching-peer-key-package", { attempt: 2 });
    const next = getChatLineDiag(PEER)!;
    expect(next.firstSeenAt).toBe(firstSeen);
    expect(next.stageStartedAt).toBeGreaterThanOrEqual(firstSeen);
    expect(next.keyPackageFetchAttempts).toBe(2);
  });

  test("reaching open records a time-to-connect and clears any earlier error", () => {
    recordChatStage(PEER, "engine");
    recordChatStage(PEER, "failed", { error: "MLS_SETUP_FAILED" });
    expect(getChatLineDiag(PEER)!.lastError).toBe("MLS_SETUP_FAILED");
    recordChatStage(PEER, "open", { groupId: "group-1" });
    const rec = getChatLineDiag(PEER)!;
    expect(rec.timeToConnectMs).not.toBeNull();
    expect(rec.lastError).toBeNull();
    expect(rec.groupId).toBe("group-1");
  });

  test("an open line is not dragged backwards by the welcome-retry loop", () => {
    // createGroup -> markReady (open) -> welcome send retries. Those retries
    // are recorded AFTER the line is already usable, and used to reset the
    // stage, leaving the sender's panel stuck on "establishing" forever.
    recordChatStage(PEER, "creating-group");
    recordChatStage(PEER, "open", { groupId: "g1" });
    recordChatStage(PEER, "sending-welcome", { attempt: 3 });
    const rec = getChatLineDiag(PEER)!;
    expect(rec.stage).toBe("open");
    expect(rec.welcomeSendAttempts).toBe(3); // detail still recorded
    expect(classifyChatVerdict(rec, Date.now())).toBe("connected");
  });

  test("a confirming line is not dragged back by the welcome-retry loop, and still reaches open", () => {
    recordChatStage(PEER, "creating-group");
    recordChatStage(PEER, "confirming", { groupId: "g1" });
    recordChatStage(PEER, "sending-welcome", { attempt: 1 });
    expect(getChatLineDiag(PEER)!.stage).toBe("confirming");
    expect(getChatLineDiag(PEER)!.timeToConnectMs).toBeNull(); // not connected until confirmed

    recordChatStage(PEER, "open", { groupId: "g1" });
    expect(getChatLineDiag(PEER)!.stage).toBe("open");
    expect(getChatLineDiag(PEER)!.timeToConnectMs).not.toBeNull();
  });

  test("dropping a stale group counts it and moves the line back to waiting", () => {
    recordChatStage(PEER, "confirming", { groupId: "ghost" });
    recordChatGhostDropped(PEER);
    const rec = getChatLineDiag(PEER)!;
    expect(rec.ghostsDropped).toBe(1);
    expect(rec.stage).toBe("awaiting-invite");
    expect(rec.groupId).toBeNull();
  });

  test("an open line can still be moved to failed", () => {
    recordChatStage(PEER, "open", { groupId: "g1" });
    recordChatStage(PEER, "failed", { error: "INVALID_NSEC" });
    expect(getChatLineDiag(PEER)!.stage).toBe("failed");
  });

  test("forgetting a line clears it, so a rejoin times the new handshake", () => {
    recordChatStage(PEER, "engine");
    forgetChatLine(PEER);
    expect(getChatLineDiag(PEER)).toBeNull();
  });

  test("an empty peer key is ignored rather than creating a junk record", () => {
    recordChatStage("", "engine");
    expect(getChatLineDiag("")).toBeNull();
  });
});

describe("formatChatDiagnostics", () => {
  test("names a peer with no line yet instead of omitting them", () => {
    const text = formatChatDiagnostics([{ peerPubkeyHex: PEER, label: "Maria Santos" }]);
    expect(text).toContain("Maria Santos");
    expect(text).toContain("no line yet");
  });

  test("reports the verdict and retry counts for a stalled line", () => {
    recordChatStage(PEER, "fetching-peer-key-package", { attempt: 4 });
    const text = formatChatDiagnostics([{ peerPubkeyHex: PEER, label: "Maria Santos" }]);
    expect(text).toContain("waiting-for-peer");
    expect(text).toContain("kpFetch×4");
  });

  test("shows how many stale groups a line dropped", () => {
    recordChatStage(PEER, "confirming", { groupId: "ghost" });
    recordChatGhostDropped(PEER);
    expect(formatChatDiagnostics([{ peerPubkeyHex: PEER, label: "Maria Santos" }])).toContain("ghost×1");
  });
});

// The 1:1 split found 2026-10-13: the chat sat on one encrypted group while the other person
// wrote in another, so their messages only reached the background pop-up.
describe("a chat split across two groups", () => {
  test("an open line receiving their messages on another group reads as split", () => {
    expect(classifyChatVerdict(record({ stage: "open", groupId: "aaaa1111", strayMessages: 1 }))).toBe("split");
  });

  test("an open line with no stray messages is still connected", () => {
    expect(classifyChatVerdict(record({ stage: "open", groupId: "aaaa1111" }))).toBe("connected");
  });

  test("stray messages are counted with the group they arrived on", () => {
    recordChatStage(PEER, "open", { groupId: "aaaa1111" });
    recordChatStrayMessage(PEER, "bbbb2222");
    recordChatStrayMessage(PEER, "bbbb2222");
    expect(getChatLineDiag(PEER)).toMatchObject({ strayMessages: 2, lastStrayGroupId: "bbbb2222" });
  });

  test("moving to another group starts the stray count over", () => {
    recordChatStage(PEER, "open", { groupId: "aaaa1111" });
    recordChatStrayMessage(PEER, "bbbb2222");
    recordChatStage(PEER, "open", { groupId: "bbbb2222" });
    expect(getChatLineDiag(PEER)).toMatchObject({ groupId: "bbbb2222", strayMessages: 0, lastStrayGroupId: null });
  });

  test("records how many groups exist with them and why the current one was picked", () => {
    recordChatStage(PEER, "relays");
    recordChatGroupChoice(PEER, "recorded", 2);
    expect(getChatLineDiag(PEER)).toMatchObject({ groupsWithPeer: 2, groupChosenBy: "recorded" });
  });

  test("the copy-text shows the group choice and the stray messages", () => {
    recordChatStage(PEER, "open", { groupId: "aaaa1111" });
    recordChatGroupChoice(PEER, "recorded", 2);
    recordChatStrayMessage(PEER, "bbbb2222cccc");
    const text = formatChatDiagnostics([{ peerPubkeyHex: PEER, label: "Lawyer 2" }]);
    expect(text).toContain("split");
    expect(text).toContain("groups=2");
    expect(text).toContain("chosen=recorded");
    expect(text).toContain("stray×1@bbbb2222");
  });
});

describe("invites dropped as too old", () => {
  afterEach(() => forgetChatLine(PEER));

  test("each one is counted on the line, without moving its stage", () => {
    recordChatStage(PEER, "awaiting-invite");
    recordChatStaleInvite(PEER, 245);
    recordChatStaleInvite(PEER, 250);
    expect(getChatLineDiag(PEER)?.staleInvites).toBe(2);
    expect(getChatLineDiag(PEER)?.stage).toBe("awaiting-invite");
  });

  test("a stale invite for a line not seen yet still starts its record", () => {
    recordChatStaleInvite(PEER, 245);
    expect(getChatLineDiag(PEER)?.staleInvites).toBe(1);
  });

  test("an invite from an earlier call, over half an hour old, is not counted", () => {
    recordChatStage(PEER, "awaiting-invite");
    recordChatStaleInvite(PEER, STALE_INVITE_COUNT_MAX_AGE_S + 1);
    recordChatStaleInvite(PEER, 86_400);
    recordChatStaleInvite(PEER, STALE_INVITE_COUNT_MAX_AGE_S);
    expect(getChatLineDiag(PEER)?.staleInvites).toBe(1);
  });

  test("an empty peer key is ignored", () => {
    recordChatStaleInvite("", 245);
    expect(getChatLineDiag("")).toBeNull();
  });
});

describe("room chat state", () => {
  test("starts unknown, then keeps what the chat last recorded", () => {
    expect(getChatRoomState()).toEqual({ signer: "-", relays: "-" });
    recordChatRoomState({ signer: "refused", relays: "degraded" });
    expect(getChatRoomState()).toEqual({ signer: "refused", relays: "degraded" });
    recordChatRoomState({ signer: "mismatch", relays: "ok" });
    expect(getChatRoomState()).toEqual({ signer: "mismatch", relays: "ok" });
    recordChatRoomState({ signer: "ok", relays: "ok" });
    expect(getChatRoomState()).toEqual({ signer: "ok", relays: "ok" });
  });
});
