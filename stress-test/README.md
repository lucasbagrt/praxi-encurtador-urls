# Stress test (k6)

Cenário escrito do zero para o desafio Praxi · Encurtador de URLs. Não derivado de qualquer simulação externa; ver [`../NOTICE.md`](../NOTICE.md).

## Arquivos

- `shortener.js`: o cenário inteiro. `setup()` espera a API e faz o seed; a função padrão dispara uma requisição por iteração (60% redirect, 30% shorten, 10% stats) com o executor `ramping-arrival-rate` (modelo aberto); `teardown()` faz a auditoria; `handleSummary()` calcula as notas e grava o `praxi-result.json`.
- `url-pool.csv`: pool de URLs para os POSTs (variedade de hosts exercita `top_referers`).

## Como o scorer invoca

`runner/score.sh` cria um contêiner `grafana/k6` (fixado por digest) na rede do compose da solução, copia estes dois arquivos para dentro com `docker cp` (não depende de bind mount, então funciona igual no Windows, no macOS, no Linux e no executor da plataforma), roda `k6 run -q shortener.js` e copia o resultado de volta:

```bash
docker create --name praxi-encurtador-k6 --network <rede-do-compose> --cpuset-cpus 2-3 \
  -e TARGET_BASE_URL=http://<servico-do-lb>:<porta> -w /tmp grafana/k6:2.3.0@sha256:... run -q shortener.js
docker cp stress-test/shortener.js praxi-encurtador-k6:/tmp/
docker cp stress-test/url-pool.csv praxi-encurtador-k6:/tmp/
docker start -a praxi-encurtador-k6
docker cp praxi-encurtador-k6:/tmp/praxi-result.json .
```

Variáveis lidas pelo script: ver [INSTRUCOES.md § Parâmetros do scorer](../INSTRUCOES.md#parâmetros-do-scorer). Ele também roda sozinho contra uma API já no ar (`docker compose -f docker-compose.local.yml run --rm k6`).
