import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { store } from "@/lib/server/store";

// The private /admin dashboard: one owner, one password (ADMIN_PASSWORD, in Vercel's env), and a signed,
// HttpOnly session cookie. ADMIN_SESSION_SECRET signs the cookie; changing it signs every browser out. The login
// route adds BotID and rate limits on top.
//
// A session lasts half a day, and logging out ends every session, not only this browser's: each cookie is signed with
// the current "epoch", a counter in Redis that logout moves on, so a copied cookie stops working once he logs out.

export const COOKIE = "__Host-admin"; // __Host-: HTTPS only, this exact site, path "/"
const SESSION = 12 * 3600; // a working day; a browser left signed in signs itself out by the next morning
const EPOCH = "admin:epoch";

const secret = () => process.env.ADMIN_SESSION_SECRET ?? "";
const mac = (payload: string) => createHmac("sha256", secret()).update(payload).digest("base64url");
const digest = (s: string) => createHash("sha256").update(s).digest();
const sameText = (a: string, b: string) => timingSafeEqual(digest(a), digest(b)); // constant time, any lengths
const epoch = async () => (await store.get(EPOCH)) ?? "0";

export const adminConfigured = () => Boolean(process.env.ADMIN_PASSWORD) && secret().length >= 32;

export const passwordMatches = (password: string) => adminConfigured() && sameText(password, process.env.ADMIN_PASSWORD ?? "");

/** "<expiry>.<epoch>.<signature>" — the browser can read when it expires but can't forge or extend it. */
export async function newSession() {
  const signed = `${Math.floor(Date.now() / 1000) + SESSION}.${await epoch()}`;
  return { value: `${signed}.${mac(signed)}`, maxAge: SESSION };
}

export async function validSession(value: string | undefined) {
  if (!value || !adminConfigured()) return false;
  const [expires, at, signature = ""] = value.split(".");
  return Number(expires) > Date.now() / 1000 && sameText(signature, mac(`${expires}.${at}`)) && at === (await epoch());
}

/** Logout: every session signed so far stops working. (The counter outlives any session by far.) */
export async function endAllSessions() {
  await store.incr(EPOCH, 365 * 86_400);
}

export const cookieOptions = { httpOnly: true, secure: true, sameSite: "strict", path: "/" } as const;
