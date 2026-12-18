// Notes the moments in a video call that can make sound drop: the microphone going quiet or
// being unplugged, the other person's sound stopping, the tab going to the background, the
// computer straining. This runs during every call; the notes go to the server log so a report
// of "the audio cut out around minute 26" can be matched to what happened then.

export type AudioEventKind =
  | "mic-track-muted" | "mic-track-unmuted" | "mic-track-ended"
  | "remote-track-muted" | "remote-track-unmuted"
  | "devices-changed" | "mic-switched"
  | "dsp-suspended" | "dsp-resumed" | "dsp-fallback-raw"
  | "playback-failed" | "playback-stalled"
  | "ice-state" | "path-changed"
  | "tab-hidden" | "tab-visible"
  | "self-muted" | "self-unmuted"
  | "cpu-pressure";

export type AudioEventData = Record<string, number | string>;

export interface AudioEvent {
  /** ms since this participant joined; the server re-bases it onto its own room clock. */
  t: number;
  e: AudioEventKind;
  /** Other participant's peer id, cut to 8 characters, for events about them. */
  p?: string;
  d?: AudioEventData;
}

const ENDS: Partial<Record<AudioEventKind, AudioEventKind>> = {
  "mic-track-unmuted": "mic-track-muted",
  "remote-track-unmuted": "remote-track-muted",
  "dsp-resumed": "dsp-suspended",
  "tab-visible": "tab-hidden",
  "self-unmuted": "self-muted",
};

const ALWAYS_WARN = new Set<AudioEventKind>([
  "mic-track-muted", "mic-track-ended", "remote-track-muted",
  "dsp-suspended", "dsp-fallback-raw", "playback-failed", "playback-stalled",
]);

export function isWarnEvent(ev: Pick<AudioEvent, "e" | "d">): boolean {
  if (ALWAYS_WARN.has(ev.e)) return true;
  if (ev.e === "ice-state") return ev.d?.state === "disconnected" || ev.d?.state === "failed";
  if (ev.e === "cpu-pressure") return ev.d?.state === "serious" || ev.d?.state === "critical";
  return false;
}

/** The server applies the same rule; checking here too keeps a bad value from costing a report. */
const SAFE_STRING = /^[a-z0-9-]{1,24}$/;
const SAFE_KEY = /^[a-z][a-z0-9_]{0,23}$/;

function sanitize(d?: AudioEventData): AudioEventData | undefined {
  if (!d) return undefined;
  const out: AudioEventData = {};
  for (const [k, v] of Object.entries(d)) {
    if (!SAFE_KEY.test(k)) continue;
    if (typeof v === "number" && Number.isFinite(v)) out[k] = Math.round(v);
    else if (typeof v === "string" && SAFE_STRING.test(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export function createAudioEventTracker(
  opts: { startedAt?: number; now?: () => number; maxPerMinute?: number; onEvent?: (ev: AudioEvent) => void } = {},
) {
  const now = opts.now ?? Date.now;
  const startedAt = opts.startedAt ?? now();
  // A flapping device can fire mute/unmute hundreds of times a minute; the log needs to know
  // it happened, not every instance.
  const maxPerMinute = opts.maxPerMinute ?? 20;
  let queue: AudioEvent[] = [];
  let dropped = 0;
  let bucket = -1;
  let inBucket = 0;
  const openSince = new Map<string, number>();

  return {
    record(e: AudioEventKind, d?: AudioEventData, peer?: string) {
      try {
        const t = Math.max(0, now() - startedAt);
        // Trailing 8 chars match the server's short_id; real ids share a <room>-<epoch> prefix.
        const p = peer ? peer.slice(-8) : undefined;
        const data = sanitize(d) ?? {};

        const startKind = ENDS[e];
        if (startKind) {
          const key = `${startKind}|${p ?? ""}`;
          const since = openSince.get(key);
          if (since !== undefined) {
            data.gap_ms = t - since;
            openSince.delete(key);
          }
        } else if (Object.values(ENDS).includes(e)) {
          const key = `${e}|${p ?? ""}`;
          if (!openSince.has(key)) openSince.set(key, t);
        }

        const minute = Math.floor(t / 60_000);
        if (minute !== bucket) {
          bucket = minute;
          inBucket = 0;
        }
        if (inBucket >= maxPerMinute) {
          dropped += 1;
          return;
        }
        inBucket += 1;

        const ev: AudioEvent = { t, e, ...(p ? { p } : {}), ...(Object.keys(data).length ? { d: data } : {}) };
        queue.push(ev);
        opts.onEvent?.(ev);
      } catch {
        /* recording must never break the call */
      }
    },
    drain(): { events: AudioEvent[]; dropped: number } {
      const out = { events: queue, dropped };
      queue = [];
      dropped = 0;
      return out;
    },
  };
}

export type AudioEventTracker = ReturnType<typeof createAudioEventTracker>;