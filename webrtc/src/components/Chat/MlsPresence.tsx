// Keeps chat working on every page, so new messages pop up and reach the Messages list without
// that chat open. This runs while a client or lawyer is signed in. When it fails they report no
// "New message received" alert, a chat from the phone app missing from the list, or others
// unable to start a chat with them.
import { useEffect, useRef } from "react";
import { nip19 } from "nostr-tools";
import { useTokenState } from "../States/AuthStates";
import { getChatSigner, hasChatKey, subscribeChatSignerPaused } from "../Utils/chatSignerAccount";
import type { ChatSigner } from "../Utils/chatSigner";
import { CHAT_MULTI_DEVICE, CHAT_OFFLINE_DELIVERY, CHAT_TRANSPORT } from "../../config/api";
import { isMlsSupported } from "../Utils/mlsEngine";
import { getSharedMlsSession, ensureOwnKeyPackagePublished, KEY_PACKAGE_REFRESH_MS } from "../Utils/mlsEngineShared";
import { getSharedInbox } from "../Utils/mlsInboxShared";
import { ACK_OF_TAG, isAckMessage, isRoomControlMessage, isRoomGroupForDm, isRoomName } from "../Utils/mlsGroupKind";
import { isRetiredRoomGroup } from "../Utils/mlsChatSocket";
import { mlsToChatMessage } from "../Utils/mlsChatMessage";
import { getCachedPeerActivity, putCachedMessages } from "../Utils/chatCache";
import { resolveMlsRelays, sendGroupMessage } from "../Utils/mlsTransport";
import { convertToHex, fetchDmRelays, DEFAULT_RELAYS } from "../Utils/NostrUtilsGlobal";
import { showAlert } from "../Utils/AlertContext";
import { notifyConversationListChanged, triggerUnreadRefresh } from "../../hooks/useUnreadMessages";
import { isChatOpenWith } from "./openChats";
import { announceNewMessage } from "./newMessageNotice";
import { createDmCatchUp, type DmCatchUp } from "./dmCatchUp";
import { adoptConversation, resetConversationAdoption } from "./conversationAdoption";
import api from "../Utils/apiClient";
import { getCachedPeerInvite, putCachedPeerInvite, putLeftOut } from "../Utils/mlsStateCache";
import type { ChatMessage } from "../Utils/chatSocket";
import { chatMayRunHere } from "./chatOwnership";
import { useChatOwnerGate } from "./useChatOwnerGate";
import { serverNowS } from "../Utils/serverClock";

const log = (...args: unknown[]) => console.debug("[mls-presence]", ...args);

/** Minimum gap between "new message" toasts, so a burst of welcomes (e.g. several
 * conversations restored at once) doesn't spam the user with one toast each. */
const TOAST_DEBOUNCE_MS = 5_000;

/** Backoff between presence-setup attempts (see `start()` below). */
const PRESENCE_RETRY_MS = 5_000;

/** Consecutive rejected key-package publishes before telling the user. */
const KEY_PACKAGE_FAILURES_BEFORE_WARNING = 3;

/** A background message older than presence's own start (minus this slack) is history
 * replayed by the relays, not something that just arrived -- no toast for it. */
const FRESH_MESSAGE_SLACK_MS = 120_000;

/**
 * Mounted once at the app root (see `main.tsx`), a sibling of `<Routes/>` — runs for the whole authenticated session regardless of
 * which page is open, not just while a `MlsChatSocket` happens to be open on
 * the Messages page.
 *
 * Without this, a logged-in client/lawyer's key package only stays fresh (and
 * their shared inbox only stays subscribed) while they have some conversation
 * open in Messages — so a brand-new peer's first message could sit undelivered
 * until the recipient happens to navigate there. This component keeps both
 * warm for the entire session, and surfaces a brand-new incoming conversation
 * (unread badge + toast) immediately rather than waiting for the next 30s
 * unread-poll or a page navigation.
 *
 * Reuses the same per-user singletons `MlsChatSocket` does
 * (`mlsEngineShared.ts` / `mlsInboxShared.ts`) rather than constructing a full
 * `MlsChatSocket` — there is no specific peer here, only "stay present." Its
 * own welcome listener is peer-agnostic and coexists safely with any
 * page-level socket's listener (both are independent entries in the same
 * ref-counted, multi-listener singleton).
 */
export default function MlsPresence() {
  // Identity, not the token itself: the access token is replaced on every refresh
  // (~5 min), and depending on its value tore the whole presence down and rebuilt it
  // each time -- replaying the inbox and re-firing old welcomes as fresh "new
  // message" toasts. The npub still restarts it on an account switch.
  const loggedIn = useTokenState((s) => !!s.accessToken);
  const npub = useTokenState((s) => s.npub);
  const authContext = useTokenState((s) => s.authContext);
  const lastToastAtRef = useRef(0);
  const runsMlsChat =
    CHAT_TRANSPORT === "mls" &&
    loggedIn &&
    (authContext === "client" || authContext === "lawyer") &&
    hasChatKey() &&
    isMlsSupported();
  // Presence never pulls chat to this tab, it only claims chat when no tab has it.
  const ownership = useChatOwnerGate(runsMlsChat ? npub : null, null);

  useEffect(() => {
    if (CHAT_TRANSPORT !== "mls") {
      return; // this transport's storage/relay model doesn't apply otherwise
    }
    if (!loggedIn || (authContext !== "client" && authContext !== "lawyer")) {
      return; // only the two roles that participate in 1:1 MLS chat at all
    }

    if (!hasChatKey()) {
      return; // no key and no usable extension for this session: chat can't run
    }
    if (!isMlsSupported()) {
      return; // no WebAssembly support
    }
    if (!chatMayRunHere()) {
      return; // another tab of this account runs chat; this effect re-runs if that changes
    }
    let cancelled = false;
    let signer: ChatSigner | null = null;
    let unsubscribePaused: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let unregisterWelcome: (() => void) | null = null;
    let unregisterUnrouted: (() => void) | null = null;
    let catchUp: DmCatchUp | null = null;
    const startedAtMs = Date.now();
    let keyPackageFailures = 0;
    let warnedAboutKeyPackage = false;
    /** Per group: is it a video-room line's? Remembered so history is read once. */
    const roomGroupVerdicts = new Map<string, boolean>();

    /** Retries a rejected key-package publish every PRESENCE_RETRY_MS until one
     * lands, re-resolving relays each time; warns once after a few failures. */
    const retryKeyPackage = async (failuresSoFar: number): Promise<void> => {
      keyPackageFailures = failuresSoFar;
      while (!cancelled) {
        if (keyPackageFailures >= KEY_PACKAGE_FAILURES_BEFORE_WARNING && !warnedAboutKeyPackage) {
          warnedAboutKeyPackage = true;
          showAlert(
            "Chat can't reach its relays right now. Others may not be able to start a conversation with you. Retrying…",
            "warning",
          );
        }
        await new Promise((r) => setTimeout(r, PRESENCE_RETRY_MS));
        if (cancelled) return;
        try {
          if (!signer) return;
          const session = await getSharedMlsSession(signer);
          const relays = await resolveMlsRelays([await session.publicKeyHex()], {
            fetchDmRelays,
            defaultRelays: DEFAULT_RELAYS,
          });
          if (await ensureOwnKeyPackagePublished(signer, relays)) {
            log(`key package published after ${keyPackageFailures} rejected attempt(s)`);
            keyPackageFailures = 0;
            return;
          }
        } catch (e) {
          log("key package retry threw:", e);
        }
        keyPackageFailures += 1;
      }
    };

    const toastNewMessage = () => {
      const now = Date.now();
      if (now - lastToastAtRef.current > TOAST_DEBOUNCE_MS) {
        lastToastAtRef.current = now;
        showAlert("New message received", "info");
      }
    };

    const attemptStart = async () => {
      const signerResult = await getChatSigner();
      if (cancelled) return;
      if (!signerResult.ok) {
        log("no chat signer for this session:", signerResult.reason);
        return;
      }
      const ownSigner = signerResult.signer;
      signer = ownSigner;
      const session = await getSharedMlsSession(ownSigner);
      if (cancelled) return;
      const ownPubkeyHex = await session.publicKeyHex();
      const relays = await resolveMlsRelays([ownPubkeyHex], { fetchDmRelays, defaultRelays: DEFAULT_RELAYS });
      if (cancelled) return;

      // `false` is a real failure, not a soft one: every relay rejected the key
      // package, so nobody can START a conversation with this user. Retried in the
      // background (re-resolving relays each time) rather than thrown -- the inbox
      // below must still open, or existing conversations would go deaf too.
      const published = await ensureOwnKeyPackagePublished(ownSigner, relays);
      if (cancelled) return;
      if (published) {
        log("presence established; key package published, starting heartbeat");
      } else {
        log("presence established, but every relay rejected the key package; retrying in the background");
        void retryKeyPackage(1);
      }
      heartbeat = setInterval(() => {
        void ensureOwnKeyPackagePublished(ownSigner, relays);
      }, KEY_PACKAGE_REFRESH_MS);
      if (cancelled) return;

      const ownNpub = nip19.npubEncode(ownPubkeyHex);

      /** A 1:1 message for a chat that isn't on screen: list, badge, and the card or alert. */
      const recordBackgroundMessage = async (peerHex: string, peerNpub: string, message: ChatMessage, createdAtMs: number) => {
        await putCachedMessages(ownNpub, peerNpub, [message]);
        log("background message recorded for the conversation list and badge");
        triggerUnreadRefresh();
        notifyConversationListChanged();
        // No pop-up for the chat already on screen: the message shows there itself. The
        // card in the client/lawyer layouts can open the chat; a page without one gets the
        // plain alert, so no message goes unannounced.
        if (createdAtMs >= startedAtMs - FRESH_MESSAGE_SLACK_MS && !isChatOpenWith(peerHex)) {
          if (!announceNewMessage({ peerHex, peerNpub })) {
            toastNewMessage();
          }
        }
      };

      /** Two ticks for the sender: this app has their message, even with the chat not open.
       * Not retried here; opening the chat sends any receipt that didn't go out. */
      const sendReceipt = (mlsGroupId: string, messageId: string) => {
        session
          .createMessage(mlsGroupId, "", JSON.stringify([[ACK_OF_TAG, messageId]]), undefined)
          .then((eventJson) => sendGroupMessage(eventJson, relays))
          .then((accepted) => {
            if (!accepted) log("receipt rejected by every relay for", messageId);
          })
          .catch((e) => log("could not send a receipt for", messageId, e));
      };

      if (CHAT_OFFLINE_DELIVERY) {
        catchUp = createDmCatchUp({
          onMessage: (peerNpub, message) => {
            const peerHex = String(message.sender_user_id);
            if (peerHex === ownPubkeyHex || cancelled) return;
            void (async () => {
              if ((await adoptConversation(ownNpub, peerNpub)) === "refused" || cancelled) return;
              await recordBackgroundMessage(peerHex, peerNpub, message, Date.parse(message.created_at));
            })().catch((e) => log("could not record a message from catch-up:", e));
          },
        });
      }

      /** Keeps only the newest invitation per person; reports whether this one was newer. */
      const rememberInvite = async (peerHex: string, groupId: string, at: number): Promise<boolean> => {
        const existing = await getCachedPeerInvite(ownNpub, peerHex);
        if (existing && existing.at >= at) return false;
        await putCachedPeerInvite(ownNpub, peerHex, { groupId, at });
        return true;
      };

      const inbox = getSharedInbox(session, ownSigner, relays);
      // Shown on every page, not only Messages: while the extension withholds permission
      // the mailbox can't be refreshed, so nobody new can start a chat with this person.
      unsubscribePaused = subscribeChatSignerPaused((paused) => {
        if (cancelled) return;
        if (paused) {
          showAlert(
            "Chat needs your Nostr extension's permission. Unlock it and choose Try again in Messages, or others can't reach you in chat.",
            "warning",
          );
          return;
        }
        inbox.retryRefused();
        void ensureOwnKeyPackagePublished(ownSigner, relays);
      });
      unregisterWelcome = inbox.registerWelcomeListener({
        // The other person built a room this device is not in. Written down because the chat
        // that can answer it is usually not open yet: it reads this when it opens.
        onInvitationForOtherDevice: ({ from, createdAt }) => {
          if (!CHAT_MULTI_DEVICE || cancelled) return;
          void putLeftOut(ownNpub, from, createdAt ?? serverNowS()).then((record) => {
            if (record && !record.answered && catchUp && !cancelled) {
              catchUp.enqueue(nip19.npubEncode(from), { urgent: true });
            }
          });
        },
        onGroupJoined: ({ mlsGroupId, welcomeCreatedAt }) => {
          void (async () => {
            // Every welcome reaches this listener, including each video-room chat
            // line's (one per participant per room join). Those aren't messages --
            // the room's own chat panel shows them -- so no badge refresh or toast.
            let peerHex: string | undefined;
            try {
              const group = (await session.getGroups()).find((g) => g.mlsGroupId === mlsGroupId);
              if (group && isRoomName(group)) {
                log("welcome for a video-room chat line; not a new message");
                return;
              }
              peerHex = group?.memberPubkeys.find((m) => m !== ownPubkeyHex);
            } catch (e) {
              log("could not look up the welcomed group; treating it as a conversation:", e);
            }
            // Offline delivery: they built a new room, typically after a logout. Remember it,
            // and catch the conversation up now, so it moves there and re-sends anything stuck
            // without this chat being open.
            if (catchUp && peerHex && !cancelled) {
              const newer = await rememberInvite(peerHex, mlsGroupId, welcomeCreatedAt ?? serverNowS());
              if (newer && !cancelled) {
                console.warn(`[mls] catch-up: new invitation into ${mlsGroupId}; catching that conversation up`);
                catchUp.enqueue(nip19.npubEncode(peerHex), { urgent: true });
              }
            }
            if (cancelled) return;
            // Badge only. The "New message" toast fires for the conversation's first
            // real message (see the unrouted listener below), not for its welcome:
            // the relays replay recent welcomes on every inbox open, so a welcome
            // says nothing about whether anything new just arrived.
            log("welcome received in the background; refreshing unread badge");
            triggerUnreadRefresh();
            notifyConversationListChanged();
          })();
        },
      });

      // A 1:1 message for a thread nobody has open: record it where the badge and
      // the conversation list read (chatCache), so it doesn't stay invisible until
      // the user happens to open that exact conversation.
      unregisterUnrouted = inbox.registerUnroutedListener((msg, mlsGroupId) => {
        void (async () => {
          if (msg.sender === ownPubkeyHex) return; // our own echo; useChat owns those rows
          if (isRoomControlMessage(msg)) {
            // A room line's challenge: whatever we thought, this group is a room's.
            roomGroupVerdicts.set(mlsGroupId, true);
            return;
          }
          if (isAckMessage(msg)) return;
          const hasAttachment = (msg.tags ?? []).some((t) => t[0] === "imeta");
          if (!msg.content.trim() && !hasAttachment) return;
          try {
            const group = (await session.getGroups()).find((g) => g.mlsGroupId === mlsGroupId);
            const members = new Set(group?.memberPubkeys ?? []);
            if (!group || members.size !== 2 || !members.has(ownPubkeyHex)) return;
            const peerHex = [...members].find((m) => m !== ownPubkeyHex);
            if (!peerHex || msg.sender !== peerHex) return;
            if (isRoomName(group) || isRetiredRoomGroup(mlsGroupId)) return;
            let isRoom = roomGroupVerdicts.get(mlsGroupId);
            if (isRoom === undefined) {
              // Only a pre-kind group (named like a 1:1) needs its history read.
              isRoom = isRoomGroupForDm(group, await session.getMessages(mlsGroupId), peerHex);
              roomGroupVerdicts.set(mlsGroupId, isRoom);
            }
            if (isRoom || cancelled) return;
            const peerNpub = nip19.npubEncode(peerHex);
            // The list only shows chats the server knows, and the server decides who may chat
            // (lawyer↔lawyer, lawyer↔client). A chat started on the phone app has no record yet;
            // a refused sender, such as another client, gets no record, no pop-up and no receipt.
            if ((await adoptConversation(ownNpub, peerNpub)) === "refused") {
              log("message from someone this account may not chat with; ignored");
              return;
            }
            if (cancelled) return;
            const message = mlsToChatMessage(msg);
            await recordBackgroundMessage(peerHex, peerNpub, message, msg.createdAt * 1000);
            sendReceipt(mlsGroupId, String(message.id));
          } catch (e) {
            log("could not record a background message:", e);
          }
        })();
      });

      let rows: { peer_npub: string }[] | null = null;
      try {
        const { data } = await api.get<{ conversations?: { peer_npub: string }[] }>("/api/chat/conversations");
        rows = data.conversations ?? [];
      } catch (e) {
        console.warn("[mls] could not list conversations:", e);
      }

      // Offline delivery: on a fresh login or a new device this engine has no room for some
      // conversations, and nothing would build one until that chat is opened.
      if (catchUp && rows) {
        try {
          const groups = await session.getGroups();
          const missing = rows.filter((row) => {
            const peerHex = convertToHex(row.peer_npub);
            return (
              !!peerHex &&
              !groups.some(
                (g) =>
                  !isRoomName(g) &&
                  g.memberPubkeys.length === 2 &&
                  g.memberPubkeys.includes(ownPubkeyHex) &&
                  g.memberPubkeys.includes(peerHex),
              )
            );
          });
          console.warn(`[mls] catch-up: ${missing.length} of ${rows.length} conversation(s) have no room on this device`);
          if (!cancelled) missing.forEach((row) => catchUp?.enqueue(row.peer_npub));
        } catch (e) {
          console.warn("[mls] catch-up: could not look up this device's rooms:", e);
        }
      }

      // Someone whose message arrived while their chat couldn't be listed (the server was
      // unreachable) would otherwise stay off the list until they write again.
      if (rows) {
        const listedPeers = new Set(rows.map((row) => row.peer_npub));
        void (async () => {
          const earlier = [...(await getCachedPeerActivity(ownNpub)).keys()].filter((p) => !listedPeers.has(p));
          let added = false;
          for (const peerNpub of earlier) {
            if (cancelled) return;
            if ((await adoptConversation(ownNpub, peerNpub)) === "listed") added = true;
          }
          if (added && !cancelled) notifyConversationListChanged();
        })().catch((e) => log("could not list earlier senders:", e));
      }
    };

    /**
     * Retries indefinitely (while mounted) rather than letting a failure kill
     * presence for the whole session — matching `MlsChatSocket.setup()`'s
     * "no permanent give-up" treatment of the same operations. Relay
     * resolution in particular throws outright when relay discovery can't
     * reach its relay, and an unhandled rejection here previously left the
     * user with no key-package heartbeat and no background inbox at all, i.e.
     * silently undeliverable to — the exact failure mode this component
     * exists to prevent. Partial progress is torn down before each retry so a
     * later attempt can't stack a second heartbeat/listener.
     */
    const start = async () => {
      while (!cancelled) {
        try {
          await attemptStart();
          return;
        } catch (e) {
          log("presence setup failed, retrying:", e);
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          unregisterWelcome?.();
          unregisterWelcome = null;
          unregisterUnrouted?.();
          unregisterUnrouted = null;
          unsubscribePaused?.();
          unsubscribePaused = null;
          catchUp?.stop();
          catchUp = null;
          await new Promise((r) => setTimeout(r, PRESENCE_RETRY_MS));
        }
      }
    };
    void start();

    return () => {
      cancelled = true;
      if (heartbeat) {
        clearInterval(heartbeat);
      }
      unregisterWelcome?.();
      unregisterUnrouted?.();
      unsubscribePaused?.();
      catchUp?.stop();
      resetConversationAdoption();
    };
  }, [loggedIn, npub, authContext, ownership]);

  return null;
}
