/*
 * Responde a pergunta: "o robo entra contra o mercado e nao espera o rompimento?"
 * Compara, em cada entrada, o lado do robo com o lado que o preco estava fazendo.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SH = path.join(os.homedir(), "AppData", "Roaming", "MetaQuotes", "Terminal", "Common", "Files", "AI_Trader");
const SIMBOLOS = ["BTCUSDm", "ETHUSDm", "XAUUSDm"];
const DIA = process.argv[2] || "2026.10.15";

/* --- reconstroi a serie de precos do dia a partir dos proprios audit --- */
function serieDoDia(symbol) {
  const f = path.join(SH, `Audit_195952882_${symbol}_${DIA}.csv`);
  if (!fs.existsSync(f)) return [];
  const pontos = [];
  for (const l of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
    if (!l || l.startsWith("server_time;")) continue;
    const c = l.split(";");
    if (c.length < 16) continue;
    if (c[4] === "DEAL" && (c[5] === "DEAL_ENTRY_IN" || c[5] === "DEAL_ENTRY_OUT")) {
      pontos.push({ t: c[0], px: Number(c[11]), lado: c[5].includes("IN") ? "ENTROU" : "SAIU" });
    }
  }
  return pontos;
}

/* direcao do mercado na hora da entrada: o preco subiu ou caiu nas 2h anteriores */
function contextoMercado(pontos, idx, symbol) {
  const alvo = pontos[idx];
  const at = (t) => Date.parse(t.replace(/\./g, "-").replace(" ", "T"));
  const doisHorasAtras = at(alvo.t) - 2 * 3600 * 1000;
  const antes = pontos.filter((p) => at(p.t) <= doisHorasAtras);
  if (!antes.length) return null;
  const base = antes[antes.length - 1].px;
  const varPct = ((alvo.px - base) / base) * 100;
  // direcao pelo sinal da variacao: a caminhada monotonica sobre pontos
  // esparsos (so deals) erra — acusava "descendo" com variacao +2,60%
  const tendencia = varPct > 0.05 ? "SUBINDO" : varPct < -0.05 ? "DESCENDO" : "LADO_A_LADO";
  return { base, varPct, tendencia, forte: Math.abs(varPct) > 0.15 };
}

/* as entradas, com o motivo completo.
 * Nao filtrar por "ainda aberta": todas as de hoje ja fecharam, e sao
 * justamente elas que precisamos medir. */
function entradasDe(symbol) {
  const f = path.join(SH, `Audit_195952882_${symbol}_${DIA}.csv`);
  if (!fs.existsSync(f)) return [];
  const out = [];
  const vistas = new Set();
  for (const l of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
    if (!l || l.startsWith("server_time;")) continue;
    const c = l.split(";");
    if (c.length < 16 || c[4] !== "ENTRY_CONTEXT" || c[7] === "0") continue;
    if (vistas.has(c[0] + c[7])) continue;
    vistas.add(c[0] + c[7]);
    out.push({ t: c[0], px: Number(c[11]), motivo: c[15] || "", posId: c[7] });
  }
  return out;
}

const GERAL = [];
for (const s of SIMBOLOS) {
  const serie = serieDoDia(s);
  const entradas = entradasDe(s);
  for (const e of entradas) {
    // indice do ponto mais proximo do horario da entrada
    let idx = serie.findIndex((p) => p.t === e.t);
    if (idx < 0) idx = Math.max(0, serie.findIndex((p) => p.t > e.t) - 1);
    const ctx = contextoMercado(serie, idx, s);
    const m = e.motivo.match(/CENTRAL (BUY|SELL): BUY=([\d.]+) SELL=([\d.]+)/);
    const borda = e.motivo.match(/borda canal (\w+): CHANNEL_EDGE (\S+) (\w+) (\w+) (\d+)% pos ([\d.]+)/);
    const posM = e.motivo.match(/pos ([\d.]+) alvo ([\d.]+)/);
    const romp = e.motivo.match(/(\w+) rompido/);
    GERAL.push({
      symbol: s, t: e.t.slice(11, 16), px: e.px,
      lado: m ? m[1] : "?",
      score: m ? Number(m[1] === "BUY" ? m[2] : m[3]) : null,
      ctx,
      borda: borda ? borda[2] : "",
      bordaLado: borda ? borda[3] : "",
      bordaConf: borda ? Number(borda[5]) : null,
      pos: borda ? Number(borda[6]) : (posM ? Number(posM[1]) : null),
      rompido: romp ? romp[1] : "",
      entrada: e.motivo.slice(0, 120)
    });
  }
}
GERAL.sort((a, b) => a.t.localeCompare(b.t));

console.log(`=== ENTRADAS DE ${DIA}: CONTRA O MERCADO OU A FAVOR? ===\n`);
for (const e of GERAL) {
  // lado desconhecido NAO pode contar como "a favor" — seria otimismo falso
  const indefinido = e.lado === "?" || !e.ctx;
  const contra = e.ctx && ((e.ctx.tendencia === "SUBINDO" && e.lado === "SELL") || (e.ctx.tendencia === "DESCENDO" && e.lado === "BUY"));
  const marca = indefinido ? "  ?  " : contra ? "CONTRA" : "A favor";
  const borda = e.borda ? `${e.borda}/${e.bordaLado} ${e.bordaConf}%` : (e.rompido ? e.rompido : "sem borda");
  console.log(
    `  ${e.t} ${String(e.symbol).replace("USDm", "").padEnd(4)} ${String(e.lado).padEnd(4)} ` +
    `${marca.padEnd(7)} mercado ${String(e.ctx ? e.ctx.tendencia : "?").padEnd(8)} ` +
    `${(e.ctx ? e.ctx.varPct : 0).toFixed(2).padStart(6)}%  pos=${String(e.pos ?? "-").padEnd(5)} ${borda}`
  );
}

const comCtx = GERAL.filter((e) => e.ctx && e.lado !== "?");
const contra = comCtx.filter((e) => (e.ctx.tendencia === "SUBINDO" && e.lado === "SELL") || (e.ctx.tendencia === "DESCENDO" && e.lado === "BUY"));
console.log(`\n  total de entradas        : ${GERAL.length}`);
console.log(`  julgaveis (lado + preco) : ${comCtx.length}`);
console.log(`  A FAVOR do movimento     : ${comCtx.length - contra.length}`);
console.log(`  CONTRA o movimento       : ${contra.length}` + (contra.length ? `  (${((100 * contra.length) / comCtx.length).toFixed(0)}%)` : ""));

console.log("\n=== TEVE ROMPIMENTO NA ENTRADA? ===");
const comBorda = GERAL.filter((e) => e.borda);
const comRomp = GERAL.filter((e) => e.rompido);
console.log(`  com leitura de BORDA (topo/fundo rompido ou rejeicao): ${comBorda.length} de ${GERAL.length}`);
console.log(`  com mencao a rompimento: ${comRomp.length}`);
for (const e of GERAL) {
  if (e.borda) console.log(`     ${e.t} ${e.symbol.replace("USDm", "")} ${e.lado} -> ${e.borda}/${e.bordaLado} conf=${e.bordaConf}% pos=${e.pos}`);
}