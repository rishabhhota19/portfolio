// Writes the "View detailed docs" pages: public/docs/<project slug>.html, one static page per project. A project whose
// front matter names its page (`docs:`) gets the button on this site and in the 3D site.
// Slides, clips and pictures sit in public/docs/<slug>/. Run `npm run docs` after changing anything below. The agent does not read these pages.
import fs from "node:fs";
import { marked } from "marked";

const { name, url } = JSON.parse(fs.readFileSync("content/site.json", "utf8"));

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
const md = (s) => marked.parse(s).replace(/<table>/g, '<div class="scroll"><table>').replace(/<\/table>/g, "</table></div>");

/** A deck: each slide opens at full size, so it can be zoomed on a phone. */
const deck = (slug, height, titles) =>
  `<div class="deck">${titles
    .map((t, i) => {
      const src = `${slug}/${String(i + 1).padStart(2, "0")}.jpg`;
      return `<a href="${src}" target="_blank"><img src="${src}" width="1600" height="${height}" alt="Slide ${i + 1}: ${esc(t)}"${i > 1 ? ' loading="lazy"' : ""}></a>`;
    })
    .join("\n")}</div>`;

/** Pages of a document, as WebP: each opens at full size, so it can be zoomed on a phone. The first two load at once. */
const leaves = (dir, width, height, alts) =>
  `<div class="deck">${alts
    .map((t, i) => {
      const src = `${dir}/${String(i + 1).padStart(2, "0")}.webp`;
      return `<a href="${src}" target="_blank"><img src="${src}" width="${width}" height="${height}" alt="${esc(t)}"${i > 1 ? ' loading="lazy"' : ""}></a>`;
    })
    .join("\n")}</div>`;

/** The cards at the top of a page with several documents: what each is, for whom, and its PDF. */
const docSet = (rows) =>
  `<ul class="docset">${rows
    .map(([id, name, what, dir, , pdf]) =>
      `<li><a class="cover" href="#${id}"><img src="product-launch-system/${dir}/01.webp" alt="" loading="lazy"></a><b><a href="#${id}">${esc(name)}</a></b><span>${esc(what)}</span><a class="small" href="product-launch-system/${pdf}" download>PDF</a></li>`)
    .join("")}</ul>`;

const clips = (rows) =>
  `<ul class="clips">${rows
    .map(([n, voice, ask]) => `<li><p><b>${voice}</b><span>${ask}</span></p><audio controls preload="none" src="ai-teddy-bear/voice-${n}.mp3" aria-label="${voice}, ${ask}"></audio></li>`)
    .join("")}</ul>`;

const flow = (steps) => `<ol class="flow">${steps.map(([t, d]) => `<li><b>${t}</b><span>${d}</span></li>`).join("")}</ol>`;

const pages = {
  "product-launch-system": {
    title: "Steve: the three documents",
    description: "The documents behind Steve, the agentic launch system Rishabh Hota built: the leadership deck, the user deck and the developer guide.",
    intro: "Steve is the AI Program launcher I built as a Claude Code skill. These are its own documents: the deck I show leadership, the deck its users learn from, and the developer guide to how it is built. Open any page to see it full size, or download the PDF.",
    body:
      docSet([
        ["leadership", "The leadership deck", "13 slides · for leadership: what Steve changes and what it saves", "ceo-deck", 13, "steve-leadership-deck.pdf"],
        ["users", "The user deck", "15 slides · for the people who use it: a session, the handoff, learning", "user-deck", 15, "steve-user-deck.pdf"],
        ["developers", "The developer guide", "60 pages · for developers and AI engineers: architecture, orchestration, every version", "developer-guide", 60, "steve-developer-guide.pdf"],
      ]) +
      `<h2 id="leadership">The leadership deck</h2><p class="small"><a href="product-launch-system/steve-leadership-deck.pdf" download>Download the PDF (0.7 MB)</a></p>` +
      leaves("product-launch-system/ceo-deck", 1600, 900, [
        "For leadership: meet Steve", "Hi, I'm Steve: I launch programmes, and brochures are where I start", "Today a brochure waits on people's time, one step after another",
        "With me, the same brochure end to end from one prompt", "About four hours", "Calendar time from a final curriculum to a launch-ready brochure",
        "The design team stops rebuilding brochures", "Content and PMs: days of writing and checking become one sitting", "Quality: I never guess, and people approve everything",
        "I get better every week: every person's edit can become a rule for everyone", "It scales to the whole team: one UI, local-first, centrally versioned",
        "Next: brochures today, every programme collateral next", "Give me the next programme",
      ]) +
      `<h2 id="users">The user deck</h2><p class="small"><a href="product-launch-system/steve-user-deck.pdf" download>Download the PDF (0.7 MB)</a></p>` +
      leaves("product-launch-system/user-deck", 1600, 900, [
        "The user deck", "Who is involved: one skill, three people who approve", "Calendar time from a final curriculum to a launch-ready brochure",
        "Getting it: a hook installs it for you", "Every session starts the same way", "One command sets the room up before any work",
        "The PM's journey: every step is in the PM playbook", "Your pages: the same pages for everyone, on your own Mac",
        "The handoff: one zip carries the approved brochure and every decision behind it", "The designer: the approved pages, rebuilt natively in Illustrator",
        "While you work: Steve tells you when it needs you", "Learning: your edits teach the skill, so the next brochure starts better",
        "New versions arrive by themselves", "The skill lock: you can't edit the skill, but you can always ask for a change", "When something says no, it says why and what fixes it",
      ]) +
      `<h2 id="developers">The developer guide</h2><p class="small"><a href="product-launch-system/steve-developer-guide.pdf" download>Download the PDF (2 MB)</a></p>` +
      leaves("product-launch-system/developer-guide", 1400, 1982, Array.from({ length: 60 }, (_, i) => `Developer guide, page ${i + 1}`)),
  },
  "ai-teddy-bear": {
    title: "AI Teddy Bear: product and voice",
    description: "Inside the AI teddy bear Rishabh Hota is building: the product, a family's experience step by step, and the voices it speaks with.",
    intro: "The product, the family's experience step by step, and the voice work behind it. Open any slide to see it full size.",
    body:
      deck("ai-teddy-bear", 903, [
        "A teddy bear with its own persona and edge device intelligence", "Bedtime has become screen time", "Parents are reading aloud less",
        "What if Teddy could come alive?", "Meet the bear", "A whole family of bears", "How Teddy teaches: spark, explain, practice, level up, master",
        "Grandpa Bear: a lifetime of stories and lessons", "Language Bear: any new language, step by step", "Grandmaster Bear: he coaches chess",
        "You describe the story, Teddy recites it", "The experience in seven steps", "Step 1: unbox and scan", "Step 2: make it yours", "Step 3: first hello",
        "Step 4: tonight's story", "Step 5: phone away, the bear takes over", "Step 6: learn and grow", "Step 7: share and earn",
        "Why a small language model: guardrails trained in", "Toy in front, voice company behind", "Where the bears go next",
      ]) +
      md(`## The voice, before and after
I taught Qwen3-TTS to cry, whisper and shout on request by editing its weights directly, with no retraining.
The male voice's whispers on request rose from **12% to 94%**, shouts from **25% to 69%** and crying from **50% to 62%**, after 7,729 test recordings.

Each clip plays the **original model** first, then a short silence, then **my edited model**: the same sentence and the same seed.`) +
      clips([["01", "Hindi, male", "crying"], ["02", "Hindi, male", "whisper"], ["03", "Hindi, male", "shout"], ["05", "Hindi, female", "crying"], ["06", "Hindi, female", "whisper"], ["07", "Hindi, female", "shout"]]) +
      md(`### What must not change
Here the two halves should sound the same: either no emotion was asked for, or the voice was not edited.`) +
      clips([["04", "Hindi, male", "no emotion asked"], ["08", "Hindi, female", "no emotion asked"], ["09", "English", "crying"], ["10", "English", "shout"], ["11", "English", "no emotion asked"]]) +
      `<p class="small">Hindi voices built from the Rasa dataset by AI4Bharat, CC BY 4.0.</p>`,
  },
  "oa-classification": {
    title: "Osteoarthritis grading: system design",
    description: "From a knee X-ray to a doctor's report in under two minutes: the system design behind Rishabh Hota's osteoarthritis grading.",
    intro: "From a knee X-ray to a doctor's report in under two minutes, and how each step checks the one before it.",
    body:
      `<h2>The path of an X-ray</h2>` +
      flow([
        ["Capture", "A knee X-ray is captured in a React or Android app and uploaded, encrypted."],
        ["Grade", "A classification model grades it on the Kellgren–Lawrence scale."],
        ["Find", "Segmentation models locate osteophytes, subchondral sclerosis and the joint gap."],
        ["Double-check", "The findings are matched against the grade."],
        ["Measure", "The length and area of each finding are calculated."],
        ["Report", "The report is written and reaches the doctor."],
      ]) +
      `<figure><img src="oa-classification/xray.jpg" alt="X-ray of a left knee with osteoarthritis" loading="lazy"><figcaption class="small">A knee with osteoarthritis. ${esc(fs.readFileSync("public/docs/oa-classification/credit.txt", "utf8").trim())}</figcaption></figure>` +
      md(`## Why two kinds of model
A grade on its own asks a doctor to trust a number. So the grade and the evidence come from **separate models**, and they
have to agree: a grade the findings don't support is caught before it reaches a doctor.

| Model | What it answers |
| --- | --- |
| Classification | How severe is it, on the Kellgren–Lawrence scale? |
| Segmentation | Where are the osteophytes, the sclerosis and the narrowed joint space, and how large are they? |

Every model was custom-built in TensorFlow, with patent filings and FDA approval in mind.

## In production
| Layer | What runs there |
| --- | --- |
| React and Android | Capture the X-ray; the radiologist types only the patient's mobile number |
| API Gateway | Receives the request |
| AWS Lambda | Serves the result |
| SageMaker and EC2 (H100) | Run the models that grade, segment and measure each X-ray |

I set up a feedback loop that retrains the models on ground truth that doctors have validated.

## What was measured
| Result | Where |
| --- | --- |
| **96%** accuracy | Kellgren–Lawrence grading |
| **Over 90%** concordance with radiologists | SRM Trichy trials; it surpassed the competitor RBKnee |
| **Under two minutes** | From upload to the doctor's report |

It was tested at SRM Medical College, Trichy, in a randomized controlled trial of osteoarthritis patients supervised by
Dr. Mahesh Magadum, then deployed at Fortis Hospital, Nagarbhavi, Bengaluru, and used across three clinics.`),
  },
  "portfolio-agent": {
    title: "Dumbledore: system design and pipelines",
    description: "The system design of Dumbledore, the AI agent on this site: architecture, retrieval, memory, guardrails and the CI that gates every change.",
    intro: "One document, the way I would hand it to a CTO: the architecture and what it can carry on free tiers, then the pipelines inside Dumbledore: the LangGraph graph and its state, what LangGraph does itself and what I built on it, retrieval offline and online, memory, and the CI that gates every change. Open either half full size, or download the PDF.",
    body:
      `<p class="small"><a href="portfolio-agent/dumbledore-system-design.pdf" download>Download the PDF (0.5 MB)</a> · <a href="https://github.com/rishabhhota19/portfolio" target="_blank" rel="noopener">Read the code on GitHub</a></p>` +
      `<h2 id="system-design">System design</h2><div class="deck"><a href="portfolio-agent/system-design.webp" target="_blank"><img src="portfolio-agent/system-design.webp" width="2400" height="1640" alt="System design: the architecture across Vercel and Cloudflare, the path of one question, design decisions, and capacity on the free tier"></a></div>` +
      `<h2 id="pipelines">Pipelines</h2><div class="deck"><a href="portfolio-agent/pipelines.webp" target="_blank"><img src="portfolio-agent/pipelines.webp" width="2400" height="2030" alt="Pipelines: the LangGraph graph and its state, what LangGraph does itself and what I built on it (no checkpointer, memory in Redis), retrieval offline and online, the four layers of memory, and the CI and eval pipeline" loading="lazy"></a></div>`,
  },
};

const css = `
:root{--paper:#f6f2ea;--surface:#fffdf8;--ink:#17150f;--muted:#5f594d;--rule:rgba(23,21,15,.13);--accent:#8a672c;color-scheme:light}
:root[data-theme=dark]{--paper:#0c0c0e;--surface:#151518;--ink:#f3efe6;--muted:#a8a295;--rule:rgba(243,239,230,.11);--accent:#cdae72;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:17px/1.6 "Comic Sans MS","Comic Sans","Comic Neue","Chalkboard SE",cursive;padding:32px 20px 80px}
main{max-width:1080px;margin:auto}
a{color:var(--accent);text-underline-offset:3px}
a:focus-visible,audio:focus-visible{outline:2px solid var(--accent);outline-offset:4px;border-radius:8px}
h1{font-size:clamp(32px,6vw,56px);line-height:1.08;margin:28px 0 14px;text-wrap:balance}
h2{font-size:clamp(25px,4vw,34px);line-height:1.15;margin:60px 0 12px}h3{font-size:21px;margin:36px 0 8px}
p,ul,ol{max-width:72ch}.intro{font-size:20px;color:var(--muted);margin:0 0 40px}.small,.clips span{color:var(--muted);font-size:14px}
li{margin:8px 0}code{font:.88em ui-monospace,Consolas,monospace;color:var(--accent);overflow-wrap:anywhere}
pre,.scroll{overflow-x:auto;border:1px solid var(--rule);border-radius:20px;background:var(--surface)}
pre{padding:20px}pre code{color:inherit;font-size:13px;line-height:1.6;overflow-wrap:normal}
table{border-collapse:collapse;width:100%;min-width:560px;font-size:15px;line-height:1.5}
th,td{text-align:left;vertical-align:top;padding:12px 18px;border-top:1px solid var(--rule)}thead th{border:0;color:var(--accent)}
.deck{display:grid;gap:20px}.deck a{display:block}.deck img{display:block;width:100%;height:auto;border-radius:16px;border:1px solid var(--rule)}
.clips,.flow{list-style:none;padding:0;max-width:none;display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr))}
.clips li,.flow li{margin:0;border:1px solid var(--rule);border-radius:20px;background:var(--surface);padding:18px}
.clips p{display:flex;justify-content:space-between;gap:12px;margin:0 0 10px}audio{width:100%;display:block}
.flow{counter-reset:s}.flow li{counter-increment:s}.flow b{display:block;font-size:20px}.flow b::before{content:counter(s) ". ";color:var(--accent)}.flow span{color:var(--muted)}
figure{margin:40px 0 0}figure img{display:block;max-width:min(100%,420px);height:auto;border-radius:20px}figcaption{margin-top:10px}
footer{margin-top:64px;border-top:1px solid var(--rule);padding-top:24px}
.docset{list-style:none;padding:0;max-width:none;display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))}
.docset li{margin:0;display:flex;flex-direction:column;gap:6px;border:1px solid var(--rule);border-radius:20px;background:var(--surface);padding:14px}
.docset .cover img{display:block;width:100%;aspect-ratio:16/9;object-fit:cover;object-position:top;border-radius:12px;border:1px solid var(--rule)}
.docset b{font-size:20px}.docset span{color:var(--muted);font-size:15px;flex:1}
h2[id]{scroll-margin-top:24px}
/* Opened from the 3D site (?in=3d, in its own reader): its colours and type, no way out to the 2D site. */
:root[data-in="3d"]{--paper:#06161b;--surface:#0b2128;--ink:#e9f1f2;--muted:#9db6ba;--rule:rgba(233,241,242,.12);--accent:#7fd3e0;color-scheme:dark}
:root[data-in="3d"] body{font-family:"Instrument Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;padding:64px 20px 96px}
:root[data-in="3d"] .back{display:none}:root[data-in="3d"] footer{border:0}`;

for (const [slug, p] of Object.entries(pages)) {
  const back = `<a class="back" href="/projects/${slug}">← Back to the project</a>`;
  fs.writeFileSync(
    `public/docs/${slug}.html`,
    `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)} · ${name}</title><meta name="description" content="${esc(p.description)}"><link rel="icon" href="/icon.svg">
<link rel="canonical" href="${url}/docs/${slug}.html"><meta property="og:type" content="article"><meta property="og:site_name" content="${name}"><meta property="og:url" content="${url}/docs/${slug}.html"><meta property="og:title" content="${esc(p.title)} · ${name}"><meta property="og:description" content="${esc(p.description)}"><meta property="og:image" content="${url}/opengraph-image"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image">
<script>/* ?in=3d: inside the 3D site's reader. Jumps within the page scroll without adding to the tab's history, so Back closes the reader. */
try{var t=localStorage.getItem('theme');document.documentElement.dataset.theme=t==='light'||t==='dark'?t:matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}catch(e){}
if(new URLSearchParams(location.search).get('in')==='3d'){document.documentElement.dataset.in='3d';addEventListener('keydown',function(e){if(e.key==='Escape')parent.postMessage({docs:'close'},'*')});addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a[href^="#"]'),t=a&&document.getElementById(a.getAttribute('href').slice(1));if(t){e.preventDefault();t.scrollIntoView({behavior:'smooth'})}})}</script>
<style>${css}</style></head><body><main>
${back}<h1>${esc(p.title)}</h1><p class="intro">${esc(p.intro)}</p>
${p.body}
<footer>${back}</footer>
</main></body></html>
`,
  );
}
console.log(`docs: ${Object.keys(pages).length} pages in public/docs`);
