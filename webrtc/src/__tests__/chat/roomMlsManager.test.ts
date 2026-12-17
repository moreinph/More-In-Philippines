/**
 * roomMlsManager tests — the pairwise MLS fan-out manager for video-room
 * chat. `MlsChatSocket` is mocked so these tests control exactly what each
 * simulated pairwise line delivers, and assert: the 4-line cap (5-participant
 * room), that closing one line doesn't disturb others, that messages from
 * several lines merge into one ordered/tagged conversation, that sending
 * fans out to every open line, and that one's own message (sent once, echoed
 * back once per line) is deduped into a single displayed entry.
 *
 * Peer npubs here are real bech32 values, not placeholders: the manager
 * resolves each line's peer pubkey with `convertToHex` and decides message
 * ownership against it, so a line whose npub doesn't decode is refused.
 */
jest.mock("../../components/Utils/mlsChatSocket", () => ({
	MlsChatSocket: jest.fn(),
}));

// The manager resolves our own pubkey through this module (it reads the stored
// account key). Mocked so ownership is decidable in tests without a session.
jest.mock("../../components/Utils/roomChatCache", () => ({
	resolveRoomChatOwnerKey: jest.fn(() => "09".repeat(32)),
	getRoomChatHistory: jest.fn(async () => []),
	appendRoomChatMessage: jest.fn(async () => undefined),
	clearRoomChatHistory: jest.fn(async () => undefined),
	sweepStaleRoomChatHistory: jest.fn(async () => undefined),
}));

import { nip19 } from "nostr-tools";
import { RoomMlsManager } from "../../components/Utils/roomMlsManager";
import { __setServerClockOffsetForTest } from "../../components/Utils/serverClock";
import { MlsChatSocket } from "../../components/Utils/mlsChatSocket";
import { getRoomChatHistory, sweepStaleRoomChatHistory } from "../../components/Utils/roomChatCache";
import type { ChatSocketHandlers, ChatMessage } from "../../components/Utils/chatSocket";
import type { RoomChatMessage } from "../../components/Utils/roomMlsManager";

interface FakeSocketHandle {
	handlers: ChatSocketHandlers;
	send: jest.Mock;
	close: jest.Mock;
}

/** A distinct, valid 32-byte pubkey and its npub encoding. */
const identity = (seed: number) => {
	const hex = seed.toString(16).padStart(2, "0").repeat(32);
	return { hex, npub: nip19.npubEncode(hex) };
};

const A = identity(1);
const B = identity(2);
const C = identity(3);
const D = identity(4);
const E = identity(5);
/** Us. Any pubkey that isn't the line's peer is, by definition, our own — a
 * room line is a strictly two-member group. */
const OWN = identity(9);

let sockets: Map<string, FakeSocketHandle>;

const msg = (over: Partial<ChatMessage> & Pick<ChatMessage, "id" | "sender_user_id" | "body">): ChatMessage => ({
	conversation_id: -1,
	created_at: new Date().toISOString(),
	...over,
});

const bodies = (calls: jest.Mock) => (calls.mock.calls.at(-1)?.[0] as RoomChatMessage[]).map((m) => m.body);

beforeEach(() => {
	jest.clearAllMocks();
	sockets = new Map();
	(MlsChatSocket as jest.Mock).mockImplementation((peerNpub: string, handlers: ChatSocketHandlers) => {
		const handle: FakeSocketHandle = { handlers, send: jest.fn(() => true), close: jest.fn() };
		sockets.set(peerNpub, handle);
		return handle;
	});
});

test("opens one line per peer and refuses past the 4-line cap (5-participant room)", () => {
	const manager = new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged: jest.fn() });
	[A, B, C, D].forEach((p) => manager.openLine(p.npub));
	expect(MlsChatSocket).toHaveBeenCalledTimes(4);

	manager.openLine(E.npub);
	expect(MlsChatSocket).toHaveBeenCalledTimes(4); // refused, not opened
});

test("refuses to open a line whose npub doesn't decode — ownership would be undecidable", () => {
	const manager = new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged: jest.fn() });
	manager.openLine("not-an-npub");
	expect(MlsChatSocket).not.toHaveBeenCalled();
});

test("opens every room line with resumeExisting: false — a rejoin must never resume a prior conversation with the same peer", () => {
	const manager = new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	expect(MlsChatSocket).toHaveBeenCalledWith(A.npub, expect.any(Object), { resumeExisting: false });
});

test("opening the same peer twice reuses the existing line instead of duplicating it", () => {
	const manager = new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	manager.openLine(A.npub);
	expect(MlsChatSocket).toHaveBeenCalledTimes(1);
});

test("closing a line tears down the connection but keeps its messages visible (this device's own record)", () => {
	// A peer leaving shouldn't erase what they already said from the view of
	// whoever's device stayed running (typically the room's host) — only a
	// REJOINING peer's own device (which reloaded from scratch) actually
	// starts fresh; see the archivedMessages tests below for that side.
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	manager.openLine(B.npub);

	sockets.get(A.npub)!.handlers.onHistory?.([msg({ id: "a1", sender_user_id: A.hex, body: "from A" })]);
	sockets.get(B.npub)!.handlers.onHistory?.([msg({ id: "b1", sender_user_id: B.hex, body: "from B" })]);

	manager.closeLine(A.npub);

	expect(sockets.get(A.npub)!.close).toHaveBeenCalled();
	expect(bodies(onMessagesChanged).sort()).toEqual(["from A", "from B"]);
});

test("a peer's messages survive them leaving and rejoining, accumulating across multiple cycles", () => {
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });

	manager.openLine(A.npub);
	sockets.get(A.npub)!.handlers.onHistory?.([msg({ id: "a1", sender_user_id: A.hex, body: "first visit" })]);
	manager.closeLine(A.npub);

	manager.openLine(A.npub); // rejoins — a fresh MlsChatSocket, but the archive persists
	sockets.get(A.npub)!.handlers.onHistory?.([msg({ id: "a2", sender_user_id: A.hex, body: "second visit" })]);
	manager.closeLine(A.npub);

	expect(bodies(onMessagesChanged)).toEqual(["first visit", "second visit"]);
});

test("merges messages from multiple lines in creation order, each tagged with its source line", () => {
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	manager.openLine(B.npub);

	sockets.get(A.npub)!.handlers.onMessage?.(
		msg({ id: "a1", sender_user_id: A.hex, body: "from A", created_at: new Date(1000).toISOString() }),
	);
	sockets.get(B.npub)!.handlers.onMessage?.(
		msg({ id: "b1", sender_user_id: B.hex, body: "from B", created_at: new Date(2000).toISOString() }),
	);

	const last = onMessagesChanged.mock.calls.at(-1)?.[0] as RoomChatMessage[];
	expect(last.map((m) => m.body)).toEqual(["from A", "from B"]);
	expect(last[0].sourceNpub).toBe(A.npub);
	expect(last[1].sourceNpub).toBe(B.npub);
	expect(last.every((m) => m.isOwn === false)).toBe(true);
});

test("sendMessage fans out to every open line and shows exactly one optimistic entry, not one per line", () => {
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	manager.openLine(B.npub);

	const ok = manager.sendMessage("hello room");

	expect(ok).toBe(true);
	const expectedOpts = expect.objectContaining({ sentAtSecs: expect.any(Number), onPublished: expect.any(Function) });
	expect(sockets.get(A.npub)!.send).toHaveBeenCalledWith("hello room", undefined, expectedOpts);
	expect(sockets.get(B.npub)!.send).toHaveBeenCalledWith("hello room", undefined, expectedOpts);
	const afterSend = onMessagesChanged.mock.calls.at(-1)?.[0] as ChatMessage[];
	expect(afterSend).toHaveLength(1);
	expect(afterSend[0].status).toBe("sending");
});

test("a room message and its own bubble carry the server's time when this device's clock is 2 h slow", () => {
	const twoHoursMs = 2 * 60 * 60_000;
	__setServerClockOffsetForTest(twoHoursMs);
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.openLine(A.npub);

	manager.sendMessage("on time");

	const serverMs = Date.now() + twoHoursMs;
	const { sentAtSecs } = sockets.get(A.npub)!.send.mock.calls.at(-1)?.[2] as { sentAtSecs: number };
	expect(Math.abs(sentAtSecs - Math.floor(serverMs / 1000))).toBeLessThanOrEqual(1);
	const bubble = (onMessagesChanged.mock.calls.at(-1)?.[0] as RoomChatMessage[])[0];
	expect(Math.abs(Date.parse(bubble.created_at) - serverMs)).toBeLessThan(1_000);
});

test("reconciles the optimistic entry on the first echo, and drops a second line's echo of the same utterance", () => {
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	manager.openLine(B.npub);
	manager.sendMessage("hello room");

	const sentAt = new Date(5000).toISOString();
	sockets.get(A.npub)!.handlers.onMessage?.(
		msg({ id: "echoA", sender_user_id: OWN.hex, body: "hello room", created_at: sentAt }),
	);
	let messages = onMessagesChanged.mock.calls.at(-1)?.[0] as ChatMessage[];
	expect(messages).toHaveLength(1);
	expect(messages[0].status).toBeUndefined(); // reconciled — no longer the optimistic entry

	sockets.get(B.npub)!.handlers.onMessage?.(
		msg({ id: "echoB", sender_user_id: OWN.hex, body: "hello room", created_at: sentAt }),
	);
	messages = onMessagesChanged.mock.calls.at(-1)?.[0] as ChatMessage[];
	expect(messages).toHaveLength(1); // the second line's echo of the same utterance is suppressed
});

test("a peer saying the same thing as you is NOT swallowed as a duplicate of your own message", () => {
	// The regression this whole ownership rework exists for: short replies
	// collide constantly ("ok", "yes", "thanks"), and matching on text alone
	// silently dropped the peer's genuine message.
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	manager.sendMessage("ok");

	sockets.get(A.npub)!.handlers.onMessage?.(msg({ id: "mine", sender_user_id: OWN.hex, body: "ok" }));
	sockets.get(A.npub)!.handlers.onMessage?.(msg({ id: "theirs", sender_user_id: A.hex, body: "ok" }));

	const last = onMessagesChanged.mock.calls.at(-1)?.[0] as RoomChatMessage[];
	expect(last).toHaveLength(2);
	expect(last.filter((m) => m.isOwn)).toHaveLength(1);
	expect(last.filter((m) => !m.isOwn)).toHaveLength(1);
});

test("two people sending identical text in the same second: the peer's copy still shows", () => {
	// Found in live testing. Both participants send the same word at the same
	// moment, so both messages carry the same body AND the same created_at —
	// the exact key used to collapse our own echo across lines.
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	manager.sendMessage("hello");

	const sameInstant = new Date(7000).toISOString();
	sockets.get(A.npub)!.handlers.onMessage?.(
		msg({ id: "mine", sender_user_id: OWN.hex, body: "hello", created_at: sameInstant }),
	);
	sockets.get(A.npub)!.handlers.onMessage?.(
		msg({ id: "theirs", sender_user_id: A.hex, body: "hello", created_at: sameInstant }),
	);

	const last = onMessagesChanged.mock.calls.at(-1)?.[0] as RoomChatMessage[];
	expect(last).toHaveLength(2);
	expect(last.filter((m) => m.isOwn)).toHaveLength(1);
});

test("a message from an unrecognised sender is shown, never silently dropped as an echo", () => {
	// Ownership must be decided by matching OUR key, not by ruling out the
	// peer's. Deciding by elimination meant anything unexpected on a line —
	// wrong routing, an unfamiliar sender format — counted as our own echo and
	// was deleted. Failing toward "show it" is the only safe direction.
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	manager.sendMessage("hello");

	const sameInstant = new Date(8000).toISOString();
	sockets.get(A.npub)!.handlers.onMessage?.(
		msg({ id: "mine", sender_user_id: OWN.hex, body: "hello", created_at: sameInstant }),
	);
	// Sender is neither us nor this line's peer.
	sockets.get(A.npub)!.handlers.onMessage?.(
		msg({ id: "stranger", sender_user_id: C.hex, body: "hello", created_at: sameInstant }),
	);

	const last = onMessagesChanged.mock.calls.at(-1)?.[0] as RoomChatMessage[];
	expect(last).toHaveLength(2);
	expect(last.some((m) => m.id === "stranger")).toBe(true);
});

test("a peer's identical text does not consume your still-pending optimistic entry", () => {
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	manager.sendMessage("ok");

	// Their message lands BEFORE our own echo does.
	sockets.get(A.npub)!.handlers.onMessage?.(msg({ id: "theirs", sender_user_id: A.hex, body: "ok" }));

	let last = onMessagesChanged.mock.calls.at(-1)?.[0] as RoomChatMessage[];
	expect(last).toHaveLength(2);
	expect(last.find((m) => m.status === "sending")).toBeDefined(); // ours still pending, not stolen

	// Our own echo still reconciles normally afterwards.
	sockets.get(A.npub)!.handlers.onMessage?.(msg({ id: "mine", sender_user_id: OWN.hex, body: "ok" }));
	last = onMessagesChanged.mock.calls.at(-1)?.[0] as RoomChatMessage[];
	expect(last).toHaveLength(2);
	expect(last.some((m) => m.status === "sending")).toBe(false);
});

test("an own echo flushed long after its send is still deduped, not shown twice", () => {
	// A line still handshaking queues the send and flushes on ready, which can
	// be a minute later — well past the old 15s body-text window. Every copy
	// carries the send-time created_at, which is what makes it identifiable.
	jest.useFakeTimers();
	try {
		const onMessagesChanged = jest.fn();
		const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
		manager.openLine(A.npub);
		manager.openLine(B.npub);
		manager.sendMessage("running late");

		const sentAt = new Date(1000).toISOString();
		sockets.get(A.npub)!.handlers.onMessage?.(
			msg({ id: "echoA", sender_user_id: OWN.hex, body: "running late", created_at: sentAt }),
		);
		expect(onMessagesChanged.mock.calls.at(-1)?.[0]).toHaveLength(1);

		jest.advanceTimersByTime(45_000); // past the old window, inside the new one
		sockets.get(B.npub)!.handlers.onMessage?.(
			msg({ id: "echoB", sender_user_id: OWN.hex, body: "running late", created_at: sentAt }),
		);
		expect(onMessagesChanged.mock.calls.at(-1)?.[0]).toHaveLength(1);
	} finally {
		jest.useRealTimers();
	}
});

test("a solo-send entry from before anyone joined is not consumed by a later echo", () => {
	// Sending while alone leaves a statusless entry in place for the session;
	// only a genuinely in-flight send is reconcilable.
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.sendMessage("anyone there?");

	manager.openLine(A.npub);
	manager.sendMessage("anyone there?"); // same text, now with a line open

	sockets.get(A.npub)!.handlers.onMessage?.(
		msg({ id: "echo", sender_user_id: OWN.hex, body: "anyone there?" }),
	);

	const last = onMessagesChanged.mock.calls.at(-1)?.[0] as RoomChatMessage[];
	expect(last).toHaveLength(2); // the solo entry survives alongside the reconciled one
	expect(last.some((m) => m.status === "sending")).toBe(false);
});

test("reports per-line status and updates it through open -> connected -> closed", () => {
	const onStatusChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged });
	manager.openLine(A.npub);
	expect(onStatusChanged.mock.calls.at(-1)?.[0].get(A.npub)).toBe("connecting");

	sockets.get(A.npub)!.handlers.onOpen?.();
	expect(onStatusChanged.mock.calls.at(-1)?.[0].get(A.npub)).toBe("open");

	manager.closeLine(A.npub);
	expect(onStatusChanged.mock.calls.at(-1)?.[0].has(A.npub)).toBe(false);
});

test("a retryable error does not mark a line failed — the handshake is still running", () => {
	// MlsChatSocket documents onError as "a soft timeout signal, not a stop
	// condition"; its loops keep trying and frequently succeed afterwards.
	// Treating it as terminal marked working lines failed, which with
	// all-peers gating locked the composer while messages flowed fine.
	const onStatusChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged });
	manager.openLine(A.npub);

	sockets.get(A.npub)!.handlers.onError?.("MLS_HANDSHAKE_TIMEOUT");
	expect(onStatusChanged.mock.calls.at(-1)?.[0].get(A.npub)).toBe("connecting");
});

test("a retryable error never downgrades a line that already opened", () => {
	const onStatusChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged });
	manager.openLine(A.npub);
	sockets.get(A.npub)!.handlers.onOpen?.();
	expect(onStatusChanged.mock.calls.at(-1)?.[0].get(A.npub)).toBe("open");

	sockets.get(A.npub)!.handlers.onError?.("MLS_SETUP_FAILED");
	expect(onStatusChanged.mock.calls.at(-1)?.[0].get(A.npub)).toBe("open");
});

test("a terminal error does mark the line failed — that socket never retries", () => {
	const onStatusChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged });
	manager.openLine(A.npub);

	sockets.get(A.npub)!.handlers.onError?.("INVALID_NSEC");
	expect(onStatusChanged.mock.calls.at(-1)?.[0].get(A.npub)).toBe("failed");
});

test("a line with no usable signer is failed; one waiting for the extension's permission is not", () => {
	const onStatusChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged });
	manager.openLine(A.npub);
	manager.openLine(B.npub);

	sockets.get(A.npub)!.handlers.onError?.("SIGNER_REFUSED");
	sockets.get(B.npub)!.handlers.onError?.("SIGNER_EXTENSION_WRONG_ACCOUNT");
	const statuses = onStatusChanged.mock.calls.at(-1)?.[0];
	expect(statuses.get(A.npub)).toBe("connecting");
	expect(statuses.get(B.npub)).toBe("failed");
});

test("closeAll tears down every open line", () => {
	const manager = new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged: jest.fn() });
	manager.openLine(A.npub);
	manager.openLine(B.npub);
	manager.closeAll();
	expect(sockets.get(A.npub)!.close).toHaveBeenCalled();
	expect(sockets.get(B.npub)!.close).toHaveBeenCalled();
});

test("sendMessage with no open lines still shows the message locally, immediately (not stuck pending)", () => {
	// Being alone in the room isn't a send failure — there's simply no one to
	// deliver to yet, so the message shows the same way the old Yjs chat
	// always showed your own messages: right away, not queued forever.
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	const ok = manager.sendMessage("hello");
	expect(ok).toBe(true);
	const last = onMessagesChanged.mock.calls.at(-1)?.[0] as ChatMessage[];
	expect(last).toHaveLength(1);
	expect(last[0].body).toBe("hello");
	expect(last[0].status).toBeUndefined(); // shown as sent, not left "sending" forever
});

// --- Saved history is filed per session epoch ---

test("a lawyer's manager sweeps other sessions and restores only the current epoch", () => {
	new RoomMlsManager({ onMessagesChanged: jest.fn(), onStatusChanged: jest.fn() }, { roomId: "room1", epoch: 4 });
	expect(sweepStaleRoomChatHistory).toHaveBeenCalledWith(OWN.hex, "room1", 4);
	expect(getRoomChatHistory).toHaveBeenCalledWith(OWN.hex, "room1", 4);
});

// --- Delivery state ---

/** The options the manager passed on its `nth` send to `peer` (default: the latest). */
const sendOpts = (peer: { npub: string }, nth = -1) =>
	sockets.get(peer.npub)!.send.mock.calls.at(nth)?.[2] as { onPublished: (ok: boolean) => void; sentAtSecs: number };

const lastMessages = (calls: jest.Mock) => calls.mock.calls.at(-1)?.[0] as RoomChatMessage[];

/** A manager with open lines to `peers`, ready to send. */
const openRoom = (peers: { npub: string }[]) => {
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	peers.forEach((p) => {
		manager.openLine(p.npub);
		sockets.get(p.npub)!.handlers.onOpen?.();
	});
	return { manager, onMessagesChanged };
};

test("a message shows as pending until every line confirms, then carries no delivery field", () => {
	const { manager, onMessagesChanged } = openRoom([A, B]);
	manager.sendMessage("hello");
	expect(lastMessages(onMessagesChanged)[0].delivery?.pending.sort()).toEqual([A.npub, B.npub].sort());

	sendOpts(A).onPublished(true);
	expect(lastMessages(onMessagesChanged)[0].delivery?.pending).toEqual([B.npub]);

	sendOpts(B).onPublished(true);
	expect(lastMessages(onMessagesChanged)[0].delivery).toBeUndefined();
});

test("a line whose publish fails is named as not delivered, and the others still count as delivered", () => {
	const { manager, onMessagesChanged } = openRoom([A, B]);
	manager.sendMessage("hello");
	sendOpts(A).onPublished(true);
	sendOpts(B).onPublished(false);

	const delivery = lastMessages(onMessagesChanged)[0].delivery;
	expect(delivery).toEqual({ pending: [], failed: [B.npub], left: [] });
});

test("retry re-sends only to the failed line, with the original send time", () => {
	const { manager, onMessagesChanged } = openRoom([A, B]);
	manager.sendMessage("hello");
	const clientId = lastMessages(onMessagesChanged)[0].clientId as string;
	const { sentAtSecs } = sendOpts(A);
	sendOpts(A).onPublished(true);
	sendOpts(B).onPublished(false);

	expect(manager.retry(clientId)).toBe(true);

	expect(sockets.get(A.npub)!.send).toHaveBeenCalledTimes(1); // not re-sent to the line that has it
	expect(sockets.get(B.npub)!.send).toHaveBeenCalledTimes(2);
	expect(sockets.get(B.npub)!.send.mock.calls[1][0]).toBe("hello");
	expect(sendOpts(B).sentAtSecs).toBe(sentAtSecs);
	expect(lastMessages(onMessagesChanged)[0].delivery?.pending).toEqual([B.npub]);

	sendOpts(B).onPublished(true);
	expect(lastMessages(onMessagesChanged)[0].delivery).toBeUndefined();
});

test("a retry's echo is collapsed into the existing bubble, even long after the first echo", () => {
	jest.useFakeTimers();
	try {
		const { manager, onMessagesChanged } = openRoom([A, B]);
		manager.sendMessage("hello");
		const clientId = lastMessages(onMessagesChanged)[0].clientId as string;
		const createdAt = new Date(sendOpts(A).sentAtSecs * 1000).toISOString();
		sendOpts(A).onPublished(true);
		sendOpts(B).onPublished(false);
		sockets.get(A.npub)!.handlers.onMessage?.(
			msg({ id: "echoA", sender_user_id: OWN.hex, body: "hello", created_at: createdAt }),
		);

		jest.advanceTimersByTime(10 * 60_000); // well past the echo dedup window
		manager.retry(clientId);
		sendOpts(B).onPublished(true);
		sockets.get(B.npub)!.handlers.onMessage?.(
			msg({ id: "echoB-retry", sender_user_id: OWN.hex, body: "hello", created_at: createdAt }),
		);

		const last = lastMessages(onMessagesChanged);
		expect(last).toHaveLength(1);
		expect(last[0].clientId).toBe(clientId); // the reconciled message kept the optimistic key
		expect(last[0].delivery).toBeUndefined();
	} finally {
		jest.useRealTimers();
	}
});

test("a peer who leaves before a message is delivered is reported as left, not failed", () => {
	const { manager, onMessagesChanged } = openRoom([A, B]);
	manager.sendMessage("hello");
	sendOpts(A).onPublished(true);
	const { onPublished: bLate } = sendOpts(B);

	manager.closeLine(B.npub);
	bLate(false); // the socket reports its dropped queue on close; must not resurrect B as failed

	const delivery = lastMessages(onMessagesChanged).find((m) => m.isOwn)?.delivery;
	expect(delivery).toEqual({ pending: [], failed: [], left: [B.npub] });
});

test("a line that refuses the send outright is failed immediately", () => {
	const { manager, onMessagesChanged } = openRoom([A, B]);
	sockets.get(B.npub)!.send.mockReturnValueOnce(false);
	manager.sendMessage("hello");
	expect(lastMessages(onMessagesChanged)[0].delivery).toEqual({ pending: [A.npub], failed: [B.npub], left: [] });
});

// --- Sender names and keys ---

test("each incoming message is stamped with the sender's name, and keeps it after they leave", () => {
	const onMessagesChanged = jest.fn();
	const names = new Map([[A.hex, "Juan"]]);
	const manager = new RoomMlsManager({
		onMessagesChanged,
		onStatusChanged: jest.fn(),
		resolveSenderName: (hex) => names.get(hex),
	});
	manager.openLine(A.npub);
	sockets.get(A.npub)!.handlers.onMessage?.(msg({ id: "a1", sender_user_id: A.hex, body: "hi" }));

	names.clear(); // the roster forgets them the moment they leave
	manager.closeLine(A.npub);

	const [m] = lastMessages(onMessagesChanged);
	expect(m.senderName).toBe("Juan");
});

test("solo sends each get a unique clientId but no status, so they're never reconcilable", () => {
	const onMessagesChanged = jest.fn();
	const manager = new RoomMlsManager({ onMessagesChanged, onStatusChanged: jest.fn() });
	manager.sendMessage("one");
	manager.sendMessage("two");

	const last = lastMessages(onMessagesChanged);
	expect(last.every((m) => typeof m.clientId === "string" && m.status === undefined)).toBe(true);
	expect(new Set(last.map((m) => m.clientId)).size).toBe(2);
});
