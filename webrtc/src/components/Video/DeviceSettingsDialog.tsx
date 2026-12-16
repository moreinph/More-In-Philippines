import React, { useEffect, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormControlLabel,
  InputLabel,
  LinearProgress,
  MenuItem,
  Select,
  Skeleton,
  Switch,
  Typography,
  type Theme,
} from "@mui/material";
import FiberManualRecordIcon from "@mui/icons-material/FiberManualRecord";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import StopIcon from "@mui/icons-material/Stop";
import VolumeUpIcon from "@mui/icons-material/VolumeUp";
import { applyRnnoiseToStream } from "../Utils/NoiseSuppression";
import { applyVoiceEnhancementToStream } from "../Utils/VoiceEnhancement";
import { buildAudioConstraint } from "../Utils/buildAudioConstraint";
import { buildVideoConstraint } from "../Utils/buildVideoConstraint";
import { AudioDspStatus, DspStatus } from "../Utils/AudioDspTypes";
import { dropNativeNoiseSuppression, readsNativeNoiseSuppression } from "../Utils/AudioDspFallback";
import { sinkIdSupported, trySetSinkId } from "../Utils/audioOutput";
import { useCallTypes } from "../States/GlobalTypes";

interface DeviceSettingsDialogProps {
  open: boolean;
  initialCameraId?: string;
  initialMicId?: string;
  initialNoiseCancel?: boolean;
  initialVoiceEnhance?: boolean;
  initialSpeakerId?: string;
  onClose: (selected: {
    cameraId: string;
    micId: string;
    /** Empty when unsupported or unchanged. Was missing entirely, so a chosen speaker
     *  never left this dialog and only its own test tone honoured it. */
    speakerId: string;
    noiseCancel: boolean;
    voiceEnhance: boolean;
  }) => void;
  /** Narrower, for opening on top of the join preview so that dialog still shows around it. */
  compact?: boolean;
  /** Only in a call, where there is a connection to report; the join preview passes nothing. */
  network?: {
    label?: string;
    color?: string;
    diagVisible: boolean;
    onToggleDiag: () => void;
  };
}

/**
 * Device settings dialog: camera preview, live mic level meter, voice record & playback,
 * speaker test tone, and device selection dropdowns.
 * Opens a temporary preview stream independent of the live session stream.
 */
const DeviceSettingsDialog: React.FC<DeviceSettingsDialogProps> = ({
  open,
  initialCameraId,
  initialMicId,
  initialNoiseCancel = true,
  initialVoiceEnhance = true,
  initialSpeakerId,
  onClose,
  compact = false,
  network,
}) => {
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [audioInputDevices, setAudioInputDevices] = useState<MediaDeviceInfo[]>([]);
  const [audioOutputDevices, setAudioOutputDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedCamera, setSelectedCamera] = useState(initialCameraId ?? "");
  const [selectedMic, setSelectedMic] = useState(initialMicId ?? "");
  const [selectedSpeaker, setSelectedSpeaker] = useState("");

  const [audioLevel, setAudioLevel] = useState(0);
  const [isPreviewLoading, setIsPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // Voice recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordCountdown, setRecordCountdown] = useState(0);
  const [recordedUrl, setRecordedUrl] = useState<string | null>(null);
  const [isPlayingBack, setIsPlayingBack] = useState(false);

  // Noise cancellation toggle
  const [noiseCancel, setNoiseCancel] = useState(initialNoiseCancel);

  // Voice enhancement toggle
  const [voiceEnhance, setVoiceEnhance] = useState(initialVoiceEnhance);

  // Speaker tone state
  const [isPlayingTone, setIsPlayingTone] = useState(false);

  const previewVideoRef = useRef<HTMLVideoElement>(null);
  const previewStreamRef = useRef<MediaStream | null>(null);
  // The live call's true audioDspStatus, captured right before the first preview build
  // overwrites the shared store (see the mount effect's Branch A) -- restored in
  // handleClose if the user closes without net-changing a DSP toggle, since in that case
  // nothing else ever re-publishes the real status. Stays null for the standalone/lobby
  // use of this dialog (Branch B), where the preview IS the only live status and
  // overwriting the store is the correct, intended behavior.
  const liveAudioDspSnapshotRef = useRef<AudioDspStatus | null>(null);
  const micCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const countdownIntervalRef = useRef<number | null>(null);
  const playbackAudioRef = useRef<HTMLAudioElement | null>(null);
  const recordedUrlRef = useRef<string | null>(null); // mirrors state for cleanup
  const rnnoiseCleanupRef = useRef<(() => void) | null>(null);
  const enhanceCleanupRef = useRef<(() => void) | null>(null);

  /** Cancels the recording countdown timer. */
  const clearCountdown = () => {
    if (countdownIntervalRef.current !== null) {
      clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }
  };

  /** Stops any in-progress recording without saving. */
  const abortRecording = () => {
    clearCountdown();
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      mediaRecorderRef.current.ondataavailable = null;
      mediaRecorderRef.current.onstop = null;
      mediaRecorderRef.current.stop();
      mediaRecorderRef.current = null;
    }
    setIsRecording(false);
    setRecordCountdown(0);
  };

  /** Stops any active playback. */
  const stopPlayback = () => {
    if (playbackAudioRef.current) {
      playbackAudioRef.current.pause();
      playbackAudioRef.current.onended = null;
      playbackAudioRef.current.onerror = null;
      playbackAudioRef.current = null;
    }
    setIsPlayingBack(false);
  };

  /** Revokes the recorded object URL and clears related state. */
  const clearRecording = () => {
    stopPlayback();
    if (recordedUrlRef.current) {
      URL.revokeObjectURL(recordedUrlRef.current);
      recordedUrlRef.current = null;
    }
    setRecordedUrl(null);
  };

  /** Stops preview stream tracks, cancels the audio analysis loop, and tears down RNNoise. */
  /**
   * Bumped by every stop or restart, so an acquisition still in flight can tell it has been
   * superseded. `startPreview` awaits four times before assigning the stream; closing the
   * dialog in that window ran the teardown first and the assignment landed after it, leaving
   * a second live camera and mic capturing for the rest of the call. `JoinSessionPreview`
   * guards this with a `cancelled` flag; this dialog had nothing.
   */
  const previewGenRef = useRef(0);
  /**
   * The raw getUserMedia result, tracked separately from previewStreamRef: when RNNoise/
   * voice enhancement is on, previewStreamRef ends up holding a MediaStreamAudioDestinationNode
   * track instead, and that track's own cleanup never stops this one -- without a separate
   * ref nothing ever releases the real hardware mic. Same split VideoConference.tsx uses
   * (rawStreamRef vs. localStreamRef) for the identical reason.
   *
   * With DSP on, `previewStreamRef` holds a destination-node track, not the microphone — so
   * stopping it left the real mic capturing. Every camera change, mic change and DSP toggle
   * leaked one, and the OS recording indicator stayed lit after the dialog closed.
   */
  const rawPreviewStreamRef = useRef<MediaStream | null>(null);

  const stopPreview = () => {
    previewGenRef.current += 1;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (micCtxRef.current) {
      micCtxRef.current.close().catch(() => {});
      micCtxRef.current = null;
    }
    if (previewStreamRef.current) {
      previewStreamRef.current.getTracks().forEach((t) => t.stop());
      previewStreamRef.current = null;
    }
    // Stops the real hardware track even when previewStreamRef holds a different,
    // DSP-processed stream (see rawPreviewStreamRef's declaration). When no DSP stage
    // ran, this is the same object as previewStreamRef and .stop() is just called
    // twice -- harmless, MediaStreamTrack.stop() is idempotent.
    if (rawPreviewStreamRef.current) {
      rawPreviewStreamRef.current.getTracks().forEach((t) => t.stop());
      rawPreviewStreamRef.current = null;
    }
    if (rnnoiseCleanupRef.current) {
      rnnoiseCleanupRef.current();
      rnnoiseCleanupRef.current = null;
    }
    if (enhanceCleanupRef.current) {
      enhanceCleanupRef.current();
      enhanceCleanupRef.current = null;
    }
  };

  /** Starts a preview stream, wires up the mic level analyser, and clears any stale recording. */
  const startPreview = async (
    cameraId: string,
    micId: string,
    noiseSuppress: boolean,
    enhanceVoice: boolean,
  ) => {
    abortRecording();
    clearRecording();
    // Track whether we had an existing preview before stopping it.
    // Chrome holds an exclusive device lock for ~200ms after track.stop(); we must
    // wait it out before calling getUserMedia again, otherwise Chrome throws an
    // AbortError / NotReadableError on the new acquisition.
    const hadExistingPreview = previewStreamRef.current !== null;
    stopPreview();
    const generation = previewGenRef.current;
    const superseded = () => previewGenRef.current !== generation;
    setIsPreviewLoading(true);
    setPreviewError(null);
    setAudioLevel(0);

    // Wait for Chrome's exclusive device lock to expire after the previous stream stopped.
    // Firefox does not enforce this lock so the delay is harmless there.
    if (hadExistingPreview) {
      await new Promise<void>((r) => setTimeout(r, 300));
    }

    try {
      // Shared builder, same as the call — a preview running the camera at a different format
      // from the session it is previewing is misleading as well as wasteful.
      const videoConstraint = buildVideoConstraint({ cameraDeviceId: cameraId });
      // Shared builder: native suppression is requested ON and only dropped once
      // RNNoise confirms it is running (below), matching the live call's ordering.
      const audioConstraint = buildAudioConstraint({ micDeviceId: micId });

      const rawStream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraint,
        audio: audioConstraint,
      });
      if (superseded()) {
        rawStream.getTracks().forEach((t) => t.stop());
        return;
      }
      // Tracked immediately, before any DSP step below that could throw -- stopPreview's
      // catch-path cleanup (below) needs this set to release the mic on a failed attempt.
      rawPreviewStreamRef.current = rawStream;

      let stream = rawStream;
      let rnnoiseStatus: DspStatus = "disabled";
      let eqStatus: DspStatus = "disabled";
      if (noiseSuppress) {
        const result = await applyRnnoiseToStream(rawStream);
        stream = result.stream;
        rnnoiseCleanupRef.current = result.cleanup;
        rnnoiseStatus = result.status;
      }
      // Same ordering rule as the live call: drop the browser's suppression only once
      // RNNoise is confirmed, so a failure here leaves the preview still filtered.
      if (rnnoiseStatus === "active") {
        await dropNativeNoiseSuppression(rawStream);
      }
      if (enhanceVoice) {
        const result = await applyVoiceEnhancementToStream(stream);
        stream = result.stream;
        enhanceCleanupRef.current = result.cleanup;
        eqStatus = result.status;
      }
      // Preview-only: no peer connections here, so this reports what the *preview*
      // is doing and is overwritten by the live chain when the call rebuilds.
      useCallTypes.getState().setAudioDspStatus({
        rnnoise: rnnoiseStatus,
        voiceEnhancement: eqStatus,
        nativeSuppression: readsNativeNoiseSuppression(rawStream),
      });

      if (superseded()) {
        // Stop the processed stream *and* the raw capture behind it — the DSP chain hands
        // back a destination-node track, so stopping only `stream` leaves the mic live.
        stream.getTracks().forEach((t) => t.stop());
        rawStream.getTracks().forEach((t) => t.stop());
        rnnoiseCleanupRef.current?.(); rnnoiseCleanupRef.current = null;
        enhanceCleanupRef.current?.(); enhanceCleanupRef.current = null;
        return;
      }

      previewStreamRef.current = stream;
      rawPreviewStreamRef.current = rawStream;

      if (previewVideoRef.current) {
        previewVideoRef.current.srcObject = stream;
        previewVideoRef.current.muted = true;
        previewVideoRef.current.play().catch(() => {});
      }

      setIsPreviewLoading(false);

      const ctx = new AudioContext();
      micCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const buffer = new Uint8Array(analyser.frequencyBinCount);

      const tick = () => {
        analyser.getByteFrequencyData(buffer);
        const avg = buffer.reduce((sum, v) => sum + v, 0) / buffer.length;
        setAudioLevel(Math.min(100, (avg / 60) * 100));
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch (err) {
      console.error("🎥 startPreview failed:", err);
      // Releases whatever this failed attempt already acquired (raw mic, and the
      // processed stream/analyser/DSP nodes if the throw happened after they were set
      // up) -- without this, a mid-setup failure leaked hardware just like the bug this
      // whole ref split exists to fix. Every ref stopPreview touches is null-guarded, so
      // it's safe to call regardless of how far setup got.
      stopPreview();
      setIsPreviewLoading(false);
      const name = err instanceof Error ? err.name : "";
      setPreviewError(
        name === "NotAllowedError"
          ? "Camera/mic access denied. Click the camera icon in your browser's address bar and allow access."
          : name === "NotFoundError"
          ? "No camera or microphone was found. Connect a device and try again."
          : name === "NotReadableError" || name === "TrackStartError"
          ? "Camera or microphone is in use by another application. Close other apps and try again."
          : name === "OverconstrainedError"
          ? "Selected device is no longer available. Reopen settings to refresh."
          : name === "AbortError"
          ? "Device access was interrupted. Please reopen Device Settings to try again."
          : name === "TypeError"
          ? "Media devices unavailable. Ensure the page is loaded over HTTPS."
          : "Could not access camera or microphone. Check your browser permissions.",
      );
    }
  };

  /**
   * Records up to 3 seconds from the selected microphone.
   * Auto-stops after the countdown; the user can also tap Stop early.
   * On stop, creates an object URL for playback.
   */
  const startRecording = () => {
    if (!previewStreamRef.current || isRecording) return;

    clearRecording();

    // Record audio tracks only.
    const audioStream = new MediaStream(previewStreamRef.current.getAudioTracks());
    const recorder = new MediaRecorder(audioStream);
    mediaRecorderRef.current = recorder;
    recordedChunksRef.current = [];

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) recordedChunksRef.current.push(e.data);
    };

    recorder.onstop = () => {
      const blob = new Blob(recordedChunksRef.current, { type: "audio/webm" });
      const url = URL.createObjectURL(blob);
      recordedUrlRef.current = url;
      setRecordedUrl(url);
      setIsRecording(false);
      setRecordCountdown(0);
      clearCountdown();
    };

    recorder.start();
    setIsRecording(true);
    setRecordCountdown(10);

    let remaining = 10;
    countdownIntervalRef.current = window.setInterval(() => {
      remaining -= 1;
      setRecordCountdown(remaining);
      if (remaining <= 0) {
        clearCountdown();
        if (mediaRecorderRef.current?.state === "recording") {
          mediaRecorderRef.current.stop();
        }
      }
    }, 1000);
  };

  /** Stops the recording early (before 3s). */
  const stopRecordingEarly = () => {
    clearCountdown();
    if (mediaRecorderRef.current?.state === "recording") {
      mediaRecorderRef.current.stop();
    }
  };

  /** Plays back the recorded clip through the selected speaker. */
  const playRecording = async () => {
    if (!recordedUrl || isPlayingBack) return;
    stopPlayback();

    setIsPlayingBack(true);
    const audio = new Audio(recordedUrl);
    playbackAudioRef.current = audio;

    await trySetSinkId(audio, selectedSpeaker);

    audio.onended = () => setIsPlayingBack(false);
    audio.onerror = () => setIsPlayingBack(false);
    audio.play().catch(() => setIsPlayingBack(false));
  };

  /**
   * Plays a two-note chime through the selected speaker (or system default).
   * Uses Web Audio API oscillators routed through a MediaStreamDestination +
   * setSinkId when the browser supports output device selection.
   */
  const playTestTone = async () => {
    if (isPlayingTone) return;
    setIsPlayingTone(true);

    try {
      const ctx = new AudioContext();
      let outputTarget: AudioNode = ctx.destination;
      let audioEl: HTMLAudioElement | null = null;

      if (selectedSpeaker && sinkIdSupported) {
        try {
          const dest = ctx.createMediaStreamDestination();
          audioEl = new Audio();
          audioEl.srcObject = dest.stream;
          await trySetSinkId(audioEl, selectedSpeaker);
          await audioEl.play();
          outputTarget = dest;
        } catch {
          outputTarget = ctx.destination;
        }
      }

      const now = ctx.currentTime;

      const scheduleNote = (freq: number, startOffset: number, duration: number) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0, now + startOffset);
        gain.gain.linearRampToValueAtTime(0.35, now + startOffset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + startOffset + duration);
        osc.connect(gain);
        gain.connect(outputTarget);
        osc.start(now + startOffset);
        osc.stop(now + startOffset + duration);
      };

      // Ascending two-note chime: A5 (880 Hz) → C6 (1047 Hz).
      scheduleNote(880, 0, 0.5);
      scheduleNote(1047, 0.3, 0.7);

      setTimeout(() => {
        ctx.close().catch(() => {});
        if (audioEl) {
          audioEl.pause();
          audioEl.srcObject = null;
        }
        setIsPlayingTone(false);
      }, 1200);
    } catch {
      setIsPlayingTone(false);
    }
  };

  /** On dialog open: request permission, enumerate devices, start preview. */
  useEffect(() => {
    if (!open) return;

    setSelectedCamera(initialCameraId ?? "");
    setSelectedMic(initialMicId ?? "");
    // Reset each time the dialog opens -- only Branch A below sets this, and a stale
    // snapshot from a previous open must never leak into this one's handleClose.
    liveAudioDspSnapshotRef.current = null;

    const init = async () => {
      // ── Branch A: a live conference session already holds a stream ─────────────────────────────
      // Chrome and Firefox both return labelled device names from enumerateDevices() whenever ANY
      // stream is active in the same browsing context. We can skip acquiring a second concurrent
      // permission stream entirely, which is exactly what caused Chrome to fail: two simultaneous
      // getUserMedia calls to the same physical device conflicted with the session stream's
      // AudioContext nodes. With this branch we make exactly ONE getUserMedia call (inside
      // startPreview) while the session stream is already alive — no conflict.
      const sessionStream = useCallTypes.getState().localStreamRef.current;

      if (sessionStream) {
        // Capture the live call's true status before the preview below ever touches the
        // shared store -- see liveAudioDspSnapshotRef's declaration.
        liveAudioDspSnapshotRef.current = useCallTypes.getState().audioDspStatus;
        // Enumerate devices — labels are available because the session stream is live.
        const devices = await navigator.mediaDevices.enumerateDevices();
        const cameras  = devices.filter((d) => d.kind === "videoinput");
        const mics     = devices.filter((d) => d.kind === "audioinput");
        const speakers = devices.filter((d) => d.kind === "audiooutput");

        setVideoDevices(cameras);
        setAudioInputDevices(mics);
        setAudioOutputDevices(speakers);

        const camId = initialCameraId || cameras[0]?.deviceId || "";
        const micId = initialMicId    || mics[0]?.deviceId    || "";
        const spkId = initialSpeakerId || speakers[0]?.deviceId || "";

        setSelectedCamera(camId);
        setSelectedMic(micId);
        setSelectedSpeaker(spkId);

        // Single getUserMedia call — no concurrent stream conflict with the session stream.
        await startPreview(camId, micId, initialNoiseCancel, initialVoiceEnhance);
        return;
      }

      // ── Branch B: no active session stream (standalone / pre-call use) ────────────────────────
      // Request a short-lived permission stream to unlock device labels, then release it and wait
      // for Chrome's ~200ms exclusive lock to expire before startPreview acquires the stream.
      let permStream: MediaStream | null = null;
      for (let attempt = 0; attempt <= 1; attempt++) {
        try {
          if (attempt > 0) await new Promise<void>((r) => setTimeout(r, 400));
          // Constrained even though this stream is discarded immediately: on a phone, opening the
          // camera at its default size costs a real hardware reconfiguration before we throw it
          // away, and the next acquisition then has to reconfigure it back.
          permStream = await navigator.mediaDevices.getUserMedia({
            video: buildVideoConstraint(),
            audio: true,
          });
          break;
        } catch (err) {
          if (attempt === 1) {
            console.error("🎥 Permission request failed:", err);
            setIsPreviewLoading(false);
            const name = err instanceof Error ? err.name : "";
            // Try to enumerate anyway — if a previous permission was granted, we may still
            // get device names even without an active stream.
            try {
              const devices = await navigator.mediaDevices.enumerateDevices();
              setVideoDevices(devices.filter((d) => d.kind === "videoinput"));
              setAudioInputDevices(devices.filter((d) => d.kind === "audioinput"));
              setAudioOutputDevices(devices.filter((d) => d.kind === "audiooutput"));
            } catch {
              // Best-effort; ignore if enumeration also fails.
            }
            setPreviewError(
              name === "NotAllowedError"
                ? "Camera/mic access denied. Click the camera icon in your browser's address bar and allow access."
                : name === "NotFoundError"
                ? "No camera or microphone was found. Connect a device and try again."
                : name === "NotReadableError" || name === "TrackStartError"
                ? "Camera or microphone is in use by another application. Close other apps and try again."
                : name === "AbortError"
                ? "Device access was interrupted. Please reopen Device Settings to try again."
                : name === "TypeError"
                ? "Media devices unavailable. Ensure the page is loaded over HTTPS."
                : "Could not access camera or microphone. Check your browser permissions.",
            );
            return;
          }
        }
      }

      // Enumerate while permStream is live — Chrome returns device labels only with an active stream.
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cameras  = devices.filter((d) => d.kind === "videoinput");
      const mics     = devices.filter((d) => d.kind === "audioinput");
      const speakers = devices.filter((d) => d.kind === "audiooutput");

      setVideoDevices(cameras);
      setAudioInputDevices(mics);
      setAudioOutputDevices(speakers);

      const camId = initialCameraId || cameras[0]?.deviceId || "";
      const micId = initialMicId    || mics[0]?.deviceId    || "";
      const spkId = initialSpeakerId || speakers[0]?.deviceId || "";

      setSelectedCamera(camId);
      setSelectedMic(micId);
      setSelectedSpeaker(spkId);

      // Stop permStream and wait for Chrome's exclusive lock to expire BEFORE starting preview.
      // This prevents the concurrent-stream conflict that caused the "Could not access" error.
      permStream!.getTracks().forEach((t) => t.stop());
      await new Promise<void>((r) => setTimeout(r, 400));

      await startPreview(camId, micId, initialNoiseCancel, initialVoiceEnhance);
    };

    init();

    return () => {
      abortRecording();
      clearRecording();
      stopPreview();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleCameraChange = async (deviceId: string) => {
    setSelectedCamera(deviceId);
    await startPreview(deviceId, selectedMic, noiseCancel, voiceEnhance);
  };

  const handleMicChange = async (deviceId: string) => {
    setSelectedMic(deviceId);
    await startPreview(selectedCamera, deviceId, noiseCancel, voiceEnhance);
  };

  const handleNoiseCancelChange = async (enabled: boolean) => {
    setNoiseCancel(enabled);
    await startPreview(selectedCamera, selectedMic, enabled, voiceEnhance);
  };

  const handleVoiceEnhanceChange = async (enabled: boolean) => {
    setVoiceEnhance(enabled);
    await startPreview(selectedCamera, selectedMic, noiseCancel, enabled);
  };

  const handleClose = () => {
    abortRecording();
    clearRecording();
    stopPreview();
    // If nothing actually changed, VideoConference's onClose handler never calls
    // reapplyAudioDsp, so nothing else will ever correct the preview's overwrite of the
    // live call's status -- restore the snapshot ourselves. When something did change,
    // leave this alone: reapplyAudioDsp will publish the new, correct status itself once
    // the rebuild completes, and restoring the old snapshot here first would just add a
    // harmless flash of stale data before that landed.
    const changed = noiseCancel !== initialNoiseCancel || voiceEnhance !== initialVoiceEnhance;
    if (!changed && liveAudioDspSnapshotRef.current) {
      const snapshot = liveAudioDspSnapshotRef.current;
      useCallTypes.getState().setAudioDspStatus({
        rnnoise: snapshot.rnnoise,
        voiceEnhancement: snapshot.voiceEnhancement,
        nativeSuppression: snapshot.nativeSuppression,
      });
    }
    onClose({
      cameraId: selectedCamera,
      micId: selectedMic,
      noiseCancel,
      voiceEnhance,
      speakerId: selectedSpeaker,
    });
  };

  return (
    <Dialog
      open={open}
      maxWidth="sm"
      fullWidth
      onClose={handleClose}
      // Narrower and shorter than the join preview, so that dialog still frames this one on every side.
      slotProps={compact ? { paper: { sx: { maxWidth: 520, maxHeight: "min(72vh, 600px)" } } } : undefined}
    >
      <DialogTitle>
        <Typography variant="h5" sx={{ fontWeight: 600 }}>
          Device Settings
        </Typography>
      </DialogTitle>

      <DialogContent
        sx={{
          display: "flex",
          flexDirection: "column",
          gap: 3,
          pt: 1,
          // A shorter dialog scrolls more; this keeps that scrollbar dark in dark mode instead of white.
          ...(compact && { colorScheme: (t: Theme) => t.palette.mode }),
        }}
      >
        {/* ── Camera ── */}
        <Box>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, display: "block", mb: 1 }}
          >
            Camera
          </Typography>

          <Box
            sx={{
              position: "relative",
              width: "100%",
              ...(compact && { maxWidth: 360, mx: "auto" }),
              aspectRatio: "16/9",
              bgcolor: "brand.surface2",
              borderRadius: 2,
              overflow: "hidden",
              mb: 1.5,
            }}
          >
            {isPreviewLoading && (
              <Skeleton variant="rectangular" sx={{ width: "100%", height: "100%", bgcolor: "brand.surfaceRaise" }} />
            )}
            {previewError && !isPreviewLoading && (
              <Box sx={{ p: 2 }}>
                <Alert severity="error">{previewError}</Alert>
              </Box>
            )}
            <video
              ref={previewVideoRef}
              autoPlay
              playsInline
              style={{
                width: "100%",
                height: "100%",
                objectFit: "cover",
                display: isPreviewLoading || previewError ? "none" : "block",
                transform: "scaleX(-1)",
              }}
            />
          </Box>

          <FormControl fullWidth size="small">
            <InputLabel>Camera</InputLabel>
            <Select
              label="Camera"
              value={selectedCamera}
              onChange={(e) => handleCameraChange(e.target.value as string)}
            >
              {videoDevices.length === 0 && (
                <MenuItem value="" disabled>No cameras detected</MenuItem>
              )}
              {videoDevices.map((d) => (
                <MenuItem key={d.deviceId} value={d.deviceId}>
                  {d.label || `Camera ${d.deviceId.slice(0, 8)}`}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
        </Box>

        {/* ── Microphone ── */}
        <Box>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, display: "block", mb: 1 }}
          >
            Microphone
          </Typography>

          <FormControl fullWidth size="small" sx={{ mb: 1.5 }}>
            <InputLabel>Microphone</InputLabel>
            <Select
              label="Microphone"
              value={selectedMic}
              onChange={(e) => handleMicChange(e.target.value as string)}
            >
              {audioInputDevices.length === 0 && (
                <MenuItem value="" disabled>No microphones detected</MenuItem>
              )}
              {audioInputDevices.map((d) => (
                <MenuItem key={d.deviceId} value={d.deviceId}>
                  {d.label || `Microphone ${d.deviceId.slice(0, 8)}`}
                </MenuItem>
              ))}
            </Select>
          </FormControl>

          {/* Live level meter */}
          <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 0.75 }}>
            Speak to test your microphone
          </Typography>
          <LinearProgress
            variant="determinate"
            value={audioLevel}
            color="success"
            sx={{
              height: 8,
              borderRadius: 1,
              mb: 2,
              "@media (prefers-reduced-motion: reduce)": { transition: "none" },
            }}
          />

          {/* Noise cancellation toggle */}
          <FormControlLabel
            control={
              <Switch
                checked={noiseCancel}
                onChange={(e) => handleNoiseCancelChange(e.target.checked)}
                color="primary"
              />
            }
            label={
              <Box>
                <Typography variant="body2" sx={{ fontWeight: 500 }}>Noise cancellation</Typography>
                <Typography variant="caption" color="text.secondary">
                  Reduces background noise and echo
                </Typography>
              </Box>
            }
            sx={{ alignItems: "flex-start", mt: 0.5, mb: 0.5, ml: 0 }}
          />

          {/* Voice enhancement toggle */}
          <FormControlLabel
            control={
              <Switch
                checked={voiceEnhance}
                onChange={(e) => handleVoiceEnhanceChange(e.target.checked)}
                color="primary"
              />
            }
            label={
              <Box>
                <Typography variant="body2" sx={{ fontWeight: 500 }}>Voice enhancement</Typography>
                <Typography variant="caption" color="text.secondary">
                  Adds clarity and warmth, evens out levels
                </Typography>
              </Box>
            }
            sx={{ alignItems: "flex-start", mt: 0, mb: 1.5, ml: 0 }}
          />

          {/* Record & play back */}
          <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, flexWrap: "wrap" }}>
            {!isRecording ? (
              <Button
                variant="outlined"
                color="error"
                size="medium"
                startIcon={<FiberManualRecordIcon />}
                onClick={startRecording}
                disabled={isPreviewLoading || !!previewError}
              >
                Record
              </Button>
            ) : (
              <Button
                variant="contained"
                color="error"
                size="medium"
                startIcon={<StopIcon />}
                onClick={stopRecordingEarly}
              >
                Stop ({recordCountdown}s)
              </Button>
            )}

            {recordedUrl && !isRecording && (
              <Button
                variant="outlined"
                size="medium"
                startIcon={
                  isPlayingBack
                    ? <CircularProgress size={16} color="inherit" />
                    : <PlayArrowIcon />
                }
                onClick={playRecording}
                disabled={isPlayingBack}
              >
                {isPlayingBack ? "Playing…" : "Play back"}
              </Button>
            )}

            {isRecording && (
              <Typography variant="caption" color="error" sx={{ fontWeight: 600 }}>
                Recording… {recordCountdown}s remaining
              </Typography>
            )}
            {recordedUrl && !isRecording && !isPlayingBack && (
              <Typography variant="caption" color="text.secondary">
                Recording ready — click Play back to hear yourself
              </Typography>
            )}
          </Box>
        </Box>

        {/* ── Speaker ── */}
        <Box>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, display: "block", mb: 1 }}
          >
            Speaker
          </Typography>

          {sinkIdSupported && audioOutputDevices.length > 0 && (
            <FormControl fullWidth size="small" sx={{ mb: 1.5 }}>
              <InputLabel>Speaker</InputLabel>
              <Select
                label="Speaker"
                value={selectedSpeaker}
                onChange={(e) => setSelectedSpeaker(e.target.value as string)}
              >
                {audioOutputDevices.map((d) => (
                  <MenuItem key={d.deviceId} value={d.deviceId}>
                    {d.label || `Speaker ${d.deviceId.slice(0, 8)}`}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          )}

          <Button
            variant="outlined"
            size="medium"
            startIcon={
              isPlayingTone
                ? <CircularProgress size={16} color="inherit" />
                : <VolumeUpIcon />
            }
            onClick={playTestTone}
            disabled={isPlayingTone}
          >
            {isPlayingTone ? "Playing…" : "Play test sound"}
          </Button>

          {!sinkIdSupported && (
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 1 }}>
              Speaker selection requires Chrome. Test sound and playback use your system default.
            </Typography>
          )}
        </Box>

        {/* The only way back once the panel's X has persisted a dismissal; without it the panel is
            lost to anyone without DevTools. */}
        {network && (
          <Box>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, display: "block", mb: 1 }}
            >
              Network
            </Typography>
            {network.label && (
              <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 0.5 }}>
                {network.color && (
                  <Box sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: network.color, flexShrink: 0 }} />
                )}
                <Typography variant="body2" color="text.secondary">{network.label}</Typography>
              </Box>
            )}
            <FormControlLabel
              control={<Switch checked={network.diagVisible} onChange={network.onToggleDiag} />}
              label="Show connection diagnostics"
            />
          </Box>
        )}
      </DialogContent>

      <DialogActions sx={{ p: 2, pt: 0 }}>
        <Button variant="contained" size="large" fullWidth onClick={handleClose}>
          Done
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default DeviceSettingsDialog;
