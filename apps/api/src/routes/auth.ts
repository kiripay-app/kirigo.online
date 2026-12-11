import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { signSession } from '../lib/auth';
import { ApiError, MIN, newId, nowIso, safeEqual, sha256hex, takeAttempt } from '../lib/util';

/**
 * "Sign in with KiriPay" for drivers and admins.
 *   1. /auth/start?app=driver  → KiriPay /kirigo/authorize (the member signs in there, with two-step)
 *   2. KiriPay sends them back to /auth/callback?code=…&state=…
 *   3. KiriGo swaps the one-time code for who they are (server to server) and issues its own session.
 * KiriGo never sees a KiriPay password.
 */
export const auth = new Hono<AppEnv>();

const APPS = ['driver', 'admin'] as const;

/** A new sign-in: its number (state), tied to a secret cookie only this browser/app gets. */
async function begin(c: Context<AppEnv>, app: (typeof APPS)[number]) {
  const state = newId('st');
  const bind = newId('kb') + newId('kb');
  await c.env.DB.prepare('INSERT INTO auth_states (state, return_to, created_at, bind_hash) VALUES (?,?,?,?)').bind(state, app, nowIso(), await sha256hex(bind)).run();
  const origin = new URL(c.req.url).origin;
  // the sign-in must finish in the same browser/app that started it: a link someone else started can't sign you into their account
  const opts = { httpOnly: true, secure: origin.startsWith('https:'), sameSite: 'Lax' as const, path: '/auth', maxAge: 600 };
  setCookie(c, 'kg_state', state, opts);
  setCookie(c, 'kg_bind', bind, opts);
  const base = (c.env.KIRIPAY_URL ?? 'https://kiripay.online').replace(/\/$/, '');
  const u = new URL(`${base}/kirigo/authorize`);
  u.searchParams.set('state', state);
  u.searchParams.set('redirect_uri', `${origin}/auth/callback`);
  return { state, web: u.toString() };
}

/** This browser/app holds the cookies the sign-in was tied to, and the sign-in is still fresh. Used once. */
async function own(c: Context<AppEnv>, state: string) {
  if (!state || getCookie(c, 'kg_state') !== state) throw new ApiError('SIGN_IN_EXPIRED', 401);
  const st = await c.env.DB.prepare('SELECT * FROM auth_states WHERE state=?').bind(state).first<{ return_to: string; created_at: string; bind_hash: string | null }>();
  if (!st || Date.parse(st.created_at) < Date.now() - 10 * 60_000) throw new ApiError('SIGN_IN_EXPIRED', 401);
  // sign-ins started before the binding cookie existed (bind_hash empty) still finish the old way, for up to 10 minutes after the update
  if (st.bind_hash && !safeEqual(await sha256hex(getCookie(c, 'kg_bind') ?? ''), st.bind_hash)) throw new ApiError('SIGN_IN_EXPIRED', 401);
  return st;
}

/** Who KiriPay says signed in → KiriGo's own session. */
async function session(c: Context<AppEnv>, returnTo: string, who: { userId: string; firstName: string; mfa: boolean; adminRole: string | null; kycTier?: number }) {
  const drv = await c.env.DB.prepare('SELECT id FROM drivers WHERE kiripay_user_id=?').bind(who.userId).first<{ id: string }>();
  // admin sessions are short (4 hours) because they can't be revoked early; the driver app keeps 12 hours
  const ttl = returnTo === 'admin' ? 4 * 3600 : 12 * 3600;
  return signSession(c.env, { sub: who.userId, name: who.firstName, mfa: !!who.mfa, adm: returnTo === 'admin' ? who.adminRole : null, drv: drv?.id ?? null, kyc: Number(who.kycTier ?? 1) }, ttl);
}

const done = (c: Context<AppEnv>, state: string) => {
  deleteCookie(c, 'kg_state', { path: '/auth' });
  deleteCookie(c, 'kg_bind', { path: '/auth' });
  return c.env.DB.prepare('DELETE FROM auth_states WHERE state=?').bind(state).run();
};

auth.get('/start', async (c) => {
  const app = (c.req.query('app') ?? 'driver') as (typeof APPS)[number];
  if (!APPS.includes(app)) throw new ApiError('BAD_APP', 422);
  const { web } = await begin(c, app);
  return c.redirect(web, 302);
});

/**
 * The KiriGo Driver Android app: sign in with the KiriPay app already on the phone, instead of signing in to KiriPay a
 * second time inside KiriGo (the two apps can't share a sign-in). The page opens `kiripay` (the KiriPay app), the
 * member taps Allow there, and this page asks /auth/app-poll until KiriPay has the answer. `web` is the usual sign-in,
 * for phones without the KiriPay app.
 */
auth.post('/app-start', async (c) => {
  const { state, web } = await begin(c, 'driver');
  return c.json({ state, kiripay: `kiripay://kirigo-connect/${state}`, web });
});

auth.post('/app-poll', async (c) => {
  const b = await c.req.json().catch(() => ({})) as { state?: string };
  const state = String(b.state ?? '');
  const st = await own(c, state);
  if (!(await takeAttempt(c.env.DB, `app-poll:${state}`, 400, 10 * MIN))) throw new ApiError('SIGN_IN_EXPIRED', 401);
  const base = (c.env.KIRIPAY_URL ?? 'https://kiripay.online').replace(/\/$/, '');
  const res = await fetch(`${base}/api/internal/kirigo/app-claim`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-kirigo-key': c.env.KIRIPAY_ESCROW_KEY ?? '' },
    body: JSON.stringify({ state }), signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) { await done(c, state); throw new ApiError('SIGN_IN_FAILED', 401); }
  const who = await res.json() as { pending?: boolean; userId: string; firstName: string; mfa: boolean; adminRole: string | null; kycTier?: number };
  if (who.pending) return c.json({ pending: true });
  await done(c, state);
  return c.json({ token: await session(c, st.return_to, { ...who, adminRole: null }), app: st.return_to });
});

auth.get('/callback', async (c) => {
  const code = c.req.query('code') ?? '';
  const state = c.req.query('state') ?? '';
  const st = await own(c, state);
  await done(c, state);
  const base = (c.env.KIRIPAY_URL ?? 'https://kiripay.online').replace(/\/$/, '');
  const res = await fetch(`${base}/api/internal/kirigo/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-kirigo-key': c.env.KIRIPAY_ESCROW_KEY ?? '' },
    body: JSON.stringify({ code }), signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new ApiError('SIGN_IN_FAILED', 401);
  const who = await res.json() as { userId: string; firstName: string; mfa: boolean; adminRole: string | null; kycTier?: number };
  const token = await session(c, st.return_to, who);
  // the token goes in the fragment so it never reaches a server log
  return c.redirect(`/${st.return_to}/#token=${encodeURIComponent(token)}`, 302);
});

/** Development only (KIRIPAY_MODE=mock): sign in as anyone. */
auth.get('/dev', async (c) => {
  // fails closed: only a machine that says it is a development machine (APP_ENV=development, as in .dev.vars) can use this
  if (c.env.KIRIPAY_MODE !== 'mock' || c.env.APP_ENV !== 'development') throw new ApiError('NOT_FOUND', 404);
  const user = c.req.query('user') ?? 'u_dev';
  const drv = await c.env.DB.prepare('SELECT id FROM drivers WHERE kiripay_user_id=?').bind(user).first<{ id: string }>();
  const token = await signSession(c.env, { sub: user, name: c.req.query('name') ?? 'Dev', mfa: true, adm: c.req.query('admin') ? (c.req.query('admin') === 'cashier' ? 'cashier' : 'super_admin') : null, drv: drv?.id ?? null, kyc: Number(c.req.query('kyc') ?? 2) });
  return c.json({ token });
});
