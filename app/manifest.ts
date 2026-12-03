import type { MetadataRoute } from "next";
import { site } from "@/lib/content";

// /manifest.webmanifest: what a phone shows when the site is saved to the home screen.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: `${site.name} — ${site.role}`,
    short_name: site.name,
    description: site.tagline,
    start_url: "/",
    display: "browser",
    background_color: "#f6f2ea", // the light theme's paper (app/globals.css)
    theme_color: "#f6f2ea",
    icons: [
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
      { src: "/apple-icon", sizes: "180x180", type: "image/png" },
    ],
  };
}
