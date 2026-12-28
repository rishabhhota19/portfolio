import { browserTracingIntegration, captureException, captureRouterTransitionStart, init } from "@sentry/nextjs";

// The browser's Sentry, in a chunk of its own: instrumentation-client.ts says when it loads. Importing this module is
// what starts it, and the import happens once however many places ask.
// Sentry: browser errors (off until NEXT_PUBLIC_SENTRY_DSN is set, and under `next dev`: sentry.server.config.ts says
// why). No session replay, no personal data.
const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
init({
  dsn,
  enabled: Boolean(dsn) && process.env.NODE_ENV === "production",
  environment: process.env.NEXT_PUBLIC_VERCEL_ENV ?? "development",
  tracesSampleRate: 0.1,
  // No page-load timing: Sentry loads at the first scroll or tap (instrumentation-client.ts) and would time the load from
  // the navigation to that moment. Measured 28 Dec 2026: the same quick page read 3.1 s when scrolled after 2 s and
  // 10.1 s after 9 s, so the weekly report's p95 for "/" said how long people read first. Moves between pages are still
  // timed.
  integrations: [browserTracingIntegration({ instrumentPageLoad: false })],
  // Privacy: never send user info, cookies, request/response bodies (chat text) or AI inputs/outputs.
  dataCollection: { userInfo: false, cookies: false, httpBodies: [], genAI: { inputs: false, outputs: false } },
});

export { captureException, captureRouterTransitionStart };
