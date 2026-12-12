/*
 * checar-pagina.mjs - pega o erro que o node --check NAO ve.
 *
 * O painel entrega o HTML como template string dentro do .mjs. O node --check
 * acha o .mjs sintaticamente correto, mas um parenteses faltando DENTRO do
 * <script> vai para o navegador como texto e deixa a pagina em branco.
 *
 * Isso aconteceu em 15/10/2026: dois parenteses faltando em renderMem/renderCfg
 * derrubaram a pagina inteira. O painel respondia HTTP 200 o tempo todo, entao
 * testar so por HTTP nao pegava nada.
 *
 * USO:  node checar-pagina.mjs          (precisa do painel no ar e a senha no env)
 */
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const BASE = process.env.PHOENIX_PANEL_URL || "http://127.0.0.1:8790";
const SENHA = process.env.PHOENIX_PANEL_PASSWORD;
const TMP = "C:\\Users\\tailo\\AppData\\Local\\Temp\\opencode";

if (!SENHA) {
  console.log("ERRO: defina PHOENIX_PANEL_PASSWORD antes de rodar.");
  process.exit(1);
}

const login = await fetch(BASE + "/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ p: SENHA })
});
const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
const html = await (await fetch(BASE + "/", { headers: { Cookie: cookie } })).text();

const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) { console.log("ERRO: nenhum <script> na pagina"); process.exit(1); }

const alvo = `${TMP}\\_pagina-checada.js`;
fs.writeFileSync(alvo, m[1]);
console.log(`pagina : ${html.length} bytes`);
console.log(`script : ${m[1].length} bytes`);

try {
  execFileSync("node", ["--check", alvo], { stdio: "pipe" });
  console.log("\nJS DA PAGINA: OK");
} catch (e) {
  console.log("\nJS DA PAGINA: ERRO  (a pagina ficaria em branco)");
  console.log(String(e.stderr).split("\n").slice(0, 8).join("\n"));
  process.exit(1);
}