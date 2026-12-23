import Link from "next/link";
import { SectionHead, StatusChip, Tag } from "@/components/site/bits";
import { ProjectPicture } from "@/components/site/ProjectPicture";
import { AskAgentButton } from "@/components/chat/AskAgentButton";
import { BookCall, CubeIcon, DocsLink } from "@/components/site/cta";
import { experience, featuredProjects, projectMeta, publications, site } from "@/lib/content";

// The paper counts come from content/publications, so the recruiter card can't drift from the Research page.
const count = (...statuses: string[]) => publications.filter((p) => statuses.includes(p.status)).length;
const inWords = (n: number) => ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"][n] ?? String(n);
const published = count("Published");
const presented = count("Presented");
const onTheWay = publications.length - published - presented;
const papers = `${inWords(published)} papers published, ${inWords(presented).toLowerCase()} presented and ${inWords(onTheWay).toLowerCase()} more on the way.`;

const paths = [
  {
    kicker: "For recruiters",
    title: "Hiring for an AI role?",
    body: `I'm a Sr. AI Researcher with 3.5+ years in AI research and engineering, in healthcare and ed-tech. ${papers}`,
    from: "recruiters",
    second: { href: site.resume, label: "Download résumé", event: "resume_download" },
  },
  {
    kicker: "For teams and founders",
    title: "Need something built?",
    body: "I build agents, RAG over your documents, small models tuned and served on your own hardware, and research turned into a working prototype.",
    from: "clients",
    second: { href: "/services", label: "See services", event: "services_click" },
  },
];

const stats = [
  { value: "96%", label: "Accuracy grading knee X-rays, in production at Fortis Hospital" },
  { value: "1 day", label: "Of launch work with Steve, down from 7–15 days" },
  { value: String(publications.length), label: `Papers: ${published} published, in Elsevier, IEEE and Springer` },
  { value: "3.5+ yrs", label: "In AI research and engineering" },
];

// What the button says, and the question Dumbledore gets (it speaks about him, the page speaks as him).
const prompts = [
  { label: "What's the strongest project?", question: "What's his strongest project?" },
  { label: "Any agentic AI in production?", question: "Has he built agentic AI in production?" },
  { label: "What is the quantum attention research?", question: "Tell me about his quantum attention research" },
  { label: "A fit for a Forward Deployed Engineer role?", question: "Would he fit a Forward Deployed Engineer role?" },
];

export default function Home() {
  return (
    <>
      {/* Hero */}
      <section className="mx-auto max-w-6xl px-5 pb-20 pt-16 sm:px-8 sm:pb-24 sm:pt-24">
        <p className="label reveal flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="h-px w-8 bg-accent" aria-hidden />
          Sr. AI Researcher · Simplilearn · {site.location}
        </p>
        <h1
          className="reveal mt-6 max-w-5xl font-serif text-[3.1rem] leading-[0.98] [text-wrap:balance] sm:text-[5.2rem] lg:text-[6.4rem]"
          style={{ ["--i" as string]: 1 }}
        >
          I turn new AI research into <em className="text-accent">products that ship.</em>
        </h1>
        <div className="mt-10 grid grid-cols-1 gap-10 lg:grid-cols-[1fr_27rem] lg:items-end lg:gap-16">
          <div className="reveal" style={{ ["--i" as string]: 2 }}>
            <p className="max-w-xl text-lg leading-relaxed text-muted sm:text-xl">
              I&apos;m an AI engineer and researcher with 3.5+ years in healthcare and ed-tech. I build multi-agent systems, LLM
              applications and computer vision models, and turn them into production-ready prototypes and scalable AWS pipelines.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-3">
              <BookCall from="hero" className="btn-lg">
                Book a 30-min call
              </BookCall>
              <a href={site.resume} data-umami-event="resume_download" data-umami-event-from="home" className="link-underline py-3">
                Download résumé
              </a>
              <Link href="/projects" className="link-underline py-3 text-muted">
                See the work <span aria-hidden>→</span>
              </Link>
            </div>
          </div>

          {/* The agent, where a picture would be: one question bar that opens Dumbledore. */}
          <div className="reveal" style={{ ["--i" as string]: 3 }}>
            <p className="label mb-3 flex items-center gap-2.5">
              <span className="pulse-dot inline-block size-2 rounded-full bg-accent" aria-hidden />
              Or ask my AI concierge
            </p>
            <AskAgentButton
              aria-label="Ask Dumbledore, my AI concierge"
              className="group flex w-full items-center gap-3 rounded-full border border-accent/45 bg-surface/70 py-2 pl-6 pr-2 text-left shadow-[var(--lift)] transition-colors duration-500 hover:border-accent"
            >
              <span className="flex-1 truncate text-muted transition-colors duration-500 group-hover:text-ink">
                Ask Dumbledore about my work…
              </span>
              <span className="grid size-11 shrink-0 place-items-center rounded-full bg-accent text-accent-ink transition-transform duration-500 group-hover:translate-x-0.5" aria-hidden>
                →
              </span>
            </AskAgentButton>
            <ul className="mt-3 flex flex-wrap gap-2">
              {prompts.slice(0, 3).map((q) => (
                <li key={q.label}>
                  <AskAgentButton
                    question={q.question}
                    className="rounded-full border border-rule px-3.5 py-2 text-left text-sm text-muted transition-colors duration-500 hover:border-accent hover:text-accent"
                  >
                    {q.label}
                  </AskAgentButton>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      {/* Proof, in four numbers */}
      <section aria-label="Highlights" className="mx-auto max-w-6xl px-5 sm:px-8">
        <dl className="grid grid-cols-2 gap-x-8 gap-y-10 border-y border-rule py-10 lg:grid-cols-4 lg:gap-x-12">
          {stats.map((s) => (
            <div key={s.value}>
              <dt className="font-serif text-5xl leading-none sm:text-6xl">{s.value}</dt>
              <dd className="mt-3 max-w-[15rem] text-sm leading-relaxed text-muted sm:text-base">{s.label}</dd>
            </div>
          ))}
        </dl>
      </section>

      {/* Two ways in: the two kinds of visitor, each with its own next step. */}
      <section aria-label="Two ways in" className="mx-auto max-w-6xl px-5 pt-16 sm:px-8 sm:pt-20">
        <div className="grid gap-4 md:grid-cols-2">
          {paths.map((p) => (
            <div key={p.kicker} className="panel flex flex-col p-7 sm:p-9">
              <p className="label !text-accent">{p.kicker}</p>
              <h2 className="mt-4 font-serif text-3xl leading-tight sm:text-4xl">{p.title}</h2>
              <p className="mt-3 max-w-md leading-relaxed text-muted">{p.body}</p>
              <div className="mt-auto flex flex-wrap gap-3 pt-7">
                <BookCall from={p.from} />
                <a href={p.second.href} data-umami-event={p.second.event} data-umami-event-from={p.from} className="btn-ghost">
                  {p.second.label}
                </a>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* The 3D site, shown as a product of its own, so people want to open it. */}
      <section aria-label="Into the Agent, the 3D tour" className="mx-auto max-w-6xl px-5 pt-16 sm:px-8 sm:pt-20">
        <a
          href="/3d"
          data-umami-event="three_d_open"
          data-umami-event-from="home card"
          className="panel group grid overflow-hidden !border-accent/35 md:grid-cols-[1.35fr_1fr]"
        >
          <div className="relative aspect-[16/10] overflow-hidden bg-black md:aspect-auto md:min-h-[22rem]">
            {/* eslint-disable-next-line @next/next/no-img-element -- a plain still, no optimiser needed */}
            <img
              src="/tour-preview.webp"
              alt="Inside the 3D tour: a lit steel shaft descending around the agent's glowing red core"
              loading="lazy"
              decoding="async"
              width={1024}
              height={640}
              className="tour-still absolute inset-0 size-full object-cover"
            />
            <span className="absolute left-4 top-4 rounded-full bg-accent px-3 py-1 text-xs font-bold text-accent-ink">New</span>
          </div>
          <div className="flex flex-col justify-center gap-4 p-7 sm:p-10">
            <p className="label flex items-center gap-2 !text-accent">
              <CubeIcon className="size-4" /> Into the Agent · 3D
            </p>
            <h2 className="font-serif text-3xl leading-tight sm:text-4xl">Walk inside the agent that answers for me.</h2>
            <p className="leading-relaxed text-muted">
              A scroll-driven descent through my work, chamber by chamber, with Dumbledore at its core. Built in three.js.
            </p>
            <span className="btn-ghost mt-2 w-fit !border-accent !text-accent">
              Open the 3D tour <span aria-hidden className="transition-transform duration-500 group-hover:translate-x-1">→</span>
            </span>
          </div>
        </a>
      </section>

      {/* Selected work */}
      <section className="mx-auto max-w-6xl px-5 pt-24 sm:px-8 sm:pt-32">
        <SectionHead index="1" title="Selected work" href="/projects" linkLabel="All projects" />
        <ol className="grid gap-4 lg:grid-cols-2">
          {featuredProjects.map((p, i) => {
            // The first leads across both columns; so does a last one that would sit alone in its row.
            const wide = i === 0 || (i === featuredProjects.length - 1 && i % 2 === 1);
            return (
            <li key={p.slug} className={wide ? "lg:col-span-2" : ""}>
              <div className={`panel panel-hover group relative h-full p-7 sm:p-9 ${wide ? "grid gap-8 lg:grid-cols-[1.1fr_1fr] lg:items-center lg:gap-12" : "flex flex-col gap-8"}`}>
              <ProjectPicture slug={p.slug} className={wide ? "lg:order-2" : ""} />
              <div className="flex grow flex-col">
                <div className="flex items-center justify-between gap-4">
                  <span className="label !text-accent">{String(i + 1).padStart(2, "0")}</span>
                  <span className="label text-right">{projectMeta(p)}</span>
                </div>
                <h3
                  className={`mt-6 font-serif leading-[1.05] transition-colors duration-500 group-hover:text-accent ${
                    i === 0 ? "text-4xl sm:text-[3.4rem]" : "text-3xl sm:text-[2.6rem]"
                  }`}
                >
                  <Link href={`/projects/${p.slug}`} className="after:absolute after:inset-0 after:rounded-[1.5rem]">
                    {p.title}
                  </Link>
                </h3>
                <p className={`mt-4 text-muted ${i === 0 ? "max-w-2xl text-lg sm:text-xl" : "max-w-xl text-base sm:text-lg"}`}>{p.summary}</p>
                <div className="mt-auto flex flex-wrap items-center gap-2 pt-8">
                  {p.tags.slice(0, 4).map((t) => (
                    <Tag key={t}>{t}</Tag>
                  ))}
                  <span className="ml-auto text-xl text-muted transition-[transform,color] duration-500 group-hover:translate-x-1 group-hover:text-accent" aria-hidden>
                    →
                  </span>
                </div>
                <DocsLink href={p.docs} project={p.title} className="relative z-10 mt-5 w-fit" />
              </div>
              </div>
            </li>
            );
          })}
        </ol>
      </section>

      {/* Research */}
      <section className="mx-auto max-w-6xl px-5 pt-24 sm:px-8 sm:pt-32">
        <SectionHead index="2" title="Research" href="/publications" linkLabel="All publications" />
        <div className="grid gap-4 md:grid-cols-3">
          {publications.slice(0, 3).map((p) => (
            <article key={p.slug} className="panel flex flex-col p-7">
              <StatusChip status={p.status} />
              <h3 className="mt-6 font-serif text-2xl leading-snug sm:text-[1.7rem]">{p.title}</h3>
              <p className="mt-auto pt-6 text-sm text-muted">
                {p.venue}
                {p.date ? ` · ${p.date}` : ""}
              </p>
              {p.link ? (
                <a href={p.link} target="_blank" rel="noreferrer" data-umami-event="paper_click" data-umami-event-paper={p.slug} className="link-underline mt-3 w-fit text-sm text-accent">
                  Read the paper ↗
                </a>
              ) : null}
            </article>
          ))}
        </div>
      </section>

      {/* Experience */}
      <section className="mx-auto max-w-6xl px-5 pt-24 sm:px-8 sm:pt-32">
        <SectionHead index="3" title="Experience" href="/experience" linkLabel="Full timeline" />
        <ul className="divide-y divide-rule border-y border-rule">
          {experience.map((r) => (
            <li key={r.slug} className="grid gap-1 py-6 sm:grid-cols-[13rem_1fr_auto] sm:items-baseline sm:gap-6">
              <span className="label">
                {r.start} — {r.end}
              </span>
              <span className="font-serif text-2xl leading-tight sm:text-[1.9rem]">
                {r.title} <span className="font-sans text-base text-muted sm:text-lg">· {r.company}</span>
              </span>
              <span className="text-sm text-muted">{r.location}</span>
            </li>
          ))}
        </ul>
      </section>

      {/* Agent band */}
      <section className="mx-auto max-w-6xl px-5 pt-24 sm:px-8 sm:pt-32">
        <div className="relative overflow-hidden rounded-[2rem] border border-band-accent/25 bg-band px-7 py-12 text-band-ink sm:rounded-[2.75rem] sm:px-14 sm:py-16">
          <div
            className="pointer-events-none absolute -right-32 -top-40 size-[34rem] rounded-full opacity-60"
            style={{ background: "radial-gradient(closest-side, color-mix(in oklab, var(--band-accent) 22%, transparent), transparent)" }}
            aria-hidden
          />
          <p className="label relative !text-band-accent">04 · Dumbledore, my concierge</p>
          <h2 className="relative mt-5 max-w-3xl font-serif text-5xl leading-[1.02] sm:text-7xl">
            Skip the scroll. <em className="text-band-accent">Just ask.</em>
          </h2>
          <p className="relative mt-6 max-w-xl text-lg leading-relaxed text-band-ink/70">
            Dumbledore, my AI concierge, answers from my real projects, papers and experience using retrieval over this
            site&apos;s content, takes you to any page you ask for, and politely declines anything off-topic.
            He remembers which pages he read, never your words, and forgets even that when you end the chat.
          </p>
          <ul className="relative mt-10 flex flex-wrap gap-2.5">
            {prompts.map((q) => (
              <li key={q.label}>
                <AskAgentButton
                  question={q.question}
                  className="group flex items-center gap-3 rounded-full border border-band-ink/20 px-5 py-3 text-left transition-colors duration-500 hover:border-band-accent hover:text-band-accent"
                >
                  {q.label}
                  <span className="text-band-accent transition-transform duration-500 group-hover:translate-x-0.5" aria-hidden>
                    →
                  </span>
                </AskAgentButton>
              </li>
            ))}
          </ul>
        </div>
      </section>
    </>
  );
}
