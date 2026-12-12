/* Prova que o alarme dispara no caso real conhecido de 15/10, entre 22:05 e
 * 22:14: score alto com CHANNEL_CHASE como unico bloqueio.
 * Usa exatamente a mesma logica de leitura da cauda do painel. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SHARED = path.join(os.homedir(), "AppData", "Roaming", "MetaQuotes", "Terminal", "Common", "Files", "AI_Trader");
const DIA = process.argv[2] || "2026.10.15";
const ALERTA_MIN = 80;
const TAIL = 96 * 1024;

function ultimasLinhas(arquivo) {
  // --full le o arquivo inteiro: a cauda de 96 KB nao alcanca a janela de
  // 15/10 22:05, que fica no meio do arquivo. A prova precisa do historico
  // completo; o painel em producao so precisa da cauda.
  if (process.argv.includes("--full")) {
    return fs.readFileSync(arquivo, "utf8").split(/\r?\n/);
  }
  const fd = fs.openSync(arquivo, "r");
  try {
    const tamanho = fs.fstatSync(fd).size;
    const inicio = Math.max(0, tamanho - TAIL);
    const buf = Buffer.alloc(tamanho - inicio);
    fs.readSync(fd, buf, 0, buf.length, inicio);
    const linhas = buf.toString("utf8").split(/\r?\n/);
    if (inicio > 0) linhas.shift();
    return linhas;
  } finally { fs.closeSync(fd); }
}

const arquivo = path.join(SHARED, "diagnostics", `signals-${DIA.replace(/\./g, "-")}.jsonl`);
let positivas = 0, totalXau = 0, Amostra = null;

for (const l of ultimasLinhas(arquivo)) {
  if (!l || l.length < 40) continue;
  let j;
  try { j = JSON.parse(l); } catch { continue; }
  if (j?.request?.symbol !== "XAUUSDm") continue;
  const e = j?.decision?.entryDiagnostics;
  if (!e) continue;
  totalXau++;
  const bloqueios = (e.checks || []).filter((c) => c.blocked).map((c) => c.code);
  const soChase = bloqueios.length === 1 && bloqueios[0] === "CHANNEL_CHASE";
  const forte = Number(e.score) >= ALERTA_MIN;
  if (soChase && forte) {
    positivas++;
    if (!Amostra) Amostra = { at: j.recorded_at, score: e.score, bloqueios };
  }
}

console.log(`dia ${DIA} Â· XAU Â· limiar ${ALERTA_MIN}`);
console.log(`  decisoes lidas da cauda : ${totalXau}`);
console.log(`  CHANNEL_CHASE unico + score alto : ${positivas}`);
if (Amostra) {
  console.log(`  primeira ocorrencia : ${Amostra.at}`);
  console.log(`     score ${Math.round(Amostra.score * 10) / 10} Â· bloqueios [${Amostra.bloqueios.join(",")}]`);
}
console.log(positivas > 0 ? "  RESULTADO: o alarme DISPARA no caso real" : "  RESULTADO: nenhuma ocorrencia na cauda lida");
process.exit(positivas > 0 ? 0 : 1);

