# Integração Arandu ↔ Phoenix

Esta pasta é reservada para o código novo. Nada aqui deve executar ordens.

## Primeiro marco: copiloto somente leitura

Objetivo: o chat do Arandu responder perguntas sobre o robô usando dados reais, sem escrever nada.

### Entradas (somente leitura)
- `bridge-heartbeat.txt` — saúde da ponte, RAM, versões
- `execution_supervisor_<ATIVO>_<CONTA>.txt` — estado do EA por ativo
- `supervisor_hot_config_<ATIVO>.txt` — parâmetros ativos
- relatórios e CSVs históricos do projeto original
- `http://127.0.0.1:8790` — endpoints do painel, se existirem

### Saída
- Contexto JSON montado por código determinístico
- Resposta do modelo citando arquivo, horário e versão
- Nenhuma escrita em `AI_Trader/`

### Estrutura sugerida
```
integracao/
└── ponte-arandu/
    ├── leitores/       # parsers dos arquivos IPC
    ├── contexto/       # montagem do snapshot de mercado
    ├── ferramentas/    # tools expostas ao chat (read-only)
    └── testes/
```

### Critérios de aceite do M1
- [ ] Snapshot reproduzível com data/hora e versão
- [ ] Três perguntas de exemplo respondidas com fonte
- [ ] Nenhum arquivo do robô modificado (checar mtime antes/depois)
- [ ] Funciona com o robô desligado (estado explícito “offline”)
