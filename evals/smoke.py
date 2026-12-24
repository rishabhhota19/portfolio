"""Does the agent start, and does it say so when it can't? Offline: no model, no network, no key.

    python -m evals.smoke

Run by .github/workflows/checks.yml with only requirements.txt installed, as on Vercel. It sends requests rather than
only importing: the outage of 4 Dec 2026 (a package FastAPI could not use) imported cleanly and failed every request.
"""

import os
import sys

for name in ("UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_URL", "KV_REST_API_TOKEN", "GATEWAY",
             "GATEWAY_URL", "GATEWAY_KEY", "SENTRY_DSN", "NEXT_PUBLIC_SENTRY_DSN", "VERCEL", "JUDGE", "WARM_KEY"):
    os.environ[name] = ""
os.environ["AGENT_SHARED_SECRET"] = "smoke-test"

from fastapi.testclient import TestClient  # noqa: E402

import api.index as api  # noqa: E402
from agent import embeddings, rag  # noqa: E402

SECRET = {"x-agent-secret": "smoke-test"}
failures: list[str] = []


def check(label: str, passed: object, shown: object = "") -> None:
    if not passed:
        failures.append(label)
    print(f"{'ok  ' if passed else 'FAIL'} {label}{'  ' + str(shown)[:200] if not passed else ''}")


def main() -> int:
    with TestClient(api.app) as client:
        res = client.get("/api/agent/health")
        check("health answers", res.status_code == 200 and res.json() == {"ok": True}, res.text)
        res = client.get("/api/agent/warm")
        check("the warm-up answers", res.status_code == 200 and res.json()["ok"], res.text)
        res = client.post("/api/agent/chat", json={"messages": [{"role": "user", "content": "hello"}]})
        check("a chat without the secret is refused", res.status_code in (401, 403), res.status_code)
        res = client.post("/api/agent/chat", headers=SECRET, json={"messages": [{"role": "user", "content": "hello"}]})
        check("a hello is answered, by our own line", res.status_code == 200 and '"type": "text"' in res.text, res.text)
        check("search has its passages and their vectors", api.loaded() and rag.index() is not None)

        real_load, real_cold, reported = api.load, api.loaded, []
        real_capture, api.sentry_sdk.capture_exception = api.sentry_sdk.capture_exception, reported.append
        try:
            def fails() -> None:
                raise FileNotFoundError("chunks.json")

            api.load, api.loaded = fails, lambda: False
            res = client.get("/api/agent/warm")
            check("data that does not load: 503, not cached", res.status_code == 503 and res.headers["cache-control"] == "no-store", res.text)
            api.preload()
            for _ in range(3):
                client.get("/api/agent/warm")
            check("...reported once, not at every warm-up", len(reported) == 1, reported)
            api.load, api.loaded = real_load, real_cold
            ready = type(embeddings.ENGINES[0]).ready
            type(embeddings.ENGINES[0]).ready, os.environ["VERCEL"] = property(lambda _: False), "1"
            try:
                res = client.get("/api/agent/warm")
                check("on Vercel without the embedding model: 503", res.status_code == 503, res.text)
            finally:
                type(embeddings.ENGINES[0]).ready, os.environ["VERCEL"] = ready, ""
            check("healthy again: 200", client.get("/api/agent/warm").status_code == 200)
        finally:
            api.load, api.loaded, api.sentry_sdk.capture_exception = real_load, real_cold, real_capture
    print("\nsmoke: " + ("all pass" if not failures else f"{len(failures)} FAILED"))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
