import type { Metadata } from "next";
import site from "@/content/site.json";

// What search engines and share cards (LinkedIn, Slack, WhatsApp…) show for a page: its own title, text and address.
// Next merges metadata shallowly, so a page that sets openGraph replaces the layout's whole openGraph, its image
// included: the share image (app/opengraph-image.tsx) is named again here. The home page's own tags are in
// app/layout.tsx.
const image = { url: "/opengraph-image", width: 1200, height: 630, alt: `${site.name} — ${site.role}` };

export function pageMetadata({ title, description, path, type = "website" }: { title: string; description: string; path: string; type?: "website" | "article" }): Metadata {
  return {
    title,
    description,
    alternates: { canonical: path }, // made absolute with the layout's metadataBase (site.url)
    openGraph: { title: `${title} — ${site.name}`, description, url: path, siteName: site.name, type, images: [image] },
  };
}

/** A page that isn't for search engines (the dashboard, the booking decision page, the 3D page's chat). */
export function privateMetadata(title: string): Metadata {
  return { title, robots: { index: false, follow: false }, alternates: { canonical: null } };
}
