import * as Sentry from "@sentry/nextjs";

// Server errors (API routes, rendering). Off until NEXT_PUBLIC_SENTRY_DSN is set.
// See dataCollection below: chat text never reaches Sentry.
const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

Sentry.init({
  dsn,
  enabled: Boolean(dsn),
  environment: process.env.VERCEL_ENV ?? "development",
  tracesSampleRate: 0.1,
  // The network lookup (lib/server/visitor.ts) has the visitor's IP address in its URL: leave no trace of that call.
  integrations: [Sentry.nativeNodeFetchIntegration({ ignoreOutgoingRequests: (url) => url.startsWith("https://ipinfo.io/") })],
  // Privacy: never send user info, cookies, headers (Vercel puts the visitor's latitude, longitude and address in them),
  // request/response bodies (chat text) or AI inputs/outputs.
  dataCollection: { userInfo: false, cookies: false, httpHeaders: { request: false, response: false }, httpBodies: [], genAI: { inputs: false, outputs: false } },
});
