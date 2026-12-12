# Phoenix AI Trader - instalação no Ubuntu (17/11/2026)

Stack restaurado do HD Windows para `~/Projetos/ai-trader-bridge` e rodando
nativo no Linux, com o MetaTrader 5 dentro de um prefixo Wine dedicado.

## O que já está funcionando

| Componente | Endereço | Como sobe |
|---|---|---|
| Painel (Ponte Principal) | http://127.0.0.1:8790 | serviço `phoenix-panel` |
| Ponte (bridge MT5 ↔ IA) | arquivos em `~/AppData/.../AI_Trader` | serviço `phoenix-bridge` |
| Chronos (previsão) | http://127.0.0.1:8765 | serviço `phoenix-chronos` |
| TimesFM (previsão) | http://127.0.0.1:8766 | serviço `phoenix-timesfm` |
| Ollama (llama3.2) | http://127.0.0.1:11434 | serviço do sistema `ollama` |
| MetaTrader 5 (Wine) | janela do terminal | serviço `phoenix-mt5` |

Senha do painel: `8486` (definida em `~/.config/phoenix/phoenix.env`,
arquivo com permissão 600).

Os serviços do Phoenix são de usuário e estão com **linger** ligado: sobem
sozinhos no boot, mesmo antes de você entrar na conta. O MT5 abre junto com a
sessão gráfica.

Comandos úteis:

```sh
~/.local/bin/phoenix-status.sh      # resumo do estado de tudo
systemctl --user restart phoenix-panel phoenix-bridge
systemctl --user status phoenix-bridge --no-pager
```

## O que falta (precisa de você, é só na primeira vez)

### 1. Entrar na conta da corretora no MT5

1. Abra o atalho **Phoenix MT5** na área de trabalho (ou `~/.local/bin/phoenix-mt5.sh`).
2. Na janela do MT5, faça login: número da conta, senha e servidor da corretora.

Conta e servidor já foram preenchidos a partir dos logs do projeto:
`Login=195952882`, `Server=Exness-MT5Real11`.

1. Abra `~/Games/mt5/config-login.ini` e coloque só a senha:
   ```ini
   [Common]
   Login=195952882
   Password=sua-senha
   Server=Exness-MT5Real11
   ```
2. Use o atalho **Phoenix Login MT5** (fecha e reabre o terminal já conectado).

Se preferir digitar na hora, abra **Phoenix MT5** e faça login pelo menu do
terminal; depois o próprio MT5 guarda a sessão para os próximos reinícios.

Depois do login, o MT5 cria a pasta
`~/AppData/Roaming/MetaQuotes/Terminal/<hash>/MQL5/Experts`.

### 2. Instalar o Expert Advisor (EA)

Com o MT5 já logado, use o atalho **Instalar EA no MT5** na área de trabalho
(ou rode `~/.local/bin/phoenix-ea-instalar.sh`). Ele copia:

- `Phoenix_Supervisor_Rebuild.ex5` (binário)
- `Phoenix_Supervisor_Rebuild.mq5` (fonte, opcional)

para a pasta `MQL5/Experts` da instalação.

Depois, dentro do MT5:

1. Reinicie o terminal (ou atualize o Navegador com F5).
2. Abra o gráfico de `XAUUSDm`, `BTCUSDm` ou `ETHUSDm`.
3. Arraste `Phoenix_Supervisor_Rebuild` do Navegador para o gráfico.
4. Marque **Algo Trading** (botão verde da barra) para habilitar.

### 3. Conferir no painel

Com o EA rodando, o painel mostra `eaVersion`, decisões e heartbeat do MT5.
Se a ponte aparecer como `strategyOnly`, é o modo atual (só estratégia, sem
execução automática de ordens). Para mudar, edite
`~/.config/phoenix/phoenix.env` e ajuste `AI_TRADER_STRATEGY_ONLY_MODE=0`,
depois `systemctl --user restart phoenix-bridge`.

## Estrutura de arquivos

```
~/Projetos/ai-trader-bridge/        projeto (código, EA, backups)
~/Projetos/ai-trader-bridge/.venv-ia/  Python com torch/chronos/timesfm
~/Games/mt5/                        prefixo Wine do MT5
~/Games/mt5/config-login.ini        login automático (preencher)
~/AppData -> ~/Games/mt5/drive_c/users/tailon/AppData   (symlink)
~/AppData/.../Terminal/Common/Files/AI_Trader/          arquivos da ponte
~/AppData/.../Terminal/Common/Files/Phoenix_Supervisor_Files/  estado do EA
~/.config/phoenix/phoenix.env       variáveis dos serviços
~/.local/bin/phoenix-*.sh           scripts de apoio
```

## Observações

- A ponte e o painel foram feitos para Windows e usam PowerShell em alguns
  pontos. Foi adicionado um fallback com `pgrep` no painel para detectar o
  processo da ponte no Linux.
- A pasta `profiles/` do projeto não veio na cópia do HD; foi restaurada a
  partir de `backups/position-lifecycle-20261008/profiles` (idêntica à de
  08/10 e compatível com o `asset-profiles.mjs` atual).
- Logs: `journalctl --user -u phoenix-bridge -f` (e troque `phoenix-bridge`
  por `phoenix-panel`, `phoenix-chronos`, `phoenix-timesfm`).
- Log do Wine/MT5: `~/.local/state/phoenix/` (quando aberto pelo script).
