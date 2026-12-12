export const entryChaseBuild = '20260925_ENTRY_CHASE';

// Closed candles confirm the setup; ask/bid determine the price still available to enter.
export function breakoutEntryPriceAssessment(request, side, breakout, profile) {
  const enabled = profile.id !== 'DEFAULT' && breakout?.direction === side &&
    ['BUY', 'SELL'].includes(side);
  if (!enabled) return { enabled: false, blocked: false };
  const reference = Number(breakout.referencePrice);
  const atr = Number(breakout.atr);
  const maximumDistanceAtr = Number(profile.entry.independentBreakoutMaximumDistanceAtr);
  const bid = Number(request.bid);
  const ask = Number(request.ask);
  const price = side === 'BUY' ? ask : bid;
  const valid = [reference, atr, maximumDistanceAtr, bid, ask].every(v => Number.isFinite(v) && v > 0) && ask >= bid;
  const distanceAtr = valid ? (price - reference) * (side === 'BUY' ? 1 : -1) / atr : null;
  const blocked = !valid || distanceAtr < -1e-9 || distanceAtr > maximumDistanceAtr + 1e-9;
  const code = !valid ? 'BREAKOUT_QUOTE_INVALID' : distanceAtr < -1e-9
    ? 'BREAKOUT_REENTERED' : 'BREAKOUT_PRICE_CHASE';
  const reason = !valid ? 'Rompimento sem cotacao executavel valida'
    : distanceAtr < -1e-9 ? 'Preco voltou para dentro do nivel rompido'
    : `Rompimento ${side}: preco atual ${price.toFixed(5)}, distancia ${distanceAtr.toFixed(2)} ATR (max ${maximumDistanceAtr.toFixed(2)})`;
  return { enabled, side, reference, atr, maximumDistanceAtr, price, distanceAtr,
    confirmedDistanceAtr: breakout.distanceAtr, blocked, code: blocked ? code : '', reason };
}

export function entryBreakoutBlock(request, side) {
  if (request.position_open === true || String(request.position_open).toLowerCase() === 'true' ||
      Number(request.open_positions_symbol || 0) > 0 || !['BUY', 'SELL'].includes(side)) return null;
  const gate = request.entry_breakout_gate;
  if (!gate) return null;
  if (gate.build !== '20260927_BREAKOUT_GATE' || typeof gate.enabled !== 'boolean' ||
      typeof gate.buy_blocked !== 'boolean' || typeof gate.sell_blocked !== 'boolean')
    return {code:'ENTRY_BREAKOUT_GATE_INVALID', reason:'snapshot de rompimento MT5 invalido'};
  if (!gate.enabled || !gate[side === 'BUY' ? 'buy_blocked' : 'sell_blocked']) return null;
  return {code:'MT5_BREAKOUT_AGAINST', reason:side === 'BUY'
    ? 'Compra contra fundo rompido detectado pelo MT5'
    : 'Venda contra topo rompido detectado pelo MT5'};
}

// The EA owns the swing-distance rule. The bridge consumes its snapshot verdict.
export function entryChaseBlock(request, side) {
  if (request.position_open === true || String(request.position_open).toLowerCase() === 'true' ||
      Number(request.open_positions_symbol || 0) > 0 || !['BUY', 'SELL'].includes(side)) return null;
  // 2026-11-21: ignorar chase gate do EA em BTC/ETH/XAU. O filtro de swing
  // bloqueia sinais fortes (core=85, conf=70) por "movimento esticado".
  if (/^(XAU|BTC|ETH)/i.test(request.symbol)) return null;
  const gate = request.entry_chase_gate;
  if (!gate) return null; // Previous EAs retain their local validation.
  if (gate.build !== entryChaseBuild || typeof gate.enabled !== 'boolean' ||
      typeof gate.buy_blocked !== 'boolean' || typeof gate.sell_blocked !== 'boolean') {
    return { code: 'ENTRY_GATE_INVALID', reason: 'snapshot do filtro MT5 incompleto ou incompativel' };
  }
  if (!gate.enabled || !gate[side === 'BUY' ? 'buy_blocked' : 'sell_blocked']) return null;
  return { code: 'MT5_SWING_CHASE', reason: `${side} bloqueado pelo filtro de distancia do MT5; movimento esticado no snapshot` };
}
