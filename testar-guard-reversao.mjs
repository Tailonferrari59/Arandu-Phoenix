import fs from 'node:fs';
import assert from 'node:assert/strict';

const src = fs.readFileSync(new URL('./ai-trader-bridge.mjs', import.meta.url), 'utf8');
const start = src.indexOf('const cleanOppositeContext =');
const adviceStart = src.indexOf('const advice =', start);
const end = src.indexOf(': "HOLD";', adviceStart);
assert.ok(start >= 0 && adviceStart > start && end > adviceStart, 'bloco de conselho nao encontrado');
const block = src.slice(start, end + ': "HOLD";'.length);

const factory = new Function(
  'againstCount', 'withCount', 'primaryOppositeStructure', 'strongMarketFlowOpposite',
  'coreWithPosition', 'marketFlowWith', 'marketFlowStrength', 'positionProfit',
  'positionPoints', 'oppositeMonitorScore', 'openLossCapHit', 'scalpProfitReady',
  'losingPosition', 'againstPosition', 'supervisorSymbol', 'request', 'trendFlowOpposite',
  'marketFlowOpposite', 'channelOpposite',
  block + '\nreturn { advice, suppressWeakReversal, possibleReversalAdvice, cautionAdvice, reversalSetupPresent, cleanOppositeAllowed };'
);

function run(overrides = {}) {
  const base = {
    againstCount: 3,
    withCount: 3,
    primaryOppositeStructure: true,
    strongMarketFlowOpposite: false,
    coreWithPosition: true,
    marketFlowWith: true,
    marketFlowStrength: 84,
    positionProfit: -0.67,
    positionPoints: -669,
    oppositeMonitorScore: 59.46,
    openLossCapHit: false,
    scalpProfitReady: false,
    losingPosition: true,
    againstPosition: { strongest: 59.46, matching: [{ name: 'TimesFM' }] },
    supervisorSymbol: 'XAUUSDm',
    request: { symbol: 'XAUUSDm' },
    trendFlowOpposite: false,
    marketFlowOpposite: false,
    channelOpposite: false,
  };
  return factory(...Object.values({ ...base, ...overrides }));
}

// Caso real 16:05 XAU: core+fluxo BUY 84, 3 sinais a favor, estrutura curta
// contra 63%. Antes o bridge mandava REVERSAO_POSSIVEL e o EA apertava o SL
// para entrada+$1; agora deve segurar (HOLD).
let r = run();
assert.equal(r.suppressWeakReversal, true);
assert.equal(r.advice, 'HOLD');
assert.equal(r.possibleReversalAdvice, false);
assert.equal(r.cautionAdvice, false);

// Controle: sem fluxo forte a favor, a reversao possivel continua valendo.
r = run({ marketFlowWith: false, marketFlowStrength: 40 });
assert.equal(r.suppressWeakReversal, false);
assert.equal(r.advice, 'REVERSAO_POSSIVEL');

// Controle: fluxo oposto forte tambem continua valendo.
r = run({ strongMarketFlowOpposite: true });
assert.equal(r.suppressWeakReversal, false);
assert.equal(r.advice, 'REVERSAO_POSSIVEL');

// Controle: outro ativo nao herda a supressao especifica de XAU.
r = run({ supervisorSymbol: 'BTCUSDm', request: { symbol: 'BTCUSDm' } });
assert.equal(r.suppressWeakReversal, false);
assert.equal(r.advice, 'REVERSAO_POSSIVEL');

// Controle: perda confirmada continua fechando (nao pode ser engolida pelo guard).
r = run({
  withCount: 0,
  coreWithPosition: false,
  marketFlowWith: false,
  positionProfit: -5,
  positionPoints: -500,
  oppositeMonitorScore: 60,
});
assert.equal(r.reversalSetupPresent, true);
assert.equal(r.advice, 'SAIR_PERDA_CONFIRMADA');

console.log('OK: guard de reversao XAU (HOLD com core+fluxo fortes; mantem saida de perda confirmada e outros ativos).');
