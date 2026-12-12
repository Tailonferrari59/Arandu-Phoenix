/* Compara os tres ativos: quantas decisoes, qual o score e o que bloqueia.
 * PowerShell 5.1 nao tem ??, entao isso vai em Node. */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const DIAG = path.join(
  os.homedir(), "AppData", "Roaming", "MetaQuotes", "Terminal", "Common",
  "Files", "AI_Trader", "diagnostics"
);
const DIA = process.argv[2] || "2026-10-16";
const ARQ = path.join(DIAG, `signals-${DIA}.jsonl`);
const SIMBOLOS = ["BTCUSDm", "ETHUSDm", "XAUUSDm"];

const porAtivo = new Map(SIMBOLOS.map((s) => [s, { total: 0, scores: [], bloqueios: new Map(), compras: 0, vendas: 0, esperou: 0 }]));

for (const linha of fs.readFileSync(ARQ, "utf8").split(/\r?\n/)) {
  if (!linha || linha.length < 40) continue;
  let j;
  try { j = JSON.parse(linha); } catch { continue; }
  const s = j?.request?.symbol;
  if (!porAtivo.has(s)) continue;
  const e = j?.decision?.entryDiagnostics;
  if (!e) continue;
  const a = porAtivo.get(s);
  a.total++;
  a.scores.push(Number(e.score) || 0);
  if (e.side === "BUY") a.compras++;
  if (e.side === "SELL") a.vendas++;
  for (const c of e.checks || []) {
    if (!c.blocked) continue;
    a.bloqueios.set(c.code, (a.bloqueios.get(c.code) || 0) + 1);
  }
}

const mediana = (v) => { const s = v.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)] || 0; };
const acima = (v, t) => v.filter((x) => x >= t).length;

console.log(`=== ${DIA} ===\n`);
console.log("ATIVO    decisoes  score  mediana  >=58  >=70  principal trava");
for (const s of SIMBOLOS) {
  const a = porAtivo.get(s);
  if (!a.total) { console.log(`${s.padEnd(9)} sem decisoes`); continue; }
  const top = [...a.bloqueios.entries()].sort((x, y) => y[1] - x[1])[0];
  console.log(
    `${s.replace("USDm", "").padEnd(9)} ${String(a.total).padStart(7)}  ${mediana(a.scores).toFixed(1).padStart(6)}  ` +
    `${String(acima(a.scores, 58)).padStart(6)}  ${String(acima(a.scores, 70)).padStart(4)}  ` +
    `${top ? top[0] + " " + top[1] + "x (" + Math.round(100 * top[1] / a.total) + "%)" : "-"}`
  );
}
console.log("\n--- detalhe das travas ---");
for (const s of SIMBOLOS) {
  const a = porAtivo.get(s);
  if (!a.total) continue;
  console.log(`\n${s}  (${a.total} decisoes, lado BUY ${a.compras} / SELL ${a.vendas})`);
  for (const [codigo, n] of [...a.bloqueios.entries()].sort((x, y) => y[1] - x[1]).slice(0, 7)) {
    console.log(`   ${codigo.padEnd(24)} ${String(n).padStart(4)}x  ${String(Math.round(100 * n / a.total)).padStart(3)}%`);
  }
}
