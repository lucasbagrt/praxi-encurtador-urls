# Stress test (Gatling)

Cenário escrito do zero para o desafio Praxi · Encurtador de URLs. Não derivado de qualquer simulação externa; ver [`../NOTICE.md`](../NOTICE.md).

## Como o runner invoca

O orquestrador `runner/score.sh` chama o Gatling via container Docker:

```bash
docker run --rm \
  -v "$(pwd)/stress-test:/opt/gatling/user-files:ro" \
  -v "$(pwd)/stress-test/results:/opt/gatling/results" \
  --network host \
  denvazh/gatling:3.9.5 \
  -s shortener.ShortenerSimulation \
  -nr -rf /opt/gatling/results
```

- `-nr` = "no reports" (não gera HTML; o parser lê o `simulation.log` direto)
- `-rf` = pasta de results, persistida no host

## Estrutura

- `simulations/shortener/ShortenerSimulation.scala` — o cenário (3 fases medidas + seed)
- `simulations/shortener/data/url-pool.csv` — pool de URLs reais para POSTs (variedade de hosts → exercita `top_referers`)
- `results/` — gerado a cada run, gitignored

## Inputs adicionais (em runtime)

`runner/seed.sh` gera, **antes** de rodar o Gatling:

- `simulations/shortener/data/seed.csv` — pares `(code, url)` resultantes dos 200 POSTs serializados feitos contra a API do solver. As fases medidas leem desse arquivo para hits em `/r/:code` e `/stats/:code`.

Se `seed.csv` está vazio (porque o solver retorna 501 no `/shorten`), as fases de redirect e stats vão gerar 100% de 404, mas o cenário ainda roda — funciona como sanity check do template.

## Output que o parser consome

O Gatling escreve `results/<runId>/simulation.log` em formato TSV. `runner/parse_gatling.py` lê esse arquivo e calcula:

- `OKs` / `KOs` totais → `functionality_score`
- p99 do request `r-redirect` → `latency_score`
- RPS médio durante a janela steady (segundo 30 a 120) → `throughput_score`
- `success` baseado em divergência de `contagem-codes` pós-teste

Detalhe do parsing em `runner/parse_gatling.py`.
