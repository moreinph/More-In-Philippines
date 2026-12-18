/**
 * Picks the chat signer for the signed-in account, or says why there is none. The reason is what
 * the person sees instead of chat: their Nostr extension isn't available, is too old for
 * encrypted chat (no NIP-44), or is set to a different account than the one signed in here; or
 * the general "encrypted chat isn't available here" notice.
 */
import { getPublicKey, nip19 } from "nostr-tools";
import { CHAT_EXTENSION_SIGNER } from "../../config/api";
import { useTokenState } from "../States/AuthStates";
import { getNamespacedAccountInfo } from "./AuthContext";
import {
	EXTENSION_CALL_TIMEOUT_MS,
	extensionSigner,
	secretKeySigner,
	type ChatSigner,
	type ExtensionChatSigner,
} from "./chatSigner";

export type ChatSignerUnavailableReason =
	| "NO_KEY"
	| "INVALID_NSEC"
	| "ACCOUNT_MISMATCH"
	| "DISABLED"
	| "NO_EXTENSION"
	| "EXTENSION_NO_NIP44"
	| "EXTENSION_WRONG_ACCOUNT";

export type ChatSignerResult = { ok: true; signer: ChatSigner } | { ok: false; reason: ChatSignerUnavailableReason };

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/**
 * One extension signer per account and provider, shared by every caller, because its request
 * queue only works if presence, every chat line and attachments all go through the same one.
 */
let extensionEntry: { pubkeyHex: string; provider: Nip07Provider; result: Promise<ChatSignerResult> } | null = null;
let activeExtensionSigner: ExtensionChatSigner | null = null;

let paused = false;
const pausedListeners = new Set<(paused: boolean) => void>();
const setPaused = (value: boolean) => {
	if (paused === value) return;
	paused = value;
	pausedListeners.forEach((listener) => listener(value));
};

/** Whether the extension refused or ignored a request and chat is waiting for "Try again". */
export function isChatSignerPaused(): boolean {
	return paused;
}

/** Told when chat starts or stops waiting for the extension's permission. Returns an unsubscribe. */
export function subscribeChatSignerPaused(listener: (paused: boolean) => void): () => void {
	pausedListeners.add(listener);
	return () => pausedListeners.delete(listener);
}

/**
 * "Try again" on the extension-permission notice: lets requests reach the extension again.
 * Subscribers resume their own work (republish the mailbox, re-open refused invitations).
 */
export function resumeChatSigner(): void {
	activeExtensionSigner?.resume();
}

function decodeNsec(nsec: unknown): Uint8Array | null {
	if (typeof nsec !== "string") return null;
	try {
		const decoded = nip19.decode(nsec);
		return decoded.type === "nsec" ? (decoded.data as Uint8Array) : null;
	} catch {
		return null;
	}
}

const unavailable = (reason: ChatSignerUnavailableReason): ChatSignerResult => ({ ok: false, reason });

/** The active JWT session's hex pubkey, or null when no valid bech32 npub is loaded. */
function sessionPubkeyHex(): string | null {
	const npub = useTokenState.getState().npub;
	if (!npub) return null;
	try {
		const decoded = nip19.decode(npub);
		if (decoded.type === "npub" && typeof decoded.data === "string" && HEX_PUBKEY.test(decoded.data)) {
			return decoded.data;
		}
	} catch {
		// Non-bech32 or unset: skip the mismatch guard rather than rejecting.
	}
	return null;
}

function readStoredAccountInfo(expectedHex: string | null): Record<string, unknown> {
	return getNamespacedAccountInfo(useTokenState.getState().authContext, expectedHex);
}

/** True when a raw storage entry holds signing material for a different pubkey than `expectedHex`. */
function hasKeyForOtherAccount(info: Record<string, unknown>, expectedHex: string): boolean {
	if (info.signerType === "nip-07") {
		return typeof info.pubkey === "string" && HEX_PUBKEY.test(info.pubkey) && info.pubkey !== expectedHex;
	}
	const sk = decodeNsec(info.nsec);
	return sk !== null && getPublicKey(sk) !== expectedHex;
}

/** The signer chat should use right now, or why it can't run. */
export async function getChatSigner(): Promise<ChatSignerResult> {
	const expectedHex = sessionPubkeyHex();
	const info = readStoredAccountInfo(expectedHex);
	if (info.signerType === "nip-07") {
		if (expectedHex && typeof info.pubkey === "string" && HEX_PUBKEY.test(info.pubkey) && info.pubkey !== expectedHex) {
			return unavailable("ACCOUNT_MISMATCH");
		}
		return extensionResult(info.pubkey, expectedHex);
	}
	if (typeof info.nsec !== "string") {
		if (expectedHex && hasKeyForOtherAccount(getNamespacedAccountInfo(useTokenState.getState().authContext), expectedHex)) {
			return unavailable("ACCOUNT_MISMATCH");
		}
		return unavailable("NO_KEY");
	}
	const secretKey = decodeNsec(info.nsec);
	if (!secretKey) return unavailable("INVALID_NSEC");
	if (expectedHex && getPublicKey(secretKey) !== expectedHex) {
		return unavailable("ACCOUNT_MISMATCH");
	}
	return { ok: true, signer: secretKeySigner(secretKey) };
}

async function extensionResult(pubkey: unknown, expectedHex: string | null): Promise<ChatSignerResult> {
	if (!CHAT_EXTENSION_SIGNER) return unavailable("DISABLED");
	if (typeof pubkey !== "string" || !HEX_PUBKEY.test(pubkey)) return unavailable("NO_KEY");
	if (expectedHex && pubkey !== expectedHex) return unavailable("ACCOUNT_MISMATCH");
	const provider = await findExtension();
	if (!provider) return unavailable("NO_EXTENSION");
	if (!provider.nip44) return unavailable("EXTENSION_NO_NIP44");

	if (extensionEntry && extensionEntry.pubkeyHex === pubkey && extensionEntry.provider === provider) {
		return extensionEntry.result;
	}
	const entry = { pubkeyHex: pubkey, provider, result: checkExtensionAccount(provider, pubkey) };
	extensionEntry = entry;
	// A failure is not kept: the person may unlock the extension or switch it back to this account.
	void entry.result.then((result) => {
		if (!result.ok && extensionEntry === entry) extensionEntry = null;
	});
	return entry.result;
}

/** Longest chat waits for an extension to appear while the page is still loading. */
const EXTENSION_LOAD_WAIT_MS = 5_000;

/**
 * Extensions add `window.nostr` while the page loads, and chat can start before that on a fresh
 * load. Without waiting, an extension user would be told their extension isn't available.
 */
async function findExtension(): Promise<Nip07Provider | undefined> {
	if (typeof window === "undefined") return undefined;
	if (window.nostr || document.readyState === "complete") return window.nostr;
	await new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timer);
			window.removeEventListener("load", done);
			resolve();
		};
		const timer = setTimeout(done, EXTENSION_LOAD_WAIT_MS);
		window.addEventListener("load", done);
	});
	return window.nostr;
}

async function checkExtensionAccount(provider: Nip07Provider, pubkeyHex: string): Promise<ChatSignerResult> {
	let extensionPubkey: string;
	try {
		extensionPubkey = await new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timeout")), EXTENSION_CALL_TIMEOUT_MS);
			provider.getPublicKey().then(
				(value) => {
					clearTimeout(timer);
					resolve(value);
				},
				(err) => {
					clearTimeout(timer);
					reject(err);
				},
			);
		});
	} catch {
		return unavailable("NO_EXTENSION");
	}
	if (extensionPubkey !== pubkeyHex) return unavailable("EXTENSION_WRONG_ACCOUNT");
	const signer = extensionSigner(provider, pubkeyHex, { onPausedChange: setPaused });
	activeExtensionSigner = signer;
	return { ok: true, signer };
}

/**
 * Who chat runs as, synchronously, for code that files data under the account before any signer
 * is ready (the room chat cache). Null when chat can't run for this session at all.
 */
export function chatIdentityHex(): string | null {
	try {
		const expectedHex = sessionPubkeyHex();
		const info = readStoredAccountInfo(expectedHex);
		let hex: string | null = null;
		if (info.signerType === "nip-07") {
			const { pubkey } = info;
			hex = CHAT_EXTENSION_SIGNER && typeof pubkey === "string" && HEX_PUBKEY.test(pubkey) ? pubkey : null;
		} else {
			const secretKey = decodeNsec(info.nsec);
			hex = secretKey ? getPublicKey(secretKey) : null;
		}
		if (!hex || (expectedHex && hex !== expectedHex)) return null;
		return hex;
	} catch {
		return null;
	}
}

/** Forget the shared extension signer, at logout. */
export function resetChatSigner(): void {
	extensionEntry = null;
	activeExtensionSigner = null;
	setPaused(false);
}

/** The `onError` code a chat line reports when it can't get a signer. */
export function signerUnavailableCode(reason: ChatSignerUnavailableReason): string {
	return reason === "INVALID_NSEC" ? "INVALID_NSEC" : `SIGNER_${reason}`;
}

/** The `onError` code for "the extension refused or ignored a request; waiting for Try again". */
export const SIGNER_REFUSED = "SIGNER_REFUSED";

/**
 * Whether chat should try to start for this session: a stored nsec (not decoded here, so a bad
 * one still reaches the chat line and is reported there), or an extension login while extension
 * chat is on. Synchronous, for render-time gates.
 */
export function hasChatKey(): boolean {
	const info = readStoredAccountInfo(sessionPubkeyHex());
	if (info.signerType === "nip-07") return chatIdentityHex() !== null;
	return !!info.nsec;
}

/** True when the browser holds a stored chat key, but it belongs to a different account than the active session. */
export function hasChatKeyMismatch(): boolean {
	const expectedHex = sessionPubkeyHex();
	if (!expectedHex) return false;
	const info = readStoredAccountInfo(expectedHex);
	if (hasKeyForOtherAccount(info, expectedHex)) return true;
	if (info.signerType === "nip-07" || typeof info.nsec === "string") return false;
	return hasKeyForOtherAccount(getNamespacedAccountInfo(useTokenState.getState().authContext), expectedHex);
}

/** What to tell the person when chat has no signer. Shared by Messages, room chat and attachments. */
export function signerUnavailableMessage(reason: ChatSignerUnavailableReason): string {
	switch (reason) {
		case "NO_EXTENSION":
			return "Your Nostr extension isn't available. Open or unlock it, then reload the page.";
		case "EXTENSION_NO_NIP44":
			return "Your Nostr extension is too old for encrypted chat. Update it; it needs NIP-44 support.";
		case "EXTENSION_WRONG_ACCOUNT":
			return "Your Nostr extension is set to a different account than the one signed in here. Switch it back, then reload the page.";
		case "ACCOUNT_MISMATCH":
			return "Your saved chat key doesn't match the account signed in here. Sign out and sign in again to reconnect chat.";
		case "INVALID_NSEC":
			return "Your saved private key couldn't be read. Sign out and sign in again.";
		case "DISABLED":
		case "NO_KEY":
			return "Encrypted chat isn't available for this sign-in.";
	}
}

/** The chat signer, or an Error carrying the message to show the person. For one-off actions. */
export async function requireChatSigner(): Promise<ChatSigner> {
	const result = await getChatSigner();
	if (!result.ok) throw new Error(signerUnavailableMessage(result.reason));
	return result.signer;
}

/**
 * The signer without contacting the extension: the private-key one, or the extension signer chat
 * already set up this session. For logout, which must never wait on a prompt or a locked extension.
 */
export function currentChatSigner(): ChatSigner | null {
	const expectedHex = sessionPubkeyHex();
	const info = readStoredAccountInfo(expectedHex);
	if (info.signerType === "nip-07") {
		if (!activeExtensionSigner) return null;
		return expectedHex && activeExtensionSigner.pubkeyHex !== expectedHex ? null : activeExtensionSigner;
	}
	const secretKey = decodeNsec(info.nsec);
	if (!secretKey) return null;
	if (expectedHex && getPublicKey(secretKey) !== expectedHex) return null;
	return secretKeySigner(secretKey);
}

/** Why encrypted chat can't run, for a chat line error code (or null when there is none). */
export function chatUnavailableText(error: string | null): string {
	if (error === "INVALID_NSEC") return signerUnavailableMessage("INVALID_NSEC");
	if (error?.startsWith("SIGNER_") && error !== SIGNER_REFUSED) {
		return signerUnavailableMessage(error.slice("SIGNER_".length) as ChatSignerUnavailableReason);
	}
	return "Encrypted chat isn't available here. It needs a browser with WebAssembly support, and signing in with your private key or a Nostr extension.";
}
