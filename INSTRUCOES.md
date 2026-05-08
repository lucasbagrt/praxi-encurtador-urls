# Instruções — Praxi · Encurtador de URLs (Load Test)

## Resumo

- API HTTP que encurta URLs e expõe analytics de cliques.
- Deploy obrigatório via **docker-compose** com limites de CPU e memória.
- Topologia exigida: **load balancer + ≥2 instâncias da API + 1 banco persistente** (Postgres, MySQL ou MongoDB).
- Budget total: **1.5 vCPU + 768 MB** somando todos os serviços.
- Avaliação via **Gatling** rodando um cenário de 3 minutos contra a porta `9999` do seu LB.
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
- Verificado **pós-teste**: tem que bater (±0.5%) com o número de POSTs `/shorten` que receberam 201 durante o cenário.
- **Não pode ser eventually consistent.** Se você usa cache no resto da API, esse endpoint precisa ler do source of truth (banco persistente).

---

## Restrições obrigatórias

### Banco persistente

Postgres, MySQL ou MongoDB — sua escolha. Click counter pode usar cache (Redis, in-memory), mas o **estado final pós-teste tem que estar no DB persistente**: se eu derrubar e subir os containers (sem `-v`), `contagem-codes` continua batendo.

### Topologia

```
Gatling ──> Nginx (ou outro LB) ──┬──> API 1 ──┐
                                  └──> API 2 ──┴──> DB
```

Mínimo:
- 1 LB exposto na **porta 9999** do host (`http://localhost:9999`)
- ≥ 2 instâncias da API (round-robin ou least-conn)
- 1 banco persistente

Cache opcional (Redis recomendado, mas qualquer coisa cabe se respeitar o budget).

### Budget de recursos no docker-compose

**Total ≤ 1.5 vCPU + 768 MB** somando TODOS os serviços. Use `deploy.resources.limits` no docker-compose.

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

## Cenário do load test (Gatling)

Duração total: **3 minutos**. Roda contra `http://localhost:9999`.

### Fase 0 — Seed (não conta no score)

200 POSTs serial em `/shorten` antes do cenário começar. Os codes retornados ficam num arquivo `seed.csv` que as próximas fases consomem para hits em `/r/:code` e `/stats/:code`.

### Fases medidas

| Fase | Duração | RPS alvo | Mistura |
|---|---|---|---|
| Ramp-up | 30s | 0 → 1.000 | Mix abaixo |
| Steady | 90s | 1.000 sustentado | Mix abaixo |
| Burst | 30s | 2.000 (pico) | Mix abaixo |
| Cooldown | 30s | 1.000 → 0 | Mix abaixo |

### Mistura

- **60% GET `/r/:code`** — codes do `seed.csv`
- **30% POST `/shorten`** — URLs aleatórias (~80% únicas, ~20% duplicadas)
- **10% GET `/stats/:code`** — codes do `seed.csv`

Cada request tem assertion de status code esperado. Mismatch = **KO** no relatório Gatling.

---

## Score model

### Functionality score (0–100)

```
functionality_score = 100 * OKs / (OKs + KOs)
```

Onde `OKs` e `KOs` são o que o Gatling reporta no fim das 4 fases medidas. Status codes errados, timeouts, conexões recusadas — tudo é KO.

### Performance score (0–100)

```
performance_score = 0.7 * latency_score + 0.3 * throughput_score
```

**`latency_score`** baseado em **p99 de `/r/:code`** (caminho hot):
- p99 ≤ 50 ms → 100
- p99 ≥ 500 ms → 0
- Entre, linear: `100 * (500 - p99_ms) / 450`, clampado a [0, 100].

**`throughput_score`** baseado em RPS médio sustentado durante a fase Steady:
- RPS médio ≥ 1.000 → 100
- RPS médio ≤ 500 → 0
- Entre, linear: `100 * (rps_avg - 500) / 500`, clampado a [0, 100].

### Hard fail (auditoria de data-loss)

Se `GET /admin/contagem-codes` pós-cooldown divergir mais de **0.5%** do número de POSTs com 201 contabilizados pelo Gatling, ambos os scores são **divididos por 2** e `success = false`. Cache desalinhado com o banco persistente é a causa mais comum.

---

## Hints (sem ser tutorial)

- **O caminho hot é `GET /r/:code`** — esse é o que mais aparece no mix e o que define seu p99. Cache em memória (in-process LRU) é praticamente obrigatório.
- **POST `/shorten` é write-heavy** — Connection pool, prepared statements, batch insert e `RETURNING id` no Postgres ajudam.
- **Click counter sob alta concorrência é o ponto interessante**. Caminhos comuns: Redis `INCR` + flush periódico para o Postgres; tabela UNLOGGED só para counters; append-only log + projection no banco. `UPDATE counters SET clicks=clicks+1` em concorrência alta vai te machucar via lock contention.
- **Top referers pede agregação contínua**. Manter um `Dictionary<string, int>` em memória por code, com flush ocasional, custa quase nada e mata 99% do trabalho.
- **`.NET 10 minimal API + Postgres + nginx`** é uma combinação que cabe confortavelmente no budget se você desligar coisas que não precisa (sem `Hosting Environment` validation, sem header logging verbose, sem `UseHttps`).
- **Não confie em defaults**. `MaxConcurrentRequestsPerHost`, `Pool Size` do Npgsql, `worker_connections` do Nginx, `ConcurrencyLimit` do Kestrel — todos defaults são pra produção generosa, não pra 0.4 vCPU.

Boa sorte. 🤘
