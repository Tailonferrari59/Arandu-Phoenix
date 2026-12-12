(function(){
const P='http://127.0.0.1:8790';
let e=0;
async function s(){
try{
const f=document.querySelectorAll('[data-testid="trader-card"], .trader-card, .trade-card, .user-card, .position-card, .feed-item, .leaderboard-item, .copy-item');
let d=[];
for(const c of f){
const g=(sels)=>{
for(const s of sels){
const el=c.querySelector(s);
if(el)return el.innerText.trim()
}
return ''
};
const n=g(['.trader-name','.user-name','.username','.name','[data-testid="trader-name"]','.author','.profile-name'])||'',
a=g(['.asset','.symbol','.ticker','.pair','.coin','[data-testid="asset"]','.currency','.token'])||'',
dr=g(['.direction','.side','.type','.action','[data-testid="direction"]','.buy-sell','.trade-type'])||'',
l=g(['.profit','.pnl','.gain','.return','[data-testid="profit"]','.earnings','.performance'])||'',
t=g(['.time','.timestamp','.date','.ago','[data-testid="time"]','.created-at'])||'';
if(n||a)d.push({nome:n,ativo:a,direcao:dr,lucro:l,tempo:t,extraidoEm:new Date().toISOString()})
}
const b={feed:d,leaderboard:[],fonte:'navegador',timestamp:new Date().toISOString(),url:window.location.href};
const r=await fetch(P+'/api/fomo-data',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
console.log(r.ok?'[FOMO] Enviado:'+d.length:'[FOMO] Erro '+r.status)
}catch(err){console.warn('[FOMO] Erro',err.message)}finally{e=0}
}
async function l(){while(true){if(!e){e=1;await s()}await new Promise(r=>setTimeout(r,15000))}}
console.log('[FOMO] Injetor iniciado');
l()
})();