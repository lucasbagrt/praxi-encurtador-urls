#!/usr/bin/env python3
"""parse_gatling.py — converte o simulation.log do Gatling no JSON de score do Praxi.

Output schema (em stdout, uma única linha):
    {
      "submission_id": null,
      "success": true|false,
      "functionality_score": 0..100,
      "performance_score": 0..100,
      "failure_reason": null|str
    }

O `simulation.log` do Gatling 3.x é TSV. Linhas que importam:

    REQUEST  <scenario>  <userId>  <requestName>  <startTs>  <endTs>  <status:OK|KO>  <message>

Calculamos:
- OKs e KOs totais → functionality_score = 100 * OK / (OK + KO)
- p99 de latência (endTs - startTs) das requests com requestName=="r-redirect" → latency_score
- RPS médio durante a janela "steady" (segundo 30..120 do início do teste) → throughput_score
- Hard fail: se audit_count divergir > 0.5% de #POSTs com OK em /shorten

Stderr aceita logs de debug; stdout deve conter UMA linha JSON.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import defaultdict
from typing import Iterable


def percentile(samples: list[int], p: float) -> int:
    if not samples:
        return 0
    samples_sorted = sorted(samples)
    k = (len(samples_sorted) - 1) * (p / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return samples_sorted[int(k)]
    return int(samples_sorted[f] + (samples_sorted[c] - samples_sorted[f]) * (k - f))


def parse_simulation_log(path: str) -> dict:
    oks = 0
    kos = 0
    redirect_latencies_ms: list[int] = []
    posts_201 = 0
    rps_buckets: dict[int, int] = defaultdict(int)
    test_start_ts: int | None = None

    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        for raw in fh:
            parts = raw.rstrip("\n").split("\t")
            if not parts or parts[0] != "REQUEST":
                continue
            # REQUEST  scenario  userId  requestName  startTs  endTs  status  message?
            try:
                request_name = parts[3]
                start_ts = int(parts[4])
                end_ts = int(parts[5])
                status = parts[6]
            except (IndexError, ValueError):
                continue

            if test_start_ts is None or start_ts < test_start_ts:
                test_start_ts = start_ts

            if status == "OK":
                oks += 1
                if request_name == "shorten":
                    posts_201 += 1
                if request_name == "r-redirect":
                    redirect_latencies_ms.append(end_ts - start_ts)
                # Bucket por segundo desde o start
                if test_start_ts is not None:
                    bucket = (start_ts - test_start_ts) // 1000
                    rps_buckets[bucket] += 1
            elif status == "KO":
                kos += 1

    return {
        "oks": oks,
        "kos": kos,
        "redirect_latencies_ms": redirect_latencies_ms,
        "posts_201": posts_201,
        "rps_buckets": rps_buckets,
    }


def latency_score(p99_ms: int) -> float:
    # p99 ≤ 50 ms → 100
    # p99 ≥ 500 ms → 0
    # entre, linear
    if p99_ms <= 50:
        return 100.0
    if p99_ms >= 500:
        return 0.0
    return 100.0 * (500 - p99_ms) / 450.0


def throughput_score(rps_avg: float) -> float:
    # ≥ 1000 → 100
    # ≤ 500 → 0
    # entre, linear
    if rps_avg >= 1000:
        return 100.0
    if rps_avg <= 500:
        return 0.0
    return 100.0 * (rps_avg - 500) / 500.0


def steady_avg_rps(rps_buckets: dict[int, int]) -> float:
    # Steady = segundos 30 a 120 (90s) do início
    samples = [rps_buckets.get(s, 0) for s in range(30, 120)]
    if not samples:
        return 0.0
    return sum(samples) / len(samples)


def main(argv: Iterable[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--simulation-log", required=True)
    parser.add_argument("--audit-count", type=int, default=0,
                        help="Result of GET /admin/contagem-codes after the run")
    parser.add_argument("--submission-id", default=None,
                        help="Filled by the platform's K8s runner via env var; null in local runs")
    args = parser.parse_args(list(argv))

    try:
        m = parse_simulation_log(args.simulation_log)
    except FileNotFoundError:
        out = {
            "submission_id": args.submission_id,
            "success": False,
            "functionality_score": 0,
            "performance_score": 0,
            "failure_reason": "simulation_log_missing",
        }
        print(json.dumps(out))
        return 1

    total = m["oks"] + m["kos"]
    func = 100.0 * m["oks"] / total if total else 0.0
    p99 = percentile(m["redirect_latencies_ms"], 99.0)
    rps_avg = steady_avg_rps(m["rps_buckets"])
    perf = 0.7 * latency_score(p99) + 0.3 * throughput_score(rps_avg)

    # Hard-fail audit
    audit_drift = 0.0
    failure_reason: str | None = None
    success = True
    if m["posts_201"] > 0:
        audit_drift = abs(m["posts_201"] - args.audit_count) / m["posts_201"]
        if audit_drift > 0.005:
            success = False
            failure_reason = (
                f"contagem_codes drift {audit_drift*100:.2f}% "
                f"(posts_201={m['posts_201']}, audit={args.audit_count})"
            )
            func /= 2
            perf /= 2
    elif total > 0 and m["kos"] == total:
        # 100% KO usually means template ainda em 501 — não é "falha de auditoria"
        success = False
        failure_reason = "all_requests_failed (likely template stub returning 501)"

    sys.stderr.write(
        f"  oks={m['oks']} kos={m['kos']} posts_201={m['posts_201']} "
        f"audit={args.audit_count} drift={audit_drift*100:.2f}% "
        f"p99={p99}ms rps_avg={rps_avg:.1f}\n"
    )

    out = {
        "submission_id": args.submission_id,
        "success": success,
        "functionality_score": round(func),
        "performance_score": round(perf),
        "failure_reason": failure_reason,
    }
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
