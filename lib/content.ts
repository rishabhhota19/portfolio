import content from "./generated/content.json";

export type Site = typeof content.site;
export type Project = (typeof content.projects)[number];
export type Publication = (typeof content.publications)[number];
export type Role = (typeof content.experience)[number];
export type Post = (typeof content.blog)[number];
export type Service = (typeof content.services)[number];

export const site: Site = content.site;
export const builtAt: string = content.builtAt; // when the content bundle was built (scripts/build-content.ts)
export const projects: Project[] = content.projects;
export const publications: Publication[] = content.publications;
export const experience: Role[] = content.experience;
export const posts: Post[] = content.blog;
export const services: Service[] = content.services;
export const profile = content.profile;

// The paper counts come from content/publications, so no page can drift from the list.
const count = (status: string) => publications.filter((p) => p.status === status).length;
const inWords = (n: number) => ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"][n] ?? String(n);
export const papersPublished = count("Published");
const papersPresented = count("Presented");
/** "Three papers published, one presented and six more on the way" */
export const papersLine = `${inWords(papersPublished)} papers published, ${inWords(papersPresented).toLowerCase()} presented and ${inWords(
  publications.length - papersPublished - papersPresented,
).toLowerCase()} more on the way`;

export const featuredProjects = projects.filter((p) => p.featured);

/** Every page on the site (the admin dashboard counts any other path as "other"). "/3d" is Into the Agent, the 3D
 * descent, served from its own repo by the rewrites in next.config.ts. */
export const sitePaths = new Set([
  "/", "/3d", "/projects", "/publications", "/experience", "/services", "/blog", "/resume", "/privacy",
  ...projects.map((p) => `/projects/${p.slug}`),
  ...posts.map((p) => `/blog/${p.slug}`),
]);

/** "Simplilearn · Jun – Aug 2025", or just "Personal" when the résumé gives no date. */
export function projectMeta(p: Project) {
  return [p.org, p.period].filter(Boolean).join(" · ");
}

export function getProject(slug: string) {
  return projects.find((p) => p.slug === slug);
}

export function getPost(slug: string) {
  return posts.find((p) => p.slug === slug);
}
