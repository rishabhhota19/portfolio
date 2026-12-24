import type { MetadataRoute } from "next";
import { builtAt, posts, projects, site } from "@/lib/content";

// Every public page with the date it last changed. A post carries its own (its `updated:` or `date:`); every other
// page is built from content/ and changes only when the site is rebuilt, so the build's date is when it last could.
export default function sitemap(): MetadataRoute.Sitemap {
  return [
    ...site.sections.map((s) => ({ url: `${site.url}${s.path === "/" ? "" : s.path}`, lastModified: builtAt })), // content/site.json
    ...projects.map((p) => ({ url: `${site.url}/projects/${p.slug}`, lastModified: builtAt })),
    ...projects.flatMap((p) => (p.docs ? [{ url: `${site.url}${p.docs}`, lastModified: builtAt }] : [])), // its detailed docs page
    ...posts.map((p) => ({ url: `${site.url}/blog/${p.slug}`, lastModified: p.modified || builtAt })),
  ];
}
