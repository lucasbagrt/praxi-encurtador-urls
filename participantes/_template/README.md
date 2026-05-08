# Template — `participantes/_template/`

Sua submissão começa aqui. Copie esta pasta inteira para `participantes/<seu-nickname>/` e edite o que precisar.

```bash
cp -r participantes/_template participantes/lucasbagrt
cd participantes/lucasbagrt
```

## O que você toca

- `api/Program.cs` — endpoints stubados em 501. Substitua pela sua implementação. Ou jogue fora e reescreva em outra stack (Node, Go, Python, Rust...) — só respeite o contrato HTTP de [INSTRUCOES.md](../../INSTRUCOES.md).
- `api/Dockerfile` — atualmente um multi-stage .NET 10. Troque conforme sua stack.
- `api/PraxiShortener.csproj` — descarta se não for .NET.
- `nginx/nginx.conf` — load balancer round-robin sobre `api1` + `api2`. Pode trocar por Traefik, Caddy, HAProxy. A única regra é expor a porta `9999` no host.
- `docker-compose.yml` — topologia + budget. Se trocar de banco, mantenha o budget total dentro de 1.5 vCPU + 768 MB.

## O que você NÃO toca

- O contrato HTTP definido em INSTRUCOES.md (status codes, payload shapes, headers).
- A porta exposta `9999` no LB (o load test bate exatamente nela).
- O endpoint `/admin/contagem-codes` retornando contagem **strict consistent** (sem cache, sem stale).

## Self-test local

A partir da raiz do repo (não desta pasta):
```bash
docker compose -f docker-compose.local.yml up --build
```

O runner sobe sua stack, roda o seed + Gatling, e imprime o JSON de score no fim. Se ficar vermelho com KOs, abra o `stress-test/results/<runId>/index.html` (Gatling html report) pra entender quais asserts falharam.
