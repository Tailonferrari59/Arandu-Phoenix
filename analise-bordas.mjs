/* Analisa as operacoes de hoje: motivo da entrada, borda do canal, saida e resultado.
 * Mounta o retrato completo do dia para responder "o que esta faltando". */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SH = path.join(os.homedir(), "AppData", "Roaming", "MetaQuotes", "Terminal", "Common", "Files", "AI_Trader");
const SUP = path.join(os.homedir(), "AppData", "Roaming", "MetaQuotes", "Terminal", "Common", "Files", "Phoenix_Supervisor_Files");
const ACCOUNT = "195952882";
const DIA = process.argv[2] || new Date().toISOString().slice(0, 10).replace(/-/g, ".");
const SIMBOLOS = ["BTCUSDm", "ETHUSDm", "XAUUSDm"];

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function operacoes(symbol) {
  const arquivo = path.join(SH, `Audit_${ACCOUNT}_${symbol}_${DIA}.csv`);
  if (!fs.existsSync(arquivo)) return [];
  const linhas = fs.readFileSync(arquivo, "utf8").split(/\r?\n/);
  const entradas = new Map();
  const ops = [];
  let lastClose = null;
  for (const l of linhas) {
    if (!l || l.startsWith("server_time;")) continue;
    const c = l.split(";");
    if (c.length < 16) continue;
    const pid = c[7];
    if (pid === "0") continue;
    if (c[4] === "ENTRY_CONTEXT" && !entradas.has(pid)) {
      const mot = c[15] || "";
      const lado = (mot.match(/CENTRAL (BUY|SELL)/) || [])[1] || "?";
      const msc = mot.match(/BUY=([\d.]+) SELL=([\d.]+)/);
      const borda = mot.match(/borda canal (\w+): CHANNEL_EDGE (\S+) (\w+) (\w+) (\d+)% pos ([\d.]+)/);
      // posicao no canal pode vir na borda, no macro ou no proprio canal
      const posMacro = mot.match(/macro \w+ \w+ [\d.]+ATR full [\d.]+ATR slope [\d.]+ATR ema [\d.]+ATR pos ([\d.]+)/);
      const posCanal = mot.match(/pos ([\d.]+) alvo ([\d.]+)/);
      const macro = mot.match(/macro (BUY|SELL): (\w+) (\w+) ([\d.]+)ATR/);
      const vol = mot.match(/volume (fraco|forte) ([\d.]+)x/);
      // todas as evidencias com peso, para ver a composicao de cada entrada
      const evidencias = {};
      for (const m of mot.matchAll(/([+-][\d.]+)\s+([a-zçã]+)\s/gi)) {
        evidencias[m[2]] = Number(m[1]);
      }
      entradas.set(pid, {
        t: c[0], lado,
        score: msc ? Number(lado === "BUY" ? msc[1] : msc[2]) : null,
        bordaTipo: borda ? borda[2] : "",
        bordaLado: borda ? borda[3] : "",
        bordaConf: borda ? Number(borda[5]) : null,
        pos: borda ? Number(borda[6]) : (posMacro ? Number(posMacro[1]) : (posCanal ? Number(posCanal[1]) : null)),
        idadeBreak: (mot.match(/idadeBreak (\w+)/) || [])[1] || "",
        bounce: Number((mot.match(/bounce ([\d.]+)ATR/) || [])[1]),
        macroTipo: macro ? macro[2] : "",
        macroFull: macro ? Number(macro[4]) : null,
        volumeFraco: vol ? vol[1] === "fraco" : false,
        volumeX: vol ? Number(vol[2]) : null,
        evidencias,
        entrada: Number(c[11]), lote: Number(c[12])
      });
    }
    if (c[4] === "CLOSE_REQUEST") lastClose = c[5];
    if (c[4] === "STOP_REQUEST" && !lastClose) lastClose = "STOP:" + c[5];
    if (c[4] === "DEAL" && c[5] === "DEAL_ENTRY_OUT") {
      const e = entradas.get(pid);
      ops.push({
        hora: (e ? e.t : c[0]).slice(11, 16),
        symbol, lado: e ? e.lado : "?", score: e ? e.score : null,
        pnl: num(c[13]), fechou: (lastClose || "STOP_ORIGINAL").replace("STOP:", ""),
        duracao: e ? Math.round((Date.parse(c[0].replace(/\./g, "-").replace(" ", "T")) -
          Date.parse(e.t.replace(/\./g, "-").replace(" ", "T"))) / 1000) : null,
        ...(e || {})
      });
      lastClose = null;
    }
  }
  return ops;
}

const todas = SIMBOLOS.flatMap(operacoes).sort((a, b) => a.hora.localeCompare(b.hora));
if (!todas.length) { console.log("sem operacoes em " + DIA); process.exit(0); }

console.log(`=== DIA ${DIA} : ${todas.length} OPERACOES ===\n`);
for (const o of todas) {
  const borda = o.bordaTipo ? `${o.bordaTipo}/${o.bordaLado} ${o.bordaConf}% pos=${o.pos} ${o.idadeBreak}` : "-";
  console.log(
    `  ${o.hora} ${String(o.symbol).replace("USDm", "").padEnd(4)} ${String(o.lado).padEnd(4)} ` +
    `score=${String(o.score ?? "-").padStart(5)} ${o.pnl >= 0 ? "+" : ""}${o.pnl.toFixed(2).padStart(6)}  ` +
    `${o.fechou.padEnd(21)} ${String(o.duracao ?? "-").padStart(4)}s  ${borda}`
  );
}

const soma = todas.reduce((a, o) => a + o.pnl, 0);
const wins = todas.filter((o) => o.pnl > 0).length;
console.log(`\n  TOTAL ${soma >= 0 ? "+" : ""}${soma.toFixed(2)}  |  ${wins}V ${todas.length - wins}D  |  ${(100 * wins / todas.length).toFixed(0)}% de acerto\n`);

// ---- por motivo de saida ----
console.log("=== POR MOTIVO DE SAIDA ===");
const porSaida = {};
for (const o of todas) (porSaida[o.fechou] = porSaida[o.fechou] || []).push(o);
for (const [k, v] of Object.entries(porSaida).sort((a, b) => a[1].length - b[1].length)) {
  const p = v.reduce((a, o) => a + o.pnl, 0);
  const w = v.filter((o) => o.pnl > 0).length;
  console.log(`  ${k.padEnd(24)} ${String(v.length).padStart(2)} ops  ${p >= 0 ? "+" : ""}${p.toFixed(2).padStart(7)}  ${w}V/${v.length - w}D  media ${(p / v.length).toFixed(2)}`);
}

// ---- por borda do canal ----
console.log("\n=== POR BORDA DO CANAL (a chave da sua pergunta) ===");
const porBorda = {};
for (const o of todas) {
  const k = o.bordaTipo ? `${o.bordaTipo}/${o.bordaLado}` : "SEM_BORDA";
  (porBorda[k] = porBorda[k] || []).push(o);
}
for (const [k, v] of Object.entries(porBorda).sort((a, b) => b[1].length - a[1].length)) {
  const p = v.reduce((a, o) => a + o.pnl, 0);
  const w = v.filter((o) => o.pnl > 0).length;
  console.log(`  ${k.padEnd(30)} ${String(v.length).padStart(2)} ops  ${p >= 0 ? "+" : ""}${p.toFixed(2).padStart(7)}  ${w}V/${v.length - w}D  media ${(p / v.length).toFixed(2)}`);
}

// ---- por posicao no canal ----
console.log("\n=== POR POSICAO NO CANAL NO MOMENTO DA ENTRADA ===");
const faixa = (p) => p === null || p === undefined ? "sem pos" :
  p <= 0.2 ? "0,00-0,20 (fundo)" : p <= 0.4 ? "0,20-0,40" :
  p <= 0.6 ? "0,40-0,60 (meio)" : p <= 0.8 ? "0,60-0,80" : "0,80-1,00 (topo)";
const porPos = {};
for (const o of todas) (porPos[faixa(o.pos)] = porPos[faixa(o.pos)] || []).push(o);
for (const [k, v] of Object.entries(porPos).sort()) {
  const p = v.reduce((a, o) => a + o.pnl, 0);
  const w = v.filter((o) => o.pnl > 0).length;
  console.log(`  ${k.padEnd(20)} ${String(v.length).padStart(2)} ops  ${p >= 0 ? "+" : ""}${p.toFixed(2).padStart(7)}  ${w}V/${v.length - w}D  media ${(p / v.length).toFixed(2)}`);
}

// ---- por score ----
console.log("\n=== POR SCORE ===");
const faixaScore = (s) => s === null ? "sem score" : s < 60 ? "abaixo 60" : s < 70 ? "60-70" : s < 80 ? "70-80" : "80+";
const porScore = {};
for (const o of todas) (porScore[faixaScore(o.score)] = porScore[faixaScore(o.score)] || []).push(o);
for (const [k, v] of Object.entries(porScore)) {
  const p = v.reduce((a, o) => a + o.pnl, 0);
  const w = v.filter((o) => o.pnl > 0).length;
  console.log(`  ${k.padEnd(14)} ${String(v.length).padStart(2)} ops  ${p >= 0 ? "+" : ""}${p.toFixed(2).padStart(7)}  ${w}V/${v.length - w}D  media ${(p / v.length).toFixed(2)}`);
}

// ---- duracao ----
console.log("\n=== POR DURACAO ===");
const faixaDur = (s) => s === null ? "?" : s < 180 ? "0-3 min" : s < 600 ? "3-10 min" : s < 1800 ? "10-30 min" : "30min+";
const porDur = {};
for (const o of todas) (porDur[faixaDur(o.duracao)] = porDur[faixaDur(o.duracao)] || []).push(o);
for (const [k, v] of Object.entries(porDur)) {
  const p = v.reduce((a, o) => a + o.pnl, 0);
  const w = v.filter((o) => o.pnl > 0).length;
  console.log(`  ${k.padEnd(12)} ${String(v.length).padStart(2)} ops  ${p >= 0 ? "+" : ""}${p.toFixed(2).padStart(7)}  ${w}V/${v.length - w}D  media ${(p / v.length).toFixed(2)}`);
}