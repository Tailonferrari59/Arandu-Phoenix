import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const dir = "C:/Users/tailo/AppData/Roaming/MetaQuotes/Terminal/Common/Files/AI_Trader";
const diagDir = path.join(dir, "diagnostics");

function parseAuditTrades() {
  const files = fs.readdirSync(dir)
    .filter((f) => /^Audit_195952882_XAUUSDm_2026\.\d{2}\.\d{2}\.csv$/.test(f))
    .sort();
  const byPid = new Map();
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    for (const line of text.split(/\r?\n/)) {
      if (!line || line.startsWith("server_time;")) continue;
      const c = line.split(";");
      if (c.length < 16 || c[3] !== "XAUUSDm") continue;
      const pid = c[7] || c[6];
      if (!pid || pid === "0") continue;
      if (!byPid.has(pid)) byPid.set(pid, []);
      byPid.get(pid).push({
        serverTime: c[0], event: c[4], source: c[5],
        oldSl: Number(c[8]) || 0, newSl: Number(c[9]) || 0,
        price: Number(c[11]) || 0, pnl: Number(c[13]) || 0,
      });
    }
  }
  const trades = [];
  for (const [pid, ev] of byPid) {
    const entryDeal = ev.find((e) => e.event === "DEAL" && e.source === "DEAL_ENTRY_IN");
    const exitDeal = ev.find((e) => e.event === "DEAL" && e.source === "DEAL_ENTRY_OUT");
    const entryCtx = ev.find((e) => e.event === "ENTRY_CONTEXT");
    const closeReq = ev.find((e) => e.event === "CLOSE_REQUEST");
    const stopReq = ev.find((e) => e.event === "STOP_REQUEST");
    if (!entryDeal || !exitDeal || !entryCtx) continue;
    const sl = entryCtx.newSl;
    const side = sl > 0 && sl < entryDeal.price ? "BUY" : "SELL";
    trades.push({
      pid,
      date: entryDeal.serverTime.slice(0, 10).replaceAll(".", "-"),
      entryTime: entryDeal.serverTime,
      entryPrice: entryDeal.price,
      sl,
      side,
      exitTime: exitDeal.serverTime,
      exitPrice: exitDeal.price,
      pnl: exitDeal.pnl,
      exitSource: closeReq?.source || stopReq?.source || "SL/TP",
    });
  }
  trades.sort((a, b) => a.entryTime.localeCompare(b.entryTime));
  return trades;
}

const trades = parseAuditTrades();
const byDate = new Map();
for (const t of trades) {
  if (!byDate.has(t.date)) byDate.set(t.date, []);
  byDate.get(t.date).push(t);
}

const toMs = (s) => Date.parse(s.replaceAll(".", "-").replace(" ", "T") + "Z");
const barKey = (ms) => Math.floor(ms / 300000) * 300000;
const fmt = (n) => (n >= 0 ? "+" : "") + n.toFixed(2);
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);

async function loadBars(date) {
  const file = path.join(diagDir, `decisions-${date}.jsonl`);
  if (!fs.existsSync(file)) return { bars: new Map(), ticks: [] };
  const bars = new Map();
  const ticks = [];
  const rl = readline.createInterface({
    input: fs.createReadStream(file, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line.includes('"XAUUSDm"')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const req = o?.request;
    if (!req || req.symbol !== "XAUUSDm") continue;
    const t = Date.parse(o.recorded_at);
    if (!Number.isFinite(t)) continue;
    const bid = Number(req.bid), ask = Number(req.ask);
    if (Number.isFinite(bid) && Number.isFinite(ask)) ticks.push({ t, bid, ask });
    const opens = req.opens_60, highs = req.highs_60, lows = req.lows_60, closes = req.closes_60;
    if (!Array.isArray(opens) || opens.length !== 60) continue;
    const end = barKey(t);
    for (let i = 0; i < 60; i++) {
      const k = end - (59 - i) * 300000;
      const bar = { o: +opens[i], h: +highs[i], l: +lows[i], c: +closes[i] };
      if (![bar.o, bar.h, bar.l, bar.c].every(Number.isFinite)) continue;
      bars.set(k, bar);
    }
  }
  ticks.sort((a, b) => a.t - b.t);
  return { bars, ticks };
}

const earlySources = new Set(["PROFIT_GUARD", "MONEY_BREAKEVEN", "REVERSAL_PROTECTION", "SURF", "TRAILING"]);
const results = [];

for (const [date, dayTrades] of byDate) {
  const { bars, ticks } = await loadBars(date);
  const keys = [...bars.keys()].sort((a, b) => a - b);
  if (!keys.length) continue;
  for (const tr of dayTrades) {
    const entryT = toMs(tr.entryTime);
    const exitT = toMs(tr.exitTime);
    const endT = Math.min(exitT + 4 * 3600 * 1000, keys.at(-1) + 300000);
    const postBars = keys.filter((k) => k > exitT && k <= endT).map((k) => ({ k, ...bars.get(k) }));
    if (!postBars.length) continue;
    const isBuy = tr.side === "BUY";
    const postMax = Math.max(...postBars.map((b) => b.h));
    const postMin = Math.min(...postBars.map((b) => b.l));
    const mfe = isBuy ? postMax - tr.exitPrice : tr.exitPrice - postMin;
    const mae = isBuy ? tr.exitPrice - postMin : postMax - tr.exitPrice;
    const slHitBar = postBars.find((b) => isBuy ? b.l <= tr.sl : b.h >= tr.sl);
    const slHit = !!slHitBar;
    const slPnl = isBuy ? tr.sl - tr.entryPrice : tr.entryPrice - tr.sl;

    // Favorable move of at least $2 before the original SL (if SL is hit).
    let favBeforeSl = false;
    for (const b of postBars) {
      const fav = isBuy ? b.h - tr.exitPrice : tr.exitPrice - b.l;
      if (fav >= 2) favBeforeSl = true;
      if (isBuy ? b.l <= tr.sl : b.h >= tr.sl) break;
    }

    const lastBar = postBars.at(-1);
    const lastPrice = lastBar.c;
    const holdPnl = slHit ? slPnl : (isBuy ? lastPrice - tr.entryPrice : tr.entryPrice - lastPrice);
    const early = earlySources.has(tr.exitSource);
    const premature = early && mfe >= 2 && favBeforeSl;

    results.push({
      ...tr, mfe, mae, slHit, slPnl, favBeforeSl, lastPrice, holdPnl, early, premature,
      postBars: postBars.length,
    });
  }
}

results.sort((a, b) => a.entryTime.localeCompare(b.entryTime));

function summarize(label, rows) {
  if (!rows.length) return;
  const avg = (f) => rows.reduce((s, r) => s + f(r), 0) / rows.length;
  console.log(`\n=== ${label} (${rows.length}) ===`);
  console.log(`pnl medio=${fmt(avg((r) => r.pnl))} | MFE pos-saida medio=${fmt(avg((r) => r.mfe))} | MAE pos-saida medio=${fmt(avg((r) => r.mae))}`);
  console.log(`SL original tocado depois=${rows.filter((r) => r.slHit).length}/${rows.length} | favoravel $2 antes do SL=${rows.filter((r) => r.favBeforeSl).length}/${rows.length}`);
  console.log(`segurar com SL original medio=${fmt(avg((r) => r.holdPnl))} | segurar ate o fim medio=${fmt(avg((r) => r.lastPrice - r.entryPrice))}`);
}

console.log(`Trades analisados: ${results.length}/${trades.length}`);
const sources = [...new Set(results.map((r) => r.exitSource))];
for (const s of sources) summarize(s, results.filter((r) => r.exitSource === s));
summarize("TODOS", results);
summarize("SAIDAS DE PROTECAO (earlySources)", results.filter((r) => r.early));

console.log("\n=== DETALHE (saidas de protecao) ===");
for (const r of results.filter((r) => r.early)) {
  console.log(`${r.entryTime.slice(0, 16)} ${r.side} ${r.exitSource.padEnd(20)} pnl=${fmt(r.pnl).padStart(7)} | MFE=${fmt(r.mfe).padStart(7)} MAE=${fmt(r.mae).padStart(7)} | SL=${r.sl} ${r.slHit ? "tocado" : "nao tocado"} | fav$2antesSL=${r.favBeforeSl ? "SIM" : "nao"} | holdSL=${fmt(r.holdPnl)} | fim=${fmt(r.lastPrice - r.entryPrice)}`);
}

console.log("\n=== DETALHE (perdas por cap) ===");
for (const r of results.filter((r) => r.exitSource === "OPEN_MONEY_LOSS_CAP")) {
  console.log(`${r.entryTime.slice(0, 16)} ${r.side} pnl=${fmt(r.pnl).padStart(7)} | MFE=${fmt(r.mfe).padStart(7)} MAE=${fmt(r.mae).padStart(7)} | SL=${r.sl} ${r.slHit ? "tocado" : "nao tocado"} | holdSL=${fmt(r.holdPnl)} | fim=${fmt(r.lastPrice - r.entryPrice)}`);
}
