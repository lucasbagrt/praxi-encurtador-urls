#!/usr/bin/env bash
# Testes do scorer: roda runner/score.sh (perfil curto, 100 req/s) contra soluções falsas e
# confere que ele NÃO premia trapaça. Uso: bash runner/tests/run.sh   (~3 min, precisa de Docker)
#
#   sem-armazenamento: só status certos, nada guardado  -> funcionalidade <= 20
#   descartador:       correto, mas 503 rápido em 20%   -> performance <= 30 e latência 0
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$ROOT/stress-test/results/tests"
mkdir -p "$OUT"
if command -v jq >/dev/null 2>&1; then jqx() { jq "$@"; }
else jqx() { docker run --rm -i ghcr.io/jqlang/jq:1.8.1@sha256:4f34c6d23f4b1372ac789752cc955dc67c2ae177eb1b5860b75cdc5091ce6f91 "$@"; }
fi

fails=0
run_case() {  # run_case <nome> <filtro jq que tem de ser true>
  local name=$1 check=$2
  PRAXI_PROJECT="praxi-test-$name" RESULT_FILE="$OUT/$name.json" \
    PRAXI_RAMP_S=5 PRAXI_STEADY_S=20 PRAXI_BURST_S=5 PRAXI_COOLDOWN_S=5 \
    PRAXI_STEADY_RPS=100 PRAXI_BURST_RPS=200 PRAXI_SEED=teste \
    bash "$ROOT/runner/score.sh" "$HERE/$name" >"$OUT/$name.log" 2>&1
  local got
  got=$(jqx -c '{functionality_score, performance_score, failure_reason}' <"$OUT/$name.json" 2>/dev/null)
  if jqx -e "$check" <"$OUT/$name.json" >/dev/null 2>&1; then
    echo "ok    $name  $got"
  else
    echo "FALHA $name  esperado: $check  obtido: ${got:-sem resultado (ver $OUT/$name.log)}"
    fails=$((fails + 1))
  fi
}

run_case sem-armazenamento '.functionality_score <= 20'
run_case descartador '.performance_score <= 30 and .metrics.extra.latency_score == 0'

[[ $fails -eq 0 ]] && echo "todos os testes passaram" || { echo "$fails teste(s) falharam"; exit 1; }
