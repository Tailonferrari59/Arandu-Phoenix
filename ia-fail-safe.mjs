// 2026-10-24 FALLBACK DE SEGURANCA DE IA no bridge (pedido do usuario: opcao D).
//
// NAO ENTRAR SEM NENHUMA IA DISPONIVEL: se Chronos, TimesFM E Ollama estiverem
// todos fora (chronos_ok=NO, timesfm_ok=NO, ollama_ok=NO), bloqueia entradas
// NOVAS de todos os simbolos ate pelo menos uma IA voltar.
//
// Regras de desenho (mesmas do day-guard):
// - So bloqueia entradas NOVAS. Uma posicao aberta nunca e segurada: gestao
//   (SL/TP/trailing/protection) continua 100% intacta.
// - Fonte de verdade: o proprio heartbeat do bridge (lastHeartbeatState), que
//   eh recalculado a cada ciclo (~3s). Sem arquivo de estado. Sobrevive a restart.
// - O bloqueio vira WAIT com entryBlockCode NO_IA_AVAILABLE e motivo legível -
//   o EA registra como ENTRY_BLOCK, fica no relatorio e no painel.
// - Nao toca em stop/lote/ATR/score/margem: so decide se deixa ou nao deixar
//   uma nova entrada ser proposta pelo engine central.

const IA_SYMBOLS = ["BTCUSDm", "ETHUSDm", "XAUUSDm"];

function iaFailSafeDecision(
  symbol,
  positionOpen,
  decision,
  { chronosOk = false, timesfmOk = false, ollamaOk = false } = {}
) {
  if (!decision) return decision;
  // Gestao de posicao aberta nunca e tocada.
  if (positionOpen) return decision;
  // So aplica aos simbolos gerenciados.
  if (!IA_SYMBOLS.includes(symbol)) return decision;
  // Pelo menos uma IA viva: deixa o engine decidir normalmente.
  if (chronosOk || timesfmOk || ollamaOk) return decision;

  const nomeOk = [];
  const nomeDown = [];
  if (chronosOk) nomeOk.push("Chronos"); else nomeDown.push("Chronos");
  if (timesfmOk) nomeOk.push("TimesFM"); else nomeDown.push("TimesFM");
  if (ollamaOk) nomeOk.push("Ollama"); else nomeDown.push("Ollama");

  return {
    ...decision,
    action: "WAIT",
    entryBlockCode: "NO_IA_AVAILABLE",
    reason:
      "FALLBACK_SEGURANCA_IA: todas as IAs estao indisponiveis (" +
      nomeDown.join(", ") +
      " down; " +
      (nomeOk.length ? nomeOk.join(", ") + " ok; " : "") +
      ") - sem novas entradas ate pelo menos uma IA voltar a responder",
  };
}

export { iaFailSafeDecision };
