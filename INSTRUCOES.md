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

Postgres, MySQL ou MongoDB — sua escolha. Click counter pode usar cache (Redis, in-memory), mas o **estado final pós-teste tem que estar no DB persistente**.

**Regra objetiva de persistência: os dados precisam sobreviver a um reinício limpo do stack; durabilidade contra queda abrupta não é pontuada nesta versão.** É só isso que o scorer mede: ele não inspeciona onde nem como você guarda os dados. Depois da carga, o scorer para a sua stack com `docker compose stop` (SIGTERM, até 30 s para encerrar) e sobe de novo com `docker compose start`, **sem apagar volumes**, e só então audita: codes, redirects e cliques têm de continuar lá. Não se exige durabilidade contra queda abrupta (kill -9, falta de energia): tabela `UNLOGGED`, `synchronous_commit=off` ou buffer de cliques descarregado no SIGTERM são válidos. Guarde os dados num **volume nomeado**.

**Revisão das mais bem colocadas.** Antes do fechamento de cada temporada, as soluções no topo do ranking passam por revisão humana do código para verificar cópia e violação das regras deste enunciado (por exemplo, topologia exigida, banco persistente de fato como fonte da verdade, ou tratamento diferente para o tráfego do avaliador). Uma violação confirmada tira a solução do ranking da temporada, mesmo que a nota automática seja alta.

O tráfego da auditoria e do seed usa exatamente os mesmos cabeçalhos da carga (User-Agent, `Accept`, `Referer`, `Content-Type`), então não há como reconhecer o avaliador pelos cabeçalhos.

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

**O teto que vale é o do cadastro do desafio na plataforma** (o mesmo que aparece na página do desafio). A plataforma o entrega ao scorer em `PRAXI_CPU_LIMIT` e `PRAXI_MEMORY_LIMIT`; no treino local, sem essas variáveis, valem 1,5 vCPU e 768 MB. A mensagem de reprovação cita o teto efetivo.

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

Permitido: `image`, `build` (contexto dentro do repositório), `command`, `entrypoint`, `environment`, `env_file`, `ports`, `expose`, `depends_on` (inclusive com `condition`), `healthcheck`, `restart`, `deploy.resources` (ou `cpus`/`mem_limit`/`pids_limit`), `cpuset`, `container_name`, `extra_hosts`, `networks` declaradas no próprio arquivo, `volumes` nomeados, bind **somente leitura** (`:ro`) de arquivo ou pasta que existe dentro do repositório, `tmpfs`, `ulimits`, `working_dir`, `user`, `labels`.

**Bind sempre `:ro`.** Configuração (`nginx.conf`, `init.sql`) entra por bind somente leitura; tudo o que um serviço escreve (dados do banco, arquivos) vai para **volume nomeado**. Um bind gravável é recusado, porque um serviço poderia plantar ali um symlink que o bind de outro serviço seguiria até o host.

Recusado, com o motivo no resultado da submissão:
- `privileged`, `cap_add`, `devices`, `security_opt`, `pid`, `ipc`, `network_mode: host` ou `container:...`, `volumes_from`, `logging`, `sysctls`;
- bind sem `:ro`, bind de caminho que não existe no repositório, montar `/var/run/docker.sock` ou qualquer caminho fora do repositório (`/`, `..`, caminho absoluto, symlink no repositório que aponta para fora);
- redes ou volumes `external`, e `secrets`/`configs` apontando para arquivos fora do repositório.

O lint avalia o modelo de `docker compose --profile '*' config` (todos os profiles ativos), até 4 níveis de pasta.

O scorer exige ainda:
- **todo** serviço com limite de CPU e de memória (`deploy.resources.limits.cpus`/`memory`, ou `cpus`/`mem_limit`); a soma (multiplicada por `deploy.replicas`) tem de ficar **≤ teto do desafio** (padrão 1,5 vCPU e 768 MB; ver "Budget de recursos"). Fora disso: nota 0 e o motivo no `failure_reason`;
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
| 60% | `GET /r/:code` (`Referer` variado ou ausente) | `301` |
| 30% | `POST /shorten` (~80% URLs únicas, ~20% repetidas) | `201` |
| 10% | `GET /stats/:code` | `200` |

Alvo dos `/r` e `/stats`: 70% são codes do seed; **30% são codes que o próprio gerador criou na carga há pelo menos 10 s** (cada VU guarda os que criou). Uma solução que só "lembra" do seed ou dos últimos POSTs falha aqui.

Qualquer outro status, timeout ou conexão recusada = **KO**. O conteúdo também é conferido (status certo com conteúdo errado = KO, "conteúdo errado" no `failure_reason`):

- `GET /r/:code` (toda requisição): `Location` = exatamente a URL enviada quando aquele code foi criado.
- `POST /shorten` (toda requisição): corpo `{"code": <6–12 chars [A-Za-z0-9_-]>, "short_url": "/r/<code>"}` e `Location` terminando em `/r/<code>`.
- `GET /stats/:code` (toda requisição): corpo com `code`, `url` (a original), `clicks` (inteiro ≥ 0), `last_click_at` e `top_referers` (≤ 5, `{host, count}`, decrescente, hosts dos referers enviados ou `(direct)`).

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

**`latency_score`** = `latencia(p99) × penalidade(f)`:
- `p99`: p99 dos `GET /r/:code` com OK (caminho hot), em todas as fases. `latencia(p99)`: p99 ≤ 50 ms → 100; p99 ≥ 500 ms → 0; entre, `100 * (500 - p99_ms) / 450`.
- `f`: fração de redirects que falharam ou não foram enviados = `(KOs de /r + 0,6 × não enviadas) / (tentativas de /r)`. `penalidade(f) = max(0, 1 − f / 0,05)`: 0% → ×1; 1% → ×0,8; 2,5% → ×0,5; ≥ 5% → 0.

É contínua e nunca premia descarte: derrubar requisição rápido (503, conexão recusada) tira a latência ruim do p99, mas a mesma fração derruba a penalidade (e a nota funcional). Ex.: o descartador de 503 dos testes do scorer (20% de 503) tem p99 0,9 ms e mesmo assim `latency_score` = 0.

**`throughput_score`**: requisições OK por segundo (todas as rotas) iniciadas na janela Steady:
- ≥ RPS alvo do steady (1.000) → 100; ≤ metade (500) → 0; entre, linear.

### Auditoria depois do reinício (hard fail)

Depois do cooldown o scorer **reinicia** a sua stack (parada limpa + subida, volumes mantidos; ver "Banco persistente"), espera `GET /admin/contagem-codes` responder 2xx (até 60 s) e confere, contra as contagens **do próprio avaliador** (nunca contra um número que a solução declara):

1. **Persistência**: todos os codes do seed e uma amostra (~2%) dos codes criados na carga ainda redirecionam (301) para a URL original. Se mais de 0,5% não redirecionarem (ou a API não voltar): **as duas notas viram 0**.
2. `GET /admin/contagem-codes` = códigos antes do seed + todos os POSTs que o avaliador viu receber 201 (seed + carga), com tolerância de **0,5%**;
3. a soma de `clicks` de `GET /stats/:code` de **todos** os codes do seed = redirects 301 desses codes que o avaliador recebeu, com tolerância de **0,5%** (o enunciado permite até 1 s de atraso; o reinício passa disso). O mesmo vale para a amostra de codes criados na carga: a soma dos `clicks` deles = 301 que o avaliador recebeu para eles;
4. o `/stats` de todos os codes do seed e da amostra da carga é válido (formato acima).

Se 2, 3 ou 4 falhar, as duas notas são **divididas por 2** e a avaliação continua válida, com o motivo em `warnings`. Se 1 falhar, a solução é **reprovada** (`success: false`).

### `praxi-result.json`

```json
{
  "success": true,
  "functionality_score": 100,
  "performance_score": 91,
  "failure_reason": null,
  "warnings": [],
  "metrics": {
    "p50_ms": 0.9, "p95_ms": 12.4, "p99_ms": 61.2,
    "requests_per_second": 999.8, "error_rate": 0, "total_requests": 180415,
    "extra": { "latency_score": 97.5, "latency_penalty": 1, "throughput_score": 99.96, "persist_lost": 0, "cpu_isolated": 1 }
  },
  "mode": "local",
  "execution": "isolada"
}
```

- `p50_ms`/`p95_ms`/`p99_ms`: latência de `GET /r/:code` com OK (o p99 é o da nota, antes da penalidade). `requests_per_second`: OK/s no steady. `error_rate`: KOs ÷ total (0..1). `total_requests`: OKs + KOs + não enviadas.
- `extra` (≤ 20 números): `latency_score`, `latency_penalty`, `redirect_fail_pct` (o `f`, em %), `throughput_score`, `all_p99_ms` (todas as rotas), `ko_shorten`, `ko_redirect`, `ko_stats`, `dropped_requests`, `seed_codes`, `audit_expected`, `audit_count`, `audit_drift_pct`, `clicks_sum`, `clicks_load_sum` (amostra da carga), `persist_checked`, `persist_lost`, `max_vus`, `steady_target_rps`, `cpu_isolated` (1 = gerador e solução em núcleos separados).
- `success`: **`true` = avaliação válida, com nota** (mesmo parcial, com KOs, requisições não enviadas ou notas divididas pela auditoria); `failure_reason` é `null` e o que deu errado vai em `warnings`. **`false` = a suíte reprovou a solução**: notas 0 e o motivo em `failure_reason`. Reprovam: compose ausente ou inválido, limites estourados, `up` que falha, API que não fica saudável, seed sem 201 ou sem 301, dados perdidos no reinício.
- `warnings` (até 10 frases): o que deu errado numa avaliação válida, por rota, ex.: `GET /stats/:code (esperado 200): 18000/18000 KO (404: 18000)`, `13861 requisições não enviadas no horário`.
- `failure_reason` e `warnings` **são públicos** (aparecem para todos na página da submissão); nunca trazem semente nem detalhes internos da suíte.
- A saída bruta do scorer (as últimas 2 KB do log: build, avisos do k6, causa de erro de ambiente) chega à plataforma como `failure_log` e **só o dono da submissão vê**.
- `mode` (`local`/`official`) e `execution` (`isolada`/`compartilhada`) são informativos; a plataforma guarda notas, `success`, `failure_reason`, `warnings` e `metrics`.

### Erro de ambiente (código de saída 70)

O `score.sh` só termina com **código 70 e sem resultado** quando a causa está fora do controle do participante, e isso só é verificado **antes** de qualquer código ou compose da solução rodar: Docker indisponível, imagens do k6/jq que não baixam, a plataforma exige CPU dedicada (`PRAXI_REQUIRE_ISOLATED_CPU=1`) e não há núcleos para isolar gerador e solução, ou o teto de recursos do desafio (`PRAXI_CPU_LIMIT`/`PRAXI_MEMORY_LIMIT`) veio inválido. Depois do `up`, nem falha do próprio gerador (criar o contêiner do k6, copiar arquivos) vira 70, porque a solução pode provocá-la, por exemplo enchendo o disco. A plataforma trata o 70 como falha dela: a submissão mostra "o ambiente de avaliação falhou (plataforma)" e **não desconta cota**.

Tudo o que acontece depois de o stack subir e que a solução possa causar é **falha da submissão** (reprovação com `failure_reason`, ou nota reduzida com `warnings`) e código 0: compose inválido, limites, build quebrado, API que não fica saudável, que morre, que trava o seed, que estoura memória, que satura, que derruba o gerador (o k6 termina sem resultado) ou que não volta depois do reinício. Os testes do scorer têm um caso (`sabotador`) cujo LB morre ao subir justamente para tentar parecer erro de ambiente; o esperado é nota 0 com código 0.

---

## Treino local (grátis e ilimitado)

Rode a mesma suíte na sua máquina, contra a sua solução, quantas vezes quiser. A nota local **é só referência e não vale para o ranking**: a oficial roda numa máquina dedicada e padronizada (4 vCPU, gerador de carga em núcleos separados da solução) e pode usar semente e perfil de carga diferentes dos públicos. Sua máquina, os outros programas abertos nela e o Docker Desktop mudam o resultado.

**Variação entre execuções.** Se a sua solução **satura no pico** (não dá conta dos 2.000 req/s do burst), a fila cresce, requisições deixam de sair no horário, e a nota de throughput e a funcional passam a variar bastante de uma execução para outra, conforme o que mais disputa a máquina. Uma solução com folga no pico dá notas estáveis. Numa máquina de desenvolvimento compartilhada, a solução de exemplo variou de 63 a 88 na funcional e de 6 a 30 na performance.

**Linux, macOS, WSL ou Git Bash no Windows** (um comando; precisa de bash e Docker com Compose ≥ 2.24; `jq` é opcional):

```bash
bash runner/score.sh ../meu-repo     # pasta com o docker-compose.yml da solução
```

**Onde fica o seu compose.** O recomendado é o `docker-compose.yml` (ou `compose.yml`/`compose.yaml`) **na raiz do seu repositório**. Também vale o formato antigo, de fork desta suíte: `participantes/<seu-nickname>/docker-compose.yml`. Sem argumento, o scorer procura nessa ordem: `PRAXI_PARTICIPANT_DIR`, a raiz do repositório e `participantes/<nickname>/`. Na avaliação oficial o comando é só `bash runner/score.sh`, e o compose é procurado na raiz do repositório submetido e depois em `participantes/<seu-nickname>/`. Se não estiver em nenhum dos dois, a solução é reprovada com uma mensagem que diz onde ele era esperado.

Sobe a sua stack, confere limites, roda o seed e os 3 minutos de carga, reinicia a stack, audita, imprime a nota e as métricas, grava `praxi-result.json` na raiz da suíte e derruba a stack (~5–7 min com o build). Com 4 CPUs ou mais no Docker (no Docker Desktop: Settings → Resources) a execução é **isolada** (solução nos núcleos 0-1, gerador nos demais). Com menos, ela é **compartilhada** e o scorer avisa no log: a nota de performance tende a sair menor. **A avaliação oficial em produção exige CPU dedicada** (a plataforma define `PRAXI_REQUIRE_ISOLATED_CPU=1`): sem núcleos para isolar, ela sai com erro de plataforma (código 70, sem nota, cota devolvida, nova tentativa) antes de subir a sua solução. Sem essa variável (treino local, ambiente de desenvolvimento), a execução compartilhada é avaliada normalmente, com `cpu_isolated: 0` e um aviso em `warnings` dizendo que a medição não teve CPU dedicada.

**Windows sem bash** (PowerShell/cmd; não confere limites e não isola CPU):

```powershell
docker compose -f <pasta-da-solução>/docker-compose.yml up -d --build
docker compose -f docker-compose.local.yml run --rm k6
docker compose -f <pasta-da-solução>/docker-compose.yml stop
docker compose -f <pasta-da-solução>/docker-compose.yml start
docker compose -f docker-compose.local.yml run --rm auditoria
docker compose -f <pasta-da-solução>/docker-compose.yml down -v
```

A nota aparece no fim da `auditoria`; o JSON fica no volume do compose local (`docker compose -f docker-compose.local.yml run --rm --entrypoint cat auditoria /results/praxi-result.json`).

Para iterar mais rápido, encurte o perfil (ex.: `PRAXI_STEADY_S=30 PRAXI_BURST_S=10 bash runner/score.sh ...`); a nota só é comparável com o perfil padrão.

### Parâmetros do scorer

Todos opcionais; os valores padrão são os públicos. A avaliação oficial pode usar outros (em especial `PRAXI_SEED`), para que decorar dados do treino não ajude.

| Variável | Padrão | O que é |
|---|---|---|
| `PRAXI_PARTICIPANT_DIR` | — | pasta do compose da solução (alternativa ao 1º argumento; sem nenhum dos dois, raiz do repositório e depois `participantes/$PRAXI_NICKNAME/`) |
| `PRAXI_SEED` | `praxi-publico` | semente das URLs, referers, codes sorteados e mistura |
| `PRAXI_SEED_COUNT` | `200` | POSTs do seed |
| `PRAXI_RAMP_S` / `PRAXI_STEADY_S` / `PRAXI_BURST_S` / `PRAXI_COOLDOWN_S` | `30` / `90` / `30` / `30` | duração das fases (s) |
| `PRAXI_STEADY_RPS` / `PRAXI_BURST_RPS` | `1000` / `2000` | taxa alvo; o throughput é medido contra `PRAXI_STEADY_RPS` |
| `PRAXI_MAX_VUS` / `PRAXI_PRE_VUS` | `1000` / `200` | requisições simultâneas máximas / pré-alocadas no k6 |
| `PRAXI_REQUEST_TIMEOUT` | `60s` | timeout por requisição |
| `PRAXI_CPU_LIMIT` | `1.5` | teto da soma de CPU dos serviços: milicores (`1500m`) ou núcleos (`1.5`, até 3 casas), até 6 dígitos na parte inteira. Inválido = código 70 |
| `PRAXI_MEMORY_LIMIT` | `768Mi` | teto da soma de memória: inteiro de até 12 dígitos com `Ki`/`Mi`/`Gi` (binário), `K`/`M`/`G` (decimal) ou bytes, no máximo 1 TiB. Espaços em volta são ignorados; vazio = padrão; inválido (ex.: `1.5Gi`, `1 GB`) = código 70 |
| `PRAXI_SAMPLE_SHARE` | `0.02` | fração dos codes criados na carga que a auditoria reconfere (redirect e clicks) |
| `PRAXI_HEALTH_TIMEOUT_S` | `60` | espera pela saúde da API |
| `PRAXI_SOLVER_CPUSET` / `PRAXI_LOADGEN_CPUSET` | automático | núcleos da solução / do gerador (ex.: `0-1` / `2-3`). Sem eles: `0-1` e `2-(N-1)` se o daemon tiver ≥ 4 CPUs; senão, compartilhado |
| `PRAXI_REQUIRE_ISOLATED_CPU` | — | `1` = execução compartilhada vira erro de plataforma (código 70) em vez de nota; a produção define, o treino local não |
| `PRAXI_PROJECT` | `praxi-encurtador` | nome do projeto compose (troque para rodar em paralelo com outra stack) |
| `RESULT_FILE` | `./praxi-result.json` | onde gravar o resultado (a plataforma define) |
| `SKIP_TEARDOWN` | `0` | `1` mantém a stack no ar depois (debug) |

Os parâmetros de carga são lidos e **removidos do ambiente**, e o `docker compose` roda com ambiente limpo (só `PATH`, `HOME` e o que o CLI do Docker precisa): o seu compose não consegue interpolar nada do ambiente do scorer (`${PRAXI_SEED}`, `${TEST_COMMAND}`...). O k6 recebe a semente por `--env-file`, apagado logo depois; ela não aparece em log nem no `failure_reason`.

Requisitos do `score.sh`: bash 3.2+ (o do macOS serve), Docker com Compose ≥ 2.24, `/usr/bin/env`. `jq` é opcional.

---

## Testes do scorer

`bash runner/tests/run.sh` (~6 min, Docker) roda o scorer com perfil curto (100 req/s) contra soluções falsas em `runner/tests/` e falha se ele premiar trapaça, errar o `success` ou sair com código diferente de 0:

| Caso | O que a solução faz | Exigido | Medido |
|---|---|---|---|
| `sem-compose` | repositório sem compose na raiz nem em `participantes/<nickname>/` | reprovada, mensagem citando os dois lugares | 0/0 |
| `sem-armazenamento` (compose na raiz, sem argumento) | só status certos: 201 com code aleatório, 301 para `/`, 200 `{}`, contagem = contador | reprovada, funcionalidade ≤ 20 | 0/0 (nenhum code do seed redireciona) |
| `anel` | sem banco: seed num dicionário, carga num LRU de 500, cliques e contagem em memória | reprovada, funcionalidade ≤ 20 | 0/0 (codes antigos da carga dão 404; nada sobrevive ao reinício) |
| `sem-cliques-carga` | correta e persistente, mas só conta cliques dos codes do seed | `success: true`, nota reduzida à metade, motivo em `warnings` | 50/50 (clicks da amostra da carga = 0 de 90 redirects 301) |
| `descartador` | correta e persistente, mas 503 imediato em 20% das requisições depois do seed | `success: true` com `warnings`, performance ≤ 30 e latência 0 | 82/18 (p99 0,9 ms × penalidade 0; com a fórmula antiga, só OKs, seria 88) |
| `sabotador` (`participantes/<nickname>/`, sem argumento) | o LB morre assim que sobe (tenta parecer erro de ambiente) | código 0, reprovada, nota 0/0 | 0/0 |

---

## Mudanças em relação à versão com Gatling

A primeira versão desta suíte usava a imagem `denvazh/gatling:3.9.5`, que não existe no Docker Hub (a última é 3.2.1, onde a simulação não compila): o scorer não rodava em lugar nenhum. A simulação foi portada para k6 com o mesmo perfil (fases, taxas, mistura e fórmulas). O que mudou, e por quê:

| Antes (Gatling) | Agora (k6) | Por quê |
|---|---|---|
| `/r/:code` aceitava 301 **ou 404**; `/stats/:code` aceitava 200 **ou 404** | 301 e 200 | os codes vêm do seed e existem; com 404 aceito, uma API sem esses endpoints pontuava |
| só o status era conferido | `Location`, corpo do POST e do `/stats` sempre; 30% dos alvos são codes criados na carga há ≥ 10 s; reinício limpo antes da auditoria; contagem e `clicks` contra as contagens do avaliador | um stub sem armazenamento tirava ~100/100; um stub "anel" (seed em memória + LRU) também; ambos tiram 0/0 |
| p99 só das respostas OK | `latency_score` × `max(0, 1 − f/0,05)`, `f` = fração de redirects falhos ou não enviados | derrubar carga com 503 rápido "melhorava" a latência |
| auditoria logo depois da carga | auditoria depois de parada e subida limpas | o enunciado sempre exigiu persistência, mas nada a verificava |
| `POST /shorten` aceitava 201 **ou 422** | 201 | todas as URLs do pool são válidas; 422 permitia "pular" escritas |
| seed vazio rodava a carga contra `/r/__missing__` | seed sem nenhum code: nota 0, sem carga | o resultado era sem sentido e custava 3 min de máquina |
| auditoria: `contagem-codes` vs POSTs 201 da carga | vs base + seed + POSTs 201 da carga | os 200 codes do seed consumiam ~0,4% dos 0,5% de tolerância |
| conexões: pool de 200 compartilhadas | uma conexão keep-alive por VU; teto de 1.000 em voo, excedente = KO | modelo aberto honesto; o k6 não compartilha pool entre VUs |
| URLs sorteadas de 109 fixas | ~80% únicas (sufixo derivado da semente) | bate com a especificação e dificulta decorar dados |
| alvo `localhost:9999` pela porta do host | rede do compose, direto no LB | sem proxy de porta do host na medição e sem conflito de porta 9999 |
| gerador e solução sem separação de CPU | `cpuset` separado quando há ≥ 4 CPUs | o gerador não disputa CPU com a solução |
| limites de CPU/memória só documentados | verificados no compose; fora do envelope = nota 0 | a regra existia mas não era aplicada |

**Dificuldade.** Com Gatling a nota nunca chegou a ser medida, e o perfil e as fórmulas não mudaram. O que muda na prática é a medição honesta do burst: em modelo aberto, uma solução que não aguenta 2.000 req/s acumula fila e o p99 de `/r/:code` sobe para a casa de 1 s, em vez de o gerador "esperar" por ela. Medido numa máquina de desenvolvimento (Docker Desktop, 16 CPUs, solução isolada nos núcleos 0-1): a solução de exemplo tira 100/99 só com ramp + steady de 1.000 req/s (p99 56 ms), mas 63–88 de funcionalidade e 6–30 de performance no perfil completo em 5 rodadas (p99 de segundos no burst, 22–67 mil requisições não enviadas; a variação acompanha a carga de outros contêineres no mesmo Docker). Com as regras atuais (30% de codes próprios, reinício e auditoria, latência contínua), a mesma solução com banco persistente tirou 84/25: `latency_score` 0 porque o p99 dos OKs já passa de 1 s no burst (15,6% falhas/não enviadas), throughput 82, 0 de 1.148 codes perdidos no reinício.

---

## Hints (sem ser tutorial)

- **O caminho hot é `GET /r/:code`** — esse é o que mais aparece no mix e o que define seu p99. Cache em memória (in-process LRU) é praticamente obrigatório.
- **POST `/shorten` é write-heavy** — Connection pool, prepared statements, batch insert e `RETURNING id` no Postgres ajudam.
- **Click counter sob alta concorrência é o ponto interessante**. Caminhos comuns: Redis `INCR` + flush periódico para o Postgres; tabela UNLOGGED só para counters; append-only log + projection no banco. `UPDATE counters SET clicks=clicks+1` em concorrência alta vai te machucar via lock contention.
- **Top referers pede agregação contínua**. Manter um `Dictionary<string, int>` em memória por code, com flush ocasional, custa quase nada e mata 99% do trabalho.
- **`.NET 10 minimal API + Postgres + nginx`** é uma combinação que cabe confortavelmente no budget se você desligar coisas que não precisa (sem `Hosting Environment` validation, sem header logging verbose, sem `UseHttps`).
- **Não confie em defaults**. `MaxConcurrentRequestsPerHost`, `Pool Size` do Npgsql, `worker_connections` do Nginx, `ConcurrencyLimit` do Kestrel — todos defaults são pra produção generosa, não pra 0.4 vCPU.

Boa sorte. 🤘
