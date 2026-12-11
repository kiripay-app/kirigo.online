// Is anyone looking at KiriGo right now? Background checks (job lists, messages, admin lists) stop while
// the app is hidden and slow down when nobody has touched it for a while, then catch up the moment someone comes back.
// An app left open all day otherwise makes thousands of small requests, which Cloudflare counts as "automated" traffic.
// (The same helper as KiriPOS and KiriPay use.)

const IDLE_SHORT = 10 * 60_000;   // no touch, key or click for 10 minutes: check less often
const IDLE_LONG = 60 * 60_000;    // an hour (a screen left on): check rarely
let lastInput = Date.now();
const wakers = new Set<() => void>();

export const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
export const idleFor = () => Date.now() - lastInput;

function touched() {
  const wasIdle = idleFor() > IDLE_SHORT;
  lastInput = Date.now();
  if (wasIdle) wakers.forEach((f) => f());   // someone's back after a while: refresh straight away
}
if (typeof window !== "undefined") {
  for (const ev of ["pointerdown", "keydown", "touchstart", "wheel"]) window.addEventListener(ev, touched, { passive: true, capture: true });
  document.addEventListener("visibilitychange", () => {
    if (!isHidden()) { lastInput = Date.now(); wakers.forEach((f) => f()); }   // shown again: refresh now
  });
}

export type Pace = {
  /** wait while the app is hidden; null (the default) = don't check at all until it's shown again */
  hidden?: number | null;
  /** longest wait once nobody has touched the app for an hour */
  idleMax?: number;
  /** keep the normal pace however long nobody touches it (someone watching a ride on the map) */
  noIdle?: boolean;
};
/** How long to wait before the next background check (null = paused until the app is shown again). */
export function nextDelay(base: number, pace: Pace = {}): number | null {
  if (isHidden()) return pace.hidden === undefined ? null : pace.hidden;
  if (pace.noIdle) return base;
  const idle = idleFor();
  if (idle > IDLE_LONG) return Math.max(base, pace.idleMax ?? 5 * 60_000);
  if (idle > IDLE_SHORT) return Math.min(base * 4, Math.max(base, pace.idleMax ?? 2 * 60_000, 2 * 60_000));
  return base;
}

/** Runs `fn` now, then again and again at a pace that follows nextDelay(). Returns a function that stops it. */
export function every(fn: () => unknown, base: number, pace: Pace = {}): () => void {
  let t: ReturnType<typeof setTimeout> | undefined, stopped = false, running = false;
  const schedule = () => {
    clearTimeout(t);
    if (stopped) return;
    const d = nextDelay(base, pace);
    if (d != null) t = setTimeout(run, d);
  };
  const run = async () => {
    if (stopped || running) return;
    running = true;
    try { await fn(); } catch { /* the caller handles its own errors */ }
    running = false;
    schedule();
  };
  const wake = () => { if (!stopped) { clearTimeout(t); void run(); } };
  wakers.add(wake);
  void run();
  return () => { stopped = true; clearTimeout(t); wakers.delete(wake); };
}
