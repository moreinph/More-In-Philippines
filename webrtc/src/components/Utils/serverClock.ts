// Keeps chat working on a computer or phone whose clock is a few minutes wrong, by using the server's time.
// This runs when the user opens a chat or joins a call. If the server cannot be reached, a clock
// minutes off still breaks chat: it stays on "Connecting…" or the other person never gets messages.

export const SERVER_CLOCK_TIMEOUT_MS = 3_000;
/** Half the round trip is the worst error; past this a sample could be off by more than the margin it protects. */
export const SERVER_CLOCK_MAX_RTT_MS = 5_000;
/** Catches a clock changed during a session (someone fixing it by hand) at the next chat start. */
export const SERVER_CLOCK_REMEASURE_MS = 10 * 60_000;
/** After a failed measurement; short so a blip at chat start doesn't leave the clock uncorrected for long. */
export const SERVER_CLOCK_RETRY_MS = 30_000;

type FetchNowMs = () => Promise<number>;

const fetchServerNowMs: FetchNowMs = async () => {
  // Loaded here, not at the top: the verify:mls-* scripts run chat code under plain Node, which
  // cannot load config/api (Vite-only import.meta.env), and a top-level import crashed them in CI.
  const { API_URL } = await import("../../config/api");
  // A cached answer would carry an old time and give a wrong offset, hence no-store on both ends.
  const res = await fetch(`${API_URL}/time`, { cache: "no-store" });
  if (!res.ok) throw new Error(`server time: HTTP ${res.status}`);
  const body = (await res.json()) as { now_ms?: unknown };
  if (typeof body.now_ms !== "number" || !Number.isFinite(body.now_ms)) throw new Error("server time: no now_ms");
  return body.now_ms;
};

/** A wall-clock move bigger than this, against the steady clock, is someone changing the time. */
export const SERVER_CLOCK_JUMP_MS = 2_000;

let fetchNowMs: FetchNowMs = fetchServerNowMs;
let offsetMs = 0;
// Wall clock minus steady clock when offsetMs was last right. A change means the wall clock moved.
let wallMinusSteadyMs: number | null = null;
// Scheduled on the steady clock: a wall clock set back hours must not postpone the next measurement.
let nextMeasureAtSteadyMs = -Infinity;
let pinned = false;
let inFlight: Promise<void> | null = null;

const steadyNow = () => performance.now();

async function measure(): Promise<void> {
  const wall0 = Date.now();
  const s0 = steadyNow();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const serverMs = await Promise.race([
      fetchNowMs(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("server time: timed out")), SERVER_CLOCK_TIMEOUT_MS);
      }),
    ]);
    const s1 = steadyNow();
    if (s1 - s0 > SERVER_CLOCK_MAX_RTT_MS) throw new Error(`server time: round trip ${Math.round(s1 - s0)} ms`);
    offsetMs = serverMs - (wall0 + (s1 - s0) / 2);
    wallMinusSteadyMs = wall0 - s0;
    nextMeasureAtSteadyMs = s1 + SERVER_CLOCK_REMEASURE_MS;
  } catch (err) {
    nextMeasureAtSteadyMs = steadyNow() + SERVER_CLOCK_RETRY_MS;
    console.debug("[server-clock] keeping offset", Math.round(offsetMs), "ms:", err);
  } finally {
    clearTimeout(timer);
  }
}

/** Measures this device's clock against the server's when the last measurement is stale. Never rejects. */
export function ensureServerClock(): Promise<void> {
  if (pinned || steadyNow() < nextMeasureAtSteadyMs) return Promise.resolve();
  inFlight ??= measure().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * The offset, allowing for a wall clock changed since it was measured (someone fixing or breaking
 * their clock mid-chat). Set back: corrected at once, since nothing else moves the wall clock
 * backwards. Set forward: could equally be the machine waking from sleep, which pauses the steady
 * clock on most systems, so it is measured again straight away instead of guessed.
 */
function currentOffsetMs(): number {
  if (wallMinusSteadyMs === null) return offsetMs;
  const now = Date.now() - steadyNow();
  const jump = now - wallMinusSteadyMs;
  if (Math.abs(jump) > SERVER_CLOCK_JUMP_MS) {
    if (jump < 0) offsetMs -= jump;
    wallMinusSteadyMs = now;
    if (!pinned) {
      nextMeasureAtSteadyMs = -Infinity;
      void ensureServerClock();
    }
  }
  return offsetMs;
}

/** The server's current time in Unix milliseconds, as best this device knows it. */
export function serverNowMs(): number {
  return Date.now() + currentOffsetMs();
}

/** The server's current time in Unix seconds, as best this device knows it. */
export function serverNowS(): number {
  return Math.floor(serverNowMs() / 1000);
}

/**
 * Runs `fn` with `Date.now` reading the server's time. The chat engine's libraries stamp and check
 * times through `Date.now` and nothing else, so this is how their key and message checks stop
 * depending on the device's clock. Only for synchronous calls: the swap must not outlive `fn`.
 */
export function withServerTime<T>(fn: () => T): T {
  const offset = currentOffsetMs();
  if (offset === 0) return fn();
  const deviceNow = Date.now;
  Date.now = () => deviceNow.call(Date) + offset;
  try {
    return fn();
  } finally {
    Date.now = deviceNow;
  }
}

/** Wraps every method of `target` in `withServerTime`. */
export function onServerTime<T extends object>(target: T): T {
  return new Proxy(target, {
    get(t, key) {
      const value = Reflect.get(t, key, t) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => withServerTime(() => (value as (...a: unknown[]) => unknown).apply(t, args));
    },
  });
}

/** Fixes the offset and stops all measuring, so tests never reach the network. */
export function __setServerClockOffsetForTest(ms: number): void {
  offsetMs = ms;
  wallMinusSteadyMs = null;
  pinned = true;
  inFlight = null;
}

export function __resetServerClockForTest(opts: { fetchNowMs?: FetchNowMs } = {}): void {
  fetchNowMs = opts.fetchNowMs ?? fetchServerNowMs;
  offsetMs = 0;
  wallMinusSteadyMs = null;
  nextMeasureAtSteadyMs = -Infinity;
  pinned = false;
  inFlight = null;
}
