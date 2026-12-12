# Phoenix AI Trader — guia rápido

Resumo do robô copiado para `robo/`. O original operacional fica em `~/Projetos/ai-trader-bridge`.

## Componentes

| Componente | Arquivo | Porta |
|---|---|---|
| Ponte MT5 ↔ IA | `bridge/index.mjs` | IPC em arquivos |
| Painel | `painel-raciocinio.mjs` | 8790 |
| Chronos | `chronos-service.py` | 8765 |
| TimesFM | `timesfm-service.py` | 8766 |
| Ollama | serviço do sistema | 11434 |
| EA do MT5 | `ea/Phoenix_Supervisor_Rebuild.mq5` | gráfico MT5 |

## Como sobe em produção

Serviços de usuário systemd: `phoenix-panel`, `phoenix-bridge`, `phoenix-chronos`, `phoenix-timesfm`, além do `phoenix-watchdog.timer`. As cópias dos units estão em `robo/deploy/`.

```sh
systemctl --user status phoenix-bridge --no-pager
~/.local/bin/phoenix-status.sh
```

Os units apontam para `/home/tailon/Projetos/ai-trader-bridge`; se você for rodar a partir deste projeto, ajuste `WorkingDirectory` e `ExecStart`.

## Modo de operação

- `AI_TRADER_STRATEGY_ONLY_MODE=1` no `~/.config/phoenix/phoenix.env`: a IA decide, mas não envia ordem automaticamente.
- Execução real depende do EA + configuração da conta; trate como área de risco.
- Login da corretora: `~/Games/mt5/config-login.ini` (senha não versionada).

## EA

O fonte e o binário em `robo/ea/` vieram da instalação ativa do MT5 em 12/12/2026. Para instalar:

1. Copie `Phoenix_Supervisor_Rebuild.mq5`/`.ex5` para `MQL5/Experts` do terminal.
2. No MT5, atualize o Navegador (F5), arraste o EA para o gráfico.
3. Habilite **Algo Trading**.

## O que não foi copiado

- `node_modules`, `.venv-ia`, `bridge/mt5-python` (dependências instaláveis)
- `backups/`, `*.bak-*`, `logs/`, `analysis/` (histórico e artefatos)
- Configs com segredo (`okx-config.json`, `telegram-config.json`, `phoenix.env`)
