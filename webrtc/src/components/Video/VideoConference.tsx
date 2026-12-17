// The video call: everyone's camera tiles, the call buttons, and the lawyer's waiting list. On a phone
// the tiles fill the screen two across with your own camera in a corner. A client who paid is let in
// without waiting, and the lawyer sees "has paid and is joining now". This runs when the user joins a
// consultation. They would report "I can't see or hear the other person", "the buttons are missing" or
// "my picture is frozen".
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useParams } from "react-router-dom";
import Peer, { type MediaConnection } from "peerjs";
import { v4 as uuidv4 } from "uuid";
import {
  Box,
  Typography,
  IconButton,
  Button,
  Tooltip,
  Skeleton,
  Alert,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogContentText,
  DialogActions,
  Menu,
  MenuItem,
  ListItemIcon,
  ListItemText,
  Divider,
  useTheme,
  useMediaQuery,
} from "@mui/material";
import { alpha } from "@mui/material/styles";
import type { SxProps, Theme } from "@mui/material/styles";
import MicIcon from "@mui/icons-material/Mic";
import MicOffIcon from "@mui/icons-material/MicOff";
import VideocamIcon from "@mui/icons-material/Videocam";
import VideocamOffIcon from "@mui/icons-material/VideocamOff";
import SettingsIcon from "@mui/icons-material/Settings";
import DescriptionOutlinedIcon from "@mui/icons-material/DescriptionOutlined";
import ScreenShareIcon from "@mui/icons-material/ScreenShare";
import StopScreenShareIcon from "@mui/icons-material/StopScreenShare";
import FiberManualRecordIcon from "@mui/icons-material/FiberManualRecord";
import StopCircleIcon from "@mui/icons-material/StopCircle";
import FullscreenIcon from "@mui/icons-material/Fullscreen";
import FullscreenExitIcon from "@mui/icons-material/FullscreenExit";
import MeetingRoomIcon from "@mui/icons-material/MeetingRoom";
import GavelIcon from "@mui/icons-material/Gavel";
import PushPinIcon from "@mui/icons-material/PushPin";
import PushPinOutlinedIcon from "@mui/icons-material/PushPinOutlined";
import GridViewIcon from "@mui/icons-material/GridView";
import ViewSidebarIcon from "@mui/icons-material/ViewSidebar";
import PanToolIcon from "@mui/icons-material/PanTool";
import PanToolOutlinedIcon from "@mui/icons-material/PanToolOutlined";
import PeopleOutlinedIcon from "@mui/icons-material/PeopleOutlined";
import ChatBubbleOutlineIcon from "@mui/icons-material/ChatBubbleOutlined";
import CircularProgress from "@mui/material/CircularProgress";
import DeviceSettingsDialog from "./DeviceSettingsDialog";
import DockControl from "./DockControl";
import LeaveSplitButton from "./LeaveSplitButton";
import TileMenu from "./TileMenu";
import CallToast from "./CallToast";
import PhoneCallBar, { PHONE_BAR_DOCKED_H } from "./PhoneCallBar";
import { PHONE_CHIP_SX, phoneTiles, pickSharePip, type PipCorner } from "./phoneLayout";
import { pipDragHandlers } from "./pipDrag";
import CallTimer from "./CallTimer";
import { releasePeerVolume, setPeerVolume } from "./remoteVolume";
import VolumeDownIcon from "@mui/icons-material/VolumeDown";
import CameraOffAvatar from "./CameraOffAvatar";
import AudioDspStatusIndicator from "./AudioDspStatusIndicator";
import RecoveryFallback from "./RecoveryFallback";
import { mergeKnock, type KnockRequest } from "./knockRequests";
import KnockPanel from "./KnockPanel";
import SessionEndingWarning from "./SessionEndingWarning";
import PresenceLinkBanner from "./PresenceLinkBanner";
import { stateAfterDrop, type PresenceLinkState } from "./presenceLink";
import { computeVideoEncodingProfile, computeScreenShareEncodingProfile, encodingParamsKey } from "../Utils/videoEncodingProfile";
import {
  useSpeakingState,
  useIsSpeaking,
  useFirstSpeaking,
  LOCAL_SPEAKER_ID,
} from "../States/SpeakingStates";
import {
  sampleFromReport,
  summarize,
  worstQuality,
  videoStatsEnabled,
  type PeerSample,
  type MeshSample,
  type StatsBaseline,
} from "../Utils/videoStats";
import {
  classifyCallHealth,
  DISCONNECT_GRACE_MS,
  weOwnTheOffer,
  type CallDirection,
  type CallHealth,
  type CallMeta,
} from "../Utils/peerLinkHealth";
import { useCallTypes } from "../States/GlobalTypes";
import type { PeerConnections } from "../States/GlobalStates";
import { useTokenState } from "../States/AuthStates";
import { PEER_CONFIG, PRESENCE_WS_URL, ROOM_CHAT_TRANSPORT } from "../../config/api";
import { describeIceServers, getIceConfig, isTurnProvisioned, primeIceServers } from "../Utils/iceServers";
import api, { tokenForReconnect } from "../Utils/apiClient";
import {
  startDiagSession,
  endDiagSession,
  setOwnPeerId as setDiagOwnPeerId,
  recordDiag,
  recordDial,
  recordIceCandidate,
  recordCandidateFields,
  recordIceState,
  recordSelectedPair,
  beginConnectionGeneration,
  recordPeerError,
  forgetPeer as forgetDiagPeer,
  formatPeerSummaries,
  exportDiagnostics,
  downloadDiagnosticsFile,
  getPeerSummaries,
  classifyVerdict,
  linkDiagnosis,
  type FailureVerdict,
  STUCK_PEER_USER_COPY,
  stuckPeerRoomToastText,
  recordTurnProvisioning,
  isTurnKnownProvisioned,
} from "./sessionDiagnostics";
import { sampleAudioFromReport, type AudioBaseline } from "../Utils/audioStats";
import { startDspCutMonitor } from "../Utils/dspCutMonitor";
import { createAudioEventTracker, type AudioEventKind, type AudioEventData } from "./audioEventTracker";
import { createAudioHealthReporter, type AudioHealthReporter } from "./audioHealthReporter";
import { createConnectionReporter, type ConnSnapshot, type LinkReport } from "./connectionReporter";
import { chatSnapshotFrom, createChatReporter } from "./chatReporter";
import { convertToHex } from "../Utils/NostrUtilsGlobal";
import { mediaFlowFromReport, videoPlaybackOf, type FlowBaseline, type MediaFlow } from "../Utils/mediaFlow";
import VideoDiagPanel from "./VideoDiagPanel";
import { useDiagPanelToggle } from "./videoDiagVisibility";
import { createSignalPacer, type SignalPacer } from "../Utils/signalPacer";
import { stopAllLocalMediaTracks } from "../Utils/MediaTrackUtils";
import { logSessionEvent } from "../Utils/sessionEvents";
import { patchRecordingDuration } from "../Utils/recordingDuration";
import { setAlertAnchor, showAlert, showConfirm } from "../Utils/AlertContext";
import { applyRnnoiseToStream } from "../Utils/NoiseSuppression";
import { applyVoiceEnhancementToStream } from "../Utils/VoiceEnhancement";
import { buildAudioConstraint } from "../Utils/buildAudioConstraint";
import { changedDevices, followsSystemDefault, openCamera, openMicrophone, realMicId } from "./switchDevices";
import {
  buildVideoConstraint,
  buildScreenShareConstraint,
  describeCaptureSettings,
  SCREEN_CAPTURE_WIDTH,
  SCREEN_CAPTURE_HEIGHT,
  SCREEN_CAPTURE_FRAME_RATE,
  CAPTURE_WIDTH,
  CAPTURE_HEIGHT,
  CAPTURE_FRAME_RATE,
} from "../Utils/buildVideoConstraint";
import { DspStatus, dspLog, logPipelineSummary } from "../Utils/AudioDspTypes";
import { formatSignalCheck, measurePeak } from "../Utils/dspSignalCheck";
import {
  dropNativeNoiseSuppression,
  enableNativeNoiseSuppressionFallback,
  readsNativeNoiseSuppression,
} from "../Utils/AudioDspFallback";
import { trySetSinkId } from "../Utils/audioOutput";
import { acquireWithRecovery, MediaUnrecoverableError } from "../Utils/MediaRecovery";
import type { RecoverySnapshot } from "../Utils/SessionRecovery";
import { readStoredDevicePreference } from "../Utils/SessionDevicePreference";
// Tile geometry lives in its own module so it can be asserted directly — it is pure
// arithmetic whose mistakes look like a slightly odd layout rather than an error.
import { STAGE_GUTTER_PX, TILE_GAP_PX, fitTileGrid } from "./tileGeometry";
import { paidClientAlert, sessionEndedText } from "./lobbyCopy";

interface VideoChatProps {
  displayName: string;
  /** Session epoch, for the `<roomId>-<epoch>-<uuid>` peer id the signaling server
   *  authorizes against. SessionPage refuses to render the room until it resolves, so
   *  this is always a real number here. */
  sessionEpoch: number;
  /** "End Session for all" (lawyer only) — ends the session for every
   * participant and, for the lawyer, clears their persisted room chat. */
  onEndCall: () => void;
  /** "Leave Call" — disconnects just this participant. Same teardown as
   * onEndCall, but for the lawyer it leaves persisted room chat intact so
   * it's there on rejoin. Falls back to onEndCall if not provided. */
  onLeaveCall?: () => void;
  cameraDeviceId?: string;
  micDeviceId?: string;
  /** Chosen output device. Applied with setSinkId to every element that plays peer audio —
   *  without this the picker moved only the test tone and the conference stayed on the
   *  laptop speakers (A11). */
  speakerDeviceId?: string;
  /** Warning copy shown on exit when documents are on the stage. */
  documentExitNote?: string;
  /** Raised when someone picks "Present a document" from the share control. The control bar
   *  cannot present on its own — the document list lives in the side panel — so this opens
   *  that panel rather than duplicating a picker in the toolbar. */
  onPresentDocumentRequest?: () => void;
  noiseCancellation?: boolean;
  voiceEnhancement?: boolean;
  /** Reports a mid-call change to the audio prefs back to the owner (SessionPage),
   * which holds this state — the dialog's toggles used to be discarded entirely. */
  onAudioPrefsChange?: (prefs: { noiseCancellation: boolean; voiceEnhancement: boolean }) => void;
  /** Reports a mid-call speaker change back to the owner (SessionPage), same reasoning
   * as onAudioPrefsChange above. */
  onSpeakerDeviceChange?: (speakerDeviceId: string) => void;
  /** Reports a camera or microphone picked mid-call, so a reconnect opens the same devices and
   * later mic rebuilds reopen the new one rather than the first. */
  onDevicesChange?: (ids: { cameraId?: string; micId?: string }) => void;
  onScreenShareChange?: (isSharing: boolean) => void;
  role?: string | null;
  onLobbyStateChange?: (state: LobbyState) => void;
  /** Wall-clock ms the call started at, owned by SessionPage. Passed in rather than counted here:
   *  this component previously ran its own interval from mount, which drifted from
   *  the header's (that one starts on isInCall and resets), so the room showed two
   *  different times. One source, shown in both places. */
  /** Recording state — UI only, no actual recording. Owned by SessionPage. */
  isRecording?: boolean;
  /** Called when user clicks the Record button to toggle recording state. */
  onRecordingChange?: (recording: boolean) => void;
  /** Fired once MediaRecorder.onstop finalizes a Blob from recording. Null clears
   *  any previous recording (called at start to reset before capturing new one). */
  onRecordingReady?: (blob: Blob | null) => void;
  /** Bumped by the parent when the recording has been dealt with — downloaded or
   *  explicitly discarded — so leaving the room stops warning about losing it. A counter
   *  rather than a boolean because two successive recordings can both be saved. */
  recordingResolvedTick?: number;
  /** Roster state lifted to SessionPage so the room panel's People tab can render
   *  it. Media/presence state stays owned here; this only mirrors it outward. */
  onRosterChange?: (roster: RoomRosterState) => void;
  /** Filled with a sender so the panel (which owns the document list) can present
   *  through this component's presence socket instead of opening a second one. */
  presentSenderRef?: React.MutableRefObject<((doc: PresentedDoc | null) => void) | null>;
  /** Filled with a sender so the panel can open/close the shared editor for the whole
   *  room. Opening it locally would show it to the opener only — `selectedQuill` never
   *  leaves the lawyer's tab. */
  sharedEditorSenderRef?: React.MutableRefObject<((open: boolean) => void) | null>;
  /** A peer opened or closed the shared document editor. */
  onSharedEditorChange?: (open: boolean) => void;
  /** Reports the room's true session start, as derived from the server's elapsed count. Lets the
   *  displayed timer survive a refresh and agree between participants, which a locally-stamped
   *  start time cannot. */
  onSessionStartedAt?: (startedAt: number) => void;
  /** A peer started or stopped presenting a document. */
  onRemoteDocPresented?: (doc: PresentedDoc | null, fromPeerId?: string) => void;
  /** Control-bar buttons for the room panel, owned by SessionPage. */
  onOpenPanel?: (tab: "chat" | "people") => void;
  panelUnreadCount?: number;
  /** Band-3 element of SessionPage's 3-band shell. When set, the controls bar
   *  renders into it through a portal instead of sitting inline under the video
   *  column — that yields the spec's real full-width control band without lifting
   *  mic/cam/share/hand/layout state (~15 values) out of this component, which is
   *  the interface change the plan flagged as the expensive part. React context
   *  and event bubbling both follow portals, so behaviour is unchanged. */
  controlsContainer?: HTMLElement | null;
  /** Wall-clock ms the call started, for the phone's elapsed-time chip. */
  callStartedAt?: number | null;
  /** The room panel is open: on a phone the call bar docks to the sheet's foot. */
  panelOpen?: boolean;
  /** On a phone a presented document covers the stage, so self shrinks to a corner and the bar docks. */
  stageCovered?: boolean;
}

/** Renders the controls bar into the shell's control band when one exists, and
 *  inline (the pre-band card treatment) when it does not — e.g. during lobby,
 *  before SessionPage mounts the band. */
function ControlsHost({ container, children }: { container?: HTMLElement | null; children: React.ReactNode }) {
  return container ? createPortal(children, container) : <>{children}</>;
}

/** Snapshot of the roster-relevant state VideoConference owns, mirrored out so
 *  the room panel can render the People tab without duplicating the machinery. */
/** Mirrors SessionDocuments' SessionDoc; declared here to keep the presence
 *  layer from importing the panel.
 *
 *  `body` is **HTML**, not plain text — it is extracted from Quill via
 *  `getSemanticHTML()` at present time and travels as JSON over the presence socket. It is
 *  peer-authored content arriving over a CRDT with no server-side validation, so every
 *  consumer owes it a sanitizing step; this component only relays it and never inspects it.
 *
 *  The two that exist today both do, by different means: the stage mounts
 *  `PresentedDocument`, which binds the Yjs text to Quill and so never renders raw HTML at
 *  all, and the Docs panel runs it through DOMPurify. An earlier revision sanitized a
 *  snapshot in SessionPage — that path is gone, so do not go looking for it there. */
export interface PresentedDoc {
  id: number;
  title: string;
  body: string;
  author: string;
}

export interface RoomRosterState {
  participants: [string, string][];
  localPeerId: string;
  pinnedPeerId: string | null;
  raisedHands: Set<string>;
  handRaised: boolean;
  togglePin: (peerId: string) => void;
}

interface PresenceMessage {
  type: string;
  from?: string;
  displayName?: string;
  /** On "knock": the knocking account, so two clients with one name stay two rows. */
  userId?: number | null;
  message?: string;
  participants?: Record<string, string>;
  /** Stable Nostr identity of the peer named in `from`/join payloads — used to key
   * pairwise room-chat MLS lines. May be absent/null for older clients. */
  npub?: string | null;
  /** Parallel to `participants` on the "room-participants" snapshot message. */
  participantNpubs?: Record<string, string | null>;
  doc?: PresentedDoc | null;
  /** On "session-time-warning": how long the session has left, and its full length. */
  remainingSeconds?: number;
  /** On "session-time-warning": how long until the booked time ends (0 once past). Absent from
   *  older servers. */
  bookedRemainingSeconds?: number;
  totalSeconds?: number;
  /** On "session-time": how long the room's session has already been running, server-measured. */
  elapsedSeconds?: number;
  /** On "session-ended": why. Absent from older servers, so callers must tolerate undefined. */
  reason?: string;
}

type LobbyState =
  | "joining"
  | "waiting"
  | "admitted"
  | "denied"
  | "full"
  | "unreachable"
  /** The presence socket rejected our credentials, rather than being unreachable.
   *  Distinct because "Retry" can never fix it — the user has to sign in again. */
  | "unauthorized"
  /** Another client's paid consultation is in the room: refused, nobody to ask. */
  | "private"
  /** Our paid consultation, but the earlier call is still running: the server lets us in when
   *  it ends. */
  | "waiting-previous";

type ConnectionQuality = "good" | "fair" | "poor" | "none";

/** Identifies which synchronized dial fan-out a call belongs to, purely for diagnostics — see
 *  staggerDials. Not consulted for any connection-establishment decision. */
interface DialBatchInfo {
  batchId: string;
  batchSize: number;
}

/**
 * `getDisplayMedia` is absent outright on iOS Safari and Android Chrome, so calling it throws
 * a TypeError rather than rejecting — which reached the generic catch and told phone users to
 * "check browser permissions" for something no permission grants.
 *
 * Probed rather than inferred from the viewport: a narrow desktop window is capable, a wide
 * tablet is not.
 */
/** ~6s of retries at 200ms. Long enough for a tile that is merely slow to mount, short
 *  enough that one which never mounts stops holding a MediaStream. */
const ATTACH_MAX_ATTEMPTS = 30;
const ATTACH_RETRY_MS = 200;

const canCaptureDisplay = () =>
  typeof navigator !== "undefined" &&
  typeof navigator.mediaDevices?.getDisplayMedia === "function";

const DockDivider = () => (
  <Box aria-hidden sx={{ width: "1px", alignSelf: "stretch", bgcolor: "divider", mx: 0.75, my: 0.5, flexShrink: 0 }} />
);

// A pill inset from the corners, not a full-width gradient: the gradient ran into the tile's
// rounded corners and darkened the bottom edge of every camera feed. The pill is its own
// backdrop, so the name stays legible over any video.
const NameBar = ({ children, small, lift = 0 }: { children: React.ReactNode; small?: boolean; lift?: number }) => (
  <Box sx={{
    position: "absolute", bottom: (small ? 4 : 8) + lift, left: small ? 4 : 8, maxWidth: small ? "calc(100% - 8px)" : "calc(100% - 16px)",
    px: small ? 0.75 : 1.25, py: small ? 0.125 : 0.5, borderRadius: 999, zIndex: 1,
    bgcolor: "rgba(8,14,17,0.72)", backdropFilter: "blur(6px)",
    display: "flex", alignItems: "center", gap: 0.5, minWidth: 0,
  }}>
    {children}
  </Box>
);


interface ThumbnailTileProps {
  id: string;
  isLocal?: boolean;
  // "focused"/"thumbnail" are the same tile, sized/positioned as the speaker-mode spotlight or
  // strip instead of a different render branch, so a peer moving between roles never remounts
  // (see the speaker-mode layout below, which relies on exactly that). "grid" extends the same
  // guarantee to gallery mode — it absorbs what used to be the separate RemoteGridTile/local
  // <Box>, so a gallery↔speaker layout switch is also just a prop change, not a remount.
  role?: "focused" | "thumbnail" | "grid";
  // Positioning override (e.g. CSS Grid placement) merged over this tile's own base sizing.
  sx?: SxProps<Theme>;
  attachVideoRef?: (id: string, el: HTMLVideoElement | null) => void;
  displayName?: string;
  localStreamReady?: boolean;
  attachLocalVideo?: (el: HTMLVideoElement | null) => void;
  isCameraOff?: boolean;
  isMuted?: boolean;
  // Whether the *remote* video element should start muted. Mobile browsers block
  // unmuted autoplay; attaching muted lets the picture render, then a single user
  // gesture (see the "Tap to enable sound" affordance) flips this to false.
  remoteMuted?: boolean;
  // Local-only, and only rendered while role === "focused" — matches what the old
  // speaker-mode focused slot showed before this tile absorbed it.
  isCameraLoading?: boolean;
  // Only meaningful while role === "focused": shows the Unpin button.
  isPinned?: boolean;
  onUnpin?: () => void;
  // role === "grid" only, ported from the retired RemoteGridTile — see that component's prior
  // prop docs for the exact meaning of each of these.
  hasStream?: boolean;
  stuck?: boolean;
  stuckReason?: string | null;
  tileWidth?: number | null;
  /** Raises the name clear of the phone's floating call bar on bottom-row tiles. */
  nameLift?: number;
  handRaised?: boolean;
  onTogglePin?: (id: string) => void;
  // role === "grid" local tile only — shown next to "You · {displayName}".
  isHost?: boolean;
  /** The host's ⋮ on someone else's tile. */
  hostMenu?: React.ReactNode;
  pipDrag?: ReturnType<typeof pipDragHandlers>;
  /** The host has turned this person down; shown on the host's screen only. */
  volumeLowered?: boolean;
}

/**
 * Space the gallery may occupy. Width comes from the element (it never depends on
 * the tiles, which are laid out inside it), height from the gap between the
 * element's top edge and whatever bounds it below — the controls band when the
 * session shell provides one, the viewport otherwise. Deliberately not the
 * element's own height, which is content-driven in the stacked layout and would
 * feed straight back into the tile size it is used to compute.
 */
const useAvailableTileSpace = (deps: unknown[], bottomBoundary: HTMLElement | null) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const [space, setSpace] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const width = rect.width;
      const floor = bottomBoundary?.getBoundingClientRect().top ?? window.innerHeight;
      const height = floor - rect.top - STAGE_GUTTER_PX;
      setSpace((prev) =>
        Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1
          ? prev
          : { width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener("resize", measure);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, bottomBoundary]);

  return [ref, space] as const;
};

/**
 * The green "is speaking" outline, as its own subscribed leaf.
 *
 * It subscribes to just its own peer's boolean, so a speech transition re-renders this one
 * absolutely-positioned overlay instead of the enclosing tile. That matters because the tiles
 * are React.memo'd but were receiving `isActiveSpeaker` as a prop, so every speech transition
 * anywhere in the room invalidated the memo on every tile at once — and, before the speaking
 * store existed, re-rendered SessionPage and the Quill editor too.
 */
const SpeakingRing = React.memo(({ peerId }: { peerId: string }) => {
  const isSpeaking = useIsSpeaking(peerId);
  // A glow rising from the bottom edge instead of an outline. Outlines on a borderless tile read
  // as the border everyone asked to be rid of, and a glow also stays visible on a tile that is
  // too small for a ring to be more than a hairline.
  return (
    <Box sx={(theme) => ({
      position: "absolute", inset: 0, borderRadius: "inherit",
      background: `radial-gradient(120% 55% at 50% 118%, ${alpha(theme.palette.success.main, 0.38)}, transparent 70%)`,
      pointerEvents: "none", zIndex: 2,
      opacity: isSpeaking ? 1 : 0,
      transition: "opacity 250ms ease",
      "@media (prefers-reduced-motion: reduce)": { transition: "none" },
    })} />
  );
});
SpeakingRing.displayName = "SpeakingRing";

const ThumbnailTile = React.memo(({
  id, isLocal, role = "thumbnail", sx,
  attachVideoRef, displayName,
  localStreamReady, attachLocalVideo, isCameraOff, isMuted, remoteMuted,
  isCameraLoading, isPinned, onUnpin,
  hasStream, stuck, stuckReason, tileWidth, nameLift, handRaised, onTogglePin, isHost, hostMenu, volumeLowered, pipDrag,
}: ThumbnailTileProps) => {
  const videoRef = useCallback(
    (el: HTMLVideoElement | null) => attachVideoRef?.(id, el),
    [id, attachVideoRef],
  );
  const isFocused = role === "focused";
  const isGrid = role === "grid";
  // "focused" and "grid" both get the large-tile treatment (full name, bigger icons,
  // non-small NameBar) that a small filmstrip thumbnail doesn't.
  const isLargeTile = isFocused || isGrid;
  const unpinButton = isFocused && isPinned && (
    <Tooltip title="Unpin">
      <IconButton
        size="small"
        onClick={onUnpin}
        sx={{ position: "absolute", top: 8, right: 8, zIndex: 3, "@media (max-width: 640px)": { width: 44, height: 44 }, bgcolor: "warning.main", color: "warning.contrastText", "&:hover": { bgcolor: "warning.dark" } }}
      >
        <PushPinIcon fontSize="small" />
      </IconButton>
    </Tooltip>
  );
  // Ported from the retired RemoteGridTile: grid role always shows a two-state
  // pin/unpin toggle (not just an unpin affordance), for both local and remote tiles.
  const gridPinButton = isGrid && onTogglePin && (
    <Tooltip title={isPinned ? "Unpin" : "Pin to speaker view"}>
      <IconButton
        size="small"
        onClick={() => onTogglePin(id)}
        sx={{
          position: "absolute", top: 8, right: 8, zIndex: 3, "@media (max-width: 640px)": { width: 44, height: 44 },
          // Gold when pinned: the old translucent-parchment icon on a dark chip was nearly
          // invisible, so a pinned tile did not look pinned.
          ...(isPinned
            ? { bgcolor: "warning.main", color: "warning.contrastText", "&:hover": { bgcolor: "warning.dark" } }
            : { bgcolor: "rgba(8,14,17,0.72)", color: "text.primary", "&:hover": { bgcolor: "rgba(8,14,17,0.92)" } }),
        }}
      >
        {isPinned ? <PushPinIcon fontSize="small" /> : <PushPinOutlinedIcon fontSize="small" />}
      </IconButton>
    </Tooltip>
  );
  const pinControl = isGrid ? gridPinButton : unpinButton;
  return (
    <Box {...pipDrag} sx={{
      position: "relative",
      minWidth: 0,
      // 96px filmstrip tiles on phones, per the mobile spec; the fluid clamp keeps
      // its existing behaviour above that width (13vw would collapse to ~47px on a
      // phone and clamp to 90px, so this is a small, deliberate bump to spec).
      // Grid role has its own fitted/full-width phone behavior (see tileWidth and
      // GRID MODE's flex fallback below), so it opts out of the thumbnail sizing.
      flex: isGrid
        ? (tileWidth ? `0 0 ${tileWidth}px` : { xs: "1 1 100%", sm: "1 1 160px" })
        : (isFocused ? 1 : "0 0 clamp(90px, 13vw, 150px)"),
      ...(!isFocused && !isGrid ? { "@media (max-width: 640px)": { flex: "0 0 96px" } } : {}),
      // A grid tile keeps its fitted width but yields to the row when the row is briefly narrower
      // than the fit (the panel opening), instead of overflowing it.
      ...(isGrid ? { maxWidth: "100%" } : {}),
      aspectRatio: "16/9",
      // No border of any kind. The tile stands off the stage by being a lighter surface with a
      // soft light pooled behind the middle; a camera feed simply covers it.
      bgcolor: "brand.surface2", borderRadius: isLargeTile ? 2.5 : 1.5, overflow: "hidden",
      backgroundImage: "radial-gradient(80% 70% at 50% 35%, rgba(255,255,255,0.05), transparent 70%)",
      boxShadow: isLargeTile ? "0 24px 48px -28px rgba(0,0,0,0.7)" : "none",
      transition: "opacity 240ms ease",
      ...(!isLocal ? {
        animation: "tile-enter 320ms cubic-bezier(0.34,1.56,0.64,1)",
        "@keyframes tile-enter": {
          from: { opacity: 0, transform: "scale(0.94) translateY(6px)" },
          to:   { opacity: 1, transform: "scale(1) translateY(0)" },
        },
        "@media (prefers-reduced-motion: reduce)": { animation: "none" },
      } : {}),
      ...sx,
    }}>
      {isLocal ? (
        <>
          {isLargeTile && isCameraLoading && (
            <Skeleton variant="rectangular" sx={{ position: "absolute", inset: 0, bgcolor: "brand.surfaceRaise", zIndex: 1 }} />
          )}
          {localStreamReady && (
            <video ref={attachLocalVideo} autoPlay playsInline muted style={{ width: "100%", height: "100%", objectFit: "cover", display: "block", transform: "scaleX(-1)" }} />
          )}
          {isCameraOff && <CameraOffAvatar name={displayName ?? ""} large={isLargeTile} />}
          <NameBar small={!isLargeTile} lift={nameLift}>
            {handRaised && <PanToolIcon aria-label="Hand raised" sx={{ color: "warning.main", fontSize: isLargeTile ? 14 : 12 }} />}
            {isMuted && <MicOffIcon sx={{ color: "error.main", fontSize: isLargeTile ? 14 : 12 }} />}
            <Typography variant={isLargeTile ? "body2" : "caption"} sx={{ color: "text.primary", fontWeight: 700, fontSize: isLargeTile ? undefined : "0.72rem", textShadow: "0 1px 3px rgba(0,0,0,0.9)", lineHeight: 1.2 }}>
              {isLargeTile ? `You · ${displayName}` : "You"}
            </Typography>
            {isGrid && isHost && (
              <Typography variant="caption" sx={{ color: "warning.main", fontWeight: 700, ml: 0.25 }}>
                HOST
              </Typography>
            )}
          </NameBar>
          {isLargeTile && <SpeakingRing peerId={LOCAL_SPEAKER_ID} />}
          {pinControl}
        </>
      ) : (
        <>
          <video
            ref={videoRef}
            autoPlay playsInline muted={remoteMuted}
            style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
          />
          {isGrid && !hasStream && (
            <Box sx={{
              position: "absolute", inset: 0, display: "flex", gap: 0.5, px: 1,
              flexDirection: "column", alignItems: "center", justifyContent: "center",
              bgcolor: "brand.surface2",
            }}>
              <CircularProgress size={22} thickness={5} sx={{ color: stuck ? "warning.main" : "text.disabled" }} />
              <Typography variant="caption" sx={{ color: stuck ? "warning.main" : "text.secondary" }}>
                {stuck ? "Still trying to connect…" : "Connecting…"}
              </Typography>
              {stuck && (
                <Typography variant="caption" sx={{ color: "text.secondary", fontSize: 10.5, textAlign: "center" }}>
                  {stuckReason ?? "May be a network issue on their end — try a different network if it continues."}
                </Typography>
              )}
            </Box>
          )}
          {(isGrid ? hasStream && isCameraOff : isCameraOff) && (
            <CameraOffAvatar name={displayName ?? ""} large={isLargeTile} />
          )}
          <NameBar small={!isLargeTile} lift={nameLift}>
            {handRaised && <PanToolIcon aria-label="Hand raised" sx={{ color: "warning.main", fontSize: isLargeTile ? 14 : 12 }} />}
            {volumeLowered && <VolumeDownIcon aria-label="Turned down for you" sx={{ color: "text.secondary", fontSize: isLargeTile ? 14 : 12 }} />}
            <Typography variant={isLargeTile ? "body2" : "caption"} sx={{ color: "text.primary", fontWeight: 700, fontSize: isLargeTile ? undefined : "0.72rem", textShadow: "0 1px 3px rgba(0,0,0,0.9)", lineHeight: 1.2 }}>
              {displayName}
            </Typography>
          </NameBar>
          <SpeakingRing peerId={id} />
          {pinControl}
          {/* Left of the pin button, which owns the top-right corner. */}
          {hostMenu && <Box sx={{ position: "absolute", top: 4, right: pinControl ? 52 : 4, zIndex: 3 }}>{hostMenu}</Box>}
        </>
      )}
    </Box>
  );
});

const VideoChat: React.FC<VideoChatProps> = ({
  displayName,
  onEndCall,
  onLeaveCall = onEndCall,
  cameraDeviceId,
  micDeviceId,
  speakerDeviceId,
  documentExitNote,
  onPresentDocumentRequest,
  noiseCancellation = true,
  voiceEnhancement = true,
  onAudioPrefsChange,
  onSpeakerDeviceChange,
  onDevicesChange,
  onScreenShareChange,
  role,
  onLobbyStateChange,
  isRecording = false,
  onRecordingChange,
  onRecordingReady,
  recordingResolvedTick,
  onRosterChange,
  presentSenderRef,
  sharedEditorSenderRef,
  onSharedEditorChange,
  onSessionStartedAt,
  onRemoteDocPresented,
  onOpenPanel,
  panelUnreadCount = 0,
  controlsContainer,
  sessionEpoch,
  callStartedAt = null,
  panelOpen = false,
  stageCovered = false,
}) => {
  const theme = useTheme();
  // Phone breakpoint from the mobile spec (≤640px), matching the CSS media queries
  // in Chat.css so the sheet, the hidden rail and this bar all switch together.
  const isPhone = useMediaQuery("(max-width:640px)");
  // Overflow menu for the controls the phone bar demotes. Desktop never opens it.
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);
  const [soundToastDismissed, setSoundToastDismissed] = useState(false);
  const { room } = useParams();

  const {
    localVideoRef,
    remotePeerIds,
    localStreamRef,
    videoRefs,
    localPeerId,
    peerRef,
    socketRef,
    setRemotePeerIds,
    setLocalPeerId,
    setPeers,
    participants,
    upsertParticipant,
    removeParticipant,
    clearParticipants,
    upsertParticipantNpub,
    setAudioDspStatus,
  } = useCallTypes();

  /**
   * The peer's open connections, typed. peerjs declares `Peer.connections` as `Object` — and
   * marks it deprecated — so it cannot be indexed or iterated without asserting the shape it
   * actually has. Doing that once here keeps the assertion in a single place instead of at each
   * of the four call sites that need it.
   */
  const peerConnections = (): PeerConnections =>
    (peerRef.current?.connections ?? {}) as PeerConnections;

  // Stable identity, used to key pairwise room-chat MLS lines — separate from the
  // ephemeral PeerJS peerId. May be null until auth resolves; presence messages
  // simply carry npub: null in that case (same trust model as displayName today).
  const npub = useTokenState((state) => state.npub);

  // Reflects whatever the pre-join preview's mic/camera toggles were set to
  // when Start was clicked (see JoinSessionPreview.tsx + SessionDevicePreference.ts) —
  // read once at mount so the mute/camera buttons show the right icon
  // immediately, before the stream even finishes acquiring. Falls back to
  // both-on if no preference was stored (e.g. reached this page directly).
  const initialDevicePreferenceRef = useRef(readStoredDevicePreference(room));
  const [isMuted, setIsMuted] = useState(() => !initialDevicePreferenceRef.current.micEnabled);
  /** Mute, readable from callbacks that outlive the render that set it. Every audio path
   *  here runs from a watchdog, a socket event or a promise, so React state alone cannot be
   *  consulted at the moment a track is installed. */
  const isMutedRef = useRef(isMuted);
  /** The audio track peers are actually receiving. Not always the mic: the DSP chain sends a
   *  destination-node track, and a "Screen + audio" share sends the display's own track. */
  const outgoingAudioTrackRef = useRef<MediaStreamTrack | null>(null);
  const [isCameraOff, setIsCameraOff] = useState(() => !initialDevicePreferenceRef.current.videoEnabled);
  // The acquire effect below also reruns for mid-session recovery/reconnect
  // (acquireNonce). The pre-join preference must only apply to that first
  // acquisition — reapplying it on every reconnect would silently revert a
  // mute/camera toggle the user changed live during the call.
  const hasAppliedInitialDevicePreferenceRef = useRef(false);
  const [isCameraLoading, setIsCameraLoading] = useState(true);
  const [localStreamReady, setLocalStreamReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  // Set when PeerJS signaling itself fails (network/server-error/socket-error) —
  // distinct from cameraError, since audio/video devices can be fine while the
  // signaling channel to the other peer is not.
  const [mediaLinkError, setMediaLinkError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const { visible: diagPanelVisible, toggle: toggleDiagPanel } = useDiagPanelToggle();

  // Recovery state — shown only when MediaRecovery exhausts all five tiers.
  const [showRecoveryFallback, setShowRecoveryFallback] = useState(false);
  const [recoveryDiag, setRecoveryDiag] = useState<{
    lastErrorName?: string;
    attempted: string[];
    devices: MediaDeviceInfo[];
  }>({ attempted: [], devices: [] });
  // Bumped by recovery retry / device-change to force the effect to re-acquire media.
  const [acquireNonce, setAcquireNonce] = useState(0);
  // Set by RecoveryFallback's "Continue with audio only" — forces video:false in constraints.
  const [audioOnlyMode, setAudioOnlyMode] = useState(false);
  // Set by RecoveryFallback's "Continue without media" — skips acquisition entirely.
  const [noMediaMode, setNoMediaMode] = useState(false);

  // Screen share state
  const [isSharingScreen, setIsSharingScreen] = useState(false);
  const [spotlightPeerId, setSpotlightPeerId] = useState<string | null>(null);
  useEffect(() => {
    setAlertAnchor("top");
    return () => setAlertAnchor("bottom");
  }, []);

  const [pipCorner, setPipCorner] = useState<PipCorner>("tr");
  const pipDrag = useMemo(() => pipDragHandlers(setPipCorner), []);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Gallery/speaker layout (design brief §3). Deliberately independent of
  // spotlightPeerId/isSharingScreen above: screen sharing always wins and keeps
  // using its own existing render path unchanged below, so this state and the
  // new render branch it drives can only ever run while nobody is sharing.
  const [layoutMode, setLayoutMode] = useState<"gallery" | "speaker">("gallery");
  const [pinnedPeerId, setPinnedPeerId] = useState<string | null>(null);
  // Drives which share/record affordances exist at all — see canCaptureDisplay.
  const canShareDisplay = canCaptureDisplay();
  const [showAudioPrompt, setShowAudioPrompt] = useState(false);
  const [shareMenuAnchor, setShareMenuAnchor] = useState<HTMLElement | null>(null);
  // Raise hand (Stage 6 phase 5) — relayed room-wide via the presence socket
  // (RoomBroadcast on the backend), same pattern as screen-share start/stop.
  const [raisedHands, setRaisedHands] = useState<Set<string>>(new Set());
  const [handRaised, setHandRaised] = useState(false);
  // Remote camera-off state, relayed room-wide via the presence socket, same
  // pattern as raise-hand above — without this, other participants have no
  // signal a peer's camera is off and just see a black/frozen tile.
  const [camerasOff, setCamerasOff] = useState<Set<string>>(new Set());
  // Remote mute state, relayed room-wide via the presence socket, same pattern as
  // camerasOff above -- without this, a muted participant looks identical to one whose
  // audio is silently broken.
  const [mutedPeers, setMutedPeers] = useState<Set<string>>(new Set());
  // Starts unmuted: everyone has tapped Join and is using their own mic by now, which is what
  // Chrome and Safari need before they allow sound. If a browser still refuses, the attach
  // falls back to muted playback and sets this, which brings back the "Enable sound" prompt.
  const [remoteAudioMuted, setRemoteAudioMuted] = useState(false);
  /** What the host hears of each person, 0 to 1. Missing means 100%. Lasts for this call only. */
  const [peerVolumes, setPeerVolumes] = useState<Map<string, number>>(new Map());
  const [mutedByHost, setMutedByHost] = useState(false);
  const playMutedAndAskForSound = useCallback((el: HTMLVideoElement) => {
    el.muted = true;
    el.play().catch(console.warn);
    setRemoteAudioMuted(true);
  }, []);
  /** Someone else in the room is recording. Set from the presence socket, including a
   *  replay for anyone who joins mid-recording. */
  const [remoteRecording, setRemoteRecording] = useState(false);
  /** Guards the disclosure dialog so a single recording prompts once, not on every
   *  re-render — while still re-prompting if recording is stopped and started again,
   *  because that is a new recording the participant has not been told about. */
  const recordingNoticeShownRef = useRef(false);

  // Lobby state — client waits here until lawyer admits/denies.
  const [lobbyState, setLobbyState] = useState<LobbyState>(role === "admin" ? "admitted" : "joining");
  const [knockRequests, setKnockRequests] = useState<KnockRequest[]>([]);
  const [knockPanelHidden, setKnockPanelHidden] = useState(false);
  const [isHostAbsent, setIsHostAbsent] = useState(false);
  const [sessionEnded, setSessionEnded] = useState(false);
  /** Why the session ended, straight from the server. Drives the overlay's wording — a session
   *  that ran out of time should not be announced the same way as one the lawyer closed. */
  const [sessionEndReason, setSessionEndReason] = useState<string | null>(null);
  /** Seconds left when the server last warned us, or null if it hasn't. Stored as the number the
   *  server sent rather than a rendered string, so a live countdown can reuse it later. */
  /** Wall-clock ms when the session will be force-ended, derived once from the server's
   *  "session-time-warning" remainingSeconds — see SessionEndingWarning for why a fixed
   *  deadline beats a decrementing counter here. */
  const [sessionEndsAt, setSessionEndsAt] = useState<number | null>(null);
  const [bookedEndsAt, setBookedEndsAt] = useState<number | null>(null);

  // Ref so WS/PeerJS closures can read current lobby state without stale captures.
  const lobbyStateRef = useRef<LobbyState>(role === "admin" ? "admitted" : "joining");

  useEffect(() => {
    lobbyStateRef.current = lobbyState;
    onLobbyStateChange?.(lobbyState);
  }, [lobbyState, onLobbyStateChange]);

  // Quality. (Elapsed time is owned by SessionPage's header band — this
  // component deliberately keeps no timer of its own, so the two can't drift.)
  const [connQuality, setConnQuality] = useState<ConnectionQuality>("none");
  /** Latest telemetry, only populated when stats are enabled — see the diagnostics overlay. */
  const [meshStats, setMeshStats] = useState<MeshSample | null>(null);

  // Audio pipeline cleanup
  const rnnoiseCleanupRef = useRef<(() => void) | null>(null);
  const enhanceCleanupRef = useRef<(() => void) | null>(null);
  // One AudioContext shared by both DSP stages. Previously each stage built its own and
  // they ran chained — two graphs and two lots of buffer latency for one pipeline.
  const dspContextRef = useRef<AudioContext | null>(null);
  // Cancels the pending 5s "is audio actually flowing?" check on teardown/rebuild.
  const signalCheckTimerRef = useRef<number | null>(null);
  // Generation counter for DSP chain builds. Bumped at the start of every acquisition
  // and every mid-call toggle; a build only commits its result to shared refs if this
  // counter still matches the value it captured when it started — otherwise a newer
  // build has already superseded it and it self-cleans instead of stomping fresher
  // state. Needed because StrictMode double-invokes the acquisition effect in dev,
  // so two builds can genuinely be in flight at once.
  const dspRunIdRef = useRef(0);
  // Set when attachDspContextWatchdog gives up and tears the chain down (see there),
  // cleared the moment any chain (initial or rebuilt) successfully commits. Lets the
  // visibilitychange re-arm effect below tell "lost, worth retrying" apart from "never
  // had a chain" (unsupported / user disabled both stages) or "raw stream already gone".
  const dspLostRef = useRef(false);
  // Always points at the current render's reapplyAudioDsp -- see the assignment right
  // after that function's definition below.
  const reapplyAudioDspRef = useRef<
    (prefs: { noiseCancellation: boolean; voiceEnhancement: boolean }) => Promise<void>
  >(async () => {});
  // Same idea for switchMicrophone: the mic-track listeners outlive the render that set them up.
  const switchMicrophoneRef = useRef<
    (deviceId: string, prefs: { noiseCancellation: boolean; voiceEnhancement: boolean }) => Promise<boolean>
  >(async () => false);

  // Screen share refs
  /** Pending attachStream retries, keyed by peer, so unmount can cancel them (M2). */
  const attachTimersRef = useRef<Map<string, number>>(new Map());
  const screenTrackRef = useRef<MediaStreamTrack | null>(null);
  /** The display stream's *audio* track. Held so stopping the share can stop it: nothing did,
   *  so system-audio capture carried on after the user believed sharing had ended. Previously
   *  this was a function-local variable in startScreenShare, so nothing outside that call
   *  could ever release the capture. */
  const screenAudioTrackRef = useRef<MediaStreamTrack | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  // AudioContext/cleanup for mixing mic + system audio into one track during a
  // with-audio share (see startScreenShare) -- a dedicated context, independent of the
  // DSP chain's and the recording feature's own mixers.
  const screenShareMixCtxRef = useRef<AudioContext | null>(null);
  const screenShareMixCleanupRef = useRef<(() => void) | null>(null);
  // The mixed track currently being sent, or null when not audio-sharing. dial() and
  // the answer path both consult this -- the same way they already special-case
  // screenTrackRef for video -- so a peer who joins mid-share gets the same audio
  // everyone else already hears instead of raw mic.
  const screenShareOutgoingAudioTrackRef = useRef<MediaStreamTrack | null>(null);
  // Retains the pristine getUserMedia stream so its hardware tracks can be stopped on unmount.
  // The audio pipeline (RNNoise + voice enhancement) wraps this stream and only the final
  // processed stream ends up in localStreamRef — leaving the raw capture alive (LED stays on).
  const rawStreamRef = useRef<MediaStream | null>(null);
  const screenShareAudioActiveRef = useRef(false);
  const spotlightPeerIdRef = useRef<string | null>(null);

  // Recording refs (lawyer-only full-room capture via getDisplayMedia)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);
  const recordingDisplayStreamRef = useRef<MediaStream | null>(null);
  const recordingAudioContextRef = useRef<AudioContext | null>(null);
  /** True once a Blob exists that nobody has downloaded yet. Tracked here, not derived
   *  from a prop, because the dangerous window is "stop recording, immediately hit Leave"
   *  — too fast for a setState round-trip through the parent to have landed. `onstop` is
   *  our own callback, so setting it there is synchronous and always accurate. */
  const hasUnsavedRecordingRef = useRef(false);
  /** Resolves the promise `finalizeRecording()` waits on, once `onstop` has produced the
   *  Blob and handed it up. */
  const recordingStopResolveRef = useRef<(() => void) | null>(null);
  /** The live audio graph feeding MediaRecorder: one source per participant, all summed
   *  into one destination. Held so peers joining or leaving mid-recording can be wired in
   *  and out without rebuilding the recorder. */
  const recordingMixRef = useRef<{
    context: AudioContext;
    destination: MediaStreamAudioDestinationNode;
    sources: Map<string, MediaStreamAudioSourceNode>;
  } | null>(null);
  // Holds the MediaStream for each remote peer so it can be re-attached when
  // video elements remount during layout switches (grid ↔ spotlight).
  const streamRegistryRef = useRef<Map<string, MediaStream>>(new Map());
  // Render-visible mirror of streamRegistryRef's keys — see attachStream.

  const [streamedPeerIds, setStreamedPeerIds] = useState<Set<string>>(new Set());
  // A peer the reconciliation sweep has redialed at least STUCK_PEER_ATTEMPT_THRESHOLD times
  // with no connection yet. The sweep's own backoff is deliberately uncapped (see its comment),
  // and correctly so -- this doesn't change that. It only stops the tile from looking identical
  // to a connection that's about to succeed, which was the entire "stuck forever, no feedback"
  // complaint from the office retest.
  const [stuckPeerIds, setStuckPeerIds] = useState<Set<string>>(new Set());
  // Populated only for peers already in stuckPeerIds, once diagnostics classify their failure as
  // a genuine, durable network limitation (see STUCK_PEER_USER_COPY) rather than "still trying".
  // Drives the tile's specific caption instead of the generic one -- cleared at every site that
  // clears stuckPeerIds so the two never drift out of sync.
  const [stuckVerdicts, setStuckVerdicts] = useState<Map<string, FailureVerdict>>(new Map());
  const spotlightContainerRef = useRef<HTMLDivElement | null>(null);

  // Quality polling
  /** Per-peer cumulative counters, diffed each tick to derive rates. Keyed by peerId so one
   *  peer's join/leave can't invalidate everyone else's baseline (the old single shared counter
   *  did exactly that). */
  const statsBaselinesRef = useRef<Map<string, StatsBaseline>>(new Map());
  const audioBaselinesRef = useRef<Map<string, AudioBaseline>>(new Map());
  const audioPathRef = useRef<Map<string, string>>(new Map());
  const flowBaselinesRef = useRef<Map<string, FlowBaseline>>(new Map());
  const mediaFlowRef = useRef<Map<string, MediaFlow>>(new Map());
  const audioIceStateRef = useRef<Map<string, string>>(new Map());
  const audioReporterRef = useRef<AudioHealthReporter | null>(null);
  const audioEventsRef = useRef<ReturnType<typeof createAudioEventTracker> | null>(null);
  const micCutMonitorStopRef = useRef<(() => void) | null>(null);
  const micTrackUnwatchRef = useRef<(() => void) | null>(null);
  const remoteTrackUnwatchRef = useRef<Map<string, () => void>>(new Map());
  const stallWatchedRef = useRef<WeakSet<HTMLVideoElement>>(new WeakSet());
  /** Rolling history, exposed via window.__videoStats() for a tester to paste back. */
  const statsHistoryRef = useRef<MeshSample[]>([]);
  /** Read once at mount, then togglable at runtime via window.__videoStatsOn(). Lazily
   *  initialised because useRef evaluates its argument on every render, and this one parses the
   *  query string and touches localStorage. */
  const statsEnabledRef = useRef<boolean | null>(null);
  if (statsEnabledRef.current === null) statsEnabledRef.current = videoStatsEnabled();

  // Signaling / PeerJS state
  const wsReadyRef = useRef(false);
  const openPeerIdRef = useRef<string | null>(null);
  const peerReadyRef = useRef(false);
  const hasSentJoinRef = useRef(false);
  // Camera-off initial-state broadcast: a late joiner's true starting camera
  // state (which may already be off — pre-join preference, audioOnlyMode, or
  // noMediaMode) has to reach existing participants once, not just future
  // toggles. mediaAcquiredRef/initialCameraStateSentRef gate that single send
  // until both the media acquisition and the presence join have completed;
  // isCameraOffRef mirrors isCameraOff for read access inside async closures,
  // the same pattern spotlightPeerIdRef uses below. isMutedRef mirrors isMuted for the
  // same reason -- the DSP rebuild and the AudioContext watchdog both install fresh
  // audio tracks from async callbacks outside React's render cycle, and both need the
  // user's current mute choice re-applied before the new track ever reaches a peer.
  const mediaAcquiredRef = useRef(false);
  const initialCameraStateSentRef = useRef(false);
  const initialMuteStateSentRef = useRef(false);
  const isCameraOffRef = useRef(isCameraOff);
  const handRaisedRef = useRef(handRaised);
  // Current desired DSP prefs, readable from the watchdog and the visibility re-arm
  // effect (see dspLostRef above) -- same staleness problem as isCameraOffRef/isMutedRef.
  const noiseCancellationRef = useRef(noiseCancellation);
  const voiceEnhancementRef = useRef(voiceEnhancement);
  // Chosen audio output device, readable from attachStream/attachVideoRef -- same
  // staleness problem as the DSP prefs above, since both are long-lived closures set up
  // once rather than re-created on every render.
  const speakerDeviceIdRef = useRef(speakerDeviceId ?? "");
  // `npub` itself can't be read directly inside connectPresence's ws.onopen/interval
  // closures — those are bound once when the presence effect (re)runs and never see
  // a later render's updated `npub` (e.g. once the post-reload token refresh resolves
  // and decodes it). Reading through this ref instead means trySendJoin/forceSendJoin
  // always see the current value, however stale the enclosing closure is.
  const npubRef = useRef<string | null>(npub);
  // Same staleness problem as `npubRef` above, for the admin's display name: SessionPage's
  // `loadName()` starts with a synchronous "Admin" fallback and only overwrites it once its
  // async Nostr metadata fetch resolves — but by the time it does, the presence join/knock
  // closures below have already captured whichever value `displayName` was at connect time.
  // Without this ref + the resync effect near it, every other participant permanently sees
  // "Admin" as the sender name instead of the lawyer's real display name.
  const displayNameRef = useRef<string | undefined>(displayName);
  const pendingPeerIdsRef = useRef<Set<string>>(new Set());
  /** Peers we answered with an empty MediaStream because local media had not arrived in time.
   *  Those connections carry no senders of our own, so no later track swap can attach audio to
   *  them — they can only be repaired by re-dialling once media exists (A5). */
  const answeredWithoutMediaRef = useRef<Set<string>>(new Set());
  // Pending glare-recovery timers -- see callPeerIfReady's deterministic tie-break. Keyed by
  // peerId so a real incoming call arriving first can cancel the fallback before it fires a
  // second, redundant dial to someone we're already connected to.
  const selfPromotionTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const joinRetryTimerRef = useRef<number | null>(null);
  // Shared across every peer's speaking-indicator tap, so the room doesn't spend one
  // real-time AudioContext thread per peer — see attachSpeakerAnalyser/removeSpeakerAnalyser,
  // which disconnect just their own node rather than closing this out from under everyone else.
  const speakerCtxRef = useRef<AudioContext | null>(null);
  const speakerAnalysersRef = useRef<Map<string, { analyser: AnalyserNode; source: MediaStreamAudioSourceNode; data: Uint8Array<ArrayBuffer> }>>(new Map());
  const silenceCountersRef = useRef<Map<string, number>>(new Map());
  const speakerPollerRef = useRef<number | null>(null);
  const joinRetryCountRef = useRef(0);
  // Client (non-admin) knock retry — mirrors the admin join-retry pattern above.
  const knockRetryTimerRef = useRef<number | null>(null);
  const knockRetryCountRef = useRef(0);
  // "joining" is a transient state; if it never resolves within JOINING_TIMEOUT_MS,
  // flip to "unreachable" so the UI stops silently pretending everything is fine.
  const joiningTimeoutRef = useRef<number | null>(null);
  // Presence-socket reconnect bookkeeping. `intentionalCloseRef` distinguishes a
  // deliberate close (unmount, denied, room-full, session-ended) from a dropped
  // connection that should trigger reconnect-with-backoff.
  const intentionalCloseRef = useRef(false);
  const [presenceLink, setPresenceLink] = useState<PresenceLinkState>("online");
  const presenceReconnectTimerRef = useRef<number | null>(null);
  const presenceReconnectAttemptsRef = useRef(0);
  const connectPresenceRef = useRef<(() => void) | null>(null);
  // PeerJS rebuild bookkeeping. `teardownRef` stops a scheduled rebuild from
  // resurrecting a peer after the effect has already torn everything down —
  // otherwise leaving the room could leave an orphan Peer connected.
  const peerRetriesRef = useRef(0);
  /** Rebuilds this session, never reset. peerRetriesRef only counts *consecutive* failures
   *  and is cleared by a successful open — see MAX_PEER_REBUILDS_PER_SESSION (M13). */
  const peerRebuildTotalRef = useRef(0);
  const peerRebuildTimerRef = useRef<number | null>(null);
  /** Keeps the TURN credential fresh across a long call — see the interval in the Peer effect. */
  const iceRefreshTimerRef = useRef<number | null>(null);
  const teardownRef = useRef(false);
  const retryMediaLinkRef = useRef<(() => void) | null>(null);

  // The encoding parameters actually written to each sender, so a roster change that doesn't
  // change them is a true no-op instead of re-stamping every existing connection's live encoder
  // for no reason. WeakMap needs no manual cleanup -- entries fall away with the sender once its
  // connection closes.
  //
  // Keyed on the parameter VALUES, not profile.label: the camera labels embed the peer count
  // ("mesh-3-reduced" vs "mesh-4-reduced"), but 3 and 4 peers resolve to byte-identical
  // encodings, so keying on the label re-stamped every live sender in the room the moment a 4th
  // participant joined -- a simultaneous encoder reset on every peer, for no change at all. That
  // is the visible hitch reported at the 4th join, and it also violated videoEncodingProfile.ts's
  // own contract that `label` is "Logging and tests only. Never read for behaviour."
  const appliedStampRef = useRef<WeakMap<RTCRtpSender, string>>(new WeakMap());

  /**
   * The presence roster, readable from long-lived closures. The presence-message handler and the
   * reconciliation sweep both need "who should I be connected to", but the handler is defined
   * inside an effect that does not depend on the roster, so reading `participants` directly there
   * captured a stale (usually empty) snapshot.
   */
  const participantsRef = useRef<Record<string, string>>(participants);
  useEffect(() => { participantsRef.current = participants; }, [participants]);

  // Keep spotlight ref in sync for use inside ws closure.
  useEffect(() => { spotlightPeerIdRef.current = spotlightPeerId; }, [spotlightPeerId]);
  useEffect(() => { isCameraOffRef.current = isCameraOff; }, [isCameraOff]);
  useEffect(() => { isMutedRef.current = isMuted; }, [isMuted]);
  // The presence handler is set up once, so it calls the newest setMicMuted through this.
  const setMicMutedRef = useRef<(next: boolean) => void>(() => {});
  useEffect(() => { setMicMutedRef.current = setMicMuted; });
  useEffect(() => { handRaisedRef.current = handRaised; }, [handRaised]);
  // Mirrors for the DSP visibility re-arm effect below -- same staleness problem as
  // isMutedRef/isCameraOffRef: the watchdog and the re-arm listener are long-lived
  // closures that outlive any single render and must read the CURRENT desired prefs,
  // not whatever was in scope when they were set up.
  useEffect(() => { noiseCancellationRef.current = noiseCancellation; }, [noiseCancellation]);
  useEffect(() => { voiceEnhancementRef.current = voiceEnhancement; }, [voiceEnhancement]);
  // Mirrors the ref for attachStream/attachVideoRef (both long-lived closures) AND
  // re-applies the new device to every peer already on the call -- otherwise a mid-call
  // speaker change would only take effect for peers who join or remount afterward.
  useEffect(() => {
    speakerDeviceIdRef.current = speakerDeviceId ?? "";
    if (!speakerDeviceId) return;
    Object.values(videoRefs.current ?? {}).forEach((el) => {
      if (el) trySetSinkId(el, speakerDeviceId);
    });
  }, [speakerDeviceId, videoRefs]);

  // Re-arms the DSP chain (RNNoise/EQ) after attachDspContextWatchdog tears it down.
  // The watchdog's one resume() attempt can't take effect on a hidden tab, so it gives
  // up and swaps in the raw mic track -- without this, backgrounding the call tab once
  // silently drops noise cancellation/EQ for the rest of the call, even after returning.
  // Distinct from the presence-socket visibilitychange handler elsewhere in this file:
  // same event, unrelated concern, kept separate rather than folded into that effect.
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (teardownRef.current) return;
      if (!dspLostRef.current) return;
      if (!rawStreamRef.current) return;
      const prefs = {
        noiseCancellation: noiseCancellationRef.current,
        voiceEnhancement: voiceEnhancementRef.current,
      };
      if (!prefs.noiseCancellation && !prefs.voiceEnhancement) return;
      // Clear before the async rebuild so a flapping tab (visible/hidden in quick
      // succession) can't fire this twice for the same loss.
      dspLostRef.current = false;
      dspLog.warn("visibility: tab foregrounded after DSP loss — rebuilding chain");
      reapplyAudioDspRef.current(prefs).catch((err: unknown) => {
        dspLog.error(
          `visibility: DSP re-arm failed (${err instanceof Error ? err.message : String(err)})`,
        );
      });
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  // `spotlightPeerId` is set only by screen sharing — pinning has its own `pinnedPeerId` —
  // so it is the one source of truth for "a screen share is on the stage", local or remote.
  //
  // This was reported from startScreenShare/stopScreenShare instead, which told the parent
  // about the local user's own share and nothing else. A viewer's stage therefore never
  // rebalanced for someone else's screen: with a document also presented, the incoming
  // share was squeezed into a third of the stage while the document kept two thirds.
  //
  // Held in a ref because the parent passes an inline arrow, so depending on the prop
  // itself would re-run this on every render.
  const onScreenShareChangeRef = useRef(onScreenShareChange);
  useEffect(() => { onScreenShareChangeRef.current = onScreenShareChange; });
  useEffect(() => {
    onScreenShareChangeRef.current?.(spotlightPeerId !== null);
  }, [spotlightPeerId]);

  // The parent saved or discarded the recording; nothing left to warn about on exit.
  useEffect(() => {
    hasUnsavedRecordingRef.current = false;
  }, [recordingResolvedTick]);

  /**
   * Disclose an in-progress recording to everyone who is not the one recording.
   *
   * A passive chip alone is too easy to miss for something this consequential — a client
   * should not discover afterwards that a privileged consultation was recorded. This is
   * deliberately a notice, not a veto: the lawyer's record-keeping is theirs to decide,
   * but the client gets told plainly and can leave. `showConfirm`'s cancel path is that
   * exit, which is why the wording names it.
   */
  useEffect(() => {
    if (!remoteRecording) {
      recordingNoticeShownRef.current = false;
      return;
    }
    if (recordingNoticeShownRef.current) return;
    recordingNoticeShownRef.current = true;

    void (async () => {
      const stay = await showConfirm(
        "This session is being recorded",
        "The other participant has started recording this consultation, including video, audio and anything shown on screen. You can stay, or leave the call now.",
        "Stay in the call",
        "Leave call",
      );
      if (!stay) onEndCall();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteRecording]);

  // Stop recording if role changes away from admin
  useEffect(() => {
    if (role !== "admin" && isRecording) {
      stopRecording();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role]);

  // Keep npubRef in sync, and re-announce ourselves once npub resolves after
  // the initial join already went out — e.g. right after a page reload, the
  // presence socket typically connects and sends "join" before the token
  // refresh has decoded npub, so the room (and every other participant's
  // roster) is stuck seeing us with no npub until something re-announces it.
  // The backend treats a repeat "join" for an already-registered peerId as an
  // update, not a new participant, and re-broadcasts it to everyone else —
  // see `RegisterSession` in video_conference.rs.
  useEffect(() => {
    const hadNpub = npubRef.current;
    npubRef.current = npub;
    if (!hadNpub && npub && hasSentJoinRef.current) {
      forceSendJoin();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [npub]);

  // Same idea for the admin's display name: SessionPage's `loadName()` starts with a
  // synchronous "Admin" fallback, then asynchronously overwrites it once it resolves the
  // real name from Nostr metadata. Unlike npub (starts null, ends with a real value), this
  // starts non-empty and changes value — so the announce condition is "it actually changed",
  // not "it went from falsy to truthy". Without this, every other participant's roster (and
  // therefore their MLS room-chat line's attributed sender name) is stuck on "Admin" forever,
  // since nothing else ever re-sends the corrected name after the initial join/knock.
  useEffect(() => {
    const previous = displayNameRef.current;
    displayNameRef.current = displayName;
    if (previous !== undefined && previous !== displayName && hasSentJoinRef.current) {
      forceSendJoin();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayName]);

  // Drop a pin that no longer points at anyone in the room, rather than hooking
  // into the websocket message handler — this is plain React state derived from
  // the roster the store already maintains, so it can't affect the fragile
  // screen-share message-processing path at all.
  useEffect(() => {
    if (!pinnedPeerId) return;
    if (pinnedPeerId === localPeerId) return;
    if (!remotePeerIds.includes(pinnedPeerId)) setPinnedPeerId(null);
  }, [pinnedPeerId, remotePeerIds, localPeerId]);

  // Attach the screen capture stream to localVideoRef after the spotlight element
  // mounts. Setting srcObject synchronously in startScreenShare targets the old
  // grid element — this effect runs after the DOM commits so the ref is correct.
  useEffect(() => {
    if (!isSharingScreen || spotlightPeerId !== localPeerId) return;
    if (!localVideoRef.current || !screenTrackRef.current) return;
    localVideoRef.current.srcObject = new MediaStream([
      screenTrackRef.current,
      ...(localStreamRef.current?.getAudioTracks() ?? []),
    ]);
    localVideoRef.current.play().catch(console.warn);
  }, [isSharingScreen, spotlightPeerId, localPeerId, localVideoRef, localStreamRef]);

  /**
   * Mesh-wide connection telemetry, and the source for the connection-quality dot.
   *
   * Replaces a poller that sampled inbound packet loss from `allConns[0]` only — one arbitrary
   * peer standing in for the whole mesh — and collected nothing at all about what this device was
   * *sending*. That left the repeated "video is laggy at 4-5 people" reports undiagnosable, so
   * the outbound encoding settings were tuned by guesswork instead. See Utils/videoStats.ts for
   * which fields answer which question.
   *
   * Two structural fixes over the old one:
   *   - **Empty deps.** The old effect keyed on [remotePeerIds], so every join and leave tore it
   *     down and reset its delta baseline — meaning it produced no reading at all across exactly
   *     the roster transitions being investigated. Everything here reads through refs.
   *   - **Every peer, both directions**, with a per-peer baseline rather than one shared counter.
   */
  useEffect(() => {
    const SAMPLE_INTERVAL_MS = 2000;
    const HISTORY_LIMIT = 90; // ~3 minutes, enough to cover a join-by-join walkthrough

    const timer = window.setInterval(async () => {
      const grouped = peerRef.current?.connections ?? {};
      const pcs: Array<{ peerId: string; pc: RTCPeerConnection }> = [];
      for (const [peerId, conns] of Object.entries(grouped)) {
        // `peerConnection`, not `_pc`: the private `_pc` exists only in peerjs's legacy UMD
        // build, and Vite resolves the package via `module` -> dist/bundler.mjs, where it does
        // not exist at all — so reading `_pc` was always undefined and the dot reported "good"
        // for any connected peer without ever measuring anything.
        const pc = (conns as MediaConnection[]).find((c) => c.peerConnection)?.peerConnection;
        if (pc) pcs.push({ peerId, pc });
      }

      // Prune baselines for peers that have gone, so a rejoin doesn't diff against stale counters.
      const liveIds = new Set(pcs.map((p) => p.peerId));
      for (const id of Array.from(statsBaselinesRef.current.keys())) {
        if (!liveIds.has(id)) statsBaselinesRef.current.delete(id);
      }
      for (const id of Array.from(audioBaselinesRef.current.keys())) {
        if (!liveIds.has(id)) audioBaselinesRef.current.delete(id);
      }
      for (const id of Array.from(flowBaselinesRef.current.keys())) {
        if (!liveIds.has(id)) {
          flowBaselinesRef.current.delete(id);
          mediaFlowRef.current.delete(id);
        }
      }

      if (pcs.length === 0) {
        setConnQuality("none");
        return;
      }

      const samples: PeerSample[] = [];
      for (const { peerId, pc } of pcs) {
        try {
          const report = await pc.getStats();
          const sample = sampleFromReport(peerId, report, statsBaselinesRef.current);
          if (sample) samples.push(sample);
          mediaFlowRef.current.set(peerId, mediaFlowFromReport(peerId, report, flowBaselinesRef.current));
          const audio = sampleAudioFromReport(peerId, report, audioBaselinesRef.current);
          if (audio) {
            audioReporterRef.current?.onAudioSample(audio);
            const lastPath = audioPathRef.current.get(peerId);
            if (audio.path !== "unknown" && lastPath !== audio.path) {
              audioPathRef.current.set(peerId, audio.path);
              // The first reading is the starting path, not a change; it rides on the report.
              if (lastPath !== undefined) recordAudioEvent("path-changed", { path: audio.path }, peerId);
            }
          }

          // Diagnostics: the stats report is the only place the *remote* side's candidates are
          // visible — peerjs owns the signaling channel and never surfaces the candidates it
          // applies, so there is no event to listen to. recordCandidateFields de-dupes, which
          // is what makes it safe to re-harvest the same report every tick.
          report.forEach((raw) => {
            const r = raw as unknown as Record<string, unknown>;
            const t = r.type as string;
            if (t !== "local-candidate" && t !== "remote-candidate") return;
            recordCandidateFields(peerId, t === "local-candidate" ? "local" : "remote", {
              type: (r.candidateType as string) ?? "unknown",
              protocol: ((r.protocol as string) ?? "unknown").toLowerCase(),
              address: (r.address as string) ?? (r.ip as string) ?? "",
              port: r.port != null ? String(r.port) : undefined,
            });
          });

          // candType is "<local>/<remote>" by construction (videoStats.ts) — "?" while no pair
          // has been selected yet, which is exactly when there is nothing to record.
          if (sample && sample.candType.includes("/") && !sample.candType.includes("?")) {
            const [localType, remoteType] = sample.candType.split("/");
            recordSelectedPair(peerId, localType, remoteType, sample.candProto);
          }
        } catch { /* stats not yet available for this peer */ }
      }
      if (samples.length === 0) return;

      setConnQuality(worstQuality(samples));

      const mesh = summarize(samples);
      statsHistoryRef.current.push(mesh);
      if (statsHistoryRef.current.length > HISTORY_LIMIT) statsHistoryRef.current.shift();

      if (statsEnabledRef.current) {
        setMeshStats(mesh);
        console.table(
          samples.map((s) => ({
            peer: s.peerId.slice(0, 8),
            "↑kbps": s.outKbps,
            "↓kbps": s.inKbps,
            limit: s.limit,
            outRes: s.outRes,
            encFps: s.encodeFps,
            "encMs/f": s.encodeMsPerFrame,
            jitterMs: s.jitterMs,
            rttMs: Math.max(s.rttMs, s.pairRttMs),
            "loss%": s.inLossPct,
            cand: s.candType,
            availKbps: s.availOutKbps,
          })),
        );
        console.info(
          `[video-stats] total↑ ${mesh.totalOutKbps}kbps | headroom ${mesh.minAvailOutKbps ?? "?"}kbps | ` +
            `worst jitter ${mesh.worstJitterMs}ms | worst rtt ${mesh.worstRttMs}ms | ` +
            `limits [${mesh.limits.join(",") || "none"}]${mesh.anyRelayed ? " | relayed (TURN)" : ""}`,
        );
        // A relayed pair used to be flagged as impossible, because the build shipped no TURN
        // entry. It is now the expected outcome for a pair that can't find a direct path — the
        // whole reason the relay exists — so this is an observation, not a warning. It still
        // matters: relaying costs latency and metered egress, so a call where it appears
        // unexpectedly (both sides on the same WiFi, say) is worth a look.
        if (mesh.anyRelayed) {
          console.info(
            "[video-stats] at least one pair is relayed through TURN — working as designed for a " +
              "pair with no direct path, but it adds latency and uses relay bandwidth.",
          );
        }
      }
    }, SAMPLE_INTERVAL_MS);

    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Console handle for a tester who is not the developer: `__videoStats()` returns the whole
   * ring buffer as JSON so one person in the call can paste a single blob covering the last few
   * minutes, rather than everyone needing DevTools open at the right instant.
   */
  useEffect(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__videoStats = () => JSON.stringify(statsHistoryRef.current, null, 2);
    w.__videoStatsOn = () => {
      try { window.localStorage.setItem("adVideoStats", "1"); } catch { /* blocked storage */ }
      statsEnabledRef.current = true;
      return "video stats on (persists across reloads)";
    };

    // Session diagnostics (sessionDiagnostics.ts). `__videoDiag()` is the one to reach for
    // first: one line per peer saying which tier it reached and what it gathered.
    // `__videoDiagSave()` writes the full export to a file — the point being that every
    // participant runs it and the files are compared side by side, which is the thing
    // chrome://webrtc-internals structurally cannot do.
    w.__videoDiag = () => formatPeerSummaries();
    w.__videoDiagJson = () => JSON.stringify(exportDiagnostics(), null, 2);
    w.__videoDiagSave = () => downloadDiagnosticsFile();
    return () => {
      delete w.__videoStats;
      delete w.__videoStatsOn;
      delete w.__videoDiag;
      delete w.__videoDiagJson;
      delete w.__videoDiagSave;
    };
  }, []);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const toggleFullscreen = () => {
    if (!spotlightContainerRef.current) return;
    if (!document.fullscreenElement) {
      spotlightContainerRef.current.requestFullscreen().catch(console.warn);
    } else {
      document.exitFullscreen().catch(console.warn);
    }
  };

  /**
   * Presence-socket send that tolerates a closed or reconnecting socket.
   *
   * `send()` on a CONNECTING socket throws InvalidStateError, and these are called straight
   * from click handlers — camera toggle, both share paths, raise hand — so during a presence
   * reconnect the throw escaped uncaught, after the state update had already committed. The
   * state self-heals on reopen; the exception did not (V11).
   */
  const sendSignal = useCallback((payload: Record<string, unknown>) => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (e) {
      console.warn("[presence] send failed", e);
      return false;
    }
  }, [socketRef]);

  const toggleMute = () => setMicMuted(!isMuted);

  const setMicMuted = (next: boolean) => {
    // Assigned from `next`, never flipped relative to each track: a swapped-in track is born
    // enabled, so the tracks and `isMuted` can already disagree and a relative flip inverts
    // them. Local tracks first — the recording mix reads these, and a muted stretch has to
    // record as silence rather than disappear.
    localStreamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !next; });
    // The track peers hold is not always one of those. During a "Screen + audio" share it is
    // the display's audio track, so muting the mic alone changed the icon and nothing else
    // while system audio kept streaming (A12).
    const outgoing = outgoingAudioTrackRef.current;
    if (outgoing) outgoing.enabled = !next;
    setIsMuted(next);
    recordAudioEvent(next ? "self-muted" : "self-unmuted");
    audioReporterRef.current?.setContext({ selfMuted: next });
    socketRef.current?.send(JSON.stringify({
      type: next ? "mute" : "unmute",
      room, from: openPeerIdRef.current,
    }));
  };

  const toggleCamera = () => {
    const next = !isCameraOff;
    // Assigned from `next`, never flipped relative to itself: audio-only and no-media mode
    // have zero video tracks, so `!t.enabled` lets the tracks and isCameraOff diverge and the
    // button starts broadcasting camera-on over a permanently blank tile (V1).
    localStreamRef.current?.getVideoTracks().forEach((t) => { t.enabled = !next; });
    setIsCameraOff(next);
    sendSignal({
      type: next ? "camera-off" : "camera-on",
      room, from: openPeerIdRef.current,
    });
  };

  /** Fires once, as soon as both media acquisition and the presence join have
   * completed, so existing participants learn this device's true starting
   * camera state — not just future toggles. See mediaAcquiredRef above. */
  const maybeSendInitialCameraState = (cameraOffNow: boolean) => {
    if (initialCameraStateSentRef.current) return;
    if (!mediaAcquiredRef.current || !hasSentJoinRef.current) return;
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: cameraOffNow ? "camera-off" : "camera-on", room, from: openPeerIdRef.current }));
    initialCameraStateSentRef.current = true;
  };

  /** Same as maybeSendInitialCameraState above, for mute. */
  const maybeSendInitialMuteState = (mutedNow: boolean) => {
    if (initialMuteStateSentRef.current) return;
    if (!mediaAcquiredRef.current || !hasSentJoinRef.current) return;
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: mutedNow ? "mute" : "unmute", room, from: openPeerIdRef.current }));
    initialMuteStateSentRef.current = true;
  };

  const replaceVideoTrackInPeers = (track: MediaStreamTrack | null) => {
    Object.values(peerConnections()).forEach((conns) => {
      conns.forEach((conn) => {
        const pc: RTCPeerConnection | undefined = conn.peerConnection;
        if (!pc) return;
        // Matched on the transceiver, not the sender's current track: after
        // replaceTrack(null) the sender's track is null, so `s.track?.kind` never matches it
        // again and every later swap silently no-ops for that peer, for ever (A4).
        const transceiver = pc
          .getTransceivers()
          .find((t) => (t.sender.track?.kind ?? t.receiver.track?.kind) === "video");
        const sender = transceiver?.sender ?? pc.getSenders().find((s) => s.track?.kind === "video");
        if (!sender) return;
        // Re-assert the cap after the swap. applyVideoQualityCap otherwise only ever runs from
        // the call.on("stream") handlers, i.e. once per connection at setup -- so every later
        // track swap (screen share start/stop, camera device change) left the new track running
        // on whatever the browser defaulted to.
        sender
          .replaceTrack(track)
          // Drop the cached stamp first: replaceTrack keeps the SAME sender object, so the
          // skip-if-unchanged check in applyVideoQualityCapToPc would otherwise treat this as a
          // no-op and never re-assert the cap on the swapped-in track.
          .then(() => {
            // Nothing to cap on a cleared sender — this is the screen-share-stop-with-no-camera
            // path, where the track is deliberately null.
            if (!track) return;
            appliedStampRef.current.delete(sender);
            return applyVideoQualityCapToPc(pc);
          })
          // Surfaced, not swallowed: a failed swap leaves this peer seeing the wrong thing
          // while the UI says otherwise, which is exactly what needs to be visible (V6).
          .catch((e) => {
            console.error("[media] video track swap failed for a peer", e);
            setMediaLinkError(
              "Could not switch your camera for everyone — some participants may still see the previous source. Use Retry.",
            );
          });
      });
    });
  };

  /** Freshly installed tracks (DSP rebuild, re-acquire, watchdog fallback) are always
   * born enabled=true regardless of the user's current mute choice -- getUserMedia and
   * MediaStreamAudioDestinationNode both ignore it. Call this on every track about to
   * replace a live sender so a muted participant is never silently un-muted by an
   * unrelated audio-pipeline event. Reads isMutedRef rather than isMuted directly since
   * every caller here is an async closure outside React's render cycle. */
  const applyMuteState = (track: MediaStreamTrack | null) => {
    if (track) track.enabled = !isMutedRef.current;
  };

  /** Finds a peer connection's sender for a given media kind without depending on that
   * sender's CURRENT track -- `pc.getSenders().find(s => s.track?.kind === kind)` is a
   * one-way door: once replaceTrack(null) runs, sender.track is null, s.track?.kind can
   * never match "audio"/"video" again, and every later swap silently no-ops for that
   * peer forever (reachable from the DSP watchdog, the noise-cancellation re-acquire
   * fallback, and screen-share stop). A transceiver's receiver.track is a different
   * object that replaceTrack never touches and is fixed at transceiver creation, so its
   * kind is a stable anchor for the paired sender regardless of what's been swapped
   * through it since. Same technique webrtc-adapter (vendored inside peerjs, this app's
   * signaling layer) uses for the identical problem. */
  const findSenderByKind = (pc: RTCPeerConnection, kind: "audio" | "video"): RTCRtpSender | undefined =>
    pc.getTransceivers().find((t) => t.receiver.track.kind === kind)?.sender;

  const replaceAudioTrackInPeers = (track: MediaStreamTrack | null) => {
    // Every audio track peers receive passes through here, which makes this the one place
    // that can guarantee a fresh one arrives muted when the user is muted. Tracks are born
    // enabled, and the DSP rebuild, the AudioContext watchdog and screen-share audio each
    // install one with no user action and no change in the toolbar — which is precisely how
    // mute failed open while the icon still showed the mic crossed out (A1, A2, A12).
    if (track) track.enabled = !isMutedRef.current;
    outgoingAudioTrackRef.current = track;
    Object.values(peerConnections()).forEach((conns) => {
      conns.forEach((conn) => {
        const pc: RTCPeerConnection | undefined = conn.peerConnection;
        if (!pc) return;
        // findSenderByKind is anchored on the receiver's track, not the sender's current one —
        // the same A4 problem replaceVideoTrackInPeers guards against: after replaceTrack(null)
        // the sender's track is null, so matching on it would silently no-op every later swap
        // for that peer, forever, which is a permanently muted participant with nothing
        // reporting it.
        const sender = findSenderByKind(pc, "audio");
        if (!sender) return;
        // Surfaced, not swallowed: a failed swap leaves this peer hearing the wrong source
        // while the UI says otherwise, which is exactly what needs to be visible (V6).
        sender.replaceTrack(track).catch((e) => {
          console.error("[media] audio track swap failed for a peer", e);
          setMediaLinkError(
            "Could not switch your microphone for everyone — some participants may still hear the previous source. Use Retry.",
          );
        });
      });
    });
  };

  /** Like replaceAudioTrackInPeers, but a no-op while a "Screen + audio" share is live -- peers
   *  must keep hearing the mixed screen-share track until stopScreenShare() explicitly restores
   *  mic audio. DSP/watchdog recovery still updates localStreamRef as normal, so the eventual
   *  restore in stopScreenShare picks up whatever the freshest processed mic track is. */
  const pushMicAudioToPeers = (track: MediaStreamTrack | null) => {
    if (screenShareAudioActiveRef.current) return;
    replaceAudioTrackInPeers(track);
  };

  /** Tears down both DSP stages and the shared context. Safe to call repeatedly. */
  const teardownDspChain = () => {
    if (signalCheckTimerRef.current !== null) {
      window.clearTimeout(signalCheckTimerRef.current);
      signalCheckTimerRef.current = null;
    }
    micCutMonitorStopRef.current?.(); micCutMonitorStopRef.current = null;
    // Stage cleanups disconnect their nodes; the context is ours to close afterwards.
    rnnoiseCleanupRef.current?.(); rnnoiseCleanupRef.current = null;
    enhanceCleanupRef.current?.(); enhanceCleanupRef.current = null;
    dspContextRef.current?.close().catch(() => {});
    dspContextRef.current = null;
  };

  /**
   * "DSP graph is dead, get real audio back to peers" recovery, used by the AudioContext
   * watchdog below when the context state is genuinely lost.
   */
  const fallBackToRawAudio = async (deadCtx: AudioContext, raw: MediaStream | null, reason: string) => {
    dspLog.error(`${reason} — falling back to unprocessed audio`);
    recordAudioEvent("dsp-fallback-raw");
    const restored = raw ? await enableNativeNoiseSuppressionFallback(raw) : false;

    // A concurrent reapplyAudioDsp could have already committed a newer, healthy chain
    // during the await above (the fallback's applyConstraints+poll) -- don't clobber it.
    if (deadCtx !== dspContextRef.current) return;

    // Retire the dead context now rather than leaving it dangling: without this it can fire
    // onstatechange again later (e.g. suspended -> closed) and re-enter the watchdog.
    teardownDspChain();
    // Flag the loss so the visibilitychange effect below rebuilds the chain once this
    // (likely backgrounded) tab comes back to the foreground -- otherwise this is
    // permanent for the rest of the call. Cleared by commitDspChain on the next build.
    dspLostRef.current = true;

    // The fix: peers were still holding the track from this now-dead context's destination
    // node, which only outputs silence. Get audio back to them regardless of whether native
    // suppression could be restored on top -- that's a bonus, not a precondition.
    const rawAudioTrack = raw?.getAudioTracks()[0] ?? null;
    applyMuteState(rawAudioTrack);
    pushMicAudioToPeers(rawAudioTrack);
    // Otherwise the log still describes the dead chain for the rest of the call: nc=on and no
    // speech time. Raw against raw can never read as a cut: nothing processes it now.
    audioReporterRef.current?.setContext({ nc: false, voiceEq: false });
    if (raw) micCutMonitorStopRef.current = startMicMeter(raw, raw);
    if (rawAudioTrack) {
      localStreamRef.current = new MediaStream([
        ...(localStreamRef.current?.getVideoTracks() ?? []),
        rawAudioTrack,
      ]);
      attachSpeakerAnalyser("__local__", localStreamRef.current);
      refreshLocalRecordingSource();
    }

    // voiceEnhancement was torn down by teardownDspChain() above too -- report it
    // failed rather than leaving the store's last-known "active" value in place
    // (setAudioDspStatus/the store only ever shallow-merges partial updates).
    //
    // Only report a stage as fallback-native/failed if it was actually requested --
    // this context/watchdog exists whenever EITHER stage is on, so a user running with
    // only voice enhancement (noise cancellation off) would otherwise see "enhanced
    // noise suppression stopped" for a feature they never enabled, and vice versa. The
    // staleness guard above already confirms this is still the current chain, so the
    // live prefs refs correctly describe what THIS context was built for.
    setAudioDspStatus({
      rnnoise: noiseCancellationRef.current ? (restored ? "fallback-native" : "failed") : "disabled",
      voiceEnhancement: voiceEnhancementRef.current ? "failed" : "disabled",
      nativeSuppression: restored,
    });
  };

  /**
   * Late-failure watchdog. Ordering protects us at setup time, but an AudioContext can
   * be suspended *after* it was running (backgrounded tab, autoplay policy, device
   * change) — and by then native suppression has already been dropped. This is the one
   * case ordering cannot cover, so it is where the fallback genuinely earns its place.
   */
  const attachDspContextWatchdog = (ctx: AudioContext) => {
    // Read through a function so TypeScript doesn't narrow `state` across the await —
    // `resume()` mutates it, which narrowing can't see.
    const stateOf = (): AudioContextState => ctx.state;

    ctx.onstatechange = async () => {
      if (ctx !== dspContextRef.current) return;   // stale context from a previous chain
      if (stateOf() === "running") return;
      if (stateOf() === "closed") return;          // ordinary teardown

      dspLog.warn(`rnnoise: context ${stateOf()} — attempting resume`);
      recordAudioEvent("dsp-suspended", { state: stateOf() });
      try {
        await ctx.resume();
        if (stateOf() === "running") {
          dspLog.info("rnnoise: context resumed, chain intact");
          recordAudioEvent("dsp-resumed");
          return;
        }
      } catch { /* fall through to the fallback */ }

      await fallBackToRawAudio(ctx, rawStreamRef.current, "rnnoise: LOST — context could not be resumed");
    };
  };

  /**
   * Logs input vs output peak once, a few seconds in: the one line that shows audio is
   * *flowing* rather than merely wired up.
   *
   * Log only, never a fallback. The noise gate outputs exact silence whenever the person is
   * quiet, so silent output here does not prove a crash; when 3286eeb7 acted on it, it switched
   * noise cancellation off in most sessions of the 2026-11 calls. A really dead chain shows in
   * the per-minute [audio-health] line as mic_cut close to mic_speech.
   */
  const scheduleSignalCheck = (rawStream: MediaStream, processedStream: MediaStream) => {
    signalCheckTimerRef.current = window.setTimeout(async () => {
      signalCheckTimerRef.current = null;
      const [input, output] = await Promise.all([measurePeak(rawStream), measurePeak(processedStream)]);
      dspLog.info(formatSignalCheck(input, output));
    }, 5000);
  };

interface DspChainResult {
  stream: MediaStream;
  ctx: AudioContext | null;
  cleanupRnnoise: (() => void) | null;
  cleanupVoice: (() => void) | null;
  rnnoise: DspStatus;
  voiceEnhancement: DspStatus;
  nativeSuppression: boolean;
  sampleRate: number;
  channelCount: number;
}

/**
 * Builds the outgoing audio chain on top of `rawStream`. Deliberately writes to NO
 * shared ref or store — it only constructs local resources and reports what it built.
 *
 * Why: React StrictMode double-invokes the acquisition effect in dev, so two calls to
 * this function can be in flight at once. If this function committed straight to
 * `dspContextRef`/the cleanup refs/`audioDspStatus` as it went, whichever run finished
 * first would have its live AudioContext closed out from under it by the second run's
 * `teardownDspChain()`, and whichever finished last would win regardless of which one
 * was actually still wanted — exactly the "wasm loaded twice, context closed mid-setup,
 * wrong final status" failure this comment is here to prevent a regression of. The
 * caller commits the result via `commitDspChain` only after confirming, via the
 * generation counter, that no newer call has started since.
 */
/**
 * The End Session confirmation, in one place because the desktop bar and the phone's More menu
 * both raise it and must not drift apart on an irreversible action.
 *
 * It names the document erasure explicitly. `confirmExit` appends the count and the prompt to
 * download, but only when the room holds something — and a lawyer ending a session should be
 * told what ending it destroys whether or not anything is in the list at that instant.
 */
const END_SESSION_TITLE = "End session for all?";
const END_SESSION_BODY =
  "This will immediately end the session for every participant, and close off this room's " +
  "documents — nobody will be able to open them afterwards. This cannot be undone.";

const buildDspChain = async (
  rawStream: MediaStream,
  prefs: { noiseCancellation: boolean; voiceEnhancement: boolean },
): Promise<DspChainResult> => {
  const settings = rawStream.getAudioTracks()[0]?.getSettings();
  dspLog.info(
    `mic granted — ${settings?.sampleRate ?? "?"}Hz ${settings?.channelCount ?? "?"}ch ` +
      `native-ns=${settings?.noiseSuppression ?? "?"} aec=${settings?.echoCancellation ?? "?"} ` +
      `agc=${settings?.autoGainControl ?? "?"}`,
  );

  let stream = rawStream;
  let rnnoise: DspStatus = "disabled";
  let eq: DspStatus = "disabled";
  let cleanupRnnoise: (() => void) | null = null;
  let cleanupVoice: (() => void) | null = null;

  const ctx = (prefs.noiseCancellation || prefs.voiceEnhancement)
    ? new AudioContext({ sampleRate: 48000 })
    : null;

  if (prefs.noiseCancellation && ctx) {
    const result = await applyRnnoiseToStream(stream, ctx);
    stream = result.stream;
    cleanupRnnoise = result.cleanup;
    rnnoise = result.status;
  }

  // Normally the acquisition constraint already turned native suppression off (that is
  // the only point Chrome honours it), so there is nothing to do here — checking first
  // avoids a redundant applyConstraints call that Chrome ignores and that would log a
  // misleading "KEPT ON" warning about a state that was never on.
  //
  // The live drop below still matters for the mid-call toggle turning RNNoise back ON,
  // where re-acquiring would drop the mic, and for browsers that do honour live changes.
  if (rnnoise === "active" && readsNativeNoiseSuppression(rawStream)) {
    await dropNativeNoiseSuppression(rawStream);
  } else if (rnnoise !== "active" && prefs.noiseCancellation) {
    // Reaching here with native suppression already off (e.g. a mid-call rebuild after
    // RNNoise previously succeeded and dropped it) would otherwise leave the stream with
    // NEITHER suppressor running -- the exact state buildAudioConstraint.ts documents as
    // unreachable. A bare warning isn't enough; actually try to restore it live before
    // returning. The caller (reapplyAudioDsp) re-acquires as a last resort if this fails.
    const restored = await enableNativeNoiseSuppressionFallback(rawStream);
    rnnoise = restored ? "fallback-native" : "failed";
  }

  if (prefs.voiceEnhancement && ctx) {
    const result = await applyVoiceEnhancementToStream(stream, ctx);
    stream = result.stream;
    cleanupVoice = result.cleanup;
    eq = result.status;
  }

  return {
    stream,
    ctx,
    cleanupRnnoise,
    cleanupVoice,
    rnnoise,
    voiceEnhancement: eq,
    nativeSuppression: readsNativeNoiseSuppression(rawStream),
    sampleRate: settings?.sampleRate ?? 48000,
    channelCount: settings?.channelCount ?? 1,
  };
};

/**
 * Wraps buildDspChain for the one call site that can't just keep the old chain on
 * failure (initial acquisition -- there is no old chain yet). `new AudioContext(...)`
 * inside buildDspChain can throw synchronously (unsupported sample rate, an exhausted
 * context quota -- see AudioContextPool), and an unwrapped throw here used to reject the
 * whole acquisition promise, landing in the generic catch and reporting "Could not
 * access camera or microphone" even though both were already granted -- the call then
 * proceeded with no local media at all, everyone connected receive-only.
 *
 * Falls back to both stages off, which skips AudioContext creation entirely inside
 * buildDspChain, so this cannot fail for the same reason -- joining with unprocessed
 * audio beats not joining with any local media. Reports "failed" (not "disabled") for
 * whichever stage(s) were actually requested, so the status/badge stay honest and so
 * the caller's own "neither suppressor running" rescue (checking `rnnoise !== "active"`)
 * still fires when noise cancellation specifically was requested.
 */
const buildDspChainSafe = async (
  stream: MediaStream,
  prefs: { noiseCancellation: boolean; voiceEnhancement: boolean },
  context: string,
): Promise<DspChainResult> => {
  try {
    return await buildDspChain(stream, prefs);
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    dspLog.error(
      `${context}: DSP chain setup failed (${reason}) — joining with unprocessed audio`,
    );
    const fallback = await buildDspChain(stream, { noiseCancellation: false, voiceEnhancement: false });
    if (prefs.noiseCancellation) fallback.rnnoise = "failed";
    if (prefs.voiceEnhancement) fallback.voiceEnhancement = "failed";
    return fallback;
  }
};

  /** Discards a build that lost the race — releases only what it created itself, never
   * touching a shared ref, since a newer build may already own them. */
  const discardStaleDspChain = (built: DspChainResult) => {
    dspLog.warn("toggle/acquire: superseded by a newer run — discarding");
    built.cleanupRnnoise?.();
    built.cleanupVoice?.();
    built.ctx?.close().catch(() => {});
    built.stream.getAudioTracks().forEach((t) => t.stop());
  };

  /** Writes a winning build's result into the shared refs and status store. Only ever
   * called after confirming, via `dspRunIdRef`, that no newer build has started since. */
  const commitDspChain = (built: DspChainResult, rawStream: MediaStream) => {
    dspContextRef.current = built.ctx;
    rnnoiseCleanupRef.current = built.cleanupRnnoise;
    enhanceCleanupRef.current = built.cleanupVoice;
    // Every successful build, initial or rebuilt, commits through here -- this is the
    // one place that can confidently say the chain is no longer in the "lost" state
    // the watchdog may have flagged.
    dspLostRef.current = false;
    if (built.ctx) attachDspContextWatchdog(built.ctx);

    setAudioDspStatus({
      rnnoise: built.rnnoise,
      voiceEnhancement: built.voiceEnhancement,
      nativeSuppression: built.nativeSuppression,
    });
    logPipelineSummary(
      {
        rnnoise: built.rnnoise,
        voiceEnhancement: built.voiceEnhancement,
        nativeSuppression: built.nativeSuppression,
        updatedAt: Date.now(),
      },
      built.sampleRate,
      built.channelCount,
    );
    scheduleSignalCheck(rawStream, built.stream);

    watchMicTrack(rawStream.getAudioTracks()[0] ?? null);
    audioReporterRef.current?.setContext({
      nc: built.rnnoise === "active",
      voiceEq: built.voiceEnhancement === "active",
    });
    micCutMonitorStopRef.current?.();
    micCutMonitorStopRef.current = built.ctx ? startMicMeter(rawStream, built.stream) : null;
  };

  const startMicMeter = (raw: MediaStream, processed: MediaStream) =>
    startDspCutMonitor(raw, processed, {
      // Ten-second windows, so a cut reaches the log within seconds rather than a minute.
      summaryEveryMs: 10_000,
      onSummary: (summary) => audioReporterRef.current?.onMicCut(summary),
    });

  /** OS-level mute, a Bluetooth handover or an unplugged headset all surface here first. */
  const watchMicTrack = (track: MediaStreamTrack | null) => {
    micTrackUnwatchRef.current?.();
    micTrackUnwatchRef.current = null;
    if (!track) return;
    const onMute = () => recordAudioEvent("mic-track-muted");
    const onUnmute = () => recordAudioEvent("mic-track-unmuted");
    const onEnded = () => {
      recordAudioEvent("mic-track-ended");
      void moveToAvailableMic("unplugged", track.getSettings().deviceId);
    };
    track.addEventListener("mute", onMute);
    track.addEventListener("unmute", onUnmute);
    track.addEventListener("ended", onEnded);
    // A track on the browser's "default" entry follows the system's choice, so plugging a mic back in
    // moved the call onto it mid-sentence with a gap. Reopening the same mic by its own id pins it.
    if (followsSystemDefault(track.getSettings().deviceId)) void moveToAvailableMic("pinned");
    micTrackUnwatchRef.current = () => {
      track.removeEventListener("mute", onMute);
      track.removeEventListener("unmute", onUnmute);
      track.removeEventListener("ended", onEnded);
    };
  };

  /**
   * Keeps the call's microphone working when the one in use is unplugged, by moving to the
   * system's current mic and saying so. When the user reports "my mic stopped after I unplugged my
   * headset" or "the audio dropped when I plugged it back in", this is where that lands.
   */
  const moveToAvailableMic = async (reason: "pinned" | "unplugged", goneId?: string) => {
    if (teardownRef.current) return;
    const prefs = { noiseCancellation: noiseCancellationRef.current, voiceEnhancement: voiceEnhancementRef.current };
    for (let attempt = 0; attempt < 2; attempt++) {
      // The system can take a moment to pick its next default after an unplug.
      if (attempt === 1) await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      const devices = (await navigator.mediaDevices?.enumerateDevices().catch(() => null)) ?? [];
      const id = realMicId(devices, goneId);
      if (!id) break;
      if (await switchMicrophoneRef.current(id, prefs)) {
        recordAudioEvent("mic-switched", { reason });
        if (reason === "unplugged") {
          const label = devices.find((d) => d.deviceId === id)?.label;
          showAlert(label ? `Microphone disconnected. Now using ${label}.` : "Microphone disconnected. Switched to another microphone.", "info");
        }
        return;
      }
      if (reason === "pinned") return;
    }
    if (reason === "unplugged") showAlert("Microphone disconnected. Plug one in, then pick it in Settings.", "warning");
  };

  const recordAudioEvent = (e: AudioEventKind, d?: AudioEventData, peerId?: string) => {
    audioEventsRef.current?.record(e, d, peerId);
    recordDiag("audio", e, peerId, d);
  };

  /**
   * Rebuilds the DSP chain mid-call from the retained raw stream — no second
   * `getUserMedia`, so the mic never drops and no permission prompt reappears.
   *
   * Before this existed the in-session settings dialog discarded its result entirely,
   * so toggling noise cancellation during a call did nothing at all.
   */
  const reapplyAudioDsp = async (prefs: {
    noiseCancellation: boolean;
    voiceEnhancement: boolean;
  }) => {
    const raw = rawStreamRef.current;
    if (!raw) return;

    const runId = ++dspRunIdRef.current;

    dspLog.info(
      `toggle: rnnoise=${prefs.noiseCancellation ? "on" : "off"} ` +
        `eq=${prefs.voiceEnhancement ? "on" : "off"} — rebuilding from retained raw stream`,
    );

    // Build-before-break: capture the OLD chain's teardown ingredients now, before anything
    // overwrites the refs, so the currently-live track keeps feeding peers for the whole time
    // the replacement is being built. Do NOT call teardownDspChain() here — that would silence
    // the still-live old chain before the new one exists, which is exactly the audible-gap bug
    // this rewrite fixes. Retiring these only happens after a new chain is safely swapped in
    // (see the `retireOldChain()` calls below).
    const previousStream = localStreamRef.current;
    const oldCtx = dspContextRef.current;
    const oldRnnoiseCleanup = rnnoiseCleanupRef.current;
    const oldEnhanceCleanup = enhanceCleanupRef.current;
    const oldSignalTimer = signalCheckTimerRef.current;
    const retireOldChain = () => {
      if (oldSignalTimer !== null) window.clearTimeout(oldSignalTimer);
      oldRnnoiseCleanup?.();
      oldEnhanceCleanup?.();
      oldCtx?.close().catch(() => {});
    };

    // Turning RNNoise off leaves this stream with no suppression at all, because it was
    // acquired with native suppression off on the assumption RNNoise would carry it.
    // Try to restore it live first — Chrome ignores that, so fall back to a full
    // re-acquire, which is the only thing Chrome honours.
    if (!prefs.noiseCancellation && !readsNativeNoiseSuppression(raw)) {
      const restored = await enableNativeNoiseSuppressionFallback(raw);
      if (!restored) {
        dspLog.warn("toggle: live restore refused — re-acquiring mic to regain suppression");
        // Bounded retry: the first attempt assumes two concurrent opens of the same physical
        // mic are possible. If the device refuses that, the second attempt stops the old
        // handle first and waits out Chrome's ~200ms exclusive device-close lock (the same
        // 300ms convention DeviceSettingsDialog already uses for this exact browser behavior)
        // before trying again -- retrying immediately would just reproduce the same race. Both
        // attempts are guarded: an earlier version left the second one unguarded, so a device
        // that was simply busy (not gone) turned into an unhandled rejection and permanent,
        // unsignaled silence for every peer.
        let reacquired: MediaStream | null = null;
        let lastErr: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            if (attempt === 1) {
              // Audio only -- raw's video track is the same object still attached to every
              // peer's sender via localStreamRef.current, and stopping it here would freeze
              // the camera for everyone instead of just releasing the stale mic handle.
              raw.getAudioTracks().forEach((t) => t.stop());
              await new Promise<void>((resolve) => setTimeout(resolve, 300));
              dspLog.warn("toggle: concurrent re-acquire refused — retrying after stop + 300ms settle");
            }
            reacquired = await navigator.mediaDevices.getUserMedia({
              video: false,
              audio: buildAudioConstraint({ micDeviceId, forceNativeSuppression: true }),
            });
          } catch (err: unknown) {
            lastErr = err;
          }
        }

        if (!reacquired) {
          // `raw` is already stopped above -- there is no live source left anywhere. The
          // previously-committed chain's destination-node output track is still attached to
          // every peer's sender but is now permanently silent, since its Web Audio source read
          // from `raw`. Nothing left to recover here; make sure the user actually finds out.
          if (runId !== dspRunIdRef.current) {
            // A newer run already started (or finished) while we were retrying -- let it own
            // the outcome instead of clobbering its state with our stale failure.
            dspLog.warn("toggle: mic re-acquire failed on a superseded run — discarding silently");
            return;
          }

          const reason = lastErr instanceof Error ? lastErr.name : String(lastErr);
          dspLog.error(`toggle: mic re-acquire failed twice (${reason}) — outgoing audio is now silent`);

          teardownDspChain();
          pushMicAudioToPeers(null);
          rawStreamRef.current = null;
          localStreamRef.current = new MediaStream(localStreamRef.current?.getVideoTracks() ?? []);
          attachSpeakerAnalyser("__local__", localStreamRef.current);
          refreshLocalRecordingSource();

          setAudioDspStatus({ rnnoise: "failed", voiceEnhancement: "failed", nativeSuppression: false });

          showAlert(
            "Your microphone could not be reconnected and you are no longer sending audio to " +
              "other participants. Rejoin the call to restore your microphone.",
            "danger",
          );
          return;
        }

        if (runId !== dspRunIdRef.current) {
          reacquired.getTracks().forEach((t) => t.stop());
          return;
        }
        // Preserve the existing video track — this re-grab is audio-only, so the camera
        // is untouched and must not be dropped from the outgoing stream.
        const video = localStreamRef.current?.getVideoTracks() ?? [];
        const merged = new MediaStream([...video, ...reacquired.getAudioTracks()]);
        const rebuilt = await buildDspChain(merged, prefs);
        if (runId !== dspRunIdRef.current) {
          discardStaleDspChain(rebuilt);
          // rebuilt.stream's audio track is a different object than reacquired's raw track
          // when DSP is active — discardStaleDspChain only stops the former, so the newly
          // opened hardware mic would otherwise leak open.
          reacquired.getTracks().forEach((t) => t.stop());
          return;
        }
        const newAudioTrack = rebuilt.stream.getAudioTracks()[0] ?? null;
        applyMuteState(newAudioTrack);
        pushMicAudioToPeers(newAudioTrack);
        rawStreamRef.current = merged;
        localStreamRef.current = rebuilt.stream;
        attachSpeakerAnalyser("__local__", rebuilt.stream);
        refreshLocalRecordingSource();
        commitDspChain(rebuilt, merged);
        retireOldChain();
        // Audio only -- raw's video track lives on in `merged`/localStreamRef.current
        // and every peer's sender, so stopping it here would freeze the camera for
        // everyone instead of just releasing the now-unused old mic track.
        raw.getAudioTracks().forEach((t) => t.stop());
        dspLog.info("toggle: re-acquired with native suppression on");
        return;
      }
    }

    let built: DspChainResult;
    try {
      built = await buildDspChain(raw, prefs);
    } catch (err: unknown) {
      // The old chain is still live and correctly attached to peers — nothing to redo, and
      // its status already truthfully describes what's currently being heard.
      const reason = err instanceof Error ? err.message : String(err);
      dspLog.error(`toggle: failed to build replacement chain, keeping current audio (${reason})`);
      return;
    }

    if (runId !== dspRunIdRef.current) {
      discardStaleDspChain(built);
      return;
    }

    // buildDspChain already tried a live restore and lost -- last resort before this
    // rebuild would otherwise commit with NEITHER suppressor running. Mirrors the
    // initial-acquisition rescue (the .then() above) but without ever exposing the
    // unprotected `built` chain: the OLD chain (still live, still attached to peers)
    // is left completely untouched until this rescue either succeeds or gives up.
    if (prefs.noiseCancellation && built.rnnoise !== "active" && !built.nativeSuppression) {
      dspLog.warn("toggle: rnnoise unrecoverable live — re-acquiring mic with suppression forced on");
      discardStaleDspChain(built);

      const retryId = ++dspRunIdRef.current;
      let reacquired: MediaStream | null = null;
      try {
        reacquired = await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: buildAudioConstraint({ micDeviceId, forceNativeSuppression: true }),
        });
      } catch (err: unknown) {
        dspLog.error(
          `toggle: rescue re-acquire failed (${err instanceof Error ? err.name : String(err)}) ` +
            "— keeping current (still-protected) audio",
        );
      }
      if (!reacquired || retryId !== dspRunIdRef.current) {
        reacquired?.getTracks().forEach((t) => t.stop());
        // Old chain is left running exactly as it was -- nothing was ever exposed unprotected.
        return;
      }

      const video = localStreamRef.current?.getVideoTracks() ?? [];
      const merged = new MediaStream([...video, ...reacquired.getAudioTracks()]);
      // rnnoise is known broken for this raw stream -- retrying it would just fail again.
      const rebuilt = await buildDspChain(merged, {
        noiseCancellation: false,
        voiceEnhancement: prefs.voiceEnhancement,
      });
      if (retryId !== dspRunIdRef.current) {
        discardStaleDspChain(rebuilt);
        reacquired.getTracks().forEach((t) => t.stop());
        return;
      }
      // buildDspChain reports "disabled" for a stage it was never asked to run, which is
      // right for a genuine user preference but wrong here -- this rebuild forced RNNoise
      // off only because it just failed. Reporting the real reason keeps the on-screen
      // indicator honest (amber "running on browser suppression" instead of no badge at
      // all), matching the AudioContext watchdog's own convention for the same situation.
      rebuilt.rnnoise = "fallback-native";

      const rescuedTrack = rebuilt.stream.getAudioTracks()[0] ?? null;
      applyMuteState(rescuedTrack);
      pushMicAudioToPeers(rescuedTrack);
      rawStreamRef.current = merged;
      localStreamRef.current = rebuilt.stream;
      attachSpeakerAnalyser("__local__", rebuilt.stream);
      refreshLocalRecordingSource();
      commitDspChain(rebuilt, merged);
      retireOldChain();
      // Audio only -- same reasoning as the restore-native path above: raw's video track
      // is the one already committed via `merged`/localStreamRef.current and attached to
      // every peer, so a full stop() here would freeze it instead of just releasing the
      // now-unused old mic track.
      raw.getAudioTracks().forEach((t) => t.stop());
      dspLog.info("toggle: rescued with native suppression forced on");
      return;
    }

    const audioTrack = built.stream.getAudioTracks()[0] ?? null;
    applyMuteState(audioTrack);
    pushMicAudioToPeers(audioTrack);
    localStreamRef.current = built.stream;
    attachSpeakerAnalyser("__local__", built.stream);
    refreshLocalRecordingSource();
    commitDspChain(built, raw);

    retireOldChain();
    // Stop only the superseded processed tracks — never the raw capture, which the
    // next rebuild still needs.
    if (previousStream && previousStream !== built.stream && previousStream !== raw) {
      previousStream.getAudioTracks().forEach((t) => { if (t !== audioTrack) t.stop(); });
    }

    const senderCount = Object.values(peerRef.current?.connections ?? {})
      .reduce<number>((n, conns) => n + (conns as unknown[]).length, 0);
    dspLog.info(`toggle: track swapped in ${senderCount} peer sender(s), analyser reattached`);
  };
  // Re-assigned every render so the long-lived visibilitychange listener below always
  // calls the CURRENT closure -- reapplyAudioDsp itself captures render-scoped values
  // (e.g. micDeviceId) and is redefined every render, unlike the refs above it closes over.
  reapplyAudioDspRef.current = reapplyAudioDsp;

  /**
   * Moves the call to the camera picked in Settings. The old camera keeps sending until the new
   * one is open, so a camera that won't open changes nothing. While a screen is shared, peers keep
   * the screen; stopping the share sends them this camera, which it reads from localStreamRef.
   */
  const switchCamera = async (deviceId: string): Promise<boolean> => {
    const track = await openCamera(deviceId, isCameraOffRef.current);
    if (!track) return false;
    const previous = localStreamRef.current?.getVideoTracks() ?? [];
    for (const stream of new Set([localStreamRef.current, rawStreamRef.current])) {
      if (!stream) continue;
      stream.getVideoTracks().forEach((t) => stream.removeTrack(t));
      stream.addTrack(track);
    }
    if (!screenTrackRef.current) {
      replaceVideoTrackInPeers(track);
      const preview = localVideoRef.current;
      if (preview && localStreamRef.current) {
        // Same stream object with a new track in it: reassigning makes the element pick it up.
        preview.srcObject = null;
        preview.srcObject = localStreamRef.current;
        preview.play().catch(console.warn);
      }
    }
    refreshLocalRecordingSource();
    previous.forEach((t) => { if (t !== track) t.stop(); });
    return true;
  };

  /**
   * Moves the call to the microphone picked in Settings, through the same noise chain the current
   * one runs, with mute kept. Mirrors reapplyAudioDsp's re-acquire path: the old mic keeps sending
   * until the new chain is swapped in, so a mic that won't open changes nothing.
   */
  const switchMicrophone = async (
    deviceId: string,
    prefs: { noiseCancellation: boolean; voiceEnhancement: boolean },
  ): Promise<boolean> => {
    const runId = ++dspRunIdRef.current;
    const opened = await openMicrophone(deviceId, prefs.noiseCancellation);
    if (!opened) return false;
    if (runId !== dspRunIdRef.current) {
      opened.getTracks().forEach((t) => t.stop());
      return true;
    }

    const raw = rawStreamRef.current;
    const oldCtx = dspContextRef.current;
    const oldRnnoiseCleanup = rnnoiseCleanupRef.current;
    const oldEnhanceCleanup = enhanceCleanupRef.current;
    const oldSignalTimer = signalCheckTimerRef.current;

    const video = localStreamRef.current?.getVideoTracks() ?? [];
    const merged = new MediaStream([...video, ...opened.getAudioTracks()]);
    let rebuilt: DspChainResult;
    try {
      rebuilt = await buildDspChain(merged, prefs);
    } catch (err: unknown) {
      dspLog.error(`switch mic: chain build failed, keeping current mic (${err instanceof Error ? err.message : String(err)})`);
      opened.getTracks().forEach((t) => t.stop());
      return false;
    }
    if (runId !== dspRunIdRef.current) {
      discardStaleDspChain(rebuilt);
      opened.getTracks().forEach((t) => t.stop());
      return true;
    }

    const audioTrack = rebuilt.stream.getAudioTracks()[0] ?? null;
    applyMuteState(audioTrack);
    pushMicAudioToPeers(audioTrack);
    rawStreamRef.current = merged;
    localStreamRef.current = rebuilt.stream;
    attachSpeakerAnalyser("__local__", rebuilt.stream);
    refreshLocalRecordingSource();
    commitDspChain(rebuilt, merged);
    if (oldSignalTimer !== null) window.clearTimeout(oldSignalTimer);
    oldRnnoiseCleanup?.();
    oldEnhanceCleanup?.();
    oldCtx?.close().catch(() => {});
    // Audio only: the video track lives on in `merged` and every peer's sender.
    raw?.getAudioTracks().forEach((t) => t.stop());
    dspLog.info("switch mic: new microphone swapped in");
    return true;
  };
  switchMicrophoneRef.current = switchMicrophone;

  // Starts sharing the user's screen with everyone in the call, from the share-screen button
  // choices "Screen only" and "Screen + audio". It fails when the browser cannot capture a
  // screen or permission is refused, and the user reports that sharing does not start, or
  // that the shared screen looks blurry or unreadable to others.
  const startScreenShare = async (withAudio: boolean) => {
    if (!canCaptureDisplay()) {
      showAlert("This browser cannot share a screen. Present a document instead.", "warning");
      return;
    }
    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        // Its own budget, not the camera's: at 640x360 a shared document was unreadable. See
        // buildScreenShareConstraint for why 15 fps keeps the larger size from stuttering.
        video: buildScreenShareConstraint(),
        audio: withAudio,
      });
      const captureSettings = describeCaptureSettings(displayStream);
      if (captureSettings) {
        recordDiag("media", "screen-capture-settings", undefined, {
          ...captureSettings,
          requested: `${SCREEN_CAPTURE_WIDTH}x${SCREEN_CAPTURE_HEIGHT}@${SCREEN_CAPTURE_FRAME_RATE}`,
        });
      }
      const screenTrack = displayStream.getVideoTracks()[0];
      // Tells the encoder this is a still document, not a moving face — the opposite hint from
      // the camera's "motion" (see applyVideoQualityCapToPc for the matching bitrate/degradation
      // profile switch).
      screenTrack.contentHint = "text";
      screenTrackRef.current = screenTrack;
      cameraStreamRef.current = localStreamRef.current;

      replaceVideoTrackInPeers(screenTrack);

      const screenAudioTrack = withAudio ? displayStream.getAudioTracks()[0] : undefined;
      if (screenAudioTrack) {
        // Mix system audio with the presenter's own mic rather than replacing it --
        // replacing left peers unable to hear the presenter speak over the share at all.
        screenAudioTrackRef.current = screenAudioTrack;
        const micTrack = localStreamRef.current?.getAudioTracks()[0];
        const ctx = new AudioContext();
        const destination = ctx.createMediaStreamDestination();
        // Built from the SAME live mic track object toggleMute flips .enabled on --
        // muting still silences this side of the mix with no changes needed there.
        const micSource = micTrack
          ? ctx.createMediaStreamSource(new MediaStream([micTrack]))
          : null;
        const sysSource = ctx.createMediaStreamSource(new MediaStream([screenAudioTrack]));
        micSource?.connect(destination);
        sysSource.connect(destination);
        screenShareMixCtxRef.current = ctx;
        screenShareMixCleanupRef.current = () => {
          try { micSource?.disconnect(); } catch { /* already disconnected */ }
          try { sysSource.disconnect(); } catch { /* already disconnected */ }
        };
        const mixedTrack = destination.stream.getAudioTracks()[0];
        screenShareOutgoingAudioTrackRef.current = mixedTrack;
        replaceAudioTrackInPeers(mixedTrack);
        screenShareAudioActiveRef.current = true;
      }

      setIsSharingScreen(true);
      setSpotlightPeerId(openPeerIdRef.current);

      sendSignal({
        type: "screen-share-start",
        room,
        from: openPeerIdRef.current,
        displayName,
      });
      screenTrack.onended = () => stopScreenShare();
    } catch (err: unknown) {
      if (err instanceof Error && err.name !== "NotAllowedError") {
        showAlert("Screen sharing failed. Check browser permissions.", "warning");
      }
    }
  };

  const confirmStopScreenShare = async () => {
    const confirmed = await showConfirm(
      "Stop screen sharing?",
      "Everyone in the session will stop seeing your screen.",
      "Stop sharing",
      "Keep sharing"
    );
    if (confirmed) stopScreenShare();
  };

  const stopScreenShare = () => {
    const screenTrack = screenTrackRef.current;
    screenTrackRef.current = null;

    // Replace before stopping, and replace unconditionally.
    //
    // Stopping first left every sender holding an ended track for the duration of the async
    // replaceTrack — a visible freeze or black on receivers (V5). And the restore used to be
    // gated on `if (cameraTrack)`, so with no camera at all — audio-only, no-media, or a
    // session where acquisition failed and the user continued — the branch was skipped and
    // every peer kept the *stopped screen track*: the frozen last frame of a privileged
    // consultation, for the rest of the session, while the app showed "not sharing" (V4).
    // Passing null clears the sender instead, which is why the helper accepts it.
    replaceVideoTrackInPeers(localStreamRef.current?.getVideoTracks()[0] ?? null);
    screenTrack?.stop();

    if (screenShareAudioActiveRef.current) {
      // Stops the raw system-audio capture -- previously nothing held a reference to it
      // at all, so it leaked (OS capture indicator stayed lit) until the whole call ended.
      screenAudioTrackRef.current?.stop();
      screenAudioTrackRef.current = null;
      screenShareMixCleanupRef.current?.();
      screenShareMixCleanupRef.current = null;
      screenShareMixCtxRef.current?.close().catch(() => {});
      screenShareMixCtxRef.current = null;
      // Cleared so dial()/the answer path fall back to the ordinary mic track for
      // anyone who joins after the share ends.
      screenShareOutgoingAudioTrackRef.current = null;
      replaceAudioTrackInPeers(localStreamRef.current?.getAudioTracks()[0] ?? null);
      screenShareAudioActiveRef.current = false;
    }
    // The display stream's own audio track. Nothing stopped it, so "Screen + audio" kept
    // capturing system audio after the share ended — the capture indicator stayed on and the
    // user had no way to tell.
    screenAudioTrackRef.current?.stop();
    screenAudioTrackRef.current = null;

    cameraStreamRef.current = null;
    setIsSharingScreen(false);
    setSpotlightPeerId(null);

    sendSignal({
      type: "screen-share-stop",
      room,
      from: openPeerIdRef.current,
    });
  };

  /** Key for the local mic inside the recording mix, namespaced away from peer ids. */
  const LOCAL_MIX_KEY = "__local__";

  /**
   * Wires one remote participant's audio into the recording.
   *
   * Safe to call for a peer already in the mix (no-op) and for one with no live audio
   * track. The same `createMediaStreamSource` on a remote stream already drives the
   * speaking indicator (`attachSpeakerAnalyser`), so this path is proven.
   */
  const addPeerToRecordingMix = (peerId: string, stream: MediaStream) => {
    const mix = recordingMixRef.current;
    if (!mix) return;
    // Replace rather than skip when the peer is already in the mix. A peer that drops and
    // re-dials mid-recording arrives with a NEW MediaStream; keeping the old source would
    // hold a dead track and silently drop their voice for the rest of the recording —
    // exactly the failure this mix was built to prevent, one level down.
    removePeerFromRecordingMix(peerId);
    if (!stream.getAudioTracks().some((t) => t.readyState === "live")) return;
    try {
      const source = mix.context.createMediaStreamSource(stream);
      source.connect(mix.destination);
      mix.sources.set(peerId, source);
    } catch (e) {
      // Non-fatal: one participant missing from the recording beats losing the recording.
      console.warn("[recording] could not add peer audio", peerId, e);
    }
  };

  /**
   * Re-points the recording at the CURRENT local mic.
   *
   * `localStreamRef.current` is not stable for the life of a call: the acquisition effect
   * rebuilds it (recovery retry, device change, audio-only fallback) and stops the tracks
   * it replaces. A mix that captured the old track at recording start would then hold a
   * dead one — the lawyer's own voice silently vanishing from the recording partway
   * through, which is worse than not recording at all.
   *
   * INVARIANT: call this after every assignment to `localStreamRef.current` while a
   * recording may be in progress. It is a no-op when nothing is recording.
   */
  const refreshLocalRecordingSource = () => {
    const mix = recordingMixRef.current;
    if (!mix) return;

    const existing = mix.sources.get(LOCAL_MIX_KEY);
    if (existing) {
      try { existing.disconnect(); } catch { /* already disconnected */ }
      mix.sources.delete(LOCAL_MIX_KEY);
    }

    const tracks = localStreamRef.current?.getAudioTracks() ?? [];
    if (!tracks.some((t) => t.readyState === "live")) return;
    try {
      const source = mix.context.createMediaStreamSource(new MediaStream(tracks));
      source.connect(mix.destination);
      mix.sources.set(LOCAL_MIX_KEY, source);
    } catch (e) {
      console.warn("[recording] could not attach local mic", e);
    }
  };

  /** Removes a participant from the recording when they leave, so the graph does not
   *  retain a dead source for the rest of the session. */
  const removePeerFromRecordingMix = (peerId: string) => {
    const mix = recordingMixRef.current;
    const source = mix?.sources.get(peerId);
    if (!mix || !source) return;
    try { source.disconnect(); } catch { /* already disconnected */ }
    mix.sources.delete(peerId);
  };

  const startRecording = async () => {
    // Recording is screen capture of the room, so it inherits getDisplayMedia's desktop-only
    // support. The button is hidden where this is false; this catches any other caller.
    if (!canCaptureDisplay()) {
      showAlert("This browser cannot record — recording needs a desktop browser.", "warning");
      return;
    }
    try {
      onRecordingReady?.(null);
      recordingChunksRef.current = [];
      hasUnsavedRecordingRef.current = false;

      // Video only. Audio is mixed explicitly below from the peer connections instead of
      // being taken from tab capture, because tab audio is what the page is *playing* —
      // i.e. the remote participants' voices coming out of the <video> elements. Capturing
      // both would record every remote voice twice, a beat apart, which is worse than the
      // bug it replaces.
      //
      // `preferCurrentTab` is Chromium-only and absent from the DOM typings; on Firefox and
      // Safari it is ignored and the user picks the tab from the normal source picker.
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
        preferCurrentTab: true,
      } as DisplayMediaStreamOptions & { preferCurrentTab?: boolean });
      recordingDisplayStreamRef.current = displayStream;

      const AudioCtx =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      const audioContext = new AudioCtx();
      recordingAudioContextRef.current = audioContext;

      const destination = audioContext.createMediaStreamDestination();
      const videoTrack = displayStream.getVideoTracks()[0];
      recordingMixRef.current = { context: audioContext, destination, sources: new Map() };

      // Local mic. A muted mic is a *disabled* track, which feeds silence rather than
      // disappearing, so a muted stretch records as silence — which is what a reviewer
      // needs to see. Goes through the same helper the re-acquisition path uses, so there
      // is one definition of how the mic joins the mix.
      refreshLocalRecordingSource();

      // Every remote participant already in the room. Peers arriving or leaving mid-recording
      // are handled by addPeerToRecordingMix / removePeerFromRecordingMix.
      streamRegistryRef.current.forEach((stream, peerId) => {
        addPeerToRecordingMix(peerId, stream);
      });

      if (recordingMixRef.current.sources.size === 0) {
        showAlert("No audio source available — recording video only.", "warning");
      }

      const combinedStream = new MediaStream([
        videoTrack,
        ...destination.stream.getAudioTracks(),
      ]);

      // MP4 first. A WebM from MediaRecorder is written without a duration in its header —
      // it is a live stream, and the length is only known once recording stops — so QuickTime,
      // Windows' default player and most phones either refuse it or play it unseekable. MP4
      // with H.264/AAC is the format those players actually open, which is the whole point of
      // handing a lawyer a file.
      //
      // Support is genuinely conditional (Chrome 126+, Safari; Firefox still records WebM
      // only), so the WebM entries remain as a fallback rather than being replaced — a
      // recording in a format the browser can produce beats no recording at all. The saved
      // file's extension follows the blob's real type, so a fallback is still named honestly.
      const mimeTypes = [
        "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
        "video/mp4;codecs=avc1,mp4a",
        "video/mp4",
        "video/webm;codecs=vp9,opus",
        "video/webm;codecs=vp8,opus",
        "video/webm",
      ];
      // Construct, do not merely ask. `isTypeSupported` is advisory and some browsers answer
      // for a container they cannot actually mux — Firefox accepts no MP4 at all, and a
      // constructor that throws after `getDisplayMedia` has already prompted leaves the user
      // sharing their screen with nothing recording, which is exactly what recording "behaving
      // like screen sharing" looks like. Falling through to the next candidate makes a
      // too-optimistic answer cost nothing.
      let recorder: MediaRecorder | null = null;
      let selectedMimeType = "";
      for (const mime of mimeTypes) {
        if (!MediaRecorder.isTypeSupported(mime)) continue;
        try {
          recorder = new MediaRecorder(combinedStream, { mimeType: mime });
          selectedMimeType = mime;
          break;
        } catch {
          // Claimed support, refused the construction. Try the next one.
        }
      }

      if (!recorder) {
        showAlert("This browser cannot record the session.", "danger");
        // Release the capture. Without this the screen stays shared — the picker has already
        // been accepted by the time we get here — and the only way out is the browser's own
        // stop control, which is not obvious that it is needed.
        displayStream.getTracks().forEach((t) => t.stop());
        audioContext.close();
        return;
      }

      mediaRecorderRef.current = recorder;

      // Said at the start, not at download. Firefox cannot record MP4 at all, so its file is a
      // WebM that Windows' player and QuickTime will not open — worth knowing while there is
      // still time to switch browsers, rather than after an hour of privileged consultation.
      // Keyed off what was actually negotiated, never a user-agent sniff, so it stops being
      // shown the moment Firefox ships MP4.
      const isWebm = !selectedMimeType.includes("mp4");
      if (isWebm) {
        showAlert(
          "This browser records to .webm, which some media players cannot open. " +
            "Chrome or Safari produce a .mp4.",
          "warning",
        );
      }
      // The clock the file itself does not keep: MediaRecorder writes its header before the
      // length is knowable.
      const startedAt = Date.now();

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) recordingChunksRef.current.push(e.data);
      };

      recorder.onstop = () => {
        const blob = new Blob(recordingChunksRef.current, { type: selectedMimeType });
        recordingChunksRef.current = [];
        // A zero-length blob means nothing was captured; don't claim there is a recording
        // to save, or leaving would warn about a file that doesn't exist.
        hasUnsavedRecordingRef.current = blob.size > 0;
        mediaRecorderRef.current = null;

        // MediaRecorder writes the header before the recording has a length, so neither
        // container states one: WebM omits Duration, MP4 writes a moov full of zeros ahead of
        // its fragments. Both make the player guess, which is the scrub bar finishing early.
        // Patched here rather than at download so the blob the room holds is already correct;
        // returns the original on anything it cannot parse.
        const ready = blob.size > 0 ? patchRecordingDuration(blob, Date.now() - startedAt) : Promise.resolve(blob);
        void ready
          .catch(() => blob)
          .then((finalBlob) => {
            onRecordingReady?.(finalBlob);
            recordingStopResolveRef.current?.();
            recordingStopResolveRef.current = null;
          });
      };

      recorder.onerror = (e) => {
        showAlert(`Recording error: ${e.error}`, "danger");
        stopRecording();
      };

      recorder.start(1000);
      onRecordingChange?.(true);
      logSessionEvent(room, "session.recording_started");
      // Tell the room. Cooperative by nature — a modified client could record silently and
      // nothing can stop screen capture anyway — so this is disclosure, never a guarantee.
      sendSignal({
        type: "recording-start",
        room,
        from: openPeerIdRef.current,
      });

      displayStream.getVideoTracks()[0].onended = stopRecording;
    } catch (err: unknown) {
      // Release anything already acquired. `getDisplayMedia` prompts before most of what
      // follows can fail, so a throw after that point left the screen genuinely shared with
      // nothing recording it — the user sees a sharing indicator, no file appears, and the
      // only way out is the browser's own stop control.
      recordingDisplayStreamRef.current?.getTracks().forEach((t) => t.stop());
      recordingDisplayStreamRef.current = null;
      recordingAudioContextRef.current?.close().catch(() => {});
      recordingAudioContextRef.current = null;
      recordingMixRef.current = null;
      mediaRecorderRef.current = null;

      if (err instanceof Error && err.name !== "NotAllowedError") {
        // Not necessarily permissions: an unsupported container fails here too, and blaming
        // permissions sends the user to fix something that was never wrong.
        showAlert("Could not start recording in this browser.", "warning");
      }
    }
  };

  /**
   * Stops an in-progress recording and waits for the Blob to actually materialise.
   *
   * `MediaRecorder.stop()` is asynchronous — `onstop` fires on a later tick. Leaving the
   * room navigates away and unmounts everything, so without this await the recording is
   * destroyed somewhere between the click and the Blob existing. Resolves immediately when
   * nothing is recording.
   */
  const finalizeRecording = (): Promise<void> => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === "inactive") return Promise.resolve();
    return new Promise<void>((resolve) => {
      // Bounded: if onstop never fires we must not wedge the leave button forever.
      const timer = window.setTimeout(resolve, 3000);
      recordingStopResolveRef.current = () => {
        window.clearTimeout(timer);
        resolve();
      };
      stopRecording();
    });
  };

  /**
   * Every exit from the room goes through here so an unsaved recording can never be
   * silently discarded by navigation. Finalises first, then folds a warning into the
   * existing confirmation rather than stacking a second dialog on top of it.
   */
  const confirmExit = async (title: string, body: string, confirmLabel: string) => {
    await finalizeRecording();
    const warning = hasUnsavedRecordingRef.current
      ? " You have a recording that has not been downloaded yet — leaving discards it, and it cannot be recovered."
      : "";
    // Composed in the parent, which is where the document list is. Empty only when the room
    // holds nothing this leaver could lose — the lawyer is warned too now that ending the
    // session erases the documents, where previously they were the one person it stayed
    // silent for.
    return showConfirm(title, `${body}${warning}${documentExitNote ?? ""}`, confirmLabel, "Cancel");
  };

  const stopRecording = () => {
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      recorder.stop();
      // Logged here rather than in `onstop` so a teardown that never fires onstop still
      // leaves a record that recording ended.
      logSessionEvent(room, "session.recording_stopped");
      sendSignal({
        type: "recording-stop",
        room,
        from: openPeerIdRef.current,
      });
    }

    recordingDisplayStreamRef.current?.getTracks().forEach((t) => t.stop());
    recordingDisplayStreamRef.current = null;

    // Release every source node before closing the context, so a peer that churned during
    // the recording cannot keep a node alive past it.
    if (recordingMixRef.current) {
      recordingMixRef.current.sources.forEach((source) => {
        try { source.disconnect(); } catch { /* already disconnected */ }
      });
      recordingMixRef.current = null;
    }

    if (recordingAudioContextRef.current) {
      recordingAudioContextRef.current.close();
      recordingAudioContextRef.current = null;
    }

    onRecordingChange?.(false);
  };

  // Published through the same presence socket as raise-hand. Late joiners do
  // not receive the current document (no replay), matching raise-hand's limits.
  useEffect(() => {
    if (!presentSenderRef) return;
    presentSenderRef.current = (doc: PresentedDoc | null) => {
      sendSignal(
        doc
          ? { type: "present-doc", room, from: openPeerIdRef.current, doc }
          : { type: "stop-present-doc", room, from: openPeerIdRef.current }
      );
    };
    return () => { presentSenderRef.current = null; };
  }, [presentSenderRef, room, socketRef, sendSignal]);

  // Same presence socket as present-doc, so opening the editor is room state rather
  // than one participant's local view.
  useEffect(() => {
    if (!sharedEditorSenderRef) return;
    sharedEditorSenderRef.current = (open: boolean) => {
      sendSignal({
        type: open ? "editor-open" : "editor-close",
        room,
        from: openPeerIdRef.current,
      });
    };
    return () => { sharedEditorSenderRef.current = null; };
  }, [sharedEditorSenderRef, room, socketRef, sendSignal]);

  const toggleRaiseHand = () => {
    const next = !handRaised;
    setHandRaised(next);
    sendSignal({
      type: next ? "raise-hand" : "lower-hand",
      room,
      from: openPeerIdRef.current,
    });
  };

  const admitPeer = (peerId: string) => {
    sendSignal({ type: "admit", room, to: peerId });
    setKnockRequests((prev) => prev.filter((r) => r.peerId !== peerId));
  };

  const denyPeer = (peerId: string) => {
    sendSignal({ type: "deny", room, to: peerId });
    setKnockRequests((prev) => prev.filter((r) => r.peerId !== peerId));
  };

  // Two-tone doorbell synthesized via Web Audio — no external file needed.
  const playKnockSound = () => {
    try {
      const ctx = new AudioContext();
      // Best-effort: gives the tone a chance to actually play when autoplay would
      // otherwise leave the context suspended. Not required for cleanup below --
      // the timeout closes the context either way.
      ctx.resume().catch(() => {});
      const tone = (freq: number, start: number, dur: number) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.25, start);
        gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
        osc.start(start);
        osc.stop(start + dur);
        return osc;
      };
      tone(784, ctx.currentTime, 0.35);        // G5
      tone(523.25, ctx.currentTime + 0.28, 0.5); // C5, ends ~0.78s after creation
      // Closed on a timer, not from `onended`: on a context the browser suspended (autoplay
      // policy) the oscillator never runs, so onended never fires and the context is never
      // closed. Browsers cap concurrent AudioContexts (~6 in Chrome), so after a handful of
      // knocks the constructor throws and the host's doorbell goes silent for the session (A15).
      window.setTimeout(() => { ctx.close().catch(() => {}); }, 1200);
    } catch {
      // AudioContext blocked in some environments — silently skip.
    }
  };

  // Play sound whenever a new knock request arrives.
  const knockCountRef = useRef(0);
  useEffect(() => {
    if (role !== "admin") return;
    if (knockRequests.length > knockCountRef.current) {
      playKnockSound();
      setKnockPanelHidden(false);
    }
    knockCountRef.current = knockRequests.length;
  }, [knockRequests.length, role]);

  // A MediaConnection sitting in peer.connections is not proof of a working link:
  // peerjs keeps the entry until it is explicitly closed, so a peer whose socket
  // died leaves a corpse behind. Treating that corpse as "already connected" is
  // what left a remote tile permanently black — the presence server re-announced
  // the peer (new-user), but the dedupe below skipped the re-dial. Reap the dead
  // ones and report whether any usable connection remains.
  /**
   * Connection health, direction and negotiation bookkeeping.
   *
   * The classification rule itself lives in Utils/peerLinkHealth.ts as a pure function so it can
   * be unit-tested -- it is the logic whose previous two-state version wedged a mesh pair
   * permanently, and that rule should not only be exercisable by assembling five people. See that
   * module's header for the full account of the bug.
   */
  // WeakMap: entries fall away with the connection, so there is nothing to clean up.
  const callMetaRef = useRef<WeakMap<MediaConnection, CallMeta>>(new WeakMap());

  const noteCall = (call: MediaConnection, dir: CallDirection): CallMeta => {
    const meta: CallMeta = { dir, createdAt: Date.now(), negotiated: false, disconnectedSince: null, answeredWithoutMedia: false };
    callMetaRef.current.set(call, meta);
    return meta;
  };

  /** Metadata for a connection, defaulting an unstamped one to a fresh inbound rather than
   *  instantly-dead, so it still gets a fair negotiation window. */
  const metaFor = (call: MediaConnection): CallMeta =>
    callMetaRef.current.get(call) ?? noteCall(call, "in");

  const classifyCall = (call: MediaConnection, now = Date.now()): CallHealth =>
    classifyCallHealth(call.peerConnection, metaFor(call), now);

  /** Media connections to a peer. Filtered to media so a data connection can't be mistaken
   *  for a call. */
  const connectionsTo = (peerId: string): MediaConnection[] =>
    (peerConnections()[peerId] ?? []).filter((c) => c.type === "media");

  /**
   * Close a connection without letting its teardown touch the roster or the tiles.
   *
   * Safe even for an established one: removeAllListeners drops our handlers first. And for the
   * un-negotiated case peerjs is safe by construction -- MediaConnection.close() returns early
   * when `!this.open`, and `_open` only becomes true in answer() or on receiving ANSWER, so an
   * unanswered inbound and an unanswered outbound both close SILENTLY, emitting nothing.
   */
  const discardCall = (call: MediaConnection, why: string) => {
    console.info(`[peer] discard ${metaFor(call).dir}bound → ${call.peer}: ${why}`);
    try { call.removeAllListeners?.(); } catch { /* already detached */ }
    try { call.close(); } catch (e) { console.debug("call already closed", e); }
  };

  const reapDeadConnectionsTo = (peerId: string) => {
    for (const call of connectionsTo(peerId)) {
      if (classifyCall(call) === "dead") discardCall(call, "dead");
    }
  };

  /** Best health across every connection to this peer. `excluding` matters for the incoming-call
   *  glare guard: peerjs registers a just-arrived MediaConnection into peer.connections BEFORE
   *  emitting "call", so without excluding it, every incoming call would see itself. */
  const healthTo = (peerId: string, excluding?: MediaConnection): CallHealth | "none" => {
    let connecting = false;
    for (const call of connectionsTo(peerId)) {
      if (call === excluding) continue;
      const h = classifyCall(call);
      if (h === "connected") return "connected";
      if (h === "connecting") connecting = true;
    }
    return connecting ? "connecting" : "none";
  };

  /**
   * Live outbound senders sharing this device's uplink and CPU. Counted from real peer
   * connections rather than the roster, which can list participants whose connection isn't up.
   *
   * Counts "connecting" alongside "connected": a handshake in flight is about to become a
   * sender, and flapping the encoding tier as each peer completes would re-stamp every encoder
   * mid-join. Shares classifyCall with the dial logic, so the encoder's peer count and the dial
   * decisions can never disagree.
   */
  const liveVideoPeerCount = () =>
    Object.keys(peerRef.current?.connections ?? {}).filter((id) => healthTo(id) !== "none").length;

  /**
   * Proactively caps outgoing video quality instead of leaving it entirely to Chrome's internal
   * bandwidth/CPU governor, which we watched throttle resolution unevenly and unpredictably once
   * several simultaneous mesh connections were active. `degradationPreference:
   * "maintain-framerate"` favors staying smooth over staying sharp -- the actual complaint was
   * choppiness, not softness.
   *
   * This is the ONLY place that writes sender encoding parameters. setParameters replaces the
   * whole encodings object rather than merging into it, so a second writer elsewhere would
   * silently drop whatever this one set.
   */
  const applyVideoQualityCapToPc = async (pc: RTCPeerConnection | null | undefined) => {
    if (!pc) return;
    const peerCount = liveVideoPeerCount();
    const cameraProfile = computeVideoEncodingProfile({ peerCount });
    const screenProfile = computeScreenShareEncodingProfile({ peerCount });
    // Serialized, not Promise.all: each getParameters() hands back a single-use transaction id,
    // and concurrent writes to the same sender make all but one of them stale.
    for (const sender of pc.getSenders().filter((s) => s.track?.kind === "video")) {
      // A sender currently carrying the screen-share track gets the screen profile instead of
      // the camera one -- screenTrackRef's set/null ordering around every replaceTrack call
      // (see startScreenShare/stopScreenShare) already guarantees this is correct at the exact
      // moment a track swap resolves, with no extra state needed.
      const isScreenShare = screenTrackRef.current !== null && sender.track === screenTrackRef.current;
      const profile = isScreenShare ? screenProfile : cameraProfile;
      // Skip a sender that's already running these exact parameters. Without this, the
      // roster-change effect below re-stamps EVERY existing connection's live encoder on every
      // join or leave in the room, even when nothing about the encoding actually changed -- a
      // real, unnecessary risk on a live connection (setParameters resolving cleanly doesn't
      // guarantee the browser's encoder recovers cleanly from the reconfiguration; a receiver can
      // go silently black with no error on either side). Only a genuine parameter change should
      // ever touch an existing sender.
      //
      // Compared on values rather than profile.label on purpose -- see appliedStampRef's comment:
      // 3-peer and 4-peer camera profiles carry different labels but identical parameters, so a
      // label comparison reconfigured every encoder in the room when the 4th participant joined.
      const stamp = encodingParamsKey(profile);
      const previousStamp = appliedStampRef.current.get(sender);
      if (previousStamp === stamp) continue;
      console.info(`[video-profile] re-stamping sender for a live connection: ${previousStamp ?? "(none)"} → ${stamp} (${profile.label})`);

      // Casts needed: a stray legacy `@types/webrtc` package in node_modules redeclares
      // RTCRtpSender.getParameters() with an older signature that lacks `encodings`, and its
      // stricter RTCRtpEncodingParameters (requiring `rid`, optional in the real spec) merges
      // with the correct lib.dom.d.ts one, so a plain `{}` no longer satisfies it either.
      const params = sender.getParameters() as RTCRtpSendParameters;
      params.encodings = params.encodings?.length ? params.encodings : ([{}] as RTCRtpEncodingParameters[]);
      params.encodings[0].maxBitrate = profile.maxBitrateBps;
      params.encodings[0].scaleResolutionDownBy = profile.scaleResolutionDownBy;
      params.degradationPreference = profile.degradationPreference;
      try {
        await sender.setParameters(params);
        appliedStampRef.current.set(sender, stamp);
      } catch (e) {
        console.warn("⚠️ could not apply video quality cap", e);
      }
    }
  };

  /** Called once a call's RTCPeerConnection is guaranteed to have senders attached (right when
   *  its remote stream arrives). */
  const applyVideoQualityCap = (call: MediaConnection) => {
    void applyVideoQualityCapToPc(call.peerConnection);
  };

  // Peer count is an input to the profile, so every join and leave has to restamp the senders
  // that were already up. Without this a 1:1 call that grows to four keeps every pre-existing
  // connection encoding at the 1:1 profile, and only the newly-dialed ones get the reduced one.
  useEffect(() => {
    Object.values(peerRef.current?.connections ?? {}).forEach((conns) => {
      (conns as MediaConnection[]).forEach((conn) => {
        void applyVideoQualityCapToPc(conn.peerConnection);
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remotePeerIds]);

  /**
   * How long the non-initiating side of a pair waits for the deterministic initiator's call
   * before dialing anyway.
   *
   * Raised from 3000ms. That value assumed a bare ~1s PeerJS LAN handshake, but the initiator's
   * dial is gated behind getUserMedia plus the RNNoise WASM DSP chain, which routinely exceeds
   * 3s -- the answering path's own waitForLocalStream budgets 6s (30 x 200ms) for exactly that.
   * So the non-initiator self-promoted *while the initiator was still acquiring its camera*, on
   * essentially every late join, which is what produced the glare collisions in the first place.
   *
   * The value is no longer load-bearing now that peer.on("call") resolves collisions
   * deterministically -- a lost race costs one wasted offer rather than a wedged pair -- but
   * there is no reason to keep provoking it.
   */
  const GLARE_SELF_PROMOTION_MS = 7000;

  /** Floor between dials to one peer, so the sweep, new-user, room-participants and
   *  peer.on("open") can all call callPeerIfReady freely without stacking offers. */
  const REDIAL_MIN_INTERVAL_MS = 2500;

  /** Gap between successive signaling actions — dials AND answers alike. One client's single
   *  PeerJS socket carries every mesh peer's handshake, so firing them in the same tick is what
   *  turns a lossy link into a synchronized multi-peer stall instead of one isolated slow
   *  connection. See `signalPacer.ts` for why both directions share one clock. */
  const DIAL_STAGGER_MS = 200;

  /**
   * The one clock every signaling-initiating action passes through: outgoing dials, the
   * reconciliation sweep's re-dials, and inbound answers. Created once per mount; `cancelAll`
   * on teardown guarantees nothing fires into a destroyed peer.
   */
  const signalPacerRef = useRef<SignalPacer | null>(null);
  if (signalPacerRef.current === null) {
    signalPacerRef.current = createSignalPacer({ spacingMs: DIAL_STAGGER_MS });
  }
  const pace = (fn: () => void) => signalPacerRef.current?.pace(fn);
  const lastDialAtRef = useRef<Map<string, number>>(new Map());
  /** Peer ids this client has itself used. A fresh uuid is minted per peer rebuild, so without
   *  this the reconciliation sweep would happily dial a former self that the presence server
   *  hasn't reaped yet. */
  const ownPeerIdsRef = useRef<Set<string>>(new Set());
  /** The connection currently representing each peer, for identity-guarded teardown. */
  const activeCallRef = useRef<Map<string, MediaConnection>>(new Map());
  /** Re-dial bookkeeping for the reconciliation sweep: attempt counts and per-peer backoff. */
  const redialAttemptsRef = useRef<Map<string, number>>(new Map());
  const redialNotBeforeRef = useRef<Map<string, number>>(new Map());
  // Set the first time this session shows the "having trouble connecting" toast, so a second or
  // third stuck peer in the same call doesn't repeat it. Resets naturally on remount -- a new
  // call session always gets a fresh sessionRetryKey from SessionPage, same invariant stuckPeerIds
  // itself already relies on.
  const stuckNetworkToastShownRef = useRef(false);
  /** Receive-only stand-in, so a peer can still be dialed when local media failed entirely.
   *  Lazily initialised because useRef evaluates its argument on every render -- same pattern
   *  as statsEnabledRef above -- and a discarded MediaStream is otherwise allocated every time
   *  this component re-renders. */
  const emptyStreamRef = useRef<MediaStream | null>(null);
  if (emptyStreamRef.current === null) emptyStreamRef.current = new MediaStream();

  const cancelSelfPromotion = (peerId: string) => {
    const t = selfPromotionTimersRef.current.get(peerId);
    if (t) { clearTimeout(t); selfPromotionTimersRef.current.delete(peerId); }
  };

  /** Unlike cancelSelfPromotion, clears every pending glare timer -- for unmount and peer
   *  rebuild, where the glare-ownership decision baked into each one (frozen at schedule time
   *  under the old peer identity) is no longer valid and must not fire blind. */
  const cancelAllSelfPromotions = () => {
    selfPromotionTimersRef.current.forEach((t) => clearTimeout(t));
    selfPromotionTimersRef.current.clear();
  };

  /**
   * Our own ICE state listeners. There were previously ZERO of these in the app --
   * connectionState was read only from edge-triggered roster handlers, so a connection that
   * died between roster events died silently and permanently.
   *
   * addEventListener, not the on* properties: peerjs's Negotiator owns
   * pc.oniceconnectionstatechange and reassigns those properties during cleanup, which would
   * clobber a property handler. Listeners registered this way survive that and die with the pc,
   * so there is nothing to unsubscribe.
   */
  const attachPcWatchdog = (peerId: string, call: MediaConnection) => {
    const pc = call.peerConnection;
    if (!pc) return;
    // One new RTCPeerConnection generation starts here, for both directions (dial and answer) --
    // reset the diagnostics clock and candidate tallies so a redial/rebuild isn't judged against
    // a stale connection's age or candidate inventory. See beginConnectionGeneration.
    beginConnectionGeneration(peerId);

    // Candidate-level diagnostics. The stats poller can only read the *selected* pair, which by
    // definition exists only once a pair has already succeeded -- so without this, every failed
    // pair (the exact thing we need to explain) is invisible. Recording each candidate as it is
    // gathered is what distinguishes "we never gathered a reflexive candidate" from "we gathered
    // one and the pair still failed", and surfaces mDNS `.local` host candidates, which is the
    // signature of a same-office pair whose network blocks mDNS resolution.
    pc.addEventListener("icecandidate", (ev) => {
      recordIceCandidate(peerId, ev.candidate, "local");
    });
    pc.addEventListener("icecandidateerror", (ev) => {
      const e = ev as RTCPeerConnectionIceErrorEvent;
      // Fires per STUN server that failed to respond -- directly diagnostic for the STUN tier,
      // and silent in the UI today.
      recordDiag("ice", "candidate-error", peerId, {
        url: e.url,
        errorCode: e.errorCode,
        errorText: e.errorText,
      });
    });

    const onChange = () => {
      const meta = metaFor(call);
      const cs = pc.connectionState;
      const ice = pc.iceConnectionState;
      recordIceState(peerId, cs, ice);
      if (audioIceStateRef.current.get(peerId) !== ice) {
        audioIceStateRef.current.set(peerId, ice);
        recordAudioEvent("ice-state", { state: ice }, peerId);
      }
      if (cs === "connected" || ice === "connected" || ice === "completed") {
        meta.negotiated = true;
        meta.disconnectedSince = null;
        redialAttemptsRef.current.delete(peerId);
        redialNotBeforeRef.current.delete(peerId);
        setStuckPeerIds((prev) => (prev.has(peerId) ? new Set([...prev].filter((id) => id !== peerId)) : prev));
        setStuckVerdicts((prev) => (prev.has(peerId) ? new Map([...prev].filter(([id]) => id !== peerId)) : prev));
        return;
      }
      if (cs === "disconnected" || ice === "disconnected") {
        // Start the grace clock. classifyCall keeps this "connecting" for DISCONNECT_GRACE_MS so
        // a routine mobile blip self-heals untouched.
        meta.disconnectedSince ??= Date.now();
        console.info(`[peer] ${peerId} ICE disconnected — ${DISCONNECT_GRACE_MS}ms grace before re-dial`);
        // NOTE: pc.restartIce() is deliberately NOT called. peerjs installs no
        // onnegotiationneeded handler at all, so restartIce sets the needs-negotiation flag and
        // nothing ever creates the replacement offer -- a silent no-op. And hand-rolling a
        // re-offer is worse: Peer._handleMessage closes the connection outright on a second
        // OFFER carrying the same connectionId. Renegotiation is unsupported in this stack, so
        // recovery is close-and-fresh-dial, which the sweep performs once the grace expires.
        return;
      }
      if (cs === "failed" || ice === "failed") {
        // peerjs closes the call itself here, which fires our identity-guarded cleanup. The
        // roster row now survives that (see makeCleanupFor), so the sweep sees a gap on its next
        // tick and re-dials -- instead of the old behaviour where removeParticipant deleted the
        // row and the tile vanished with nothing left to reconnect it.
        console.warn(`[peer] ${peerId} ICE failed — sweep will re-dial`);
      }
    };
    pc.addEventListener("connectionstatechange", onChange);
    pc.addEventListener("iceconnectionstatechange", onChange);
  };

  /**
   * Teardown for one call, guarded on that call still being the peer's current one.
   *
   * Two things this deliberately does NOT do, both of which it used to:
   *
   * 1. It doesn't fire for a superseded connection. Closing a glare loser, or reaping a corpse,
   *    used to delete the tile of a peer we were in the middle of connecting to.
   * 2. It doesn't removeParticipant. The presence server owns the roster; a media failure is not
   *    a departure. peerjs closes the call itself on ICE "failed", so the old handler deleted the
   *    roster row on every transient failure and left nothing to re-dial from -- the tile simply
   *    vanished for the rest of the session. "user-left" and "room-participants" are now the only
   *    roster writers, which is what lets the reconciliation sweep find the gap and heal it.
   */
  const makeCleanupFor = (peerId: string, call: MediaConnection) => () => {
    if (activeCallRef.current.get(peerId) !== call) return;
    activeCallRef.current.delete(peerId);
    // Detached here too, not just on `user-left`: a media connection can die without a
    // departure, and the analyser then stayed wired to a dead stream while the 100ms poller
    // kept reading it, once per abandoned peer id (A16).
    removeSpeakerAnalyser(peerId);
    setRemotePeerIds((ids) => ids.filter((id) => id !== peerId));
    setPeers((prev) => { const next = { ...prev }; delete next[peerId]; return next; });
    pendingPeerIdsRef.current.delete(peerId);
    removePeerFromRecordingMix(peerId);
    streamRegistryRef.current.delete(peerId);
    setStreamedPeerIds((prev) => {
      if (!prev.has(peerId)) return prev;
      const next = new Set(prev);
      next.delete(peerId);
      return next;
    });
    // This fires on ANY connection close (ICE failure, ungraceful drop, sweep-discard),
    // not just a real departure -- the "user-left" presence path already does this, but
    // a peer whose connection dies without a matching presence message otherwise left
    // this node wired to a now-dead stream forever. Idempotent: safe even if a real
    // departure message later calls this again for the same peerId.
    removeSpeakerAnalyser(peerId);
  };

  /** Wire our own state listeners onto a peer connection. See attachPcWatchdog below. */
  const registerCall = (peerId: string, call: MediaConnection, dir: CallDirection) => {
    noteCall(call, dir);
    activeCallRef.current.set(peerId, call);
    attachPcWatchdog(peerId, call);
    call.on("stream", (remoteStream: MediaStream) => {
      metaFor(call).negotiated = true;
      redialAttemptsRef.current.delete(peerId);
      redialNotBeforeRef.current.delete(peerId);
      setStuckPeerIds((prev) => (prev.has(peerId) ? new Set([...prev].filter((id) => id !== peerId)) : prev));
      setStuckVerdicts((prev) => (prev.has(peerId) ? new Map([...prev].filter(([id]) => id !== peerId)) : prev));
      applyVideoQualityCap(call);
      attachStream(peerId, remoteStream);
    });
    call.on("close", makeCleanupFor(peerId, call));
    setPeers((prev) => ({ ...prev, [peerId]: call }));
    setRemotePeerIds((ids) => Array.from(new Set([...ids, peerId])));
  };

  const dial = (peerId: string, stream: MediaStream, batchInfo?: DialBatchInfo) => {
    if (!peerRef.current) return; // torn down/rebuilt while a self-promotion timer was pending
    // Re-read live, same reasoning as waitForLocalStream's `fresh` below: `stream` here may have
    // been captured up to DIAL_STAGGER_MS or GLARE_SELF_PROMOTION_MS ago, and a DSP rebuild in
    // the meantime stops the old tracks -- dialing with them hands PeerJS an already-ended track
    // and the peer hears silence with no error.
    const liveStream = localStreamRef.current ?? stream;
    // Mirrors the screenTrackRef special case below for video: during a with-audio
    // share, everyone already connected is hearing the mixed track (see
    // startScreenShare), not the raw mic -- without this, anyone freshly dialed here
    // would diverge and hear only the presenter's mic instead.
    const audioTracks = screenShareOutgoingAudioTrackRef.current
      ? [screenShareOutgoingAudioTrackRef.current]
      : liveStream.getAudioTracks();
    const callStream = screenTrackRef.current
      ? new MediaStream([screenTrackRef.current, ...audioTracks])
      : liveStream;
    const call = peerRef.current.call(peerId, callStream);
    if (!call) return; // peerjs returns undefined while its signaling socket is down
    lastDialAtRef.current.set(peerId, Date.now());
    recordDial(peerId, "outgoing", {
      screenShare: !!screenTrackRef.current,
      ...(batchInfo ? { batchId: batchInfo.batchId, batchSize: batchInfo.batchSize } : {}),
    });
    call.on("error", (err: Error) => {
      console.error("🛑 outgoing call err", peerId, err);
      recordPeerError(peerId, `outgoing call: ${err.message}`);
    });
    registerCall(peerId, call, "out");
  };

  /**
   * Deterministic initiator, same pattern as mlsChatSocket.ts's establishGroup(): only the
   * lexicographically smaller peer id dials, the other side waits to receive the call instead.
   * Without this, both sides can independently decide to call each other in the same narrow
   * window before either one's connection is visible to the other -- confirmed in production via
   * chrome://webrtc-internals, where a single browser ended up with two separate, simultaneous,
   * live connections to the SAME peer (one dialed out, one received) for every other participant
   * in a 3-person call, roughly doubling real mesh encode/bandwidth load.
   *
   * The waiting side isn't left stuck if the initiator never calls: after
   * GLARE_SELF_PROMOTION_MS with nothing connected, it dials anyway, and peer.on("call") now
   * resolves the resulting collision deterministically rather than deadlocking on it.
   *
   * The health check here is the load-bearing change. It used to be `hasLiveConnectionTo`, which
   * counted never-negotiated connections as live forever -- so once a pair glared, every
   * subsequent trigger (new-user, room-participants, the sweep) no-oped and the tile stayed
   * black for the whole session. "connecting" is now time-bounded, so waiting is always finite.
   */
  const callPeerIfReady = (peerId: string, stream: MediaStream, batchInfo?: DialBatchInfo) => {
    if (!peerId || peerId === openPeerIdRef.current || ownPeerIdsRef.current.has(peerId)) return;
    if (!peerRef.current || !peerReadyRef.current) { pendingPeerIdsRef.current.add(peerId); return; }

    reapDeadConnectionsTo(peerId);
    const health = healthTo(peerId);
    if (health === "connected" || health === "connecting") return;
    if (selfPromotionTimersRef.current.has(peerId)) return; // already waiting on this one

    const last = lastDialAtRef.current.get(peerId) ?? 0;
    if (Date.now() - last < REDIAL_MIN_INTERVAL_MS) return;

    // Note the deliberately opposite default from peer.on("call"): with no id of our own yet we
    // dial anyway, because the safe fallback is whichever action makes progress. On the answer
    // side that is "answer"; here it is "dial". Both err toward a connection existing.
    if (!openPeerIdRef.current || weOwnTheOffer(openPeerIdRef.current, peerId)) {
      // Who wins the offer is a purely app-level decision, invisible to webrtc-internals — and
      // a standoff here (both sides waiting) is a failure mode that looks identical to a NAT
      // problem from the transport layer alone. Recording both sides of the branch is what
      // makes the two distinguishable after the fact.
      recordDiag("signal", "glare-won", peerId, { ownId: openPeerIdRef.current });
      pace(() => dial(peerId, stream, batchInfo));
      return;
    }
    recordDiag("signal", "glare-deferred", peerId, {
      ownId: openPeerIdRef.current,
      selfPromoteInMs: GLARE_SELF_PROMOTION_MS,
    });
    const timer = setTimeout(() => {
      selfPromotionTimersRef.current.delete(peerId);
      if (healthTo(peerId) === "none") {
        recordDiag("signal", "glare-self-promoted", peerId);
        pace(() => dial(peerId, stream, batchInfo));
      }
    }, GLARE_SELF_PROMOTION_MS);
    selfPromotionTimersRef.current.set(peerId, timer);
  };

  /**
   * Spaces a batch of dials out instead of firing them all in the same tick.
   *
   * PeerJS opens exactly one signaling WebSocket per client, and every OFFER/CANDIDATE for
   * every mesh peer that client dials is serialized onto that single TCP stream. Joining a room
   * with N existing peers used to fire all N dials synchronously -- fine on a good link, but on
   * a weak/distant one, TCP head-of-line blocking means one lost segment can stall every queued
   * message, not just one peer's -- producing exactly the reported symptom (several connections
   * stuck on "Connecting..." together, worse the more people are already in the room). Spacing
   * dials by DIAL_STAGGER_MS costs a few hundred ms of total spread, negligible next to
   * GLARE_SELF_PROMOTION_MS (7s), and touches nothing about the tie-break or backoff logic.
   *
   * `batchId`/`batchSize` are recorded on each dial (see `dial()` -> `recordDial`) purely for
   * diagnostics: the next retest's export can show whether staggering actually reduced
   * clustered `disconnected` events, rather than staying a plausible-but-unmeasured guess.
   */
  const staggerDials = (ids: string[], stream: MediaStream, source: string) => {
    if (ids.length === 0) return;
    const batchInfo: DialBatchInfo = { batchId: `${source}-${Date.now()}`, batchSize: ids.length };
    ids.forEach((peerId) => {
      pace(() => {
        // Re-checked at run time, not schedule time: a peer can leave, connect by another path,
        // or the room can tear down entirely while this action sits in the queue.
        if (teardownRef.current) return;
        callPeerIfReady(peerId, stream, batchInfo);
      });
    });
  };

  /** Snapshot-then-clear, so an id that callPeerIfReady legitimately re-adds (because
   *  peerReadyRef was still false) survives instead of being discarded by the clear. */
  const drainPendingPeers = (stream: MediaStream) => {
    // Media-less answers first: these are not merely undialled, they are wired up wrong and
    // stay silent for ever unless the connection is torn down and rebuilt (A5).
    //
    // Only worth doing once we actually have media to offer. This function is also called
    // from the acquisition-FAILURE path with an empty stream, where re-dialling would tear
    // down a working receive-only connection and rebuild one just as senderless — costing
    // the remote video that was flowing and gaining nothing.
    if (stream.getTracks().length > 0 && answeredWithoutMediaRef.current.size > 0) {
      const toRepair = [...answeredWithoutMediaRef.current];
      answeredWithoutMediaRef.current.clear();
      toRepair.forEach((peerId) => {
        // discardCall, not a hand-rolled close: it detaches the listeners first, so the close
        // handler does not strip the peer from the roster — right for a departure, wrong when
        // re-dialling the same person. callPeerIfReady then reaps the corpse and sees "none".
        connectionsTo(peerId).forEach((conn) => discardCall(conn, "answered without media; re-dialling now that media exists"));
        callPeerIfReady(peerId, stream);
      });
    }
    const ids = Array.from(pendingPeerIdsRef.current);
    pendingPeerIdsRef.current.clear();
    staggerDials(ids, stream, "drain-pending");
  };

  /**
   * Fixes up any inbound call this device had to answer without local media (see
   * waitForLocalStream's 6s budget and answeredWithoutMedia above) now that real media is
   * finally ready. This only ever needs to run once, right after the first successful
   * acquisition -- localStreamRef never goes back to empty after that, so no later call can
   * hit the empty-answer branch again.
   *
   * Discarding first, then re-dialing through callPeerIfReady (via staggerDials) rather than
   * dialing directly, matters: classifyCallHealth reads pure ICE/connectionState, which these
   * connections already satisfy, so healthTo would still report "connected" and callPeerIfReady
   * would refuse to redial if the stale connection were still open. Once it's discarded there's
   * nothing left for healthTo to see, and the existing deterministic-initiator/glare logic in
   * callPeerIfReady takes over exactly as it does for any other reconnect.
   */
  const reconnectPeersAnsweredWithoutMedia = (stream: MediaStream) => {
    const idsToFix: string[] = [];
    Object.keys(peerConnections()).forEach((peerId) => {
      const staleCalls = connectionsTo(peerId).filter((c) => metaFor(c).answeredWithoutMedia);
      if (staleCalls.length === 0) return;
      idsToFix.push(peerId);
      staleCalls.forEach((c) => discardCall(c, "local media ready after empty answer — redialing with full media"));
    });
    staggerDials(idsToFix, stream, "empty-media-recovery");
  };

  /**
   * Reconciliation sweep: compare the presence server's authoritative roster against the
   * connections that are actually up, and close any gap.
   *
   * Every dial path in this component is edge-triggered (new-user, room-participants, the
   * pending drains), so anything that goes wrong between two roster events used to stay wrong
   * forever. This is the level trigger that makes the room self-healing -- it recovers a pair
   * even from a race nobody has anticipated, which is the real answer to "sometimes the 4th
   * person just can't connect".
   *
   * Three rules keep it from fighting the existing machinery:
   *   1. It never calls dial() directly, only callPeerIfReady, so the min(peerId) tie-break and
   *      the REDIAL_MIN_INTERVAL_MS floor stay authoritative regardless of what triggered a dial.
   *   2. It skips "connecting" and any peer with a live self-promotion timer, so it never piles a
   *      second offer onto a handshake in flight -- that is how duplicates get manufactured.
   *      Both of those are time-bounded now, so skipping can never mean waiting forever.
   *   3. Per-peer exponential backoff, so a genuinely unreachable peer is retried rarely.
   */
  useEffect(() => {
    // Empty deps on purpose: everything is read through refs, so this interval lives for the
    // whole call instead of being torn down and rebuilt on every join and leave.
    const RECONCILE_INTERVAL_MS = 3000;
    // 2s+4s+8s+16s of backoff before the 5th attempt fires -- ~30s of genuinely unreachable
    // before a user sees anything beyond a spinner. Matches the plan's own estimate; tune here
    // if the next retest shows this firing too eagerly on routine slow joins.
    const STUCK_PEER_ATTEMPT_THRESHOLD = 5;
    const timer = window.setInterval(() => {
      if (teardownRef.current) return;
      if (!peerRef.current || !peerReadyRef.current) return;
      const myId = openPeerIdRef.current;
      if (!myId) return;

      const roster = participantsRef.current;
      const stream = localStreamRef.current ?? emptyStreamRef.current!;
      const now = Date.now();

      for (const peerId of Object.keys(roster)) {
        if (peerId === myId || ownPeerIdsRef.current.has(peerId)) continue;

        reapDeadConnectionsTo(peerId);
        const health = healthTo(peerId);
        if (health === "connected") {
          redialAttemptsRef.current.delete(peerId);
          redialNotBeforeRef.current.delete(peerId);
          setStuckPeerIds((prev) => (prev.has(peerId) ? new Set([...prev].filter((id) => id !== peerId)) : prev));
          setStuckVerdicts((prev) => (prev.has(peerId) ? new Map([...prev].filter(([id]) => id !== peerId)) : prev));
          continue;
        }
        if (health === "connecting") continue;
        if (selfPromotionTimersRef.current.has(peerId)) continue;

        if (now < (redialNotBeforeRef.current.get(peerId) ?? 0)) continue;

        const attempt = (redialAttemptsRef.current.get(peerId) ?? 0) + 1;
        redialAttemptsRef.current.set(peerId, attempt);
        // 2s, 4s, 8s, 16s, then 30s forever. Deliberately not attempt-capped: the room holds at
        // most 5 people, so a 30s retry costs nothing, whereas giving up leaves a permanently
        // dead tile -- the exact symptom this exists to end.
        //
        // ±15% jitter matters as much as the backoff itself. Peers that died together -- one
        // peer rebuild, one network blip, one expired NEGOTIATION_BUDGET_MS cohort -- share an
        // attempt count, so an exact backoff makes them eligible on the same sweep tick forever,
        // re-dialing the whole room as one burst. Jitter breaks that lockstep.
        const backoff = Math.min(2000 * 2 ** (attempt - 1), 30_000);
        redialNotBeforeRef.current.set(peerId, now + backoff * (0.85 + Math.random() * 0.3));
        console.warn(`[reconcile] gap to ${peerId} (roster says present, nothing connected) — re-dial attempt ${attempt}`);
        if (attempt === STUCK_PEER_ATTEMPT_THRESHOLD) {
          recordDiag("error", "peer-stuck-threshold", peerId, { attempt });
          setStuckPeerIds((prev) => (prev.has(peerId) ? prev : new Set(prev).add(peerId)));
        }
        // Re-checked every tick (not just once at the threshold instant) because the diagnostics
        // recorder can still read "connecting"/"unknown" right at the 5th attempt if the stats
        // poller hasn't sampled fresh remote-candidate data yet (REMOTE_CANDIDATE_GRACE_MS) --
        // this lets the tile's caption upgrade once real evidence resolves, instead of locking in
        // the generic fallback forever. Retry cadence above is completely unaffected either way.
        if (attempt >= STUCK_PEER_ATTEMPT_THRESHOLD) {
          const summary = getPeerSummaries().find((s) => s.peerId === peerId);
          const verdict = summary
            ? classifyVerdict(summary, Date.now(), { turnProvisioned: isTurnKnownProvisioned() })
            : null;
          if (verdict && STUCK_PEER_USER_COPY[verdict]) {
            setStuckVerdicts((prev) => (prev.get(peerId) === verdict ? prev : new Map(prev).set(peerId, verdict)));
            if (!stuckNetworkToastShownRef.current) {
              stuckNetworkToastShownRef.current = true;
              showAlert(stuckPeerRoomToastText(), "warning");
            }
          }
        }
        // Paced, not inline: this loop walks the whole roster, so a cohort that failed together
        // would otherwise re-dial together -- the same burst this sweep is meant to heal.
        pace(() => {
          if (teardownRef.current) return;
          callPeerIfReady(peerId, stream);
        });
      }
    }, RECONCILE_INTERVAL_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const trySendJoin = () => {
    // Clients must be admitted before registering with the server.
    if (role !== "admin" && lobbyStateRef.current !== "admitted") return;
    if (hasSentJoinRef.current || !room || !openPeerIdRef.current || !wsReadyRef.current) return;
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "join", room, peerId: openPeerIdRef.current, displayName: displayNameRef.current || "Participant", role: role || undefined, npub: npubRef.current }));
    hasSentJoinRef.current = true;
    maybeSendInitialCameraState(isCameraOffRef.current);
    maybeSendInitialMuteState(isMutedRef.current);
    // Same reasoning as the camera/mute re-arm above: a rebuild mints a fresh peerId, and the
    // server's raised_hands/screen_shares maps are keyed by peer id with no transfer on rejoin --
    // without re-announcing under the new id, a raised hand or spotlight tile stays pointed at
    // the abandoned id after the reap clears it.
    if (handRaisedRef.current) {
      ws.send(JSON.stringify({ type: "raise-hand", room, from: openPeerIdRef.current }));
    }
    if (screenTrackRef.current) {
      ws.send(JSON.stringify({
        type: "screen-share-start",
        room,
        from: openPeerIdRef.current,
        displayName: displayNameRef.current || "Participant",
      }));
    }
  };

  const forceSendJoin = () => {
    if (!room || !openPeerIdRef.current || !wsReadyRef.current) return;
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "join", room, peerId: openPeerIdRef.current, displayName: displayNameRef.current || "Participant", role: role || undefined, npub: npubRef.current }));
  };

  const trySendKnock = () => {
    if (!room || !openPeerIdRef.current) return;
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "knock", room, peerId: openPeerIdRef.current, displayName: displayNameRef.current || "Participant", npub: npubRef.current }));
  };

  // Stop retrying the client (non-admin) knock — called as soon as lobbyState
  // leaves "joining" via any server response.
  const clearKnockRetry = () => {
    if (knockRetryTimerRef.current) { window.clearInterval(knockRetryTimerRef.current); knockRetryTimerRef.current = null; }
    knockRetryCountRef.current = 0;
  };

  const clearJoiningTimeout = () => {
    if (joiningTimeoutRef.current) { window.clearTimeout(joiningTimeoutRef.current); joiningTimeoutRef.current = null; }
  };

  useEffect(() => {
    console.log("[rejoin] VideoConference mount, room=", room, "role=", role, "url=", window.location.href);
    // Captured once so the cleanup below clears the same map this run populated.
    const attachTimers = attachTimersRef.current;
    stopAllLocalMediaTracks();
    clearParticipants();
    // Same reason as clearParticipants: the speaking store is module-scoped and survives a
    // remount (e.g. SessionPage's key={sessionRetryKey} retry), so stale ids must go too.
    useSpeakingState.getState().clear();
    // peers/remotePeerIds live in the same Zustand store, not component state, so
    // they survive a remount (e.g. SessionPage's key={sessionRetryKey} retry) unless
    // explicitly cleared here too. Left alone, a stale peer id from the previous
    // connection sits in remotePeerIds — the [...ids, newId] dedup only catches an
    // exact id match, never a reconnect that gets a fresh PeerJS id for the same
    // person — and renders as a second, ghost tile alongside the real one.
    setRemotePeerIds([]);
    setPeers({});
    intentionalCloseRef.current = false;
    presenceReconnectAttemptsRef.current = 0;
    teardownRef.current = false;
    // Re-arm the pacer alongside teardownRef: this effect re-runs on acquireNonce bumps (media
    // recovery), and a pacer left cancelled would silently swallow every dial thereafter.
    signalPacerRef.current?.reset();
    peerRetriesRef.current = 0;
    mediaAcquiredRef.current = false;
    initialCameraStateSentRef.current = false;
    initialMuteStateSentRef.current = false;

    // Non-admins start in "joining" with no server response yet. If nothing arrives
    // within a reasonable window (dead presence socket, unreachable backend), stop
    // pretending the join succeeded and tell the user.
    if (role !== "admin") {
      clearJoiningTimeout();
      joiningTimeoutRef.current = window.setTimeout(() => {
        if (lobbyStateRef.current === "joining") setLobbyState("unreachable");
      }, 10000);
    }

    const handlePresenceMessage = (ev: MessageEvent) => {
      let msg: PresenceMessage;
      try {
        msg = JSON.parse(ev.data);
      } catch (err) {
        console.error("🛑 malformed presence message", err, ev.data);
        return;
      }
      const { type, from } = msg;
      const ws = socketRef.current;

      if (type === "knock-accepted") {
        clearKnockRetry();
        clearJoiningTimeout();
        setLobbyState("waiting");
        return;
      }

      if (type === "admitted") {
        clearKnockRetry();
        clearJoiningTimeout();
        lobbyStateRef.current = "admitted";
        setLobbyState("admitted");
        trySendJoin();
        // The video link was refused while they waited (not admitted yet) and may sit in a long
        // backoff. Reconnect now; the short delay lets the admission reach the database first.
        window.setTimeout(() => {
          const peer = peerRef.current;
          // Only a link that was already refused or dropped: one still opening normally is left
          // alone rather than torn down and restarted.
          const refused = peerRetriesRef.current > 0 || !peer || peer.disconnected || peer.destroyed;
          if (lobbyStateRef.current === "admitted" && !peer?.open && refused) {
            retryMediaLinkRef.current?.();
          }
        }, 1500);
        return;
      }

      if (type === "denied") {
        clearKnockRetry();
        clearJoiningTimeout();
        setLobbyState("denied");
        intentionalCloseRef.current = true;
        ws?.close();
        return;
      }

      if (type === "private-session") {
        clearKnockRetry();
        clearJoiningTimeout();
        setLobbyState("private");
        intentionalCloseRef.current = true;
        ws?.close();
        return;
      }

      // The socket stays open: the server sends "admitted" on it once the earlier call ends.
      if (type === "paid-wait") {
        clearKnockRetry();
        clearJoiningTimeout();
        setLobbyState("waiting-previous");
        return;
      }

      if (type === "paid-client-arriving" || type === "paid-client-waiting") {
        if (role === "admin") showAlert(paidClientAlert(type, msg.displayName), "info");
        return;
      }

      // The server decides admission, not this page. A client hears this when it rejoins on a
      // new socket after its admission (or booking window) lapsed — back to the lobby to knock.
      // As admin it is only reachable by a lawyer opening someone else's room with
      // `?role=admin`: the real owner is always admitted, so leave rather than sit in a room
      // the server will never let us into.
      if (type === "join-denied") {
        hasSentJoinRef.current = false;
        if (role === "admin") {
          if (joinRetryTimerRef.current) { window.clearInterval(joinRetryTimerRef.current); joinRetryTimerRef.current = null; }
          intentionalCloseRef.current = true;
          ws?.close();
          showAlert("You can't host this room — it belongs to another lawyer.", "danger");
          onLeaveCall();
          return;
        }
        lobbyStateRef.current = "joining";
        setLobbyState("joining");
        trySendKnock();
        return;
      }

      if (type === "knock" && role === "admin" && from) {
        setKnockRequests((prev) =>
          mergeKnock(prev, { peerId: from, displayName: msg.displayName || "Participant", userId: msg.userId }),
        );
        return;
      }

      if (type === "knock-cancelled" && role === "admin" && from) {
        setKnockRequests((prev) => prev.filter((r) => r.peerId !== from));
        return;
      }

      if (type === "room-full") {
        clearKnockRetry();
        clearJoiningTimeout();
        // The host is never turned away from their own room. Acting on this as
        // admin set lobbyState "full", which fails the render gate below and
        // unmounts the entire session UI — video AND the control bar — while
        // SessionPage shows no lobby overlay for admins, so the lawyer was left
        // with a blank room and no explanation. Only ever a server-side
        // occupancy bug when it reaches a host, so log it rather than act on it.
        if (role === "admin") {
          console.warn("[presence] ignoring room-full addressed to the host");
          return;
        }
        setLobbyState("full");
        intentionalCloseRef.current = true;
        ws?.close();
        return;
      }

      if (type === "room-participants") {
        const snapshot = msg.participants || {};
        const npubSnapshot = msg.participantNpubs || {};
        clearParticipants();
        Object.entries(snapshot).forEach(([peerId, name]) => {
          upsertParticipant(peerId, name || "Participant");
          upsertParticipantNpub(peerId, npubSnapshot[peerId] ?? null);
        });
        // Prune as well as add. `participants` is rebuilt from the snapshot above, but
        // `remotePeerIds` was only ever unioned into — so a peer whose `user-left` we missed
        // kept a tile stuck on "Connecting…" while the People list correctly showed them
        // gone, which is exactly when the snapshot is supposed to self-heal (M5).
        const snapshotIds = new Set(Object.keys(snapshot).filter((id) => id !== openPeerIdRef.current));
        setRemotePeerIds((ids) => ids.filter((id) => snapshotIds.has(id)));
        // The snapshot is the only authoritative roster we get, but it used to feed
        // participants alone — so anyone it named whose `new-user` we missed (or who
        // arrived while our peer was down) got a roster row and no tile at all. Dial
        // them the same way new-user does; callPeerIfReady parks them if we aren't
        // ready yet, and no-ops when a live connection already exists.
        //
        // Collected rather than dialed inline: joining a room with several existing peers
        // otherwise dials all of them in this one synchronous forEach. staggerDials spaces
        // them out instead — see its own comment for why that matters on a weak link.
        const toDial: string[] = [];
        Object.keys(snapshot).forEach((peerId) => {
          if (peerId === openPeerIdRef.current) return;
          setRemotePeerIds((ids) => Array.from(new Set([...ids, peerId])));
          const stream = localStreamRef.current;
          if (!stream || !peerReadyRef.current) { pendingPeerIdsRef.current.add(peerId); return; }
          toDial.push(peerId);
        });
        if (toDial.length > 0 && localStreamRef.current) {
          staggerDials(toDial, localStreamRef.current, "room-participants");
        }
        if (joinRetryTimerRef.current && Object.keys(snapshot).length > 1) {
          window.clearInterval(joinRetryTimerRef.current);
          joinRetryTimerRef.current = null;
        }
        return;
      }

      if (type === "screen-share-start" && from && from !== openPeerIdRef.current) {
        setSpotlightPeerId(from);
        return;
      }

      if (type === "screen-share-stop" && from) {
        setSpotlightPeerId((prev) => (prev === from ? null : prev));
        return;
      }

      if (type === "editor-open" && from && from !== openPeerIdRef.current) {
        onSharedEditorChange?.(true);
        return;
      }

      if (type === "editor-close" && from && from !== openPeerIdRef.current) {
        onSharedEditorChange?.(false);
        return;
      }

      if (type === "recording-start" && from && from !== openPeerIdRef.current) {
        setRemoteRecording(true);
        return;
      }

      if (type === "recording-stop" && from && from !== openPeerIdRef.current) {
        setRemoteRecording(false);
        return;
      }

      if (type === "raise-hand" && from) {
        setRaisedHands((prev) => new Set(prev).add(from));
        return;
      }

      if (type === "lower-hand" && from) {
        setRaisedHands((prev) => {
          if (!prev.has(from)) return prev;
          const next = new Set(prev);
          next.delete(from);
          return next;
        });
        return;
      }

      if (type === "camera-off" && from) {
        setCamerasOff((prev) => new Set(prev).add(from));
        return;
      }

      if (type === "camera-on" && from) {
        setCamerasOff((prev) => {
          if (!prev.has(from)) return prev;
          const next = new Set(prev);
          next.delete(from);
          return next;
        });
        return;
      }

      // Only the server sends this, and only for the room's own lawyer. The client can unmute
      // straight away: the host can switch a microphone off, never on.
      if (type === "force-mute") {
        if (!isMutedRef.current) setMicMutedRef.current(true);
        setMutedByHost(true);
        recordAudioEvent("self-muted");
        return;
      }

      if (type === "mute" && from) {
        setMutedPeers((prev) => new Set(prev).add(from));
        return;
      }

      if (type === "unmute" && from) {
        setMutedPeers((prev) => {
          if (!prev.has(from)) return prev;
          const next = new Set(prev);
          next.delete(from);
          return next;
        });
        return;
      }

      if (type === "present-doc" && from && from !== openPeerIdRef.current) {
        onRemoteDocPresented?.(msg.doc ?? null, from);
        return;
      }

      if (type === "stop-present-doc" && from && from !== openPeerIdRef.current) {
        onRemoteDocPresented?.(null);
        return;
      }

      if (type === "host-left") {
        setIsHostAbsent(true);
        return;
      }

      if (type === "host-joined") {
        setIsHostAbsent(false);
        return;
      }

      if (type === "session-time") {
        // Translate the server's elapsed time into the wall-clock instant the session began, so
        // CallTimer keeps taking a plain `startedAt` and needs no knowledge of any of this.
        // Derived from *our* clock, so a device with a wrong system time still counts correctly —
        // only the offset comes from the server.
        if (typeof msg.elapsedSeconds === "number") {
          onSessionStartedAt?.(Date.now() - msg.elapsedSeconds * 1000);
        }
        return;
      }

      if (type === "session-time-warning") {
        recordDiag("signal", "session-time-warning", undefined, {
          remainingSeconds: msg.remainingSeconds,
          bookedRemainingSeconds: msg.bookedRemainingSeconds,
        });
        if (typeof msg.remainingSeconds === "number") {
          setSessionEndsAt(Date.now() + msg.remainingSeconds * 1000);
        }
        if (typeof msg.bookedRemainingSeconds === "number") {
          setBookedEndsAt(Date.now() + msg.bookedRemainingSeconds * 1000);
        }
        return;
      }

      if (type === "session-ended") {
        setSessionEnded(true);
        setSessionEndReason(msg.reason ?? null);
        setTimeout(() => onEndCall(), 4000);
        return;
      }

      if (type === "user-left" && from) {
        releasePeerVolume(from);
        setPeerVolumes((prev) => {
          if (!prev.has(from)) return prev;
          const next = new Map(prev);
          next.delete(from);
          return next;
        });
        // Only a real departure clears the peer's diagnostics. A media failure deliberately
        // does not (see makeCleanupFor) — that summary is the record of what went wrong.
        forgetDiagPeer(from);
        if (spotlightPeerIdRef.current === from) setSpotlightPeerId(null);
        setRaisedHands((prev) => {
          if (!prev.has(from)) return prev;
          const next = new Set(prev);
          next.delete(from);
          return next;
        });
        setCamerasOff((prev) => {
          if (!prev.has(from)) return prev;
          const next = new Set(prev);
          next.delete(from);
          return next;
        });
        // participantsRef, not `participants`: this handler is defined inside an effect whose
        // deps don't include the roster, so the captured value is almost always the initial
        // empty object -- the toast said "Participant left the session" nearly every time.
        const leftName = participantsRef.current[from] || "Participant";
        showAlert(`${leftName} left the session`, "info");
        removeParticipant(from);
        setRemotePeerIds((ids) => ids.filter((id) => id !== from));
        setPeers((prev) => {
          const nextPeers = { ...prev };
          const connection = nextPeers[from] as { close?: () => void } | undefined;
          try { connection?.close?.(); } catch (err) { console.warn("Failed closing call for departed peer", err); }
          delete nextPeers[from];
          return nextPeers;
        });
        pendingPeerIdsRef.current.delete(from);
        cancelSelfPromotion(from);
        // Real departure: drop the sweep's bookkeeping so a rejoin under a new peerId starts
        // from a clean backoff, and this id stops being re-dialed.
        activeCallRef.current.delete(from);
        lastDialAtRef.current.delete(from);
        redialAttemptsRef.current.delete(from);
        redialNotBeforeRef.current.delete(from);
        setStuckPeerIds((prev) => (prev.has(from) ? new Set([...prev].filter((id) => id !== from)) : prev));
        setStuckVerdicts((prev) => (prev.has(from) ? new Map([...prev].filter(([id]) => id !== from)) : prev));
        removePeerFromRecordingMix(from);
        streamRegistryRef.current.delete(from);
        setStreamedPeerIds((prev) => {
          if (!prev.has(from)) return prev;
          const next = new Set(prev); next.delete(from); return next;
        });
        removeSpeakerAnalyser(from);
        return;
      }

      if (type !== "new-user" || !from || from === openPeerIdRef.current) return;

      upsertParticipant(from, msg.displayName || "Participant");
      upsertParticipantNpub(from, msg.npub ?? null);
      showAlert(`${msg.displayName || "Participant"} joined the session`, "info");
      setRemotePeerIds((ids) => Array.from(new Set([...ids, from])));

      if (joinRetryTimerRef.current) { window.clearInterval(joinRetryTimerRef.current); joinRetryTimerRef.current = null; }

      const stream = localStreamRef.current;
      if (!stream || !peerReadyRef.current) { pendingPeerIdsRef.current.add(from); return; }
      pace(() => {
        if (teardownRef.current) return;
        callPeerIfReady(from, stream);
      });

      if (screenTrackRef.current) {
        sendSignal({
          type: "screen-share-start",
          room,
          from: openPeerIdRef.current,
          displayName,
        });
      }
    };

    const MAX_PRESENCE_RECONNECT_ATTEMPTS = 5;

    /**
     * Decides whether repeated presence-socket failures mean "server down" or "your
     * credentials were rejected", and sets the lobby state accordingly.
     *
     * `apiClient` transparently refreshes once on a 401, so a 401 reaching us here means
     * the refresh cookie is dead too — genuinely signed out, not a transient blip.
     */
    async function classifyPresenceFailure() {
      try {
        await api.get(`/api/rooms/${room}/access`);
        // Reachable and authenticated: the socket layer itself is the problem.
        setLobbyState("unreachable");
      } catch (err) {
        const status = (err as { response?: { status?: number } })?.response?.status;
        setLobbyState(status === 401 || status === 403 ? "unauthorized" : "unreachable");
      }
    }

    const scheduleReconnect = () => {
      if (intentionalCloseRef.current) return;
      if (presenceReconnectAttemptsRef.current >= MAX_PRESENCE_RECONNECT_ATTEMPTS) {
        setPresenceLink("lost");
        if (lobbyStateRef.current === "joining") {
          // The socket now requires a token, so "gave up connecting" has two very
          // different causes that the browser cannot tell apart — a failed WebSocket
          // upgrade exposes no HTTP status. Ask the policy endpoint over plain HTTP,
          // where the status *is* readable, so an expired session stops presenting
          // itself as a server outage with a Retry button that can never work.
          void classifyPresenceFailure();
        }
        return;
      }
      const attempt = presenceReconnectAttemptsRef.current;
      presenceReconnectAttemptsRef.current += 1;
      const delayMs = Math.min(1000 * 2 ** attempt, 8000);
      if (presenceReconnectTimerRef.current) window.clearTimeout(presenceReconnectTimerRef.current);
      presenceReconnectTimerRef.current = window.setTimeout(() => {
        connectPresence();
      }, delayMs);
    };

    // Opens (or re-opens, after a drop) the presence WebSocket. Reused on
    // reconnect so a mobile page-suspend / network flip recovers automatically
    // instead of leaving the client in a silent, un-knocked "joining" limbo.
    // Renewing the token takes a request, and meanwhile socketRef still holds the closed socket,
    // so the visibility handler would otherwise open a second one alongside the first.
    let presenceConnecting = false;
    function connectPresence() {
      if (presenceConnecting) return;
      presenceConnecting = true;
      // Renewed per connect, not closed over: an hour into a call the stored token has expired,
      // and the upgrade is refused with no status the browser can read (Room 22, 2026-12-16).
      // The catch matters: a rejection would leave presenceConnecting set and the room unreachable.
      void tokenForReconnect()
        .catch(() => useTokenState.getState().accessToken ?? "")
        .then((token) => {
          presenceConnecting = false;
          if (cancelled || intentionalCloseRef.current) return;
          openPresenceSocket(token);
        });
    }

    function openPresenceSocket(token: string) {
      const ws = new WebSocket(
        `${PRESENCE_WS_URL}/ws/${room}?token=${encodeURIComponent(token)}`,
      );
      socketRef.current = ws;

      ws.onopen = () => {
        wsReadyRef.current = true;
        presenceReconnectAttemptsRef.current = 0;
        setPresenceLink("online");
        if (role === "admin") {
          trySendJoin();
          if (joinRetryTimerRef.current) window.clearInterval(joinRetryTimerRef.current);
          joinRetryCountRef.current = 0;
          joinRetryTimerRef.current = window.setInterval(() => {
            if (Object.keys(participants).length > 1 || joinRetryCountRef.current >= 5) {
              if (joinRetryTimerRef.current) { window.clearInterval(joinRetryTimerRef.current); joinRetryTimerRef.current = null; }
              return;
            }
            joinRetryCountRef.current += 1;
            forceSendJoin();
          }, 1500);
        } else if (lobbyStateRef.current === "admitted") {
          // Reconnecting after having already been admitted (e.g. socket dropped
          // mid-session) — the actor lost our registration, so re-join.
          hasSentJoinRef.current = false;
          // Re-announce current camera/mute state too — peers may have missed the
          // drop and still show whatever state they last saw. Hardware itself
          // didn't change, so mediaAcquiredRef stays as-is.
          initialCameraStateSentRef.current = false;
          initialMuteStateSentRef.current = false;
          trySendJoin();
        } else {
          trySendKnock();
          clearKnockRetry();
          knockRetryTimerRef.current = window.setInterval(() => {
            if (lobbyStateRef.current !== "joining" || knockRetryCountRef.current >= 5) {
              clearKnockRetry();
              return;
            }
            knockRetryCountRef.current += 1;
            trySendKnock();
          }, 1500);
          // Stay in "joining" — lobbyState transitions only on server response:
          // "knock-accepted" → "waiting", "room-full" → "full", "admitted" → "admitted".
          // This prevents a "Waiting for admission" flash when the server is about to
          // send "room-full" (6th user / full room scenario).
        }
      };
      ws.onerror = (e) => console.error("🛑 WS error", e);
      ws.onclose = () => {
        wsReadyRef.current = false;
        if (intentionalCloseRef.current) return;
        setPresenceLink(stateAfterDrop(navigator.onLine));
        scheduleReconnect();
      };
      ws.onmessage = handlePresenceMessage;
    }
    connectPresenceRef.current = connectPresence;
    connectPresence();

    // Reconnect promptly when the tab/page comes back from the background —
    // mobile browsers can silently drop the socket during suspension without
    // ever firing `onclose` until the next foreground tick.
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      const current = socketRef.current;
      if (!current || current.readyState === WebSocket.CLOSED || current.readyState === WebSocket.CLOSING) {
        connectPresenceRef.current?.();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    // Logged once per Peer so a report of the banner below identifies its own
    // cause: nearly every signaling failure here is the peer server being down or
    // addressed wrongly, and the resolved host/port/secure triple settles that
    // immediately (VITE_WS_URL_PEER is easy to point at the wrong scheme or host).
    // An explicit allowlist, never a spread of PEER_CONFIG. The live ICE config can carry a TURN
    // username/credential, and `redact()` does not match a coturn credential (bare base64 under
    // the key `credential`), so the only defence is never handing the object to a log call. An
    // allowlist also means a field added to PEER_CONFIG later can't silently appear here.
    console.info("🔗 PeerJS signaling target", {
      host: PEER_CONFIG.host,
      port: PEER_CONFIG.port,
      path: PEER_CONFIG.path,
      secure: PEER_CONFIG.secure,
    });

    // Idempotent per room, so StrictMode's double-mount doesn't discard the first mount's
    // events. The ICE server list is recorded below, once the relay credentials have been
    // primed — "which servers was this session actually given, and did it get a relay" is the
    // first question to ask of any export showing a pair that never connected.
    startDiagSession(room ?? "unknown");

    // Raised from 3. The backoff is 1s/2s/4s/8s/16s, so 3 attempts gave up after ~7 seconds --
    // premature on exactly the link this matters for. Rebuilding the whole Peer means tearing
    // down and re-establishing the one signaling socket, and a weak/lossy connection can easily
    // need longer than 7s to get that back. 5 attempts spans ~31s before the terminal banner,
    // and the user is not left guessing meanwhile: each retry updates the "retrying (n/5)"
    // message, and the Retry button forces an immediate attempt at any point.
    const MAX_PEER_REBUILDS = 5;
    // A session ceiling on top of the consecutive one. `peer.on("open")` resets the
    // consecutive counter, so a peer server that accepts then drops the socket rebuilds for
    // ever and never reaches the terminal banner — each iteration minting a fresh peer id and
    // stranding another roster entry (M13).
    const MAX_PEER_REBUILDS_PER_SESSION = 12;

    /**
     * How long the first Peer waits on the relay credential. Deliberately short: a dead
     * credentials endpoint must cost a couple of seconds and a STUN-only call, never a failed
     * join. The request keeps running past this and warms the cache for the first rebuild.
     */
    const ICE_PRIME_BUDGET_MS = 2_000;

    // Scoped to THIS effect run rather than using teardownRef: the effect body resets
    // teardownRef.current to false at its top, so under StrictMode's double-mount the second
    // mount clears the first mount's teardown flag. A prime started by the discarded first mount
    // would then sail past a teardownRef check, build a second Peer, and clobber peerRef.current
    // — orphaning the live Peer with nothing left holding a reference to destroy it.
    let cancelled = false;
    // Guards against the Retry handler and the bootstrap below both building a Peer.
    let peerBootstrapped = false;
    // createPeer and rebuildPeer are mutually recursive — a peer's error handler
    // triggers a rebuild, and a rebuild creates a peer — so both are function
    // declarations, which hoist, rather than const arrows that would not.

    // The whole Peer, rebuildable. PeerJS destroys a peer outright when signaling
    // fails before it ever opened (_abort -> destroy when _lastServerId is null),
    // and a destroyed peer can never be revived — reconnect() throws on it. So a
    // single bad moment used to strand the room permanently: peerReadyRef stayed
    // false, every participant parked in pendingPeerIdsRef, and no code path
    // anywhere built a replacement. Now failure means a fresh Peer with a fresh id.
    function createPeer() {
      // `<roomId>-<epoch>-<uuid>`, the shape peerjs-server.cjs authorizes against -- a bare
      // uuid carries no room, so the server has nothing to check and refuses it.
      const myPeerId = `${room}-${sessionEpoch}-${uuidv4()}`;
      setLocalPeerId(myPeerId);
      openPeerIdRef.current = myPeerId;
      // A fresh uuid means the presence server has never heard this peerId. Without resetting
      // these, trySendJoin's own guard blocks the re-announce, so every other participant's
      // roster keeps a ghost row for the abandoned id and never dials the new one.
      hasSentJoinRef.current = false;
      initialCameraStateSentRef.current = false;
      initialMuteStateSentRef.current = false;
      // Remember it so the reconciliation sweep never dials a former self that the presence
      // server hasn't reaped yet.
      ownPeerIdsRef.current.add(myPeerId);
      upsertParticipant(myPeerId, displayName || "Participant");
      // Re-announced per rebuild: peerId is ephemeral, npub is the stable identity
      // main keys pairwise MLS chat lines on, so a fresh peer must re-assert it.
      upsertParticipantNpub(myPeerId, npubRef.current);

      // `config` is the live holder from iceServers.ts, NOT PEER_CONFIG.config. peerjs reads it
      // per RTCPeerConnection and keeps our object by reference, so rotating the relay credential
      // in place reaches every connection made afterwards without rebuilding this Peer.
      //
      // debug: 0 now matters for more than noise — peerjs logs its entire options bag, TURN
      // credential included, at debug >= 2. Don't raise it, even temporarily.
      // Token read here, not closed over: createPeer is re-invoked on every rebuild and a
      // captured token goes stale; rebuildPeer renews it during the backoff. The server swaps
      // this out for the uuid segment before peerjs sees it, so a refreshed token never reads
      // as ID_TAKEN.
      const peer = new Peer(myPeerId, {
        ...PEER_CONFIG,
        token: useTokenState.getState().accessToken ?? "",
        config: getIceConfig(),
        debug: 0,
      });
      peerRef.current = peer;

      peer.on("open", (id) => {
        if (id !== myPeerId) console.warn("⚠️ PeerJS id mismatch", { expected: myPeerId, actual: id });
        setDiagOwnPeerId(id);
        peerReadyRef.current = true;
        peerRetriesRef.current = 0;
        setMediaLinkError(null);
        trySendJoin();
        // The presence socket can now open *before* the Peer does, because createPeer waits on
        // the relay-credential prime. Both trySendJoin and trySendKnock bail when
        // openPeerIdRef is still null, so ws.onopen's first attempt can be wasted. trySendJoin is
        // re-driven on the line above; the knock needs the same treatment, and needs it more:
        // its only other recovery is a 1.5s retry interval, charged against a fixed 10s "joining"
        // timeout that started when the socket opened.
        if (role !== "admin" && lobbyStateRef.current === "joining" && wsReadyRef.current) {
          trySendKnock();
        }
        const readyStream = localStreamRef.current;
        if (readyStream) {
          drainPendingPeers(readyStream);
        }
      });

      // Without this handler, a failed/blocked PeerJS signaling connection (the
      // common mobile case — cert not trusted, TURN blocked, network flip) is
      // silently swallowed by eventemitter3: peerReadyRef never becomes true,
      // callPeerIfReady parks every peer in pendingPeerIdsRef forever, and the
      // roster shows both participants while video shows neither, with no error
      // anywhere.
      peer.on("error", (err: Error & { type?: string }) => {
        console.error("🛑 PeerJS error", err);
        const type = err.type ?? "unknown";
        recordDiag("error", "peerjs-error", undefined, { type, message: err.message });
        // `network` is the recoverable one: peerjs only disconnects, keeping
        // _lastServerId, so the `disconnected` handler's reconnect() genuinely
        // restores this same peer and re-emits "open". Everything else here is
        // terminal for this Peer object — either it was destroyed outright (any
        // abort before the first open) or its id is now burnt on the server
        // (unavailable-id), which reconnecting with the same id cannot fix.
        if (type === "network") {
          peerReadyRef.current = false;
          setMediaLinkError(`Video connection interrupted (${type}) — reconnecting…`);
          return;
        }
        if (["server-error", "socket-error", "socket-closed", "unavailable-id"].includes(type)) {
          peerReadyRef.current = false;
          rebuildPeer(type);
        }
      });
      peer.on("disconnected", () => {
        peerReadyRef.current = false;
        // The signaling-socket signature to watch for on a weak link: this fires when the
        // PeerJS WebSocket itself drops, which -- per the office retest finding -- is exactly
        // what a lossy connection does to the one socket carrying every mesh peer's handshake.
        // pendingPeerIdsRef's size at this moment is how many dials just got parked, about to
        // be released as a synchronized batch by drainPendingPeers once reconnect() succeeds.
        recordDiag("signal", "peerjs-disconnected", undefined, {
          parkedPeerCount: pendingPeerIdsRef.current.size,
        });
        // PeerJS's own signaling reconnect — distinct from our presence-socket
        // reconnect above. Both guards are load-bearing: destroy() emits
        // "disconnected" on its way out (before setting _destroyed), and
        // reconnect() throws rather than no-oping once a peer is destroyed.
        if (peer.destroyed || teardownRef.current) return;
        try {
          peer.reconnect();
        } catch (e) {
          console.warn("⚠️ PeerJS reconnect refused, rebuilding", e);
          rebuildPeer("reconnect-refused");
        }
      });
      peer.on("close", () => { peerReadyRef.current = false; });

      /**
       * Deterministic glare resolution.
       *
       * Rule: for a pair, the connection *initiated by* min(peerId) wins. Both sides evaluate it
       * independently from data they already have, so exactly one connection survives per pair
       * with zero extra signalling -- and, critically, **no branch returns without either
       * keeping a viable connection or answering this one**. That last property is what the old
       * code lacked: it bailed on `hasLiveConnectionTo(call.peer, call)`, which counted its own
       * never-negotiated outgoing call as live, so both sides refused to answer and both kept an
       * immortal corpse. One pair, permanently "Connecting…", for the rest of the session.
       *
       * Walk the failure it fixes -- X self-promotes and dials D while D's media is still
       * acquiring, then D dials X:
       *   - X receives D's inbound. D's id is smaller, so D owns the offer: X cancels its
       *     self-promotion, discards its own unanswered outbound (silent -- peerjs emits no
       *     "close" for a connection that never opened) and answers D.
       *   - D receives X's inbound. D owns the offer and its outbound is viable, so D discards
       *     X's inbound and keeps its own.
       * One connection, D→X, answered by X. Both sides got there alone.
       *
       * And if D's own outbound had also wedged, classifyCall reports it dead after
       * NEGOTIATION_BUDGET_MS, so D answers X's inbound instead of stranding them.
       */
      peer.on("call", (call) => {
        const peerId = call.peer;
        noteCall(call, "in");
        // Shared with callPeerIfReady's tie-break, so the dial side and the answer side can
        // never drift apart on who is supposed to initiate.
        const theyOwnTheOffer = !weOwnTheOffer(openPeerIdRef.current, peerId);
        const others = connectionsTo(peerId).filter((c) => c !== call);

        if (!theyOwnTheOffer) {
          // We own the offer for this pair. Keep our own outbound iff it is genuinely still
          // viable; this inbound is then the redundant half of a collision and is closed HERE
          // rather than left to rot in peer.connections as a permanently-live corpse.
          const ourOutbound = others.find(
            (c) => metaFor(c).dir === "out" && classifyCall(c) !== "dead",
          );
          if (ourOutbound) {
            discardCall(call, "glare loser: we own the offer for this pair");
            return;
          }
          // No viable outbound of ours -- never dialled (our stream is still coming up), wedged,
          // or failed. Accept theirs rather than strand them.
          console.info(`[peer] accepting inbound from ${peerId} despite owning the offer: no viable outbound`);
        } else {
          cancelSelfPromotion(peerId);
        }

        // Their call wins. Drop every other connection to this peer so exactly one survives:
        // our self-promoted outbound, any corpse, and any older inbound.
        //
        // This deliberately supersedes even a connection we currently believe is CONNECTED.
        // The remote only dials when it has nothing at all (callPeerIfReady returns early on
        // both "connected" and "connecting", and the sweep skips those too), so an inbound offer
        // is positive evidence that our end of that pair is a zombie — one side's pc reporting
        // "connected" while the other has already torn down. Refusing the offer to protect the
        // zombie is what leaves a permanently one-way tile, since the remote would keep dialing
        // into a wall. Warned rather than logged quietly, so genuine churn would be visible.
        const supersededLive = others.some((c) => classifyCall(c) === "connected");
        if (supersededLive) {
          console.warn(`[peer] replacing an apparently-connected link to ${peerId}: they re-dialed, so our end is stale`);
        }
        others.forEach((c) => discardCall(c, "superseded by inbound"));

        call.on("error", (err) => console.error("🛑 incoming call err", peerId, err));

        let waitAttempts = 0;
        const answered = (fn: () => void) => {
          // peerjs throws (reading 'startConnection' of null) when answer() lands on
          // a connection that was torn down while we waited for the camera.
          try { fn(); return true; } catch (e) { console.warn("⚠️ could not answer call, peer gone", e); return false; }
        };
        const waitForLocalStream = () => {
          const localStream = localStreamRef?.current;
          if (localStream) {
            // Paced. This is the larger half of the burst for someone joining a busy room: glare
            // means they are DIALED BY roughly half the room, so several inbound calls land at
            // once and each answer pushes an ANSWER plus trickled candidates onto the one
            // signaling socket. Sharing the pacer with the dial side is the point -- both write
            // to the same socket, so spacing them separately would still let them collide.
            pace(() => {
              if (teardownRef.current) return;
              const fresh = localStreamRef?.current ?? localStream;
              // Same reconciliation as dial() -- see screenShareOutgoingAudioTrackRef's
              // declaration.
              const audioTracks = screenShareOutgoingAudioTrackRef.current
                ? [screenShareOutgoingAudioTrackRef.current]
                : fresh.getAudioTracks();
              const ok = answered(() => call.answer(
                screenTrackRef.current
                  ? new MediaStream([screenTrackRef.current, ...audioTracks])
                  : fresh
              ));
              // registerCall AFTER answer(): peerjs only builds the RTCPeerConnection inside
              // answer(), so attaching the watchdog any earlier would find no pc to listen on.
              if (ok) registerCall(peerId, call, "in");
            });
          } else if (waitAttempts < 30) {
            waitAttempts++;
            // Jittered. A flat 200ms poll phase-locks every inbound call still waiting on local
            // media: they all retry on the same cadence and all answer on the very tick the
            // stream lands. The pacer would serialize them anyway, but arriving spread out keeps
            // the queue short rather than deep.
            //
            // Centred on the original 200ms rather than widened around it: this wait is a term in
            // NEGOTIATION_BUDGET_MS (see peerLinkHealth.ts), so a bigger spread would eat the ICE
            // window. 170-230ms de-phases fine and holds the worst case near where it was.
            setTimeout(waitForLocalStream, 170 + Math.random() * 60);
          } else {
            // Camera unavailable — answer without local stream so we can still receive remote
            // video. That leaves the connection with no senders of our own, so record the peer:
            // drainPendingPeers rebuilds it once media arrives, because no later track swap can
            // attach audio to a connection that never had a sender (A5).
            if (!screenTrackRef.current) answeredWithoutMediaRef.current.add(peerId);
            pace(() => {
              if (teardownRef.current) return;
              const ok = answered(() => call.answer(screenTrackRef.current ? new MediaStream([screenTrackRef.current]) : new MediaStream()));
              if (ok) {
                registerCall(peerId, call, "in");
                // No audio/video sender exists on this connection at all -- ICE will still
                // reach "connected" once it comes up (ICE has no concept of "but is either
                // side sending anything"), so classifyCallHealth alone can never tell this
                // apart from a genuinely healthy link, and the sweep would skip it forever.
                // See reconnectPeersAnsweredWithoutMedia, which is what actually fixes this
                // once local media is finally ready.
                metaFor(call).answeredWithoutMedia = true;
              }
            });
          }
        };
        waitForLocalStream();
      });
    }

    // Replace a dead Peer with a new one, bounded so a peer server that is simply
    // down doesn't spin. The abandoned peerId is left for the presence server's
    // liveness reap to clear (see RegisterSession) — it is already built for
    // exactly this, since PeerJS mints a new id per rejoin anyway.
    function rebuildPeer(reason: string) {
      if (teardownRef.current) return;
      recordDiag("signal", "peer-rebuild", undefined, {
        reason,
        attempt: peerRetriesRef.current + 1,
        max: MAX_PEER_REBUILDS,
      });
      if (
        peerRetriesRef.current >= MAX_PEER_REBUILDS ||
        peerRebuildTotalRef.current >= MAX_PEER_REBUILDS_PER_SESSION
      ) {
        setMediaLinkError(
          `Video connection unavailable (${reason}) — reconnecting failed ${MAX_PEER_REBUILDS} times. Use Retry, or rejoin the session.`
        );
        return;
      }
      const attempt = (peerRetriesRef.current += 1);
      peerRebuildTotalRef.current += 1;
      const delay = 1000 * 2 ** (attempt - 1);
      setMediaLinkError(
        `Video connection unavailable (${reason}) — retrying (${attempt}/${MAX_PEER_REBUILDS})…`
      );
      try { peerRef.current?.destroy(); } catch (e) { console.debug("peer already destroyed", e); }
      peerRef.current = null;
      cancelAllSelfPromotions();
      // Refresh the relay credential while the backoff runs, so the timer's createPeer() finds a
      // warm cache. Not awaited and not forced: primeIceServers is a synchronous no-op while the
      // cached credential is outside its expiry skew, so the common rebuild costs nothing, and a
      // rebuild that *waited* on a dead credentials endpoint would turn a recoverable signaling
      // blip into a stalled reconnect.
      void primeIceServers().then(reconcileTurnProvisioning);
      // Same for the sign-in: createPeer must stay synchronous and reads the stored token, so
      // renew it now and the timer's createPeer() finds a live one instead of an expired one.
      void tokenForReconnect();
      window.clearTimeout(peerRebuildTimerRef.current ?? undefined);
      peerRebuildTimerRef.current = window.setTimeout(() => {
        if (teardownRef.current) return;
        createPeer();
      }, delay);
    }
    // Exposed so the banner's Retry button can force an immediate attempt.
    retryMediaLinkRef.current = () => {
      peerRetriesRef.current = 0;
      window.clearTimeout(peerRebuildTimerRef.current ?? undefined);
      try { peerRef.current?.destroy(); } catch (e) { console.debug("peer already destroyed", e); }
      peerRef.current = null;
      cancelAllSelfPromotions();
      setMediaLinkError("Reconnecting video…");
      // Retry is the user's escape hatch from a wedged link, and a missing or expired relay
      // credential is one thing that can wedge it. Force a refresh, but don't block the click on
      // the network: createPeer uses whatever the cache holds now, and the refreshed credential
      // lands in the live config in time for the next connection.
      void primeIceServers({ force: true }).then(reconcileTurnProvisioning);
      peerBootstrapped = true;
      createPeer();
    };

    // Credentials are primed *before* the first createPeer(), never inside it. createPeer and
    // rebuildPeer are mutually recursive hoisted function declarations; making either async would
    // turn every rebuild into a floating promise and every error handler into a race. Priming a
    // synchronous cache leaves both exactly as they are.
    //
    // A useEffect cleanup must be returned synchronously, hence a void'd async IIFE rather than
    // an async effect body.
    // Diagnostics must reflect live state, not a snapshot from whichever primeIceServers() call
    // happened to run first -- a credential can expire and fail to refresh hours into a call, and
    // every prime attempt (bootstrap, rebuild backoff, forced retry, periodic refresh) needs to
    // re-check this the same way once it settles.
    const reconcileTurnProvisioning = () => recordTurnProvisioning(isTurnProvisioned());
    void (async () => {
      const outcome = await primeIceServers({ budgetMs: ICE_PRIME_BUDGET_MS });
      if (cancelled || peerBootstrapped) return;
      peerBootstrapped = true;

      // Lets the diagnostics classifier tell "no relay was ever offered" apart from "a relay was
      // offered and the allocation failed" — the same candidate inventory, opposite fixes.
      if (outcome.source !== "turn" && outcome.reason === "timeout") {
        // The budget elapsed but primeIceServers' own request is still in flight and can still
        // mutate the live ICE config with a relay entry -- asserting a terminal "no relay" here
        // would be permanently wrong once it lands. Reconcile once it actually settles, reusing
        // the same in-flight request (no budgetMs -> no duplicate fetch) instead of guessing.
        void primeIceServers().then(() => {
          if (cancelled) return;
          reconcileTurnProvisioning();
        });
      } else {
        reconcileTurnProvisioning();
      }

      recordDiag("signal", "ice-config", undefined, {
        source: outcome.source,
        // URLs only — never the RTCIceServer objects, which carry the credential.
        iceServers: describeIceServers(),
        ...(outcome.source === "turn"
          ? { turnUriCount: outcome.turnUriCount, ttlSeconds: outcome.ttlSeconds }
          : { fallbackReason: outcome.reason, status: outcome.status }),
        host: PEER_CONFIG.host,
        secure: PEER_CONFIG.secure,
      });

      // "not-configured" is the backend saying it has no relay, which is normal in dev and CI —
      // not worth a warning. Anything else means a relay exists and we failed to get at it, which
      // is worth surfacing: console.warn is captured into the escalation log buffer, so this
      // reaches a support ticket. Reason and status only, never the credential.
      if (outcome.source === "stun-only" && outcome.reason !== "not-configured") {
        console.warn(
          `[ice] TURN unavailable (${outcome.reason}${outcome.status ? ` ${outcome.status}` : ""}) — continuing STUN-only`
        );
      }

      createPeer();
    })();

    // A healthy Peer is never rebuilt, so nothing else would ever refresh the credential — and
    // the fifth participant joining a call at T+90min would be handed an expired one and fail to
    // connect for no visible reason. Cheap to run unconditionally: primeIceServers no-ops while
    // the cache is outside its expiry skew, so against a 1h TTL this is ~6 real requests an hour.
    // Rotation reaches connections made afterwards without disturbing the ones already up.
    const ICE_REFRESH_INTERVAL_MS = 10 * 60_000;
    iceRefreshTimerRef.current = window.setInterval(() => {
      if (teardownRef.current) return;
      void primeIceServers().then(reconcileTurnProvisioning);
    }, ICE_REFRESH_INTERVAL_MS);

    // No-media mode: user opted out of camera+mic via RecoveryFallback. Skip acquisition.
    if (noMediaMode) {
      setIsCameraLoading(false);
      setIsCameraOff(true);
      setIsMuted(true);
      mediaAcquiredRef.current = true;
      maybeSendInitialCameraState(true);
      maybeSendInitialMuteState(true);
    } else if (!navigator.mediaDevices?.getUserMedia) {
      setIsCameraLoading(false);
      setCameraError("Camera/microphone access requires HTTPS or a local network connection.");
    } else {
      // Resolution/frame-rate requested up front, capped at a size the mesh can sustain with
      // several simultaneous outbound connections -- see applyVideoQualityCap's bitrate cap for
      // the other half of this, and buildVideoConstraint for why these numbers.
      const videoConstraint = audioOnlyMode ? false : buildVideoConstraint({ cameraDeviceId });
      // Native suppression is requested OFF when RNNoise is wanted and the environment
      // looks capable — Chrome only honours this constraint at acquisition time, and
      // leaving it on meant both suppressors stacked (audibly worse voice). If RNNoise
      // then fails anyway, the .then() below re-acquires with suppression forced on, so
      // "neither suppressor running" is still unreachable. See buildAudioConstraint.
      const audioConstraint = buildAudioConstraint({ micDeviceId, noiseCancellation });

      acquireWithRecovery({
        constraints: { video: videoConstraint, audio: audioConstraint },
        closeAudioContexts: () => {
          teardownDspChain();
        },
        buildSnapshot: (): RecoverySnapshot => ({
          version: 1,
          timestamp: Date.now(),
          room: room ?? "",
          displayName,
          role: new URLSearchParams(window.location.search).get("role"),
          deviceSelections: { cameraId: cameraDeviceId ?? "", micId: micDeviceId ?? "" },
          preferences: { noiseCancel: noiseCancellation, voiceEnhance: voiceEnhancement },
        }),
      })
        .then(async (rawStream) => {
          // Generation guard: React StrictMode double-invokes this effect in dev, so
          // two acquisitions can be in flight together. Whichever finishes last wins;
          // the other discards its own work below instead of corrupting shared state.
          const runId = ++dspRunIdRef.current;
          rawStreamRef.current = rawStream;
          teardownDspChain();

          const built = await buildDspChainSafe(rawStream, {
            noiseCancellation,
            voiceEnhancement,
          }, "acquire");

          if (runId !== dspRunIdRef.current) {
            discardStaleDspChain(built);
            // This run's own camera/mic grab is orphaned once a newer run has taken
            // over rawStreamRef — release the hardware rather than leak it.
            if (rawStreamRef.current !== rawStream) {
              rawStream.getTracks().forEach((t) => t.stop());
            }
            return;
          }
          // We acquired with native suppression OFF betting RNNoise would start. If that
          // bet lost, this stream has no suppression of any kind — the exact unsafe state
          // this whole ticket exists to prevent. Chrome won't let us switch it back on a
          // live track, so re-acquire with it forced on. Rare path: the capability check
          // already passed, so this only fires on a genuine runtime failure (blocked
          // worklet fetch, WASM error).
          let active = built;
          let activeRaw = rawStream;

          if (noiseCancellation && built.rnnoise !== "active" && !built.nativeSuppression) {
            dspLog.warn("re-acquiring mic with native suppression forced on — rnnoise failed");
            discardStaleDspChain(built);
            rawStream.getTracks().forEach((t) => t.stop());
            const retryId = ++dspRunIdRef.current;
            const retryStream = await navigator.mediaDevices.getUserMedia({
              video: videoConstraint,
              audio: buildAudioConstraint({ micDeviceId, forceNativeSuppression: true }),
            });
            if (retryId !== dspRunIdRef.current) {
              retryStream.getTracks().forEach((t) => t.stop());
              return;
            }
            rawStreamRef.current = retryStream;
            // voiceEnhancement only — RNNoise is known broken in this session, and
            // retrying it would just fail again and re-enter this branch.
            const retryBuilt = await buildDspChainSafe(retryStream, {
              noiseCancellation: false,
              voiceEnhancement,
            }, "acquire-retry");
            if (retryId !== dspRunIdRef.current) {
              discardStaleDspChain(retryBuilt);
              return;
            }
            // Same fix as reapplyAudioDsp's rescue: "disabled" is right for a genuine
            // user preference, wrong here -- RNNoise was forced off because it just
            // failed, not by choice. Report the real reason so AudioDspStatusIndicator
            // shows the amber "running on browser suppression" warning instead of no
            // badge at all.
            retryBuilt.rnnoise = "fallback-native";
            active = retryBuilt;
            activeRaw = retryStream;
          }

          commitDspChain(active, activeRaw);
          const stream = active.stream;

          // Tells the encoder to sacrifice sharpness before framerate -- the same intent as the
          // "maintain-framerate" degradationPreference set in applyVideoQualityCapToPc, but it
          // applies from the moment the track exists, whereas that one only runs once a remote
          // stream has arrived. Also covers browsers whose setParameters ignores
          // degradationPreference. One assignment here reaches every acquisition path: the DSP
          // chain only rebuilds audio, so this is the same track object getUserMedia returned,
          // on the normal path, the RNNoise retry above, and every MediaRecovery fallback tier.
          // Per spec an unrecognized value is a no-op, so this cannot throw.
          stream.getVideoTracks().forEach((t) => { t.contentHint = "motion"; });

          // What the camera actually gave us, which is not necessarily what was asked for: the
          // constraint uses `ideal`, so a device with no matching mode returns its nearest format
          // and succeeds silently. Nothing else can answer this — videoStats' outRes/inRes come
          // from the RTP sender, after scaleResolutionDownBy, and so describe the encoder rather
          // than the camera.
          const captureSettings = describeCaptureSettings(stream);
          if (captureSettings) {
            recordDiag("media", "capture-settings", undefined, {
              ...captureSettings,
              requested: `${CAPTURE_WIDTH}x${CAPTURE_HEIGHT}@${CAPTURE_FRAME_RATE}`,
            });
          }

          const existing = localStreamRef.current;
          if (existing && existing !== stream) existing.getTracks().forEach((t) => t.stop());
          localStreamRef.current = stream;
          // Apply whatever mic/camera state was chosen in the pre-join preview —
          // getUserMedia always acquires tracks enabled regardless of that choice,
          // so without this the room ignores a lawyer/client who muted before
          // clicking Start and joins them live anyway. Only on the first
          // acquisition — see hasAppliedInitialDevicePreferenceRef above.
          if (!hasAppliedInitialDevicePreferenceRef.current) {
            hasAppliedInitialDevicePreferenceRef.current = true;
            if (!initialDevicePreferenceRef.current.micEnabled) {
              stream.getAudioTracks().forEach((t) => { t.enabled = false; });
            }
            if (!initialDevicePreferenceRef.current.videoEnabled) {
              stream.getVideoTracks().forEach((t) => { t.enabled = false; });
            }
            // Also exactly-once, and exactly here: this is the first moment localStreamRef
            // has ever held real media, which is the only moment an earlier empty-answer
            // (waitForLocalStream giving up while this acquisition was still in flight) can
            // be fixed. See reconnectPeersAnsweredWithoutMedia -- it no-ops when there's
            // nothing to fix, so this is free on the ordinary fast-join path.
            reconnectPeersAnsweredWithoutMedia(stream);
          }
          // The line above just stopped the tracks an in-progress recording may be holding.
          // See refreshLocalRecordingSource's INVARIANT — any future code that reassigns
          // localStreamRef (e.g. rebuilding the audio pipeline mid-call) must call this too.
          refreshLocalRecordingSource();
          setLocalStreamReady(true);
          attachSpeakerAnalyser("__local__", stream);

          if (localVideoRef.current && stream.getVideoTracks().length > 0) {
            localVideoRef.current.srcObject = stream;
            localVideoRef.current.muted = true;
            localVideoRef.current.play().catch(console.warn);
          }
          if (audioOnlyMode) setIsCameraOff(true);

          // Ground truth from the actual acquired tracks — covers audioOnlyMode
          // (no video track at all), the pre-join preference (track disabled
          // above), and the ordinary both-on case, in one check.
          const cameraOffNow = stream.getVideoTracks().length === 0 || stream.getVideoTracks().every((t) => !t.enabled);
          const mutedNow = stream.getAudioTracks().length === 0 || stream.getAudioTracks().every((t) => !t.enabled);
          mediaAcquiredRef.current = true;
          maybeSendInitialCameraState(cameraOffNow);
          maybeSendInitialMuteState(mutedNow);

          setIsCameraLoading(false);
          setShowRecoveryFallback(false);
          drainPendingPeers(stream);
        })
        .catch(async (err) => {
          console.warn("[media] acquire failed, name=", err?.name, err);
          console.error("🛑 acquireWithRecovery failed:", err);
          setIsCameraLoading(false);
          // Local media is unavailable, but peers that already knocked/joined and are
          // parked in pendingPeerIdsRef must not be silently dropped — connect to them
          // with an empty stream so the user can still *receive* remote video, mirroring
          // the no-local-stream branch of the incoming-call handler above.
          drainPendingPeers(emptyStreamRef.current!);
          if (err instanceof MediaUnrecoverableError) {
            const devices = await navigator.mediaDevices.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
            setRecoveryDiag({
              lastErrorName: err.lastError?.name,
              attempted: err.attempted,
              devices,
            });
            setShowRecoveryFallback(true);
            return;
          }
          const name = err instanceof Error ? err.name : "";
          setCameraError(
            name === "NotAllowedError"
              ? "Camera/mic access denied. Click the camera icon in your browser's address bar and allow access."
              : name === "OverconstrainedError"
              ? "Selected device is no longer available. Reopen device settings to refresh."
              : "Could not access camera or microphone. Check your browser permissions.",
          );
        });
    }

    return () => {
      // First thing: stop an in-flight credential prime from building a Peer (or recording a diag
      // event into an already-ended session) after this mount is gone. The request itself is
      // deliberately NOT aborted — letting it finish warms the module-level cache, so a
      // StrictMode remount or a SessionPage retry finds it ready and skips the wait entirely.
      cancelled = true;
      console.log("[rejoin] VideoConference unmount, url=", window.location.href);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      connectPresenceRef.current = null;
      intentionalCloseRef.current = true;
      // Invalidates any acquisition/toggle still in flight (StrictMode's phantom
      // remount or a genuine unmount) so it self-cleans on resolution instead of
      // committing to refs belonging to a torn-down (or already-replaced) instance.
      dspRunIdRef.current += 1;
      // Before destroying the peer: destroy() emits "disconnected", and without
      // this flag that handler would try to reconnect (or schedule a rebuild) on
      // the way out, leaving an orphan Peer behind after the user left the room.
      teardownRef.current = true;
      // Cancel any in-flight attach retries: each holds a remote MediaStream and this
      // component's closure, and nothing else would ever stop them (M2). Read through the
      // captured map rather than the ref, which the lint rule cannot prove is still the
      // same object by the time this cleanup runs.
      attachTimers.forEach((id) => window.clearTimeout(id));
      attachTimers.clear();
      // Drop every queued dial/answer. The individual actions re-check teardownRef anyway, but
      // clearing the timers means nothing is left holding a reference to a torn-down peer.
      signalPacerRef.current?.cancelAll();
      // Marks the diagnostics session finished without clearing it — the export stays available
      // after the call, which is usually when someone thinks to grab it. What this prevents is a
      // rejoin of the same room resuming the old session and carrying its stale peers forward.
      endDiagSession();
      retryMediaLinkRef.current = null;
      if (peerRebuildTimerRef.current) { window.clearTimeout(peerRebuildTimerRef.current); peerRebuildTimerRef.current = null; }
      if (iceRefreshTimerRef.current) { window.clearInterval(iceRefreshTimerRef.current); iceRefreshTimerRef.current = null; }
      cancelAllSelfPromotions();
      peerRetriesRef.current = 0;
      screenTrackRef.current?.stop(); screenTrackRef.current = null;
      cameraStreamRef.current = null;
      // Routes through the shared teardown so the DSP AudioContext is closed too —
      // calling the stage cleanups alone would leak it now that both stages share one.
      teardownDspChain();
      rawStreamRef.current?.getTracks().forEach((t) => t.stop());
      rawStreamRef.current = null;
      stopAllLocalMediaTracks();
      if (peerRef?.current) { peerRef.current.destroy(); peerRef.current = null; }
      if (socketRef?.current) { socketRef.current.close(); socketRef.current = null; }
      if (joinRetryTimerRef.current) { window.clearInterval(joinRetryTimerRef.current); joinRetryTimerRef.current = null; }
      joinRetryCountRef.current = 0;
      clearKnockRetry();
      clearJoiningTimeout();
      if (presenceReconnectTimerRef.current) { window.clearTimeout(presenceReconnectTimerRef.current); presenceReconnectTimerRef.current = null; }
      presenceReconnectAttemptsRef.current = 0;
      if (openPeerIdRef.current) removeParticipant(openPeerIdRef.current);
      wsReadyRef.current = false; peerReadyRef.current = false;
      openPeerIdRef.current = null; hasSentJoinRef.current = false;
      pendingPeerIdsRef.current.clear();

      // Recording cleanup
      if (mediaRecorderRef.current?.state !== "inactive") {
        mediaRecorderRef.current?.stop();
      }
      recordingDisplayStreamRef.current?.getTracks().forEach((t) => t.stop());
      recordingDisplayStreamRef.current = null;
      recordingAudioContextRef.current?.close();
      recordingAudioContextRef.current = null;
      mediaRecorderRef.current = null;
      recordingChunksRef.current = [];
    };
    // acquireNonce/audioOnlyMode/noMediaMode are bumped by recovery handlers below to retrigger the effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, acquireNonce, audioOnlyMode, noMediaMode]);

  // RecoveryFallback handlers — trigger a fresh acquisition cycle.
  const handleRecoveryRetry = () => {
    setShowRecoveryFallback(false);
    setCameraError(null);
    setIsCameraLoading(true);
    // Both flags cleared, or Retry is not a retry. After "Continue with audio only" the video
    // constraint is false, so a later Retry re-ran the same audio-only acquisition and video
    // could never come back for that session — with nothing said about why (V7).
    setAudioOnlyMode(false);
    setNoMediaMode(false);
    setAcquireNonce((n) => n + 1);
  };
  const handleRecoveryAudioOnly = () => {
    setShowRecoveryFallback(false);
    setCameraError(null);
    setIsCameraLoading(true);
    setAudioOnlyMode(true);
    setNoMediaMode(false);
    setAcquireNonce((n) => n + 1);
  };
  const handleRecoveryNoMedia = () => {
    setShowRecoveryFallback(false);
    setCameraError(null);
    setIsCameraLoading(true);
    setNoMediaMode(true);
    setAudioOnlyMode(false);
    setAcquireNonce((n) => n + 1);
  };

  const attachSpeakerAnalyser = (peerId: string, stream: MediaStream) => {
    const existing = speakerAnalysersRef.current.get(peerId);
    // Disconnect just this peer's node — never close the shared context, or every other
    // peer's speaking indicator dies the moment this one peer reattaches.
    if (existing) { try { existing.source.disconnect(); } catch { /* already disconnected */ } speakerAnalysersRef.current.delete(peerId); }
    if (!stream.getAudioTracks().some(t => t.readyState === "live")) return;
    try {
      if (!speakerCtxRef.current || speakerCtxRef.current.state === "closed") {
        speakerCtxRef.current = new AudioContext();
      }
      const ctx = speakerCtxRef.current;
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.5;
      source.connect(analyser);
      speakerAnalysersRef.current.set(peerId, { analyser, source, data: new Uint8Array(new ArrayBuffer(analyser.fftSize)) });
    } catch { /* non-fatal — some environments block AudioContext */ }
  };

  const removeSpeakerAnalyser = (peerId: string) => {
    const entry = speakerAnalysersRef.current.get(peerId);
    // Same rule as above: disconnect this peer's node only. The shared context is closed in
    // exactly one place — the speaker-poller's unmount cleanup — once everyone is really gone.
    if (entry) { try { entry.source.disconnect(); } catch { /* already disconnected */ } speakerAnalysersRef.current.delete(peerId); }
    silenceCountersRef.current.delete(peerId);
    // Store, not component state — and the store outlives this component, so a departing peer
    // must be dropped explicitly or their ring would linger on a recycled tile.
    const speaking = useSpeakingState.getState().ids;
    if (speaking.has(peerId)) {
      const next = new Set(speaking);
      next.delete(peerId);
      useSpeakingState.getState().setSpeaking(next);
    }
  };

  // Audio health for the server log: once a minute per participant, at once on a dropout or a
  // warning event. Reads everything through refs, so it lives for the whole call.
  useEffect(() => {
    const send = (json: string) => {
      // Before join the server refuses room messages and logs each refusal; nothing to say yet.
      const ws = socketRef.current;
      if (!hasSentJoinRef.current || !ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(json);
    };
    const remoteUnwatch = remoteTrackUnwatchRef.current;
    let reporter: AudioHealthReporter | null = null;
    const events = createAudioEventTracker({ onEvent: (ev) => reporter?.onEvent(ev) });
    reporter = createAudioHealthReporter(send, { events });
    audioEventsRef.current = events;
    audioReporterRef.current = reporter;

    const onVisibility = () =>
      recordAudioEvent(document.visibilityState === "hidden" ? "tab-hidden" : "tab-visible");
    document.addEventListener("visibilitychange", onVisibility);

    const onDeviceChange = () => {
      navigator.mediaDevices
        ?.enumerateDevices()
        .then((devices) =>
          // Counts only: device labels carry people's names ("Juan's AirPods").
          recordAudioEvent("devices-changed", {
            audio_in: devices.filter((d) => d.kind === "audioinput").length,
            audio_out: devices.filter((d) => d.kind === "audiooutput").length,
          }),
        )
        .catch(() => {});
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);

    type PressureRecord = { state: string };
    type PressureObserverCtor = new (cb: (records: PressureRecord[]) => void) => {
      observe: (source: "cpu", opts?: { sampleInterval?: number }) => Promise<void>;
      disconnect: () => void;
    };
    const Pressure = (window as unknown as { PressureObserver?: PressureObserverCtor }).PressureObserver;
    let lastPressure = "";
    let pressure: InstanceType<PressureObserverCtor> | null = null;
    try {
      if (Pressure) {
        pressure = new Pressure((records) => {
          const state = records[records.length - 1]?.state;
          if (state && state !== lastPressure) {
            lastPressure = state;
            recordAudioEvent("cpu-pressure", { state });
          }
        });
        pressure.observe("cpu", { sampleInterval: 2000 }).catch(() => {});
      }
    } catch { /* not available in this browser */ }

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
      try { pressure?.disconnect(); } catch { /* already gone */ }
      micCutMonitorStopRef.current?.();
      micCutMonitorStopRef.current = null;
      micTrackUnwatchRef.current?.();
      micTrackUnwatchRef.current = null;
      remoteUnwatch.forEach((unwatch) => unwatch());
      remoteUnwatch.clear();
      reporter?.stop();
      audioReporterRef.current = null;
      audioEventsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-once; everything is read through refs
  }, []);

  // Connection report for the server log: who this browser is linked to and whether each link
  // carries sound and picture. Read-only over refs and peer connections, so it cannot change
  // the call; its own timer, because the stats loop stops when there is no connection at all,
  // which is the case it most needs to report.
  useEffect(() => {
    const send = (json: string): boolean => {
      const ws = socketRef.current;
      if (!hasSentJoinRef.current || !ws || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(json);
      return true;
    };
    // Ranked on raw pc states, not classifyCall: metaFor stamps an unseen call as new, and a
    // diagnostic must not reset any connection's negotiation budget.
    const rank = (call: MediaConnection): number => {
      const pc = call.peerConnection;
      if (!pc) return 1;
      const ice = pc.iceConnectionState;
      if (pc.connectionState === "connected" || ice === "connected" || ice === "completed") return 3;
      if (pc.connectionState === "new" || pc.connectionState === "connecting") return 2;
      return 0;
    };
    const snapshot = (): ConnSnapshot => {
      const peer = peerRef.current;
      const signaling: ConnSnapshot["signaling"] =
        !peer || peer.destroyed || peer.disconnected ? "down" : peer.open ? "open" : "connecting";
      const myId = openPeerIdRef.current;
      const ids = new Set(Object.keys(participantsRef.current));
      for (const id of Object.keys(peer?.connections ?? {})) {
        if (connectionsTo(id).length > 0) ids.add(id);
      }
      const summaries = new Map(getPeerSummaries().map((s) => [s.peerId, s]));
      const turnKnown = isTurnKnownProvisioned();
      const now = Date.now();
      const links = [...ids]
        .filter((id) => id !== myId && !ownPeerIdsRef.current.has(id))
        .sort()
        .map((id): LinkReport => {
          const best = connectionsTo(id).reduce<MediaConnection | null>(
            (a, c) => (a === null || rank(c) > rank(a) ? c : a),
            null,
          );
          const pc = best?.peerConnection;
          const flow = mediaFlowRef.current.get(id);
          const path = audioPathRef.current.get(id);
          const diag = linkDiagnosis(summaries.get(id), now, turnKnown);
          return {
            p: id,
            state: !best ? (pendingPeerIdsRef.current.has(id) ? "parked" : "none") : pc ? pc.connectionState : "awaiting-answer",
            ice: pc?.iceConnectionState ?? "-",
            path: path === "direct" || path === "relay" ? path : "unknown",
            audio: pc ? flow?.audio ?? "unknown" : "none",
            video: pc ? flow?.video ?? "unknown" : "none",
            vcodec: pc ? flow?.vcodec ?? "-" : "-",
            vdec: pc ? flow?.vdec ?? "-" : "-",
            vfps: pc ? flow?.vfps ?? null : null,
            vfreeze: pc ? flow?.vfreeze ?? null : null,
            qlim: pc ? flow?.qlim ?? "-" : "-",
            vplay: pc ? videoPlaybackOf(videoRefs.current?.[id], flow?.video ?? "unknown") : "-",
            dials: summaries.get(id)?.dialAttempts ?? 0,
            drops: summaries.get(id)?.iceDrops ?? 0,
            offer: weOwnTheOffer(myId, id) ? "ours" : "theirs",
            verdict: diag.verdict,
            pair: diag.pair ? `${diag.pair.local}/${diag.pair.remote}/${diag.pair.protocol}` : null,
            cand: diag.cand,
          };
        });
      const turn = turnKnown === undefined ? "unknown" : turnKnown ? "yes" : "no";
      return { signaling, turn, links };
    };
    const reporter = createConnectionReporter(send, snapshot);
    return () => reporter.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-once; everything is read through refs
  }, []);

  // Chat report for the server log: how far each chat line got. Here rather than in Chat because
  // this owns the socket and the roster; chat's own state is read from chatDiagnostics.
  useEffect(() => {
    if (ROOM_CHAT_TRANSPORT !== "mls") return;
    const send = (json: string): boolean => {
      const ws = socketRef.current;
      if (!hasSentJoinRef.current || !ws || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(json);
      return true;
    };
    const toHex = (npub: string): string => {
      try {
        return convertToHex(npub) ?? "";
      } catch {
        return "";
      }
    };
    const reporter = createChatReporter(send, () =>
      chatSnapshotFrom(useCallTypes.getState().participantNpubs, openPeerIdRef.current, toHex),
    );
    return () => reporter.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-once; everything is read through refs
  }, []);

  useEffect(() => {
    audioReporterRef.current?.setContext({ sharingScreen: isSharingScreen, selfMuted: isMuted });
  }, [isSharingScreen, isMuted]);

  const attachLocalVideo = useCallback((el: HTMLVideoElement | null) => {
    (localVideoRef as React.MutableRefObject<HTMLVideoElement | null>).current = el;
    if (!el || !localStreamRef.current) return;
    el.srcObject = localStreamRef.current;
    el.muted = true;
    el.play().catch(console.warn);
  }, [localVideoRef, localStreamRef]);

  // While you share, localVideoRef belongs to the shared-screen element, so your own tile takes
  // the camera through its own ref: one ref on both left whichever element mounted first blank.
  const attachShareCamera = useCallback((el: HTMLVideoElement | null) => {
    const stream = cameraStreamRef.current ?? localStreamRef.current;
    if (!el || !stream) return;
    el.srcObject = stream;
    el.muted = true;
    el.play().catch(console.warn);
  }, [localStreamRef]);

  useEffect(() => {
    const THRESHOLD = 0.012;
    const SILENCE_FRAMES = 12; // ~1.2 s at 100 ms poll before clearing indicator

    speakerPollerRef.current = window.setInterval(() => {
      const speaking = new Set<string>();
      for (const [peerId, { analyser, data }] of speakerAnalysersRef.current) {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
        if (Math.sqrt(sum / data.length) > THRESHOLD) speaking.add(peerId);
      }

      // Publish to the speaking store, not component state: this fires several times a second
      // in a real conversation, and routing it through onRosterChange used to re-render
      // SessionPage and the Quill editor every time. See States/SpeakingStates.ts.
      // The unchanged-bail is preserved exactly — nothing is published when nothing changed.
      const prev = useSpeakingState.getState().ids;
      let changed = false;
      const next = new Set(prev);
      for (const id of speaking) {
        if (!next.has(id)) { next.add(id); changed = true; }
        silenceCountersRef.current.delete(id);
      }
      for (const id of prev) {
        if (!speaking.has(id)) {
          const count = (silenceCountersRef.current.get(id) ?? 0) + 1;
          silenceCountersRef.current.set(id, count);
          if (count >= SILENCE_FRAMES) { next.delete(id); silenceCountersRef.current.delete(id); changed = true; }
        }
      }
      if (changed) useSpeakingState.getState().setSpeaking(next);
    }, 100);

    return () => {
      if (speakerPollerRef.current) window.clearInterval(speakerPollerRef.current);
      // The speaking store outlives this component, so stale ids would survive a rejoin and
      // light up rings on whoever inherited those peer ids.
      useSpeakingState.getState().clear();
      // Everyone's really gone at this point (unmount), so this is the one place allowed to
      // close the shared context — per-peer attach/remove only ever disconnect their own node.
      for (const { source } of speakerAnalysersRef.current.values()) { try { source.disconnect(); } catch { /* already disconnected */ } }
      speakerAnalysersRef.current.clear();
      try { speakerCtxRef.current?.close(); } catch { /* already closed */ }
      speakerCtxRef.current = null;
    };
  }, []);

  const attachStream = (peerId: string, stream: MediaStream) => {
    streamRegistryRef.current.set(peerId, stream);
    watchRemoteAudio(peerId, stream);
    // If a recording is already running, fold the new arrival in — otherwise anyone who
    // joins mid-recording is silent in the file.
    addPeerToRecordingMix(peerId, stream);
    // The registry is a ref, so tiles can't react to it — mirror membership into
    // state so a tile can drop its "Connecting…" overlay the moment media lands.
    setStreamedPeerIds((prev) => (prev.has(peerId) ? prev : new Set(prev).add(peerId)));
    // Bounded, cancellable, and dropped on teardown. This used to recurse at 5Hz for ever
    // with no cap, no teardown check and no stored handle — so a tile that never appeared
    // held the remote MediaStream and this whole closure indefinitely, and because unmount
    // swaps `videoRefs` for a fresh object the loop could never see the new one. Every
    // leaked loop survived the remount and accumulated (M2).
    const existing = attachTimersRef.current.get(peerId);
    if (existing !== undefined) window.clearTimeout(existing);
    attachTimersRef.current.delete(peerId);
    let attempts = 0;
    const tryAttach = () => {
      if (teardownRef.current) return;
      const videoEl = videoRefs.current?.[peerId];
      if (videoEl) {
        attachTimersRef.current.delete(peerId);
        videoEl.srcObject = stream;
        if (!stallWatchedRef.current.has(videoEl)) {
          stallWatchedRef.current.add(videoEl);
          videoEl.addEventListener("stalled", () => recordAudioEvent("playback-stalled", undefined, peerId));
        }
        videoEl.play().catch((e) => {
          console.warn(e);
          if (e?.name === "NotAllowedError") {
            playMutedAndAskForSound(videoEl);
            return;
          }
          recordAudioEvent("playback-failed", undefined, peerId);
        });
        trySetSinkId(videoEl, speakerDeviceIdRef.current);
        attachSpeakerAnalyser(peerId, stream);
        return;
      }
      if (attempts >= ATTACH_MAX_ATTEMPTS) {
        attachTimersRef.current.delete(peerId);
        console.warn(`[media] gave up attaching ${peerId} after ${ATTACH_MAX_ATTEMPTS} attempts`);
        return;
      }
      attempts += 1;
      attachTimersRef.current.set(peerId, window.setTimeout(tryAttach, ATTACH_RETRY_MS));
    };
    tryAttach();
  };

  /** A remote track goes "muted" when its packets stop arriving: the listener's view of a cut. */
  const watchRemoteAudio = (peerId: string, stream: MediaStream) => {
    remoteTrackUnwatchRef.current.get(peerId)?.();
    remoteTrackUnwatchRef.current.delete(peerId);
    const track = stream.getAudioTracks()[0];
    if (!track) return;
    const onMute = () => recordAudioEvent("remote-track-muted", undefined, peerId);
    const onUnmute = () => recordAudioEvent("remote-track-unmuted", undefined, peerId);
    track.addEventListener("mute", onMute);
    track.addEventListener("unmute", onUnmute);
    remoteTrackUnwatchRef.current.set(peerId, () => {
      track.removeEventListener("mute", onMute);
      track.removeEventListener("unmute", onUnmute);
    });
  };

  // Ref callback for all remote video elements. On mount, immediately re-attaches
  // the stream from the registry so elements that remount (grid ↔ spotlight layout
  // switch) are never left without a srcObject.
  const attachVideoRef = useCallback((peerId: string, el: HTMLVideoElement | null) => {
    videoRefs.current = videoRefs.current || {};
    videoRefs.current[peerId] = el;
    if (el) {
      const stream = streamRegistryRef.current.get(peerId);
      if (stream) {
        el.srcObject = stream;
        el.play().catch((e) => {
          if (e?.name === "NotAllowedError") playMutedAndAskForSound(el);
          else console.warn(e);
        });
        trySetSinkId(el, speakerDeviceIdRef.current);
      }
    }
    // videoRefs must be a real dependency: useCallTypes' reset() swaps in a fresh
    // createRef(), and with an empty array this callback would keep writing into
    // the orphaned object while attachStream (a plain function) reads the new one —
    // remote video would silently never attach. Benign only while reset() is
    // immediately followed by unmount; a rejoin-in-place would expose it.
  }, [videoRefs, playMutedAndAskForSound]);

  const changePeerVolume = useCallback((peerId: string, volume: number) => {
    const stream = streamRegistryRef.current.get(peerId);
    const el = videoRefs.current?.[peerId];
    if (stream && el) {
      if (!speakerCtxRef.current || speakerCtxRef.current.state === "closed") {
        speakerCtxRef.current = new AudioContext();
      }
      const ctx = speakerCtxRef.current as AudioContext & { setSinkId?: (id: string) => Promise<void> };
      // Below 100% this person plays through Web Audio, which otherwise ignores the speaker
      // picked in Settings and would jump to the default output.
      if (speakerDeviceIdRef.current && ctx.setSinkId) ctx.setSinkId(speakerDeviceIdRef.current).catch(() => {});
      setPeerVolume(ctx, peerId, stream, el, volume);
    }
    setPeerVolumes((prev) => new Map(prev).set(peerId, volume));
  }, [videoRefs]);

  const forceMutePeer = (peerId: string) => sendSignal({
    type: "force-mute",
    room, from: openPeerIdRef.current, to: peerId,
  });

  const spotlightVideoRef = useCallback(
    (el: HTMLVideoElement | null) => { if (spotlightPeerId) attachVideoRef(spotlightPeerId, el); },
    [spotlightPeerId, attachVideoRef],
  );

  // Speaker layout's focused participant (design brief: "pinned, else the
  // speaking participant"). Only ever consulted when spotlightPeerId is falsy —
  // screen sharing already forces its own layout via spotlightPeerId above, so
  // this can't run at the same time as that path.
  // Narrow selector: yields a peer id, so this component re-renders only when the focused
  // speaker actually changes (a real layout change) rather than on every speech transition.
  const remoteActiveSpeakerId = useFirstSpeaking(remotePeerIds);
  const focusedPeerId = pinnedPeerId ?? remoteActiveSpeakerId ?? remotePeerIds[0] ?? localPeerId;

  const participantList = Object.entries(participants);
  const isLocalSpotlighted = spotlightPeerId === localPeerId;

  // Gallery tile geometry — recomputed when the tile count changes, and by the
  // observer/resize listener inside the hook when the window or column does.
  const galleryTileCount = remotePeerIds.length + 1;
  const [galleryRef, gallerySpace] = useAvailableTileSpace(
    [galleryTileCount, isPhone],
    controlsContainer ?? null,
  );
  const galleryMeasured = gallerySpace.width > 0 && gallerySpace.height > 0;
  const [stageRef, stageSpace] = useAvailableTileSpace([spotlightPeerId, isPhone], controlsContainer ?? null);
  // The capture's own pixel size: a shared screen grows to fill the stage but never past it,
  // since stretching a fixed-resolution capture is what made shares read as soft and blurry.
  const [shareSize, setShareSize] = useState<{ w: number; h: number } | null>(null);
  const readShareSize = (e: React.SyntheticEvent<HTMLVideoElement>) =>
    setShareSize({ w: e.currentTarget.videoWidth, h: e.currentTarget.videoHeight });
  const galleryFit =
    isPhone || !galleryMeasured
      ? null
      : fitTileGrid(galleryTileCount, gallerySpace.width, gallerySpace.height);
  const galleryTileWidth = galleryFit?.tileWidth ?? null;
  // Side padding that narrows the row to exactly the fitted column count, so a wide, short stage
  // cannot wrap five tiles onto one line. Padding, not max-width: the stage is measured from this
  // element's outer width, and shrinking that would feed back into the fit.
  const galleryRowPadX = galleryFit
    ? Math.max(0, Math.floor((gallerySpace.width - (galleryFit.cols * galleryFit.tileWidth + TILE_GAP_PX * (galleryFit.cols - 1))) / 2))
    : 0;

  const togglePinFromRoster = useCallback((peerId: string) => {
    setPinnedPeerId((prev) => (prev === peerId ? null : peerId));
    setLayoutMode("speaker");
  }, []);

  const clearPin = useCallback(() => setPinnedPeerId(null), []);

  // Distinct from togglePinFromRoster: this one must NOT force speaker mode, since it's the
  // tile's own pin button in grid mode, not a roster action that should jump the layout.
  const togglePinFromTile = useCallback((peerId: string) => {
    setPinnedPeerId((prev) => (prev === peerId ? null : peerId));
  }, []);

  /**
   * Speaker-mode grid placement per tile.
   *
   * Memoized because these `sx` objects are props on React.memo'd tiles: built inline they were
   * a fresh object per tile on every parent render, so the memo never held and all n tiles
   * re-rendered together. Keyed on the joined id list rather than the array identity, since
   * remotePeerIds is rebuilt on every roster update even when its contents are unchanged.
   */
  const speakerIds = useMemo<string[]>(() => [localPeerId, ...remotePeerIds], [localPeerId, remotePeerIds]);
  const tilePlacement = useMemo(() => {
    const thumbs = speakerIds.filter((sid) => sid !== focusedPeerId);
    const map = new Map<string, SxProps<Theme>>();
    speakerIds.forEach((sid) => {
      const i = thumbs.indexOf(sid);
      map.set(
        sid,
        sid === focusedPeerId
          ? { gridColumn: "1", gridRow: { xs: "1", sm: "1 / -1" } }
          : { gridColumn: { xs: i + 1, sm: "2" }, gridRow: { xs: "2", sm: i + 1 } },
      );
    });
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedPeerId, speakerIds.join("|")]);

  // Mirror roster state out to SessionPage, which renders the People tab.
  useEffect(() => {
    onRosterChange?.({
      participants: Object.entries(participants),
      localPeerId,
      pinnedPeerId,
      raisedHands,
      handRaised,
      togglePin: togglePinFromRoster,
    });
    // activeSpeakers is deliberately NOT in this payload or these deps. It transitions several
    // times a second, and routing it through here re-rendered SessionPage, QuillEditor, RoomPanel
    // and this whole component on every transition. Consumers read it from the speaking store via
    // a per-peer selector instead. This effect now fires only on genuine roster changes.
  }, [participants, localPeerId, pinnedPeerId, raisedHands, handRaised, togglePinFromRoster, onRosterChange]);

  const qualityColor: Record<ConnectionQuality, string> = { good: "success.main", fair: "warning.main", poor: "error.main", none: "text.disabled" };
  const qualityLabel: Record<ConnectionQuality, string> = { good: "Connection: Good", fair: "Connection: Fair", poor: "Connection: Poor", none: "No remote peers" };

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: isPhone ? 0 : 1.5, ...(isPhone && { flex: 1, minHeight: 0, height: "100%" }) }}>

      {/* ── Live connection-tier panel (VideoDiagPanel) ──
          Visible by default -- unlike meshStats below, this needs no flag or URL param. Built
          for the LAN/STUN retest: every participant sees their own tier (LAN/STUN/failed) at a
          glance, draggable out of the way, dismissible per-session via its own X button. This is
          deliberately temporary scaffolding for that test, not a permanent fixture. */}
      <VideoDiagPanel />

      {/* ── Diagnostics overlay (opt-in: ?videostats=1, or window.__videoStatsOn()) ──
          Deliberately on-screen rather than console-only: the person experiencing the lag is
          usually not the person with DevTools open, so this lets any tester read or screenshot
          their own device's numbers at the moment someone says "you're delayed". `limit` is the
          headline field — "cpu" vs "bandwidth" vs "none" — and `cand` containing "relay" means
          TURN is carrying the media, which no encoder setting can compensate for. */}
      {meshStats && (
        <Box
          component="pre"
          sx={{
            position: "fixed", bottom: 8, left: 8, zIndex: 3000, m: 0, p: 1,
            font: "11px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace",
            bgcolor: "rgba(0,0,0,0.82)", color: "#b6f7c1", borderRadius: 1,
            maxWidth: "min(92vw, 560px)", overflowX: "auto", pointerEvents: "none",
            whiteSpace: "pre",
          }}
        >
          {[
            `total↑ ${meshStats.totalOutKbps}kbps  headroom ${
              meshStats.minAvailOutKbps ?? "?"
            }kbps  limits[${meshStats.limits.join(",") || "none"}]${
              meshStats.anyRelayed ? "  ⚠RELAY" : ""
            }`,
            ...meshStats.peers.map(
              (p) =>
                `${p.peerId.slice(0, 6)} ↑${p.outKbps} ↓${p.inKbps} ${p.outRes} ` +
                `fps${p.encodeFps} enc${p.encodeMsPerFrame}ms jit${p.jitterMs}ms ` +
                `rtt${Math.max(p.rttMs, p.pairRttMs)}ms loss${p.inLossPct}% ` +
                `${p.limit} ${p.candType}`,
            ),
          ].join("\n")}
        </Box>
      )}

      {/* ── Session ended overlay — shown to all when lawyer officially ends session ── */}
      {sessionEnded && (
        <Box sx={{
          position: "fixed", inset: 0, zIndex: 2000,
          bgcolor: "rgba(0,0,0,0.88)",
          display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
          gap: 2,
        }}>
          <GavelIcon sx={{ fontSize: 56, color: "warning.light" }} />
          <Typography variant="h5" sx={{ color: "text.primary", fontWeight: 700, textAlign: "center" }}>
            {sessionEndedText(sessionEndReason)}
          </Typography>
          <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            <CircularProgress size={18} sx={{ color: "text.secondary" }} />
            <Typography variant="body2" sx={{ color: "text.secondary" }}>Returning you now...</Typography>
          </Box>
        </Box>
      )}

      {/* ── Main session UI — only shown when admitted ─────────── */}
      {(lobbyState === "admitted" || lobbyState === "joining") && (        <>
      {cameraError && !showRecoveryFallback && <Alert severity="error" sx={{ mb: 1 }}>{cameraError}</Alert>}
      {/* Dismissal alone left the user with nothing to do about it; Retry rebuilds
          the PeerJS peer from scratch, which is what actually clears this state. */}
      {mediaLinkError && (
        <Alert
          severity="warning"
          sx={{ mb: 1 }}
          onClose={() => setMediaLinkError(null)}
          action={
            <Button color="inherit" size="small" onClick={() => retryMediaLinkRef.current?.()}>
              Retry
            </Button>
          }
        >
          {mediaLinkError}
        </Alert>
      )}

      {/* Persistent for the whole recording, not just the moment it starts: the dialog is
          dismissed in a second and the participant needs to be able to check at any point
          whether they are still being recorded. */}
      {remoteRecording && !isPhone && (
        <Alert
          severity="error"
          icon={
            <Box sx={{
              width: 10, height: 10, borderRadius: "50%", bgcolor: "error.main",
              alignSelf: "center",
              animation: "record-pulse 1.5s ease-in-out infinite",
            }} />
          }
          sx={{ mb: 1 }}
        >
          This session is being recorded.
        </Alert>
      )}

      {/* ── Remote audio unmute prompt — mobile browsers block unmuted autoplay,
           so remote tiles attach muted and this single tap unmutes them all ── */}
      {remoteAudioMuted && remotePeerIds.length > 0 && !isPhone && (
        <Alert
          severity="info"
          sx={{ mb: 1, cursor: "pointer" }}
          onClick={() => setRemoteAudioMuted(false)}
          action={<Button color="inherit" size="small" onClick={() => setRemoteAudioMuted(false)}>Enable sound</Button>}
        >
          Tap to enable sound for other participants
        </Alert>
      )}
      <CallToast
        open={mutedByHost}
        message="The host muted you."
        severity="error"
        action={{ label: "Unmute", run: () => setMicMuted(false) }}
        onClose={() => setMutedByHost(false)}
      />
      <CallToast
        open={isPhone && remoteAudioMuted && remotePeerIds.length > 0 && !soundToastDismissed}
        message="Sound is paused."
        severity="info"
        action={{ label: "Turn on", run: () => setRemoteAudioMuted(false) }}
        autoHideMs={null}
        onClose={() => setSoundToastDismissed(true)}
      />
      {showRecoveryFallback && (
        <RecoveryFallback
          lastErrorName={recoveryDiag.lastErrorName}
          attempted={recoveryDiag.attempted}
          devices={recoveryDiag.devices}
          onRetry={handleRecoveryRetry}
          onAudioOnly={handleRecoveryAudioOnly}
          onNoMedia={handleRecoveryNoMedia}
        />
      )}

      {/* ── Session time limit — shown to everyone, admin included ── */}
      {!sessionEnded && !isPhone && <SessionEndingWarning endsAt={sessionEndsAt} bookedEndsAt={bookedEndsAt} />}

      <PresenceLinkBanner
        state={presenceLink}
        active={!sessionEnded && lobbyState === "admitted"}
        onRetry={() => {
          presenceReconnectAttemptsRef.current = 0;
          setPresenceLink(stateAfterDrop(navigator.onLine));
          connectPresenceRef.current?.();
        }}
      />

      {/* ── Host absent banner — shown to clients only ─────────── */}
      {isHostAbsent && role !== "admin" && !isPhone && (
        <Box sx={{
          display: "flex", alignItems: "center", gap: 1.5,
          px: 2, py: 1.25,
          bgcolor: "warning.main", borderRadius: 1.5,
          animation: "pulse-border 1.8s ease-in-out infinite",
          "@keyframes pulse-border": {
            "0%, 100%": { boxShadow: `0 0 0 0 ${alpha(theme.palette.warning.main, 0.4)}` },
            "50%": { boxShadow: `0 0 0 6px ${alpha(theme.palette.warning.main, 0)}` },
          },
        }}>
          <MeetingRoomIcon sx={{ color: "warning.contrastText", flexShrink: 0 }} />
          <Typography variant="body2" sx={{ color: "warning.contrastText", fontWeight: 600 }}>
            Your lawyer has temporarily stepped out. Please remain — they will reconnect shortly.
          </Typography>
        </Box>
      )}

      {/* ── Video area ─────────────────────────────────────────── */}
      {(() => {
        // Unified tile identity across grid/speaker/spotlight (ticket 04): every mode renders
        // the SAME persistent roster of <ThumbnailTile> instances, one per participant, keyed
        // by peer id — only which props (role/sx/tileWidth/...) each tile gets differs by mode.
        // That's what stops a gallery↔speaker toggle or a screen-share start/stop from
        // unmounting every <video> in the room: React only reuses a DOM node when the element
        // *type* at a tree position matches across renders, so three different component types
        // for the same peer (the old RemoteGridTile / ThumbnailTile / hand-rolled local <Box>)
        // guaranteed a remount on every mode change, regardless of `key`. Speaker mode's
        // internal focus changes already relied on exactly this trick (see below); this
        // extends it to cover gallery mode and screen-share too.
        //
        // The one remaining exception is the screen-share presenter's own bespoke tile (the
        // large spotlight view) — it's still a separate render, so it still remounts on
        // entering/exiting spotlight. Accepted gap, same as gallery mode's remount used to be:
        // everyone else in the room no longer remounts when someone starts or stops sharing,
        // which is the part that actually affects the whole room.
        const effectiveMode: "spotlight-strip" | "speaker" | "grid" =
          spotlightPeerId ? "spotlight-strip" : layoutMode === "speaker" && !isPhone ? "speaker" : "grid";
        // You stay in the row while you share: it is the only place your camera still shows.
        const rosterIds = spotlightPeerId ? speakerIds.filter((sid) => sid !== spotlightPeerId || sid === localPeerId) : speakerIds;
        const thumbIds = speakerIds.filter((sid) => sid !== focusedPeerId);

        // Phones always tile by phoneTiles: speaker view's thumbnail row has no room under a floating bar.
        const phoneSelfPip = isPhone && (phoneTiles(speakerIds.length).pip || Boolean(spotlightPeerId) || stageCovered);
        const phoneGridIds = phoneSelfPip ? remotePeerIds : [...remotePeerIds, localPeerId];
        const phoneGrid = phoneTiles(phoneGridIds.length);
        const phoneDocked = panelOpen || stageCovered || Boolean(spotlightPeerId);
        // Sharing from a phone, the small picture is the person watching, not your own face.
        const sharePipId = isPhone && isLocalSpotlighted ? pickSharePip(remoteActiveSpeakerId, remotePeerIds) : null;
        const pipSx = {
          position: "absolute", zIndex: 15, width: 96, height: 136, aspectRatio: "auto", borderRadius: 2, touchAction: "none",
          border: "1.5px solid rgba(255,255,255,0.22)", boxShadow: "0 10px 24px -8px rgba(0,0,0,0.6)",
          // Top corners clear the timer chip; bottom corners clear the bar, floating or docked.
          ...(pipCorner[0] === "t" ? { top: 52 } : { bottom: phoneDocked ? PHONE_BAR_DOCKED_H + 12 : 110 }),
          ...(pipCorner[1] === "l" ? { left: 12 } : { right: 12 }),
        } as const;

        const rosterContainerSx: SxProps<Theme> =
          isPhone
            ? {
                display: "grid", gap: "2px", flex: spotlightPeerId ? "0 0 0px" : 1, minHeight: 0, overflow: "hidden",
                gridTemplateColumns: `repeat(${phoneGrid.columns}, 1fr)`, gridAutoRows: "1fr",
              }
          : effectiveMode === "spotlight-strip"
            ? { display: "flex", justifyContent: "safe center", gap: 1, overflowX: "auto", pb: 0.5, flexShrink: 0 }
            : effectiveMode === "speaker"
              ? {
                  display: "grid",
                  gridTemplateColumns: { xs: `repeat(${Math.max(thumbIds.length, 1)}, 1fr)`, sm: "1fr 200px" },
                  gridTemplateRows: { xs: "auto auto", sm: `repeat(${Math.max(thumbIds.length, 1)}, 1fr)` },
                  gap: 1, flex: 1, minHeight: 0,
                }
              : {
                  display: "flex", flexWrap: "wrap", gap: 1,
                  // Centring is what turns spare space into breathing room around the
                  // tiles instead of a dead band underneath them.
                  // Phones top-align: they are the layout that actually overflows, and centred
                  // overflow strands the first tile above the scroll origin, unreachable.
                  justifyContent: "center",
                  alignContent: isPhone ? "flex-start" : "center",
                  px: `${galleryRowPadX}px`,
                  flex: 1, minHeight: 0,
                  // The row's height is otherwise its content's, which leaves centring nothing to
                  // centre in: two 16:9 tiles sat at the top over a band of empty stage.
                  ...(galleryMeasured && { height: gallerySpace.height }),
                  // Rarely engages now that both layouts fit their tiles to the measured space
                  // — but tiles bottom out at a legibility floor, and scrolling beats clipping
                  // a participant. Phones had no overflow here at all, so the excess escaped
                  // into the body band and scrolled the whole room, control bar included.
                  overflowY: "auto",
                  // Never a sideways scrollbar. Opening or closing the panel narrows this row a
                  // moment before the fit catches up, and a tile still at its old width spilled
                  // past the edge, flashing a native scrollbar over the stage. The fit sizes
                  // tiles to the width, so there is nothing to scroll to sideways.
                  overflowX: "hidden",
                };

        const gridTileProps = (sid: string) => {
          const isLocalTile = sid === localPeerId;
          return {
            role: "grid" as const,
            tileWidth: galleryTileWidth,
            hasStream: isLocalTile ? undefined : streamedPeerIds.has(sid),
            stuck: isLocalTile ? undefined : stuckPeerIds.has(sid),
            stuckReason: isLocalTile || !stuckVerdicts.has(sid) ? null : (STUCK_PEER_USER_COPY[stuckVerdicts.get(sid)!] ?? null),
            isHost: isLocalTile ? role === "admin" : undefined,
            isPinned: pinnedPeerId === sid,
            onTogglePin: togglePinFromTile,
          };
        };

        const renderRosterTile = (sid: string) => {
          const isLocalTile = sid === localPeerId;
          const commonProps = {
            id: sid,
            isLocal: isLocalTile,
            attachVideoRef: isLocalTile ? undefined : attachVideoRef,
            attachLocalVideo: isLocalTile ? (isSharingScreen ? attachShareCamera : attachLocalVideo) : undefined,
            localStreamReady: isLocalTile ? localStreamReady : undefined,
            isCameraLoading: isLocalTile ? isCameraLoading : undefined,
            displayName: isLocalTile ? displayName : (participants[sid] || "Participant"),
            isCameraOff: isLocalTile ? isCameraOff : camerasOff.has(sid),
            isMuted: isLocalTile ? isMuted : mutedPeers.has(sid),
            // Below 100% the host hears this person through Web Audio, so the element stays silent.
            remoteMuted: remoteAudioMuted || (peerVolumes.get(sid) ?? 1) < 1,
            ...(role === "admin" && !isLocalTile ? {
              volumeLowered: (peerVolumes.get(sid) ?? 1) < 1,
              hostMenu: (
                <TileMenu
                  name={participants[sid] || "Participant"}
                  volume={peerVolumes.get(sid) ?? 1}
                  onVolume={(v) => changePeerVolume(sid, v)}
                  isMuted={mutedPeers.has(sid)}
                  onMute={() => forceMutePeer(sid)}
                />
              ),
            } : {}),
          };
          if (isPhone) {
            if (sid === sharePipId || (isLocalTile && phoneSelfPip && !sharePipId)) {
              return <ThumbnailTile key={sid} {...commonProps} sx={pipSx} pipDrag={pipDrag} />;
            }
            if (isLocalTile && phoneSelfPip) {
              return <ThumbnailTile key={sid} {...commonProps} sx={{ display: "none" }} />;
            }
            const i = phoneGridIds.indexOf(sid);
            return (
              <ThumbnailTile
                key={sid}
                {...commonProps}
                {...gridTileProps(sid)}
                // Hidden, not unmounted, under a shared screen: the element still carries their voice.
                sx={spotlightPeerId ? { display: "none" } : {
                  order: i, gridColumn: phoneGrid.wide.includes(i) ? "1 / -1" : "auto",
                  width: "100%", height: "100%", aspectRatio: "auto", borderRadius: 0, boxShadow: "none",
                }}
                nameLift={!phoneDocked && i >= phoneGridIds.length - phoneGrid.columns ? 96 : 0}
                handRaised={isLocalTile ? handRaised : raisedHands.has(sid)}
              />
            );
          }
          if (effectiveMode === "speaker") {
            const isFocusedTile = sid === focusedPeerId;
            return (
              <ThumbnailTile
                key={sid}
                {...commonProps}
                role={isFocusedTile ? "focused" : "thumbnail"}
                sx={tilePlacement.get(sid)}
                isPinned={isFocusedTile && pinnedPeerId === sid}
                onUnpin={clearPin}
              />
            );
          }
          if (effectiveMode === "grid") {
            return (
              <ThumbnailTile
                key={sid}
                {...commonProps}
                {...gridTileProps(sid)}
              />
            );
          }
          // "spotlight-strip" — plain thumbnail, same as the old thumbnail-strip tiles.
          return <ThumbnailTile key={sid} {...commonProps} />;
        };

        return (
          <Box ref={stageRef} sx={{
            display: "flex", flexDirection: "column", gap: isPhone ? 0 : 1,
            ...(isPhone
              ? { flex: 1, minHeight: 0, position: "relative", bgcolor: "#000", pb: phoneDocked ? `${PHONE_BAR_DOCKED_H}px` : 0 }
              : effectiveMode === "spotlight-strip"
              // SPOTLIGHT MODE — the shared screen takes the stage's full height above the row of
              // tiles. The <video> itself stops at the capture's pixel size (shareSize), which keeps
              // a fixed-resolution capture from being stretched soft on a wide stage.
              ? { width: "100%", height: stageSpace.height > 0 ? stageSpace.height : undefined }
              : { flex: 1, minHeight: 0 }),
          }}>
            {spotlightPeerId && (
              <Box ref={spotlightContainerRef} sx={{
                position: "relative", width: "100%", flex: 1, minHeight: 0, display: "flex",
                bgcolor: "brand.surface2", borderRadius: 2, overflow: "hidden",
                transition: "all 240ms ease",
                ...(isPhone && { borderRadius: 0, bgcolor: "#000" }),
              }}>
                <Tooltip title={isFullscreen ? "Exit fullscreen" : "Fullscreen"}>
                  <IconButton
                    size="small"
                    onClick={toggleFullscreen}
                    sx={{
                      position: "absolute", top: "8px", right: "8px", zIndex: 3,
                      bgcolor: "rgba(0,0,0,0.45)", color: "text.primary",
                      "&:hover": { bgcolor: "rgba(0,0,0,0.7)" },
                    }}
                  >
                    {isFullscreen ? <FullscreenExitIcon fontSize="small" /> : <FullscreenIcon fontSize="small" />}
                  </IconButton>
                </Tooltip>
                {isLocalSpotlighted ? (
                  // Local is sharing — show screen share + camera preview bubble
                  <>
                    <video
                      ref={localVideoRef}
                      autoPlay playsInline muted
                      onLoadedMetadata={readShareSize} onResize={readShareSize}
                      style={{ width: "100%", height: "100%", objectFit: "contain", display: "block", margin: "auto", maxWidth: shareSize?.w, maxHeight: shareSize?.h }}
                    />

                    <NameBar>
                      {isMuted && <MicOffIcon sx={{ color: "error.main", fontSize: 14 }} />}
                      <Typography variant="body2" sx={{ color: "text.primary", fontWeight: 700, textShadow: "0 1px 4px rgba(0,0,0,0.9)", lineHeight: 1.2 }}>
                        Sharing screen · {displayName}
                      </Typography>
                    </NameBar>
                  </>
                ) : (
                  // Remote peer is sharing — show their stream full-size.
                  //
                  // Deliberately NOT gated on `isCameraLoading`: that is this device's own
                  // camera acquisition, which has nothing to do with someone else's screen.
                  // Gating on it meant the <video> was never mounted while the local camera
                  // came up, so spotlightVideoRef never fired and the already-arrived share
                  // could not attach at all — the viewer sat on a skeleton while the attach
                  // retry spun (V9).
                  <>
                    <video
                      ref={spotlightVideoRef}
                      autoPlay playsInline muted={remoteAudioMuted}
                      onLoadedMetadata={readShareSize} onResize={readShareSize}
                      style={{ width: "100%", height: "100%", objectFit: "contain", display: "block", margin: "auto", maxWidth: shareSize?.w, maxHeight: shareSize?.h }}
                    />
                    <NameBar>
                      <Typography variant="body2" sx={{ color: "text.primary", fontWeight: 700, textShadow: "0 1px 4px rgba(0,0,0,0.9)", lineHeight: 1.2 }}>
                        {participants[spotlightPeerId] || "Participant"}{isPhone ? " is sharing their screen" : "'s screen"}
                      </Typography>
                    </NameBar>
                  </>
                )}
              </Box>
            )}

            {/* Persistent roster — the same <ThumbnailTile> instances survive every mode
                switch above; only rosterContainerSx and each tile's own props change. */}
            <Box ref={galleryRef} sx={rosterContainerSx}>
              {rosterIds.map(renderRosterTile)}
            </Box>

            {isPhone && (
              <>
                {/* The phone has no header band: what it carried rides over the video instead. */}
                {!stageCovered && (
                  <Box sx={{ position: "absolute", top: 12, left: 12, right: 12, zIndex: 12, display: "flex", flexWrap: "wrap", gap: 0.75, pointerEvents: "none" }}>
                    {callStartedAt != null && (
                      <Box sx={PHONE_CHIP_SX}>
                        <Box sx={{ width: 7, height: 7, borderRadius: "50%", bgcolor: "#D66B4F" }} />
                        <CallTimer startedAt={callStartedAt} variant="plain" />
                      </Box>
                    )}
                    {(isRecording || remoteRecording) && (
                      <Box role="status" sx={{ ...PHONE_CHIP_SX, bgcolor: "error.main" }}>
                        <FiberManualRecordIcon sx={{ fontSize: 14 }} />
                        Recording
                      </Box>
                    )}
                    {!sessionEnded && <SessionEndingWarning variant="chip" endsAt={sessionEndsAt} bookedEndsAt={bookedEndsAt} />}
                    {speakerIds.length > 2 && <Box sx={PHONE_CHIP_SX}>{speakerIds.length} in this call</Box>}
                    {knockRequests.length > 0 && participantList.length < 5 && knockPanelHidden && (
                      <Box
                        component="button"
                        onClick={() => setKnockPanelHidden(false)}
                        sx={{ ...PHONE_CHIP_SX, pointerEvents: "auto", border: 0, cursor: "pointer", font: "inherit", bgcolor: "#C9A24A", color: "#0E1417", fontWeight: 600 }}
                      >
                        <MeetingRoomIcon sx={{ fontSize: 16 }} />
                        {knockRequests.length} waiting
                      </Box>
                    )}
                    <Box sx={{ pointerEvents: "auto" }}><AudioDspStatusIndicator /></Box>
                  </Box>
                )}
                {isHostAbsent && role !== "admin" && (
                  <Box role="status" sx={{
                    position: "absolute", top: 52, left: 12, right: 12, zIndex: 12,
                    display: "flex", alignItems: "center", gap: 1.25, p: 1.25, borderRadius: "14px",
                    bgcolor: "rgba(27,35,40,0.94)", color: "#F2ECE4",
                  }}>
                    <MeetingRoomIcon sx={{ color: "#C9A24A", flexShrink: 0 }} />
                    <Typography variant="body2">Your lawyer has temporarily stepped out. Please remain — they will reconnect shortly.</Typography>
                  </Box>
                )}
                {/* The bar has no box behind it; this fade keeps it readable on a bright picture. */}
                {!phoneDocked && (
                  <Box aria-hidden sx={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 150, zIndex: 19, pointerEvents: "none", background: "linear-gradient(transparent, rgba(8,12,14,0.62))" }} />
                )}
                <PhoneCallBar
                  isMuted={isMuted}
                  isCameraOff={isCameraOff}
                  handRaised={handRaised}
                  chatUnread={panelUnreadCount}
                  docked={phoneDocked}
                  onToggleMute={toggleMute}
                  onToggleCamera={toggleCamera}
                  onToggleHand={toggleRaiseHand}
                  onOpenChat={() => onOpenPanel?.("chat")}
                  onPresent={onPresentDocumentRequest}
                  onShare={canShareDisplay ? () => (isSharingScreen ? confirmStopScreenShare() : setShowAudioPrompt(true)) : undefined}
                  isSharing={isSharingScreen}
                  onOther={setMoreAnchor}
                  onLeave={async () => {
                    const confirmed = await confirmExit("Leave call?", "This will disconnect you from the session.", "Leave Call");
                    if (confirmed) onLeaveCall();
                  }}
                />
              </>
            )}
          </Box>
        );
      })()}

      {/* ── Controls bar ───────────────────────────────────────── */}
      {!isPhone && (
      <ControlsHost container={controlsContainer}>
      <Box sx={{
        // No wrapping any more: on phones every control is a circular icon, so the
        // whole bar fits one row. Wrapping only existed for the full-width text
        // exit buttons, which no longer render at that width.
        display: "flex", alignItems: "center", flexWrap: "nowrap", gap: { xs: 0.5, sm: 1 },
        // In the shell band it fills the band and lets the band own the chrome;
        // standalone it keeps the original card so the lobby view is unchanged.
        ...(controlsContainer
          // xs padding is 8px, not 16: the bar is nowrap inside a shell that clips overflow,
          // so every horizontal pixel here is one the exit button loses.
          ? { width: "100%", height: "100%", px: { xs: 1, sm: 3 } }
          : { bgcolor: "background.paper", borderRadius: 2, py: { xs: 1.5, sm: 1 }, px: { xs: 2, sm: 1.5 }, boxShadow: "0 2px 12px rgba(0,0,0,0.06)" }),
        "@media (prefers-reduced-motion: reduce)": { transition: "none" },
      }}>
        {/* Three equal zones (left timer / centre controls / right actions). The
            side zones are both flex:1, so the centre group lands dead-centre in the
            bar no matter how wide either side is — which is what keeps the lawyer's
            bar reading identically to the client's despite the extra End Session
            button. Previously the icons were pushed left by whatever sat to their
            right, so the two roles saw visibly different control layouts. */}
        {/* Empty by design. The elapsed time lived here until it proved to be the header
            band's chip a second time — same value, same source, two places to read it. The
            zone stays: its flex:1 is half of what centres the control group. */}
        <Box sx={{ display: "flex", alignItems: "center", flex: { sm: 1 }, minWidth: 0 }} />

        {/* Icon buttons — flex:1 on mobile spreads them evenly (Fitts's Law).
            4px gaps on a phone, not 8: the DSP status indicator joins this row whenever the
            audio pipeline is degraded, and at 8px that pushed the bar to 376px — back over a
            360px screen, clipping Leave off the edge again. The indicator earns its place
            (it appears exactly when something is wrong), so the spacing gives way instead. */}
        <Box sx={{ display: "flex", gap: { xs: 0.5, sm: 0.5 }, alignItems: "flex-start", flex: { xs: 1, sm: "0 0 auto" }, justifyContent: { xs: "space-around", sm: "center" } }}>
          {/* The desktop bar is three labelled groups (audio and video, share and capture, room
              tools) split by hairlines; the phone bar keeps its round icon-only buttons, so the
              word under each icon is the only thing that changes on a desktop. */}
          <DockControl
            compact={isPhone}
            label={isMuted ? "Unmute" : "Mute"}
            ariaLabel={isMuted ? "Unmute" : "Mute"}
            icon={isMuted ? <MicOffIcon /> : <MicIcon />}
            tone={isMuted ? "off" : "neutral"}
            pressed={!isMuted}
            onClick={toggleMute}
          />

          {/* Only renders when the audio chain is degraded — see the component. */}
          <AudioDspStatusIndicator />

          <DockControl
            compact={isPhone}
            label={isCameraOff ? "Start video" : "Stop video"}
            ariaLabel={isCameraOff ? "Turn camera on" : "Turn camera off"}
            icon={isCameraOff ? <VideocamOffIcon /> : <VideocamIcon />}
            tone={isCameraOff ? "off" : "neutral"}
            pressed={!isCameraOff}
            onClick={toggleCamera}
          />
          {!isPhone && <DockDivider />}

          {/* Stopping is unambiguous, so it stays a single press. Starting offers the choice,
              because "show everyone this thing" is the same intent whether the thing is a
              window or a document, and presenting was otherwise reachable only by hunting
              through the side panel. Where the browser cannot capture a screen — every phone —
              the menu would hold one live item and one that always fails, so the button drops
              the menu and becomes Present outright. */}
          {(canShareDisplay || onPresentDocumentRequest) && (
            <DockControl
              compact={isPhone}
              label={isSharingScreen ? "Stop share" : canShareDisplay ? "Share" : "Present"}
              tooltip={isSharingScreen ? "Stop sharing" : canShareDisplay ? "Share screen or present" : "Present a document"}
              ariaLabel={isSharingScreen ? "Stop sharing" : canShareDisplay ? "Share screen or present a document" : "Present a document"}
              icon={isSharingScreen ? <StopScreenShareIcon /> : canShareDisplay ? <ScreenShareIcon /> : <DescriptionOutlinedIcon />}
              tone={isSharingScreen ? "on" : "neutral"}
              onClick={(e) =>
                isSharingScreen
                  ? confirmStopScreenShare()
                  : canShareDisplay
                    ? (onPresentDocumentRequest ? setShareMenuAnchor(e.currentTarget) : setShowAudioPrompt(true))
                    : onPresentDocumentRequest?.()
              }
            />
          )}
          <Menu
            anchorEl={shareMenuAnchor}
            open={Boolean(shareMenuAnchor)}
            onClose={() => setShareMenuAnchor(null)}
          >
            <MenuItem onClick={() => { setShareMenuAnchor(null); setShowAudioPrompt(true); }}>
              <ScreenShareIcon fontSize="small" sx={{ mr: 1.5 }} />
              Share your screen
            </MenuItem>
            <MenuItem onClick={() => { setShareMenuAnchor(null); onPresentDocumentRequest?.(); }}>
              <DescriptionOutlinedIcon fontSize="small" sx={{ mr: 1.5 }} />
              Present a document
            </MenuItem>
          </Menu>

          {/* Sits next to Share screen: both capture and broadcast the session, so they
              group naturally, and it stays clear of the destructive exit buttons on the
              right. Sized like every other control — it was a 10px Box dot against 24px
              icons, which read as a rendering glitch rather than a button. */}
          {!isPhone && role === "admin" && canShareDisplay && (
            <DockControl
              label={isRecording ? "Stop rec" : "Record"}
              ariaLabel={isRecording ? "Stop recording" : "Start recording"}
              tooltip={isRecording ? "Stop recording" : "Start recording"}
              icon={isRecording ? <StopCircleIcon /> : <FiberManualRecordIcon />}
              tone={isRecording ? "record" : "neutral"}
              onClick={() => (isRecording ? stopRecording() : startRecording())}
            />
          )}

          {/* Demoted into the More menu on phones, per the mobile spec's reduced bar
              (Mic/Cam/Share/Chat/Leave + More). Still reachable, one tap deeper. */}
          {!isPhone && (
            <DockControl
              label={handRaised ? "Lower hand" : "Raise hand"}
              icon={handRaised ? <PanToolIcon /> : <PanToolOutlinedIcon />}
              tone={handRaised ? "hand" : "neutral"}
              pressed={handRaised}
              onClick={toggleRaiseHand}
            />
          )}
          {!isPhone && <DockDivider />}

          {onOpenPanel && (
            <>
              {/* One button, not two: Chat and People opened the same panel a tab apart, and
                  the panel carries its own tab strip, so the second bought a preselected tab
                  at the price of a bar slot. Chat is kept as the one with an unread count;
                  People stays reachable from the panel's tabs, the header's raised-hand chip
                  and the phone's More menu. */}
              <DockControl
                compact={isPhone}
                label="Chat"
                ariaLabel="Chat"
                icon={<ChatBubbleOutlineIcon />}
                badge={panelUnreadCount}
                onClick={() => onOpenPanel("chat")}
              />
            </>
          )}

          {/* Gallery/speaker toggle — disabled while screen sharing, since that
              already forces its own spotlight layout regardless of this state. */}
          {/* Two remote peers before this means anything: with one, gallery and speaker
              differ only in which of the two tiles is larger, so the 1:1 consultation carried
              a button whose effect barely registered. */}
          {!isPhone && !isSharingScreen && remotePeerIds.length >= 2 && (
            <DockControl
              label="Layout"
              ariaLabel={layoutMode === "gallery" ? "Switch to speaker view" : "Switch to gallery view"}
              icon={layoutMode === "gallery" ? <ViewSidebarIcon /> : <GridViewIcon />}
              onClick={() => setLayoutMode((m) => (m === "gallery" ? "speaker" : "gallery"))}
            />
          )}

          {!isPhone && (
            <DockControl
              label="Devices"
              ariaLabel="Device settings"
              // The quality dot sits here because the diagnostics switch is inside the dialog this opens.
              tooltip={remotePeerIds.length > 0 ? `${qualityLabel[connQuality]}. Device settings` : "Device settings"}
              icon={<SettingsIcon />}
              statusColor={remotePeerIds.length > 0 ? qualityColor[connQuality] : undefined}
              onClick={() => setShowSettings(true)}
            />
          )}

        </Box>

        {/* Right zone — session exit. flex:1 mirrors the left zone so the centre group stays
            centred. It carries Leave and, for the lawyer, End Session behind Leave's menu.
            `ml` is a hard separation, not styling: the centre group is centred on the whole
            bar while this zone is right-aligned, so once the panel narrows the shell the two
            meet in the middle and Leave lands on top of the Devices button. A margin the
            centred group cannot be pushed through is what keeps them apart at every width.
            `flexShrink: 0` because these are the two destructive actions — they must never
            compress into each other. */}
        <Box sx={{
          display: "flex", alignItems: "center", gap: 1,
          flex: { sm: 1 }, justifyContent: { sm: "flex-end" },
          ml: { sm: 2 }, flexShrink: 0,
        }}>
        {/* End Session used to be a second button beside Leave Call, an irreversible action one
            misclick away from the routine one. It now lives in Leave Call's menu, and still asks
            first through the same confirm dialog. */}
          <LeaveSplitButton
            onLeave={async () => {
              const confirmed = await confirmExit("Leave call?", "This will disconnect you from the session.", "Leave Call");
              if (confirmed) onLeaveCall();
            }}
            onEndSession={role === "admin" ? async () => {
              const confirmed = await confirmExit(
                END_SESSION_TITLE,
                END_SESSION_BODY,
                "End Session",
              );
              if (confirmed) {
                sendSignal({ type: "end-session", room, peerId: localPeerId });
                onEndCall();
              }
            } : undefined}
          />
        </Box>
      </Box>
      </ControlsHost>
      )}

      {/* Overflow for the phone bar's demoted controls. Rendered outside ControlsHost
          so the Menu portals from the document root rather than from inside the
          control band, which would clip it against the band's 82px height. */}
      <Menu
        anchorEl={moreAnchor}
        open={Boolean(moreAnchor)}
        onClose={() => setMoreAnchor(null)}
        anchorOrigin={{ vertical: "top", horizontal: "center" }}
        transformOrigin={{ vertical: "bottom", horizontal: "center" }}
      >
        {onOpenPanel && (
          <MenuItem onClick={() => { setMoreAnchor(null); onOpenPanel("people"); }}>
            <ListItemIcon><PeopleOutlinedIcon fontSize="small" /></ListItemIcon>
            <ListItemText>People ({participantList.length})</ListItemText>
          </MenuItem>
        )}

        {/* Recording is screen capture, so it is absent on the phones this menu is for — but
            the same menu serves a small tablet, which may be capable. */}
        {role === "admin" && canShareDisplay && (
          <MenuItem onClick={() => { setMoreAnchor(null); if (isRecording) stopRecording(); else startRecording(); }}>
            <ListItemIcon>
              {isRecording
                ? <StopCircleIcon fontSize="small" sx={{ color: "error.main" }} />
                : <FiberManualRecordIcon fontSize="small" />}
            </ListItemIcon>
            <ListItemText>{isRecording ? "Stop recording" : "Start recording"}</ListItemText>
          </MenuItem>
        )}

        <MenuItem onClick={() => { setMoreAnchor(null); setShowSettings(true); }}>
          <ListItemIcon><SettingsIcon fontSize="small" /></ListItemIcon>
          <ListItemText>Device settings</ListItemText>
        </MenuItem>

        {role === "admin" && [
          <Divider key="end-session-divider" />,
          // Same handler and same confirm dialog as the desktop button; only the position
          // differs, so the irreversible action still cannot be a bare tap.
          <MenuItem
            key="end-session"
            onClick={async () => {
              setMoreAnchor(null);
              const confirmed = await confirmExit(
                END_SESSION_TITLE,
                END_SESSION_BODY,
                "End Session",
              );
              if (confirmed) {
                sendSignal({ type: "end-session", room, peerId: localPeerId });
                onEndCall();
              }
            }}
            sx={{ color: "error.main" }}
          >
            <ListItemIcon><GavelIcon fontSize="small" sx={{ color: "error.main" }} /></ListItemIcon>
            <ListItemText>End session for all</ListItemText>
          </MenuItem>,
        ]}
      </Menu>

      {/* Participant roster now lives in the room panel's People tab
          (SessionPage → RoomPanel → ParticipantRoster); this component mirrors
          the state out via onRosterChange rather than rendering a second copy. */}

      {/* ── Screen share audio prompt ──────────────────────────── */}
      <Dialog open={showAudioPrompt} maxWidth="xs" fullWidth onClose={() => setShowAudioPrompt(false)}>
        <DialogTitle sx={{ pb: 1 }}>Share your screen</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Do you want to share your computer's audio along with your screen?
          </DialogContentText>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2, gap: 1 }}>
          <Button
            variant="contained" fullWidth
            onClick={() => { setShowAudioPrompt(false); startScreenShare(false); }}
          >
            Screen only
          </Button>
          <Button
            variant="outlined" fullWidth
            onClick={() => { setShowAudioPrompt(false); startScreenShare(true); }}
          >
            Screen + audio
          </Button>
        </DialogActions>
      </Dialog>

      {/* ── In-session device settings ─────────────────────────── */}
      <DeviceSettingsDialog
        open={showSettings}
        initialCameraId={cameraDeviceId}
        initialMicId={micDeviceId}
        // Seeded from the live prefs — previously omitted, so the dialog always showed
        // both stages as enabled regardless of how the call was actually running.
        initialNoiseCancel={noiseCancellation}
        initialVoiceEnhance={voiceEnhancement}
        initialSpeakerId={speakerDeviceId}
        network={{
          label: remotePeerIds.length > 0 ? qualityLabel[connQuality] : "No remote peers",
          color: remotePeerIds.length > 0 ? qualityColor[connQuality] : undefined,
          diagVisible: diagPanelVisible,
          onToggleDiag: toggleDiagPanel,
        }}
        onClose={(selected) => {
          setShowSettings(false);
          // Independent of the DSP "changed" gate below -- reapplying the same sink id
          // is a harmless no-op, and a real change must always propagate regardless of
          // whether noise cancellation/voice enhancement were also touched.
          onSpeakerDeviceChange?.(selected.speakerId);
          const prefs = {
            noiseCancellation: selected.noiseCancel,
            voiceEnhancement: selected.voiceEnhance,
          };
          const changed =
            selected.noiseCancel !== noiseCancellation ||
            selected.voiceEnhance !== voiceEnhancement;
          // SessionPage owns these prefs; report up rather than shadowing in local
          // state, which would desync on the `key={sessionRetryKey}` remount.
          if (changed) onAudioPrefsChange?.(prefs);

          // Compared with what the tracks report, not the props: on the browser's default device
          // the dialog fills in the first device's id, and the props alone would reopen the same
          // mic on every close.
          const switching = changedDevices(
            {
              cameraId: localStreamRef.current?.getVideoTracks()[0]?.getSettings().deviceId ?? cameraDeviceId,
              micId: rawStreamRef.current?.getAudioTracks()[0]?.getSettings().deviceId ?? micDeviceId,
            },
            selected,
          );
          if (switching.camera && !audioOnlyMode && !noMediaMode) {
            void switchCamera(selected.cameraId).then((ok) => {
              if (ok) onDevicesChange?.({ cameraId: selected.cameraId });
              else showAlert("Couldn't switch to that camera. You're still using the previous one.", "warning");
            });
          }
          if (switching.mic && !noMediaMode) {
            // The new mic is built with the dialog's noise settings, so it covers a change to them too.
            switchMicrophone(selected.micId, prefs)
              .then((ok) => {
                if (ok) {
                  onDevicesChange?.({ micId: selected.micId });
                  return;
                }
                showAlert("Couldn't switch to that microphone. You're still using the previous one.", "warning");
                if (changed) return reapplyAudioDsp(prefs);
              })
              .catch((err: unknown) => {
                dspLog.error(`switch mic: threw unexpectedly (${err instanceof Error ? err.message : String(err)})`);
                showAlert("Couldn't switch to that microphone. You're still using the previous one.", "warning");
              });
            return;
          }
          if (!changed) return;
          // Backstop only -- every awaited step inside reapplyAudioDsp is now guarded and
          // resolves normally on its own known failure paths. This exists so a future edit
          // that adds a new unguarded await here doesn't go silent again the same way.
          reapplyAudioDsp(prefs).catch((err: unknown) => {
            dspLog.error(`toggle: reapplyAudioDsp threw unexpectedly (${err instanceof Error ? err.message : String(err)})`);
            showAlert("Failed to apply audio settings. Your previous audio settings are still active.", "warning");
          });
        }}
      />
        </>
      )}

      {/* ── Knock notifications (lawyer only) ──────────────────── */}
      {knockRequests.length > 0 && participantList.length < 5 && (
        <KnockPanel
          requests={knockRequests}
          hidden={knockPanelHidden}
          isPhone={isPhone}
          onAdmit={admitPeer}
          onDeny={denyPeer}
          onHide={() => setKnockPanelHidden(true)}
          onShow={() => setKnockPanelHidden(false)}
        />
      )}
    </Box>
  );
};

export default VideoChat;
