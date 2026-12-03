import { cookies } from "next/headers";
import { COOKIE, cookieOptions, endAllSessions, validSession } from "@/lib/server/admin";
import { json } from "@/lib/server/validate";

/** Signs out every browser, this one included. Only a signed-in request can: otherwise anyone could sign him out. */
export async function POST() {
  const jar = await cookies();
  if (await validSession(jar.get(COOKIE)?.value)) await endAllSessions();
  jar.set(COOKIE, "", { ...cookieOptions, maxAge: 0 });
  return json({ ok: true });
}
