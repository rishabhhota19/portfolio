// Compiles content/**/*.md into two bundles:
//   lib/generated/content.json   — rendered HTML + metadata for the static pages
//   agent/data/knowledge.json    — plain text for the Python agent (core profile + RAG documents)
// Runs automatically before `next dev` and `next build`.
import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { marked } from "marked";

// A link to another site (a certificate, a paper) opens in a new tab.
marked.use({ hooks: { postprocess: (html) => html.replace(/<a href="http/g, '<a target="_blank" rel="noopener" href="http') } });

const root = process.cwd();
const contentDir = path.join(root, "content");
const outDir = path.join(root, "lib", "generated");
const agentDataDir = path.join(root, "agent", "data");

type Front = Record<string, unknown>;
type Entry = { slug: string; data: Front; html: string; text: string };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function stripComments(md: string) {
  return md.replace(/<!--[\s\S]*?-->/g, "").trim();
}

function toPlainText(md: string) {
  return md
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/[*_`]/g, "")
    .replace(/^#+\s*/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A front-matter date as an ISO string ("" when there is none or it can't be read). */
function formatIso(value: unknown) {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

function formatDate(value: unknown, withDay = false) {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return String(value);
  const month = MONTHS[d.getUTCMonth()];
  return withDay ? `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}` : `${month} ${d.getUTCFullYear()}`;
}

// Windows checkouts can have CRLF line endings; normalise so the agent's data is identical everywhere (CI included).
function readText(file: string) {
  return fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
}

function readDir(dir: string): Entry[] {
  const full = path.join(contentDir, dir);
  if (!fs.existsSync(full)) return [];
  return fs
    .readdirSync(full)
    .filter((f) => f.endsWith(".md"))
    .map((file) => {
      const raw = readText(path.join(full, file));
      const { data, content } = matter(raw);
      const body = stripComments(content);
      return {
        slug: file.replace(/\.md$/, ""),
        data,
        html: marked.parse(body, { async: false }) as string,
        text: toPlainText(body),
      };
    })
    .sort((a, b) => Number(a.data.order ?? 99) - Number(b.data.order ?? 99));
}

function readOne(file: string): Entry {
  const raw = readText(path.join(contentDir, file));
  const { data, content } = matter(raw);
  const body = stripComments(content);
  return {
    slug: path.basename(file, ".md"),
    data,
    html: marked.parse(body, { async: false }) as string,
    text: toPlainText(body),
  };
}

// Page bundles don't need the agent-only fields.
const omit = (obj: object, ...keys: string[]) => Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));

const str = (v: unknown) => (v == null ? "" : String(v));
/** A project's LinkedIn posts (`posts:`) or other links (`links:`) in its front matter. Page data only: the agent does not read them. */
const posts = (v: unknown) =>
  (Array.isArray(v) ? (v as Front[]) : []).map((p) => ({ label: str(p.label), url: str(p.url) })).filter((p) => p.label && p.url);
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

const site = JSON.parse(fs.readFileSync(path.join(contentDir, "site.json"), "utf8"));
const core = readOne("profile/core.md");
const skills = readOne("profile/skills.md");
const education = readOne("profile/education.md");

/** A profile file's "## " sections, as HTML, picked by how their headings start (the 3D site's build reads the same
 * headings the same way). /experience shows education, certifications, skills, achievements and soft skills as
 * sections with those ids, the anchors the agent links to (agent/pages.py). The page titles each section itself, so
 * a heading kept inside one becomes a level below (h3), or goes when `headings` is false. */
function sectionsHtml(file: string, keep: (heading: string) => boolean = () => true, { headings = true } = {}) {
  const { content } = matter(readText(path.join(contentDir, file)));
  const parts = stripComments(content)
    .split(/^(?=## )/m)
    .filter((part) => keep((/^## (.*)/.exec(part)?.[1] ?? "").trim().toLowerCase()));
  const md = parts.map((part) => (headings ? part.replace(/^## /, "### ") : part.replace(/^## .*\n/, ""))).join("\n");
  return marked.parse(md, { async: false }) as string;
}
const startsWith = (word: string) => (heading: string) => heading.startsWith(word);

const experience = readDir("experience").map((e) => ({
  slug: e.slug,
  title: str(e.data.title),
  company: str(e.data.company),
  location: str(e.data.location),
  start: str(e.data.start),
  end: str(e.data.end),
  keywords: list(e.data.keywords),
  html: e.html,
  text: e.text,
}));

const projects = readDir("projects").map((p) => ({
  slug: p.slug,
  title: str(p.data.title),
  summary: str(p.data.summary),
  org: str(p.data.org),
  period: str(p.data.period),
  tags: list(p.data.tags),
  featured: Boolean(p.data.featured),
  video: str(p.data.video), // a file in public/media
  videoTitle: str(p.data.videoTitle),
  posts: posts(p.data.posts),
  links: posts(p.data.links),
  docs: str(p.data.docs), // its detailed docs page (scripts/build-docs.mjs); page data only, like the posts
  keywords: list(p.data.keywords),
  html: p.html,
  text: p.text,
}));

const publications = readDir("publications").map((p) => ({
  slug: p.slug,
  title: str(p.data.title),
  venue: str(p.data.venue),
  status: str(p.data.status),
  date: formatDate(p.data.date),
  link: str(p.data.link),
  linkLabel: str(p.data.linkLabel) || "Read the paper", // `linkLabel:` when the link isn't the paper itself
  authors: str(p.data.authors),
  keywords: list(p.data.keywords),
  html: p.html,
  text: p.text,
}));

const blog = readDir("blog")
  .filter((b) => !b.data.draft)
  .map((b) => ({
    slug: b.slug,
    title: str(b.data.title),
    summary: str(b.data.summary),
    date: formatDate(b.data.date, true),
    sortKey: b.data.date ? new Date(String(b.data.date instanceof Date ? b.data.date.toISOString() : b.data.date)).getTime() : 0,
    // For the sitemap: an `updated:` date in the front matter when the post was rewritten, else its date.
    modified: formatIso(b.data.updated ?? b.data.date),
    keywords: list(b.data.keywords),
    html: b.html,
    text: b.text,
  }))
  .sort((a, b) => b.sortKey - a.sortKey);

// What he builds, teaches and advises on, for clients (the 3D landing page's services chamber reads the same files).
// The file names carry their order ("01-agentic-systems.md"); the slug, and the page anchor, drop it.
const services = readDir("services").map((s) => ({
  slug: s.slug.replace(/^\d+-/, ""),
  title: str(s.data.title),
  kicker: str(s.data.kicker),
  summary: str(s.data.summary),
  tags: list(s.data.tags),
  featured: Boolean(s.data.featured),
  keywords: list(s.data.keywords),
  html: s.html,
  text: s.text,
}));

const content = {
  site,
  // When this bundle was built: every page but a post (which has its own date) changes only through a build.
  builtAt: new Date().toISOString(),
  profile: {
    educationHtml: sectionsHtml("profile/education.md", startsWith("education"), { headings: false }),
    certificationsHtml: sectionsHtml("profile/education.md", startsWith("certifications"), { headings: false }),
    // The soft skills have their own section, with their proofs (soft-skills.md), so skills.md's short list stays out.
    skillsHtml: sectionsHtml("profile/skills.md", (h) => !h.startsWith("soft skills")),
    achievementsHtml: sectionsHtml("profile/achievements.md"),
    softSkillsHtml: sectionsHtml("profile/soft-skills.md"),
  },
  experience: experience.map((e) => omit(e, "text", "keywords")),
  projects: projects.map((p) => omit(p, "text", "keywords")),
  publications: publications.map((p) => omit(p, "text", "keywords")),
  services: services.map((s) => omit(s, "text", "keywords")),
  blog: blog.map((b) => omit(b, "text", "keywords", "sortKey")),
};

// One document per section page (/projects, /publications, /experience, /services, /blog): the page's whole list,
// each item one line, in the order the page shows them. Every other document is one item, so a question about a whole
// section ("any publications?", "where has he worked?") used to find none of them. Built from site.json's sections
// (the same list the header nav uses), so a new section brings its page along. `whole` keeps the list in one chunk.
type Section = { path: string; label: string; kind?: string; words?: string[] };
const linesByKind: Record<string, string[]> = {
  experience: experience.map((e) => `- ${e.title} at ${e.company}, ${e.start} – ${e.end}`),
  project: projects.map((p) => `- ${p.title} — ${p.summary}`),
  publication: publications.map((p) => `- ${p.title} — ${p.venue}; ${p.status}${p.date ? `, ${p.date}` : ""}`),
  blog: blog.map((b) => `- ${b.title} — ${b.summary}`),
  service: services.map((s) => `- ${s.title} — ${s.summary}`),
};
const sectionDocs = (site.sections as Section[])
  .filter((s) => s.kind && linesByKind[s.kind]?.length)
  .map((s) => ({
    id: `page:${s.path.replace(/^\//, "")}`,
    kind: "page",
    title: `${s.label}: all ${linesByKind[s.kind!].length}, in the site's order`,
    url: s.path,
    keywords: s.words ?? [],
    whole: true,
    text: linesByKind[s.kind!].join("\n"),
  }));

// Every document the agent can retrieve. `url` lets answers point recruiters at the right page.
const docs = [
  ...experience.map((e) => ({
    id: `experience:${e.slug}`,
    kind: "experience",
    title: `${e.title} at ${e.company} (${e.start} – ${e.end})`,
    url: "/experience",
    keywords: e.keywords,
    text: `${e.title} — ${e.company}, ${e.location}, ${e.start} – ${e.end}\n${e.text}`,
  })),
  ...projects.map((p) => ({
    id: `project:${p.slug}`,
    kind: "project",
    title: p.title,
    url: `/projects/${p.slug}`,
    summary: p.summary, // one line per page in the agent's site map
    keywords: [...p.keywords, ...p.tags],
    text: `Project: ${p.title} (${[p.org, p.period].filter(Boolean).join(", ")})\n${p.summary}\n${p.text}`,
  })),
  ...publications.map((p) => ({
    id: `publication:${p.slug}`,
    kind: "publication",
    title: p.title,
    url: "/publications",
    keywords: p.keywords,
    text: `Publication: ${p.title}\nVenue: ${p.venue}. Status: ${p.status}.${p.date ? ` Date: ${p.date}.` : ""}${p.link ? ` Link: ${p.link}` : ""}\n${p.text}`,
  })),
  ...blog.map((b) => ({
    id: `blog:${b.slug}`,
    kind: "blog",
    title: b.title,
    url: `/blog/${b.slug}`,
    summary: b.summary,
    keywords: b.keywords,
    text: `Blog post: ${b.title} (${b.date})\n${b.summary}\n${b.text}`,
  })),
  ...services.map((s) => ({
    id: `service:${s.slug}`,
    kind: "service",
    title: s.title,
    url: "/services",
    summary: s.summary,
    keywords: [...s.keywords, ...s.tags],
    text: `Service he offers (${s.kicker}): ${s.title}\n${s.summary}\n${s.text}`,
  })),
  {
    id: "profile:skills",
    kind: "profile",
    title: "Skills and tools",
    url: "/experience",
    keywords: list(skills.data.keywords),
    text: skills.text,
  },
  {
    id: "profile:education",
    kind: "profile",
    title: "Education, certifications and achievements",
    url: "/experience",
    keywords: list(education.data.keywords),
    text: education.text.replace(/ \(https?:[^)]*\)/g, ""), // certificate links are for the page
  },
  ...sectionDocs,
];

const knowledge = { site, core: core.text, docs };

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "content.json"), JSON.stringify(content, null, 2));
fs.mkdirSync(agentDataDir, { recursive: true });
fs.writeFileSync(path.join(agentDataDir, "knowledge.json"), JSON.stringify(knowledge, null, 2) + "\n");

const coreTokens = Math.round(core.text.length / 4);
console.log(
  `content: ${projects.length} projects, ${publications.length} publications, ${experience.length} roles, ${services.length} services, ${blog.length} posts; ` +
    `knowledge: ${docs.length} docs (${sectionDocs.length} section pages), core profile ≈ ${coreTokens} tokens`,
);
