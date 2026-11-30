# Instruções — Praxi · Encurtador de URLs (Load Test)

## Resumo

- API HTTP que encurta URLs e expõe analytics de cliques.
- Deploy obrigatório via **docker-compose** com limites de CPU e memória.
- Topologia exigida: **load balancer + ≥2 instâncias da API + 1 banco persistente** (Postgres, MySQL ou MongoDB).
- Budget total: **1.5 vCPU + 768 MB** somando todos os serviços.
- Avaliação via **k6** rodando um cenário de 3 minutos contra o serviço que publica a porta `9999` (o seu LB).
- Score combina **funcionalidade** (corretude sob carga) e **performance** (latência + throughput).

## Endpoints

A API precisa expor 4 endpoints:

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/shorten` | Cria um código curto novo. **Cada POST gera código diferente** (sem idempotência por URL). |
| `GET` | `/r/:code` | Redireciona 301 → URL original. Side-effect: incrementa o counter de cliques e registra `Referer`. |
| `GET` | `/stats/:code` | Retorna analytics: cliques, último clique, top referers. |
| `GET` | `/admin/contagem-codes` | Conta total de códigos. **Não é load-testado.** Auditoria pós-teste. |

---

### `POST /shorten`

Body JSON:
```json
{ "url": "https://example.com/some/long/path?with=query" }
```

Validações:
- `url` obrigatória, string, esquema `http(s)://...`, máximo 2048 caracteres.
- **201 Created** + header `Location: /r/:code` + body:
  ```json
  { "code": "ax3k9q", "short_url": "/r/ax3k9q" }
  ```
- **422 Unprocessable Entity** se a URL é semanticamente inválida (não-HTTP, vazia, > 2048 chars).
- **400 Bad Request** se o JSON está malformado ou os tipos estão errados.

**Geração do `code`**: critério do solver. Qualquer string ASCII de 6 a 12 caracteres `[a-zA-Z0-9_-]` única no banco. Recomendações: `nanoid`, base62 de auto-increment, hash truncado.

---

### `GET /r/:code`

- **301 Moved Permanently** + header `Location: <url original>` se o código existe.
- **404 Not Found** se não existe.
- **Side-effect persistido** (não bloqueante na hot path):
  - `clicks += 1`
  - `last_click_at = now()`
  - Host do `Referer` header (se presente) entra na contagem agregada `top_referers`.
- Esse é o caminho **hot**: latência baixa pesa mais no score que qualquer outro.

---

### `GET /stats/:code`

- **200 OK** com:
  ```json
  {
    "code": "ax3k9q",
    "url": "https://example.com/some/long/path",
    "clicks": 1523,
    "last_click_at": "2026-05-08T22:14:31Z",
    "top_referers": [
      { "host": "twitter.com", "count": 412 },
      { "host": "news.ycombinator.com", "count": 198 }
    ]
  }
  ```
- **404 Not Found** se o código não existe.
- `top_referers`: máximo 5 entries, ordenadas decrescente por `count`.
- Parsing de `Referer`: pegue só o host (`URI(referer).host`). Requests sem `Referer` agregam em `(direct)`.
- **Cache permitido** nesse endpoint: até 1s de stale é aceito durante o load test. `clicks` não precisa ser exato em tempo real, mas no fim (após cooldown de 30s) deve convergir pro valor real ±0.5%.

---

### `GET /admin/contagem-codes`

- **200 OK** + `Content-Type: text/plain` + body com o número inteiro de códigos.
- **Não é load-testado.** Não se preocupe com sua performance.
- Verificado **pós-teste**: tem que bater (±0.5%) com o número de POSTs `/shorten` que receberam 201 (seed + carga).
- **Não pode ser eventually consistent.** Se você usa cache no resto da API, esse endpoint precisa ler do source of truth (banco persistente).

---

## Restrições obrigatórias

### Banco persistente

Postgres, MySQL ou MongoDB — sua escolha. Click counter pode usar cache (Redis, in-memory), mas o **estado final pós-teste tem que estar no DB persistente**: se eu derrubar e subir os containers (sem `-v`), `contagem-codes` continua batendo.

### Topologia

```
k6 ─────> Nginx (ou outro LB) ──┬──> API 1 ──┐
                                  └──> API 2 ──┴──> DB
```

Mínimo:
- 1 LB publicando a **porta 9999** (`ports: ["9999:<porta>"]`)
- ≥ 2 instâncias da API (round-robin ou least-conn)
- 1 banco persistente

Cache opcional (Redis recomendado, mas qualquer coisa cabe se respeitar o budget).

### Budget de recursos no docker-compose

**Total ≤ 1.5 vCPU + 768 MB** somando TODOS os serviços. Use `deploy.resources.limits` no docker-compose. O scorer soma os limites declarados e dá nota 0 se faltar limite em algum serviço ou se o total passar do envelope.

Sugestão de partição (você pode trocar livremente desde que o total esteja dentro do envelope):

| Serviço | CPU | RAM |
|---|---|---|
| Nginx | 0.15 | 64 MB |
| API × 2 | 0.4 cada | 192 MB cada |
| Postgres | 0.5 | 256 MB |
| (Cache opcional) | sobra | sobra |
| **Total** | **1.5** | **768 MB** |

> **Por que esses números importam**: forçar um budget apertado é o que diferencia esse desafio de um CRUD trivial. Um framework verbose (~150 MB de baseline RAM por instância) já come metade do orçamento. Connection pool default do Npgsql é 100 — isso fica grande demais para 192 MB. **As decisões que pesam aqui são micro: tamanho do pool, buffer do Kestrel, GC mode (Server vs Workstation), JSON encoder, presença ou ausência de cache.**

---

## Regras do docker-compose (verificadas antes da carga)

A plataforma recusa o compose antes de rodar qualquer coisa se ele usar algo fora desta lista. Vale para **todo** `docker-compose*.yml`/`compose*.yml` do seu repositório (inclusive cópias do template e o `docker-compose.local.yml` de um fork desta suíte).

Permitido: `image`, `build` (contexto dentro do repositório), `command`, `entrypoint`, `environment`, `env_file`, `ports`, `expose`, `depends_on` (inclusive com `condition`), `healthcheck`, `restart`, `deploy.resources` (ou `cpus`/`mem_limit`/`pids_limit`), `cpuset`, `container_name`, `extra_hosts`, `networks` declaradas no próprio arquivo, `volumes` nomeados ou bind **dentro do repositório**, `tmpfs`, `ulimits`, `working_dir`, `user`, `labels`.

Recusado, com o motivo no resultado da submissão:
- `privileged`, `cap_add`, `devices`, `security_opt`, `pid`, `ipc`, `network_mode: host` ou `container:...`, `volumes_from`, `logging`, `sysctls`;
- montar `/var/run/docker.sock` ou qualquer caminho fora do repositório (`/`, `..`, caminho absoluto, symlink que escapa);
- redes ou volumes `external`, e `secrets`/`configs` apontando para arquivos fora do repositório.

O lint avalia o modelo de `docker compose --profile '*' config` (todos os profiles ativos), até 4 níveis de pasta.

O scorer exige ainda:
- **todo** serviço com limite de CPU e de memória (`deploy.resources.limits.cpus`/`memory`, ou `cpus`/`mem_limit`); a soma (multiplicada por `deploy.replicas`) tem de ficar em **≤ 1,5 vCPU e ≤ 768 MB**. Fora disso: nota 0 e o motivo no `failure_reason`;
- **um** serviço publicando a porta **9999** (`ports: ["9999:<porta interna>"]`): é o load balancer que recebe a carga.

Na avaliação o scorer aplica por cima do seu compose um override que (1) fixa todos os seus serviços nos mesmos núcleos de CPU (`cpuset`), separados dos núcleos do gerador de carga, (2) iguala `memswap_limit` ao limite de memória de cada serviço (sem swap além do orçamento) e (3) remove as portas publicadas no host: o k6 entra na rede do seu compose e fala direto com `http://<serviço do LB>:<porta interna>`. Não dependa de IP nem de porta do host. Evite `container_name`: ele é permitido, mas colide se duas stacks rodarem no mesmo Docker.

---

## Cenário do load test (k6)

Gerador: [k6](https://grafana.com/docs/k6/) (`grafana/k6:2.3.0`, imagem oficial fixada por digest). Roda em contêiner, na rede do seu compose, apontando para o serviço que publica a porta 9999.

### Fase 0: saúde e seed (não contam no score)

1. `GET /admin/contagem-codes` a cada 1 s até responder 2xx (até 60 s). Se não responder: nota 0.
2. **Seed**: 200 `POST /shorten` serializados. Cada um tem de devolver 201 com um `code` válido e **diferente** de todos os anteriores (cada POST cria um code novo, mesmo para URL repetida); `short_url` e `Location` têm de apontar para `/r/<code>`. Se **nenhum** POST der certo: nota 0 e a carga não roda.
3. **Verificação funcional**: `GET /r/<code>` de **todos** os codes do seed tem de dar 301 com `Location` = URL original daquele code. Se nenhum der certo: nota 0 e a carga não roda.

Os POSTs do seed e os redirects da verificação contam como requisições OK/KO na nota funcional (e os redirects contam como cliques).

### Fases medidas

Modelo **aberto**: as requisições saem no horário planejado (taxa de chegada), qualquer que seja a latência da sua API. Uma API lenta não "freia" o gerador (sem *coordinated omission*): a fila aparece na latência medida. Se houver mais de `PRAXI_MAX_VUS` (1.000) requisições em voo, as que não saírem no horário contam como **KO** ("não enviadas").

| Fase | Duração | RPS alvo |
|---|---|---|
| Ramp-up | 30 s | 1 → 1.000 |
| Steady | 90 s | 1.000 sustentado |
| Burst | 30 s | 2.000 (degrau) |
| Cooldown | 30 s | 1.000 → 1 |

Timeout por requisição: 60 s. Requisições em voo no fim têm até 60 s para terminar.

### Mistura e status esperados

| Peso | Requisição | Esperado |
|---|---|---|
| 60% | `GET /r/:code` (code do seed, `Referer` variado ou ausente) | `301` |
| 30% | `POST /shorten` (~80% URLs únicas, ~20% repetidas) | `201` |
| 10% | `GET /stats/:code` (code do seed) | `200` |

Qualquer outro status, timeout ou conexão recusada = **KO**. O conteúdo também é conferido (status certo com conteúdo errado = KO, "conteúdo errado" no `failure_reason`):

- `GET /r/:code`: o `Location` tem de ser exatamente a URL enviada no seed para aquele code (em toda requisição).
- `POST /shorten`: em ~1% das requisições, o corpo tem de ser `{"code": <6–12 chars [A-Za-z0-9_-]>, "short_url": "/r/<code>"}`, o `Location` tem de terminar em `/r/<code>` e um `GET /r/<code>` logo em seguida tem de redirecionar (301) para a URL enviada.
- `GET /stats/:code`: em ~1% das requisições, o corpo tem de ter `code`, `url` (a original), `clicks` (inteiro ≥ 0), `last_click_at` e `top_referers` (≤ 5, `{host, count}`, decrescente, hosts dos referers enviados ou `(direct)`).

---

## Score model

### Functionality score (0–100)

```
functionality_score = 100 * OKs / (OKs + KOs + não_enviadas)
```

### Performance score (0–100)

```
performance_score = 0.7 * latency_score + 0.3 * throughput_score
```

**`latency_score`**: p99 de **todas** as tentativas de `GET /r/:code` (caminho hot), em todas as fases, com **cada falha contada como o pior caso** (o timeout, 60 s): KOs de redirect e a parcela de redirects (60%) das requisições não enviadas. Na prática: com mais de 1% de falhas nos redirects, p99 = timeout e `latency_score` = 0; com menos, o p99 é o quantil equivalente entre as respostas OK. Derrubar requisição rápido (503, conexão recusada) nunca melhora a latência.
- p99 ≤ 50 ms → 100; p99 ≥ 500 ms → 0; entre, `100 * (500 - p99_ms) / 450`.

**`throughput_score`**: requisições OK por segundo (todas as rotas) iniciadas na janela Steady:
- ≥ RPS alvo do steady (1.000) → 100; ≤ metade (500) → 0; entre, linear.

### Hard fail (auditoria de data-loss)

Depois do cooldown, com tolerância de **0,5%**:

1. `GET /admin/contagem-codes` = códigos antes do seed + seeds com 201 + POSTs com 201 na carga;
2. 2 s depois (o `/stats` pode ter até 1 s de atraso), a soma de `clicks` de `GET /stats/:code` de **todos** os codes do seed = redirects 301 que a API serviu;
3. o `/stats` final de todos os codes do seed tem de ser válido (formato acima).

Se qualquer item falhar, as duas notas são **divididas por 2** e `success = false`.

### `praxi-result.json`

```json
{
  "success": true,
  "functionality_score": 100,
  "performance_score": 91,
  "failure_reason": null,
  "metrics": {
    "p50_ms": 0.9, "p95_ms": 12.4, "p99_ms": 61.2,
    "requests_per_second": 999.8, "error_rate": 0, "total_requests": 180015,
    "extra": { "latency_score": 97.5, "throughput_score": 99.96, "dropped_requests": 0, "cpu_isolated": 1 }
  },
  "mode": "local",
  "execution": "isolada"
}
```

- `p50_ms`/`p95_ms`/`p99_ms`: latência de `GET /r/:code` com OK (a base da nota). `requests_per_second`: OK/s no steady. `error_rate`: KOs ÷ total (0..1). `total_requests`: OKs + KOs + não enviadas.
- `p99_ms` é o p99 corrigido (falhas contam como timeout), o mesmo da nota.
- `extra` (≤ 20 números): `latency_score`, `throughput_score`, `all_p99_ms` (todas as rotas, só respostas recebidas), `ko_shorten`, `ko_redirect`, `ko_stats`, `dropped_requests`, `seed_codes`, `audit_expected`, `audit_count`, `audit_drift_pct`, `clicks_sum`, `max_vus`, `steady_target_rps`, `burst_target_rps`, `cpu_isolated` (1 = gerador e solução em núcleos separados).
- `failure_reason` diz o que deu errado por rota, ex.: `GET /stats/:code (esperado 200): 18000/18000 KO (404: 18000)`.
- `mode` (`local`/`official`) e `execution` (`isolada`/`compartilhada`) são informativos; a plataforma guarda notas, `failure_reason` e `metrics`.

---

## Treino local (grátis e ilimitado)

Rode a mesma suíte na sua máquina, contra a sua solução, quantas vezes quiser. A nota local **não vale para o ranking**: a oficial roda numa máquina dedicada e padronizada (4 vCPU, gerador de carga em núcleos separados da solução) e pode usar semente e perfil de carga diferentes dos públicos. Sua máquina, os outros programas abertos nela e o Docker Desktop mudam o resultado.

**Linux, macOS, WSL ou Git Bash no Windows** (um comando; precisa de bash e Docker com Compose ≥ 2.24; `jq` é opcional):

```bash
bash runner/score.sh participantes/<voce>            # ou o caminho da pasta no seu repositório
```

Sobe a sua stack, confere limites, roda o seed e os 3 minutos de carga, imprime a nota e as métricas, grava `praxi-result.json` na raiz da suíte e derruba a stack. Com 4 CPUs ou mais no Docker (no Docker Desktop: Settings → Resources) a execução é **isolada** (solução nos núcleos 0-1, gerador nos demais). Com menos, ela é **compartilhada** e o scorer avisa no log: a nota de performance tende a sair menor. A avaliação oficial nunca roda compartilhada: sem núcleos para isolar, ela falha como erro de infraestrutura em vez de dar nota.

**Windows sem bash** (PowerShell/cmd; não confere limites e não isola CPU):

```powershell
docker compose -f participantes/<voce>/docker-compose.yml up -d --build
docker compose -f docker-compose.local.yml run --rm k6
docker compose -f participantes/<voce>/docker-compose.yml down -v
```

Para iterar mais rápido, encurte o perfil (ex.: `PRAXI_STEADY_S=30 PRAXI_BURST_S=10 bash runner/score.sh ...`); a nota só é comparável com o perfil padrão.

### Parâmetros do scorer

Todos opcionais; os valores padrão são os públicos. A avaliação oficial pode usar outros (em especial `PRAXI_SEED`), para que decorar dados do treino não ajude.

| Variável | Padrão | O que é |
|---|---|---|
| `PRAXI_PARTICIPANT_DIR` | — | pasta do compose da solução (alternativa ao 1º argumento) |
| `PRAXI_SEED` | `praxi-publico` | semente das URLs, referers, codes sorteados e mistura |
| `PRAXI_SEED_COUNT` | `200` | POSTs do seed |
| `PRAXI_RAMP_S` / `PRAXI_STEADY_S` / `PRAXI_BURST_S` / `PRAXI_COOLDOWN_S` | `30` / `90` / `30` / `30` | duração das fases (s) |
| `PRAXI_STEADY_RPS` / `PRAXI_BURST_RPS` | `1000` / `2000` | taxa alvo; o throughput é medido contra `PRAXI_STEADY_RPS` |
| `PRAXI_MAX_VUS` / `PRAXI_PRE_VUS` | `1000` / `200` | requisições simultâneas máximas / pré-alocadas no k6 |
| `PRAXI_REQUEST_TIMEOUT` | `60s` | timeout por requisição |
| `PRAXI_HEALTH_TIMEOUT_S` | `60` | espera pela saúde da API |
| `PRAXI_SOLVER_CPUSET` / `PRAXI_LOADGEN_CPUSET` | automático | núcleos da solução / do gerador (ex.: `0-1` / `2-3`). Sem eles: `0-1` e `2-(N-1)` se o daemon tiver ≥ 4 CPUs; senão, compartilhado |
| `PRAXI_PROJECT` | `praxi-encurtador` | nome do projeto compose (troque para rodar em paralelo com outra stack) |
| `RESULT_FILE` | `./praxi-result.json` | onde gravar o resultado (a plataforma define) |
| `SKIP_TEARDOWN` | `0` | `1` mantém a stack no ar depois (debug) |

Os parâmetros de carga são lidos e **removidos do ambiente**, e o `docker compose` roda com ambiente limpo (só `PATH`, `HOME` e o que o CLI do Docker precisa): o seu compose não consegue interpolar nada do ambiente do scorer (`${PRAXI_SEED}`, `${TEST_COMMAND}`...). O k6 recebe a semente por `--env-file`.

---

## Testes do scorer

`bash runner/tests/run.sh` (~2 min, Docker) roda o scorer com perfil curto contra duas soluções falsas em `runner/tests/` e falha se ele premiar trapaça:

| Caso | O que a solução faz | Exigido | Medido |
|---|---|---|---|
| `sem-armazenamento` | só status certos: 201 com code aleatório, 301 para `/`, 200 `{}`, contagem = contador | funcionalidade ≤ 20 | 0/0 (nenhum code do seed redireciona) |
| `descartador` | implementação correta em memória, mas 503 imediato em 20% das requisições | performance ≤ 30 e latência 0 | 39/8 (p99 = 60 s; só com OKs seria 2,5 ms → performance 87) |

---

## Mudanças em relação à versão com Gatling

A primeira versão desta suíte usava a imagem `denvazh/gatling:3.9.5`, que não existe no Docker Hub (a última é 3.2.1, onde a simulação não compila): o scorer não rodava em lugar nenhum. A simulação foi portada para k6 com o mesmo perfil (fases, taxas, mistura e fórmulas). O que mudou, e por quê:

| Antes (Gatling) | Agora (k6) | Por quê |
|---|---|---|
| `/r/:code` aceitava 301 **ou 404**; `/stats/:code` aceitava 200 **ou 404** | 301 e 200 | os codes vêm do seed e existem; com 404 aceito, uma API sem esses endpoints pontuava |
| só o status era conferido | `Location` sempre; corpo do POST e do `/stats` por amostragem; soma de `clicks` e `/stats` final na auditoria | um stub em memória (201 com code aleatório, 301 para `/`, 200 `{}`) tirava ~100/100; agora tira 19/0 |
| p99 só das respostas OK | falhas contam como timeout no p99 | derrubar carga com 503 rápido "melhorava" a latência |
| `POST /shorten` aceitava 201 **ou 422** | 201 | todas as URLs do pool são válidas; 422 permitia "pular" escritas |
| seed vazio rodava a carga contra `/r/__missing__` | seed sem nenhum code: nota 0, sem carga | o resultado era sem sentido e custava 3 min de máquina |
| auditoria: `contagem-codes` vs POSTs 201 da carga | vs base + seed + POSTs 201 da carga | os 200 codes do seed consumiam ~0,4% dos 0,5% de tolerância |
| conexões: pool de 200 compartilhadas | uma conexão keep-alive por VU; teto de 1.000 em voo, excedente = KO | modelo aberto honesto; o k6 não compartilha pool entre VUs |
| URLs sorteadas de 109 fixas | ~80% únicas (sufixo derivado da semente) | bate com a especificação e dificulta decorar dados |
| alvo `localhost:9999` pela porta do host | rede do compose, direto no LB | sem proxy de porta do host na medição e sem conflito de porta 9999 |
| gerador e solução sem separação de CPU | `cpuset` separado quando há ≥ 4 CPUs | o gerador não disputa CPU com a solução |
| limites de CPU/memória só documentados | verificados no compose; fora do envelope = nota 0 | a regra existia mas não era aplicada |

**Dificuldade.** Com Gatling a nota nunca chegou a ser medida, e o perfil e as fórmulas não mudaram. O que muda na prática é a medição honesta do burst: em modelo aberto, uma solução que não aguenta 2.000 req/s acumula fila e o p99 de `/r/:code` sobe para a casa de 1 s, em vez de o gerador "esperar" por ela. Medido numa máquina de desenvolvimento (Docker Desktop, 16 CPUs, solução isolada nos núcleos 0-1): a solução de exemplo tira 100/99 só com ramp + steady de 1.000 req/s (p99 56 ms), mas 63–88 de funcionalidade e 6–30 de performance no perfil completo em 5 rodadas (p99 de segundos no burst, 22–67 mil requisições não enviadas; a variação acompanha a carga de outros contêineres no mesmo Docker).

---

## Hints (sem ser tutorial)

- **O caminho hot é `GET /r/:code`** — esse é o que mais aparece no mix e o que define seu p99. Cache em memória (in-process LRU) é praticamente obrigatório.
- **POST `/shorten` é write-heavy** — Connection pool, prepared statements, batch insert e `RETURNING id` no Postgres ajudam.
- **Click counter sob alta concorrência é o ponto interessante**. Caminhos comuns: Redis `INCR` + flush periódico para o Postgres; tabela UNLOGGED só para counters; append-only log + projection no banco. `UPDATE counters SET clicks=clicks+1` em concorrência alta vai te machucar via lock contention.
- **Top referers pede agregação contínua**. Manter um `Dictionary<string, int>` em memória por code, com flush ocasional, custa quase nada e mata 99% do trabalho.
- **`.NET 10 minimal API + Postgres + nginx`** é uma combinação que cabe confortavelmente no budget se você desligar coisas que não precisa (sem `Hosting Environment` validation, sem header logging verbose, sem `UseHttps`).
- **Não confie em defaults**. `MaxConcurrentRequestsPerHost`, `Pool Size` do Npgsql, `worker_connections` do Nginx, `ConcurrencyLimit` do Kestrel — todos defaults são pra produção generosa, não pra 0.4 vCPU.

Boa sorte. 🤘
