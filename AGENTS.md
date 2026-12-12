# AGENTS.md — regras para agentes de código neste repositório

## Contexto

`Arandu-Phoenix` é um workspace separado para evoluir o Arandu (app Tauri de llama.cpp) e integrá-lo ao robô Phoenix AI Trader. Os projetos originais em `~/Documentos/Arandu` e `~/Projetos/ai-trader-bridge` são produção — **não edite sem pedido explícito**.

## Mapa

- `arandu/` — Tauri: `backend/` Rust, `frontend/` JS. Build: `cargo tauri dev` / `cargo tauri build`.
- `robo/` — Node ESM + Python + MQL5. Entrada: `bridge/index.mjs`, `painel-raciocinio.mjs`.
- `integracao/` — código novo da ponte Arandu ↔ robô (comece aqui).
- `docs/` — visão, arquitetura e guia do robô. Atualize ao mudar comportamento.

## Convenções

- Documentação e mensagens em português; código segue o estilo do arquivo vizinho.
- Node ESM (`.mjs`), sem transpilar. Python 3 no venv do robô.
- Nada de segredo em commit. Config real fica em `~/.config/phoenix/`.
- Mudanças pequenas e verificáveis; preserve compatibilidade com os arquivos IPC.

## Segurança de trading

- O padrão é **somente leitura** e `AI_TRADER_STRATEGY_ONLY_MODE=1`.
- Nunca adicione caminho que envie ordem real sem revisão humana explícita.
- Toda ferramenta nova deve declarar se lê ou escreve, e em qual arquivo/endpoint.
- Antes de mexer em lógica de decisão, rode os testes existentes (`npm test`) e registre o resultado.

## Comandos úteis

```sh
cd arandu && cargo tauri dev
cd robo && npm install && npm test
node --check robo/bridge/index.mjs
systemctl --user status phoenix-bridge --no-pager   # produção original
~/.local/bin/phoenix-status.sh
```

## Definição de pronto

- Código roda localmente e não quebra o fluxo original.
- Docs (`docs/`, READMEs) atualizados.
- Nenhum segredo, log ou artefato de build no diff.
