import { useCallback, useEffect, useRef, useState } from "react";
import { ChatSocket, type ChatAttachment, type ChatMessage, type ChatSocketHandlers } from "../components/Utils/chatSocket";
import { idCompare } from "../components/Utils/chatMessageOrder";
import { NostrDmSocket } from "../components/Utils/nostrDmSocket";
import { MlsChatSocket } from "../components/Utils/mlsChatSocket";
import { isMlsSupported } from "../components/Utils/mlsEngine";
import { getCachedMessages, putCachedMessages } from "../components/Utils/chatCache";
import { useTokenState } from "../components/States/AuthStates";
import { getCurrentUserId, getNamespacedAccountInfo } from "../components/Utils/AuthContext";
import { convertToHex } from "../components/Utils/NostrUtilsGlobal";
import { CHAT_TRANSPORT } from "../config/api";
import { markChatOpen } from "../components/Chat/openChats";
import { chatMayRunHere, useChatOwnership } from "../components/Chat/chatOwnership";
import { useChatOwnerGate } from "../components/Chat/useChatOwnerGate";
import { SIGNER_REFUSED, hasChatKey, subscribeChatSignerPaused } from "../components/Utils/chatSignerAccount";
import { serverNowMs } from "../components/Utils/serverClock";

/** `elsewhere`: another tab of this account runs chat (MLS only); nothing connects here. */
export type ChatStatus = "idle" | "connecting" | "open" | "closed" | "unavailable" | "elsewhere";

const SEND_TIMEOUT_MS = 9_000;
/** Sentinel attribution for optimistic entries: real Postgres serial ids and Nostr pubkeys are never this. */
const OPTIMISTIC_SENDER_ID = -1;
/**
 * Transports keyed on the Nostr identity: `sender_user_id` is the sender's hex
 * pubkey, and the peer id is `convertToHex(peerNpub)` (NIP-17 needs an nsec
 * login; MLS also runs on a NIP-07 extension). Both NIP-17 (nostr) and Marmot/MLS (mls) share
 * this model, so attribution/reconciliation logic treats them identically.
 * A function (not a module-level const) so `CHAT_TRANSPORT` is read lazily at
 * call time, not at import.
 */
const usesNostrIdentity = () => CHAT_TRANSPORT === "nostr" || CHAT_TRANSPORT === "mls";

/** Traces the hook layer between the chat UI and the transport socket —
 * separate prefix from "[mls]"/"[room-chat]" (the socket/transport internals)
 * so a full trace can distinguish "the UI asked for X" from "the transport
 * did Y" when reading logs back. */
const log = (...args: unknown[]) => console.debug("[chat]", ...args);
const short = (npub: string | null) => (npub && npub.length > 14 ? `${npub.slice(0, 12)}…` : npub);

const sortMessages = (list: ChatMessage[]) => {
	const next = [...list];
	next.sort((a, b) => {
		const t = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
		return t !== 0 ? t : idCompare(a.id, b.id);
	});
	return next;
};

/**
 * Drives a single 1:1 conversation over the encrypted chat WebSocket.
 *
 * Opens a {@link ChatSocket} for `peerNpub`, replays history on connect, merges
 * live messages (deduped by id, kept oldest-first), and exposes a `sendMessage`
 * action. Closing/reopening is handled automatically when `peerNpub` changes.
 * Pass `null` to keep the hook idle (no socket).
 *
 * Sends are optimistic: `sendMessage` immediately inserts a client-side entry
 * with `status: "sending"` (attributed via a sentinel id so callers' existing
 * `sender_user_id !== peerUserId` checks classify it as "mine"), which is
 * reconciled away once a real message with matching body arrives, or flipped
 * to `status: "failed"` on send failure, timeout, or a server error frame.
 * Pass `peerUserId` (the other party's numeric Postgres id) so the WebSocket
 * transport's attribution/reconciliation can tell "mine" apart from
 * "theirs"; omit it only if the caller doesn't have it yet (attribution then
 * falls back to "assume mine"). Unused by the Nostr transport, which derives
 * the peer's hex pubkey from `peerNpub` itself and never needs to guess.
 *
 * Also returns `resolvedPeerId` — whichever identifier actually represents
 * "the peer" for the active transport (their hex pubkey under Nostr, the
 * passed-through `peerUserId` under WebSocket). Callers should use this
 * (not their own transport-specific comparison) for any "is this message
 * mine" UI logic, so that check never has to be duplicated/kept in sync by
 * hand in more than one place.
 *
 * Transport is chosen via `CHAT_TRANSPORT` (`src/config/api.ts`): the
 * WebSocket+Postgres backend (`ChatSocket`, default) or NIP-17 gift-wrapped
 * Nostr DMs (`NostrDmSocket`, opt-in via `VITE_CHAT_TRANSPORT=nostr`, T5).
 * The legacy Nostr (NIP-17) transport only supports `nsec`-based logins — a
 * NIP-07 (browser-extension) signer surfaces `status: "unavailable"` there.
 * MLS works with either: the chat signer asks the extension to sign and seal.
 *
 * Recent messages are also read from and written through to a per-user
 * IndexedDB cache (`chatCache.ts`), so a conversation paints instantly from
 * disk on open/reload instead of waiting on the socket to connect and
 * replay history.
 *
 * History pagination (`loadOlder`) and mark-as-read go through the REST API and
 * are handled by the consuming component, which holds the conversation id.
 *
 * `visible: false` tells it the chat is connected but not on screen (the Messages page's
 * phone list view), so the "New message received" pop-up still shows for that person.
 */
export function useChat(
	peerNpub: string | null,
	peerUserId: string | number | null = null,
	{ visible = true }: { visible?: boolean } = {},
) {
	const [messages, setMessages] = useState<ChatMessage[]>([]);
	const ownNpub = useTokenState((s) => s.npub);
	const opensMlsLine = CHAT_TRANSPORT === "mls" && !!peerNpub;
	// Before the connection effect below: opening a conversation moves chat to this tab.
	const ownership = useChatOwnerGate(opensMlsLine ? ownNpub : null, opensMlsLine ? `dm:${peerNpub}` : null);

	useEffect(() => {
		const peerHex = peerNpub && visible ? convertToHex(peerNpub) : null;
		if (!peerHex) return;
		return markChatOpen(peerHex);
	}, [peerNpub, visible]);
	// Clears `messages` the instant `peerNpub` changes, synchronously during render -- not in
	// an effect. An effect-based reset (further below) still runs, but one render later: it
	// would leave exactly one committed render where `peerNpub` already names the new peer
	// while `messages` still holds the old peer's thread. Consumers (LawyerMessages.tsx,
	// ClientMessages.tsx) derive a sidebar preview from [selectedNpub, messages, resolvedPeerId]
	// and would read that stale combination, writing the OLD peer's message text into the NEW
	// peer's row -- a real cross-conversation privacy leak, not just a UI glitch. Setting state
	// during render bails out and re-renders before committing, so that combination is never
	// actually observed by anything downstream. This is React's documented "adjusting state
	// while rendering" pattern for resetting state when a prop changes.
	const [messagesForPeer, setMessagesForPeer] = useState(peerNpub);
	if (peerNpub !== messagesForPeer) {
		setMessagesForPeer(peerNpub);
		setMessages([]);
	}
	const [status, setStatus] = useState<ChatStatus>("idle");
	const [error, setError] = useState<string | null>(null);
	const socketRef = useRef<ChatSocket | NostrDmSocket | MlsChatSocket | null>(null);
	const peerUserIdRef = useRef(peerUserId);
	const peerPubkeyHexRef = useRef<string | null>(null);
	// Our own numeric id, decoded once from the access token (see getCurrentUserId's doc
	// comment) -- unlike peerUserIdRef, this is available immediately on mount, independent
	// of whether the sidebar's conversation list has resolved yet. Used as isFromMe's fallback
	// reference point instead of assuming every message is ours when the peer's id isn't
	// known yet.
	const ownUserIdRef = useRef<number | null>(getCurrentUserId(useTokenState.getState().accessToken));
	const nextTempIdRef = useRef(-1);
	const timeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
	const messagesRef = useRef<ChatMessage[]>(messages);
	const statusRef = useRef<ChatStatus>(status);
	/** Messages sent/retried while the conversation isn't open yet (still
	 * handshaking) -- their fail-timeout is deferred until `onOpen` actually
	 * fires, rather than started immediately. See the doc comment on
	 * `scheduleTimeoutIfOpen` for why. */
	const awaitingOpenRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		peerUserIdRef.current = peerUserId;
	}, [peerUserId]);

	useEffect(() => {
		messagesRef.current = messages;
	}, [messages]);

	useEffect(() => {
		statusRef.current = status;
	}, [status]);

	const clearTimeoutFor = useCallback((clientId: string) => {
		const timer = timeoutsRef.current.get(clientId);
		if (timer) {
			clearTimeout(timer);
			timeoutsRef.current.delete(clientId);
		}
		awaitingOpenRef.current.delete(clientId);
	}, []);

	/**
	 * MLS only: the transport reported this message published (relay-accepted). The bubble
	 * becomes "sent" right away instead of waiting for its echo, and a bubble that some
	 * earlier signal marked "failed" is corrected -- the per-message result is the truth.
	 * It keeps its clientId so the real copy, when it arrives, still replaces it (see
	 * `isPlaceholder`).
	 */
	const markPublished = useCallback((clientId: string) => {
		log(`message ${clientId} published`);
		timeoutsRef.current.delete(clientId);
		awaitingOpenRef.current.delete(clientId);
		setMessages((prev) =>
			prev.map((m) =>
				m.clientId === clientId && (m.status === "sending" || m.status === "failed") ? { ...m, status: "sent" } : m,
			),
		);
	}, []);

	const markFailed = useCallback((clientId: string) => {
		log(`message ${clientId} marked failed`);
		timeoutsRef.current.delete(clientId);
		setMessages((prev) =>
			prev.map((m) => (m.clientId === clientId && m.status === "sending" ? { ...m, status: "failed" } : m)),
		);
	}, []);

	const scheduleTimeout = useCallback(
		(clientId: string) => {
			const timer = setTimeout(() => {
				log(`message ${clientId} timed out after ${SEND_TIMEOUT_MS}ms with no confirmation`);
				markFailed(clientId);
			}, SEND_TIMEOUT_MS);
			timeoutsRef.current.set(clientId, timer);
		},
		[markFailed],
	);

	/**
	 * `SEND_TIMEOUT_MS` (9s) means "no confirmation from an already-open
	 * connection -- something's actually wrong." It does NOT mean "the
	 * recipient hasn't come online yet to complete a handshake," which can
	 * legitimately take far longer than 9s (MLS's first-ever-conversation
	 * handshake retries indefinitely until the peer's key package is fresh,
	 * i.e. until they log in) and isn't a failure at all.
	 *
	 * Starting the 9s clock unconditionally used to mark a message "failed"
	 * -- implying the user should hit retry -- while the transport was still
	 * correctly, quietly working underneath. That produced a real user-facing
	 * lie: the socket's own internal send queue (`MlsChatSocket.pending`)
	 * would flush and actually deliver the message anyway once the handshake
	 * completed, arbitrarily long after the UI had already called it failed
	 * -- and a manual retry in the meantime could queue a second copy,
	 * delivering the same message twice.
	 *
	 * So: only start the real fail-clock once the conversation is actually
	 * open. While still connecting, the clientId is parked in
	 * `awaitingOpenRef` and its clock starts for real once `onOpen` fires
	 * (see the main effect below) -- at that point a real network send is
	 * happening and a 9s "did this actually go through" check is meaningful.
	 */
	const scheduleTimeoutIfOpen = useCallback(
		(clientId: string) => {
			// MLS reports every message's own outcome (`onPublished`: published, rejected,
			// or discarded when the conversation closes), so a guess-timer would only add
			// false failures -- and a retry of a falsely-failed message duplicates it.
			if (CHAT_TRANSPORT === "mls") {
				return;
			}
			if (statusRef.current === "open") {
				scheduleTimeout(clientId);
			} else {
				log(`message ${clientId} sent before conversation is open (status: ${statusRef.current}) -- deferring fail-timeout until it opens`);
				awaitingOpenRef.current.add(clientId);
			}
		},
		[scheduleTimeout],
	);

	/**
	 * Whether a real (non-optimistic) message was sent by us rather than by the peer.
	 * Shared by `mergeMessage` and `onHistory` so the two reconciliation paths can never
	 * drift apart on transport-specific attribution -- see `usesNostrIdentity`.
	 */
	const isFromMe = useCallback(
		(msg: ChatMessage) =>
			usesNostrIdentity()
				? msg.sender_user_id !== peerPubkeyHexRef.current
				: peerUserIdRef.current !== null
					? msg.sender_user_id !== peerUserIdRef.current
					: msg.sender_user_id === ownUserIdRef.current,
		[],
	);

	/**
	 * Does this real message look like the delivered counterpart of `optimistic`?
	 *
	 * Body AND the first attachment's plaintext hash, not body alone: an attachment-only
	 * message has an empty body, so two in-flight attachment sends would otherwise collide
	 * on the first one to echo back. Text-only messages have no attachments on either side,
	 * so this reduces to a plain body check for them.
	 */
	/** An optimistic bubble still standing in for a message whose real copy hasn't arrived:
	 * "sending", "failed", or (MLS) "sent" on publish. Only these carry a clientId. */
	const isPlaceholder = (m: ChatMessage) =>
		!!m.clientId && (m.status === "sending" || m.status === "failed" || m.status === "sent");

	const landsOptimistic = (real: ChatMessage, optimistic: ChatMessage) =>
		real.body === optimistic.body &&
		real.attachments?.[0]?.plaintextSha256 === optimistic.attachments?.[0]?.plaintextSha256;

	/**
	 * Tags a just-arrived, real (non-optimistic) message of OURS as "sent" -- the confirmed,
	 * relay/server-accepted state between "sending" (still in flight) and "delivered" (the peer's
	 * client has acked it, MLS transport only). Without this a confirmed message carried no
	 * status at all, so the UI had nothing to render for the (often long-lived) window between
	 * a send landing and it eventually being acked. Peer-authored messages are left untouched --
	 * sent/delivered captions only ever apply to our own bubbles -- and a message that already
	 * carries "delivered" (loadHistory's retroactive ack scan can bake that in directly) is left
	 * alone rather than downgraded back to "sent".
	 */
	const withSentStatus = useCallback(
		(msg: ChatMessage): ChatMessage => (isFromMe(msg) && msg.status !== "delivered" ? { ...msg, status: "sent" } : msg),
		[isFromMe],
	);

	const mergeMessage = useCallback((incoming: ChatMessage) => {
		const finalIncoming = withSentStatus(incoming);
		setMessages((prev) => {
			if (
				prev.some(
					(m) => m.id === finalIncoming.id && (m.status === undefined || m.status === "sent" || m.status === "delivered"),
				)
			) {
				log(`message ${finalIncoming.id} already present, ignoring duplicate`);
				return prev;
			}

			const isMine = isFromMe(finalIncoming);

			let next = prev;
			if (isMine) {
				// Matches "failed" too, not just "sending": a message can still be genuinely
				// in flight underneath (e.g. MLS's internal send queue flushing once a delayed
				// handshake finally completes) even after the UI gave up and marked it failed --
				// reconciling here instead of treating the real arrival as a new message is what
				// stops that from ever rendering as a duplicate.
				const candidateIdx = prev.findIndex((m) => isPlaceholder(m) && landsOptimistic(finalIncoming, m));
				if (candidateIdx !== -1) {
					const candidate = prev[candidateIdx];
					log(`incoming message ${finalIncoming.id} reconciles optimistic entry ${candidate.clientId}`);
					if (candidate.clientId) {
						clearTimeoutFor(candidate.clientId);
					}
					next = prev.filter((_, i) => i !== candidateIdx);
				}
			}

			if (next.some((m) => m.id === finalIncoming.id)) {
				return next;
			}
			log(`message ${finalIncoming.id} merged (mine: ${isMine})`);
			return sortMessages([...next, finalIncoming]);
		});
	}, [clearTimeoutFor, isFromMe, withSentStatus]);

	/**
	 * Hands a message to the socket. On MLS it also passes the message's own outcome
	 * callback and its send time: the socket may queue it (still handshaking) and only
	 * publish it much later, and this is the one signal that names WHICH message
	 * published or failed -- socket-wide errors can't.
	 */
	const sendOnSocket = useCallback(
		(clientId: string, body: string, attachments: ChatAttachment[] | undefined, createdAtIso: string): boolean => {
			const socket = socketRef.current;
			if (!socket) return false;
			if (socket instanceof MlsChatSocket) {
				const sentAtSecs = Math.floor(Date.parse(createdAtIso) / 1000);
				return socket.send(body, attachments, {
					sentAtSecs: Number.isFinite(sentAtSecs) ? sentAtSecs : undefined,
					onPublished: (published) => (published ? markPublished(clientId) : markFailed(clientId)),
				});
			}
			return socket.send(body, attachments);
		},
		[markPublished, markFailed],
	);

	const retryMessage = useCallback((clientId: string) => {
		const target = messagesRef.current.find((m) => m.clientId === clientId && m.status === "failed");
		if (!target) {
			log(`retry requested for ${clientId} but no matching failed message found`);
			return false;
		}
		log(`retrying message ${clientId}`);

		// MLS keeps the message's original time -- the retry is the same message, and the
		// peer sees it at the time it was written (`sentAtSecs`), so the bubble shouldn't
		// jump to "now" only to jump back when its echo arrives.
		const keepOriginalTime = CHAT_TRANSPORT === "mls";
		setMessages((prev) =>
			prev.map((m) =>
				m.clientId === clientId
					? { ...m, status: "sending", ...(keepOriginalTime ? {} : { created_at: new Date().toISOString() }) }
					: m,
			),
		);
		clearTimeoutFor(clientId);
		scheduleTimeoutIfOpen(clientId);

		const ok = sendOnSocket(clientId, target.body, target.attachments, target.created_at);
		if (!ok) {
			log(`retry of ${clientId} failed synchronously (socket rejected send)`);
			markFailed(clientId);
		}
		return true;
	}, [clearTimeoutFor, scheduleTimeoutIfOpen, markFailed, sendOnSocket]);

	const retryAllFailed = useCallback(() => {
		const failed = messagesRef.current.filter((m) => m.status === "failed");
		if (failed.length > 0) {
			log(`retrying ${failed.length} failed message(s)`);
		}
		failed.forEach((m) => {
			if (m.clientId) {
				retryMessage(m.clientId);
			}
		});
	}, [retryMessage]);

	useEffect(() => {
		// Reset and tear down whenever the target conversation changes.
		const timeouts = timeoutsRef.current;
		let cancelled = false;
		log(`effect run for peer ${short(peerNpub)} (transport: ${CHAT_TRANSPORT})`);
		setMessages([]);
		setError(null);
		timeouts.forEach((timer) => clearTimeout(timer));
		timeouts.clear();

		if (!peerNpub) {
			log("no peerNpub -- staying idle, no socket");
			setStatus("idle");
			socketRef.current?.close();
			socketRef.current = null;
			return;
		}

		peerPubkeyHexRef.current = convertToHex(peerNpub);

		if (usesNostrIdentity()) {
			// No usable key for this session (NIP-17 needs the raw nsec; MLS needs the nsec or an
			// enabled extension login): surface a clear "unavailable" state instead of constructing a
			// socket that would silently hang at "connecting" forever.
			const accountInfo = getNamespacedAccountInfo();
			const noKey =
				CHAT_TRANSPORT === "nostr"
					? accountInfo.signerType === "nip-07" || !accountInfo.nsec
					: !hasChatKey();
			if (noKey) {
				log(`unavailable: signerType=${accountInfo.signerType}, nsec present=${!!accountInfo.nsec}`);
				setStatus("unavailable");
				socketRef.current?.close();
				socketRef.current = null;
				return;
			}
		}

		if (CHAT_TRANSPORT === "mls" && !isMlsSupported()) {
			// MLS chat needs WebAssembly (mdk-core); surface a clean "unavailable"
			// state on browsers/WebViews without it instead of crashing on setup.
			log("unavailable: MLS not supported in this browser/WebView");
			setStatus("unavailable");
			socketRef.current?.close();
			socketRef.current = null;
			return;
		}

		// Paint from the local cache immediately, ahead of the socket opening and
		// replaying history — only if real history hasn't already arrived first.
		const npub = useTokenState.getState().npub;
		if (npub) {
			getCachedMessages(npub, peerNpub).then((cached) => {
				if (cancelled || cached.length === 0) {
					return;
				}
				log(`painting ${cached.length} cached message(s) from IndexedDB ahead of socket connect`);
				setMessages((prev) => (prev.length === 0 ? cached : prev));
			});
		}

		if (CHAT_TRANSPORT === "mls" && !chatMayRunHere()) {
			const where = useChatOwnership.getState().status;
			log(`no socket: chat runs in another tab (${where})`);
			setStatus(where === "acquiring" ? "connecting" : "elsewhere");
			socketRef.current?.close();
			socketRef.current = null;
			return () => {
				cancelled = true;
			};
		}

		log(`constructing socket for peer ${short(peerNpub)}`);
		setStatus("connecting");
		const handlers: ChatSocketHandlers = {
			onOpen: () => {
				log(`status -> open (peer ${short(peerNpub)})`);
				setStatus("open");
				// Any message sent/retried while still handshaking had its
				// fail-timeout deferred (see scheduleTimeoutIfOpen) -- now that a
				// real connection exists, start the real clock for whichever of
				// those are still actually pending (an echo may have already
				// reconciled some before onOpen even fired).
				const deferred = [...awaitingOpenRef.current];
				awaitingOpenRef.current.clear();
				if (deferred.length > 0) {
					log(`conversation opened -- starting fail-timeout for ${deferred.length} message(s) sent while connecting`);
				}
				deferred.forEach((clientId) => {
					if (messagesRef.current.some((m) => m.clientId === clientId && m.status === "sending")) {
						scheduleTimeout(clientId);
					}
				});
			},
			onClose: () => {
				log(`status -> closed (peer ${short(peerNpub)})`);
				setStatus("closed");
			},
			onHistory: (history) => {
				log(`history replayed: ${history.length} message(s)`);
				// Tagged once here (not left for the UI to infer from absence) -- see
				// withSentStatus. A history entry already marked "delivered" (MLS's
				// loadHistory bakes that in for acked messages) is left as-is.
				const historyWithStatus = history.map(withSentStatus);
				setMessages((prev) => {
					// A replay is not a clean slate. `prev` can hold two kinds of entry this
					// history array already accounts for or doesn't know about yet:
					//
					//  - optimistic placeholders whose real counterpart is IN `history` (the
					//    send landed while the replay was in flight). Keeping those
					//    unconditionally -- the old behavior -- rendered the same message
					//    twice: once stuck at "sending"/"failed", once real. `mergeMessage`
					//    already knew how to reconcile that; this path never called it.
					//  - real messages that arrived live AFTER the snapshot was read, which
					//    dropping every status-less entry would silently lose.
					//
					// So reconcile placeholders against `history` the same way `mergeMessage`
					// does, and keep whatever `history` doesn't already account for. Each
					// history entry claims at most one placeholder, so genuinely sending the
					// same text twice doesn't collapse both placeholders onto one arrival.
					const historyIds = new Set(historyWithStatus.map((m) => m.id));
					const unclaimed = historyWithStatus.filter(isFromMe);
					const keep = prev.filter((m) => {
						if (!isPlaceholder(m)) {
							return !historyIds.has(m.id);
						}
						const landedIdx = unclaimed.findIndex((h) => landsOptimistic(h, m));
						if (landedIdx === -1) {
							return true;
						}
						log(`history entry ${unclaimed[landedIdx].id} reconciles optimistic entry ${m.clientId}`);
						unclaimed.splice(landedIdx, 1);
						if (m.clientId) {
							clearTimeoutFor(m.clientId);
						}
						return false;
					});
					return sortMessages([...historyWithStatus, ...keep]);
				});
				if (npub) {
					void putCachedMessages(npub, peerNpub, historyWithStatus);
				}
			},
			onMessage: (msg) => {
				log(`message received (id ${msg.id})`);
				mergeMessage(msg);
				if (npub) {
					void putCachedMessages(npub, peerNpub, [withSentStatus(msg)]);
				}
			},
			onAck: (id) => {
				log(`message ${id} acknowledged as delivered`);
				setMessages((prev) => {
					const idx = prev.findIndex((m) => m.id === id && m.status !== "delivered");
					if (idx === -1) {
						// Not present yet, or already delivered -- no-op either way; there is
						// nothing to retry from here (see the module's onAck race note).
						return prev;
					}
					const updated: ChatMessage = { ...prev[idx], status: "delivered" };
					if (npub) {
						void putCachedMessages(npub, peerNpub, [updated]);
					}
					return prev.map((m, i) => (i === idx ? updated : m));
				});
			},
			onError: (code) => {
				log(`socket error: ${code}`);
				setError(code);
				// No usable signer (extension missing, too old, wrong account): chat can't run here.
				// SIGNER_REFUSED is only "waiting for the extension's permission", so chat stays usable.
				if (code.startsWith("SIGNER_") && code !== SIGNER_REFUSED) {
					setStatus("unavailable");
				}
				// MLS_HANDSHAKE_TIMEOUT is a one-time "still working on it" signal
				// fired 60s into a handshake that hasn't completed yet -- not a
				// failure. The handshake keeps retrying indefinitely afterward
				// (e.g. until the peer logs in), so marking an in-flight message
				// "failed" here would be exactly the false-failure/duplicate-send
				// problem scheduleTimeoutIfOpen exists to avoid.
				//
				// MLS never takes this path at all: its errors are socket-wide (and the shared
				// inbox fans other conversations' errors out to every socket), so "fail the first
				// sending bubble" blamed whichever message happened to be in flight -- and a retry
				// of it then delivered a duplicate. Each MLS message reports its own outcome
				// through `onPublished` instead (see `sendOnSocket`).
				if (CHAT_TRANSPORT !== "mls" && code !== "NO_TOKEN" && code !== "MLS_HANDSHAKE_TIMEOUT") {
					setMessages((prev) => {
						const idx = prev.findIndex((m) => m.status === "sending");
						if (idx === -1) {
							return prev;
						}
						const clientId = prev[idx].clientId;
						if (clientId) {
							clearTimeoutFor(clientId);
						}
						log(`marking in-flight message ${clientId ?? "(no clientId)"} failed due to socket error ${code}`);
						return prev.map((m, i) => (i === idx ? { ...m, status: "failed" } : m));
					});
				}
			},
			// Nostr-only: fires on a disconnect->reconnect transition. Reuses the
			// existing retry/reconciliation path instead of a dedicated send
			// queue — see T3 plan for why.
			onReconnected: () => {
				log("socket reconnected -- retrying any failed sends");
				retryAllFailed();
			},
		};
		const socket =
			CHAT_TRANSPORT === "mls"
				? new MlsChatSocket(peerNpub, handlers)
				: CHAT_TRANSPORT === "nostr"
					? new NostrDmSocket(peerNpub, handlers)
					: new ChatSocket(peerNpub, handlers);
		socketRef.current = socket;

		return () => {
			log(`effect cleanup -- closing socket for peer ${short(peerNpub)}`);
			cancelled = true;
			socket.close();
			socketRef.current = null;
			timeouts.forEach((timer) => clearTimeout(timer));
			timeouts.clear();
		};
	}, [peerNpub, mergeMessage, clearTimeoutFor, retryAllFailed, scheduleTimeout, isFromMe, ownership]);

	const sendMessage = useCallback((body: string, attachments?: ChatAttachment[]) => {
		const text = body.trim();
		if (!text && !attachments?.length) {
			return false;
		}

		const clientId = crypto.randomUUID();
		log(`sendMessage: ${clientId} (${text.length} char(s), ${attachments?.length ?? 0} attachment(s)), socket present: ${!!socketRef.current}`);
		const optimistic: ChatMessage = {
			id: nextTempIdRef.current--,
			conversation_id: -1,
			sender_user_id: OPTIMISTIC_SENDER_ID,
			body: text,
			// Server time: the peer sees this stamp, so a wrong device clock must not move it.
			created_at: new Date(serverNowMs()).toISOString(),
			status: "sending",
			clientId,
			...(attachments?.length ? { attachments } : {}),
		};

		setMessages((prev) => sortMessages([...prev, optimistic]));
		scheduleTimeoutIfOpen(clientId);

		const ok = sendOnSocket(clientId, text, attachments, optimistic.created_at);
		if (!ok) {
			log(`sendMessage: ${clientId} rejected synchronously by socket`);
			markFailed(clientId);
		}
		return true;
	}, [scheduleTimeoutIfOpen, markFailed, sendOnSocket]);

	/** Messages written but not yet published (queued or in flight). On MLS a queued
	 * message lives only in this page's memory until the other person comes online, so
	 * leaving discards it -- callers warn first (see `confirmDiscardUnsent`). */
	const hasUnsent = messages.some((m) => !!m.clientId && m.status === "sending");

	useEffect(() => {
		if (!hasUnsent) return;
		// Only while something is unsent: a beforeunload listener can keep the page out of
		// the browser's back/forward cache.
		const onBeforeUnload = (e: BeforeUnloadEvent) => {
			e.preventDefault();
			e.returnValue = "";
		};
		window.addEventListener("beforeunload", onBeforeUnload);
		return () => window.removeEventListener("beforeunload", onBeforeUnload);
	}, [hasUnsent]);

	const resolvedPeerId: string | number | null =
		usesNostrIdentity() ? (peerNpub ? convertToHex(peerNpub) : null) : peerUserId;

	/**
	 * Encrypts a file against the active MLS group for upload (AD-101 M4). Only meaningful on
	 * the MLS transport -- the WebSocket/NIP-17 transports don't do encrypted attachments, so
	 * this rejects on them rather than silently no-op'ing (a caller that reaches this without
	 * checking the transport has a bug worth surfacing, not hiding).
	 */
	const prepareAttachment = useCallback(
		(bytes: Uint8Array, mime: string, filename: string, maxSizeBytes: number) => {
			const socket = socketRef.current;
			if (!(socket instanceof MlsChatSocket)) {
				return Promise.reject(new Error("Attachments require the MLS chat transport"));
			}
			return socket.encryptForUpload(bytes, mime, filename, maxSizeBytes);
		},
		[],
	);

	/** Decrypts a downloaded Blossom blob against the active MLS group (AD-101 M4). */
	const decryptAttachment = useCallback((imetaTagJson: string, ciphertext: Uint8Array) => {
		const socket = socketRef.current;
		if (!(socket instanceof MlsChatSocket)) {
			return Promise.reject(new Error("Attachments require the MLS chat transport"));
		}
		return socket.decryptDownload(imetaTagJson, ciphertext);
	}, []);

	useEffect(() => {
		if (CHAT_TRANSPORT !== "mls") return;
		// The socket raises SIGNER_REFUSED when the extension pauses; nothing reports the resume.
		return subscribeChatSignerPaused((paused) => {
			if (!paused) setError((current) => (current === SIGNER_REFUSED ? null : current));
		});
	}, []);

	return {
		messages,
		status,
		error,
		sendMessage,
		retryMessage,
		hasUnsent,
		resolvedPeerId,
		prepareAttachment,
		decryptAttachment,
	};
}
