import fs from 'node:fs';
import assert from 'node:assert/strict';

const src = fs.readFileSync(new URL('./ai-trader-bridge.mjs', import.meta.url), 'utf8');
const start = src.indexOf('const requireBreakoutConfirmation =');
const endMarker = 'const breakoutUnconfirmed =';
const end = src.indexOf(';', src.indexOf(endMarker));
assert.ok(start >= 0 && end > start, 'bloco do portao de rompimento nao encontrado');
const block = src.slice(start, end + 1);

const factory = new Function(
  'envNumber',
  'centralConfidence',
  'centralSide',
  'strongBreakoutContextFor',
  'topSide',
  'channelEdgeDirectionForTop',
  'channelEdgeTypeForTop',
  'channelEdgeConfidenceForTop',
  'channelMap',
  'breakoutContinuation',
  'breakoutTrap',
  'volumeRatioForCentral',
  'freshTransitionBreakForTop',
  'earlyTransitionEntry',
  'structureMap',
  block + '\nreturn { breakoutConfirmation, breakoutUnconfirmed };'
);

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const side = (value) => {
  const s = String(value || 'WAIT').toUpperCase();
  return s === 'BUY' || s === 'SELL' ? s : 'WAIT';
};
function run({ topSide = 'BUY', edgeDirection = 'WAIT', edgeType = '', edgeConfidence = 0,
  continuation = null, trap = null, volume = 1, transition = false, strong = false,
  requireGate = true, structureLabel = '', edgeAge = 0, upperOutside = 0.20,
  lowerOutside = 0.20 } = {}) {
  const envNumber = (name, fallback) => {
    if (name === 'AI_TRADER_REQUIRE_BREAKOUT_CONFIRMATION') return requireGate ? 1 : 0;
    return fallback;
  };
  return factory(
    envNumber,
    (value, fallback = 0) => clamp(Number.isFinite(Number(value)) ? Number(value) : fallback, 0, 100),
    side,
    () => strong,
    side(topSide),
    side(edgeDirection),
    String(edgeType || '').toUpperCase(),
    Number(edgeConfidence) || 0,
    {
      edgeSignal: { breakAgeBars: edgeAge },
      upperOutsideAtr: upperOutside,
      lowerOutsideAtr: lowerOutside,
    },
    continuation,
    trap,
    Number(volume) || 0,
    transition === true,
    { mode: transition ? 'BREAKOUT' : 'NONE' },
    { label: structureLabel }
  );
}

// 1. borda do canal rompida NA DIRECAO, rompimento NOVO e preco fora da borda confirma
let r = run({ edgeDirection: 'BUY', edgeType: 'BREAKOUT_CONTINUATION TOPO_ROMPIDO', edgeConfidence: 70 });
assert.equal(r.breakoutUnconfirmed, false);
assert.equal(r.breakoutConfirmation.byChannelEdge, true);
assert.equal(r.breakoutConfirmation.edgeFresh, true);

// 1b. regressao ETH 07/11 02:32: borda antiga (11 velas) e preco 1.40 ATR
// acima da linha NAO e rompimento novo; era fim de movimento com fluxo 86%.
r = run({
  edgeDirection: 'BUY',
  edgeType: 'BREAKOUT_CONTINUATION TOPO_ROMPIDO',
  edgeConfidence: 77.26,
  edgeAge: 11,
  upperOutside: 1.40,
});
assert.equal(r.breakoutUnconfirmed, true);
assert.equal(r.breakoutConfirmation.byChannelEdge, false);
assert.equal(r.breakoutConfirmation.edgeFresh, false);

// 1c. borda nova, mas preco ja voltou para dentro da linha NAO confirma
r = run({
  edgeDirection: 'BUY',
  edgeType: 'BREAKOUT_CONTINUATION TOPO_ROMPIDO',
  edgeConfidence: 70,
  edgeAge: 1,
  upperOutside: 0,
});
assert.equal(r.breakoutUnconfirmed, true);
assert.equal(r.breakoutConfirmation.byChannelEdge, false);

// 1d. borda sem idade (null) NAO confirma: rompimento antigo/nao detectado
r = run({
  edgeDirection: 'BUY',
  edgeType: 'BREAKOUT_CONTINUATION TOPO_ROMPIDO',
  edgeConfidence: 80,
  edgeAge: null,
  upperOutside: 0.50,
});
assert.equal(r.breakoutUnconfirmed, true);
assert.equal(r.breakoutConfirmation.byChannelEdge, false);

// 1e. borda de fundo rompida para SELL, nova e fora da linha, confirma
r = run({
  topSide: 'SELL',
  edgeDirection: 'SELL',
  edgeType: 'BREAKOUT_CONTINUATION FUNDO_ROMPIDO',
  edgeConfidence: 70,
  edgeAge: 0,
  lowerOutside: 0.18,
  upperOutside: 0,
});
assert.equal(r.breakoutUnconfirmed, false);
assert.equal(r.breakoutConfirmation.byChannelEdge, true);

// 2. rejeicao de borda NAO confirma (caso 23:55 XAU)
r = run({ edgeDirection: 'BUY', edgeType: 'REJEICAO', edgeConfidence: 80, structureLabel: 'ROMPIMENTO_MINOR_BUY' });
assert.equal(r.breakoutUnconfirmed, true);

// 3. tendencia inicial com estrutura MAJOR antiga, sem continuacao, NAO confirma (caso 05:55 BTC)
r = run({ topSide: 'BUY', structureLabel: 'ROMPIMENTO_MAJOR_BUY' });
assert.equal(r.breakoutUnconfirmed, true);

// 4. continuacao recente FORTE por distancia confirma
r = run({ continuation: { direction: 'BUY', confidenceBase: 65, distanceAtr: 0.9 } });
assert.equal(r.breakoutUnconfirmed, false);
assert.equal(r.breakoutConfirmation.byContinuation, true);
assert.equal(r.breakoutConfirmation.continuationStrong, true);

// 4b. continuacao recente fraca (0.55-0.85 ATR) sem volume NAO confirma
// (casos reais 16:55 e 19:03 XAU de 06/11, que fecharam no loss cap)
r = run({ continuation: { direction: 'BUY', confidenceBase: 60.08, distanceAtr: 0.757 }, volume: 0.69 });
assert.equal(r.breakoutUnconfirmed, true);
r = run({ continuation: { direction: 'BUY', confidenceBase: 60.32, distanceAtr: 0.777 }, volume: 0.79 });
assert.equal(r.breakoutUnconfirmed, true);

// 4c. continuacao recente FORTE por distancia confirma mesmo com volume baixo
// (caso real 16:05 XAU de 06/11, que era o unico acerto do dia)
r = run({ continuation: { direction: 'BUY', confidenceBase: 61.45, distanceAtr: 0.871 }, volume: 0.48 });
assert.equal(r.breakoutUnconfirmed, false);
assert.equal(r.breakoutConfirmation.byContinuation, true);
assert.equal(r.breakoutConfirmation.continuationStrong, true);

// 4d. continuacao recente FORTE por volume confirma mesmo com distancia curta
r = run({ continuation: { direction: 'BUY', confidenceBase: 62, distanceAtr: 0.6 }, volume: 1.4 });
assert.equal(r.breakoutUnconfirmed, false);
assert.equal(r.breakoutConfirmation.byContinuation, true);
assert.equal(r.breakoutConfirmation.continuationStrong, true);

// 5. continuacao fraca (57) NAO confirma (caso 09:13 XAU)
r = run({ continuation: { direction: 'BUY', confidenceBase: 57, distanceAtr: 0.6 } });
assert.equal(r.breakoutUnconfirmed, true);

// 6. transicao de rompimento qualificada confirma
r = run({ transition: true });
assert.equal(r.breakoutUnconfirmed, false);
assert.equal(r.breakoutConfirmation.byTransition, true);

// 7. rompimento de extremo exige distancia e volume
r = run({ trap: { direction: 'BUY', distanceAtr: 0.6 }, volume: 1.3 });
assert.equal(r.breakoutUnconfirmed, false);
assert.equal(r.breakoutConfirmation.byTrap, true);
r = run({ trap: { direction: 'BUY', distanceAtr: 0.4 }, volume: 1.3 });
assert.equal(r.breakoutUnconfirmed, true);
r = run({ trap: { direction: 'BUY', distanceAtr: 0.6 }, volume: 1.0 });
assert.equal(r.breakoutUnconfirmed, true);

// 8. token direcional errado NAO confirma
r = run({ edgeDirection: 'BUY', edgeType: 'BREAKOUT_CONTINUATION FUNDO_ROMPIDO', edgeConfidence: 90 });
assert.equal(r.breakoutUnconfirmed, true);

// 8b. contexto forte de rompimento reconhecido pelo motor continua liberando
r = run({ strong: true });
assert.equal(r.breakoutUnconfirmed, false);
assert.equal(r.breakoutConfirmation.byStrongContext, true);

// 9. desligavel e nao bloqueia WAIT
r = run({ requireGate: false });
assert.equal(r.breakoutUnconfirmed, false);
assert.equal(r.breakoutConfirmation.confirmed, true);
r = run({ topSide: 'WAIT' });
assert.equal(r.breakoutUnconfirmed, false);

console.log('OK: rompimento confirmado (borda nova/continuacao forte/extremo/transicao), rejeicao, borda velha (ETH 11v), continuacao fraca e estrutura antiga bloqueadas.');
