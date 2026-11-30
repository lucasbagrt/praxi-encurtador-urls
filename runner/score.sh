#!/usr/bin/env bash
# score.sh: avalia uma solução do Praxi · Encurtador de URLs e grava o praxi-result.json.
#
# Uso:  bash runner/score.sh <pasta-do-participante>
#       (ou PRAXI_PARTICIPANT_DIR=<pasta> bash runner/score.sh)
#
# A pasta é a que contém o docker-compose.yml da solução (ex.: ../meu-repo/participantes/eu).
#
# Etapas:
#   1. docker compose config  -> verifica limites (<= 1,5 vCPU e 768 MB no total)
#   2. override gerado         -> cpuset da solução, sem portas publicadas no host
#   3. docker compose up -d --build
#   4. k6 (grafana/k6) na rede do compose: espera saúde, seed, carga de 3 min, auditoria
#   5. praxi-result.json em $RESULT_FILE (default: ./praxi-result.json na raiz da suíte)
#   6. docker compose down -v
#
# Sai 0 sempre que produziu um resultado (inclusive nota 0 por falha da solução);
# != 0 só em falha de infraestrutura (sem Docker, imagem do k6 indisponível...).
#
# Requisitos: bash, Docker com Compose >= 2.24. jq é opcional (sem ele, usa a imagem do jq).
# Variáveis: ver INSTRUCOES.md § "Parâmetros do scorer".

set -euo pipefail

K6_IMAGE="${PRAXI_K6_IMAGE:-grafana/k6:2.3.0@sha256:2dd4756ec6e14e62778916e1eb850108e4b499304c02df56760fa0bdb0fba0b8}"
JQ_IMAGE="ghcr.io/jqlang/jq:1.8.1@sha256:4f34c6d23f4b1372ac789752cc955dc67c2ae177eb1b5860b75cdc5091ce6f91"
MAX_CPUS="1.5"
MAX_MEM_BYTES=$((768 * 1024 * 1024))
LB_PORT=9999

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PARTICIPANT_DIR="${1:-${PRAXI_PARTICIPANT_DIR:-}}"
PROJECT="${PRAXI_PROJECT:-praxi-encurtador}"
RESULT_OUT="${RESULT_FILE:-$REPO_ROOT/praxi-result.json}"
WORK="$REPO_ROOT/stress-test/results/$PROJECT"

# Parâmetros da carga: lidos aqui e REMOVIDOS do ambiente antes de qualquer `docker compose`,
# para o compose do participante não conseguir interpolar ${PRAXI_SEED} e afins.
LOAD_VARS=(PRAXI_SEED PRAXI_SEED_COUNT PRAXI_RAMP_S PRAXI_STEADY_S PRAXI_BURST_S PRAXI_COOLDOWN_S
           PRAXI_STEADY_RPS PRAXI_BURST_RPS PRAXI_HEALTH_TIMEOUT_S PRAXI_PRE_VUS PRAXI_MAX_VUS
           PRAXI_REQUEST_TIMEOUT)
declare -A LOAD=()
for v in "${LOAD_VARS[@]}"; do
  if [[ -n "${!v:-}" ]]; then LOAD[$v]="${!v}"; fi
  unset "$v"
done
SOLVER_CPUSET="${PRAXI_SOLVER_CPUSET:-}"
LOADGEN_CPUSET="${PRAXI_LOADGEN_CPUSET:-}"
# A plataforma (runner) define SUBMISSION_ID; localmente ele não existe.
MODE=local; [[ -n "${SUBMISSION_ID:-}" ]] && MODE=official

log() { printf '[score] %s\n' "$*" >&2; }

# Git Bash/MSYS: não reescrever caminhos de contêiner (/tmp/...); caminhos do host vão por hostpath.
export MSYS_NO_PATHCONV=1
hostpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s' "$1"; fi; }

if command -v jq >/dev/null 2>&1; then jqx() { jq "$@"; }
else jqx() { docker run --rm -i "$JQ_IMAGE" "$@"; }
fi

write_result() {  # write_result <functionality> <performance> <failure_reason>
  mkdir -p "$(dirname "$RESULT_OUT")"
  jqx -n --argjson f "$1" --argjson p "$2" --arg r "$3" --arg mode "$MODE" \
    '{success: false, functionality_score: $f, performance_score: $p,
      failure_reason: ($r | .[0:500]), mode: $mode}' >"$RESULT_OUT.tmp"
  mv -f "$RESULT_OUT.tmp" "$RESULT_OUT"
  cat "$RESULT_OUT"
}
reject() { log "✗ $1"; write_result 0 0 "$1"; exit 0; }

[[ -n "$PARTICIPANT_DIR" ]] || { echo "uso: bash runner/score.sh <pasta-do-participante>" >&2; exit 2; }
docker info >/dev/null 2>&1 || { log "Docker não está acessível"; exit 1; }

COMPOSE_FILE=""
for f in docker-compose.yml docker-compose.yaml compose.yml compose.yaml; do
  [[ -f "$PARTICIPANT_DIR/$f" ]] && { COMPOSE_FILE="$PARTICIPANT_DIR/$f"; break; }
done
[[ -n "$COMPOSE_FILE" ]] || reject "docker-compose.yml não encontrado em ${PARTICIPANT_DIR#"$REPO_ROOT"/}"

rm -rf "$WORK" && mkdir -p "$WORK"
dc() { docker compose -p "$PROJECT" "$@"; }

# ---------------------------------------------------------------- 1. config + limites
if ! dc -f "$(hostpath "$COMPOSE_FILE")" config --format json >"$WORK/compose.json" 2>"$WORK/config.err"; then
  reject "docker compose config falhou: $(tail -c 300 "$WORK/config.err")"
fi

limits=$(jqx -r --argjson maxcpu "$MAX_CPUS" --argjson maxmem "$MAX_MEM_BYTES" '
  def n: if . == null then null else tonumber end;
  [ .services | to_entries[] | .key as $name | .value as $s
    | ($s.deploy.replicas // $s.scale // 1 | n) as $rep
    | { name: $name, rep: $rep,
        cpu: ($s.deploy.resources.limits.cpus // $s.cpus | n),
        mem: ($s.deploy.resources.limits.memory // $s.mem_limit | n) } ] as $svcs
  | ([ $svcs[] | select(.cpu == null or .cpu <= 0) | "serviço \(.name) sem limite de CPU (deploy.resources.limits.cpus)" ]
     + [ $svcs[] | select(.mem == null or .mem <= 0) | "serviço \(.name) sem limite de memória (deploy.resources.limits.memory)" ]) as $missing
  | ([ $svcs[] | (.cpu // 0) * .rep ] | add // 0) as $cpu
  | ([ $svcs[] | (.mem // 0) * .rep ] | add // 0) as $mem
  | $missing
    + (if $cpu > $maxcpu + 1e-9 then ["total de CPU \($cpu * 1000 | round / 1000) vCPU > \($maxcpu)"] else [] end)
    + (if $mem > $maxmem then ["total de memória \($mem / 1048576 | round) MB > 768 MB"] else [] end)
  | join("; ")' <"$WORK/compose.json")
[[ -z "$limits" ]] || reject "limites de recursos: $limits"

# Serviço que publica a porta 9999 (o load balancer) e a rede em que ele está.
read -r LB_SVC LB_TARGET LB_NET < <(jqx -r --arg port "$LB_PORT" '
  . as $root
  | [ .services | to_entries[] | .key as $k | .value as $s
      | ($s.ports // [])[] | select((.published | tostring) == $port)
      | [$k, (.target | tostring),
         ((($s.networks // {"default": null}) | keys[0]) as $nk | $root.networks[$nk].name // "\($root.name)_\($nk)")] ]
  | first // empty | join(" ")' <"$WORK/compose.json") || true
[[ -n "${LB_SVC:-}" ]] || reject "nenhum serviço publica a porta ${LB_PORT} (o load balancer precisa de ports: \"${LB_PORT}:<porta>\")"

# ---------------------------------------------------------------- 2. CPU: isolada ou compartilhada
NCPU=$(docker info --format '{{.NCPU}}')
if [[ -z "$SOLVER_CPUSET" && -z "$LOADGEN_CPUSET" && "$NCPU" -ge 4 ]]; then
  SOLVER_CPUSET="0-1"; LOADGEN_CPUSET="2-$((NCPU - 1))"
fi
if [[ -n "$SOLVER_CPUSET" && -n "$LOADGEN_CPUSET" ]]; then
  ISOLATED=1
  log "Execução ISOLADA: solução nos núcleos $SOLVER_CPUSET, gerador de carga em $LOADGEN_CPUSET ($NCPU CPUs no daemon)."
else
  ISOLATED=0
  log "⚠ AVISO: execução COMPARTILHADA. O daemon tem $NCPU CPU(s) (mínimo 4 para isolar) e nenhum"
  log "⚠ PRAXI_SOLVER_CPUSET/PRAXI_LOADGEN_CPUSET foi definido: o gerador de carga disputa CPU com a"
  log "⚠ solução e a nota de performance tende a sair MENOR do que numa máquina isolada."
fi

# Override (fora do repositório do participante): fixa a solução nos núcleos dela e tira as
# portas publicadas no host, porque o k6 fala direto com o LB pela rede do compose.
OVERRIDE="$WORK/override.yml"
{
  echo "services:"
  jqx -r '.services | keys[]' <"$WORK/compose.json" | while read -r svc; do
    echo "  \"$svc\":"
    echo "    ports: !reset []"
    [[ -n "$SOLVER_CPUSET" ]] && echo "    cpuset: \"$SOLVER_CPUSET\""
  done
} >"$OVERRIDE"
COMPOSE_ARGS=(-f "$(hostpath "$COMPOSE_FILE")" -f "$(hostpath "$OVERRIDE")")

K6_NAME="${PROJECT}-k6"
cleanup() {
  docker rm -f "$K6_NAME" >/dev/null 2>&1 || true
  if [[ "${SKIP_TEARDOWN:-0}" != "1" ]]; then
    log "→ Derrubando a solução..."
    dc "${COMPOSE_ARGS[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# ---------------------------------------------------------------- 3. sobe a solução
dc "${COMPOSE_ARGS[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
log "→ Subindo a solução (${COMPOSE_FILE#"$REPO_ROOT"/})..."
if ! dc "${COMPOSE_ARGS[@]}" up -d --build >"$WORK/up.log" 2>&1; then
  cat "$WORK/up.log" >&2
  reject "docker compose up falhou: $(tail -c 350 "$WORK/up.log" | tr '\n' ' ')"
fi

# ---------------------------------------------------------------- 4. carga
docker image inspect "$K6_IMAGE" >/dev/null 2>&1 || docker pull -q "$K6_IMAGE" >&2
k6_env=(-e "TARGET_BASE_URL=http://${LB_SVC}:${LB_TARGET}" -e "PRAXI_MODE=$MODE"
        -e "PRAXI_CPU_ISOLATED=$ISOLATED" -e "PRAXI_RESULT_PATH=/tmp/praxi-result.json")
for v in "${!LOAD[@]}"; do export "$v=${LOAD[$v]}"; k6_env+=(-e "$v"); done  # valor só no env do docker run
cpuset_args=(); [[ -n "$LOADGEN_CPUSET" ]] && cpuset_args=(--cpuset-cpus "$LOADGEN_CPUSET")
docker rm -f "$K6_NAME" >/dev/null 2>&1 || true
docker create --name "$K6_NAME" --network "$LB_NET" "${cpuset_args[@]}" "${k6_env[@]}" \
  -w /tmp "$K6_IMAGE" run -q shortener.js >/dev/null
for v in "${!LOAD[@]}"; do unset "$v"; done
for f in shortener.js url-pool.csv; do
  docker cp "$(hostpath "$REPO_ROOT/stress-test/$f")" "$K6_NAME:/tmp/$f" >/dev/null
done

log "→ Rodando k6 contra http://${LB_SVC}:${LB_TARGET} (seed + carga de ~3 min)..."
k6_rc=0
docker start -a "$K6_NAME" >&2 || k6_rc=$?
if ! docker cp "$K6_NAME:/tmp/praxi-result.json" "$(hostpath "$WORK/k6-result.json")" >/dev/null 2>&1; then
  log "✗ k6 terminou com código $k6_rc sem gerar resultado"
  exit 1
fi

# ---------------------------------------------------------------- 5. resultado
mkdir -p "$(dirname "$RESULT_OUT")"
cp "$WORK/k6-result.json" "$RESULT_OUT.tmp" && mv -f "$RESULT_OUT.tmp" "$RESULT_OUT"
log "→ Resultado em $RESULT_OUT"
cat "$RESULT_OUT"
