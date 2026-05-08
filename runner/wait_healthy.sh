#!/usr/bin/env bash
# wait_healthy.sh — polla GET /admin/contagem-codes até retornar 2xx, com timeout.
#
# Uso:  bash runner/wait_healthy.sh <base_url>
#
# Exemplos:
#   bash runner/wait_healthy.sh http://localhost:9999
#   bash runner/wait_healthy.sh http://nginx:9999
#
# Sai 0 quando saudável, 1 se não responder dentro do timeout.

set -euo pipefail

BASE_URL="${1:-http://localhost:9999}"
TIMEOUT_SECONDS="${TIMEOUT_SECONDS:-60}"

echo "→ Waiting for ${BASE_URL}/admin/contagem-codes (timeout ${TIMEOUT_SECONDS}s)..."

deadline=$(( $(date +%s) + TIMEOUT_SECONDS ))
attempt=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  attempt=$((attempt + 1))
  status=$(curl -s -o /dev/null -w "%{http_code}" --max-time 2 "${BASE_URL}/admin/contagem-codes" || echo "000")
  if [[ "$status" =~ ^2 ]]; then
    echo "✓ healthy after ${attempt} attempts (status ${status})"
    exit 0
  fi
  sleep 1
done

echo "✗ not healthy after ${TIMEOUT_SECONDS}s (last status ${status})"
exit 1
