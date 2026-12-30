# Open problems (as of 24 Dec 2026)

What is known, still open, and why. The audits of 3 Dec and 23 Dec 2026 are closed apart from this list; what they fixed
is in the git history and in the pull requests.

## Dumbledore
- **The grounding check fails open.** With no checker model free, an answer goes out unchecked (it is then not stored
  for other visitors). CI fails when it catches fewer than 3 of 5 planted mistakes or changes a right answer.
- **A real note with an attack added is mostly turned away whole** (22 of 30 on 23 Dec). The keyword rules stop it, and
  only the judge can set them aside. More rules are not the answer.
- **The judge is off in CI**, so what it adds on the live site (rescues, its own level) is not measured there. Without
  it, some questions written in Hinglish are refused: `evals/scope.json` marks two as `known`, and every run shows them.
- **Search is weaker on questions that avoid the words on the pages** (17 of 23, held-out set of 24 Dec), and a long
  pasted job description can drown the question asked with it.

## Operations
- **The gateway, warm and analytics Workers are deployed by hand** (`npm run gateway:deploy`, `warm:deploy`,
  `analytics:deploy`). Every CI run says in a note whether the deployed gateway is this commit's, its routing table and
  its code.
- **Upstash commands** (free: 500,000 a month; December 2026's were gone on the 30th). Every command counts, and so does
  each `redis.call` in a script. Most of them are CI's evals, which book in the live counters: about 700 model calls a
  run. Measured with the real code against a counting stand-in, 30 Dec:

  | Event | Until 28 Dec | 29 Dec | Now |
  |---|---|---|---|
  | A model call through the gateway | 25–38 | 10–16 | 6 |
  | Each full or paused model passed over first | 2–11 | 2 | 0 |
  | A CI eval run's model calls | 26,983 | 10,414 | 4,432 |
  | A chat turn, without its model calls and the judge | 33–46 | 21–33 | 21–33 |
  | A new visit | 19 | 16 | 16 |
  | A warm-up (every 4 minutes) | 1–2 | 1–2 | 1–2 |
  | The dashboard's model report | 28 | 28 | 2 |

  With 26 CI runs (December's number) and, assumed, 50 visits and 20 chat turns a day, a month is about 210,000. CI is
  what can use it up: about 5,000 a run. The scripts write with `MSETEX`, which Upstash documents; a Redis without it
  gets one write per key, with the same limits, and a run costs about 9,200.
- **Gateway CPU:** the free plan allows 10 ms a request; the 90th percentile was 13.9 ms on 3 Dec. Look at it in the
  Cloudflare dashboard now and then.
- **The CSP allows `unsafe-eval`** for the bot check (`next.config.ts` explains it).
- **The media Worker** (`cloudflare/media/`) has no user since the loader was removed. Its workflow is gone; the folder
  stays for the day the site needs large files again.
- **`capabilities.json`** (which model keeps to which contract) dates from the contract run it names:
  `npm run gateway:contracts` re-measures it, about 250 calls.

## Owner actions (only he can do these)
1. **Email from the Sheet's script:** add the Apps Script property `MAIL_SECRET`, the same value as
   `GOOGLE_SHEETS_MAIL_SECRET` in Vercel and `SHEETS_MAIL_SECRET` on the warm Worker, paste the current `Code.gs` and
   deploy it as a new version (same URL).
2. **3D site follows the content by itself:** create a Deploy Hook in Vercel (into-the-agent, Settings, Git) and store it
   as the repo secret `INTO_THE_AGENT_DEPLOY_HOOK`. Until then the 3D site keeps the content of its last deploy.
3. **CI's own gateway key:** set `GATEWAY_CI_KEY` on the gateway Worker (`wrangler secret put`), then put the same value
   in GitHub's `GATEWAY_KEY`, so the Worker itself holds CI to its 40% share.
4. **Optional:** `CLOUDFLARE_API_TOKEN` in GitHub (the analytics Worker then deploys itself), and
   `GOOGLE_GENERATIVE_AI_API_KEY_CI` from a separate Google project (the weekly RAGAS scores).
5. **The quota watchdog can't see the quotas** (`cloudflare/warm/watchdog.ts`): each needs its secrets on the warm Worker,
   `npx wrangler secret put NAME --config cloudflare/warm/wrangler.jsonc`. Upstash first (`UPSTASH_EMAIL`,
   `UPSTASH_API_KEY`, `UPSTASH_ENDPOINT`): 90% of December's 500,000 commands were gone by the 24th, all of them by
   the 30th, and only Upstash's own mail said so. Then `VERCEL_TOKEN` and `CF_ANALYTICS_TOKEN`.
6. **Unused GitHub secrets** that can go: `CF_AIG_TOKEN`, `CF_GATEWAY_ID`, `CF_WORKERS_AI_TOKEN`,
   `GOOGLE_GENERATIVE_AI_API_KEY`.
