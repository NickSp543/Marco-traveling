"""
Aggregate logs/timings.jsonl into a per-label performance report.

Usage:
    python scripts/analyze_timings.py            # full history
    python scripts/analyze_timings.py --since N   # only the last N requests

For each timing label it prints count, mean, min, max, and total ms, sorted by
total time descending so the biggest contributors surface first. It also prints
a per-request breakdown for the most recent requests.
"""

import argparse
import json
from collections import defaultdict, OrderedDict
from pathlib import Path

LOG = Path(__file__).parent.parent / "logs" / "timings.jsonl"


def _load() -> list[dict]:
    if not LOG.exists():
        print(f"No timing log at {LOG}")
        return []
    rows = []
    for line in LOG.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return rows


def _fmt(ms: float) -> str:
    return f"{ms/1000:.2f}s" if ms >= 1000 else f"{ms:.0f}ms"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--since", type=int, default=0,
                    help="Only analyze the last N requests (by request_id).")
    args = ap.parse_args()

    rows = _load()
    if not rows:
        return

    # Preserve request order of first appearance.
    req_order = list(OrderedDict((r["request_id"], None) for r in rows).keys())
    if args.since > 0:
        keep = set(req_order[-args.since:])
        rows = [r for r in rows if r["request_id"] in keep]
        req_order = [r for r in req_order if r in keep]

    # ── Aggregate by label ───────────────────────────────────────────────────
    agg: dict[str, list[float]] = defaultdict(list)
    for r in rows:
        agg[r["label"]].append(r["duration_ms"])

    print("\n" + "=" * 78)
    print(f"TIMING REPORT — {len(req_order)} request(s), {len(rows)} events")
    print("=" * 78)
    print(f"{'label':<34}{'n':>4}{'mean':>10}{'min':>9}{'max':>9}{'total':>10}")
    print("-" * 78)
    for label, vals in sorted(agg.items(), key=lambda kv: -sum(kv[1])):
        n = len(vals)
        print(f"{label:<34}{n:>4}{_fmt(sum(vals)/n):>10}"
              f"{_fmt(min(vals)):>9}{_fmt(max(vals)):>9}{_fmt(sum(vals)):>10}")

    # ── Per-request breakdown (last 5) ───────────────────────────────────────
    print("\n" + "=" * 78)
    print("PER-REQUEST BREAKDOWN (most recent 5)")
    print("=" * 78)
    by_req: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        by_req[r["request_id"]].append(r)

    for req in req_order[-5:]:
        events = by_req[req]
        total = next((e["duration_ms"] for e in events if e["label"] == "request.total"), None)
        label_txt = events[0].get("request_label", "")[:60]
        head = f"\n* {req}"
        if total is not None:
            head += f"  —  TOTAL {_fmt(total)}"
        print(head)
        print(f"  query: {label_txt}")
        for e in sorted(events, key=lambda x: -x["duration_ms"]):
            if e["label"] == "request.total":
                continue
            print(f"    {e['label']:<34}{_fmt(e['duration_ms']):>10}")


if __name__ == "__main__":
    main()
