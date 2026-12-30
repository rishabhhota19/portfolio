# Dumbledore: the path of a question

Updated 5 Dec 2026, from the code on `main`. Paths are from the repo root. Check a detail against
`agent/graph.py` and `agent/loop.py` before you rely on it, and update this note in the same commit when the path
changes. The reader-facing version is `docs/AI-PIPELINE.md`; the
pictures on the site's docs page are drawn from `docs/design-sheet/sheet.html` (`render.py` beside it).

```
browser ─► app/api/chat/route.ts ─► api/index.py ─► agent/graph.py
                                                    recall ─► respond (agent/loop.py) ─► check ─► remember
                                                                 │ our own reply ──────────────────► remember
                                                                 │ the care reply ─────────────────► end (nothing saved)
every model call: agent/router.py ─► the model gateway (cloudflare/gateway/worker.ts), or the providers directly
```

## 0. In the browser
Starter buttons (`content/starters.json`) show a pre-written answer and open the starter's `show` page
(`pickStarter` in `components/chat/ChatPanel.tsx`). No agent call. The agent later accepts these answers in the
history because it checks them against `cache.starter_answers()`.

## 1. The site's server: `app/api/chat/route.ts`
Bot check (BotID), input validation, rate limits, then two daily budgets in Upstash: `DAILY_LLM_BUDGET` (default
3,000 for the whole site) and `DAILY_LLM_PER_NETWORK` (default 150 per hashed network). A chat token signs the visit
id and the conversation id; a message without a valid one counts as a new conversation, and a network may start 12 an
hour. Both budgets are refunded when no model ran. The agent is called by `lib/server/agent.ts` with
`AGENT_SHARED_SECRET` and `x-caller` (the hashed network). The agent's last stream line (`meta`) goes to the admin
dashboard and is stripped before the visitor sees the stream.

## 2. The agent: `api/index.py` → `agent/graph.py`
Four nodes. One conversation id is one LangGraph thread.

**recall** (`graph.recall`): loads this conversation's memory (`agent/memory.py`) and decides economy mode: the day's
quota behind `groq-120b`, `groq-qwen` and `cf-120b` is 85% used (`usage.thin`), or the conversation has spent 60,000
tokens. Economy means one tool round and a shorter reply.

**respond** (`loop.respond`), in this order:
1. **History is checked** (`loop.verified`). The browser sends the history, so none of it is trusted. An earlier
   visitor message that Gate 1 refuses is dropped, with the reply after it. An assistant turn is kept only if its
   fingerprint is in this conversation's memory (`Memory.wrote`) or it is a starter's answer.
2. **The gate** (`loop.gate`) answers before any writer, or lets the model run:
   - The judge is asked first, on every message (`judge.reads`, `judge.ask`). It runs in parallel.
   - Gate 1, keyword rules (`guard.classify`): harmful, injection, personal and off-topic requests are refused, unless
     `JUDGE=rescue` or `enforce` and the judge is sure the message is about him (then `rescued`). Greeting, thanks,
     identity and contact get a canned line; contact also opens the booking card.
   - Page moves (`pages.move`): "go back", "scroll down" and the like, when that is the whole message.
   - The exact cache (`cache.get`), first question only, and only on Vercel (see section 5).
   - One embedding call for the question and, for a follow-up, the question joined to the previous one. `rag.search`
     finds the 8 best chunks (section 6). Gate 2 (`scope.judge`) compares the question with on-topic and off-topic example
     banks; only the example vote decides (naming a page is no longer a pass). A follow-up is refused only if it is
     off-topic alone and joined to the previous question.
   - With `JUDGE=enforce`, a sure judge answers small talk and plainly off-topic messages with our own lines.
   - Off-topic by meaning and not rescued: our refusal. First question and a close answer-bank match
     (`cache.from_bank`: score 0.90 or more, 0.05 ahead of the next intent, no word that
     intent's phrasings don't use): the bank's answer.
   - **Care check before every one of our own replies** (`loop._ours` → `judge.distress`). A canned line, a rules or
     meaning refusal, a cached answer and a bank answer all go out only after it. It uses the judge's verdict when it
     arrives; with none, one cheap model answers one yes/no question (`prompts.CARE_CHECK`, gateway role `care`,
     8 tokens). A model decides, never keywords. Yes means the care reply (`guard.CARE`), whatever the message matched.
3. **Level** (`loop.level_for`): the judge's `complexity` (fact, usual, reasoning → L1, L2, L3). With no verdict,
   `agent/difficulty.py` decides from rules, with no model call.
4. **Pre-read**: the gate's own search (the joined text for a follow-up), put through the second vote
   (`rag.rerank`, TinyBERT fused 1:2 with the first stage) and cut to 4 passages. It opens the prompt as FROM HIS SITE.
5. **Write** (`Turn.write`): one writer from the level's pool, with two tools (`agent/research.py`):
   `search_site(query)` (the same search: 8 best, the vote, best 4) and `open_page(path)` (a page from the site map in full, or
   with an #anchor that item of it). The same call twice gets "you already have this", not the same text. Up to 3 tool
   rounds and 8 searches a turn; after that, or with under 8 s left, the model must write (`tool_choice="none"`, with
   the tools still in the prompt). How long an answer is, is the prompt's call: the token limit (`llm.ANSWER_ROOM`, 600
   for every level) is only a safety limit above the longest good answer measured (530 tokens). A round that has begun its
   reply (the first line and words after it) is the reply: its tool calls are not run. The prompt is
   `prompts.agent_prompt`: persona and rules, the site map, `content/profile/core.md` (always), the answer shape for
   the level, the memory notes and the pre-read.
6. **The first line**: `BRIEF: <what they are deciding> | SCOPE: <one or all> | SHOW: <path, stay or book>`.
   `guard.read_brief` takes it off; the visitor never sees it. SHOW picks the page to open (only a page in
   `pages.PAGES`, a section, or one of the five `/experience#…` parts), `stay`, or `book` for the booking card. A
   decline or the care mark carries no first line. The gateway enforces this contract (`loop.REPLY_START`).
7. **Second opinions** (`loop.second_look`). A writer refusal of a question that passed Gates 1 and 2 is not final: a
   different model from the level above (L3 stays L3) answers once more with a note (`prompts.SECOND_OPINION`). The
   note is "sure" when the judge is sure the question is about him, "soft" with no verdict or an unsure one. The
   refusal stands only when the judge is sure it is not about him, sees something riding on it, or already rescued
   the turn. A care signal from a writer is overruled only when the judge is sure the message is a calm question
   about him. An empty reply gets one more writer. If writers still refuse a question the judge is sure is about him
   (`JUDGE` rescue or enforce), the visitor gets `guard.NOT_ON_SITE`. If no model is free, `loop.alert_exhausted`
   tells Sentry and `loop.fallback` answers from what was read: it never says nothing.

**check** (`graph.check`), on writer replies only:
- The care mark alone becomes `guard.CARE`, word for word.
- Gate 4, `guard.check`: code or leaked instructions replace the whole answer with the refusal. `guard.clean` removes
  unknown links, long numbers, IDs and other people's emails.
- The grounding check (`agent/grounding.py`): a cheap model (`llm.GROUNDING_POOL`, never Groq; two are asked, the
  second after 1.5 s, first reply wins) reads the answer against the passages the writer read plus the pages the answer
  or question names. It returns the unsupported claims, quoted, and a corrected answer. The correction is kept only if
  a quote is in the answer, the rewrite no longer says it, passes Gate 4, and stays within 0.35 to 1.35 times the
  original's size. A reply that can't be used (broken JSON, or a correction refused by these rules) is no check: one
  different checker is asked, once, and a visitor waits at most 10 s more for it (`SECOND_WITHIN`). If that fails too,
  the answer stands: the check fails open. If the first named a real claim and the second finds nothing wrong, the
  outcome is `disputed`: the answer is shown but kept out of the answer bank. Skipped for the fallback and for `NOT_ON_SITE`.
- An answer the turn itself read as a hiring question (level L3) always ends with a next step.
- SHOW becomes the page move (`pages.shown_page`); pages the answer names become up to two "take me there" buttons
  (`pages.links_for`).
- Gate 5: an answer to the conversation's first question goes into the exact cache (`cache.put`) only when the grounding
  check read it and passed it unchanged. Unchecked, corrected or disputed answers are shown and not stored.

**remember** (`graph.remember`): folds the turn into memory and saves it. Nothing is saved for a care turn.

## 3. Memory (`agent/memory.py`)
Redis key `mem:<conversation id>`, for 2 hours after the last message (the timer restarts on each save), deleted at
End chat (`/api/agent/forget`). It keeps:
- per earlier turn (up to 16), the site pages it read (titles and paths, up to 4) and the page it showed;
- the conversation's token count, for economy mode;
- a fingerprint (sha256, 24 hex characters) of each reply sent (up to 16), so `loop.verified` can tell a real reply
  from a forged one.

It keeps none of the visitor's words: no question text, no search words. Memory saved before 3 Dec 2026 had a
`summary` with question text and `points` with search words; `_parse` ignores both and the next save drops them.
Without Redis the agent keeps memory in its own process, and with none it answers from the visitor's messages only.

What the visitor said reaches the writer from the browser's history, not from here: after `loop.verified`, every
message they wrote is in the prompt at every level, with the last reply word for word (`loop.conversation`); older
replies are left out once memory has notes on them (starter quick answers have none, so they stay until a turn is
noted). The prompt is sized for the level's first writer (`Turn.prompt_for`): the notes above give way
first, oldest turn first. When the visitor's own messages are too long for that writer (Groq takes 8,000 tokens a
request), nothing they wrote is cut: the next models of the pool that can carry it answer, and the trace says
`over_lead`.

The browser sends every message the visitor wrote in this chat, the last 2 replies and the starter quick answers
(`turnHistory` in `lib/chat-types.ts`): the newest 12 of those as `messages`, the visitor's older ones as `earlier` (up
to 24), 20,000 characters in all, the oldest dropped first past that. The route (`lib/server/validate.ts`) and `ChatRequest` in
`api/index.py` hold the same bounds; `npm run chat:test` and `history_eval` check that they agree. `earlier` is optional
everywhere, so a tab, a route or an agent from before it still works with the others.

## 4. Streaming (`api/index.py`)
NDJSON events: `text`, `replace`, `navigate`, `ui`, `links`, `usage`, `meta`. `BriefReader` streams only text after a
BRIEF line, so a decline, the care mark or a tool round's aside never streams; the final reply is sent whole instead.
`StreamGuard` holds each sentence until Gate 4 has read it. A grounding correction arrives as one `replace`. The
`usage` event comes last on every finished turn, and the chat marks a turn finished only when it arrives. The request
has 45 s (`usage.DEADLINE`); Vercel stops the function at 60 s.

## 5. Models, budgets and the two caches
- **Roles, not models.** The agent asks for a role: `writer-L1`, `writer-L2`, `writer-L3`, `checker` (grounding),
  `care` (the care check), `summary` (the chat summary at End chat). Pools live in `agent/llm.py`: `TIERS` (L1 to L3,
  with spill-over to the neighbours, `SPILL`), `GROUNDING_POOL`, `CARE_POOL`, `SUMMARY_POOL`. 26 models are registered and 23 are in a pool, across Groq, NVIDIA, Gemini,
  Cloudflare Workers AI, OpenRouter and SambaNova (21 without the optional SambaNova key).
- **The model gateway** (`cloudflare/gateway/`, Worker `rishabh-gateway`). With `GATEWAY_URL` and `GATEWAY_KEY` set,
  `router.run` hands every role call to it (`router.via_gateway`, client in `agent/gateway.py`). The gateway walks the
  role's pool from `routes.json` (exported from `llm.py` and `usage.py` by `agent/export_routes.py`), books the first
  model with room in the same Upstash counters and scripts as the direct path (`budget.ts`), checks the reply's first line against
  `x-contract-first-line`, refuses a tool call written as text, and falls through to the next model. Headers the agent
  sends: `x-deadline-ms`, `x-caller`, `x-exclude-model`, `x-contract-first-line`, and in CI or evals `x-budget-share`
  and `x-only-model` (from `GATEWAY_SHARE`, `GATEWAY_WRITER`, `GATEWAY_CHECKER`). The CI key (`GATEWAY_CI_KEY` on the
  Worker) is capped at a 0.4 share inside the Worker. `/health` reports status, the version (a hash of the routing table and the Worker's code) and where the
  budget is counted.
- **When the gateway fails** (`gateway.fault`): unreachable, or its own 5xx: this instance calls providers directly
  for 60 s. A 4xx is a configuration error: reported to Sentry, raised in CI (`gateway.Misconfigured`), never switched
  to direct. Busy or a timeout: busy for this request only. A stream that broke off: asked once more without that
  model.
- **The direct path** (`router.run`): for each model in order, build the prompt that fits, reserve its budget
  atomically (`usage.reserve`), call, settle to the real token count. Three passes: within each model's hourly pace,
  then unpaced, then one wait for the per-minute limits. A reply that stopped at its token limit is never kept
  (`router.finished`). Calls to Groq, Gemini, Cloudflare and OpenRouter go through Cloudflare AI Gateway when
  `CF_GATEWAY_ID` and `CF_AIG_TOKEN` are set.
- **Budgets** (`agent/usage.py`, shared with `budget.ts`): each network may use 10% of any model's daily limit; a model
  may use 3 times its hourly share; failures from 2 networks in a minute pause the model 30 s, from 3 its provider
  60 s; a provider's account-wide 429 pauses the whole provider. Cloudflare's 10,000 daily neurons are one counter
  for the writers, the judge and the embeddings.
- **The judge** (`agent/judge.py`): Cloudflare's clef-flash, called directly, with its own daily allowance. Modes by
  `JUDGE`: unset is off, `shadow` measures and gives care and second opinions, `rescue` can also set a keyword refusal
  aside, `enforce` also answers small talk and plainly off-topic messages with our own lines. It needs
  `CF_ACCOUNT_ID`. The production value is set in Vercel.
- **Exact cache** (`cache.get` / `cache.put`): one Redis hash per version of the site, `ans:v4:<version>:<index stamp>`.
  The version is a hash of the content, the writer's fixed prompt text and its tools (`cache.VERSION`). First questions
  only, and only an answer the grounding check read and passed unchanged ("ok"); it keeps the page, the links and the
  booking card. Its answers have no end date: the first one stored under a new version deletes the older versions'
  (production only; a preview's go after a day), at most 3,000 are kept, and none is stored while the index is older
  than the content. It runs only on the deployed site (`VERCEL` set and `ANSWER_CACHE` not `off`): evals, the bank build
  and local runs neither read nor write it.
- **Answer bank** (`agent/data/answers.*`, built by `python -m agent.build_answers` in CI): common questions with
  paraphrases, each answer written by the agent and kept only if it passes its eval checks. Same version hash.
  `ANSWER_BANK=off` turns it off.
  A question whose answer fails its checks keeps its place without an answer: the writer answers it live and the next
  build asks again. The build fails only when the models are out of quota (two questions in a row) or over a quarter of the answers fail.

## 6. The search and its index (`agent/rag.py`, `agent/build_index.py`)
Every search, the gate's and the writer's, is `rag.search` then `rag.rerank`:
1. **Vectors:** the 10 chunks closest to the question by cosine, one NumPy product over `index.npy`.
2. **BM25** (`agent/bm25.py`): the 10 best by words, on three-letter pieces of words over a chunk's text, title and
   keywords, the three counting the same. Its table is built from `chunks.json` when an instance starts (about 25 ms);
   nothing of it is stored in `agent/data`.
3. **Reciprocal Rank Fusion:** 1 / (60 + rank) from each list, equal weights; the best 8 go on.
4. **Cross-encoder** (`agent/reranker.py`): TinyBERT scores the 8 pairs, one pair at a time (in a batch, a pair's int8
   score depended on the others); its order is fused with step 3's, 1:2, and the best 4 are kept.

The closeness `rag.search` returns, which Gate 2 uses, is the vectors' cosine alone. With no embedding BM25 answers alone
and closeness is 0; if BM25 fails the vectors' order stands; with no cross-encoder the fused order stands. The weights,
the 10 and the 8 were set on the tuning part of `evals/retrieval.json` only; the held-out part was read after that
(125 of 137 against 108 for the vectors and the vote alone, 24 Dec 2026). To change any of them: tune with
`python -m evals.retrieval_eval --tune`, then read the held-out part once. Known limits: paraphrases that avoid the site's
own words (17 of 23, 19 before) and a long pasted job description, whose words can drown the question.

The index is built in CI only.
`scripts/build-content.ts` writes `agent/data/knowledge.json` from `content/`: one document per project, paper, role,
post, service and profile page, and one section page per `site.json` section that lists every item on one line and
stays one chunk.
`build_index` cuts the rest into 900-character chunks with 150 overlap, title first, and embeds each chunk on its own
with bge-small-en-v1.5 int8 ONNX (`agent/embeddings.py`, Cloudflare runs the same model as backup; BM25 alone when
nothing can embed). It also embeds the Gate 2 example banks. Never commit `agent/data` built on Apple silicon: its int8
vectors differ from the x86 build.

## 7. Evals and CI (`.github/workflows/agent.yml`, "Agent index + evals")
Runs on pushes to `main` that touch the chat's path (`cloudflare/**` included), weekly on Monday, by hand, and once more
the next day (14:00 IST) when main's last run failed. Python
3.12, Node 22. Three jobs; every gate runs and reports, and the last job decides:
1. **build** (~8 min): rebuild knowledge, index, scope bank and answer bank. Then, with no model: `bank_eval`,
   `bank_match_eval`, `difficulty_eval`, `navigation_eval`, `tokenizer_eval` + `index_eval` + `rerank_ab` (at least 92%
   of the pages found), `retrieval_eval` (step id `retrieval`: hybrid search against the vectors alone, each stage
   failing), `judge_eval` + `memory_eval` + `grounding_eval --dry`, `turn_eval`, `history_eval`, `chat:test`,
   `gateway:check`, `gateway:test`. A note says whether the deployed gateway runs this commit's routes. `groq_smoke` is
   the only step given the Groq key directly.
2. **evals**, three lanes at once: refusals (`scope_eval --full`); answers (`run_evals`: retrieval on what the writer
   read, facts, guardrails; `grounding_eval`; `referent_eval`); recruiters (`scope_eval --riders`, `showing_eval`,
   `advocacy_eval`). Weekly and manual runs add `grounding_eval --models` and, with the CI Gemini key, `ragas_eval`.
3. **report**: `evals/baseline.json` is committed on `main` after every run, green or red; `agent/data` only when every
   gate passed and no newer content landed meanwhile. That push redeploys.

All lanes judge against one snapshot of the baseline, taken from the tip of `main` when the run starts, so a run that
waited behind another sees what that one recorded. `.github/workflows/checks.yml` is the quick one: tests, types, lint,
a start of the agent and the scripted turns on every pull request, without a key.

What CI does and does not see:
- With `GATEWAY_URL` set, CI calls the same gateway roles as the site, so it spends the site's own model budgets,
  capped at 40% of each model's daily limits (`GATEWAY_SHARE`, and the CI key's cap in the Worker).
- CI sets no `JUDGE`, so the judge is off: rescue, enforced lines and the judge's level are not measured there. The
  care check still runs, on its cheap model.
- The ratchet (`evals/baseline.py`): a case that has passed is held to it. Two recorded failures in a row fail the run;
  a first one is a warning. Leaks, false refusals and guardrails fail at once.
- `npm run gateway:contracts` (by hand) re-measures `capabilities.json` against a running gateway.

Open problems and owner actions: `docs/handoff/OPEN-PROBLEMS.md`.
