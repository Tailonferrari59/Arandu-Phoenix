# Visão: deixar o Arandu mais inteligente e mais foda

O Arandu hoje é um launcher de llama.cpp com chat. O Phoenix já tem um cérebro de trading (Ollama + Chronos + TimesFM + regras determinísticas). A ideia deste projeto é juntar os dois: o Arandu vira o **cockpit** onde a inteligência local enxerga o mercado, explica decisões, mantém memória e ajuda a melhorar o robô — sem tirar o humano do loop.

## Princípios

1. **Local-first** — modelos locais via llama.cpp; nuvem é opcional.
2. **Ferramentas determinísticas** — cálculo de indicador, candle, PnL e risco é código, não LLM.
3. **IA explica, humano decide** — nenhuma ordem nasce direto de uma resposta de chat.
4. **Observável** — toda decisão/sugestão com log, versão de modelo e justificativa.
5. **Pequeno e mensurável** — modelos menores com boas ferramentas vencem modelos gigantes no escuro.

## Roadmap por marcos

### M0 — Base (feito)
- Projeto separado com cópia limpa do Arandu e do robô.
- Documentação de arquitetura e do robô.
- Histórico do Arandu preservado em bundle (`docs/arandu-origem.bundle`).

### M1 — Copiloto somente leitura
- Ler heartbeat, decisões, posições e relatórios do robô a partir da pasta IPC do MT5.
- Montar um contexto de mercado em JSON e enviar ao chat do Arandu.
- Comandos: “como está o robô?”, “por que entrou nesse BTC?”, “resume o dia”.
- **Sem** escrita em arquivos do robô e **sem** execução de ordens.

### M2 — Memória e RAG
- Indexar relatórios (`RELATORIO-*.md`), logs e CSVs de operações.
- Diário de decisões: o que foi feito, por quê, resultado.
- Busca semântica local (embeddings) para “o que aprendemos com as últimas 20 operações de ETH?”.

### M3 — Roteador de modelos
- Perfis no Arandu: modelo rápido para triagem, modelo forte para análise profunda.
- Benchmark local de latência, RAM e qualidade por tarefa.
- Presets por tipo de pergunta (mercado, código, revisão de trade).

### M4 — Ferramentas de mercado
- Expor ao chat ferramentas read-only: candles, indicadores, spread, sessão, correlação.
- Consultar Chronos/TimesFM como ferramenta de previsão, com incerteza explícita.
- Contexto sempre com horário, ativo e versão do modelo.

### M5 — Avaliação e backtest
- Replay de decisões históricas contra o que o robô fez.
- Comparar prompts/modelos com métricas: acerto direcional, drawdown, false entries.
- Relatório automático de regressão antes de mexer em prompt ou modelo.

### M6 — Ações guardadas
- Sugestões de ajuste (parar, reduzir, esperar) exigem confirmação humana.
- Escrita apenas em arquivos de “hot config” validados, com auditoria.
- Modo strategy-only continua o padrão; execução real é decisão explícita.

### M7 — UX de cockpit
- Painel único: gráfico, chat, decisões e memória lado a lado.
- Temas e perfis (já existe base no Arandu).
- Integração com Telegram para resumos e alertas.

## O que NÃO fazer

- Deixar o LLM calcular risco/lote “de cabeça”.
- Dar ao chat acesso de escrita direta na conta ou no EA.
- Trocar modelo/prompt sem medir em dados históricos.
- Copiar segredos para dentro do repositório.
