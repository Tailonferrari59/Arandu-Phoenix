/*
 * verificar-funcoes.mjs - pega o erro que repeti varias vezes hoje.
 *
 * Escrevi cabecalhos de funcao abrindo com barra-asterisco mas fechando com
 * barra-barra, sem o terminador de bloco. Resultado: um comentario comeca e
 * nunca termina, engolindo a funcao inteira. O "node --check" PASSA, porque o
 * resto do arquivo continua sintatico. O erro so aparece em runtime, como
 * "ReferenceError: X is not defined", e o painel morre em silencio.
 *
 * Este script remove strings, template strings e comentarios, e depois confere
 * se todo identificador usado pelo caminho de /api existe como declaracao.
 *
 * USO: node verificar-funcoes.mjs
 */
import fs from "node:fs";

const ALVO = "C:\\Users\\tailo\\Documents\\codex\\2026-06-02\\ai-trader-bridge\\painel-raciocinio.mjs";
const src = fs.readFileSync(ALVO, "utf8");

const BARRA = "/";
const ASTERISCO = "*";

// apaga comentarios de linha, de bloco, strings e template strings
let limpo = "";
let i = 0;
while (i < src.length) {
  const c = src[i], d = src[i + 1];
  if (c === BARRA && d === BARRA) { while (i < src.length && src[i] !== "\n") i++; continue; }
  if (c === BARRA && d === ASTERISCO) {
    i += 2;
    while (i < src.length && !(src[i] === ASTERISCO && src[i + 1] === BARRA)) i++;
    if (i >= src.length) { console.log("ERRO: comentario de bloco sem terminador"); process.exit(1); }
    i += 2; limpo += " "; continue;
  }
  if (c === '"' || c === "'" || c === "`") {
    const q = c; i++;
    while (i < src.length) {
      if (src[i] === "\\") { i += 2; continue; }
      if (q === "`" && src[i] === "$" && src[i + 1] === "{") {
        let prof = 1; i += 2;
        while (i < src.length && prof > 0) {
          if (src[i] === "{") prof++;
          else if (src[i] === "}") prof--;
          i++;
        }
        continue;
      }
      if (src[i] === q) { i++; break; }
      i++;
    }
    limpo += " "; continue;
  }
  limpo += c; i++;
}

// funcoes e variaveis declaradas no codigo de verdade
const declaradas = new Set();
for (const m of limpo.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) declaradas.add(m[1]);
for (const m of limpo.matchAll(/(?:^|\n)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) declaradas.add(m[1]);
for (const m of limpo.matchAll(/(?:^|\n)\s*import\s+\{([^}]*)\}/g))
  for (const n of m[1].split(",")) declaradas.add(n.split(" as ").pop().trim());

// tudo que o caminho de /api e as funcoes de tela usam.
// NOTA: "posicoes" e "efficiency" aparecem como CHAVE do JSON de resposta, e
// como NOME de aba no HTML. Sao checados a parte, via handleRequest e renderTab.
const USADOS = [
  "portfolio", "memories", "settings",
  "openPositions", "buildEfficiencyReport", "historyStats", "bridgeState",
  "assetData", "browserState", "ensureBridgeForBrowser", "watchdogBridge",
  "killBridge", "startBridge", "parseCookies", "handleRequest", "crashLog",
  "wdLog", "markBrowserSeen", "listNode", "runPS", "kv", "n2", "r2", "ageSec",
  "evidenceOf", "aiVotes", "minds", "tradesOf"
];

const faltando = USADOS.filter((n) => !declaradas.has(n));

// confere tambem as chaves do payload de /api
const PAYLOAD = ["posicoes", "efficiency", "browser", "bridge", "portfolio",
  "memories", "settings", "assets"];
for (const chave of PAYLOAD) {
  if (!limpo.includes(chave + ":") && !limpo.includes(chave + ": ")) {
    faltando.push("chave de /api: " + chave);
  }
}

console.log("arquivo    : " + ALVO.split("\\").pop());
console.log("declarados : " + declaradas.size);
console.log("verificados: " + USADOS.length);
if (faltando.length) {
  console.log("\nNAO DECLARADOS (vai dar ReferenceError em runtime):");
  for (const f of faltando) console.log("  - " + f);
  process.exit(1);
}
console.log("\nTODAS AS FUNCOES USADAS EXISTEM  OK");