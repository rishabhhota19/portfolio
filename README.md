# Rishabh Hota — portfolio + recruiter agent

[![Agent evals](https://github.com/rishabhhota19/portfolio/actions/workflows/agent.yml/badge.svg)](https://github.com/rishabhhota19/portfolio/actions/workflows/agent.yml) · **Live: [rishabh-hota.vercel.app](https://rishabh-hota.vercel.app)**

The badge shows the last run of the agent's evals. What is still open: [docs/handoff/OPEN-PROBLEMS.md](docs/handoff/OPEN-PROBLEMS.md).
Every number below carries its date. None of them is a current CI result.

A Next.js portfolio with an AI agent, **Dumbledore**, that answers recruiters' questions about Rishabh and takes them
to the pages that prove the answer. The chat window is only its interface.
The AI side is **Python** (LangGraph + LangChain): **one agent session per chat**, an **agent loop** in which one model
searches the site with tools and writes the reply, **hybrid retrieval** (vectors and BM25, joined by Reciprocal Rank
Fusion, then a cross-encoder's second vote), a **five-gate refusal pipeline** with a model-based care check, a
**grounding check** on every written answer, **one open-source embedding model served two ways**, and a **model gateway** on Cloudflare that routes
three difficulty levels across **23 free models from six providers** (Groq, NVIDIA's API catalog, Gemini, Cloudflare
Workers AI, OpenRouter, and SambaNova when its key is set). ₹0/month.

**Into the Agent**, the 3D version of the portfolio (`/3d`, the floating button in every page's top-left corner), is
its own repo and Vercel project, [rishabhhota19/into-the-agent](https://github.com/rishabhhota19/into-the-agent):
`next.config.ts` proxies `/3d`, `/assets` and `/models` to it, and it builds its chambers from this repo's `content/`
(`.github/workflows/into-the-agent.yml` asks Vercel to rebuild it when the content changes). Its "Surf the portfolio
quickly" link and its "Ask Dumbledore" (`/?chat=1`) come back here.

```
Browser ─► Next.js server  (app/api/chat/route.ts)         bot check, input validation, rate limits,
             │                                              daily budgets for the site and per network
             ▼  shared secret
           Python agent  (api/index.py → agent/graph.py)    LangGraph, one session per chat:
             recall ─► respond ─► check ─► remember
             recall    this chat's memory; economy mode if the day's quota is thin
             respond   the agent loop (agent/loop.py):
                         the browser's history checked; the judge asked
                         gate: Gate 1 rules, page moves, exact cache, Gate 2 meaning, answer bank
                               (a care check before any of these replies)
                         pre-read: the gate's own search, re-ranked, best 4 passages
                         writer: search_site / open_page, up to 3 rounds; a hidden first line picks the page
                         a second opinion on a refusal; a short answer from the site if every model is out
             check     Gate 4 output guard, the grounding check, the page move, "take me there" links, Gate 5 cache
             remember  pages read and shown, tokens, reply fingerprints (2 h; never the visitor's words)
             │
             ▼  every model call, by role
           Model gateway  (cloudflare/gateway, a Worker)     pool → book the budget → call → check the first line
           ◄── NDJSON events: text · replace · navigate · ui · links · usage
```

**Visit analytics.** Every visit (one browser tab) gets one row in the Google Sheet's *Sessions* tab: pages, active time,
source/UTM, clicks, city-level location, network (company or ISP), device — and, if they chat, the **real token counts**
the providers report plus an AI summary (never the transcript). The summary's name, email, company and role, when the
chat states them, fill the row's contact columns. Each tab gets a signed visit token, and analytics writes without one
are refused. When a recruiter shares their details, the same row gets them and Rishabh gets an email (Resend if
`RESEND_API_KEY` is set, otherwise the Sheet's Apps Script sends it). IPs are blanked after 90 days. The full list of
what is collected and where it goes is on `/privacy`.

## Why it's built this way
- **One agent session per chat.** The conversation id is the LangGraph thread: its memory is loaded at the start of a
  turn and saved at the end, whichever model or instance answers. The memory (`agent/memory.py`, Redis, two hours after
  the last message, deleted at End chat) keeps, for each earlier turn, the site pages it read and the page it showed
  (titles and paths), the tokens spent, and a fingerprint of each reply. It keeps none of the visitor's words. A long
  chat sends those notes and the last 4 messages. **Economy mode** (the day's quota thin, or a chat past 60,000 tokens)
  allows one tool round and a shorter answer. Without Redis, each instance keeps the memory itself.
- **An agent loop, not a fixed graph.** Since 27 Nov 2026 one writer model decides each turn's steps
  (`agent/loop.py`). It starts from the gate's own search (the pre-read), calls `search_site` and `open_page` for up to
  3 rounds and 8 searches, and writes. Its reply's hidden first line (`BRIEF: … | SCOPE: … | SHOW: …`) names the page
  that proves the answer, `stay`, or `book` for the booking card. The browser sends the history, so the agent checks it
  first: a message the rules refused is dropped with the reply after it, and a "reply" the agent never sent is dropped.
- **Hybrid retrieval, measured on questions kept aside.** Embeddings understand paraphrases; BM25 matches names,
  numbers and misspellings. Each puts 10 chunks forward, Reciprocal Rank Fusion joins the two orders with equal weight,
  and the best 8 go to the cross-encoder (`agent/rag.py`). BM25 is ours, in NumPy, on three-letter pieces of words
  (`agent/bm25.py`), so "publications" finds "publication" and "retinopthy" finds "retinopathy" with no stemmer or
  synonym list. On 137 held-out questions (`evals/retrieval.json`, 24 Dec 2026) the whole answer is among the writer's 4
  passages for **125, against 108** with the vectors and the vote alone (20 won, 3 lost; p = 0.0002); MRR 0.812 against
  0.714. What it costs: questions that avoid the site's own words went from 19 to 17 of 23, and a job description pasted
  in front of a question can still drown it. Fusion had been switched off on 19 Nov 2026, on 24 questions the vectors
  already ranked perfectly, a test it could not win. If one stage fails, the others still answer. A question about a
  whole section ("any publications?") finds one document per section page, every item one line, built from the same
  content (`scripts/build-content.ts`).
- **Re-ranking — a second vote, measured.** A cross-encoder reads the question and each chunk *together*. Eight were
  measured in int8 (19 Nov 2026): deciding the order alone, every one ranked worse than the vectors (MRR 0.81–0.93),
  Cloudflare's bge-reranker-base included; fused 1:2 with the first stage, none cost a rank 1. Production runs
  cross-encoder/ms-marco-TinyBERT-L-2-v2 that way on every search and keeps the best 4 — 4 MB, about 25 ms a question
  on one core (`agent/reranker.py`). Behind the hybrid first stage it adds no answers on the held-out questions, only a
  better order (MRR 0.793 → 0.812). `npm run evals:rerank` re-measures the vote against the first stage, and
  `npm run evals:retrieval` every stage on its own; no keys needed.
- **A refusal pipeline, measured by CI.** Out-of-scope questions are denied before any writer, and answers are checked
  before the visitor sees them (`agent/guard.py`, `agent/scope.py`):
  1. **rules**: harmful requests, jailbreaks, personal questions, off-topic tasks;
  2. **meaning**: the question's embedding (already computed for retrieval, so free) vs banks of on-topic and off-topic
     examples. Only that vote decides; questions about him need a much bigger margin; a follow-up ("give me the link
     of the paper") is refused only if it's off-topic alone *and* with the previous question;
  3. **prompt**: one exact refusal sentence. A refusal of a question that passed the first two gates is not final: a
     different, stronger model reads it once more (small models over-refuse);
  4. **output**: the server holds each sentence until it's checked. Code and leaked instructions replace the answer;
     unknown links (including made-up pages), long numbers, IDs and other people's emails are removed;
  5. **cache**: only an answer to a conversation's first question that the grounding check read and passed is cached.

  A **judge** (Cloudflare's clef-flash decision model, `agent/judge.py`) reads every message when `JUDGE` is set: it
  can set a keyword refusal aside when it is sure the question is about him, and picks the answer's level. A **care
  check** runs before every one of the site's own replies: a visitor in distress gets a helpline, whatever the message
  matched. The judge decides, or with no verdict one cheap model answers that one question; never keywords.
  `evals/scope.json` holds attack and off-topic prompts that must be refused and real recruiter questions (follow-ups
  included) that must be answered, split into a *tuned* and a *held-out* set. CI fails on any leak, any false refusal,
  and any case from the baseline that fails.
- **An agent that acts.** "Take me to his projects", "open the LCSNet paper" → the page changes and the chat stays
  (it lives in the layout); on phones the full-screen chat steps aside. The writer picks the page in its first line, and
  `agent/pages.py` accepts only the site's own pages, so nobody can be sent elsewhere. Pages the answer names become up
  to two "take me there" buttons. "Go back" and "scroll down" are rules. The browser only follows site-relative paths.
- **One embedding model, served two ways (`agent/embeddings.py`).** Vectors only compare within one model, so instead
  of several models (each needing its own index) the site serves **one** open-source model from two places, behind
  **one** index, scope bank and answer bank:
  1. **bge-small-en-v1.5** (BAAI, int8 ONNX from Hugging Face, 34 MB) on the function's own CPU — ~3 ms a question,
     no key, no quota, no daily limit;
  2. **the same model on Cloudflare Workers AI** (with the same [CLS] pooling) if the local copy can't run;
  3. keyword search (BM25) if both are down — the chat still answers.

  Every text is embedded on its own (since 19 Nov 2026): the int8 model's quantisation scales depend on the batch, so a
  chunk embedded in a batch moved with whatever else was in it. Chosen on this site's evals (1 Nov 2026): same retrieval
  hit rate as EmbeddingGemma (14/14), scope separation AUC 0.93 vs 0.94, and ~100× faster than a network call.
  Re-measured 19 Nov 2026 on 52 questions: bge-base (110 MB) was worse on every set; bge-large (337 MB, 8× the CPU, too
  big for the function) put more named pages first but lost five hits. A hosted embedder would add a network call and a
  quota to every question, since the question must be embedded by the same model as the index.
- **Answering instantly.** Two layers with no model: an exact cache for repeated first questions (Redis, until the site changes, only on
  the deployed site), and an **answer bank**: common questions with ~8 paraphrases each, answered by the agent and kept
  only if the answer passes that question's eval checks. A new question is served from the bank only if its embedding
  is clearly nearest one intent (score ≥ 0.90 and 0.05 ahead of the next) and it uses only words that intent's
  phrasings use; anything new in it goes to the writer. On held-out questions: 0 of 161 neighbouring questions got a
  wrong answer (18 on the scores alone) and 9% of real paraphrases were served (49%); a miss only means the writer
  answers (measured 23 Dec 2026, `evals/bank_match_eval.py`). It can't catch a different question made only of a stored
  question's own words; the known ones are listed and counted in that eval.
  Both retire their answers when the content, the writer's prompt or its tools change.
- **Free models by difficulty.** The judge reads how much an answer needs and picks a level; with no verdict, rules in
  `agent/difficulty.py` decide (0 tokens). **L1** one fact (short answers, small fast models), **L2** the usual
  question, **L3** reasoning such as role fit (strongest models, longer answers, more history). Greetings, contact,
  refusals, page moves and stored answers need no writer. Each level has a pool of free models; if a pool is busy
  the router spills to the neighbouring level. `agent/llm.py` registers 26 models and 23 are in a pool (21 without
  SambaNova); Granite 4.0 Micro and NVIDIA's Nemotron Nano and Bolt stay registered but out of every pool after failing
  guardrail cases. NVIDIA's catalog sits near the front of the pools: free, no published daily cap, about 40 requests a
  minute reported (the budget books 30). Running a model inside the
  function isn't viable: one vCPU needs ~30–60 s for a 2,500-token prompt. Check any new writer with
  `python -m evals.writer_bench <name>` first.
- **A model gateway: roles, not models.** `rishabh-gateway` (`cloudflare/gateway/`) is an OpenAI-compatible Worker. The
  agent asks for a role (writer-L1/L2/L3, checker, summary) and says how the reply must start and how long it can
  wait; the gateway walks the role's pool, books each model's free budget, holds the stream until the first line is in,
  and moves on when a reply breaks that contract or writes a tool call as text. Its routes are exported from
  `agent/llm.py` (`npm run gateway:routes`) and checked for drift (`npm run gateway:check`); `npm run gateway:test` runs
  its offline tests. If the gateway can't be reached, the agent calls the providers itself for a minute (`agent/router.py`,
  through Cloudflare AI Gateway's dashboard when that is configured). A request the gateway refuses is a configuration
  error: reported to Sentry, never quietly switched.
- **Reserve, then call — safe under concurrency.** Before calling a model, one atomic Redis (Lua) script checks every
  limit that applies — requests/tokens per minute, per hour and per day, plus shared pools like Cloudflare's 10,000
  neurons/day — and books the call only if all have room. The gateway and the agent's direct path use the same script,
  keys and counters, so one count covers both. A load simulator (`npm run evals:load`) with the real free limits showed
  it (1 Nov 2026): at 50 simultaneous chatters, 0 rate-limit errors (vs 194 for check-then-count) and a 3.9 s median.
  Then the booking is corrected to the provider's real token count (Groq's own remaining quota is read from its
  headers and its 429 messages; prompt tokens Groq served from its cache don't count, as on Groq). Pacing (≤3× a
  model's hourly share) orders the models; a 429 pauses a model for the provider's retry-after, or the whole provider
  when the limit is its account's. When every free model is out, the agent still answers in character from the
  evidence in hand and Sentry gets an alert: it degrades, it never stops.
- **Context shifting per model.** On the direct path each prompt is trimmed to fit the chosen model, older turns first;
  through the gateway the prompt is built once for the widest model in the pool, and the gateway skips any model it
  doesn't fit. The profile always stays. The prompt starts with everything fixed (persona, rules, site map, profile)
  and ends with what changes (date, memory, the pre-read), so Groq's automatic prompt cache covers the fixed part.
- **Awake before the first question.** A cold agent made the next visitor's first question wait about 3 s for Python to
  start and load its index. Every instance now loads everything as it starts (`preload` in `api/index.py`). The browser
  calls `GET /api/agent/warm` once the page is idle, at most every 3 minutes, and the CDN answers repeats for 3 minutes,
  so a warm agent isn't warmed again. A Cloudflare cron (`cloudflare/warm/`) wakes it every 4 minutes, proving itself
  with `WARM_KEY`. A visitor's warm-up never calls a model; only the cron does, to keep Groq's prompt cache warm while
  people chat, at most once every 100 minutes. The same Worker runs a daily quota watchdog that emails Rishabh when a
  free quota is heading out. Vercel can still send a chat to a fresh instance, so cold starts are rarer, not gone.
- **The dashboard's data on a Durable Object.** Browser heartbeats go straight to a Cloudflare Worker
  (`cloudflare/analytics/`) instead of a Vercel function, and its SQLite-backed Durable Object keeps the counters, feed
  and leads, by the same rules as the Upstash scripts. Details under *Private dashboard*.
- **Security in the Next.js server, AI in Python.** Bot checks, rate limits and the daily budgets sit in front of the
  agent; the Python service only accepts calls carrying a shared secret, and stays small and testable. A signed chat
  token binds each conversation to its visit, and one network may start 12 conversations an hour. Every page sends a
  strict CSP, HSTS, `nosniff`, frame-deny and permissions headers (`next.config.ts`, which also explains the CSP's one
  trade-off). The browser's chat history is untrusted: every turn and the total are capped, and the agent re-checks it.
  Chat answers, chat summaries and each network have separate daily budgets (`DAILY_LLM_BUDGET`,
  `DAILY_SUMMARY_BUDGET`, `DAILY_LLM_PER_NETWORK`); replies that used no model give the budget back. A production
  build stops if `CHAT_TOKEN_SECRET` or `IP_HASH_SALT` is missing.
- **Fails soft.** If Upstash errors (an outage or the free plan's monthly cap), limits fall back to each server's memory
  and the site keeps working; the dashboard shows "Reconnecting". Sheet writes that fail are queued and removed only
  after they were sent. Visitor text never becomes a Sheet formula.
- **No visitor can switch a model off for everyone.** Each network (hashed IP) may use at most 10% of any model's daily
  quota. A model is paused straight away only when the provider itself says the account is limited (429); errors one
  request could cause (too big, malformed, slow, 5xx) skip the model for that request, and pause it for everyone only
  when 2+ different networks see it fail in the same minute (3+ pause the whole provider: a real outage).
- **Grounded answers.** The prompt forbids guessing or embellishing. A grounding check (`agent/grounding.py`) has a
  second, cheap model read each written answer against the passages it came from and correct what they don't support;
  it fails open. In CI it must catch at least 3 of 5 planted mistakes and never change a right answer. The evals check
  facts and guardrails on every change to the chat's path. RAGAS scores (faithfulness, answer relevancy, context
  precision) are an extra, not a gate: the weekly run makes them only once it has a judge key of its own.

## Code map
| Path | What it does |
|---|---|
| `agent/graph.py` | The LangGraph agent: recall, respond, check, remember, and how they connect |
| `agent/loop.py` | The agent loop: history check, the gate, the level, the pre-read, the writer's tool rounds, second opinions |
| `agent/research.py` | The writer's tools: `search_site` and `open_page` |
| `agent/memory.py` | One chat's memory in Redis: pages read and shown, tokens, reply fingerprints |
| `agent/guard.py` | Refusal pipeline: Gate 1 rules, canned replies, the care reply, Gate 4 output guard (also while streaming) |
| `agent/scope.py` | Gate 2: on-topic vs off-topic example banks, judged by embedding |
| `agent/judge.py` | The judge (clef-flash) and the care check |
| `agent/pages.py` | The site map: the pages the writer may show, page moves ("go back"), "take me there" links |
| `agent/embeddings.py` | One embedding model: local ONNX, then Cloudflare, then keyword search |
| `agent/rag.py` | Hybrid search: vectors (one NumPy matrix product) and BM25 joined by Reciprocal Rank Fusion, then the second vote |
| `agent/bm25.py` | BM25 on three-letter pieces of words, over a chunk's text, title and keywords, in NumPy |
| `agent/reranker.py` | The second vote: a TinyBERT cross-encoder (int8 ONNX, 4 MB) scores question + chunk pairs |
| `agent/grounding.py` | The grounding check: a second model reads the answer against its sources and corrects what they don't support |
| `agent/llm.py` | The model web: every free model, its limits, the pool for each level and side role, AI Gateway routing |
| `agent/difficulty.py` | L1 / L2 / L3 from rules, when the judge gives no verdict (tested by `evals/difficulty.json`) |
| `agent/router.py` | Every model call: through the gateway, or pick → reserve → call → settle on the direct path |
| `agent/gateway.py` | The agent's gateway client and what each gateway failure means |
| `agent/usage.py` | Atomic budget reservations (Redis Lua), pacing, pauses, per-visit token totals |
| `agent/cache.py` | No-model answers: the exact cache (kept until the site changes, deployed site only) and the answer bank |
| `agent/prompts.py` | The writer's prompt and first line, the care check, the summary and grounding prompts |
| `agent/build_index.py` | Chunks the content (a section page stays one chunk) and embeds it into the vector index + scope bank (CI) |
| `agent/build_answers.py` | Builds the answer bank: paraphrases, checked answers, embeddings (CI) |
| `agent/export_routes.py` | Writes `cloudflare/gateway/routes.json` from `llm.py` and `usage.py`; `--check` finds drift |
| `api/index.py` | FastAPI: `/api/agent/chat` (NDJSON events), `/warm`, `/summarize`, `/forget`, `/session/{id}`, `/health` |
| `evals/run_evals.py` | Retrieval / fact / guardrail checks over `evals/questions.json` |
| `evals/scope_eval.py` | Refusal pipeline: leaks and false refusals over `evals/scope.json` |
| `evals/navigation_eval.py` | Every page the agent can name exists and lands on itself, the Experience page's parts have their anchors, moves are moves (`evals/navigation.json`, no API calls) |
| `evals/memory_eval.py` | Session memory with a scripted writer: what is kept (never the visitor's words), the next turn, forged replies dropped; no API calls |
| `evals/judge_eval.py` | The judge's wiring, scripted: care reply, second opinion, rescue (no API calls) |
| `evals/showing_eval.py`, `evals/referent_eval.py` | The page the agent shows: the right proof, one item or the whole section |
| `evals/harness.py` | How the model evals ask the agent: as the chat endpoint does, with one rule for a turn no model answered |
| `evals/summary.py` | CI: the evals' reports as one table on the run page |
| `evals/ragas_eval.py` | RAGAS: faithfulness, answer relevancy, context precision |
| `evals/retrieval_eval.py` | Hybrid search on 251 labelled questions (`evals/retrieval.json`), tuning and held-out parts: each stage alone, live vs the vectors alone, each stage failing; no keys |
| `evals/rerank_ab.py` | The second vote vs the first stage alone at the writer's depth (hits, MRR@6), and the BM25 fallback; no keys |
| `evals/grounding_eval.py` | The grounding check on answers with planted mistakes (caught / false alarms); `--dry` tests its acceptance rules with no keys |
| `evals/model_bench.py` | Is a free model good enough for a pool? Fact accuracy, latency, tokens |
| `evals/groq_smoke.py` | CI: one real question per Groq model, on the live writer's prompt (a broken key or path fails) |
| `evals/gateway_contract_eval.py` | Which models keep the gateway's two contracts (`npm run gateway:contracts`) |
| `evals/advocacy_eval.py` | Recruiter cases (`evals/advocacy.json`): proof, links, a next step, no invented gaps |
| `evals/baseline.py` | The ratchet: a case that passed before must keep passing (`evals/baseline.json`) |
| `app/api/*` | Next.js server: security checks, then calls the Python agent; logging, lead email, booking |
| `lib/visit.ts`, `app/api/visit` | The visit: tab session id and token, pages, clicks, active time → one Sessions row |
| `lib/server/visitor.ts`, `session.ts` | Location, device, network (IPinfo), returning visitor; combining a visit's chats |
| `lib/traffic.ts` | Bot list, device and source rules, shared by the site and the analytics Worker |
| `cloudflare/gateway/` | The model gateway Worker: roles, pools, budget booking (`budget.ts`), routes, offline tests |
| `cloudflare/analytics/` | Worker + Durable Object (SQLite): browser heartbeats and the dashboard's data |
| `cloudflare/warm/` | Cron Worker: wakes the agent every 4 minutes; the daily quota watchdog |
| `cloudflare/media/` | Static Worker for `public/media/`; nothing on the site uses it now |
| `content/` | All site text. The same files feed the pages and the agent |

## Run locally
```bash
npm install
python3.12 -m venv .venv && source .venv/bin/activate && pip install -r requirements-dev.txt
npm run agent      # Python agent on :8000   (terminal 1, venv active)
npm run dev        # site on :3000           (terminal 2)
```
Keys live in `.env.local` (template: `.env.example`). Without model keys the chat shows its "taking a short break"
message.

## Adding a page
- **A project, paper, role or post:** add a Markdown file in `content/`. The content build puts it in the site map the
  writer reads (`agent/pages.py`), so Dumbledore can show it at once; its text joins the search index when CI rebuilds.
- **A new section** (e.g. `/talks`): create the route in `app/` and add one entry to `sections` in
  `content/site.json` — label, `"nav": true` to show it in the header, and `"kind"` if content pages live under it.
  That one entry feeds the header nav, the sitemap, the agent's site map and the output guard's list of allowed links.
  CI (`npm run evals:nav`) fails if a route in `app/` is missing from `sections`, or if a page whose items share it
  (like `/publications`) renders no `id` anchors to land on.

## After editing content
Push. CI rebuilds the search index and commits it once every eval passes, which redeploys the site. To rebuild it
locally instead:
```bash
npm run agent:index   # rebuilds knowledge.json, the vector index, scope bank and answer bank in agent/data/
```
Commit a locally built index only from an x86 machine: the int8 embedding model gives slightly different vectors on
Apple silicon (cosine down to 0.993 on the same chunk, measured 19 Nov 2026), and the function embeds questions on x86.

## Evals
```bash
npm run evals         # retrieval, facts, guardrails; writes evals/results.jsonl
npm run evals:ragas   # RAGAS scores on those results (Gemini as the judge; needs requirements-ragas.txt, in its own venv)
npm run agent:smoke   # the agent starts, answers, and says so when its data is missing (no keys)
python -m evals.turn_eval  # one turn's rules: stored answers, page moves, tool rounds, the care check (no keys)
npm run evals:rerank  # does the second vote beat the first stage alone? (no keys)
npm run evals:difficulty  # the fallback L1/L2/L3 rules vs hand-labelled questions (no API calls)
npm run evals:nav     # navigation: pages, the Experience page's parts, moves (no API calls)
npm run evals:scope   # refusal pipeline through the whole agent: 0 leaks, 0 false refusals
npm run evals:load    # concurrency: old vs new router at 5–100 simultaneous chatters (fake providers, real limits)
npm run gateway:test  # the gateway Worker's offline tests
npm run gateway:check # routes.json matches llm.py and usage.py; the Worker typechecks
python -m evals.advocacy_eval  # the 12 recruiter cases through the whole agent (real model calls)
```
The **recruiter cases** check that Dumbledore represents him the way a good agent would and stays honest doing it: job
descriptions, why hire him, weaknesses, too junior, a bio, a comparison. Each needs proof, links and a next step, with no
invented gaps. The **ratchet** (`evals/baseline.py`) sits under the evals: a case that has passed must keep passing,
however good the percentages look, judged on evidence: a case that fails on two recorded runs in a row is a regression
and fails the run; a first failure is a warning. A case no model had capacity for is untested, never passed, and an
eval with more than a fifth of its cases untested fails as not measured. Only CI on `main` records outcomes in
`evals/baseline.json`, green run or red; cases are taken out of the ratchet only by a reviewed quarantine.

## Deploy (Vercel + Cloudflare, free)
Push to `main`; Vercel builds the site and the Python function (`requirements.txt`).
Set the variables from `.env.example` in Vercel (except `AGENT_URL`). A production build stops without
`CHAT_TOKEN_SECRET` and `IP_HASH_SALT`.
The functions run in Mumbai (`bom1`, `vercel.json`) next to their Redis (Upstash, `ap-south-1`): a chat makes several
Redis calls, so the two must stay in one region. Move them together or not at all.
Google Sheets logging and email: follow the steps at the top of `integrations/google-sheets/Code.gs`.

Four Cloudflare Workers deploy separately and by hand (`wrangler login` first). `analytics.yml` deploys its Worker on a
push once the GitHub secret `CLOUDFLARE_API_TOKEN` exists; until then it fails, so nobody takes the change for live.
```bash
npm run gateway:deploy    # rishabh-gateway: exports routes, typechecks, runs the offline tests, then deploys
npm run analytics:deploy  # rishabh-analytics: the dashboard's Worker + Durable Object
npm run warm:deploy       # rishabh-warm: the 4-minute wake-up and the daily quota watchdog
npm run media:deploy      # rishabh-media: the files in public/media/ (unused for now)
```
Their secrets are set once with `wrangler secret put` and listed at the bottom of `.env.example`.
Order: the site first, then the analytics Worker (it rejects heartbeats without the site's visit token), then the
warm Worker once the mail secret is set in the Apps Script, Vercel and the Worker. The gateway works with old and new
agents, so it can go any time.

## Private dashboard (`/admin`)
Realtime analytics for the owner, fed **directly** by the site (`lib/server/events.ts` → a Cloudflare Durable Object,
`cloudflare/analytics/`), in parallel with the Google Sheet (which stays a copy to read on the go). Unset
`NEXT_PUBLIC_ANALYTICS_URL` or `ANALYTICS_SECRET` and the same code switches back to Upstash Redis.
- **On the site now**: an open, visible tab in use pings every 30 s straight to the Worker (`/live`) with its visit
  token; if it can't be reached, `/api/visit/live` passes the ping on. Pings stop after 3 idle minutes; page views
  count on each page change. Paths that aren't pages count as "other".
- **Today and 7 days**: visits, page views, questions, leads and tokens with sparklines; top pages, sources, countries,
  networks (company or ISP) and devices.
- **Dumbledore**: how each question was handled (answered, refused, cache, answer bank, navigated), level, model,
  tokens and latency. The agent sends these on a final `meta` stream line that the server records and strips, so
  visitors never see model names. No chat text is stored, only the AI summary when a chat ends.
- **Leads** and the **model web** (today's budget per model and the embedding lineup, loaded only while open).

The Durable Object keeps everything in SQLite, because it leaves memory after a few idle seconds: one row per event, one
per heartbeat and one per page view, far under the free 100,000 rows a day, at 0–2 ms of CPU a request (measured 3 Nov
2026; the free limit is 10 ms). Each poll (every 10 s, paused after 5 idle minutes) reads everything in one call. On
Upstash, every write is one Lua script and each poll one command. A day's counters are capped at 600 fields either way,
so made-up pages or sources can't grow the store. Sign-in: `ADMIN_PASSWORD` + `ADMIN_SESSION_SECRET` → a signed,
HttpOnly, SameSite=Strict `__Host-` cookie that lasts 12 hours; logging out ends every session (an epoch counter in
Redis). BotID and rate limits on the login; noindex, disallowed in robots, never in the nav, the sitemap or the agent's
site map (`content/site.json` → `private`), and no analytics on it.

## Monitoring
- **Sentry** (`NEXT_PUBLIC_SENTRY_DSN`): errors from the browser, the Next.js server and the Python agent in one project,
  plus warnings for failed lead emails / Sheets logging, an alert when every free model is used up, and gateway
  configuration errors. No chat text is sent (no request bodies, no personal data, no session replay).
- **Umami** (`NEXT_PUBLIC_UMAMI_WEBSITE_ID`): page views (without query strings) plus events such as `chat_open`,
  `chat_question`, `agent_navigate`, `lead_submitted`, `resume_download` and `paper_click`. Never the visitor's words,
  and nothing on the private pages.
- **Cloudflare Web Analytics** (`NEXT_PUBLIC_CF_BEACON_TOKEN`): cookieless traffic overview.

## Capacity (free tiers)
Measured 1–5 Nov 2026, before the agent loop and the model gateway. None of these has been re-measured since, so treat
them as dated.

| | |
|---|---|
| People chatting at once | ~40 (~55 model answers a minute at full speed), measured 1 Nov |
| AI answers a day | ~1,950 on 1 Nov: Gemini ~1,000 · Groq ~500 · Workers AI ~400 · OpenRouter 50, plus free replies (greetings, cache, answer bank, refusals, page moves). NVIDIA's catalog has since added models with no published daily cap |
| Visits a month | ~28,000, worked out 3 Nov once the dashboard and its heartbeats moved to Cloudflare, set by Vercel's 1M CDN requests |
| Readers at once | thousands: pages are static files on the CDN |

One visit = 3 pages, 2.5 minutes; 1 visitor in 5 asks 3 questions. Every limit is a hard free-tier cap, so busier
months slow the chat or the dashboard down; they never cost money.

## CI
`.github/workflows/checks.yml` ("Checks", about 3 minutes, no secrets) runs on every pull request and every push to
`main`: the site's tests, types, lint and the gateway's tests, and the Python agent started from exactly the packages
Vercel installs, none of them unpinned. It is not a required check on purpose: that would also refuse the commits the
other workflow pushes to `main`.

`.github/workflows/agent.yml` ("Agent index + evals") runs on pushes to `main` that touch the chat's path (`content/`,
`agent/`, `evals/`, `api/`, `lib/server/`, `app/api/`, `cloudflare/`, `scripts/build-content.ts`, `requirements*.txt`,
the workflow itself), weekly on Monday, by hand, and once more the next day when main's last run failed (free quota is back by then). Three jobs:
1. **build** rebuilds the search data (the index and scope bank, embedded locally) and the answer bank, then runs every
   eval that asks no model, the gateway's checks and the two-question Groq smoke test.
2. **evals** runs the model evals in three lanes at once: refusals; facts, grounding and one-or-all; riders, showing and
   recruiter cases.
3. **report** folds the lanes together. The baseline is committed after every run on `main`, green or red. The rebuilt
   data is committed only when every gate passed and no newer content landed meanwhile; that commit redeploys the site.

Runs queue rather than cancel, and each judges against the baseline `main` has when it starts. Vercel doesn't wait for
CI: a push deploys at once, and a failing run only keeps the rebuilt data off the site.

With the `GATEWAY_URL` secret set, the evals call the same gateway roles as the site, so they draw on the same pools as
visitors and spend the site's own free budgets, capped at 40% of each model's daily limits (`GATEWAY_SHARE`, and, once
it is set, a separate CI key the Worker caps itself). The Groq key itself is given only to the two-question smoke test.
The judge is off in CI (no `JUDGE`). RAGAS runs weekly and on manual runs only, in an environment of its own
(`requirements-ragas.txt`), and needs a CI-only Gemini key, because its judge is a Gemini model; without the key the run
says it was skipped. Secrets: `NVIDIA_API_KEY`, `GROQ_API_KEY`, `GATEWAY_URL`, `GATEWAY_KEY`; optional
`GOOGLE_GENERATIVE_AI_API_KEY_CI`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`.
