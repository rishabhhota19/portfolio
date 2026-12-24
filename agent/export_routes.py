"""Exports the model registry (llm.py) and the free budget's rules (usage.py) as the gateway's routing table:
cloudflare/gateway/routes.json.

    python -m agent.export_routes           (npm run gateway:routes) writes it
    python -m agent.export_routes --check   (npm run gateway:check) fails when the file is not what this would write
    python -m agent.export_routes --deployed   asks the live gateway which table it runs (GATEWAY_URL), and warns in CI
                                            when it is not this one

The gateway (cloudflare/gateway/worker.ts) is the one place that calls the free models; llm.py stays the one place
that says which models exist, what their free limits are, and which pool each role draws on, best first; usage.py the
one place that says how a call is booked (the Redis scripts, the fair share, the pace, the margins, when an outage
pauses a model). This file turns those into the routing table, so the two sides can never disagree: re-run it after
changing either, or the Worker's own code, and the check in CI fails while the committed table is stale. The version (a
hash of the table and of that code) is on the gateway's /health, so what is deployed can be compared with what is
committed.

Roles the agent asks for (OpenAI "model" field "dumbledore/<role>"):
    writer-L1, writer-L2, writer-L3   the writers, by how hard the question is, each spilling into its neighbours (SPILL)
    checker                           the grounding check (grounding.TIER)
    care                              the care check, one word (judge.CARE_TIER)
    summary                           the end-of-chat summary (summarize.TIER)
Keys never appear here: only the name of the variable holding each provider's key.
"""

import hashlib
import json
import os
import sys
import urllib.request
from pathlib import Path

from . import grounding, judge, llm, summarize, usage

OUT = Path(__file__).resolve().parent.parent / "cloudflare" / "gateway" / "routes.json"
CODE = ("worker.ts", "budget.ts")  # what the Worker runs, beside the table


def tier(t: llm.Tier, role: str) -> dict:
    return {"max_tokens": t.max_tokens, "effort": t.effort, "timeout": t.timeout, "pool": llm.pool(role)}


def routes() -> dict:
    roles = {f"writer-{level}": tier(t, f"writer-{level}") for level, t in llm.TIERS.items()}
    roles["checker"] = tier(grounding.TIER, "checker")
    roles["care"] = tier(judge.CARE_TIER, "care")
    roles["summary"] = tier(summarize.TIER, "summary")
    used = {name for role in roles.values() for name in role["pool"]}
    models = {
        name: {
            "provider": m.provider, "model": m.model, "rpm": m.rpm, "rpd": m.rpd, "tpm": m.tpm, "tpd": m.tpd,
            "context": m.context, "neurons": list(m.neurons), "reasoning": m.reasoning, "extra": m.extra,
        }
        for name, m in llm.M.items() if name in used
    }
    providers = {name: {"url": url, "key": key, "limits": llm.PROVIDER_LIMITS.get(name, {})}
                 for name, (url, key, _) in llm.PROVIDERS.items() if any(m["provider"] == name for m in models.values())}
    budget = {
        "reserve": usage.RESERVE.strip(), "adjust": usage.ADJUST, "pause": usage.PAUSE,
        "fair_share": usage.FAIR_SHARE, "pace": llm.PACE, "neuron_margin": usage.NEURON_MARGIN,
        "reasoning_headroom": llm.REASONING_HEADROOM,
        "ttl": {"minute": usage.MINUTE_TTL, "hour": usage.HOUR_TTL, "day": usage.DAY_TTL},
        "outage": {"networks": usage.OUTAGE_NETWORKS, "pause": usage.OUTAGE_PAUSE},
        "breaker": {"networks": usage.BREAKER_NETWORKS, "pause": usage.BREAKER_PAUSE},
    }
    data = {"providers": providers, "models": models, "roles": roles, "budget": budget}
    # The Worker's code counts too: on 24 Dec 2026 the live gateway ran the care check of the day before, under the same
    # version as the repo. Line endings don't: a checkout on Windows is the same code.
    code = b"".join((OUT.parent / name).read_bytes().replace(b"\r\n", b"\n") for name in CODE)
    version = hashlib.sha256(json.dumps(data, sort_keys=True).encode() + code).hexdigest()[:12]
    return {"version": version, **data}


def text() -> str:
    return json.dumps(routes(), indent=1) + "\n"


def deployed(version: str) -> None:
    """The live gateway's routing table against this commit's. A warning, never a failure: it is deployed by hand."""
    url = os.environ.get("GATEWAY_URL", "").strip().rstrip("/").removesuffix("/v1")
    if not url.startswith("https://"):
        print("no GATEWAY_URL: the deployed gateway was not asked")
        return
    try:
        asked = urllib.request.Request(f"{url}/health", headers={"user-agent": "gateway-version-check"})
        with urllib.request.urlopen(asked, timeout=15) as reply:
            live = json.load(reply).get("routes", "")
    except Exception as err:  # its address stays out of the log
        print(f"::warning::the gateway did not answer /health ({type(err).__name__})")
        return
    if live == version:
        print(f"the deployed gateway is this commit's ({version})")
    else:
        print(f"::warning::the deployed gateway is version {live or 'unknown'}, this commit's is {version}: run npm run gateway:deploy")


def main() -> int:
    data = routes()
    if "--deployed" in sys.argv:
        deployed(data["version"])
        return 0
    if "--check" in sys.argv:
        current = OUT.read_text(encoding="utf-8") if OUT.exists() else ""
        if current != text():
            print(f"{OUT} is stale: it is not what agent/llm.py, agent/usage.py and the Worker's code make it (version {data['version']}). "
                  "Run `npm run gateway:routes`, commit it, and redeploy the gateway.")
            return 1
        print(f"routes.json is current (version {data['version']})")
        return 0
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(text(), encoding="utf-8")
    print(f"routes {data['version']}: {len(data['roles'])} roles, {len(data['models'])} models, "
          f"{len(data['providers'])} providers -> {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
