import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";
import Link from "next/link";
import { PageIntro, Tag } from "@/components/site/bits";
import { ProjectPicture } from "@/components/site/ProjectPicture";
import { DocsLink } from "@/components/site/cta";
import { projectMeta, projects } from "@/lib/content";

export const metadata: Metadata = pageMetadata({
  title: "Projects",
  description: `${projects.length} projects by Rishabh Hota: an agentic launch system, knee X-ray grading in a hospital, a storytelling teddy bear and the agent on this site.`,
  path: "/projects",
});

export default function ProjectsPage() {
  return (
    <>
      <PageIntro label="Index of work" title={<>Projects, <em className="text-accent">shipped and in progress.</em></>}>
        Multi-agent automation, MCP copilots, medical-imaging pipelines on AWS, and the odd teddy bear.
      </PageIntro>
      <div className="mx-auto max-w-6xl px-5 sm:px-8">
        {/* The first project leads at double width; the rest follow three to a row. */}
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((p, i) => (
            <li key={p.slug} className={i === 0 ? "sm:col-span-2" : ""}>
              <div className="panel panel-hover group relative flex h-full flex-col p-7">
                <ProjectPicture slug={p.slug} className={`mb-7 ${i === 0 ? "max-w-xl" : ""}`} />
                <div className="flex items-center justify-between gap-3">
                  <span className="label !text-accent">{String(i + 1).padStart(2, "0")}</span>
                  {p.featured ? (
                    <span className="label rounded-full border border-accent/45 px-2.5 py-1 !text-[0.66rem] !text-accent">Featured</span>
                  ) : null}
                </div>
                <h2
                  className={`mt-7 font-serif leading-[1.08] transition-colors duration-500 group-hover:text-accent ${
                    i === 0 ? "max-w-xl text-4xl sm:text-5xl" : "text-[1.9rem]"
                  }`}
                >
                  <Link href={`/projects/${p.slug}`} prefetch={false} className="after:absolute after:inset-0 after:rounded-[1.5rem]">
                    {p.title}
                  </Link>
                </h2>
                <p className={`mt-3 text-muted ${i === 0 ? "max-w-xl text-lg" : ""}`}>{p.summary}</p>
                <div className="mt-auto flex flex-wrap gap-2 pt-7">
                  {p.tags.slice(0, 3).map((t) => (
                    <Tag key={t}>{t}</Tag>
                  ))}
                </div>
                <DocsLink href={p.docs} project={p.title} className="relative z-10 mt-5 w-fit" />
                <p className="label mt-5 flex items-center justify-between gap-3 border-t border-rule pt-4">
                  {projectMeta(p)}
                  <span className="text-base text-muted transition-[transform,color] duration-500 group-hover:translate-x-1 group-hover:text-accent" aria-hidden>
                    →
                  </span>
                </p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
