// The consultation room page: the call, the shared document, and the chat and documents panel. On a
// phone the call fills the screen and a presented document covers it until hidden. This runs when the
// user opens a room link. They would report "the room won't open", "the document doesn't show",
// "chat covers everything" or "it says this consultation is private".
import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useParams, useNavigate } from "react-router-dom";
import {
  Box,
  Button,
  Chip,
  LinearProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
  ThemeProvider,
  CssBaseline,
  useMediaQuery,
} from "@mui/material";
import { roomTheme, applyBranding } from "../theme";
import BrandGlyph from "./Misc/BrandGlyph";
import { useBrandingState, useProductName } from "./States/BrandingState";
import { resolveStageSizing } from "./Video/stageSizing";
import PresentedFile from "./Video/PresentedFile";
import { PHONE_BAR_DOCKED_H } from "./Video/PhoneCallBar";
import SettingsIcon from "@mui/icons-material/Settings";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import CheckCircleOutlinedIcon from "@mui/icons-material/CheckCircleOutlined";
import PanToolOutlinedIcon from "@mui/icons-material/PanToolOutlined";
import DeviceSettingsDialog from "./Video/DeviceSettingsDialog";

import QuillEditor from "./Quill/QuillEditor";
import VideoConference, { type RoomRosterState } from "./Video/VideoConference";
import CallTimer from "./Video/CallTimer";
import AdminSidebar from "./Admin/Sidebar/Sidebar";
import { useLawyerPresenceHeartbeat } from "./Admin/useLawyerPresenceHeartbeat";
import { useGuestRenew } from "./Guest/useGuestRenew";
import SessionDocuments, { type SessionDoc, PARCHMENT, PARCHMENT_INK } from "./Video/SessionDocuments";
import PresentedDocument from "./Video/PresentedDocument";
import { bodyDocName } from "./Video/docNames";
import { documentExitWarning, type RoomDocumentExposure } from "./Video/exitWarnings";
import ChatSidebar from "./Chat/Chat";
import RoomPanel, { type RoomPanelTab } from "./Video/RoomPanel";

import { useEndCall, leaveRoomBeacon, leaveRoom, joinRoom, fetchRoomUserCount, fetchRoomSession } from "./Utils/RoomUtils";
import { useQuillState } from "./States/QuillStates";
import { useTokenState } from "./States/AuthStates";
import { consumeSnapshot } from "./Utils/SessionRecovery";
import { showAlert } from "./Utils/AlertContext";
import { fetchMetadata, convertToHex } from "./Utils/NostrUtilsGlobal";
import api from "./Utils/apiClient";
import { getNamespacedAccountInfo, normalizeWireRole } from "./Utils/AuthContext";
import { readStoredUserName, writeStoredUserName, clearStoredUserName, placeholderNameFor } from "./Utils/SessionUserName";
import { lobbyCopy, type PaidLobbyState } from "./Video/lobbyCopy";
// Owns the room shell's layout stylesheet. Chat.tsx used to import this, but it no
// longer uses any of these classes after its MUI restyle — the live consumers are
// this file (.session-shell), RoomPanel (.chat-sidebar) and VideoConference
// (.knock-panel), so the room root is where it belongs.
import "./css/Chat.css";

/** How long to wait for the profile name before falling back to asking for one. */
const PROFILE_NAME_TIMEOUT_MS = 6000;


/**
 * Main session page: collaborative Quill editor, video conference, and chat. The display name
 * comes from the user's profile; the name dialog only appears if that cannot be resolved.
 * Handles join/leave room lifecycle and admin vs participant behavior.
 */
function SessionPage() {
  const navigate = useNavigate();
  const { room } = useParams();
  const queryParams = new URLSearchParams(window.location.search);
  const role = queryParams.get("role");
  // In the room the knock panel already shows who waits, so the result is unused; the ping
  // keeps the lawyer online for their own client cards.
  useLawyerPresenceHeartbeat(role === "admin");
  const onGuestLinkClosed = useCallback(() => navigate("/join", { replace: true, state: { closed: true } }), [navigate]);
  // A reloaded guest has no token until the resume inside this hook finishes; the checks below
  // wait for it, or they would 401 and send the guest to a login prompt.
  const guestReady = useGuestRenew(room, onGuestLinkClosed);
  const authContext = useTokenState((state) => state.authContext);
  const npub = useTokenState((state) => state.npub);
  const setAuthContext = useTokenState((state) => state.setAuthContext);
  const initialUsername = role === "admin" ? "Admin" : readStoredUserName(room);

  // The name dialog is a fallback, not a step. It opens only once the profile lookup has run
  // and come back with nothing — opening it at mount is what made every client retype a name
  // their profile already had.
  // The room is a nested ThemeProvider over `roomTheme` (always dark, independent of the
  // app-wide toggle), which is a module constant — so without re-applying branding here the
  // room is the one surface a Host cannot brand.
  const branding = useBrandingState((s) => s.branding);
  const brandedRoomTheme = useMemo(() => applyBranding(roomTheme, branding), [branding]);
  const roomProductName = useProductName().toUpperCase();

  const [showModal, setShowModal] = useState(false);
  const [username, setUsername] = useState(initialUsername);
  // Room panel (Chat / People / Docs). `isChatOpen` keeps its name because the
  // shell and knock-panel CSS still key off session-shell--chat-open.
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<RoomPanelTab>("chat");
  const [chatUnread, setChatUnread] = useState(0);
  const [roster, setRoster] = useState<RoomRosterState | null>(null);
  /** Remote hands plus your own, so the stage indicator matches the People tab's count. */
  const raisedHandCount = (roster?.raisedHands?.size ?? 0) + (roster?.handRaised ? 1 : 0);
  // Presented session document. Local to this participant for now: the presence
  // socket carries no document signal yet, so "Present" swaps this viewer's stage
  // rather than the room's. Flagged in the progress log, not silently implied.
  const [presentedDoc, setPresentedDoc] = useState<SessionDoc | null>(null);
  /** Who presented it, by peer id, for the phone's "<name> is showing" line. */
  const [presenterPeerId, setPresenterPeerId] = useState<string | null>(null);
  /** A phone viewer hid the presented document for themselves; the room still sees it. */
  const [presentHidden, setPresentHidden] = useState(false);
  useEffect(() => setPresentHidden(false), [presentedDoc?.id]);
  const isPhone = useMediaQuery("(max-width:640px)");
  /**
   * How the stage divides between the document column and the video column.
   *
   * `auto` follows what is happening: a screen share is the thing people are looking at, so
   * video dominates; a presented document is, so it does — and the participants drop to a
   * narrow rail beside it, the same move spotlight mode already makes when someone shares.
   * `split` is for the case the automatic rule cannot guess: a screen share AND a document
   * that need to be read against each other. `document` hands the stage over entirely.
   */
  const [stageLayout, setStageLayout] = useState<"auto" | "split" | "document">("auto");

  // Sender is owned by VideoConference (it holds the presence socket); this ref
  // is how the panel reaches it without opening a second connection.
  const presentSenderRef = useRef<((doc: SessionDoc | null) => void) | null>(null);
  const clearQuill = useQuillState((state) => state.clearQuill);
  // The lawyer's Docs tab sets this when a case file is opened. Local to them, so it is
  // the *trigger* for opening the shared editor, never the condition for showing it.
  const selectedQuill = useQuillState((state) => state.selectedQuill);
  /** Whether the room's shared Quill editor is on the stage. Room state, not local:
   *  opening it has to open it for everyone, so it rides the presence socket the same
   *  way a presented document does. The stage is video-only until something opens it. */
  const [sharedEditorOpen, setSharedEditorOpen] = useState(false);
  const sharedEditorSenderRef = useRef<((open: boolean) => void) | null>(null);

  /** Open or close the shared editor for the whole room. */
  const setSharedEditor = (open: boolean) => {
    setSharedEditorOpen(open);
    sharedEditorSenderRef.current?.(open);
    if (!open) clearQuill();
  };

  /** Present locally and tell the room, so "Present" means the same thing for everyone. */
  const presentDocument = (doc: SessionDoc | null) => {
    setPresentedDoc(doc);
    setPresenterPeerId(roster?.localPeerId ?? null);
    presentSenderRef.current?.(doc);
  };
  // Opening a case file from the Docs tab is one of the two ways the editor reaches the
  // stage; the other is a presented document. Broadcasts so the client sees it too.
  useEffect(() => {
    if (selectedQuill) setSharedEditor(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedQuill]);

  // Screen sharing must NOT open the chat panel. The change fires on `spotlightPeerId`, which
  // any participant's share sets, so one person sharing was forcing the panel open on
  // everyone's screen — covering the very thing they had just been shown.
  const [isScreenSharing, setIsScreenSharing] = useState(false);

  // Resolved once so both columns read from the same rule rather than each re-deriving it.
  // `videoRail` is what puts participants to the side of a presented document: the column
  // stops competing for the stage and becomes a fixed strip, which stacks under the document
  // on phones because the body band is already a column there.
  /**
   * Stage split control. Rendered in whichever header owns the stage, so it appears exactly
   * when there is something to divide — and, critically, while screen sharing, which is the
   * one case the automatic rule cannot resolve on its own: a shared screen and a document
   * that have to be read against each other.
   */
  const stageLayoutControl = (onParchment: boolean) => (
    <ToggleButtonGroup
      size="small"
      exclusive
      value={stageLayout}
      onChange={(_e, next) => { if (next) setStageLayout(next); }}
      aria-label="Stage layout"
      sx={{
        // The parchment panel is beige in both themes, so the theme's own button colour is
        // near-invisible on it in dark mode. Take the panel's ink instead of the theme's.
        "& .MuiToggleButton-root": {
          textTransform: "none",
          py: 0.25,
          px: 1,
          ...(onParchment && {
            color: PARCHMENT_INK,
            borderColor: "rgba(16, 45, 55, 0.3)",
            "&:hover": { bgcolor: "rgba(16, 45, 55, 0.08)" },
            "&.Mui-selected": {
              color: PARCHMENT_INK,
              bgcolor: "rgba(16, 45, 55, 0.14)",
              "&:hover": { bgcolor: "rgba(16, 45, 55, 0.2)" },
            },
          }),
        },
      }}
    >
      <Tooltip title="Let the room decide — whatever is being shown takes the stage">
        <ToggleButton value="auto" aria-label="Automatic layout">Auto</ToggleButton>
      </Tooltip>
      <Tooltip title="Side by side — screen share and document at equal size">
        <ToggleButton value="split" aria-label="Split the stage">Split</ToggleButton>
      </Tooltip>
      <Tooltip title="Document only — participants drop to a side rail">
        <ToggleButton value="document" aria-label="Document takes the stage">Document</ToggleButton>
      </Tooltip>
    </ToggleButtonGroup>
  );

  /** Whether the document column renders at all — the JSX below gates on this same value,
   *  so the sizing rule and the render condition cannot drift apart. */
  const docOnStage = Boolean(presentedDoc || sharedEditorOpen);
  /** On a phone a presented document takes the whole stage, over the video, as Offline's call does. */
  const phoneDocShown = isPhone && Boolean(presentedDoc) && !presentHidden;
  const presenterName = presenterPeerId && presenterPeerId === roster?.localPeerId
    ? "You are"
    : `${roster?.participants.find(([id]) => id === presenterPeerId)?.[1] ?? "Someone"} is`;
  const stageSizing = resolveStageSizing({ docOnStage, stageLayout, isScreenSharing });
  const [isRecording, setIsRecording] = useState(false);
  /**
   * What leaving would cost this person, phrased for them. Held here rather than in either
   * component because the Docs panel knows the documents and the conference owns the exit
   * confirmation, and neither can see the other.
   */
  const [documentExitNote, setDocumentExitNote] = useState("");
  const handleExposureChange = useCallback(
    (exposure: RoomDocumentExposure, isOwningLawyer: boolean) =>
      setDocumentExitNote(documentExitWarning(exposure, isOwningLawyer)),
    [],
  );
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  /** Bumped whenever the recording is downloaded or discarded, so the room stops warning
   *  that leaving would lose it. */
  const [recordingResolvedTick, setRecordingResolvedTick] = useState(0);
  const [selectedCameraId, setSelectedCameraId] = useState("");
  const [selectedMicId, setSelectedMicId] = useState("");
  /** Chosen audio output. Applied to every remote element in the room — picking a
   *  headset used to change only the settings dialog's own test tone. */
  const [selectedSpeakerId, setSelectedSpeakerId] = useState("");
  const [noiseCancellation, setNoiseCancellation] = useState(true);
  const [voiceEnhancement, setVoiceEnhancement] = useState(true);
  const [showDeviceSettings, setShowDeviceSettings] = useState(false);
  const [clientLobbyState, setClientLobbyState] = useState<
    | "joining"
    | "waiting"
    | "admitted"
    | "denied"
    | "full"
    | "unreachable"
    | "unauthorized"
    | PaidLobbyState
  >("joining");
  const [roomUserCount, setRoomUserCount] = useState(0);
  /** Namespaces every Yjs document in this room to the current session. `null` until
   *  fetched; the room does not open until it resolves. */
  const [sessionEpoch, setSessionEpoch] = useState<number | null>(null);
  const [sessionEpochFailed, setSessionEpochFailed] = useState(false);
  // Bumped by the "unreachable" overlay's Retry button to force a full remount of
  // VideoConference — a clean presence/PeerJS reconnect rather than reusing whatever
  // half-dead state got it into "unreachable" in the first place.
  const [sessionRetryKey, setSessionRetryKey] = useState(0);
  const [isCheckingCapacity, setIsCheckingCapacity] = useState(role !== "admin");
  const [clientAuthStatus, setClientAuthStatus] = useState<"pending" | "authenticated" | "unauthenticated">(
    role === "admin" || authContext === "client" ? "authenticated" : "pending"
  );

  const hasJoinedCall = useRef(false);
  const hasJoinedRoom = useRef(false);
  const hasCalledJoinApi = useRef(false);
  const hasLeftRoom = useRef(false);
  const hasVerifiedAuth = useRef(false);
  const hasVerifiedAdminAuth = useRef(false);
  const hasCheckedCapacity = useRef(false);

  const { handleEndCall, handleLeaveCall } = useEndCall();
  // Deliberately NOT clearYjsContent, which main still calls here: that deletes the shared
  // CRDT for every participant on any leave (682e3bc). Consultations are already isolated by
  // session_epoch, so the wipe bought nothing and cost the document.
  const clearLocalDocState = useQuillState((state) => state.clearLocalDocState);

  /** Wall-clock ms the call started at. A stable value rather than a ticking counter, so the
   *  elapsed display re-renders only CallTimer instead of this whole tree every second. */
  const [callStartedAt, setCallStartedAt] = useState<number | null>(null);
  /** Band 3 of the shell. Held in state (not a ref) so VideoConference re-renders
   *  once the node exists and its portal can target it. */
  const [controlsBand, setControlsBand] = useState<HTMLElement | null>(null);
  const isInCall =
    !showModal &&
    !isCheckingCapacity &&
    clientAuthStatus !== "unauthenticated" &&
    // "unauthorized" belongs with denied/full rather than with unreachable: it is terminal,
    // so the control band should not keep claiming space (and the timer should not keep
    // running) behind an overlay the user can only leave.
    (role === "admin" ||
      (clientLobbyState !== "waiting" &&
        clientLobbyState !== "waiting-previous" &&
        clientLobbyState !== "private" &&
        clientLobbyState !== "denied" &&
        clientLobbyState !== "full" &&
        clientLobbyState !== "unauthorized"));

  /** The room's real start once the server has reported it, so the effect below knows not to
   *  overwrite it with a local guess. Held in a ref because the effect must read the current
   *  value without re-running when it changes. */
  const serverSessionStartRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isInCall) {
      serverSessionStartRef.current = null;
      setCallStartedAt(null);
      return;
    }
    // Falls back to a local stamp only when the server has not already told us, because this
    // effect can run *after* the socket's "session-time" arrives — `isInCall` flips on the lobby
    // settling, which for a joiner happens later than the message. Stamping unconditionally here
    // is what made every joiner's timer restart from zero while refresh looked fine.
    setCallStartedAt(serverSessionStartRef.current ?? Date.now());
  }, [isInCall]);

  /**
   * Adopts the room's real start, measured on the server.
   *
   * Arrives on join, and again for everyone already present at the moment the lawyer starts the
   * session — a client waiting in the room before that has nothing truthful to count from.
   *
   * The timer used to count from whenever *this tab* was admitted, so it reset on refresh and
   * participants disagreed. The session cap never had that problem — it is enforced from a
   * per-room clock on the server — which made the displayed number contradict the rule it was
   * supposed to be showing.
   */
  const applyServerSessionStart = useCallback((startedAt: number) => {
    serverSessionStartRef.current = startedAt;
    setCallStartedAt((prev) => (prev === startedAt ? prev : startedAt));
  }, []);

  /** Joins a room once and marks refs used by leave flows. */
  const joinSessionOnce = async (roomId: string) => {
    if (hasJoinedRoom.current) return;
    await joinRoom(roomId);
    hasJoinedRoom.current = true;
    hasJoinedCall.current = true;
    hasCalledJoinApi.current = true;
    hasLeftRoom.current = false;
  };

  /** Calls leaveRoom API only if this user joined via join_room API, then runs onSuccess. */
  const leaveRoomOnce = (roomId: string, onSuccess: () => void) => {
    if (hasLeftRoom.current) return;
    hasLeftRoom.current = true;
    if (role !== "admin") {
      clearStoredUserName(roomId);
    }
    if (hasCalledJoinApi.current) {
      leaveRoom(roomId, onSuccess);
    } else {
      onSuccess();
    }
  };

  useEffect(() => {
    if (!authContext) return;

    if (role === "admin" && authContext !== "lawyer") {
      navigate("/home", { replace: true });
      return;
    }

    if (role !== "admin" && authContext !== "client") {
      navigate("/admin/dashboard", { replace: true });
      return;
    }
  }, [authContext, role, navigate]);

  // Verify client authentication on mount — handles direct URL access and page reloads.
  useEffect(() => {
    if (role === "admin" || hasVerifiedAuth.current || !guestReady) return;
    // The `authContext === "client"` fast path below skips the verify_bearer call below
    // entirely — fine for clientAuthStatus itself, but `/db_api/join_room` and
    // `/db_api/leave_room` are deliberately unauthenticated (no-op acks), so for a client
    // this verify_bearer call is the ONLY thing in this whole page that ever exercises the
    // access token. A hard reload clears `npub` (in-memory only, see AuthStates.tsx), and
    // without this call actually firing, nothing ever 401s to trigger the silent refresh
    // that would otherwise re-derive it from the new token — leaving npub permanently null
    // for the rest of the session (room-chat's encryption badge stuck on "Unavailable", and
    // the presence "join" message broadcasting npub: null to every other participant). So
    // the fast path only applies once npub is confirmed already known.
    if (authContext === "client" && npub) {
      setClientAuthStatus("authenticated");
      return;
    }
    // Don't demote a confirmed non-client (lawyer / super_admin) to client.
    // During a route exit from /session/27 → /admin/dashboard, the URL briefly drops
    // ?role=admin, the guard above releases, and an unchecked verify_bearer call would
    // pollute authContext to "client" — bouncing the lawyer on every subsequent rejoin.
    if (authContext && authContext !== "client") {
      setClientAuthStatus("authenticated");
      return;
    }
    hasVerifiedAuth.current = true;
    api.get("/api/verify_bearer", { headers: { "X-Auth-Context": "client" } })
      .then(() => {
        setAuthContext("client");
        setClientAuthStatus("authenticated");
      })
      .catch(() => {
        setClientAuthStatus("unauthenticated");
        setIsCheckingCapacity(false);
      });
  // authContext is checked as a fast-path; hasVerifiedAuth ref prevents duplicate API calls.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authContext, role, guestReady]);

  // Verify lawyer authentication on mount — same reload gap as the client effect
  // above, for the admin/lawyer side. `role === "admin"` short-circuits every
  // other authenticated call on this page (join/leave room are unauthenticated
  // no-ops, video/Quill run over WebSocket, not Bearer auth), so after a hard
  // reload wipes the in-memory access token, nothing ever 401s to trigger the
  // silent refresh that re-derives `npub` (AuthStates.tsx) — leaving the chat
  // encryption badge stuck on "Unavailable" for the rest of the session.
  // Track whether this page is still mounted as admin across mid-flight npub updates:
  // the 401 refresh inside verify_bearer sets npub before the promise resolves, so a
  // cleanup tied to [npub] would cancel the .then() before setAuthContext("lawyer") runs.
  const isAdminRouteRef = useRef(role === "admin");
  useEffect(() => {
    isAdminRouteRef.current = role === "admin";
    return () => {
      isAdminRouteRef.current = false;
    };
  }, [role]);

  useEffect(() => {
    if (role !== "admin" || (npub && authContext) || hasVerifiedAdminAuth.current) return;
    hasVerifiedAdminAuth.current = true;
    api
      .get("/api/verify_bearer", { headers: { "X-Auth-Context": "lawyer" } })
      .then((resp) => {
        if (!isAdminRouteRef.current) return;
        const verifiedRole = resp?.data?.role ? normalizeWireRole(resp.data.role) : null;
        if (verifiedRole === "lawyer" && !useTokenState.getState().authContext) {
          setAuthContext("lawyer");
        }
      })
      .catch(() => {
        // Non-fatal: video/chat continue without npub; the badge just stays "Unavailable".
      });
  }, [role, npub, authContext, setAuthContext]);

  /**
   * Fetch the session epoch before anything opens a Yjs document.
   *
   * Deliberately its own effect rather than folded into the capacity check below: that one
   * returns early for `role === "admin"`, so a lawyer would never get an epoch and the
   * room would never open for them. Both roles need it — the epoch is what stops one
   * consultation's documents and chat appearing in the next.
   */
  useEffect(() => {
    // A reloaded guest has no token until the resume finishes; asking first gets a 401 and the
    // "Couldn't reach the session server" screen.
    if (!room || !guestReady) return;
    let cancelled = false;
    fetchRoomSession(room)
      .then(({ sessionEpoch: epoch }) => { if (!cancelled) setSessionEpoch(epoch); })
      .catch((err) => {
        console.error("[session] could not resolve session epoch", err);
        if (!cancelled) setSessionEpochFailed(true);
      });
    return () => { cancelled = true; };
  }, [room, guestReady]);

  // Pre-check room capacity for authenticated clients before showing the name dialog.
  useEffect(() => {
    if (role === "admin" || !room || clientAuthStatus !== "authenticated") return;
    if (hasCheckedCapacity.current) return;
    hasCheckedCapacity.current = true;
    fetchRoomUserCount(room).then((count) => {
      if (count >= 5) {
        setRoomUserCount(count);
        setClientLobbyState("full");
      }
    }).finally(() => {
      setIsCheckingCapacity(false);
    });
  // Fires once when clientAuthStatus reaches "authenticated"; room and role are stable.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientAuthStatus]);

  useEffect(() => {
    if (role !== "admin") return;
    setShowModal(false);
    hasVerifiedAuth.current = true; // prevent client-verify from firing during route exit when role drops to null
    hasJoinedCall.current = true;
    hasJoinedRoom.current = true;

    const loadName = async () => {
      const hex = npub ? convertToHex(npub) : null;
      if (hex) {
        const meta = await fetchMetadata(hex);
        const name = meta?.display_name || meta?.name;
        if (name?.trim()) { setUsername(name.trim()); return; }
      }
      setUsername("Admin");
    };
    loadName();
  }, [role, npub]);

  // Take the client's display name from their profile instead of asking for it. The dialog
  // only appears if this yields nothing, so a user who has set a name in Profile Settings
  // never sees it. The name is the Nostr kind-0 `display_name`/`name` that `Account.tsx`
  // publishes, which is also what every other surface renders them as.
  useEffect(() => {
    if (role === "admin" || clientAuthStatus !== "authenticated") return;
    if (readStoredUserName(room)) return; // Already resolved for this room.

    let cancelled = false;
    const askInstead = () => { if (!cancelled) setShowModal(true); };
    const adopt = (name: string) => {
      if (cancelled || !room) return;
      setUsername(name);
      writeStoredUserName(room, name);
      // Also closes the dialog. Without this a slow first pass could open it (no account info
      // yet, or a timeout) and a later successful resolve would fill the field but leave the
      // dialog up — asking the user to confirm a name we had just read for them.
      setShowModal(false);
    };

    const hexPubkey = getNamespacedAccountInfo("client")?.pubkey as string | undefined;
    if (!hexPubkey) { askInstead(); return; }

    // Relays can stall without ever rejecting, and an unresolved promise would leave the user
    // staring at a room they never joined. Falling back to the dialog is the failure mode.
    const timeout = new Promise<"timeout">((resolve) =>
      window.setTimeout(() => resolve("timeout"), PROFILE_NAME_TIMEOUT_MS),
    );
    Promise.race([fetchMetadata(hexPubkey).then((meta) => ({ meta })), timeout])
      .then((result) => {
        if (cancelled) return;
        // A timeout is not the same as an empty profile: the name may well exist and simply be
        // unreachable, so standing in for it would show the wrong thing to the lawyer. Ask.
        if (result === "timeout") { askInstead(); return; }

        const name = result.meta?.display_name || result.meta?.name;
        if (name?.trim()) { adopt(name.trim()); return; }

        // Profile read fine and carries no name — a key-only account. Stand in rather than
        // interrupting, since there is nothing for them to remember and nothing to wait for.
        const placeholder = placeholderNameFor(npub || hexPubkey);
        if (placeholder) adopt(placeholder);
        else askInstead();
      })
      .catch(askInstead);

    return () => { cancelled = true; };
  // Runs once when auth is confirmed; room and role are stable for the session lifetime.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientAuthStatus]);

  useEffect(() => {
    if (role === "admin") return;
    const storedName = readStoredUserName(room);
    setUsername(storedName);
    setShowModal(!storedName);
    hasJoinedCall.current = false;
    hasJoinedRoom.current = false;
    hasCalledJoinApi.current = false;
    hasLeftRoom.current = false;
  }, [room, role]);

  // Recovery hydration — runs once on mount when arriving from a MediaRecovery Tier 5 reload.
  // Restores device selections + audio prefs so the user lands back in the conference seamlessly.
  // The normal joinSessionOnce flow still fires after this; leaveRoomBeacon already fired on unload,
  // so DB counts stay balanced.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("recovering") !== "1") return;

    url.searchParams.delete("recovering");
    window.history.replaceState(null, "", url.toString());

    const snap = consumeSnapshot();
    if (!snap || snap.room !== room) return;

    setUsername(snap.displayName);
    setSelectedCameraId(snap.deviceSelections.cameraId);
    setSelectedMicId(snap.deviceSelections.micId);
    setNoiseCancellation(snap.preferences.noiseCancel);
    setVoiceEnhancement(snap.preferences.voiceEnhance);
    setShowModal(false);
    if (snap.role !== "admin") writeStoredUserName(snap.room, snap.displayName);

    showAlert("Audio reconnected", "success");
    // Runs exactly once at mount; subsequent state changes shouldn't re-trigger it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (role === "admin" || clientAuthStatus !== "authenticated" || showModal || !room || !username.trim() || hasJoinedRoom.current || isCheckingCapacity || clientLobbyState === "full") {
      return;
    }

    const autoJoin = async () => {
      try {
        await joinSessionOnce(room);
      } catch (err) {
        console.error("Failed to auto-join room:", err);
      }
    };

    autoJoin();
  }, [room, role, showModal, username, isCheckingCapacity, clientLobbyState, clientAuthStatus]);

  /** Enters the session: hides dialog, joins room via API if not already joined. */
  const EnterSession = async () => {
    const trimmedName = username.trim();
    if (!trimmedName || !room) return;

    setUsername(trimmedName);
    setShowModal(false);

    try {
      await joinSessionOnce(room);
      writeStoredUserName(room, trimmedName);
    } catch (err) {
      console.error("Failed to join room:", err);
    }
  };

  useEffect(() => {
    const handleLeave = () => {
      if (hasJoinedCall.current && hasCalledJoinApi.current && room && !hasLeftRoom.current) {
        hasLeftRoom.current = true;
        leaveRoomBeacon(room);
      }
    };

    window.addEventListener("beforeunload", handleLeave);
    window.addEventListener("pagehide", handleLeave);

    const handlePopState = () => { handleLeave(); };
    window.addEventListener("popstate", handlePopState);

    return () => {
      handleLeave();
      window.removeEventListener("beforeunload", handleLeave);
      window.removeEventListener("pagehide", handleLeave);
      window.removeEventListener("popstate", handlePopState);
    };
  }, [room]);

  // Fail closed. Falling back to a bare room-id doc name would silently reinstate the
  // cross-session leak the epoch exists to close, so the room refuses to open instead.
  if (sessionEpochFailed || sessionEpoch === null) {
    return (
      <ThemeProvider theme={brandedRoomTheme}>
        <CssBaseline />
        <Box sx={{
          minHeight: "100vh", bgcolor: "background.default",
          display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
          gap: 3, p: 4,
        }}>
          {sessionEpochFailed ? (
            <>
              <Typography variant="h5" sx={{ color: "error.main", fontWeight: 700 }}>
                Couldn't start this session
              </Typography>
              <Typography variant="body1" sx={{ color: "text.secondary", textAlign: "center" }}>
                The session could not be prepared securely, so the room was not opened.
                Check your connection and try again.
              </Typography>
              <Box sx={{ display: "flex", gap: 1.5 }}>
                <Button variant="contained" onClick={() => window.location.reload()}>Retry</Button>
                <Button
                  variant="outlined" color="inherit"
                  sx={{ color: "grey.400", borderColor: "grey.600" }}
                  onClick={() => navigate(role === "admin" ? "/admin/dashboard" : "/home", { replace: true })}
                >
                  Go Back
                </Button>
              </Box>
            </>
          ) : (
            <>
              <LinearProgress sx={{ width: "50%", borderRadius: 1, mb: 1 }} />
              <Typography variant="h5" sx={{ color: "text.primary", fontWeight: 700 }}>
                Preparing session…
              </Typography>
            </>
          )}
        </Box>
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider theme={brandedRoomTheme}>
    <CssBaseline />
    <>
      {/* Loading spinner — shown while verifying auth or checking room capacity */}
      {role !== "admin" && (clientAuthStatus === "pending" || isCheckingCapacity) && (
        <Box sx={{
          position: "fixed", inset: 0, zIndex: 2000,
          display: "flex", alignItems: "center", justifyContent: "center",
          bgcolor: "background.default",
        }}>
          <LinearProgress sx={{ width: "40%", borderRadius: 1 }} />
        </Box>
      )}

      {/* Auth gate — shown to unauthenticated clients attempting to join a private session */}
      {role !== "admin" && clientAuthStatus === "unauthenticated" && (
        <Dialog open={true} maxWidth="xs" fullWidth>
          <DialogTitle sx={{ pb: 1 }}>
            <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
              <LockOutlinedIcon color="primary" fontSize="small" />
              <Typography variant="h5" sx={{ fontWeight: 600 }}>
                Login Required
              </Typography>
              <Chip label={`Room ${room}`} size="small" color="primary" />
            </Box>
          </DialogTitle>
          <DialogContent>
            <Typography variant="body2" color="text.secondary">
              This is a <strong>private legal discussion</strong>. Only registered MoreInLaw
              clients may join this session. Please log in or create a client account to continue.
            </Typography>
          </DialogContent>
          <DialogActions sx={{ flexDirection: "column", gap: 1, p: 2, pt: 0 }}>
            <Button
              variant="contained"
              size="large"
              fullWidth
              onClick={() => navigate(`/login?role=client&redirect=/session/${room}`)}
            >
              Log In as Client
            </Button>
            <Button
              variant="outlined"
              size="large"
              fullWidth
              onClick={() => navigate(`/signup?role=client&redirect=/session/${room}`)}
            >
              Create a Client Account
            </Button>
            <Typography variant="caption" color="text.disabled" sx={{ textAlign: "center", pt: 0.5 }}>
              Session participants join as clients. Lawyers access sessions via their dashboard.
            </Typography>
          </DialogActions>
        </Dialog>
      )}

      {/* Pre-join dialog — authenticated clients only, suppressed when room is full or still checking */}
      {role !== "admin" && clientAuthStatus === "authenticated" && !isCheckingCapacity && clientLobbyState !== "full" && (
        <Dialog open={showModal} maxWidth="xs" fullWidth onClose={(_, reason) => { if (reason !== "escapeKeyDown") return; }}>
          <DialogTitle sx={{ pb: 1 }}>
            <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
              <Typography variant="h5" sx={{ fontWeight: 600 }}>
                Join Session
              </Typography>
              <Chip label={`Room ${room}`} size="small" color="primary" />
            </Box>
          </DialogTitle>
          <DialogContent>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              We couldn&apos;t read a name from your profile. Enter one for this consultation —
              it will be visible to all participants. Set a name in Profile Settings to skip
              this next time.
            </Typography>
            <TextField
              fullWidth
              autoFocus
              placeholder="Your name"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && EnterSession()}
            />
            <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, mt: 1 }}>
              <CheckCircleOutlinedIcon color="success" sx={{ fontSize: 16 }} />
              <Typography variant="caption" color="success.main">
                Logged in as a registered client
              </Typography>
            </Box>
            <Button
              variant="text"
              size="small"
              startIcon={<SettingsIcon />}
              onClick={() => setShowDeviceSettings(true)}
              sx={{ mt: 1, px: 0 }}
            >
              Test camera &amp; microphone
            </Button>
          </DialogContent>
          <DialogActions sx={{ p: 2, pt: 0 }}>
            <Button
              variant="contained"
              size="large"
              fullWidth
              disabled={!username.trim()}
              onClick={EnterSession}
            >
              Join Session
            </Button>
          </DialogActions>
        </Dialog>
      )}

      {/* Device settings — accessible from pre-join dialog */}
      <DeviceSettingsDialog
        open={showDeviceSettings}
        initialCameraId={selectedCameraId}
        initialMicId={selectedMicId}
        initialNoiseCancel={noiseCancellation}
        initialVoiceEnhance={voiceEnhancement}
        initialSpeakerId={selectedSpeakerId}
        onClose={({ cameraId, micId, speakerId, noiseCancel, voiceEnhance }) => {
          setSelectedCameraId(cameraId);
          setSelectedMicId(micId);
          setSelectedSpeakerId(speakerId);
          setNoiseCancellation(noiseCancel);
          setVoiceEnhancement(voiceEnhance);
          setShowDeviceSettings(false);
        }}
      />

      {!showModal && !isCheckingCapacity && clientAuthStatus !== "unauthenticated" && (
        <Box
          className={`session-shell ${isChatOpen ? "session-shell--chat-open" : ""}`}
          // Fixed 3-band room shell (header / body / controls) — the room never
          // scrolls as a page; overflow is owned by the body band below.
          sx={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column", overflow: "hidden", bgcolor: "background.default" }}
        >
          <RoomPanel
            open={isChatOpen}
            activeTab={panelTab}
            onTabChange={setPanelTab}
            onClose={() => setIsChatOpen(false)}
            onOpen={() => setIsChatOpen(true)}
            unreadCount={chatUnread}
            chatContent={
              <ChatSidebar
                userName={username}
                isActive={isChatOpen && panelTab === "chat"}
                onUnreadChange={setChatUnread}
                role={role}
                sessionEpoch={sessionEpoch}
              />
            }
            docsContent={role === "admin" ? <AdminSidebar /> : undefined}
            sessionDocs={
              <SessionDocuments
                userName={username}
                sessionEpoch={sessionEpoch}
                presentedId={presentedDoc?.id ?? null}
                onPresentChange={presentDocument}
                // Lawyer authors the session record; the client can download and
                // present what exists but not create or edit it. UI-level only —
                // see the prop's own note on why this isn't enforcement.
                canAuthor={role === "admin"}
                recordedBlob={recordedBlob}
                onRecordingSaved={() => {
                  setRecordingResolvedTick((t) => t + 1);
                  showAlert("Recording downloaded", "success");
                }}
                onRecordingDiscarded={() => {
                  setRecordedBlob(null);
                  setRecordingResolvedTick((t) => t + 1);
                  showAlert("Recording discarded", "info");
                }}
                onExposureChange={handleExposureChange}
              />
            }
            roster={{
              participants: roster?.participants ?? [],
              localPeerId: roster?.localPeerId ?? "",
              // No activeSpeakers here on purpose: it transitions several times a second, and
              // threading it through this state re-rendered this page and the Quill editor every
              // time. ParticipantRoster's rows subscribe to the speaking store per peer instead.
              pinnedPeerId: roster?.pinnedPeerId ?? null,
              raisedHands: roster?.raisedHands ?? new Set<string>(),
              handRaised: roster?.handRaised ?? false,
              role,
              onTogglePin: (peerId) => roster?.togglePin(peerId),
            }}
          />

          {/* ── Band 1: header (52px) ─────────────────────────────── */}
          <Box
            sx={{
              height: 52,
              flexShrink: 0,
              // Phones carry the time and status as chips over the video instead (VideoConference).
              display: isPhone ? "none" : "flex",
              alignItems: "center",
              gap: 1.5,
              px: { xs: 2, sm: 3 },
              bgcolor: "background.paper",
              borderBottom: "1px solid",
              borderColor: "divider",
            }}
          >
            <BrandGlyph size={20} color="text.secondary" />
            <Typography
              sx={{ fontFamily: '"Cormorant Garamond", serif', fontWeight: 500, fontSize: "0.85rem", letterSpacing: "0.1em", flexShrink: 0, display: { xs: "none", sm: "block" } }}
            >
              {roomProductName}
            </Typography>
            <Chip label={`Room ${room}`} size="small" />
            {isInCall && <CallTimer startedAt={callStartedAt} variant="chip" />}
            {/* A raised hand was only visible inside the People tab, so nobody saw it unless
                they happened to have that panel open — which defeats the point of raising it.
                This puts it on the stage itself, where the room is already looking. */}
            {raisedHandCount > 0 && (
              <Chip
                icon={<PanToolOutlinedIcon sx={{ fontSize: 15 }} />}
                label={raisedHandCount === 1 ? "1 hand raised" : `${raisedHandCount} hands raised`}
                size="small"
                color="warning"
                onClick={() => { setPanelTab("people"); setIsChatOpen(true); }}
                sx={{ flexShrink: 0, cursor: "pointer" }}
              />
            )}

            <Box sx={{ ml: "auto", display: "flex", alignItems: "center", gap: 2 }}>
              <Box sx={{ display: { xs: "none", sm: "flex" }, alignItems: "center", gap: 0.75 }}>
                <Box sx={{ width: 6, height: 6, borderRadius: "50%", bgcolor: "success.main", flexShrink: 0 }} />
                <Typography variant="caption" color="text.secondary" sx={{ whiteSpace: "nowrap" }}>
                  Privileged &amp; confidential
                </Typography>
              </Box>
              <Typography variant="caption" color="text.secondary">
                You: {username}
              </Typography>
            </Box>
          </Box>

          {/* ── Band 2: body — stage + right panel ────────────────── */}
          <Box
            sx={{
              flex: 1,
              minHeight: 0,
              // Vertical scroll only. Opening or closing the side panel narrows the stage a moment
              // before the tile fit catches up, and the overshoot showed up as a native
              // horizontal scrollbar along the bottom of this band. Nothing here is meant to scroll
              // sideways: the columns shrink (minWidth) and the tiles are fitted to the width.
              overflowY: "auto",
              overflowX: "hidden",
              display: "flex",
              flexDirection: { xs: "column", lg: "row" },
              gap: isPhone ? 0 : 2,
              p: isPhone ? 0 : { xs: 2, sm: 3 },
              position: "relative",
            }}
          >
            {/* Document column — only on stage when there is a document to show: one
                presented, or the shared editor opened from the Docs tab. The room is a
                video call first; an always-present empty editor took half the stage and
                overflowed the body band.

                Gated on `sharedEditorOpen`, which is broadcast, NOT on `selectedQuill`,
                which is the lawyer's own Zustand state and reaches nobody else — gating
                on that directly is what previously hid the co-edited editor from every
                client. */}
            {isPhone && presentedDoc && presentHidden && (
              <Chip
                label={`Show ${presentedDoc.title}`}
                onClick={() => setPresentHidden(false)}
                sx={{ position: "absolute", top: 48, left: 12, zIndex: 13, maxWidth: "calc(100% - 24px)", bgcolor: "rgba(0,0,0,0.6)", color: "#fff" }}
              />
            )}
            {docOnStage && !(isPhone && presentedDoc && presentHidden) && (
            <Box sx={{
              flexGrow: stageSizing.doc, flexShrink: 1, flexBasis: 0, minWidth: 0, display: "flex", flexDirection: "column", minHeight: 0, transition: "flex-grow 0.35s ease",
              // Stops at the docked call bar, which stays above it (zIndex 20 in PhoneCallBar).
              ...(phoneDocShown && { position: "absolute", top: 0, left: 0, right: 0, bottom: PHONE_BAR_DOCKED_H, zIndex: 10 }),
            }}>
              {presentedDoc ? (
                // Fills the stage rather than claiming a fixed slice of the viewport. The
                // body band is already 100vh minus the 52px header and 82px control bar, so a
                // 75vh document plus padding overflowed it on shorter screens and put a
                // scrollbar on the band — the same bug `fillHeight` fixed for the editor.
                <Box sx={{ bgcolor: PARCHMENT, color: PARCHMENT_INK, borderRadius: isPhone ? 0 : 2, p: isPhone ? 2 : 4, flex: 1, minHeight: 0, overflowY: "auto" }}>
                  {isPhone ? (
                  <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                    <Typography variant="caption" sx={{ flex: 1, opacity: 0.8 }}>{presenterName} showing</Typography>
                    <Button size="small" onClick={() => presentDocument(null)} sx={{ color: PARCHMENT_INK, textTransform: "none" }}>
                      Stop presenting
                    </Button>
                    <Button size="small" onClick={() => setPresentHidden(true)} sx={{ color: PARCHMENT_INK, textTransform: "none" }}>
                      Hide
                    </Button>
                  </Box>
                  ) : (
                  <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1 }}>
                    <Typography variant="caption" sx={{ flex: 1, letterSpacing: "0.18em", opacity: 0.7 }}>
                      MOREINLAW · PRIVILEGED &amp; CONFIDENTIAL
                    </Typography>
                    {stageLayoutControl(true)}
                    <Button size="small" onClick={() => presentDocument(null)} sx={{ color: PARCHMENT_INK, textTransform: "none" }}>
                      Stop presenting
                    </Button>
                  </Box>
                  )}
                  <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontSize: isPhone ? "1.4rem" : "2rem", mt: 1 }}>
                    {presentedDoc.title}
                  </Typography>
                  <Typography variant="caption" sx={{ opacity: 0.7 }}>{presentedDoc.author}</Typography>
                  {presentedDoc.kind === "file" ? (
                    // Stored bytes: fetched by each viewer rather than carried in the
                    // broadcast, which cannot hold them.
                    <Box sx={{ flex: 1, minHeight: 0, mt: 2 }}>
                      <PresentedFile
                        room={room ?? ""}
                        documentId={presentedDoc.id}
                        title={presentedDoc.title}
                        mimeType={presentedDoc.mimeType}
                      />
                    </Box>
                  ) : (
                    // Live on the same Yjs document the Docs panel edits, rather than the
                    // snapshot taken when Present was pressed — so the lawyer can correct it
                    // while talking through it and the room sees the correction. Mounted here
                    // and nowhere else: stopping the presentation unmounts this whole branch,
                    // taking the editor and its socket with it.
                    <PresentedDocument
                      docName={bodyDocName(room ?? "", sessionEpoch, presentedDoc)}
                      editable={role === "admin"}
                    />
                  )}
                </Box>
              ) : (
                <>
                  <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 1 }}>
                    <Typography variant="caption" sx={{ flex: 1, color: "text.secondary", letterSpacing: "0.12em" }}>
                      SHARED DOCUMENT
                    </Typography>
                    {stageLayoutControl(false)}
                    <Button
                      size="small"
                      onClick={() => setSharedEditor(false)}
                      sx={{ textTransform: "none" }}
                    >
                      Close for everyone
                    </Button>
                  </Box>
                  <QuillEditor sessionEpoch={sessionEpoch} fillHeight />
                </>
              )}
            </Box>
            )}

            {/* Video column — shares the stage with the editor column. */}
            {/* Takes the whole stage when no document is open — which is the default. */}
            <Box sx={{
              flexGrow: stageSizing.video,
              flexShrink: 1,
              flexBasis: 0,
              // As a rail it stops claiming a third of the stage: a fixed strip on lg, and
              // full width below that, where the band stacks and "beside" does not exist.
              minWidth: stageSizing.videoRail ? { xs: 0, lg: 240 } : { xs: 0, lg: 320 },
              maxWidth: stageSizing.videoRail ? { xs: "100%", lg: 300 } : "none",
              minHeight: 0,
              transition: "flex-grow 0.35s ease, max-width 0.35s ease",
            }}>
              <VideoConference
                key={sessionRetryKey}
                displayName={username}
                sessionEpoch={sessionEpoch}
                cameraDeviceId={selectedCameraId}
                micDeviceId={selectedMicId}
                speakerDeviceId={selectedSpeakerId}
                noiseCancellation={noiseCancellation}
                voiceEnhancement={voiceEnhancement}
                // Keeps this component the single owner of the audio prefs when they
                // are changed from the in-call settings dialog.
                onAudioPrefsChange={({ noiseCancellation: nc, voiceEnhancement: ve }) => {
                  setNoiseCancellation(nc);
                  setVoiceEnhancement(ve);
                }}
                onSpeakerDeviceChange={setSelectedSpeakerId}
                onDevicesChange={({ cameraId, micId }) => {
                  if (cameraId) setSelectedCameraId(cameraId);
                  if (micId) setSelectedMicId(micId);
                }}
                role={role}
                isRecording={isRecording}
                onRecordingChange={(recording) => {
                  setIsRecording(recording);
                  showAlert(recording ? "Recording started" : "Recording stopped");
                }}
                // The control bar raises the intent; the Docs panel owns the choice of which
                // document, so this opens it rather than duplicating a picker in the toolbar.
                onPresentDocumentRequest={() => {
                  setPanelTab("docs");
                  setIsChatOpen(true);
                }}
                onRecordingReady={(blob) => setRecordedBlob(blob)}
                recordingResolvedTick={recordingResolvedTick}
                documentExitNote={documentExitNote}
                onLobbyStateChange={role !== "admin" ? (state) => {
                  setClientLobbyState(state);
                  if (state === "full") setRoomUserCount(5);
                } : undefined}
                onEndCall={() =>
                  handleEndCall(room, role, navigate, clearLocalDocState, leaveRoomOnce)
                }
                onLeaveCall={() =>
                  handleLeaveCall(room, role, navigate, clearLocalDocState, leaveRoomOnce)
                }
                onScreenShareChange={setIsScreenSharing}
                onRosterChange={setRoster}
                presentSenderRef={presentSenderRef}
                sharedEditorSenderRef={sharedEditorSenderRef}
                onSharedEditorChange={setSharedEditorOpen}
                onSessionStartedAt={applyServerSessionStart}
                onRemoteDocPresented={(doc, from) => { setPresentedDoc(doc); setPresenterPeerId(from ?? null); }}
                panelUnreadCount={chatUnread}
                onOpenPanel={(tab) => { setPanelTab(tab); setIsChatOpen(true); }}
                controlsContainer={controlsBand}
                callStartedAt={callStartedAt}
                panelOpen={isChatOpen}
                stageCovered={phoneDocShown}
              />
            </Box>
          </Box>

          {/* ── Band 3: control bar (82px) ────────────────────────── */}
          {/* Gated on isInCall, not just the shell's own condition: the shell also
              renders during waiting/denied/full, and without this the band would
              mount (and claim 82px) behind the lobby overlay. When it is absent
              VideoConference falls back to rendering its bar inline, as before. */}
          {/* Phones have no band: VideoConference floats PhoneCallBar over the video instead. */}
          {isInCall && !isPhone && (
            <Box
              ref={setControlsBand}
              sx={{
                height: "var(--session-controls-h)",
                flexShrink: 0,
                display: "flex",
                alignItems: "center",
                bgcolor: "background.paper",
                borderTop: "1px solid",
                borderColor: "divider",
              }}
            />
          )}
        </Box>
      )}

      {/* ── Full-screen lobby: connecting, waiting, denied, full, or unreachable ──
           Gated on the same pre-conditions as the session-shell block below, so this can
           only appear once VideoConference has actually had a chance to mount and attempt
           a knock. clientLobbyState defaults to "joining" before VideoConference ever
           mounts — without this gate, the overlay would paint over (and permanently hide)
           the "Join Session" dialog on first render, so the user could never dismiss it
           and VideoConference would never mount at all. ── */}
      {role !== "admin" && !showModal && !isCheckingCapacity && clientAuthStatus !== "unauthenticated" && clientLobbyState !== "admitted" && (
        <Box sx={{
          position: "fixed", inset: 0, zIndex: 2000,
          bgcolor: "background.default",
          display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
          gap: 3, p: 4,
        }}>
          {clientLobbyState === "joining" ? (
            <>
              <LinearProgress sx={{ width: "50%", borderRadius: 1, mb: 1 }} />
              <Typography variant="h5" sx={{ color: "common.white", fontWeight: 700 }}>
                Connecting to session…
              </Typography>
              <Chip label={`Room ${room}`} size="small" sx={{ color: "grey.400", borderColor: "grey.600" }} variant="outlined" />
            </>
          ) : clientLobbyState === "waiting" ? (
            <>
              <LinearProgress sx={{ width: "50%", borderRadius: 1, mb: 1 }} />
              <Box sx={{ textAlign: "center" }}>
                <Typography variant="h5" sx={{ color: "text.primary", fontWeight: 700, mb: 1 }}>
                  Waiting for admission
                </Typography>
                <Typography variant="body1" sx={{ color: "text.secondary" }}>
                  The lawyer will let you in shortly.
                </Typography>
              </Box>
              <Chip label={`Room ${room}`} size="small" sx={{ color: "text.secondary", borderColor: "text.disabled" }} variant="outlined" />
            </>
          ) : clientLobbyState === "waiting-previous" ? (
            <>
              <LinearProgress sx={{ width: "50%", borderRadius: 1, mb: 1 }} />
              <Box sx={{ textAlign: "center" }}>
                <Typography variant="h5" sx={{ color: "text.primary", fontWeight: 700, mb: 1 }}>
                  {lobbyCopy("waiting-previous").title}
                </Typography>
                <Typography variant="body1" sx={{ color: "text.secondary" }}>
                  {lobbyCopy("waiting-previous").body}
                </Typography>
              </Box>
              <Chip label={`Room ${room}`} size="small" sx={{ color: "text.secondary", borderColor: "text.disabled" }} variant="outlined" />
            </>
          ) : clientLobbyState === "private" ? (
            <>
              <Typography variant="h5" sx={{ color: "warning.main", fontWeight: 700, textAlign: "center" }}>
                {lobbyCopy("private").title}
              </Typography>
              <Typography variant="body1" sx={{ color: "text.secondary", textAlign: "center" }}>
                {lobbyCopy("private").body}
              </Typography>
              <Button
                variant="outlined"
                size="large"
                onClick={() => navigate("/home", { replace: true })}
              >
                Leave
              </Button>
            </>
          ) : clientLobbyState === "full" ? (
            <>
              <Typography variant="h5" sx={{ color: "warning.main", fontWeight: 700 }}>
                Session is full
              </Typography>
              <Box sx={{ display: "flex", gap: 1, alignItems: "center" }}>
                <Chip label={`Room ${room}`} size="small" variant="outlined" sx={{ color: "text.secondary", borderColor: "text.disabled" }} />
                <Chip label={`${roomUserCount} / 5`} size="small" color="warning" sx={{ fontWeight: 700 }} />
              </Box>
              <Typography variant="body1" sx={{ color: "text.secondary", textAlign: "center" }}>
                This session has reached its maximum capacity.
              </Typography>
              <Button
                variant="outlined"
                color="warning"
                size="large"
                onClick={() => navigate("/home", { replace: true })}
              >
                Go Back
              </Button>
            </>
          ) : clientLobbyState === "unauthorized" ? (
            <>
              <Typography variant="h5" sx={{ color: "error.main", fontWeight: 700 }}>
                Your session has expired
              </Typography>
              <Typography variant="body1" sx={{ color: "text.secondary", textAlign: "center" }}>
                Sign in again to rejoin this conference. Retrying won't help until you do.
              </Typography>
              <Box sx={{ display: "flex", gap: 1.5 }}>
                <Button
                  variant="contained"
                  color="primary"
                  size="large"
                  onClick={() => navigate("/login", { replace: true })}
                >
                  Sign in
                </Button>
                <Button
                  variant="outlined"
                  color="inherit"
                  size="large"
                  sx={{ color: "grey.400", borderColor: "grey.600" }}
                  onClick={() => navigate("/home", { replace: true })}
                >
                  Go Back
                </Button>
              </Box>
            </>
          ) : clientLobbyState === "unreachable" ? (
            <>
              <Typography variant="h5" sx={{ color: "error.main", fontWeight: 700 }}>
                Couldn't reach the session server
              </Typography>
              <Typography variant="body1" sx={{ color: "grey.400", textAlign: "center" }}>
                Check your connection and try again. If this keeps happening, report an issue.
              </Typography>
              <Box sx={{ display: "flex", gap: 1.5 }}>
                <Button
                  variant="contained"
                  color="primary"
                  size="large"
                  onClick={() => {
                    setClientLobbyState("joining");
                    setSessionRetryKey((k) => k + 1);
                  }}
                >
                  Retry
                </Button>
                <Button
                  variant="outlined"
                  color="inherit"
                  size="large"
                  sx={{ color: "grey.400", borderColor: "grey.600" }}
                  onClick={() => navigate("/home", { replace: true })}
                >
                  Go Back
                </Button>
              </Box>
            </>
          ) : (
            <>
              <Typography variant="h5" sx={{ color: "error.main", fontWeight: 700 }}>
                Entry denied
              </Typography>
              <Typography variant="body1" sx={{ color: "text.secondary", textAlign: "center" }}>
                You were not admitted to this session.
              </Typography>
              <Button
                variant="outlined"
                color="error"
                size="large"
                onClick={() => navigate("/home", { replace: true })}
              >
                Leave
              </Button>
            </>
          )}
        </Box>
      )}
    </>
    </ThemeProvider>
  );
}

export default SessionPage;
