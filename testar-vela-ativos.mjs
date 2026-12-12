/* Testa a leitura de vela (morfologia de candle) nos tres ativos, usando os
 * dados REAIS que o EA mandou hoje. Serve para dois motivos:
 *   1. ver se BTC e ETH produzem leitura usavel antes de liga-los;
 *   2. conferir a escala, porque o teste antigo que os excluia registrou
 *      "-38", numero impossivel para um peso de 0,60.
 * Le os ultimos requests gravados pela ponte. */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { chartRead } from "./candle-morphology.mjs";

const SH = path.join(
  os.homedir(), "AppData", "Roaming", "MetaQuotes", "Terminal", "Common",
  "Files", "AI_Trader"
);
const SIMBOLOS = ["XAUUSDm", "BTCUSDm", "ETHUSDm"];
const ACCOUNT = "195952882";

function num(v) { const x = Number(v); return Number.isFinite(x) ? x : 0; }

function carregar(symbol) {
  const arquivo = path.join(SH, `request_supervisor_${symbol}_${ACCOUNT}.json`);
  if (!fs.existsSync(arquivo)) return null;
  // devolve o request cru: candleMorphology le as chaves closes_60, highs_60...
  return JSON.parse(fs.readFileSync(arquivo, "utf8"));
}

console.log("=== leitura de vela nos 3 ativos, com peso 0,60 (dados de hoje) ===\n");
for (const s of SIMBOLOS) {
  const dados = carregar(s);
  if (!dados) { console.log(`  ${s}: request sem dados de barras\n`); continue; }
  console.log(`  --- ${s} ---`);
  console.log(`     barras: closes=${(dados.closes_60 || []).length} highs=${(dados.highs_60 || []).length} lows=${(dados.lows_60 || []).length} volumes=${(dados.tick_volumes_60 || []).length}`);
  const r = chartRead(dados, { n: 12, peso: 0.60 });
  // o "ok" fica dentro de morph; o resto vem em evidences
  if (!r || !r.morph || !r.morph.ok) {
    console.log(`     leitura nao ok: ${JSON.stringify(r).slice(0, 140)}\n`);
    continue;
  }
  let soma = 0;
  const evidencias = r.evidences || [];
  for (const ev of evidencias) {
    soma += num(ev.peso);
    console.log(`     ${num(ev.peso) >= 0 ? "+" : ""}${Number(ev.peso).toFixed(1).padStart(6)}  ${String(ev.tipo).padEnd(10)} ${ev.texto || ""}`);
  }
  if (!evidencias.length) console.log("     (nenhuma evidencia produzida neste instante)");
  console.log(`     somaLiquida = ${soma >= 0 ? "+" : ""}${soma.toFixed(2)}`);
  const maior = evidencias.reduce((m, e) => Math.max(m, Math.abs(num(e.peso))), 0);
  console.log(`     maior evidencia solta = ${maior.toFixed(2)}  |  ${maior <= 30 ? "escala plausivel" : "FORA DE ESCALA"}`);
  console.log(`     veredito: ${maior <= 30 ? "USAVEL" : "NAO LIGAR"}\n`);
}
