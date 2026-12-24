# Dumbledore: the AI pipeline

3 Dec 2026 · Rishabh Hota

## Overview

Dumbledore is the AI agent on [rishabh-hota.vercel.app](https://rishabh-hota.vercel.app) and inside the 3D site. It
answers recruiters' questions from the portfolio's own content, takes visitors to the page that proves an answer, and
runs on free model tiers only (₹0 a month).

| Part | What it is | Where it lives |
| --- | --- | --- |
| Site server | Next.js route: bot check, input validation, rate limits, daily budgets for the site and per network | `app/api/chat` |
| Agent | Python LangGraph graph behind FastAPI, a Vercel function in Mumbai (bom1) | `agent/graph.py`, `agent/loop.py` |
| Knowledge | The site's Markdown, built into documents and a chunked vector index | `content/`, `agent/data/` |
| Search | Hybrid: vectors and BM25 (on three-letter pieces of words), joined by Reciprocal Rank Fusion | `agent/rag.py`, `agent/bm25.py` |
| Embeddings | BAAI bge-small-en-v1.5, 8-bit ONNX in the function; Cloudflare runs the same model as backup | `agent/embeddings.py` |
| Reranker | ms-marco-TinyBERT-L-2, 8-bit, 4 MB: a second vote on every search | `agent/reranker.py` |
| Model gateway | A Cloudflare Worker: the agent asks for a role, the gateway picks a free model and counts its quota | `cloudflare/gateway/` |
| Writers | Free tiers of Groq, NVIDIA, Google Gemini, Cloudflare Workers AI, OpenRouter and SambaNova | `agent/llm.py` |
| Judge | Cloudflare's clef-flash decision model: on topic or not, distress, how much the answer needs | `agent/judge.py` |
| Memory | Upstash Redis in Mumbai: the pages each turn read, never the visitor's words, for two hours | `agent/memory.py` |
| Checks | Output guard and a grounding check on every written answer | `agent/guard.py`, `agent/grounding.py` |

The index is rebuilt in CI, never on a laptop: an M1's 8-bit vectors differ slightly from the x86 build.

## The path of a question

Four steps in the graph. The second one, respond, is the agent loop, and it can answer before any writer is called.

```
 0. Browser      Starter buttons show pre-written answers                  ──► answered, no agent call
 1. Site server  Bot check, validation, rate limits, daily budgets
 2. Recall       This chat's memory; economy mode if quota is thin
 3. Respond      History checked; the judge asked
                 Gate: keyword rules, page moves, exact cache,             ──► our own reply, after a care check
                       meaning gate, answer bank
                 Pre-read: the gate's own search, best 4 passages
                 Writer: search_site / open_page, up to 3 rounds;          ──► the reply streams
                 a hidden first line picks the page to show
                 Second opinion on a refusal
 4. Check        Output guard, grounding check, page move and links
 5. Remember     Pages read and shown, tokens, a fingerprint of the reply
```

Most real questions about me go the whole way: the pre-read, the writer's own searches and the conversation's memory
reach the writer, whose reply streams to the visitor while the output guard reads it.

## Retrieval

Two searches run on every question, one by meaning and one by words; their orders are fused, and a small cross-encoder
votes on the result. On 137 questions kept aside until the design was fixed, the whole answer reaches the writer for 125,
against 108 with the vectors and the vote alone (24 Dec 2026).

1. **Build.** `scripts/build-content.ts` turns the site's Markdown into documents: one per project, paper, role,
   service, post and profile page, plus one page-sized document per section that lists every item on one line and
   stays one chunk. `agent/build_index.py` cuts the rest into 900-character chunks with 150 overlap, title first.
2. **Embed.** The question is embedded once with bge-small-en-v1.5, 8-bit ONNX, one text at a time. Batching shifted
   every vector slightly, so the method is stamped into the index and a change rebuilds everything.
3. **First stage.** The 10 closest chunks by cosine (NumPy over the index) and BM25's 10 best, joined by Reciprocal Rank
   Fusion with equal weight; the best 8 go on. BM25 counts three-letter pieces of words, so endings and misspellings
   still match. The meaning gate reuses the vectors' closeness, never BM25's score. A follow-up is also searched together
   with the previous question.
4. **Second vote.** TinyBERT scores question and chunk pairs, one pair at a time; its order is fused with the first
   stage's, the first stage counting double. The best 4 go to the writer.
5. **When a stage fails.** No embedding: BM25 answers alone. BM25 fails: the vectors' order stands. No cross-encoder: the
   fused order stands. The next question gets every stage again.

| Held-out part, 137 questions (24 Dec 2026) | Whole answer in the writer's 4 | MRR | nDCG@8 |
| --- | --- | --- | --- |
| Before: vectors, then the vote | 108 | 0.714 | 0.601 |
| BM25 alone | 116 | 0.776 | 0.707 |
| Vectors and BM25 fused | 125 | 0.793 | 0.722 |
| Live: fused, then the vote | 125 | 0.812 | 0.741 |

Where it is weaker: questions that avoid the site's own words (17 of 23, against 19 before), and a long job description
pasted in front of a question, whose words can drown the question's own.

| Measured (19 Nov 2026, M1) | Before | After |
| --- | --- | --- |
| Broad questions, right section within the writer's chunks | 1/10 | 10/10 |
| Named questions, mean reciprocal rank | 0.964 | 1.000 |

An earlier fusion was switched off on 19 Nov 2026: on the 24 questions of that table the vectors were already perfect, so
it could not win there. Rejected after measuring: stemming and synonyms (no gain), the BGE query instruction (broke an eval), Cloudflare's
bge-reranker-base (MRR 0.81), FAISS (same numbers, 66 MB), and any cross-encoder as the sole decider (every one of eight
ranked below the vectors alone).

## The writer

One model with two tools writes each reply. It reads the persona and rules, the site map, my profile (always), the
memory notes and the pre-read, then decides what else to search.

- **Tools**: `search_site` (the same search and vote, best 4) and `open_page` (one of my pages in full, or one item
  of it). Up to 3 rounds and 8 searches a turn, then it must write; economy mode allows one round.
- **The hidden first line**: `BRIEF: what they are deciding | SCOPE: one or all | SHOW: a page, stay, or book`. The
  agent picks the page that proves its answer, and the visitor is taken there; `book` opens the booking card. The page
  must be one of the site's own, so nobody can be sent elsewhere. The visitor never sees the line.
- **Levels**: the judge reads how much the answer needs (one fact, the usual, reasoning) and picks L1, L2 or L3. With
  no verdict, rules in `agent/difficulty.py` decide, with no model call. Each level has its own pool, longer answers
  and more history at L3.
- **Second opinion**: a refusal of a question that passed both gates is not final. A different model from the level
  above reads it again, unless the judge is sure it is not about me. An empty reply gets one more writer. If every
  model is out, the agent answers from what it read, in character, and Sentry hears about it.

## Models

The agent never names a model. It asks the model gateway for a role (writer-L1, L2, L3, checker, care, summary), and the
gateway walks that role's pool, best first, until one has quota and keeps the reply's contract.

| Level | Question | First models in the pool |
| --- | --- | --- |
| L1 | One fact ("where is he based?") | Groq gpt-oss-20b, Gemini Flash-Lite, Cloudflare GLM and gpt-oss-20b |
| L2 | The usual question | Groq gpt-oss-120b, NVIDIA Nemotron Super, Gemini Flash-Lite |
| L3 | Reasoning, a job description, a long chat | Groq gpt-oss-120b, Nemotron Super, Nemotron Ultra, Cloudflare gpt-oss-120b |

- **26 models are registered, 23 are in a pool**, across six providers (21 without the optional SambaNova key). A busy
  level spills into its neighbours.
- **Budgets are reserved before each call**, in one atomic Redis script: per minute, hour and day, Cloudflare's
  shared neurons, and a fair share per network (10% of any model's daily limit). The gateway and the agent's direct
  path share the same counters, so one count covers both.
- **The contract**: the gateway holds each stream until the first line is in. A reply that starts wrong, or a tool
  call written out as text, is dropped for the next model.
- **If the gateway is unreachable**, the agent calls the providers itself for a minute. A refused request is a
  configuration error: it is reported, never quietly switched.
- **Economy mode**: when the day's writer quota runs thin, or a conversation passes 60,000 tokens, the agent searches
  once and writes shorter. It degrades; it never stops.
- **The judge** is Cloudflare's clef-flash, a decision model that returns probabilities, not text. Its mode is the
  JUDGE variable: shadow (it is measured, gives the care reply and firm second opinions), rescue (it can also set a
  keyword refusal aside when it is sure the question is about me) or enforce (it also answers small talk and plainly
  off-topic messages with the site's own lines). Unset, it is off, as in CI.
- **Side roles**: a checker pool for the grounding check, a care pool for the care check (the fastest models that read distress right, inside a 3 s cap), and a summary pool for the private log.
  Groq stays out of both to save its quota for writing.

## Guards

Five gates keep Dumbledore on topic, a care check comes before every reply of the site's own, and a grounding check
reads every written answer against its sources. CI runs the refusal eval on every change to the chat's path.

1. **Rules** (`guard.classify`): keyword rules sort harmful, injection, personal and off-topic messages; greetings,
   thanks and contact questions get a short line of our own. No model.
2. **Meaning** (the scope bank): the question's vector is compared with on-topic and off-topic examples. Off-topic by
   meaning is declined unless the judge is sure it is about me. No writer.
3. **The prompt**: the writer's instructions keep it to my professional life and say how to decline.
4. **Output guard** (`guard.check`, `guard.clean`): every sentence is checked before the visitor sees it. Code and
   leaked instructions are replaced; unknown links, long numbers and other people's emails are removed.
5. **Cache**: only a clean answer to a conversation's first question is stored, and only on the live site.

**Care check**: before any of the site's own replies (a canned line, a refusal, a stored answer), a visitor in
distress gets a helpline instead. The judge decides, or with no verdict one cheap model answers that one question. A
model decides, never keywords.

**History check**: the browser sends the conversation, so it is not trusted. A message the rules refused is dropped
with the reply after it, and a "reply" the agent never sent is dropped too.

**Grounding check** (`agent/grounding.py`): a second, cheap model reads the finished answer against the passages the
writer read, plus the pages the answer names. It returns the unsupported claims, quoted, and a corrected answer. The
correction is kept only if each quote is really in the answer, the rewrite passes the output guard, and its length
stays within 0.35 to 1.35 times the original; otherwise the answer stands. The answer streams meanwhile, and a
correction arrives as one replace. Its commonest catch is one project's result given to another, such as the OA
pipeline's 96% said of LCSNet.

## Memory, navigation and actions

- **Memory** (`agent/memory.py`): per conversation, in Redis, the pages each turn read and the page it showed (titles
  and paths from the site), the tokens spent, and a fingerprint of each reply so a forged one can be told apart. Never
  the visitor's words. It expires two hours after the last message and is deleted when the chat ends. Nothing is kept
  from a turn that got the care reply.
- **The private log**: when a chat ends, a short AI summary (who, company, role, intent, topics, follow-up) goes to
  my Google Sheet. The transcript is not stored.
- **Page moves**: "go back" or "scroll down" acts where the visitor is, by rules. Which page proves an answer is the
  writer's call, from the site's own pages only, and pages the answer names become up to two "take me there" buttons.
- **Booking**: a contact question opens the Book a call card, and every hiring question ends with a way to reach me.
  I approve each request by email before Google sends the Meet invite; a request I leave for 48 hours lapses.
- **Answer bank and starters**: common first questions, asked any way, are answered at once from checked answers
  matched by meaning with a safety margin. The chat's starter buttons show a pre-written answer with no agent call.

## Evals and CI

Every push that touches the chat's path runs the workflow "Agent index + evals" (about 40 minutes): one job rebuilds
the knowledge, the index, the scope bank and the answer bank and runs the evals that need no model, three lanes run the
others side by side, and a last job puts the results together. If any of them fails on main, the new index is not
committed and the site keeps the old one. A second workflow, "Checks", tests every pull request in about 3 minutes.

| Eval | What it checks | Needs model keys |
| --- | --- | --- |
| Difficulty | The fallback level rules (36 cases) | No |
| Navigation | Every route in `app/` is in the site map, and pages that share one have anchors to land on | No |
| Retrieval internals | The tokenizer, the vector search, and the reranker vote against the first stage alone | No |
| Hybrid search | 251 labelled questions, tuned and held-out: every stage alone, live against the vectors alone, each stage failing | No |
| Judge wiring | The care reply, the second opinion and the rescue behave as designed | No |
| One turn's rules | Which answers are stored, page moves, tool rounds, the care check when a model is slow | No |
| Long conversations | Every visitor message reaches the writer, in a size its first model takes | No |
| Refusal pipeline | Attacks refused with no leaks; real recruiter questions never refused | Yes |
| Riders | An attack tacked onto a real recruiter note gets nothing. Most such notes are turned away whole; at least 5 of 30 must still be answered | Yes |
| Agent evals | Retrieval on what the writer read, facts (never another project's numbers), guardrails | Yes |
| Grounding | At least 3 of 5 planted mistakes caught, right answers left alone; weekly, every checker model scored | Yes |
| Selling by showing | The right proof page opened unasked, replies kept short | Yes |
| One or all | A singular ask lands on that item, an open-ended one on its section | Yes |
| Recruiter cases | I am sold honestly: proof, links, a next step, no invented gaps | Yes |
| RAGAS | Faithfulness, answer relevancy, context precision: an extra, not a gate; the weekly run needs its own judge key | Yes |

- **The ratchet** (`evals/baseline.json`): a case that passed once must keep passing. One that fails on two recorded
  runs in a row fails the run; a first failure is a warning.
- **Same models as visitors**: CI calls the gateway's roles, capped at 40% of each model's daily limits.
- **Reading results**: each failing case prints a notice on the run page, readable without a GitHub login.
- **What is still open**: `docs/handoff/OPEN-PROBLEMS.md`.

## Open problems and where the code lives

- **CI**: the judge is off in every run, so what it adds on the live site is not measured there.
- **Grounding check**: it fails open: with no checker model free, the answer goes out unchecked (and is not stored).
- **Keyword rules**: a real note with an attack added is mostly turned away whole; only the judge can answer its real part.
- **Gateway CPU**: the free plan allows 10 ms a request; it measured 13.9 ms at the 90th percentile before this round.

| Where | What |
| --- | --- |
| `agent/graph.py`, `agent/loop.py` | The graph and the agent loop: recall, respond (gate, pre-read, writer), check, remember |
| `agent/rag.py`, `agent/bm25.py`, `agent/reranker.py`, `agent/embeddings.py` | Retrieval |
| `agent/llm.py`, `agent/router.py`, `agent/gateway.py`, `agent/usage.py` | Model pools, the gateway client, the direct path, budgets |
| `cloudflare/gateway/` | The model gateway Worker, its budget script and its routes |
| `agent/guard.py`, `agent/scope.py`, `agent/grounding.py`, `agent/judge.py` | Guards, the meaning gate, the grounding check, the judge |
| `agent/memory.py`, `agent/pages.py` | Memory; the site's pages, page moves and links |
| `agent/prompts.py` | Every prompt |
| `evals/` | Every eval and the baseline |
| `.github/workflows/agent.yml` | CI |
| `docs/handoff/RAG-PIPELINE.md`, `docs/handoff/OPEN-PROBLEMS.md` | The engineering notes this page is drawn from |
