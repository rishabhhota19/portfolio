import "server-only";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import site from "@/content/site.json";
import { deviceType as deviceOf } from "@/lib/traffic";

// Two random strings every deployment needs (Vercel's env): CHAT_TOKEN_SECRET signs the chat tokens and the booking
// links, IP_HASH_SALT salts the hashed network addresses. In production a missing one stops every route that needs it
// with an error, loudly: a value made up per server instance would make tokens fail at random between instances, and
// hashes that can't be compared from one instance or day to the next. next.config.ts stops a production build that
// lacks either, so the live site never gets that far. Local development and previews get a random one.
const localSecret = randomBytes(32).toString("hex");

function secret(name: "CHAT_TOKEN_SECRET" | "IP_HASH_SALT") {
  const value = process.env[name];
  if (value) return value;
  if (process.env.VERCEL_ENV === "production") throw new Error(`[request] ${name} is not set in production: set it in Vercel's env`);
  return localSecret;
}

const sign = (text: string, key = secret("CHAT_TOKEN_SECRET")) => createHmac("sha256", key).update(text).digest("base64url");

/** Constant time: a token is compared without telling how much of it was right. */
function same(expected: string, given: string | null | undefined) {
  if (!given) return false;
  const [a, b] = [Buffer.from(expected), Buffer.from(given)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** This deployment's own address, from configuration, never from the request's Host header: in production the site's
 * address (content/site.json), on a preview its own deployment URL, locally localhost. */
export function ownOrigin() {
  if (process.env.VERCEL_ENV === "production") return site.url;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return `http://localhost:${process.env.PORT ?? 3000}`;
}

export function clientIp(req: Request) {
  const forwarded = req.headers.get("x-forwarded-for");
  return forwarded?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "unknown";
}

/** Salted, truncated hash so raw IPs are never stored. */
export function ipHash(req: Request) {
  return createHash("sha256").update(`${secret("IP_HASH_SALT")}:${clientIp(req)}`).digest("hex").slice(0, 16);
}

/**
 * The token /api/chat (which sits behind bot protection) issues for one conversation of one visit. The chat sends it
 * back with each later message, so the ids the limits count are ones the server handed out; /api/chat/end, /api/lead
 * and /api/book require it before spending a model call on a summary.
 */
export function issueChatToken(sessionId: string, conversationId: string) {
  return sign(`chat:${sessionId}:${conversationId}`);
}

export function verifyChatToken(sessionId: string, conversationId: string, token: string | null | undefined) {
  return same(issueChatToken(sessionId, conversationId), token);
}

/** The token a visit gets once from /api/visit/start (behind bot protection): its beacon and heartbeats carry it, so
 * analytics rows come only from pages a browser opened. Keyed with ANALYTICS_SECRET when the analytics Worker is on,
 * because the Worker checks the heartbeats it receives with the same secret (its EVENTS_SECRET). */
export function visitToken(sessionId: string) {
  return sign(`visit:${sessionId}`, process.env.ANALYTICS_SECRET || secret("CHAT_TOKEN_SECRET"));
}

export function verifyVisitToken(sessionId: string, token: string | null | undefined) {
  return same(visitToken(sessionId), token);
}

/** The approve / decline links in Rishabh's email for a call request: only someone holding the link can decide. */
export function decisionToken(eventId: string, action: "approve" | "decline") {
  return sign(`booking:${action}:${eventId}`);
}

export function verifyDecision(eventId: string, action: "approve" | "decline", token: string | null | undefined) {
  return same(decisionToken(eventId, action), token);
}

/** Location (from Vercel's edge, city-level: never the latitude and longitude it also offers) and device (from the
 * user agent) — nothing the visitor typed. */
export function requestMeta(req: Request) {
  const ua = req.headers.get("user-agent") ?? "";
  const header = (name: string) => decodeURIComponent(req.headers.get(`x-vercel-ip-${name}`) ?? "");
  const deviceType = deviceOf(ua);
  const browser =
    /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Other";
  const os =
    /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad|iOS/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "Other";
  return {
    country: header("country"),
    region: header("country-region"),
    city: header("city"),
    timezone: header("timezone"),
    deviceType,
    os,
    browser,
    device: `${deviceType} · ${browser}`,
  };
}

export const isUuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
