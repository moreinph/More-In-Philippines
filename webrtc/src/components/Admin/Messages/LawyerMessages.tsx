// The lawyer's Chat tab: conversations grouped under Lawyers and Clients, booked clients to start
// a chat with under My clients, a booking strip in each client's thread, and a New button to
// message another lawyer. This runs when the lawyer opens Chat or picks a conversation or client.
// When it fails they report "No conversations yet" despite messages, a thread that won't load, a
// booked client missing from My clients, no booking shown for a client, a missed reschedule
// request, or the Invoice and Contract buttons missing for a client.
import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { format, isToday, isYesterday } from "date-fns";
import {
  Box, Typography, Stack, Avatar, Chip, Button, IconButton,
  TextField, Alert, Skeleton,
  useTheme, useMediaQuery, Tooltip, Badge, SvgIcon,
} from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import SendIcon from "@mui/icons-material/Send";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import { alpha, darken, getContrastRatio, lighten } from "@mui/material/styles";
import NetworkCheckIcon from "@mui/icons-material/NetworkCheck";
import ChatDiagPanel from "../../Chat/ChatDiagPanel";
import { useChatDiagToggle } from "../../Chat/chatDiagVisibility";
import ForumOutlinedIcon from "@mui/icons-material/ForumOutlined";
import AddCommentOutlinedIcon from "@mui/icons-material/AddCommentOutlined";
import CurrencyBitcoinIcon from "@mui/icons-material/CurrencyBitcoin";
import DrawOutlinedIcon from "@mui/icons-material/DrawOutlined";
import FolderOutlinedIcon from "@mui/icons-material/FolderOutlined";
import api, { extractApiError } from "../../Utils/apiClient";
import { convertToHex, fetchMetadata, fetchMetadataMany, resolveDisplayName } from "../../Utils/NostrUtilsGlobal";
import { showAlert } from "../../Utils/AlertContext";
import { UNSENT_WAITING_TEXT, confirmDiscardUnsent } from "../../Chat/unsentGuard";
import { useChat } from "../../../hooks/useChat";
import { CHAT_TRANSPORT } from "../../../config/api";
import { serverChatSummary } from "../../Chat/serverChatSummary";
import { chatEncryptionLabel } from "../../Utils/chatEncryptionLabel";
import type { ChatAttachment } from "../../Utils/chatSocket";
import { getCachedPeerActivity } from "../../Utils/chatCache";
import { markPeerReadAt, migrateMissingLastReadMarkers, unreadCountsFromActivity } from "../../Utils/chatLastRead";
import { ciphertextHashFromUrl } from "../../Utils/blossomBlob";
import { AttachmentPicker, type AttachmentPickerHandle } from "../../Chat/AttachmentPicker";
import { AttachmentBubble } from "../../Chat/AttachmentBubble";
import { ownBubbleColors } from "../../Chat/messageBubble";
import { chatSurfaces, composerFieldSx } from "../../Chat/chatSurfaces";
import MessageMeta from "../../Chat/MessageMeta";
import { ChatElsewhereNotice } from "../../Chat/ChatElsewhereNotice";
import { ChatSignerNotice } from "../../Chat/ChatSignerNotice";
import { ChatSecurityLink } from "../../Chat/ChatSecurityLink";
import { ChatUnavailableNotice } from "../../Chat/ChatUnavailableNotice";
import { AttachmentArchivePanel } from "../../Chat/AttachmentArchivePanel";
import { ConversationDetailsPanel } from "../../Chat/ConversationDetailsPanel";
import { ChatEncryptionChip } from "../../Chat/ChatEncryptionChip";
import { PeerNpubCopy } from "../../Chat/PeerNpubCopy";
import { CHAT_HEADER_MIN_HEIGHT } from "../../Chat/chatLayout";
import { useConversationAttachments } from "../../Chat/useConversationAttachments";
import { buildArchiveRows } from "../../Utils/attachmentArchive";
import { useTokenState } from "../../States/AuthStates";
import { triggerUnreadRefresh, useConversationListChanged } from "../../../hooks/useUnreadMessages";
import NewMessageDialog from "../../Client/NewMessageDialog";
import type { LawyerBooking } from "../Clients/clientRoster";
import type { RescheduleRequest } from "../dashboardRequests";
import { bookedClients } from "./bookedClients";
import { bannerBooking, npubsWithRequest } from "./chatBookingBanner";
import BookingBanner from "./BookingBanner";
import { ClientStartCard, MyClientsSection, type NamedClient } from "./MyClients";
import { useBookingRevision } from "../../Utils/realtime/useLiveRevision";
import { usePageTitle } from "../../Chat/unreadTitle";
import { serverNowMs } from "../../Utils/serverClock";

/** Background poll cadence so unread counts / new conversations stay fresh. */
const CONVERSATIONS_POLL_MS = 15_000;

/**
 * A Host's one accent serves both modes, so a navy brand colour lands on the near-black dark
 * ground and all but vanishes. Lighten it (darken in light mode) in small steps only until it
 * reaches the 3:1 an icon needs, so it stays as close to the brand as it can.
 */
function readableAccent(accent: string, background: string, isDark: boolean): string {
  let ink = accent;
  for (let k = 0.15; getContrastRatio(ink, background) < 3 && k < 1; k += 0.15) {
    ink = isDark ? lighten(accent, k) : darken(accent, k);
  }
  return ink;
}

function notWiredUp(feature: string) {
  showAlert(`${feature} isn't wired up yet.`, "info");
}

// ─── types ──────────────────────────────────────────────────────────────────

interface Conversation {
  conversationId: number;
  peerUserId: number;
  peerNpub: string;
  peerProfilePic: string | null;
  displayName: string;
  lastMessageAt: string | null;
  lastBody: string | null;
  lastMessageIsMine: boolean;
  unread: number;
  peerIsLawyer: boolean;
}

interface ConversationApiRow {
  conversation_id: number;
  peer_user_id: number;
  peer_npub: string;
  peer_profile_pic: string | null;
  peer_is_lawyer?: boolean;
  last_message_at: string | null;
  last_message_body: string | null;
  last_message_sender_user_id: number | null;
  unread_count: number;
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function shortNpub(npub: string): string {
  return `${npub.slice(0, 10)}…${npub.slice(-4)}`;
}

/** Theme-driven avatar tone per conversation (was a hardcoded hex array —
 * flagged in the Stage 4 audit as needing this exact fix). Hash into a set
 * of real theme tokens instead of arbitrary literal colors. */
function avatarColorKey(seed: string): "primary.main" | "success.main" | "warning.main" | "info.main" | "error.main" {
  const keys = ["primary.main", "success.main", "warning.main", "info.main", "error.main"] as const;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  return keys[Math.abs(hash) % keys.length];
}

/** Initials from a real resolved display name; falls back to a stand-in
 * character from the npub only while the name hasn't resolved yet. */
function avatarLetter(name: string, npub: string): string {
  const trimmed = name.trim();
  if (trimmed && !trimmed.startsWith("npub1")) {
    return trimmed.split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
  }
  return npub[5]?.toUpperCase() ?? "?";
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isToday(d)) return format(d, "h:mm a");
  if (isYesterday(d)) return "Yesterday";
  return format(d, "MMM d");
}

function mapConversation(row: ConversationApiRow): Conversation {
  return {
    conversationId: row.conversation_id,
    peerUserId: row.peer_user_id,
    peerNpub: row.peer_npub,
    peerProfilePic: row.peer_profile_pic,
    displayName: shortNpub(row.peer_npub),
    peerIsLawyer: row.peer_is_lawyer ?? false,
    ...serverChatSummary(row, CHAT_TRANSPORT),
  };
}

// ─── component ───────────────────────────────────────────────────────────────

export default function LawyerMessages() {
  usePageTitle("Chat");
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("md"));
  // Below lg, a 320px list plus a 380px docked panel leaves the chat too narrow to read, so the
  // folder opens the Files drawer there instead.
  const panelDocked = useMediaQuery(theme.breakpoints.up("lg"));
  const ownBubble = useMemo(() => ownBubbleColors(theme), [theme]);
  const surfaces = useMemo(() => chatSurfaces(theme), [theme]);

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loadPhase, setLoadPhase] = useState<"loading" | "error" | "empty" | "loaded">("loading");
  const [errorMsg, setErrorMsg] = useState("");

  const [selectedNpub, setSelectedNpub] = useState<string | null>(null);
  const [mobileView, setMobileView] = useState<"list" | "thread">("list");

  const [replyText, setReplyText] = useState("");
  const [composeOpen, setComposeOpen] = useState(false);
  const [startingNpub, setStartingNpub] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const ownNpub = useTokenState((s) => s.npub);
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
  const attachmentPickerRef = useRef<AttachmentPickerHandle>(null);

  const threadRef = useRef<HTMLDivElement>(null);

  const activeConv = conversations.find((c) => c.peerNpub === selectedNpub) ?? null;
  const { visible: diagVisible, toggle: toggleDiag } = useChatDiagToggle();

  const [bookings, setBookings] = useState<LawyerBooking[]>([]);
  const [requests, setRequests] = useState<RescheduleRequest[]>([]);
  const [clientNames, setClientNames] = useState<Map<string, string>>(new Map());
  const [pickedClientNpub, setPickedClientNpub] = useState<string | null>(null);
  const bookingRevision = useBookingRevision();

  // Reloads when a booking or request changes on the server, so a client's new reschedule request
  // or a freshly verified booking shows without leaving Chat. A refusal (an unapproved lawyer) or
  // failure just leaves My clients, the booking strip and the Reschedule mark out; the
  // conversations still work.
  useEffect(() => {
    let live = true;
    api.get<LawyerBooking[]>("/db_api/lawyer_bookings")
      .then(({ data }) => {
        if (!live) return;
        const rows = Array.isArray(data) ? data : [];
        setBookings(rows);
        // One batched lookup: a request per client is refused by public relays.
        const hexByNpub = new Map(bookedClients(rows, Date.now()).map((c) => [c.npub, convertToHex(c.npub)]));
        const hexes = [...hexByNpub.values()].filter((h): h is string => !!h);
        if (hexes.length === 0) return;
        void fetchMetadataMany(hexes)
          .then((profiles) => {
            if (!live || !profiles) return;
            const names = new Map<string, string>();
            for (const [npub, hex] of hexByNpub) {
              const name = hex ? resolveDisplayName(profiles.get(hex)) : undefined;
              if (name) names.set(npub, name);
            }
            setClientNames(names);
          })
          .catch(() => {});
      })
      .catch(() => {});
    Promise.resolve(api.get<RescheduleRequest[]>("/db_api/lawyer_bookings/reschedule_requests"))
      .then(({ data }) => { if (live) setRequests(Array.isArray(data) ? data : []); })
      .catch(() => {});
    return () => { live = false; };
  }, [bookingRevision]);

  const booked = useMemo(() => bookedClients(bookings, Date.now()), [bookings]);
  const requestNpubs = useMemo(() => npubsWithRequest(bookings, requests), [bookings, requests]);
  const lawyerConvs = useMemo(() => conversations.filter((c) => c.peerIsLawyer), [conversations]);
  const clientConvs = useMemo(() => conversations.filter((c) => !c.peerIsLawyer), [conversations]);

  // Only once the conversations are known, or a client who already has a chat would flash here.
  const myClients = useMemo<NamedClient[]>(() => {
    if (loadPhase !== "loaded" && loadPhase !== "empty") return [];
    const chatting = new Set(conversations.map((c) => c.peerNpub));
    return booked
      .filter((c) => !chatting.has(c.npub))
      .map((c) => ({ ...c, name: clientNames.get(c.npub) ?? shortNpub(c.npub) }));
  }, [booked, clientNames, conversations, loadPhase]);
  const pickedClient = myClients.find((c) => c.npub === pickedClientNpub) ?? null;

  const banner = useMemo(
    () => (activeConv && !activeConv.peerIsLawyer ? bannerBooking(bookings, requests, activeConv.peerNpub, Date.now()) : null),
    [activeConv, bookings, requests],
  );

  // Once per request: the thread re-renders on every poll and revision, and repeating the toast
  // each time would bury the lawyer in it.
  const announcedRef = useRef<Set<number>>(new Set());
  const requestId = banner?.request?.id ?? null;
  useEffect(() => {
    if (requestId === null || !activeConv || announcedRef.current.has(requestId)) return;
    announcedRef.current.add(requestId);
    showAlert(`${activeConv.displayName} asked to reschedule. Open the booking to accept or decline.`, "warning");
  }, [requestId, activeConv]);

  // Live thread for the selected conversation (history + realtime over WebSocket).
  const { messages, status, error, sendMessage, retryMessage, hasUnsent, resolvedPeerId, prepareAttachment, decryptAttachment } = useChat(
    selectedNpub,
    activeConv?.peerUserId ?? null,
    // On a phone the chat stays connected behind the conversation list, but isn't on screen.
    { visible: !isMobile || mobileView === "thread" },
  );

  // The MLS transport queues a send while the handshake is still in flight
  // (MlsChatSocket.send()) and flushes it once the peer's key package is fresh, so blocking
  // on "open" for MLS specifically would contradict the "still trying to reach the other
  // party" banner's promise of queue-and-deliver-later. Every other transport's send()
  // either requires an actually-open connection (ChatSocket, the default) or ignores status
  // entirely (NostrDmSocket) -- neither queues, so relaxing this gate for them just let a
  // click look accepted and fail synchronously a moment later, with ChatSocket additionally
  // discarding any attachment and never firing onReconnected to retry it.
  const sendBlocked = CHAT_TRANSPORT === "mls" ? status === "unavailable" || status === "elsewhere" : status !== "open";

  // Attachment recovery panel (AD-101 Phase 6) — one status fetch per selected conversation,
  // shared by the header's withdrawn-count badge and the panel itself.
  const [archiveOpen, setArchiveOpen] = useState(false);
  const {
    status: attachmentStatus,
    loading: attachmentsLoading,
    error: attachmentsError,
    refresh: refreshAttachments,
    withdrawnCount,
  } = useConversationAttachments(activeConv?.conversationId ?? null);
  const attachmentStatusBySha = useMemo(
    () => new Map((attachmentStatus?.blobs ?? []).map((b) => [b.sha256, b])),
    [attachmentStatus],
  );
  const archiveRows = buildArchiveRows(messages, attachmentStatus, resolvedPeerId);

  // ── fetch conversations ────────────────────────────────────────────────────

  // Names resolved via Nostr kind-0 metadata (see the effect below) — read
  // inside loadConversations too, so a background poll re-mapping fresh rows
  // doesn't stomp an already-resolved name back to the shortNpub placeholder.
  const resolvedNamesRef = useRef<Set<string>>(new Set());

  const loadConversations = useCallback(async (showSpinner: boolean) => {
    if (showSpinner) setLoadPhase("loading");
    try {
      const resp = await api.get<{ conversations: ConversationApiRow[] }>("/api/chat/conversations");
      let convs = resp.data.conversations.map(mapConversation);

      // Merge in the locally-cached activity per peer (see chatCache.ts's doc comment): under
      // the MLS transport, no message ever reaches the backend, so the server's
      // last_message_at/last_message_body/unread_count can be months stale (or always empty)
      // for an actively-chatting conversation. Take the later of the two for the
      // timestamp/body/sender together (never mix a cache timestamp with a stale server body),
      // then re-sort -- the server's own ORDER BY is now unreliable for the same reason. Unread
      // is the max of the two sources, defensively correct for the WebSocket transport too
      // (should be a no-op there, since both sources track the same live messages). Per-device
      // only: a second device sees only what it received there.
      const ownNpub = useTokenState.getState().npub;
      if (ownNpub) {
        const activity = await getCachedPeerActivity(ownNpub);
        const lastReadByPeer = migrateMissingLastReadMarkers(ownNpub, activity);
        const unreadCounts = unreadCountsFromActivity(
          activity,
          lastReadByPeer,
          convs.map((c) => ({ peerNpub: c.peerNpub, peerUserId: c.peerUserId })),
        );

        convs = convs.map((c) => {
          const peerActivity = activity.get(c.peerNpub);
          let next = c;
          if (peerActivity && (!c.lastMessageAt || new Date(peerActivity.latest.createdAt) > new Date(c.lastMessageAt))) {
            const peerIdentifiers = [c.peerUserId, convertToHex(c.peerNpub)].filter(
              (v): v is string | number => v !== null,
            );
            next = {
              ...next,
              lastMessageAt: peerActivity.latest.createdAt,
              lastBody: peerActivity.latest.body,
              lastMessageIsMine: !peerIdentifiers.includes(peerActivity.latest.senderUserId),
            };
          }
          return { ...next, unread: Math.max(next.unread, unreadCounts.get(c.peerNpub) ?? 0) };
        });

        convs = [...convs].sort((a, b) => {
          if (!a.lastMessageAt) return 1;
          if (!b.lastMessageAt) return -1;
          return new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
        });
      }

      setConversations((prev) => {
        const prevByNpub = new Map(prev.map((c) => [c.peerNpub, c]));
        return convs.map((c) => {
          const existing = prevByNpub.get(c.peerNpub);
          return existing && resolvedNamesRef.current.has(c.peerNpub)
            ? { ...c, displayName: existing.displayName }
            : c;
        });
      });
      setLoadPhase(convs.length === 0 ? "empty" : "loaded");

      const totalUnread = convs.reduce((sum, c) => sum + c.unread, 0);
      localStorage.setItem("lawyer_unread_messages", totalUnread.toString());
      // `storage` never fires in the tab that wrote it, and the top bar's badge lives in
      // this same tab — without this, it would sit stale until the next 30s poll picks up
      // a value computed by different logic (the server count, not this reconciled total).
      triggerUnreadRefresh();
    } catch (err) {
      // Background polls should not blow away a working view.
      if (showSpinner) {
        setErrorMsg(extractApiError(err));
        setLoadPhase("error");
      }
    }
  }, []);

  useEffect(() => {
    loadConversations(true);
    const interval = setInterval(() => loadConversations(false), CONVERSATIONS_POLL_MS);
    return () => clearInterval(interval);
  }, [loadConversations]);

  // A message for another conversation updates the list with its pop-up, not on the next poll.
  useConversationListChanged(() => loadConversations(false));

  // Resolve real display names via Nostr kind-0 metadata (same pattern used
  // everywhere else in the app) — conversations start out showing a
  // shortened npub as a placeholder until this resolves.
  useEffect(() => {
    const unresolved = conversations.filter((c) => !resolvedNamesRef.current.has(c.peerNpub));
    if (unresolved.length === 0) return;
    unresolved.forEach((c) => resolvedNamesRef.current.add(c.peerNpub));

    unresolved.forEach(async (conv) => {
      try {
        const meta = await fetchMetadata(convertToHex(conv.peerNpub) as string) as
          { display_name?: string; name?: string } | null;
        const name = meta?.display_name || meta?.name;
        if (!name) return;
        setConversations((prev) =>
          prev.map((c) => (c.peerNpub === conv.peerNpub ? { ...c, displayName: name } : c))
        );
      } catch {
        // Keep the shortNpub fallback — non-fatal.
      }
    });
  }, [conversations]);

  // ── scroll to bottom on new messages ──────────────────────────────────────

  useEffect(() => {
    if (threadRef.current) {
      threadRef.current.scrollTop = threadRef.current.scrollHeight;
    }
  }, [selectedNpub, messages]);

  // Bump the active conversation's sidebar row from the live thread the instant a message
  // arrives, rather than waiting up to CONVERSATIONS_POLL_MS for the next background poll to
  // re-read the IndexedDB cache. Carries the preview text and its "You: " attribution across
  // too, not just the timestamp -- otherwise the open conversation's own row sat there showing
  // stale text (or "No messages") next to a freshly-bumped time for up to a full poll cycle.
  // Only ever moves the timestamp forward.
  useEffect(() => {
    if (!selectedNpub || messages.length === 0) return;
    const latest = messages.reduce((newest, m) => (new Date(m.created_at) > new Date(newest.created_at) ? m : newest), messages[0]);
    // An attachment-only message has an empty body; without a stand-in the row would fall back
    // to its "No messages" placeholder, which reads as though nothing was ever sent.
    const preview = latest.body || (latest.attachments?.length ? "Attachment" : "");
    const threadVisible = !isMobile || mobileView === "thread";
    setConversations((prev) => {
      const updated = prev.map((row) => {
        if (row.peerNpub !== selectedNpub) return row;
        // An open, visible thread has nothing unread. A background reload can still count its
        // newest message, e.g. the first one after a split chat heals, and the timestamp check
        // below would then leave that count standing.
        const c = threadVisible && row.unread > 0 ? { ...row, unread: 0 } : row;
        return !c.lastMessageAt || new Date(latest.created_at) > new Date(c.lastMessageAt)
          ? {
              ...c,
              lastMessageAt: latest.created_at,
              lastBody: preview,
              lastMessageIsMine: resolvedPeerId !== null ? latest.sender_user_id !== resolvedPeerId : true,
            }
          : c;
      });
      return [...updated].sort((a, b) => {
        if (!a.lastMessageAt) return 1;
        if (!b.lastMessageAt) return -1;
        return new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
      });
    });
  }, [selectedNpub, messages, resolvedPeerId, isMobile, mobileView]);

  // Advances this device's local last-read marker as new messages arrive while the thread stays
  // open -- not just once on select -- otherwise a message that arrives while open would show as
  // unread again the moment the user leaves. Guarded to the thread actually being visible (not
  // just selected) on mobile, mirroring ClientMessages.tsx (a no-op safety net here, since this
  // component's back button already clears `selectedNpub` on the way out).
  useEffect(() => {
    if (!selectedNpub || messages.length === 0) return;
    if (isMobile && mobileView !== "thread") return;
    const latest = messages.reduce((max, m) => (new Date(m.created_at) > new Date(max) ? m.created_at : max), messages[0].created_at);
    const ownNpub = useTokenState.getState().npub;
    if (ownNpub) markPeerReadAt(ownNpub, selectedNpub, latest);
  }, [selectedNpub, messages, isMobile, mobileView]);

  // Switching conversations must not carry attachments encrypted against the previous peer's
  // MLS group over to this one.
  useEffect(() => {
    attachmentPickerRef.current?.clear();
    setPendingAttachments([]);
  }, [selectedNpub]);

  // ── select conversation ────────────────────────────────────────────────────

  /** Opens (or creates) the thread with a colleague or a booked client, then selects it. */
  const startConversation = useCallback(async (npub: string, announceAs?: string) => {
    setStartingNpub(npub);
    setStartError(null);
    try {
      await api.get(`/api/chat/conversations/with/${npub}`);
      await loadConversations(false);
      setSelectedNpub(npub);
      setPickedClientNpub(null);
      setMobileView("thread");
      setComposeOpen(false);
      if (announceAs) showAlert(`Chat started with ${announceAs}`, "success");
    } catch (err) {
      setStartError(extractApiError(err));
    } finally {
      setStartingNpub(null);
    }
  }, [loadConversations]);

  const selectConversation = useCallback(async (conv: Conversation) => {
    if (conv.peerNpub !== selectedNpub && !(await confirmDiscardUnsent(hasUnsent))) return;
    setSelectedNpub(conv.peerNpub);
    setPickedClientNpub(null);
    setMobileView("thread");

    const ownNpub = useTokenState.getState().npub;
    if (ownNpub) markPeerReadAt(ownNpub, conv.peerNpub, new Date(serverNowMs()).toISOString());

    // Clear unread locally and persist on the server.
    setConversations((prev) => {
      const updated = prev.map((c) =>
        c.conversationId === conv.conversationId ? { ...c, unread: 0 } : c
      );
      localStorage.setItem(
        "lawyer_unread_messages",
        updated.reduce((s, c) => s + c.unread, 0).toString()
      );
      return updated;
    });
    triggerUnreadRefresh();

    try {
      await api.post(`/api/chat/conversations/${conv.conversationId}/read`, {});
    } catch {
      // Non-fatal: unread will reconcile on the next poll.
    }
  }, [selectedNpub, hasUnsent]);

  // Picking a client closes the open thread, so ask first about an unsent message there, as
  // switching conversations does.
  const pickClient = useCallback(async (npub: string) => {
    if (selectedNpub && !(await confirmDiscardUnsent(hasUnsent))) return;
    setSelectedNpub(null);
    setPickedClientNpub(npub);
    setStartError(null);
    setMobileView("thread");
  }, [selectedNpub, hasUnsent]);

  // ── deep-link to a client's thread (?peer=), e.g. "Message" from the Clients tab ──────

  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    const peer = searchParams.get("peer");
    if (!peer || peer === selectedNpub || loadPhase === "loading") return;
    const conv = conversations.find((c) => c.peerNpub === peer);
    if (conv) {
      selectConversation(conv);
    } else {
      // No conversation row yet (e.g. this cancellation's auto-message hasn't landed
      // server-side yet) — open the thread directly so useChat can still load/send.
      setSelectedNpub(peer);
      setPickedClientNpub(null);
      setMobileView("thread");
    }
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete("peer");
      return next;
    }, { replace: true });
  }, [searchParams, conversations, loadPhase, selectedNpub, selectConversation, setSearchParams]);

  // ── send reply ──────────────────────────────────────────────────────────────

  const handleSend = () => {
    const text = replyText.trim();
    if ((!text && pendingAttachments.length === 0) || sendBlocked) return;
    if (attachmentPickerRef.current?.hasPending()) return;
    if (sendMessage(text, pendingAttachments.length > 0 ? pendingAttachments : undefined)) {
      setReplyText("");
      setPendingAttachments([]);
      attachmentPickerRef.current?.clear();
    }
  };

  // ── renders ──────────────────────────────────────────────────────────────────

  const renderConversationRow = (conv: Conversation) => {
    const isActive = selectedNpub === conv.peerNpub;
    const preview = conv.lastBody
      ? `${conv.lastMessageIsMine ? "You: " : ""}${conv.lastBody}`
      : "No messages";

    return (
      <Box
        key={conv.conversationId}
        role="listitem"
        onClick={() => selectConversation(conv)}
        aria-current={isActive ? "true" : undefined}
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 1.5,
          mx: 1,
          px: 1.5,
          py: 1.5,
          borderRadius: "10px",
          cursor: "pointer",
          bgcolor: isActive ? surfaces.selected : "transparent",
          transition: "background-color 180ms ease",
          "&:hover": { bgcolor: isActive ? surfaces.selected : surfaces.hover },
        }}
      >
        <Avatar
          src={conv.peerProfilePic ?? undefined}
          sx={{
            width: 48,
            height: 48,
            bgcolor: avatarColorKey(conv.peerNpub),
            fontFamily: '"Cormorant Garamond", serif',
            fontSize: "1.1rem",
            fontWeight: 500,
            flexShrink: 0,
          }}
        >
          {avatarLetter(conv.displayName, conv.peerNpub)}
        </Avatar>

        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center", gap: 1 }}>
            <Stack direction="row" sx={{ alignItems: "center", gap: 0.75, minWidth: 0 }}>
              <Typography
                variant="body2"
                noWrap
                sx={{ fontWeight: conv.unread > 0 ? 700 : isActive ? 600 : 500 }}
              >
                {conv.displayName}
              </Typography>
              {!conv.peerIsLawyer && requestNpubs.has(conv.peerNpub) && (
                  <Chip
                    label="Reschedule"
                    size="small"
                    variant="outlined"
                    sx={(t) => ({
                      height: 18, fontSize: "0.68rem", fontWeight: 600, flexShrink: 0, borderColor: "warning.main",
                      color: t.palette.mode === "dark" ? "warning.light" : "warning.dark",
                      "& .MuiChip-label": { px: 0.75 },
                    })}
                  />
                )}
            </Stack>
            {conv.lastMessageAt && (
              <Typography variant="caption" color="text.disabled" sx={{ flexShrink: 0 }}>
                {formatTimestamp(conv.lastMessageAt)}
              </Typography>
            )}
          </Stack>

          <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center", mt: 0.25 }}>
            <Typography
              variant="caption"
              color="text.secondary"
              noWrap
              sx={{ maxWidth: "80%", fontWeight: conv.unread > 0 ? 600 : 400 }}
            >
              {preview}
            </Typography>
            {conv.unread > 0 && (
              <Chip
                label={conv.unread}
                size="small"
                color="primary"
                sx={{ height: 18, fontSize: "0.7rem", ml: 0.5 }}
              />
            )}
          </Stack>
        </Box>
      </Box>
    );

  };

  const renderConversationList = () => (
    <Box
      sx={{
        width: { xs: "100%", md: 320 },
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        bgcolor: surfaces.sidebar,
      }}
      data-testid="chat-sidebar"
    >
      <Box
        data-testid="chat-list-header"
        sx={{
          minHeight: CHAT_HEADER_MIN_HEIGHT, boxSizing: "border-box",
          px: 2.5, py: 2,
          display: "flex", alignItems: "center",
        }}
      >
        <Typography
          component="h2"
          sx={{ fontSize: 16, fontWeight: 600, color: "text.primary", flex: 1 }}
        >
          Conversations
        </Typography>
        <Button
          size="small"
          startIcon={<AddCommentOutlinedIcon sx={{ fontSize: 18 }} />}
          onClick={() => setComposeOpen(true)}
          sx={{ textTransform: "none" }}
        >
          New
        </Button>
      </Box>

      <Box sx={{ flex: 1, overflowY: "auto", py: 0.75 }}>
        {loadPhase === "loading" &&
          [0, 1, 2, 3].map((i) => (
            <Box key={i} sx={{ display: "flex", alignItems: "center", gap: 1.5, px: 2, py: 1.5 }}>
              <Skeleton variant="circular" width={44} height={44} />
              <Box sx={{ flex: 1 }}>
                <Skeleton variant="text" width="60%" height={18} />
                <Skeleton variant="text" width="80%" height={14} sx={{ mt: 0.5 }} />
              </Box>
            </Box>
          ))}

        {loadPhase === "error" && (
          <Box sx={{ p: 2 }}>
            <Alert
              severity="error"
              action={
                <Button size="small" color="error" onClick={() => loadConversations(true)}>
                  Retry
                </Button>
              }
            >
              {errorMsg}
            </Alert>
          </Box>
        )}

        {loadPhase === "empty" && (
          <Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1, py: 6, px: 3 }}>
            <ForumOutlinedIcon sx={{ fontSize: 40, color: "text.disabled" }} />
            <Typography variant="body2" color="text.secondary" sx={{ textAlign: "center" }}>
              {myClients.length > 0
                ? "No conversations yet. Pick a client below, or message a colleague with New."
                : "No conversations yet. Message a colleague with New, or wait for a client to book."}
            </Typography>
          </Box>
        )}

        {loadPhase === "loaded" &&
          [
            { label: "Lawyers", items: lawyerConvs },
            { label: "Clients", items: clientConvs },
          ]
            .filter((g) => g.items.length > 0)
            .map((group) => (
              <Box key={group.label} component="section">
                <Typography
                  variant="caption"
                  component="h2"
                  sx={{ display: "block", px: 2.5, pt: 1.5, pb: 0.5, fontSize: 12, fontWeight: 600, color: "text.secondary" }}
                >
                  {group.label}
                </Typography>
                <Box role="list" aria-label={group.label}>
                  {group.items.map(renderConversationRow)}
                </Box>
              </Box>
            ))}

        {myClients.length > 0 && (
          <MyClientsSection clients={myClients} selectedNpub={pickedClientNpub} onSelect={(npub) => void pickClient(npub)} />
        )}
      </Box>
    </Box>
  );

  // Bubbles stay out of the keystroke re-render: replyText is page state, and drawing every
  // bubble again on each key made typing lag in a long conversation.
  const bubbles = useMemo(
    () =>
      messages.map((msg, i) => {
        const isMe = resolvedPeerId !== null ? msg.sender_user_id !== resolvedPeerId : true;
        const date = new Date(msg.created_at);
        const prevMsg = messages[i - 1];
        const showDate =
          !prevMsg ||
          format(new Date(prevMsg.created_at), "yyyy-MM-dd") !== format(date, "yyyy-MM-dd");

        return (
          <Box key={msg.id}>
            {showDate && (
              <Box sx={{ display: "flex", justifyContent: "center", my: 1.5 }}>
                <Typography
                  variant="caption"
                  sx={{
                    bgcolor: surfaces.theirBubble,
                    px: 1.5,
                    py: 0.25,
                    borderRadius: 10,
                    color: "text.secondary",
                  }}
                >
                  {isToday(date) ? "Today" : isYesterday(date) ? "Yesterday" : format(date, "MMMM d, yyyy")}
                </Typography>
              </Box>
            )}

            <Box sx={{ display: "flex", justifyContent: isMe ? "flex-end" : "flex-start" }}>
              <Box
                sx={{
                  maxWidth: "min(72%, 720px)",
                  px: 2,
                  py: 1.25,
                  borderRadius: isMe ? "18px 18px 4px 18px" : "18px 18px 18px 4px",
                  bgcolor: isMe ? ownBubble.bgcolor : surfaces.theirBubble,
                  color: isMe ? ownBubble.color : "text.primary",
                  wordBreak: "break-word",
                }}
              >
                {msg.attachments && msg.attachments.length > 0 && (
                  <Stack spacing={0.75} sx={{ mb: msg.body ? 0.75 : 0 }}>
                    {msg.attachments.map((att) => (
                      <AttachmentBubble
                        key={att.imetaTagJson}
                        attachment={att}
                        decryptAttachment={decryptAttachment}
                        status={attachmentStatusBySha.get(ciphertextHashFromUrl(att.url))}
                        serverNow={attachmentStatus?.server_now}
                      />
                    ))}
                  </Stack>
                )}
                {msg.body && <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap' }}>{msg.body}</Typography>}
                <MessageMeta
                  color={isMe ? ownBubble.color : undefined}
                  time={format(date, "h:mm a")}
                  status={msg.status}
                  onRetry={() => msg.clientId && retryMessage(msg.clientId)}
                />
              </Box>
            </Box>
          </Box>
        );
      }),
    [messages, resolvedPeerId, ownBubble, surfaces, decryptAttachment, attachmentStatusBySha, attachmentStatus?.server_now, retryMessage],
  );

  const renderThread = () => {
    if (!activeConv && pickedClient) {
      return (
        <ClientStartCard
          client={pickedClient}
          starting={startingNpub === pickedClient.npub}
          error={startError}
          onStart={() => void startConversation(pickedClient.npub, pickedClient.name)}
          onBack={isMobile ? () => { setPickedClientNpub(null); setMobileView("list"); } : undefined}
        />
      );
    }
    if (!activeConv) {
      const isDark = theme.palette.mode === "dark";
      const ink = readableAccent(theme.palette.primary.main, surfaces.thread, isDark);
      return (
        <Box
          data-testid="chat-empty-pane"
          sx={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            textAlign: "center",
            px: 3,
            bgcolor: surfaces.thread,
          }}
        >
          <Box
            sx={{
              width: 56,
              height: 56,
              borderRadius: "50%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              bgcolor: alpha(ink, isDark ? 0.14 : 0.1),
              boxShadow: `0 0 0 8px ${alpha(ink, isDark ? 0.05 : 0.04)}`,
            }}
          >
            <SvgIcon
              data-testid="chat-empty-icon"
              htmlColor={ink}
              sx={{ fontSize: 26, fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinejoin: "round" }}
            >
              <path d="M4 5h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9l-5 4v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" />
              <path d="M8.5 10.5h7M8.5 13h4" />
            </SvgIcon>
          </Box>
          <Typography component="h2" sx={{ mt: 2.5, fontSize: 18, fontWeight: 600, lineHeight: 1.2, letterSpacing: "-0.01em" }}>
            Select a conversation
          </Typography>
          <Typography sx={{ mt: 0.5, fontSize: 14, lineHeight: 1.5, color: "text.secondary" }}>
            Choose one from the list to view your messages.
          </Typography>
          <Box
            sx={{
              mt: 2.5,
              display: "inline-flex",
              alignItems: "center",
              gap: 1,
              px: 1.25,
              py: 0.5,
              borderRadius: 999,
              bgcolor: surfaces.theirBubble,
            }}
          >
            <LockOutlinedIcon htmlColor={ink} sx={{ fontSize: 13 }} />
            <Typography sx={{ fontSize: 12, lineHeight: 1.4, color: "text.secondary" }}>
              {CHAT_TRANSPORT === "websocket"
                ? chatEncryptionLabel(CHAT_TRANSPORT).caption
                : "End-to-end encrypted. Only you and the other person can read these."}
            </Typography>
          </Box>
        </Box>
      );
    }

    return (
      <Box sx={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" }}>
        {/* Thread header */}
        <Box
          data-testid="chat-thread-header"
          sx={{
            minHeight: CHAT_HEADER_MIN_HEIGHT,
            boxSizing: "border-box",
            px: 2.5,
            py: 0.75,
            bgcolor: surfaces.thread,
            boxShadow: surfaces.headerShadow,
            // Above the messages, or they paint over the shadow that replaces the divider.
            position: "relative",
            zIndex: 1,
            display: "flex",
            alignItems: "center",
            gap: 1.5,
          }}
        >
          {isMobile && (
            <IconButton
              size="small"
              onClick={async () => {
                if (!(await confirmDiscardUnsent(hasUnsent))) return;
                setMobileView("list");
                setSelectedNpub(null);
              }}
              sx={{ mr: 0.5 }}
            >
              <ArrowBackIcon />
            </IconButton>
          )}
          <Avatar
            src={activeConv.peerProfilePic ?? undefined}
            sx={{
              width: 36,
              height: 36,
              bgcolor: avatarColorKey(activeConv.peerNpub),
              fontFamily: '"Cormorant Garamond", serif',
              fontSize: "0.95rem",
              fontWeight: 500,
              flexShrink: 0,
              // A phone header has no room for it beside the name, npub and lock label.
              display: { xs: "none", sm: "flex" },
            }}
          >
            {avatarLetter(activeConv.displayName, activeConv.peerNpub)}
          </Avatar>
          <Box sx={{ minWidth: 0 }}>
            <Stack direction="row" sx={{ alignItems: "center", flexWrap: "wrap", columnGap: 1 }}>
              <Typography variant="h6" sx={{ fontWeight: 600, fontSize: "1.1rem", lineHeight: 1.3 }}>
                {activeConv.displayName}
              </Typography>
              <PeerNpubCopy npub={activeConv.peerNpub} name={activeConv.displayName} />
            </Stack>
            <Stack direction="row" sx={{ alignItems: "center", flexWrap: "wrap", mt: 0.25 }}>
              <ChatEncryptionChip />
              {CHAT_TRANSPORT === "mls" && <ChatSecurityLink />}
              {CHAT_TRANSPORT === "mls" && (
                <Tooltip title={diagVisible ? "Hide connection details" : "Show connection details"}>
                  <IconButton
                    size="small"
                    onClick={toggleDiag}
                    aria-label="Chat connection details"
                    aria-pressed={diagVisible}
                    sx={{ ml: 0.5, color: diagVisible ? "primary.main" : "text.disabled" }}
                  >
                    <NetworkCheckIcon sx={{ fontSize: 15 }} />
                  </IconButton>
                </Tooltip>
              )}
            </Stack>
          </Box>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: "center", ml: "auto" }}>
            {/* On a phone "Encrypted" only repeats the lock label beside it; a problem state still shows. */}
            <Stack
              direction="row"
              spacing={0.5}
              sx={{ alignItems: "center", display: { xs: status === "open" ? "none" : "flex", sm: "flex" } }}
            >
              <LockOutlinedIcon sx={{ fontSize: 14, color: "text.disabled" }} />
              <Typography variant="caption" color="text.disabled">
                {status === "open"
                  ? "Encrypted"
                  : status === "connecting"
                    ? "Connecting…"
                    : status === "unavailable"
                      ? "Unavailable"
                      : "Reconnecting…"}
              </Typography>
            </Stack>
            <Tooltip title="Files in this conversation">
              <IconButton
                size="small"
                onClick={() => setArchiveOpen((open) => !open)}
                aria-label="Files in this conversation"
                aria-pressed={archiveOpen}
                sx={archiveOpen ? { bgcolor: "action.selected", color: "primary.main" } : undefined}
              >
                <Badge badgeContent={withdrawnCount} color="warning">
                  <FolderOutlinedIcon sx={{ fontSize: 18 }} />
                </Badge>
              </IconButton>
            </Tooltip>
          </Stack>
        </Box>

        {banner && <BookingBanner banner={banner} now={new Date()} />}

        {CHAT_TRANSPORT === "mls" ? (
          <Box sx={{ mx: { xs: 2, sm: 3 }, mt: 1.5, "&:empty": { display: "none" } }}>
            <ChatSignerNotice status={status} error={error} />
          </Box>
        ) : (
          status === "unavailable" && <ChatUnavailableNotice sx={{ mx: { xs: 2, sm: 3 }, mt: 1.5 }} />
        )}

        {/* Messages */}
        <Box
          ref={threadRef}
          sx={{
            flex: 1,
            overflowY: "auto",
            px: { xs: 2, sm: 3 },
            py: 2,
            display: "flex",
            flexDirection: "column",
            gap: 1,
            bgcolor: surfaces.thread,
          }}
        >
          <ChatDiagPanel
            kind="dm"
            peers={activeConv ? [{ npub: activeConv.peerNpub, label: activeConv.displayName }] : []}
          />

          {bubbles}
        </Box>

        {/* Compose */}
        {status === "elsewhere" && (
          <Box sx={{ mx: { xs: 1.5, sm: 2.5 }, mt: 1.5 }}>
            <ChatElsewhereNotice />
          </Box>
        )}
        {error === "MLS_HANDSHAKE_TIMEOUT" && status !== "open" && (
          <Alert severity="info" sx={{ mx: { xs: 1.5, sm: 2.5 }, mt: 1.5 }}>
            {UNSENT_WAITING_TEXT}
          </Alert>
        )}
        <Box
          sx={{
            px: { xs: 1.5, sm: 2.5 },
            pt: 1.25,
            pb: 1.5,
            bgcolor: surfaces.thread,
          }}
        >
          {/* Action pills. Neither has a backend yet (no amount entry, no upload), so clicking
              shows an honest "not wired up" toast rather than inserting a fabricated invoice or
              contract card. "Attach" isn't here — that's the AttachmentPicker below. A colleague
              has nothing to invoice. Refunds live on the booking page, opened from the bell. */}
          {!activeConv?.peerIsLawyer && (
            <Stack direction="row" spacing={1} sx={{ mb: 1.25, flexWrap: "wrap", gap: 1 }}>
              {[
                { label: "Invoice", icon: <CurrencyBitcoinIcon sx={{ fontSize: 14 }} />, color: "warning.main" },
                { label: "Contract", icon: <DrawOutlinedIcon sx={{ fontSize: 14 }} />, color: "primary.main" },
              ].map((pill) => (
                <Chip
                  key={pill.label}
                  icon={pill.icon}
                  label={pill.label}
                  size="small"
                  onClick={() => notWiredUp(pill.label)}
                  sx={{
                    bgcolor: "transparent",
                    color: pill.color,
                    fontSize: "0.68rem",
                    "& .MuiChip-icon": { color: pill.color },
                  }}
                />
              ))}
            </Stack>
          )}

          <Stack direction="row" sx={{ alignItems: "flex-end", gap: 1 }}>
            <AttachmentPicker
              ref={attachmentPickerRef}
              peerNpub={selectedNpub ?? ""}
              disabled={status !== "open"}
              prepareAttachment={prepareAttachment}
              onAttachmentsChange={setPendingAttachments}
            />
            <TextField
              multiline
              maxRows={4}
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              placeholder={activeConv?.peerIsLawyer ? "Reply to colleague…" : "Reply to client…"}
              variant="outlined"
              size="small"
              fullWidth
              disabled={sendBlocked}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              sx={composerFieldSx(surfaces.field)}
            />
            <IconButton
              color="primary"
              onClick={handleSend}
              disabled={
                (!replyText.trim() && pendingAttachments.length === 0) ||
                sendBlocked ||
                (attachmentPickerRef.current?.hasPending() ?? false)
              }
              sx={{ mb: 0.25 }}
            >
              <SendIcon />
            </IconButton>
          </Stack>
        </Box>
      </Box>
    );
  };

  // ─── main layout ─────────────────────────────────────────────────────────────

  return (
    // The 74px LawyerTopBar above this page is `position: sticky`, so it still
    // occupies flow height. A `minHeight: 100dvh` here therefore made the document
    // 74px taller than the viewport — the page scrolled down into a band of empty
    // paper below the composer. Subtract the bar instead, and pin the height rather
    // than leaving it a minimum, so the two panes own all the scrolling.
    <Box sx={{ height: "calc(100dvh - 74px)", overflow: "hidden", bgcolor: "background.paper", display: "flex", flexDirection: "column" }}>
      {/* 100dvh (not 100vh) so mobile browser chrome showing/hiding the address
          bar doesn't clip or overflow the fixed two-pane/push-nav layout. */}
      <Box sx={{ flex: 1, minHeight: 0, display: "flex", overflow: "hidden" }}>
        {(!isMobile || mobileView === "list") && renderConversationList()}
        {(!isMobile || mobileView === "thread") && renderThread()}
        {activeConv && archiveOpen && panelDocked && (
          <ConversationDetailsPanel
            conversationName={activeConv.displayName}
            onClose={() => setArchiveOpen(false)}
            rows={archiveRows}
            loading={attachmentsLoading}
            error={attachmentsError}
            onRefresh={refreshAttachments}
            decryptAttachment={decryptAttachment}
          />
        )}
      </Box>

      {activeConv && (
        <AttachmentArchivePanel
          open={archiveOpen && !panelDocked}
          onClose={() => setArchiveOpen(false)}
          conversationName={activeConv.displayName}
          rows={archiveRows}
          loading={attachmentsLoading}
          error={attachmentsError}
          onRefresh={refreshAttachments}
          decryptAttachment={decryptAttachment}
        />
      )}

      <NewMessageDialog
        open={composeOpen}
        onClose={() => { setComposeOpen(false); setStartError(null); }}
        onPick={(npub) => void startConversation(npub)}
        startingNpub={startingNpub}
        startError={startError}
        excludeNpub={ownNpub}
      />
    </Box>
  );
}
