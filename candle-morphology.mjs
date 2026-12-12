/*
 * candle-morphology.mjs - leitura de vela que hoje nao existe na decisao.
 *
 * 2026-10-15: o EA ja manda opens/highs/lows/tick_volumes de 60 e 180 barras,
 * mas a ponte so usava closes. Este modulo transforma o OHLCV em evidencias
 * legiveis de grafico, no mesmo formato das que ja existem no score
 * ("+12,3 pavio superior rejeitando | preco colou na maxima de 180").
 *
 * Focado nas perguntas que responderam a entrada perdida do XAU de 15:02
 * (compra com o preco no topo do canal, volume fraco e sem confirmacao):
 *
 *   1. rejeicao   - o preco tentou e voltou? (pavio longo = vira que nao deu certo)
 *   2. forca      - o corpo grande indica tendencia ou indecisao?
 *   3. espaco     - quanto falta ate a maxima/minima do periodo?
 *   4. volume     - o preco andou com ou contra o volume?
 *   5. fechamento - quem ganhou a ultima barra?
 *
 * Tudo aqui e aritmetica pura sobre os numeros que ja chegam no request.
 * Nao chama modelo, nao adiciona latencia, nao muda decisao sozinho: devolve
 * evidencias com peso, e quem chama decide o que fazer com elas.
 */

import { median } from "./volume-baseline.mjs";

const f = (v, fallback = null) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const serie = (v, n) => (Array.isArray(v) && v.length >= n ? v.map(f).filter(Number.isFinite) : null);

/* ------------------------------------------------------------------ nucleo */

/**
 * Le a morfologia das barras.
 * @param {object} req request do EA (opens_60, highs_60, lows_60, closes_60, tick_volumes_60)
 * @param {number} n  quantas barras olhar (padrao 12 = 1h em M5)
 */
export function candleMorphology(req, n = 12) {
  const closes = serie(req.closes_60, n);
  const highs = serie(req.highs_60, n);
  const lows = serie(req.lows_60, n);
  const opens = serie(req.opens_60, n);
  const vols = serie(req.tick_volumes_60, n);
  if (!closes || !highs || !lows || !opens) return { ok: false };

  const i0 = closes.length - n;
  const c = closes.slice(i0), h = highs.slice(i0), l = lows.slice(i0), o = opens.slice(i0);
  const v = vols ? vols.slice(i0) : null;

  const ultima = c[n - 1];
  const anterior = c[n - 2] ?? ultima;
  const dirCandle = Math.sign(ultima - anterior) || 1;

  // corpo e pavios da ultima barra
  const corpo = Math.abs(ultima - o[n - 1]);
  const amp = Math.max(h[n - 1] - l[n - 1], 1e-9);
  const pavioSup = h[n - 1] - Math.max(ultima, o[n - 1]);
  const pavioInf = Math.min(ultima, o[n - 1]) - l[n - 1];
  const corpoPct = corpo / amp;
  const pavioSupPct = pavioSup / amp;
  const pavioInfPct = pavioInf / amp;

  // rejeicao media: pavio na ponta a favor da direcao do candle
  let rejSup = 0, rejInf = 0, corpoMed = 0, cont = 0;
  for (let k = 1; k < n; k++) {
    const d = Math.sign(c[k] - c[k - 1]) || 1;
    const rng = Math.max(h[k] - l[k], 1e-9);
    const cs = Math.abs(c[k] - o[k]) / rng;
    const ps = (h[k] - Math.max(c[k], o[k])) / rng;
    const pi = (Math.min(c[k], o[k]) - l[k]) / rng;
    if (d > 0) { rejSup += ps; corpoMed += cs; cont++; }
    else { rejInf += pi; corpoMed += cs; cont++; }
  }
  const kRej = Math.max(1, cont / 2);
  const rejSupMed = rejSup / kRej;
  const rejInfMed = rejInf / kRej;
  const corpoMedPct = corpoMed / Math.max(1, cont);

  // espaco ate as extremos do periodo
  const maxN = Math.max(...h);
  const minN = Math.min(...l);
  const max180 = f(Array.isArray(req.highs_180) ? Math.max(...req.highs_180) : null);
  const min180 = f(Array.isArray(req.lows_180) ? Math.min(...req.lows_180) : null);
  const folgaCima = max180 !== null && max180 > ultima ? (max180 - ultima) / Math.max(ultima, 1e-9) : null;
  const folgaBaixo = min180 !== null && min180 < ultima ? (ultima - min180) / Math.max(ultima, 1e-9) : null;
  const pos180 = max180 !== null && min180 !== null && max180 > min180
    ? (ultima - min180) / (max180 - min180) : null;

  // posicao dentro da faixa recente (12 barras)
  const posN = maxN > minN ? (ultima - minN) / (maxN - minN) : null;

  // volume
  let volRel = null, volDiverg = null;
  if (v) {
    const base = median(v);
    volRel = base > 0 ? v[n - 1] / base : null;
    // preco subiu com volume caindo = divergencia
    const metade = Math.floor(n / 2);
    const volAntes = v.slice(0, metade).reduce((a, b) => a + b, 0) / Math.max(1, metade);
    const volDepois = v.slice(metade).reduce((a, b) => a + b, 0) / Math.max(1, n - metade);
    const precoAntes = c[Math.max(0, metade - 1)];
    const precoDepois = c[n - 1];
    const precoSubiu = precoDepois > precoAntes;
    const volumeCaiu = volDepois < volAntes * 0.8;
    const volumeSubiu = volDepois > volAntes * 1.2;
    if (precoSubiu && volumeCaiu) volDiverg = "preco sobe sem volume";
    if (!precoSubiu && volumeCaiu) volDiverg = "preco cai sem volume";
    if (precoSubiu && volumeSubiu) volDiverg = "preco e volume juntos";
  }

  // quem ganhou a ultima barra: fechamento perto do topo ou da base
  const fechamentoBaixo = corpoPct < 0.25 && pavioInfPct > corpoPct * 1.5;
  const fechamentoAlto = corpoPct < 0.25 && pavioSupPct > corpoPct * 1.5;

  return {
    ok: true,
    ultimo: ultima,
    anterior,
    dirCandle,
    corpoPct, pavioSupPct, pavioInfPct,
    rejeicaoSupMed: rejSupMed, rejeicaoInfMed: rejInfMed, corpoMedioPct: corpoMedPct,
    maxN, minN, max180, min180, posN, pos180, folgaCima, folgaBaixo,
    volRel, volDiverg,
    fechamentoBaixo, fechamentoAlto,
    n
  };
}

/* --------------------------------------- evidencias prontas para o score
 *
 * PRINCIPIO DE DESENHO (corrigido no mesmo dia):
 * nao existe penalidade por "preco alto" ou "preco baixo" sozinho. Em tendencia
 * forte o preco fica colado na extrema do periodo e e exatamente ali que se quer
 * estar. Penalizar posicao sem motivo derruba toda entrada de tendencia - e o
 * primeiro teste deu -53 ate num cenario de tendencia saudavel, o que provou
 * que o desenho estava errado.
 *
 * Regra: toda penalidade exige um SINAL DE REVERSAO concreto junto com a
 * posicao. Posicao sozinha nao penaliza. E toda evidencia negativa tem um par positivo que a compensa.
 */
export function candleEvidence(m, W = 1) {
  if (!m || !m.ok) return [];
  const out = [];
  const add = (peso, tipo, texto) => out.push({ tipo, peso: Math.round(peso * W * 10) / 10, texto });
  const alta = m.dirCandle > 0;
  const posAlta = m.pos180 !== null && m.pos180 > 0.68;   // perto do topo do periodo
  const posBaixa = m.pos180 !== null && m.pos180 < 0.32;  // perto da base

  // --- 1. rejeicao: a vela tentou e voltou ---------------------------------
  // este e o sinal mais forte. So pesa mais quando acontece na ponta do periodo.
  const rejSupAgora = m.pavioSupPct, rejInfAgora = m.pavioInfPct;
  if (rejSupAgora > 0.40 && alta) {
    const forte = posAlta ? 1.5 : 1;
    add(-13 * forte, "rejeicao",
      `pavio superior de ${Math.round(rejSupAgora * 100)}% vendeu a alta${posAlta ? " perto do topo do periodo" : ""}`);
  }
  if (rejInfAgora > 0.40 && !alta) {
    const forte = posBaixa ? 1.5 : 1;
    add(-13 * forte, "rejeicao",
      `pavio inferior de ${Math.round(rejInfAgora * 100)}% comprou a queda${posBaixa ? " perto da base do periodo" : ""}`);
  }
  // rejeicao repetida na janela, so pesa junto com a posicao
  if (alta && posAlta && m.rejeicaoSupMed > 0.32) {
    add(-10, "rejeicao", `vira da alta em ${m.n} barras (pavio medio ${Math.round(m.rejeicaoSupMed * 100)}%)`);
  }
  if (!alta && posBaixa && m.rejeicaoInfMed > 0.32) {
    add(-10, "rejeicao", `vira da baixa em ${m.n} barras (pavio medio ${Math.round(m.rejeicaoInfMed * 100)}%)`);
  }
  // pavio contrario SEGURA o preco: evidencia a favor
  if (alta && rejInfAgora > 0.40) add(+9, "rejeicao", `pavio inferior de ${Math.round(rejInfAgora * 100)}% segurou a queda`);
  if (!alta && rejSupAgora > 0.40) add(+9, "rejeicao", `pavio superior de ${Math.round(rejSupAgora * 100)}% segurou a alta`);

  // --- 2. volume ----------------------------------------------------------
  // volume fraco so e contra quando o preco andou (divergencia)
  if (m.volRel !== null && m.volRel < 0.60) {
    add(-9, "volume", `volume ${Math.round((1 - m.volRel) * 100)}% abaixo da media (${m.volRel.toFixed(2)}x)`);
  } else if (m.volRel !== null && m.volRel > 1.55) {
    add(+10, "volume", `volume ${Math.round((m.volRel - 1) * 100)}% acima da media (${m.volRel.toFixed(2)}x)`);
  }
  if (m.volDiverg === "preco sobe sem volume") add(-9, "volume", "preco sobe sem volume - divergencia");
  if (m.volDiverg === "preco cai sem volume") add(+6, "volume", "preco cai sem volume - sem vendedor");
  if (m.volDiverg === "preco e volume juntos") add(+8, "volume", "preco e volume andam juntos");

  // --- 3. forca do corpo --------------------------------------------------
  // corpo grande E na direcao E com volume = tendencia de verdade
  const corpoForte = m.corpoPct > 0.55;
  const volConfirma = m.volRel !== null && m.volRel > 1.15;
  if (corpoForte && volConfirma) {
    add(alta ? +12 : -12, "forca", `corpo forte (${Math.round(m.corpoPct * 100)}%) com volume confirmando`);
  } else if (corpoForte) {
    add(alta ? +5 : -5, "forca", `corpo forte (${Math.round(m.corpoPct * 100)}%) sem volume confirmando`);
  } else if (m.corpoPct < 0.16) {
    add(-6, "forca", `candle sem corpo (${Math.round(m.corpoPct * 100)}%) - indecisao`);
  }

  // --- 4. quem fechou ------------------------------------------------------
  if (m.fechamentoBaixo && alta) add(-11, "fechamento", "venceu a compra e devolveu tudo - fechou na base");
  if (m.fechamentoAlto && !alta) add(-11, "fechamento", "venceu a venda e devolveu tudo - fechou no topo");

  // --- 5. espaco: so como confirmacao, nunca sozinho -----------------------
  // sem espaco para o preco andar E sem forca para andar = nao ha trade.
  // em tendencia com corpo e volume, espaco curto e o jogo, nao um problema.
  const semEspacoCima = m.folgaCima !== null && m.folgaCima < 0.0025;
  const semEspacoBaixo = m.folgaBaixo !== null && m.folgaBaixo < 0.0025;
  if ((semEspacoCima || semEspacoBaixo) && !(corpoForte && volConfirma)) {
    const texto = semEspacoCima && semEspacoBaixo
      ? "preco preso entre maximo e minimo do periodo"
      : (semEspacoCima ? "sem espaco para subir antes da maxima" : "sem espaco para cair antes da minima");
    add(-8, "espaco", texto);
  }
  if (posAlta && corpoForte && volConfirma) {
    add(+6, "espaco", "no topo do periodo mas com corpo e volume - tendencia intacta");
  }

  return out;
}

/* atalho: calcula e devolve as evidencias de uma vez */
export function chartRead(request, opts = {}) {
  const m = candleMorphology(request, opts.n ?? 12);
  return { morph: m, evidences: candleEvidence(m, opts.peso ?? 1) };
}