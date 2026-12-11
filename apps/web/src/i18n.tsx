// KiriGo driver app languages: English (written into the screens), Simplified Chinese and Kiribati (src/lang/*.json).
//
// Which language shows:
//   1. a language chosen on this phone                   -> that one
//   2. otherwise the phone's or computer's own language  -> Chinese if it lists Chinese (any kind), Kiribati if it lists
//      Kiribati, else English
// Choosing a language in the app saves it on this device (the KiriGo driver app keeps it per phone).
//
// Screens write their text in English and pass it through tt() (plain text) or tn() (text with a link, bold word or other
// element inside). The English text is the key into the other languages' lists, so anything not translated yet simply
// stays in English. {name} in the text is filled from the values given: tt("Sent {amount} to {name}", { amount, name }).
import { Fragment, ReactNode, createElement, useEffect, useState } from "react";

export type Lang = "en" | "zh" | "gil";
export const LANGS: { code: Lang; name: string; short: string }[] = [
  { code: "en", name: "English", short: "EN" },
  { code: "zh", name: "中文（简体）", short: "中文" },
  { code: "gil", name: "Te taetae ni Kiribati", short: "KI" },
];
const KEY = "kg_lang";
const isLang = (v: unknown): v is Lang => v === "en" || v === "zh" || v === "gil";

let current: Lang = "en";
let dict: Record<string, string> = {};
const listeners = new Set<(l: Lang) => void>();

/** The first language in the device's list that the app has (Chinese of any kind, Kiribati or English); English if none. */
export function deviceLang(): Lang {
  const list = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const raw of list) {
    const l = (raw || "").toLowerCase();
    if (l.startsWith("zh")) return "zh";
    if (l === "gil" || l.startsWith("gil-")) return "gil";
    if (l.startsWith("en")) return "en";
  }
  return "en";
}
export const savedLang = (): Lang | null => { try { const v = localStorage.getItem(KEY); return isLang(v) ? v : null; } catch { return null; } };
const keep = (l: Lang) => { try { localStorage.setItem(KEY, l); } catch { /* private mode: still applies for this visit */ } };

const loaders: Record<Exclude<Lang, "en">, () => Promise<{ default: Record<string, string> }>> = {
  zh: () => import("./lang/zh.json"),
  gil: () => import("./lang/gil.json"),
};

// Approved changes from KiriPay Translate (translate.kiripay.online), fetched through our own server and kept on the device,
// so a translator's approved fix shows the next time the app opens, with no app update. The built-in list is the fallback.
const LIVE = (l: Lang) => `${KEY}_live_${l}`;
function cachedLive(l: Lang): Record<string, string> | null {
  try { const v = JSON.parse(localStorage.getItem(LIVE(l)) || "null"); return v && typeof v === "object" ? v : null; } catch { return null; }
}
async function fetchLive(l: Lang): Promise<Record<string, string> | null> {
  try {
    const r = await fetch(`/api/lang/${l}`, { credentials: "omit" });
    if (!r.ok) return null;
    const d = await r.json();
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(d ?? {})) if (typeof v === "string") clean[k] = v;
    try { localStorage.setItem(LIVE(l), JSON.stringify(clean)); } catch { /* storage full or private mode */ }
    return clean;
  } catch { return null; }
}
const within = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);

async function apply(l: Lang) {
  if (l === current && (l === "en" || Object.keys(dict).length)) return;
  let d: Record<string, string> = {};
  if (l !== "en") {
    try { d = (await loaders[l]()).default; }
    catch { d = {}; }   // the built-in list couldn't be loaded (e.g. offline before it was ever downloaded)
    let live = cachedLive(l);
    if (live) void fetchLive(l);                       // use the kept copy now, refresh it for next time
    else live = await within(fetchLive(l), 2500);      // first time in this language: wait briefly for it
    d = { ...d, ...(live ?? {}) };
    if (!Object.keys(d).length && l !== "gil") l = "en";
  }
  current = l; dict = d;
  document.documentElement.lang = l === "zh" ? "zh-Hans" : l;
  listeners.forEach((f) => f(l));
}

/** Before the first screen is drawn. */
export const initLang = () => apply(savedLang() ?? deviceLang());
export const lang = () => current;

/** The person picked a language: use it now, keep it on this device, and (if signed in) on their account. */
export async function chooseLang(l: Lang, save?: (l: Lang) => Promise<unknown>) {
  keep(l);
  await apply(l);
  if (save) await save(l).catch(() => {});
}
/** Signed in: the account's saved language wins over this device's (a shared till follows whoever is signed in). */
export async function applyAccountLang(l: unknown) {
  if (!isLang(l)) return;
  keep(l);
  await apply(l);
}

function fill(s: string, vars?: Record<string, unknown>) {
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k] ?? "") : m));
}
/** Translate plain text. */
export function tt(s: string, vars?: Record<string, unknown>): string {
  return fill((current !== "en" && dict[s]) || s, vars);
}
/** Marks English text to be translated where it's shown later through tt() (lists of labels kept outside a screen). */
export const tk = (s: string) => s;
/** Translate text with elements inside it: tn("Read the {link} first", { link: <Link to="/privacy">{tt("privacy policy")}</Link> }). */
export function tn(s: string, vars: Record<string, ReactNode>): ReactNode {
  const text = (current !== "en" && dict[s]) || s;
  const out: ReactNode[] = [];
  let last = 0, i = 0;
  text.replace(/\{(\w+)\}/g, (m, k: string, at: number) => {
    if (at > last) out.push(text.slice(last, at));
    out.push(k in vars ? createElement(Fragment, { key: i++ }, vars[k]) : m);
    last = at + m.length;
    return m;
  });
  if (last < text.length) out.push(text.slice(last));
  return out.every((p) => typeof p === "string") ? out.join("") : out;
}

/**
 * Draws the app again in the new language. The screens are rebuilt (they read the text once while drawing), so it is used
 * around the app below the sign-in state: the person stays signed in and on the same page.
 */
export function LangRoot({ children }: { children: ReactNode }) {
  const [l, setL] = useState(current);
  useEffect(() => { listeners.add(setL); return () => { listeners.delete(setL); }; }, []);
  return <Fragment key={l}>{children}</Fragment>;
}

const GLOBE = "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18";

/** Language picker. compact = a small globe button with a menu (top bars, sign-in pages); otherwise a row of choices (settings). */
export function LangPicker({ compact = false, save }: { compact?: boolean; save?: (l: Lang) => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  const pick = (l: Lang) => { setOpen(false); void chooseLang(l, save); };
  if (!compact) {
    return (
      <div className="seg lang-seg" role="group" aria-label="Language / 语言 / Taetae">
        {LANGS.map((o) => <button key={o.code} type="button" lang={o.code === "zh" ? "zh-Hans" : o.code} className={current === o.code ? "on" : ""} aria-pressed={current === o.code} onClick={() => pick(o.code)}>{o.name}</button>)}
      </div>
    );
  }
  const now = LANGS.find((o) => o.code === current)!;
  return (
    <span className="lang-pick">
      <button type="button" className="lang-btn" aria-haspopup="menu" aria-expanded={open} aria-label="Language / 语言 / Taetae" title={now.name} onClick={() => setOpen(!open)}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={GLOBE} /></svg>
        <span className="lang-short">{now.short}</span>
      </button>
      {open && <>
        <button type="button" className="lang-bg" aria-label="Close" tabIndex={-1} onClick={() => setOpen(false)} />
        <span className="lang-menu" role="menu">
          {LANGS.map((o) => <button key={o.code} type="button" role="menuitemradio" aria-checked={current === o.code} lang={o.code === "zh" ? "zh-Hans" : o.code} className={current === o.code ? "on" : ""} onClick={() => pick(o.code)}>{o.name}</button>)}
        </span>
      </>}
    </span>
  );
}
