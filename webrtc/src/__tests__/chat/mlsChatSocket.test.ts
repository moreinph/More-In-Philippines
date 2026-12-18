/**
 * MlsChatSocket contract tests (AD-65 / M5, updated for the room-chat
 * migration's shared-inbox fix). The wasm engine + relay transport are
 * mocked (the real crypto+relay flow is covered by `npm run verify:mls-relay`);
 * these assert MlsChatSocket drives the ChatSocketHandlers contract correctly:
 * NIP-07 rejection, the deterministic-initiator handshake, onMessage mapping,
 * queued-send-then-flush, and teardown.
 *
 * `MlsChatSocket` no longer calls `mlsTransport`'s `openInbox` directly — it
 * goes through the shared per-user inbox (`mlsInboxShared.ts`, added to fix
 * cross-talk/duplicate-processing when several conversations are open
 * concurrently, as pairwise room-chat fan-out requires). These tests mock
 * `mlsInboxShared` directly so they exercise MlsChatSocket's own contract in
 * isolation; the shared inbox's own routing logic has its own test file,
 * `mlsInboxShared.test.ts`.
 */
let mockOfflineDelivery = true;
let mockMultiDevice = false;
jest.mock("../../config/api", () => ({
	...jest.requireActual("../../test/apiConfigMock"),
	get CHAT_OFFLINE_DELIVERY() {
		return mockOfflineDelivery;
	},
	get CHAT_MULTI_DEVICE() {
		return mockMultiDevice;
	},
}));
jest.mock("../../components/Utils/mlsEngine", () => ({
	createEngine: jest.fn(),
}));
jest.mock("../../components/Utils/mlsTransport", () => ({
	publishKeyPackage: jest.fn(async () => true),
	fetchPeerKeyPackage: jest.fn(async () => null),
	fetchDeviceKeyPackages: jest.fn(async () => []),
	sendWelcome: jest.fn(async () => true),
	sendGroupMessage: jest.fn(async () => true),
	defaultPool: jest.fn(() => ({})),
	// Reimplements resolveMlsRelays' own union-with-defaults logic against the
	// (separately mocked) NostrUtilsGlobal, rather than exercising the real
	// function -- the real one also calls this same module's own `defaultPool`
	// internally via its own closure, which a partial requireActual/override
	// mix can't intercept, so it would reach for a real (unmocked) SimplePool.
	resolveMlsRelays: jest.fn(async (pubkeyHexes: string[]) => {
		const { fetchDmRelays, DEFAULT_RELAYS } = jest.requireMock("../../components/Utils/NostrUtilsGlobal") as {
			fetchDmRelays: (hex: string) => Promise<string[]>;
			DEFAULT_RELAYS: string[];
		};
		const perPubkey = await Promise.all(pubkeyHexes.map((hex) => fetchDmRelays(hex)));
		return [...new Set([...perPubkey.flat(), ...DEFAULT_RELAYS])];
	}),
}));
jest.mock("../../components/Utils/relayScoring", () => ({
	// Identity ranking keeps the relay set deterministic for these tests (the
	// real ranking probes relays; that's covered in relayScoring.test.ts).
	rankRelays: jest.fn(async (_pool: unknown, relays: string[]) => relays),
}));
jest.mock("../../components/Utils/mlsInboxShared", () => ({
	getSharedInbox: jest.fn(),
	resetSharedInbox: jest.fn(),
}));
jest.mock("../../components/Utils/AuthContext", () => ({
	getNamespacedAccountInfo: jest.fn(),
}));
jest.mock("../../components/Utils/blossomBlob", () => ({
	fetchEncryptedBlob: jest.fn(async () => new Uint8Array([7])),
	uploadAttachmentBlob: jest.fn(async () => "https://blossom.test/media/newsha"),
	ciphertextHashFromUrl: (url: string) => url.split("/").pop(),
}));
jest.mock("../../components/Utils/AlertContext", () => ({ showAlert: jest.fn() }));
// Mocked whole rather than left to jsdom's missing `indexedDB` (which the real
// module degrades to "no cache" for): the active-group pointer is a real
// behavior under test here, not just incidental caching. The snapshot
// functions are part of the same module and are used by the (real)
// mlsEngineShared this file exercises, so they have to be stubbed too.
jest.mock("../../components/Utils/mlsStateCache", () => ({
	getCachedMlsSnapshot: jest.fn(async () => null),
	putCachedMlsSnapshot: jest.fn(async () => {}),
	getCachedDeviceId: jest.fn(async () => null),
	putCachedDeviceId: jest.fn(async () => {}),
	getCachedActiveGroupId: jest.fn(async () => null),
	putCachedActiveGroupId: jest.fn(async () => {}),
	getCachedPeerInvite: jest.fn(async () => null),
	putCachedPeerInvite: jest.fn(async () => {}),
	getCachedCreatedGroup: jest.fn(async () => null),
	putCachedCreatedGroup: jest.fn(async () => {}),
	getLeftOut: jest.fn(async () => null),
	putLeftOut: jest.fn(async () => null),
	markLeftOutAnswered: jest.fn(async () => {}),
	getRoomDevices: jest.fn(async () => null),
	putRoomDevices: jest.fn(async () => {}),
	clearMlsStateCache: jest.fn(async () => {}),
}));
jest.mock("../../components/Utils/NostrUtilsGlobal", () => ({
	convertToHex: jest.fn((npub: string) => npub.replace("npub", "hex")),
	fetchDmRelays: jest.fn(async () => ["wss://relay.one"]),
	DEFAULT_RELAYS: ["wss://default"],
}));
jest.mock("nostr-tools", () => ({
	nip19: {
		decode: jest.fn(() => ({ type: "nsec", data: new Uint8Array(32) })),
		npubEncode: jest.fn(() => "npubOWN"),
	},
	getPublicKey: jest.fn(() => "ownhex"),
}));

import { MlsChatSocket } from "../../components/Utils/mlsChatSocket";
import { createEngine } from "../../components/Utils/mlsEngine";
import { resetSharedMlsEngine } from "../../components/Utils/mlsEngineShared";
import { __resetRetiredRoomGroups } from "../../components/Utils/mlsChatSocket";
import {
	publishKeyPackage,
	fetchDeviceKeyPackages,
	fetchPeerKeyPackage,
	sendWelcome,
	sendGroupMessage,
} from "../../components/Utils/mlsTransport";
import { getOwnDeviceId } from "../../components/Utils/mlsEngineShared";
import { getSharedInbox } from "../../components/Utils/mlsInboxShared";
import { DM_GROUP_NAME, ROOM_GROUP_NAME } from "../../components/Utils/mlsGroupKind";
import {
	getCachedActiveGroupId,
	getCachedCreatedGroup,
	getCachedPeerInvite,
	getLeftOut,
	getRoomDevices,
	markLeftOutAnswered,
	putLeftOut,
	putRoomDevices,
	putCachedActiveGroupId,
	putCachedCreatedGroup,
	putCachedPeerInvite,
} from "../../components/Utils/mlsStateCache";
import { getNamespacedAccountInfo } from "../../components/Utils/AuthContext";
import { resetChatSigner, resumeChatSigner } from "../../components/Utils/chatSignerAccount";
import { fetchEncryptedBlob, uploadAttachmentBlob } from "../../components/Utils/blossomBlob";
import { showAlert } from "../../components/Utils/AlertContext";
import { fetchDmRelays } from "../../components/Utils/NostrUtilsGlobal";
import { forgetChatLine, getChatLineDiag } from "../../components/Utils/chatDiagnostics";
import { __setServerClockOffsetForTest } from "../../components/Utils/serverClock";
import type {
	GroupListenerHandlers,
	UnroutedMessageHandler,
	WelcomeListenerHandlers,
} from "../../components/Utils/mlsInboxShared";
import type { ChatSocketHandlers } from "../../components/Utils/chatSocket";

const flush = async () => {
	for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

// A fresh (just-published) key package fetch result, vs. one old enough to be
// a leftover from a prior (unpersisted) session — see STALE_KEY_PACKAGE_MAX_AGE_S.
const freshKp = (eventJson = "peer-kp-json") => ({ eventJson, createdAt: Math.floor(Date.now() / 1000) });
const staleKp = (ageS: number, eventJson = "peer-kp-json") => ({
	eventJson,
	createdAt: Math.floor(Date.now() / 1000) - ageS,
});

// A fake MlsSession whose pubkey is configurable so we can force the
// initiator/non-initiator branch (initiator = smaller hex pubkey).
const makeSession = (ownHex: string) => ({
	publicKeyHex: jest.fn(async () => ownHex),
	createUnsignedKeyPackage: jest.fn(async () => "{}"),
	createGroup: jest.fn(async () => ({ mlsGroupId: "group-1", welcomeRumors: ["welcome-json"] })),
	joinGroup: jest.fn(async () => ({ mlsGroupId: "group-1" })),
	// Typed with the real MlsSession param lists (not just `()`), even though the
	// bodies ignore their arguments -- otherwise TS infers each mock's call
	// signature as zero-arity from the initial implementation, and a later
	// `mockImplementation((mlsGroupId: string) => ...)` or a `.mock.calls`
	// destructure that expects real arguments fails to typecheck against that
	// narrower inferred signature.
	createMessage: jest.fn<Promise<string>, [string, string, string?, number?]>(async () => "message-event-json"),
	processMessage: jest.fn(),
	getGroups: jest.fn(
		async (): Promise<{ mlsGroupId: string; nostrGroupId: string; name: string; memberPubkeys: string[] }[]> => [],
	),
	getMessages: jest.fn<
		Promise<{ id: string; sender: string; content: string; tags: string[][]; createdAt: number }[]>,
		[string]
	>(async () => []),
	exportSnapshot: jest.fn(async () => "snapshot-hex"),
});

const makeHandlers = (): ChatSocketHandlers => ({
	onOpen: jest.fn(),
	onRecovered: jest.fn(),
	onClose: jest.fn(),
	onHistory: jest.fn(),
	onMessage: jest.fn(),
	onError: jest.fn(),
	onAck: jest.fn(),
});

// Captured from whatever the socket under test registers with the (mocked)
// shared inbox — mirrors what the real mlsInboxShared would route to.
let welcomeHandlers: WelcomeListenerHandlers | undefined;
let groupHandlersByGroupId: Map<string, GroupListenerHandlers>;
let registerGroupListener: jest.Mock;
let registerWelcomeListener: jest.Mock;
let refreshMock: jest.Mock;
let retryRefusedMock: jest.Mock;
let unroutedHandler: UnroutedMessageHandler | undefined;
let registerUnroutedListener: jest.Mock;

beforeEach(() => {
	jest.clearAllMocks();
	mockOfflineDelivery = true;
	mockMultiDevice = false;
	// mlsEngineShared caches the engine + key-package-publish per nsec across
	// every open conversation (AD-65 M2 phase 4) -- reset it so each test's own
	// createEngine/publishKeyPackage mocks actually get exercised, instead of
	// silently reusing whatever a prior test's shared engine already resolved.
	resetSharedMlsEngine();
	// Retired room groups live at module scope so the knowledge outlives the
	// socket that had it -- clear them, or one test's close() makes a later
	// test's group look abandoned.
	__resetRetiredRoomGroups();

	welcomeHandlers = undefined;
	groupHandlersByGroupId = new Map();
	refreshMock = jest.fn(async () => {});
	retryRefusedMock = jest.fn();
	registerGroupListener = jest.fn((mlsGroupId: string, handlers: GroupListenerHandlers) => {
		groupHandlersByGroupId.set(mlsGroupId, handlers);
		return jest.fn();
	});
	registerWelcomeListener = jest.fn((handlers: WelcomeListenerHandlers) => {
		welcomeHandlers = handlers;
		return jest.fn();
	});
	unroutedHandler = undefined;
	registerUnroutedListener = jest.fn((handler: UnroutedMessageHandler) => {
		unroutedHandler = handler;
		return jest.fn();
	});
	(getSharedInbox as jest.Mock).mockReturnValue({
		registerGroupListener,
		registerWelcomeListener,
		registerUnroutedListener,
		refresh: refreshMock,
		retryRefused: retryRefusedMock,
	});

	(getNamespacedAccountInfo as jest.Mock).mockReturnValue({ signerType: "nsec", nsec: "nsec1xxx" });
	// Explicit, not just the module factory's default: `clearAllMocks` clears
	// recorded calls but NOT a `mockResolvedValue`, so a pointer set by one test
	// would otherwise leak into every test after it.
	(getCachedActiveGroupId as jest.Mock).mockResolvedValue(null);
	(getCachedPeerInvite as jest.Mock).mockResolvedValue(null);
	(getCachedCreatedGroup as jest.Mock).mockResolvedValue(null);
});

describe("signed in with a NIP-07 extension", () => {
	const EXT_HEX = "e".repeat(64);
	const installExtension = (overrides: Record<string, unknown> = {}) => {
		const ext = {
			getPublicKey: jest.fn(async () => EXT_HEX),
			signEvent: jest.fn(async (t: object) => ({ ...t, pubkey: EXT_HEX, id: "id", sig: "sig" })),
			nip44: { encrypt: jest.fn(), decrypt: jest.fn() },
			...overrides,
		};
		(window as unknown as { nostr?: unknown }).nostr = ext;
		return ext;
	};
	beforeEach(() => {
		resetChatSigner();
		(getNamespacedAccountInfo as jest.Mock).mockReturnValue({ signerType: "nip-07", pubkey: EXT_HEX });
	});
	afterEach(() => {
		delete (window as Window & { nostr?: unknown }).nostr;
		resetChatSigner();
	});

	test("without the extension, says why and never builds an engine", async () => {
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await flush();
		expect(handlers.onError).toHaveBeenCalledWith("SIGNER_NO_EXTENSION");
		expect(createEngine).not.toHaveBeenCalled();
	});

	test("chat runs on the extension's account and its mailbox goes through the extension signer", async () => {
		installExtension();
		(createEngine as jest.Mock).mockResolvedValue(makeSession(EXT_HEX));
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await flush();
		expect(createEngine).toHaveBeenCalledWith(EXT_HEX, undefined, expect.any(String));
		expect(publishKeyPackage).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ kind: "nip-07", pubkeyHex: EXT_HEX }),
			expect.any(Array),
		);
		expect(handlers.onError).not.toHaveBeenCalled();
	});

	test("a refused request shows the permission notice; Try again republishes and re-opens invitations", async () => {
		const ext = installExtension();
		ext.signEvent.mockRejectedValueOnce(new Error("denied"));
		(publishKeyPackage as jest.Mock).mockImplementation(
			async (_session: unknown, signer: { signEvent: (t: object) => Promise<unknown> }) => {
				await signer.signEvent({ kind: 30443, tags: [], content: "", created_at: 1 });
				return true;
			},
		);
		(createEngine as jest.Mock).mockResolvedValue(makeSession(EXT_HEX));
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await flush();
		expect(handlers.onError).toHaveBeenCalledWith("SIGNER_REFUSED");
		const publishesBefore = (publishKeyPackage as jest.Mock).mock.calls.length;

		resumeChatSigner();
		await flush();
		expect(retryRefusedMock).toHaveBeenCalled();
		expect((publishKeyPackage as jest.Mock).mock.calls.length).toBeGreaterThan(publishesBefore);
		(publishKeyPackage as jest.Mock).mockImplementation(async () => true);
	});
});

test("initiator (smaller pubkey) fetches peer key package, creates group, sends welcome, opens", async () => {
	(createEngine as jest.Mock).mockResolvedValue(makeSession("aaa")); // own "hexPEER" > "aaa"? peer = npubPEER->hexPEER
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers); // peer hex = "hexPEER"; own "aaa" < "hexPEER" => initiator
	await flush();

	expect(publishKeyPackage).toHaveBeenCalled();
	expect(fetchPeerKeyPackage).toHaveBeenCalledWith(
		"hexPEER",
		["wss://relay.one", "wss://default"],
		undefined,
		expect.any(Number),
	);
	expect(sendWelcome).toHaveBeenCalledWith(
		"welcome-json",
		"hexPEER",
		expect.objectContaining({ kind: "nsec", pubkeyHex: "ownhex" }),
		["wss://relay.one", "wss://default"],
	);
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	expect(registerGroupListener).toHaveBeenCalledWith("group-1", expect.any(Object));
});

test("a brand-new account (no published relay list) still gets DEFAULT_RELAYS, not just the peer's relays", async () => {
	// A fresh signup never publishes a NIP-65/NIP-17 relay list, so
	// fetchDmRelays(own) is []. Without DEFAULT_RELAYS always included, the
	// handshake would run entirely on the peer's relay set with zero
	// redundancy of its own -- the bug behind "new accounts stuck connecting".
	(fetchDmRelays as jest.Mock).mockImplementation(async (pubkeyHex: string) =>
		pubkeyHex === "hexPEER" ? ["wss://peer-relay"] : [],
	);
	(createEngine as jest.Mock).mockResolvedValue(makeSession("aaa"));
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(fetchPeerKeyPackage).toHaveBeenCalledWith(
		"hexPEER",
		["wss://peer-relay", "wss://default"],
		undefined,
		expect.any(Number),
	);
});

test("non-initiator (larger pubkey) waits and opens once its welcome's group membership is confirmed", async () => {
	const session = makeSession("zzz"); // own "zzz" > "hexPEER" => non-initiator
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(fetchPeerKeyPackage).not.toHaveBeenCalled();
	expect(handlers.onOpen).not.toHaveBeenCalled();

	// The shared inbox broadcasts every welcome to every registered listener —
	// acceptWelcomeIfMine confirms membership (own+peer) before accepting one
	// as its own, so the fake session must reflect the post-join group.
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "Direct message", memberPubkeys: ["zzz", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "group-1" });
	await flush();

	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	expect(registerGroupListener).toHaveBeenCalledWith("group-1", expect.any(Object));
});

test("ignores a welcome for a group that isn't actually this peer's (belongs to a different open room-chat line)", async () => {
	// The shared inbox broadcasts onGroupJoined to every open line, not just
	// the one it's actually for — this is what stops a room-chat line from
	// reacting to a different line's welcome.
	const session = makeSession("zzz"); // non-initiator
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "someone-elses-group", nostrGroupId: "ng2", name: "x", memberPubkeys: ["zzz", "hexOTHERPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "someone-elses-group" });
	await flush();

	expect(handlers.onOpen).not.toHaveBeenCalled();
	expect(registerGroupListener).not.toHaveBeenCalled();
});

// SELF_PROMOTION_DELAY_MS is 3x KEY_PACKAGE_RETRY_MS (3_000) = 9_000, not exported --
// mirrored here rather than imported, matching this file's existing style of
// inlining HANDSHAKE_TIMEOUT_MS (60_000) as a literal.
const SELF_PROMOTION_DELAY_MS = 9_000;
// GROUP_GLARE_WINDOW_MS, likewise not exported.
const GROUP_GLARE_WINDOW_MS = 90_000;

/**
 * Drives a welcome for `mlsGroupId` that this socket will recognise as its peer's.
 * `welcomeCreatedAt` (unix seconds) is left undefined by default, which the socket
 * reads as "age unknown" and accepts — so every pre-existing caller is unaffected
 * by the room-line backlog guard.
 */
const deliverWelcome = async (
	session: ReturnType<typeof makeSession>,
	mlsGroupId: string,
	ownHex = "zzz",
	welcomeCreatedAt?: number,
	name = DM_GROUP_NAME,
) => {
	session.getGroups.mockResolvedValue([
		{ mlsGroupId, nostrGroupId: `ng-${mlsGroupId}`, name, memberPubkeys: [ownHex, "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId, welcomeCreatedAt });
	await jest.advanceTimersByTimeAsync(0);
};

/** `deliverWelcome` for a video-room line's group -- the only kind a room line accepts. */
const deliverRoomWelcome = (
	session: ReturnType<typeof makeSession>,
	mlsGroupId: string,
	ownHex = "zzz",
	welcomeCreatedAt?: number,
) => deliverWelcome(session, mlsGroupId, ownHex, welcomeCreatedAt, ROOM_GROUP_NAME);

/** Tags of every message the socket asked the engine to encrypt into `mlsGroupId`. */
const sentTags = (session: ReturnType<typeof makeSession>, mlsGroupId?: string): string[][][] =>
	session.createMessage.mock.calls
		.filter(([g]) => mlsGroupId === undefined || g === mlsGroupId)
		.map(([, , tags]) => JSON.parse(tags ?? "[]") as string[][]);

/** The nonce of the latest room challenge (ROOM_HELLO_TAG) the socket sent into `mlsGroupId`. */
const latestHelloNonce = (session: ReturnType<typeof makeSession>, mlsGroupId: string): string | undefined =>
	sentTags(session, mlsGroupId)
		.flat()
		.filter((t) => t[0] === "room-hello")
		.pop()?.[1];

/** Delivers a message from the peer on `mlsGroupId`'s listener. */
const deliverFromPeer = (mlsGroupId: string, tags: string[][], content = "", id = `evt-${Math.random()}`) =>
	groupHandlersByGroupId.get(mlsGroupId)!.onMessage?.({ id, sender: "hexPEER", content, tags, createdAt: 1 });

/**
 * Plays the peer's side of a room line's challenge: answers the latest hello the
 * socket sent into `mlsGroupId` with its own nonce, which is what opens the line.
 */
const confirmRoomLine = (session: ReturnType<typeof makeSession>, mlsGroupId: string) => {
	const nonce = latestHelloNonce(session, mlsGroupId);
	if (!nonce) throw new Error(`no room-hello was sent into ${mlsGroupId}`);
	deliverFromPeer(mlsGroupId, [["room-hello-ack", nonce]]);
};

/** Mirrors ROOM_CONFIRM_TIMEOUT_MS in mlsChatSocket.ts (not exported). */
const ROOM_CONFIRM_TIMEOUT_MS = 15_000;

/** Mirrors STALE_ROOM_WELCOME_MAX_AGE_S in mlsChatSocket.ts (not exported). */
const STALE_ROOM_WELCOME_MAX_AGE_S = 180;
const nowSec = () => Math.floor(Date.now() / 1000);
/**
 * Pinned to an EXACT second. Fake timers otherwise start at whatever fractional
 * millisecond the suite happened to run at, and the socket's age check rounds --
 * so a welcome aged exactly at the boundary would round to 180 or 181 depending
 * on the clock's sub-second remainder, making the boundary test flaky.
 */
const FIXED_NOW_MS = 1_700_000_000_000;

test("non-initiator self-promotes after the backoff and fires MLS_HANDSHAKE_TIMEOUT once if the peer never appears", async () => {
	// Without self-promotion, a non-initiator whose peer never opens their own
	// chat would wait on the inbox forever with zero feedback and, before this
	// fix, could never deliver a message to a brand-new peer at all.
	jest.useFakeTimers();
	// Earlier tests in this file leave fetchPeerKeyPackage's mock defaulted to
	// resolving a fresh key package (no "Once" suffix) -- reset it explicitly,
	// matching this file's existing convention (e.g. the "send before ready"
	// test below does the same for the same reason.
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(null);
	(createEngine as jest.Mock).mockResolvedValue(makeSession("zzz")); // non-initiator
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);

	await jest.advanceTimersByTimeAsync(0); // let setup settle
	expect(handlers.onError).not.toHaveBeenCalled();
	expect(fetchPeerKeyPackage).not.toHaveBeenCalled(); // still backing off

	// The 60s "still trying" signal is measured from when this side actually
	// starts trying (i.e. after the self-promotion backoff), not from
	// construction -- so the full wait here is backoff + timeout. Advanced in
	// KEY_PACKAGE_RETRY_MS-sized chunks (rather than one big jump) since a
	// single large advanceTimersByTimeAsync call doesn't reliably walk a
	// self-perpetuating chain of `await delay()`s inside an async loop --
	// unlike the heartbeat tests' single setInterval, which it handles fine.
	for (let i = 0; i < 25; i++) {
		await jest.advanceTimersByTimeAsync(3_000);
	}
	expect(fetchPeerKeyPackage).toHaveBeenCalled();
	expect(handlers.onError).toHaveBeenCalledWith("MLS_HANDSHAKE_TIMEOUT");
	expect(handlers.onError).toHaveBeenCalledTimes(1);

	for (let i = 0; i < 20; i++) {
		await jest.advanceTimersByTimeAsync(3_000); // one-shot: never fires again
	}
	expect(handlers.onError).toHaveBeenCalledTimes(1);

	jest.useRealTimers();
});

test("a welcome arriving during the self-promotion backoff prevents self-promotion entirely", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz"); // non-initiator
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await jest.advanceTimersByTimeAsync(0);

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "Direct message", memberPubkeys: ["zzz", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "group-1" }); // well before the 9s backoff elapses
	await jest.advanceTimersByTimeAsync(0);
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);

	await jest.advanceTimersByTimeAsync(SELF_PROMOTION_DELAY_MS + 60_000); // past backoff + what would've been the timeout
	expect(fetchPeerKeyPackage).not.toHaveBeenCalled(); // never became an active fetcher
	expect(handlers.onError).not.toHaveBeenCalled();

	jest.useRealTimers();
});

test("non-initiator self-promotes and successfully creates+welcomes once the peer's key package is available", async () => {
	jest.useFakeTimers();
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValueOnce(freshKp());
	(createEngine as jest.Mock).mockResolvedValue(makeSession("zzz")); // non-initiator
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await jest.advanceTimersByTimeAsync(0);
	expect(fetchPeerKeyPackage).not.toHaveBeenCalled();

	await jest.advanceTimersByTimeAsync(SELF_PROMOTION_DELAY_MS);
	await jest.advanceTimersByTimeAsync(0); // flush the fetch/create/welcome chain

	expect(fetchPeerKeyPackage).toHaveBeenCalled();
	expect(sendWelcome).toHaveBeenCalled();
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);

	jest.useRealTimers();
});

test("a welcome arriving after self-promotion's fetch is in-flight aborts before creating a redundant group", async () => {
	jest.useFakeTimers();
	let resolveFetch!: (v: unknown) => void;
	(fetchPeerKeyPackage as jest.Mock).mockImplementationOnce(
		() => new Promise((resolve) => { resolveFetch = resolve; }),
	);
	const session = makeSession("zzz"); // non-initiator
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await jest.advanceTimersByTimeAsync(0);

	await jest.advanceTimersByTimeAsync(SELF_PROMOTION_DELAY_MS);
	await jest.advanceTimersByTimeAsync(0); // enters the loop, calls fetchPeerKeyPackage, awaits it

	// While the fetch is still pending, the true initiator's welcome lands.
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "Direct message", memberPubkeys: ["zzz", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "group-1" });
	await jest.advanceTimersByTimeAsync(0);
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);

	// Now the stale in-flight fetch resolves with a real key package -- the
	// pre-create re-check must see this.groupId is already set and bail.
	resolveFetch(freshKp());
	await jest.advanceTimersByTimeAsync(0);

	expect(session.createGroup).not.toHaveBeenCalled();
	expect(handlers.onOpen).toHaveBeenCalledTimes(1); // no duplicate open from a second group

	jest.useRealTimers();
});

test("close() during the self-promotion backoff prevents any fetch/create afterward", async () => {
	jest.useFakeTimers();
	(createEngine as jest.Mock).mockResolvedValue(makeSession("zzz")); // non-initiator
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await jest.advanceTimersByTimeAsync(0);

	socket.close();
	await jest.advanceTimersByTimeAsync(SELF_PROMOTION_DELAY_MS + 60_000);
	expect(fetchPeerKeyPackage).not.toHaveBeenCalled();
	expect(handlers.onError).not.toHaveBeenCalled();

	jest.useRealTimers();
});

test("maps an incoming MLS message to a ChatMessage", async () => {
	const session = makeSession("zzz");
	// Group already present at setup (as if restored from a snapshot) so the
	// socket becomes ready via the existing-group check, registering a group
	// listener we can then feed a message through directly.
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "Direct message", memberPubkeys: ["zzz", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	const groupHandlers = groupHandlersByGroupId.get("group-1");
	expect(groupHandlers).toBeDefined();
	groupHandlers!.onMessage?.({ id: "evt1", sender: "hexPEER", content: "hi", tags: [], createdAt: 1700000000 });
	expect(handlers.onMessage).toHaveBeenCalledWith({
		id: "evt1",
		conversation_id: -1,
		sender_user_id: "hexPEER",
		body: "hi",
		created_at: new Date(1700000000 * 1000).toISOString(),
	});
});

test("automatically acks a peer-authored message it just surfaced", async () => {
	const session = makeSession("zzz");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["zzz", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	const groupHandlers = groupHandlersByGroupId.get("group-1");
	groupHandlers!.onMessage?.({ id: "evt1", sender: "hexPEER", content: "hi", tags: [], createdAt: 1 });
	await flush();

	expect(session.createMessage).toHaveBeenCalledWith("group-1", "", JSON.stringify([["ack-of", "evt1"]]), undefined);
	expect(sendGroupMessage).toHaveBeenCalledTimes(1);
});

test("never acks its own echoed-back message", async () => {
	const session = makeSession("zzz");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["zzz", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	const groupHandlers = groupHandlersByGroupId.get("group-1");
	// Own hex is "zzz" -- this is our own message coming back as a live echo, not a peer message.
	groupHandlers!.onMessage?.({ id: "evt-own", sender: "zzz", content: "my own message", tags: [], createdAt: 1 });
	await flush();

	expect(session.createMessage).not.toHaveBeenCalled();
	expect(sendGroupMessage).not.toHaveBeenCalled();
});

test("an ack marker never surfaces via onMessage and instead fires onAck", async () => {
	const session = makeSession("zzz");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["zzz", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	const groupHandlers = groupHandlersByGroupId.get("group-1");
	groupHandlers!.onMessage?.({
		id: "evt-ack",
		sender: "hexPEER",
		content: "",
		tags: [["ack-of", "evt-original"]],
		createdAt: 1,
	});

	expect(handlers.onMessage).not.toHaveBeenCalled();
	expect(handlers.onAck).toHaveBeenCalledWith("evt-original");
	// And it must not itself be re-acked -- an ack-of-ack loop would never terminate.
	expect(session.createMessage).not.toHaveBeenCalled();
});

test("retries an ack whose relay publish was rejected, the next time loadHistory runs", async () => {
	// The bug: sendAck's local createMessage() commits the ack event to the group's message
	// log regardless of whether sendGroupMessage ever reached a relay -- so a plain rejection
	// used to look identical to a successful ack to loadHistory's "already acked" scan, and the
	// peer's message would never get re-acked even though they never actually got the ack.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "grp-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockImplementation(async (groupId: string) =>
		groupId === "grp-1" ? [{ id: "evt1", sender: "hexPEER", content: "hi", tags: [], createdAt: 1 }] : [],
	);
	(createEngine as jest.Mock).mockResolvedValue(session);
	session.createMessage.mockResolvedValueOnce(JSON.stringify({ id: "evt-ack1" }));
	(sendGroupMessage as jest.Mock).mockResolvedValueOnce(false); // ack publish rejected by every relay
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(session.createMessage).toHaveBeenCalledWith("grp-1", "", JSON.stringify([["ack-of", "evt1"]]), undefined);
	expect(session.createMessage).toHaveBeenCalledTimes(1);

	// The peer restarts and welcomes us into a fresh group -- the rejected ack (still sitting,
	// unconfirmed, in grp-1's local log) is carried over as part of the abandoned group's history.
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "grp-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
		{ mlsGroupId: "grp-2", nostrGroupId: "ng2", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockImplementation(async (groupId: string) =>
		groupId === "grp-1"
			? [
					{ id: "evt1", sender: "hexPEER", content: "hi", tags: [], createdAt: 1 },
					{ id: "evt-ack1", sender: "aaa", content: "", tags: [["ack-of", "evt1"]], createdAt: 2 },
				]
			: [],
	);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "grp-2" });
	await flush();

	// The ack is retried into the new group instead of being treated as already delivered.
	expect(session.createMessage).toHaveBeenCalledWith("grp-2", "", JSON.stringify([["ack-of", "evt1"]]), undefined);
	expect(session.createMessage).toHaveBeenCalledTimes(2);
});

test("does not re-retry an ack once its relay publish actually succeeded", async () => {
	// Regression guard for the fix above: a genuinely-accepted ack must not start looking
	// unconfirmed and get resent on every later loadHistory pass.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "grp-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockImplementation(async (groupId: string) =>
		groupId === "grp-1" ? [{ id: "evt1", sender: "hexPEER", content: "hi", tags: [], createdAt: 1 }] : [],
	);
	(createEngine as jest.Mock).mockResolvedValue(session);
	session.createMessage.mockResolvedValueOnce(JSON.stringify({ id: "evt-ack1" }));
	// sendGroupMessage's default mock resolves true -- the ack publish succeeds.
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(session.createMessage).toHaveBeenCalledTimes(1);

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "grp-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
		{ mlsGroupId: "grp-2", nostrGroupId: "ng2", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockImplementation(async (groupId: string) =>
		groupId === "grp-1"
			? [
					{ id: "evt1", sender: "hexPEER", content: "hi", tags: [], createdAt: 1 },
					{ id: "evt-ack1", sender: "aaa", content: "", tags: [["ack-of", "evt1"]], createdAt: 2 },
				]
			: [],
	);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "grp-2" });
	await flush();

	// No second ack -- the first one already reached a relay.
	expect(session.createMessage).toHaveBeenCalledTimes(1);
});

test("resumeExisting: false (room-chat) never sends or reacts to acks", async () => {
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await flush();

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "room-group", nostrGroupId: "ng-room", name: ROOM_GROUP_NAME, memberPubkeys: ["zzz", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "room-group" });
	await flush();
	confirmRoomLine(session, "room-group");
	// The line's own challenge traffic is the only thing it has sent so far.
	const sentBefore = session.createMessage.mock.calls.length;

	const groupHandlers = groupHandlersByGroupId.get("room-group");
	groupHandlers!.onMessage?.({ id: "evt1", sender: "hexPEER", content: "hi", tags: [], createdAt: 1 });
	await flush();

	expect(handlers.onMessage).toHaveBeenCalled(); // the real message still surfaces
	expect(session.createMessage).toHaveBeenCalledTimes(sentBefore); // but no ack is ever sent
	expect(sentTags(session).flat().some((t) => t[0] === "ack-of")).toBe(false);
});

test("send before the group is ready queues, then flushes on ready", async () => {
	const session = makeSession("aaa"); // initiator ("aaa" < "hexPEER")
	(createEngine as jest.Mock).mockResolvedValue(session);
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(null); // handshake stalls -> not ready
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(handlers.onOpen).not.toHaveBeenCalled();
	expect(socket.send("queued")).toBe(true);
	expect(session.createMessage).not.toHaveBeenCalled();

	// Force readiness via the welcome path instead (as if a restored snapshot
	// or race let the peer's welcome arrive before our own initiator fetch).
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "group-1" });
	await flush();

	// 4th arg is the real send-time captured in send(), not a fixed value.
	expect(session.createMessage).toHaveBeenCalledWith("group-1", "queued", "[]", expect.any(Number));
	expect(sendGroupMessage).toHaveBeenCalled();
});

test("a message is stamped with the server's time when this device's clock is 2 h slow", async () => {
	__setServerClockOffsetForTest(2 * 60 * 60_000);
	const session = makeSession("aaa");
	(createEngine as jest.Mock).mockResolvedValue(session);
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(null);
	const socket = new MlsChatSocket("npubPEER", makeHandlers());
	await flush();
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "group-1" });
	await flush();

	socket.send("on time");
	await flush();

	const stamped = session.createMessage.mock.calls.at(-1)?.[3] as number;
	expect(Math.abs(stamped - Math.floor((Date.now() + 2 * 60 * 60_000) / 1000))).toBeLessThanOrEqual(1);
});

test("onPublished reports each send's own relay outcome, and a supplied sentAtSecs is used as-is", async () => {
	const session = makeSession("aaa");
	(createEngine as jest.Mock).mockResolvedValue(session);
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(null);
	const socket = new MlsChatSocket("npubPEER", makeHandlers());
	await flush();
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "group-1" });
	await flush();

	const accepted = jest.fn();
	socket.send("goes through", undefined, { onPublished: accepted, sentAtSecs: 1234 });
	await flush();
	expect(session.createMessage).toHaveBeenLastCalledWith("group-1", "goes through", "[]", 1234);
	expect(accepted).toHaveBeenCalledWith(true);

	(sendGroupMessage as jest.Mock).mockResolvedValueOnce(false);
	const rejected = jest.fn();
	socket.send("rejected", undefined, { onPublished: rejected });
	await flush();
	expect(rejected).toHaveBeenCalledWith(false);

	session.createMessage.mockRejectedValueOnce(new Error("boom"));
	const threw = jest.fn();
	socket.send("throws", undefined, { onPublished: threw });
	await flush();
	expect(threw).toHaveBeenCalledWith(false);
	expect([accepted, rejected, threw].every((f) => f.mock.calls.length === 1)).toBe(true);
});

test("a send still queued when the socket closes reports onPublished(false)", async () => {
	const session = makeSession("aaa");
	(createEngine as jest.Mock).mockResolvedValue(session);
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(null); // never ready
	const socket = new MlsChatSocket("npubPEER", makeHandlers());
	await flush();

	const onPublished = jest.fn();
	expect(socket.send("stuck", undefined, { onPublished })).toBe(true);
	socket.close();
	expect(onPublished).toHaveBeenCalledWith(false);
});

test("retries publishing its own key package until a relay actually accepts it, before doing anything else", async () => {
	jest.useFakeTimers();
	(createEngine as jest.Mock).mockResolvedValue(makeSession("zzz")); // non-initiator; isolates this from establishGroup
	let calls = 0;
	(publishKeyPackage as jest.Mock).mockImplementation(async () => {
		calls++;
		return calls > 3; // rejected by all relays for the first 3 attempts
	});
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);

	for (let i = 0; i < 3; i++) {
		await Promise.resolve();
		await jest.advanceTimersByTimeAsync(3000);
	}
	await Promise.resolve();

	expect(calls).toBe(4); // 3 rejections + the accepted attempt, then it stops
	expect(getSharedInbox).toHaveBeenCalled(); // only proceeds once the publish actually succeeded
	jest.useRealTimers();
});

test("initiator keeps retrying fetchPeerKeyPackage indefinitely, past the old fixed-5 limit, until it succeeds", async () => {
	jest.useFakeTimers();
	(createEngine as jest.Mock).mockResolvedValue(makeSession("aaa")); // initiator
	let calls = 0;
	(fetchPeerKeyPackage as jest.Mock).mockImplementation(async () => {
		calls++;
		return calls > 8 ? freshKp() : null; // succeeds well past the old 5-attempt cap
	});
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);

	for (let i = 0; i < 8; i++) {
		await Promise.resolve();
		await jest.advanceTimersByTimeAsync(3000);
	}
	await Promise.resolve();

	expect(calls).toBeGreaterThan(5); // proves it didn't give up at the old cap
	expect(handlers.onOpen).toHaveBeenCalledTimes(1); // and it eventually connects
	jest.useRealTimers();
});

test("initiator retries sendWelcome until a relay accepts it (result no longer ignored)", async () => {
	jest.useFakeTimers();
	(createEngine as jest.Mock).mockResolvedValue(makeSession("aaa")); // initiator
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
	let welcomeCalls = 0;
	(sendWelcome as jest.Mock).mockImplementation(async () => {
		welcomeCalls++;
		return welcomeCalls > 2; // rejected by all relays for the first 2 attempts
	});
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);

	for (let i = 0; i < 3; i++) {
		await Promise.resolve();
		await jest.advanceTimersByTimeAsync(3000);
	}
	await Promise.resolve();

	expect(welcomeCalls).toBe(3); // 2 rejections + the accepted attempt, then stops
	jest.useRealTimers();
});

test("ignores a stale key package (leftover from a prior session) and keeps retrying until a fresh one appears", async () => {
	// The live bug: mdk-core mints a fresh random `d` tag every publish (NIP-33
	// addressable), so old key packages from earlier page loads never get
	// replaced and stay fetchable forever. Joining against one whose session no
	// longer exists fails with "no matching key package in the key store" — so a
	// key package older than STALE_KEY_PACKAGE_MAX_AGE_S must be treated as not
	// found, not used.
	jest.useFakeTimers();
	(createEngine as jest.Mock).mockResolvedValue(makeSession("aaa")); // initiator
	let calls = 0;
	(fetchPeerKeyPackage as jest.Mock).mockImplementation(async () => {
		calls++;
		return calls <= 2 ? staleKp(8 * 24 * 60 * 60) : freshKp(); // too old twice, then a fresh one
	});
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);

	for (let i = 0; i < 2; i++) {
		await Promise.resolve();
		await jest.advanceTimersByTimeAsync(3000);
	}
	await Promise.resolve();

	expect(calls).toBe(3); // 2 stale (ignored) + the fresh one that succeeds
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	jest.useRealTimers();
});

test("setup retries after a thrown error (e.g. a transient relay failure) instead of dying permanently", async () => {
	jest.useFakeTimers();
	let calls = 0;
	(createEngine as jest.Mock).mockImplementation(async () => {
		calls++;
		if (calls === 1) throw new Error("connection failed");
		return makeSession("zzz");
	});
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);

	await jest.advanceTimersByTimeAsync(0); // flush microtasks (mlsEngineShared awaits the cache lookup first)
	expect(handlers.onError).toHaveBeenCalledWith("MLS_SETUP_FAILED");
	expect(getSharedInbox).not.toHaveBeenCalled();

	await jest.advanceTimersByTimeAsync(3000);
	await jest.advanceTimersByTimeAsync(0);

	expect(calls).toBe(2);
	expect(getSharedInbox).toHaveBeenCalled(); // second attempt succeeded
	jest.useRealTimers();
});

test("a relay-resolution failure after the engine already exists does NOT recreate the engine", async () => {
	// The FIX 6 bug: setup() used to retry EVERYTHING (including engine
	// creation) on any later failure, silently orphaning an already-published
	// key package's private material in the discarded engine. Each phase must
	// now retry only itself.
	jest.useFakeTimers();
	let engineCalls = 0;
	(createEngine as jest.Mock).mockImplementation(async () => {
		engineCalls++;
		return makeSession("zzz");
	});
	// resolveRelays calls fetchDmRelays twice per attempt (own + peer); queue
	// one-time rejections for both calls of the first attempt only. Falls back
	// to the default resolved value (set in the module mock above) once the
	// queue is exhausted — avoids leaking a custom implementation into later
	// tests.
	(fetchDmRelays as jest.Mock)
		.mockRejectedValueOnce(new Error("connection failed"))
		.mockRejectedValueOnce(new Error("connection failed"));
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);

	await Promise.resolve();
	await jest.advanceTimersByTimeAsync(3000);
	await Promise.resolve();
	await Promise.resolve();

	expect(engineCalls).toBe(1); // engine creation never re-ran
	expect(getSharedInbox).toHaveBeenCalled(); // and setup completed once relays resolved
	jest.useRealTimers();
});

test("close unregisters from the shared inbox and fires onClose", async () => {
	(createEngine as jest.Mock).mockResolvedValue(makeSession("zzz"));
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await flush();

	const unregisterWelcome = registerWelcomeListener.mock.results[0]?.value;
	socket.close();

	expect(handlers.onClose).toHaveBeenCalled();
	expect(unregisterWelcome).toHaveBeenCalled();
});

test("opening a second conversation reuses the shared engine and does not republish the key package", async () => {
	// AD-65 M2 phase 4: one engine + one key-package publish per logged-in user,
	// not one per conversation. Previously each MlsChatSocket created its own
	// engine and republished unconditionally -- part of why stale key-package
	// debris piled up on relays so fast.
	(createEngine as jest.Mock).mockResolvedValue(makeSession("zzz"));
	const handlers1 = makeHandlers();
	new MlsChatSocket("npubPEER", handlers1);
	await flush();

	const handlers2 = makeHandlers();
	new MlsChatSocket("npubOTHERPEER", handlers2);
	await flush();

	expect(createEngine).toHaveBeenCalledTimes(1);
	expect(publishKeyPackage).toHaveBeenCalledTimes(1);
	// Each conversation registers its own welcome listener against the (shared,
	// mocked) inbox rather than opening a second real inbox.
	expect(registerWelcomeListener).toHaveBeenCalledTimes(2);
});

test("keeps its own key package fresh via a periodic heartbeat while the socket stays open", async () => {
	// Without this heartbeat, a tab left open (but with no *new* conversation
	// opened to re-trigger the lazy staleness check) has only a key package
	// that gets progressively staler on the relays -- eventually crossing
	// STALE_KEY_PACKAGE_MAX_AGE_S (180s) in the peer's eyes, deadlocking any
	// new handshake against this identity until reload.
	jest.useFakeTimers();
	(createEngine as jest.Mock).mockResolvedValue(makeSession("zzz")); // non-initiator; isolates from establishGroup retry noise
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);

	await jest.advanceTimersByTimeAsync(0); // let setup's async steps settle (engine, relays, first publish)
	expect(publishKeyPackage).toHaveBeenCalledTimes(1);

	await jest.advanceTimersByTimeAsync(91_000); // past KEY_PACKAGE_REFRESH_MS (90s)
	expect(publishKeyPackage).toHaveBeenCalledTimes(2);

	await jest.advanceTimersByTimeAsync(91_000); // heartbeat keeps firing, not just once
	expect(publishKeyPackage).toHaveBeenCalledTimes(3);

	jest.useRealTimers();
});

test("close clears the key-package heartbeat so it doesn't keep publishing after teardown", async () => {
	jest.useFakeTimers();
	(createEngine as jest.Mock).mockResolvedValue(makeSession("zzz"));
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);

	await jest.advanceTimersByTimeAsync(0);
	expect(publishKeyPackage).toHaveBeenCalledTimes(1);

	socket.close();
	await jest.advanceTimersByTimeAsync(91_000);
	expect(publishKeyPackage).toHaveBeenCalledTimes(1); // no further calls once closed

	jest.useRealTimers();
});

test("recognizes a group with this peer already restored from a snapshot, instead of creating a redundant one", async () => {
	// AD-65 M2 live-retest bug: after a reload, a restored engine may already
	// have a group with this peer, but MlsChatSocket always starts with
	// groupId=null. Without checking getGroups() first, establishGroup would
	// fetch-and-create a brand new group instead of recognizing the existing
	// one -- and onOpen would never fire even though messages are already
	// decrypting fine via the inbox's own refresh().
	const session = makeSession("aaa"); // would be the initiator if it ever ran establishGroup
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "restored-group-1", nostrGroupId: "ng1", name: "Direct message", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	expect(fetchPeerKeyPackage).not.toHaveBeenCalled();
	expect(session.createGroup).not.toHaveBeenCalled();
	// Recorded so the next reload resumes THIS group rather than re-deciding -- see below.
	expect(putCachedActiveGroupId).toHaveBeenCalledWith("npubOWN", "hexPEER", "restored-group-1");
});

describe("resuming a conversation does not wait on our key-package publish", () => {
	// Resuming needs only local state; our key package is for peers starting a NEW group
	// with us. Awaiting its publish first held every reloaded chat at "connecting" for as
	// long as the slowest relay took to answer.
	const hangPublish = () => (publishKeyPackage as jest.Mock).mockImplementation(() => new Promise<boolean>(() => {}));
	afterEach(() => (publishKeyPackage as jest.Mock).mockImplementation(async () => true));

	test("a restored conversation opens and replays its history while the publish is still pending", async () => {
		hangPublish();
		const session = makeSession("aaa");
		session.getGroups.mockResolvedValue([
			{ mlsGroupId: "restored-group-1", nostrGroupId: "ng1", name: "Direct message", memberPubkeys: ["aaa", "hexPEER"] },
		]);
		session.getMessages.mockResolvedValue([
			{ id: "evt1", sender: "hexPEER", content: "before reload", tags: [], createdAt: 1700000000 },
		]);
		(createEngine as jest.Mock).mockResolvedValue(session);
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await flush();

		expect(publishKeyPackage).toHaveBeenCalled();
		expect(handlers.onOpen).toHaveBeenCalledTimes(1);
		expect(handlers.onHistory).toHaveBeenCalledWith([expect.objectContaining({ id: "evt1", body: "before reload" })]);
		expect(fetchPeerKeyPackage).not.toHaveBeenCalled();
		expect(session.createGroup).not.toHaveBeenCalled();
	});

	test("with nothing to resume, the handshake still waits for the publish", async () => {
		hangPublish();
		const session = makeSession("aaa"); // initiator, would fetch immediately
		(createEngine as jest.Mock).mockResolvedValue(session);
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await flush();

		expect(fetchPeerKeyPackage).not.toHaveBeenCalled();
		expect(session.createGroup).not.toHaveBeenCalled();
		expect(handlers.onOpen).not.toHaveBeenCalled();
	});

	test("a welcome that arrives while the publish is pending is still accepted", async () => {
		hangPublish();
		const session = makeSession("zzz");
		(createEngine as jest.Mock).mockResolvedValue(session);
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await flush();

		session.getGroups.mockResolvedValue([
			{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "Direct message", memberPubkeys: ["zzz", "hexPEER"] },
		]);
		welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "group-1" });
		await flush();

		expect(handlers.onOpen).toHaveBeenCalledTimes(1);
		expect(registerGroupListener).toHaveBeenCalledWith("group-1", expect.any(Object));
	});
});

test("resumes the group recorded as active when several groups share this peer's exact membership", async () => {
	// The silent split-brain bug: every time a peer logs back in with wiped state they create a
	// new group and abandon the old one, and the abandoned one stays in our engine forever with
	// the identical two members. getGroups() can't be used to tell them apart -- its order comes
	// from an LRU cache that a snapshot round-trip rebuilds out of a HashMap, so after a reload
	// it's arbitrary -- and picking an abandoned one yields a chat that reports itself open while
	// incoming messages route to no listener and outgoing ones go where the peer isn't reading.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "abandoned-group", nostrGroupId: "ng-old", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
		{ mlsGroupId: "live-group", nostrGroupId: "ng-live", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	// The abandoned one deliberately holds the newer traffic, so a "most recent activity" guess
	// would get this wrong -- only the recorded pointer gets it right.
	session.getMessages.mockImplementation(async (groupId: string) =>
		groupId === "abandoned-group"
			? [{ id: "evt-old", sender: "aaa", content: "older group, newer message", tags: [], createdAt: 2000 }]
			: [],
	);
	(getCachedActiveGroupId as jest.Mock).mockResolvedValue("live-group");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(getCachedActiveGroupId).toHaveBeenCalledWith("npubOWN", "hexPEER");
	expect(registerGroupListener).toHaveBeenCalledWith("live-group", expect.any(Object));
	expect(registerGroupListener).not.toHaveBeenCalledWith("abandoned-group", expect.any(Object));
});

test("falls back to the most recently active group when no active-group pointer was recorded", async () => {
	// Conversations that predate the pointer have none, so the tie still has to be broken
	// somehow -- by real activity rather than getGroups()' arbitrary order.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "stale-group", nostrGroupId: "ng-stale", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
		{ mlsGroupId: "recent-group", nostrGroupId: "ng-recent", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockImplementation(async (groupId: string) =>
		groupId === "stale-group"
			? [{ id: "evt-a", sender: "hexPEER", content: "long ago", tags: [], createdAt: 1000 }]
			: [{ id: "evt-b", sender: "hexPEER", content: "just now", tags: [], createdAt: 9000 }],
	);
	(getCachedActiveGroupId as jest.Mock).mockResolvedValue(null);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(registerGroupListener).toHaveBeenCalledWith("recent-group", expect.any(Object));
	expect(registerGroupListener).not.toHaveBeenCalledWith("stale-group", expect.any(Object));
});

test("ignores an active-group pointer naming a group this engine no longer has", async () => {
	// A pointer can outlive what it describes (e.g. the snapshot it was written against was
	// lost or replaced). Trusting it blindly would resume a group that doesn't exist.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-a", nostrGroupId: "ng-a", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
		{ mlsGroupId: "group-b", nostrGroupId: "ng-b", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockImplementation(async (groupId: string) =>
		groupId === "group-b"
			? [{ id: "evt-b", sender: "hexPEER", content: "hi", tags: [], createdAt: 9000 }]
			: [],
	);
	(getCachedActiveGroupId as jest.Mock).mockResolvedValue("group-that-vanished");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	expect(registerGroupListener).toHaveBeenCalledWith("group-b", expect.any(Object)); // activity fallback
});

test("replays message history via onHistory when a restored group is recognized (reload bug)", async () => {
	// The actual reported bug: after a reload, the chat reconnected and could
	// send/receive NEW messages fine, but showed an EMPTY message list -- the
	// engine's own persisted message history was never replayed to the UI.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "restored-group-1", nostrGroupId: "ng1", name: "Direct message", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockResolvedValue([
		{ id: "evt1", sender: "hexPEER", content: "before reload", tags: [], createdAt: 1700000000 },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(session.getMessages).toHaveBeenCalledWith("restored-group-1");
	expect(handlers.onHistory).toHaveBeenCalledWith([
		{
			id: "evt1",
			conversation_id: -1,
			sender_user_id: "hexPEER",
			body: "before reload",
			created_at: new Date(1700000000 * 1000).toISOString(),
		},
	]);
});

test("loadHistory retroactively acks a replayed peer message we never got the chance to ack live", async () => {
	// Closes the "recipient's socket wasn't running yet when the message first arrived" gap:
	// MLS state persists across a reload, so a fresh markReady replaying history is the only
	// chance to ack a message that was never live-received by an open socket.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "restored-group-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockResolvedValue([
		{ id: "evt1", sender: "hexPEER", content: "before reload", tags: [], createdAt: 1 },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(session.createMessage).toHaveBeenCalledWith("restored-group-1", "", JSON.stringify([["ack-of", "evt1"]]), undefined);
});

test("loadHistory does not re-ack a replayed peer message that was already acked", async () => {
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "restored-group-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockResolvedValue([
		{ id: "evt1", sender: "hexPEER", content: "before reload", tags: [], createdAt: 1 },
		{ id: "evt1-ack", sender: "aaa", content: "", tags: [["ack-of", "evt1"]], createdAt: 2 },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(session.createMessage).not.toHaveBeenCalled();
	// And the ack marker itself is never surfaced as a chat entry.
	expect(handlers.onHistory).toHaveBeenCalledWith([
		{
			id: "evt1",
			conversation_id: -1,
			sender_user_id: "hexPEER",
			body: "before reload",
			created_at: new Date(1 * 1000).toISOString(),
		},
	]);
});

test("batches every unacked peer message from one loadHistory pass into a single ack event (P9)", async () => {
	// The bug: loadHistory used to call sendAck once per unacked message, each one a separate
	// createMessage call -- and, per mlsEngineShared.ts's withPersistence wrapper, each
	// createMessage triggers a full MLS engine-state export + IndexedDB persist. A thread with
	// a long unacked backlog fired that many concurrent, unthrottled engine mutations at once.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "restored-group-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockResolvedValue([
		{ id: "evt1", sender: "hexPEER", content: "one", tags: [], createdAt: 1 },
		{ id: "evt2", sender: "hexPEER", content: "two", tags: [], createdAt: 2 },
		{ id: "evt3", sender: "hexPEER", content: "three", tags: [], createdAt: 3 },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	expect(session.createMessage).toHaveBeenCalledTimes(1);
	expect(session.createMessage).toHaveBeenCalledWith(
		"restored-group-1",
		"",
		JSON.stringify([
			["ack-of", "evt1"],
			["ack-of", "evt2"],
			["ack-of", "evt3"],
		]),
		undefined,
	);
	expect(sendGroupMessage).toHaveBeenCalledTimes(1);
});

test("credits every ack-of target in a single incoming ack event, not just the first (P9)", async () => {
	// Reading-side symmetry for the batching above: once a peer's own client also batches its
	// acks into one event, crediting only the first tag would leave every other message in
	// that batch looking permanently undelivered.
	const session = makeSession("zzz");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: "x", memberPubkeys: ["zzz", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	const groupHandlers = groupHandlersByGroupId.get("group-1");
	groupHandlers!.onMessage?.({
		id: "evt-ack-batch",
		sender: "hexPEER",
		content: "",
		tags: [
			["ack-of", "evt-a"],
			["ack-of", "evt-b"],
			["ack-of", "evt-c"],
		],
		createdAt: 1,
	});

	expect(handlers.onMessage).not.toHaveBeenCalled();
	expect(handlers.onAck).toHaveBeenCalledWith("evt-a");
	expect(handlers.onAck).toHaveBeenCalledWith("evt-b");
	expect(handlers.onAck).toHaveBeenCalledWith("evt-c");
	expect(handlers.onAck).toHaveBeenCalledTimes(3);
});

test("resumeExisting: false (room-chat lines) ignores a prior group with this peer and starts a genuinely fresh one", async () => {
	// The actual bug this covers: a room-chat line reused whatever conversation
	// this pair last had (e.g. from an earlier, unrelated session), showing the
	// rejoining client their old history instead of starting empty.
	const session = makeSession("aaa"); // initiator ("aaa" < "hexPEER")
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "old-room-group", nostrGroupId: "ng-old", name: ROOM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
	]);
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await flush();

	expect(session.createGroup).toHaveBeenCalled(); // a brand new group was created, not skipped
	expect(session.getMessages).not.toHaveBeenCalled(); // no history replay at all
	expect(handlers.onHistory).not.toHaveBeenCalled();
	// And no active-group pointer either: a room line deliberately starts fresh every join, so
	// a pointer could only ever name a group it will never resume -- and would fight the 1:1 DM
	// line's own pointer for this same peer.
	expect(putCachedActiveGroupId).not.toHaveBeenCalled();
});

test("resumeExisting: false non-initiator still accepts a genuinely new welcome (doesn't just refuse everything)", async () => {
	const session = makeSession("zzz"); // non-initiator
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await flush();

	expect(handlers.onOpen).not.toHaveBeenCalled(); // nothing to resume, correctly waiting

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "new-room-group", nostrGroupId: "ng-new", name: ROOM_GROUP_NAME, memberPubkeys: ["zzz", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "new-room-group" });
	await flush();
	confirmRoomLine(session, "new-room-group");

	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	expect(handlers.onHistory).not.toHaveBeenCalled(); // still no history replay for a room line
});

test("welcome matching checks the SPECIFIC incoming group id, not just any group with matching membership", async () => {
	// The ambiguity bug: if an old, unrelated group already exists with the
	// exact same two members (exactly what happens once room lines start
	// fresh on every join), a membership-only search could match the OLD
	// group instead of validating the NEW one actually named in the event.
	const session = makeSession("zzz"); // non-initiator
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await flush();

	// Two groups exist with identical membership — an old abandoned one and
	// the genuinely new one this welcome is actually for.
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "old-abandoned-group", nostrGroupId: "ng-old", name: ROOM_GROUP_NAME, memberPubkeys: ["zzz", "hexPEER"] },
		{ mlsGroupId: "genuinely-new-group", nostrGroupId: "ng-new", name: ROOM_GROUP_NAME, memberPubkeys: ["zzz", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "genuinely-new-group" });
	await flush();
	confirmRoomLine(session, "genuinely-new-group");

	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	// If the old ambiguity bug were present, loadHistory (or a wrong groupId
	// entirely) would be pulled from the wrong group — here confirm the
	// socket is actually resolved against the exact new id, not silently
	// mismatched or rejected.
	expect(registerGroupListener).toHaveBeenCalledWith("genuinely-new-group", expect.any(Object));
});

test("does not resend a confirmed message once the peer has acked it", async () => {
	// The abandoned-group flood bug: resends used to blindly re-publish the ENTIRE group's
	// history whenever a peer reconnected fresh (e.g. after a normal logout wiped their own
	// cache) -- flooding them with everything already delivered. A matching ack from the peer is
	// real proof they received and decrypted it, so it must not be redelivered.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "old-group", nostrGroupId: "ng-old", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await flush();
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);

	session.createMessage.mockResolvedValueOnce(JSON.stringify({ id: "evt-delivered" }));
	socket.send("already delivered");
	await flush();
	expect(sendGroupMessage).toHaveBeenCalledTimes(1); // confirmed accept (default mock resolves true)

	// The abandoned group's cache still has this message, followed by the peer's ack for it --
	// real proof they received and decrypted it, not just a relay accept.
	session.getMessages.mockResolvedValue([
		{ id: "evt-ack", sender: "hexPEER", content: "", tags: [["ack-of", "evt-delivered"]], createdAt: 1000 },
		{ id: "evt-delivered", sender: "aaa", content: "already delivered", tags: [], createdAt: 1 },
	]);

	// Peer reconnects fresh -- a welcome for a different group id supersedes the old one.
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "new-group", nostrGroupId: "ng-new", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "new-group" });
	await flush();

	expect(session.getMessages).toHaveBeenCalledWith("old-group"); // the recovery pass did look
	expect(sendGroupMessage).toHaveBeenCalledTimes(1); // but nothing new was published
});

test("does not flood-resend an established conversation's trailing messages once the peer has acked them", async () => {
	// The exact regression this covers: an already-working, back-and-forth lawyer<->client
	// conversation, where the client actually received (and acked) the lawyer's last few
	// messages before logging out -- a real ack is proof of delivery regardless of whether the
	// client ever typed a reply back. The client's own logout wipes THEIR local state and forces
	// them onto a fresh group on relogin, abandoning this perfectly-functional one, but every
	// acked message here really was delivered and must not be redelivered.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "old-group", nostrGroupId: "ng-old", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await flush();

	// A real exchange: peer opens, we reply, peer asks a question, then we send several
	// follow-ups -- all confirmed by a relay AND, per the fixture below, all acked live by the
	// peer before they logged out.
	session.createMessage
		.mockResolvedValueOnce(JSON.stringify({ id: "evt-reply" }))
		.mockResolvedValueOnce(JSON.stringify({ id: "evt-a" }))
		.mockResolvedValueOnce(JSON.stringify({ id: "evt-b" }))
		.mockResolvedValueOnce(JSON.stringify({ id: "evt-c" }));
	socket.send("hello, how can I help");
	socket.send("here's advice on X");
	socket.send("also consider Y");
	socket.send("let me know if you have more questions");
	await flush();
	expect(sendGroupMessage).toHaveBeenCalledTimes(4); // every one got a confirmed relay accept

	session.getMessages.mockResolvedValue([
		{ id: "evt-c", sender: "aaa", content: "let me know if you have more questions", tags: [], createdAt: 40 },
		{ id: "evt-b", sender: "aaa", content: "also consider Y", tags: [], createdAt: 30 },
		{ id: "evt-a", sender: "aaa", content: "here's advice on X", tags: [], createdAt: 20 },
		{ id: "evt-reply", sender: "aaa", content: "hello, how can I help", tags: [], createdAt: 10 },
		{ id: "evt-open", sender: "hexPEER", content: "I need help with X", tags: [], createdAt: 5 },
		// Our own ack for the client's opening message (as if sent live when it first arrived),
		// and the client's own acks for every one of our replies -- a fully-acknowledged, genuinely
		// functional conversation.
		{ id: "evt-open-ack", sender: "aaa", content: "", tags: [["ack-of", "evt-open"]], createdAt: 6 },
		{ id: "evt-ack-reply", sender: "hexPEER", content: "", tags: [["ack-of", "evt-reply"]], createdAt: 11 },
		{ id: "evt-ack-a", sender: "hexPEER", content: "", tags: [["ack-of", "evt-a"]], createdAt: 21 },
		{ id: "evt-ack-b", sender: "hexPEER", content: "", tags: [["ack-of", "evt-b"]], createdAt: 31 },
		{ id: "evt-ack-c", sender: "hexPEER", content: "", tags: [["ack-of", "evt-c"]], createdAt: 41 },
	]);

	// Client relogins with wiped state and welcomes us into a brand new group.
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "new-group", nostrGroupId: "ng-new", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "new-group" });
	await flush();

	expect(session.getMessages).toHaveBeenCalledWith("old-group"); // the recovery pass did look
	expect(sendGroupMessage).toHaveBeenCalledTimes(4); // nothing new was published -- no flood
});

test("resends only the specific trailing message the peer never acked, not the whole conversation", async () => {
	// The precision improvement over the old peer-ever-posted-anything heuristic: a peer who
	// acked most messages then went offline right before one more arrived is now correctly
	// identified as having exactly THAT message undelivered, not every message in the group --
	// the old group-wide heuristic would have trusted ALL of them the moment it saw ANY peer
	// activity, silently losing this one.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "old-group", nostrGroupId: "ng-old", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await flush();

	session.createMessage
		.mockResolvedValueOnce(JSON.stringify({ id: "evt-a" }))
		.mockResolvedValueOnce(JSON.stringify({ id: "evt-b" }));
	socket.send("acked one");
	socket.send("never acked");
	await flush();
	expect(sendGroupMessage).toHaveBeenCalledTimes(2);

	session.getMessages.mockResolvedValue([
		{ id: "evt-b", sender: "aaa", content: "never acked", tags: [], createdAt: 20 },
		{ id: "evt-a", sender: "aaa", content: "acked one", tags: [], createdAt: 10 },
		{ id: "evt-ack-a", sender: "hexPEER", content: "", tags: [["ack-of", "evt-a"]], createdAt: 11 },
	]);

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "new-group", nostrGroupId: "ng-new", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.createMessage.mockResolvedValue(JSON.stringify({ id: "evt-resend" }));
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "new-group" });
	await flush();
	await flush(); // resend loop's RESEND_THROTTLE_MS setTimeout

	const resendCalls = session.createMessage.mock.calls.filter(([groupId]) => groupId === "new-group");
	expect(resendCalls).toHaveLength(1);
	expect(resendCalls[0][1]).toBe("never acked");
});

test("resends a relay-confirmed message when the peer never acknowledged the abandoned group at all", async () => {
	// The reported bug: after both sides log out, the sender can relogin and build a group
	// against the peer's pre-logout key package -- whose private keys the peer's own logout
	// wiped, so the peer can NEVER join it. Every message published there collects a relay
	// accept and reaches nobody. Relay acceptance was the only delivery signal the resend
	// logic consulted, so the peer's first message back re-established a fresh group and this
	// one was silently skipped forever: "the recipient can't see the message sent while they
	// were offline, but everything after it works."
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "doomed-group", nostrGroupId: "ng-doomed", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await flush();

	session.createMessage.mockResolvedValueOnce(JSON.stringify({ id: "evt-stranded" }));
	socket.send("sent while you were offline");
	await flush();
	expect(sendGroupMessage).toHaveBeenCalledTimes(1); // relay accepted it (default mock: true)

	// The group holds only our own side of the "conversation" -- the peer never joined, so
	// nothing here was ever delivered, relay accept or not.
	session.getMessages.mockResolvedValue([
		{ id: "evt-stranded", sender: "aaa", content: "sent while you were offline", tags: [], createdAt: 1 },
	]);

	// The peer logs back in, finds no group of their own, and welcomes us into a fresh one.
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "live-group", nostrGroupId: "ng-live", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "live-group" });
	await flush();
	await flush(); // the resend loop still needs a tick past RESEND_THROTTLE_MS's setTimeout

	// Redelivered into the group the peer can actually read, keeping its original send time
	// and pointing at the original event id so neither side renders it twice.
	expect(session.createMessage).toHaveBeenCalledWith(
		"live-group",
		"sent while you were offline",
		JSON.stringify([["resent-of", "evt-stranded"]]),
		1,
	);
});

// A file sent while the other person was logged out. Their logout erased the old room's keys,
// so the file is downloaded again, unlocked with the old room (this device still has it),
// locked for the new room, uploaded and sent with the message.
const OLD_FILE_TAG = [
	"imeta",
	"url https://blossom.test/media/oldsha",
	"m application/pdf",
	"filename contract.pdf",
	"x plainsha",
];
const NEW_FILE_TAG = [
	"imeta",
	"url https://blossom.test/media/newsha",
	"m application/pdf",
	"filename contract.pdf",
	"x plainsha",
];

type StoredMessage = { id: string; sender: string; content: string; tags: string[][]; createdAt: number };
const TEXT_AND_FILE: StoredMessage[] = [
	{ id: "evt-text", sender: "aaa", content: "plain message", tags: [], createdAt: 1 },
	{ id: "evt-attach", sender: "aaa", content: "check this file out", tags: [OLD_FILE_TAG], createdAt: 2 },
];

/** A socket whose old room holds undelivered messages of ours, then moves to a new room. */
async function moveToNewRoomWithAFileStuckInTheOldOne(stuck: StoredMessage[] = TEXT_AND_FILE) {
	const session = Object.assign(makeSession("aaa"), {
		decryptAttachment: jest.fn(async () => new Uint8Array([1, 2, 3])),
		encryptAttachment: jest.fn(async () => ({
			ciphertext: new Uint8Array([9, 9]),
			ciphertextSha256: () => "newsha",
			metaJson: () => "{}",
		})),
		imetaTag: jest.fn(async () => JSON.stringify(NEW_FILE_TAG)),
	});
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "doomed-group", nostrGroupId: "ng-doomed", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockResolvedValue(stuck);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "live-group", nostrGroupId: "ng-live", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "live-group" });
	await flush();
	// The file message is second, after the real 400 ms gap re-sends are spaced by.
	await new Promise((r) => setTimeout(r, 450));
	for (let i = 0; i < 3; i++) await flush();
	return { session, handlers };
}

test("a file stuck in the old room is re-locked for the new room and sent again", async () => {
	const { session } = await moveToNewRoomWithAFileStuckInTheOldOne();

	expect(fetchEncryptedBlob).toHaveBeenCalledWith("https://blossom.test/media/oldsha", expect.any(String), "oldsha", expect.objectContaining({ kind: "nsec", pubkeyHex: "ownhex" }));
	expect(session.decryptAttachment).toHaveBeenCalledWith("doomed-group", JSON.stringify(OLD_FILE_TAG), new Uint8Array([7]));
	expect(session.encryptAttachment).toHaveBeenCalledWith("live-group", new Uint8Array([1, 2, 3]), "application/pdf", "contract.pdf", expect.any(Number));
	expect(uploadAttachmentBlob).toHaveBeenCalledWith(new Uint8Array([9, 9]), "newsha", expect.objectContaining({ kind: "nsec", pubkeyHex: "ownhex" }), "hexPEER");
	expect(session.createMessage).toHaveBeenCalledWith(
		"live-group",
		"check this file out",
		JSON.stringify([NEW_FILE_TAG, ["resent-of", "evt-attach"]]),
		2,
	);
	expect(session.createMessage).toHaveBeenCalledWith("live-group", "plain message", JSON.stringify([["resent-of", "evt-text"]]), 1);
	expect(showAlert).not.toHaveBeenCalled();
});

test("a file that can't be fetched again isn't sent half-empty, and the sender is told", async () => {
	(fetchEncryptedBlob as jest.Mock).mockRejectedValueOnce(new Error("withdrawn"));
	const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
	const { session } = await moveToNewRoomWithAFileStuckInTheOldOne();

	expect(session.createMessage).not.toHaveBeenCalledWith("live-group", "check this file out", expect.anything(), expect.anything());
	expect(session.createMessage).toHaveBeenCalledWith("live-group", "plain message", JSON.stringify([["resent-of", "evt-text"]]), 1);
	expect(showAlert).toHaveBeenCalledWith(
		"A file you sent couldn't be delivered after the other person signed back in. Please send it again.",
		"warning",
	);
	warnSpy.mockRestore();
});

test("a file sent without a caption is sent again too", async () => {
	const { session } = await moveToNewRoomWithAFileStuckInTheOldOne([
		{ id: "evt-photo", sender: "aaa", content: "", tags: [OLD_FILE_TAG], createdAt: 3 },
	]);
	expect(session.createMessage).toHaveBeenCalledWith(
		"live-group",
		"",
		JSON.stringify([NEW_FILE_TAG, ["resent-of", "evt-photo"]]),
		3,
	);
});

test("the socket says when it has finished sending again, so a background catch-up can close", async () => {
	const { handlers } = await moveToNewRoomWithAFileStuckInTheOldOne();
	expect(handlers.onRecovered).toHaveBeenCalled();
});

test("a redelivered message reports the original event's id, so it dedups instead of duplicating", async () => {
	// Identity is what keeps the resend above from showing the SENDER their own message twice:
	// the redelivery is necessarily a new Nostr event with a new id, while the sender's UI and
	// chatCache still hold the original under its old id, and every dedup downstream is
	// id-keyed. Carried in the message's tags (not in memory) so it survives a reload.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "live-group", nostrGroupId: "ng-live", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await flush();

	groupHandlersByGroupId.get("live-group")?.onMessage?.({
		id: "evt-the-redelivery",
		sender: "aaa",
		content: "sent while you were offline",
		tags: [["resent-of", "evt-stranded"]],
		createdAt: 1,
	});

	expect(handlers.onMessage).toHaveBeenCalledWith(
		expect.objectContaining({ id: "evt-stranded", body: "sent while you were offline" }),
	);
});

test("resends a message whose publish was rejected by all relays when its group is later abandoned", async () => {
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "old-group", nostrGroupId: "ng-old", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await flush();

	session.createMessage.mockResolvedValueOnce(JSON.stringify({ id: "evt-lost" }));
	(sendGroupMessage as jest.Mock).mockResolvedValueOnce(false); // rejected by every relay
	socket.send("never got out");
	await flush();
	expect(handlers.onError).toHaveBeenCalledWith("PUBLISH_FAILED");

	session.getMessages.mockResolvedValue([
		{ id: "evt-lost", sender: "aaa", content: "never got out", tags: [], createdAt: 1 },
	]);

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "new-group", nostrGroupId: "ng-new", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "new-group" });
	await flush();
	await flush(); // the resend loop still needs a tick past RESEND_THROTTLE_MS's setTimeout

	// The resend carries the message's ORIGINAL createdAt (1, from the fixture above), not the
	// resend time.
	expect(session.createMessage).toHaveBeenCalledWith(
		"new-group",
		"never got out",
		JSON.stringify([["resent-of", "evt-lost"]]),
		1,
	);
});

test("loadHistory's carryover excludes an unconfirmed own message that the resend pass already handles", async () => {
	// The duplicate-message bug: loadHistory used to carry over an abandoned group's messages
	// unfiltered, so an own message that never actually reached a relay would show up BOTH as
	// this untracked history copy AND as the resend pass's real, successfully-resent
	// one. Only the peer's own message (never subject to unconfirmed-tracking) should carry over.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "old-group", nostrGroupId: "ng-old", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	session.getMessages.mockImplementation(async (groupId: string) =>
		groupId === "old-group"
			? [
					{ id: "evt-lost", sender: "aaa", content: "never got out", tags: [], createdAt: 1 },
					{ id: "evt-peer", sender: "hexPEER", content: "hi from peer", tags: [], createdAt: 2 },
				]
			: [],
	);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await flush();

	session.createMessage.mockResolvedValueOnce(JSON.stringify({ id: "evt-lost" }));
	(sendGroupMessage as jest.Mock).mockResolvedValueOnce(false); // rejected by every relay
	socket.send("never got out");
	await flush();

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "new-group", nostrGroupId: "ng-new", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "new-group" });
	await flush();
	await flush(); // the resend loop still needs a tick past RESEND_THROTTLE_MS's setTimeout

	// The resend still happens (unaffected by this fix), carrying its original createdAt (1)...
	expect(session.createMessage).toHaveBeenCalledWith(
		"new-group",
		"never got out",
		JSON.stringify([["resent-of", "evt-lost"]]),
		1,
	);
	// ...but the history carryover only surfaces the peer's message, not a second, untracked
	// copy of the same one already being resent.
	expect(handlers.onHistory).toHaveBeenLastCalledWith([
		{
			id: "evt-peer",
			conversation_id: -1,
			sender_user_id: "hexPEER",
			body: "hi from peer",
			created_at: new Date(2 * 1000).toISOString(),
		},
	]);
});

test("loadHistory excludes an unconfirmed own message even when it's already sitting in the CURRENT group (resend race)", async () => {
	// The permanent-duplicate bug: a resend commits its message into the
	// NEW group's local store the instant createMessage runs, well before any relay
	// confirmation. loadHistory and the resends used to fire concurrently and unawaited
	// from the same markReady call -- if loadHistory's own read of the CURRENT group lands in
	// that window, it used to surface the resend as an untracked, unconfirmed "history" entry.
	// useChat.ts's dedup then sees that id already present when the real echo later arrives and
	// never reconciles the still-"failed" optimistic bubble -- one permanently-stuck failed
	// bubble, plus a separate untracked "successful" one.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "old-group", nostrGroupId: "ng-old", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await flush();

	session.createMessage.mockResolvedValueOnce(JSON.stringify({ id: "evt-race" }));
	(sendGroupMessage as jest.Mock).mockResolvedValueOnce(false); // rejected -- still unconfirmed
	socket.send("still in flight");
	await flush();

	// Simulate the race: by the time loadHistory reads the NEW group, the not-yet-confirmed
	// resend is already sitting there locally, same as the old group's own record of it.
	session.getMessages.mockImplementation(async (groupId: string) =>
		groupId === "old-group" || groupId === "new-group"
			? [{ id: "evt-race", sender: "aaa", content: "still in flight", tags: [], createdAt: 1 }]
			: [],
	);

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "new-group", nostrGroupId: "ng-new", name: "x", memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "new-group" });
	await flush();
	await flush();

	// It's still correctly resent, carrying its original createdAt (1)...
	expect(session.createMessage).toHaveBeenCalledWith(
		"new-group",
		"still in flight",
		JSON.stringify([["resent-of", "evt-race"]]),
		1,
	);
	// ...but loadHistory never surfaced it from either bucket while unconfirmed.
	expect(handlers.onHistory).toHaveBeenLastCalledWith([]);
});

test("resends multiple unconfirmed messages in their original order, not getMessages' own (newest-first) order", async () => {
	// The reversed-order bug: the real engine's getMessages returns newest-first, but
	// the recovery pass used to republish in that same order -- landing the resent
	// copies in reverse of how the user actually sent them.
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "old-group", nostrGroupId: "ng-old", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers);
	await flush();

	(sendGroupMessage as jest.Mock).mockResolvedValue(false); // every original send fails
	session.createMessage
		.mockResolvedValueOnce(JSON.stringify({ id: "evt-1" }))
		.mockResolvedValueOnce(JSON.stringify({ id: "evt-2" }))
		.mockResolvedValueOnce(JSON.stringify({ id: "evt-3" }));
	socket.send("first");
	socket.send("second");
	socket.send("third");
	await flush();

	// Newest-first, as the real engine returns them -- the reverse of send order.
	session.getMessages.mockResolvedValue([
		{ id: "evt-3", sender: "aaa", content: "third", tags: [], createdAt: 3 },
		{ id: "evt-2", sender: "aaa", content: "second", tags: [], createdAt: 2 },
		{ id: "evt-1", sender: "aaa", content: "first", tags: [], createdAt: 1 },
	]);
	session.createMessage.mockResolvedValue(JSON.stringify({ id: "evt-resend" }));
	(sendGroupMessage as jest.Mock).mockResolvedValue(true); // resends succeed

	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "new-group", nostrGroupId: "ng-new", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
	]);
	welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "new-group" });
	// Real timers: the resend loop awaits RESEND_THROTTLE_MS (400ms) between each of 3 sends.
	await new Promise((r) => setTimeout(r, 1_400));

	const resendCalls = session.createMessage.mock.calls.filter(([groupId]) => groupId === "new-group");
	expect(resendCalls.map(([, text]) => text)).toEqual(["first", "second", "third"]);
}, 10_000);

// --- Glare: both sides create a group at once ---------------------------------
//
// The deterministic-initiator rule only shrinks this race, it can't close it.
// Switching to every incoming welcome made both sides TRADE places: each ended
// up listening to the group the other had just left, so both reported a healthy
// encrypted line and neither received anything. Observed live, with one pair
// holding groups 72103d8f and 4a862f0f simultaneously.
//
// These two tests are the convergence proof: each side has built its own group
// and neither is confirmed yet. For the same pair of ids, the side holding
// "aaa-group" keeps it and the side holding "bbb-group" adopts it, so both
// independently land on "aaa-group" instead of swapping.

/** A room line that has just built (and invited the peer into) its own group. */
const openCreatedRoomLine = async (createdGroupId: string) => {
	const session = makeSession("aaa"); // initiator ("aaa" < "hexPEER")
	session.createGroup.mockResolvedValue({ mlsGroupId: createdGroupId, welcomeRumors: ["welcome-json"] });
	(createEngine as jest.Mock).mockResolvedValue(session);
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
	const handlers = makeHandlers();
	const socket = new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	expect(registerGroupListener).toHaveBeenCalledWith(createdGroupId, expect.any(Object));
	return { session, handlers, socket };
};

test("glare: our own unconfirmed group beats a competing welcome with a LARGER id", async () => {
	jest.useFakeTimers();
	const { session } = await openCreatedRoomLine("aaa-group");

	// The peer created their own group at the same moment and invites us in.
	await deliverRoomWelcome(session, "bbb-group", "aaa");

	expect(registerGroupListener).not.toHaveBeenCalledWith("bbb-group", expect.any(Object));
	jest.useRealTimers();
});

test("glare: a competing welcome with a SMALLER id beats our own unconfirmed group", async () => {
	jest.useFakeTimers();
	const { session, handlers } = await openCreatedRoomLine("bbb-group");

	await deliverRoomWelcome(session, "aaa-group", "aaa");

	// Both sides of the pair now sit on "aaa-group" — they converge, not swap.
	expect(registerGroupListener).toHaveBeenCalledWith("aaa-group", expect.any(Object));
	confirmRoomLine(session, "aaa-group");
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	jest.useRealTimers();
});

// --- Room lines prove the peer is in the same group ---------------------------
//
// A room line used to report itself open the moment it held a group. Every new
// page replays the invites the relays still hold for it, so a line could join a
// group from a page that no longer exists and sit there "open" talking to nobody:
// live, CD was in 52df9b33 and 9044a8ad while hotdog and Saul were in 79837534
// and a90ef487. Now a room line opens only once the peer answers a fresh
// challenge in that group, which a dead group can never do.

/** Advances fake time in 3s chunks, so each timer's async follow-up settles in order. */
const advance = async (ms: number) => {
	for (let left = ms; left > 0; left -= 3_000) {
		await jest.advanceTimersByTimeAsync(Math.min(3_000, left));
	}
};

const helloCount = (session: ReturnType<typeof makeSession>, mlsGroupId: string) =>
	sentTags(session, mlsGroupId)
		.flat()
		.filter((t) => t[0] === "room-hello").length;

/** The unregister function the socket received when it started listening to `mlsGroupId`. */
const unregisterFor = (mlsGroupId: string) =>
	registerGroupListener.mock.results[registerGroupListener.mock.calls.findIndex(([g]) => g === mlsGroupId)]
		.value as jest.Mock;

test("a room line challenges the peer and opens only once they answer OUR nonce", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	await deliverRoomWelcome(session, "grp");

	const nonce = latestHelloNonce(session, "grp");
	expect(nonce).toBeDefined();
	expect(handlers.onOpen).not.toHaveBeenCalled();

	// An answer to some other challenge — e.g. replayed from an earlier session.
	deliverFromPeer("grp", [["room-hello-ack", "not-our-nonce"]]);
	expect(handlers.onOpen).not.toHaveBeenCalled();

	// Unanswered, the same challenge is repeated.
	await advance(3_000);
	expect(helloCount(session, "grp")).toBe(2);
	expect(latestHelloNonce(session, "grp")).toBe(nonce);

	confirmRoomLine(session, "grp");
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);

	// Answered, it stops.
	await advance(9_000);
	expect(helloCount(session, "grp")).toBe(2);
	jest.useRealTimers();
});

test("a room line answers the peer's challenge with the peer's nonce, and challenge traffic never renders", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	await deliverRoomWelcome(session, "grp");

	const acksFor = (nonce: string) =>
		sentTags(session, "grp")
			.flat()
			.filter((t) => t[0] === "room-hello-ack" && t[1] === nonce).length;

	// Answered every time, since the peer's loop repeats until an answer lands.
	deliverFromPeer("grp", [["room-hello", "their-nonce"]]);
	deliverFromPeer("grp", [["room-hello", "their-nonce"]]);
	expect(acksFor("their-nonce")).toBe(2);

	// Our own challenge echoing back is not answered.
	const ours = latestHelloNonce(session, "grp") as string;
	groupHandlersByGroupId
		.get("grp")!
		.onMessage?.({ id: "echo", sender: "zzz", content: "", tags: [["room-hello", ours]], createdAt: 1 });
	expect(acksFor(ours)).toBe(0);

	confirmRoomLine(session, "grp");
	expect(handlers.onMessage).not.toHaveBeenCalled();
	jest.useRealTimers();
});

test("a room line queues a send until the peer confirms, then publishes it", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const socket = new MlsChatSocket("npubPEER", makeHandlers(), { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	await deliverRoomWelcome(session, "grp");

	const onPublished = jest.fn();
	expect(socket.send("early", undefined, { onPublished })).toBe(true);
	await jest.advanceTimersByTimeAsync(0);
	expect(session.createMessage).not.toHaveBeenCalledWith("grp", "early", expect.anything(), expect.anything());

	confirmRoomLine(session, "grp");
	await jest.advanceTimersByTimeAsync(0);
	expect(session.createMessage).toHaveBeenCalledWith("grp", "early", "[]", expect.any(Number));
	expect(onPublished).toHaveBeenCalledWith(true);
	jest.useRealTimers();
});

test("a joined group nobody answers in is dropped as a stale invite, and the line starts over", async () => {
	jest.useFakeTimers();
	forgetChatLine("hexPEER");
	const session = makeSession("aaa"); // initiator, but its handshake stalls...
	(createEngine as jest.Mock).mockResolvedValue(session);
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(null);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	// ...and a replayed invite from a page that no longer exists gets in first.
	await deliverRoomWelcome(session, "ghost-group", "aaa");
	expect(registerGroupListener).toHaveBeenCalledWith("ghost-group", expect.any(Object));

	await advance(ROOM_CONFIRM_TIMEOUT_MS - 1_000);
	expect(unregisterFor("ghost-group")).not.toHaveBeenCalled(); // still giving it a chance
	const fetchesBefore = (fetchPeerKeyPackage as jest.Mock).mock.calls.length;

	await advance(3_000);
	expect(unregisterFor("ghost-group")).toHaveBeenCalled();
	expect((fetchPeerKeyPackage as jest.Mock).mock.calls.length).toBeGreaterThan(fetchesBefore);
	expect(getChatLineDiag("hexPEER")?.ghostsDropped).toBe(1);
	expect(handlers.onOpen).not.toHaveBeenCalled();

	// The ghost's invite replayed again is ignored for good.
	await deliverRoomWelcome(session, "ghost-group", "aaa");
	expect(registerGroupListener.mock.calls.filter(([g]) => g === "ghost-group")).toHaveLength(1);

	// And the handshake it restarted builds the real group.
	session.createGroup.mockResolvedValue({ mlsGroupId: "real-group", welcomeRumors: ["welcome-json"] });
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
	await advance(3_000);
	expect(registerGroupListener).toHaveBeenCalledWith("real-group", expect.any(Object));
	confirmRoomLine(session, "real-group");
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	jest.useRealTimers();
});

test("an unconfirmed joined group gives way to the peer's live invite, even when the live id sorts larger", async () => {
	// CD's live failure: joined a ghost, then kept it over hotdog's real invite
	// because the ghost's id happened to sort smaller.
	jest.useFakeTimers();
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);

	await deliverRoomWelcome(session, "111-ghost");
	await deliverRoomWelcome(session, "999-live");

	expect(registerGroupListener).toHaveBeenCalledWith("999-live", expect.any(Object));
	confirmRoomLine(session, "999-live");
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	jest.useRealTimers();
});

test("a confirmed group keeps winning over a competing smaller-id invite inside the glare window", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);

	await deliverRoomWelcome(session, "bbb-live");
	confirmRoomLine(session, "bbb-live");
	// The peer is proven to be here, so this is a leftover or a replay.
	await deliverRoomWelcome(session, "aaa-late");

	expect(registerGroupListener).not.toHaveBeenCalledWith("aaa-late", expect.any(Object));
	expect(unregisterFor("bbb-live")).not.toHaveBeenCalled();
	jest.useRealTimers();
});

test("our own group is never dropped just because the peer is slow to join it", async () => {
	jest.useFakeTimers();
	const { session, handlers } = await openCreatedRoomLine("aaa-ours");

	await advance(ROOM_CONFIRM_TIMEOUT_MS * 2);
	expect(unregisterFor("aaa-ours")).not.toHaveBeenCalled();
	// Still challenging, but no longer every 3s: a peer who never joins must not
	// cost a publish every few seconds for the rest of the call.
	const hellos = helloCount(session, "aaa-ours");
	await advance(9_000);
	expect(helloCount(session, "aaa-ours")).toBe(hellos);
	await advance(6_000);
	expect(helloCount(session, "aaa-ours")).toBe(hellos + 1);

	// A late joiner's own challenge gets ours back at once, not on the slow beat.
	deliverFromPeer("aaa-ours", [["room-hello", "late-joiner"]]);
	expect(helloCount(session, "aaa-ours")).toBe(hellos + 2);
	confirmRoomLine(session, "aaa-ours");
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	jest.useRealTimers();
});

test("an unconfirmed room line sends its own challenge alongside its answer; a confirmed one doesn't", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	new MlsChatSocket("npubPEER", makeHandlers(), { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	await deliverRoomWelcome(session, "grp");
	const ours = latestHelloNonce(session, "grp");

	deliverFromPeer("grp", [["room-hello", "theirs-1"]]);
	expect(sentTags(session, "grp").pop()).toEqual([
		["room-hello-ack", "theirs-1"],
		["room-hello", ours],
	]);

	confirmRoomLine(session, "grp");
	deliverFromPeer("grp", [["room-hello", "theirs-2"]]);
	expect(sentTags(session, "grp").pop()).toEqual([["room-hello-ack", "theirs-2"]]);
	jest.useRealTimers();
});

test("a room line never renders an empty message (control traffic from a newer build)", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	await deliverRoomWelcome(session, "grp");
	confirmRoomLine(session, "grp");

	deliverFromPeer("grp", [["some-future-control", "x"]], "");
	deliverFromPeer("grp", [], "   ");
	expect(handlers.onMessage).not.toHaveBeenCalled();

	deliverFromPeer("grp", [], "hello there");
	expect(handlers.onMessage).toHaveBeenCalledTimes(1);
	jest.useRealTimers();
});

test("our own group, kept by the tie-break but never joined, gives way to the peer's invite at the timeout", async () => {
	// One-sided glare: the tie-break kept ours, but the peer never got our invite,
	// so only we compared the two ids and the rule alone can't converge.
	jest.useFakeTimers();
	const { session, handlers } = await openCreatedRoomLine("aaa-ours");
	await deliverRoomWelcome(session, "bbb-theirs", "aaa");
	expect(registerGroupListener).not.toHaveBeenCalledWith("bbb-theirs", expect.any(Object));

	await advance(ROOM_CONFIRM_TIMEOUT_MS + 1_000);

	expect(unregisterFor("aaa-ours")).toHaveBeenCalled();
	expect(registerGroupListener).toHaveBeenCalledWith("bbb-theirs", expect.any(Object));
	confirmRoomLine(session, "bbb-theirs");
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	jest.useRealTimers();
});

test("close stops a room line's challenge loop", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const socket = new MlsChatSocket("npubPEER", makeHandlers(), { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	await deliverRoomWelcome(session, "grp");

	socket.close();
	const hellos = helloCount(session, "grp");
	await advance(ROOM_CONFIRM_TIMEOUT_MS + 3_000);
	expect(helloCount(session, "grp")).toBe(hellos);
	jest.useRealTimers();
});

test("a DM line opens as soon as it has a group and never sends a room challenge", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers); // DM line
	await jest.advanceTimersByTimeAsync(0);
	await deliverWelcome(session, "dm-group");

	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	expect(sentTags(session).flat().some((t) => t[0] === "room-hello")).toBe(false);
	jest.useRealTimers();
});

// --- Replayed backlog welcomes (room lines) -----------------------------------
//
// The inbox's gift-wrap subscription has no `since` bound, so opening it replays
// every welcome the relays have held for this pubkey within 24h. A room line
// always creates a brand-new group, so any welcome older than
// STALE_ROOM_WELCOME_MAX_AGE_S is a dead group from an earlier session.
//
// Left unguarded this was a split-brain: a line joined a replayed group at 0s --
// before the peer had even created the session's real one -- and the glare
// tie-break then permanently discarded the live welcome, because the dead id
// ("4d38...") happened to sort below the live one ("7032..."). Both sides
// reported a healthy encrypted line while sitting in different groups.

test("room line ignores a replayed welcome from an earlier session instead of joining a dead group", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false }); // room line
	await jest.advanceTimersByTimeAsync(0);

	// Exactly the observed failure: the stale group's id sorts BELOW the live
	// one, so without the age guard the glare rule would keep this one forever.
	await deliverRoomWelcome(session, "4d382d27", "zzz", nowSec() - 3 * 60 * 60);

	expect(registerGroupListener).not.toHaveBeenCalledWith("4d382d27", expect.any(Object));
	expect(handlers.onOpen).not.toHaveBeenCalled();
	jest.useRealTimers();
});

// Prod, 2026-12-16: one device's clock 5 minutes off and every invitation looked stale to the other.
test("room line joins a welcome sent just now when this device's clock runs 5 minutes fast", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	__setServerClockOffsetForTest(-300_000);
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false }); // room line
	await jest.advanceTimersByTimeAsync(0);

	await deliverRoomWelcome(session, "7032ec53", "zzz", nowSec() - 300);

	expect(registerGroupListener).toHaveBeenCalledWith("7032ec53", expect.any(Object));
	jest.useRealTimers();
});

test("room line uses the peer's key package made just now when this device's clock runs 5 minutes fast", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	__setServerClockOffsetForTest(-300_000);
	(createEngine as jest.Mock).mockResolvedValue(makeSession("aaa")); // initiator
	let calls = 0;
	(fetchPeerKeyPackage as jest.Mock).mockImplementation(async () => {
		calls++;
		return staleKp(300);
	});
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false }); // room line

	await jest.advanceTimersByTimeAsync(0);
	await Promise.resolve();

	expect(calls).toBe(1);
	expect(getChatLineDiag("hexPEER")?.peerKeyPackageStale ?? false).toBe(false);
	jest.useRealTimers();
});

test("room line adopts the live welcome even though a replayed one carried a smaller group id", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false }); // room line
	await jest.advanceTimersByTimeAsync(0);

	// Backlog arrives first (it is already on the relay), then the peer creates
	// the session's real group. The pair must converge on the live one.
	await deliverRoomWelcome(session, "4d382d27", "zzz", nowSec() - 3 * 60 * 60);
	await deliverRoomWelcome(session, "7032ec53", "zzz", nowSec());

	expect(registerGroupListener).toHaveBeenCalledWith("7032ec53", expect.any(Object));
	expect(registerGroupListener).not.toHaveBeenCalledWith("4d382d27", expect.any(Object));
	jest.useRealTimers();
});

test("room line still accepts a welcome right at the age boundary", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);

	// A live room group is created within seconds; this slack only has to cover
	// relay delivery and peer clock skew, so the boundary must not be exclusive.
	await deliverRoomWelcome(session, "grp-boundary", "zzz", nowSec() - STALE_ROOM_WELCOME_MAX_AGE_S);

	expect(registerGroupListener).toHaveBeenCalledWith("grp-boundary", expect.any(Object));
	jest.useRealTimers();
});

test("a DM line still accepts an old welcome — the 24h offline-peer path is unchanged", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers); // DM line: resumeExisting defaults true
	await jest.advanceTimersByTimeAsync(0);

	// A DM conversation persists, so a peer who was offline overnight must still
	// be able to reach us — the room-line guard must not narrow this.
	await deliverWelcome(session, "grp-overnight", "zzz", nowSec() - 12 * 60 * 60);

	expect(registerGroupListener).toHaveBeenCalledWith("grp-overnight", expect.any(Object));
	jest.useRealTimers();
});

test("a welcome carrying no timestamp is treated as unknown age, not as stale", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);

	await deliverRoomWelcome(session, "grp-no-ts"); // welcomeCreatedAt undefined

	expect(registerGroupListener).toHaveBeenCalledWith("grp-no-ts", expect.any(Object));
	jest.useRealTimers();
});

// --- Reload while a group is live -------------------------------------------
//
// The age check above cannot cover this on its own: reload with a group live
// and its invite is replayed to the new page only seconds old, which is inside
// any window wide enough to tolerate clock skew between two machines. The exact
// test is that the engine -- restored from its IndexedDB snapshot -- ALREADY
// held that group when the line opened, so it cannot be this session's.

test("room line ignores a welcome for a group the engine already held when it opened", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	// Restored snapshot: the group this pair used seconds ago, before the reload.
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "aaa-before-reload", nostrGroupId: "ng-aaa", name: ROOM_GROUP_NAME, memberPubkeys: ["zzz", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false }); // room line
	await jest.advanceTimersByTimeAsync(0);

	// Replayed seconds after the reload, so the age check waves it through --
	// only the pre-existing-group test can reject this one.
	await deliverRoomWelcome(session, "aaa-before-reload", "zzz", nowSec() - 5);

	expect(registerGroupListener).not.toHaveBeenCalledWith("aaa-before-reload", expect.any(Object));
	expect(handlers.onOpen).not.toHaveBeenCalled();
	jest.useRealTimers();
});

test("room line takes the peer's new group after a reload, even though the old id sorts smaller", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "aaa-before-reload", nostrGroupId: "ng-aaa", name: ROOM_GROUP_NAME, memberPubkeys: ["zzz", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);

	// Both are fresh by age; "aaa" sorts below "zzz", so before this guard the
	// tie-break kept the pre-reload group and the pair split again.
	await deliverRoomWelcome(session, "aaa-before-reload", "zzz", nowSec() - 5);
	await deliverRoomWelcome(session, "zzz-after-reload", "zzz", nowSec());

	expect(registerGroupListener).toHaveBeenCalledWith("zzz-after-reload", expect.any(Object));
	expect(registerGroupListener).not.toHaveBeenCalledWith("aaa-before-reload", expect.any(Object));
	jest.useRealTimers();
});

test("the pre-existing-group guard does not interfere with genuine glare", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	// A leftover group from an earlier session is in the snapshot, but neither
	// group in the race below is — both are created after the line opened.
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "old-unrelated", nostrGroupId: "ng-old", name: ROOM_GROUP_NAME, memberPubkeys: ["zzz", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);

	await deliverRoomWelcome(session, "bbb-group", "zzz", nowSec());
	await deliverRoomWelcome(session, "aaa-group", "zzz", nowSec());

	// Still converges on the smaller id, exactly as before the guard existed.
	expect(registerGroupListener).toHaveBeenCalledWith("aaa-group", expect.any(Object));
	jest.useRealTimers();
});

test("a DM line still resumes a group the engine already held — the guard is room-only", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers); // DM line
	await jest.advanceTimersByTimeAsync(0);

	// Resuming a prior conversation is the whole point of a DM line.
	await deliverWelcome(session, "grp-resumed", "zzz", nowSec() - 5);

	expect(registerGroupListener).toHaveBeenCalledWith("grp-resumed", expect.any(Object));
	jest.useRealTimers();
});

// --- A line that opens after its own welcome was handled ----------------------
//
// The shared inbox broadcasts each welcome once, to whichever lines exist right
// then, and registering a welcome listener replays nothing. A peer who rejoins
// invites us immediately, so if our roster update lags, our new line is created
// after the invite has already been processed and never hears about the group
// it is already in. It then waits out the self-promotion backoff and builds a
// SECOND group -- both sides reporting a healthy line while split.
//
// Observed live: hotdog on 78fb3006 at 2s, CD on 882a1368 at 13s (9s backoff
// plus a key-package fetch), each having created its own group.

test("room line opening after its welcome was handled adopts that group instead of building a second one", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	// Engine creation sees nothing (so the group is NOT pre-session); by the
	// time this line scans, the shared inbox has already joined the peer's group.
	session.getGroups.mockResolvedValueOnce([]);
	session.getGroups.mockResolvedValue([
		{ mlsGroupId: "78fb3006", nostrGroupId: "ng-78", name: ROOM_GROUP_NAME, memberPubkeys: ["zzz", "hexPEER"] },
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false }); // room line
	await jest.advanceTimersByTimeAsync(0);

	expect(registerGroupListener).toHaveBeenCalledWith("78fb3006", expect.any(Object));
	confirmRoomLine(session, "78fb3006"); // the peer is really there, so it answers
	expect(handlers.onOpen).toHaveBeenCalled();

	// And never self-promotes into the duplicate that caused the split.
	for (let i = 0; i < 12; i++) {
		await jest.advanceTimersByTimeAsync(3_000);
	}
	expect(session.createGroup).not.toHaveBeenCalled();
	jest.useRealTimers();
});

test("a room line ignores a replayed welcome for a group an earlier line already abandoned", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);

	const first = new MlsChatSocket("npubPEER", makeHandlers(), { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	await deliverRoomWelcome(session, "group-before-leaving", "zzz", nowSec());
	expect(registerGroupListener).toHaveBeenCalledWith("group-before-leaving", expect.any(Object));

	// The peer leaves: this line dies, and with it the group.
	first.close();

	// They rejoin. The relays still serve the old invite, and the engine still
	// holds the group -- neither is pre-session, since both happened in THIS
	// page session. Only the retirement record can tell it is dead.
	(registerGroupListener as jest.Mock).mockClear();
	const second = makeHandlers();
	new MlsChatSocket("npubPEER", second, { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	await deliverRoomWelcome(session, "group-before-leaving", "zzz", nowSec());

	expect(registerGroupListener).not.toHaveBeenCalledWith("group-before-leaving", expect.any(Object));
	expect(second.onOpen).not.toHaveBeenCalled();
	jest.useRealTimers();
});

test("a room line takes the peer's rebuilt group after a leave and rejoin", async () => {
	jest.useFakeTimers();
	jest.setSystemTime(FIXED_NOW_MS);
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);

	const first = new MlsChatSocket("npubPEER", makeHandlers(), { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	// "aaa" sorts below "bbb", so before retirement existed the tie-break would
	// have clung to the abandoned group exactly as it did in the live failure.
	await deliverRoomWelcome(session, "aaa-before-leaving", "zzz", nowSec());
	first.close();

	(registerGroupListener as jest.Mock).mockClear();
	new MlsChatSocket("npubPEER", makeHandlers(), { resumeExisting: false });
	await jest.advanceTimersByTimeAsync(0);
	await deliverRoomWelcome(session, "aaa-before-leaving", "zzz", nowSec()); // replay
	await deliverRoomWelcome(session, "bbb-after-rejoin", "zzz", nowSec()); // the real one

	expect(registerGroupListener).toHaveBeenCalledWith("bbb-after-rejoin", expect.any(Object));
	expect(registerGroupListener).not.toHaveBeenCalledWith("aaa-before-leaving", expect.any(Object));
	jest.useRealTimers();
});

test("a welcome long after the group was established is a real restart, and is followed", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz");
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers, { resumeExisting: false }); // room line
	await jest.advanceTimersByTimeAsync(0);

	await deliverRoomWelcome(session, "aaa-group");

	// Past the glare window, so this is the peer genuinely restarting — their
	// old group is dead and we must follow, even though the id is larger and
	// would have been ignored as glare moments earlier. Advanced in small chunks
	// rather than one jump, for the same reason as the self-promotion tests above.
	for (let i = 0; i <= GROUP_GLARE_WINDOW_MS / 3_000; i++) {
		await jest.advanceTimersByTimeAsync(3_000);
	}
	await deliverRoomWelcome(session, "bbb-group");

	expect(registerGroupListener).toHaveBeenCalledWith("bbb-group", expect.any(Object));
	jest.useRealTimers();
});

// --- A 1:1 conversation and a video-room line with the same peer -------------
//
// Both are 2-member groups of the same two people, held by one shared engine, and
// every welcome is broadcast to every open socket. Before groups carried a kind,
// each chat could adopt the other's: observed live, a client's 1:1 chat followed a
// replayed room-line welcome from the lawyer's video call and pinned it, while the
// lawyer's chat stayed on the real conversation -- both reported a working chat,
// and the client's browser decrypted then dropped every message. New groups are
// named for their kind; pre-kind groups are recognised from what the PEER sent.

type HistoryRow = { id: string; sender: string; content: string; tags: string[][]; createdAt: number };
const dmGroup = (mlsGroupId: string, ownHex = "aaa") => ({
	mlsGroupId,
	nostrGroupId: `ng-${mlsGroupId}`,
	name: DM_GROUP_NAME,
	memberPubkeys: [ownHex, "hexPEER"],
});
const peerHello = (id: string, createdAt = 5): HistoryRow => ({
	id,
	sender: "hexPEER",
	content: "",
	tags: [["room-hello", "nonce"]],
	createdAt,
});
const peerAck = (id: string, target: string, createdAt = 4): HistoryRow => ({
	id,
	sender: "hexPEER",
	content: "",
	tags: [["ack-of", target]],
	createdAt,
});
const textRow = (id: string, sender: string, content: string, createdAt: number): HistoryRow => ({
	id,
	sender,
	content,
	tags: [],
	createdAt,
});
/** Settles the socket's async setup under fake timers. */
const settle = async () => {
	for (let i = 0; i < 5; i++) await jest.advanceTimersByTimeAsync(0);
};

test("a 1:1 chat stuck on a video-room group recovers on reload: the pinned room group is skipped", async () => {
	// The live bug's aftermath. The pointer names the room group the chat was hijacked onto,
	// and that group even holds the newest traffic (our own messages sent while stuck there),
	// so neither the pointer nor "most recent activity" would get this right on their own.
	jest.useFakeTimers();
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([dmGroup("real-dm"), dmGroup("legacy-room")]);
	const history: Record<string, HistoryRow[]> = {
		// Pre-kind room group: the peer challenged here and never acked anything.
		"legacy-room": [peerHello("h1", 100), textRow("mine", "aaa", "sent while stuck", 9000)],
		"real-dm": [textRow("theirs", "hexPEER", "hello", 1000), peerAck("a1", "older")],
	};
	session.getMessages.mockImplementation(async (g: string) => history[g] ?? []);
	(getCachedActiveGroupId as jest.Mock).mockResolvedValue("legacy-room");
	(createEngine as jest.Mock).mockResolvedValue(session);
	new MlsChatSocket("npubPEER", makeHandlers());
	await settle();

	expect(registerGroupListener).toHaveBeenCalledWith("real-dm", expect.any(Object));
	expect(registerGroupListener).not.toHaveBeenCalledWith("legacy-room", expect.any(Object));
	// ...and the pointer is repaired for next time.
	expect(putCachedActiveGroupId).toHaveBeenCalledWith("npubOWN", "hexPEER", "real-dm");
	jest.useRealTimers();
});

test("a 1:1 conversation an older room line challenged into is still the conversation", async () => {
	// The old reverse leak let a room line adopt a real DM group and send hellos into it.
	// Hellos alone must not disqualify it: the peer's receipts prove it's a 1:1 chat.
	jest.useFakeTimers();
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([dmGroup("dm-group")]);
	session.getMessages.mockResolvedValue([
		peerHello("h1", 100),
		peerAck("a1", "evt-mine", 50),
		textRow("evt-theirs", "hexPEER", "hi", 40),
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	new MlsChatSocket("npubPEER", makeHandlers());
	await settle();

	expect(registerGroupListener).toHaveBeenCalledWith("dm-group", expect.any(Object));
	expect(session.createGroup).not.toHaveBeenCalled();
	jest.useRealTimers();
});

test("a 1:1 chat ignores a video-room welcome from the same peer and keeps its pointer", async () => {
	jest.useFakeTimers();
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([dmGroup("dm-group")]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	new MlsChatSocket("npubPEER", makeHandlers());
	await settle();
	expect(registerGroupListener).toHaveBeenCalledWith("dm-group", expect.any(Object));

	await deliverRoomWelcome(session, "room-group", "aaa");
	await settle();

	expect(registerGroupListener).not.toHaveBeenCalledWith("room-group", expect.any(Object));
	expect(putCachedActiveGroupId).not.toHaveBeenCalledWith("npubOWN", "hexPEER", "room-group");
	jest.useRealTimers();
});

test("a video-room line ignores a 1:1 welcome from the same peer, and still takes a room one", async () => {
	jest.useFakeTimers();
	const session = makeSession("zzz"); // non-initiator: waits for the peer's welcome
	(createEngine as jest.Mock).mockResolvedValue(session);
	new MlsChatSocket("npubPEER", makeHandlers(), { resumeExisting: false });
	await settle();

	await deliverWelcome(session, "dm-group", "zzz"); // a 1:1 group's welcome
	expect(registerGroupListener).not.toHaveBeenCalledWith("dm-group", expect.any(Object));

	await deliverRoomWelcome(session, "room-group", "zzz");
	expect(registerGroupListener).toHaveBeenCalledWith("room-group", expect.any(Object));
	jest.useRealTimers();
});

test("a video-room line never adopts a 1:1 group this session joined with the peer", async () => {
	// resolveLiveRoomGroup used to match on membership alone, so a DM group joined earlier in
	// this page session qualified as "a group this session already joined with this peer".
	jest.useFakeTimers();
	const session = makeSession("zzz");
	session.getGroups
		.mockResolvedValueOnce([]) // engine creation: nothing from a previous session
		.mockResolvedValue([dmGroup("dm-group", "zzz")]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	new MlsChatSocket("npubPEER", makeHandlers(), { resumeExisting: false });
	await settle();

	expect(registerGroupListener).not.toHaveBeenCalledWith("dm-group", expect.any(Object));
	jest.useRealTimers();
});

test("each chat creates its group with its own kind", async () => {
	jest.useFakeTimers();
	const dmSession = makeSession("aaa");
	(createEngine as jest.Mock).mockResolvedValue(dmSession);
	(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
	new MlsChatSocket("npubPEER", makeHandlers());
	await settle();
	expect(dmSession.createGroup).toHaveBeenCalledWith("peer-kp-json", expect.any(Array), "dm");

	resetSharedMlsEngine();
	const { session: roomSession } = await openCreatedRoomLine("room-group");
	expect(roomSession.createGroup).toHaveBeenCalledWith("peer-kp-json", expect.any(Array), "room");
	jest.useRealTimers();
});

test("a 1:1 chat that joined a pre-kind room group moves off it once the peer challenges there", async () => {
	// A pre-kind room group joined fresh has no history yet, so its welcome can't be told
	// apart. The peer's first challenge in it is the evidence: re-check and move to the
	// real conversation, carrying nothing over.
	jest.useFakeTimers();
	const session = makeSession("zzz");
	const history: Record<string, HistoryRow[]> = {
		"legacy-room": [],
		"real-dm": [textRow("theirs", "hexPEER", "hello", 1000)],
	};
	session.getMessages.mockImplementation(async (g: string) => history[g] ?? []);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await settle();

	await deliverWelcome(session, "legacy-room", "zzz");
	expect(registerGroupListener).toHaveBeenCalledWith("legacy-room", expect.any(Object));

	session.getGroups.mockResolvedValue([dmGroup("legacy-room", "zzz"), dmGroup("real-dm", "zzz")]);
	history["legacy-room"].push(peerHello("h1", 1100));
	groupHandlersByGroupId.get("legacy-room")!.onMessage?.(peerHello("h1", 1100));
	await settle();

	expect(registerGroupListener).toHaveBeenCalledWith("real-dm", expect.any(Object));
	expect(handlers.onMessage).not.toHaveBeenCalled(); // the challenge never rendered
	jest.useRealTimers();
});

test("a 1:1 chat ignores a replayed old welcome, but still follows a genuine restart", async () => {
	jest.useFakeTimers();
	const session = makeSession("aaa");
	const history: Record<string, HistoryRow[]> = {
		current: [textRow("theirs", "hexPEER", "latest from the peer", 5000)],
	};
	session.getMessages.mockImplementation(async (g: string) => history[g] ?? []);
	session.getGroups.mockResolvedValue([dmGroup("current")]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	new MlsChatSocket("npubPEER", makeHandlers());
	await settle();
	expect(registerGroupListener).toHaveBeenCalledWith("current", expect.any(Object));

	// Older than the peer's newest message here: a replay, not a restart.
	await deliverWelcome(session, "old-group", "aaa", 4000);
	await settle();
	expect(registerGroupListener).not.toHaveBeenCalledWith("old-group", expect.any(Object));

	// Newer: the peer rebuilt after everything they sent here.
	await deliverWelcome(session, "restart-group", "aaa", 6000);
	await settle();
	expect(registerGroupListener).toHaveBeenCalledWith("restart-group", expect.any(Object));
	jest.useRealTimers();
});

test("a 1:1 chat never shows room challenge traffic, in history or live", async () => {
	jest.useFakeTimers();
	const session = makeSession("aaa");
	session.getGroups.mockResolvedValue([dmGroup("dm-group")]);
	session.getMessages.mockResolvedValue([
		peerHello("h1", 30),
		peerAck("a1", "older", 20),
		textRow("evt-theirs", "hexPEER", "hi", 10),
	]);
	(createEngine as jest.Mock).mockResolvedValue(session);
	const handlers = makeHandlers();
	new MlsChatSocket("npubPEER", handlers);
	await settle();

	const history = (handlers.onHistory as jest.Mock).mock.calls.at(-1)?.[0] as { body: string }[];
	expect(history.map((m) => m.body)).toEqual(["hi"]);

	groupHandlersByGroupId.get("dm-group")!.onMessage?.(peerHello("h2", 40));
	await settle();
	expect(handlers.onMessage).not.toHaveBeenCalled();
	// The peer's receipts mark this as a real conversation, so the challenge didn't move it.
	expect(registerGroupListener).toHaveBeenCalledTimes(1);
	jest.useRealTimers();
});

// The 1:1 split found 2026-10-13: the chat sat on one group while the peer wrote in another, so
// their messages reached only the background notification. The diagnostics panel must show it.
describe("1:1 group diagnostics", () => {
	const dmGroup = (mlsGroupId: string, name = DM_GROUP_NAME) => ({
		mlsGroupId,
		nostrGroupId: `n-${mlsGroupId}`,
		name,
		memberPubkeys: ["aaa", "hexPEER"],
	});
	const peerMessage = (over: Partial<{ sender: string; tags: string[][]; createdAt: number }> = {}) => ({
		id: "stray-1",
		sender: "hexPEER",
		content: "hello from the other group",
		tags: [] as string[][],
		createdAt: Math.floor(Date.now() / 1000),
		...over,
	});

	beforeEach(() => forgetChatLine("hexPEER"));

	const openOnRecordedGroup = async (groups = [dmGroup("group-a"), dmGroup("group-b")]) => {
		const session = makeSession("aaa");
		session.getGroups.mockResolvedValue(groups);
		(getCachedActiveGroupId as jest.Mock).mockResolvedValue("group-a");
		(createEngine as jest.Mock).mockResolvedValue(session);
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await flush();
		return { session, handlers };
	};

	test("opening records how many groups exist with them and that the recorded one was resumed", async () => {
		await openOnRecordedGroup();
		expect(getChatLineDiag("hexPEER")).toMatchObject({
			groupId: "group-a",
			groupsWithPeer: 2,
			groupChosenBy: "recorded",
		});
	});

	test("an older peer message on another 1:1 group is counted as stray, and the chat stays put", async () => {
		const { session } = await openOnRecordedGroup();
		const now = Math.floor(Date.now() / 1000);
		session.getMessages.mockImplementation(async (id: string) =>
			id === "group-a" ? [{ id: "a1", sender: "hexPEER", content: "newer, here", tags: [], createdAt: now }] : [],
		);
		unroutedHandler?.(peerMessage({ createdAt: now - 60 }), "group-b");
		await flush();

		expect(getChatLineDiag("hexPEER")).toMatchObject({
			groupId: "group-a",
			strayMessages: 1,
			lastStrayGroupId: "group-b",
		});
		expect(registerGroupListener).not.toHaveBeenCalledWith("group-b", expect.anything());
	});

	test("receipts, other people's messages and video-room groups are not counted as stray", async () => {
		await openOnRecordedGroup([dmGroup("group-a"), dmGroup("group-b"), dmGroup("room-c", ROOM_GROUP_NAME)]);
		unroutedHandler?.(peerMessage({ tags: [["ack-of", "x"]] }), "group-b");
		unroutedHandler?.(peerMessage({ sender: "someoneElse" }), "group-b");
		unroutedHandler?.(peerMessage(), "room-c");
		await flush();

		expect(getChatLineDiag("hexPEER")?.strayMessages).toBe(0);
		expect(registerGroupListener).not.toHaveBeenCalledWith("group-b", expect.anything());
		expect(registerGroupListener).not.toHaveBeenCalledWith("room-c", expect.anything());
	});

	test("closing the chat stops listening for stray messages", async () => {
		const unregister = jest.fn();
		registerUnroutedListener.mockImplementation((handler: UnroutedMessageHandler) => {
			unroutedHandler = handler;
			return unregister;
		});
		const session = makeSession("aaa");
		session.getGroups.mockResolvedValue([dmGroup("group-a")]);
		(createEngine as jest.Mock).mockResolvedValue(session);
		const socket = new MlsChatSocket("npubPEER", makeHandlers());
		await flush();
		socket.close();

		expect(unregister).toHaveBeenCalledTimes(1);
	});
});

// The fix for that split: a 1:1 chat follows the peer to the group where they most recently
// typed something. Receipts and automatic re-sends never move it, so two apps can't bounce
// each other between groups.
describe("1:1 chat follows the peer to their newest group", () => {
	const dmGroup = (mlsGroupId: string) => ({
		mlsGroupId,
		nostrGroupId: `n-${mlsGroupId}`,
		name: DM_GROUP_NAME,
		memberPubkeys: ["aaa", "hexPEER"],
	});
	type Msg = { id: string; sender: string; content: string; tags: string[][]; createdAt: number };
	const msg = (id: string, sender: string, createdAt: number, content = `message ${id}`, tags: string[][] = []): Msg => ({
		id,
		sender,
		content,
		tags,
		createdAt,
	});

	beforeEach(() => forgetChatLine("hexPEER"));

	const open = async (history: Record<string, Msg[]>) => {
		const session = makeSession("aaa");
		session.getGroups.mockResolvedValue([dmGroup("group-a"), dmGroup("group-b")]);
		session.getMessages.mockImplementation(async (id: string) => history[id] ?? []);
		(getCachedActiveGroupId as jest.Mock).mockResolvedValue("group-a");
		(createEngine as jest.Mock).mockResolvedValue(session);
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await flush();
		return { session, handlers };
	};

	test("opening: the peer only wrote in another group, so the chat opens there and re-sends what got stuck", async () => {
		const { session, handlers } = await open({
			"group-a": [msg("evt-stuck", "aaa", 50, "stuck in the old group")],
			"group-b": [msg("evt-saul", "hexPEER", 100, "from the new group")],
		});

		expect(registerGroupListener).toHaveBeenCalledWith("group-b", expect.any(Object));
		expect(registerGroupListener).not.toHaveBeenCalledWith("group-a", expect.anything());
		expect(handlers.onOpen).toHaveBeenCalledTimes(1);
		expect(session.createMessage).toHaveBeenCalledWith(
			"group-b",
			"stuck in the old group",
			JSON.stringify([["resent-of", "evt-stuck"]]),
			50,
		);
		expect(getChatLineDiag("hexPEER")).toMatchObject({ groupId: "group-b", groupChosenBy: "followed-peer" });
	});

	test("opening: the recorded group still wins when the peer wrote there most recently", async () => {
		await open({
			"group-a": [msg("a1", "hexPEER", 200)],
			"group-b": [msg("b1", "hexPEER", 100)],
		});

		expect(registerGroupListener).toHaveBeenCalledWith("group-a", expect.any(Object));
		expect(registerGroupListener).not.toHaveBeenCalledWith("group-b", expect.anything());
		expect(getChatLineDiag("hexPEER")).toMatchObject({ groupId: "group-a", groupChosenBy: "recorded" });
	});

	test("live: the peer writes on another group, so the open chat moves there and shows it", async () => {
		const history: Record<string, Msg[]> = { "group-a": [msg("a1", "hexPEER", 100)] };
		const { handlers } = await open(history);
		expect(registerGroupListener).toHaveBeenCalledWith("group-a", expect.any(Object));

		const fresh = msg("b1", "hexPEER", 200, "written on the new group");
		history["group-b"] = [fresh];
		unroutedHandler?.(fresh, "group-b");
		await flush();

		expect(registerGroupListener).toHaveBeenCalledWith("group-b", expect.any(Object));
		// The earlier conversation is carried over from the old group, so it doesn't vanish.
		expect(handlers.onHistory).toHaveBeenLastCalledWith([
			expect.objectContaining({ id: "a1" }),
			expect.objectContaining({ id: "b1", body: "written on the new group" }),
		]);
		expect(getChatLineDiag("hexPEER")).toMatchObject({ groupId: "group-b", groupChosenBy: "followed-peer" });
	});

	test("live: an automatic re-send from the peer on another group does not move the chat", async () => {
		await open({ "group-a": [msg("a1", "hexPEER", 100)] });

		unroutedHandler?.(msg("b1", "hexPEER", 200, "resent", [["resent-of", "x"]]), "group-b");
		await flush();

		expect(registerGroupListener).not.toHaveBeenCalledWith("group-b", expect.anything());
	});

	test("live: a peer message older than their newest one here does not move the chat", async () => {
		await open({ "group-a": [msg("a1", "hexPEER", 300)] });

		unroutedHandler?.(msg("b1", "hexPEER", 200), "group-b");
		await flush();

		expect(registerGroupListener).not.toHaveBeenCalledWith("group-b", expect.anything());
	});
});


// Offline delivery: a 1:1 chat can start with someone who isn't online right now, using the key
// they published on their last visit. Video-room lines still need the other person live.
describe("1:1 chats trust a key up to a week old", () => {
	const HOUR = 60 * 60;
	const DAY = 24 * HOUR;

	afterEach(() => jest.useRealTimers());

	const start = async (options?: { resumeExisting?: boolean }) => {
		jest.useFakeTimers();
		const session = makeSession("aaa"); // the initiator, so it builds straight away
		(createEngine as jest.Mock).mockResolvedValue(session);
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers, options);
		await Promise.resolve();
		await jest.advanceTimersByTimeAsync(100);
		return { session, handlers };
	};

	test("a 1:1 chat builds a room from a key an hour old", async () => {
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(staleKp(HOUR));
		const { session } = await start();
		expect(session.createGroup).toHaveBeenCalledWith("peer-kp-json", expect.any(Array), "dm");
	});

	test("a video-room line still refuses a key an hour old", async () => {
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(staleKp(HOUR));
		const { session } = await start({ resumeExisting: false });
		expect(session.createGroup).not.toHaveBeenCalled();
	});

	test("a 1:1 chat refuses a key eight days old", async () => {
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(staleKp(8 * DAY));
		const { session } = await start();
		expect(session.createGroup).not.toHaveBeenCalled();
	});

	test("with offline delivery switched off, a 1:1 chat needs a live key again", async () => {
		mockOfflineDelivery = false;
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(staleKp(HOUR));
		const { session } = await start();
		expect(session.createGroup).not.toHaveBeenCalled();
	});

	test("a room build that fails is retried instead of stopping the chat for good", async () => {
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
		const session = makeSession("aaa");
		session.createGroup
			.mockRejectedValueOnce(new Error("invalid key package"))
			.mockResolvedValue({ mlsGroupId: "group-1", welcomeRumors: ["welcome-json"] });
		jest.useFakeTimers();
		(createEngine as jest.Mock).mockResolvedValue(session);
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await Promise.resolve();
		await jest.advanceTimersByTimeAsync(100);
		expect(session.createGroup).toHaveBeenCalledTimes(1);

		await jest.advanceTimersByTimeAsync(3_100); // one retry interval
		expect(session.createGroup).toHaveBeenCalledTimes(2);
		expect(handlers.onOpen).toHaveBeenCalledTimes(1);
	});
});

// Offline delivery: the other person rebuilt the room while this chat was closed (or before a
// reload). The invitation is remembered, so opening the chat moves to that room and re-sends
// whatever got stuck in the old one. When both built a room at once, both pick the room of the
// person with the smaller key, without waiting for anyone to type.
describe("following a remembered invitation, and the two-rooms tie-break", () => {
	type Msg = { id: string; sender: string; content: string; tags: string[][]; createdAt: number };
	const msg = (id: string, sender: string, createdAt: number, content = `message ${id}`): Msg => ({
		id,
		sender,
		content,
		tags: [],
		createdAt,
	});
	const dmGroup = (mlsGroupId: string) => ({
		mlsGroupId,
		nostrGroupId: `n-${mlsGroupId}`,
		name: DM_GROUP_NAME,
		memberPubkeys: ["OWN", "hexPEER"],
	});

	beforeEach(() => forgetChatLine("hexPEER"));

	const open = async (
		ownHex: string,
		history: Record<string, Msg[]>,
		records: {
			pinned: string;
			invite?: { groupId: string; at: number };
			created?: { groupId: string; at: number; liveKey?: boolean };
		},
	) => {
		const session = makeSession(ownHex);
		const groups = Object.keys(history).map(dmGroup).map((g) => ({ ...g, memberPubkeys: [ownHex, "hexPEER"] }));
		session.getGroups.mockResolvedValue(groups);
		session.getMessages.mockImplementation(async (id: string) => history[id] ?? []);
		(getCachedActiveGroupId as jest.Mock).mockResolvedValue(records.pinned);
		(getCachedPeerInvite as jest.Mock).mockResolvedValue(records.invite ?? null);
		(getCachedCreatedGroup as jest.Mock).mockResolvedValue(records.created ?? null);
		(createEngine as jest.Mock).mockResolvedValue(session);
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await flush();
		return { session, handlers };
	};

	test("an invitation newer than their last message here moves the chat and re-sends what got stuck", async () => {
		const { session } = await open(
			"aaa",
			{
				"group-a": [msg("p1", "hexPEER", 100), msg("stuck", "aaa", 150, "sent while they were logged out")],
				"group-b": [],
			},
			{ pinned: "group-a", invite: { groupId: "group-b", at: 200 } },
		);

		expect(registerGroupListener).toHaveBeenCalledWith("group-b", expect.any(Object));
		expect(registerGroupListener).not.toHaveBeenCalledWith("group-a", expect.anything());
		expect(session.createMessage).toHaveBeenCalledWith(
			"group-b",
			"sent while they were logged out",
			JSON.stringify([["resent-of", "stuck"]]),
			150,
		);
		expect(getChatLineDiag("hexPEER")).toMatchObject({ groupId: "group-b", groupChosenBy: "invite" });
	});

	test("an invitation older than their last message here is ignored", async () => {
		await open(
			"aaa",
			{ "group-a": [msg("p1", "hexPEER", 300)], "group-b": [] },
			{ pinned: "group-a", invite: { groupId: "group-b", at: 200 } },
		);
		expect(registerGroupListener).toHaveBeenCalledWith("group-a", expect.any(Object));
		expect(registerGroupListener).not.toHaveBeenCalledWith("group-b", expect.anything());
	});

	test("with offline delivery off, a remembered invitation is ignored", async () => {
		mockOfflineDelivery = false;
		await open(
			"aaa",
			{ "group-a": [msg("p1", "hexPEER", 100)], "group-b": [] },
			{ pinned: "group-a", invite: { groupId: "group-b", at: 200 } },
		);
		expect(registerGroupListener).toHaveBeenCalledWith("group-a", expect.any(Object));
	});

	test("both built a room at once: the side with the smaller key keeps its own", async () => {
		await open(
			"aaa", // smaller than "hexPEER"
			{ "mine": [], "theirs": [] },
			{ pinned: "mine", created: { groupId: "mine", at: 100, liveKey: true }, invite: { groupId: "theirs", at: 101 } },
		);
		expect(registerGroupListener).toHaveBeenCalledWith("mine", expect.any(Object));
		expect(registerGroupListener).not.toHaveBeenCalledWith("theirs", expect.anything());
		expect(getChatLineDiag("hexPEER")).toMatchObject({ groupChosenBy: "tie-break" });
	});

	test("both built a room at once: the side with the larger key moves to the other's room", async () => {
		await open(
			"zzz", // larger than "hexPEER"
			{ "mine": [], "theirs": [] },
			{ pinned: "mine", created: { groupId: "mine", at: 100, liveKey: true }, invite: { groupId: "theirs", at: 99 } },
		);
		expect(registerGroupListener).toHaveBeenCalledWith("theirs", expect.any(Object));
		expect(registerGroupListener).not.toHaveBeenCalledWith("mine", expect.anything());
	});

	test("the tie-break never overrides a room where they have already written", async () => {
		await open(
			"zzz",
			{ "mine": [msg("p1", "hexPEER", 150)], "theirs": [] },
			{ pinned: "mine", created: { groupId: "mine", at: 100, liveKey: true }, invite: { groupId: "theirs", at: 120 } },
		);
		expect(registerGroupListener).toHaveBeenCalledWith("mine", expect.any(Object));
	});

	test("building a room is remembered, and an invitation into a room is remembered", async () => {
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
		const session = makeSession("aaa");
		(createEngine as jest.Mock).mockResolvedValue(session);
		new MlsChatSocket("npubPEER", makeHandlers());
		await flush();
		expect(putCachedCreatedGroup).toHaveBeenCalledWith(
			"npubOWN",
			"hexPEER",
			expect.objectContaining({ groupId: "group-1", liveKey: true }),
		);

		session.getGroups.mockResolvedValue([
			{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
			{ mlsGroupId: "group-2", nostrGroupId: "ng2", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
		]);
		welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "group-2", welcomeCreatedAt: 500 });
		await flush();
		expect(putCachedPeerInvite).toHaveBeenCalledWith("npubOWN", "hexPEER", { groupId: "group-2", at: 500 });
	});

	test("live: within moments of building its room, the smaller-key side ignores the other's invitation", async () => {
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
		const session = makeSession("aaa");
		(createEngine as jest.Mock).mockResolvedValue(session);
		new MlsChatSocket("npubPEER", makeHandlers());
		await flush();
		expect(registerGroupListener).toHaveBeenCalledWith("group-1", expect.any(Object));

		session.getGroups.mockResolvedValue([
			{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
			{ mlsGroupId: "group-2", nostrGroupId: "ng2", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
		]);
		welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "group-2", welcomeCreatedAt: Math.floor(Date.now() / 1000) });
		await flush();
		expect(registerGroupListener).not.toHaveBeenCalledWith("group-2", expect.anything());
	});

	// Found 2026-10-14: the client wrote while the lawyer was logged out, so the client's app built
	// a room from the lawyer's last key, which the logout had deleted. The lawyer rebuilt on
	// login, but the tie-break kept the client in its unreadable room and nothing arrived.
	test("a room built from an older key gives way to their newer room, and re-sends what got stuck", async () => {
		const { session } = await open(
			"aaa", // smaller key: the side the tie-break used to protect
			{
				"mine": [msg("stuck", "aaa", 150, "sent while they were logged out")],
				"theirs": [],
			},
			{ pinned: "mine", created: { groupId: "mine", at: 100, liveKey: false }, invite: { groupId: "theirs", at: 200 } },
		);
		expect(registerGroupListener).toHaveBeenCalledWith("theirs", expect.any(Object));
		expect(registerGroupListener).not.toHaveBeenCalledWith("mine", expect.anything());
		expect(session.createMessage).toHaveBeenCalledWith(
			"theirs",
			"sent while they were logged out",
			JSON.stringify([["resent-of", "stuck"]]),
			150,
		);
	});

	test("a room recorded before the live-key flag existed also gives way", async () => {
		await open(
			"aaa",
			{ "mine": [], "theirs": [] },
			{ pinned: "mine", created: { groupId: "mine", at: 100 }, invite: { groupId: "theirs", at: 101 } },
		);
		expect(registerGroupListener).toHaveBeenCalledWith("theirs", expect.any(Object));
	});

	test("live: a room just built from an older key follows their invitation", async () => {
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(staleKp(60 * 60));
		const session = makeSession("aaa");
		(createEngine as jest.Mock).mockResolvedValue(session);
		new MlsChatSocket("npubPEER", makeHandlers());
		await flush();
		expect(registerGroupListener).toHaveBeenCalledWith("group-1", expect.any(Object));
		expect(putCachedCreatedGroup).toHaveBeenCalledWith(
			"npubOWN",
			"hexPEER",
			expect.objectContaining({ groupId: "group-1", liveKey: false }),
		);

		session.getGroups.mockResolvedValue([
			{ mlsGroupId: "group-1", nostrGroupId: "ng1", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
			{ mlsGroupId: "group-2", nostrGroupId: "ng2", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
		]);
		welcomeHandlers?.onGroupJoined?.({ mlsGroupId: "group-2", welcomeCreatedAt: Math.floor(Date.now() / 1000) });
		await flush();
		expect(registerGroupListener).toHaveBeenCalledWith("group-2", expect.any(Object));
	});
});

// Background catch-up after a logout: waiting 9 s in case the other side builds first only
// delays delivery, and the tie-break settles two rooms safely, so a catch-up builds at once.
describe("background catch-up builds without the 9-second wait", () => {
	afterEach(() => jest.useRealTimers());

	const start = async (options?: { catchUp?: boolean }) => {
		jest.useFakeTimers();
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
		const session = makeSession("zzz"); // larger than "hexPEER": the side that normally waits
		(createEngine as jest.Mock).mockResolvedValue(session);
		new MlsChatSocket("npubPEER", makeHandlers(), options);
		await Promise.resolve();
		await jest.advanceTimersByTimeAsync(100);
		return session;
	};

	test("a catch-up on the larger-key side builds straight away", async () => {
		const session = await start({ catchUp: true });
		expect(session.createGroup).toHaveBeenCalledTimes(1);
	});

	test("an open chat on the larger-key side still waits first", async () => {
		const session = await start();
		expect(session.createGroup).not.toHaveBeenCalled();
	});
});

// Several devices of one account (an office PC and a phone): a new 1:1 room holds every device of
// both people, so every device reads every message instead of each seeing part of the chat.
describe("every device in the room", () => {
	const nowSec = () => Math.floor(Date.now() / 1000);
	const deviceKey = (pubkey: string, deviceId: string, ageS: number) => ({
		pubkey,
		deviceId,
		eventJson: `${pubkey}-${deviceId}-kp`,
		createdAt: nowSec() - ageS,
	});
	const multiDeviceSession = () =>
		Object.assign(makeSession("aaa"), {
			createGroupWithMembers: jest.fn(async () => ({
				mlsGroupId: "group-5",
				welcomeRumors: ["w-peer-pc", "w-peer-phone", "w-my-phone"],
			})),
		});

	beforeEach(() => {
		mockMultiDevice = true;
	});

	test("a new room includes every device of both people, with one invitation per person", async () => {
		const session = multiDeviceSession();
		(createEngine as jest.Mock).mockResolvedValue(session);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue([
			deviceKey("aaa", "phone", 30),
			deviceKey("hexPEER", "phone", 20),
			deviceKey("hexPEER", "pc", 5),
		]);
		new MlsChatSocket("npubPEER", makeHandlers()); // "aaa" < "hexPEER": this side builds
		await flush();

		expect(fetchDeviceKeyPackages).toHaveBeenCalledWith(
			["hexPEER", "aaa"],
			expect.any(Array),
			undefined,
			{ minCreatedAtSec: expect.any(Number), skipDeviceId: getOwnDeviceId() },
		);
		// The other person's devices first, newest first; then my other devices.
		expect(session.createGroupWithMembers).toHaveBeenCalledWith(
			["hexPEER-pc-kp", "hexPEER-phone-kp", "aaa-phone-kp"],
			expect.any(Array),
			"dm",
		);
		expect(session.createGroup).not.toHaveBeenCalled();
		// Every invitation from one build holds the same Welcome, which all of a person's devices
		// join from; a second one to the same person would make a device join twice.
		const sent = (sendWelcome as jest.Mock).mock.calls.map((call) => [call[0], call[1]]);
		expect(sent).toEqual([
			["w-peer-pc", "hexPEER"],
			["w-my-phone", "aaa"],
		]);
		expect(registerGroupListener).toHaveBeenCalledWith("group-5", expect.any(Object));
	});

	test("with the off switch, only the other person's newest key is used, as before", async () => {
		mockMultiDevice = false;
		(createEngine as jest.Mock).mockResolvedValue(multiDeviceSession());
		(fetchPeerKeyPackage as jest.Mock).mockResolvedValue(freshKp());
		new MlsChatSocket("npubPEER", makeHandlers());
		await flush();
		expect(fetchDeviceKeyPackages).not.toHaveBeenCalled();
		expect(registerGroupListener).toHaveBeenCalledWith("group-1", expect.any(Object));
	});

	async function builtRoomThenOwnDeviceInvite(invitedGroupId: string) {
		const session = multiDeviceSession();
		(createEngine as jest.Mock).mockResolvedValue(session);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue([deviceKey("hexPEER", "pc", 5)]);
		new MlsChatSocket("npubPEER", makeHandlers());
		await flush();
		expect(registerGroupListener).toHaveBeenCalledWith("group-5", expect.any(Object));
		session.getGroups.mockResolvedValue([
			{ mlsGroupId: "group-5", nostrGroupId: "ng5", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
			{ mlsGroupId: invitedGroupId, nostrGroupId: "ngx", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
		]);
		// Built by my other device: the invitation is from my own identity.
		welcomeHandlers?.onGroupJoined?.({ mlsGroupId: invitedGroupId, welcomeCreatedAt: nowSec(), welcomeFrom: "aaa" });
		await flush();
	}

	test("two of my devices building at once: the one with the larger room moves to the smaller", async () => {
		await builtRoomThenOwnDeviceInvite("group-0");
		expect(registerGroupListener).toHaveBeenCalledWith("group-0", expect.any(Object));
	});

	test("two of my devices building at once: the one with the smaller room keeps it", async () => {
		await builtRoomThenOwnDeviceInvite("group-9");
		expect(registerGroupListener).not.toHaveBeenCalledWith("group-9", expect.anything());
	});

	test("a message I sent from my other device shows here as mine, and gets no receipt from me", async () => {
		(createEngine as jest.Mock).mockResolvedValue(multiDeviceSession());
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue([deviceKey("hexPEER", "pc", 5)]);
		const handlers = makeHandlers();
		new MlsChatSocket("npubPEER", handlers);
		await flush();
		const listener = (registerGroupListener as jest.Mock).mock.calls.find((c) => c[0] === "group-5")?.[1] as GroupListenerHandlers;
		(sendGroupMessage as jest.Mock).mockClear();

		listener.onMessage?.({ id: "from-my-phone", sender: "aaa", content: "sent from my phone", tags: [], createdAt: nowSec() });
		await flush();
		expect(handlers.onMessage).toHaveBeenCalledWith(
			expect.objectContaining({ id: "from-my-phone", sender_user_id: "aaa", body: "sent from my phone" }),
		);
		expect(sendGroupMessage).not.toHaveBeenCalled();
	});
});


// The other person built a room without this device in it (the phone app invites one device per
// person), so this device keeps writing into a room they have left. It builds a newer room that
// includes every device, and re-sends what never arrived.
describe("a room the other person built without this device", () => {
	type Msg = { id: string; sender: string; content: string; tags: string[][]; createdAt: number };
	const msg = (id: string, sender: string, createdAt: number, content = `message ${id}`): Msg => ({
		id,
		sender,
		content,
		tags: [],
		createdAt,
	});
	const nowSec = () => Math.floor(Date.now() / 1000);
	const deviceKey = (pubkey: string, deviceId: string) => ({
		pubkey,
		deviceId,
		eventJson: `${pubkey}-${deviceId}-kp`,
		createdAt: nowSec() - 5,
	});
	let stored: { at: number; answered: boolean } | null;

	beforeEach(() => {
		mockMultiDevice = true;
		forgetChatLine("hexPEER");
		stored = null;
		(getLeftOut as jest.Mock).mockImplementation(async () => stored);
		(putLeftOut as jest.Mock).mockImplementation(async (_npub: string, _peer: string, at: number) => {
			if (!stored || stored.at < at) stored = { at, answered: false };
			return stored;
		});
		(markLeftOutAnswered as jest.Mock).mockImplementation(async (_npub: string, _peer: string, upTo: number) => {
			if (stored && stored.at <= upTo) stored = { ...stored, answered: true };
		});
	});

	const open = async (record: { at: number; answered: boolean } | null, history: Msg[] = []) => {
		stored = record;
		const session = Object.assign(makeSession("aaa"), {
			createGroupWithMembers: jest.fn(async () => ({ mlsGroupId: "group-5", welcomeRumors: ["w-peer", "w-mine"] })),
		});
		session.getGroups.mockResolvedValue([
			{ mlsGroupId: "group-old", nostrGroupId: "n-old", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
		]);
		session.getMessages.mockImplementation(async (id: string) => (id === "group-old" ? history : []));
		(getCachedActiveGroupId as jest.Mock).mockResolvedValue("group-old");
		(createEngine as jest.Mock).mockResolvedValue(session);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue([deviceKey("aaa", "phone"), deviceKey("hexPEER", "pc")]);
		new MlsChatSocket("npubPEER", makeHandlers());
		await flush();
		return session;
	};

	test("builds a room with every device and re-sends what never arrived", async () => {
		const session = await open({ at: 200, answered: false }, [
			msg("p1", "hexPEER", 100),
			msg("stuck", "aaa", 150, "sent into the room they left"),
		]);

		expect(session.createGroupWithMembers).toHaveBeenCalledWith(["hexPEER-pc-kp", "aaa-phone-kp"], expect.any(Array), "dm");
		expect((sendWelcome as jest.Mock).mock.calls.map((c) => [c[0], c[1]])).toEqual([
			["w-peer", "hexPEER"],
			["w-mine", "aaa"],
		]);
		expect(registerGroupListener).toHaveBeenCalledWith("group-5", expect.any(Object));
		expect(session.createMessage).toHaveBeenCalledWith(
			"group-5",
			"sent into the room they left",
			JSON.stringify([["resent-of", "stuck"]]),
			150,
		);
		expect(stored).toEqual({ at: 200, answered: true });
	});

	test("does nothing for an invitation already answered", async () => {
		const session = await open({ at: 200, answered: true }, [msg("p1", "hexPEER", 100)]);
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();
		expect(registerGroupListener).toHaveBeenCalledWith("group-old", expect.any(Object));
	});

	test("does nothing when they wrote in this room after inviting, since it still reaches them", async () => {
		const session = await open({ at: 200, answered: false }, [msg("p1", "hexPEER", 300)]);
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();
		expect(stored).toEqual({ at: 200, answered: true });
	});

	test("does nothing with the several-devices switch off", async () => {
		mockMultiDevice = false;
		const session = await open({ at: 200, answered: false }, [msg("p1", "hexPEER", 100)]);
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();
	});

	test("with no live key for the other person it waits and tries again on the next open", async () => {
		stored = { at: 200, answered: false };
		const session = Object.assign(makeSession("aaa"), { createGroupWithMembers: jest.fn() });
		session.getGroups.mockResolvedValue([
			{ mlsGroupId: "group-old", nostrGroupId: "n-old", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
		]);
		session.getMessages.mockResolvedValue([msg("p1", "hexPEER", 100)]);
		(getCachedActiveGroupId as jest.Mock).mockResolvedValue("group-old");
		(createEngine as jest.Mock).mockResolvedValue(session);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue([]);
		new MlsChatSocket("npubPEER", makeHandlers());
		await flush();
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();
		expect(stored).toEqual({ at: 200, answered: false });
	});

	test("an invitation that arrives while the chat is open rebuilds once, however often it is replayed", async () => {
		const session = await open(null, [msg("p1", "hexPEER", 100)]);
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();

		welcomeHandlers?.onInvitationForOtherDevice?.({ from: "hexPEER", createdAt: 200 });
		await flush();
		expect(session.createGroupWithMembers).toHaveBeenCalledTimes(1);

		welcomeHandlers?.onInvitationForOtherDevice?.({ from: "hexPEER", createdAt: 200 });
		welcomeHandlers?.onInvitationForOtherDevice?.({ from: "hexPEER", createdAt: 150 });
		await flush();
		expect(session.createGroupWithMembers).toHaveBeenCalledTimes(1);
	});

	test("an invitation from someone other than this chat's peer is ignored", async () => {
		const session = await open(null, [msg("p1", "hexPEER", 100)]);
		welcomeHandlers?.onInvitationForOtherDevice?.({ from: "hexSOMEONE", createdAt: 200 });
		await flush();
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();
		expect(putLeftOut).not.toHaveBeenCalled();
	});

	test("a video-room chat line never rebuilds", async () => {
		stored = { at: 200, answered: false };
		const session = Object.assign(makeSession("aaa"), { createGroupWithMembers: jest.fn() });
		(createEngine as jest.Mock).mockResolvedValue(session);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue([deviceKey("hexPEER", "pc")]);
		new MlsChatSocket("npubPEER", makeHandlers(), { resumeExisting: false });
		await flush();
		welcomeHandlers?.onInvitationForOtherDevice?.({ from: "hexPEER", createdAt: 300 });
		await flush();
		expect(getLeftOut).not.toHaveBeenCalled();
	});
});

// A client who reinstalls the app (or adds a phone) can no longer read the room it was in, and a
// client can't start a new one. So the web builds a room that includes the new device as soon as
// it sees one the current room wasn't built with.
describe("a new device of the other person", () => {
	type Msg = { id: string; sender: string; content: string; tags: string[][]; createdAt: number };
	type Devices = { groupId: string; deviceIds: string[] };
	const msg = (id: string, sender: string, createdAt: number, content = `message ${id}`): Msg => ({
		id,
		sender,
		content,
		tags: [],
		createdAt,
	});
	const nowSec = () => Math.floor(Date.now() / 1000);
	const deviceKey = (pubkey: string, deviceId: string) => ({
		pubkey,
		deviceId,
		eventJson: `${pubkey}-${deviceId}-kp`,
		createdAt: nowSec() - 5,
	});
	const reinstalled = [deviceKey("aaa", "phone"), deviceKey("hexPEER", "pc"), deviceKey("hexPEER", "phone2")];
	let roomDevices: Devices | null;

	beforeEach(() => {
		mockMultiDevice = true;
		forgetChatLine("hexPEER");
		roomDevices = null;
		(getLeftOut as jest.Mock).mockImplementation(async () => null);
		(getRoomDevices as jest.Mock).mockImplementation(async () => roomDevices);
		(putRoomDevices as jest.Mock).mockImplementation(async (_npub: string, _peer: string, record: Devices) => {
			roomDevices = record;
		});
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	const sessionInOldRoom = (history: Msg[]) => {
		const session = Object.assign(makeSession("aaa"), {
			createGroupWithMembers: jest.fn(async () => ({ mlsGroupId: "group-5", welcomeRumors: ["w-peer", "w-mine"] })),
		});
		session.getGroups.mockResolvedValue([
			{ mlsGroupId: "group-old", nostrGroupId: "n-old", name: DM_GROUP_NAME, memberPubkeys: ["aaa", "hexPEER"] },
		]);
		session.getMessages.mockImplementation(async (id: string) => (id === "group-old" ? history : []));
		(getCachedActiveGroupId as jest.Mock).mockResolvedValue("group-old");
		(createEngine as jest.Mock).mockResolvedValue(session);
		return session;
	};

	const open = async (record: Devices | null, keys: ReturnType<typeof deviceKey>[], history: Msg[] = []) => {
		roomDevices = record;
		const session = sessionInOldRoom(history);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue(keys);
		new MlsChatSocket("npubPEER", makeHandlers());
		await flush();
		return session;
	};

	const resent = (session: ReturnType<typeof makeSession>) =>
		session.createMessage.mock.calls
			.filter((c) => c[0] === "group-5" && (c[2] ?? "").includes("resent-of"))
			.map((c) => c[1]);

	test("a client who reinstalled the app gets a new room they can read", async () => {
		const session = await open({ groupId: "group-old", deviceIds: ["pc"] }, reinstalled, [msg("p1", "hexPEER", 100)]);

		expect(session.createGroupWithMembers).toHaveBeenCalledWith(
			["hexPEER-pc-kp", "hexPEER-phone2-kp", "aaa-phone-kp"],
			expect.any(Array),
			"dm",
		);
		expect((sendWelcome as jest.Mock).mock.calls.map((c) => [c[0], c[1]])).toContainEqual(["w-peer", "hexPEER"]);
		expect(registerGroupListener).toHaveBeenCalledWith("group-5", expect.any(Object));
		expect(roomDevices).toEqual({ groupId: "group-5", deviceIds: ["pc", "phone2"] });
	});

	test("re-sends only what was written after they last wrote", async () => {
		const session = await open({ groupId: "group-old", deviceIds: ["pc"] }, reinstalled, [
			msg("early", "aaa", 50, "before their reply"),
			msg("p1", "hexPEER", 100),
			msg("late", "aaa", 150, "after their reply"),
		]);
		expect(resent(session)).toEqual(["after their reply"]);
	});

	test("re-sends everything unconfirmed when they never wrote in the old room", async () => {
		jest.useFakeTimers();
		roomDevices = { groupId: "group-old", deviceIds: ["pc"] };
		const session = sessionInOldRoom([msg("m1", "aaa", 50, "first"), msg("m2", "aaa", 60, "second")]);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue(reinstalled);
		new MlsChatSocket("npubPEER", makeHandlers());
		// Re-sends go out spaced apart.
		await jest.advanceTimersByTimeAsync(2_000);
		expect(resent(session)).toEqual(["first", "second"]);
	});

	test("does nothing when every device is already in the room", async () => {
		const session = await open({ groupId: "group-old", deviceIds: ["pc", "phone2"] }, reinstalled);
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();
		expect(registerGroupListener).toHaveBeenCalledWith("group-old", expect.any(Object));
	});

	test("first sight of a room only records its devices", async () => {
		const session = await open(null, reinstalled);
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();
		expect(roomDevices).toEqual({ groupId: "group-old", deviceIds: ["pc", "phone2"] });
	});

	test("a record for another room is replaced, not acted on", async () => {
		const session = await open({ groupId: "group-older", deviceIds: ["x"] }, reinstalled);
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();
		expect(roomDevices).toEqual({ groupId: "group-old", deviceIds: ["pc", "phone2"] });
	});

	test("with no live key for them, nothing is recorded or built", async () => {
		const session = await open(null, [deviceKey("aaa", "phone")]);
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();
		expect(putRoomDevices).not.toHaveBeenCalled();
	});

	test("rebuilds once: the next check finds every device in the room", async () => {
		jest.useFakeTimers();
		roomDevices = { groupId: "group-old", deviceIds: ["pc"] };
		const session = sessionInOldRoom([msg("p1", "hexPEER", 100)]);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue(reinstalled);
		new MlsChatSocket("npubPEER", makeHandlers());
		await jest.advanceTimersByTimeAsync(0);
		expect(session.createGroupWithMembers).toHaveBeenCalledTimes(1);

		await jest.advanceTimersByTimeAsync(90_000);
		expect(session.createGroupWithMembers).toHaveBeenCalledTimes(1);
	});

	test("the 90-second check catches a reinstall while the chat stays open", async () => {
		jest.useFakeTimers();
		roomDevices = { groupId: "group-old", deviceIds: ["pc"] };
		const session = sessionInOldRoom([msg("p1", "hexPEER", 100)]);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue([deviceKey("hexPEER", "pc")]);
		new MlsChatSocket("npubPEER", makeHandlers());
		await jest.advanceTimersByTimeAsync(0);
		expect(session.createGroupWithMembers).not.toHaveBeenCalled();

		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue(reinstalled);
		await jest.advanceTimersByTimeAsync(90_000);
		expect(session.createGroupWithMembers).toHaveBeenCalledTimes(1);
	});

	test("a room this web builds records the other person's devices", async () => {
		const session = Object.assign(makeSession("aaa"), {
			createGroupWithMembers: jest.fn(async () => ({ mlsGroupId: "group-5", welcomeRumors: ["w-peer", "w-mine"] })),
		});
		(createEngine as jest.Mock).mockResolvedValue(session);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue(reinstalled);
		new MlsChatSocket("npubPEER", makeHandlers());
		await flush();
		expect(session.createGroupWithMembers).toHaveBeenCalledTimes(1);
		expect(roomDevices).toEqual({ groupId: "group-5", deviceIds: ["pc", "phone2"] });
	});

	test("does nothing with the several-devices switch off", async () => {
		mockMultiDevice = false;
		await open({ groupId: "group-old", deviceIds: ["pc"] }, reinstalled);
		expect(getRoomDevices).not.toHaveBeenCalled();
	});

	test("a video-room chat line never checks", async () => {
		const session = Object.assign(makeSession("aaa"), { createGroupWithMembers: jest.fn() });
		(createEngine as jest.Mock).mockResolvedValue(session);
		(fetchDeviceKeyPackages as jest.Mock).mockResolvedValue(reinstalled);
		new MlsChatSocket("npubPEER", makeHandlers(), { resumeExisting: false });
		await flush();
		expect(getRoomDevices).not.toHaveBeenCalled();
	});
});
