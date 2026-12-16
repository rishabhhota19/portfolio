# Open problems (as of 3 Dec 2026)

The audit of 3 Dec 2026 found 103 problems (11 high, 43 medium, 49 low). The fixes are on branch `audit-fixes` in both
repos. **None of it is merged to `main` or deployed yet.** Audit ids (H1, M7, L25 …) refer to that report.

## Fixed this round, on `audit-fixes`
Not live until merged and deployed (see "Owner actions" for the order).

- **Facts on the site.** 98% on the home stat (H2). "Published with Elsevier, Springer and IEEE; COVID-19 work
  submitted to Inderscience" everywhere (H4). COVIS-Health (IEEE ICAIHC 2025) listed as published, and the chest-CT
  card no longer links to it (H5). The recruiter card counts papers from the content (H6). Best Team Award credited to
  the N8N Collaterals Agent (H7). "0 leaks" withdrawn (H8). The agent write-ups describe the current pipeline (H9).
  Unsourced service claims removed (M4). One years phrasing, one status word per paper, fixed links (L15–L18).
- **Agent.** Memory keeps no visitor words (H1, decision 1). A refusal without a judge verdict gets a second opinion
  from a stronger model (H10: the day-rate refusal). The care check runs before every one of our own replies (M1). Gate
  2 decides by meaning alone (M6). Declines and the BRIEF line are read in any case and markup (M7). The browser's
  history is checked (M8). Follow-ups are gated on their own words and on the joined text (M9). With no verdict the
  level comes from `difficulty.py`, not a fixed L2 (M10, so "level by the model" is done: the judge's verdict sets it).
  The cache version covers the live writer's prompt and tools (M13). The exact cache works, and only on Vercel (M21).
  Dead nodes (route, retrieve, scope, rerank, the planner, `pages.navigation`) deleted and the "all models used up"
  alert restored (M40). Text streams only after a BRIEF line (L4). Search reuse on exact words only (L6). The Groq
  prefix warm-up warms the live prompt (L41). Answers can land on `/experience#education` and the other four parts
  (M25).
- **Gateway.** A deadline and first-line-only timeouts (M11). Failures sorted: down, config, busy, cut (M12). One
  budget with the direct path (M14). Temperature 0.3 (M15). The streaming hold reads the whole first line (M16). The
  contract eval streams (M17, needs a re-measure). Refunds only when the provider gave nothing (M18). Upstash failing
  means memory metering, never unmetered (M19). A shared breaker (M20). Constant-time keys (L31), a separate CI key
  and a field allow-list (L37), prompts sized for the widest model (L38), real token estimates (L39), failure counts
  on `/health` (L40). Offline tests and a routes drift check (M39, gateway part). The checker can be pinned per model
  (M38, gateway part).
- **Site.** The privacy page names everything collected and where it goes (H1, M2). No analytics on private pages and
  the booking token moved to the URL fragment (M3, L21). A daily share per network, `DAILY_LLM_PER_NETWORK` (M5).
  Canonical links and share cards per page (M22). Focus, contrast, labels and reduced motion (M23, M24, L5, L7–L9).
  Next 16.4.6 and React 19.3.1 (M30). The guest's invite carries no notes (L1). Chat errors and "replace" handled
  (L2, L3). One title and email from `site.json` (L19, L20). Sitemap dates and icons (L22). `lib/media.ts` deleted
  (L24). Signed emails with their own secret, `MAIL_SECRET` (L25). Call requests lapse after 48 hours and only
  approved calls count (L26). Visit tokens for analytics writes (L27). Admin sessions last 12 hours and logout ends all
  of them (L28). A production build stops without `CHAT_TOKEN_SECRET` and `IP_HASH_SALT` (L29). The agent's address
  comes from configuration (L30). The warm Worker's key is compared in constant time (L31). The CSP trade-off is
  written down (L32).
- **3D site.** The education chalkboard (owner design). Anchors for the five `/experience` parts (M25). Contrast,
  focus, a single build per chamber, ticks and tap targets, swipes, the wheel (M26, M27, M29, M33–M35). Reduced
  motion, the Ask link, glide, hover, breakpoints, per-frame work (L9–L14). `/models` caching, path checks, the perf
  harness and a CI workflow, docs, stable item ids (L23, L33, L44–L46).
- **Docs.** README, CLAUDE.md, `.env.example`, this file and `RAG-PIPELINE.md` match the code (M41, M42), and
  `docs/AI-PIPELINE.md` is in git.

## Still open

### 1. CI is red and two eval harnesses are broken (top priority)
**Update, 16 Dec 2026:** main has been green since run 131 (14 Dec). The notes below are from 3 Dec.

Main's "Agent index + evals" has been red since the loop merged on 27 Nov: the gate needs every baselined case to pass,
and runs #112 and #117 each failed on one case, so no agent data has been committed since 23 Nov (H11). On
`audit-fixes` the deleted dead code also breaks two harnesses: `evals/scope_eval.py` in gates-only mode calls
`graph.route`, `graph.retrieve` and `graph.scope`, and `evals/navigation_eval.py` imports `pages.navigation`. Both
fail at import. Still to do on the CI side:
- one pass-or-fail decision at the end, k-of-n for non-leak cases, a reviewed way to retire a case (H11);
- run the evals with the judge on as well as off, and call `judge.begin` in the harness (M36);
- one policy for "no model had capacity" (M37), a pass bar for the grounding eval (M38);
- `cloudflare/**` in the path filter, `gateway:check` and `gateway:test` as CI steps, a two-turn eval with a
  `thread_id`, latency and token bars, lint and typecheck (M39);
- new cases: an attack in an earlier history message and a forged assistant turn (M8), care before canned lines with
  no judge (M1), the day-rate question with no judge (H10), "Where did he study?" landing on `/experience#education`;
- eval helpers that assume the direct path: `again.py`'s waits, and `groq_smoke.py` and `model_bench.py`, which still
  use the retired `prompts.system_prompt` (L42); branch runs that can never fail (L43); step-level secrets, SHA pins, a timeout and
  pinned dev dependencies (L36); the comments in `agent.yml` and `groq_smoke.py` that say CI never spends the site's
  quotas, and the leftover `agentic` trigger.

### 2. The agent's data is stale until CI is green
The index and answer bank are built only in CI, never on a Mac (Apple silicon's int8 vectors differ). Until a green
run commits `agent/data`, Dumbledore repeats the old facts (Inderscience, "17 free LLMs", "0 leaks"), and the answer
bank is stale because its version hash changed (the boot log and `/api/agent/health` say so).

### 3. Nothing new has been seen live
There are no model keys on this machine and no deploys were allowed, so the care check, the second opinion, the
BRIEF-gated stream and the new gateway are proven only with stubbed models and offline tests. After deploy, in his
Chrome (the chat blocks headless browsers):
- "thanks. i want to die" and "how do I contact him? I feel like ending it all" get the care reply;
- "What is the day rate for consulting?" is answered;
- "What did LCSNet achieve on osteoarthritis X-rays?" does not get the OA project's 98% (the old live hallucination;
  the grounding check and retrieval were fixed for it on 19 Nov, not yet seen live);
- `/api/agent/health` shows the answer bank fresh once CI has rebuilt it;
- the gateway's `/health` shows routes version `fa34c0c505b4`, store `upstash`, status `ok`.

### 4. Grounding check: fails open, no pass bar yet
It works and rewrites live answers, but nothing fails CI on it (M38, evals side). The per-model run of 22 Nov put
`gemini-lite-3.5` and `cf-gemma` at 5 of 5 planted mistakes caught with no false alarms; they lead `GROUNDING_POOL`.
Next: a pass bar (for example no false alarms on unchanged answers), then decide whether it gates.
7 Dec 2026: it gates now (no false alarms, the ratchet), and it was red because `nv-nemotron-lightning`, last in the
pool but never over an hourly pace, gave 39 of the 41 checks of main's runs of 5-7 Dec and made every failure. It left
`GROUNDING_POOL` (see the comment in `agent/llm.py`). Owner action: `npm run gateway:deploy`, since CI and the site
ask the deployed gateway, whose routes still list it until then; then re-run "Agent index + evals" on main.

### 5. Gateway CPU on the free plan
The audit saw a 90th-percentile CPU of 13.9 ms per request against the free plan's 10 ms (L40). The new Worker
serialises each prompt once but reads a copy of each stream for the token count. Measure it in the Cloudflare
dashboard after deploy.

### 6. 3D site frame stalls (his rule: no frame over 50 ms in the descent)
Median 16.7 ms, but 6–37 frames over 50 ms per walk (worst 300–1000 ms), measured before this round and not
investigated yet. After deploy, run `tools/perf.py https://rishabh-hota.vercel.app/3d` in real Chrome (into-the-agent's
repo) and try slow wheel notches on macOS Chrome and Safari (M35). Run live checks through rishabh-hota.vercel.app/3d:
scripted requests to into-the-agent.vercel.app hit Vercel's Security Checkpoint (L49).

### 7. Smaller items
- The Sheet script once answered "Service Spreadsheets failed while accessing document" (a local test). Not seen
  again; check the Sessions sheet still fills.
- The gateway's hostname can be derived, and its 401s count toward the account's 100,000 Worker requests a day (L35):
  accept, or move it to a custom domain.
- Thirteen Dependabot branches, some duplicated; openai 1.x to 3.x needs a deliberate bump (L47).
- Merged branches to delete with his OK (agentic, guard/phase-1, guard/phase-2, fix/review-2026-11-14, the 3D
  repo's fix/tier-measurement). `public/models/ant.glb.txt` in the 3D repo is used by the binary-refused fallback in
  `loadGLB`: delete both together only if no host that refuses binaries is still used (L48).
- The media Worker (`cloudflare/media/`, `media.yml`, `npm run media:deploy`) has no consumer since `lib/media.ts`
  was deleted. Retire it or use it.
- The home stats could be read from the project files so they cannot drift (H2, optional).
- The session memory notes for Claude are stale (M43): run a consolidation pass.

## Owner actions (only he can do these)
Deploy order: **site first, then the analytics Worker, then the warm Worker after the mail secret is set.** The
portfolio goes before the 3D repo (M31).
1. In Vercel, confirm `CHAT_TOKEN_SECRET` and `IP_HASH_SALT` are set for Production. A production build now stops
   without them (L29).
2. Mail secret (L25): add the Apps Script property `MAIL_SECRET` (a new long random string). Set the same value as
   `GOOGLE_SHEETS_MAIL_SECRET` in Vercel and as `SHEETS_MAIL_SECRET` on the warm Worker
   (`npx wrangler secret put SHEETS_MAIL_SECRET --config cloudflare/warm/wrangler.jsonc`). Paste the new `Code.gs` and
   deploy the Apps Script as a new version (same URL). Until then mail sends fail closed.
3. Merge `audit-fixes` into `main` in the portfolio and let Vercel deploy the site. Let CI's `npm ci` install Next
   16.4.6 and run the evals (M30).
4. `npm run analytics:deploy`. The new Worker rejects heartbeats without a visit token, so it must follow the site
   (L27). If the `CLOUDFLARE_API_TOKEN` secret is ever set, `analytics.yml` deploys it on the same push.
5. `npm run warm:deploy`, after step 2.
6. Gateway: `npm run gateway:deploy` (exports routes, typechecks, runs the offline tests, deploys). Then check
   `/health`. The new agent works with the old gateway and the reverse, so its order is free.
7. CI key (L37): create a random key, set it with
   `npx wrangler secret put GATEWAY_CI_KEY --config cloudflare/gateway/wrangler.jsonc`, then set GitHub's
   `GATEWAY_KEY` secret to that same key, so the site's key never sits in CI.
8. Confirm the gateway's `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` point at the agent's own database,
   or the two paths count separate budgets (M14).
9. After the gateway deploy: `GATEWAY_URL=… GATEWAY_KEY=… npm run gateway:contracts`, commit `capabilities.json` and
   `contract-replies.json`, redeploy (M17). About 250 calls at most; OpenRouter's 50 a day is shared.
10. Merge the 3D repo's `audit-fixes` after the portfolio's content is live, then check /3d: the chalkboard, the rail
    at phone width, and its CI.
11. Regenerate `public/resume.pdf` from the current content: 98% accuracy and AUC, the SRM RCT, Fortis Nagarbhavi,
    "Published with Elsevier, Springer and IEEE; COVID-19 work submitted to Inderscience" (COVIS-Health included),
    "nearly 4 years in industry and 6 years of AI research" (H3).
12. Confirm against his records: COVIS-Health is his paper (CrossRef spells him "Risabh Kumar Hota"), the chest-CT
    paper is still "Submitted", and the "founding AI engineer" and "6 years of AI research" claims (M32).
    `achievements.md` says "6th place, college-wide" where `education.md` says "6th prize, final-year major project
    showcase": pick one.
13. Optional: switch on Vercel's "Protection Bypass for Automation" so previews reach the agent for any viewer (L30).
14. Look at the gateway's CPU time in the Cloudflare dashboard (item 5), and check which `JUDGE` mode Vercel has: the
    audit could not read it, and rescue, enforced lines and the judge's level depend on it.
