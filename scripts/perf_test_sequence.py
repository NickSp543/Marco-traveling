"""
Fire a fixed sequence of trip-planning prompts at the running backend and
report end-to-end latency for each. Timing detail is captured server-side in
logs/timings.jsonl (analyze with scripts/analyze_timings.py).

Usage:
    python scripts/perf_test_sequence.py [BASE_URL]

Requires the backend running (uvicorn src.api.main:app).
"""

import sys
import time
import uuid

import httpx

BASE_URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8000"

# Distinct destinations/budgets so the semantic cache does not short-circuit them.
PROMPTS = [
    "Plan a 5-day trip to Paris budget $3000 from TLV Israeli passport",
    "Plan a 4-day trip to London budget $2500 from JFK US passport",
    "Plan a 6-day trip to Tokyo budget $5000 from LHR UK passport",
    "Plan a 3-day trip to Berlin budget $1800 from TLV Israeli passport",
    "Plan a 7-day trip to New York budget $4000 from LHR UK passport",
]


def run_prompt(client: httpx.Client, session_id: str, message: str) -> tuple[float, str]:
    start = time.perf_counter()
    status = "ok"
    url = f"{BASE_URL}/chat/stream/{session_id}"
    try:
        with client.stream("GET", url, params={"message": message}, timeout=180.0) as resp:
            resp.raise_for_status()
            for _line in resp.iter_lines():
                pass  # drain the SSE stream to completion
    except Exception as exc:
        status = f"ERROR: {type(exc).__name__}: {exc}"
    return (time.perf_counter() - start), status


def main() -> None:
    print(f"Target: {BASE_URL}")
    try:
        h = httpx.get(f"{BASE_URL}/", timeout=5.0)
        print(f"Health: {h.json()}")
    except Exception as exc:
        print(f"Backend not reachable: {exc}")
        sys.exit(1)

    results = []
    with httpx.Client() as client:
        for i, prompt in enumerate(PROMPTS, 1):
            session_id = f"perf_{uuid.uuid4().hex[:8]}"
            print(f"\n[{i}/{len(PROMPTS)}] {prompt[:60]}...")
            elapsed, status = run_prompt(client, session_id, prompt)
            print(f"      -> {elapsed:.2f}s  ({status})")
            results.append((prompt, elapsed, status))

    print("\n" + "=" * 70)
    print("END-TO-END SUMMARY")
    print("=" * 70)
    oks = [e for _p, e, s in results if s == "ok"]
    for prompt, elapsed, status in results:
        flag = "" if status == "ok" else f"  [{status}]"
        print(f"  {elapsed:6.2f}s  {prompt[:55]}{flag}")
    if oks:
        print("-" * 70)
        print(f"  mean {sum(oks)/len(oks):.2f}s   min {min(oks):.2f}s   max {max(oks):.2f}s   "
              f"({len(oks)}/{len(results)} ok)")


if __name__ == "__main__":
    main()
