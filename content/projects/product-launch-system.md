---
title: "Steve: Product Launch System"
summary: "A self-learning agentic system that automates three teams: product management, content and design. It cuts launch work from 7–15 days to 1 day and delivers ready Illustrator files, with a person approving every step."
org: Simplilearn (on-site project)
period: Jun – Aug 2025, Aug 2026 – present
tags: [Agentic AI, Human in the loop, Claude Agent Skills, Multi-agent, n8n, Adobe Illustrator, Python]
featured: true
order: 1
keywords: [steve, product launch system, ai employee, edtech, collaterals, collaterals agent, n8n, designer-ready, program launch, launch system, brochure, human in the loop, three teams, page content, designer handoff, illustrator, editable artwork, gates, learning pipeline, self-learning, ai program launcher, internal tool, unified software]
skills: ["Python", "Agentic AI and Harness", "Harness Engineering", "AI & Agentic AI Orchestration", "Multi-Agent Systems", "Agent Skill Creation", "Human-in-the-Loop", "Self-Learning Skill Pipelines", "Cross-Team Automation", "n8n Workflow Automation", "Claude Code", "Claude Skills", "Agent & LLM Evaluation", "Agent & LLM Guardrailing and Deployment", "Automation Engineering", "Loop Engineering", "System Design", "Generative AI", "GenAI Applications"]
docs: /docs/product-launch-system.html
links:
  - label: "See the user deck"
    url: "https://drive.google.com/file/d/1xNfXwUBJg8kHA285flpneBez0XYd3Hi2/view"
---

## In short
**Steve is an AI employee that I created: one system that does the launch work of three teams.** It automates product
management, content and design, with a person approving every step. It delivers a ready, high-quality Illustrator file for
every collateral a product launch needs.

- **7–15 days of work, cut to 1 day.**
- **Passed internal testing** and was handed over to the directors. It is now an internal tool.
- **150 versions shipped so far.** Steve improves itself: it wrote, tested and shipped 24 of them on its own.
- **115,000 lines of Python and 932 tests.**
- **A complete 29-page draft in one pass**, written only from supplied sources.

## How it grew
- **Manual work.** Two teams of four took 7–10 days to create the SD/SL pages, brochures and seven types of emailer for
  each course launch.
- **The Collaterals Agent (Jun – Aug 2025).** My n8n agentic system cut that to one day, reviews and approvals included. A
  Head Agent coordinated a Researcher (SerpAPI) and an Analyst for structure, accuracy and the table of contents. A
  fine-tuned GPT model with deep course knowledge wrote the content, and Google Docs were created and updated
  automatically. Our team won the Best Team Award.
- **Steve (Aug 2026 – present).** I rebuilt it as a Claude Code skill for everyone. Product managers, content writers and
  designers use the same system for any program, partner or brand guide. It also works in any other AI tool that supports
  agent skills.

## The journey of one launch
- **Read everything.** Steve reads the product manager's request, the program sheet, and every document linked
  inside them. Anything missing or contradictory becomes a question.
- **Draft the words.** Drafting agents work in parallel, each with its own sections and the context they need. Every
  fact is mapped to the exact passage it came from.
- **Approve the words.** The product manager reads each section on a local page, highlights a line and comments on
  it. An agent changes only those words while they read on.
- **Choose the design.** They pick up to three reference brochures and say, in their own words, what to take from each.
- **Build and check.** The pages are built, measured in a real browser and put through a go or no-go gate. Then a
  director agent looks at every page and fixes what it finds.
- **Review.** The draft goes out for approval from the product manager's own Gmail. Each comment comes back pinned to
  its place on the page, and nothing is applied until the product manager approves it.
- **Rebuild for the designer.** The approved pages are rebuilt natively in Adobe Illustrator, with live text and real
  objects.
- **Finish together.** The designer and Claude take turns in the same document. Steve reads back what the designer
  changed before it touches anything.

## System design
- **Code records, measures or refuses. It never chooses.** Judgement belongs to the model and to people. Letting code
  decide a design was the worst failure of the early versions.
- **The order lives in code.** One command names the next missing step and its exact question, and the first draft
  cannot be exported while a step is missing.
- **One source of truth.** The whole brochure is one structured file. The web page and the PDF are generated from it, so
  an edit is never lost on the next build.
- **Specialist agents.** Drafters, a page-content agent, a brochure director, an Illustrator director, an approval reader
  and a learning steward each have one brief.
- **Model routing.** Drafting runs on the session's main model; quick edits run on Haiku, a small, fast one.
- **Agents resume, they do not restart.** An agent stopped by a network error or a usage limit continues with everything
  it had already read.
- **Two tries, then a director.** A check that fails twice in a row goes to a director agent, which fixes it or records
  why it stands. This stops endless retry loops.

## Local for each person, managed centrally
The studio and the review pages run on each person's own computer. The rules and the versions are shared:

- **One shared rule book.** Each computer writes only to its own event file, and the book is rebuilt from all of them, so
  nobody overwrites anyone. Work done offline waits and joins later.
- **One version for everyone.** Every release is tagged in a private repository. Each session installs the newest one
  between steps, never in the middle of a build.
- **A locked core.** The installed skill is checked file by file against its release, and a change made outside the
  process is set aside and put back.

## How it holds quality
- **No invented facts.** A number or a tool that no source gives stops the draft, and Steve asks instead. Web research is
  allowed only for market trends, with every figure cited.
- **The partner's words are copied, never rewritten.** Fixed wording is checked word for word.
- **Pictures are accounted for.** Every image slot is planned first, no photo is used twice, and each one carries its
  source, its licence and a person's approval.
- **The Illustrator file is measured against the approved PDF.** Steve compares every word, every position and the
  pixels, then deletes a sentence from a real paragraph to confirm that the text below moves up.

## It learns from every team
Each user's system is a client: one client's mistake becomes a rule, so the others don't repeat it. Four layers turn
learnings into rules. Only general rules reach the shared skill, and the rest stay local to that user. So far, **2,105
events became 8 live rules**.

Steve learns from people's own edits and from its directors' findings. What a designer fixed by hand can become a rule
for the next launch.

- **Captured.** The edit is recorded with who made it and what it changed.
- **Judged.** It must hold for any brochure, and it must also recur, be stated as a rule by a person, or have a measured
  effect. A one-off fix stays with its own brochure.
- **Tested.** The lesson is tried on a scratch copy, the way that team would use it.
- **Matured.** It joins the shared rule book, and the rest of the skill is checked for anything that contradicts it.
- **Retired when wrong.** Two people's votes, with evidence, discard a rule or roll back a version.

When a lesson needs a change to Steve's own code, a background agent makes it in a copy, writes the test first, runs the
tests the change can reach and releases the next version. If someone sits down to work, it stops and gives way.

## Problems that shaped it
- **Text that could not be edited.** A PDF opened in Illustrator looked perfect but arrived as about 42,000 separate
  letters. Steve now rebuilds the text as real paragraphs.
- **Sixteen pages without a picture.** Every image check had passed, because each one looked only at the pictures that
  were there. Steve now plans the pictures before it looks for them.
- **A design that did not come through.** A chosen reference once carried over its structure but none of its look. Steve
  now compares each page with the reference, side by side.

## What it cannot do yet
- Its PDFs are not tagged for screen readers.
- The Illustrator rebuild needs a Mac with Illustrator installed.
- Claude and the designer take turns; they cannot edit at the same moment.
- It never generates headshots, certificates or testimonials. People supply those.

## Stack
Claude Agent Skills, Claude Code, Python, multi-agent orchestration, Claude Haiku for fast edits, n8n and SerpAPI in the
first version, Google Drive, Sheets and
Gmail, Adobe Illustrator through ExtendScript, headless Chrome for measuring pages, PyMuPDF for measuring PDFs, and
GitHub releases for versioning.
