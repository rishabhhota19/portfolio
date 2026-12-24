import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";
import { PageIntro } from "@/components/site/bits";
import { AskAgentButton } from "@/components/chat/AskAgentButton";
import { publications, site } from "@/lib/content";

export const metadata: Metadata = pageMetadata({
  title: "Résumé",
  description: `Rishabh Hota's résumé: Sr. AI Researcher at Simplilearn, 3.5+ years in AI, agentic systems, medical imaging and ${publications.length} papers. Read it or download the PDF.`,
  path: "/resume",
});

export default function ResumePage() {
  return (
    <>
      <PageIntro label="Résumé" title={<>The whole story, <em className="text-accent">in ten pages.</em></>}>
        Prefer a conversation? Dumbledore, my AI concierge, answers questions about the same work from this site&apos;s pages.
      </PageIntro>
      <div className="mx-auto max-w-6xl px-5 sm:px-8">
        <div className="flex flex-wrap gap-3">
          <a
            href={site.resume}
            data-umami-event="resume_download"
            data-umami-event-from="resume page"
            download="Rishabh-Hota-Resume.pdf"
            className="rounded-full bg-accent px-6 py-3 text-accent-ink transition-transform duration-500 hover:-translate-y-0.5"
          >
            Download PDF
          </a>
          <AskAgentButton
            question="Give me a 30-second summary of Rishabh's résumé for an AI Engineer role."
            className="rounded-full border border-rule px-6 py-3 transition-colors duration-500 hover:border-accent hover:text-accent"
          >
            Ask for a 30-second summary
          </AskAgentButton>
        </div>
        <object
          data={site.resume}
          type="application/pdf"
          className="mt-10 hidden h-[80vh] w-full overflow-hidden rounded-[1.5rem] border border-rule md:block"
          aria-label="Résumé PDF preview"
        >
          <p className="p-6 text-muted">
            Your browser can&apos;t preview PDFs. <a href={site.resume} className="underline">Download it instead.</a>
          </p>
        </object>
      </div>
    </>
  );
}
