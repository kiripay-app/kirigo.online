// "Sign in with KiriPay" inside the KiriGo Driver Android app.
// The KiriGo app and the KiriPay app each keep their own sign-in, so the usual web sign-in (a KiriPay page opened inside
// KiriGo) always asked for the KiriPay password again. Instead the app opens the KiriPay app itself, which is already
// signed in: the driver taps Allow there and comes back, and this page collects the answer from KiriGo's server.
// Phones without the KiriPay app (and the website) still use the web sign-in.
import { setToken } from '../api';
import { isApp } from './native';

export const WEB_SIGN_IN = '/auth/start?app=driver';

type Started = { state: string; kiripay: string; web: string };
let current: { s: Started; stop: () => void } | null = null;

/** Starts the sign-in. `onWait(true)` while waiting for Allow in KiriPay; resolves when the page should reload. */
export async function signInWithKiriPay(onWait: (waiting: boolean) => void, onError: (msg: string) => void): Promise<void> {
  if (!isApp) { location.href = WEB_SIGN_IN; return; }
  current?.stop();
  let s: Started;
  try {
    const r = await fetch('/auth/app-start', { method: 'POST', credentials: 'same-origin' });
    if (!r.ok) throw new Error();
    s = await r.json();
  } catch { location.href = WEB_SIGN_IN; return; }

  let left = false, stopped = false, busy = false, timer = 0;
  const started = Date.now();
  let unlisten: (() => void) | undefined;
  const stop = () => { stopped = true; clearInterval(timer); document.removeEventListener('visibilitychange', onVis); unlisten?.(); if (current?.s === s) current = null; };
  const poll = async () => {
    if (stopped || busy || document.hidden) return;
    if (Date.now() - started > 9.5 * 60_000) { stop(); onWait(false); return; }
    busy = true;
    try {
      const r = await fetch('/auth/app-poll', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: s.state }) });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.token) { stop(); setToken('driver', d.token); location.replace('/driver/'); return; }
      if (!r.ok) { stop(); onWait(false); onError(d?.error ?? 'SIGN_IN_FAILED'); }
    } catch { /* offline for a moment: try again on the next tick */ } finally { busy = false; }
  };
  const onVis = () => { if (document.hidden) left = true; else void poll(); };
  document.addEventListener('visibilitychange', onVis);
  // the app's own "left / came back" signal as well (more dependable than the page's visibility in some WebViews)
  try {
    const { App } = await import('@capacitor/app');
    const h = await App.addListener('appStateChange', ({ isActive }) => { if (!isActive) left = true; else void poll(); });
    if (stopped) void h.remove(); else unlisten = () => void h.remove();
  } catch { /* visibilitychange still works */ }
  current = { s, stop };
  onWait(true);
  location.href = s.kiripay;   // the app opens the KiriPay app (the page itself stays here)
  // no KiriPay app on this phone (nothing opened): use the web sign-in instead
  setTimeout(() => { if (!left && !stopped && !document.hidden) { stop(); location.href = s.web; } }, 2500);
  timer = window.setInterval(() => void poll(), 2500);
}

/** Open the KiriPay app again for the sign-in already waiting. */
export function reopenKiriPay() { if (current) location.href = current.s.kiripay; }

/** Give up on the app sign-in and use the KiriPay password instead. */
export function signInWithPassword() { current?.stop(); location.href = WEB_SIGN_IN; }
