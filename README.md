# Praxi · Encurtador de URLs (Load Test)

> Primeiro desafio da plataforma [Praxi](https://github.com/Skaldi-Lab) no formato **Rinha-style**: API HTTP testada sob carga, com budget apertado de CPU/memória no docker-compose.

## TL;DR

Você implementa uma API encurtadora de URLs com analytics de cliques, rodando em docker-compose com **no máximo 1.5 vCPU + 768 MB** distribuídos entre todos os serviços. Um cenário de load test (Gatling) bate na sua API por 3 minutos misturando POSTs, GETs de redirect e GETs de stats. Seu score combina **funcionalidade** (quantos requests passaram com status correto) e **performance** (p99 de latência no caminho hot + throughput sustentado).

## Como começar

1. **Leia o [INSTRUCOES.md](./INSTRUCOES.md)** — spec completa de endpoints, validações, restrições e fórmula de scoring.
2. **Copie o template**:
   ```bash
   cp -r participantes/_template participantes/<seu-nickname>
   ```
3. **Implemente** dentro de `participantes/<seu-nickname>/api/Program.cs` (ou substitua por outra stack — a única regra é respeitar o contrato HTTP e o budget do docker-compose).
4. **Self-test local**:
   ```bash
   docker compose -f docker-compose.local.yml up --build
   ```
   No fim, o runner imprime o JSON com seu score local. Itera, otimiza, repete.
5. **Submeta** seu repo (fork deste, com sua pasta `participantes/<seu-nickname>/`) na plataforma Praxi.

## Score em uma linha

```
final_json = {
  "functionality_score": 100 * (OKs / (OKs + KOs)),       // 0–100
  "performance_score":   0.7 * latency(p99 /r/) + 0.3 * throughput,  // 0–100
  "success":             contagem-codes pós-teste bate ±0.5%
}
```

Detalhes em [INSTRUCOES.md § Score model](./INSTRUCOES.md#score-model).

## Topologia exigida

```
        Gatling
          │
          ▼
       Nginx LB  ──┬──> API instance 1 ──┐
                   └──> API instance 2 ──┴──> Postgres / MySQL / MongoDB
```

Mínimo: 1 LB + 2 instâncias da API + 1 banco persistente. Cache (Redis, in-memory) é opcional e cabe dentro do budget se for enxuto.

## Budget do docker-compose

**Total ≤ 1.5 vCPU + 768 MB** somando TODOS os serviços. Sugestão de partição em [INSTRUCOES.md § Restrições](./INSTRUCOES.md#restrições-obrigatórias).

## Atribuição

Inspirado no formato da [Rinha de Backend](https://github.com/zanfranceschi/rinha-de-backend-2023-q3) — ver [NOTICE.md](./NOTICE.md). Sem código derivado.

## Licença

[MIT](./LICENSE).
