/* Conta quantas entradas o portao de expansao (WAIT_EXPANSION) esta barrando.
 *
 * A pergunta do usuario: antes BTC e ETH estavam bem. Sera que foram as
 * mudancas de hoje? Para responder, procuramos decisoes em que o score ja
 * estava acima do minimo e o portao de expansao foi a unica trava. Essas sao
 * exatamente as entradas que o robo faria se o portao nao existisse. */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const DIAG = path.join(
  os.homedir(), "AppData", "Roaming", "MetaQuotes", "Terminal", "Common",
  "Files", "AI_Trader", "diagnostics"
);
const SIMBOLOS = ["BTCUSDm", "ETHUSDm", "XAUUSDm"];
const DIAS = process.argv.slice(2).length ? process.argv.slice(2) : ["2026-10-15", "2026-10-16"];

for (const dia of DIAS) {
  const arq = path.join(DIAG, `signals-${dia}.jsonl`);
  if (!fs.existsSync(arq)) { console.log(`\n=== ${dia}: arquivo ausente ===`); continue; }
  console.log(`\n=== ${dia} ===`);
  console.log("ATIVO    acima do score   barradas SO pelo portao   com outras travas   entrada liberada");

  for (const simbolo of SIMBOLOS) {
    let acima = 0, soPortao = 0, outras = 0;
    let liberadas = 0;

    for (const linha of fs.readFileSync(arq, "utf8").split(/\r?\n/)) {
      if (!linha || linha.length < 40) continue;
      let j;
      try { j = JSON.parse(linha); } catch { continue; }
      if (j?.request?.symbol !== simbolo) continue;
      const e = j?.decision?.entryDiagnostics;
      if (!e) continue;

      const bloqueados = (e.checks || []).filter((c) => c.blocked).map((c) => c.code);
      const passou = bloqueados.length === 0;
      if (passou) { liberadas++; continue; }

      // score acima do minimo declarado para aquela decisao
      const min = Number(e.minimumScore) || 58;
      const score = Number(e.score) || 0;
      if (score < min) continue;
      acima++;

      const semPortao = bloqueados.filter((c) => c !== "WAIT_EXPANSION");
      if (bloqueados.includes("WAIT_EXPANSION") && semPortao.length === 0) soPortao++;
      else if (semPortao.length > 0) outras++;
      // nao ha mais grupo possivel: com score acima do minimo e bloqueado,
      // ou o portao esta sozinho, ou existe outra trava.
    }
    const naoClassificadas = acima - soPortao - outras;
    if (naoClassificadas) console.log(`   [${rot}] ${naoClassificadas} ficou sem grupo - bug na classificacao`);
    const rot = simbolo.replace("USDm", "");
    console.log(
      `${rot.padEnd(9)} ${String(acima).padStart(12)} ${String(soPortao).padStart(22)} ${String(outras).padStart(18)} ${String(liberadas).padStart(18)}`
    );
  }
}
console.log("\n'barradas SO pelo portao' = entrariam se o portao de expansao nao existisse.");
