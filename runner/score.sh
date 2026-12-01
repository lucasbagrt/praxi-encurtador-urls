#!/usr/bin/env bash
# score.sh: avalia uma solução do Praxi · Encurtador de URLs e grava o praxi-result.json.
#
# Uso:  bash runner/score.sh [pasta-da-solução]
#
# Onde fica o docker-compose.yml (ou compose.yml/compose.yaml) da solução, em ordem:
#   1. a pasta do 1º argumento ou de PRAXI_PARTICIPANT_DIR, se vier;
#   2. a RAIZ do repositório do participante ($SOLVER_DIR na plataforma; localmente, a raiz
#      desta suíte), que é o caminho recomendado;
#   3. participantes/$PRAXI_NICKNAME/ dentro dele (formato antigo, de fork da suíte);
#   4. senão: nota 0 com a mensagem de onde o arquivo era esperado.
#
# Etapas:
#   1. docker compose config  -> verifica limites (soma <= PRAXI_CPU_LIMIT / PRAXI_MEMORY_LIMIT,
#                                o teto do cadastro do desafio; sem elas, 1,5 vCPU e 768Mi)
#   2. override gerado         -> cpuset da solução, sem portas publicadas no host
#   3. docker compose up -d --build
#   4. k6 (grafana/k6) na rede do compose: saúde, seed + verificação, carga de 3 min
#   5. parada limpa e nova subida da solução (sem apagar volumes) + k6 de auditoria
#   6. praxi-result.json em $RESULT_FILE (default: ./praxi-result.json na raiz da suíte)
#   7. docker compose down -v
#
# Código de saída (decide a cobrança da cota na plataforma):
#   0   gravou resultado. Inclui TODA falha da solução: compose inválido, limites, build
#       quebrado, API que não sobe, que trava ou que derruba o gerador -> nota 0 + motivo.
#   70  erro de AMBIENTE, só em checagens PRÉVIAS, antes de qualquer código ou compose do
#       participante rodar (Docker indisponível, imagens do k6/jq indisponíveis, ou
#       PRAXI_REQUIRE_ISOLATED_CPU=1 sem núcleos para isolar). Depois do `up` nada sai com 70, nem falha do k6:
#       a solução pode provocá-la (ex.: enchendo o disco). NÃO grava resultado; a plataforma não
#       desconta cota. A causa vai para stderr (failure_log do dono).
#   outro  bug do próprio scorer (set -e antes de a solução subir)
#
# Requisitos: bash, Docker com Compose >= 2.24. jq é opcional (sem ele, usa a imagem do jq).
# Variáveis: ver INSTRUCOES.md § "Parâmetros do scorer".

set -euo pipefail

K6_IMAGE="${PRAXI_K6_IMAGE:-grafana/k6:2.3.0@sha256:2dd4756ec6e14e62778916e1eb850108e4b499304c02df56760fa0bdb0fba0b8}"
JQ_IMAGE="ghcr.io/jqlang/jq:1.8.1@sha256:4f34c6d23f4b1372ac789752cc955dc67c2ae177eb1b5860b75cdc5091ce6f91"
LB_PORT=9999
# Teto de recursos do desafio (fonte única: o cadastro na plataforma, que exporta as duas
# variáveis). Lido aqui, validado nas checagens prévias e removido do ambiente.
# O cadastro não valida o formato: espaços em volta são ignorados; vazio = padrão.
trim() { local x="$1"; x="${x#"${x%%[![:space:]]*}"}"; printf '%s' "${x%"${x##*[![:space:]]}"}"; }
CPU_LIMIT_RAW="$(trim "${PRAXI_CPU_LIMIT:-}")"
MEM_LIMIT_RAW="$(trim "${PRAXI_MEMORY_LIMIT:-}")"
unset PRAXI_CPU_LIMIT PRAXI_MEMORY_LIMIT

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PARTICIPANT_DIR="${1:-${PRAXI_PARTICIPANT_DIR:-}}"
PROJECT="${PRAXI_PROJECT:-praxi-encurtador}"
RESULT_OUT="${RESULT_FILE:-$REPO_ROOT/praxi-result.json}"
WORK="$REPO_ROOT/stress-test/results/$PROJECT"

# Parâmetros da carga: lidos aqui e REMOVIDOS do ambiente antes de qualquer `docker compose`,
# para o compose do participante não conseguir interpolar ${PRAXI_SEED} e afins.
LOAD_VARS=(PRAXI_SEED PRAXI_SEED_COUNT PRAXI_RAMP_S PRAXI_STEADY_S PRAXI_BURST_S PRAXI_COOLDOWN_S
           PRAXI_STEADY_RPS PRAXI_BURST_RPS PRAXI_HEALTH_TIMEOUT_S PRAXI_PRE_VUS PRAXI_MAX_VUS
           PRAXI_REQUEST_TIMEOUT PRAXI_SAMPLE_SHARE)
LOAD_ENV=""   # linhas NOME=valor, entregues ao k6 por --env-file (bash 3.2: sem arrays associativos)
for v in "${LOAD_VARS[@]}"; do
  if [[ -n "${!v:-}" ]]; then LOAD_ENV+="$v=${!v}"$'\n'; fi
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
infra() { log "✗ ERRO DE AMBIENTE: $1"; rm -f "$RESULT_OUT"; exit 70; }

# Teto de CPU: "1500m" (milicores) ou "1.5" (núcleos). Padrão 1.5. Inválido = erro da plataforma.
MAX_CPUS="1.5"
if [[ -n "$CPU_LIMIT_RAW" ]]; then
  # Até 6 dígitos na parte inteira (mesma regra do cadastro): sem estouro de aritmética.
  re_milli='^([0-9]{1,6})m$'
  re_cores='^([0-9]{1,6})(\.([0-9]{1,3}))?$'
  if [[ "$CPU_LIMIT_RAW" =~ $re_milli ]]; then
    milli=$((10#${BASH_REMATCH[1]}))
  elif [[ "$CPU_LIMIT_RAW" =~ $re_cores ]]; then
    frac="${BASH_REMATCH[3]}000"
    milli=$((10#${BASH_REMATCH[1]} * 1000 + 10#${frac:0:3}))
  else
    infra "PRAXI_CPU_LIMIT inválido: '$CPU_LIMIT_RAW' (esperado ex.: 1500m ou 1.5; máx. 6 dígitos na parte inteira)"
  fi
  [[ $milli -gt 0 ]] || infra "PRAXI_CPU_LIMIT tem de ser maior que zero: '$CPU_LIMIT_RAW'"
  # Sem zeros à direita: o jq preserva o literal (1.000) e a mensagem citaria "1.000 vCPU".
  frac="$(printf '%03d' $((milli % 1000)))"
  while [[ "$frac" == *0 ]]; do frac="${frac%0}"; done
  MAX_CPUS="$((milli / 1000))${frac:+.$frac}"
fi
# Teto de memória: inteiro com sufixo Ki/Mi/Gi (binário), K/M/G (decimal) ou bytes. Padrão 768Mi.
MAX_MEM_BYTES=$((768 * 1024 * 1024))
if [[ -n "$MEM_LIMIT_RAW" ]]; then
  # Até 12 dígitos e no máximo 1 TiB (mesma regra do cadastro): a conta nunca estoura int64.
  re_mem='^([0-9]{1,12})(Ki|Mi|Gi|K|M|G)?$'
  [[ "$MEM_LIMIT_RAW" =~ $re_mem ]] ||
    infra "PRAXI_MEMORY_LIMIT inválido: '$MEM_LIMIT_RAW' (esperado ex.: 768Mi, 1Gi ou bytes; máx. 12 dígitos)"
  case "${BASH_REMATCH[2]}" in
    Ki) mul=1024 ;; Mi) mul=1048576 ;; Gi) mul=1073741824 ;;
    K) mul=1000 ;; M) mul=1000000 ;; G) mul=1000000000 ;; *) mul=1 ;;
  esac
  mem_n=$((10#${BASH_REMATCH[1]}))
  [[ $mem_n -le $((1099511627776 / mul)) ]] ||
    infra "PRAXI_MEMORY_LIMIT muito grande: '$MEM_LIMIT_RAW' (máx. 1 TiB)"
  MAX_MEM_BYTES=$((mem_n * mul))
  [[ $MAX_MEM_BYTES -gt 0 ]] || infra "PRAXI_MEMORY_LIMIT tem de ser maior que zero: '$MEM_LIMIT_RAW'"
fi

docker info >/dev/null 2>&1 || infra "Docker não está acessível"
# Imagens do avaliador: baixadas ANTES de qualquer coisa do participante rodar.
if ! command -v jq >/dev/null 2>&1 && ! docker image inspect "$JQ_IMAGE" >/dev/null 2>&1 &&
   ! docker pull -q "$JQ_IMAGE" >&2; then
  infra "não foi possível baixar a imagem do jq ($JQ_IMAGE)"
fi
if ! docker image inspect "$K6_IMAGE" >/dev/null 2>&1 && ! docker pull -q "$K6_IMAGE" >&2; then
  infra "não foi possível baixar a imagem do gerador de carga ($K6_IMAGE)"
fi

find_compose() {
  local f
  for f in docker-compose.yml docker-compose.yaml compose.yml compose.yaml; do
    [[ -f "$1/$f" ]] && { printf '%s' "$1/$f"; return 0; }
  done
  return 1
}
SOLVER_ROOT="${SOLVER_DIR:-$REPO_ROOT}"
NICK_DIR="participantes/${PRAXI_NICKNAME:-<nickname>}"
if [[ -n "$PARTICIPANT_DIR" ]]; then
  COMPOSE_FILE="$(find_compose "$PARTICIPANT_DIR")" ||
    reject "docker-compose.yml não encontrado em ${PARTICIPANT_DIR#"$REPO_ROOT"/} (pasta indicada no argumento ou em PRAXI_PARTICIPANT_DIR)"
elif COMPOSE_FILE="$(find_compose "$SOLVER_ROOT")"; then
  PARTICIPANT_DIR="$SOLVER_ROOT"
elif [[ -n "${PRAXI_NICKNAME:-}" ]] && COMPOSE_FILE="$(find_compose "$SOLVER_ROOT/$NICK_DIR")"; then
  PARTICIPANT_DIR="$SOLVER_ROOT/$NICK_DIR"
else
  reject "docker-compose.yml não encontrado: coloque-o na raiz do repositório (recomendado) ou em $NICK_DIR/ (aceitos também compose.yml e compose.yaml)"
fi

rm -rf "$WORK" && mkdir -p "$WORK"
rm -f "$RESULT_OUT"   # nunca deixar um resultado velho para trás num caminho de erro

# docker compose roda com ambiente LIMPO: o compose do participante não pode interpolar nada do
# ambiente do runner/scorer (TEST_COMMAND, que pode trazer PRAXI_SEED, e afins). Só passa o que o
# próprio CLI do Docker precisa (inclusive no Windows).
DC_KEEP="PATH HOME USER LANG DOCKER_HOST DOCKER_CONFIG DOCKER_CONTEXT DOCKER_CERT_PATH DOCKER_TLS_VERIFY
  XDG_RUNTIME_DIR USERPROFILE APPDATA LOCALAPPDATA PROGRAMDATA ProgramData SYSTEMROOT SystemRoot WINDIR
  TEMP TMP COMSPEC PATHEXT HOMEDRIVE HOMEPATH MSYS_NO_PATHCONV"
dc() {
  local keep=() v
  for v in $DC_KEEP; do
    if [[ -n "${!v:-}" ]]; then keep+=("$v=${!v}"); fi
  done
  /usr/bin/env -i "${keep[@]}" docker compose -p "$PROJECT" "$@"
}

# ---------------------------------------------------------------- 1. config + limites
if ! dc -f "$(hostpath "$COMPOSE_FILE")" config --format json >"$WORK/compose.json" 2>"$WORK/config.err" || [[ ! -s "$WORK/compose.json" ]]; then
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
    + (if $cpu > $maxcpu + 1e-9 then ["total de CPU \($cpu * 1000 | round / 1000) vCPU > teto do desafio de \($maxcpu) vCPU"] else [] end)
    + (if $mem > $maxmem then ["total de memória \($mem / 1048576 * 100 | round / 100) MB > teto do desafio de \($maxmem / 1048576 * 100 | round / 100) MB"] else [] end)
  | join("; ")' <"$WORK/compose.json") || reject "não foi possível ler os limites de recursos do compose"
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
  # A plataforma de produção define PRAXI_REQUIRE_ISOLATED_CPU=1: nota oficial só com CPU
  # dedicada. Sem a variável (treino, pilha de desenvolvimento) avalia e avisa em warnings.
  if [[ "${PRAXI_REQUIRE_ISOLATED_CPU:-}" == 1 ]]; then
    infra "PRAXI_REQUIRE_ISOLATED_CPU=1 e a execução não pode ser isolada: o daemon tem $NCPU CPU(s) e PRAXI_SOLVER_CPUSET/PRAXI_LOADGEN_CPUSET não foram definidos juntos"
  fi
fi

# Override (fora do repositório do participante): fixa a solução nos núcleos dela, tira as
# portas publicadas no host (o k6 fala direto com o LB pela rede do compose) e iguala
# memswap_limit ao limite de memória (sem swap além do orçamento).
OVERRIDE="$WORK/override.yml"
{
  echo "services:"
  jqx -r '.services | to_entries[]
    | "\(.key) \(.value.deploy.resources.limits.memory // .value.mem_limit | tonumber)"' <"$WORK/compose.json" |
  while read -r svc mem; do
    echo "  \"$svc\":"
    echo "    ports: !reset []"
    echo "    memswap_limit: $mem"
    if [[ -n "$SOLVER_CPUSET" ]]; then echo "    cpuset: \"$SOLVER_CPUSET\""; fi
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
  # Só as linhas de erro, sem caracteres de controle: o log do build é texto do participante.
  reject "docker compose up falhou: $(grep -iE 'error|failed|denied|not found' "$WORK/up.log" | tail -n 3 |
    LC_ALL=C tr -cd '[:print:]\n' | tr '\n' ' ' | tail -c 300)"
fi

# ---------------------------------------------------------------- 4. carga
# Daqui em diante a solução está no ar e pode provocar qualquer falha: nada aborta por
# set -e e nenhuma falha vira 70: tudo grava resultado e sai com 0.
set +e
k6_env=(-e "TARGET_BASE_URL=http://${LB_SVC}:${LB_TARGET}" -e "PRAXI_MODE=$MODE"
        -e "PRAXI_CPU_ISOLATED=$ISOLATED")
printf '%s' "$LOAD_ENV" >"$WORK/k6.env"   # semente e perfil: nem argv nem ambiente do compose

# k6_run <script> <arquivos a copiar...>: cria o contêiner do k6 na rede da solução, copia os
# arquivos para /tmp, roda e espera. Saída do k6 vai para stderr (failure_log do dono).
k6_run() {
  local script=$1 f; shift
  docker rm -f "$K6_NAME" >/dev/null 2>&1 || true
  # shellcheck disable=SC2086  # expansão vazia de propósito quando não há cpuset
  docker create --name "$K6_NAME" --network "$LB_NET" ${LOADGEN_CPUSET:+--cpuset-cpus "$LOADGEN_CPUSET"} \
    --env-file "$(hostpath "$WORK/k6.env")" "${k6_env[@]}" -w /tmp "$K6_IMAGE" \
    run -q --log-output=file=/tmp/k6.log --log-format=json "$script" >/dev/null || reject "o gerador de carga não pôde ser criado depois de a solução subir (ex.: disco cheio)"
  for f in "$@"; do docker cp "$(hostpath "$f")" "$K6_NAME:/tmp/$(basename "$f")" >/dev/null; done
  docker start -a "$K6_NAME" >&2 || true
}

log "→ Rodando k6 contra http://${LB_SVC}:${LB_TARGET} (seed + carga de ~3 min)..."
k6_run shortener.js "$REPO_ROOT/stress-test/"{lib.js,shortener.js,url-pool.csv}
docker cp "$K6_NAME:/tmp/load.json" "$(hostpath "$WORK/load.json")" >/dev/null 2>&1 ||
  reject "o gerador de carga terminou sem resultado durante a carga (a API pode ter derrubado o k6, ex.: respostas gigantes)"
docker cp "$K6_NAME:/tmp/k6.log" "$(hostpath "$WORK/created.log")" >/dev/null 2>&1 || : >"$WORK/created.log"
grep -v '"source":"console"' "$WORK/created.log" | tail -n 20 >&2 || true   # avisos do k6, sem as amostras

# ---------------------------------------------------------------- 5. reinício limpo + auditoria
if ! grep -q '"setup_fail"' "$WORK/load.json"; then   # setup ok: há o que auditar
  log "→ Reiniciando a solução (parada limpa, volumes mantidos) para auditar a persistência..."
  dc "${COMPOSE_ARGS[@]}" stop -t 30 >&2 || true
  dc "${COMPOSE_ARGS[@]}" start >&2 || true
fi
log "→ Auditoria e nota..."
k6_run audit.js "$REPO_ROOT/stress-test/"{lib.js,audit.js} "$WORK/load.json" "$WORK/created.log"
rm -f "$WORK/k6.env"
docker cp "$K6_NAME:/tmp/praxi-result.json" "$(hostpath "$WORK/k6-result.json")" >/dev/null 2>&1 ||
  reject "a auditoria terminou sem resultado (a API pode ter derrubado o k6)"

# ---------------------------------------------------------------- 6. resultado
mkdir -p "$(dirname "$RESULT_OUT")"
cp "$WORK/k6-result.json" "$RESULT_OUT.tmp" && mv -f "$RESULT_OUT.tmp" "$RESULT_OUT"
log "→ Resultado em $RESULT_OUT"
cat "$RESULT_OUT"
