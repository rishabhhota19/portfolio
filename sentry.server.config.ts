import * as Sentry from "@sentry/nextjs";

// Server errors (API routes, rendering). Off until NEXT_PUBLIC_SENTRY_DSN is set, and always off under `next dev`: until
// 28 Dec 2026 a page half-way through an edit was reported as a new issue, and the dev server's compile times (seconds for
// a first "GET /") as the site's p95. The Python agent leaves local runs out too (api/index.py).
// See dataCollection below: chat text never reaches Sentry.
const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

Sentry.init({
  dsn,
  enabled: Boolean(dsn) && process.env.NODE_ENV === "production",
  environment: process.env.VERCEL_ENV ?? "development",
  tracesSampleRate: 0.1,
  // The network lookup (lib/server/visitor.ts) has the visitor's IP address in its URL: leave no trace of that call.
  integrations: [Sentry.nativeNodeFetchIntegration({ ignoreOutgoingRequests: (url) => url.startsWith("https://ipinfo.io/") })],
  // Privacy: never send user info, cookies, headers (Vercel puts the visitor's latitude, longitude and address in them),
  // request/response bodies (chat text) or AI inputs/outputs.
  dataCollection: { userInfo: false, cookies: false, httpHeaders: { request: false, response: false }, httpBodies: [], genAI: { inputs: false, outputs: false } },
});
