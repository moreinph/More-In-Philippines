import {
  startDiagSession,
  endDiagSession,
  setOwnPeerId,
  recordDiag,
  recordDial,
  recordIceCandidate,
  recordIceState,
  recordSelectedPair,
  recordPeerError,
  forgetPeer,
  getDiagEvents,
  getPeerSummaries,
  exportDiagnostics,
  formatPeerSummaries,
  toEscalationDigest,
  clearDiagnostics,
  classifyVerdict,
  linkDiagnosis,
  recordTurnProvisioning,
  isTurnKnownProvisioned,
  stuckPeerRoomToastText,
  MAX_DIAG_EVENTS,
  REMOTE_CANDIDATE_GRACE_MS,
  STUCK_PEER_USER_COPY,
  type PeerDiagSummary,
  type CandidateTally,
  type FailureVerdict,
} from "../../components/Video/sessionDiagnostics";

jest.mock("../../components/ErrorHandling/appVersion", () => ({
  getAppVersion: () => "test-version",
}));

/** Minimal stand-in for RTCIceCandidate — only the fields the recorder reads. */
const cand = (overrides: Partial<RTCIceCandidate> & { candidate: string }) =>
  overrides as RTCIceCandidate;

describe("sessionDiagnostics", () => {
  beforeEach(() => {
    clearDiagnostics();
    startDiagSession("room-1", "peer-self");
  });

  afterEach(() => clearDiagnostics());

  it("records a session-start event and session metadata", () => {
    const events = getDiagEvents();
    expect(events[0].event).toBe("session-start");
    expect(events[0].cat).toBe("signal");

    const out = exportDiagnostics();
    expect(out.session.roomId).toBe("room-1");
    expect(out.session.ownPeerId).toBe("peer-self");
    expect(out.session.appVersion).toBe("test-version");
    expect(out.schema).toBe(1);
  });

  it("is idempotent for the same room so a StrictMode double-mount keeps earlier events", () => {
    recordDiag("media", "camera-on");
    const before = getDiagEvents().length;

    startDiagSession("room-1");

    expect(getDiagEvents().length).toBe(before);
    expect(getDiagEvents().some((e) => e.event === "camera-on")).toBe(true);
  });

  it("starts a NEW session when the same room is rejoined after leaving", () => {
    // A peer rebuild and a leave-and-rejoin both call startDiagSession with the same roomId.
    // Only the rebuild should resume: resuming a rejoin carries stale peers forward and leaves
    // every `t` offset measured from the previous join.
    recordDial("peer-old", "before-leaving");
    expect(getPeerSummaries()).toHaveLength(1);

    endDiagSession();
    startDiagSession("room-1", "peer-new-self");

    expect(getPeerSummaries()).toHaveLength(0);
    expect(getDiagEvents().some((e) => e.event === "camera-on")).toBe(false);
    expect(exportDiagnostics().session.ownPeerId).toBe("peer-new-self");
  });

  it("keeps the export readable after leaving, since that is when people grab it", () => {
    recordDial("peer-a", "initial");
    recordSelectedPair("peer-a", "host", "host", "udp");
    endDiagSession();

    // Not cleared — just marked finished.
    expect(getPeerSummaries()).toHaveLength(1);
    expect(exportDiagnostics().peers[0].verdict).toBe("connected-lan");
    expect(getDiagEvents().some((e) => e.event === "session-end")).toBe(true);
  });

  it("still resumes across a peer rebuild, which is not a leave", () => {
    recordDial("peer-a", "initial");
    startDiagSession("room-1"); // rebuild re-enters without an endDiagSession
    expect(getPeerSummaries()).toHaveLength(1);
  });

  it("resets when a genuinely different room starts", () => {
    recordDiag("media", "camera-on");
    startDiagSession("room-2");

    expect(getDiagEvents().some((e) => e.event === "camera-on")).toBe(false);
    expect(exportDiagnostics().session.roomId).toBe("room-2");
  });

  it("backfills ownPeerId when the signaling server assigns it later", () => {
    clearDiagnostics();
    startDiagSession("room-3");
    expect(exportDiagnostics().session.ownPeerId).toBeNull();

    setOwnPeerId("peer-late");
    expect(exportDiagnostics().session.ownPeerId).toBe("peer-late");
  });

  describe("ICE candidate tallying", () => {
    it("classifies host/srflx by type and protocol", () => {
      recordIceCandidate("peer-a", cand({
        candidate: "candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host",
        type: "host", protocol: "udp", address: "192.168.1.5",
      }), "local");
      recordIceCandidate("peer-a", cand({
        candidate: "candidate:2 1 udp 1686052607 203.0.113.7 54321 typ srflx",
        type: "srflx", protocol: "udp", address: "203.0.113.7",
      }), "local");

      const [s] = getPeerSummaries();
      expect(s.local.host).toBe(1);
      expect(s.local.srflx).toBe(1);
      expect(s.local.udp).toBe(2);
      expect(s.local.addresses).toEqual(["192.168.1.5", "203.0.113.7"]);
    });

    it("flags mDNS .local host candidates — the same-office failure signature", () => {
      recordIceCandidate("peer-a", cand({
        candidate: "candidate:1 1 udp 2122260223 abcd-1234.local 54321 typ host",
        type: "host", protocol: "udp", address: "abcd-1234.local",
      }), "local");

      const [s] = getPeerSummaries();
      expect(s.local.mdns).toBe(1);
      expect(s.local.host).toBe(1);
    });

    it("falls back to parsing the raw SDP line when structured fields are absent", () => {
      // Older Safari populates only `.candidate`.
      recordIceCandidate("peer-b", cand({
        candidate: "candidate:3 1 tcp 1518280447 10.0.0.9 9 typ host tcptype active",
      }), "remote");

      const s = getPeerSummaries().find((p) => p.peerId === "peer-b")!;
      expect(s.remote.host).toBe(1);
      expect(s.remote.tcp).toBe(1);
      expect(s.remote.addresses).toEqual(["10.0.0.9"]);
    });

    it("records end-of-gathering, distinguishing 'gathered nothing' from 'never finished'", () => {
      recordIceCandidate("peer-a", null, "local");
      expect(getDiagEvents().some((e) => e.event === "gathering-complete")).toBe(true);
    });

    it("counts distinct candidates that share an address but differ by port", () => {
      // REGRESSION: the dedupe key omitted the port, so TCP active/passive/so on one address —
      // or separate m-lines — collapsed to a single candidate, under-counting the host/srflx
      // totals the verdicts read off.
      recordIceCandidate("peer-p", cand({
        candidate: "candidate:1 1 tcp 1 10.0.0.5 9 typ host tcptype active",
      }), "local");
      recordIceCandidate("peer-p", cand({
        candidate: "candidate:2 1 tcp 1 10.0.0.5 49152 typ host tcptype passive",
      }), "local");

      const s = getPeerSummaries().find((p) => p.peerId === "peer-p")!;
      expect(s.local.host).toBe(2);
      // …while still collapsing a genuine repeat of the same candidate.
      recordIceCandidate("peer-p", cand({
        candidate: "candidate:1 1 tcp 1 10.0.0.5 9 typ host tcptype active",
      }), "local");
      expect(getPeerSummaries().find((p) => p.peerId === "peer-p")!.local.host).toBe(2);
    });

    it("caps stored addresses so a long session cannot grow unbounded", () => {
      for (let i = 0; i < 40; i++) {
        recordIceCandidate("peer-a", cand({
          candidate: `candidate:${i} 1 udp 1 10.0.0.${i} 1 typ host`,
          type: "host", protocol: "udp", address: `10.0.0.${i}`,
        }), "local");
      }
      const [s] = getPeerSummaries();
      expect(s.local.host).toBe(40);
      expect(s.local.addresses.length).toBeLessThanOrEqual(12);
    });
  });

  describe("tier derivation", () => {
    it("host/host is the LAN tier", () => {
      recordSelectedPair("peer-a", "host", "host", "udp");
      expect(getPeerSummaries()[0].tier).toBe("lan");
    });

    it("srflx/srflx is the STUN tier", () => {
      recordSelectedPair("peer-a", "srflx", "srflx", "udp");
      expect(getPeerSummaries()[0].tier).toBe("stun");
    });

    it("a relay on either side is the relay tier", () => {
      recordSelectedPair("peer-a", "relay", "srflx", "udp");
      expect(getPeerSummaries()[0].tier).toBe("relay");
    });
  });

  describe("state tracking", () => {
    it("marks connected and measures time to connect", () => {
      recordIceState("peer-a", "connecting", "checking");
      recordIceState("peer-a", "connected", "connected");

      const [s] = getPeerSummaries();
      expect(s.connectedAt).not.toBeNull();
      expect(s.timeToConnectMs).not.toBeNull();
      expect(s.states).toEqual(["connecting/checking", "connected/connected"]);
    });

    it("does not re-record an unchanged state", () => {
      recordIceState("peer-a", "connected", "connected");
      recordIceState("peer-a", "connected", "connected");
      expect(getPeerSummaries()[0].states).toHaveLength(1);
    });

    it("measures time to connect from when this peer first appeared, not from our own session start (P11 regression)", () => {
      // The outer beforeEach's startDiagSession already captured sessionStart under real time.
      // Simulate the lawyer opening the room and waiting 20 minutes before a client joins and
      // connects in under a second -- the bug reported this as a ~20-minute handshake because
      // it measured against our own session start instead of this peer's firstSeenAt.
      jest.useFakeTimers();
      try {
        jest.advanceTimersByTime(20 * 60 * 1000);
        recordIceState("peer-late-joiner", "connecting", "checking"); // sets firstSeenAt now
        jest.advanceTimersByTime(900);
        recordIceState("peer-late-joiner", "connected", "connected");

        const s = getPeerSummaries().find((p) => p.peerId === "peer-late-joiner")!;
        expect(s.timeToConnectMs).toBe(900);
      } finally {
        jest.useRealTimers();
      }
    });

    it("marks the pair failed on ICE failure", () => {
      recordIceState("peer-a", "failed", "failed");
      expect(getPeerSummaries()[0].tier).toBe("failed");
    });

    it("counts dial attempts", () => {
      recordDial("peer-a", "sweep-found-gap");
      recordDial("peer-a", "sweep-found-gap");
      expect(getPeerSummaries()[0].dialAttempts).toBe(2);
    });
  });

  describe("redaction and bounding", () => {
    it("redacts credential shapes in the data bag", () => {
      recordDiag("signal", "token-leak", undefined, {
        header: "Bearer abcdefghijklmnop",
      });
      const e = getDiagEvents().find((x) => x.event === "token-leak")!;
      expect(JSON.stringify(e.data)).toContain("[redacted]");
      expect(JSON.stringify(e.data)).not.toContain("abcdefghijklmnop");
    });

    it("redacts an nsec in a peer error", () => {
      recordPeerError("peer-a", "failed with nsec1qqqqqqqqqqqqqqqqqqqqqqqqq");
      expect(getPeerSummaries()[0].lastError).toContain("[redacted-nsec]");
    });

    it("survives a circular data bag instead of throwing", () => {
      const circular: Record<string, unknown> = { a: 1 };
      circular.self = circular;
      expect(() => recordDiag("signal", "circular", undefined, circular)).not.toThrow();
      const e = getDiagEvents().find((x) => x.event === "circular")!;
      expect(JSON.stringify(e.data)).toContain("[circular]");
    });

    it("keeps a repeated sibling reference intact rather than calling it circular", () => {
      // REGRESSION: a flat never-unwound WeakSet flagged the SECOND appearance of any shared
      // object as "[circular]", corrupting perfectly serializable data. Only a value that
      // contains itself is circular.
      const shared = { addr: "192.168.1.5" };
      recordDiag("ice", "siblings", undefined, { first: shared, second: shared, list: [shared] });

      const e = getDiagEvents().find((x) => x.event === "siblings")!;
      expect(JSON.stringify(e.data)).not.toContain("[circular]");
      const data = e.data as { first: { addr: string }; second: { addr: string }; list: { addr: string }[] };
      expect(data.second.addr).toBe("192.168.1.5");
      expect(data.list[0].addr).toBe("192.168.1.5");
    });

    it("bounds tracked peers so reconnect churn cannot grow unbounded", () => {
      // Every peer rebuild mints a fresh uuid, and the abandoned id is only cleared when the
      // presence server's liveness reap gets around to it — so a long call with repeated
      // reconnects would otherwise accumulate a summary plus a candidate Set per dead id.
      for (let i = 0; i < 60; i++) recordDial(`churn-peer-${i}`, "rebuild");
      const summaries = getPeerSummaries();
      expect(summaries.length).toBeLessThanOrEqual(24);
      // Oldest evicted first; the most recent survive.
      expect(summaries.some((s) => s.peerId === "churn-peer-0")).toBe(false);
      expect(summaries.some((s) => s.peerId === "churn-peer-59")).toBe(true);
    });

    it("bounds the event ring", () => {
      for (let i = 0; i < MAX_DIAG_EVENTS + 50; i++) recordDiag("stats", `tick-${i}`);
      expect(getDiagEvents().length).toBe(MAX_DIAG_EVENTS);
      // Oldest dropped first.
      expect(getDiagEvents().some((e) => e.event === "tick-0")).toBe(false);
    });
  });

  describe("escalation digest", () => {
    it("omits candidate addresses, since that path can reach a public issue", () => {
      recordIceCandidate("peer-a", cand({
        candidate: "candidate:1 1 udp 1 203.0.113.7 1 typ srflx",
        type: "srflx", protocol: "udp", address: "203.0.113.7",
      }), "local");

      const digest = toEscalationDigest();
      expect(digest).not.toContain("203.0.113.7");
      // …but keeps the diagnostically useful counts.
      expect(digest).toContain("srflx");
    });

    it("still includes the tier and failure reason", () => {
      recordSelectedPair("peer-a", "host", "host", "udp");
      recordPeerError("peer-a", "ice failed");

      const digest = toEscalationDigest();
      expect(digest).toContain("lan");
      expect(digest).toContain("ice failed");
    });
  });

  it("formats a one-line-per-peer verdict", () => {
    recordDial("peer-a", "initial");
    recordSelectedPair("peer-a", "host", "host", "udp");
    recordIceState("peer-a", "connected", "connected");

    const text = formatPeerSummaries();
    expect(text).toContain("peer-a");
    expect(text).toContain("tier=lan");
    expect(text).toContain("pair=host/host");
  });

  it("reports no peers cleanly rather than an empty string", () => {
    expect(formatPeerSummaries()).toContain("no peers seen");
  });

  it("forgets a peer who genuinely left", () => {
    recordDial("peer-a", "initial");
    expect(getPeerSummaries()).toHaveLength(1);
    forgetPeer("peer-a");
    expect(getPeerSummaries()).toHaveLength(0);
  });
});

describe("classifyVerdict", () => {
  const tally = (over: Partial<CandidateTally> = {}): CandidateTally => ({
    host: 0, srflx: 0, prflx: 0, relay: 0, mdns: 0, udp: 0, tcp: 0,
    addresses: [], srflxAddresses: [], ...over,
  });

  const summary = (over: Partial<PeerDiagSummary> = {}): PeerDiagSummary => ({
    peerId: "peer-x",
    firstSeenAt: new Date().toISOString(),
    generationStartedAt: new Date().toISOString(),
    connectedAt: null,
    timeToConnectMs: null,
    tier: "connecting",
    local: tally(),
    remote: tally(),
    selectedPair: null,
    states: [],
    dialAttempts: 0,
    iceDrops: 0,
    lastError: null,
    ...over,
  });

  describe("healthy outcomes", () => {
    it("host/host is the LAN verdict", () => {
      expect(classifyVerdict(summary({ tier: "lan" }))).toBe("connected-lan");
    });

    it("srflx across genuinely different networks is plain STUN", () => {
      const s = summary({
        tier: "stun",
        local: tally({ srflx: 1, addresses: ["203.0.113.7"], srflxAddresses: ["203.0.113.7"] }),
        remote: tally({ srflx: 1, addresses: ["198.51.100.4"], srflxAddresses: ["198.51.100.4"] }),
      });
      expect(classifyVerdict(s)).toBe("connected-stun");
    });

    it("flags hairpinning when both sides report the SAME reflexive address", () => {
      // Same public IP on both sides == same NAT. Connecting via srflx anyway means media left
      // the building and came back. This signal survives mDNS, which is the whole point.
      const s = summary({
        tier: "stun",
        local: tally({ srflx: 1, addresses: ["203.0.113.7"], srflxAddresses: ["203.0.113.7"] }),
        remote: tally({ srflx: 1, addresses: ["203.0.113.7"], srflxAddresses: ["203.0.113.7"] }),
      });
      expect(classifyVerdict(s)).toBe("connected-hairpinned");
    });

    it("falls back to a shared private /24 when reflexive addresses don't match", () => {
      const s = summary({
        tier: "stun",
        local: tally({ host: 1, srflx: 1, addresses: ["192.168.1.10", "203.0.113.7"], srflxAddresses: ["203.0.113.7"] }),
        remote: tally({ host: 1, srflx: 1, addresses: ["192.168.1.22", "198.51.100.4"], srflxAddresses: ["198.51.100.4"] }),
      });
      expect(classifyVerdict(s)).toBe("connected-hairpinned");
    });

    it("does not call two different private subnets the same network", () => {
      const s = summary({
        tier: "stun",
        local: tally({ host: 1, srflx: 1, addresses: ["192.168.1.10"], srflxAddresses: ["203.0.113.7"] }),
        remote: tally({ host: 1, srflx: 1, addresses: ["192.168.9.22"], srflxAddresses: ["198.51.100.4"] }),
      });
      expect(classifyVerdict(s)).toBe("connected-stun");
    });

    it("ignores public addresses when comparing private subnets", () => {
      // 203.0.113.x on both sides is not a private range, so it must not be read as "same LAN".
      const s = summary({
        tier: "stun",
        local: tally({ srflx: 1, addresses: ["203.0.113.7"], srflxAddresses: ["203.0.113.7"] }),
        remote: tally({ srflx: 1, addresses: ["203.0.113.9"], srflxAddresses: ["203.0.113.9"] }),
      });
      expect(classifyVerdict(s)).toBe("connected-stun");
    });
  });

  describe("failure modes", () => {
    it("calls a silent far side a signaling failure, not a NAT one", () => {
      const s = summary({
        tier: "failed",
        local: tally({ host: 2, srflx: 1 }),
        remote: tally(),
        states: ["connecting/checking", "failed/failed"],
      });
      expect(classifyVerdict(s)).toBe("no-remote-candidates");
    });

    it("does not judge a handshake that has barely started", () => {
      const s = summary({ tier: "connecting", states: [] });
      expect(classifyVerdict(s)).toBe("connecting");
    });

    it("does not cry 'signaling failure' during the normal first seconds of a healthy connect", () => {
      // REGRESSION. Remote candidates are only ever recorded by the 2s stats poller, while
      // recordIceState fires from BOTH connectionstatechange and iceconnectionstatechange and so
      // reaches 2+ entries within ~100ms. A `states.length` guard therefore stops holding almost
      // immediately, and every healthy pair was classified as a hard signaling failure -- shown
      // to the user in amber -- for the first couple of seconds of every call.
      const now = Date.now();
      const s = summary({
        tier: "connecting",
        firstSeenAt: new Date(now - 400).toISOString(),
        generationStartedAt: new Date(now - 400).toISOString(),
        local: tally({ host: 2, srflx: 1 }),
        remote: tally(),
        states: ["new/new", "connecting/checking"],
      });
      expect(classifyVerdict(s, now)).toBe("connecting");
    });

    it("still reports a signaling failure once the poller has had time and nothing arrived", () => {
      const now = Date.now();
      const s = summary({
        tier: "connecting",
        firstSeenAt: new Date(now - 30_000).toISOString(),
        generationStartedAt: new Date(now - 30_000).toISOString(),
        local: tally({ host: 2, srflx: 1 }),
        remote: tally(),
        states: ["connecting/checking", "disconnected/disconnected"],
      });
      expect(classifyVerdict(s, now)).toBe("no-remote-candidates");
    });

    it("reports a signaling failure immediately once the pair has actually failed", () => {
      // No point waiting out the grace window on a pair that is already dead.
      const now = Date.now();
      const s = summary({
        tier: "failed",
        firstSeenAt: new Date(now - 200).toISOString(),
        generationStartedAt: new Date(now - 200).toISOString(),
        local: tally({ host: 2, srflx: 1 }),
        remote: tally(),
        states: ["failed/failed"],
      });
      expect(classifyVerdict(s, now)).toBe("no-remote-candidates");
    });

    it("identifies mDNS blocking from .local-only host candidates with no reflexive fallback", () => {
      const s = summary({
        tier: "failed",
        local: tally({ host: 3, mdns: 3, srflx: 0 }),
        remote: tally({ host: 1, mdns: 1 }),
      });
      expect(classifyVerdict(s)).toBe("mdns-blocked");
    });

    it("identifies STUN itself being unreachable when neither side got a reflexive candidate", () => {
      const s = summary({
        tier: "failed",
        local: tally({ host: 2, srflx: 0 }),
        remote: tally({ host: 2, srflx: 0 }),
      });
      expect(classifyVerdict(s)).toBe("no-stun-reflexive");
    });

    it("does not claim STUN was unreachable when peer-reflexive candidates exist", () => {
      // A prflx candidate is *derived from* a successful STUN binding request, so its presence is
      // proof STUN worked. Counting only srflx reported "no-stun-reflexive" for a pair that had
      // demonstrably reached a STUN server.
      const s = summary({
        tier: "failed",
        local: tally({ host: 1, srflx: 0, prflx: 2 }),
        remote: tally({ host: 1, srflx: 0, prflx: 1 }),
      });
      expect(classifyVerdict(s)).toBe("symmetric-nat-or-hairpin");
    });

    it("identifies symmetric NAT when both sides had reflexive candidates and still failed", () => {
      const s = summary({
        tier: "failed",
        local: tally({ host: 1, srflx: 2 }),
        remote: tally({ host: 1, srflx: 2 }),
      });
      expect(classifyVerdict(s)).toBe("symmetric-nat-or-hairpin");
    });

    it("blames the relay layer only once a relay candidate actually gathered", () => {
      // A gathered relay candidate outranks every NAT-shaped pattern: the relay did its job, so
      // the fix is not a TURN-provisioning one.
      const s = summary({
        tier: "failed",
        local: tally({ host: 1, srflx: 1, relay: 1 }),
        remote: tally({ host: 1, srflx: 1 }),
      });
      expect(classifyVerdict(s)).toBe("relay-allocated-still-failed");
      // Inferred from the tally, never from opts — so it holds either way.
      expect(classifyVerdict(s, Date.now(), { turnProvisioned: true })).toBe("relay-allocated-still-failed");
      expect(classifyVerdict(s, Date.now(), { turnProvisioned: false })).toBe("relay-allocated-still-failed");
    });

    it("prefers the relay verdict over mDNS blocking when both patterns match", () => {
      const s = summary({
        tier: "failed",
        local: tally({ host: 3, mdns: 3, srflx: 0, relay: 1 }),
        remote: tally({ host: 1, mdns: 1 }),
      });
      expect(classifyVerdict(s)).toBe("relay-allocated-still-failed");
    });

    it("calls out a failed TURN allocation when a relay was provisioned but never gathered", () => {
      const now = Date.now();
      const s = summary({
        tier: "failed",
        firstSeenAt: new Date(now - REMOTE_CANDIDATE_GRACE_MS - 1_000).toISOString(),
        generationStartedAt: new Date(now - REMOTE_CANDIDATE_GRACE_MS - 1_000).toISOString(),
        local: tally({ host: 1, srflx: 2 }),
        remote: tally({ host: 1, srflx: 2 }),
      });
      expect(classifyVerdict(s, now, { turnProvisioned: true })).toBe("relay-never-allocated");
    });

    it("keeps classifying pre-TURN exports as symmetric NAT when provisioning is unknown", () => {
      // REGRESSION GUARD. An export recorded before TURN existed carries no provisioning flag;
      // `undefined` must mean "unknown", never "a relay was there and failed".
      const now = Date.now();
      const s = summary({
        tier: "failed",
        firstSeenAt: new Date(now - REMOTE_CANDIDATE_GRACE_MS - 1_000).toISOString(),
        generationStartedAt: new Date(now - REMOTE_CANDIDATE_GRACE_MS - 1_000).toISOString(),
        local: tally({ host: 1, srflx: 2 }),
        remote: tally({ host: 1, srflx: 2 }),
      });
      expect(classifyVerdict(s, now)).toBe("symmetric-nat-or-hairpin");
      expect(classifyVerdict(s, now, {})).toBe("symmetric-nat-or-hairpin");
      expect(classifyVerdict(s, now, { turnProvisioned: false })).toBe("symmetric-nat-or-hairpin");
    });

    it("does not accuse coturn of an outage while the allocation is still plausibly in flight", () => {
      // TURN allocation lags srflx by an auth round-trip, so a young pair has not failed yet.
      const now = Date.now();
      const s = summary({
        tier: "connecting",
        firstSeenAt: new Date(now - 1_000).toISOString(),
        generationStartedAt: new Date(now - 1_000).toISOString(),
        local: tally({ host: 1, srflx: 2 }),
        remote: tally({ host: 1, srflx: 2 }),
      });
      expect(classifyVerdict(s, now, { turnProvisioned: true })).toBe("connecting");
    });

    it("keeps 'STUN unreachable' ahead of the relay verdict — both transports dead says more", () => {
      const s = summary({
        tier: "failed",
        local: tally({ host: 2, srflx: 0 }),
        remote: tally({ host: 2, srflx: 0 }),
      });
      expect(classifyVerdict(s, Date.now(), { turnProvisioned: true })).toBe("no-stun-reflexive");
    });

    it("returns unknown rather than guessing on an unrecognized inventory", () => {
      // Local has reflexive, remote has host only — matches no rule above.
      const s = summary({
        tier: "failed",
        local: tally({ srflx: 1 }),
        remote: tally({ host: 1 }),
      });
      expect(classifyVerdict(s)).toBe("unknown");
    });
  });

  it("surfaces the verdict in the formatted output and the export", () => {
    clearDiagnostics();
    startDiagSession("room-v", "peer-self");
    recordSelectedPair("peer-a", "host", "host", "udp");

    expect(formatPeerSummaries()).toContain("connected-lan");
    expect(exportDiagnostics().peers[0].verdict).toBe("connected-lan");
    expect(toEscalationDigest()).toContain("connected-lan");
    clearDiagnostics();
  });

  describe("STUCK_PEER_USER_COPY", () => {
    const genuineLimitationVerdicts: FailureVerdict[] = [
      "mdns-blocked",
      "no-stun-reflexive",
      "symmetric-nat-or-hairpin",
      "no-remote-candidates",
      "relay-never-allocated",
      "relay-allocated-still-failed",
    ];

    it("has non-empty copy for exactly the six genuine-limitation verdicts", () => {
      expect(Object.keys(STUCK_PEER_USER_COPY).sort()).toEqual([...genuineLimitationVerdicts].sort());
      for (const verdict of genuineLimitationVerdicts) {
        expect(STUCK_PEER_USER_COPY[verdict]).toEqual(expect.any(String));
        expect(STUCK_PEER_USER_COPY[verdict]!.length).toBeGreaterThan(0);
      }
    });

    it("has no copy for a healthy or still-resolving verdict, so callers fall back to generic text", () => {
      expect(classifyVerdict(summary({ tier: "lan" }))).toBe("connected-lan");
      expect(STUCK_PEER_USER_COPY["connected-lan"]).toBeUndefined();
      expect(STUCK_PEER_USER_COPY["connecting"]).toBeUndefined();
      expect(STUCK_PEER_USER_COPY["unknown"]).toBeUndefined();
    });

    it("actually classifies each fixture used above into the verdict its copy key names", () => {
      // Reuses the exact fixtures from the "failure modes" tests above, so this is validating
      // real classifier output rather than a hand-picked verdict string.
      const mdnsBlocked = summary({
        tier: "failed",
        local: tally({ host: 3, mdns: 3, srflx: 0 }),
        remote: tally({ host: 1, mdns: 1 }),
      });
      const noStunReflexive = summary({
        tier: "failed",
        local: tally({ host: 2, srflx: 0 }),
        remote: tally({ host: 2, srflx: 0 }),
      });
      const symmetricNat = summary({
        tier: "failed",
        local: tally({ host: 1, srflx: 2 }),
        remote: tally({ host: 1, srflx: 2 }),
      });
      const noRemoteCandidates = summary({
        tier: "failed",
        local: tally({ host: 2, srflx: 1 }),
        remote: tally(),
        states: ["failed/failed"],
      });

      for (const s of [mdnsBlocked, noStunReflexive, symmetricNat, noRemoteCandidates]) {
        const verdict = classifyVerdict(s);
        expect(genuineLimitationVerdicts).toContain(verdict);
        expect(STUCK_PEER_USER_COPY[verdict]).toEqual(expect.any(String));
      }

      // The two relay verdicts need provisioning context, so they are exercised separately.
      const now = Date.now();
      const relayAllocated = summary({
        tier: "failed",
        local: tally({ host: 1, srflx: 1, relay: 1 }),
        remote: tally({ host: 1, srflx: 1 }),
      });
      const relayNeverAllocated = summary({
        tier: "failed",
        firstSeenAt: new Date(now - REMOTE_CANDIDATE_GRACE_MS - 1_000).toISOString(),
        generationStartedAt: new Date(now - REMOTE_CANDIDATE_GRACE_MS - 1_000).toISOString(),
        local: tally({ host: 1, srflx: 2 }),
        remote: tally({ host: 1, srflx: 2 }),
      });
      for (const s of [relayAllocated, relayNeverAllocated]) {
        const verdict = classifyVerdict(s, now, { turnProvisioned: true });
        expect(genuineLimitationVerdicts).toContain(verdict);
        expect(STUCK_PEER_USER_COPY[verdict]).toEqual(expect.any(String));
      }
    });
  });

  describe("TURN provisioning state", () => {
    afterEach(() => clearDiagnostics());

    it("is unknown until something reports it, and round-trips into the export", () => {
      clearDiagnostics();
      expect(isTurnKnownProvisioned()).toBeUndefined();

      startDiagSession("room-turn", "peer-self");
      recordTurnProvisioning(true);
      expect(isTurnKnownProvisioned()).toBe(true);
      expect(exportDiagnostics().session.turnProvisioned).toBe(true);

      clearDiagnostics();
      expect(isTurnKnownProvisioned()).toBeUndefined();
    });

    it("carries a STUN-only session through as an explicit false, not a silent gap", () => {
      clearDiagnostics();
      startDiagSession("room-turn", "peer-self");
      recordTurnProvisioning(false);
      expect(exportDiagnostics().session.turnProvisioned).toBe(false);
    });
  });

  describe("linkDiagnosis", () => {
    it('returns "-" with no summary', () => {
      expect(linkDiagnosis(undefined)).toEqual({ verdict: "-", pair: null, cand: null });
    });

    it("gives connected-lan and host/host/udp for a host pair", () => {
      const s = summary({
        tier: "lan",
        selectedPair: { local: "host", remote: "host", protocol: "udp" },
        local: tally({ host: 2, mdns: 1 }),
        remote: tally({ host: 1 }),
      });
      expect(linkDiagnosis(s)).toEqual({
        verdict: "connected-lan",
        pair: { local: "host", remote: "host", protocol: "udp" },
        cand: { l: { h: 2, s: 0, p: 0, r: 0, m: 1 }, r: { h: 1, s: 0, p: 0, r: 0, m: 0 } },
      });
    });

    it("gives symmetric-nat-or-hairpin for a failed srflx/srflx pair without TURN", () => {
      const s = summary({ tier: "failed", local: tally({ host: 1, srflx: 1 }), remote: tally({ host: 1, srflx: 1 }) });
      expect(linkDiagnosis(s, Date.now(), false).verdict).toBe("symmetric-nat-or-hairpin");
    });

    it("never carries addresses", () => {
      const s = summary({
        tier: "stun",
        local: tally({ host: 1, srflx: 1, mdns: 1, addresses: ["abcd-1234.local", "203.0.113.7"], srflxAddresses: ["203.0.113.7"] }),
        remote: tally({ srflx: 1, addresses: ["198.51.100.4"], srflxAddresses: ["198.51.100.4"] }),
      });
      const json = JSON.stringify(linkDiagnosis(s));
      expect(json).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
      expect(json).not.toContain(".local");
    });
  });

  describe("stuckPeerRoomToastText", () => {
    it("never promises a relay when none was provisioned", () => {
      const noRelay = stuckPeerRoomToastText(false);
      expect(noRelay).toContain("no relay server");
      expect(noRelay.length).toBeGreaterThan(0);
    });

    it("says a relay is in play when one was provisioned", () => {
      const withRelay = stuckPeerRoomToastText(true);
      expect(withRelay).toContain("relay server");
      expect(withRelay).not.toContain("no relay server");
      expect(withRelay).not.toEqual(stuckPeerRoomToastText(false));
    });

    it("defaults to the live session state", () => {
      clearDiagnostics();
      expect(stuckPeerRoomToastText()).toEqual(stuckPeerRoomToastText(false));
      recordTurnProvisioning(true);
      expect(stuckPeerRoomToastText()).toEqual(stuckPeerRoomToastText(true));
      clearDiagnostics();
    });
  });
});
