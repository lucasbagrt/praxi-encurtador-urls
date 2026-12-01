# Template — `participantes/_template/`

Sua submissão começa aqui. Copie o conteúdo desta pasta para a **raiz do seu repositório** (recomendado) e edite o que precisar:

```bash
cp -r participantes/_template/. ../meu-repo/
```

Também é aceito o formato antigo: um fork desta suíte com a solução em `participantes/<seu-nickname>/`.

## O que você toca

- `api/Program.cs` — endpoints stubados em 501. Substitua pela sua implementação. Ou jogue fora e reescreva em outra stack (Node, Go, Python, Rust...) — só respeite o contrato HTTP de [INSTRUCOES.md](../../INSTRUCOES.md).
- `api/Dockerfile` — atualmente um multi-stage .NET 10. Troque conforme sua stack.
- `api/PraxiShortener.csproj` — descarta se não for .NET.
- `nginx/nginx.conf` — load balancer round-robin sobre `api1` + `api2`. Pode trocar por Traefik, Caddy, HAProxy. A única regra é expor a porta `9999` no host.
- `docker-compose.yml` — topologia + budget. Se trocar de banco, mantenha o budget total dentro de 1.5 vCPU + 768 MB.

## O que você NÃO toca

- O contrato HTTP definido em INSTRUCOES.md (status codes, payload shapes, headers).
- A porta `9999` publicada pelo LB (`ports: ["9999:<porta>"]`): o scorer acha o LB por ela.
- As regras do compose em [INSTRUCOES.md § Regras do docker-compose](../../INSTRUCOES.md#regras-do-docker-compose-verificadas-antes-da-carga) (sem `privileged`, sem docker.sock nem caminhos fora do repositório, limites em todo serviço).
- O endpoint `/admin/contagem-codes` retornando contagem **strict consistent** (sem cache, sem stale).

## Self-test local

A partir da raiz desta suíte:
```bash
bash runner/score.sh ../meu-repo        # ou participantes/<seu-nickname> no formato antigo
```

O scorer sobe sua stack, confere os limites, roda o seed e a carga (k6) e imprime a nota no fim. Se houver KOs, o `failure_reason` diz por rota quais status vieram (ex.: `GET /stats/:code (esperado 200): ... (404: 18000)`).
