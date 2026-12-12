import fs from 'node:fs/promises';
import path from 'node:path';
import { assessHealth, compareRecords } from './phoenix-observability.mjs';
const root=path.join(process.env.APPDATA,'MetaQuotes','Terminal','Common','Files','AI_Trader');
const readRows=async file => {
  const rows=[];let invalid=0;
  for(const line of (await fs.readFile(file,'utf8')).split(/\r?\n/).filter(Boolean)) {
    try {rows.push(JSON.parse(line));} catch {invalid++;}
  }
  return {rows,invalid};
};
if(process.argv[2]==='compare') {
  if(!process.argv[3] || !process.argv[4]) throw new Error('Uso: compare arquivo-A.jsonl arquivo-B.jsonl');
  const a=await readRows(process.argv[3]),b=await readRows(process.argv[4]);
  console.log(JSON.stringify({...compareRecords(a.rows,b.rows),invalid_rows:[a.invalid,b.invalid]},null,2));
} else {
  // 2026-10-15: o dashboard-server (porta 8787) foi arquivado e absorvido pelo
  // painel. assessHealth() espera services.bridge / heartbeatAge / services.status,
  // entao o status e remontado no MESMO formato a partir do heartbeat - assim o
  // diagnostico (Regra 3) nao depende de nenhum servidor HTTP no ar.
  let status=null;
  const kvOf=async f=>{const o={};try{for(const l of (await fs.readFile(path.join(root,f),'utf8')).split(/\r?\n/)){const i=l.indexOf('=');if(i>0)o[l.slice(0,i)]=l.slice(i+1);}}catch{}return o;};
  const hb=await kvOf('bridge-heartbeat.txt');
  if(hb.epoch){
    const age=Math.round(Date.now()/1000-Number(hb.epoch));
    status={services:{
      bridge:hb.bridge_ok==='YES'&&age<60,
      heartbeatAge:age,
      pid:Number(hb.pid)||0,
      status:{
        chronos_ok:hb.chronos_ok, timesfm_ok:hb.timesfm_ok, ollama_ok:hb.ollama_ok,
        last_decision:hb.last_decision||'', last_decision_summary:hb.last_decision_summary||'',
        rss_mb:hb.rss_mb, active_requests:hb.active_requests
      }
    }};
  }
  const files=await fs.readdir(root).catch(()=>[]),requests=[];
  for(const f of files.filter(f=>/^request_supervisor_.*\.json$/.test(f))) {
    try {requests.push(JSON.parse(await fs.readFile(path.join(root,f),'utf8')));}catch{}
  }
  const report=assessHealth(status,requests);
  const traces=await fs.readdir(path.join(root,'diagnostics')).catch(()=>[]);
  const today=new Date().toISOString().slice(0,10);
  const trace=path.join(root,'diagnostics',`decisions-${today}.jsonl`);
  const traceStat=await fs.stat(trace).catch(()=>null);
  report.audit={decision_files:traces.filter(f=>f.endsWith('.jsonl')).length,
    latest_today_age_seconds:traceStat?(Date.now()-traceStat.mtimeMs)/1000:null,
    ea_files:files.filter(f=>/^Audit_.*\.csv$/.test(f)).length,
    note:'Arquivos antigos nao comprovam gravacao atual. Audit_build ausente exige reanexacao da revisao.'};
  console.log(JSON.stringify(report,null,2));
  const dir=path.join(root,'diagnostics');await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,'health-latest.json'),JSON.stringify({checked_at:new Date().toISOString(),...report},null,2));
}
