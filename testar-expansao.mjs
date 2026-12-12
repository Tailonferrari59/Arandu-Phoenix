import fs from 'node:fs';
import assert from 'node:assert/strict';
const src = fs.readFileSync(new URL('./ai-trader-bridge.mjs', import.meta.url), 'utf8');
function extract(name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0);
  const end = src.indexOf('\n}\n', start);
  assert.ok(end > start);
  return src.slice(start, end + 2);
}
const names = ['centralSide', 'clamp', 'envNumber', 'requestVolumeRatio', 'expansionState', 'oppositeOf', 'buildTrendContext'];
const api = new Function(names.map(extract).join('\n') + '\nreturn {expansionState, buildTrendContext};')();
const state = (side, context) => api.expansionState(side, context, {volume_ratio: 1.2});
assert.equal(state('BUY', {}).level, 'NENHUM');
assert.equal(state('SELL', {}).level, 'NENHUM');
const channelMap = {edgeSignal: {direction: 'BUY', type: 'BREAKOUT_CONTINUATION TOPO_ROMPIDO', confidenceBase: 80, breakAgeBars: null}};
assert.equal(state('BUY', {channelMap}).level, 'ROMPIMENTO');
assert.equal(state('BUY', {channelMap}).age, null);
assert.equal(state('SELL', {channelMap}).level, 'NENHUM');
channelMap.edgeSignal.type = 'REJEICAO';
assert.equal(state('BUY', {channelMap}).level, 'PARCIAL');
// rejeicao conta so na extremidade correta: topo rejeitado libera VENDA
channelMap.edgeSignal = {direction:'SELL', type:'REJEICAO', edge:'TOPO', confidenceBase:75};
assert.equal(state('SELL', {channelMap}).level, 'REJEICAO');
// fundo rejeitado libera COMPRA
channelMap.edgeSignal = {direction:'BUY', type:'REJEICAO', edge:'FUNDO', confidenceBase:75};
assert.equal(state('BUY', {channelMap}).level, 'REJEICAO');
// o absurdo: topo rejeitado NAO pode virar compra, e fundo rejeitado NAO venda
assert.equal(state('BUY', {channelMap:{edgeSignal:{direction:'BUY',type:'REJEICAO',edge:'TOPO',confidenceBase:75}}}).level, 'NENHUM');
assert.equal(state('SELL', {channelMap:{edgeSignal:{direction:'SELL',type:'REJEICAO',edge:'FUNDO',confidenceBase:75}}}).level, 'NENHUM');
// rejeicao fraca demais (abaixo de 54) nao vale
assert.equal(state('SELL', {channelMap:{edgeSignal:{direction:'SELL',type:'REJEICAO',edge:'TOPO',confidenceBase:40}}}).level, 'NENHUM');
for (const side of ['BUY', 'SELL']) {
  const structureMap = {impulseDirection: side, impulseDistanceAtr: 1.6, impulseShortNetAtr: side === 'BUY' ? 1.1 : -1.1};
  assert.equal(state(side, {structureMap}).level, 'NENHUM');
  const breakoutTrap = {direction: side, distanceAtr: 0.5};
  assert.equal(state(side, {structureMap, breakoutTrap}).level, 'EXPLOSAO');
  structureMap.impulseShortNetAtr *= -1;
  assert.equal(state(side, {structureMap, breakoutTrap}).level, 'PARCIAL');
  assert.equal(state(side, {structureMap: {strongestBreakDirection: side, strongestBreakDistanceAtr: 0.2}}).level, 'ROMPIMENTO');
}
// piso de score: rejeicao libera o portao so com score forte
assert.ok(src.includes('"AI_TRADER_REJECTION_MIN_SCORE", 68'));
assert.ok(src.includes('entryExpansion.level === "REJEICAO" && topScore >= rejectionScoreFloor'));

// tendencia andando libera a ponta do canal; range lateral nunca libera
const release = src.slice(src.indexOf('const trendExtremeRelease ='), src.indexOf('const channelExtremeContinuationOk'));
for (const cond of ['AI_TRADER_TREND_EXTREME_RELEASE', 'sameDirectionChannelExtremeForTop',
                    'clearTrendContext', 'TENDENCIA_FORCE', 'topScore >= trendExtremeReleaseFloor']) {
  assert.ok(release.includes(cond), `liberacao sem a condicao ${cond}`);
}
assert.ok(release.includes('["TENDENCIA_FORCE", "ROMPIMENTO", "IMPULSO_INTERNO"]'));
assert.ok(!release.includes('LATERAL'), 'liberacao nao pode aceitar regime lateral');
assert.ok(src.includes('"AI_TRADER_TREND_EXTREME_MIN_SCORE", 80'));
// a trava original continua existindo: CHANNEL_CHASE so cai se channelExtremeContinuationOk
assert.ok(src.includes('sameDirectionChannelExtremeForTop &&\n      !channelExtremeContinuationOk'));
assert.ok(src.includes('if (expansionPending) return {'));
assert.ok(src.includes('const expansionPending = !positionOpen'));
console.log('OK: direcoes, rejeicao, impulso sem ruptura, explosao com ruptura, estrutura e idade nula.');
