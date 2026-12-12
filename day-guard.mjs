// 2026-10-23 GUARDA DE PERDA DIARIA no bridge (pedido do usuario apos o dia de
// XAU: -21.89, saldo 44.43 -> 21.48, drawdown diario chegou a 46.1% e o bot
// continuou entrando). Dois freios INDEPENDENTES, sem tocar em stop/lote/score:
//
// A) CORTE DO DIA (por banca): perda realizada do dia = saldo de inicio - saldo
//    atual. Teto padrao 20% (env AI_TRADER_DAYGUARD_MAX_LOSS_PCT). Bloqueia
//    entradas NOVAS de todos os simbolos ate o dia (UTC) virar - a banca e uma so.
// B) PAUSA POR STOPS (por simbolo): N fechamentos com perda no mesmo dia
//    (padrao N = 2, env AI_TRADER_DAYGUARD_MAX_STOPS_PER_DAY) = sem novas
//    entradas desse simbolo ate o dia virar.
//
// Regras de desenho:
// - So bloqueia entradas NOVAS. Uma posicao aberta nunca e segurada: gestao
//   (SL/TP/trailing/protection) continua 100% intacta.
// - Fonte de verdade: os proprios arquivos Audit_<login>_<simbolo>_<diaUTC>.csv
//   escritos pelo EA (a mesma fonte do relatorio). Recalcula a CADA avaliacao -
//   sobrevive a restart do bridge e nao tem arquivo de estado podendo envelhecer
//   errado. O saldo de inicio do dia e reconstruido: saldo agora - pnl do dia.
// - 2026-11-11: guarda previa embutida no mesmo freio A. Em vez de olhar so a
//   perda ja realizada, usa o MAIOR entre: perda realizada do dia, drawdown
//   diario reportado pelo EA e perda realizada + risco maximo da nova entrada.
//   Fica ligada por padrao (env AI_TRADER_PRE_TRADE_GUARD=0 desliga). Nao toca
//   em stop/lote/score: so decide ENTRADA NOVA.
// - 2026-11-11: arquivo de auditoria ilegivel/corrompido nao e mais tratado
//   como "zero": a guarda falha fechada (DAY_GUARD_DATA_UNAVAILABLE) para
//   entradas novas. Ausencia de arquivo = dia sem trades, zero legitimamente.
// - O dia e o MESMO dos nomes dos arquivos do EA (UTC, ex.: 2026.10.23).
import fs from "node:fs";
import path from "node:path";

const DAYGUARD_MAX_LOSS_PCT = (() => {
  const n = Number(process.env.AI_TRADER_DAYGUARD_MAX_LOSS_PCT);
  return Number.isFinite(n) && n > 0 ? n : 20;
})();
const DAYGUARD_MAX_STOPS_PER_DAY = (() => {
  const n = Number(process.env.AI_TRADER_DAYGUARD_MAX_STOPS_PER_DAY);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 2;
})();
// 2026-11-11: PRE-TRADE GUARD ligada por padrao. Desligue com
// AI_TRADER_PRE_TRADE_GUARD=0 (rollback para a guarda so de perda realizada).
const PRE_TRADE_GUARD = (() => {
  const raw = String(process.env.AI_TRADER_PRE_TRADE_GUARD ?? "1").trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
})();
const GUARD_SYMBOLS = ["BTCUSDm", "ETHUSDm", "XAUUSDm"];

const num = (value) => {
  const n = Number(String(value ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
};

export function dayGuardDayKey(now = new Date()) {
  // UTC, o mesmo dia usado nos nomes dos CSVs do EA (Audit_..._2026.10.23.csv)
  return now.toISOString().slice(0, 10);
}

// 2026-11-11: qualquer data dddd.mm.dd com 4 digitos de ano, nao so 2026.
const AUDIT_LINE_RE = /^\d{4}\.\d{2}\.\d{2} [0-2]/;

function auditLines(fileAbs) {
  return fs
    .readFileSync(fileAbs, "utf8")
    .split(/\r?\n/)
    .filter((line) => AUDIT_LINE_RE.test(line))
    .map((line) => line.split(";"));
}

// deals executados sem o duplicado de log (duas linhas identicas seguidas contam 1)
function executedDeals(rows) {
  const deals = [];
  let prevKey = "";
  for (const col of rows) {
    if (col[4] !== "DEAL" || col[15] !== "EXECUTED") {
      prevKey = "";
      continue;
    }
    const key = `${col[0]}|${col[6]}|${col[11]}|${col[12]}|${col[13]}`;
    if (key === prevKey) continue;
    prevKey = key;
    deals.push(col);
  }
  return deals;
}

function auditFileFor(symbol, accountLogin, dayKey, commonRoot) {
  const dateFile = dayKey.replaceAll("-", ".");
  const reg = new RegExp(
    `^Audit_(\\d+)_${symbol.replace(/[^A-Za-z0-9]/g, "\\$&")}_${dateFile.replaceAll(".", "\\.")}\\.csv$`,
    "i"
  );
  const login = String(accountLogin || "").trim();
  // 2026-11-11: pasta inexistente = dia sem trades (o EA so escreve audit em
  // execucao). Nao e erro. Pasta existente mas ilegivel = falha fechada.
  if (!fs.existsSync(commonRoot)) return null;
  let names = [];
  try {
    names = fs.readdirSync(commonRoot);
  } catch (error) {
    throw new Error(`DAY_GUARD_DATA_UNAVAILABLE: readdir falhou em ${commonRoot} (${error?.message || error})`);
  }
  for (const name of names) {
    const match = reg.exec(name);
    if (!match) continue;
    if (login && match[1] !== login) continue;
    return path.join(commonRoot, name);
  }
  return null;
}

// Soma o PnL do dia e os stops por simbolo. Distingue "arquivo ausente"
// (dia sem trades -> zero legitimo) de "arquivo ilegivel" (-> unavailable).
function auditSnapshot(accountLogin, dayKey, commonRoot) {
  const dealsBySymbol = new Map();
  let total = 0;
  let unavailable = null;
  for (const sim of GUARD_SYMBOLS) {
    try {
      const f = auditFileFor(sim, accountLogin, dayKey, commonRoot);
      if (!f) {
        dealsBySymbol.set(sim, []);
        continue;
      }
      const deals = executedDeals(auditLines(f));
      dealsBySymbol.set(sim, deals);
      total += deals.reduce((acc, col) => acc + num(col[13]), 0);
    } catch (error) {
      unavailable = unavailable || [];
      unavailable.push(`${sim}: ${error?.message || error}`);
    }
  }
  return { total, dealsBySymbol, unavailable };
}

function stopsFromDeals(deals) {
  return (deals || []).filter((col) => num(col[13]) < 0).length;
}

// resume compacto para o log/painel
export function dayGuardSummary(accountLogin, agora = new Date()) {
  return `dayguard: corte=${DAYGUARD_MAX_LOSS_PCT}% stops=${DAYGUARD_MAX_STOPS_PER_DAY} pre_trade=${PRE_TRADE_GUARD ? "ON" : "OFF"} dia=${dayGuardDayKey(agora)}`;
}

export function dayGuardDecision(
  symbol,
  positionOpen,
  decision,
  {
    balance = 0,
    accountLogin = "",
    commonRoot = "",
    dayKey = dayGuardDayKey(),
    // 2026-11-11: risco maximo da NOVA entrada (open_loss_cap_money do EA) e
    // drawdown diario reportado pelo EA. Ambos entram na pre-trade guard.
    newEntryRiskMoney = 0,
    accountDailyDrawdownPct = 0,
  } = {}
) {
  if (!decision) return decision;
  if (positionOpen) return decision; // gestao de posicao aberta nunca e tocada
  if (!GUARD_SYMBOLS.includes(symbol)) return decision;
  if (!commonRoot) return decision;
  const saldo = num(balance);
  if (saldo <= 0) return decision; // sem contexto de banca no request: nao julga

  const snapshot = auditSnapshot(accountLogin, dayKey, commonRoot);
  if (snapshot.unavailable) {
    return {
      ...decision,
      action: "WAIT",
      entryBlockCode: "DAY_GUARD_DATA_UNAVAILABLE",
      // 2026-11-11: contrato de score nunca fica sem numerico (o EA recusa WITHs
      // mudos); valores caem no score do core quando o motor central ainda nao rodou.
      centralBuyScore: decision.centralBuyScore ?? decision.buyScore ?? 0,
      centralSellScore: decision.centralSellScore ?? decision.sellScore ?? 0,
      reason:
        `GUARDIA_DO_DIA INDISPONIVEL: auditoria ilegivel (${snapshot.unavailable.join("; ")}) - ` +
        `sem entradas novas ate conferir manualmente (o bot nunca opera cego)`,
    };
  }
  const pnlDia = snapshot.total;
  const saldoInicio = saldo - pnlDia;
  const perdaPct =
    saldoInicio > 0 ? ((saldoInicio - saldo) / saldoInicio) * 100 : 0;
  const stopsSym = stopsFromDeals(snapshot.dealsBySymbol.get(symbol));

  // Pre-trade guard: o maior entre perda realizada, drawdown do EA e
  // perda realizada + risco da nova entrada (extensao temporal do corte).
  const newRisk = Math.max(0, num(newEntryRiskMoney));
  const saldoProjetado = saldo - newRisk;
  const perdaProjetadaPct =
    saldoInicio > 0 ? ((saldoInicio - saldoProjetado) / saldoInicio) * 100 : 0;
  const drawdownEA = Math.max(0, num(accountDailyDrawdownPct));
  const perdaEfetivaPct = PRE_TRADE_GUARD
    ? Math.max(perdaPct, perdaProjetadaPct, drawdownEA)
    : perdaPct;

  const cortaDia = perdaEfetivaPct >= DAYGUARD_MAX_LOSS_PCT;
  const cortaSimbolo = stopsSym >= DAYGUARD_MAX_STOPS_PER_DAY;
  if (!cortaDia && !cortaSimbolo) return decision;

  const code = cortaDia ? "DAY_LOSS_CUT" : "DAY_STOPS_CUT";
  let motivo;
  if (cortaDia) {
    const partes = [];
    if (perdaPct >= DAYGUARD_MAX_LOSS_PCT) {
      partes.push(`perda realizada ${perdaPct.toFixed(1)}%`);
    } else if (PRE_TRADE_GUARD) {
      if (drawdownEA >= DAYGUARD_MAX_LOSS_PCT) {
        partes.push(`drawdown do EA ${drawdownEA.toFixed(1)}%`);
      }
      if (perdaProjetadaPct >= DAYGUARD_MAX_LOSS_PCT) {
        partes.push(`perda projetada ${perdaProjetadaPct.toFixed(1)}% (inclui risco da nova entrada estimado em $${newRisk.toFixed(2)})`);
      }
    }
    if (!partes.length) partes.push(`perda efetiva ${perdaEfetivaPct.toFixed(1)}%`);
    motivo = `GUARDIA_DO_DIA: ${partes.join(" + ")} (teto ${DAYGUARD_MAX_LOSS_PCT}%; inicio do dia $${saldoInicio.toFixed(2)}, agora $${saldo.toFixed(2)}) - sem novas entradas ate o dia (UTC) virar`;
  } else {
    motivo = `GUARDIA_DO_DIA: ${stopsSym} stop(s) com perda no ${symbol} hoje (teto ${DAYGUARD_MAX_STOPS_PER_DAY}) - sem novas entradas desse simbolo ate o dia (UTC) virar`;
  }

  return {
    ...decision,
    action: "WAIT",
    entryBlockCode: code,
    reason: motivo,
    centralBuyScore: decision.centralBuyScore ?? decision.buyScore ?? 0,
    centralSellScore: decision.centralSellScore ?? decision.sellScore ?? 0,
  };
}
