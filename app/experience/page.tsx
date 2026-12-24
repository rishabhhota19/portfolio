import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";
import { PageIntro } from "@/components/site/bits";
import { experience, profile } from "@/lib/content";

export const metadata: Metadata = pageMetadata({
  title: "Experience",
  description: "Rishabh Hota's path from intern to Sr. AI Researcher at Simplilearn: roles, skills, education, certifications and achievements.",
  path: "/experience",
});

const sections = [
  { id: "education", title: "Education", html: profile.educationHtml },
  { id: "skills", title: "Skills & tools", html: profile.skillsHtml },
  { id: "certifications", title: "Certifications", html: profile.certificationsHtml },
  { id: "achievements", title: "Achievements", html: profile.achievementsHtml },
  { id: "softskills", title: "Soft skills", html: profile.softSkillsHtml },
];

export default function ExperiencePage() {
  return (
    <>
      <PageIntro label="Experience" title={<>From DICOM files to <em className="text-accent">agent fleets.</em></>}>
        I went from intern to Sr. AI Researcher in under 3 years, with 3.5+ years in AI research and engineering across healthcare and ed-tech. I have been fortunate to see research prototypes grow into working systems, at Fortis Hospital and at Simplilearn.
      </PageIntro>

      <section className="mx-auto max-w-6xl px-5 sm:px-8">
        <ol className="relative border-l border-rule">
          {experience.map((r, i) => (
            <li key={r.slug} id={r.slug} className="relative grid scroll-mt-24 gap-3 pb-16 pl-8 md:grid-cols-[13rem_1fr] md:gap-10">
              <span
                className={`absolute -left-[5px] top-2 size-[9px] rounded-full border border-accent ${i === 0 ? "bg-accent pulse-dot" : "bg-paper"}`}
                aria-hidden
              />
              <div>
                <p className="text-2xl font-bold leading-tight">
                  <span className="whitespace-nowrap">{r.start} —</span> <span className="whitespace-nowrap md:block">{r.end}</span>
                </p>
                <p className="mt-1 text-sm text-muted">{r.location}</p>
              </div>
              <div>
                <h2 className="font-serif text-3xl leading-tight sm:text-[2.5rem]">{r.title}</h2>
                <p className="mt-1 text-2xl font-bold text-accent sm:text-3xl">{r.company}</p>
                <div className="prose-journal mt-4 max-w-2xl text-[0.98rem]" dangerouslySetInnerHTML={{ __html: r.html }} />
              </div>
            </li>
          ))}
        </ol>
      </section>

      {/* The rest of his record, one section each, in the 3D descent's order. Each id is the anchor the agent links to
          (/experience#education and so on, agent/pages.py), and the 3D page flies to the chamber of the same name. */}
      <div className="mx-auto mt-10 max-w-6xl divide-y divide-rule border-t border-rule px-5 sm:px-8">
        {sections.map((s) => (
          <section key={s.id} id={s.id} aria-labelledby={`${s.id}-title`} className="grid scroll-mt-24 gap-4 py-12 md:grid-cols-[13rem_1fr] md:gap-10">
            <h2 id={`${s.id}-title`} className="font-serif text-3xl leading-tight">
              {s.title}
            </h2>
            <div className="prose-journal max-w-2xl text-[0.95rem]" dangerouslySetInnerHTML={{ __html: s.html }} />
          </section>
        ))}
      </div>
    </>
  );
}
