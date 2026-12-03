"use client";

import { usePathname } from "next/navigation";
import site from "@/content/site.json";

// Tells search engines who this site is about (schema.org Person), from content/site.json. Only on the home page: it
// is the page about him, and the other pages' source then names no employer (a project write-up may not).
const person = {
  "@context": "https://schema.org",
  "@type": "Person",
  name: site.name,
  jobTitle: site.title,
  worksFor: { "@type": "Organization", name: site.employer },
  alumniOf: { "@type": "CollegeOrUniversity", name: "B.M.S. College of Engineering" },
  address: { "@type": "PostalAddress", addressLocality: site.location.split(",")[0], addressCountry: "IN" },
  url: site.url,
  sameAs: [site.linkedin, site.github].filter(Boolean),
  knowsAbout: ["Agentic AI", "LangGraph", "Retrieval-augmented generation", "LLM fine-tuning", "Computer vision", "Medical imaging", "Quantum machine learning"],
};

export function PersonJsonLd() {
  if (usePathname() !== "/") return null;
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(person).replace(/</g, "\\u003c") }} />;
}
