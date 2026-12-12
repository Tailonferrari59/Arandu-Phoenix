/**
 * escala-banca-runner.mjs - mantem os gatilhos de lucro acompanhando a banca
 *
 * Roda em processo proprio, separado da ponte. Motivo: a ponte e o caminho
 * critico das decisoes de entrada; nao se coloca escrita de arquivo dentro
 * dela. Este processo so le o saldo e reescreve quatro linhas do hot config,
 * e pode ser parado sem afetar o robo.
 *
 * 2026-10-15: criado a pedido do usuario.
 */
import fs from "node:fs";
import path from "node:path";
import { aplicar, config } from "./escala-banca.mjs";

const RAIZ = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const LOG = path.join(RAIZ, "escala-banca.log");
const INTERVALO_MS = Math.max(15, Number(process.env.PHOENIX_ESCALA_INTERVALO_S || 120)) * 1000;

function registrar(linha) {
  const msg = `[${new Date().toISOString()}] ${linha}`;
  try { fs.appendFileSync(LOG, msg + "\n"); } catch {}
  console.log(msg);
}

function ciclo() {
  try {
    const r = aplicar();
    if (!r.aplicado) { registrar(`pulado: ${r.motivo}`); return; }
    if (!r.relatorio.length) { return; } // nada mudou: nao suja o log
    for (const item of r.relatorio) {
      const lista = Object.entries(item.mudancas)
        .map(([k, v]) => `${k} ${v.de} -> ${v.para}`)
        .join(" | ");
      registrar(
        `${item.symbol}: saldo $${r.saldo} sobre ref $${r.referencia} ` +
        `(${item.mult}x, teto ${r.teto}x) ${lista}` +
        (item.erro ? ` ERRO: ${item.erro}` : "")
      );
    }
  } catch (e) {
    registrar(`erro no ciclo: ${e && e.stack ? e.stack : e}`);
  }
}

registrar(
  `iniciado | ligado=${config.ligado} ref=${config.referencia || "auto"} ` +
  `teto=${config.teto}x intervalo=${INTERVALO_MS / 1000}s`
);
// primeiro ciclo logo no start, depois periodico
ciclo();
setInterval(ciclo, INTERVALO_MS).unref();

// Mantem o processo vivo: sem isto o unref() deixa o processo sair.
setInterval(() => {}, 1 << 30);
