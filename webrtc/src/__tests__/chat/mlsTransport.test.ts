/**
 * mlsTransport tests for the handshake-speed fixes:
 *  - fetchPeerKeyPackage resolves shortly after a fresh-enough key package
 *    arrives instead of always waiting out EOSE_TIMEOUT_MS, but waits out a
 *    short settle window first (KEY_PACKAGE_SETTLE_MS) rather than trusting
 *    the very first arrival — a genuinely newer package still in flight on
 *    another relay gets a chance to overtake it within that window. This
 *    matters most right after a peer's logout/relogin: their stale
 *    pre-logout package can still be "fresh enough" and arrive first, even
 *    though its private key material no longer exists on their new engine.
 *  - the publish helpers cap each per-relay publish so one never-settling
 *    (dead) relay can't stall the whole fan-out.
 *
 * nostr-tools is mocked only enough for the module to load; every function
 * under test takes an injected `RelayPool`, so the real SimplePool is never
 * exercised here.
 */
jest.mock("nostr-tools", () => ({
	SimplePool: class {},
	nip59: {
		wrapEvent: jest.fn((rumor: unknown) => ({ ...(rumor as object), kind: 1059 })),
		unwrapEvent: jest.fn(),
	},
	finalizeEvent: jest.fn((template: object) => ({ ...template, pubkey: "own", id: "deletion", sig: "sig" })),
	getPublicKey: jest.fn(() => "own"),
}));

import {
	fetchDeviceKeyPackages,
	fetchPeerKeyPackage,
	openInbox,
	retireDeviceKeyPackage,
	publishKeyPackage,
	sendGroupMessage,
	sendWelcome,
	type RelayPool,
} from "../../components/Utils/mlsTransport";
import type { MlsSession } from "../../components/Utils/mlsEngine";
import { SignerRefusedError, secretKeySigner, type ChatSigner } from "../../components/Utils/chatSigner";
import { nip59, type Event as NostrEvent } from "nostr-tools";
import { __resetServerClockForTest, __setServerClockOffsetForTest } from "../../components/Utils/serverClock";

const kpEvent = (createdAtSec: number, id = "kp"): NostrEvent =>
	({ id, kind: 30443, created_at: createdAtSec, tags: [], content: "", pubkey: "peerhex", sig: "" }) as unknown as NostrEvent;

describe("fetchPeerKeyPackage short-circuit", () => {
	afterEach(() => jest.useRealTimers());

	test("resolves after the settle window once a fresh-enough package arrives, without waiting the full EOSE timeout", async () => {
		jest.useFakeTimers();
		const nowSec = Math.floor(Date.now() / 1000);
		let deliver: (e: NostrEvent) => void = () => {};
		const close = jest.fn();
		const pool: RelayPool = {
			publish: () => [],
			subscribeMany: (_relays, _filter, handlers) => {
				deliver = handlers.onevent;
				return { close };
			},
		};

		const p = fetchPeerKeyPackage("peerhex", ["wss://r"], pool, nowSec - 60);
		deliver(kpEvent(nowSec)); // fresh (>= minCreatedAtSec)

		let resolved = false;
		void p.then(() => {
			resolved = true;
		});
		await Promise.resolve();
		expect(resolved).toBe(false); // doesn't trust the very first arrival immediately

		await jest.advanceTimersByTimeAsync(700); // KEY_PACKAGE_SETTLE_MS, well under the 4s EOSE fallback
		const result = await p;
		expect(result).not.toBeNull();
		expect(result?.createdAt).toBe(nowSec);
	});

	test("a genuinely newer package arriving during the settle window overrides an earlier fresh-enough one", async () => {
		// This is the exact logout/relogin race: a peer's stale pre-logout key
		// package can still pass the freshness bar and arrive first, while their
		// brand-new post-relogin package is still propagating. The settle window
		// must let the newer one win instead of committing to whichever arrived
		// first.
		jest.useFakeTimers();
		const nowSec = Math.floor(Date.now() / 1000);
		let deliver: (e: NostrEvent) => void = () => {};
		const pool: RelayPool = {
			publish: () => [],
			subscribeMany: (_relays, _filter, handlers) => {
				deliver = handlers.onevent;
				return { close: jest.fn() };
			},
		};

		const p = fetchPeerKeyPackage("peerhex", ["wss://r"], pool, nowSec - 60);
		deliver(kpEvent(nowSec - 30, "stale-pre-logout")); // fresh enough, arrives first
		await jest.advanceTimersByTimeAsync(300); // still inside the settle window
		deliver(kpEvent(nowSec, "fresh-post-relogin")); // the genuinely newest one lands late

		await jest.advanceTimersByTimeAsync(700); // KEY_PACKAGE_SETTLE_MS, re-armed by the newer event
		const result = await p;
		expect(result?.createdAt).toBe(nowSec);
		expect(result?.eventJson).toContain("fresh-post-relogin");
	});

	test("does NOT short-circuit on a stale package — waits out the timeout and still returns the newest seen", async () => {
		jest.useFakeTimers();
		const nowSec = Math.floor(Date.now() / 1000);
		let deliver: (e: NostrEvent) => void = () => {};
		const pool: RelayPool = {
			publish: () => [],
			subscribeMany: (_relays, _filter, handlers) => {
				deliver = handlers.onevent;
				return { close: jest.fn() };
			},
		};

		const p = fetchPeerKeyPackage("peerhex", ["wss://r"], pool, nowSec - 60);
		deliver(kpEvent(nowSec - 9999, "old")); // stale — must not resolve early

		let resolved = false;
		void p.then(() => {
			resolved = true;
		});
		await Promise.resolve();
		expect(resolved).toBe(false); // still waiting, not short-circuited

		await jest.advanceTimersByTimeAsync(4000); // EOSE_TIMEOUT_MS fallback
		const result = await p;
		expect(result?.createdAt).toBe(nowSec - 9999); // returns the newest it saw
	});
});

describe("publish per-relay timeout", () => {
	afterEach(() => jest.useRealTimers());

	const session = {
		createUnsignedKeyPackage: jest.fn(async () => JSON.stringify({ ...kpEvent(1), pubkey: "own" })),
	} as unknown as MlsSession;

	test("resolves within the timeout when one relay never settles, as long as another accepts", async () => {
		jest.useFakeTimers();
		const pool: RelayPool = {
			publish: () => [
				Promise.resolve("ok"), // a reachable relay accepts
				new Promise<string>(() => {}), // a dead relay that never settles
			],
			subscribeMany: () => ({ close: jest.fn() }),
		};

		const resultP = publishKeyPackage(session, secretKeySigner(new Uint8Array(32)), ["wss://good", "wss://dead"], pool);
		// Without the per-relay cap, Promise.all would hang forever on the dead
		// relay. Advancing past PUBLISH_RELAY_TIMEOUT_MS lets it settle.
		await jest.advanceTimersByTimeAsync(5000);
		expect(await resultP).toBe(true);
	});

	test("returns false when every relay fails, without hanging on a dead one", async () => {
		jest.useFakeTimers();
		const pool: RelayPool = {
			publish: () => [
				Promise.resolve("connection failure: refused"), // rejected by convention
				new Promise<string>(() => {}), // dead
			],
			subscribeMany: () => ({ close: jest.fn() }),
		};

		const resultP = publishKeyPackage(session, secretKeySigner(new Uint8Array(32)), ["wss://a", "wss://dead"], pool);
		await jest.advanceTimersByTimeAsync(5000);
		expect(await resultP).toBe(false);
	});

	test("resolves true as soon as one relay accepts, without waiting on a dead one", async () => {
		// Chat setup waits on this publish, so the slowest relay used to set the pace of
		// every chat open.
		jest.useFakeTimers();
		const pool: RelayPool = {
			publish: () => [Promise.resolve("ok"), new Promise<string>(() => {})],
			subscribeMany: () => ({ close: jest.fn() }),
		};

		let result: boolean | undefined;
		void publishKeyPackage(session, secretKeySigner(new Uint8Array(32)), ["wss://good", "wss://dead"], pool).then((ok) => {
			result = ok;
		});
		await jest.advanceTimersByTimeAsync(0);
		expect(result).toBe(true);
	});
});

describe("sendGroupMessage returns on the first accept", () => {
	afterEach(() => jest.useRealTimers());

	const messageJson = JSON.stringify({ id: "m", kind: 445, tags: [], content: "", pubkey: "me", sig: "", created_at: 1 });

	test("resolves true as soon as one relay accepts, without waiting on a dead one", async () => {
		// The sender's "Sending…" caption waits on this. Waiting for every relay
		// held it up to the full per-relay timeout while the recipient, served by
		// the fast relay, already had the message.
		jest.useFakeTimers();
		const pool: RelayPool = {
			publish: () => [Promise.resolve("ok"), new Promise<string>(() => {})],
			subscribeMany: () => ({ close: jest.fn() }),
		};

		let result: boolean | undefined;
		void sendGroupMessage(messageJson, ["wss://good", "wss://dead"], pool).then((ok) => {
			result = ok;
		});
		await jest.advanceTimersByTimeAsync(0); // no time passes at all
		expect(result).toBe(true);
	});

	test("resolves false only once every relay has failed", async () => {
		jest.useFakeTimers();
		const pool: RelayPool = {
			publish: () => [Promise.resolve("connection failure: refused"), new Promise<string>(() => {})],
			subscribeMany: () => ({ close: jest.fn() }),
		};

		let result: boolean | undefined;
		void sendGroupMessage(messageJson, ["wss://a", "wss://dead"], pool).then((ok) => {
			result = ok;
		});
		await jest.advanceTimersByTimeAsync(0);
		expect(result).toBeUndefined(); // the dead relay might still accept

		await jest.advanceTimersByTimeAsync(5000); // past PUBLISH_RELAY_TIMEOUT_MS
		expect(result).toBe(false);
	});
});


// --- openInbox re-opens its subscriptions after reconnects --------------------------
//
// nostr-tools re-sends a subscription on reconnect with `since = newest event seen + 1`.
// Gift wraps are back-dated up to 2 days (NIP-59), so after one reconnect new invites fell
// before that `since` and never arrived until a reload. The inbox now re-opens its
// subscriptions itself, with explicit lookbacks.

describe("openInbox resubscription", () => {
	type Sub = { filter: Record<string, unknown>; oneose?: () => void; close: jest.Mock };
	let subs: Sub[];
	let status: Map<string, boolean>;

	const makePool = (): RelayPool & { listConnectionStatus: () => Map<string, boolean> } => ({
		publish: () => [],
		subscribeMany: (_relays, filter, handlers) => {
			const sub: Sub = { filter: filter as Record<string, unknown>, oneose: handlers.oneose, close: jest.fn() };
			subs.push(sub);
			return { close: sub.close };
		},
		listConnectionStatus: () => status,
	});
	const session = {
		getGroups: jest.fn(async () => [
			{ mlsGroupId: "g1", nostrGroupId: "ng1", name: "Direct message", memberPubkeys: [] },
		]),
	} as unknown as MlsSession;
	const welcomeSubs = () => subs.filter((x) => (x.filter.kinds as number[])[0] === 1059);
	const groupSubs = () => subs.filter((x) => (x.filter.kinds as number[])[0] === 445);
	const DAY = 24 * 60 * 60;

	beforeEach(() => {
		jest.useFakeTimers();
		subs = [];
		status = new Map([["wss://r", true]]);
	});
	afterEach(() => jest.useRealTimers());

	const open = async () => {
		const inbox = openInbox(session, secretKeySigner(new Uint8Array(32)), ["wss://r"], {}, makePool());
		await jest.advanceTimersByTimeAsync(0); // initial refresh() subscribes the group feed
		return inbox;
	};

	test("the invite subscription looks back exactly as far as an acceptable invite can be", async () => {
		const inbox = await open();
		const since = welcomeSubs()[0].filter.since as number;
		const expected = Math.floor(Date.now() / 1000) - (DAY + 2 * DAY + 3600); // 24h stale + 2d NIP-59 + 1h
		expect(Math.abs(since - expected)).toBeLessThanOrEqual(1);
		expect(groupSubs()).toHaveLength(1);
		expect(groupSubs()[0].filter.since).toBeUndefined();
		inbox.close();
	});

	test("coming back online re-opens invites and group feeds; the old ones close once the new ones catch up", async () => {
		const inbox = await open();
		window.dispatchEvent(new Event("online"));

		expect(welcomeSubs()).toHaveLength(2);
		expect(groupSubs()).toHaveLength(2);
		const reopenedGroup = groupSubs()[1];
		expect(reopenedGroup.filter.since).toBeCloseTo(Math.floor(Date.now() / 1000) - 7 * DAY, -1);

		// No gap: the old subscriptions stay open until their replacements reach EOSE.
		expect(welcomeSubs()[0].close).not.toHaveBeenCalled();
		welcomeSubs()[1].oneose?.();
		reopenedGroup.oneose?.();
		expect(welcomeSubs()[0].close).toHaveBeenCalled();
		expect(groupSubs()[0].close).toHaveBeenCalled();
		inbox.close();
	});

	test("a replacement that never reaches EOSE still retires the old subscription after a while", async () => {
		const inbox = await open();
		window.dispatchEvent(new Event("online"));
		await jest.advanceTimersByTimeAsync(10_000);
		expect(welcomeSubs()[0].close).toHaveBeenCalled();
		inbox.close();
	});

	test("the tab becoming visible re-opens only the invite subscription", async () => {
		const inbox = await open();
		Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
		document.dispatchEvent(new Event("visibilitychange"));
		expect(welcomeSubs()).toHaveLength(2);
		expect(groupSubs()).toHaveLength(1);
		inbox.close();
	});

	test("a relay going disconnected -> connected re-opens everything", async () => {
		const inbox = await open();
		status = new Map([["wss://r", false]]);
		await jest.advanceTimersByTimeAsync(30_000);
		expect(welcomeSubs()).toHaveLength(1); // a drop alone changes nothing yet

		status = new Map([["wss://r", true]]);
		await jest.advanceTimersByTimeAsync(30_000);
		expect(welcomeSubs()).toHaveLength(2);
		expect(groupSubs()).toHaveLength(2);
		inbox.close();
	});

	test("the invite subscription is also re-opened on a slow safety tick", async () => {
		const inbox = await open();
		await jest.advanceTimersByTimeAsync(10 * 60_000);
		expect(welcomeSubs().length).toBeGreaterThanOrEqual(2);
		expect(groupSubs()).toHaveLength(1); // group feeds only re-open on a real reconnect
		inbox.close();
	});

	test("nothing re-opens after the inbox is closed", async () => {
		const inbox = await open();
		inbox.close();
		const count = subs.length;
		window.dispatchEvent(new Event("online"));
		status = new Map([["wss://r", false]]);
		await jest.advanceTimersByTimeAsync(30_000);
		status = new Map([["wss://r", true]]);
		await jest.advanceTimersByTimeAsync(11 * 60_000);
		expect(subs).toHaveLength(count);
		expect(subs.every((x) => x.close.mock.calls.length > 0)).toBe(true);
	});
});

// Offline delivery: someone away for days can still join a room they were invited into, so the
// inbox can be given a longer invitation window than the default 24 hours.
describe("how old an invitation can be", () => {
	const DAY = 24 * 60 * 60;
	let inbox: { close: () => void } | undefined;

	beforeEach(() => jest.useFakeTimers());
	afterEach(() => {
		inbox?.close();
		jest.useRealTimers();
	});

	const openWith = (options?: { welcomeMaxAgeS?: number }) => {
		const subscriptions: { filter: Record<string, unknown>; onevent?: (e: NostrEvent) => void }[] = [];
		const pool: RelayPool = {
			publish: () => [],
			subscribeMany: (_relays, filter, handlers) => {
				subscriptions.push({ filter: filter as Record<string, unknown>, onevent: handlers.onevent });
				return { close: jest.fn() };
			},
		};
		const session = {
			getGroups: jest.fn(async () => []),
			joinGroup: jest.fn(async () => ({ mlsGroupId: "invited-room" })),
		} as unknown as MlsSession;
		inbox = openInbox(session, secretKeySigner(new Uint8Array(32)), ["wss://r"], {}, pool, options);
		const inviteSub = subscriptions.find((x) => (x.filter.kinds as number[])[0] === 1059);
		const deliverInvitationAged = async (ageS: number) => {
			(nip59.unwrapEvent as jest.Mock).mockReturnValue({ kind: 444, created_at: Math.floor(Date.now() / 1000) - ageS });
			inviteSub?.onevent?.({ id: `wrap-${ageS}`, kind: 1059, tags: [], content: "", pubkey: "x", sig: "", created_at: 0 } as unknown as NostrEvent);
			await jest.advanceTimersByTimeAsync(0);
		};
		return { session, inviteSub, deliverInvitationAged };
	};

	test("by default an invitation two days old is ignored", async () => {
		const { session, deliverInvitationAged } = openWith();
		await deliverInvitationAged(2 * DAY);
		expect(session.joinGroup).not.toHaveBeenCalled();
	});

	test("with a week-long window, an invitation two days old is joined", async () => {
		const { session, deliverInvitationAged } = openWith({ welcomeMaxAgeS: 7 * DAY });
		await deliverInvitationAged(2 * DAY);
		expect(session.joinGroup).toHaveBeenCalledTimes(1);
	});

	test("even with a week-long window, an invitation eight days old is ignored", async () => {
		const { session, deliverInvitationAged } = openWith({ welcomeMaxAgeS: 7 * DAY });
		await deliverInvitationAged(8 * DAY);
		expect(session.joinGroup).not.toHaveBeenCalled();
	});

	test("the invitation feed looks back far enough for a week-old invitation", () => {
		const { inviteSub } = openWith({ welcomeMaxAgeS: 7 * DAY });
		const since = inviteSub?.filter.since as number;
		// The window, plus NIP-59's two days of back-dating, plus an hour of slack.
		expect(Math.floor(Date.now() / 1000) - since).toBe(7 * DAY + 2 * DAY + 60 * 60);
	});
});

// Every invitation to a person reaches all of that person's devices, including the one that built
// the room (it reads its own account's mail). A device whose key isn't in the room is not failing.
describe("an invitation that holds none of this device's keys", () => {
	let inbox: { close: () => void } | undefined;
	afterEach(() => inbox?.close());

	const deliver = async (
		join: () => Promise<{ mlsGroupId: string }>,
		rumor: { pubkey: string; created_at: number } = { pubkey: "own", created_at: Math.floor(Date.now() / 1000) },
	) => {
		let onevent: ((e: NostrEvent) => void) | undefined;
		const pool: RelayPool = {
			publish: () => [],
			subscribeMany: (_relays, filter, handlers) => {
				if ((filter as { kinds: number[] }).kinds[0] === 1059) onevent = handlers.onevent;
				return { close: jest.fn() };
			},
		};
		const session = { getGroups: jest.fn(async () => []), joinGroup: jest.fn(join) } as unknown as MlsSession;
		const handlers = { onError: jest.fn(), onGroupJoined: jest.fn(), onInvitationForOtherDevice: jest.fn() };
		inbox = openInbox(session, secretKeySigner(new Uint8Array(32)), ["wss://r"], handlers, pool);
		(nip59.unwrapEvent as jest.Mock).mockReturnValue({ kind: 444, ...rumor });
		onevent?.({ id: "wrap-1", kind: 1059, tags: [], content: "", pubkey: "x", sig: "", created_at: 0 } as unknown as NostrEvent);
		await new Promise((r) => setTimeout(r, 0));
		return handlers;
	};

	test("is skipped quietly, not reported as a failed join", async () => {
		const handlers = await deliver(async () => {
			throw new Error('Error previewing welcome: Welcome("No matching key package was found in the key store.")');
		});
		expect(handlers.onError).not.toHaveBeenCalled();
		expect(handlers.onGroupJoined).not.toHaveBeenCalled();
	});

	test("any other failure is still reported", async () => {
		const handlers = await deliver(async () => {
			throw new Error("Missing required encoding tag");
		});
		expect(handlers.onError).toHaveBeenCalledWith("MLS_JOIN_FAILED");
	});

	test("an invitation from someone outside the room is refused quietly", async () => {
		const handlers = await deliver(
			async () => {
				throw new Error("invitation refused: the person who sent it is not in the room");
			},
			{ pubkey: "peerhex", created_at: Math.floor(Date.now() / 1000) },
		);
		expect(handlers.onError).not.toHaveBeenCalled();
		expect(handlers.onGroupJoined).not.toHaveBeenCalled();
		expect(handlers.onInvitationForOtherDevice).not.toHaveBeenCalled();
	});

	const notOurs = async () => {
		throw new Error('Error previewing welcome: Welcome("No matching key package was found in the key store.")');
	};

	test("one the other person built is reported, so this device can build a room that includes it", async () => {
		const created_at = Math.floor(Date.now() / 1000);
		const handlers = await deliver(notOurs, { pubkey: "peerhex", created_at });
		expect(handlers.onInvitationForOtherDevice).toHaveBeenCalledWith({ from: "peerhex", createdAt: created_at });
		expect(handlers.onError).not.toHaveBeenCalled();
	});

	test("one this account's own devices built is not reported", async () => {
		const handlers = await deliver(notOurs);
		expect(handlers.onInvitationForOtherDevice).not.toHaveBeenCalled();
	});

	test("a stale one is not reported", async () => {
		const handlers = await deliver(notOurs, { pubkey: "peerhex", created_at: Math.floor(Date.now() / 1000) - 10 * 24 * 3600 });
		expect(handlers.onInvitationForOtherDevice).not.toHaveBeenCalled();
	});

	test("a joined room says who built it", async () => {
		const handlers = await deliver(async () => ({ mlsGroupId: "room-1" }));
		expect(handlers.onGroupJoined).toHaveBeenCalledWith(expect.objectContaining({ mlsGroupId: "room-1", welcomeFrom: "own" }));
	});
});

// Several devices of one account: each device posts its mailbox key under its own `d` with a
// ["device", id] tag, so a person's current keys are one per device.
describe("fetchDeviceKeyPackages", () => {
	const nowSec = Math.floor(Date.now() / 1000);
	const key = (pubkey: string, createdAt: number, device: string | null, id: string): NostrEvent =>
		({
			id,
			kind: 30443,
			pubkey,
			created_at: createdAt,
			content: "",
			sig: "",
			tags: device ? [["d", device], ["device", device]] : [["d", `random-${id}`]],
		}) as unknown as NostrEvent;
	const poolWith = (events: NostrEvent[]): RelayPool => ({
		publish: () => [],
		subscribeMany: (_relays, _filter, handlers) => {
			void Promise.resolve().then(() => {
				events.forEach((e) => handlers.onevent?.(e));
				handlers.oneose?.();
			});
			return { close: jest.fn() } as unknown as ReturnType<RelayPool["subscribeMany"]>;
		},
	});
	const ids = (found: { eventJson: string }[]) => found.map((k) => (JSON.parse(k.eventJson) as { id: string }).id);

	test("returns the newest key per device of each person", async () => {
		const found = await fetchDeviceKeyPackages(
			["peer"],
			["wss://r"],
			poolWith([
				key("peer", nowSec - 50, "pc", "pc-old"),
				key("peer", nowSec - 10, "pc", "pc-new"),
				key("peer", nowSec - 20, "phone", "phone"),
			]),
			{ minCreatedAtSec: nowSec - 3600 },
		);
		expect(ids(found).sort()).toEqual(["pc-new", "phone"]);
		expect(found.every((k) => k.pubkey === "peer")).toBe(true);
	});

	test("skips this device and keys older than the limit", async () => {
		const found = await fetchDeviceKeyPackages(
			["peer", "me"],
			["wss://r"],
			poolWith([
				key("me", nowSec - 5, "this-device", "mine-here"),
				key("me", nowSec - 5, "my-phone", "mine-phone"),
				key("peer", nowSec - 7200, "peer-tablet", "too-old"),
				key("peer", nowSec - 5, "peer-pc", "peer-pc"),
			]),
			{ minCreatedAtSec: nowSec - 3600, skipDeviceId: "this-device" },
		);
		expect(ids(found).sort()).toEqual(["mine-phone", "peer-pc"]);
	});

	test("ignores a person's old-style keys once they have device keys, and uses the newest when they don't", async () => {
		const found = await fetchDeviceKeyPackages(
			["upgraded", "legacy"],
			["wss://r"],
			poolWith([
				key("upgraded", nowSec - 5, null, "upgraded-old-style"),
				key("upgraded", nowSec - 30, "dev", "upgraded-device"),
				key("legacy", nowSec - 40, null, "legacy-older"),
				key("legacy", nowSec - 20, null, "legacy-newest"),
			]),
			{ minCreatedAtSec: nowSec - 3600 },
		);
		expect(ids(found).sort()).toEqual(["legacy-newest", "upgraded-device"]);
	});
});

// Logout deletes this device's keys, so its mailbox key must stop being used to build rooms.
describe("retiring this device's mailbox key", () => {
	test("publishes a deletion of exactly this device's key", async () => {
		const published: NostrEvent[] = [];
		const pool: RelayPool = {
			publish: (_relays, event) => {
				published.push(event);
				return [Promise.resolve("ok")];
			},
			subscribeMany: () => ({ close: jest.fn() }),
		};
		const deviceId = "d".repeat(64);
		await expect(retireDeviceKeyPackage(secretKeySigner(new Uint8Array(32)), deviceId, ["wss://r"], pool)).resolves.toBe(true);
		expect(published).toHaveLength(1);
		expect(published[0]).toMatchObject({
			kind: 5,
			tags: [
				["a", `30443:own:${deviceId}`],
				["k", "30443"],
			],
		});
	});
});

// A reload replays each room's history from the relays. Re-processing an event the engine already
// finished costs a full save each (about 2,000 saves for a 1,000-message chat) and changes nothing.
describe("a reload's replay of room history", () => {
	let inbox: { close: () => void } | undefined;
	afterEach(() => inbox?.close());

	const openWith = async (alreadyProcessed: (id: string) => Promise<boolean>) => {
		let onevent: ((e: NostrEvent) => void) | undefined;
		const pool: RelayPool = {
			publish: () => [],
			subscribeMany: (_relays, filter, handlers) => {
				if ((filter as { kinds: number[] }).kinds[0] === 445) onevent = handlers.onevent;
				return { close: jest.fn() };
			},
		};
		const session = {
			getGroups: jest.fn(async () => [{ mlsGroupId: "g1", nostrGroupId: "ng1", name: "Direct message", memberPubkeys: [] }]),
			alreadyProcessed: jest.fn(alreadyProcessed),
			processMessage: jest.fn(async () => ({ type: "message", id: "x", sender: "peer", content: "hi", tags: [], createdAt: 1 })),
		} as unknown as MlsSession;
		const handlers = { onMessage: jest.fn() };
		inbox = openInbox(session, secretKeySigner(new Uint8Array(32)), ["wss://r"], handlers, pool);
		const tick = () => new Promise((r) => setTimeout(r, 0));
		await tick();
		const deliver = async (id: string) => {
			onevent?.({ id, kind: 445, tags: [["h", "ng1"]], content: "", pubkey: "x", sig: "", created_at: 0 } as unknown as NostrEvent);
			await tick();
		};
		return { session, handlers, deliver };
	};

	test("skips an event this device already finished, and processes a new one", async () => {
		const { session, handlers, deliver } = await openWith(async (id) => id === "old");
		await deliver("old");
		expect(session.processMessage).not.toHaveBeenCalled();
		await deliver("new");
		expect(session.processMessage).toHaveBeenCalledTimes(1);
		expect(handlers.onMessage).toHaveBeenCalledTimes(1);
	});

	test("if the check fails, the event is processed as before", async () => {
		const { session, deliver } = await openWith(async () => {
			throw new Error("engine busy");
		});
		await deliver("unknown");
		expect(session.processMessage).toHaveBeenCalledTimes(1);
	});
});


// Everything that needs the account's key goes through the chat signer, which may be a browser
// extension: the engine only ever hands out its mailbox unsigned.
describe("signing through the chat signer", () => {
	const acceptingPool = (published: NostrEvent[]): RelayPool => ({
		publish: (_relays, event) => {
			published.push(event);
			return [Promise.resolve("ok")];
		},
		subscribeMany: () => ({ close: jest.fn() }),
	});
	const stubSigner = (overrides: Partial<ChatSigner> = {}): ChatSigner => ({
		kind: "nip-07",
		pubkeyHex: "me",
		signEvent: jest.fn(async (t) => ({ ...t, pubkey: "me", id: "signed-kp", sig: "sig" })),
		wrapGift: jest.fn(async () => ({ id: "wrap", kind: 1059, tags: [], content: "", pubkey: "x", sig: "", created_at: 1 })),
		unwrapGift: jest.fn(),
		...overrides,
	});

	test("the mailbox is the engine's unsigned package, signed by the signer", async () => {
		const unsigned = { kind: 30443, tags: [["d", "dev"]], content: "kp-bytes", created_at: 123, pubkey: "me" };
		const session = { createUnsignedKeyPackage: jest.fn(async () => JSON.stringify(unsigned)) } as unknown as MlsSession;
		const signer = stubSigner();
		const published: NostrEvent[] = [];

		await expect(publishKeyPackage(session, signer, ["wss://r"], acceptingPool(published))).resolves.toBe(true);
		expect(signer.signEvent).toHaveBeenCalledWith({ kind: 30443, tags: [["d", "dev"]], content: "kp-bytes", created_at: 123 });
		expect(published).toEqual([expect.objectContaining({ id: "signed-kp", content: "kp-bytes", pubkey: "me" })]);
	});

	test("a mailbox signed by a different account is never published", async () => {
		const session = {
			createUnsignedKeyPackage: jest.fn(async () => JSON.stringify({ kind: 30443, tags: [], content: "", created_at: 1, pubkey: "me" })),
		} as unknown as MlsSession;
		const signer = stubSigner({ signEvent: jest.fn(async (t) => ({ ...t, pubkey: "someone-else", id: "x", sig: "s" })) });
		const published: NostrEvent[] = [];

		await expect(publishKeyPackage(session, signer, ["wss://r"], acceptingPool(published))).rejects.toThrow(/different account/);
		expect(published).toHaveLength(0);
	});

	test("an invitation is sealed and wrapped by the signer", async () => {
		const signer = stubSigner();
		const published: NostrEvent[] = [];
		const rumor = { kind: 444, content: "welcome", tags: [], created_at: 1 };

		await expect(sendWelcome(JSON.stringify(rumor), "peerhex", signer, ["wss://r"], acceptingPool(published))).resolves.toBe(true);
		expect(signer.wrapGift).toHaveBeenCalledWith(rumor, "peerhex");
		expect(published).toEqual([expect.objectContaining({ id: "wrap", kind: 1059 })]);
	});

	test("an invitation the extension refused is kept, reported, and opened on retry", async () => {
		let onevent: ((e: NostrEvent) => void) | undefined;
		const pool: RelayPool = {
			publish: () => [],
			subscribeMany: (_relays, filter, handlers) => {
				if ((filter as { kinds: number[] }).kinds[0] === 1059) onevent = handlers.onevent;
				return { close: jest.fn() };
			},
		};
		const session = {
			getGroups: jest.fn(async () => []),
			joinGroup: jest.fn(async () => ({ mlsGroupId: "room-1" })),
		} as unknown as MlsSession;
		const unwrapGift = jest
			.fn()
			.mockRejectedValueOnce(new SignerRefusedError("denied"))
			.mockResolvedValue({ kind: 444, pubkey: "peer", created_at: Math.floor(Date.now() / 1000), content: "", tags: [], id: "r" });
		const handlers = { onError: jest.fn(), onGroupJoined: jest.fn(), onSignerRefused: jest.fn() };
		const inbox = openInbox(session, stubSigner({ unwrapGift }), ["wss://r"], handlers, pool);
		const tick = () => new Promise((r) => setTimeout(r, 0));

		onevent?.({ id: "wrap-1", kind: 1059, tags: [], content: "", pubkey: "x", sig: "", created_at: 0 } as unknown as NostrEvent);
		await tick();
		expect(handlers.onSignerRefused).toHaveBeenCalledWith(expect.any(SignerRefusedError));
		expect(session.joinGroup).not.toHaveBeenCalled();
		expect(handlers.onError).not.toHaveBeenCalled();

		inbox.retryRefused();
		await tick();
		expect(session.joinGroup).toHaveBeenCalledWith(expect.any(String), "wrap-1");
		expect(handlers.onGroupJoined).toHaveBeenCalledTimes(1);
		inbox.close();
	});
});

// A reload replays days of gift wraps. Each was opened once already; opening it again costs two
// extension round trips for a NIP-07 login and changes nothing.
describe("remembering opened invitations", () => {
	const nowS = () => Math.floor(Date.now() / 1000);
	const memoryCache = () => {
		const records = new Map<string, unknown>();
		return {
			records,
			get: jest.fn(async (id: string) => records.get(id) as never),
			put: jest.fn(async (id: string, _createdAt: number, rumor: unknown) => {
				records.set(id, rumor);
			}),
			prune: jest.fn(async () => {}),
		};
	};
	const openWithCache = (unwrapGift: jest.Mock, cache: ReturnType<typeof memoryCache>) => {
		let onevent: ((e: NostrEvent) => void) | undefined;
		const pool: RelayPool = {
			publish: () => [],
			subscribeMany: (_relays, filter, handlers) => {
				if ((filter as { kinds: number[] }).kinds[0] === 1059) onevent = handlers.onevent;
				return { close: jest.fn() };
			},
		};
		const session = {
			getGroups: jest.fn(async () => []),
			joinGroup: jest.fn(async () => ({ mlsGroupId: "room-1" })),
		} as unknown as MlsSession;
		const signer: ChatSigner = {
			kind: "nip-07",
			pubkeyHex: "me",
			signEvent: jest.fn(),
			wrapGift: jest.fn(),
			unwrapGift,
		};
		const inbox = openInbox(session, signer, ["wss://r"], {}, pool, { unwrapCache: cache });
		const deliver = async (id: string) => {
			onevent?.({ id, kind: 1059, tags: [], content: "", pubkey: "x", sig: "", created_at: nowS() } as unknown as NostrEvent);
			await new Promise((r) => setTimeout(r, 0));
		};
		return { inbox, session, deliver };
	};

	test("an invitation opened once is not opened again on the next load, and joins the same way", async () => {
		const cache = memoryCache();
		const invitation = { kind: 444, pubkey: "peer", created_at: nowS(), content: "welcome", tags: [], id: "r" };
		const unwrapGift = jest.fn(async () => invitation);

		const first = openWithCache(unwrapGift, cache);
		await first.deliver("wrap-1");
		first.inbox.close();
		const second = openWithCache(unwrapGift, cache);
		await second.deliver("wrap-1");
		second.inbox.close();

		expect(unwrapGift).toHaveBeenCalledTimes(1);
		expect(second.session.joinGroup).toHaveBeenCalledWith(JSON.stringify(invitation), "wrap-1");
	});

	test("a wrap that isn't ours, or isn't an invitation, is remembered without its content", async () => {
		const cache = memoryCache();
		const unwrapGift = jest
			.fn()
			.mockRejectedValueOnce(new Error("invalid MAC"))
			.mockResolvedValueOnce({ kind: 14, pubkey: "friend", created_at: nowS(), content: "private DM", tags: [], id: "d" });
		const { inbox, deliver } = openWithCache(unwrapGift, cache);
		await deliver("someone-elses");
		await deliver("a-dm");
		inbox.close();

		expect(cache.records.get("someone-elses")).toBeNull();
		expect(cache.records.get("a-dm")).toBeNull();
	});

	test("a refusal is never remembered, so the invitation is opened once permission is given", async () => {
		const cache = memoryCache();
		const unwrapGift = jest.fn().mockRejectedValueOnce(new SignerRefusedError("denied"));
		const { inbox, deliver } = openWithCache(unwrapGift, cache);
		await deliver("wrap-1");
		inbox.close();

		expect(cache.put).not.toHaveBeenCalled();
	});

	test("records older than the invitation feed's window are dropped when the inbox opens", () => {
		const cache = memoryCache();
		const { inbox } = openWithCache(jest.fn(), cache);
		inbox.close();
		expect(cache.prune).toHaveBeenCalledWith(expect.any(Number));
		const since = (cache.prune.mock.calls[0] as unknown as [number])[0];
		expect(nowS() - since).toBeGreaterThan(2 * 24 * 60 * 60);
	});
});

// A device clock minutes off made the other side drop every invitation as stale (prod, 2026-12-16).
describe("a device clock that is off by minutes", () => {
	const acceptingPool: RelayPool = {
		publish: () => [Promise.resolve("ok")],
		subscribeMany: () => ({ close: jest.fn() }),
	};
	const stubSigner = (): ChatSigner => ({
		kind: "nip-07",
		pubkeyHex: "me",
		signEvent: jest.fn(async (t) => ({ ...t, pubkey: "me", id: "signed-kp", sig: "sig" })),
		wrapGift: jest.fn(async () => ({ id: "wrap", kind: 1059, tags: [], content: "", pubkey: "x", sig: "", created_at: 1 })),
		unwrapGift: jest.fn(),
	});

	test("a mailbox is made only after this device has measured the server's time", async () => {
		let answer: (ms: number) => void = () => {};
		__resetServerClockForTest({ fetchNowMs: () => new Promise<number>((r) => (answer = r)) });
		const session = {
			createUnsignedKeyPackage: jest.fn(async () => JSON.stringify({ kind: 30443, tags: [], content: "", created_at: 1, pubkey: "me" })),
		} as unknown as MlsSession;

		const published = publishKeyPackage(session, stubSigner(), ["wss://r"], acceptingPool);
		await Promise.resolve();
		expect(session.createUnsignedKeyPackage).not.toHaveBeenCalled();

		answer(Date.now() + 300_000);
		await published;
		expect(session.createUnsignedKeyPackage).toHaveBeenCalledTimes(1);
	});

	describe("judged on arrival", () => {
		let inbox: { close: () => void } | undefined;
		beforeEach(() => jest.useFakeTimers());
		afterEach(() => {
			inbox?.close();
			jest.useRealTimers();
		});

		test("an invitation sent just now is joined when this clock runs fast", async () => {
			__setServerClockOffsetForTest(-300_000);
			let onevent: ((e: NostrEvent) => void) | undefined;
			const pool: RelayPool = {
				publish: () => [],
				subscribeMany: (_relays, filter, handlers) => {
					if ((filter as { kinds: number[] }).kinds[0] === 1059) onevent = handlers.onevent;
					return { close: jest.fn() };
				},
			};
			const session = {
				getGroups: jest.fn(async () => []),
				joinGroup: jest.fn(async () => ({ mlsGroupId: "room" })),
			} as unknown as MlsSession;
			inbox = openInbox(session, secretKeySigner(new Uint8Array(32)), ["wss://r"], {}, pool, { welcomeMaxAgeS: 180 });
			const trueNowS = Math.floor(Date.now() / 1000) - 300;
			(nip59.unwrapEvent as jest.Mock).mockReturnValue({ kind: 444, created_at: trueNowS });

			onevent?.({ id: "wrap-now", kind: 1059, tags: [], content: "", pubkey: "x", sig: "", created_at: 0 } as unknown as NostrEvent);
			await jest.advanceTimersByTimeAsync(0);

			expect(session.joinGroup).toHaveBeenCalledTimes(1);
		});
	});
});
