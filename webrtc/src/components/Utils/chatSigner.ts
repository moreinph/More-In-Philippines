/**
 * Chat's only way to sign, lock and unlock. A private-key login does these with the key held in
 * the browser; a NIP-07 extension login (nos2x, Alby) asks the extension, which keeps its key to
 * itself and hands back only the result. Nothing above this module ever sees a secret key, so the
 * same chat code runs for both.
 *
 * When an extension refuses a request or never answers its permission prompt, the result is a
 * `SignerRefusedError`, which chat turns into "Chat needs your extension's permission" with a
 * Try again button rather than a silent stall.
 *
 * The Node verify scripts load this file directly, so it must not import app modules at runtime
 * (account lookup lives in `chatSignerAccount.ts`).
 */
import {
	finalizeEvent,
	getEventHash,
	getPublicKey,
	nip59,
	verifyEvent,
	type EventTemplate,
	type Event as NostrEvent,
	type UnsignedEvent,
} from "nostr-tools";

export type Rumor = UnsignedEvent & { id: string };
export type RumorDraft = Partial<UnsignedEvent> & { kind: number };

export interface ChatSigner {
	readonly kind: "nsec" | "nip-07";
	readonly pubkeyHex: string;
	signEvent(template: EventTemplate): Promise<NostrEvent>;
	/** NIP-59: seal `rumor` to `recipientHex` and gift-wrap it. */
	wrapGift(rumor: RumorDraft, recipientHex: string): Promise<NostrEvent>;
	/**
	 * Opens a gift wrap addressed to this account. A `SignerRefusedError` means the extension
	 * refused or never answered, so the same wrap may open later; any other error means it is not
	 * ours and never will be.
	 */
	unwrapGift(wrap: NostrEvent): Promise<Rumor>;
}

/** The subset of a NIP-07 provider chat uses. */
export interface ExtensionProvider {
	signEvent(template: EventTemplate): Promise<NostrEvent>;
	nip44?: {
		encrypt(pubkey: string, plaintext: string): Promise<string>;
		decrypt(pubkey: string, ciphertext: string): Promise<string>;
	};
}

export class SignerRefusedError extends Error {
	// Plain fields, not constructor parameter properties: the Node verify scripts load this file
	// with --experimental-strip-types, which rejects those.
	readonly reason: "denied" | "timeout";
	/** What the extension threw, if anything (the project's TS lib predates `Error.cause`). */
	readonly origin?: unknown;

	constructor(reason: "denied" | "timeout", options?: { cause?: unknown }) {
		super(reason === "timeout" ? "Your Nostr extension didn't answer." : "Your Nostr extension didn't give permission.");
		this.reason = reason;
		this.origin = options?.cause;
		this.name = "SignerRefusedError";
	}
}

/**
 * How long one extension request may wait on its permission prompt. Requests run one at a time,
 * so without a limit a prompt the person never answers would hold up every later one.
 */
export const EXTENSION_CALL_TIMEOUT_MS = 60_000;

export function secretKeySigner(secretKey: Uint8Array): ChatSigner {
	return {
		kind: "nsec",
		pubkeyHex: getPublicKey(secretKey),
		async signEvent(template) {
			return finalizeEvent(template, secretKey);
		},
		async wrapGift(rumor, recipientHex) {
			return nip59.wrapEvent(rumor, secretKey, recipientHex);
		},
		async unwrapGift(wrap) {
			return nip59.unwrapEvent(wrap, secretKey);
		},
	};
}

const SEAL_KIND = 13;
const GIFT_WRAP_KIND = 1059;
const TWO_DAYS_S = 2 * 24 * 60 * 60;
const nowS = () => Math.round(Date.now() / 1000);
/** nostr-tools' `createSeal` spread, so an extension user's seal looks like anyone else's. */
const randomPastS = () => Math.round(nowS() - Math.random() * TWO_DAYS_S);

// NIP-44 v2 spec base64 payload bounds: 99..65603 raw bytes -> 132..87472 base64 chars.
const NIP44_MIN_PAYLOAD_LEN = 132;
const NIP44_MAX_PAYLOAD_LEN = 87_472;

// Crypto/format errors from an extension's NIP-44 call mean the payload itself is malformed or
// not decryptable by this key, never that the user refused permission.
const NIP44_DATA_ERROR =
	/invalid (?:payload|data|base64|mac|padding|plaintext|pubkey|public key|point)|unknown encryption version|payload must be|bad mac|decryption failed|decrypt failed|failed to decrypt/i;

function isNip44DataError(cause: unknown): boolean {
	const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
	return NIP44_DATA_ERROR.test(message);
}

function assertNip44Payload(payload: unknown): asserts payload is string {
	if (typeof payload !== "string") {
		throw new Error("payload must be a valid string");
	}
	if (payload.length < NIP44_MIN_PAYLOAD_LEN || payload.length > NIP44_MAX_PAYLOAD_LEN) {
		throw new Error(`invalid payload length: ${payload.length}`);
	}
	if (payload[0] === "#") {
		throw new Error("unknown encryption version");
	}
}

export interface ExtensionChatSigner extends ChatSigner {
	/** True after a refusal or timeout, until `resume()`; requests fail without reaching the extension. */
	readonly paused: boolean;
	resume(): void;
}

/**
 * NIP-59 rebuilt from the extension's sign and NIP-44 calls: `nip59.wrapEvent`/`unwrapEvent` need
 * the raw key. Mirrors nostr-tools 2.25.1 step for step, including every check `unwrapEvent`
 * makes, so the two interoperate (see chatSigner.test.ts).
 *
 * Pauses after a refusal or timeout: chat retries on timers (mailbox refresh, invitation sends),
 * and each retry would otherwise open a fresh permission prompt every few seconds after "Deny".
 */
export function extensionSigner(
	provider: ExtensionProvider,
	pubkeyHex: string,
	options: { onPausedChange?: (paused: boolean) => void } = {},
): ExtensionChatSigner {
	let pausedBy: SignerRefusedError | null = null;
	const setPaused = (err: SignerRefusedError | null) => {
		const changed = (pausedBy === null) !== (err === null);
		pausedBy = err;
		if (changed) options.onPausedChange?.(err !== null);
	};
	const queue = serialQueue(EXTENSION_CALL_TIMEOUT_MS);
	const enqueue = <T>(call: () => Promise<T>, isDataError?: (cause: unknown) => boolean): Promise<T> =>
		queue(() => (pausedBy ? Promise.reject(pausedBy) : call()), isDataError).catch((err: unknown) => {
			if (err instanceof SignerRefusedError && !pausedBy) setPaused(err);
			throw err;
		});
	const signEvent = (template: EventTemplate) => enqueue(() => provider.signEvent(template));
	const nip44 = () => {
		if (!provider.nip44) throw new SignerRefusedError("denied");
		return provider.nip44;
	};

	return {
		kind: "nip-07",
		pubkeyHex,
		get paused() {
			return pausedBy !== null;
		},
		resume() {
			setPaused(null);
		},
		signEvent,
		async wrapGift(draft, recipientHex) {
			const rumor = { created_at: nowS(), content: "", tags: [], ...draft, pubkey: pubkeyHex } as Rumor;
			rumor.id = getEventHash(rumor);
			const sealed = await enqueue(
				() => nip44().encrypt(recipientHex, JSON.stringify(rumor)),
				isNip44DataError,
			);
			const seal = await signEvent({ kind: SEAL_KIND, content: sealed, created_at: randomPastS(), tags: [] });
			return nip59.createWrap(seal, recipientHex);
		},
		async unwrapGift(wrap) {
			if (wrap.kind !== GIFT_WRAP_KIND) {
				throw new Error(`unexpected wrap kind ${wrap.kind}, expected ${GIFT_WRAP_KIND}`);
			}
			assertNip44Payload(wrap.content);
			const seal = JSON.parse(
				await enqueue(() => nip44().decrypt(wrap.pubkey, wrap.content), isNip44DataError),
			) as NostrEvent;
			if (seal.kind !== SEAL_KIND) {
				throw new Error(`unexpected seal kind ${seal.kind}, expected ${SEAL_KIND}`);
			}
			if (!verifyEvent(seal)) {
				throw new Error("seal signature is invalid");
			}
			assertNip44Payload(seal.content);
			const rumor = JSON.parse(
				await enqueue(() => nip44().decrypt(seal.pubkey, seal.content), isNip44DataError),
			) as Rumor;
			if (rumor.pubkey !== seal.pubkey) {
				throw new Error(`rumor pubkey ${rumor.pubkey} does not match seal pubkey ${seal.pubkey}`);
			}
			return rumor;
		},
	};
}

/**
 * One request at a time. Extensions show one permission prompt at a time anyway (nos2x holds a
 * mutex), and a reload replaying days of invitations must not open a stack of prompts at once.
 */
function serialQueue(timeoutMs: number) {
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(call: () => Promise<T>, isDataError?: (cause: unknown) => boolean): Promise<T> => {
		const run = tail.then(() => withTimeout(call, timeoutMs, isDataError));
		tail = run.catch(() => undefined);
		return run;
	};
}

function withTimeout<T>(
	call: () => Promise<T>,
	timeoutMs: number,
	isDataError?: (cause: unknown) => boolean,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new SignerRefusedError("timeout")), timeoutMs);
		const settle = (fn: () => void) => {
			clearTimeout(timer);
			fn();
		};
		const toError = (cause: unknown) => {
			if (cause instanceof SignerRefusedError) return cause;
			if (isDataError?.(cause)) return cause instanceof Error ? cause : new Error(String(cause));
			return new SignerRefusedError("denied", { cause });
		};
		let pending: Promise<T>;
		try {
			pending = call();
		} catch (cause) {
			settle(() => reject(toError(cause)));
			return;
		}
		pending.then(
			(value) => settle(() => resolve(value)),
			(cause) => settle(() => reject(toError(cause))),
		);
	});
}
