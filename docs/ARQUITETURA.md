# Arquitetura

## Stack atual do robô

```
MetaTrader 5 (Wine) + EA MQL5
        │  arquivos IPC
        ▼
~/AppData/Roaming/MetaQuotes/Terminal/Common/Files/AI_Trader/
        │  heartbeat, decisões, posições, hot config
        ▼
phoenix-bridge (Node, bridge/index.mjs)
        │
        ├── Ollama        :11434  (llama3.2 local)
        ├── Chronos       :8765   (previsão)
        ├── TimesFM       :8766   (previsão)
        └── painel        :8790   (painel-raciocinio.mjs)
```

Todos os serviços são de usuário (systemd) e sobem no boot com linger. O MT5 abre na sessão gráfica e o EA roda no gráfico dos ativos.

## Stack do Arandu

```
arandu/backend (Rust + Tauri)
  ├── scanner / downloader de modelos
  ├── llamacpp_manager (baixa e inicia llama-server)
  ├── process / system_monitor
  └── frontend (JS) — chat e UI embutidos
```

O Arandu não conversa com o robô hoje. Essa é a fronteira nova do projeto.

## Alvo da integração

```
Arandu (chat + agentes)
        │  ferramentas read-only (M1)
        ▼
integracao/ponte-arandu  ──►  pasta IPC AI_Trader + logs + relatórios
        │
        └── contexto JSON → llama-server → resposta explicada
```

### Contratos importantes

| Recurso | Caminho / porta |
|---|---|
| Heartbeat da ponte | `~/AppData/Roaming/MetaQuotes/Terminal/Common/Files/AI_Trader/bridge-heartbeat.txt` |
| Supervisor por ativo | `.../AI_Trader/execution_supervisor_<ATIVO>_<CONTA>.txt` |
| Hot config | `.../AI_Trader/supervisor_hot_config_<ATIVO>.txt` |
| EA (fonte/binário) | `~/Games/mt5/drive_c/Program Files/MetaTrader 5 EXNESS/MQL5/Experts/` |
| Config do robô | `~/.config/phoenix/phoenix.env` |
| Painel | `http://127.0.0.1:8790` |
| Ollama | `http://127.0.0.1:11434` |

### Regras de fronteira

- A ponte nova lê; não escreve no IPC sem um marco explícito (M6).
- Segredos nunca entram no repositório; use variáveis de ambiente.
- Toda resposta do copiloto deve citar a fonte do dado (arquivo, horário, versão).
