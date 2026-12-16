import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useParams, useLocation } from "react-router-dom";
import { useAppNavigate, useIsEmbedded } from "../../../hooks/useAppNavigate";
import {
  format,
  startOfDay,
  addDays,
  isBefore,
} from "date-fns";
import axios from "axios";
import api, { extractApiError } from "../../Utils/apiClient";
import styles from "./Calendar.module.css";
import type { UnavailableSlotsWithNpub, UnavailableSlot } from "./NostrCalendar";
import type { LawyerBookingSlot } from "./PaymentReturnView";
import { fetchLawyerNostrCalendarEvents } from "./NostrCalendar";
import PaymentModal from "./PaymentModal";
import { readPendingPayment, clearPendingPayment, isPendingPaymentStale, isLightningResumable, type PendingPayment } from "./pendingPayment";
import { useChat } from "../../../hooks/useChat";
import type { ChatAttachment } from "../../Utils/chatSocket";
import { AttachmentPicker, type AttachmentPickerHandle } from "../../Chat/AttachmentPicker";
import { ChatElsewhereNotice } from "../../Chat/ChatElsewhereNotice";
import { AttachmentBubble } from "../../Chat/AttachmentBubble";
import { nip19 } from "nostr-tools";
import { CHAT_TRANSPORT } from "../../../config/api";
import { paywallFetch } from "../../Utils/paywallClient";
import OnchainPaymentModal from "./OnchainPaymentModal";
import { showAlert } from "../../Utils/AlertContext";
import { UNSENT_WAITING_TEXT, confirmDiscardUnsent } from "../../Chat/unsentGuard";
import AppCalendar from "../../Calendar/AppCalendar";
import { unavailableSlotToEvent } from "../../Calendar/types";
import { detectUserCountry, toRealUtcDate } from "../../Calendar/timezone";
import { useHolidays } from "../../Calendar/useHolidays";
import {
  isDayCompletelyUnavailable as isDayCompletelyUnavailableShared,
  getAvailableSlotsForDate as getAvailableSlotsForDateShared,
  getAvailabilityIndicator as getAvailabilityIndicatorShared,
} from "./bookingAvailability";
import { EmbedContinueBar, EmbedSlotPicker, EmbedSlotPickerSkeleton } from "./EmbedSlotPicker";
import {
  Box,
  Typography,
  Avatar,
  Button,
  IconButton,
  Stack,
  Skeleton,
  LinearProgress,
  Alert,
  Chip,
  List,
  ListItem,
  ListItemText,
  Paper,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Drawer,
  TextField,
  CircularProgress,
  AppBar,
  Toolbar,
} from "@mui/material";
import ChevronLeftIcon from "@mui/icons-material/ChevronLeft";
import AccessTimeIcon from "@mui/icons-material/AccessTime";
import VideocamOutlinedIcon from "@mui/icons-material/VideocamOutlined";
import ChatBubbleOutlineIcon from "@mui/icons-material/ChatBubbleOutlined";
import ArticleOutlinedIcon from "@mui/icons-material/ArticleOutlined";
import EventBusyIcon from "@mui/icons-material/EventBusy";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import SendIcon from "@mui/icons-material/Send";
import CurrencyBitcoinIcon from "@mui/icons-material/CurrencyBitcoin";
import type { PaymentStep } from "./PaymentModal";
import { usePageTitle } from "../../Chat/unreadTitle";
import { bookedState } from "../../Routes/bookedMessage";

const RELAYS = [
  "wss://relay.damus.io",
  "wss://relay.nostr.band",
  "wss://nos.lol",
];

interface TimeSlot {
  id: string;
  startTime: Date;
  endTime: Date;
  display: string;
  available: boolean;
}

interface ChatMessage {
  id: string;
  content: string;
  timestamp: number;
  isMe: boolean;
  status?: "sending" | "sent" | "failed" | "delivered";
  clientId?: string;
  attachments?: ChatAttachment[];
}

interface OnchainPaymentSuccessData {
  incoming_txid: string;
  amount_sats: number;
  confirmations: number;
}


export default function Calendar() {
  usePageTitle("Lawyer Schedule");
  const { state, pathname } = useLocation();
  const lawyer = state?.lawyer ?? { name: "Unknown", image: "", about: "", npub: "" };
  const { lawyerId } = useParams<{ lawyerId: string }>();
  const navigate = useAppNavigate();
  const embedded = useIsEmbedded();

  // ── auth ──────────────────────────────────────────────────────────────────
  // Active role is stored in sessionStorage by AuthContext; accountInfo in localStorage.
  const isClientViewer = sessionStorage.getItem("auth.activeContext") === "client";
  const clientSession = (() => {
    try { return JSON.parse(localStorage.getItem("accountInfo.client") || localStorage.getItem("accountInfo") || "{}"); } catch { return {}; }
  })();
  const clientDisplayName: string = (() => {
    if (!isClientViewer) return "";
    if (clientSession.display_name || clientSession.name) return clientSession.display_name || clientSession.name;
    if (clientSession.pubkey) {
      try { const npub = nip19.npubEncode(clientSession.pubkey); return `${npub.slice(0, 12)}…`; } catch { /* ignore */ }
    }
    return "Logged in";
  })();

  const [loginPromptOpen, setLoginPromptOpen] = useState(false);

  /** Runs `action` if the viewer is a logged-in client, otherwise opens the login prompt. */
  const requireClient = (action: () => void) => {
    if (isClientViewer) { action(); } else { setLoginPromptOpen(true); }
  };

  const [showLawyerDetails, setShowLawyerDetails] = useState(false);
  // Peer (lawyer) user id for the open conversation, used to label messages as mine vs theirs.
  const [peerUserId, setPeerUserId] = useState<number | null>(null);
  const chatMessagesRef = useRef<HTMLDivElement>(null);

  // -- UI state
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);
  const [selectedTimeSlot, setSelectedTimeSlot] = useState<string>("");
  const [customDM, setCustomDM] = useState("");
  const [chatOpen, setChatOpen] = useState(false);
  const [copiedNpub, setCopiedNpub] = useState(false);
  const [isProBonoOpen, setIsProBonoOpen] = useState(false);
  const [declarationFile, setDeclarationFile] = useState<File | null>(null);
  const [indigencyFile, setIndigencyFile] = useState<File | null>(null);

  // -- data state
  const [unavailableSlots, setUnavailableSlots] = useState<UnavailableSlot[]>([]);
  const [lawyerNpub, setLawyerNpub] = useState<string | null>(null);
  const [myBookings, setMyBookings] = useState<LawyerBookingSlot[]>([]);
  const { holidays, onVisibleRangeChange } = useHolidays(detectUserCountry() ?? "PH");

  // -- loading / error
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bookingsLoading, setBookingsLoading] = useState(false);
  const [bookingsError, setBookingsError] = useState<string | null>(null);
  const [bookingsNeedsLogin, setBookingsNeedsLogin] = useState(false);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [step, setStep] = useState<PaymentStep>('payment-choice');
  const [resumePayment, setResumePayment] = useState<PendingPayment | null>(null);

  // ---------------------- fetchers ----------------------
  const fetchUnavailableSlots = useCallback(async (opts?: { silent?: boolean}) => {
    if (!lawyerId) return;
    if (!opts?.silent) setLoading(true);
    setError(null);

    try {
      const response = await api.get(`/db_api/lawyer_unavailable_slots/${lawyerId}`);
      const apiSlots = response.data as UnavailableSlotsWithNpub;

      const nostrSlots = await fetchLawyerNostrCalendarEvents({
        relays: RELAYS,
        lawyerPublicKey: apiSlots.npub?.npub,
        lawyerId: +lawyerId,
      }).catch((e) => {
        console.warn("fetchLawyerNostrCalendarEvents failed", e);
        return [] as UnavailableSlot[];
      });

      if (apiSlots.npub?.npub) setLawyerNpub(apiSlots.npub.npub);

      const combinedSlots = [...(apiSlots.slots ?? []), ...nostrSlots];
      setUnavailableSlots(combinedSlots);
    } catch (err) {
      setError(extractApiError(err));
      console.error(err);
    } finally {
      setLoading(false);
    }
  }, [lawyerId]);

  // Whether this lawyer holds an active verification badge — pro bono affordances
  // (the "Apply for Pro Bono" button, PaymentModal's pro bono card) are hidden
  // without one. Starts `false` (fail closed) until the check resolves.
  const [lawyerBadged, setLawyerBadged] = useState(false);

  useEffect(() => {
    if (!lawyerId) return;
    let isMounted = true;
    api
      .get(`/screening/pro-bono-availability/${lawyerId}`)
      .then((res) => {
        if (isMounted) setLawyerBadged(Boolean(res.data?.lawyer_badged));
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, [lawyerId]);

  const fetchMyBookings = useCallback(async () => {
    if (!lawyerId) return;
    setBookingsLoading(true);
    setBookingsError(null);
    setBookingsNeedsLogin(false);

    try {
      const response = await api.get<LawyerBookingSlot[]>(`/db_api/get_my_bookings/${lawyerId}`);
      const data = response.data;

      const upcoming = (data || []).filter((b) => new Date(b.start_time) >= new Date());
      upcoming.sort(
        (a, b) =>
          new Date(a.start_time).getTime() - new Date(b.start_time).getTime()
      );

      setMyBookings(upcoming);
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 401) {
        setBookingsNeedsLogin(true);
      } else {
        setBookingsError(extractApiError(err));
        console.error(err);
      }
    } finally {
      setBookingsLoading(false);
    }
  }, [lawyerId]);

  /**
   * Refresh availability AND return to the month view. Use after an outcome that
   * invalidates the user's current pick (slot booked, slot taken) so they re-choose
   * from fresh data. `silent` skips the full-page skeleton.
   */
  const refreshToCalendarView = useCallback(
    async (opts?: { silent?: boolean }) => {
      setSelectedTimeSlot("");
      setSelectedDate(null);
      await fetchUnavailableSlots({ silent: opts?.silent });
      if (isClientViewer) fetchMyBookings();
    },
    [fetchUnavailableSlots, fetchMyBookings, isClientViewer],
  );

  useEffect(() => {
    fetchUnavailableSlots();
    if (isClientViewer) {
      fetchMyBookings();
    }
  }, [fetchUnavailableSlots, fetchMyBookings, isClientViewer]);

  // Settle a payment we can't resume interactively: ask the paywall once, finish the
  // booking if it was actually paid, and drop the record either way. Never opens the modal.
  const settleQuietly = useCallback(async (rec: PendingPayment) => {
    const bookNow = async () => {
      let taken = false;
      if (!rec.booked && rec.slotStartISO && rec.slotEndISO) {
        try {
          await api.post("/db_api/add_booked_slot", {
            lawyer_id: parseInt(rec.lawyerId, 10),
            start_time: rec.slotStartISO,
            end_time: rec.slotEndISO,
            // invoice_id backs the `invoices` table only — on-chain's rec.invoiceId points
            // at the separate btcpay_onchain_payments table, so it's never sent here.
            ...(rec.method === "lightning" ? { invoice_id: rec.invoiceId } : {}),
          });
        } catch (e) {
          taken = axios.isAxiosError(e) && e.response?.status === 409;
          if (!taken) console.error("add_booked_slot failed while settling:", e);
        }
      }
      return taken;
    };

    const path = rec.method === "lightning"
      ? `/check-payment?invoice_id=${rec.invoiceId}`
      : `/check-onchain-payment?payment_id=${rec.invoiceId}`;
    try {
      const res = await paywallFetch(path);
      const data = await res.json();
      if (data.paid === true) {
        const taken = await bookNow();
        showAlert(
          taken
            ? "Your payment was confirmed, but that time slot was taken in the meantime. The lawyer has been notified — please pick another time."
            : "Your earlier payment was confirmed — your slot is booked.",
          taken ? "warning" : "success",
        );
        fetchUnavailableSlots({silent: true});
        fetchMyBookings();
      }
    } catch (e) {
      console.error("settleQuietly failed:", e);   // transient — drop it, nothing was booked
    }
    clearPendingPayment(rec.lawyerId);
  }, [fetchUnavailableSlots, fetchMyBookings]);

  // Resume an in-flight payment on mount. Records are keyed per-lawyer, so finding one
  // here already means it belongs to this lawyer; everything else has to be checked.
  useEffect(() => {
    if (!isClientViewer || !lawyerId) return;
    const rec = readPendingPayment(lawyerId);
    if (!rec || rec.booked) return;

    // Past its window: nothing left to poll, so never show the modal — but don't throw
    // away a payment that settled while the user was away either.
    if (isPendingPaymentStale(rec)) { void settleQuietly(rec); return; }

    // Any lightning record with a cached invoice reopens the modal, same as onchain —
    // even bolt11/nip57_zap_verify, which can resolve on their own via the
    // check-payment poll: dropping the record here instead would leave the DB-side hold
    // intact but no UI left to finish paying for the rest of the 30-minute hold. Only records with no cached invoice at
    // all (nothing to render) fall through to the quiet settle-and-drop path.
    if (rec.method === "lightning" && !isLightningResumable(rec)) {
      void settleQuietly(rec); return;
    }

    // Anything that isn't a real, resumable payment for a real slot is junk.
    if ((rec.method !== "onchain" && rec.method !== "lightning") || (!rec.isHire && !rec.slotStartISO)) {
      clearPendingPayment(lawyerId);
      return;
    }

    setResumePayment(rec);
    setShowPaymentModal(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lawyerId]);

  // -- chat (encrypted WebSocket, Postgres-backed; replaces Nostr NIP-04 DMs)
  const {
    messages: liveMessages,
    status: chatStatus,
    error: chatError,
    sendMessage: sendChat,
    retryMessage: retryChat,
    hasUnsent: chatHasUnsent,
    resolvedPeerId,
    prepareAttachment,
    decryptAttachment,
  } = useChat(chatOpen ? lawyerNpub : null, peerUserId);
  const loadingMessages = chatStatus === "connecting";
  const messages: ChatMessage[] = useMemo(
    () =>
      liveMessages.map((m) => ({
        id: String(m.id),
        content: m.body,
        timestamp: Math.floor(new Date(m.created_at).getTime() / 1000),
        isMe: resolvedPeerId !== null ? m.sender_user_id !== resolvedPeerId : false,
        status: m.status,
        clientId: m.clientId,
        attachments: m.attachments,
      })),
    [liveMessages, resolvedPeerId]
  );
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
  const attachmentPickerRef = useRef<AttachmentPickerHandle>(null);

  useEffect(() => {
    attachmentPickerRef.current?.clear();
    setPendingAttachments([]);
  }, [lawyerNpub]);

  // -- onchain state
  const [showOnchainModal, setShowOnchainModal] = useState(false);

  // ---------------------- helpers ----------------------
  // Real availability logic lives in bookingAvailability.ts (shared with the new
  // Dashboard BookingModal) — these are thin wrappers binding the page's current
  // unavailableSlots/holidays state, so every call site below is unchanged.
  const isDayCompletelyUnavailable = (date: Date): boolean =>
    isDayCompletelyUnavailableShared(date, unavailableSlots, holidays);

  const getAvailableSlotsForDate = (date: Date): TimeSlot[] =>
    getAvailableSlotsForDateShared(date, unavailableSlots, holidays);

  const getAvailabilityIndicator = (date: Date): "green" | "yellow" | "red" =>
    getAvailabilityIndicatorShared(date, unavailableSlots, holidays);

    /** A live, resumable on-chain payment for exactly this slot — else null. */
  const findResumableFor = (start: Date, end: Date): PendingPayment | null => {
    if (!lawyerId) return null;
    const rec = readPendingPayment(lawyerId);
    if (!rec || rec.booked || rec.method !== "onchain") return null;
    if (isPendingPaymentStale(rec)) return null;
    if (!rec.slotStartISO || !rec.slotEndISO) return null;
    return new Date(rec.slotStartISO).getTime() === start.getTime() &&
           new Date(rec.slotEndISO).getTime() === end.getTime()
      ? rec
      : null;
  };

  // ---------------------- chat ----------------------
  const scrollToBottom = () => {
    if (chatMessagesRef.current) {
      chatMessagesRef.current.scrollTop = chatMessagesRef.current.scrollHeight;
    }
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages]);

  // When the chat opens, resolve the lawyer's user id (to label messages) and
  // mark the conversation read. History + realtime are handled by the useChat
  // hook above; the WebSocket replays history on connect.
  useEffect(() => {
    if (!chatOpen || !lawyerNpub || CHAT_TRANSPORT === "nostr") {
      // Postgres-only concept — pointless (and implies a conversation that
      // doesn't exist) once the Nostr transport is active.
      setPeerUserId(null);
      return;
    }
    let isMounted = true;
    (async () => {
      try {
        const resp = await api.get(`/api/chat/conversations/with/${lawyerNpub}`);
        if (!isMounted) return;
        const convId = resp.data?.conversation_id;
        setPeerUserId(resp.data?.peer_user_id ?? null);
        if (convId) {
          api.post(`/api/chat/conversations/${convId}/read`, {}).catch(() => {});
        }
      } catch (err) {
        console.error("Failed to open conversation:", err);
      }
    })();
    return () => {
      isMounted = false;
    };
  }, [chatOpen, lawyerNpub]);


  // ---------------------- handlers ----------------------
  const handleDayClick = (day: Date) => {
    const isPastDate = isBefore(startOfDay(day), startOfDay(new Date()));
    if (isPastDate) return;
    setSelectedDate(day);
    setSelectedTimeSlot("");
  };

  const handleDateClick = (date: Date) => {
    const realDate = toRealUtcDate(date);
    handleDayClick(realDate);
  };

  const handleTimeSlotSelect = (value: string) => setSelectedTimeSlot(value);

  // The phone picker has no month grid, so it must open on a day and fetch holidays itself.
  useEffect(() => {
    if (!embedded) return;
    const today = startOfDay(new Date());
    onVisibleRangeChange(today, addDays(today, 60));
    setSelectedDate((d) => d ?? today);
  }, [embedded, onVisibleRangeChange]);

  const handleBookAppointment = async () => {
    if (!lawyerId || !selectedDate || !selectedTimeSlot) return;

    const availableSlots = getAvailableSlotsForDate(selectedDate);
    const slot = availableSlots.find((s) => s.id === selectedTimeSlot);
    if (!slot) return;

    if (isBefore(slot.startTime, new Date())) {
      showAlert("Cannot book a time slot that has already passed.", "warning");
      return;
    }

    // No private-key check: booking runs on the server session, and requireClient has already
    // checked it. App and browser-extension sign-ins hold no key here by design.
    if (!lawyerNpub) {
      console.error("Lawyer npub not loaded.");
      return;
    }

    setChatOpen(false);
    // Re-picking the slot you're mid-payment on reopens the waiting view instead of
    // starting a second payment. Must set null explicitly, or a record matched earlier
    // would hijack a different slot.
    setResumePayment(findResumableFor(slot.startTime, slot.endTime));
    setShowPaymentModal(true);
  };

  const handleSendCustomDM = () => {
    if (!lawyerNpub) {
      showAlert("Lawyer not loaded yet.", "warning");
      return;
    }
    if (!customDM.trim() && pendingAttachments.length === 0) {
      showAlert("Message cannot be empty!", "warning");
      return;
    }
    if (chatStatus === "unavailable") {
      showAlert("Encrypted Nostr DMs require signing in with your private key directly.", "warning");
      return;
    }
    if (chatStatus === "elsewhere") return;
    if (attachmentPickerRef.current?.hasPending()) {
      showAlert("Please wait for your attachment to finish uploading.", "warning");
      return;
    }
    // Send over the chat WebSocket; the server echoes it back into the thread.
    if (sendChat(customDM.trim(), pendingAttachments.length > 0 ? pendingAttachments : undefined)) {
      setCustomDM("");
      setPendingAttachments([]);
      attachmentPickerRef.current?.clear();
    } else {
      showAlert("Chat is reconnecting. Please try again in a moment.", "warning");
    }
  };

  const handleCloseModal = () => {
    setShowPaymentModal(false);
    // Auto-reload the calendar on close so a freshly booked slot appears immediately.
    // A data refetch (not window.location.reload) avoids wiping the in-memory access token.

    if (step === 'return' || step === 'success' || step === 'slot-unavailable') {
      void refreshToCalendarView();
      return;
    }

    if (step === 'error' || step === 'lightning'){
      void fetchUnavailableSlots({silent: false});
    }
    if (isClientViewer) fetchMyBookings();
  };

  /** Uploads a pro-bono document via the presigned upload flow — always goes to the
   * platform's managed cloud storage, never a user-configurable Blossom server. */
  const uploadProBono = async (file: File) => {
    const fileType = file.type || "application/pdf";
    const res = await api.post(`/api/pro_bono_upload`, { file_type: fileType });
    const { upload_url, file_key } = res.data;
    await axios.put(upload_url, file, { headers: { "Content-Type": fileType } });
    return file_key;
  };

  const handleSubmitProBono = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!declarationFile || !indigencyFile) {
      showAlert(
        "Please upload both the completed declaration and certificate of indigency.",
        "warning"
      );
      return;
    }

    try {
      const [declarationKey, indigencyKey] = await Promise.all([
        uploadProBono(declarationFile),
        uploadProBono(indigencyFile),
      ]);

      storeProBonoDb(declarationKey, indigencyKey);
      showAlert("Pro bono application submitted successfully!", "success");
      setIsProBonoOpen(false);
    } catch (err) {
      console.error("Upload failed:", err);
      showAlert("Failed to upload pro bono documents. Please try again.", "danger");
    }
  };

  const storeProBonoDb = async (declarationKey: string, indigencyKey: string) => {
    try {
      await api.post(`/db_api/pro_bono_store`, {
        lawyer_id: Number(lawyerId),
        document1: declarationKey,
        document2: indigencyKey,
      });
    } catch (err) {
      console.error("Error storing pro bono documents:", err);
      showAlert("Failed to store pro bono documents. Please try again.", "danger");
    }
  };

  const getSelectedTimeSlotDisplay = (): string => {
    if (!selectedDate) return "";
    const availableSlots = getAvailableSlotsForDate(selectedDate);
    const slot = availableSlots.find((s) => s.id === selectedTimeSlot);
    return slot?.display || "";
  };

  const getSelectedTimeSlotTimes = (): { start: Date | null; end: Date | null } => {
    if (!selectedDate) return { start: null, end: null };
    const availableSlots = getAvailableSlotsForDate(selectedDate);
    const slot = availableSlots.find((s) => s.id === selectedTimeSlot);
    return { start: slot?.startTime || null, end: slot?.endTime || null };
  };

  // ---------------------- render helpers ----------------------
  const monthViewEvents = unavailableSlots.map(unavailableSlotToEvent);

  const renderMonthView = () => {
    return (
      <div className={styles.monthView}>
        <AppCalendar
          mode="book"
          initialView="dayGridMonth"
          events={monthViewEvents}
          holidays={holidays}
          onVisibleRangeChange={onVisibleRangeChange}
          getDayAvailability={(day) =>
            isBefore(startOfDay(day), startOfDay(new Date())) ? null : getAvailabilityIndicator(day)
          }
          onSelectSlot={(start) => handleDayClick(start)}
          onDateClick={handleDateClick}
        />
      </div>
    );
  };

  const renderDayView = () => {
    if (!selectedDate) return null;

    const availableSlots = getAvailableSlotsForDate(selectedDate);
    const isCompletelyUnavailable = isDayCompletelyUnavailable(selectedDate);
    const now = new Date();
    const selectedSlot = availableSlots.find((s) => s.id === selectedTimeSlot);

    return (
      <Box>
        {/* Back to calendar */}
        <Button
          variant="text"
          startIcon={<ChevronLeftIcon />}
          onClick={() => {
            setSelectedDate(null);
            setSelectedTimeSlot("");
          }}
          sx={{ mb: 1, ml: -0.5 }}
        >
          Back to Calendar
        </Button>

        <Typography variant="h6" sx={{ fontWeight: 600, mb: 2.5 }}>
          {format(selectedDate, "EEEE, MMMM d, yyyy")}
        </Typography>

        {isCompletelyUnavailable ? (
          <Box sx={{ textAlign: "center", py: 4 }}>
            <EventBusyIcon sx={{ fontSize: 40, color: "text.disabled", mb: 1 }} />
            <Typography variant="body2" color="text.secondary">
              No appointment slots available for this date.
            </Typography>
            <Typography variant="caption" color="text.disabled">
              The lawyer is unavailable for the entire day.
            </Typography>
          </Box>
        ) : availableSlots.length > 0 ? (
          <>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{
                fontWeight: 600,
                textTransform: "uppercase",
                letterSpacing: 0.5,
                display: "block",
                mb: 1.5,
              }}
            >
              Select an Appointment Time
            </Typography>

            {/* Slot tiles — Von Restorff: selected tile stands out via contained variant */}
            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: "repeat(2, 1fr)",
                gap: 1.5,
                mb: 2.5,
              }}
            >
              {availableSlots.map((slot) => {
                const slotPassed = isBefore(slot.startTime, now);
                const isSelected = selectedTimeSlot === slot.id;
                return (
                  <Button
                    key={slot.id}
                    variant={isSelected ? "contained" : "outlined"}
                    onClick={() => handleTimeSlotSelect(slot.id)}
                    disabled={slotPassed}
                    sx={{
                      py: 1.5,
                      fontWeight: 500,
                      fontSize: "0.875rem",
                      transition: "all 180ms ease",
                    }}
                  >
                    {slot.display}
                    {slotPassed ? " (passed)" : ""}
                  </Button>
                );
              })}
            </Box>

            {/* Confirmation — immediate feedback (Doherty Threshold) */}
            {selectedSlot && (
              <Box sx={{ mb: 2 }}>
                <Alert severity="info" sx={{ mb: 1.5 }}>
                  Selected:{" "}
                  <Box component="span" sx={{ fontWeight: 600 }}>
                    {selectedSlot.display}
                  </Box>
                </Alert>
                <Button
                  variant="contained"
                  size="large"
                  fullWidth
                  onClick={() => requireClient(handleBookAppointment)}
                >
                  Book Appointment
                </Button>
              </Box>
            )}

            <Box
              sx={{
                borderLeft: "4px solid",
                borderColor: "success.main",
                bgcolor: "brand.surface2",
                px: 1.5,
                py: 1,
                borderRadius: "0 4px 4px 0",
              }}
            >
              <Typography variant="body2" color="text.secondary">
                <Box component="span" sx={{ fontWeight: 600 }}>
                  {availableSlots.length}
                </Box>{" "}
                time slot{availableSlots.length !== 1 ? "s" : ""} available
              </Typography>
            </Box>
          </>
        ) : (
          <Box sx={{ textAlign: "center", py: 4 }}>
            <EventBusyIcon sx={{ fontSize: 40, color: "text.disabled", mb: 1 }} />
            <Typography variant="body2" color="text.secondary">
              No appointment slots available for this date.
            </Typography>
            <Typography variant="caption" color="text.disabled">
              All time slots are currently booked or unavailable.
            </Typography>
          </Box>
        )}
      </Box>
    );
  };

  // ---------------------- loading skeleton ----------------------
  if (loading && embedded) {
    return (
      <Box sx={{ bgcolor: "background.default", p: { xs: 2, sm: 4 } }}>
        <EmbedSlotPickerSkeleton />
      </Box>
    );
  }
  if (loading) {
    return (
      <Box sx={{ bgcolor: "background.default", minHeight: "100vh", p: { xs: 2, sm: 4 } }}>
        <Box
          sx={{
            maxWidth: 1100,
            mx: "auto",
            display: "flex",
            flexDirection: { xs: "column", md: "row" },
            bgcolor: "background.paper",
            border: "1px solid",
            borderColor: "divider",
            boxShadow: "0 2px 12px rgba(0,0,0,0.06)",
            overflow: "hidden",
          }}
        >
          {/* Left skeleton */}
          <Box
            sx={{
              width: { xs: "100%", md: "42%" },
              p: { xs: 3, sm: 4 },
              borderRight: { md: "1px solid" },
              borderColor: { md: "divider" },
            }}
          >
            <Skeleton variant="circular" width={72} height={72} sx={{ mb: 1.5 }} />
            <Skeleton variant="text" width={160} height={28} sx={{ mb: 0.5 }} />
            <Skeleton variant="text" width={120} height={20} sx={{ mb: 2 }} />
            <Skeleton variant="rounded" height={44} sx={{ mb: 1 }} />
            <Skeleton variant="rounded" height={44} sx={{ mb: 1 }} />
            <Skeleton variant="rounded" height={80} />
          </Box>
          {/* Right skeleton */}
          <Box sx={{ flex: 1, p: { xs: 3, sm: 4 } }}>
            <LinearProgress color="primary" sx={{ mb: 2.5, borderRadius: 1 }} />
            <Skeleton variant="text" width={140} height={28} sx={{ mb: 2 }} />
            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: "repeat(7, 1fr)",
                gap: 0.5,
              }}
            >
              {Array.from({ length: 35 }).map((_, i) => (
                <Skeleton key={i} variant="rounded" height={60} />
              ))}
            </Box>
          </Box>
        </Box>
      </Box>
    );
  }

  // ---------------------- error state ----------------------
  if (error) {
    return (
      <Box sx={{ bgcolor: embedded ? "background.default" : "grey.50", minHeight: embedded ? "auto" : "100vh", p: { xs: 2, sm: 4 } }}>
        <Box sx={{ maxWidth: 1100, mx: "auto" }}>
          <Alert
            severity="error"
            action={
              <Button color="error" size="small" onClick={() => fetchUnavailableSlots}>
                Retry
              </Button>
            }
          >
            {error}
          </Alert>
        </Box>
      </Box>
    );
  }

  // ---------------------- main render ----------------------
  return (
    <Box sx={{ bgcolor: embedded ? "background.default" : "grey.50", minHeight: embedded ? "auto" : "100vh", pt: embedded ? { xs: 2, sm: 4 } : { xs: 9, sm: 10 }, px: { xs: 2, sm: 4 }, pb: { xs: 2, sm: 4 } }}>
      {!embedded && <AppBar position="fixed" color="default" elevation={1}>
        <Toolbar>
          <IconButton edge="start" onClick={() => navigate(-1)} sx={{ mr: 1 }} aria-label="Back">
            <ChevronLeftIcon />
          </IconButton>
          <Typography variant="h6" sx={{ fontWeight: 700, flexGrow: 1 }}>
            MoreInLaw
          </Typography>
          <Button color="inherit" onClick={() => navigate("/home")} sx={{ mr: 1 }}>
            Find a Lawyer
          </Button>
          {isClientViewer ? (
            <Button color="inherit" onClick={() => navigate("/home")}>
              Rooms
            </Button>
          ) : (
            <Button color="inherit" onClick={() => navigate("/login")}>
              Log in
            </Button>
          )}
        </Toolbar>
      </AppBar>}

      {/* Main two-column card */}
      <Box
        sx={{
          ...(embedded && { display: "flex", flexDirection: "column" }),
          maxWidth: 1100,
          mx: "auto",
          display: "flex",
          flexDirection: { xs: "column", md: "row" },
          bgcolor: "background.paper",
          border: "1px solid",
          borderColor: "divider",
          boxShadow: "0 2px 12px rgba(0,0,0,0.06)",
          overflow: "hidden",
          ...(embedded && { bgcolor: "transparent", border: 0, boxShadow: "none", mx: -2 }),
          ...(embedded && showPaymentModal && { display: "none" }),
        }}
      >
        {/* ── LEFT PANE ── */}
        <Box
          sx={{
            width: { xs: "100%", md: "42%" },
            p: { xs: 3, sm: 4 },
            borderRight: { md: "1px solid" },
            borderColor: { md: "divider" },
            display: "flex",
            flexDirection: "column",
            gap: 2,
            // Last, so it beats the display above: the sheet header already names the lawyer.
            ...(embedded && { display: "none" }),
          }}
        >
          {/* Lawyer identity — clickable opens bottom drawer */}
          <Box
            onClick={() => setShowLawyerDetails(true)}
            sx={{ cursor: "pointer", display: "flex", flexDirection: "column", gap: 1 }}
          >
            <Avatar
              src={lawyer.image}
              alt={lawyer.name}
              sx={{
                width: 72,
                height: 72,
                border: "2px solid",
                borderColor: "primary.main",
                p: "2px",
                transition: "opacity 180ms ease",
                "&:hover": { opacity: 0.85 },
              }}
            />
            <Typography variant="h6" sx={{ fontWeight: 700 }}>
              {lawyer.name}
            </Typography>
          </Box>

          {/* Info rows */}
          <Stack spacing={1}>
            <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
              <AccessTimeIcon sx={{ color: "text.secondary", fontSize: 18, mt: 0.25 }} />
              <Typography variant="body2" color="text.secondary">
                1 hour duration
              </Typography>
            </Stack>
            <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
              <VideocamOutlinedIcon sx={{ color: "text.secondary", fontSize: 18, mt: 0.25 }} />
              <Typography variant="body2" color="text.secondary">
                Web conferencing details provided upon confirmation.
              </Typography>
            </Stack>
          </Stack>

          {/* About section */}
          {lawyer.about && (
            <Box
              sx={{
                borderLeft: "3px solid",
                borderColor: "primary.light",
                pl: 1.5,
                py: 0.5,
              }}
            >
              <Typography variant="body2" color="text.secondary">
                {lawyer.about}
              </Typography>
            </Box>
          )}

          {/* Login status indicator */}
          {isClientViewer ? (
            <Box
              sx={{
                display: "flex",
                alignItems: "center",
                gap: 1,
                px: 1.5,
                py: 0.75,
                bgcolor: "success.50",
                border: "1px solid",
                borderColor: "success.200",
                borderRadius: 2,
                mt: 1,
              }}
            >
              <Box
                sx={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  bgcolor: "success.main",
                  flexShrink: 0,
                }}
              />
              <Typography variant="caption" color="success.dark" noWrap sx={{ fontWeight: 600 }}>
                Logged in as {clientDisplayName || "client"}
              </Typography>
            </Box>
          ) : (
            <Button
              variant="outlined"
              size="small"
              fullWidth
              onClick={() => navigate(`/login?redirect=${encodeURIComponent(pathname)}&role=client`)}
              sx={{ mt: 1, borderStyle: "dashed" }}
            >
              Log in to book or message
            </Button>
          )}

          {/* Action buttons — Fitts's Law: fullWidth large targets */}
          <Stack spacing={1} sx={{ mt: 1 }}>
            <Button
              variant="contained"
              fullWidth
              startIcon={<ChatBubbleOutlineIcon />}
              onClick={() => requireClient(() => setChatOpen(true))}
            >
              INQUIRE
            </Button>

            {lawyerBadged && (
              <Button
                variant="outlined"
                fullWidth
                startIcon={<ArticleOutlinedIcon />}
                // The country-aware Pro Bono page, as from the dashboard: it asks a client
                // outside the Philippines for a note, where the old dialog demanded a certificate.
                onClick={() => requireClient(() => navigate('/screening/certificate-indigency', { state: { lawyer } }))}
              >
                Apply for Pro Bono
              </Button>
            )}

            <Button
              variant="text"
              fullWidth
              startIcon={<CurrencyBitcoinIcon />}
              onClick={() => requireClient(() => setShowOnchainModal(true))}
              disabled={!lawyerId || !lawyerNpub}
            >
              Hire this Lawyer
            </Button>
          </Stack>

          {/* Footer links */}
          <Stack
            direction="row"
            spacing={1}
            sx={{ alignItems: "center", mt: "auto", pt: 1 }}
          >
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ cursor: "pointer", "&:hover": { textDecoration: "underline" } }}
            >
              Cookie settings
            </Typography>
            <Typography variant="caption" color="text.disabled">
              |
            </Typography>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ cursor: "pointer", "&:hover": { textDecoration: "underline" } }}
            >
              Report abuse
            </Typography>
          </Stack>
        </Box>

        {/* ── RIGHT PANE ── */}
        <Box
          sx={{
            flex: 1,
            p: { xs: 3, sm: 4 },
            display: embedded ? "contents" : "flex",
            flexDirection: "column",
            gap: 3,
          }}
        >
          {/* Calendar section */}
          <Box sx={embedded ? { order: 0, p: 2 } : undefined}>
            {!embedded && <Typography
              variant="caption"
              sx={{
                fontWeight: 600,
                textTransform: "uppercase",
                letterSpacing: 0.5,
                color: "text.secondary",
                display: "block",
                mb: 1.5,
              }}
            >
              Select Video Conference Date &amp; Time
            </Typography>}

            {embedded ? (
              <EmbedSlotPicker
                slotsFor={getAvailableSlotsForDate}
                selectedDate={selectedDate}
                selectedSlotId={selectedTimeSlot}
                onSelectDay={handleDayClick}
                onSelectSlot={handleTimeSlotSelect}
              />
            ) : (
            <Box
              sx={{
                border: "1px solid",
                borderColor: "divider",
                p: { xs: 1.5, sm: 2 },
                boxShadow: "0 1px 2px rgba(0,0,0,0.05)",
              }}
            >
              {selectedDate ? renderDayView() : renderMonthView()}

              {/* Availability legend */}
              {!selectedDate && (
                <Stack direction="row" spacing={3} sx={{ mt: 2, flexWrap: "wrap" }}>
                  {[
                    { color: "success.main", label: "Slots available" },
                    { color: "warning.main", label: "Limited availability" },
                    { color: "error.main", label: "Fully booked" },
                  ].map(({ color, label }) => (
                    <Stack key={label} direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                      <Box
                        sx={{
                          width: 10,
                          height: 10,
                          borderRadius: "50%",
                          bgcolor: color,
                          flexShrink: 0,
                        }}
                      />
                      <Typography variant="caption" color="text.secondary">
                        {label}
                      </Typography>
                    </Stack>
                  ))}
                </Stack>
              )}
            </Box>
            )}
          </Box>

          {/* My Bookings section — 4-branch state machine */}
          <Box sx={embedded ? { display: "none" } : undefined}>
            <Typography
              variant="caption"
              sx={{
                fontWeight: 600,
                textTransform: "uppercase",
                letterSpacing: 0.5,
                color: "text.secondary",
                display: "block",
                mb: 1.5,
              }}
            >
              My Scheduled Video Conferences
            </Typography>

            <Box
              sx={{
                border: "1px solid",
                borderColor: "divider",
                boxShadow: "0 1px 2px rgba(0,0,0,0.05)",
              }}
            >
              {bookingsLoading ? (
                <Box sx={{ p: 2 }}>
                  <Skeleton variant="rounded" height={56} sx={{ mb: 1 }} />
                  <Skeleton variant="rounded" height={56} />
                </Box>
              ) : bookingsNeedsLogin ? (
                <Box sx={{ p: 3, textAlign: "center" }}>
                  <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                    Log in to view and manage your scheduled consultations.
                  </Typography>
                  <Button
                    variant="contained"
                    onClick={() => navigate(`/login?redirect=${encodeURIComponent(pathname)}&role=client`)}
                  >
                    Log in to book a consultation
                  </Button>
                </Box>
              ) : bookingsError ? (
                <Box sx={{ p: 2 }}>
                  <Alert
                    severity="error"
                    action={
                      <Button color="error" size="small" onClick={fetchMyBookings}>
                        Retry
                      </Button>
                    }
                  >
                    {bookingsError}
                  </Alert>
                </Box>
              ) : myBookings.length === 0 ? (
                <Box
                  sx={{
                    py: 4,
                    textAlign: "center",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 1,
                  }}
                >
                  <EventBusyIcon sx={{ fontSize: 36, color: "text.disabled" }} />
                  <Typography variant="body2" color="text.secondary">
                    You have no upcoming bookings.
                  </Typography>
                </Box>
              ) : (
                <List disablePadding>
                  {myBookings.map((booking, index) => (
                    <ListItem
                      key={booking.id}
                      divider={index < myBookings.length - 1}
                      sx={{ py: 1.5, px: 2 }}
                      secondaryAction={
                        <Chip
                          size="small"
                          label={
                            booking.status === "cancelled" ? "cancelled"
                              : booking.attorney_confirmed ? "booked"
                              : "payment confirming"
                          }
                          color={
                            booking.status === "cancelled" ? "error"
                              : booking.attorney_confirmed ? "success"
                              : "warning"
                          }
                        />
                      }
                    >
                      <ListItemText
                        primary={
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {format(new Date(booking.start_time), "EEEE, MMMM d, yyyy")}
                          </Typography>
                        }
                        secondary={
                          <Typography variant="caption" color="text.secondary">
                            {format(new Date(booking.start_time), "h:mm a")} –{" "}
                            {format(new Date(booking.end_time), "h:mm a")}
                          </Typography>
                        }
                      />
                    </ListItem>
                  ))}
                </List>
              )}
            </Box>
          </Box>
        </Box>
      </Box>

      {embedded && !showPaymentModal && (
        <EmbedContinueBar ready={Boolean(selectedTimeSlot)} onContinue={() => requireClient(handleBookAppointment)} />
      )}

      {/* ── CHAT PANEL (slide-up MUI Paper) ── */}
      <Paper
        elevation={8}
        sx={{
          position: "fixed",
          bottom: chatOpen ? 0 : "-60vh",
          left: { xs: "4%", md: "23%" },
          width: { xs: "92%", md: 410 },
          height: { xs: "54vh", md: "min(54vh, 560px)" },
          transition: "bottom 0.35s ease",
          display: "flex",
          flexDirection: "column",
          zIndex: 2000,
          border: "1px solid",
          borderColor: "divider",
          overflow: "hidden",
        }}
      >
        {/* Chat header */}
        <Box
          sx={{
            px: 2,
            py: 1.5,
            borderBottom: "1px solid",
            borderColor: "divider",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
            {lawyer.name}
          </Typography>
          <Button
            size="small"
            onClick={async () => {
              if (await confirmDiscardUnsent(chatHasUnsent)) setChatOpen(false);
            }}
          >
            Close
          </Button>
        </Box>

        {/* Messages */}
        <Box
          ref={chatMessagesRef}
          sx={{
            flex: 1,
            overflowY: "auto",
            px: 2,
            py: 1.5,
            display: "flex",
            flexDirection: "column",
            gap: 1,
          }}
        >
          {loadingMessages ? (
            <Box
              sx={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                height: "100%",
              }}
            >
              <CircularProgress size={24} />
            </Box>
          ) : (
            <>
              <Box
                sx={{
                  alignSelf: "flex-start",
                  bgcolor: "grey.100",
                  color: "text.primary",
                  px: 2,
                  py: 1.5,
                  borderRadius: "20px 20px 20px 4px",
                  maxWidth: "75%",
                }}
              >
                <Typography variant="body2">
                  Here you can send encrypted messages to your lawyer.
                </Typography>
              </Box>

              {messages.map((msg) => (
                <Box
                  key={msg.id}
                  sx={{
                    alignSelf: msg.isMe ? "flex-end" : "flex-start",
                    bgcolor: msg.isMe ? "primary.main" : "grey.100",
                    color: msg.isMe ? "primary.contrastText" : "text.primary",
                    px: 2,
                    py: 1.5,
                    borderRadius: msg.isMe
                      ? "20px 20px 4px 20px"
                      : "20px 20px 20px 4px",
                    maxWidth: "75%",
                    wordBreak: "break-word",
                  }}
                >
                  {msg.attachments && msg.attachments.length > 0 && (
                    <Stack spacing={0.75} sx={{ mb: msg.content ? 0.75 : 0 }}>
                      {msg.attachments.map((att) => (
                        <AttachmentBubble key={att.imetaTagJson} attachment={att} decryptAttachment={decryptAttachment} />
                      ))}
                    </Stack>
                  )}
                  {msg.content && <Typography variant="body2">{msg.content}</Typography>}
                  <Typography
                    variant="caption"
                    sx={{
                      display: "block",
                      mt: 0.5,
                      color: msg.isMe ? "rgba(255,255,255,0.7)" : "text.disabled",
                    }}
                  >
                    {format(new Date(msg.timestamp * 1000), "h:mm a")}
                  </Typography>
                  {msg.status === "sending" && (
                    <Typography
                      variant="caption"
                      sx={{
                        display: "block",
                        mt: 0.25,
                        fontStyle: "italic",
                        color: msg.isMe ? "rgba(255,255,255,0.7)" : "text.disabled",
                      }}
                    >
                      Sending…
                    </Typography>
                  )}
                  {msg.status === "failed" && (
                    <Typography
                      variant="caption"
                      onClick={() => msg.clientId && retryChat(msg.clientId)}
                      sx={{
                        display: "block",
                        mt: 0.25,
                        color: "#ffcdd2",
                        cursor: "pointer",
                        textDecoration: "underline",
                      }}
                    >
                      Failed — tap to retry
                    </Typography>
                  )}
                </Box>
              ))}
            </>
          )}
        </Box>

        {/* Composer */}
        {chatStatus === "elsewhere" && (
          <Box sx={{ mx: 1.5, mt: 1 }}>
            <ChatElsewhereNotice />
          </Box>
        )}
        {chatStatus === "unavailable" && (
          <Alert severity="info" sx={{ mx: 1.5, mt: 1 }}>
            Encrypted chat isn't available here yet. It needs signing in with your private key
            directly (extension / NIP-07 sign-in isn't supported), and — for the MLS transport —
            a browser with WebAssembly support.
          </Alert>
        )}
        {chatError === "MLS_HANDSHAKE_TIMEOUT" && chatStatus !== "open" && (
          <Alert severity="info" sx={{ mx: 1.5, mt: 1 }}>
            {UNSENT_WAITING_TEXT}
          </Alert>
        )}
        <Box
          sx={{
            px: 1.5,
            py: 1,
            borderTop: "1px solid",
            borderColor: "divider",
          }}
        >
          <Stack direction="row" sx={{ alignItems: "flex-end", gap: 1 }}>
            <AttachmentPicker
              ref={attachmentPickerRef}
              peerNpub={lawyerNpub ?? ""}
              disabled={chatStatus !== "open"}
              prepareAttachment={prepareAttachment}
              onAttachmentsChange={setPendingAttachments}
            />
            <TextField
              multiline
              maxRows={3}
              value={customDM}
              onChange={(e) => setCustomDM(e.target.value)}
              placeholder="Message your lawyer…"
              variant="outlined"
              size="small"
              fullWidth
              disabled={chatStatus === "unavailable" || chatStatus === "elsewhere"}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSendCustomDM();
                }
              }}
              sx={{
                "& .MuiOutlinedInput-root": {
                  borderRadius: 2,
                  bgcolor: "grey.50",
                },
              }}
            />
            <IconButton
              color="primary"
              onClick={handleSendCustomDM}
              disabled={(!customDM.trim() && pendingAttachments.length === 0) || chatStatus === "unavailable" || chatStatus === "elsewhere"}
              sx={{ mb: 0.25 }}
            >
              <SendIcon />
            </IconButton>
          </Stack>
        </Box>
      </Paper>

      {/* ── PRO BONO MODAL (MUI Dialog) ── */}
      <Dialog
        open={isProBonoOpen}
        onClose={() => setIsProBonoOpen(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>Apply for Pro Bono Services</DialogTitle>
        <DialogContent dividers>
          <Alert severity="info" sx={{ mb: 2.5 }}>
            Pro bono means free legal services provided to those who cannot afford them.
          </Alert>

          <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
            To apply, please follow these steps:
          </Typography>

          <Stack spacing={0.5} sx={{ mb: 2.5, pl: 2 }}>
            {[
              <>
                Download the form:{" "}
                <Box component="span" sx={{ fontWeight: 600 }}>
                  Qualified Beneficiary Declaration
                </Box>
              </>,
              "Fill out and notarize the declaration.",
              <>
                Upload the completed declaration along with your{" "}
                <Box component="span" sx={{ fontWeight: 600 }}>
                  Certificate of Indigency
                </Box>{" "}
                below.
              </>,
            ].map((step, i) => (
              <Typography key={i} variant="body2" color="text.secondary">
                {i + 1}. {step}
              </Typography>
            ))}
          </Stack>

          <Box sx={{ mb: 2.5 }}>
            <Button
              variant="outlined"
              component="a"
              href="/Qualified-Beneficiary-Declaration.pdf"
              download
              startIcon={<ArticleOutlinedIcon />}
            >
              Download Form
            </Button>
          </Box>

          <Box
            component="form"
            id="probono-form"
            onSubmit={handleSubmitProBono}
          >
            <Stack spacing={2}>
              <Box>
                <Typography
                  variant="caption"
                  sx={{
                    fontWeight: 600,
                    textTransform: "uppercase",
                    letterSpacing: 0.5,
                    color: "text.secondary",
                    display: "block",
                    mb: 1,
                  }}
                >
                  Completed Declaration (PDF only)
                </Typography>
                <Button
                  variant="outlined"
                  component="label"
                  fullWidth
                  color={declarationFile ? "success" : "primary"}
                >
                  {declarationFile
                    ? declarationFile.name
                    : "Choose Declaration PDF"}
                  <input
                    type="file"
                    accept=".pdf"
                    hidden
                    onChange={(e) =>
                      e.target.files && setDeclarationFile(e.target.files[0])
                    }
                    required
                  />
                </Button>
              </Box>

              <Box>
                <Typography
                  variant="caption"
                  sx={{
                    fontWeight: 600,
                    textTransform: "uppercase",
                    letterSpacing: 0.5,
                    color: "text.secondary",
                    display: "block",
                    mb: 1,
                  }}
                >
                  Certificate of Indigency (PDF only)
                </Typography>
                <Button
                  variant="outlined"
                  component="label"
                  fullWidth
                  color={indigencyFile ? "success" : "primary"}
                >
                  {indigencyFile
                    ? indigencyFile.name
                    : "Choose Certificate PDF"}
                  <input
                    type="file"
                    accept=".pdf"
                    hidden
                    onChange={(e) =>
                      e.target.files && setIndigencyFile(e.target.files[0])
                    }
                    required
                  />
                </Button>
              </Box>
            </Stack>
          </Box>
        </DialogContent>

        <DialogActions sx={{ px: 3, py: 2 }}>
          <Button onClick={() => setIsProBonoOpen(false)}>Cancel</Button>
          <Button variant="contained" type="submit" form="probono-form">
            Submit Application
          </Button>
        </DialogActions>
      </Dialog>

      {/* ── LAWYER DETAILS DRAWER (bottom) ── */}
      <Drawer
        anchor="bottom"
        open={showLawyerDetails}
        onClose={() => setShowLawyerDetails(false)}
        slotProps={{
          paper: {
            sx: {
              maxHeight: "60%",
              borderRadius: "12px 12px 0 0",
              px: { xs: 2, sm: 4 },
              pb: 4,
            },
          },
        }}
      >
        {/* Drag handle */}
        <Box sx={{ display: "flex", justifyContent: "center", pt: 1.5, pb: 0.5 }}>
          <Box
            sx={{
              width: 36,
              height: 4,
              bgcolor: "divider",
              borderRadius: 2,
            }}
          />
        </Box>

        <Box sx={{ display: "flex", justifyContent: "flex-end", pt: 0.5, pb: 1 }}>
          <Button
            size="small"
            color="primary"
            onClick={() => setShowLawyerDetails(false)}
          >
            Done
          </Button>
        </Box>

        <Box
          sx={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 1.5,
            overflowY: "auto",
          }}
        >
          <Avatar
            src={lawyer.image}
            alt={lawyer.name}
            sx={{
              width: 80,
              height: 80,
              border: "2px solid",
              borderColor: "primary.main",
            }}
          />
          <Typography variant="h6" sx={{ fontWeight: 700 }}>
            {lawyer.name}
          </Typography>
          {lawyer.about && (
            <Typography
              variant="body2"
              color="text.secondary"
              sx={{ textAlign: "center", maxWidth: 400 }}
            >
              {lawyer.about}
            </Typography>
          )}

          {/* npub display — established pattern: read-only monospace + copy */}
          {lawyer.npub && (
            <Box sx={{ width: "100%", maxWidth: 480 }}>
              <Typography
                variant="caption"
                sx={{
                  fontWeight: 600,
                  textTransform: "uppercase",
                  letterSpacing: 0.5,
                  color: "text.secondary",
                  display: "block",
                  mb: 0.75,
                }}
              >
                Nostr Public Key
              </Typography>
              <Box sx={{ display: "flex", gap: 1 }}>
                <TextField
                  value={lawyer.npub}
                  size="small"
                  fullWidth
                  slotProps={{
                    htmlInput: {
                      readOnly: true,
                      style: { fontFamily: "monospace", fontSize: "0.78rem" },
                    },
                  }}
                />
                <IconButton
                  size="small"
                  onClick={() => {
                    navigator.clipboard.writeText(lawyer.npub);
                    setCopiedNpub(true);
                    setTimeout(() => setCopiedNpub(false), 1500);
                  }}
                  color={copiedNpub ? "success" : "default"}
                  title="Copy npub"
                >
                  <ContentCopyIcon fontSize="small" />
                </IconButton>
              </Box>
              {copiedNpub && (
                <Typography
                  variant="caption"
                  color="success.main"
                  sx={{ mt: 0.5, display: "block" }}
                >
                  Copied!
                </Typography>
              )}
            </Box>
          )}

          <Button
            variant="contained"
            size="large"
            fullWidth
            sx={{ maxWidth: 480, mt: 1 }}
            onClick={() => setShowLawyerDetails(false)}
          >
            Done
          </Button>
        </Box>
      </Drawer>

      {/* ── PAYMENT MODALS ── */}
      {lawyerId && (!embedded || showPaymentModal) && (
        <PaymentModal
          isOpen={showPaymentModal}
          embedded={embedded}
          onClose={handleCloseModal}
          onStepChange={setStep}
          onSlotReleased={() => fetchUnavailableSlots({silent: true})}
          lawyerId={lawyerId}
          lawyerNpub={lawyerNpub}
          lawyerBadged={lawyerBadged}
          selectedDate={selectedDate}
          timeSlotDisplay={getSelectedTimeSlotDisplay()}
          slotStartTime={getSelectedTimeSlotTimes().start}
          slotEndTime={getSelectedTimeSlotTimes().end}
          resume={resumePayment}
          phoneChoice={embedded}
          onRequestProBono={() => navigate('/screening/certificate-indigency', { state: { lawyer } })}
          // The lawyer hears about the booking from the server's booking_created notification.
          onPaymentSuccess={async (paid) => {
            // The phone shows the confirmation in its own sheet, which hands the toast back to the list.
            if (embedded) {
              navigate('/booking-done', {
                state: bookedState(selectedDate ?? null, getSelectedTimeSlotDisplay(), lawyer.name, getSelectedTimeSlotTimes().start, paid),
              });
              return;
            }
            refreshToCalendarView();
          }}
        />
      )}

      {lawyerId && lawyerNpub && (
        <OnchainPaymentModal
          isOpen={showOnchainModal}
          onClose={() => setShowOnchainModal(false)}
          lawyerId={lawyerId}
          lawyerNpub={lawyerNpub}
          // The lawyer hears about the booking from the server's booking_created notification;
          // this only tells the client where their payment stands.
          onPaymentSuccess={async (paymentData?: OnchainPaymentSuccessData) => {
            showAlert(
              `Payment received. ${paymentData?.amount_sats?.toLocaleString() ?? "The"} sats went straight to your lawyer.`,
              "success"
            );
          }}
          onOpenChat={() => setChatOpen(true)}
        />
      )}

      {/* Login prompt — shown when unauthenticated user clicks a protected action */}
      <Dialog
        open={loginPromptOpen}
        onClose={() => setLoginPromptOpen(false)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle sx={{ fontWeight: 700 }}>Login required</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary">
            You need to be logged in as a client to book appointments, send messages, apply for
            pro bono, or hire a lawyer.
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2.5, gap: 1 }}>
          <Button onClick={() => setLoginPromptOpen(false)}>Cancel</Button>
          <Button
            variant="contained"
            onClick={() => { setLoginPromptOpen(false); navigate(`/login?redirect=${encodeURIComponent(pathname)}&role=client`); }}
          >
            Log in
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
