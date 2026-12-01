# Praxi · Encurtador de URLs (Load Test)

> Primeiro desafio da plataforma [Praxi](https://github.com/Skaldi-Lab) no formato **Rinha-style**: API HTTP testada sob carga, com budget apertado de CPU/memória no docker-compose.

## TL;DR

Você implementa uma API encurtadora de URLs com analytics de cliques, rodando em docker-compose com **no máximo 1.5 vCPU + 768 MB** distribuídos entre todos os serviços. Um cenário de load test (k6, modelo aberto) bate na sua API por 3 minutos misturando POSTs, GETs de redirect e GETs de stats. Seu score combina **funcionalidade** (quantos requests passaram com status correto) e **performance** (p99 de latência no caminho hot + throughput sustentado).

## Como começar

1. **Leia o [INSTRUCOES.md](./INSTRUCOES.md)** — spec completa de endpoints, validações, restrições e fórmula de scoring.
2. **Crie o seu repositório a partir do template**, com o `docker-compose.yml` na raiz:
   ```bash
   cp -r participantes/_template/. ../meu-repo/
   ```
   (O formato antigo, um fork desta suíte com a solução em `participantes/<seu-nickname>/`, continua aceito.)
3. **Implemente** em `api/Program.cs` (ou substitua por outra stack — a única regra é respeitar o contrato HTTP e o budget do docker-compose).
4. **Treino local** (grátis e ilimitado; a nota local não vale para o ranking), a partir da raiz desta suíte:
   ```bash
   bash runner/score.sh ../meu-repo
   ```
   Precisa de bash (Linux, macOS, WSL ou Git Bash no Windows) e Docker com Compose ≥ 2.24. No fim imprime a nota e as métricas e grava `praxi-result.json`. Sem bash no Windows, veja [INSTRUCOES.md § Treino local](./INSTRUCOES.md#treino-local-grátis-e-ilimitado).
5. **Submeta** seu repositório na plataforma Praxi.

## Score em uma linha

```
final_json = {
  "functionality_score": 100 * (OKs / (OKs + KOs)),       // 0–100
  "performance_score":   0.7 * latency(p99 /r/) + 0.3 * throughput,  // 0–100
  "success":             true = avaliação válida com nota; false = reprovada (notas 0)
}
```

Detalhes em [INSTRUCOES.md § Score model](./INSTRUCOES.md#score-model).

## O que cada situação devolve

Todo caminho do `runner/score.sh`. `success: true` = avaliação válida com nota (mesmo reduzida); `success: false` = a suíte não pôde avaliar a solução (notas 0, sem pontos). Os textos são públicos e nunca trazem semente nem detalhes internos.

| Situação | Código de saída | `success` | Nota | Texto |
|---|---|---|---|---|
| Docker inacessível, imagem do k6/jq indisponível, `PRAXI_REQUIRE_ISOLATED_CPU=1` (produção) sem núcleos para isolar gerador e solução, ou `PRAXI_CPU_LIMIT`/`PRAXI_MEMORY_LIMIT` inválidos (checagens antes de qualquer coisa do participante rodar) | 70 | — (sem resultado) | — (cota devolvida) | só no log do dono |
| `docker-compose.yml` não encontrado (raiz do repositório nem `participantes/<nickname>/`, ou a pasta indicada) | 0 | `false` | 0/0 | `failure_reason` |
| `docker compose config` falha | 0 | `false` | 0/0 | `failure_reason` |
| Limite de CPU/memória ausente, ilegível ou soma acima do teto do desafio (`PRAXI_CPU_LIMIT`/`PRAXI_MEMORY_LIMIT` da plataforma; padrão 1,5 vCPU / 768 MB) | 0 | `false` | 0/0 | `failure_reason` citando o teto efetivo |
| Nenhum serviço publica a porta 9999 | 0 | `false` | 0/0 | `failure_reason` |
| `docker compose up` falha (build quebrado, imagem inexistente...) | 0 | `false` | 0/0 | `failure_reason` |
| API não responde 2xx em `GET /admin/contagem-codes` em 60 s | 0 | `false` | 0/0 | `failure_reason` |
| Seed: nenhum `POST /shorten` devolve 201 com code válido | 0 | `false` | 0/0 | `failure_reason` |
| Seed: nenhum code criado redireciona (301) para a URL original | 0 | `false` | 0/0 | `failure_reason` |
| Gerador de carga não pôde ser criado ou terminou sem resultado depois de a solução subir (ex.: disco cheio, respostas gigantes) | 0 | `false` | 0/0 | `failure_reason` |
| Persistência: mais de 0,5% dos codes conferidos não redirecionam depois do reinício limpo, ou a API não volta | 0 | `false` | 0/0 | `failure_reason` (+ KOs da carga em `warnings`) |
| Auditoria depois do reinício diverge: contagem de codes, soma de `clicks` (seed ou amostra da carga) ou `/stats` inválido | 0 | `true` | calculada e **dividida por 2** | `warnings`: o que foi comparado, quanto divergiu e que a nota foi reduzida à metade |
| Carga com KOs por rota ou requisições não enviadas no horário | 0 | `true` | calculada | `warnings` (uma frase por rota) |
| Execução sem CPU dedicada, sem `PRAXI_REQUIRE_ISOLATED_CPU` (treino local, desenvolvimento) | 0 | `true` | calculada, `cpu_isolated: 0` | `warnings`: a medição não teve CPU dedicada |
| Tudo certo | 0 | `true` | calculada | `warnings: []` |

Com `success: true`, `failure_reason` é sempre `null`.

## Topologia exigida

```
          k6
          │
          ▼
       Nginx LB  ──┬──> API instance 1 ──┐
                   └──> API instance 2 ──┴──> Postgres / MySQL / MongoDB
```

Mínimo: 1 LB + 2 instâncias da API + 1 banco persistente. Cache (Redis, in-memory) é opcional e cabe dentro do budget se for enxuto.

## Budget do docker-compose

**Total ≤ 1.5 vCPU + 768 MB** somando TODOS os serviços (ou o teto do cadastro do desafio na plataforma, se diferente). Sugestão de partição em [INSTRUCOES.md § Restrições](./INSTRUCOES.md#restrições-obrigatórias).

## Atribuição

Inspirado no formato da [Rinha de Backend](https://github.com/zanfranceschi/rinha-de-backend-2023-q3) — ver [NOTICE.md](./NOTICE.md). Sem código derivado.

## Licença

[MIT](./LICENSE).
