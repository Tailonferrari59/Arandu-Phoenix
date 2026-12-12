import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/secret|password|token|api.?key|authorization/i.test(key))
    .map(([key, val]) => [key, sanitize(val)]));
  return value;
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
export const fingerprint = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export function decisionRecord(request, decision, version) {
  const clean = sanitize(request);
  return {schema:1, recorded_at:new Date().toISOString(), kind:'published_decision',
    bridge_version:version, input_hash:fingerprint(clean), request:clean, decision:sanitize(decision)};
}

// Diagnostics must never delay or fail an order response. Bounded queue and daily size.
let pending = 0, chain = Promise.resolve();
export const recorderState = {written:0, dropped:0, error:null,
  compactWritten:0, compactDropped:0, compactError:null};
export function compactDecisionRecord(record) {
  const fields = ['id', 'request_epoch', 'request_sequence', 'symbol', 'account_login',
    'timeframe', 'bid', 'ask', 'atr', 'position_open', 'position_direction',
    'strategy_only_mode', 'ea_version', 'ea_revision', 'diagnostic_build',
    'entry_chase_gate', 'entry_breakout_gate'];
  const request = Object.fromEntries(fields.filter(k => record.request[k] !== undefined)
    .map(k => [k, record.request[k]]));
  const d = record.decision, source = d.entryDiagnostics;
  const diagnostics = source ? {build:source.build, scope:source.scope, side:source.side,
    score:source.score, minimumScore:source.minimumScore, margin:source.margin,
    minimumMargin:source.minimumMargin,
    // 2026-10-15: sem estes nao da para medir se a liberacao de tendencia
    // andando (CHANNEL_CHASE) esta abrindo entrada demais ou de menos.
    trendExtremeRelease:source.trendExtremeRelease,
    trendExtremeReleaseFloor:source.trendExtremeReleaseFloor,
    trendExtremeBlocked:source.trendExtremeBlocked,
    trendExtremeBlockWhy:source.trendExtremeBlockWhy,
    trendContextRegimeForTop:source.trendContextRegimeForTop,
    channelExtremePos:source.channelExtremePos,
    stretchPenalty:source.stretchPenalty,
    stretchExtensao:source.stretchExtensao,
    stretchMacroPos:source.stretchMacroPos,
    checks:(source.checks || []).map(c => ({code:c.code, blocked:c.blocked})),
    executionChecks:source.executionChecks} : null;
  return {schema:1, kind:'published_signal_summary', compact_build:'20260927_CALIBRATION_RECORD',
    recorded_at:record.recorded_at, bridge_version:record.bridge_version,
    source_input_hash:record.input_hash, input_hash:fingerprint(request),
    config_hash:record.config_hash, config_observed_at:record.config_observed_at, request,
    decision:{action:d.action, positionAdvice:d.positionAdvice, entryBlockCode:d.entryBlockCode,
      entryDiagnostics:diagnostics}};
}
export function recordDecision(root, request, decision, version) {
  if (pending >= 8) { recorderState.dropped++; return; }
  let record;
  try { record = decisionRecord(request,decision,version); }
  catch (e) { recorderState.error=e.message; return; }
  pending++;
  chain = chain.then(async () => {
    const symbol = String(request.symbol || 'unknown');
    if (!/^[A-Za-z0-9_.-]+$/.test(symbol)) throw new Error('Invalid audit symbol');
    record.config = {};
    for (const scope of ['GLOBAL',symbol]) {
      try {
        const text = await fs.readFile(path.join(root,`supervisor_hot_config_${scope}.txt`),'utf8');
        record.config[scope] = text.split(/\r?\n/).filter(line => !/secret|password|token|api.?key/i.test(line)).join('\n');
      } catch (e) { record.config[scope] = {unavailable:e.code}; }
    }
    record.config_hash=fingerprint(record.config);
    record.config_observed_at=new Date().toISOString();
    const dir=path.join(root,'diagnostics');
    await fs.mkdir(dir,{recursive:true});
    // Independent budget: a full snapshot reaching its cap must not stop the compact series.
    try {
      const compactFile=path.join(dir,`signals-${record.recorded_at.slice(0,10)}.jsonl`);
      const compactLine=JSON.stringify(compactDecisionRecord(record))+'\n';
      const compactSize=await fs.stat(compactFile).then(s=>s.size).catch(e=>{if(e.code==='ENOENT')return 0; throw e;});
      if(compactSize+Buffer.byteLength(compactLine)>Number(process.env.PHOENIX_COMPACT_LIMIT_MB||32)*1024*1024) throw new Error('Compact audit limit reached');
      await fs.appendFile(compactFile,compactLine);
      recorderState.compactWritten++;
      recorderState.compactError=null;
    } catch(e) { recorderState.compactDropped++; recorderState.compactError=e.message; }
    const file=path.join(dir,`decisions-${record.recorded_at.slice(0,10)}.jsonl`);
    const size=await fs.stat(file).then(s=>s.size).catch(e=>{if(e.code==='ENOENT')return 0; throw e;});
    const line=JSON.stringify(record)+'\n';
    // 2026-10-15: limite diario era 64 MiB e batia TODO dia. Medido: 3046 decisoes
    // por dia x 23 KB por registro = 68 MB, ou seja, o limite cortava o registro
    // deFolders antes do fim do dia e o registro do dia ficava incompleto.
    // Subido para 256 MiB, agora por variavel de ambiente.
    const auditLimitMb=Number(process.env.PHOENIX_AUDIT_LIMIT_MB||256);
    if (size+Buffer.byteLength(line)>auditLimitMb*1024*1024) throw new Error(`Daily audit limit ${auditLimitMb} MiB reached`);
    await fs.appendFile(file,line);
    recorderState.written++;
    recorderState.error=null;
  }).catch(e=>{recorderState.error=e.message; recorderState.dropped++; console.error('PHOENIX_AUDIT:',e.message);})
    .finally(()=>{pending--;});
}
export const flushDiagnostics = () => chain;

export function assessHealth(status, requests, now=Date.now()) {
  const services=status?.services;
  const reasons=[];
  if(services?.bridge!==true) reasons.push('Ponte sem confirmacao de atividade');
  const age=Number(services?.heartbeatAge);
  if(services?.heartbeatAge==null || !Number.isFinite(age) || age<0 || age>20) reasons.push('Heartbeat ausente ou atrasado');
  for(const name of ['chronos','timesfm','ollama'])
    if(services?.status?.[`${name}_ok`]!=='YES') reasons.push(`${name}: saude nao confirmada`);
  const channels=requests.map(r=>({symbol:r.symbol,account:r.account_login ?? r.account,
    age_seconds:Number.isFinite(Number(r.request_epoch)) ? (now/1000-Number(r.request_epoch)) : null,
    protection_build:r.protection_build ?? null,audit_build:r.audit_build ?? null}));
  // Old demo files are listed, but cannot invalidate a fresh real channel.
  const fresh=channels.filter(c=>c.age_seconds!==null && c.age_seconds>=-5 && c.age_seconds<=120);
  if(!fresh.length) reasons.push('Nenhum request MT5 recente (120s)');
  for(const symbol of new Set(channels.map(c=>c.symbol)))
    if(!fresh.some(c=>c.symbol===symbol)) reasons.push(`${symbol}: nenhum canal recente; pode estar fechado`);
  const last=Date.parse(services?.status?.last_decision);
  if(fresh.length && (!Number.isFinite(last) || now-last>120000 || last-now>5000)) reasons.push('Decisao da ponte ausente ou atrasada');
  return {state:reasons.length?'ATTENTION':'OK',reasons,channels,
    note:'Saude tecnica nao mede qualidade das entradas. Canais antigos podem ser terminais fechados.'};
}

export function compareRecords(a,b) {
  const fields=['action','confidence','positionAdvice','centralBuyScore','centralSellScore','reason'];
  const index = rows => {const m=new Map(); for(const r of rows) {
    if(r.kind!=='published_decision' || !r.input_hash || fingerprint(r.request)!==r.input_hash) continue;
    const list=m.get(r.input_hash)||[];list.push(r);m.set(r.input_hash,list);
  } return m;};
  const left=index(a),right=index(b),comparisons=[];
  let ambiguous=0;
  for(const [hash,rows] of left) {
    const other=right.get(hash); if(!other)continue;
    if(rows.length!==1 || other.length!==1){ambiguous++;continue;}
    const x=rows[0], y=other[0];
    comparisons.push({input_hash:hash,symbol:x.request.symbol,
      versions:[x.bridge_version,y.bridge_version],same_config:x.config_hash && y.config_hash ? x.config_hash===y.config_hash : null,
      changes:fields.filter(k=>JSON.stringify(x.decision[k])!==JSON.stringify(y.decision[k]))
        .map(k=>({field:k,before:x.decision[k],after:y.decision[k]}))});
  }
  return {matched:comparisons.length,ambiguous,comparisons,
    limitation:'Compara saidas registradas com o mesmo snapshot de entrada. Estado interno e respostas externas das IAs podem diferir. Nao reexecuta IAs, nao simula fills/stops, nao e backtest ou prova de lucro. Sem pares, nenhuma conclusao.'};
}
