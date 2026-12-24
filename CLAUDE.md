# Rishabh Hota — portfolio + 3D site + Dumbledore agent: handoff for a new Claude

Updated 3 Dec 2026. Read this whole file, then `docs/handoff/OPEN-PROBLEMS.md` and `docs/handoff/RAG-PIPELINE.md`.
`docs/AI-PIPELINE.md` is the short reader-facing version of the pipeline.
**This repo is public: keys are NOT here.** They are in his private handoff zip (Google Drive, `secrets/`) and in
Vercel. Never commit a key, never paste a value into chat, a URL or a log.

## Who you work for
Rishabh Hota, Sr. AI Researcher (Bengaluru). The portfolio markets and sells him to recruiters and clients.
- Talk plainly and briefly. He is direct; when he is angry, fix the thing, don't apologise at length.
- He is an AI engineer: agent behaviour = prompt, reasoning steps and evals. The model decides; no hand-coded rules for
  judgement calls. Guardrails are model-based.
- Root-cause fixes only, never a patch or a silent workaround.
- Prove every change on the live site, with numbers. Local dev is not proof.
- For signed-in sites (Google Cloud, Gmail, Vercel dashboard, Apps Script) use the Claude in Chrome extension (his real
  Chrome, already signed in), not a headless or built-in browser.
- When asked to list or audit: report and stop; confirm scope before writing code. Plan big changes with him.
- ₹0 rule: free tiers only.
- 3D site: inside the descent 60 fps, no frame over 50 ms, measured on the live site.

## The pieces
| What | Where | Live |
|---|---|---|
| 2D site + Dumbledore agent (Next.js 16 + Python LangGraph) | github.com/rishabhhota19/portfolio (branch `main`) | https://rishabh-hota.vercel.app |
| 3D site "Into the Agent" (Vite + TypeScript + three.js) | github.com/rishabhhota19/into-the-agent (`main`) | https://rishabh-hota.vercel.app/3d (proxied from https://into-the-agent.vercel.app) |
| Model gateway (Cloudflare Worker `rishabh-gateway`) | portfolio `cloudflare/gateway/` | its address is the `GATEWAY_URL` secret |
| Admin dashboard | portfolio `/admin` | password `ADMIN_PASSWORD` in secrets |
| Booking approvals | portfolio `/book/decide` (signed links from the request email) | — |

The 3D site reads its content from the portfolio repo (`tools/content.mjs` reads `../portfolio/content`): **clone both
repos side by side** in one folder. The 3D repo's own notes are in its `CLAUDE.md`.

### Hosting and accounts
- **Vercel team `rishabh-099b`** (Hobby), projects `rishabh-hota` and `into-the-agent`, both Git-linked: a push to
  `main` deploys. Functions run in **bom1 (Mumbai)**. Log the Vercel CLI in as rishabhhota19@gmail.com. The Claude app's
  Vercel connector is his WORK account: never authorize it for the portfolio.
- **GitHub:** rishabhhota19 is the personal, recruiter-facing account. Every commit and push to both repos goes out as
  rishabhhota19 <rishabhhota19@gmail.com> (repo-local `user.name`/`user.email`). On his current Mac the global git
  identity and the keychain's HTTPS login are a work account, so both clones push over SSH through the alias
  `github-19` (`git@github-19:rishabhhota19/<repo>.git`, set in `~/.ssh/config`). `gh` is not installed there.
- **Redis:** Upstash `portfolio-redis-mumbai` (ap-south-1) = `UPSTASH_REDIS_REST_*` in production. Old Vercel KV (`KV_*`)
  stays for CI. The model gateway must use the same database, so both paths count one budget.
- **Models (all free tiers):** Groq, NVIDIA's API catalog, Google Gemini, Cloudflare Workers AI (+ AI Gateway for the
  direct path), OpenRouter, and SambaNova when its key is set. Keys in secrets. The agent asks the model gateway for a
  role (writer-L1/L2/L3, checker, summary); the gateway picks the model.
- **Cloudflare Workers** (in `portfolio/cloudflare/`; `wrangler login` needed, `npx` fetches wrangler):
  - `rishabh-gateway`: the model gateway. `npm run gateway:deploy` exports `routes.json`, typechecks, runs the offline
    tests, then deploys. `npm run gateway:test` (offline Worker tests), `gateway:check` (routes drift + typecheck),
    `gateway:routes` (re-export `routes.json` from `agent/llm.py`), `gateway:dev` (local, port 8787, secrets in
    `cloudflare/gateway/.dev.vars`), `gateway:contracts` (re-measure `capabilities.json` against a running gateway).
  - `rishabh-analytics`: the dashboard's Worker + Durable Object. `npm run analytics:deploy`.
  - `rishabh-warm`: two crons, the agent warm-up every 4 minutes and the daily quota watchdog (09:07 IST, emails him
    only when a free quota is heading out). `npm run warm:deploy`.
  - `rishabh-media`: static media. Nothing on the site uses it since `lib/media.ts` was deleted (3 Dec 2026).
  - Worker secrets are listed at the bottom of `.env.example`.
- **Google:** Apps Script project **"Portfolio logger"** (script.google.com, his account) is the web app behind
  `GOOGLE_SHEETS_WEBHOOK_URL`: it writes the Sessions sheet and sends email (lead alerts, booking requests, decline notes)
  from his Gmail. Source: `portfolio/integrations/google-sheets/Code.gs`; after editing, Deploy → Manage deployments →
  Edit → New version (same URL). Script properties: `SHARED_SECRET` (rows) and `MAIL_SECRET` (signs each email). Version
  4 was live on 18 Nov; the `Code.gs` on `audit-fixes` needs a new version once `MAIL_SECRET` is set.
- **Booking (Book a call):** Google Calendar API via OAuth client **"portfolio-booking"** (Desktop) in Google Cloud
  project **TeddyAI** (`gen-lang-client-0931775629`, consent screen External + In production). Refresh token made by
  `npm run calendar:connect`. Keys: `GOOGLE_CALENDAR_CLIENT_ID/SECRET/REFRESH_TOKEN`.
- **Monitoring:** Sentry (`NEXT_PUBLIC_SENTRY_DSN`, org/project in secrets), Umami (`NEXT_PUBLIC_UMAMI_WEBSITE_ID`), Cloudflare beacon.

### Keys (in the private handoff zip's secrets/, not in this repo)
- `portfolio.env.local` — the old machine's `portfolio/.env.local`: everything needed to run locally (copy to `portfolio/.env.local`).
- `into-the-agent.env.local` — `into-the-agent/.env.local` (only a Vercel OIDC token).
- `vercel-production.rishabh-hota.env`, `vercel-production.into-the-agent.env` — pulled with `vercel env pull --environment=production`
  on 18 Nov 2026: the live values. The empty ones are Vercel's own build variables (filled at deploy).
- Not in the pack: GitHub Actions secrets (set in each repo's Settings → Secrets) and Cloudflare Worker secrets (wrangler).
- Every variable the code reads is named in `.env.example`. New on 3 Dec 2026: `GOOGLE_SHEETS_MAIL_SECRET`,
  `DAILY_LLM_PER_NETWORK`, and on the Workers `GATEWAY_CI_KEY` (gateway) and `SHEETS_MAIL_SECRET` (warm). A production
  build stops without `CHAT_TOKEN_SECRET` and `IP_HASH_SALT`.

## Deploy order
Site first, then the analytics Worker (it now rejects heartbeats without a visit token), then the warm Worker once the
mail secret is set. Set `MAIL_SECRET` in the Apps Script, the same value as `GOOGLE_SHEETS_MAIL_SECRET` in Vercel and
`SHEETS_MAIL_SECRET` on the warm Worker, then deploy the Apps Script as a new version. The gateway works with old and
new agents, so it can go any time. The portfolio's content goes live before the 3D repo is pushed. The full list of
owner actions is in `docs/handoff/OPEN-PROBLEMS.md`.

## Set up on a new machine
1. Clone both repos side by side; `npm ci` in each. Python 3.12 (what CI runs): `python -m venv .venv` in portfolio,
   then `pip install -r requirements-dev.txt` (it includes `requirements.txt`).
2. From the private zip, copy `secrets/portfolio.env.local` to `portfolio/.env.local` (or `vercel env pull`).
3. `vercel login` (rishabhhota19), `vercel link` in each repo (team rishabh-099b).
4. `npm run dev` (portfolio) and `npm run agent` (Python agent on :8000); `npm run dev` in into-the-agent (port 5177).

## How things are verified
- Portfolio: "Checks" (GitHub Actions, ~3 min, no keys) runs the tests, types, lint and a start of the Python agent on
  every pull request. "Agent index + evals" (~40 min, main only, spends free model quota) rebuilds the search index and
  runs the evals (retrieval, facts, guardrails, "selling by showing", recruiter cases). If it fails, the index is NOT
  updated. The index is built only there: never commit `agent/data` built on Apple silicon (its int8 vectors differ
  from x86). Merge related changes close together: each push to main that touches the chat's path queues a full run.
- Live checks: Playwright with real Chrome (`channel="chrome"`, `--disable-features=AsyncDns`). The live chat blocks
  headless browsers (BotID): test the chat in his real Chrome. 3D tests: add any `tier` query (`?tier=full`) to skip
  the speed gate, and go through https://rishabh-hota.vercel.app/3d: scripted requests to into-the-agent.vercel.app hit
  Vercel's Security Checkpoint (403).

## Dumbledore's pipeline
A question goes `recall → respond → check → remember` (`agent/graph.py`). `respond` is the agent loop
(`agent/loop.py`): the browser's history checked, the judge asked, the gates (keyword rules, page moves, exact cache,
the meaning gate, answer bank, with a care check before every one of our own replies), a pre-read, then one writer
with `search_site` and `open_page` for up to 3 rounds and a hidden first line that picks the page to show, and second
opinions on refusals. Every model call goes through the model gateway, or directly when it is down. Memory keeps page
titles and paths, token counts and reply fingerprints for 2 hours, never the visitor's words. The exact path is in
`docs/handoff/RAG-PIPELINE.md`. Read it before touching `agent/`.

## Content rules he set
- The Product Launch System is called **Steve** on both sites (4 Dec 2026); its address stays `/projects/product-launch-system`. His CV names Simplilearn, and he has permission to show it.
- **View detailed docs** buttons (both sites): a project's `docs:` front matter names its static page in `public/docs/`. Pages are
  written by `npm run docs` (`scripts/build-docs.mjs`); the agent does not read them.
- **His CV is the only source of truth for facts** (4 Dec 2026: `Desktop/resume/04-12-2026`, also `public/resume.pdf`). CV and
  site disagree: the CV wins. Services and Writing are not in it.
- OA: 96% accuracy (no AUC claim), report in under 2 min, randomized controlled trial at SRM Trichy, production at Fortis
  Nagarbhavi, 3 clinics. His title there is "AI Engineer", on the founding team (never "founding engineer").
- Years: "3.5+ years in AI research & engineering". Papers: 10 (3 published, 1 presented, 6 on the way). One status word per
  paper, the one in its `status` field. Never say "published in Inderscience" (2 submitted).
- Images on the site must be licensed and credited (e.g. the OA X-ray, CC BY-SA 3.0, credit shown under it).
