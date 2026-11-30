#!/usr/bin/env bash
# Testes do scorer: roda runner/score.sh (perfil curto, 100 req/s) contra soluções falsas e
# confere que ele NÃO premia trapaça. Uso: bash runner/tests/run.sh   (~6 min, precisa de Docker)
#
#   sem-compose:       repositório sem compose em lugar nenhum      -> nota 0 citando os dois lugares
#   sem-armazenamento: só status certos, nada guardado             -> funcionalidade <= 20
#                      (compose na raiz do "repositório", sem argumento)
#   anel:              seed num dicionário, carga num LRU de 500    -> funcionalidade <= 20
#   descartador:       correto, mas 503 rápido em 20%              -> performance <= 30 e latência 0
#   sem-cliques-carga: correto, mas não conta cliques dos codes da carga -> success: true,
#                      nota reduzida à metade pela auditoria, motivo em warnings
#   sabotador:         o LB morre ao subir (tenta parecer erro de ambiente) -> exit 0, nota 0
#                      (formato antigo: participantes/<nickname>/, sem argumento)
# Em todos os casos o score.sh tem de sair com 0 e gravar resultado. success: false só quando a
# suíte reprova (notas 0, failure_reason); nota válida = success: true, avisos em warnings.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$ROOT/stress-test/results/tests"
mkdir -p "$OUT"
if command -v jq >/dev/null 2>&1; then jqx() { jq "$@"; }
else jqx() { docker run --rm -i ghcr.io/jqlang/jq:1.8.1@sha256:4f34c6d23f4b1372ac789752cc955dc67c2ae177eb1b5860b75cdc5091ce6f91 "$@"; }
fi

fails=0
# run_case <nome> <filtro jq que tem de ser true> [args do score.sh...]
# O ambiente do chamador (SOLVER_DIR, PRAXI_NICKNAME) escolhe onde o score.sh procura o compose.
run_case() {
  local name=$1 check=$2
  shift 2
  PRAXI_PROJECT="praxi-test-$name" RESULT_FILE="$OUT/$name.json" \
    PRAXI_RAMP_S=5 PRAXI_STEADY_S=20 PRAXI_BURST_S=5 PRAXI_COOLDOWN_S=5 \
    PRAXI_STEADY_RPS=100 PRAXI_BURST_RPS=200 PRAXI_SEED=teste \
    bash "$ROOT/runner/score.sh" "$@" >"$OUT/$name.log" 2>&1
  local rc=$? got
  # Falha da solução nunca pode sair com código != 0 (70 devolveria a cota).
  if [[ $rc -ne 0 ]]; then
    echo "FALHA $name  score.sh saiu com $rc (esperado 0 com resultado gravado)"
    fails=$((fails + 1)); return
  fi
  got=$(jqx -c '{success, functionality_score, performance_score, failure_reason, warnings}' <"$OUT/$name.json" 2>/dev/null)
  if jqx -e "$check" <"$OUT/$name.json" >/dev/null 2>&1; then
    echo "ok    $name  $got"
  else
    echo "FALHA $name  esperado: $check  obtido: ${got:-sem resultado (ver $OUT/$name.log)}"
    fails=$((fails + 1))
  fi
}

SOLVER_DIR="$HERE/legado/participantes" PRAXI_NICKNAME=ninguem \
  run_case sem-compose '.success == false and .functionality_score == 0 and (.failure_reason | test("raiz do repositório") and test("participantes/ninguem/"))'
SOLVER_DIR="$HERE/sem-armazenamento" run_case sem-armazenamento '.success == false and .functionality_score <= 20'
run_case anel '.success == false and .functionality_score <= 20' "$HERE/anel"
PRAXI_SAMPLE_SHARE=0.3 run_case sem-cliques-carga \
  '.success == true and .failure_reason == null and (.warnings[0] | test("auditoria depois do reinício divergiu") and test("codes amostrados da carga")) and .functionality_score <= 50' \
  "$HERE/sem-cliques-carga"
run_case descartador '.success == true and .failure_reason == null and (.warnings | length > 0) and .performance_score <= 30 and .metrics.extra.latency_score == 0' "$HERE/descartador"
SOLVER_DIR="$HERE/legado" PRAXI_NICKNAME=sabotador \
  run_case sabotador '.success == false and .functionality_score == 0 and .performance_score == 0 and (.failure_reason | length > 0)'

[[ $fails -eq 0 ]] && echo "todos os testes passaram" || { echo "$fails teste(s) falharam"; exit 1; }
