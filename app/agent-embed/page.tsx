import type { Metadata } from "next";
import { EmbeddedAgent } from "@/components/chat/EmbeddedAgent";
import { privateMetadata } from "@/lib/seo";

// The chat on its own, for the 3D page's small window (an iframe at /3d; next.config.ts lets only this site frame
// it). Not a page people land on: no header, footer, tracker or analytics (components/site/SiteChrome.tsx,
// components/site/Analytics.tsx), not indexed.
export const metadata: Metadata = privateMetadata("Dumbledore");

export default function AgentEmbedPage() {
  return <EmbeddedAgent />;
}
