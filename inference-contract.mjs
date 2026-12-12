const finiteNumber = value => typeof value === 'number' && Number.isFinite(value);
const positivePrice = value => finiteNumber(value) && value > 0;

export function strictSeries(value) {
  return Array.isArray(value) && value.every(finiteNumber) ? value.slice() : [];
}

export function marketSeriesProblem(request) {
  const closes = request.closes_60 ?? request.candles?.map(c => c.c);
  if (!Array.isArray(closes) || closes.length < 60 || closes.length > 180 || !closes.every(positivePrice))
    return 'INVALID_CANDLE_SERIES: closes';
  for (const [prefix, field] of [['opens', 'o'], ['highs', 'h'], ['lows', 'l']]) {
    const values = request[`${prefix}_60`] ?? request.candles?.map(c => c[field]);
    if (!Array.isArray(values) || values.length !== closes.length || !values.every(positivePrice))
      return `INVALID_CANDLE_SERIES: ${prefix}`;
  }
  const highs = request.highs_60 ?? request.candles.map(c => c.h);
  const lows = request.lows_60 ?? request.candles.map(c => c.l);
  const opens = request.opens_60 ?? request.candles.map(c => c.o);
  if (closes.some((c, i) => lows[i] > Math.min(c, opens[i]) || highs[i] < Math.max(c, opens[i])))
    return 'INVALID_CANDLE_SERIES: OHLC bounds';
  for (const key of ['tick_volumes_60', 'volumes_60']) {
    if (request[key] !== undefined && (!Array.isArray(request[key]) || request[key].length !== closes.length ||
        !request[key].every(v => finiteNumber(v) && v >= 0))) return `INVALID_CANDLE_SERIES: ${key}`;
  }
  const macro = request.closes_180;
  if (['closes_180', 'highs_180', 'lows_180'].some(key => request[key] !== undefined)) {
    if (!Array.isArray(macro) || macro.length < closes.length || macro.length > 180 || !macro.every(positivePrice))
      return 'INVALID_CANDLE_SERIES: macro closes';
    for (const [key, tail] of [['highs_180', highs], ['lows_180', lows], ['closes_180', closes]]) {
      const values = request[key];
      if (!Array.isArray(values) || values.length !== macro.length || !values.every(positivePrice) ||
          values.slice(-tail.length).some((v, i) => Math.abs(v - tail[i]) > Math.max(1e-8, Math.abs(v) * 1e-10)))
        return `INVALID_CANDLE_SERIES: ${key} alignment`;
    }
    if (macro.some((c, i) => request.lows_180[i] > c || request.highs_180[i] < c))
      return 'INVALID_CANDLE_SERIES: macro bounds';
  }
  if (request.minimum_score !== undefined && (!finiteNumber(request.minimum_score) ||
      request.minimum_score < 0 || request.minimum_score > 100)) return 'INVALID_MINIMUM_SCORE';
  return '';
}

export function checkedForecast(forecast, name, expectedLast) {
  const invalid = () => { throw new Error(`${name}_INVALID_FORECAST`); };
  if (forecast?.ok !== true || !['BUY', 'SELL', 'WAIT'].includes(forecast.action) ||
      !finiteNumber(forecast.confidence) || forecast.confidence < 0 || forecast.confidence > 100) invalid();
  const current = name === 'TIMESFM' ? forecast.current : forecast.last;
  if (!positivePrice(current) || !positivePrice(forecast.projected_3) || !finiteNumber(forecast.delta)) invalid();
  const tolerance = Math.max(1e-7, Math.abs(current) * Number.EPSILON * 16);
  if (Math.abs(forecast.projected_3 - current - forecast.delta) > tolerance) invalid();
  // TimesFM ingests float32; the identity check allows that representation error only.
  if (expectedLast !== undefined && (!positivePrice(expectedLast) ||
      Math.abs(current - expectedLast) > Math.max(1e-7, expectedLast * 2 ** -22))) invalid();
  if ((forecast.action === 'BUY' && forecast.delta <= 0) || (forecast.action === 'SELL' && forecast.delta >= 0)) invalid();
  if (forecast.path !== undefined && (!Array.isArray(forecast.path) || forecast.path.length !== 3 ||
      !forecast.path.every(positivePrice) || Math.abs(forecast.path.at(-1) - forecast.projected_3) > tolerance)) invalid();
  if (forecast.low_3 !== undefined || forecast.high_3 !== undefined) {
    if (!positivePrice(forecast.low_3) || !positivePrice(forecast.high_3) ||
        forecast.low_3 > forecast.projected_3 || forecast.high_3 < forecast.projected_3) invalid();
  }
  return { ...forecast };
}

export function configuredScoreFloor(request) {
  const value = request.minimum_score ?? 45;
  if (!finiteNumber(value) || value < 0 || value > 100) throw new Error('INVALID_MINIMUM_SCORE');
  return value;
}

export const criticOptions = Object.freeze({ temperature: 0, num_predict: 100, num_ctx: 4096 });
export const criticPromptByteLimit = 3200;
const side = value => ['BUY', 'SELL'].includes(value) ? value : 'WAIT';
const number = value => finiteNumber(value) ? Number(value.toPrecision(8)) : null;
const label = value => String(value || '').replace(/[^a-zA-Z0-9_ .%-]/g, '').slice(0, 36);
const flag = value => value === true || value === 'true';
const signal = value => [side(value?.direction), number(value?.confidenceBase ?? value?.confidence)];

function buildCriticData(request, context) {
  const forecast = value => {
    if (!value || value.action === "WAIT") {
      return { action: "WAIT", confidence: 0, current: null, projected3: null, delta: null, low3: null, high3: null, minimumMove: null, path: undefined };
    }
    return { action: side(value.action), confidence: number(value.confidence),
      current: number(value.last ?? value.current), projected3: number(value.projected_3), delta: number(value.delta),
      low3: number(value.low_3), high3: number(value.high_3), minimumMove: number(value.minimum_move),
      path: Array.isArray(value.path) ? value.path.slice(0, 3).map(number) : undefined };
  };
  const channel = context.channelMap;
  const structure = context.structureMap;
  return {
    symbol: label(request.symbol), timeframe: number(request.timeframe),
    quote: [number(request.bid), number(request.ask)], atr: number(request.atr),
    rsi: number(request.rsi), volumeRatio: number(request.volume_ratio),
    chronos: forecast(context.chronos), timesfm: forecast(context.timesfm),
    technical: [side(request.technical_action), number(request.technical_strength)],
    phoenixStrategy: side(request.phoenix_action),
    core: [side(request.core_direction), number(request.core_strength), label(request.core_structure)],
    breaks: [flag(request.core_broke_top), flag(request.core_broke_bottom)],
    coreLevels: [number(request.core_recent_high), number(request.core_recent_low)],
    corePath: [number(request.core_slope_atr), number(request.core_net_atr)],
    pullback: request.core_pullback_against_trend === true, reversal: request.core_reversal_candidate === true,
    flow: [side(request.market_flow_direction), number(request.market_flow_strength)],
    signals: Object.fromEntries(['breakoutTrap', 'breakoutContinuation', 'earlyTrendContinuation',
      'trendContext', 'trendDrift', 'macroTrend'].map(key => [key, signal(context[key])])),
    regime: label(context.trendContext?.regime),
    structure: { signal: signal(structure), label: label(structure?.label),
      impulse: side(structure?.impulseDirection), impulseAtr: number(structure?.impulseDistanceAtr) },
    channel: { signal: signal(channel), position: number(channel?.position),
      extreme: channel?.extremeRisk === true, pullback: channel?.pullbackZone === true,
      edge: signal(channel?.edgeSignal), type: label(channel?.edgeSignal?.type) },
    position: { open: request.position_open === true || Number(request.open_positions_symbol) > 0,
      side: side(request.position_direction), profit: number(request.position_profit) },
  };
}

export function buildStrategyCriticPrompt(request, context) {
  const data = buildCriticData(request, context);
  const prompt = [
    'Propose BUY, SELL or WAIT using only this market evidence. Memory is OFF.',
    'Chronos/TimesFM are numeric forecasts, not certainty. Unanimity is not required.',
    'Treat BUY and SELL symmetrically. Conflicting evidence without clear continuation/reversal means WAIT.',
    'Low RSI after FUNDO_ROMPIDO is not automatic BUY; high RSI after TOPO_ROMPIDO is not automatic SELL.',
    'Strong confirmed breaks may continue despite extreme RSI. Small opposite candles in persistent flow are pullbacks, not automatic reversals.',
    'Signals are [direction,confidence]. Do not invent missing data. Return only JSON:',
    '{"action":"BUY|SELL|WAIT","confidence":0-100,"reason":"short evidence-based reason"}',
    JSON.stringify(data),
  ].join('\n');
  // UTF-8 bytes conservatively bound byte-BPE tokens, reserving template/output room.
  if (Buffer.byteLength(prompt, 'utf8') > criticPromptByteLimit) throw new Error('LLAMA_CONTEXT_TOO_LARGE');
  return prompt;
}

/**
 * Prompt de veto: a IA nao escolhe lado, apenas aprova ou bloqueia a acao
 * que o motor de regras ja decidiu. Evita o voto positivo da IA no placar
 * (que os logs mostraram nao ter edge) e mantem a IA como oficial de risco.
 */
export function buildStrategyVetoPrompt(request, context, proposal = {}) {
  const data = {
    ...buildCriticData(request, context),
    rule: {
      action: side(proposal.action),
      buyScore: number(proposal.buyScore),
      sellScore: number(proposal.sellScore),
      margin: number(proposal.margin),
      regime: label(proposal.regime),
      blockCode: label(proposal.blockCode),
    },
  };
  const prompt = [
    `You are the risk officer for an automated trading system. The rule engine proposes ${side(proposal.action)} on ${label(request.symbol)} (timeframe ${number(request.timeframe)}).`,
    'Your job is to TAKE or VETO that proposal. TAKE when the evidence is aligned or neutral.',
    'Apply exactly the same standards to BUY and SELL. Do not prefer either side.',
    'VETO only when there is clear evidence against the proposed side or the entry is unsafe: severe conflict, exhaustion at an extreme, late/chase entry, weak confirmation, or a fresh opposite break.',
    'Do not propose the opposite side. Do not invent missing data. Signals are [direction,confidence].',
    'Return only JSON: {"decision":"TAKE|VETO","confidence":0-100,"reason":"short evidence-based reason"}',
    JSON.stringify(data),
  ].join('\n');
  if (Buffer.byteLength(prompt, 'utf8') > criticPromptByteLimit) throw new Error('LLAMA_CONTEXT_TOO_LARGE');
  return prompt;
}
