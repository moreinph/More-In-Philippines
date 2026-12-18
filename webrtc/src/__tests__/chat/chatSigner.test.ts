/**
 * The chat signer: everything chat needs a key for (signing, sealing and opening invitations),
 * for both a private-key login and a NIP-07 extension. The interop cases run the REAL
 * nostr-tools NIP-59 against our extension path, so "an extension user and a private-key user
 * can open each other's invitations" is proven rather than assumed.
 */
import {
	finalizeEvent,
	generateSecretKey,
	getPublicKey,
	nip19,
	nip44,
	nip59,
	verifyEvent,
	type EventTemplate,
	type Event as NostrEvent,
} from "nostr-tools";

let accountInfo: Record<string, unknown> = {};
jest.mock("../../components/Utils/AuthContext", () => ({ getNamespacedAccountInfo: jest.fn(() => accountInfo) }));

let extensionSignerEnabled = true;
jest.mock("../../config/api", () => ({
	...jest.requireActual("../../config/api"),
	get CHAT_EXTENSION_SIGNER() {
		return extensionSignerEnabled;
	},
}));

import {
	EXTENSION_CALL_TIMEOUT_MS,
	SignerRefusedError,
	extensionSigner,
	secretKeySigner,
} from "../../components/Utils/chatSigner";
import {
	chatIdentityHex,
	chatUnavailableText,
	currentChatSigner,
	getChatSigner,
	hasChatKey,
	resetChatSigner,
	signerUnavailableMessage,
} from "../../components/Utils/chatSignerAccount";
import { useTokenState } from "../../components/States/AuthStates";

/** A NIP-07 provider backed by a real key, doing exactly what nos2x's background.js does. */
function fakeExtension(sk: Uint8Array) {
	return {
		getPublicKey: jest.fn(async () => getPublicKey(sk)),
		signEvent: jest.fn(async (t: EventTemplate) => finalizeEvent(t, sk)),
		nip44: {
			encrypt: jest.fn(async (peer: string, plaintext: string) =>
				nip44.encrypt(plaintext, nip44.getConversationKey(sk, peer)),
			),
			decrypt: jest.fn(async (peer: string, ciphertext: string) =>
				nip44.decrypt(ciphertext, nip44.getConversationKey(sk, peer)),
			),
		},
	};
}

const welcomeRumor = { kind: 444, content: "mls-welcome-bytes", tags: [["e", "kp-id"]], created_at: 1_700_000_000 };

afterEach(() => {
	accountInfo = {};
	extensionSignerEnabled = true;
	useTokenState.setState({ accessToken: null, npub: null, authContext: null });
	delete (window as Window & { nostr?: unknown }).nostr;
	resetChatSigner();
	jest.useRealTimers();
});

describe("secretKeySigner", () => {
	test("signs as the key's own pubkey", async () => {
		const sk = generateSecretKey();
		const signer = secretKeySigner(sk);
		expect(signer.kind).toBe("nsec");
		expect(signer.pubkeyHex).toBe(getPublicKey(sk));
		const signed = await signer.signEvent({ kind: 30443, content: "kp", tags: [], created_at: 1 });
		expect(signed.pubkey).toBe(getPublicKey(sk));
		expect(verifyEvent(signed)).toBe(true);
	});

	test("a wrap it seals opens with nostr-tools, and it opens nostr-tools' wraps", async () => {
		const aliceSk = generateSecretKey();
		const bobSk = generateSecretKey();
		const alice = secretKeySigner(aliceSk);
		const bob = secretKeySigner(bobSk);

		const wrap = await alice.wrapGift(welcomeRumor, bob.pubkeyHex);
		expect(nip59.unwrapEvent(wrap, bobSk)).toMatchObject({ ...welcomeRumor, pubkey: alice.pubkeyHex });

		const fromLibrary = nip59.wrapEvent(welcomeRumor, aliceSk, bob.pubkeyHex);
		await expect(bob.unwrapGift(fromLibrary)).resolves.toMatchObject({ ...welcomeRumor, pubkey: alice.pubkeyHex });
	});

	test("a wrap meant for someone else rejects with a plain error, not a refusal", async () => {
		const wrap = nip59.wrapEvent(welcomeRumor, generateSecretKey(), getPublicKey(generateSecretKey()));
		const err = await secretKeySigner(generateSecretKey()).unwrapGift(wrap).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(SignerRefusedError);
	});
});

describe("extensionSigner", () => {
	test("returns the extension's own signed event verbatim", async () => {
		const sk = generateSecretKey();
		const ext = fakeExtension(sk);
		const signer = extensionSigner(ext, getPublicKey(sk));
		const signed = await signer.signEvent({ kind: 30443, content: "kp", tags: [], created_at: 1 });
		expect(signed).toBe(await ext.signEvent.mock.results[0].value);
		expect(signer.kind).toBe("nip-07");
	});

	test("an extension user's invitation opens for a private-key user", async () => {
		const extSk = generateSecretKey();
		const bobSk = generateSecretKey();
		const ext = fakeExtension(extSk);
		const signer = extensionSigner(ext, getPublicKey(extSk));

		const wrap = await signer.wrapGift(welcomeRumor, getPublicKey(bobSk));

		expect(wrap.kind).toBe(1059);
		expect(wrap.pubkey).not.toBe(getPublicKey(extSk)); // the outer wrap hides the sender
		expect(nip59.unwrapEvent(wrap, bobSk)).toMatchObject({ ...welcomeRumor, pubkey: getPublicKey(extSk) });
		expect(ext.nip44.encrypt).toHaveBeenCalledTimes(1);
		expect(ext.signEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: 13, tags: [] }));
	});

	test("a private-key user's invitation opens for an extension user", async () => {
		const aliceSk = generateSecretKey();
		const extSk = generateSecretKey();
		const ext = fakeExtension(extSk);
		const signer = extensionSigner(ext, getPublicKey(extSk));

		const wrap = nip59.wrapEvent(welcomeRumor, aliceSk, getPublicKey(extSk));

		await expect(signer.unwrapGift(wrap)).resolves.toMatchObject({ ...welcomeRumor, pubkey: getPublicKey(aliceSk) });
		expect(ext.nip44.decrypt).toHaveBeenCalledTimes(2);
	});

	test("a forged seal is rejected as not-for-us, not as a refusal", async () => {
		const aliceSk = generateSecretKey();
		const extSk = generateSecretKey();
		const rumor = nip59.createRumor(welcomeRumor, aliceSk);
		const seal = { ...nip59.createSeal(rumor, aliceSk, getPublicKey(extSk)), sig: "00".repeat(64) } as NostrEvent;
		const wrap = nip59.createWrap(seal, getPublicKey(extSk));

		const err = await extensionSigner(fakeExtension(extSk), getPublicKey(extSk))
			.unwrapGift(wrap)
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(SignerRefusedError);
	});

	test("a request the extension rejects becomes a SignerRefusedError", async () => {
		const sk = generateSecretKey();
		const ext = fakeExtension(sk);
		ext.nip44.decrypt.mockRejectedValueOnce(new Error("nos2x: denied"));
		const wrap = nip59.wrapEvent(welcomeRumor, generateSecretKey(), getPublicKey(sk));

		const err = await extensionSigner(ext, getPublicKey(sk))
			.unwrapGift(wrap)
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SignerRefusedError);
		expect((err as SignerRefusedError).reason).toBe("denied");
	});

	test("an oversized gift wrap is rejected before calling the extension and does not pause the signer", async () => {
		const sk = generateSecretKey();
		const ext = fakeExtension(sk);
		const pausedChanges: boolean[] = [];
		const signer = extensionSigner(ext, getPublicKey(sk), { onPausedChange: (p) => pausedChanges.push(p) });
		const oversizedWrap = {
			...nip59.wrapEvent(welcomeRumor, generateSecretKey(), getPublicKey(sk)),
			content: "A".repeat(109_324),
		};

		const err = await signer.unwrapGift(oversizedWrap).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(SignerRefusedError);
		expect(ext.nip44.decrypt).not.toHaveBeenCalled();
		expect(signer.paused).toBe(false);
		expect(pausedChanges).toEqual([]);

		// Subsequent valid calls continue working without needing resume().
		const validWrap = nip59.wrapEvent(welcomeRumor, generateSecretKey(), getPublicKey(sk));
		await expect(signer.unwrapGift(validWrap)).resolves.toMatchObject(welcomeRumor);
	});

	test("a NIP-44 decryption error on a bad wrap does not pause the extension signer", async () => {
		const sk = generateSecretKey();
		const otherSk = generateSecretKey();
		const ext = fakeExtension(sk);
		const pausedChanges: boolean[] = [];
		const signer = extensionSigner(ext, getPublicKey(sk), { onPausedChange: (p) => pausedChanges.push(p) });
		// Wrap encrypted for a different recipient causes nip44.decrypt to throw "invalid MAC".
		const wrongRecipientWrap = nip59.wrapEvent(welcomeRumor, generateSecretKey(), getPublicKey(otherSk));

		const err = await signer.unwrapGift(wrongRecipientWrap).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(SignerRefusedError);
		expect(signer.paused).toBe(false);
		expect(pausedChanges).toEqual([]);

		// Also verify extension-prefixed payload/MAC errors (like nos2x-fox) stay non-refusal errors.
		ext.nip44.decrypt.mockRejectedValueOnce(new Error("nos2x-fox: invalid payload length: 109324"));
		const wrap = nip59.wrapEvent(welcomeRumor, generateSecretKey(), getPublicKey(sk));
		const extErr = await signer.unwrapGift(wrap).catch((e: unknown) => e);
		expect(extErr).toBeInstanceOf(Error);
		expect(extErr).not.toBeInstanceOf(SignerRefusedError);
		expect(signer.paused).toBe(false);

		// Subsequent signEvent/unwrapGift still succeeds.
		await expect(signer.unwrapGift(wrap)).resolves.toMatchObject(welcomeRumor);
	});

	test("runs one extension request at a time", async () => {
		const sk = generateSecretKey();
		const ext = fakeExtension(sk);
		let release: () => void = () => {};
		ext.signEvent.mockImplementationOnce(
			(t: EventTemplate) => new Promise((resolve) => (release = () => resolve(finalizeEvent(t, sk)))),
		);
		const signer = extensionSigner(ext, getPublicKey(sk));

		const first = signer.signEvent({ kind: 1, content: "a", tags: [], created_at: 1 });
		const second = signer.signEvent({ kind: 1, content: "b", tags: [], created_at: 1 });
		await Promise.resolve();
		await Promise.resolve();
		expect(ext.signEvent).toHaveBeenCalledTimes(1);

		release();
		await first;
		await second;
		expect(ext.signEvent).toHaveBeenCalledTimes(2);
	});

	test("an unanswered prompt times out, and nothing queued behind it hangs", async () => {
		jest.useFakeTimers();
		const sk = generateSecretKey();
		const ext = fakeExtension(sk);
		ext.signEvent.mockImplementationOnce(() => new Promise(() => {}));
		const signer = extensionSigner(ext, getPublicKey(sk));

		const stuck = signer.signEvent({ kind: 1, content: "a", tags: [], created_at: 1 }).catch((e: unknown) => e);
		const next = signer.signEvent({ kind: 1, content: "b", tags: [], created_at: 1 }).catch((e: unknown) => e);
		await jest.advanceTimersByTimeAsync(EXTENSION_CALL_TIMEOUT_MS);

		const err = await stuck;
		expect(err).toBeInstanceOf(SignerRefusedError);
		expect((err as SignerRefusedError).reason).toBe("timeout");
		expect(await next).toBeInstanceOf(SignerRefusedError);
	});

	// Chat retries on timers (mailbox refresh, invitation sends). After a "Deny", each retry would
	// open a new prompt every few seconds; instead nothing reaches the extension until Try again.
	test("after a refusal, requests fail without prompting until resumed", async () => {
		const sk = generateSecretKey();
		const ext = fakeExtension(sk);
		ext.signEvent.mockRejectedValueOnce(new Error("denied"));
		const pausedChanges: boolean[] = [];
		const signer = extensionSigner(ext, getPublicKey(sk), { onPausedChange: (p) => pausedChanges.push(p) });
		const template = { kind: 1, content: "a", tags: [], created_at: 1 };

		await expect(signer.signEvent(template)).rejects.toBeInstanceOf(SignerRefusedError);
		await expect(signer.signEvent(template)).rejects.toBeInstanceOf(SignerRefusedError);
		expect(ext.signEvent).toHaveBeenCalledTimes(1);
		expect(signer.paused).toBe(true);

		signer.resume();
		await expect(signer.signEvent(template)).resolves.toMatchObject({ content: "a" });
		expect(ext.signEvent).toHaveBeenCalledTimes(2);
		expect(pausedChanges).toEqual([true, false]);
	});
});

describe("pausing and resuming for the signed-in account", () => {
	test("a refusal pauses chat's signer for every subscriber, and resumeChatSigner un-pauses it", async () => {
		const { subscribeChatSignerPaused, resumeChatSigner, isChatSignerPaused } = await import(
			"../../components/Utils/chatSignerAccount"
		);
		const sk = generateSecretKey();
		accountInfo = { signerType: "nip-07", pubkey: getPublicKey(sk) };
		const ext = fakeExtension(sk);
		ext.signEvent.mockRejectedValueOnce(new Error("denied"));
		(window as unknown as { nostr?: unknown }).nostr = ext;
		const seen: boolean[] = [];
		const unsubscribe = subscribeChatSignerPaused((p) => seen.push(p));

		const result = await getChatSigner();
		if (!result.ok) throw new Error("expected a signer");
		await expect(result.signer.signEvent({ kind: 1, content: "", tags: [], created_at: 1 })).rejects.toBeInstanceOf(
			SignerRefusedError,
		);
		expect(isChatSignerPaused()).toBe(true);

		resumeChatSigner();
		expect(isChatSignerPaused()).toBe(false);
		expect(seen).toEqual([true, false]);
		unsubscribe();
	});
});

describe("getChatSigner", () => {
	const nsecAccount = (sk: Uint8Array) => ({ signerType: "nsec", nsec: nip19.nsecEncode(sk), pubkey: getPublicKey(sk) });
	const extensionAccount = (sk: Uint8Array) => ({ signerType: "nip-07", pubkey: getPublicKey(sk) });
	const installExtension = (provider: unknown) => {
		(window as unknown as { nostr?: unknown }).nostr = provider;
	};

	test("a private-key login gets the private-key signer", async () => {
		const sk = generateSecretKey();
		accountInfo = nsecAccount(sk);
		const result = await getChatSigner();
		expect(result.ok && result.signer.kind).toBe("nsec");
		expect(result.ok && result.signer.pubkeyHex).toBe(getPublicKey(sk));
	});

	test("an extension login gets the extension signer, the same instance every time", async () => {
		const sk = generateSecretKey();
		accountInfo = extensionAccount(sk);
		installExtension(fakeExtension(sk));
		const first = await getChatSigner();
		const second = await getChatSigner();
		expect(first.ok && first.signer.kind).toBe("nip-07");
		expect(first.ok && second.ok && first.signer === second.signer).toBe(true);
	});

	test.each([
		["no extension installed", "NO_EXTENSION", () => undefined],
		["an extension without NIP-44", "EXTENSION_NO_NIP44", (sk: Uint8Array) => ({ ...fakeExtension(sk), nip44: undefined })],
		["an extension set to another account", "EXTENSION_WRONG_ACCOUNT", () => fakeExtension(generateSecretKey())],
	])("%s is reported as %s", async (_name, reason, provider) => {
		const sk = generateSecretKey();
		accountInfo = extensionAccount(sk);
		installExtension(provider(sk));
		await expect(getChatSigner()).resolves.toEqual({ ok: false, reason });
	});

	test("the build switch turns extension chat off", async () => {
		const sk = generateSecretKey();
		extensionSignerEnabled = false;
		accountInfo = extensionAccount(sk);
		installExtension(fakeExtension(sk));
		await expect(getChatSigner()).resolves.toEqual({ ok: false, reason: "DISABLED" });
	});

	test("a session with no key at all (MIL - Offline bridge)", async () => {
		accountInfo = { signerType: "vd-bridge", pubkey: getPublicKey(generateSecretKey()) };
		await expect(getChatSigner()).resolves.toEqual({ ok: false, reason: "NO_KEY" });
	});

	test("a corrupt stored nsec", async () => {
		accountInfo = { signerType: "nsec", nsec: "nsec1notakey" };
		await expect(getChatSigner()).resolves.toEqual({ ok: false, reason: "INVALID_NSEC" });
	});

	test("refuses private-key signer when stored key belongs to a different account than the session npub", async () => {
		const lawyerSk = generateSecretKey();
		const otherSk = generateSecretKey();
		useTokenState.setState({ npub: nip19.npubEncode(getPublicKey(lawyerSk)), authContext: "lawyer" });
		accountInfo = nsecAccount(otherSk);

		await expect(getChatSigner()).resolves.toEqual({ ok: false, reason: "ACCOUNT_MISMATCH" });
		expect(chatIdentityHex()).toBeNull();
		expect(currentChatSigner()).toBeNull();
		expect(signerUnavailableMessage("ACCOUNT_MISMATCH")).toMatch(/doesn't match/i);
		expect(chatUnavailableText("SIGNER_ACCOUNT_MISMATCH")).toBe(signerUnavailableMessage("ACCOUNT_MISMATCH"));
	});

	test("refuses extension signer when stored accountInfo belongs to a different account than the session npub", async () => {
		const lawyerSk = generateSecretKey();
		const otherSk = generateSecretKey();
		useTokenState.setState({ npub: nip19.npubEncode(getPublicKey(lawyerSk)), authContext: "lawyer" });
		accountInfo = extensionAccount(otherSk);
		installExtension(fakeExtension(otherSk));

		await expect(getChatSigner()).resolves.toEqual({ ok: false, reason: "ACCOUNT_MISMATCH" });
		expect(chatIdentityHex()).toBeNull();
	});

	test("accepts private-key signer when stored key matches the session npub", async () => {
		const lawyerSk = generateSecretKey();
		const pubkey = getPublicKey(lawyerSk);
		useTokenState.setState({ npub: nip19.npubEncode(pubkey), authContext: "lawyer" });
		accountInfo = nsecAccount(lawyerSk);

		const result = await getChatSigner();
		expect(result.ok && result.signer.pubkeyHex).toBe(pubkey);
		expect(chatIdentityHex()).toBe(pubkey);
	});
});

describe("chatIdentityHex", () => {
	test("private-key login: derived from the key", () => {
		const sk = generateSecretKey();
		accountInfo = { signerType: "nsec", nsec: nip19.nsecEncode(sk) };
		expect(chatIdentityHex()).toBe(getPublicKey(sk));
	});

	test("extension login: the stored pubkey", () => {
		const hex = getPublicKey(generateSecretKey());
		accountInfo = { signerType: "nip-07", pubkey: hex };
		expect(chatIdentityHex()).toBe(hex);
	});

	test("extension login with extension chat switched off: none", () => {
		extensionSignerEnabled = false;
		accountInfo = { signerType: "nip-07", pubkey: getPublicKey(generateSecretKey()) };
		expect(chatIdentityHex()).toBeNull();
	});

	test("no session: none", () => {
		expect(chatIdentityHex()).toBeNull();
	});
});

// The render-time gate: true whenever chat should try to start. It never decodes the nsec, so a
// bad stored key still reaches the chat line, which reports INVALID_NSEC exactly as before.
describe("hasChatKey", () => {
	test.each([
		["a stored nsec, even one that won't decode", { signerType: "nsec", nsec: "nsec1notakey" }, true],
		["an extension login", { signerType: "nip-07", pubkey: "e".repeat(64) }, true],
		["an extension login without a usable pubkey", { signerType: "nip-07", pubkey: "abc" }, false],
		["no key at all", { signerType: "nsec" }, false],
	])("%s", (_name, info, expected) => {
		accountInfo = info;
		expect(hasChatKey()).toBe(expected);
	});

	test("an extension login with extension chat switched off", () => {
		extensionSignerEnabled = false;
		accountInfo = { signerType: "nip-07", pubkey: "e".repeat(64) };
		expect(hasChatKey()).toBe(false);
	});
});

// Logout uses this: it must never wait on an extension prompt or a locked extension.
describe("currentChatSigner", () => {
	test("private-key login: the signer, straight from the stored key", () => {
		const sk = generateSecretKey();
		accountInfo = { signerType: "nsec", nsec: nip19.nsecEncode(sk) };
		expect(currentChatSigner()?.pubkeyHex).toBe(getPublicKey(sk));
	});

	test("extension login: only the signer chat already set up, without asking the extension", async () => {
		const sk = generateSecretKey();
		accountInfo = { signerType: "nip-07", pubkey: getPublicKey(sk) };
		const ext = fakeExtension(sk);
		(window as unknown as { nostr?: unknown }).nostr = ext;

		expect(currentChatSigner()).toBeNull();
		expect(ext.getPublicKey).not.toHaveBeenCalled();

		const result = await getChatSigner();
		expect(result.ok && currentChatSigner() === result.signer).toBe(true);
	});
});

// Extensions add `window.nostr` while the page loads; chat can start before that on a fresh load.
test("an extension that appears while the page is still loading is found", async () => {
	const sk = generateSecretKey();
	accountInfo = { signerType: "nip-07", pubkey: getPublicKey(sk) };
	const readyState = jest.spyOn(document, "readyState", "get").mockReturnValue("loading");
	try {
		const pending = getChatSigner();
		(window as unknown as { nostr?: unknown }).nostr = fakeExtension(sk);
		readyState.mockReturnValue("complete");
		window.dispatchEvent(new Event("load"));
		const result = await pending;
		expect(result.ok && result.signer.kind).toBe("nip-07");
	} finally {
		readyState.mockRestore();
	}
});
