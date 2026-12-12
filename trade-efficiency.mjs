import fs from "node:fs";
import path from "node:path";

const SYMBOLS = ["BTCUSDm", "ETHUSDm", "XAUUSDm"];
const REASONS = ["Terminal", "Celular", "Web", "Robo/script", "Stop loss", "Take profit", "Stop out", "Rollover", "Margem", "Split", "Evento corporativo"];
const finite = (value) => String(value ?? "").trim() === "" || !Number.isFinite(Number(value)) ? null : Number(value);
export const accountFromId = (id) => /_A(\d+)(?:_|$)/.exec(id || "")?.[1] || "unknown";

// MT5 exports semicolon-separated records. Reject truncated rows instead of shifting columns.
export function parseLedger(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (c === ";" || c === "\n")) {
      row.push(field.replace(/\r$/, "")); field = "";
      if (c === "\n") { if (row.some(Boolean)) rows.push(row); row = []; }
    } else field += c;
  }
  if (!quoted && (field || row.length)) { row.push(field.replace(/\r$/, "")); rows.push(row); }
  const header = rows.shift()?.map((x) => x.replace(/^\uFEFF/, "").trim()) || [];
  if (new Set(header).size !== header.length) return [];
  return rows.filter((r) => r.length === header.length).map((r) => Object.fromEntries(header.map((key, i) => [key, r[i]])));
}

function readLedger(file, warnings) {
  try {
    const buffer = fs.readFileSync(file);
    let text = buffer[0] === 255 && buffer[1] === 254 ? buffer.toString("utf16le") : buffer.toString("utf8");
    if (text.includes("\uFFFD")) text = new TextDecoder("windows-1252").decode(buffer);
    return parseLedger(text);
  } catch (error) {
    warnings.push(`${path.basename(path.dirname(path.dirname(file)))}/${path.basename(file)}: ${error.code || "falha de leitura"}`);
    return [];
  }
}

const stamp = (value) => /^\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}:\d{2}$/.test(value || "") ? value.replaceAll(".", "-") : null;
const key = (r) => `${r.request_id}|${r.time}|${r.trade_action}`;
const exactRowKey = (row) => Object.keys(row).sort().map((name) => `${name}=${row[name]}`).join("\u001f");
export function dedupeExactRows(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    const rowKey = exactRowKey(row);
    if (seen.has(rowKey)) return false;
    seen.add(rowKey);
    return true;
  });
}
function indexRows(rows, getKey) {
  const map = new Map();
  for (const row of rows) { const k = getKey(row); if (!map.has(k)) map.set(k, []); map.get(k).push(row); }
  return map;
}

export function analyzeRows(efficiency, results = [], metadata = []) {
  const uniqueEfficiency = dedupeExactRows(efficiency);
  const uniqueResults = dedupeExactRows(results);
  const uniqueMetadata = dedupeExactRows(metadata);
  const metricsIndex = indexRows(uniqueEfficiency, key);
  const metaIndex = indexRows(uniqueMetadata, (r) => r.supervisor_id);
  const resultKeys = new Set(uniqueResults.map(key));
  // Results are the closing-event ledger; efficiency-only events remain visible too.
  const events = [...uniqueResults, ...uniqueEfficiency.filter((r) => !resultKeys.has(key(r)))];
  const multiplicity = indexRows(events, key);
  return events.map((event, index) => {
    const candidates = metricsIndex.get(key(event)) || [];
    const ambiguous = candidates.length > 1 || multiplicity.get(key(event)).length > 1;
    const m = !ambiguous && candidates.length === 1 ? candidates[0] : null;
    const metas = metaIndex.get(event.request_id) || [];
    const meta = metas.length === 1 ? metas[0] : null;
    const entry = finite(m?.entry_price), close = finite(m?.close_price), sl = finite(m?.sl_price);
    const mfe = finite(m?.mfe_price), mae = finite(m?.mae_price);
    const risk = entry !== null && sl > 0 ? Math.abs(entry - sl) : null;
    const direction = event.trade_action === "BUY" ? 1 : event.trade_action === "SELL" ? -1 : 0;
    const valid = m?.has_metrics === "YES" && entry > 0 && close > 0 && mfe >= 0 && mae >= 0 && mfe !== null && mae !== null && direction !== 0;
    const closeMove = valid ? direction * (close - entry) : null;
    const mfeR = valid && risk > 0 ? mfe / risk : null;
    const maeR = valid && risk > 0 ? mae / risk : null;
    const giveback = valid ? Math.max(0, mfe - closeMove) : null;
    const result = finite(event.net_result);
    let diagnosis = "Sem metricas";
    if (ambiguous) diagnosis = "Vinculo ambiguo";
    else if (valid && result !== null) {
      if (result > 0) diagnosis = "Ganho realizado";
      else if (result === 0) diagnosis = "Resultado zero";
      else if (mfeR >= 1) diagnosis = "Perda apos avanco >= 1R";
      else if (mfeR !== null && mfeR < 0.25) diagnosis = "Perda com avanco < 0,25R";
      else diagnosis = "Perda intermediaria";
    }
    const opened = stamp(meta?.time), closed = stamp(event.time);
    const seconds = opened && closed ? (Date.parse(closed + "Z") - Date.parse(opened + "Z")) / 1000 : null;
    return {
      id: `${key(event)}|${index}`, requestId: event.request_id, account: accountFromId(event.request_id),
      symbol: event.symbol, direction: event.trade_action, closed, opened,
      positionId: meta?.position_id || null, lot: finite(meta?.lot), durationSeconds: seconds >= 0 ? seconds : null,
      result, entry, close, initialStop: sl, hasMetrics: Boolean(valid),
      mfe: valid ? mfe : null, mae: valid ? mae : null, mfeR, maeR,
      giveback, givebackR: giveback !== null && risk > 0 ? giveback / risk : null,
      diagnosis, closeReason: m ? (REASONS[finite(m.close_reason)] || "Desconhecido") : "Nao registrado",
      quality: ambiguous ? "Vinculo ambiguo" : valid ? "Legado: coleta/reconstrucao nao diferenciadas" : "Sem metricas",
      // Old exports contain price excursions, not monetary peaks. Never infer dollars from net P/L.
      mfeMoney: null, maeMoney: null, recordedGivebackR: finite(m?.giveback_r)
    };
  }).filter((r) => r.closed && ["BUY", "SELL"].includes(r.direction));
}

export function summarize(rows) {
  const measured = rows.filter((r) => r.hasMetrics);
  const losses = rows.filter((r) => r.result < 0);
  const counted = rows.filter((r) => r.result !== null);
  const avg = (key) => { const values = measured.map((r) => r[key]).filter((v) => v !== null); return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null; };
  return {
    events: rows.length, measured: measured.length, missing: rows.length - measured.length,
    result: counted.length ? counted.reduce((sum, r) => sum + r.result, 0) : null,
    wins: rows.filter((r) => r.result > 0).length, losses: losses.length,
    lossesAfterAdvance: losses.filter((r) => r.mfeR !== null && r.mfeR >= 1).length,
    lossesLittleAdvance: losses.filter((r) => r.mfeR !== null && r.mfeR < 0.25).length,
    stopLossExits: rows.filter((r) => r.closeReason === "Stop loss").length,
    meanMfeR: avg("mfeR"), meanMaeR: avg("maeR"), meanGivebackR: avg("givebackR")
  };
}

let cache = { at: 0, root: "", rows: [], warnings: [] };
export function buildEfficiencyReport(root, query = new URLSearchParams()) {
  if (cache.root !== root || Date.now() - cache.at > 5000) {
    const warnings = [];
    const rows = SYMBOLS.flatMap((symbol) => {
      const dir = path.join(root, symbol, "Logs");
      return analyzeRows(readLedger(path.join(dir, "Supervisor_Trade_Efficiency.csv"), warnings), readLedger(path.join(dir, "Supervisor_Results.csv"), warnings), readLedger(path.join(dir, "Supervisor_Position_Meta.csv"), warnings));
    });
    cache = { at: Date.now(), root, rows, warnings };
  }
  const account = query.get("account") || "all", symbol = query.get("symbol") || "all";
  const period = query.get("period") || "revision";
  const from = period === "btc_adjustment" ? "2026-09-14 10:32:14" : period === "revision" ? "2026-09-14 10:17:48" : period === "month" ? new Date().toISOString().slice(0, 7) + "-01 00:00:00" : "";
  const month = query.get("month");
  const validMonth = /^\d{4}-\d{2}$/.test(month || "") ? month : null;
  const rows = cache.rows.filter((r) => (account === "all" || r.account === account) && (symbol === "all" || r.symbol === symbol) && (!validMonth || r.closed.startsWith(validMonth)) && (!from || (period === "month" ? r.closed : r.opened) >= from));
  const groups = new Map();
  for (const row of rows) { const k = `${row.account}|${row.symbol}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(row); }
  return {
    generatedAt: new Date().toISOString(), decisionMemory: "UNCHANGED", period, from, warnings: cache.warnings,
    total: summarize(rows), groups: [...groups.values()].map((items) => ({ account: items[0].account, symbol: items[0].symbol, ...summarize(items) })),
    accounts: [...new Set(cache.rows.map((r) => r.account))].sort(),
    months: [...new Set(cache.rows.map((r) => r.closed.slice(0, 7)))].sort().reverse(),
    rows: rows.sort((a, b) => b.closed.localeCompare(a.closed)).slice(0, 500),
    truncated: rows.length > 500,
    notes: ["Horarios do servidor MT5. Periodos de revisao usam a abertura; sem vinculo unico de abertura, o evento fica fora desses periodos.", "MFE/MAE legados podem incluir reconstrucao por velas. Nao comprovam pico executavel nem causa do prejuizo.", "MFE/MAE e devolucao: preco ou R do stop inicial registrado, nao dolares. Resultado: valor do arquivo de saidas, sem reconciliacao completa de custos.", "Eventos de saida podem incluir parciais. Grupos separam contas; amostras e versoes antigas nao validam a configuracao atual."]
  };
}
