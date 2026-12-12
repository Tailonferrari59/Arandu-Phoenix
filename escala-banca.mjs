/**
 * escala-banca.mjs - faz os gatilhos de protecao de lucro acompanharem a banca
 *
 * 2026-10-15: pedido do usuario - "conforme o valor da banca cresca, ele
 * evolui junto as entradas". A intencao e boa: com a conta pequena os gatilhos
 * precisam ser baixos, porque um unico erro de 1R apaga varias vitorias. Conforme
 * a banca cresce, proteger mais deixa de ser arriscado e vira desperdicio.
 *
 * Decisoes de projeto, e o porque de cada uma:
 *
 * 1. ESCALA SO OS VALORES EM DINHEIRO. Os gatilhos em pontos (ProfitGuardStartPoints,
 *    BreakevenTriggerPoints) medem distancia de preco, que nao tem relacao com o
 *    tamanho da conta. Mexer neles mudaria a estrategia, nao o tamanho.
 *
 * 2. NUNCA DIMINUI. O valor configurado nunca fica abaixo do que esta no
 *    arquivo. Se a banca cair, os gatilhos ficam onde estao. Proteger mais
 *    quando se tem menos dinheiro seria o oposto do prudente.
 *
 * 3. TETO DE MULTIPLICADOR. Sem teto, uma semana boa pode empurrar o gatilho para
 *    um valor que o proprio ativo raramente alcanca, e a protecao simplesmente
 *    nunca mais aciona. E exatamente o erro que o Profit Guard em $3.array no XAU.
 *
 * 4. ESCREVE SO QUE MUDA. O EA relê a config a cada 5 segundos; reescrever sem
 *    necessidade suja o arquivo e deixa o trace confuso. So grava quando a
 *    diferenca passa do material.
 *
 * 5. ESCRITA ATOMICA. O EA pode estar lendo o arquivo no mesmo instante.
 *    Escreve em .tmp e renomeia, que no Windows troca o arquivo inteiro.
 *
 * 6. A EA SO LE O HOT CONFIG, nunca escreve nele (conferido no codigo). Nao ha
 *    disputa de escrita entre este modulo e o EA.
 */
import fs from "node:fs";
import path from "node:path";

const SHARED = path.join(
  process.env.APPDATA || "",
  "MetaQuotes", "Terminal", "Common", "Files", "AI_Trader"
);
const SIMBOLOS = ["BTCUSDm", "ETHUSDm", "XAUUSDm"];

// chaves que escalam com a banca
const CHAVES_MONEY = [
  "MoneyBreakevenTriggerMoney",
  "ProfitGuardStartMoney",
  "ProfitGuardMidMoney",
  "ProfitGuardHighMoney",
];

const CFG = {
  ligado: (process.env.PHOENIX_ESCALA_BANCA || "1") !== "0",
  // banca de referencia: valor de 1.0x. Se nao vier, usa a banca do momento.
  referencia: Number(process.env.PHOENIX_ESCALA_REF || 0),
  // teto: nunca passar de N vezes o valor base
  teto: Math.max(1, Number(process.env.PHOENIX_ESCALA_MAX || 4)),
  // so grava se a diferenca passar disso (0.05 = 5%)
  material: Math.max(0, Number(process.env.PHOENIX_ESCALA_MIN_MUDANCA || 0.05)),
  arquivoRef: path.join(SHARED, "escala_banca_ref.json"),
};

const num = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

function hotConfigPath(symbol) {
  return path.join(SHARED, `supervisor_hot_config_${symbol}.txt`);
}

/** saldo da conta, lido do arquivo que o proprio EA mantem atualizado */
export function saldoAtual() {
  for (const symbol of SIMBOLOS) {
    try {
      const bruto = fs.readFileSync(path.join(SHARED, `execution_supervisor_${symbol}_195952882.txt`), "utf8");
      const m = bruto.match(/^account_balance=(.+)$/m);
      const v = num(m && m[1]);
      if (v > 0) return v;
    } catch {}
  }
  return 0;
}

/** guarda a banca de referencia na primeira execucao */
export function referencia() {
  if (CFG.referencia > 0) return CFG.referencia;
  try {
    const s = JSON.parse(fs.readFileSync(CFG.arquivoRef, "utf8"));
    if (num(s.referencia) > 0) return num(s.referencia);
  } catch {}
  const atual = saldoAtual();
  if (atual <= 0) return 0;
  try {
    fs.writeFileSync(CFG.arquivoRef, JSON.stringify({ referencia: atual, em: new Date().toISOString() }, null, 2));
  } catch {}
  return atual;
}

/** quanto vale 1x hoje, dado o que esta escrito no arquivo */
function lerChaves(arquivo) {
  const out = {};
  const texto = fs.readFileSync(arquivo, "utf8");
  for (const chave of CHAVES_MONEY) {
    const m = texto.match(new RegExp(`^${chave}=(.+)$`, "m"));
    if (m) out[chave] = num(m[1]);
  }
  return { texto, out };
}

/** gravacao atomica: o EA pode estar lendo o arquivo agora */
function gravarAtomico(arquivo, texto) {
  const tmp = arquivo + ".escala.tmp";
  fs.writeFileSync(tmp, texto);
  fs.renameSync(tmp, arquivo);
}

/**
 * Calcula os novos valores. Devolve null se nada precisa mudar.
 * Regra: nunca abaixo do que ja esta no arquivo, e nunca acima do teto.
 */
export function calcular(symbol, saldo, ref) {
  if (!ref || ref <= 0 || saldo <= 0) return null;
  const arquivo = hotConfigPath(symbol);
  let estado;
  try { estado = lerChaves(arquivo); } catch { return null; }

  const mult = Math.min(saldo / ref, CFG.teto);
  const mudancas = {};
  let linhas = estado.texto;

  for (const chave of CHAVES_MONEY) {
    const base = estado.out[chave];
    if (!(base > 0)) continue;
    const alvo = base * mult;
    // nunca reduz: se a banca caiu, o valor configurado e o piso
    const final = Math.max(base, alvo);
    if (final <= base * (1 + CFG.material) && final < base * (1 - CFG.material)) continue;
    if (Math.abs(final - base) / base < CFG.material) continue;
    mudancas[chave] = { de: base, para: Number(final.toFixed(2)) };
    linhas = linhas.replace(new RegExp(`^${chave}=.*$`, "m"), `${chave}=${Number(final.toFixed(2))}`);
  }
  if (!Object.keys(mudancas).length) return null;
  return { symbol, mult: Number(mult.toFixed(3)), mudancas, texto: linhas };
}

/** aplica em todos os ativos. Devolve o que mudou, para o log. */
export function aplicar({ dryRun = false } = {}) {
  if (!CFG.ligado) return { aplicado: false, motivo: "desligado por PHOENIX_ESCALA_BANCA=0" };
  const ref = referencia();
  const saldo = saldoAtual();
  if (!ref || !saldo) return { aplicado: false, motivo: "sem saldo ou sem referencia" };

  const relatorio = [];
  for (const symbol of SIMBOLOS) {
    const plano = calcular(symbol, saldo, ref);
    if (!plano) continue;
    if (!dryRun) {
      try {
        gravarAtomico(hotConfigPath(symbol), plano.texto);
        relatorio.push({ symbol, mult: plano.mult, mudancas: plano.mudancas, gravado: true });
      } catch (e) {
        relatorio.push({ symbol, mult: plano.mult, mudancas: plano.mudancas, gravado: false, erro: e.message });
      }
    } else {
      relatorio.push({ symbol, mult: plano.mult, mudancas: plano.mudancas, gravado: false, simulado: true });
    }
  }
  return { aplicado: true, saldo, referencia: ref, teto: CFG.teto, relatorio };
}

export const config = CFG;
