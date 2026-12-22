import type { ReactNode } from "react";

/* A picture for each featured project, drawn from facts on its own page (content/projects/<slug>.md): change a number
   there, change it here. SVG in the site's own colours, so it follows the theme and costs no request; only the X-ray is
   a file. Movement is transform and opacity only, and stops under reduced motion (the rule in globals.css). */

const W = 480;
const H = 300;

function Frame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} className="block w-full" fontFamily="var(--font-display)">
      {children}
    </svg>
  );
}

const line = { fill: "none", stroke: "var(--accent)", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;
const quiet = { ...line, stroke: "var(--muted)", strokeWidth: 1.5, strokeOpacity: 0.55 } as const;

/* Steve: three teams' work goes through one system and comes out as a finished file; 7-15 days become one. */
function Steve() {
  const teams = [
    { name: "Product", y: 44 },
    { name: "Content", y: 98 },
    { name: "Design", y: 152 },
  ];
  return (
    <Frame label="Three teams, product, content and design, feed one system, Steve, which delivers a ready Illustrator file. Launch work goes from 7 to 15 days down to 1 day.">
      {teams.map((t) => (
        <g key={t.name}>
          <path d={`M126 ${t.y}C172 ${t.y} 168 98 206 98`} {...quiet} />
          <rect x="16" y={t.y - 19} width="110" height="38" rx="19" fill="var(--surface)" stroke="var(--rule)" strokeWidth="1.5" />
          <text x="71" y={t.y + 6} textAnchor="middle" fontSize="17" fill="var(--ink)">
            {t.name}
          </text>
        </g>
      ))}
      <circle cx="246" cy="98" r="52" fill="var(--accent)" fillOpacity="0.08" />
      <circle cx="246" cy="98" r="40" fill="var(--surface)" stroke="var(--accent)" strokeWidth="2" />
      <text x="246" y="105" textAnchor="middle" fontSize="20" fontWeight="700" fill="var(--accent)">
        Steve
      </text>
      <path d="M288 98H352" {...line} />
      <path d="M344 91l8 7-8 7" {...line} />
      {/* The file: a page behind a page, a picture, lines of live text. */}
      <rect x="384" y="30" width="80" height="112" rx="8" fill="var(--surface)" stroke="var(--rule)" strokeWidth="1.5" />
      <rect x="370" y="42" width="80" height="112" rx="8" fill="var(--surface)" stroke="var(--accent)" strokeWidth="2" />
      <rect x="381" y="54" width="58" height="36" rx="4" fill="var(--accent)" fillOpacity="0.22" />
      <path d="M381 104H439M381 118H439M381 132H415" {...quiet} />
      <text x="410" y="180" textAnchor="middle" fontSize="15" fill="var(--muted)">
        ready file
      </text>
      {/* Days: one mark is one day. 7 were always needed, up to 15. */}
      <text x="16" y="228" fontSize="16" fill="var(--muted)">
        Before
      </text>
      {Array.from({ length: 15 }, (_, i) => (
        <rect key={i} x={84 + i * 18} y="214" width="12" height="18" rx="4" fill="var(--muted)" fillOpacity={i < 7 ? 0.6 : 0.25} />
      ))}
      <text x="364" y="228" fontSize="16" fill="var(--muted)">
        7–15 days
      </text>
      <text x="16" y="270" fontSize="16" fill="var(--ink)">
        Now
      </text>
      <rect x="84" y="256" width="12" height="18" rx="4" fill="var(--accent)" />
      <text x="108" y="271" fontSize="19" fontWeight="700" fill="var(--accent)">
        1 day
      </text>
    </Frame>
  );
}

/* The knee: a licensed X-ray with the three findings the models measure. The marks are drawn by hand, not model output. */
function Knee() {
  const pill = (x: number, y: number, w: number, text: string) => (
    <g>
      <rect x={x} y={y} width={w} height="30" rx="15" fill="#0c0c0e" fillOpacity="0.82" stroke="#cdae72" strokeOpacity="0.6" />
      <text x={x + w / 2} y={y + 20.5} textAnchor="middle" fontSize="16" fill="#f3efe6">
        {text}
      </text>
    </g>
  );
  const gold = { ...line, stroke: "#e2c078", strokeWidth: 2.5 };
  return (
    <div className="relative overflow-hidden bg-black">
      {/* eslint-disable-next-line @next/next/no-img-element -- a small still, no optimiser needed */}
      <img src="/media/oa-knee.webp" alt="" width={960} height={600} loading="lazy" decoding="async" className="absolute inset-0 size-full object-cover" />
      <div className="relative">
        <Frame label="Knee X-ray with osteoarthritis, marked with the three findings the models measure: osteophytes, joint-space narrowing and sclerosis">
          <g className="scan-line">
            <rect x="0" y="-46" width={W} height="46" fill="url(#oa-scan)" />
            <path d={`M0 0H${W}`} stroke="#e2c078" strokeOpacity="0.55" strokeWidth="1.5" />
          </g>
          <defs>
            <linearGradient id="oa-scan" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#e2c078" stopOpacity="0" />
              <stop offset="1" stopColor="#e2c078" stopOpacity="0.16" />
            </linearGradient>
          </defs>
          <path d="M113 151C135 153 154 150 170 147C186 142 196 131 209 127" {...gold} />
          <path d="M277 153C294 160 308 168 324 171C344 173 360 172 375 168C384 165 390 160 396 155" {...gold} />
          <circle cx="79" cy="138" r="13" {...gold} />
          <path d="M79 125V62" {...gold} strokeWidth={1.5} />
          {pill(20, 32, 118, "Osteophyte")}
          <path d="M336 171V62" {...gold} strokeWidth={1.5} />
          {pill(276, 32, 120, "Joint space")}
          <ellipse cx="146" cy="163" rx="38" ry="9" {...gold} strokeDasharray="5 6" />
          <path d="M146 172V236" {...gold} strokeWidth={1.5} />
          {pill(94, 236, 104, "Sclerosis")}
        </Frame>
      </div>
    </div>
  );
}

/* The teddy: what weight-space programming did to the voice's three emotions. */
function Teddy() {
  const voices = [
    { name: "Whisper", from: 12, to: 94, y: 78 },
    { name: "Shout", from: 25, to: 69, y: 156 },
    { name: "Cry", from: 50, to: 62, y: 234 },
  ];
  const x = (v: number) => 226 + v * 1.94;
  return (
    <Frame label="How often the teddy's voice gets each emotion right, before and after: whispers from 12% to 94%, shouts from 25% to 69%, crying from 50% to 62%">
      <circle cx="54" cy="92" r="23" fill="var(--surface)" stroke="var(--accent)" strokeWidth="2" />
      <circle cx="138" cy="92" r="23" fill="var(--surface)" stroke="var(--accent)" strokeWidth="2" />
      <circle cx="54" cy="92" r="10" fill="var(--accent)" fillOpacity="0.25" />
      <circle cx="138" cy="92" r="10" fill="var(--accent)" fillOpacity="0.25" />
      <ellipse cx="96" cy="146" rx="66" ry="61" fill="var(--surface)" stroke="var(--accent)" strokeWidth="2" />
      <circle cx="73" cy="133" r="5" fill="var(--ink)" />
      <circle cx="119" cy="133" r="5" fill="var(--ink)" />
      <ellipse cx="96" cy="168" rx="29" ry="22" fill="var(--accent)" fillOpacity="0.16" />
      <ellipse cx="96" cy="158" rx="8" ry="5.5" fill="var(--accent)" />
      <path d="M96 163V171C92 178 85 178 82 174M96 171C100 178 107 178 110 174" {...line} />
      <path d="M70 238V250M83 230V258M96 236V252M109 226V262M122 238V250" {...line} strokeWidth={4} strokeOpacity={0.75} />
      {voices.map((v) => (
        <g key={v.name}>
          <text x="226" y={v.y - 24} fontSize="17" fill="var(--ink)">
            {v.name}
          </text>
          <path d={`M226 ${v.y}H420`} stroke="var(--rule)" strokeWidth="6" strokeLinecap="round" />
          <path d={`M${x(v.from)} ${v.y}H${x(v.to)}`} stroke="var(--accent)" strokeWidth="6" strokeLinecap="round" />
          <circle cx={x(v.from)} cy={v.y} r="7" fill="var(--surface)" stroke="var(--muted)" strokeWidth="2" />
          <circle cx={x(v.to)} cy={v.y} r="9" fill="var(--accent)" />
          <text x={x(v.from)} y={v.y + 27} textAnchor="middle" fontSize="15" fill="var(--muted)">
            {v.from}%
          </text>
          <text x="466" y={v.y - 24} textAnchor="end" fontSize="21" fontWeight="700" fill="var(--accent)">
            {v.to}%
          </text>
        </g>
      ))}
    </Frame>
  );
}

/* Dumbledore: one question through the graph's four steps, with the passages he reads. */
function Agent() {
  const steps = [
    { name: "recall", x: 62 },
    { name: "respond", x: 181 },
    { name: "check", x: 300 },
    { name: "remember", x: 418 },
  ];
  const best = new Set([7, 16, 19, 28]);
  return (
    <Frame label="A question goes through four steps, recall, respond, check and remember. Respond reads the best 4 passages of the site; check is a second model that verifies the answer.">
      <rect x="16" y="20" width="236" height="42" rx="21" fill="var(--accent)" fillOpacity="0.12" stroke="var(--accent)" strokeOpacity="0.5" />
      <text x="134" y="47" textAnchor="middle" fontSize="16.5" fill="var(--ink)">
        Is he a fit for this role?
      </text>
      <path d="M62 62V108" {...quiet} />
      <path d="M62 130H418" {...quiet} />
      <circle className="turn-pulse" cx="62" cy="130" r="5" fill="var(--accent)" />
      {steps.map((s) => {
        const main = s.name === "respond";
        return (
          <g key={s.name}>
            <circle cx={s.x} cy="130" r="22" fill="var(--surface)" stroke={main ? "var(--accent)" : "var(--muted)"} strokeOpacity={main ? 1 : 0.6} strokeWidth="2" />
            <circle cx={s.x} cy="130" r="7" fill={main ? "var(--accent)" : "var(--muted)"} fillOpacity={main ? 1 : 0.6} />
            <text x={s.x} y="178" textAnchor="middle" fontSize="17" fontWeight={main ? 700 : 400} fill={main ? "var(--accent)" : "var(--ink)"}>
              {s.name}
            </text>
          </g>
        );
      })}
      <path d="M300 108V88" {...quiet} />
      <text x="300" y="80" textAnchor="middle" fontSize="15" fill="var(--muted)">
        a second model
      </text>
      <path d="M181 188V208" {...line} strokeWidth={1.5} />
      {Array.from({ length: 36 }, (_, i) => (
        <rect
          key={i}
          x={76 + (i % 12) * 18}
          y={216 + Math.floor(i / 12) * 18}
          width="12"
          height="12"
          rx="3"
          fill={best.has(i) ? "var(--accent)" : "var(--muted)"}
          fillOpacity={best.has(i) ? 1 : 0.22}
        />
      ))}
      <text x="306" y="240" fontSize="16" fill="var(--ink)">
        best 4 passages
      </text>
      <text x="306" y="262" fontSize="15" fill="var(--muted)">
        from this whole site
      </text>
    </Frame>
  );
}

const PICTURES: Record<string, () => ReactNode> = {
  "product-launch-system": Steve,
  "oa-classification": Knee,
  "ai-teddy-bear": Teddy,
  "portfolio-agent": Agent,
};

export const hasPicture = (slug: string) => slug in PICTURES;

export function ProjectPicture({ slug, className = "" }: { slug: string; className?: string }) {
  const Picture = PICTURES[slug];
  if (!Picture) return null;
  return (
    <figure className={className}>
      <div className="overflow-hidden rounded-2xl border border-rule bg-paper">
        <Picture />
      </div>
      {slug === "oa-classification" ? (
        <figcaption className="relative z-10 mt-2 text-xs leading-relaxed text-muted">
          Marks added by hand to show what the models look for. X-ray:{" "}
          <a href="https://commons.wikimedia.org/wiki/File:Osteoarthritis_left_knee.jpg" target="_blank" rel="noreferrer" className="underline underline-offset-2">
            James Heilman, MD
          </a>
          , cropped,{" "}
          <a href="https://creativecommons.org/licenses/by-sa/3.0/" target="_blank" rel="noreferrer" className="underline underline-offset-2">
            CC BY-SA 3.0
          </a>
        </figcaption>
      ) : null}
    </figure>
  );
}
