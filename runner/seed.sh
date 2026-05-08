#!/usr/bin/env bash
# seed.sh — gera 200 POSTs serializados em /shorten para popular o banco do solver,
# salvando os pares (code, url) em stress-test/simulations/shortener/data/seed.csv.
#
# Esses codes são consumidos pelas fases de redirect (/r/:code) e stats (/stats/:code)
# da simulação Gatling.
#
# Se a API ainda retorna 501 (template em branco), seed.csv é criado vazio com header
# apenas — a simulação detecta e usa um code dummy "__missing__".
#
# Uso:  bash runner/seed.sh <base_url>
#
# Exemplos:
#   bash runner/seed.sh http://localhost:9999

set -euo pipefail

BASE_URL="${1:-http://localhost:9999}"
SEED_FILE="stress-test/simulations/shortener/data/seed.csv"
URL_POOL="stress-test/simulations/shortener/data/url-pool.csv"
SEED_COUNT="${SEED_COUNT:-200}"

echo "→ Seeding ${SEED_COUNT} codes against ${BASE_URL}..."

mkdir -p "$(dirname "$SEED_FILE")"
echo "code,url" > "$SEED_FILE"

# Escolhe URLs aleatórias do pool (skip do header)
mapfile -t pool < <(tail -n +2 "$URL_POOL")
pool_size=${#pool[@]}

if [ "$pool_size" -eq 0 ]; then
  echo "✗ url-pool.csv is empty"
  exit 1
fi

success=0
failures=0
for i in $(seq 1 "$SEED_COUNT"); do
  url="${pool[$((RANDOM % pool_size))]}"
  payload=$(printf '{"url":"%s"}' "$url")

  response=$(curl -s -o /tmp/seed-body.$$ -w "%{http_code}" \
    -X POST \
    -H "Content-Type: application/json" \
    -d "$payload" \
    "${BASE_URL}/shorten" || echo "000")

  if [[ "$response" == "201" ]]; then
    # Tenta extrair "code" do body JSON (sem jq dependency: regex simples)
    code=$(grep -oE '"code"[[:space:]]*:[[:space:]]*"[^"]+"' /tmp/seed-body.$$ | sed -E 's/.*"([^"]+)"$/\1/' | head -n1)
    if [ -n "$code" ]; then
      printf '%s,"%s"\n' "$code" "$url" >> "$SEED_FILE"
      success=$((success + 1))
    else
      failures=$((failures + 1))
    fi
  else
    failures=$((failures + 1))
  fi

  rm -f /tmp/seed-body.$$
done

echo "  ✓ ${success} codes seeded → ${SEED_FILE}"
if [ "$failures" -gt 0 ]; then
  echo "  ⚠ ${failures} POSTs did not return 201 (template stub returns 501; expected during baseline)"
fi
