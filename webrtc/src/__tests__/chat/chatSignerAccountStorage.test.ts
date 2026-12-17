// Unmocked storage-to-signer integration tests: verifies how chatSignerAccount interacts with
// real AuthContext localStorage/sessionStorage when multiple accounts share one browser.
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { useTokenState } from "../../components/States/AuthStates";
import { setActiveAuthContext, setNamespacedAccountInfo } from "../../components/Utils/AuthContext";
import {
	chatIdentityHex,
	currentChatSigner,
	getChatSigner,
	hasChatKey,
	hasChatKeyMismatch,
	resetChatSigner,
} from "../../components/Utils/chatSignerAccount";

const fakeExtension = (sk: Uint8Array) => ({
	getPublicKey: jest.fn(async () => getPublicKey(sk)),
	signEvent: jest.fn(),
	nip44: { encrypt: jest.fn(), decrypt: jest.fn() },
});

describe("chatSignerAccount with real AuthContext storage", () => {
	const lawyerSk = generateSecretKey();
	const lawyerHex = getPublicKey(lawyerSk);
	const lawyerNpub = nip19.npubEncode(lawyerHex);
	const lawyerNsec = nip19.nsecEncode(lawyerSk);

	const clientSk = generateSecretKey();
	const clientHex = getPublicKey(clientSk);
	const clientNsec = nip19.nsecEncode(clientSk);

	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
		useTokenState.setState({ accessToken: null, npub: null, authContext: null });
		delete (window as Window & { nostr?: unknown }).nostr;
		resetChatSigner();
	});

	test("Case 1 (activeContext null): lawyer session with no accountInfo.lawyer and client in legacy accountInfo refuses to sign as client", async () => {
		setNamespacedAccountInfo("client", { pubkey: clientHex, signerType: "nsec", nsec: clientNsec });
		sessionStorage.clear();
		useTokenState.setState({ npub: lawyerNpub, authContext: null });

		await expect(getChatSigner()).resolves.toEqual({ ok: false, reason: "ACCOUNT_MISMATCH" });
		expect(chatIdentityHex()).toBeNull();
		expect(currentChatSigner()).toBeNull();
		expect(hasChatKey()).toBe(false);
		expect(hasChatKeyMismatch()).toBe(true);
	});

	test("Case 2 (activeContext lawyer): lawyer session with no accountInfo.lawyer and client in legacy accountInfo refuses to sign as client", async () => {
		setNamespacedAccountInfo("client", { pubkey: clientHex, signerType: "nsec", nsec: clientNsec });
		setActiveAuthContext("lawyer");
		useTokenState.setState({ npub: lawyerNpub, authContext: "lawyer" });

		await expect(getChatSigner()).resolves.toEqual({ ok: false, reason: "ACCOUNT_MISMATCH" });
		expect(chatIdentityHex()).toBeNull();
		expect(currentChatSigner()).toBeNull();
		expect(hasChatKey()).toBe(false);
		expect(hasChatKeyMismatch()).toBe(true);
	});

	test("Case 4 (AFTER state): matching accountInfo.lawyer signs as lawyer even while legacy accountInfo holds client, for both null and lawyer activeContext", async () => {
		setNamespacedAccountInfo("lawyer", { pubkey: lawyerHex, signerType: "nsec", nsec: lawyerNsec });
		setNamespacedAccountInfo("client", { pubkey: clientHex, signerType: "nsec", nsec: clientNsec });

		// Fresh tab: activeContext null
		sessionStorage.clear();
		useTokenState.setState({ npub: lawyerNpub, authContext: null });
		const freshRes = await getChatSigner();
		expect(freshRes.ok && freshRes.signer.pubkeyHex).toBe(lawyerHex);
		expect(chatIdentityHex()).toBe(lawyerHex);
		expect(hasChatKey()).toBe(true);
		expect(hasChatKeyMismatch()).toBe(false);

		// Login tab: activeContext lawyer
		setActiveAuthContext("lawyer");
		useTokenState.setState({ npub: lawyerNpub, authContext: "lawyer" });
		const loginRes = await getChatSigner();
		expect(loginRes.ok && loginRes.signer.pubkeyHex).toBe(lawyerHex);
		expect(hasChatKeyMismatch()).toBe(false);
	});

	test("Case 7a (NIP-07): missing accountInfo.lawyer with client nip-07 in legacy accountInfo returns ACCOUNT_MISMATCH", async () => {
		setNamespacedAccountInfo("client", { pubkey: clientHex, signerType: "nip-07" });
		setActiveAuthContext("lawyer");
		useTokenState.setState({ npub: lawyerNpub, authContext: "lawyer" });
		(window as Window & { nostr?: unknown }).nostr = fakeExtension(clientSk);

		await expect(getChatSigner()).resolves.toEqual({ ok: false, reason: "ACCOUNT_MISMATCH" });
		expect(chatIdentityHex()).toBeNull();
		expect(hasChatKey()).toBe(false);
		expect(hasChatKeyMismatch()).toBe(true);
	});

	test("Case 7b (NIP-07): matching accountInfo.lawyer nip-07 with extension switched to another account returns EXTENSION_WRONG_ACCOUNT", async () => {
		setNamespacedAccountInfo("lawyer", { pubkey: lawyerHex, signerType: "nip-07" });
		setActiveAuthContext("lawyer");
		useTokenState.setState({ npub: lawyerNpub, authContext: "lawyer" });
		(window as Window & { nostr?: unknown }).nostr = fakeExtension(clientSk);

		await expect(getChatSigner()).resolves.toEqual({ ok: false, reason: "EXTENSION_WRONG_ACCOUNT" });
	});
});
