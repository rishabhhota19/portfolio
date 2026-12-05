import type { NextConfig } from "next";
import { withBotId } from "botid/next/config";
import { withSentryConfig } from "@sentry/nextjs/config";

// A production deploy without the two secrets every request needs (lib/server/request.ts) fails here, at build, so Vercel
// keeps the deployment that is live instead of serving one whose chat, booking and analytics routes would all error.
if (process.env.VERCEL_ENV === "production") {
  const missing = ["CHAT_TOKEN_SECRET", "IP_HASH_SALT"].filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`${missing.join(" and ")} not set for Production in Vercel's env: build stopped`);
}

// Security headers on every page. The CSP lists exactly what the site loads: its own code, Cloudflare + Umami
// analytics, Sentry and the dashboard's analytics Worker. Framing, plugins, <base> hijacking, foreign form targets and
// every other network origin are blocked.
//
// One trade-off, kept on purpose: scripts may be inline ('unsafe-inline') and use eval ('unsafe-eval').
//   - Why inline: the pages are prerendered once at build (Cache Components), and Next's inline bootstrap scripts are
//     part of that static HTML. A nonce would have to be new on every request, so every page would be rendered per
//     request instead of served from the CDN: slower pages and far more function time on a free plan.
//   - Why eval: Vercel BotID's challenge script, which guards the chat, the lead form, booking and the admin login.
//   - What keeps it safe: no visitor or model text is ever put into the page as HTML. Chat answers are drawn as React
//     nodes with only this site's own links allowed (components/chat/Markdown.tsx); the markdown that is rendered as
//     HTML comes from content/ in this repo; the only inline scripts are Next's and the theme script in app/layout.tsx.
//     Scripts can come only from this site, Cloudflare Insights and Umami, and connections only to the origins below.
//   - Revisit when BotID no longer needs eval, or when nonces work with prerendered pages.
const origin = (url?: string) => (url ? ` ${new URL(url).origin}` : "");
const analytics = origin(process.env.NEXT_PUBLIC_ANALYTICS_URL); // the dashboard's heartbeats (cloudflare/analytics/)
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://static.cloudflareinsights.com https://cloud.umami.is",
  `connect-src 'self' https://*.ingest.us.sentry.io https://cloudflareinsights.com https://*.umami.is https://*.umami.dev${analytics}`,
  "img-src 'self' data: blob:",
  "media-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
];

// /3d is "Into the Agent", the 3D descent: its own repo (github.com/rishabhhota19/into-the-agent) and its own Vercel
// project, served at this site's address by the rewrites below (Vercel proxies them at the edge, so no function
// runs). Its files are relative to the page, so /assets and /models are proxied too. The 3D page loads less than the
// site does (no inline scripts, Google Fonts, three.js reading textures from blob: URLs, the same analytics), so its
// paths get its own CSP: the same policy as into-the-agent/vercel.json, kept in step by hand.
const INTO_THE_AGENT = process.env.INTO_THE_AGENT_URL ?? "https://into-the-agent.vercel.app";
const landingCsp = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com https://cloud.umami.is",
  `connect-src 'self' blob: https://cloudflareinsights.com https://*.umami.is https://*.umami.dev${analytics}`,
  "img-src 'self' data: blob:",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "worker-src 'none'",
  "frame-src 'self'", // Dumbledore's small window: /agent-embed in an iframe
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ");
const landingPaths = { "/3d": "/", "/assets/:path*": "/assets/:path*", "/models/:path*": "/models/:path*" }; // here → there
const landingHeaders = securityHeaders.map((h) => (h.key === "Content-Security-Policy" ? { ...h, value: landingCsp } : h));

// /resume previews the PDF in an <object>: that one page may embed this site's files, and only this site may embed the PDF.
// /agent-embed is the chat for the 3D page's small window: only this site may frame it.
const resumeRules = [
  {
    source: "/agent-embed",
    headers: [
      { key: "Content-Security-Policy", value: csp.replace("frame-ancestors 'none'", "frame-ancestors 'self'") },
      { key: "X-Frame-Options", value: "SAMEORIGIN" },
    ],
  },
  { source: "/resume", headers: [{ key: "Content-Security-Policy", value: csp.replace("object-src 'none'", "object-src 'self'") }] },
  // The docs pages (public/docs, "View detailed docs") open inside the 3D page's own reader, so it never sends the
  // visitor to the 2D site: only this site may frame them (the 3D page is served here, at /3d). A local 3D dev server
  // (5177, its preview 4177) may frame them in development.
  {
    source: "/docs/:path*",
    headers: [
      {
        key: "Content-Security-Policy",
        value: csp.replace(
          "frame-ancestors 'none'",
          process.env.NODE_ENV === "production" ? "frame-ancestors 'self'" : "frame-ancestors 'self' http://localhost:5177 http://localhost:4177",
        ),
      },
      { key: "X-Frame-Options", value: "SAMEORIGIN" }, // ignored where frame-ancestors is understood
    ],
  },
  {
    source: "/resume.pdf",
    headers: [
      { key: "Content-Security-Policy", value: csp.replace("frame-ancestors 'none'", "frame-ancestors 'self'") },
      { key: "X-Frame-Options", value: "SAMEORIGIN" },
    ],
  },
];

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  experimental: { agentUpgrade: "security" },
  poweredByHeader: false,
  async headers() {
    // Later rules win for the same header, so the 3D paths and the résumé end up with their own values.
    return [{ source: "/:path*", headers: securityHeaders }, ...Object.keys(landingPaths).map((source) => ({ source, headers: landingHeaders })), ...resumeRules];
  },
  async redirects() {
    return [
      // Old project addresses keep working: the Collaterals Agent page became Steve, the Product Launch System.
      { source: "/projects/collaterals-agent", destination: "/projects/product-launch-system", permanent: true },
      // Projects that left the site (his CV, 4 Dec 2026, is the source of truth).
      { source: "/projects/edtech-platform", destination: "/projects", permanent: false },
      // The addresses iOS and crawlers try for a home-screen icon: the icon is /apple-icon (app/apple-icon.tsx).
      { source: "/apple-touch-icon.png", destination: "/apple-icon", permanent: true },
      { source: "/apple-touch-icon-precomposed.png", destination: "/apple-icon", permanent: true },
    ];
  },
  async rewrites() {
    return {
      // Before the file system: none of these paths is a page or file of this app.
      beforeFiles: Object.entries(landingPaths).map(([source, there]) => ({ source, destination: `${INTO_THE_AGENT}${there}` })),
      // On Vercel, /api/agent/* is served by the Python function in api/index.py.
      // (Locally the gateway calls the Python server directly via AGENT_URL.)
      afterFiles: process.env.VERCEL ? [{ source: "/api/agent/:path*", destination: "/api/" }] : [],
      fallback: [],
    };
  },
  turbopack: {
    root: __dirname, // a stray package-lock.json in the home folder otherwise confuses root detection
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

// Sentry uploads source maps (readable stack traces) only when SENTRY_AUTH_TOKEN/ORG/PROJECT are set.
export default withSentryConfig(withBotId(nextConfig), {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: !process.env.CI,
  telemetry: false,
});
