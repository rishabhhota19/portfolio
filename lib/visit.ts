// One visit = one browser tab on the site: it survives page changes and reloads (sessionStorage),
// and ends when the tab closes. The browser reports only what it can see — pages, clicks, screen,
// language — and the server adds the city-level location and network. Never anything the visitor typed.
import type { VisitRequest } from "@/lib/chat-types";

type Saved = Omit<VisitRequest, "activeSeconds" | "token"> & { activeMs: number; token?: string };

const KEY = "visit";
const MAX = 60; // pages / actions kept per visit

let visit: Saved | null = null;
let visibleSince: number | null = null; // null while the tab is hidden
let lastSent = "";

function save() {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(visit));
  } catch {} // private mode: the visit still works for this page
}

function referrerHost() {
  try {
    const host = new URL(document.referrer).hostname;
    return host === location.hostname ? "" : host; // only the site, never the full URL (it can hold search terms)
  } catch {
    return "";
  }
}

function utmTags() {
  const q = new URLSearchParams(location.search);
  return ["utm_source", "utm_medium", "utm_campaign"].map((k) => q.get(k)).filter(Boolean).join(" / ").slice(0, 200);
}

/** The visit as it is stored now. The 3D page and the Dumbledore frame inside it keep the same one (same tab, same
 * storage), so every read starts from storage and every change is saved at once: from a copy held here, each side would
 * write over what the other had added. Without storage (private mode) the copy in memory is the visit. */
export function currentVisit(): Saved {
  try {
    visit = (JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Saved | null) ?? visit;
  } catch {} // unreadable: go on with the copy in memory
  if (!visit) {
    visit = {
      sessionId: crypto.randomUUID(),
      startedAt: new Date().toISOString(),
      pages: [],
      actions: [],
      referrer: referrerHost(),
      utm: utmTags(),
      screen: `${screen.width}×${screen.height}`,
      language: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      activeMs: 0,
    };
    visibleSince ??= document.visibilityState === "visible" ? Date.now() : null;
    save();
  }
  return visit;
}

export const sessionId = () => currentVisit().sessionId;

let asking: Promise<string | undefined> | null = null;

/** The visit's analytics token: asked for once per tab from /api/visit/start (behind BotID) and kept with the visit.
 * The heartbeats and the visit report carry it; without one they aren't sent, since the server would write nothing. */
export function visitToken(): Promise<string | undefined> {
  const v = currentVisit();
  if (v.token) return Promise.resolve(v.token);
  asking ??= fetch("/api/visit/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: v.sessionId }) })
    .then((r): Promise<{ token?: string }> | { token?: string } => (r.ok ? r.json() : {}))
    .then(({ token }) => {
      if (token) {
        currentVisit().token = token; // the visit as it is now: more may have been added while the answer was on its way
        save();
      }
      return token;
    })
    .catch(() => undefined)
    .finally(() => {
      asking = null;
    });
  return asking;
}

export function addPage(path: string) {
  const v = currentVisit();
  if (v.pages[v.pages.length - 1] !== path && v.pages.length < MAX) {
    v.pages.push(path);
    save();
  }
}

export function addAction(name: string) {
  const v = currentVisit();
  if (v.actions.length < MAX) {
    v.actions.push(name);
    save();
  }
}

/** Counts time only while the tab is visible, so a tab left open in the background isn't "time on site". */
export function setVisible(visible: boolean) {
  const v = currentVisit();
  if (!visible && visibleSince !== null) {
    v.activeMs += Date.now() - visibleSince;
    visibleSince = null;
    save();
  } else if (visible && visibleSince === null) {
    visibleSince = Date.now();
  }
}

let pinged = false;
const ANALYTICS = (process.env.NEXT_PUBLIC_ANALYTICS_URL ?? "").replace(/\/+$/, ""); // cloudflare/analytics/

/** Presence for the admin dashboard ("on the site now"): on each page change and every 30 s, only while visible. */
export async function ping() {
  const v = currentVisit();
  const page = v.pages[v.pages.length - 1];
  if (!page || document.visibilityState !== "visible") return;
  const token = await visitToken();
  if (!token) return;
  const body = JSON.stringify({ sessionId: v.sessionId, token, page, first: !pinged, referrer: v.referrer, utm: v.utm });
  pinged = true;
  const viaSite = () => {
    fetch("/api/visit/live", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
  };
  if (!ANALYTICS) return viaSite();
  // Straight to the analytics Worker, as text/plain so the browser sends no CORS preflight. If it can't be reached
  // (an extension blocking workers.dev, say), the site's own route passes the ping on.
  fetch(`${ANALYTICS}/live`, { method: "POST", body, keepalive: true }).catch(viaSite);
}

const WARM_KEY = "agentWarmAt";
const WARM_EVERY = 3 * 60_000; // the warm reply stays in the CDN for 3 minutes: sooner would only reach the cache
const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview/i; // the same list as /api/visit
let warmedAt = 0; // fallback when localStorage is blocked

/** Wakes the agent before the visitor asks, so the first answer doesn't wait for Python to load its models. At most
 * once per browser every 3 minutes; inside that window the CDN answers for every visitor, so a warm agent isn't woken. */
export function warmAgent() {
  if (document.visibilityState !== "visible" || BOT_UA.test(navigator.userAgent)) return;
  if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
  let last = warmedAt;
  try {
    last = Math.max(last, Number(localStorage.getItem(WARM_KEY)) || 0);
  } catch {}
  if (Date.now() - last < WARM_EVERY) return;
  warmedAt = Date.now();
  try {
    localStorage.setItem(WARM_KEY, String(warmedAt));
  } catch {}
  fetch("/api/agent/warm", { priority: "low" }).catch(() => {});
}

/** Reports the visit (called when the tab is hidden or closed). Skipped if nothing much changed, or if the tab has no
 * token yet (it closed within a moment of opening): the page may be closing, so there is no time to ask for one. */
export function sendVisit() {
  const { activeMs, token, ...rest } = currentVisit();
  const activeSeconds = Math.round(activeMs / 1000);
  const changed = `${rest.pages.length}:${rest.actions.length}:${Math.floor(activeSeconds / 30)}`;
  if (changed === lastSent || rest.pages.length === 0 || !token) return;
  lastSent = changed;
  const body = JSON.stringify({ ...rest, token, activeSeconds } satisfies VisitRequest);
  // sendBeacon is built for this: the browser delivers it even while the page is closing.
  const sent = navigator.sendBeacon?.("/api/visit", new Blob([body], { type: "application/json" }));
  if (!sent) {
    fetch("/api/visit", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
  }
}
