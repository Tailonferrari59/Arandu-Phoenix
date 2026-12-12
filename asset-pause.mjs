import fs from 'node:fs';
export const pauseSymbols = ['BTCUSDm', 'ETHUSDm', 'XAUUSDm'];
const file = new URL('./asset-pause.json', import.meta.url);
export function pausedAssets() {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}
export function setAssetPaused(symbol, paused) {
  if (!pauseSymbols.includes(symbol) || typeof paused !== 'boolean') throw new Error('Ativo ou estado invalido');
  const state = { ...pausedAssets(), [symbol]: paused };
  const temp = new URL('./asset-pause.json.tmp', import.meta.url);
  fs.writeFileSync(temp, JSON.stringify(state));
  fs.renameSync(temp, file);
  return state;
}
export function assetPauseDecision(symbol, positionOpen, decision) {
  if (positionOpen || !pauseSymbols.includes(symbol) || pausedAssets()[symbol] !== true) return decision;
  return { ...decision, action: 'WAIT', entryBlockCode: 'ASSET_PAUSED',
    reason: 'PAUSA MANUAL: novas entradas pausadas para ' + symbol };
}
