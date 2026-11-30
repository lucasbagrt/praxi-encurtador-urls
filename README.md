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

**Total ≤ 1.5 vCPU + 768 MB** somando TODOS os serviços. Sugestão de partição em [INSTRUCOES.md § Restrições](./INSTRUCOES.md#restrições-obrigatórias).

## Atribuição

Inspirado no formato da [Rinha de Backend](https://github.com/zanfranceschi/rinha-de-backend-2023-q3) — ver [NOTICE.md](./NOTICE.md). Sem código derivado.

## Licença

[MIT](./LICENSE).
