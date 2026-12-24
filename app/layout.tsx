import type { Metadata, Viewport } from "next";
import { Comic_Neue } from "next/font/google";
import "./globals.css";
import { Header } from "@/components/site/Header";
import { Footer } from "@/components/site/Footer";
import { ChatLauncher } from "@/components/chat/ChatLauncher";
import { BookingDialog } from "@/components/booking/BookingDialog";
import { VisitTracker } from "@/components/site/VisitTracker";
import { SiteChrome } from "@/components/site/SiteChrome";
import { Analytics } from "@/components/site/Analytics";
import { PersonJsonLd } from "@/components/site/PersonJsonLd";
import { site } from "@/lib/content";

// The whole site is set in Comic Sans (Rishabh's call, 15 Nov 2026). Windows and macOS have it installed, so there
// it costs no download at all; Comic Neue, the free look-alike, is the web font for phones and Linux, which don't.
// It is not preloaded: a device that has Comic Sans never fetches it. The font stack is in app/globals.css.
const comic = Comic_Neue({
  weight: ["400", "700"],
  style: ["normal", "italic"],
  subsets: ["latin"],
  variable: "--font-comic",
  preload: false,
});

// The home page's tags (app/page.tsx sets none). Every other page sets its own title, text, address and share card
// with lib/seo.ts, which replaces these.
export const metadata: Metadata = {
  metadataBase: new URL(site.url),
  title: {
    default: `${site.name} — ${site.role}`,
    template: `%s — ${site.name}`,
  },
  description: "I am Rishabh Hota, an AI engineer and researcher in Bengaluru. I build multi-agent systems, RAG and medical-imaging AI that teams use in production.",
  alternates: { canonical: "/" },
  openGraph: {
    title: `${site.name} — ${site.role}`,
    description: site.tagline,
    url: "/",
    siteName: site.name,
    type: "website",
  },
  twitter: { card: "summary_large_image" }, // its title, text and image come from openGraph, page by page
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f6f2ea" },
    { media: "(prefers-color-scheme: dark)", color: "#0c0c0e" },
  ],
};

// Sets data-theme before first paint so there's no light/dark flash.
const themeScript = `(function(){try{var t=localStorage.getItem('theme');if(t!=='light'&&t!=='dark'){t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}if(location.pathname.indexOf('/agent-embed')===0){t='descent'}document.documentElement.dataset.theme=t}catch(e){}})()`;

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={comic.variable}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>
        <PersonJsonLd />
        <a
          href="#main"
          className="sr-only z-50 bg-accent px-3 py-2 text-accent-ink focus:not-sr-only focus:fixed focus:left-4 focus:top-4"
        >
          Skip to content
        </a>
        {/* The site's own column. Its width, not the window's, decides every page's layout (app/globals.css), so the
            pages still fit when the agent takes the left 40% of the screen. The agent itself sits outside it. */}
        <div className="site-shell flex min-h-dvh flex-col">
          <SiteChrome>
            <Header />
          </SiteChrome>
          <main id="main" className="relative z-10 flex-1">
            {children}
          </main>
          <SiteChrome>
            <Footer />
          </SiteChrome>
        </div>
        <SiteChrome>
          <ChatLauncher />
          <BookingDialog />
          <VisitTracker />
        </SiteChrome>
        <Analytics />
      </body>
    </html>
  );
}
