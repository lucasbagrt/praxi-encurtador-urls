#!/usr/bin/env bash
# score.sh — orquestrador do load test do Praxi · Encurtador de URLs.
#
# Uso:  bash runner/score.sh [participant_dir]
#
# Onde [participant_dir] é o caminho relativo (a partir da raiz do repo)
# para a pasta com o docker-compose.yml do solver. Default: participantes/_template.
#
# Etapas:
#   1. docker compose up -d (sobe o stack do solver)
#   2. wait_healthy.sh (polla até /admin/contagem-codes responder 2xx)
#   3. seed.sh (200 POSTs para popular codes)
#   4. Gatling em container (cenário ShortenerSimulation, 3 min)
#   5. parse_gatling.py (gera o JSON de score)
#   6. docker compose down -v (limpeza)
#
# Saída: uma única linha JSON em stdout com {functionality_score, performance_score, success, failure_reason}.
#
# Variáveis de ambiente opcionais:
#   TARGET_HOST_PORT  — porta exposta no host (default: 9999)
#   GATLING_IMAGE     — imagem docker do Gatling (default: denvazh/gatling:3.9.5)
#   SKIP_TEARDOWN     — set 1 para não derrubar containers no fim (debug)

set -euo pipefail

PARTICIPANT_DIR="${1:-participantes/_template}"
TARGET_HOST_PORT="${TARGET_HOST_PORT:-9999}"
GATLING_IMAGE="${GATLING_IMAGE:-denvazh/gatling:3.9.5}"
BASE_URL="http://localhost:${TARGET_HOST_PORT}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RESULTS_DIR="${REPO_ROOT}/stress-test/results"

cd "$REPO_ROOT"

if [ ! -f "${PARTICIPANT_DIR}/docker-compose.yml" ]; then
  echo "✗ ${PARTICIPANT_DIR}/docker-compose.yml not found" >&2
  exit 1
fi

cleanup() {
  if [ "${SKIP_TEARDOWN:-0}" != "1" ]; then
    echo "→ Tearing down ${PARTICIPANT_DIR}..." >&2
    docker compose -f "${PARTICIPANT_DIR}/docker-compose.yml" down -v --remove-orphans >&2 || true
  fi
}
trap cleanup EXIT

echo "→ Bringing up ${PARTICIPANT_DIR}..." >&2
docker compose -f "${PARTICIPANT_DIR}/docker-compose.yml" up -d --build >&2

bash "${REPO_ROOT}/runner/wait_healthy.sh" "$BASE_URL" >&2

bash "${REPO_ROOT}/runner/seed.sh" "$BASE_URL" >&2

mkdir -p "$RESULTS_DIR"
RUN_ID="run-$(date +%s)"

echo "→ Running Gatling (${GATLING_IMAGE})..." >&2
docker run --rm \
  --network host \
  -v "${REPO_ROOT}/stress-test:/opt/gatling/user-files:ro" \
  -v "${RESULTS_DIR}:/opt/gatling/results" \
  -e "TARGET_BASE_URL=${BASE_URL}" \
  "$GATLING_IMAGE" \
  -s shortener.ShortenerSimulation \
  -nr -rf "/opt/gatling/results/${RUN_ID}" >&2

# Encontra a subpasta do run mais recente (Gatling sufixa com timestamp aleatório)
RUN_OUTPUT=$(find "${RESULTS_DIR}/${RUN_ID}" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -n1)
if [ -z "$RUN_OUTPUT" ] || [ ! -f "${RUN_OUTPUT}/simulation.log" ]; then
  echo "✗ Gatling did not produce simulation.log" >&2
  echo '{"functionality_score":0,"performance_score":0,"success":false,"failure_reason":"gatling_no_output","submission_id":null}'
  exit 1
fi

echo "→ Auditing post-test count..." >&2
audit_count=$(curl -s --max-time 5 "${BASE_URL}/admin/contagem-codes" || echo "0")

# Emite o JSON final em stdout (única linha não-stderr da saída)
python3 "${REPO_ROOT}/runner/parse_gatling.py" \
  --simulation-log "${RUN_OUTPUT}/simulation.log" \
  --audit-count "$audit_count"
