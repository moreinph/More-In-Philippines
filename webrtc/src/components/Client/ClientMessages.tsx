import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { format, isToday, isYesterday } from "date-fns";
import {
  Box, Typography, Stack, Avatar, Chip, Button, IconButton,
  TextField, CircularProgress, Alert, Skeleton,
  useTheme, useMediaQuery,
  Badge, Tooltip,
} from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import SendIcon from "@mui/icons-material/Send";
import ForumOutlinedIcon from "@mui/icons-material/ForumOutlined";
import AddCommentOutlinedIcon from "@mui/icons-material/AddCommentOutlined";
import NetworkCheckIcon from "@mui/icons-material/NetworkCheck";
import ChatDiagPanel from "../Chat/ChatDiagPanel";
import { useChatDiagToggle } from "../Chat/chatDiagVisibility";
import FolderOutlinedIcon from "@mui/icons-material/FolderOutlined";
import api, { extractApiError } from "../Utils/apiClient";
import { convertToHex, fetchMetadata } from "../Utils/NostrUtilsGlobal";
import { showAlert } from "../Utils/AlertContext";
import NewMessageDialog from "./NewMessageDialog";
import { UNSENT_WAITING_TEXT, confirmDiscardUnsent } from "../Chat/unsentGuard";
import { useChat } from "../../hooks/useChat";
import { CHAT_TRANSPORT } from "../../config/api";
import { serverChatSummary } from "../Chat/serverChatSummary";
import type { ChatAttachment } from "../Utils/chatSocket";
import { getCachedPeerActivity } from "../Utils/chatCache";
import { markPeerReadAt, migrateMissingLastReadMarkers, unreadCountsFromActivity } from "../Utils/chatLastRead";
import { ciphertextHashFromUrl } from "../Utils/blossomBlob";
import { AttachmentPicker, type AttachmentPickerHandle } from "../Chat/AttachmentPicker";
import { AttachmentBubble } from "../Chat/AttachmentBubble";
import { ownBubbleColors } from "../Chat/messageBubble";
import { chatSurfaces, composerFieldSx } from "../Chat/chatSurfaces";
import MessageMeta from "../Chat/MessageMeta";
import { ChatElsewhereNotice } from "../Chat/ChatElsewhereNotice";
import { ChatSignerNotice } from "../Chat/ChatSignerNotice";
import { ChatSecurityLink } from "../Chat/ChatSecurityLink";
import { ChatUnavailableNotice } from "../Chat/ChatUnavailableNotice";
import { AttachmentArchivePanel } from "../Chat/AttachmentArchivePanel";
import { ConversationDetailsPanel } from "../Chat/ConversationDetailsPanel";
import { ChatEncryptionChip } from "../Chat/ChatEncryptionChip";
import { PeerNpubCopy } from "../Chat/PeerNpubCopy";
import { CHAT_HEADER_MIN_HEIGHT } from "../Chat/chatLayout";
import { useConversationAttachments } from "../Chat/useConversationAttachments";
import { buildArchiveRows } from "../Utils/attachmentArchive";
import { useTokenState } from "../States/AuthStates";
import { triggerUnreadRefresh, useConversationListChanged } from "../../hooks/useUnreadMessages";
import { usePageTitle } from "../Chat/unreadTitle";
import { serverNowMs } from "../Utils/serverClock";

const CONVERSATIONS_POLL_MS = 15_000;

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
}

interface ConversationApiRow {
  conversation_id: number;
  peer_user_id: number;
  peer_npub: string;
  peer_profile_pic: string | null;
  last_message_at: string | null;
  last_message_body: string | null;
  last_message_sender_user_id: number | null;
  unread_count: number;
}

function shortNpub(npub: string): string {
  return `${npub.slice(0, 10)}…${npub.slice(-4)}`;
}

function avatarColorKey(seed: string): "primary.main" | "success.main" | "warning.main" | "info.main" | "error.main" {
  const keys = ["primary.main", "success.main", "warning.main", "info.main", "error.main"] as const;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  return keys[Math.abs(hash) % keys.length];
}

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
    ...serverChatSummary(row, CHAT_TRANSPORT),
  };
}

/**
 * Client-side messaging interface. Uses same backend as LawyerMessages but for
 * client-to-lawyer conversations. Backend enforces: clients cannot message other clients,
 * only lawyers. Conversations are filtered server-side.
 */
export default function ClientMessages() {
  usePageTitle("Messages");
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

  // "New message" picker — lets a client open a thread with any approved lawyer
  // instead of only replying to threads started from a booking page.
  const [composeOpen, setComposeOpen] = useState(false);
  const [startingNpub, setStartingNpub] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);

  const threadRef = useRef<HTMLDivElement>(null);

  const activeConv = conversations.find((c) => c.peerNpub === selectedNpub) ?? null;
  const { visible: diagVisible, toggle: toggleDiag } = useChatDiagToggle();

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

  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
  const attachmentPickerRef = useRef<AttachmentPickerHandle>(null);

  // Switching conversations must not carry attachments encrypted against the previous peer's
  // MLS group over to this one.
  useEffect(() => {
    attachmentPickerRef.current?.clear();
    setPendingAttachments([]);
  }, [selectedNpub]);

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

      // Mirrors LawyerMessages: the top bar's badge reads this key, so the
      // count must be published on every poll, not only on thread select.
      const totalUnread = convs.reduce((sum, c) => sum + c.unread, 0);
      localStorage.setItem("client_unread_messages", totalUnread.toString());
      // `storage` never fires in the tab that wrote it, and the top bar's badge lives in
      // this same tab — without this, it would sit stale until the next 30s poll picks up
      // a value computed by different logic (the server count, not this reconciled total).
      triggerUnreadRefresh();
    } catch (err) {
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
        // Keep the shortNpub fallback
      }
    });
  }, [conversations]);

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
              lastMessageIsMine: resolvedPeerId ? latest.sender_user_id !== resolvedPeerId : true,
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
  // just selected) on mobile: the back button here leaves `selectedNpub` set while showing the
  // list (the socket stays open), so `messages` would otherwise keep advancing the marker for a
  // conversation the user has already navigated away from.
  useEffect(() => {
    if (!selectedNpub || messages.length === 0) return;
    if (isMobile && mobileView !== "thread") return;
    const latest = messages.reduce((max, m) => (new Date(m.created_at) > new Date(max) ? m.created_at : max), messages[0].created_at);
    const ownNpub = useTokenState.getState().npub;
    if (ownNpub) markPeerReadAt(ownNpub, selectedNpub, latest);
  }, [selectedNpub, messages, isMobile, mobileView]);

  /** Opens (or creates) the thread with a lawyer, then selects it. */
  const startConversation = useCallback(async (npub: string) => {
    setStartingNpub(npub);
    setStartError(null);
    try {
      // Resolves or creates server-side, so this is safe for a first-ever thread.
      await api.get(`/api/chat/conversations/with/${npub}`);
      await loadConversations(false);
      setSelectedNpub(npub);
      setMobileView("thread");
      setComposeOpen(false);
    } catch (err) {
      setStartError(extractApiError(err));
    } finally {
      setStartingNpub(null);
    }
  }, [loadConversations]);

  const selectConversation = useCallback(async (conv: Conversation) => {
    if (conv.peerNpub !== selectedNpub && !(await confirmDiscardUnsent(hasUnsent))) return;
    setSelectedNpub(conv.peerNpub);
    setMobileView("thread");

    const ownNpub = useTokenState.getState().npub;
    if (ownNpub) markPeerReadAt(ownNpub, conv.peerNpub, new Date(serverNowMs()).toISOString());

    setConversations((prev) => {
      const updated = prev.map((c) =>
        c.conversationId === conv.conversationId ? { ...c, unread: 0 } : c
      );
      localStorage.setItem(
        "client_unread_messages",
        updated.reduce((s, c) => s + c.unread, 0).toString()
      );
      return updated;
    });
    triggerUnreadRefresh();

    try {
      await api.post(`/api/chat/conversations/${conv.conversationId}/read`, {});
    } catch {
      // Non-fatal
    }
  }, [selectedNpub, hasUnsent]);

  // ── deep-link to a lawyer's thread (?peer=), e.g. Message from My Consultations ──────

  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    const peer = searchParams.get("peer");
    if (!peer || peer === selectedNpub || loadPhase === "loading") return;
    const conv = conversations.find((c) => c.peerNpub === peer);
    if (conv) {
      selectConversation(conv);
    } else {
      // No conversation row yet — create-or-open it the same way starting a new thread does.
      startConversation(peer);
    }
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete("peer");
      return next;
    }, { replace: true });
  }, [searchParams, conversations, loadPhase, selectedNpub, selectConversation, startConversation, setSearchParams]);

  const handleSend = () => {
    const text = replyText.trim();
    // An attachment with no caption is a normal message, not an empty one.
    if ((!text && pendingAttachments.length === 0) || sendBlocked) return;
    // Checked here rather than in the Send button's `disabled`: reading the
    // picker's ref during render isn't reactive (mutating a ref doesn't
    // re-render), so a `disabled` that consulted it could go stale and let a
    // half-uploaded attachment through.
    if (attachmentPickerRef.current?.hasPending()) {
      showAlert("Please wait for your attachment to finish uploading.", "warning");
      return;
    }
    if (sendMessage(text, pendingAttachments.length > 0 ? pendingAttachments : undefined)) {
      setReplyText("");
      setPendingAttachments([]);
      attachmentPickerRef.current?.clear();
    }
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
          display: "flex", alignItems: "center", gap: 1,
        }}
      >
        <Typography
          component="h2"
          sx={{ fontSize: 16, fontWeight: 600, color: "text.primary", flex: 1 }}
        >
          Lawyer Conversations
        </Typography>
        {/* Without this the tab is read-only: a thread could only ever be started
            from a lawyer's booking page, so a client with no history had no way in. */}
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
              No messages yet. Start a conversation with a lawyer, or message one from
              their booking page.
            </Typography>
            <Button
              variant="contained"
              startIcon={<AddCommentOutlinedIcon />}
              onClick={() => setComposeOpen(true)}
              sx={{ textTransform: "none", fontWeight: 600, mt: 1 }}
            >
              New message
            </Button>
          </Box>
        )}

        {loadPhase === "loaded" &&
          conversations.map((conv) => {
            const isActive = selectedNpub === conv.peerNpub;
            const preview = conv.lastBody
              ? `${conv.lastMessageIsMine ? "You: " : ""}${conv.lastBody}`
              : "No messages";

            return (
              <Box
                key={conv.conversationId}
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
                  <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "baseline" }}>
                    <Typography
                      variant="body2"
                      noWrap
                      sx={{ fontWeight: conv.unread > 0 ? 700 : isActive ? 600 : 500, maxWidth: "70%" }}
                    >
                      {conv.displayName}
                    </Typography>
                    {conv.lastMessageAt && (
                      <Typography variant="caption" color="text.disabled" sx={{ flexShrink: 0 }}>
                        {formatTimestamp(conv.lastMessageAt)}
                      </Typography>
                    )}
                  </Stack>
                  <Typography variant="caption" color="text.secondary" noWrap sx={{ mt: 0.25, display: "block" }}>
                    {preview}
                  </Typography>
                </Box>

                {conv.unread > 0 && (
                  <Chip label={conv.unread} size="small" color="primary" sx={{ flexShrink: 0 }} />
                )}
              </Box>
            );
          })}
      </Box>
    </Box>
  );

  // Bubbles stay out of the keystroke re-render: replyText is page state, and drawing every
  // bubble again on each key made typing lag in a long conversation.
  const bubbles = useMemo(
    () =>
      messages.map((msg) => {
        const isMine = resolvedPeerId ? msg.sender_user_id !== resolvedPeerId : true;
        return (
          <Box
            key={msg.id}
            sx={{
              alignSelf: isMine ? "flex-end" : "flex-start",
              maxWidth: "min(72%, 720px)",
              px: 2,
              py: 1.25,
              // Solid accent bubble for own messages and a tail on the sender's
              // side — same treatment as the Lawyer View's Messages tab.
              borderRadius: isMine ? "18px 18px 4px 18px" : "18px 18px 18px 4px",
              bgcolor: isMine ? ownBubble.bgcolor : surfaces.theirBubble,
              color: isMine ? ownBubble.color : "text.primary",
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
              color={isMine ? ownBubble.color : undefined}
              time={formatTimestamp(msg.created_at)}
              status={msg.status}
              onRetry={() => msg.clientId && retryMessage(msg.clientId)}
            />
          </Box>
        );
      }),
    [messages, resolvedPeerId, ownBubble, surfaces, decryptAttachment, attachmentStatusBySha, attachmentStatus?.server_now, retryMessage],
  );

  const renderThread = () => {
    if (!activeConv) {
      return (
        <Box sx={{ display: "flex", alignItems: "center", justifyContent: "center", flex: 1 }}>
          <Typography color="text.secondary">Select a conversation to start messaging</Typography>
        </Box>
      );
    }

    const isLoading = status === "connecting";

    return (
      <Box sx={{ display: "flex", flexDirection: "column", flex: 1, bgcolor: surfaces.thread }}>
        <Box
          data-testid="chat-thread-header"
          sx={{
            minHeight: CHAT_HEADER_MIN_HEIGHT,
            boxSizing: "border-box",
            px: 2,
            py: 0.75,
            bgcolor: surfaces.thread,
            boxShadow: surfaces.headerShadow,
            // Above the messages, or they paint over the shadow that replaces the divider.
            position: "relative",
            zIndex: 1,
            display: "flex",
            alignItems: "center",
            gap: 2,
          }}
        >
          {isMobile && (
            <IconButton size="small" onClick={() => setMobileView("list")}>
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
              {isLoading && <CircularProgress size={16} aria-label="Loading messages" sx={{ ml: 1 }} />}
            </Stack>
          </Box>
          <Tooltip title="Files in this conversation">
            <IconButton
              size="small"
              onClick={() => setArchiveOpen((open) => !open)}
              aria-label="Files in this conversation"
              aria-pressed={archiveOpen}
              sx={{ ml: "auto", ...(archiveOpen && { bgcolor: "action.selected", color: "primary.main" }) }}
            >
              <Badge badgeContent={withdrawnCount} color="warning">
                <FolderOutlinedIcon sx={{ fontSize: 18 }} />
              </Badge>
            </IconButton>
          </Tooltip>
        </Box>

        {CHAT_TRANSPORT === "mls" && (
          <Box sx={{ px: { xs: 2, sm: 3 }, pt: 1.5, "&:empty": { display: "none" } }}>
            <ChatSignerNotice status={status} error={error} />
          </Box>
        )}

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

        <Box sx={{ p: 2, bgcolor: surfaces.thread }}>
          <Stack direction="row" spacing={1} sx={{ alignItems: "flex-end" }}>
            <AttachmentPicker
              ref={attachmentPickerRef}
              peerNpub={selectedNpub ?? ""}
              disabled={status !== "open"}
              prepareAttachment={prepareAttachment}
              onAttachmentsChange={setPendingAttachments}
            />
            <TextField
              fullWidth
              size="small"
              placeholder="Type a message..."
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              sx={composerFieldSx(surfaces.field)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              disabled={sendBlocked}
              multiline
              maxRows={4}
            />
            <IconButton
              color="primary"
              onClick={handleSend}
              disabled={sendBlocked || (!replyText.trim() && pendingAttachments.length === 0)}
            >
              <SendIcon />
            </IconButton>
          </Stack>
          {status === "elsewhere" && (
            <Box sx={{ mt: 1 }}>
              <ChatElsewhereNotice />
            </Box>
          )}
          {CHAT_TRANSPORT !== "mls" && status === "unavailable" && <ChatUnavailableNotice sx={{ mt: 1 }} />}
          {status === "closed" && (
            <Alert severity="warning" sx={{ mt: 1 }}>
              Connection closed. <Button size="small" onClick={() => window.location.reload()}>Reload</Button>
            </Alert>
          )}
          {error === "MLS_HANDSHAKE_TIMEOUT" && status !== "open" && (
            <Alert severity="info" sx={{ mt: 1 }}>
              {UNSENT_WAITING_TEXT}
            </Alert>
          )}
        </Box>
      </Box>
    );
  };

  return (
    // 100dvh, not 100vh: the 74px AppTopBar above is sticky (still in flow), so on
    // mobile — where 100vh is the address-bar-hidden height — 100vh - 74px still
    // overflowed the visible viewport and left a scrollable dead band below.
    <Box sx={{ display: "flex", height: "calc(100dvh - 74px)", overflow: "hidden", bgcolor: "background.paper" }}>
      {/* Two independent guards, matching the Lawyer View's Messages tab: on desktop
          both panes mount side by side, on mobile only the active one. These were
          previously fused into a single ternary — `!isMobile || mobileView === "list"
          ? list : thread` — which short-circuits to the list on every desktop render,
          so the thread pane could never appear and clicking a conversation did nothing. */}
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
      />
    </Box>
  );
}
