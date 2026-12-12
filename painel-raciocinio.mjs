/**
 * painel-raciocinio.mjs - PONTE PRINCIPAL do Phoenix AI Trader
 *
 * Junta o que o robo pensa em cada ativo + o resumo de carteira do dashboard
 * antigo, com controle da ponte, acesso por senha e layout de celular.
 *
 * Senha: variavel de ambiente PHOENIX_PANEL_PASSWORD
 * USO:   node painel-raciocinio.mjs   ->  http://127.0.0.1:8790
 */
import fs from "node:fs";
import { pausedAssets, setAssetPaused, pauseSymbols } from './asset-pause.mjs';
import { mt5PositionCommand } from './position-control.mjs';
import { bridgeAlwaysOn, setBridgeAlwaysOn } from './bridge-mode.mjs';
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, exec, execFile, execFileSync } from "node:child_process";
// 2026-10-15: analise de eficiencia (MFE/MAE em multiplos de R) existia no painel
// antigo na rota /api/trade-efficiency e nao tinha sido trazida junto. O modulo
// trade-efficiency.mjs continua na raiz do projeto, intocado.
import { buildEfficiencyReport } from "./trade-efficiency.mjs";
// 2026-11-06: guarda de RAM do Ollama embutido no painel (sem tarefa agendada,
// sem janela e so ativo enquanto o robo estiver de pe). Ver ollama-ram-guard.mjs.
import { startOllamaRamGuard, ollamaRamGuardSnapshot } from "./ollama-ram-guard.mjs";

const SUPERVISOR_ROOT = path.join(
  os.homedir(), "AppData", "Roaming", "MetaQuotes", "Terminal", "Common", "Files",
  "Phoenix_Supervisor_Files"
);

const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const SHARED = path.join(os.homedir(), "AppData", "Roaming", "MetaQuotes", "Terminal", "Common", "Files", "AI_Trader");
const PORT = Number(process.env.PHOENIX_PANEL_PORT || 8790);
const ACCOUNT = process.env.PHOENIX_ACCOUNT || "195952882";
const SYMBOLS = ["BTCUSDm", "ETHUSDm", "XAUUSDm"];
const MAXTRADES = 10;
const PASSWORD = process.env.PHOENIX_PANEL_PASSWORD || "";

/* SESSAO ASSINADA (2026-10-15)
 * Antes a sessao vivia num Set na memoria do painel. Reiniciar o painel - que
 * acontece toda vez que o inicializador roda - apagava todas as sessoes e o
 * navegador voltava a pedir a senha na aba nova. Agora o cookie carrega uma
 * assinatura HMAC da propria senha: o painel nao precisa guardar nada, o
 * cookie continua valido depois de reiniciar e a senha muda invalida tudo.
 * Validade de 30 dias, conferida pelo proprio cookie. */
const SESSION_DAYS = 30;
const emitirSessao = () => {
  const exp = Date.now() + SESSION_DAYS * 86400000;
  const corpo = `${exp}.${crypto.randomBytes(12).toString("hex")}`;
  const sig = crypto.createHmac("sha256", PASSWORD || "phoenix").update(corpo).digest("hex");
  return `${Buffer.from(corpo).toString("base64url")}.${sig}`;
};
const sessaoValida = (token) => {
  if (!token || !PASSWORD) return false;
  const partes = String(token).split(".");
  if (partes.length !== 2) return false;
  let corpo;
  try { corpo = Buffer.from(partes[0], "base64url").toString("utf8"); } catch { return false; }
  const esperado = crypto.createHmac("sha256", PASSWORD).update(corpo).digest("hex");
  const a = Buffer.from(esperado), b = Buffer.from(partes[1]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  const exp = Number(corpo.split(".")[0]);
  return Number.isFinite(exp) && exp > Date.now();
};

/* ------------------------------------------- ponte so com o navegador aberto */
// 2026-10-29 - correcao do churn: a carencia de 10s (posta em 22/10) matava a
// ponte em qualquer reload/troca de aba e a religava abrindo outra janela
// "Phoenix Ponte". O _out.txt, o PAINEL-LOGIN.txt e o comportamento antigo
// sempre prometeram 15 minutos. Voltamos para 15 min.
//
// O navegador mantem uma conexao SSE (/events) e tambem consulta /api a cada
// segundo; qualquer uma das duas renova a presenca. Sem navegador, a ponte cai
// depois da carencia - mas nunca com posicao aberta (ver watchdogBridge).
// Se o painel morrer, nao existe processo para executar o corte; o EA continua
// com o failsafe dele.
const BROWSER_GRACE_MS = Number(process.env.PHOENIX_BROWSER_GRACE_MIN || 15) * 60 * 1000; // 15 min
const AUTO_BRIDGE = process.env.PHOENIX_AUTO_BRIDGE !== "0";
let lastBrowserSeenMs = Date.now();
let browserEverSeen = true;
let bridgeStopPendingAt = 0;
// 2026-10-24: marca a primeira presenca REAL de aba desde a subida do painel.
// Ao contrario de browserEverSeen (que nasce true por causa da carencia do
// watchdog), este nasce false e so vira true em markBrowserSeen() - e a base
// da abertura automatica da aba: se no boot ninguem apareceu, abre a aba.
let browserVistoNaSubida = false;

/* ------------------------------------------------------------------ utils */
const P = (f) => path.join(SHARED, f);
const kv = (name) => {
  const out = {};
  try {
    for (const l of fs.readFileSync(P(name), "utf8").split(/\r?\n/)) {
      const i = l.indexOf("=");
      if (i > 0) out[l.slice(0, i).trim()] = l.slice(i + 1).trim();
    }
  } catch {}
  return out;
};
const ageSec = (n) => { try { return Math.round((Date.now() - fs.statSync(P(n)).mtimeMs) / 1000); } catch { return null; } };
const n2 = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(v * 100) / 100;
const today = () => { const d = new Date(), p = (x) => String(x).padStart(2, "0"); return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())}`; };

/* ------------------------------------------- alarme de tendencia presa
 * 2026-10-15: em 15/10 o robo marcou score 87 durante a queda e o unico
 * bloqueio era CHANNEL_CHASE. Ele via a tendencia e se recusava a entrar nela.
 * O response_supervisor_*.txt traz so o bloqueio principal, entao a lista
 * completa vem do registro compacto de sinais.
 *
 * Aqui nao se decide nada: so se le e se avisa. O piso e o mesmo da liberacao
 * de tendencia (AI_TRADER_TREND_EXTREME_MIN_SCORE), para o alerta aparecer
 * exatamente na situacao que aquela liberacao aims resolver.
 * Le somente a cauda do arquivo, porque o JSONL cresce o dia todo. */
const CHASE_ALERT_TTL_MS = 4000;
const CHASE_TAIL_BYTES = 96 * 1024;
const CHASE_ALERT_MIN_SCORE = Number(process.env.PHOENIX_CHASE_ALERT_MIN_SCORE || 80);
// os arquivos de diagnostico usam 2026-10-16 (com traco). today() devolve
// 2026.10.16 (com ponto) e o nome nunca batia: o alarme ficava mudo sempre.
const isoDay = () => today().replace(/\./g, "-");
let chaseCache = new Map();

function latestSignalChecks(symbol) {
  const cached = chaseCache.get(symbol);
  if (cached && Date.now() - cached.at < CHASE_ALERT_TTL_MS) return cached.data;
  let data = null;
  const arquivo = P(path.join("diagnostics", `signals-${isoDay()}.jsonl`));
  let fd = null;
  try {
    fd = fs.openSync(arquivo, "r");
    const tamanho = fs.fstatSync(fd).size;
    const inicio = Math.max(0, tamanho - CHASE_TAIL_BYTES);
    const buf = Buffer.alloc(tamanho - inicio);
    fs.readSync(fd, buf, 0, buf.length, inicio);
    const linhas = buf.toString("utf8").split(/\r?\n/);
    // a primeira linha da cauda pode estar cortada no meio: descarta
    if (inicio > 0) linhas.shift();
    for (let i = linhas.length - 1; i >= 0; i--) {
      const l = linhas[i];
      if (!l || l.length < 40) continue;
      let j;
      try { j = JSON.parse(l); } catch { continue; }
      if (j?.request?.symbol !== symbol) continue;
      const e = j.decision?.entryDiagnostics;
      if (!e) continue;
      data = {
        at: j.recorded_at || "",
        action: j.decision.action || "",
        block: j.decision.entryBlockCode || "",
        score: n2(e.score),
        regime: String(e.trendContextRegimeForTop || "").toUpperCase(),
        pos: e.channelExtremePos ?? null,
        release: e.trendExtremeRelease === true,
        bloqueios: (e.checks || []).filter((c) => c.blocked).map((c) => c.code),
      };
      break;
    }
  } catch {} finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
  chaseCache.set(symbol, { at: Date.now(), data });
  return data;
}

// "preso na tendencia": CHANNEL_CHASE e o unico bloqueio e o score ja e forte
function chaseAlert(symbol) {
  const s = latestSignalChecks(symbol);
  if (!s) return null;
  const soChase = s.bloqueios.length === 1 && s.bloqueios[0] === "CHANNEL_CHASE";
  if (!soChase || s.score < CHASE_ALERT_MIN_SCORE) return null;
  return {
    score: r2(s.score),
    pos: s.pos,
    regime: s.regime,
    release: s.release,
    at: s.at,
    texto: `Score ${r2(s.score)} com a tendencia andando, e o unico bloqueio e CHANNEL_CHASE. ` +
           `O robo esta vendo o movimento e se recusando a entrar nele.`,
  };
}

/* --------------------------------------------------- controle da ponte */
const PS = path.join(ROOT, "bridge-processos.ps1");
// 2026-10-29: parada manual persistente. O painel dedicado cria este arquivo
// ao fechar (e o botao "Parar ponte" tambem). Enquanto ele existir, nem o
// watchdog nem o modo "sempre ligada" religam a ponte sozinhos. "Ligar ponte"
// ou "Reiniciar" removem o arquivo.
const MANUAL_STOP_FILE = path.join(ROOT, "bridge-manual-stop.flag");
function manualStopFileExists() {
  try { return fs.existsSync(MANUAL_STOP_FILE); } catch { return false; }
}
function setManualStopFlag(on) {
  try {
    if (on) fs.writeFileSync(MANUAL_STOP_FILE, new Date().toISOString() + "\n");
    else fs.rmSync(MANUAL_STOP_FILE, { force: true });
  } catch {}
}
let pidCache = { at: 0, pids: [] };
const runPS = (a) => new Promise((res) =>
  exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${PS}" -Acao ${a}`,
    // 2026-10-29: se o PowerShell pendurar, o exec fica pendurado e o watchdog
    // nunca conclui o ciclo. 15s e suficiente para listar/matar e evita o
    // "Application Hang" que apareceu no Event Log em 24/10.
    { windowsHide: true, timeout: 15000 },
    (e, o) => res(String(o || "").trim())));
async function listNode(force = false) {
  if (!force && Date.now() - pidCache.at < 5000) return pidCache.pids;
  // 2026-11-17: no Linux nao existe PowerShell. Usa pgrep para achar o processo
  // da ponte (node bridge/index.mjs) e devolve os PIDs vivos.
  if (process.platform !== "win32") {
    const pids = await new Promise((resolve) => {
      execFile("pgrep", ["-f", "node .*bridge/index\\.mjs"],
        { timeout: 5000 },
        (e, stdout) => resolve(String(stdout || "").split(/\s+/).filter(Boolean).map(Number).filter((x) => x > 0 && x !== process.pid)));
    });
    pidCache = { at: Date.now(), pids };
    return pids;
  }
  const pids = (await runPS("listar")).split(/\s+/).filter(Boolean).map(Number).filter((x) => x > 0);
  pidCache = { at: Date.now(), pids };
  return pids;
}
function pidIsRunning(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e && e.code === "EPERM"; }
}
function lockState() {
  try {
    const stat = fs.statSync(P("bridge.lock"));
    const txt = fs.readFileSync(P("bridge.lock"), "utf8");
    const pid = Number((txt.match(/(?:^|\n)pid=(\d+)/) || [])[1] || 0);
    return {
      pid,
      mtimeMs: stat.mtimeMs,
      ageSec: Math.round((Date.now() - stat.mtimeMs) / 1000),
      isBridge: /bridge_version=AI_TRADER_BRIDGE/i.test(txt)
    };
  } catch {
    return { pid: 0, mtimeMs: 0, ageSec: null, isBridge: false };
  }
}
async function bridgeState() {
  const pids = await listNode();
  const st = kv("bridge-status.txt");
  const hbData = kv("bridge-heartbeat.txt");
  const hb = ageSec("bridge-heartbeat.txt");
  const lock = lockState();
  // 2026-11-01: bridge-status.txt e bridge-heartbeat.txt continuam no disco
  // depois que a ponte morre. O painel lia o bridge_ok antigo e anunciava
  // "ponte OK" com o processo ja morto. Agora o estado so e valido quando
  // existe processo vivo E o heartbeat foi renovado ha menos de 60s.
  const processAlive = pids.length > 0;
  const heartbeatFresh = hb !== null && hb >= 0 && hb < 60;
  const running = processAlive && heartbeatFresh;
  // Ponte recem-iniciada: o lock e escrito na hora, mas o primeiro heartbeat
  // so sai depois das sondagens de Chronos/TimesFM/Ollama (pode passar de 20s).
  // Sem separar isso, o painel tratava uma subida normal como falha.
  const starting = processAlive && !running && lock.isBridge &&
    lock.ageSec !== null && lock.ageSec < 120;
  const hbOk = String(hbData.bridge_ok || "").toUpperCase() === "YES";
  return {
    // 2026-10-29: separa "processo vivo" de "heartbeat fresco". Sem isso o
    // painel tentava abrir outra ponte quando a existente estava apenas lenta,
    // e a janela nova piscava porque o lock barrava a segunda instancia.
    processAlive,
    running,
    starting,
    pid: processAlive ? pids[0] : 0,
    uptime: running ? (Number(hbData.uptime_seconds) || Number(st.uptime_seconds) || 0) : 0,
    bridgeOk: running && hbOk ? "YES" : "NO",
    version: running ? (hbData.bridge_version || st.bridge_version || "-") : (st.bridge_version || "-"),
    eaVersion: running ? (hbData.latest_ea_revision || st.latest_ea_revision || "-") : (st.latest_ea_revision || "-"),
    chronos: running ? (hbData.chronos_ok || st.chronos_ok || "?") : "?",
    timesfm: running ? (hbData.timesfm_ok || st.timesfm_ok || "?") : "?",
    ollama: running ? (hbData.ollama_ok || st.ollama_ok || "?") : "?",
    activeRequests: running ? (Number(hbData.active_requests) || 0) : 0,
    lastDecision: running ? (hbData.last_decision_summary || "-") : "-",
    heartbeatAge: hb, strategyOnly: st.strategy_only_mode || "-",
    // 2026-10-15: memoria da ponte lida do heartbeat. Mostra se ela cresce
    // com o tempo em vez de descobrir no Gerenciador de Tarefas.
    rssMb: running ? (Number(hbData.rss_mb) || 0) : 0,
    heapUsedMb: running ? (Number(hbData.heap_used_mb) || 0) : 0,
    heapTotalMb: running ? (Number(hbData.heap_total_mb) || 0) : 0,
    heapLimitMb: running ? (Number(hbData.heap_limit_mb) || 0) : 0,
    panelRssMb: Math.round(process.memoryUsage().rss / 1048576)
  };
}
async function killBridge() { await runPS("matar"); pidCache = { at: 0, pids: [] }; bridgeStopPendingAt = 0; return true; }
async function startBridge() {
  // 2026-10-29: a ponte sobe SEM janela de console. Antes o painel chamava
  // ABRIR-COMPONENTE.bat e uma janela "Phoenix Ponte" piscava a cada religa.
  // O Painel Dedicado e a interface; a ponte roda atras dele.
  // 2026-10-31: espera a ponte ficar REALMENTE viva (lock + heartbeat novo).
  // O PowerShell + node podem levar 5-8s; responder em 2,5s fazia o botao
  // "Ligar ponte" parecer que nao funcionou (a tela continuava PARADA).
  const t0 = Date.now();
  const c = spawn("powershell", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
    "-File", path.join(ROOT, "INICIAR-COMPONENTE-OCULTO.ps1"), "-Nome", "ponte"
  ], {
    // 2026-11-01: detached:true no Windows + stdio redirecionado faz o
    // PowerShell sair com codigo 0 SEM executar o script (o mesmo bug ja
    // documentado no auto-heal da ponte). O sintoma era o botao "Ligar ponte"
    // responder 503 e o watchdog tentar religar a cada 45s sem nunca subir.
    // Sem detached, o script roda de verdade e o node sobe oculto pelo
    // Start-Process interno, independente deste painel.
    cwd: ROOT, detached: false, stdio: "ignore", windowsHide: true
  });
  c.on("error", (e) => wdLog(`falha ao iniciar a ponte: ${e.message}`));
  c.unref();
  let vivo = false;
  // 20s: o PowerShell + node podem levar 5-8s. O lock novo + PID vivo ja
  // confirmam que a ponte assumiu a instancia, mesmo antes do primeiro
  // heartbeat (as sondagens de Chronos/TimesFM/Ollama podem passar de 20s).
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const lock = lockState();
    if (lock.isBridge && lock.mtimeMs >= t0 - 1500 && pidIsRunning(lock.pid)) {
      vivo = true; break;
    }
    try {
      const hb = fs.statSync(P("bridge-heartbeat.txt"));
      if (lock.pid > 0 && pidIsRunning(lock.pid) && hb.mtimeMs >= t0 - 1500) {
        vivo = true; break;
      }
    } catch {}
  }
  pidCache = { at: 0, pids: [] };
  if (!vivo) wdLog("ponte nao confirmou a subida em 20s (lock ou heartbeat ausente/antigo)");
  return vivo;
}

/* ------------------------------------------ janela do MT5 (2026-10-31)
 * O MT5 precisa continuar rodando (o EA vive dentro dele), mas pode ficar
 * fora da barra de tarefas. O painel chama MT5-JANELA.ps1 para mostrar/ocultar.
 */
function mt5Window(acao) {
  if (IS_LINUX) {
    const a = String(acao || "status").toLowerCase();
    const w = mt5WindowIdLinux();
    if (!w) {
      return Promise.resolve({ ok: false, acao, rodando: false, visivel: false,
        erro: "janela do MT5 nao encontrada" });
    }
    try {
      if (a === "mostrar" || a === "iniciar" || a === "restaurar") {
        execFileSync("xdotool", ["windowmap", w.id], { timeout: 5000, env: xEnvLinux() });
        execFileSync("wmctrl", ["-i", "-a", String(w.id)], { timeout: 5000, env: xEnvLinux() });
      } else if (a === "ocultar" || a === "minimizar") {
        execFileSync("xdotool", ["windowminimize", w.id], { timeout: 5000, env: xEnvLinux() });
      } else if (a === "alternar") {
        if (w.iconic) {
          execFileSync("xdotool", ["windowmap", w.id], { timeout: 5000, env: xEnvLinux() });
          execFileSync("wmctrl", ["-i", "-a", String(w.id)], { timeout: 5000, env: xEnvLinux() });
        } else {
          execFileSync("xdotool", ["windowminimize", w.id], { timeout: 5000, env: xEnvLinux() });
        }
      }
      return Promise.resolve({ ok: true, acao, rodando: true, visivel: !w.iconic, erro: "" });
    } catch (e) {
      return Promise.resolve({ ok: false, acao, rodando: true, visivel: !w.iconic,
        erro: String((e && e.message) || e).slice(0, 120) });
    }
  }
  return new Promise((resolve) => {
    execFile("powershell", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
      "-File", path.join(ROOT, "MT5-JANELA.ps1"), "-Acao", acao
    ], { windowsHide: true, timeout: 15000, encoding: "utf8" }, (e, stdout) => {
      const txt = String(stdout || "").replace(/^\uFEFF/, "").trim();
      try {
        const linha = txt.split(/\r?\n/).filter(Boolean).pop();
        resolve(JSON.parse(linha));
      } catch {
        resolve({ ok: false, acao, rodando: false, visivel: false,
          erro: String((e && e.message) || txt || "sem resposta").slice(0, 120) });
      }
    });
  });
}

/* ------------------------------------------ visao ao vivo do MT5 (2026-10-31)
 * O MT5 continua rodando e oculto; MT5-VISAO.ps1 captura a janela atras do
 * painel e publica mt5-view.png. O painel so exibe a imagem, sem embutir a
 * janela nativa (nada de SetParent, sem risco para o EA/posicoes).
 */
function mt5View(acao) {
  if (IS_LINUX) {
    const a = String(acao || "status").toLowerCase();
    if (a === "iniciar") iniciarVisaoMt5Linux();
    if (a === "parar") pararVisaoMt5Linux();
    return Promise.resolve({
      ok: true, acao, rodando: Boolean(mt5ViewTimerLinux),
      pausado: mt5ViewPausadoLinux, erro: mt5ViewErroLinux
    });
  }
  return new Promise((resolve) => {
    execFile("powershell", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
      "-File", path.join(ROOT, "MT5-VISAO.ps1"), "-Acao", acao
    ], { windowsHide: true, timeout: 35000, encoding: "utf8" }, (e, stdout) => {
      const txt = String(stdout || "").replace(/^\uFEFF/, "").trim();
      try {
        const linha = txt.split(/\r?\n/).filter(Boolean).pop();
        resolve(JSON.parse(linha));
      } catch {
        resolve({ ok: false, acao, rodando: false, pausado: false,
          erro: String((e && e.message) || txt || "sem resposta").slice(0, 160) });
      }
    });
  });
}
/* ------------------------------------------ MT5 interativo (2026-11-03)
 * A janela REAL do MT5 e posicionada sobre a area do painel (sem SetParent).
 * Mouse e teclado vao direto para o terminal; o EA e as posicoes nao mudam.
 * O TopBar vem do painel em pixels CSS e o script mede o resto via Win32.
 */
function mt5Interactive(acao, topBar) {
  if (IS_LINUX) {
    // No Linux a janela nativa nao pode ser embutida no navegador. O painel
    // cai sozinho no modo imagem (captura ao vivo), que funciona muito bem.
    return Promise.resolve({
      ok: false, acao, rodando: false, pausado: false,
      erro: "modo interativo indisponivel no Linux - usando visao em imagem"
    });
  }
  return new Promise((resolve) => {
    const args = [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
      "-File", path.join(ROOT, "MT5-INTERATIVO.ps1"), "-Acao", acao
    ];
    const tb = Number(topBar);
    if (Number.isFinite(tb) && tb >= 0 && tb <= 400) args.push("-TopBar", String(Math.round(tb)));
    execFile("powershell", args, { windowsHide: true, timeout: 45000, encoding: "utf8" }, (e, stdout) => {
      const txt = String(stdout || "").replace(/^\uFEFF/, "").trim();
      try {
        const linha = txt.split(/\r?\n/).filter(Boolean).pop();
        resolve(JSON.parse(linha));
      } catch {
        resolve({ ok: false, acao, rodando: false, pausado: false,
          erro: String((e && e.message) || txt || "sem resposta").slice(0, 160) });
      }
    });
  });
}

const MT5_VIEW_IMAGE = path.join(ROOT, "mt5-view.png");

/* ------------------------- Linux/X11: MT5 na tela (2026-11-19) ----------
 * O painel nasceu no Windows e usava PowerShell/Win32 para mostrar, esconder e
 * capturar a janela do MT5. No Linux (XWayland) as mesmas operacoes sao feitas
 * com xdotool + wmctrl + ImageMagick "import". O MT5 continua sendo o processo
 * Wine normal; nada aqui toca no EA nem nas posicoes.
 */
const IS_LINUX = process.platform === "linux";

function xEnvLinux() {
  const env = { ...process.env, DISPLAY: process.env.DISPLAY || ":0" };
  // O XWayland usa um ficheiro de autorizacao com nome aleatorio por sessao.
  if (!env.XAUTHORITY) {
    try {
      const dir = `/run/user/${process.getuid()}`;
      const achado = fs.readdirSync(dir)
        .filter((n) => n.startsWith(".mutter-Xwaylandauth."))
        .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
        .sort((a, b) => b.t - a.t)[0];
      if (achado) env.XAUTHORITY = path.join(dir, achado.n);
    } catch {}
  }
  return env;
}

function mt5WindowIdLinux() {
  try {
    const ids = String(execFileSync("xdotool", ["search", "--name", "Exness-MT5Real11"], {
      encoding: "utf8", timeout: 5000, env: xEnvLinux()
    })).trim().split(/\s+/).filter(Boolean);
    for (const id of ids) {
      try {
        const cls = String(execFileSync("xprop", ["-id", id, "WM_CLASS"], {
          encoding: "utf8", timeout: 5000, env: xEnvLinux()
        }));
        if (!/terminal64\.exe/i.test(cls)) continue;
        const geo = String(execFileSync("xdotool", ["getwindowgeometry", "--shell", id], {
          encoding: "utf8", timeout: 5000, env: xEnvLinux()
        }));
        const w = Number((geo.match(/WIDTH=(\d+)/) || [])[1]) || 0;
        const h = Number((geo.match(/HEIGHT=(\d+)/) || [])[1]) || 0;
        if (w < 100 || h < 100) continue;
        const st = String(execFileSync("xprop", ["-id", id, "WM_STATE"], {
          encoding: "utf8", timeout: 5000, env: xEnvLinux()
        }));
        return { id, w, h, iconic: /Iconic/i.test(st) };
      } catch {}
    }
  } catch {}
  return null;
}

let mt5ViewTimerLinux = null;
let mt5ViewErroLinux = "";
let mt5ViewPausadoLinux = false;
let mt5ViewOcupadoLinux = false;
let mt5ViewUltimoPedidoLinux = 0;

function capturarMt5Linux() {
  return new Promise((resolve) => {
    const w = mt5WindowIdLinux();
    if (!w) {
      mt5ViewErroLinux = "janela do MT5 nao encontrada";
      mt5ViewPausadoLinux = true;
      return resolve({ ok: false, erro: mt5ViewErroLinux });
    }
    if (w.iconic) {
      try {
        execFileSync("xdotool", ["windowmap", w.id], { timeout: 5000, env: xEnvLinux() });
        execFileSync("wmctrl", ["-i", "-a", String(w.id)], { timeout: 5000, env: xEnvLinux() });
      } catch {}
      mt5ViewErroLinux = "janela do MT5 estava minimizada - restaurando...";
      mt5ViewPausadoLinux = true;
      return resolve({ ok: false, erro: mt5ViewErroLinux });
    }
    const tmp = `${MT5_VIEW_IMAGE}.tmp.png`;
    execFile("import", ["-window", w.id, tmp], { timeout: 10_000, env: xEnvLinux() }, (e) => {
      if (e) {
        mt5ViewErroLinux = `falha ao capturar o MT5: ${String(e.message || e).slice(0, 80)}`;
        return resolve({ ok: false, erro: mt5ViewErroLinux });
      }
      try { fs.renameSync(tmp, MT5_VIEW_IMAGE); }
      catch { return resolve({ ok: false, erro: "falha ao gravar a imagem" }); }
      mt5ViewErroLinux = "";
      mt5ViewPausadoLinux = false;
      resolve({ ok: true, erro: "" });
    });
  });
}

function iniciarVisaoMt5Linux() {
  mt5ViewUltimoPedidoLinux = Date.now();
  const tick = () => {
    // Sem ninguem a pedir a imagem ha 30s, para sozinho (aba fechada).
    if (mt5ViewUltimoPedidoLinux && Date.now() - mt5ViewUltimoPedidoLinux > 30_000) {
      pararVisaoMt5Linux();
      return;
    }
    if (mt5ViewOcupadoLinux) return;
    mt5ViewOcupadoLinux = true;
    capturarMt5Linux().finally(() => { mt5ViewOcupadoLinux = false; });
  };
  tick();
  if (!mt5ViewTimerLinux) {
    mt5ViewTimerLinux = setInterval(tick, 1200);
    if (mt5ViewTimerLinux.unref) mt5ViewTimerLinux.unref();
  }
}

function pararVisaoMt5Linux() {
  if (mt5ViewTimerLinux) { clearInterval(mt5ViewTimerLinux); mt5ViewTimerLinux = null; }
}

/** Ha um terminal64.exe (MT5) vivo neste prefixo Wine? */
function mt5RodandoLinux() {
  try {
    for (const d of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        // Sob Wine o comm do processo e "main", por isso o cmdline e que
        // diz qual programa Windows esta a correr.
        const comm = fs.readFileSync(`/proc/${d}/comm`, "utf8").trim();
        if (comm !== "main") continue;
        const cmd = fs.readFileSync(`/proc/${d}/cmdline`, "utf8");
        if (/terminal64\.exe/i.test(cmd)) return true;
      } catch {}
    }
  } catch {}
  return false;
}

function abrirMt5Linux() {
  try {
    const c = spawn(path.join(os.homedir(), ".local", "bin", "phoenix-mt5.sh"), [], {
      detached: true, stdio: "ignore", env: { ...process.env, DISPLAY: process.env.DISPLAY || ":0" }
    });
    c.on("error", () => {});
    c.unref();
    return true;
  } catch { return false; }
}

function comandoLinux(cmd, args, env) {
  try {
    const c = spawn(cmd, args, { detached: true, stdio: "ignore", env: env || process.env });
    c.on("error", () => {});
    c.unref();
    return true;
  } catch { return false; }
}

/* ---------------------------------- ponte ligada a presenca do navegador */
// 2026-10-23: atalho "Reiniciar Ponte" fecha e reabre a pagina aberta do painel.
// Cada aba com /events aberta recebe o aviso "reload" e se recarrega sozinha:
// nunca abre aba nova, apenas reabre a que ja existe (sempre 1).
const sseClients = new Set();
function broadcastReload() {
  for (const c of sseClients) { try { c.write("event: reload\ndata: {}\n\n"); } catch {} }
}
function browserState() {
  const alwaysOn = bridgeAlwaysOn();
  const since = browserEverSeen ? Date.now() - lastBrowserSeenMs : null;
  return {
    seen: browserEverSeen,
    pages: sseClients.size,
    connected: browserEverSeen && since < 60 * 1000,
    silentSec: since === null ? null : Math.round(since / 1000),
    graceMin: Math.round(BROWSER_GRACE_MS / 60000),
    graceSec: Math.round(BROWSER_GRACE_MS / 1000),
    // 2026-10-29: no modo "sempre ligada" nao existe contagem regressiva para
    // desligar; o painel mostra a ponte ativa mesmo com o navegador ausente.
    alwaysOn,
    manualStop: manualStopFileExists(),
    stopInSec: alwaysOn ? null : (browserEverSeen && since >= BROWSER_GRACE_MS
      ? 0
      : browserEverSeen ? Math.max(0, Math.round((BROWSER_GRACE_MS - since) / 1000)) : null)
  };
}
function markBrowserSeen() { lastBrowserSeenMs = Date.now(); browserEverSeen = true; browserVistoNaSubida = true; bridgeStopPendingAt = 0; }

// 2026-10-15: rastro do watchdog em painel-watchdog.log. Sem isso nao da para
// saber se a ponte parou por falta de navegador ou por outro motivo.
function wdLog(msg) {
  try {
    fs.appendFileSync(
      path.join(ROOT, "painel-watchdog.log"),
      `[${new Date().toISOString()}] ${msg}\n`
    );
  } catch {}
}

// called no fetch da pagina: navegador presente = ponte deve estar de pe
let manualBridgeStop = false;
// 2026-10-29: bloqueio transitorio do "Reiniciar Ponte". Diferente da parada
// manual (que fica no flag em disco), este estado dura so o kill+start.
let bridgeRestarting = false;
let lastAutoStartAt = 0;
async function ensureBridgeForBrowser(state, force = false) {
  if (!AUTO_BRIDGE || bridgeRestarting) return;
  // 2026-10-29: o flag em disco e a fonte de verdade da parada manual. Se ele
  // sumiu (ex.: a janela dedicada foi reaberta), o estado em memoria tambem
  // libera. Sem isso, "Parar ponte" + reabrir a janela deixava a ponte sem
  // watchdog para sempre.
  if (!manualStopFileExists()) manualBridgeStop = false;
  if (manualBridgeStop) return;
  if (state.running) { bridgeStopPendingAt = 0; return; }
  // 2026-10-29: existe processo da ponte, mas o heartbeat esta velho (ela pode
  // estar so lenta subindo ou travada). Nao abrir uma segunda janela: o lock
  // impede a segunda instancia e a janela pisca sem necessidade. Se estiver
  // travada, o botao "Reiniciar Ponte" resolve.
  if (state.processAlive) {
    if (Date.now() - lastAutoStartAt > 45000) {
      lastAutoStartAt = Date.now();
      wdLog(`ponte viva sem heartbeat (${state.heartbeatAge ?? "?"}s) - nao abrindo outra janela`);
    }
    return;
  }
  // No modo "sempre ligada" (force=true) a ponte sobe mesmo sem navegador.
  if (!force) {
    // sobe se ja houve navegador, e nao enquanto esta no periodo de carencia
    if (!browserEverSeen) return;
    if (Date.now() - lastBrowserSeenMs >= BROWSER_GRACE_MS) return;
  }
  // 2026-10-23: trava contra tempestade de religa. Na tarde de 23/10 o painel
  // religou a ponte a cada poll por horas (897/h) quando o lock/status ficavam
  // estranhos. Minimo de 45s entre religas automaticas mata esse loop.
  if (Date.now() - lastAutoStartAt < 45000) return;
  lastAutoStartAt = Date.now();
  wdLog(force
    ? `modo sempre ligada - religando a ponte que caiu (pid anterior ${state.pid || "nenhum"})`
    : `navegador voltou - religando a ponte (pid anterior ${state.pid || "nenhum"})`);
  await startBridge();
}
// chamado pelo timer: navegador sumiu ha tempo suficiente -> ponte para.
// 2026-10-22: sem excecao para celular na Tailscale. Se o navegador nao estiver
// com a pagina aberta, a ponte nao fica ligada por causa do celular.
let watchdogBusy = false;
let watchdogBusyDesde = 0;
let ultimoAvisoPosicaoAberta = 0;
let ultimoAvisoRequisicaoAtiva = 0;
async function watchdogBridge() {
  if (!AUTO_BRIDGE) return;
  const alwaysOn = bridgeAlwaysOn();
  if (!alwaysOn && !browserEverSeen) return;
  if (watchdogBusy) {
    // 2026-10-23: se um ciclo encravar (ex.: exec do PowerShell sem resposta)
    // o watchdog ficava mudo para sempre e a ponte ficava viva sem navegador.
    // Depois de 20s pendurado, destava e registra no log.
    if (Date.now() - watchdogBusyDesde < 20000) return;
    wdLog("watchdog destravado - ciclo pendurado ha mais de 20s");
    watchdogBusy = false;
  }
  watchdogBusy = true;
  watchdogBusyDesde = Date.now();
  try {
    // 2026-10-29: reinicio em andamento manda esperar; a parada manual so vale
    // enquanto o flag existir (fonte de verdade em disco).
    if (bridgeRestarting) return;
    if (!manualStopFileExists()) manualBridgeStop = false;
    // 2026-10-29: modo "sempre ligada". A vida da ponte nao depende mais do
    // navegador; o painel/dedicado serve para monitorar e controlar. Se a
    // ponte cair, sobe de novo. A parada manual (botao ou janela dedicada)
    // grava bridge-manual-stop.flag e vence o modo automatico.
    if (alwaysOn) {
      if (manualBridgeStop) { bridgeStopPendingAt = 0; return; }
      const st = await bridgeState();
      if (st.running) { bridgeStopPendingAt = 0; return; }
      await ensureBridgeForBrowser(st, true);
      return;
    }
    // 2026-10-29: uma conexao SSE viva e a prova mais forte de que a aba esta
    // aberta. O ping de 3s ja renova a presenca, mas se o timer atrasar (event
    // loop ocupado) a conexao continua valendo; nao matar a ponte por isso.
    const sseViva = [...sseClients].some((c) => !c.writableEnded && !c.destroyed);
    if (sseViva) { lastBrowserSeenMs = Date.now(); return; }
    const silentMs = Date.now() - lastBrowserSeenMs;
    if (silentMs < BROWSER_GRACE_MS) return;
    const st = await bridgeState();
    if (!st.running) { bridgeStopPendingAt = 0; return; }
    // 2026-10-29: seguranca - nao matar a ponte com posicao aberta. O EA tem
    // failsafe, mas derrubar a supervisao no meio de um trade e pior. Quando a
    // posicao fechar, o proximo ciclo avalia de novo.
    const abertas = openPositions();
    if (abertas.length > 0) {
      if (Date.now() - ultimoAvisoPosicaoAberta > 60000) {
        ultimoAvisoPosicaoAberta = Date.now();
        wdLog(`ponte mantida - ${abertas.length} posicao(oes) aberta(s); navegador ausente ha ${Math.round(silentMs / 1000)}s`);
      }
      return;
    }
    // 2026-10-29: nao matar no meio de uma requisicao da IA/EA. O EA espera ate
    // 15s; derrubar a ponte aqui faria o EA perder a resposta e cair no failsafe.
    if (st.activeRequests > 0) {
      if (Date.now() - ultimoAvisoRequisicaoAtiva > 60000) {
        ultimoAvisoRequisicaoAtiva = Date.now();
        wdLog(`ponte mantida - ${st.activeRequests} requisicao(oes) ativa(s); navegador ausente ha ${Math.round(silentMs / 1000)}s`);
      }
      return;
    }
    const motivo = `navegador ausente ha ${Math.round(silentMs / 1000)}s`;
    await killBridge();
    wdLog(`ponte DESLIGADA - ${motivo} (carencia ${Math.round(BROWSER_GRACE_MS / 1000)}s)`);
  } finally {
    watchdogBusy = false;
  }
}
setInterval(() => { watchdogBridge().catch((e) => wdLog(`watchdog erro: ${e.message}`)); }, 2000).unref();

/* ------------------------------------------- resumo de carteira (antigo) */
function portfolio() {
  let balance = null, openProfit = 0, todayPnl = 0, robotTotal = 0, openPositions = 0;
  for (const s of SYMBOLS) {
    const e = kv(`execution_supervisor_${s}_${ACCOUNT}.txt`);
    const r = kv(`response_supervisor_${s}_${ACCOUNT}.txt`);
    // 2026-11-19: a ponte nao devolve account_balance na resposta; o saldo real
    // vem do ficheiro de estado do EA (execution_supervisor_*.txt).
    const b = Number(e.account_balance ?? r.account_balance);
    if (Number.isFinite(b) && b > 0) balance = b;
    // 2026-10-15: o campo real de lucro flutuante e "floating_profit". Antes o painel
// lia "profit_money"/"profit", que nao existem nesse arquivo - por isso o total
// em aberto aparecia sempre $0 mesmo com posicao lucrativa na tela.
if (n2(e.lot) > 0) {
  openPositions++;
  openProfit += n2(e.floating_profit || e.profit_money || e.profit);
}
    todayPnl += Number(e.total_today) || 0;
    robotTotal += Number(e.total_robot) || 0;
  }
  const hist = historyStats();
  const health = Math.max(0, Math.min(100, Math.round(
    100 - Math.min(25, Math.max(0, -openProfit) * 1.5) - Math.min(20, Math.max(0, -todayPnl)))));
  return {
    balance, portfolio: balance === null ? null : r2(balance + openProfit),
    openProfit: r2(openProfit), today: r2(todayPnl), robotTotal: r2(robotTotal),
    openPositions, activeSymbols: SYMBOLS.length,
    closedCount: hist.total.trades, wins: hist.total.wins, losses: hist.total.losses,
    winRate: hist.total.trades ? r2((100 * hist.total.wins) / hist.total.trades) : 0,
    closedProfit: r2(hist.total.pnl), health,
    bySymbol: hist.bySymbol, byMonth: hist.byMonth, lastDays: hist.lastDays,
    firstDay: hist.firstDay, lastDay: hist.lastDay,
    tape: liveTape()
  };
}

// 2026-10-15: o painel estaba morrendo em silencio quando /api era chamado.
// Sem este registro nao havia como saber o que aconteceu: o processo saia, o
// navegador recebia 502/ECONNRESET e nao havia stderr nem log nenhum.
function crashLog(tipo, erro) {
  const msg = `[${new Date().toISOString()}] ${tipo}: ${erro && erro.stack ? erro.stack : String(erro)}`;
  try {
    fs.appendFileSync(path.join(ROOT, "painel-crash.log"), msg + "\n\n");
  } catch {}
  try { console.error(msg); } catch {}
}
process.on("uncaughtException", (e) => crashLog("uncaughtException", e));
process.on("unhandledRejection", (e) => crashLog("unhandledRejection", e));

/* ---------------------------------------------------- PWA (aplicativo do celular)
 * 2026-10-15: pedido de um "aplicativo para o telefone". Em vez de APK/IPA - que
 * precisa de build, loja e assinatura - o caminho e PWA: o navegador instala o
 * painel na tela inicial e ele abre em tela cheia, sem barra de endereco, com
 * icone proprio e splash na cor do app.
 *
 * O service worker e network-first de proposito: cache so entra quando esta
 * offline. Dado velho numa tela de trading e pior do que nao ter dado. */
const ICON_DIR = path.join(ROOT, "icone");
const MANIFEST = {
  name: "Phoenix AI Trader",
  short_name: "Phoenix",
  description: "Painel do robo de operacoes - raciocinio, carteira e posicoes",
  start_url: "/",
  scope: "/",
  display: "standalone",
  orientation: "portrait",
  background_color: "#010409",
  theme_color: "#010409",
  lang: "pt-BR",
  categories: ["finance", "productivity"],
  icons: [
    { src: "/icone-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icone-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icone-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
  ]
};

const SERVICE_WORKER = [
  'const CACHE = "phoenix-pwa-v3";',
  'const SHELL = ["/", "/manifest.webmanifest", "/icone-192.png", "/icone-512.png"];',
  'self.addEventListener("install", (e) => {',
  '  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));',
  '});',
  'self.addEventListener("fetch", (e) => {',
  '  const url = new URL(e.request.url);',
  '  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;',
  '  e.respondWith(fetch(e.request).then((r) => {',
  '    const copia = r.clone();',
  '    caches.open(CACHE).then((c) => c.put(e.request, copia)).catch(() => {});',
  '    return r;',
  '  }).catch(() => caches.match(e.request).then((r) => r || caches.match("/"))));',
  '});',
  'self.addEventListener("activate", (e) => {',
  '  e.waitUntil(caches.keys()',
  '    .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))',
  '    .then(() => self.clients.claim()));',
  '});',
  ''
].join("\n");

/* ------------------------------------- total ao vivo + fita de operacoes
 * 2026-10-15: pedido de "ver o valor total ao vivo dos trades". O total ja
 * existia dentro dos 8 cartoes de carteira, mas passando batido. Aqui vira um
 * painel grande no topo, com o acumulado do dia, o que esta em aberto e o
 * saldo - e uma fita com as operacoes de todos os ativos misturadas, da mais
 * nova para a mais antiga, para acompanhar o dinheiro entrando e saindo.
 *
 * A fita le o audit CSV do dia dos 3 ativos e junta tudo numa linha do tempo. */
let tapeCache = { at: 0, dia: "", data: null };

function liveTape(force = false) {
  const dia = today();
  if (!force && tapeCache.data && tapeCache.dia === dia && Date.now() - tapeCache.at < 4000) {
    return tapeCache.data;
  }
  const itens = [];
  for (const s of SYMBOLS) {
    let texto = "";
    try { texto = fs.readFileSync(P(`Audit_${ACCOUNT}_${s}_${dia}.csv`), "utf8"); } catch { continue; }
    const entradas = new Map();
    let lastClose = null;
    for (const line of texto.split(/\r?\n/)) {
      if (!line || line.startsWith("server_time;")) continue;
      const c = line.split(";");
      if (c.length < 16) continue;
      const pid = c[7];
      if (pid === "0") continue;
      if (c[4] === "ENTRY_CONTEXT" && !entradas.has(pid)) {
        const mot = c[15] || "";
        const lado = (mot.match(/CENTRAL (BUY|SELL)/) || [])[1] || "?";
        const score = Number((mot.match(/BUY=([\d.]+) SELL=([\d.]+)/) || [])[1 + (lado === "SELL" ? 1 : 0)]);
        entradas.set(pid, { t: c[0], side: lado, score: Number.isFinite(score) ? score : null, lot: n2(c[12]) });
      }
      if (c[4] === "CLOSE_REQUEST") lastClose = c[5];
      if (c[4] === "STOP_REQUEST" && !lastClose) lastClose = "STOP:" + c[5];
      if (c[4] === "DEAL" && c[5] === "DEAL_ENTRY_OUT") {
        const e = entradas.get(pid);
        const pnl = n2(c[13]);
        itens.push({
          t: e ? e.t : c[0], symbol: s, side: e ? e.side : "?",
          score: e ? e.score : null, lot: e ? e.lot : n2(c[12]),
          pnl: r2(pnl),
          origem: (lastClose || "STOP_ORIGINAL").replace("STOP:", ""),
          duracaoSeg: e && c[0] > e.t ? Math.round((Date.parse(c[0].replace(/\./g, "-").replace(" ", "T")) -
            Date.parse(e.t.replace(/\./g, "-").replace(" ", "T"))) / 1000) : null
        });
        lastClose = null;
      }
    }
  }
  itens.sort((a, b) => String(b.t).localeCompare(String(a.t)));
  let acc = 0;
  const comAcumulado = itens.map((x) => ({ ...x, acumulado: r2((acc += x.pnl)) }));
  const data = {
    itens: comAcumulado.slice(0, 40),
    total: comAcumulado.length,
    soma: r2(itens.reduce((a, x) => a + x.pnl, 0)),
    wins: itens.filter((x) => x.pnl > 0).length,
    losses: itens.filter((x) => x.pnl < 0).length,
    brancas: itens.filter((x) => x.pnl === 0).length,
    maiorGanho: itens.length ? r2(Math.max(...itens.map((x) => x.pnl))) : 0,
    maiorPerda: itens.length ? r2(Math.min(...itens.map((x) => x.pnl))) : 0,
    porOrigem: itens.reduce((m, x) => { m[x.origem] = (m[x.origem] || 0) + 1; return m; }, {})
  };
  tapeCache = { at: Date.now(), dia, data };
  return data;
}

/* ------------------------------------------- celular conectado via Tailscale
 * 2026-10-15: o usuario fecha o PC para jogar e quer continuar olhando pelo
 * celular. Como a ponte so vive enquanto ha navegador, sem esta regra o PC
 * fechado derrubaria a ponte em 15 minutos e o celular perderia o acesso.
 *
 * Regra: se existe um celular ONLINE na tailnet, a ponte continua, mesmo sem
 * navegador no PC. O navegador no PC e o padrao; o celular conectado e o que
 * segura quando o PC esta fechado.
 *
 * Chamar o Tailscale e um custo (subprocesso), por isso o cache de 30s. */
const TS_EXE = process.env.PHOENIX_TAILSCALE_EXE ||
  (process.platform === "linux" ? "tailscale" : "C:\\Program Files\\Tailscale\\tailscale.exe");
const TS_TTL_MS = 30000;
let tsCache = { at: 0, data: null };

function tailscaleState(force = false) {
  if (!force && tsCache.data && Date.now() - tsCache.at < TS_TTL_MS) return tsCache.data;
  const vazio = {
    logado: false, celular: false, celularNome: "", celularIp: "",
    pares: [], erro: "", urlLogin: ""
  };
  // 2026-11-19: no Linux o binario vem do PATH (/usr/bin/tailscale); existsSync
  // com o caminho do Windows dava sempre "tailscale.exe nao encontrado".
  if (process.platform !== "linux" && !fs.existsSync(TS_EXE)) {
    tsCache = { at: Date.now(), data: { ...vazio, erro: "tailscale.exe nao encontrado" } };
    return tsCache.data;
  }
  try {
    // no Windows, execFileSync nao lanca .bat/.cmd sem shell (so .exe do Tailscale)
    const eBatch = /\.(bat|cmd)$/i.test(TS_EXE);
    const bruto = execFileSync(TS_EXE, ["status", "--json"], {
      windowsHide: true, timeout: 8000, encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024, shell: eBatch
    });
    // BOM (U+FEFF) quebra o JSON.parse; PowerShell 5.1 grava UTF-8 com BOM e
    // alguns geradores de JSON tambem. Tirar antes de parsear.
    const limpo = String(bruto).replace(/^\uFEFF/, "").trim();
    const j = JSON.parse(limpo);
    const logado = j.BackendState === "Running";
    const pares = [];
    const mapa = j.Peer && typeof j.Peer === "object" ? j.Peer : {};
    for (const chave of Object.keys(mapa)) {
      const p = mapa[chave] || {};
      const ips = Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs : [];
      pares.push({
        nome: p.HostName || p.DNSName || chave.slice(0, 8),
        ip: ips.find((x) => x.startsWith("100.")) || ips[0] || "",
        os: p.OS || "",
        online: p.Online === true,
        ativo: p.Active === true,
        vistoEm: p.LastSeen || "",
        saoMeu: p.IsSelf === true
      });
    }
    const celulares = pares.filter((p) => /^(android|ios)$/i.test(p.os) && (p.online || p.ativo));
    const outro = celulares[0] || null;
    const data = {
      logado,
      celular: !!outro,
      celularNome: outro ? outro.nome : "",
      celularIp: outro ? outro.ip : "",
      pares,
      erro: logado ? "" : `Tailscale: ${j.BackendState || "desconhecido"}`,
      urlLogin: j.AuthURL || ""
    };
    tsCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    const data = { ...vazio, erro: `Tailscale: ${String(e.message || e).slice(0, 80)}` };
    tsCache = { at: Date.now(), data };
    return data;
  }
}

/* ------------------------------------------ posicoes abertas (painel da frente)
 * 2026-10-15: pedido do usuario - ver as operacoes em aberto logo no comeco da tela.
 * Antes cada posicao aparecia so dentro do cartao do ativo, o que obrigava a
 * rolar a pagina. Aqui vira um bloco dedicado, sempre no topo.
 *
 * A Progresso e medida em multiplos do risco (R): quantas vezes o preco andou
 * na direcao do trade em relacao ao risco inicial |entrada - stop|. Nao precisa
 * de tick value nem point size, e e a medida que comparaTrade com Trade.
 */

function openPositions() {
  const out = [];
  for (const s of SYMBOLS) {
    const e = kv(`execution_supervisor_${s}_${ACCOUNT}.txt`);
    if (n2(e.lot) <= 0) continue;
    const dir = String(e.direction || "NONE").toUpperCase();
    const dirn = dir === "BUY" ? 1 : dir === "SELL" ? -1 : 0;
    const entrada = n2(e.entry);
    const atual = n2(e.current_price) || entrada;
    const stop = n2(e.stop);
    const alvo = n2(e.target);
    const risco = Math.abs(entrada - stop);
    const recompensa = Math.abs(alvo - entrada);
    const moved = (atual - entrada) * dirn;
    out.push({
      symbol: s,
      side: dir === "BUY" || dir === "SELL" ? dir : dir,
      lot: n2(e.lot),
      entry: entrada,
      price: atual,
      stop,
      target: alvo || null,
      // quanto falta (em R) para bater o stop, e quanto falta para o alvo
      rAtual: risco > 0 ? r2((stop - atual) * dirn / risco) : null,
      rAlvo: risco > 0 ? r2((alvo - atual) * dirn / risco) : null,
      riscoPreco: r2(risco),
      rewardPreco: r2(recompensa),
      rreward: risco > 0 && alvo > 0 ? r2(recompensa / risco) : null,
      progresso: risco > 0 ? r2(moved / risco) : null,
      // pontos: o "profit_points" do arquivo vem numa escala que nao bate com a
      // diferenca de preco (43963 para 449 de preco no BTC). Melhor calcular a
      // mao a partir de entrada e preco atual - funciona em qualquer simbolo.
      pontos: (dirn && entrada && atual) ? r2((atual - entrada) * dirn) : n2(e.profit_points),
      dinheiro: r2(n2(e.floating_profit || e.profit_money || e.profit)),
      minutos: n2(e.age_minutes),
      advice: e.position_advice || "",
      aiAction: e.ai_action || "",
      aiConf: n2(e.ai_confidence),
      origem: e.position_source || "",
      lastError: e.last_order_error || ""
    });
  }
  return out;
}

/* ------------------------------------------------ historico (o que faltava)
 * 2026-10-15:-Lucro por Ativo e Resumo Mensal vieram da aba do dashboard
 * antigo e ainda nao existiam no painel. Saiam dos 65 audit CSV da conta.
 * Cache de 30s porque a pagina consulta /api a cada segundo e ler 65 arquivos
 * de fora a cada chamada da trabalho inutil.                                      */
const HIST_TTL_MS = 30000;
let histCache = { at: 0, data: null };

function historyStats(force = false) {
  if (!force && histCache.data && Date.now() - histCache.at < HIST_TTL_MS) return histCache.data;

  const bySymbol = {};
  for (const s of SYMBOLS) bySymbol[s] = { trades: 0, wins: 0, losses: 0, pnl: 0 };
  const byMonth = {};
  const byDay = {};
  let total = { trades: 0, wins: 0, losses: 0, pnl: 0 };
  let firstDay = "", lastDay = "";

  try {
    for (const f of fs.readdirSync(SHARED)) {
      if (!f.startsWith(`Audit_${ACCOUNT}_`) || !f.endsWith(".csv")) continue;
      let symbol = "";
      const mDia = f.match(/(\d{4})\.(\d{2})\.(\d{2})/);
      const dia = mDia ? `${mDia[1]}-${mDia[2]}-${mDia[3]}` : "";
      const mes = mDia ? `${mDia[1]}-${mDia[2]}` : "";

      for (const line of fs.readFileSync(P(f), "utf8").split(/\r?\n/)) {
        if (!line || line.startsWith("server_time;")) continue;
        const c = line.split(";");
        if (c.length < 16 || c[4] !== "DEAL" || c[5] !== "DEAL_ENTRY_OUT") continue;
        const v = Number(c[13]);
        if (!Number.isFinite(v)) continue;

        if (!symbol) symbol = c[3] || "";
        const alvo = bySymbol[symbol];
        total.trades++; total.pnl += v;
        if (v > 0) { total.wins++; if (alvo) alvo.wins++; }
        else if (v < 0) { total.losses++; if (alvo) alvo.losses++; }
        if (alvo) { alvo.trades++; alvo.pnl += v; }

        if (dia) {
          if (!firstDay || dia < firstDay) firstDay = dia;
          if (!lastDay || dia > lastDay) lastDay = dia;
          const d = (byDay[dia] = byDay[dia] || { trades: 0, pnl: 0 });
          d.trades++; d.pnl += v;
          if (mes) {
            const mm = (byMonth[mes] = byMonth[mes] || { trades: 0, pnl: 0, wins: 0, losses: 0 });
            mm.trades++; mm.pnl += v;
            if (v > 0) mm.wins++; else if (v < 0) mm.losses++;
          }
        }
      }
    }
  } catch {}

  for (const s of Object.keys(bySymbol)) {
    const o = bySymbol[s];
    o.pnl = r2(o.pnl);
    o.wr = o.trades ? Math.round((100 * o.wins) / o.trades) : 0;
  }
  for (const k of Object.keys(byMonth)) {
    const o = byMonth[k];
    o.pnl = r2(o.pnl);
    o.wr = o.trades ? Math.round((100 * o.wins) / o.trades) : 0;
  }
  const lastDays = Object.keys(byDay).sort().slice(-14)
    .map((k) => ({ day: k, trades: byDay[k].trades, pnl: r2(byDay[k].pnl) }));

  total.pnl = r2(total.pnl);
  const data = { bySymbol, byMonth, byDay, lastDays, total, firstDay, lastDay };
  histCache = { at: Date.now(), data };
  return data;
}

/* ------------------------------------- eficiencia de trades (MFE/MAE em R)
 * 2026-10-15: veio do /api/trade-efficiency do dashboard antigo. Mede quanto o
 * trade andou a favor (MFE) e contra (MAE) em multiplos do risco inicial, e
 * classifica cada fechamento. E o que separa "entrou e ja foi contra" de
 * "andou bem e voltou". Cache de 30s: o modulo tem cache interno de 5s, mas a
 * pagina chama a cada 1s. */
const EFF_TTL_MS = 30000;
let effCache = { at: 0, data: null };

function efficiency(force = false) {
  if (!force && effCache.data && Date.now() - effCache.at < EFF_TTL_MS) return effCache.data;
  try {
    const r = buildEfficiencyReport(SUPERVISOR_ROOT);
    const diagnosticos = {};
    for (const row of r.rows) {
      diagnosticos[row.diagnosis] = (diagnosticos[row.diagnosis] || 0) + 1;
    }
    // por ativo, so a conta que o painel acompanha
    const porAtivo = SYMBOLS.map((s) => {
      const linhas = r.rows.filter((x) => x.symbol === s && String(x.account) === ACCOUNT);
      const g = (d) => {
        const v = linhas.map((x) => Number(x[d])).filter(Number.isFinite);
        return v.length ? r2(v.reduce((a, b) => a + b, 0) / v.length) : null;
      };
      return {
        symbol: s,
        trades: linhas.length,
        pnl: r2(linhas.reduce((a, x) => a + (Number(x.result) || 0), 0)),
        wins: linhas.filter((x) => Number(x.result) > 0).length,
        losses: linhas.filter((x) => Number(x.result) < 0).length,
        mfeR: g("mfeR"), maeR: g("maeR"), givebackR: g("givebackR"),
        semAvanco: linhas.filter((x) => x.diagnosis === "Perda com avanco < 0,25R").length
      };
    });
    const data = {
      total: r.total,
      groups: r.groups,
      diagnosticos: Object.entries(diagnosticos)
        .map(([k, v]) => ({ nome: k, n: v }))
        .sort((a, b) => b.n - a.n),
      porAtivo,
      recent: r.rows.slice(0, 40).map((x) => ({
        closed: x.closed, symbol: x.symbol, direction: x.direction,
        result: r2(Number(x.result) || 0),
        mfeR: x.mfeR === null ? null : r2(x.mfeR),
        maeR: x.maeR === null ? null : r2(x.maeR),
        givebackR: x.givebackR === null ? null : r2(x.givebackR),
        diagnosis: x.diagnosis, closeReason: x.closeReason || "", lot: x.lot,
        durationSeconds: x.durationSeconds
      })),
      notas: r.notes,
      warnings: r.warnings,
      generatedAt: r.generatedAt,
      truncado: r.truncated
    };
    effCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    return { erro: String(e && e.message ? e.message : e) };
  }
}

/* ------------------------------------------- memorias e config do robo */
function memories() {
  return SYMBOLS.map((s) => {
    const r = kv(`response_supervisor_${s}_${ACCOUNT}.txt`);
    return {
      symbol: s,
      note: r.memory_note || "",
      age: ageSec(`response_supervisor_${s}_${ACCOUNT}.txt`)
    };
  });
}

// leitura pura: mostra o que esta valendo agora, sem alterar nada
function settings() {
  const out = [];
  for (const s of SYMBOLS) {
    const c = kv(`supervisor_hot_config_${s}.txt`);
    const chaves = [
      "MaxRiskPerTradePercent", "MaxRiskPerTradeMoney", "MaxTotalOpenRiskMoney",
      "LotAwareStopRiskMoney", "BlockIfMinimumLotExceedsRisk",
      "MoneyBreakevenTriggerMoney", "InitialLockPercent", "StartMoney",
      "MidLockPercent", "HighLockPercent",
      "EarlyFlipMinOppositeVotes", "EarlyFlipMinProgressATR",
      "ReverseMinAdverseATR", "SurfMinOppositeVotes",
      "AdverseProtectMinLossATR", "AdverseProtectExtremeLossATR",
      "AdverseProtectMinOppositeVotes"
    ];
    const itens = chaves
      .filter((k) => c[k] !== undefined)
      .map((k) => ({ k, v: c[k] }));
    if (itens.length) out.push({ symbol: s, itens });
  }
  return out;
}

/* ------------------------------------------ pensamento do robo por ativo */
function evidenceOf(t) {
  const out = [];
  if (!t) return out;
  const re = /([+-]\d+(?:\.\d+)?)\s+([^;|]+)/g;
  let m;
  while ((m = re.exec(t)) !== null) {
    const w = Number(m[1]), s = m[2].trim().replace(/\s+/g, " ");
    if (s.length >= 3) out.push({ w, t: s });
  }
  return out.sort((a, b) => b.w - a.w);
}
function aiVotes(t) {
  const out = [];
  if (!t) return out;
  for (const nm of ["Chronos", "TimesFM", "Llama"]) {
    const m = t.match(new RegExp(`${nm}\\s+B(\\d+)%/\\d+\\s+S(\\d+)%/\\d+`));
    if (m) out.push({ n: nm, b: Number(m[1]), s: Number(m[2]) });
  }
  return out;
}
function minds(r) {
  return [
    ["Phoenix bruto", r.phoenix_raw_action, "", r.memory_note],
    ["Phoenix efetivo", r.phoenix_effective_action, "", ""],
    ["Core trend", r.core_direction, r.core_strength, r.core_trend_label],
    ["Market flow", r.market_flow_direction, r.market_flow_strength, r.market_flow_reason],
    ["Macro trend", r.macrotrend_action, r.macrotrend_confidence, r.macrotrend_reason],
    ["Trend flow", r.trendflow_action, r.trendflow_confidence, r.trendflow_reason],
    ["Estrutura", r.structure_map_direction, "", r.structure_map_label],
    ["Canal", r.channel_map_direction, r.channel_map_confidence, r.channel_map_label],
    ["Borda canal", r.channel_edge_direction, r.channel_edge_confidence, r.channel_edge_type],
    ["Tendencia inicial", r.early_trend_action, r.early_trend_confidence, r.early_trend_reason],
    ["Tecnico", r.technical_action, r.technical_strength, r.technical_strong === "true" ? "forte" : ""]
  ].filter(([, a]) => a && a !== "-" && a !== "")
    .map(([nome, acao, forca, motivo]) => ({ nome, acao, forca: forca && forca !== "-" ? n2(forca) : null, motivo: motivo || "" }));
}
function tradesOf(symbol) {
  let text;
  try { text = fs.readFileSync(P(`Audit_${ACCOUNT}_${symbol}_${today()}.csv`), "utf8"); } catch { return []; }
  const entries = new Map(), out = [];
  let lastClose = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("server_time;")) continue;
    const p = line.split(";");
    if (p.length < 16) continue;
    if (p[4] === "ENTRY_CONTEXT" && p[7] !== "0" && !entries.has(p[7])) entries.set(p[7], { t: p[0], lot: n2(p[12]), price: n2(p[11]), reason: p[15] || "" });
    if (p[4] === "CLOSE_REQUEST" && p[7] !== "0") lastClose = p[5];
    if (p[4] === "STOP_REQUEST" && p[7] !== "0" && !lastClose) lastClose = "STOP:" + p[5];
    if (p[4] === "DEAL" && p[5] === "DEAL_ENTRY_OUT" && p[7] !== "0") {
      const e = entries.get(p[7]), pnl = n2(p[13]);
      if (e) {
        const c = e.reason.match(/CENTRAL (BUY|SELL): (BUY|SELL)=([\d.]+) (BUY|SELL)=([\d.]+)/) || [];
        const pm = e.reason.match(/pos ([01]\.\d\d)/);
        out.push({ t: e.t, side: c[1] || "?", score: n2(c[3]), pos: pm ? Number(pm[1]) : null,
          lot: e.lot, pnl, res: pnl > 0 ? "W" : pnl < 0 ? "L" : "Z",
          origin: (lastClose || "STOP_ORIGINAL").replace("STOP:", "") });
      }
      lastClose = null;
    }
  }
  return out.reverse().slice(0, MAXTRADES);
}
function assetData(symbol) {
  const rn = `response_supervisor_${symbol}_${ACCOUNT}.txt`;
  const r = kv(rn), e = kv(`execution_supervisor_${symbol}_${ACCOUNT}.txt`);
  const tr = tradesOf(symbol);
  const wins = tr.filter((t) => t.pnl > 0).length;
  const reason = r.reason || "";
  return {
    symbol, aguardando: !r.action, age: ageSec(rn),
    action: r.action || "-", confidence: n2(r.confidence),
    buy: r2(n2(r.central_buy_score)), sell: r2(n2(r.central_sell_score)), margin: r2(n2(r.central_margin)),
    regime: r.trend_context_regime || "-", regDir: r.trend_context_direction || "-", regConf: n2(r.trend_context_confidence),
    chanPos: r.channel_map_position ? r2(n2(r.channel_map_position)) : null,
    quality: r.entry_quality_label || "-", qualityScore: n2(r.entry_quality_score),
    riskLevel: r.risk_level || "-", riskLot: r.risk_lot_mult || "", riskCtx: r.risk_context || "",
    block: r.entry_block_code || "", blockSide: r.entry_blocked_side || "", blockSum: r.entry_block_summary || "",
    shortReason: reason.split("|")[0].replace(/^CENTRAL\s+(WAIT|MONITOR)\s*/, "").trim().slice(0, 260),
    reason,
    evidence: evidenceOf(r.central_reason), ai: aiVotes(r.central_reason), minds: minds(r),
    advice: r.position_advice || e.position_advice || "",
    alerta: chaseAlert(symbol),
    pos: { has: n2(e.lot) > 0, dir: e.direction || "-", lot: n2(e.lot), entry: n2(e.entry),
      stop: n2(e.stop), points: n2(e.profit_points), ageMin: n2(r.position_age_minutes) },
    trades: tr,
    stats: { total: tr.length, wins, losses: tr.length - wins,
      wr: tr.length ? Math.round((100 * wins) / tr.length) : 0,
      pnl: r2(tr.reduce((s, t) => s + t.pnl, 0)) }
  };
}

/* ------------------------------------------------------------------ HTML */
const LOGIN = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#010409">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icone-192.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>Entrar - Ponte Principal</title>
<style>
:root{--sat:env(safe-area-inset-top,0px);--sab:env(safe-area-inset-bottom,0px)}
*{box-sizing:border-box;margin:0;padding:0}
body{background:#010409;color:#c9d1d9;font:16px/1.5 "Segoe UI",Consolas,monospace;
  min-height:100vh;display:flex;align-items:center;justify-content:center;
  padding:calc(20px + var(--sat)) 20px calc(20px + var(--sab))}
.box{background:#0d1117;border:1px solid #30363d;border-radius:10px;padding:36px;width:100%;max-width:400px}
h1{font-size:24px;color:#58a6ff;margin-bottom:6px}
p{color:#8b949e;font-size:14px;margin-bottom:24px}
input{width:100%;background:#010409;border:1px solid #30363d;border-radius:6px;padding:13px 15px;
  color:#c9d1d9;font:inherit;font-size:16px;margin-bottom:14px}
input:focus{outline:none;border-color:#58a6ff}
button{width:100%;background:#238636;border:none;border-radius:6px;padding:14px;color:#fff;
  font:inherit;font-size:16px;font-weight:600;cursor:pointer}
button:hover{background:#2ea043}
.err{color:#f85149;font-size:14px;min-height:20px;margin-bottom:8px}
</style></head><body>
<div class="box">
  <h1>Ponte Principal</h1>
  <p>Phoenix AI Trader</p>
  <div class="err" id="e"></div>
  <input id="p" type="password" placeholder="senha" autocomplete="current-password">
  <button onclick="login()">Entrar</button>
</div>
<script>
document.getElementById('p').addEventListener('keydown',e=>{if(e.key==='Enter')login()});
async function login(){
  const p=document.getElementById('p').value;
  const r=await fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({p})});
  if(r.ok){location.reload()}else{document.getElementById('e').textContent='senha incorreta'}
}
</script></body></html>`;

const APP = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#010409">
<meta name="description" content="Painel do robo Phoenix AI Trader">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icone-192.png" type="image/png">
<link rel="apple-touch-icon" href="/icone-192.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Phoenix">
<title>Ponte Principal - Phoenix AI Trader</title>
<style>
/* area segura do celular: notch, barra de gesto e barra de sistema */
:root{--sat:env(safe-area-inset-top,0px);--sab:env(safe-area-inset-bottom,0px);
      --sal:env(safe-area-inset-left,0px);--sar:env(safe-area-inset-right,0px)}
*{box-sizing:border-box;margin:0;padding:0}
body{background:#010409;color:#c9d1d9;font:15px/1.55 "Segoe UI",Consolas,monospace;
  padding:calc(16px + var(--sat)) calc(16px + var(--sar)) calc(16px + var(--sab)) calc(16px + var(--sal))}
@media (display-mode: standalone){
  body{background:#010409}
}
h1{font-size:24px;color:#58a6ff;margin-bottom:2px}
.top{display:flex;gap:12px;justify-content:space-between;align-items:flex-start;margin-bottom:14px;flex-wrap:wrap}
.bar{background:#0d1117;border:1px solid #30363d;border-radius:8px;padding:11px 15px;display:flex;
  gap:20px;align-items:center;flex-wrap:wrap;font-size:14px}
.bar b{color:#e6edf3;font-size:16px}
button{background:#161b22;color:#c9d1d9;border:1px solid #30363d;border-radius:5px;
  padding:9px 15px;cursor:pointer;font:inherit;font-size:14px;font-weight:600}
button:hover{background:#21262d}
button.stop{background:#da3633;border-color:#f85149;color:#fff}
button.go{background:#238636;border-color:#2ea043;color:#fff}
/* resumo de carteira */
.wallet{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:16px}
/* ------- guarda de RAM do Ollama (2026-11-06) ------- */
.guardbox{display:flex;align-items:center;gap:12px;background:#0d1117;border:1px solid #30363d;
  border-radius:8px;padding:9px 14px;margin-bottom:14px;font-size:13px;flex-wrap:wrap}
.guardbox .gdot{width:9px;height:9px;border-radius:50%;background:#6e7681;flex:0 0 auto}
.guardbox .glabel{font-size:11px;color:#8b949e;text-transform:uppercase;letter-spacing:.8px}
.guardbox .gval{font-weight:700;font-size:16px;color:#e6edf3}
.guardbox .gsub{color:#8b949e}
.guardbox.ok{border-color:#238636}
.guardbox.warn{border-color:#d29922}
.guardbox.hot{border-color:#f85149}
.w{background:#0d1117;border:1px solid #30363d;border-radius:8px;padding:12px 14px}
.w .lb{font-size:11px;color:#8b949e;text-transform:uppercase;letter-spacing:.8px;margin-bottom:5px}
.w .vl{font-size:22px;font-weight:700;color:#e6edf3}
.w .sb{font-size:12px;color:#8b949e;margin-top:3px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(880px,1fr));gap:16px}
.card{background:#0d1117;border:1px solid #30363d;border-radius:8px;overflow:hidden}
.hd{display:flex;justify-content:space-between;align-items:center;padding:14px 18px;
  border-bottom:1px solid #30363d;background:#161b22}
.sym{font-size:22px;font-weight:700;color:#e6edf3}
.b{padding:5px 15px;border-radius:5px;font-size:14px;font-weight:700;color:#fff}
.BUY{background:#238636}.SELL{background:#da3633}.WAIT{background:#30363d}
.browwarn{background:#1f1c0c;color:#d29922;border:1px solid #d29922;border-radius:5px;
  padding:5px 12px;font-size:13px;font-weight:600}
.browok{background:#0f2417;color:#3fb950;border:1px solid #238636;border-radius:5px;
  padding:5px 12px;font-size:13px;font-weight:600}
.dedbadge{background:#1f6feb;color:#fff;border-radius:4px;padding:2px 8px;
  font-size:11px;font-weight:700;letter-spacing:.8px;vertical-align:middle}
/* ------- alarme de tendencia presa (so avisa, nao decide) ------- */
.chaseal{margin:0 0 12px;padding:11px 14px;border-radius:7px;border:1px solid #d29922;
  background:#1f1c0c;color:#f0d9a8;font-size:13px;line-height:1.45}
.chaseal b{color:#ffd479}
.chaseal .m{display:block;color:#a3895f;font-size:11.5px;margin-top:4px}
/* ------- posicoes em aberto (topo da tela) ------- */
.pbox{margin-bottom:16px}
.plab{font-size:12px;color:#8b949e;text-transform:uppercase;letter-spacing:1px;
  font-weight:700;margin-bottom:9px;display:block}
.pgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(330px,1fr));gap:10px}
.pcard{background:#0d1117;border:1px solid #30363d;border-left-width:4px;border-radius:8px;padding:13px 15px}
.pcard.BUY{border-left-color:#238636}
.pcard.SELL{border-left-color:#da3633}
.pcard.PARADA{border-left-color:#30363d;opacity:.75}
.ptop{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:9px;flex-wrap:wrap}
.pativo{font-size:19px;font-weight:700;color:#e6edf3}
.plado{padding:4px 13px;border-radius:5px;font-weight:700;font-size:14px;color:#fff}
.plado.BUY{background:#238636}
.plado.SELL{background:#da3633}
.ppl{font-size:19px;font-weight:700}
.pk{display:grid;grid-template-columns:repeat(2,1fr);gap:3px 14px;font-size:13px;margin-top:4px}
.pk span:first-child{color:#8b949e}
.pk span:last-child{color:#e6edf3;font-weight:600;text-align:right}
.ptrack{height:9px;background:#21262d;border-radius:5px;position:relative;margin-top:11px;overflow:hidden}
.pzone{position:absolute;top:0;bottom:0;background:#161b22}
.pmark{position:absolute;top:-4px;bottom:-4px;width:3px;background:#e6edf3;border-radius:2px}
.pfill{position:absolute;top:0;bottom:0;border-radius:5px}
.pfill.pos{background:#238636}
.pfill.neg{background:#da3633}
.pfoot{display:flex;justify-content:space-between;font-size:12px;color:#7d8590;margin-top:6px;gap:10px;flex-wrap:wrap}
.padv{margin-top:9px;padding:8px 11px;border-radius:5px;font-size:13px;font-weight:600}
.padv.ruim{background:#251214;border-left:3px solid #f85149;color:#ffb4ab}
.padv.bom{background:#0f2417;border-left:3px solid #3fb950;color:#7ee2a8}
.padv.meio{background:#1f1c0c;border-left:3px solid #d29922;color:#f0d08a}
.psem{background:#0d1117;border:1px dashed #30363d;border-radius:8px;padding:14px 16px;
  color:#8b949e;font-size:14px;text-align:center;margin-bottom:16px}
/* ------- total ao vivo + fita de operacoes ------- */
.live{background:#0d1117;border:1px solid #30363d;border-radius:10px;margin-bottom:16px;overflow:hidden}
.remoto{padding:9px 18px;font-size:13px;font-weight:600;border-bottom:1px solid #21262d}
.remoto a{color:#58a6ff}
.remok{background:#0f2417;color:#7ee2a8}
.remwarn{background:#1f1c0c;color:#f0d08a}
.livehd{display:flex;justify-content:space-between;align-items:center;padding:14px 18px;
  border-bottom:1px solid #21262d;background:#161b22;gap:12px;flex-wrap:wrap}
.livetitle{font-size:13px;color:#8b949e;text-transform:uppercase;letter-spacing:1px;font-weight:700}
.livemain{display:flex;align-items:baseline;gap:16px;flex-wrap:wrap}
/* tres totais grandes lado a lado: em aberto, hoje e patrimonio */
.livegrid3{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:1px;
  background:#21262d;border-bottom:1px solid #21262d}
.livebig{background:#0d1117;padding:14px 18px}
.livebig .livenum{margin:5px 0 3px}
.livebig .livesub{font-size:12px;color:#7d8590}
.livesub{font-size:14px;color:#8b949e}
.livenum{font-size:34px;font-weight:800;line-height:1;letter-spacing:-1px}
@media (max-width:900px){ .livenum{font-size:27px} .livebig{padding:12px 14px} }
.livesub b{color:#e6edf3;font-size:16px}
.livegrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:1px;background:#21262d}
.livecell{background:#0d1117;padding:11px 14px}
.livecell .lb{font-size:10px;color:#8b949e;text-transform:uppercase;letter-spacing:.8px;margin-bottom:4px}
.livecell .vl{font-size:17px;font-weight:700;color:#e6edf3}
.tape{max-height:340px;overflow-y:auto}
.trow{display:grid;grid-template-columns:52px 74px 46px 44px 1fr 88px;gap:9px;align-items:center;
  padding:8px 18px;font-size:13px;border-bottom:1px solid #161b11}
.trow.novo{background:#0f2417;animation:pisc 1.2s ease-out}
@keyframes pisc{0%{background:#1f6f3a}100%{background:#0f2417}}
.trow .tt{color:#7d8590;font-variant-numeric:tabular-nums}
.trow .ts{color:#e6edf3;font-weight:600}
.trow .td{font-size:11px;font-weight:700;padding:2px 0;border-radius:3px;text-align:center}
.trow .td.BUY{background:#0f2417;color:#3fb950}
.trow .td.SELL{background:#251214;color:#f85149}
.trow .tl{color:#8b949e;text-align:right;font-variant-numeric:tabular-nums}
.trow .tr{color:#7d8590;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.trow .tp{text-align:right;font-weight:700;font-variant-numeric:tabular-nums}
.trow .ta{color:#6e7681;text-align:right;font-size:11px;font-variant-numeric:tabular-nums}
.tapehd{display:grid;grid-template-columns:52px 74px 46px 44px 1fr 88px;gap:9px;
  padding:7px 18px;font-size:10px;color:#7d8590;text-transform:uppercase;letter-spacing:.6px;
  border-bottom:1px solid #30363d;background:#0d1117;position:sticky;top:0}
.tapehd .tp{text-align:right}
.sec{padding:14px 18px;border-bottom:1px solid #21262d}
.lb{font-size:13px;color:#58a6ff;text-transform:uppercase;letter-spacing:1px;margin-bottom:9px;
  display:block;font-weight:700}
.scores{display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap}
.sb{flex:1;min-width:310px}
.sbar{height:30px;background:#21262d;border-radius:5px;overflow:hidden;display:flex;margin-top:8px}
.sbar>div{font-size:15px;font-weight:700;line-height:30px;padding:0 10px;color:#fff}
.kv{display:flex;justify-content:space-between;padding:5px 0;font-size:14px;gap:16px;
  border-bottom:1px solid #161b11}
.kv span:first-child{color:#8b949e;flex-shrink:0}
.kv span:last-child{color:#e6edf3;font-weight:600;text-align:right}
.mind{display:grid;grid-template-columns:195px 95px 58px 1fr;gap:12px;align-items:center;
  padding:7px 0;font-size:14px;border-bottom:1px solid #161b11}
.mn{color:#a8b3bd}
.ma{font-weight:700;text-align:center;padding:3px 0;border-radius:3px;background:#161b22}
.mf{text-align:right;font-size:13px;color:#7d8590}
.mm{color:#7d8590;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.ev{display:flex;justify-content:space-between;padding:7px 11px;border-radius:4px;margin:3px 0;
  font-size:14px;gap:14px}
.ev.pos{background:#0f2417}.ev.neg{background:#251214}
.ev .w{font-weight:700;min-width:66px;flex-shrink:0}
.ev.pos .w{color:#3fb950}.ev.neg .w{color:#f85149}
.ev .t{color:#a8b3bd;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.block{background:#2d1113;border-bottom:1px solid #f85149;padding:15px 18px}
.code{display:inline-block;background:#f85149;color:#fff;font-weight:700;padding:5px 13px;
  border-radius:4px;margin-bottom:9px;font-size:14px}
.why{font-size:18px;color:#ffb4ab;font-weight:600;line-height:1.4}
.warn{background:#1f1c0c;border-left:4px solid #d29922;padding:10px 14px;border-radius:4px;margin:8px 0;font-size:14px}
.ok{background:#0f2417;border-left:4px solid #3fb950;padding:10px 14px;border-radius:4px;margin:8px 0;font-size:14px}
.bad{background:#251214;border-left:4px solid #f85149;padding:10px 14px;border-radius:4px;margin:8px 0;font-size:14px}
.ai{display:flex;gap:9px;flex-wrap:wrap;margin:8px 0}
.vote{background:#161b22;border:1px solid #30363d;padding:7px 12px;border-radius:4px;font-size:13px}
.pbox{background:#0f2417;border:1px solid #238636;padding:12px;border-radius:5px;margin:8px 0;font-size:15px}
table{width:100%;border-collapse:collapse;font-size:14px}
th{color:#8b949e;text-align:left;padding:9px 7px;border-bottom:2px solid #30363d;font-weight:600}
td{padding:9px 7px;border-bottom:1px solid #161b11}
.W{color:#3fb950;font-weight:700}.L{color:#f85149;font-weight:700}.Z{color:#8b949e}
.full{color:#a8b3bd;font-size:12px;word-break:break-word;line-height:1.55}
.g{color:#3fb950}.r{color:#f85149}
/* ------- abas do historico (veio do dashboard antigo) ------- */
.tabs{display:flex;gap:6px;margin:0 0 16px;flex-wrap:wrap}
.tab{background:#0d1117;border:1px solid #30363d;color:#8b949e;border-radius:6px;
  padding:10px 18px;cursor:pointer;font:inherit;font-size:14px;font-weight:600}
.tab:hover{background:#161b22;color:#c9d1d9}
.tab.on{background:#238636;border-color:#2ea043;color:#fff}
.bars{display:flex;flex-direction:column;gap:7px;margin-top:10px}
.barrow{display:grid;grid-template-columns:105px 1fr 78px;gap:12px;align-items:center;
  font-size:14px;padding:4px 0}
.barname{color:#a8b3bd;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bartrack{height:22px;background:#21262d;border-radius:4px;position:relative;overflow:hidden}
.barfill{height:100%;position:absolute;top:0}
.barfill.pos{background:#238636}
.barfill.neg{background:#da3633;right:0}
.barval{text-align:right;font-weight:700}
.days{display:flex;gap:3px;align-items:flex-end;height:70px;margin-top:12px}
.day{flex:1;background:#21262d;border-radius:2px 2px 0 0;position:relative;min-height:3px}
.day.pos{background:#3fb950}
.day.neg{background:#f85149}
.daylbl{display:flex;gap:3px;margin-top:5px}
.daylbl div{flex:1;text-align:center;font-size:9px;color:#7d8590}
/* titulo das secoes na rolagem unica (organizacao anterior as abas) */
.sech{font-size:20px;color:#58a6ff;margin:26px 0 12px;padding-top:18px;border-top:1px solid #30363d}
/* --------- CELULAR --------- */
@media (max-width:900px){
  body{padding:12px;font-size:14px}
  h1{font-size:20px}
  .grid{grid-template-columns:1fr}
  .wallet{grid-template-columns:repeat(2,1fr)}
  .w .vl{font-size:19px}
  .mind{grid-template-columns:110px 74px 42px 1fr;gap:7px;font-size:13px}
  .mm{display:none}
  .scores{gap:12px}
  .sb{min-width:100%}
  .ev{font-size:13px;padding:6px 9px}
  table{font-size:12px}
  th,td{padding:7px 5px}
  .why{font-size:16px}
  .bar{width:100%;gap:12px;padding:10px 12px}
  button{padding:11px 16px;font-size:15px}
  .top{gap:8px}
  .barrow{grid-template-columns:88px 1fr 66px;font-size:13px;gap:8px}
  .tab{padding:10px 14px;font-size:13px}
}
@media (max-width:480px){
  .wallet{grid-template-columns:1fr 1fr}
  .mind{grid-template-columns:96px 68px 1fr}
  .mind .mf{display:none}
  .barrow{grid-template-columns:72px 1fr 58px;font-size:12px}
  .daylbl div{font-size:8px}
  .pgrid{grid-template-columns:1fr}
  .pativo{font-size:17px}
  .ppl{font-size:17px}
  .pk{font-size:12px;gap:2px 10px}
}
/* --------- VISAO AO VIVO DO MT5 (2026-10-31) --------- */
#mt5view{display:none;position:fixed;inset:0;z-index:99998;background:#010409;flex-direction:column}
#mt5view .mt5bar{display:flex;gap:10px;align-items:center;padding:10px 14px;background:#161b22;border-bottom:1px solid #30363d;flex-wrap:nowrap;height:62px;box-sizing:border-box;overflow:hidden}
#mt5view .mt5bar b{color:#58a6ff;font-size:16px;white-space:nowrap}
#mt5view .mt5bar span{color:#8b949e;font-size:13px}
#mt5view .mt5bar span[data-mt5msg]{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#mt5view .mt5bar .sp{flex:1}
#mt5view .mt5bar button{flex:none;white-space:nowrap}
#mt5view .mt5stage{position:relative;flex:1;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:0;min-height:0;background:#000}
#mt5view img{display:block;width:100%;height:100%;object-fit:contain;background:#000}
#mt5view .mt5hint{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;color:#8b949e;font:14px/1.6 "Segoe UI",Consolas,monospace;pointer-events:none}
#mt5view.interactive .mt5hint{display:none}
@media (max-width:900px){
  #mt5view .mt5bar{padding:8px 10px;gap:8px;height:58px}
  #mt5view .mt5bar b{font-size:15px}
  #mt5view .mt5bar span[data-mt5msg]{display:none}
  #mt5view .mt5bar .sp{display:block}
  #mt5view .mt5stage{padding:0}
}
</style></head><body>
<div class="top">
  <div><h1>Ponte Principal</h1>
  <div style="color:#8b949e;font-size:13px">Phoenix AI Trader</div></div>
  <div class="bar" id="ctl"></div>
</div>
<div id="livebox"></div>
<div id="alerta"></div>
<div id="mt5view">
  <div class="mt5bar">
    <b>MetaTrader 5 interativo</b>
    <span data-mt5msg>Preparando o MT5...</span>
    <span class="sp"></span>
    <button class="go" data-mt5a="operar" title="Fallback: fecha o modo interativo e abre a janela separada do MT5">Janela separada</button>
    <button data-mt5a="fechar" title="Fecha o modo interativo e volta ao painel (o MT5 continua rodando)">Fechar</button>
  </div>
  <div class="mt5stage">
    <img alt="MetaTrader 5 ao vivo">
    <div class="mt5hint" data-mt5hint></div>
  </div>
</div>
<div class="wallet" id="wallet"></div>
<div id="posbox"></div>
<div class="guardbox" id="guardbox" title="Guarda de RAM do Ollama: so age com o robo saudavel e sem posicao aberta">
  <span class="gdot" id="guard-dot"></span>
  <span class="glabel">Ollama RAM</span>
  <span class="gval" id="guard-ram">--</span>
  <span class="gsub" id="guard-sub">verificando...</span>
</div>
<div class="grid" id="grid"></div>
<h2 class="sech">Historico</h2>
<div id="aba-hist" class="grid"></div>
<h2 class="sech">Eficiencia</h2>
<div id="aba-eff" class="grid"></div>
<h2 class="sech">Memorias</h2>
<div id="aba-mem" class="grid"></div>
<h2 class="sech">Configuracoes</h2>
<div id="aba-cfg" class="grid"></div>
<script>
const E=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
// 2026-10-29: janela dedicada (Chrome --app). O mesmo painel, sem abas nem
// barra de endereco, com titulo e selo proprios para nao confundir com a aba.
const DEDICADO=new URLSearchParams(location.search).get('dedicado')==='1';
if(DEDICADO){
  document.title='Phoenix Painel Dedicado';
  const h=document.querySelector('.top h1');
  if(h&&!h.querySelector('.dedbadge'))h.insertAdjacentHTML('beforeend',' <span class="dedbadge">PAINEL DEDICADO</span>');
}
const M=v=>(v>=0?'+':'')+'$'+Number(v||0).toFixed(2);
const ac=a=>a==='BUY'?'BUY':a==='SELL'?'SELL':'WAIT';
const col=a=>a==='BUY'?'#3fb950':a==='SELL'?'#f85149':'#a8b3bd';
const CL=v=>v<0?'r':v>0?'g':'';
let BUILT=new Set(), lastHash=new Map(), BUSY=false, HIST_KEY='', EFF_KEY='', MEM_KEY='', CFG_KEY='', SHUTTING_DOWN=false;

async function erroHTTP(r){
  try{const j=await r.json();if(j&&j.message)return j.message;}catch{}
  return 'Comando falhou: HTTP '+r.status;
}

function showShutdownOverlay(){
  const d=document.createElement('div');
  d.style.cssText='position:fixed;inset:0;background:#010409;color:#c9d1d9;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;z-index:99999;text-align:center;padding:28px;font:16px/1.5 "Segoe UI",Consolas,monospace';
  d.innerHTML='<h2 style="color:#3fb950;font-size:26px">Robô desligado</h2>'
    +'<p id="shutmsg">Ponte, escala, MT5 e Ollama foram encerrados.<br>Pode fechar esta janela.</p>';
  document.body.appendChild(d);
  setTimeout(async()=>{
    try{
      const r=await fetch('/api?t='+Date.now(),{cache:'no-store',signal:AbortSignal.timeout(4000)});
      if(r.ok){
        const m=document.getElementById('shutmsg');
        if(m)m.innerHTML='O painel ainda está respondendo.<br>Pode haver posição aberta ou o desligamento falhou.<br>Verifique e tente novamente.';
      }
    }catch{}
  },5000);
}

/* ---------- MT5 interativo dentro do painel (2026-11-03) ---------- */
let MT5VIEW_TIMER=null, MT5VIEW_STATUS_TIMER=null, MT5VIEW_OPEN=false, MT5VIEW_MODE='', MT5VIEW_PAUSED=false;

function mt5AcessoRemoto(){
  // O modo interativo e uma janela nativa do Windows: so existe no PC.
  // Em qualquer outro host (Tailscale, LAN, MagicDNS) usamos a imagem ao vivo.
  const h=String(location.hostname||'').toLowerCase();
  return !(h===''||h==='127.0.0.1'||h==='localhost'||h==='::1'||h==='[::1]');
}

function mt5ModoBar(remoto, imagem){
  const ov=document.getElementById('mt5view'); if(!ov)return;
  const titulo=ov.querySelector('.mt5bar b');
  if(titulo)titulo.textContent=remoto?'MetaTrader 5 ao vivo (remoto)':(imagem?'MetaTrader 5 ao vivo':'MetaTrader 5 interativo');
  const separada=ov.querySelector('button[data-mt5a="operar"]');
  if(separada)separada.style.display=remoto?'none':'';
}

function fecharOverlayMt5Local(){
  MT5VIEW_OPEN=false;
  MT5VIEW_MODE='';
  MT5VIEW_PAUSED=false;
  if(MT5VIEW_TIMER){clearInterval(MT5VIEW_TIMER);MT5VIEW_TIMER=null;}
  if(MT5VIEW_STATUS_TIMER){clearInterval(MT5VIEW_STATUS_TIMER);MT5VIEW_STATUS_TIMER=null;}
  const ov=document.getElementById('mt5view');
  if(ov){ov.style.display='none';ov.classList.remove('interactive');}
  mt5ModoBar(false,false);
  document.body.style.overflow='';
}

function mt5SetMsg(txt,mostrar){
  const ov=document.getElementById('mt5view'); if(!ov)return;
  const msg=ov.querySelector('[data-mt5msg]'); if(!msg)return;
  msg.textContent=txt||'';
  msg.style.display=(mostrar!==false&&txt)?'':'none';
}

function mt5SetHint(txt){
  const ov=document.getElementById('mt5view'); if(!ov)return;
  const h=ov.querySelector('[data-mt5hint]');
  if(h)h.textContent=txt||'';
}

async function pararVisaoMt5(){
  fecharOverlayMt5Local();
  const opt={method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(45000)};
  try{
    await Promise.allSettled([
      fetch('/api/mt5-interactive',{...opt,body:JSON.stringify({acao:'parar'})}),
      fetch('/api/mt5-view',{...opt,body:JSON.stringify({acao:'parar'})})
    ]);
  }catch{}
  const mb=document.querySelector('#ctl [data-a=mt5-toggle]');
  if(mb){mb.dataset.visivel='0';mb.textContent='Mostrar MT5';}
}

async function atualizarStatusMt5(){
  if(!MT5VIEW_OPEN)return;
  if(MT5VIEW_MODE==='interactive'){
    try{
      const r=await fetch('/api/mt5-interactive',{cache:'no-store',signal:AbortSignal.timeout(5000)});
      const j=await r.json();
      if(!MT5VIEW_OPEN||MT5VIEW_MODE!=='interactive')return;
      if(!j.rodando){mt5SetMsg('Modo interativo parado. Feche e abra de novo.');return;}
      if(j.pausado){mt5SetMsg(j.erro||'MT5 oculto no momento.');return;}
      mt5SetMsg('',false);
    }catch{}
    return;
  }
  if(MT5VIEW_MODE!=='image')return;
  try{
    const r=await fetch('/api/mt5-view',{cache:'no-store',signal:AbortSignal.timeout(5000)});
    const j=await r.json();
    if(!MT5VIEW_OPEN||MT5VIEW_MODE!=='image')return;
    if(!j.rodando){MT5VIEW_PAUSED=true;mt5SetMsg('A visão do MT5 parou. Feche e abra de novo.');return;}
    if(j.pausado){MT5VIEW_PAUSED=true;mt5SetMsg(j.erro||'O painel no PC está minimizado. Restaure-o para ver o MT5.');return;}
    MT5VIEW_PAUSED=false;
    mt5SetMsg('',false);
  }catch{}
}

async function iniciarModoImagem(msg,remoto){
  try{
    const r=await fetch('/api/mt5-view',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({acao:'iniciar'}),signal:AbortSignal.timeout(35000)});
    if(!r.ok)throw new Error(await erroHTTP(r));
    const j=await r.json();
    if(!j.rodando)throw new Error(j.erro||'A visão do MT5 não iniciou.');
    if(!MT5VIEW_OPEN)return;
    MT5VIEW_MODE='image';
    MT5VIEW_PAUSED=!!j.pausado;
    const ov=document.getElementById('mt5view');
    const img=ov&&ov.querySelector('img');
    if(ov)ov.classList.remove('interactive');
    mt5ModoBar(!!remoto,true);
    mt5SetHint('');
    if(msg)mt5SetMsg(msg);
    else if(j.pausado)mt5SetMsg(j.erro||'O painel no PC está minimizado. Restaure-o para ver o MT5.');
    if(!img)return;
    const tick=()=>{ if(!MT5VIEW_OPEN||MT5VIEW_MODE!=='image')return; img.src='/api/mt5-view.png?t='+Date.now(); };
    img.style.display='';
    img.onload=()=>{if(!MT5VIEW_PAUSED)mt5SetMsg('',false);};
    img.onerror=()=>{if(MT5VIEW_OPEN&&MT5VIEW_MODE==='image')mt5SetMsg('Aguardando a imagem do MT5...');};
    tick();
    if(MT5VIEW_TIMER)clearInterval(MT5VIEW_TIMER);
    MT5VIEW_TIMER=setInterval(tick,1500);
    if(MT5VIEW_STATUS_TIMER)clearInterval(MT5VIEW_STATUS_TIMER);
    MT5VIEW_STATUS_TIMER=setInterval(atualizarStatusMt5,5000);
  }catch(e){
    mt5SetMsg(e.message);
    mt5SetHint(remoto
      ? 'Não foi possível abrir a visão do MT5. Confira se o PC está ligado, com o painel aberto e a sessão desbloqueada.'
      : 'Não foi possível abrir o MT5 dentro do painel. Use "Janela separada".');
  }
}

async function abrirVisaoMt5(){
  const ov=document.getElementById('mt5view');
  if(!ov)return;
  const remoto=mt5AcessoRemoto();
  const img=ov.querySelector('img');
  ov.style.display='flex';
  ov.classList.remove('interactive');
  MT5VIEW_OPEN=true;
  MT5VIEW_MODE='';
  document.body.style.overflow='hidden';
  if(img){img.style.display='none';img.removeAttribute('src');}
  mt5SetMsg(remoto?'Abrindo a visão ao vivo do MetaTrader 5...':'Abrindo o MetaTrader 5...');
  mt5SetHint(remoto
    ? 'Visão ao vivo em imagem: o MT5 aparece aqui e atualiza sozinho (~1,5s). No acesso remoto é somente visualização, sem mouse/teclado.'
    : 'O MetaTrader 5 vai abrir nesta área, com mouse e teclado ativos.');
  if(remoto){
    /* O modo interativo e uma janela nativa do Windows: nao chega ao
       navegador remoto e ainda disputa a tela com a captura. Para antes. */
    try{
      await fetch('/api/mt5-interactive',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({acao:'parar'}),signal:AbortSignal.timeout(45000)});
    }catch{}
    await iniciarModoImagem('',true);
    return;
  }
  try{
    await fetch('/api/mt5-view',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({acao:'parar'}),signal:AbortSignal.timeout(45000)});
  }catch{}
  try{
    const bar=ov.querySelector('.mt5bar');
    const topBar=bar?Math.max(0,Math.round(bar.getBoundingClientRect().bottom)):62;
    const r=await fetch('/api/mt5-interactive',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({acao:'iniciar',topBar}),signal:AbortSignal.timeout(45000)});
    if(!r.ok)throw new Error(await erroHTTP(r));
    const j=await r.json();
    if(!j.rodando)throw new Error(j.erro||'O modo interativo do MT5 não iniciou.');
    if(!MT5VIEW_OPEN)return;
    MT5VIEW_MODE='interactive';
    MT5VIEW_PAUSED=false;
    ov.classList.add('interactive');
    mt5SetHint('');
    mt5SetMsg('',false);
    if(MT5VIEW_STATUS_TIMER)clearInterval(MT5VIEW_STATUS_TIMER);
    MT5VIEW_STATUS_TIMER=setInterval(atualizarStatusMt5,2000);
  }catch(e){
    /* Fallback seguro: visao em imagem (o MT5 continua rodando). */
    mt5SetMsg('Modo interativo indisponível; abrindo a visão em imagem...');
    try{
      await fetch('/api/mt5-interactive',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({acao:'parar'}),signal:AbortSignal.timeout(45000)});
    }catch{}
    await iniciarModoImagem('Visão em imagem (o modo interativo falhou: '+e.message+')',false);
  }
}

(function ligarVisaoMt5(){
  const ov=document.getElementById('mt5view');
  if(!ov)return;
  ov.addEventListener('click',async e=>{
    const b=e.target.closest('button[data-mt5a]'); if(!b)return;
    if(b.dataset.mt5a==='fechar'){ await pararVisaoMt5(); return; }
    if(b.dataset.mt5a==='operar'){
      b.disabled=true; const t=b.textContent; b.textContent='Abrindo...';
      await pararVisaoMt5();
      try{
        const r=await fetch('/api/mt5-window',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({acao:'mostrar'}),signal:AbortSignal.timeout(25000)});
        if(!r.ok)throw new Error(await erroHTTP(r));
        const j=await r.json();
        const mb=document.querySelector('#ctl [data-a=mt5-toggle]');
        if(mb&&j&&j.ok){mb.dataset.visivel=j.visivel?'1':'0';mb.textContent=j.visivel?'Ocultar MT5':'Mostrar MT5';}
      }catch(err){alert(err.message);}
      finally{b.disabled=false;b.textContent=t;}
    }
  });
  document.addEventListener('keydown',e=>{ if(e.key==='Escape'&&MT5VIEW_OPEN)pararVisaoMt5(); });
  window.addEventListener('pagehide',()=>{
    if(!MT5VIEW_OPEN)return;
    try{navigator.sendBeacon('/api/mt5-view',JSON.stringify({acao:'parar'}));}catch{}
    if(!mt5AcessoRemoto()){try{navigator.sendBeacon('/api/mt5-interactive',JSON.stringify({acao:'parar'}));}catch{}}
  });
  /* Se a pagina carregar de novo, nao deixa um modo orfao cobrindo o painel
     sem o overlay aberto. No remoto so a captura pode ser encerrada: o modo
     interativo pertence ao PC e nao deve ser derrubado por um celular. */
  if(mt5AcessoRemoto()){
    fetch('/api/mt5-view',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({acao:'parar'}),signal:AbortSignal.timeout(45000)}).catch(()=>{});
  }else{
    fetch('/api/mt5-interactive',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({acao:'parar'}),signal:AbortSignal.timeout(45000)}).catch(()=>{});
    fetch('/api/mt5-view',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({acao:'parar'}),signal:AbortSignal.timeout(45000)}).catch(()=>{});
  }
})();

async function load(){
  if(BUSY||SHUTTING_DOWN)return; BUSY=true;
  try{
    const response=await fetch('/api?t='+Date.now(),{signal:AbortSignal.timeout(15000),cache:'no-store'});
    if(response.status===401){location.reload();return;}
    if(!response.ok)throw new Error('Falha de atualizacao: HTTP '+response.status);
    const d=await response.json();
    let status=document.getElementById('refresh-status');
    if(!status){status=document.createElement('div');status.id='refresh-status';document.getElementById('ctl').before(status);}
    status.textContent='Atualizado: '+new Date().toLocaleTimeString();
    const grid=document.getElementById('grid');

    /* ---- controle ---- */
    const bt=d.bridge, ctl=document.getElementById('ctl');
    if(!ctl.dataset.ready){
      ctl.innerHTML='<b data-t></b><span style="color:#8b949e">IAs <b data-ia></b></span>'
        +'<span data-mem style="color:#8b949e"></span>'
        +'<span data-always class="browok" style="display:none">ponte sempre ligada</span>'
        +'<span data-risk style="display:none;color:#d29922;font-weight:700"></span>'
        +'<button data-mode="1" title="Com ON a ponte nao cai quando o navegador fecha ou entra em standby">Sempre ligada: ON</button>'
        +'<button class="stop" data-a="stop">Parar ponte</button>'
        +'<button class="go" data-a="start">Ligar ponte</button>'
        +'<button data-a="restart">Reiniciar ponte</button>'
        +'<button data-a="restart-all">Reiniciar robô</button>'
        +'<button class="go" data-a="mt5-view" title="Abrir o MetaTrader 5 real e interativo dentro do painel (mouse e teclado ativos)">Ver MT5</button>'
        +'<button data-a="mt5-toggle" title="Mostrar ou ocultar o MetaTrader 5 (o EA continua rodando)">Mostrar MT5</button>'
        +'<button class="stop" data-a="shutdown-all">Desligar tudo</button>';
      ctl.dataset.ready='1';
      if(mt5AcessoRemoto()){
        const tg=ctl.querySelector('[data-a=mt5-toggle]');
        if(tg)tg.style.display='none';
        const vb=ctl.querySelector('[data-a=mt5-view]');
        if(vb){
          vb.textContent='Ver MT5 ao vivo';
          vb.title='Ver o MetaTrader 5 ao vivo dentro do painel (visualização remota, atualiza sozinho)';
        }
      }
      ctl.onclick=async e=>{const b=e.target.closest('button');if(!b)return;
        if(b.dataset.a==='mt5-view'){ await abrirVisaoMt5(); return; }
        if(b.dataset.a==='mt5-toggle'){
          // 2026-11-01: se a visao ao vivo estiver aberta, para a visao de
          // verdade (nao so o overlay) antes de agir. Depois consulta o estado
          // real e envia uma acao explicita; "alternar" com rotulo atrasado
          // podia fazer o oposto do que o usuario queria.
          if(MT5VIEW_OPEN) await pararVisaoMt5();
          b.disabled=true;const t=b.textContent;b.textContent='...';
          try{
            const st=await fetch('/api/mt5-window',{method:'POST',headers:{'Content-Type':'application/json'},
              body:JSON.stringify({acao:'status'}),signal:AbortSignal.timeout(15000)}).then(r=>r.ok?r.json():null);
            const acao=(st&&st.ok&&st.visivel)?'ocultar':'mostrar';
            const r=await fetch('/api/mt5-window',{method:'POST',headers:{'Content-Type':'application/json'},
              body:JSON.stringify({acao}),signal:AbortSignal.timeout(25000)});
            if(!r.ok)throw new Error(await erroHTTP(r));
            const j=await r.json();
            b.dataset.visivel=j.visivel?'1':'0';
            b.textContent=j.visivel?'Ocultar MT5':'Mostrar MT5';
            b.title=j.visivel?'Ocultar o MT5 (o EA continua rodando)':'Mostrar o MT5';
            ctl.dataset.mt5checked=String(Date.now());
          }catch(e){alert(e.message);b.textContent=t;}
          finally{b.disabled=false;}
          return;
        }
        if(b.dataset.a==='shutdown-all'){
          const n=Number(ctl.dataset.abertas||0);
          if(n>0){alert('Há '+n+' posição(ões) aberta(s). Não desliguei para proteger o trade.');return;}
          if(!confirm('Desligar o robô e fechar TUDO?\\n\\nPonte, escala, MT5, Ollama e este painel serão encerrados.'))return;
        }
        if(b.dataset.a==='restart-all'&&!confirm('Reiniciar a ponte? A escala continua parada até a correção ser autorizada. O MT5 continua aberto.'))return;
        b.disabled=true;const t=b.textContent;b.textContent='...';
        try{
          if(b.dataset.mode!==undefined){
            const r=await fetch('/api/bridge-mode',{method:'POST',headers:{'Content-Type':'application/json'},
              body:JSON.stringify({alwaysOn:b.dataset.mode!=='1'}),signal:AbortSignal.timeout(15000)});
            if(!r.ok)throw new Error(await erroHTTP(r));
            await load();
          }else if(b.dataset.a==='shutdown-all'){
            const r=await fetch('/api/shutdown-all',{method:'POST',signal:AbortSignal.timeout(15000)});
            if(r.status===409){const j=await r.json().catch(()=>({}));throw new Error(j.message||'Há posição aberta. Não desliguei.');}
            if(!r.ok)throw new Error(await erroHTTP(r));
            SHUTTING_DOWN=true;
            showShutdownOverlay();
            return;
          }else if(b.dataset.a==='restart-all'){
            const r=await fetch('/api/restart-all',{method:'POST',signal:AbortSignal.timeout(30000)});
            if(!r.ok)throw new Error(await erroHTTP(r));
            setTimeout(()=>location.reload(),6000);
          }else{
            const r=await fetch('/api/'+b.dataset.a,{method:'POST',signal:AbortSignal.timeout(20000)});
            if(!r.ok)throw new Error(await erroHTTP(r));
            await load();
          }
        }catch(e){alert(e.message);}finally{b.disabled=false;b.textContent=t;}};
    }
    // 2026-10-31: mantem o rotulo do MT5 sincronizado mesmo se o estado mudar por fora.
    const mt5Btn=ctl.querySelector('[data-a=mt5-toggle]');
    if(mt5Btn&&!mt5Btn.disabled&&mt5Btn.style.display!=='none'&&(!ctl.dataset.mt5checked||Date.now()-Number(ctl.dataset.mt5checked)>15000)){
      // 2026-11-01: marca antes do fetch para nao disparar varias consultas
      // enquanto a resposta do PowerShell demora; o rotulo vem do estado real.
      ctl.dataset.mt5checked=String(Date.now());
      fetch('/api/mt5-window',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({acao:'status'}),signal:AbortSignal.timeout(15000)})
        .then(r=>r.ok?r.json():null).then(j=>{
          if(j&&j.ok&&!mt5Btn.disabled){
            mt5Btn.dataset.visivel=j.visivel?'1':'0';
            mt5Btn.textContent=j.visivel?'Ocultar MT5':'Mostrar MT5';
            mt5Btn.title=j.visivel?'Ocultar o MT5 (o EA continua rodando)':'Mostrar o MT5';
          }
        }).catch(()=>{});
    }
    setT(ctl,'[data-t]',(bt.running?'LIGADA':bt.starting?'LIGANDO...':'PARADA')+' · pid '+bt.pid+' · '+Math.floor(bt.uptime/60)+'min');
    setT(ctl,'[data-ia]','chronos='+bt.chronos+' timesfm='+bt.timesfm+' ollama='+bt.ollama);
    ctl.querySelector('[data-a=start]').style.display=(bt.running||bt.starting)?'none':'';
    ctl.querySelector('[data-a=stop]').style.display=bt.processAlive?'':'none';
    const modoBtn=ctl.querySelector('[data-mode]');
    if(modoBtn){
      const on=!!(d.browser&&d.browser.alwaysOn);
      modoBtn.dataset.mode=on?'1':'0';
      modoBtn.textContent='Sempre ligada: '+(on?'ON':'OFF');
      modoBtn.className=on?'go':'';
    }
    const alwaysBadge=ctl.querySelector('[data-always]');
    if(alwaysBadge)alwaysBadge.style.display=d.browser&&d.browser.alwaysOn?'':'none';

    // 2026-10-31: deixa claro por que "Desligar tudo" nao age com posicao aberta.
    const abertasAgora=(d.portfolio&&d.portfolio.openPositions)||0;
    ctl.dataset.abertas=String(abertasAgora);
    const riskBadge=ctl.querySelector('[data-risk]');
    if(riskBadge){
      riskBadge.style.display=abertasAgora>0?'':'none';
      riskBadge.textContent=abertasAgora>0?abertasAgora+' posição(ões) aberta(s) — Desligar tudo bloqueado':'';
    }
    const shutBtn=ctl.querySelector('[data-a=shutdown-all]');
    if(shutBtn)shutBtn.title=abertasAgora>0?'Bloqueado: há posição aberta':'Desliga ponte, escala, MT5, Ollama e o painel';

    /* ---- memoria e presenca do navegador (2026-10-15) ---- */
    const br=d.browser;
    setT(ctl,'[data-mem]','ponte '+(bt.rssMb||0)+' MB · painel '+(bt.panelRssMb||0)+' MB');
    let bs=ctl.querySelector('[data-brow]');
    if(bt.running&&br&&(br.connected||br.alwaysOn)){
      if(bs)bs.remove();
    }else{
      let txt='';
      if(bt.running)txt='';
      else if(bt.starting)txt='ponte subindo - aguardando heartbeat';
      else if(br&&br.alwaysOn)txt=br.manualStop?'ponte parada manualmente':'ponte parada - o modo sempre ligada vai religar';
      else if(!br||!br.seen)txt='aguardando navegador';
      else if(br.silentSec>=(br.graceSec||600))txt='ponte parada: sem navegador';
      else txt='ponte desliga em '+Math.floor((br.stopInSec||0)/60)+'min '+((br.stopInSec||0)%60)+'s';
      if(!txt){ if(bs)bs.remove(); }
      else {
        if(!bs){
          bs=document.createElement('div');
          bs.setAttribute('data-brow','');
          ctl.appendChild(bs);
        }
        bs.className='browwarn';
        setTxt(bs,txt);
      }
    }

    /* ---- carteira ---- */
    const w=d.portfolio;
    const cards=[
      ['Saldo', w.balance===null?'-':'$'+w.balance.toFixed(2), 'carteira'],
      ['Patrimonio', w.portfolio===null?'-':'$'+w.portfolio.toFixed(2), 'saldo + aberto'],
      ['Lucro aberto', M(w.openProfit), w.openPositions+' posicao(oes)'],
      ['Hoje', M(w.today), 'resultado do dia'],
      ['Total do robo', M(w.robotTotal), 'acumulado'],
      ['Win rate', w.winRate+'%', w.wins+'V / '+w.losses+'D'],
      ['Fechadas', w.closedCount, 'historico'],
      ['Saude', w.health+'/100', w.health>=70?'boa':w.health>=40?'atencao':'ruim']
    ];
    const wh=document.getElementById('wallet');
    if(!wh.dataset.ready){
      wh.innerHTML=cards.map((c,i)=>'<div class="w"><div class="lb">'+c[0]+'</div>'
        +'<div class="vl" data-w="'+i+'"></div><div class="sb">'+c[2]+'</div></div>').join('');
      wh.dataset.ready='1';
    }
    cards.forEach((c,i)=>{
      const el=wh.querySelector('[data-w="'+i+'"]');
      const v=i===1? (w.portfolio===null?'-':'$'+w.portfolio.toFixed(2)) : i===0? (w.balance===null?'-':'$'+w.balance.toFixed(2))
        : i===5? w.winRate+'%' : i===6? w.closedCount : i===7? w.health+'/100' : c[1];
      setTxt(el,v);
      setTxt(el.parentElement.querySelector('.sb'),c[2]);
      if([2,3,4].includes(i)) el.className='vl '+CL([w.openProfit,w.today,w.robotTotal][i-2]);
      else el.className='vl';
    });

    /* ---- cards por ativo ---- */
    for(const a of d.assets){
      if(!BUILT.has(a.symbol)){
        grid.insertAdjacentHTML('beforeend','<div class="card" data-sym="'+E(a.symbol)+'">'
          +'<div class="hd"><span class="sym">'+E(a.symbol)+'</span>'
          +'<span class="b WAIT" data-b>-</span><button data-pause>...</button><button data-close-list>Fechar posicao</button></div><div data-close-box></div><div data-body></div></div>');
        BUILT.add(a.symbol);
      }
      {
        const el=grid.querySelector('[data-sym="'+a.symbol+'"]');
        el._minds=a.minds.map(x=>'<div class="mind"><span class="mn">'+E(x.nome)+'</span>'
          +'<span class="ma" style="color:'+col(x.acao)+'">'+E(x.acao)+'</span>'
          +'<span class="mf">'+E(x.forca===null?'':x.forca)+'</span>'
          +'<span class="mm">'+E(x.motivo)+'</span></div>').join('');
        el._ai=a.ai.length?'<div class="ai">'+a.ai.map(v=>'<span class="vote"><b>'+v.n+'</b> B'+v.b+' S'+v.s+'</span>').join('')+'</div>':'';
        el._ev=a.evidence.map(x=>'<div class="ev '+(x.w>=0?'pos':'neg')+'"><span class="w">'+E((x.w>=0?'+':'')+x.w.toFixed(1))+'</span><span class="t">'+E(x.t)+'</span></div>').join('');
        el._rows=a.trades.map(x=>'<tr><td>'+E(x.t.slice(11,16))+'</td><td>'+E(x.side)+'</td><td>'+x.score.toFixed(0)
          +'</td><td>'+(x.pos===null?'-':x.pos)+'</td><td>'+x.lot+'</td><td class="'+x.res+'">'+M(x.pnl)+'</td><td>'+E(x.origin)+'</td></tr>').join('');
      }
      const el=grid.querySelector('[data-sym="'+a.symbol+'"]');
      const pause=el.querySelector('[data-pause]');
      el.querySelector('[data-close-list]').onclick=async function(){
        const box=el.querySelector('[data-close-box]');
        this.disabled=true;box.textContent='Consultando posicoes no MT5...';
        try{
          const r=await fetch('/api/close-positions?symbol='+encodeURIComponent(a.symbol),{signal:AbortSignal.timeout(30000)});
          const data=await r.json();if(!r.ok||!data.ok)throw new Error(data.message||'Falha na consulta');
          box.textContent=data.positions.length?'Selecione a posicao para fechar:':'Nenhuma posicao Phoenix aberta neste ativo.';
          for(const p of data.positions){
            const button=document.createElement('button');
            button.textContent='Fechar #'+p.ticket+' '+p.side+' '+p.volume+' lote ('+M(p.profit)+')';
            button.onclick=async()=>{
              button.disabled=true;button.textContent='Fechando #'+p.ticket+'...';
              try{
                const response=await fetch('/api/close-position',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({symbol:a.symbol,ticket:p.ticket}),signal:AbortSignal.timeout(30000)});
                const result=await response.json();
                if(!response.ok||!result.closed)throw new Error(result.message||'Fechamento nao confirmado');
                button.textContent='Fechada #'+p.ticket;await load();
              }catch(error){button.textContent=error.message+' — consulte novamente';}
            };
            box.appendChild(button);
          }
        }catch(error){box.textContent=error.message;}finally{this.disabled=false;}
      };
      const paused=d.pausedAssets&&d.pausedAssets[a.symbol]===true;
      pause.textContent=paused?'Retomar entradas':'Pausar entradas';
      pause.title=paused?'Novas entradas pausadas; posicoes abertas continuam geridas':'Pausar apenas novas entradas deste ativo';
      pause.onclick=async()=>{
        pause.disabled=true;
        try{
          const r=await fetch('/api/asset-pause',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({symbol:a.symbol,paused:!paused}),signal:AbortSignal.timeout(15000)});
          if(!r.ok)throw new Error('Nao foi possivel alterar pausa: HTTP '+r.status);
          await load();
        }catch(e){alert(e.message);}finally{pause.disabled=false;}
      };
      const sig=JSON.stringify([a,paused,a.action,a.confidence,a.buy,a.sell,a.margin,a.regime,a.regDir,a.regConf,
        a.chanPos,a.quality,a.qualityScore,a.riskLevel,a.riskLot,a.riskCtx,a.age,a.block,a.blockSide,a.blockSum,
        a.advice,a.pos.has,a.pos.dir,a.pos.lot,a.pos.entry,a.pos.stop,a.pos.points,a.pos.ageMin,
        a.minds.map(m=>m.acao+m.forca).join(''),a.ai.map(v=>v.b+v.s).join(''),
        a.evidence.map(e=>e.w+':'+e.t).join('|'),a.trades.map(t=>t.t+t.pnl+t.origin).join('|')]);
      if(lastHash.get(a.symbol)===sig)continue;
      lastHash.set(a.symbol,sig);

      const b=el.querySelector('[data-b]');
      b.className='b '+(a.aguardando?'WAIT':ac(a.action));
      setTxt(b,paused?'ENTRADAS PAUSADAS':a.aguardando?'aguardando':a.action+' · '+a.confidence);

      const old=el.querySelector('.block');
      const on=a.action==='WAIT'&&(a.block||a.blockSum||a.shortReason);
      if(on){
        const h='<div class="block"><div class="lb" style="margin-bottom:7px">Por que a entrada esta bloqueada</div>'
          +(a.block?'<span class="code">'+E(a.block)+(a.blockSide?' · '+E(a.blockSide):'')+'</span>':'')
          +'<div class="why">'+E(a.blockSum||a.shortReason)+'</div></div>';
        if(old)old.outerHTML=h;else el.querySelector('.hd').insertAdjacentHTML('afterend',h);
      } else if(old)old.remove();

      el.querySelector('[data-body]').innerHTML=''
       +'<div class="sec"><div class="scores">'
       +  '<div class="sb"><span class="lb">Scores</span><span>BUY <b class="g">'+a.buy+'</b> · SELL <b class="r">'+a.sell+'</b> · margem <b>'+a.margin+'</b></span>'
       +  '<div class="sbar"><div style="width:'+Math.min(a.buy,100)+'%;background:#238636">'+a.buy+'</div>'
       +  '<div style="width:'+Math.min(a.sell,100)+'%;background:#da3633">'+a.sell+'</div></div></div>'
       +  '<div class="sb">'
       +   kvHtml('Regime',E(a.regime)+' · '+E(a.regDir)+' ('+a.regConf+')')
       +   kvHtml('Pos no canal',a.chanPos===null?'-':a.chanPos)
       +   kvHtml('Qualidade',E(a.quality)+' '+a.qualityScore)
       +   kvHtml('Risco banca',E(a.riskLevel)+(a.riskLot?' · lote x'+a.riskLot:''))
       +   kvHtml('Frescor',a.age===null?'-':a.age+'s')
       +  '</div></div>'
       + (a.riskCtx?'<div class="warn">'+E(a.riskCtx)+'</div>':'')
       + (a.advice?'<div class="'+(/SAIR|FECHAR/.test(a.advice)?'bad':'ok')+'"><b>ADVICE:</b> '+E(a.advice)+'</div>':'')
       +'</div>'
       + (a.pos.has?'<div class="sec"><div class="pbox"><b>'+E(a.pos.dir)+' '+a.pos.lot+'</b> @ '+a.pos.entry+' · SL '+a.pos.stop+' · '+a.pos.ageMin+' min'
       +  '<div>P/L <b style="color:'+(a.pos.points>=0?'#3fb950':'#f85149')+'">'+(a.pos.points>=0?'+':'')+a.pos.points+' pts</b></div></div></div>':'')
       + (el._minds?'<div class="sec"><span class="lb">Cerebros ('+a.minds.length+')</span>'+el._minds+'</div>':'')
       + (el._ai?'<div class="sec"><span class="lb">Votos das IAs</span>'+el._ai+'</div>':'')
       + (el._ev?'<div class="sec"><span class="lb">Composicao do score ('+a.evidence.length+')</span>'+el._ev+'</div>':'')
       +'<div class="sec"><span class="lb">Operacoes de hoje · '+a.stats.total+' · '+a.stats.wins+'V '+a.stats.losses+'D · '+a.stats.wr+'% · <b class="'+CL(a.stats.pnl)+'">'+M(a.stats.pnl)+'</b></span>'
       +'<table><tr><th>Hora</th><th>Lado</th><th>Score</th><th>Pos</th><th>Lote</th><th>P/L</th><th>Fechou por</th></tr>'+el._rows+'</table></div>';
    }
    /* ---- secoes na mesma rolagem (organizacao anterior as abas) ---- */
    renderAlerta(d);
    renderPosicoes(d);
    renderHist(d);
    renderEff(d);
    renderMem(d);
    renderCfg(d);
    renderLive(d);
    renderRemoto(d);
  }catch(e){
      // 2026-10-15: este catch escondia erro de render. Um ReferenceError no
      // renderLive deixava o bloco vazio e o console limpo - parecia "ainda nao
      // tem dado", nao "quebrou". Agora aparece na tela e no console.
      console.error('render erro:', e);
      const alvo=document.getElementById('livebox');
      if(alvo&&!alvo.innerHTML)
        alvo.innerHTML='<div class="psem" style="color:#f85149">erro ao montar a tela: '+E(e.message)+'</div>';
      const status=document.getElementById('refresh-status');
      if(status)status.textContent='Atualizacao interrompida: '+e.message+' — tentando novamente';
  }
  finally{BUSY=false}
}
/* --------- alarme: tendencia vista e nao operada --------- */
let ALERTA_KEY='';
function renderAlerta(d){
  const box=document.getElementById('alerta');
  if(!box)return;
  const linhas=(d.assets||[]).filter(a=>a.alerta).map(a=>
    '<div class="chaseal"><b>ALERTA &middot; '+E(String(a.symbol).replace('USDm',''))+
    ' preso na tendencia</b><br>'+E(a.alerta.texto)+
    '<span class="m">pos no canal '+(a.alerta.pos===null?'-':a.alerta.pos)+
    ' &middot; regime '+E(a.alerta.regime||'-')+
    ' &middot; liberacao de tendencia '+(a.alerta.release?'ATIVA':'inativa')+
    ' &middot; '+E((a.alerta.at||'').slice(11,19))+'</span></div>');
  const html=linhas.join('');
  if(ALERTA_KEY===html)return;
  ALERTA_KEY=html;
  box.innerHTML=html;
}
/* --------- posicoes em aberto, no topo da aba Robo --------- */
let posKey='';
function renderPosicoes(d){
  const box=document.getElementById('posbox');
  const ps=d.posicoes||[];
  if(!ps.length){
    if(box.innerHTML)box.innerHTML='';
    posKey='';
    return;
  }
  const k=JSON.stringify(ps.map(p=>[p.symbol,p.lot,p.entry,p.price,p.stop,p.target,
    p.pontos,p.dinheiro,p.minutos,p.progresso,p.advice]));
  if(k===posKey)return;
  posKey=k;
  const tot=ps.reduce((a,p)=>a+p.dinheiro,0);
  box.innerHTML=
    '<div class="pbox"><span class="plab">Operacoes em aberto ('+ps.length+')'
    +(ps.length>1?' &nbsp;·&nbsp; total '+M(tot):'')+'</span>'
    +'<div class="pgrid">'+ps.map(p=>{
      const st=/SAIR|FECHAR/.test(p.advice)?'ruim':/MANTER|SEGURAR/.test(p.advice)?'bom':'meio';
      const prog=p.progresso===null?0:p.progresso;
      // escala do medidor: -1R (no stop) a +1,5R; zona de risco e a esquerda
      const esc=pos=>Math.max(0,Math.min(100,(pos+1)/2.5*100));
      const larg=Math.abs(prog)>0.001?Math.max(2,Math.min(esc(prog)-esc(0),50)):0;
      const regioes=(p.target&&p.riskPreco>0)
        ? '<div class="pzone" style="left:0;width:'+esc(0).toFixed(1)+'%"></div>'
          +'<div class="pzone" style="left:'+esc(0).toFixed(1)+'%;right:0"></div>'
          +'<div class="pmark" style="left:'+esc(0).toFixed(1)+'%"></div>' : '';
      const fill=prog>=0
        ? '<div class="pfill pos" style="left:50%;width:'+larg.toFixed(1)+'%"></div>'
        : '<div class="pfill neg" style="right:50%;width:'+larg.toFixed(1)+'%"></div>';
      const num=v=>v===null||v===undefined?'-':v;
      return '<div class="pcard '+(p.side==='BUY'?'BUY':'SELL')+'">'
       +'<div class="ptop"><span class="pativo">'+E(p.symbol)+'</span>'
       +'<span class="plado '+p.side+'">'+E(p.side)+' '+p.lot+'</span>'
       +'<span class="ppl '+(p.dinheiro>=0?'g':'r')+'">'+M(p.dinheiro)+'</span></div>'
       +'<div class="pk">'
       +  '<span>Entrada</span><span>'+num(p.entry)+'</span>'
       +  '<span>Preco agora</span><span>'+num(p.price)+'</span>'
       +  '<span>Stop</span><span>'+num(p.stop)+'</span>'
       +  '<span>Alvo</span><span>'+(p.target?num(p.target):'sem alvo')+'</span>'
       +  '<span>Resultado</span><span class="'+(p.pontos>=0?'g':'r')+'">'
       +     (p.pontos>=0?'+':'')+p.pontos+' pts</span>'
       +  '<span>Aberta ha</span><span>'+(p.minutos>=60?Math.floor(p.minutos/60)+'h'+(p.minutos%60)+'m':p.minutos+' min')+'</span>'
       +  (p.rAtual!==null?'<span>Falta p/ stop</span><span class="r">'+Math.abs(p.rAtual).toFixed(2)+'R</span>':'')
       +  (p.rreward!==null?'<span>Alvo vs risco</span><span class="g">'+p.rreward.toFixed(2)+' : 1</span>':'')
       +'</div>'
       +'<div class="ptrack">'+regioes+fill+'</div>'
       +'<div class="pfoot"><span>0R (entrada)</span>'
       +'<span>'+(p.progresso!==null?(p.progresso>=0?'+':'')+p.progresso.toFixed(2)+'R de progresso':'sem stop calculavel')+'</span>'
       +'<span>'+(p.rrisk!==undefined&&p.riskPreco>0?'risco '+p.riskPreco:'')+'</span></div>'
       +'<div class="pfoot"><span>IA: '+E(p.aiAction||'-')+(p.aiConf?' ('+p.aiConf+')':'')+'</span>'
       +'<span>origem: '+E(p.origem||'-')+'</span></div>'
       +(p.advice?'<div class="padv '+st+'">'+E(p.advice)+'</div>':'')
       +'</div>';
    }).join('')+'</div></div>';
}
/* --------- total ao vivo + fita de operacoes --------- */
let liveKey='', liveVistos=new Set();
function renderLive(d){
  const w=d.portfolio, t=w.tape||{itens:[],total:0,soma:0,wins:0,losses:0,brancas:0,
    maiorGanho:0,maiorPerda:0,porOrigem:{}};
  const aberto=w.openProfit||0;
  const hoje=w.today||0;
  const total=hoje+aberto;
  const cl=v=>v>=0?'g':'r';
  const key=JSON.stringify([hoje,aberto,w.balance,t.total,
    t.itens.slice(0,12).map(x=>[x.t,x.symbol,x.pnl,x.acumulado])]);
  if(key===liveKey)return;
  liveKey=key;

  // marca o que ja foi visto nesta sessao do navegador (evita piscar a cada render)
  for(const it of t.itens) liveVistos.add(it.t+'|'+it.symbol);
  const origemTop=Object.entries(t.porOrigem).sort((a,b)=>b[1]-a[1]).slice(0,3);

  document.getElementById('livebox').innerHTML=
    '<div class="live">'
    +'<div class="livegrid3">'
    +  '<div class="livebig"><div class="livetitle">Em aberto agora</div>'
    +    '<div class="livenum '+cl(aberto)+'">'+M(aberto)+'</div>'
    +    '<div class="livesub">'+(w.openPositions||0)+' posicao(oes) em andamento</div></div>'
    +  '<div class="livebig"><div class="livetitle">Fechado hoje</div>'
    +    '<div class="livenum '+cl(hoje)+'">'+M(hoje)+'</div>'
    +    '<div class="livesub">'+t.total+' operacoes · '+t.wins+'V / '+t.losses+'D</div></div>'
    +  '<div class="livebig"><div class="livetitle">Patrimonio</div>'
    +    '<div class="livenum">$'+(w.portfolio??0).toFixed(2)+'</div>'
    +    '<div class="livesub">saldo $'+(w.balance??0).toFixed(2)+'</div></div>'
    +'</div>'
    +'<div class="livegrid">'
    +  '<div class="livecell"><div class="lb">Resultado do dia</div><div class="vl '+cl(hoje)+'">'+M(hoje)+'</div></div>'
    +  '<div class="livecell"><div class="lb">Em aberto</div><div class="vl '+cl(aberto)+'">'+M(aberto)+'</div></div>'
    +  '<div class="livecell"><div class="lb">Melhor do dia</div><div class="vl g">'+M(t.maiorGanho)+'</div></div>'
    +  '<div class="livecell"><div class="lb">Pior do dia</div><div class="vl r">'+M(t.maiorPerda)+'</div></div>'
    +  '<div class="livecell"><div class="lb">Acertos hoje</div><div class="vl">'+t.wins+'V '+t.losses+'D</div></div>'
    +  '<div class="livecell"><div class="lb">Patrimonio</div><div class="vl">$'+(w.portfolio??0).toFixed(2)+'</div></div>'
    +'</div>'
    +'<div class="livehd" style="border-top:1px solid #21262d">'
    +  '<div class="livetitle">Fita de operacoes - hoje</div>'
    +  '<div class="livesub">'+origemTop.map(([k,n])=>E(k)+' x'+n).join(' | ')+'</div></div>'
    +'<div class="tapehd"><span>Hora</span><span>Ativo</span><span>Lado</span><span>Lote</span>'
    +  '<span>Fechou por</span><span class="tp">Resultado</span></div>'
    +'<div class="tape">'
    +  (t.itens.length ? t.itens.slice(0,25).map(function(x,i){
         // array + join, sem encadear '+' com ternario - precedencia de operador
         // ja produziu class="trowNaN novo" uma vez e o bug nao aparece no --check
         return [
           '<div class="trow' + (i===0 ? ' novo' : '') + '">',
           '<span class="tt">' + E(String(x.t).slice(11,16)) + '</span>',
           '<span class="ts">' + E(String(x.symbol).replace('USDm','')) + '</span>',
           '<span class="td ' + E(x.side) + '">' + E(x.side) + '</span>',
           '<span class="tl">' + x.lot + '</span>',
           '<span class="tr">' + E(x.origem) + '</span>',
           '<span class="tp ' + cl(x.pnl) + '">' + M(x.pnl) + '</span>',
           '</div>'
         ].join('');
       }).join('')
      : '<div class="psem" style="margin:14px 18px">Nenhuma operacao fechada hoje</div>')
    +'</div></div>';
}
/* --------- aviso de acesso remoto / celular conectado --------- */
let remKey='';
function renderRemoto(d){
  const ts=d.tailscale||{};
  const alvo=document.getElementById('livebox');
  if(!alvo)return;
  let antigo=alvo.querySelector('.remoto');
  const chave=[ts.logado,ts.celular,ts.celularNome,ts.celularIp,ts.erro].join('|');
  if(chave===remKey&&antigo)return;
  remKey=chave;
  if(antigo)antigo.remove();

  let txt='', classe='remwarn';
  if(ts.celular){
    classe='remok';
    txt='celular conectado: <b>'+E(ts.celularNome||'celular')+'</b>'
      +(ts.celularIp?' · '+E(ts.celularIp):'')
      +' — a ponte fica ligada mesmo com o PC fechado';
  } else if(ts.logado){
    txt='Tailscale ativo · nenhum celular conectado agora'
      +' — se fechar o navegador por 15 min, a ponte desliga';
  } else if(ts.urlLogin){
    txt='Tailscale deslogado — <a href="'+E(ts.urlLogin)+'" target="_blank" rel="noopener">entrar</a>'
      +' para poder acessar pelo celular';
  } else {
    txt='Tailscale: '+E(ts.erro||'indisponivel')+' — acesso pelo celular desligado';
  }
  const div=document.createElement('div');
  div.className='remoto '+classe;
  div.innerHTML=txt;
  alvo.insertBefore(div, alvo.firstChild);
}
function kvHtml(k,v){return '<div class="kv"><span>'+E(k)+'</span><span>'+v+'</span></div>'}
function setTxt(el,t){if(el&&el.textContent!==t)el.textContent=t}
function setT(r,s,t){setTxt(r.querySelector(s),t)}

/* --------- secoes na mesma rolagem (organizacao anterior as abas) --------- */
function card(titulo,corpo){
  return '<div class="card"><div class="hd"><span class="sym">'+E(titulo)+'</span></div>'
       +'<div class="sec">'+corpo+'</div></div>';
}
// barra com escala relativa ao maior valor absoluto da lista
function barras(itens){
  const max=Math.max(1,...itens.map(x=>Math.abs(x.v)));
  return '<div class="bars">'+itens.map(x=>
    '<div class="barrow"><span class="barname">'+E(x.n)+'</span>'
    +'<div class="bartrack"><div class="barfill '+(x.v>=0?'pos':'neg')+'" style="width:'
    +(Math.abs(x.v)/max*50).toFixed(1)+'%"></div></div>'
    +'<span class="barval '+(x.v>=0?'g':'r')+'">'+M(x.v)+'</span></div>').join('')+'</div>';
}
function renderHist(d){
  const w=d.portfolio;
  const hk=JSON.stringify([w.bySymbol,w.byMonth,w.lastDays,w.firstDay,w.lastDay]);
  if(hk===HIST_KEY)return;
  const simbolos=Object.keys(w.bySymbol||{}).map(s=>({n:s,v:w.bySymbol[s].pnl,t:w.bySymbol[s]}));
  const meses=Object.keys(w.byMonth||{}).sort().reverse().map(m=>({n:m,v:w.byMonth[m].pnl}));
  const dias=w.lastDays||[];
  const maxD=Math.max(1,...dias.map(x=>Math.abs(x.pnl)));
  let m='';
  m+=card('Lucro por ativo (tudo)',
    kvHtml('Periodo',E(w.firstDay||'-')+' ate '+E(w.lastDay||'-'))
   +barras(simbolos)
   +'<div style="margin-top:10px">'+simbolos.map(x=>kvHtml(x.n,
       x.t.trades+' ops · '+x.t.wins+'V/'+x.t.losses+'D · '+x.t.wr+'%')).join('')+'</div>');
  m+=card('Resumo mensal', meses.length?barras(meses):'<div class="full">sem dados</div>');
  m+=card('Ultimos '+dias.length+' dias',
    '<div class="days">'+dias.map(x=>'<div class="day '+(x.pnl>=0?'pos':'neg')+'" style="height:'
      +Math.max(6,Math.abs(x.pnl)/maxD*70).toFixed(0)+'px" title="'+x.day+' '+M(x.pnl)+'"></div>').join('')+'</div>'
     +'<div class="daylbl">'+dias.map(x=>'<div>'+E(x.day.slice(8))+'/'+E(x.day.slice(5,7))+'</div>').join('')+'</div>'
     +'<div style="margin-top:10px">'+kvHtml('Melhor dia',melhor(dias,true))
     +kvHtml('Pior dia',melhor(dias,false))
     +kvHtml('Dias com operacao',dias.filter(x=>x.trades>0).length)+'</div>');
  document.getElementById('aba-hist').innerHTML=m;
  HIST_KEY=hk;
}
function melhor(dias, max){
  if(!dias.length) return '-';
  const c=melhorDia(dias,max); if(!c) return '-';
  return E(c.day)+' · '+M(c.pnl)+' ('+c.trades+')';
}
function melhorDia(dias,max){
  let b=null;
  for(const x of dias){ if(max? x.pnl>0:x.pnl<0){ if(!b || (max? x.pnl>b.pnl : x.pnl<b.pnl)) b=x; } }
  return b;
}
/* --------- aba eficiencia (veio do /api/trade-efficiency do painel antigo) --------- */
function renderEff(d){
  const e=d.efficiency||{};
  const alvo=document.getElementById('aba-eff');
  const ek=JSON.stringify(e);
  if(ek===EFF_KEY)return;
  if(e.erro){ alvo.innerHTML=card('Eficiencia','<div class="bad">'+E(e.erro)+'</div>'); EFF_KEY=ek; return; }
  const t=e.total||{};
  const r2s=v=>v===null||v===undefined?'-':(v>=0?'+':'')+Number(v).toFixed(2)+'R';
  const pct=n=>t.events?Math.round(100*n/t.events):0;

  let m='';
  m+=card('Resumo dos fechamentos',
      kvHtml('Eventos analisados',t.events||0)
     +kvHtml('Com metricas MFE/MAE',(t.measured||0)+' (sem: '+(t.missing||0)+')')
     +kvHtml('Resultado',M(t.result||0))
     +kvHtml('Ganhos / Perdas',(t.wins||0)+'V / '+(t.losses||0)+'D')
     +kvHtml('Fechados no stop',(t.stopLossExits||0)+' ('+pct(t.stopLossExits||0)+'%)')
     +kvHtml('<b>Perdas sem avanco (&lt; 0,25R)</b>','<b class="r">'+(t.lossesLittleAdvance||0)+' ('+pct(t.lossesLittleAdvance||0)+'%)</b>')
     +kvHtml('Perdas apos avanco >= 1R',(t.lossesAfterAdvance||0)+' ('+pct(t.lossesAfterAdvance||0)+'%)')
     +'<div style="height:12px"></div>'
     +kvHtml('MFE medio',r2s(t.meanMfeR===undefined?null:t.meanMfeR))
     +kvHtml('MAE medio',r2s(t.meanMaeR===undefined?null:t.meanMaeR))
     +kvHtml('<b>Devolucao media (giveback)</b>','<b class="r">'+r2s(t.meanGivebackR===undefined?null:t.meanGivebackR)+'</b>')
     +'<div class="full" style="margin-top:10px">MFE/MAE sao preco em multiplos do risco inicial (R), nao dinheiro. '
     +'Horarios do servidor MT5. Resultados vem do arquivo de saidas, sem reconciliacao de custos.</div>');

  const diag=(e.diagnosticos||[]).map(x=>({n:x.nome,v:x.n}));
  const maxD=Math.max(1,...diag.map(x=>x.v));
  m+=card('Como cada trade terminou',
    '<div class="bars">'+diag.map(x=>
      '<div class="barrow"><span class="barname" style="width:auto">'+E(x.nome)+'</span>'
      +'<div class="bartrack"><div class="barfill '+(/Ganho/.test(x.nome)?'pos':'neg')+'" style="width:'
      +(x.v/maxD*100).toFixed(1)+'%"></div></div>'
      +'<span class="barval">'+x.v+'</span></div>').join('')+'</div>'
    +'<div class="warn" style="margin-top:12px">O bloco grande em vermelho e o alvo: trades que entraram e '
    +'ja foram contra, sem chegar a 0,25R de avanco. Sao os candidatos naturais a corte na entrada.</div>');

  m+=card('Por ativo',
    '<table><tr><th>Ativo</th><th>Ops</th><th>P/L</th><th>MFE</th><th>MAE</th><th>Giveback</th><th>Sem avanco</th></tr>'
    +(e.porAtivo||[]).map(a=>'<tr><td>'+E(a.symbol)+'</td><td>'+a.trades+'</td>'
      +'<td class="'+CL(a.pnl)+'">'+M(a.pnl)+'</td>'
      +'<td>'+r2s(a.mfeR)+'</td><td>'+r2s(a.maeR)+'</td>'
      +'<td class="r">'+r2s(a.givebackR)+'</td>'
      +'<td class="'+(a.semAvanco?'r':'')+'">'+a.semAvanco+'</td></tr>').join('')+'</table>');

  m+=card('Ultimos '+((e.recent||[]).length)+' fechamentos',
    '<div style="overflow-x:auto"><table><tr><th>Fecha</th><th>Ativo</th><th>Lado</th><th>Resultado</th>'
    +'<th>MFE</th><th>MAE</th><th>Giveback</th><th>Diagnostico</th></tr>'
    +(e.recent||[]).map(x=>'<tr><td>'+E(String(x.closed).slice(5,16))+'</td><td>'+E(String(x.symbol).replace('USDm',''))+'</td>'
      +'<td>'+E(x.direction)+'</td><td class="'+CL(x.result)+'">'+M(x.result)+'</td>'
      +'<td>'+r2s(x.mfeR)+'</td><td>'+r2s(x.maeR)+'</td><td class="r">'+r2s(x.givebackR)+'</td>'
      +'<td style="font-size:12px;color:#a8b3bd">'+E(x.diagnosis)+'</td></tr>').join('')+'</table></div>'
    +(e.truncado?'<div class="warn">Lista truncada em 500 eventos pelo modulo de eficiencia.</div>':''));

  alvo.innerHTML=m;
  EFF_KEY=ek;
}
function renderMem(d){
  const list=d.memories||[];
  const mk=JSON.stringify(list);
  if(mk===MEM_KEY)return;
  document.getElementById('aba-mem').innerHTML=list.map(m=>
    card(m.symbol, '<div class="full">'+E(m.note||'sem memoria registrada')+'</div>'
      +kvHtml('Ultima atualizacao',m.age===null?'-':m.age+'s'))
  ).join('');
  MEM_KEY=mk;
}
function renderCfg(d){
  const s=d.settings||[];
  const ck=JSON.stringify(s);
  if(ck===CFG_KEY)return;
  if(!s.length){
    document.getElementById('aba-cfg').innerHTML=
      card('Configuracoes','<div class="full">nenhum hot config encontrado</div>');
    CFG_KEY=ck;
    return;
  }
  const aviso='<div class="warn" style="margin-top:10px">Somente leitura. Para mudar, pedir no chat'
    +' (o hot config so muda com backup).</div>';
  const html=s.map(g=>{
    const linhas=g.itens.map(i=>kvHtml(E(i.k),E(String(i.v)))).join('');
    return card(g.symbol,'<div style="font-size:13px">'+linhas+'</div>'+aviso);
  }).join('');
  document.getElementById('aba-cfg').innerHTML=html;
  CFG_KEY=ck;
}
/* ---------- guarda de RAM do Ollama (2026-11-06) ---------- */
async function guardTick(){
  const box=document.getElementById('guardbox');
  if(!box)return;
  try{
    const r=await fetch('/api/guard?t='+Date.now(),{cache:'no-store',signal:AbortSignal.timeout(12000)});
    if(!r.ok)throw new Error('HTTP '+r.status);
    const g=await r.json();
    const ram=document.getElementById('guard-ram');
    const sub=document.getElementById('guard-sub');
    const dot=document.getElementById('guard-dot');
    const lim=Number(g.limiteMb||1600);
    const mb=(g.runner&&Number.isFinite(Number(g.runner.mb)))?Number(g.runner.mb):null;
    const mbTxt=(mb===null?'--':String(mb))+' MB / '+lim+' MB';
    box.classList.remove('ok','warn','hot');
    if(g.estado==='ok'){
      box.classList.add('ok');if(dot)dot.style.background='#3fb950';
      if(ram)ram.textContent=mbTxt;
      if(sub)sub.textContent='guarda ativo - checagem a cada '+(g.intervaloMin||10)+' min';
    }else if(g.estado==='acima'){
      box.classList.add('hot');if(dot)dot.style.background='#f85149';
      if(ram)ram.textContent=mbTxt;
      if(sub)sub.textContent='acima do limite - limpa quando nao houver operacao';
    }else if(g.estado==='sem_runner'){
      box.classList.add('warn');if(dot)dot.style.background='#d29922';
      if(ram)ram.textContent='0 MB / '+lim+' MB';
      if(sub)sub.textContent='modelo descarregado - a ponte recarrega na proxima decisao';
    }else{
      if(dot)dot.style.background='#6e7681';
      if(ram)ram.textContent='-- / '+lim+' MB';
      if(sub)sub.textContent=g.ativo?'guarda inativo (robo parado)':'guarda desligado';
    }
    if(g.ultimaAcao&&g.ultimaAcao.em&&sub){
      const t=new Date(g.ultimaAcao.em).toLocaleTimeString();
      sub.textContent+=' - ultima limpeza '+t;
    }
  }catch(e){
    const sub=document.getElementById('guard-sub');
    if(sub)sub.textContent='sem resposta do guarda';
  }
}
guardTick();setInterval(guardTick,30000);
load();setInterval(load,1000);
// 2026-10-22: conexao viva com o painel; mantem a ponte ligada mesmo com a aba
// em segundo plano (o EventSource nao sofre o throttle do setInterval).
try{window.__phxEvents=new EventSource('/events');window.__phxEvents.addEventListener('reload',function(){location.reload();});}catch(e){}
// Service Worker desabilitado para evitar cache de versao antiga
// if('serviceWorker' in navigator){
//   navigator.serviceWorker.register('/sw.js').catch(()=>{});
// }
</script></body></html>`;

/* ---------------------------------------------------------------- server */
const parseCookies = (h = "") => Object.fromEntries(
  h.split(";").map((c) => c.trim()).filter(Boolean).map((c) => {
    const i = c.indexOf("=");
    return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))];
  })
);

http.createServer(async (req, res) => {
  try {
    await handleRequest(req, res);
  } catch (e) {
    crashLog("erro-em-request " + (req.url || ""), e);
    try {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ erro: String(e && e.message ? e.message : e) }));
    } catch {}
  }
}).listen(PORT, "0.0.0.0", () => {
  console.log(`Ponte Principal: http://127.0.0.1:${PORT}`);
  // Guarda de RAM do Ollama: roda dentro do painel e so age com o robo saudavel.
  startOllamaRamGuard();
});

/* ------------- abertura automatica da aba do painel (2026-10-24) -------------
 * Pedido do usuario: quando o painel sobe (fechou tudo e abriu de novo, restart
 * do PC, restart do painel), a aba do painel deve voltar a abrir no navegador
 * sozinha. Regra para manter SEMPRE apenas 1 aba:
 *  - so abre se NENHUMA aba esta ligada: sem cliente SSE e sem nenhuma leitura
 *    /api desde a subida (aba antiga, sem /events, polla /api e ja marca
 *    presenca em markBrowserSeen);
 *  - com aba viva, o EventSource dela reconecta sozinho apos o restart do
 *    painel; abrir outra seria aba duplicada.
 * Roda 5s apos o listen: cedo o bastante para a aba chegar antes da carencia
 * de 15 min do watchdog (evita o ciclo religa / ponte DESLIGADA na subida). */
function abrirAbaPainelSeNinguem(motivo) {
  // 2026-10-29: no Painel Dedicado a janela propria ja e a interface. Nao abrir
  // uma aba extra no navegador padrao (o supervisor define esta variavel).
  if (process.env.PHOENIX_NO_BROWSER_TAB === "1") return false;
  // 2026-10-24: no Linux (nuvem) nao existe cmd.exe. Sem esta guarda o spawn
  // emitia erro sem listener e derrubava o painel 5s depois de subir.
  if (process.platform !== "win32") return false;
  if (sseClients.size > 0 || browserVistoNaSubida) return false;
  const url = `http://127.0.0.1:${PORT}/`;
  wdLog(`${motivo}: nenhuma aba do painel conectada - abrindo ${url} no navegador`);
  try {
    const child = spawn(process.env.ComSpec || "cmd.exe", ["/c", "start", "", url], {
      detached: true, windowsHide: true, stdio: "ignore"
    });
    child.on("error", (e) => {
      wdLog(`${motivo}: falha ao abrir navegador: ${e && e.message ? e.message : e}`);
    });
    child.unref();
    return true;
  } catch (e) {
    wdLog(`${motivo}: falha ao abrir navegador: ${e && e.message ? e.message : e}`);
    return false;
  }
}
setTimeout(() => { abrirAbaPainelSeNinguem("subida do painel"); }, 5000).unref();

async function handleRequest(req, res) {
  const url = req.url || "/";
  const cookies = parseCookies(req.headers.cookie || "");
  const authed = !PASSWORD || sessaoValida(cookies.phx);

  // --- PWA: manifest, service worker e icones (publicos) ---
  if (url === "/manifest.webmanifest") {
    res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache" });
    return res.end(JSON.stringify(MANIFEST));
  }
  if (url === "/sw.js") {
    // Service Worker desabilitado - evitando cache no navegador
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("sw desabilitado");
  }
  if (url.startsWith("/icone-") && url.endsWith(".png")) {
    const arquivo = path.join(ICON_DIR, path.basename(url));
    try {
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800" });
      return res.end(fs.readFileSync(arquivo));
    } catch {
      res.writeHead(404);
      return res.end("icone nao encontrado");
    }
  }

  if (url === "/login" && req.method === "POST") {
    let body = "";
    for await (const c of req) body += c;
    let ok = false;
    try { ok = (JSON.parse(body).p || "") === PASSWORD; } catch {}
    if (ok) {
      const maxAge = SESSION_DAYS * 86400;
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": `phx=${emitirSessao()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`,
      });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(401, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: false }));
  }

  if (!authed) {
    if (url.startsWith("/api")) { res.writeHead(401); return res.end("{}"); }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(LOGIN);
  }

  // 2026-10-29: qualquer chamada autenticada da API conta como presenca do
  // navegador. Principalmente o POST de restart: antes ele matava e subia a
  // ponte, e o watchdog matava a ponte nova 2-3s depois porque a ultima
  // presenca era antiga (foi o que aconteceu em 29/10 09:24).
  if (url.startsWith("/api")) markBrowserSeen();

  // 2026-10-22: presenca do navegador por conexao viva (SSE). Diferente do
  // setInterval da pagina, esta conexao nao e estrangulada quando a aba fica
  // em segundo plano; ela fecha quando a aba/navegador realmente fecha.
  // O ping de 3s e o /api de 1s renovam a presenca; sem os dois, a ponte cai.
  if (url === "/events") {
    markBrowserSeen();
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 2000\n\n");
    sseClients.add(res);
    let ping = null;
    const cleanup = () => { sseClients.delete(res); if (ping) { clearInterval(ping); ping = null; } };
    ping = setInterval(() => {
      markBrowserSeen();
      try { res.write(`: ping ${Date.now()}\n\n`); }
      catch { cleanup(); }
    }, 3000);
    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
    return;
  }

  if ((req.method === 'GET' && url.startsWith('/api/close-positions?')) ||
      (req.method === 'POST' && url === '/api/close-position')) {
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      res.writeHead(403); return res.end('{}');
    }
    const closing = req.method === 'POST';
    let input;
    if (closing) {
      let body = '';
      for await (const chunk of req) { body += chunk; if(body.length > 1024){res.writeHead(413);return res.end('{}');} }
      try { input = JSON.parse(body); } catch { res.writeHead(400);return res.end('{}'); }
    } else input = {symbol: new URL(url, 'http://localhost').searchParams.get('symbol')};
    if (!pauseSymbols.includes(input.symbol) || (closing && !/^[1-9][0-9]{0,19}$/.test(String(input.ticket)))) {
      res.writeHead(400); return res.end('{}');
    }
    try {
      const result = await mt5PositionCommand({mode:closing?'close':'list',account:ACCOUNT,symbol:input.symbol,ticket:input.ticket});
      if(closing)fs.appendFileSync(path.join(ROOT,'panel-close-audit.jsonl'),JSON.stringify({at:new Date().toISOString(),symbol:input.symbol,ticket:input.ticket,result})+'\n');
      res.writeHead(result.ok?200:409,{'Content-Type':'application/json','Cache-Control':'no-store'});
      return res.end(JSON.stringify(result));
    } catch(error) { res.writeHead(503,{'Content-Type':'application/json'});return res.end(JSON.stringify({ok:false,message:error.message})); }
  }
  if (req.method === 'POST' && url === '/api/asset-pause') {
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      res.writeHead(403); return res.end('{}');
    }
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 1024) { res.writeHead(413); return res.end('{}'); } }
    let input;
    try { input = JSON.parse(body); } catch { res.writeHead(400); return res.end('{}'); }
    if (!pauseSymbols.includes(input.symbol) || typeof input.paused !== 'boolean') { res.writeHead(400); return res.end('{}'); }
    const state = setAssetPaused(input.symbol, input.paused);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, pausedAssets: state }));
  }
  if (req.method === "POST" && url === "/api/bridge-mode") {
    // 2026-10-29: liga/desliga o modo "sempre ligada" pelo painel. A mudanca
    // fica em bridge-mode.json para sobreviver a reinicios do painel.
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      res.writeHead(403); return res.end('{}');
    }
    let body = "";
    for await (const chunk of req) { body += chunk; if (body.length > 256) { body = body.slice(0, 256); break; } }
    let input;
    try { input = JSON.parse(body); } catch { res.writeHead(400); return res.end('{}'); }
    if (typeof input.alwaysOn !== "boolean") { res.writeHead(400); return res.end('{}'); }
    setBridgeAlwaysOn(input.alwaysOn);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: true, alwaysOn: bridgeAlwaysOn() }));
  }
  if (req.method === "POST" && url === "/api/restart-all") {
    // 2026-10-29: "Reiniciar robo" - reinicia a ponte e garante o MT5 aberto.
    // 2026-11-01: a escala bugada NAO sobe mais aqui (-SemEscala); o painel
    // continua de pe para o usuario acompanhar.
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      res.writeHead(403); return res.end('{}');
    }
    try {
      fs.appendFileSync(path.join(ROOT, "painel-crash.log"),
        `[${new Date().toISOString()}] POST restart-all | ip=${req.socket.remoteAddress}\n`);
    } catch {}
    bridgeRestarting = true;
    setManualStopFlag(false);
    manualBridgeStop = false;
    let bridgeOk = false;
    try { await killBridge(); bridgeOk = await startBridge(); } finally { bridgeRestarting = false; }
    if (IS_LINUX) {
      // "Reiniciar robo" no Linux: garante tambem o MT5 aberto (o EA vive nele).
      if (!mt5RodandoLinux()) abrirMt5Linux();
    } else {
    try {
      const c = spawn("powershell", [
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
        "-File", path.join(ROOT, "REINICIAR-ESCALA.ps1"), "-SemEscala"
      ], {
        // 2026-11-01: detached:true no Windows fazia o PowerShell sair sem
        // executar o script (mesmo bug do startBridge). Sem detached, o
        // -SemEscala realmente roda e a escala bugada continua parada.
        cwd: ROOT, detached: false, stdio: "ignore", windowsHide: true
      });
      c.on("error", (e) => {
        try { fs.appendFileSync(path.join(ROOT, "painel-crash.log"),
          `[${new Date().toISOString()}] restart-all escala erro: ${e.message}\n`); } catch {}
      });
      c.unref();
    } catch (e) {
      try { fs.appendFileSync(path.join(ROOT, "painel-crash.log"),
        `[${new Date().toISOString()}] restart-all escala erro: ${e.message}\n`); } catch {}
    }
    }
    if (!bridgeOk) {
      res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ ok: false, message: "A ponte nao subiu. Tente de novo em alguns segundos." }));
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: true, acao: "restart-all" }));
  }
  if (req.method === "POST" && url === "/api/shutdown-all") {
    // 2026-10-29: "Desligar tudo" - encerra ponte, escala, MT5, Ollama local,
    // janela dedicada e o proprio painel. Nunca com posicao aberta.
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      res.writeHead(403); return res.end('{}');
    }
    try {
      fs.appendFileSync(path.join(ROOT, "painel-crash.log"),
        `[${new Date().toISOString()}] POST shutdown-all | ip=${req.socket.remoteAddress}\n`);
    } catch {}
    const abertas = openPositions();
    if (abertas.length > 0) {
      res.writeHead(409, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({
        ok: false,
        message: `Ha ${abertas.length} posicao(oes) aberta(s). Nao desliguei para proteger o trade.`
      }));
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, shuttingDown: true }));
    // Espera a resposta HTTP sair; o script tambem tem um atraso de 1,2s.
    setTimeout(() => {
      if (IS_LINUX) {
        // Linux: encerra servicos, MT5 (Wine) e o modelo do Ollama; o painel
        // e o ultimo, para o utilizador ainda ver a confirmacao na tela.
        const envX = xEnvLinux();
        comandoLinux("systemctl", ["--user", "stop", "phoenix-bridge", "phoenix-chronos", "phoenix-timesfm"]);
        comandoLinux("ollama", ["stop", "llama3.2:latest"]);
        comandoLinux("wmctrl", ["-c", "Exness-MT5Real11"], envX);
        setTimeout(() => {
          comandoLinux("/opt/wine-staging/bin/wineserver", ["-k"], {
            ...process.env, WINEPREFIX: path.join(os.homedir(), "Games", "mt5")
          });
        }, 4000).unref();
        setTimeout(() => {
          comandoLinux("systemctl", ["--user", "stop", "phoenix-panel"]);
        }, 6000).unref();
        return;
      }
      try {
        const c = spawn("powershell", [
          "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
          "-File", path.join(ROOT, "DESLIGAR-TUDO.ps1")
        ], {
          // 2026-11-01: detached:true fazia o PowerShell sair sem executar o
          // DESLIGAR-TUDO.ps1 (mesmo bug do startBridge). Sem detached, o
          // "Desligar tudo" encerra os componentes de verdade.
          cwd: ROOT, detached: false, stdio: "ignore", windowsHide: true
        });
        c.on("error", (e) => {
          try { fs.appendFileSync(path.join(ROOT, "painel-crash.log"),
            `[${new Date().toISOString()}] shutdown-all erro: ${e.message}\n`); } catch {}
        });
        c.unref();
      } catch (e) {
        try { fs.appendFileSync(path.join(ROOT, "painel-crash.log"),
          `[${new Date().toISOString()}] shutdown-all erro: ${e.message}\n`); } catch {}
      }
    }, 500).unref();
    return;
  }
  if (req.method === "POST" && /^\/api\/(start|stop|restart)/.test(url)) {
    const a = url.split("/")[2];
    // 2026-10-23: so o clique do atalho (corpo {"via":"atalho"}) fecha e reabre
    // a pagina. Qualquer outro chamador de restart (servico, script, POST em
    // loop) reinicia a ponte SEM recarregar a pagina - mata o loop de reload.
    let corpo = "";
    for await (const chunk of req) { corpo += chunk; if (corpo.length > 256) { corpo = corpo.slice(0, 256); break; } }
    let peloAtalho = false;
    try { const v = JSON.parse(corpo || "{}"); if (v.via === "atalho") peloAtalho = true; } catch {}
    try {
      fs.appendFileSync(path.join(ROOT, "painel-crash.log"),
        `[${new Date().toISOString()}] POST ${a} | via=${peloAtalho ? "atalho" : "outro"} | ip=${req.socket.remoteAddress}\n`);
    } catch {}
    if (a === "stop") { manualBridgeStop = true; setManualStopFlag(true); await killBridge(); }
    if (a === "start") {
      setManualStopFlag(false);
      manualBridgeStop = false;
      // 2026-10-29: se a ponte ja esta viva, "Ligar" so limpa o estado manual;
      // nao abre outra janela "Phoenix Ponte" (o lock barraria, mas piscaria).
      const st = await bridgeState();
      if (!st.running) {
        if (st.starting) {
          // 2026-11-01: o poll da pagina pode ter chamado startBridge antes.
          // Nao abrir outra ponte; responder que a subida ja esta em curso.
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({
            ok: true, acao: a, starting: true,
            message: "A ponte ja esta subindo; aguarde o heartbeat."
          }));
        }
        if (st.processAlive) {
          // 2026-11-01: processo vivo sem heartbeat e sem lock recente:
          // pode estar travado. Nao abrir outra ponte (o lock barraria) e
          // nao devolver 200 fingindo que ligou; o usuario precisa ver o
          // estado real e usar "Reiniciar ponte".
          res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({
            ok: false,
            message: "A ponte esta viva mas sem heartbeat. Use Reiniciar ponte."
          }));
        }
        const ok = await startBridge();
        if (!ok) {
          res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: false, message: "A ponte nao subiu. Tente de novo em alguns segundos." }));
        }
      }
    }
    if (a === "restart") {
      if (peloAtalho) broadcastReload();
      bridgeRestarting = true;
      // 2026-10-29: reiniciar e uma ordem explicita do usuario; limpa a parada
      // manual para o modo "sempre ligada" poder religar caso o start falhe.
      setManualStopFlag(false);
      manualBridgeStop = false;
      let ok = false;
      try { await killBridge(); ok = await startBridge(); } finally { bridgeRestarting = false; }
      if (!ok) {
        res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: false, message: "A ponte nao subiu. Tente de novo em alguns segundos." }));
      }
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, acao: a, pages: sseClients.size, via: peloAtalho ? "atalho" : "outro" }));
  }

  if (req.method === "POST" && url === "/api/mt5-window") {
    // 2026-10-31: mostra/oculta a janela do MT5 sem fechar o terminal nem o EA.
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      res.writeHead(403); return res.end('{}');
    }
    let body = "";
    for await (const chunk of req) { body += chunk; if (body.length > 256) break; }
    let acao = "status";
    try { acao = String(JSON.parse(body || "{}").acao || "status").toLowerCase(); } catch {}
    if (!["status", "ocultar", "mostrar", "minimizar", "restaurar", "alternar", "iniciar"].includes(acao)) acao = "status";
    const r = await mt5Window(acao);
    res.writeHead(r.ok ? 200 : 500, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(r));
  }

  // 2026-10-31: visao ao vivo do MT5 dentro do painel. O terminal continua
  // oculto/rodando; so a imagem capturada e servida aqui.
  if (req.method === "POST" && url === "/api/mt5-view") {
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      res.writeHead(403); return res.end('{}');
    }
    let body = "";
    for await (const chunk of req) { body += chunk; if (body.length > 256) break; }
    let acao = "status";
    try { acao = String(JSON.parse(body || "{}").acao || "status").toLowerCase(); } catch {}
    if (!["status", "iniciar", "parar"].includes(acao)) acao = "status";
    const r = await mt5View(acao);
    res.writeHead(r.ok ? 200 : 500, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(r));
  }
  if (req.method === "GET" && url.startsWith("/api/mt5-view.png")) {
    mt5ViewUltimoPedidoLinux = Date.now();
    try {
      const img = fs.readFileSync(MT5_VIEW_IMAGE);
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      return res.end(img);
    } catch {
      res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ ok: false, message: "imagem ainda nao disponivel" }));
    }
  }
  if (req.method === "GET" && url === "/api/mt5-view") {
    const r = await mt5View("status");
    res.writeHead(r.ok ? 200 : 500, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(r));
  }

  // 2026-11-03: MT5 REAL e interativo dentro do painel. O terminal continua
  // rodando; a janela nativa e posicionada sobre a area do painel.
  if (req.method === "POST" && url === "/api/mt5-interactive") {
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      res.writeHead(403); return res.end('{}');
    }
    let body = "";
    for await (const chunk of req) { body += chunk; if (body.length > 256) break; }
    let acao = "status", topBar = 62;
    try {
      const j = JSON.parse(body || "{}");
      acao = String(j.acao || "status").toLowerCase();
      if (j.topBar !== undefined && j.topBar !== null && j.topBar !== "") topBar = Number(j.topBar);
    } catch {}
    if (!["status", "iniciar", "parar"].includes(acao)) acao = "status";
    if (!Number.isFinite(topBar) || topBar < 0 || topBar > 400) topBar = 62;
    const r = await mt5Interactive(acao, topBar);
    res.writeHead(r.ok ? 200 : 500, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(r));
  }
  if (req.method === "GET" && url === "/api/mt5-interactive") {
    const r = await mt5Interactive("status", 62);
    res.writeHead(r.ok ? 200 : 500, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(r));
  }

  if (req.method === "GET" && url.split("?")[0] === "/api/guard") {
    // 2026-11-06: status do guarda de RAM do Ollama para o indicador do topo.
    const g = await ollamaRamGuardSnapshot();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(g));
  }

  if (url.startsWith("/api")) {
    // este fetch so vem do navegador (a pagina consulta a cada 1s)
    markBrowserSeen();
    const bstate = await bridgeState();
    await ensureBridgeForBrowser(bstate);
    const finalState = bstate.running ? bstate : await bridgeState();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({
      bridge: finalState,
      pausedAssets: pausedAssets(),
      browser: browserState(),
      tailscale: tailscaleState(),
      portfolio: portfolio(),
      memories: memories(),
      settings: settings(),
      efficiency: efficiency(),
      posicoes: openPositions(),
      assets: SYMBOLS.map(assetData)
    }));
  }

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(APP);
}
