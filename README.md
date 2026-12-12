# Arandu-Phoenix

Laboratório do próximo passo do **Arandu**: transformar o app local de llama.cpp em um copiloto inteligente de análise e operação, integrado ao robô de trading **Phoenix AI Trader**.

> Projeto novo e separado. Os originais continuam intactos:
> - Arandu: `~/Documentos/Arandu`
> - Robô: `~/Projetos/ai-trader-bridge`

## Estado atual

- [x] Código do Arandu copiado (fonte Tauri, sem build)
- [x] Código do robô copiado (fontes Node/Python, EA MQL5, deploy systemd)
- [x] Documentação inicial e roadmap
- [ ] Primeira integração: copiloto **somente leitura** — ver `integracao/README.md`

Nada roda a partir desta pasta ainda. Ela é um workspace de desenvolvimento; o robô em produção continua sendo o de `~/Projetos/ai-trader-bridge`.

## Estrutura

| Pasta | Conteúdo |
|---|---|
| `arandu/` | App Tauri (Rust + JS) que gerencia llama.cpp e tem chat integrado |
| `robo/` | Fontes do Phoenix AI Trader, EA do MT5 e arquivos de deploy |
| `integracao/` | Código novo que vai ligar o Arandu ao robô |
| `docs/` | Visão, arquitetura, guia do robô e histórico do Arandu |

## Como rodar

### Arandu (desenvolvimento)
```sh
cd arandu
cargo tauri dev
```
Precisa de Rust, Node e as dependências do Tauri. O build já compilado do projeto original está em `~/Documentos/Arandu/backend/target`.

### Robô (referência)
```sh
cd robo
npm install
node bridge/index.mjs      # ponte
node painel-raciocinio.mjs # painel em http://127.0.0.1:8790
```
Em produção o robô sobe por serviços systemd (`robo/deploy/*.service`), e os units atuais apontam para o caminho original. Veja `docs/ROBO-PHOENIX.md`.

## Origem das cópias

- **Arandu:** fork de `fredconex/Arandu`, commit `d431c57` (14/10/2026), com modificações locais não commitadas. O histórico completo está em `docs/arandu-origem.bundle` e o diff local em `docs/arandu-modificacoes-locais.patch`.
- **Robô:** cópia de `~/Projetos/ai-trader-bridge` em 12/12/2026.

## Segurança

- **Segredos não foram copiados.** Tokens e senhas ficam em `robo/config-exemplo/` apenas como exemplos sanitizados.
- Configs reais: `~/.config/phoenix/phoenix.env`, `~/Games/mt5/config-login.ini` e os `*-config.json` do robô original.
- O robô opera em `AI_TRADER_STRATEGY_ONLY_MODE=1` (só estratégia, sem execução automática de ordens) por padrão. Não mude isso sem revisar os guardrails.
- Trate qualquer sugestão de IA como hipótese, nunca como ordem. Dinheiro real.

## Próximos passos

Leia `docs/VISAO.md` para o roadmap e `AGENTS.md` para as regras de desenvolvimento.
