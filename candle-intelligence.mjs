/*
 * candle-intelligence.mjs - leitura de vela + forca de mercado (2026-11-04)
 *
 * Objetivo: transformar o OHLCV que o EA ja envia em duas coisas que faltavam:
 *
 *   1. PADROES DE VELA nomeados (engolfo, martelo, estrela, doji, inside,
 *      marubozu, tres soldados/corvos, tweezer, harami, manha/noite).
 *   2. UM IDENTIFICADOR DE FORCA DO MERCADO baseado nas velas, com score
 *      assinado (-100..+100), regime (FORTE_ALTA..FORTE_BAIXA) e fase
 *      (IMPULSO, PULLBACK, EXAUSTAO, TARDIO).
 *
 * Principios (aprendidos com o teste de BTC de 15/10):
 *   - preco no topo/fundo do periodo NAO e venda/compra sozinho. Em tendencia
 *     forte isso e continuacao, nao reversao.
 *   - a mesma vela pode ser continuacao ou exaustao dependendo do contexto:
 *     pavio inferior no fim de queda = comprador absorvendo (nao vender mais);
 *     pavio superior no fim de alta = vendedor absorvendo (nao comprar mais).
 *   - extensao sozinha nao condena. O que condena e extensao + rejeicao +
 *     volume de climax + RSI extremo + perda de eficiencia.
 *   - o modulo NAO bloqueia nada. Ele devolve evidencias com peso; a ponte
 *     decide. Sem bloqueio duro, sem veto, sem nova catraca.
 *
 * Tudo aritmetica pura sobre o request. Nao chama modelo, nao adiciona latencia.
 */

import { median } from "./volume-baseline.mjs";

const f = (v, fallback = null) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const tanh = (v) => Math.tanh(v);
const sign = (v) => (v > 0 ? 1 : v < 0 ? -1 : 0);

function series(req, key, n) {
  const raw = req?.[key];
  if (!Array.isArray(raw) || raw.length < n) return null;
  const out = raw.slice(-n).map((v) => f(v));
  return out.every((v) => v !== null) ? out : null;
}

function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) return [];
  const k = 2 / (period + 1);
  const out = [];
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function trueAtr(o, h, l, c, period = 14) {
  if (!c || c.length < period + 1) return null;
  let sum = 0;
  for (let i = c.length - period; i < c.length; i++) {
    sum += Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  }
  return sum / period;
}

function candleStats(o, h, l, c, i) {
  const body = c[i] - o[i];
  const range = Math.max(h[i] - l[i], 1e-9);
  const absBody = Math.abs(body);
  const upper = h[i] - Math.max(c[i], o[i]);
  const lower = Math.min(c[i], o[i]) - l[i];
  return {
    i,
    body,
    absBody,
    range,
    upper,
    lower,
    bodyPct: absBody / range,
    upperPct: upper / range,
    lowerPct: lower / range,
    closePos: (c[i] - l[i]) / range,
    bull: body > 0,
    bear: body < 0,
  };
}

/* ------------------------------------------------------------------ padroes */

/**
 * Detecta padroes nas ultimas barras. Devolve apenas os que passam de 0.35
 * de forca. O vies e +1 (alta), -1 (baixa) ou 0 (indecisao).
 */
export function detectCandlePatterns(req, opts = {}) {
  const bars = opts.bars ?? 10;
  const o = series(req, "opens_60", bars + 1);
  const h = series(req, "highs_60", bars + 1);
  const l = series(req, "lows_60", bars + 1);
  const c = series(req, "closes_60", bars + 1);
  const v = series(req, "tick_volumes_60", bars + 1);
  if (!o || !h || !l || !c) return { ok: false, patterns: [] };

  const atr = f(req.atr, trueAtr(o, h, l, c, 14)) || 1e-9;
  const n = c.length;
  const last = n - 1;
  const stats = (i) => candleStats(o, h, l, c, i);
  const s0 = stats(last);
  const s1 = stats(last - 1);
  const s2 = stats(last - 2);
  const volSample = v ? v.slice(-20) : [];
  const volBase = volSample.length ? median(volSample) : null;
  const volRel = v && volBase > 0 ? v[last] / volBase : null;
  const volConfirm = volRel !== null && volRel >= 1.15;

  // contexto de tendencia para dar peso ao padrao
  const net12 = (c[last] - c[Math.max(0, last - 12)]) / atr;
  const net30 = (c[last] - c[Math.max(0, last - 30)]) / atr;
  const trendDir = sign(0.6 * net30 + 0.4 * net12);
  const pos30 = (() => {
    const hi = Math.max(...h.slice(-30));
    const lo = Math.min(...l.slice(-30));
    return hi > lo ? (c[last] - lo) / (hi - lo) : 0.5;
  })();
  const atLow = pos30 <= 0.25;
  const atHigh = pos30 >= 0.75;

  const out = [];
  const push = (name, label, bias, strength, barsAgo, context = "") => {
    const s = clamp(strength, 0, 1);
    if (s < 0.35) return;
    out.push({ name, label, bias, strength: round(s, 2), barsAgo, context });
  };

  // 1. engolfo de alta/baixa
  if (s0.absBody >= atr * 0.35 && s1.absBody >= atr * 0.15) {
    if (s0.bull && s1.bear && c[last] >= o[last - 1] && o[last] <= c[last - 1]) {
      const ctx = atLow || trendDir < 0 ? "reversao apos queda" : "continuacao";
      push("engolfo_alta", "Engolfo de alta", 1, 0.55 + 0.25 * s0.bodyPct + (volConfirm ? 0.15 : 0), 0, ctx);
    }
    if (s0.bear && s1.bull && c[last] <= o[last - 1] && o[last] >= c[last - 1]) {
      const ctx = atHigh || trendDir > 0 ? "reversao apos alta" : "continuacao";
      push("engolfo_baixa", "Engolfo de baixa", -1, 0.55 + 0.25 * s0.bodyPct + (volConfirm ? 0.15 : 0), 0, ctx);
    }
  }

  // 2. martelo / estrela cadente (pavio longo + corpo pequeno)
  const hammerShape = s0.lowerPct >= 0.45 && s0.bodyPct <= 0.5 && s0.upperPct <= 0.2 && s0.closePos >= 0.5;
  const starShape = s0.upperPct >= 0.45 && s0.bodyPct <= 0.5 && s0.lowerPct <= 0.2 && s0.closePos <= 0.5;
  if (hammerShape) {
    const ctx = trendDir < 0 || atLow ? "reversao apos queda" : "suporte em tendencia";
    push("martelo", "Martelo", 1, 0.55 + 0.2 * s0.lowerPct + (volConfirm ? 0.15 : 0), 0, ctx);
  }
  if (starShape) {
    const ctx = trendDir > 0 || atHigh ? "reversao apos alta" : "rejeicao em tendencia";
    push("estrela_cadente", "Estrela cadente", -1, 0.55 + 0.2 * s0.upperPct + (volConfirm ? 0.15 : 0), 0, ctx);
  }

  // 2b. climax: volume alto + pavio contra a tendencia = absorcao
  if (volRel !== null && volRel >= 1.8 && s0.upperPct >= 0.35 && trendDir > 0) {
    push("climax_alta", "Climax de alta", -1, 0.55 + 0.2 * Math.min(1, volRel / 4), 0, "absorcao no topo");
  }
  if (volRel !== null && volRel >= 1.8 && s0.lowerPct >= 0.35 && trendDir < 0) {
    push("climax_baixa", "Climax de baixa", 1, 0.55 + 0.2 * Math.min(1, volRel / 4), 0, "absorcao no fundo");
  }

  // 3. doji e inside bar (indecisao / pausa)
  if (s0.bodyPct <= 0.12) {
    push("doji", "Doji", 0, 0.5 + (volRel !== null && volRel > 1.5 ? 0.15 : 0), 0, "indecisao");
  }
  if (h[last] <= h[last - 1] && l[last] >= l[last - 1]) {
    push("inside_bar", "Inside bar", 0, 0.45 + (s0.bodyPct <= 0.25 ? 0.15 : 0), 0, "pausa");
  }

  // 4. marubozu
  if (s0.bodyPct >= 0.8 && s0.upperPct <= 0.12 && s0.lowerPct <= 0.12) {
    if (s0.bull) push("marubozu_alta", "Marubozu de alta", 1, 0.7 + (volConfirm ? 0.15 : 0), 0, "forca");
    else push("marubozu_baixa", "Marubozu de baixa", -1, 0.7 + (volConfirm ? 0.15 : 0), 0, "forca");
  }

  // 5. estrela da manha / da noite (3 barras)
  const firstBear = s2.bear && s2.absBody >= atr * 0.35;
  const firstBull = s2.bull && s2.absBody >= atr * 0.35;
  const middleSmall = s1.bodyPct <= 0.35;
  const thirdBull = s0.bull && s0.absBody >= atr * 0.35 && c[last] >= (o[last - 2] + c[last - 2]) / 2;
  const thirdBear = s0.bear && s0.absBody >= atr * 0.35 && c[last] <= (o[last - 2] + c[last - 2]) / 2;
  if (firstBear && middleSmall && thirdBull) {
    push("estrela_manha", "Estrela da manha", 1, 0.65 + (volConfirm ? 0.15 : 0), 0, "reversao de fundo");
  }
  if (firstBull && middleSmall && thirdBear) {
    push("estrela_noite", "Estrela da noite", -1, 0.65 + (volConfirm ? 0.15 : 0), 0, "reversao de topo");
  }

  // 6. tres soldados / tres corvos
  const last3 = [last - 2, last - 1, last].map(stats);
  const soldiers = last3.every((s) => s.bull && s.bodyPct >= 0.45 && s.upperPct <= 0.3) &&
    last3[0].bodyPct >= 0.4 && last3[1].bodyPct >= 0.4 && last3[2].bodyPct >= 0.4 &&
    c[last] > c[last - 1] && c[last - 1] > c[last - 2];
  const crows = last3.every((s) => s.bear && s.bodyPct >= 0.45 && s.lowerPct <= 0.3) &&
    c[last] < c[last - 1] && c[last - 1] < c[last - 2];
  if (soldiers) push("tres_soldados", "Tres soldados brancos", 1, 0.75 + (volConfirm ? 0.1 : 0), 0, "continuacao de alta");
  if (crows) push("tres_corvos", "Tres corvos negros", -1, 0.75 + (volConfirm ? 0.1 : 0), 0, "continuacao de baixa");

  // 7. tweezer bottom/top
  const lowTol = atr * 0.06;
  if (Math.abs(l[last] - l[last - 1]) <= lowTol && s1.bear && s0.bull) {
    push("tweezer_bottom", "Tweezer de fundo", 1, 0.5 + (volConfirm ? 0.15 : 0), 0, "reversao de fundo");
  }
  if (Math.abs(h[last] - h[last - 1]) <= lowTol && s1.bull && s0.bear) {
    push("tweezer_top", "Tweezer de topo", -1, 0.5 + (volConfirm ? 0.15 : 0), 0, "reversao de topo");
  }

  // 8. harami (engolfo interno) - complemento
  if (s0.absBody >= atr * 0.2 && s1.absBody >= atr * 0.4 && s0.bull !== s1.bull) {
    const inside = Math.max(o[last], c[last]) <= Math.max(o[last - 1], c[last - 1]) &&
      Math.min(o[last], c[last]) >= Math.min(o[last - 1], c[last - 1]);
    if (inside) {
      push("harami", "Harami", s0.bull ? 1 : -1, 0.45 + (volConfirm ? 0.1 : 0), 0, "pausa/virada");
    }
  }

  // remove duplicatas exatas e ordena por forca
  const seen = new Set();
  const unique = out.filter((p) => {
    const key = `${p.name}|${p.bias}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => b.strength - a.strength);

  return {
    ok: true,
    patterns: unique,
    volRel: volRel === null ? null : round(volRel, 2),
    trendDir,
    pos30: round(pos30, 2),
    atr: round(atr, 4),
  };
}

/* ------------------------------------------------------- forca / contexto */

function horizonScore(net, eff, slope) {
  const raw = 55 * tanh(net / 3) + 25 * (eff - 0.5) + 20 * tanh(slope / 1.5);
  return round(clamp(raw, -100, 100), 1);
}

export function candleMarketStrength(req, opts = {}) {
  const n = opts.bars ?? 60;
  const o = series(req, "opens_60", Math.max(31, n));
  const h = series(req, "highs_60", Math.max(31, n));
  const l = series(req, "lows_60", Math.max(31, n));
  const c = series(req, "closes_60", Math.max(31, n));
  if (!o || !h || !l || !c) return { ok: false };

  const atr = f(req.atr, trueAtr(o, h, l, c, 14)) || 1e-9;
  const last = c.length - 1;
  const net = (bars) => (c[last] - c[last - bars]) / atr;
  const net8 = net(8), net14 = net(14), net30 = net(30), net60 = net(Math.min(60, last));
  let gross30 = 0;
  for (let i = last - 29; i <= last; i++) gross30 += Math.abs(c[i] - c[i - 1]);
  const eff30 = gross30 > 0 ? Math.abs(c[last] - c[last - 30]) / gross30 : 0;

  const ema20 = ema(c, 20);
  const ema30 = ema(c, 30);
  const slope20 = ema20.length >= 6 ? (ema20[ema20.length - 1] - ema20[ema20.length - 6]) / atr : 0;
  const slope30 = ema30.length >= 6 ? (ema30[ema30.length - 1] - ema30[ema30.length - 6]) / atr : 0;

  // consistencia de maxima/minima (0..1)
  let hh = 0, hl = 0;
  for (let i = last - 9; i <= last; i++) {
    if (h[i] > h[i - 1]) hh++;
    if (l[i] > l[i - 1]) hl++;
  }
  const structureUp = (hh + hl) / 20;
  const structureDown = 1 - structureUp;
  const structure = Math.max(structureUp, structureDown);

  const rawStrength =
    0.40 * Math.abs(tanh(net30 / 3)) +
    0.25 * eff30 +
    0.20 * Math.abs(tanh((slope20 + slope30 * 0.5) / 1.5)) +
    0.15 * structure;
  const trendStrength = round(clamp(rawStrength * 100, 0, 100), 0);

  const pos30 = (() => {
    const hi = Math.max(...h.slice(-30));
    const lo = Math.min(...l.slice(-30));
    return hi > lo ? (c[last] - lo) / (hi - lo) : 0.5;
  })();
  const h180 = Array.isArray(req.highs_180) ? req.highs_180.map(f).filter((v) => v !== null) : [];
  const l180 = Array.isArray(req.lows_180) ? req.lows_180.map(f).filter((v) => v !== null) : [];
  const c180 = Array.isArray(req.closes_180) ? req.closes_180.map(f).filter((v) => v !== null) : [];
  const pos180 = h180.length && l180.length
    ? (() => {
      const hi = Math.max(...h180), lo = Math.min(...l180);
      return hi > lo ? (c[last] - lo) / (hi - lo) : 0.5;
    })()
    : null;

  const trendDir = sign(net30 + net14 * 0.5 + slope20 * 0.5);
  const trendScore = horizonScore(net30, eff30, slope20);
  const momentumScore = horizonScore(net8, Math.abs(net8) > 0 ? Math.min(1, Math.abs(net8) / Math.max(0.1, Math.abs(net30))) : 0, slope20 * 0.5);

  return {
    ok: true,
    atr: round(atr, 4),
    net8: round(net8, 2), net14: round(net14, 2), net30: round(net30, 2), net60: round(net60, 2),
    eff30: round(eff30, 2),
    slope20: round(slope20, 2), slope30: round(slope30, 2),
    trendStrength,
    trendDir,
    structure: round(structure, 2),
    pos30: round(pos30, 2), pos180: pos180 === null ? null : round(pos180, 2),
    trendScore, momentumScore,
    horizons: {
      curto: { score: horizonScore(net8, Math.min(1, Math.abs(net8) / 2), slope20), netAtr: round(net8, 2), label: net8 > 0.8 ? "ALTA" : net8 < -0.8 ? "BAIXA" : "LATERAL" },
      medio: { score: horizonScore(net14, eff30, slope20), netAtr: round(net14, 2), label: net14 > 1.5 ? "ALTA" : net14 < -1.5 ? "BAIXA" : "LATERAL" },
      longo: { score: horizonScore(net60, eff30, slope30), netAtr: round(net60, 2), label: net60 > 3 ? "ALTA" : net60 < -3 ? "BAIXA" : "LATERAL" },
    },
  };
}

/* --------------------------------------------------------- leitura completa */

/**
 * Leitura completa: padroes + forca + timing de entrada.
 * @param {object} req request do EA
 * @param {object} opts { bars, weight }
 */
export function candleIntelligence(req, opts = {}) {
  const strength = candleMarketStrength(req, { bars: 60 });
  if (!strength.ok) return { ok: false, reason: "sem OHLCV suficiente" };
  const pat = detectCandlePatterns(req, { bars: 10 });
  if (!pat.ok) return { ok: false, reason: "sem OHLCV para padroes" };

  const o = series(req, "opens_60", 60);
  const h = series(req, "highs_60", 60);
  const l = series(req, "lows_60", 60);
  const c = series(req, "closes_60", 60);
  const v = series(req, "tick_volumes_60", 60);
  if (!o || !h || !l || !c) return { ok: false, reason: "sem OHLCV" };
  const atr = strength.atr || f(req.atr, 1) || 1;
  const last = c.length - 1;
  const s0 = candleStats(o, h, l, c, last);
  const volRel = pat.volRel;
  const rsi = f(req.rsi, 50);

  // direcao da tendencia e extensao
  const trendDir = strength.trendDir;
  const extensionUp = Math.max(0, strength.net30);
  const extensionDown = Math.max(0, -strength.net30);
  const hi12 = Math.max(...h.slice(-12));
  const lo12 = Math.min(...l.slice(-12));
  const pullbackBuy = (hi12 - c[last]) / atr;
  const pullbackSell = (c[last] - lo12) / atr;

  // barras desde o ultimo impulso na direcao da tendencia
  let barsSinceImpulse = null;
  for (let i = 1; i <= 30; i++) {
    const idx = last - i + 1;
    const st = candleStats(o, h, l, c, idx);
    if (st.absBody / atr >= 0.5 && sign(st.body) === trendDir) { barsSinceImpulse = i - 1; break; }
  }

  // rejeicao contra a tendencia
  const rejectionAgainstTrend =
    (trendDir > 0 && s0.upperPct >= 0.35 && s0.closePos <= 0.65) ||
    (trendDir < 0 && s0.lowerPct >= 0.35 && s0.closePos >= 0.35) ||
    s0.bodyPct <= 0.14;
  const rejectionWithTrend =
    (trendDir > 0 && s0.lowerPct >= 0.35 && s0.closePos >= 0.55) ||
    (trendDir < 0 && s0.upperPct >= 0.35 && s0.closePos <= 0.45);
  const rsiExtreme = (trendDir > 0 && rsi >= 68) || (trendDir < 0 && rsi <= 32);
  const volumeClimax = volRel !== null && volRel >= 1.6;
  const bodyStrong = s0.bodyPct >= 0.62 && Math.abs(s0.body) / atr >= 0.45;
  const closeAtExtreme =
    (trendDir > 0 && s0.closePos >= 0.8) || (trendDir < 0 && s0.closePos <= 0.2);
  const strongContinuation = bodyStrong && closeAtExtreme && !rejectionAgainstTrend && (volRel === null || volRel >= 1.05);

  // timing: o quanto a entrada esta chegando depois do movimento
  // (calculado antes da exaustao porque a exaustao usa o lateScore)
  const extensionForTiming = trendDir >= 0 ? extensionUp : extensionDown;
  const pullbackForTiming = trendDir >= 0 ? pullbackBuy : pullbackSell;
  let lateScore = 0;
  if (extensionForTiming >= 1.5) lateScore += Math.min(45, (extensionForTiming - 1.5) * 15);
  if (extensionForTiming >= 3 && pullbackForTiming < 0.3) lateScore += 20;
  if (extensionForTiming >= 3 && pullbackForTiming < 0.15) lateScore += 10;
  if (extensionForTiming >= 3 && barsSinceImpulse !== null && barsSinceImpulse <= 1) lateScore += 12;
  if (extensionForTiming >= 3 && rsiExtreme) lateScore += 10;
  if (rejectionAgainstTrend && extensionForTiming >= 2) lateScore += 20;
  if (s0.bodyPct <= 0.14 && extensionForTiming >= 2) lateScore += 10;
  // extremo macro na direcao do movimento: entrou no topo/fundo do range maior
  if (extensionForTiming >= 2 && strength.pos180 >= 0.85 && trendDir > 0) lateScore += 10;
  if (extensionForTiming >= 2 && strength.pos180 <= 0.15 && trendDir < 0) lateScore += 10;
  // movimento sem eficiencia (deslizamento/lateral dentro da extensao)
  if (extensionForTiming >= 2 && strength.eff30 < 0.30) lateScore += 10;
  // RSI extremo junto com fechamento no extremo da vela
  if (rsiExtreme && closeAtExtreme && extensionForTiming >= 1.5) lateScore += 10;
  // continuacao forte isenta de penalidade de atraso, mas nao se houve extremo
  // macro + ineficiencia (breakout esticado no topo/fundo sem força real)
  const strongContinuationNoMacroExtreme = strongContinuation &&
    !(extensionForTiming >= 2 && ((trendDir > 0 && strength.pos180 >= 0.85) || (trendDir < 0 && strength.pos180 <= 0.15))) &&
    !(strength.eff30 < 0.30);
  if (strongContinuationNoMacroExtreme) lateScore -= 35;
  lateScore = round(clamp(lateScore, 0, 100), 0);
  const timingLabel =
    lateScore < 25 ? "CEDO" :
    lateScore < 45 ? "NO_PONTO" :
    lateScore < 65 ? "ESTICADO" :
    lateScore < 80 ? "TARDIO" : "MUITO_TARDIO";

  // exaustao: extensao + rejeicao + climax + RSI extremo + perda de eficiencia
  let exhaustion = 0;
  if (rejectionAgainstTrend) exhaustion += 30;
  if (rejectionAgainstTrend && volumeClimax) exhaustion += 20;
  if (rejectionAgainstTrend && rsiExtreme) exhaustion += 20;
  if (rejectionAgainstTrend && strength.eff30 < 0.4) exhaustion += 10;
  if (s0.bodyPct <= 0.14 && Math.abs(strength.net30) >= 3) exhaustion += 15;
  if (volumeClimax && rsiExtreme) exhaustion += 10;
  if (volumeClimax && (s0.upperPct >= 0.35 || s0.lowerPct >= 0.35)) exhaustion += 10;
  if (rsiExtreme && Math.abs(strength.net30) >= 3 && !strongContinuationNoMacroExtreme) exhaustion += 15;
  if (rejectionAgainstTrend && lateScore >= 65) exhaustion += 10;
  if (strongContinuationNoMacroExtreme) exhaustion = Math.max(0, exhaustion - 35);
  exhaustion = round(clamp(exhaustion, 0, 100), 0);

  // padroes: soma com desconto para nao contar 5 vezes o mesmo tema
  const patternBias = pat.patterns.reduce((acc, p) => acc + p.bias * p.strength, 0);
  const bullishPatterns = pat.patterns.filter((p) => p.bias > 0);
  const bearishPatterns = pat.patterns.filter((p) => p.bias < 0);
  // Para evidencia CONTRA a tendencia so valem padroes de reversao. Padroes de
  // continuacao (tres soldados/corvos, marubozu) contra tendencia forte sao
  // normalmente pullback, nao virada; conta-los como reversao puxaria a decisao
  // para o lado errado.
  const reversalNames = new Set([
    "engolfo_alta", "engolfo_baixa", "martelo", "estrela_cadente",
    "estrela_manha", "estrela_noite", "tweezer_bottom", "tweezer_top",
    "harami", "climax_alta", "climax_baixa",
  ]);
  const counterBull = bullishPatterns.find((p) => reversalNames.has(p.name) && p.strength >= 0.6) || null;
  const counterBear = bearishPatterns.find((p) => reversalNames.has(p.name) && p.strength >= 0.6) || null;

  // score final: tendencia + momento + padrao + contexto - exaustao
  let score =
    0.52 * strength.trendScore +
    0.18 * strength.momentumScore +
    0.22 * clamp(patternBias * 22, -24, 24) +
    0.08 * (trendDir >= 0 ? (strength.pos180 !== null ? (strength.pos180 - 0.5) * 40 : 0) : (0.5 - (strength.pos180 ?? 0.5)) * 40);

  if (exhaustion > 0) score -= trendDir * exhaustion * 0.30;
  // em tendencia forte, pavio a favor e continuacao; contra e exaustao (ja tratado)
  if (rejectionWithTrend && strength.trendStrength >= 45) score += trendDir * 6;
  // em range, extremos puxam de volta (sem penalizar tendencia forte)
  if (strength.trendStrength < 35 && strength.pos30 > 0.85) score -= 8;
  if (strength.trendStrength < 35 && strength.pos30 < 0.15) score += 8;

  // timing ruim NAO bloqueia: reduz a conviccao para a ponte poder ouvir
  // outros sinais. Continuacao forte sem extremo macro/ineficiencia fica de fora.
  let qualityDampen = 1;
  if (!strongContinuationNoMacroExtreme) {
    if (exhaustion >= 75) qualityDampen *= 0.40;
    else if (exhaustion >= 55) qualityDampen *= 0.62;
    else if (exhaustion >= 35) qualityDampen *= 0.82;
    if (lateScore >= 80) qualityDampen *= 0.50;
    else if (lateScore >= 65) qualityDampen *= 0.70;
    if (lateScore >= 80 && exhaustion >= 35) qualityDampen *= 0.70;
    else if (lateScore >= 65 && exhaustion >= 55) qualityDampen *= 0.85;
  }
  score = round(clamp(score * qualityDampen, -100, 100), 1);

  const direction = score >= 18 ? "BUY" : score <= -18 ? "SELL" : "NEUTRAL";
  const strengthAbs = Math.abs(score);
  const regime =
    strength.trendStrength >= 70 && score >= 35 ? "FORTE_ALTA" :
    strength.trendStrength >= 50 && score >= 18 ? "ALTA" :
    strength.trendStrength >= 70 && score <= -35 ? "FORTE_BAIXA" :
    strength.trendStrength >= 50 && score <= -18 ? "BAIXA" :
    strength.trendStrength < 35 ? "LATERAL" : "TRANSICAO";
  const phase =
    exhaustion >= 65 ? "EXAUSTAO" :
    lateScore >= 65 ? "TARDIO" :
    strength.trendStrength >= 60 && pullbackForTiming < 0.5 ? "IMPULSO" :
    strength.trendStrength >= 45 && pullbackForTiming >= 0.5 ? "PULLBACK" :
    (counterBull && trendDir < 0) || (counterBear && trendDir > 0) ? "REVERSAO" :
    "CONTINUACAO";

  // evidencias para a ponte: no maximo 2 familias, sem bloquear
  const weight = f(opts.weight, 1);
  const basePoints = clamp(Math.abs(score) * 0.18, 0, 15) * weight;
  const evidence = [];
  if (direction !== "NEUTRAL" && basePoints >= 1.2) {
    let points = basePoints;
    let suffix = "";
    if (lateScore >= 65 && !strongContinuationNoMacroExtreme) {
      points *= 0.55;
      suffix = ` | timing ${timingLabel} (${lateScore}/100): entrada chegando depois do movimento`;
    } else if (lateScore >= 45) {
      points *= 0.8;
      suffix = ` | timing ${timingLabel} (${lateScore}/100)`;
    }
    const patternText = pat.patterns.length
      ? ` | padroes: ${pat.patterns.slice(0, 3).map((p) => p.label).join(", ")}`
      : "";
    evidence.push({
      side: direction,
      family: "candle_intel",
      points: round(points, 1),
      text: `velas ${regime} forca=${strengthAbs.toFixed(0)} fase=${phase} trend=${strength.trendStrength}${patternText}${suffix}`,
    });
  }
  // padrao de REVERSAO contra a tendencia: evidencia separada, peso menor.
  // Padroes de continuacao contra a tendencia nao entram aqui (sao pullback).
  if (counterBull && trendDir < 0 && direction !== "BUY") {
    evidence.push({
      side: "BUY", family: "candle_pattern", points: round(clamp(counterBull.strength * 5, 1.5, 5) * weight, 1),
      text: `padrao de reversao de alta ${counterBull.label} contra tendencia de baixa`,
    });
  }
  if (counterBear && trendDir > 0 && direction !== "SELL") {
    evidence.push({
      side: "SELL", family: "candle_pattern", points: round(clamp(counterBear.strength * 5, 1.5, 5) * weight, 1),
      text: `padrao de reversao de baixa ${counterBear.label} contra tendencia de alta`,
    });
  }

  return {
    ok: true,
    symbol: String(req.symbol || ""),
    timeframe: f(req.timeframe, 5),
    score,
    direction,
    strength: round(strengthAbs, 1),
    regime,
    phase,
    timing: {
      label: timingLabel,
      lateScore,
      extensionAtr: round(extensionForTiming, 2),
      pullbackAtr: round(pullbackForTiming, 2),
      barsSinceImpulse,
      strongContinuation,
      exhaustion,
      reason:
        `${timingLabel}: extensao ${extensionForTiming.toFixed(1)} ATR, pullback ${pullbackForTiming.toFixed(2)} ATR, ` +
        `impulso ha ${barsSinceImpulse ?? "?"} velas, exaustao ${exhaustion}/100`,
    },
    trend: {
      direction: trendDir > 0 ? "BUY" : trendDir < 0 ? "SELL" : "NEUTRAL",
      strength: strength.trendStrength,
      net8: strength.net8, net14: strength.net14, net30: strength.net30, net60: strength.net60,
      eff30: strength.eff30, pos30: strength.pos30, pos180: strength.pos180,
    },
    candle: {
      bodyPct: round(s0.bodyPct, 2),
      upperPct: round(s0.upperPct, 2),
      lowerPct: round(s0.lowerPct, 2),
      closePos: round(s0.closePos, 2),
      volRel,
      rsi,
    },
    patterns: pat.patterns,
    horizons: strength.horizons,
    evidence,
    diagnostics: {
      build: "20261104_CANDLE_INTEL_V1",
      atr,
      net30: strength.net30,
      eff30: strength.eff30,
      exhaustion,
      lateScore,
      patternBias: round(patternBias, 2),
      bullishPatterns: bullishPatterns.map((p) => p.name),
      bearishPatterns: bearishPatterns.map((p) => p.name),
      strongContinuation,
      rejectionAgainstTrend,
      rejectionWithTrend,
      volumeClimax,
      rsiExtreme,
    },
  };
}
