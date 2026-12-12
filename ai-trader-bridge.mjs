import fs from "node:fs";
import { assetPauseDecision } from './asset-pause.mjs';
// 2026-10-23: guarda de perda diaria - corte do dia (A) + pausa por stops (B)
import { dayGuardDecision } from './day-guard.mjs';
import { iaFailSafeDecision } from './ia-fail-safe.mjs';
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import v8 from "node:v8";
import { fileURLToPath } from "node:url";
import { recordDecision } from "./phoenix-observability.mjs";
// 2026-10-15: leitura de grafico (vela) que faltava. O EA ja envia o OHLCV
// completo; ate aqui a ponte so usava o fechamento.
import { chartRead } from "./candle-morphology.mjs";
// 2026-11-04: padroes de vela nomeados + forca de mercado por vela para BTC/ETH.
// Entra so como evidencia (peso limitado), nunca como bloqueio.
import { candleIntelligence } from "./candle-intelligence.mjs";
import { entryForecastContext, forecastContextBuild } from "./forecast-entry-context.mjs";
import { entryChaseBlock, entryBreakoutBlock, breakoutEntryPriceAssessment } from "./entry-chase-gate.mjs";
import { marketSeriesProblem, strictSeries, checkedForecast, configuredScoreFloor,
  buildStrategyCriticPrompt, criticOptions } from "./inference-contract.mjs";
// 2026-11-09: baseline robusto de volume (mediana). Um pico isolado nao
// infla mais a media e nao faz volume normal parecer fraco por 20 velas.
import { requestVolumeStats as volumeStatsForRequest } from "./volume-baseline.mjs";
import {
  assetProfileFor,
  channelBreakoutConflictsWithImpulse,
  decisiveConflictForecastSupport,
  earlyTransitionEntryAssessment,
  macroExtremeEntryAssessment,
  swingContinuationEntryAssessment,
} from "./asset-profiles.mjs";

function preserveOfficialAssetImpulseWait(symbol, positionOpen, decision, direction) {
  return assetProfileFor(symbol).id !== "DEFAULT" && !positionOpen &&
    decision.action === "WAIT" &&
    decision.entryBlockCode === "OPPOSITE_IMPULSE" &&
    (direction === "BUY" || direction === "SELL") &&
    decision.entryBlockedSide === direction;
}

function preserveBtcImpulseWait(symbol, positionOpen, decision, direction) {
  return /^BTC/i.test(symbol) &&
    preserveOfficialAssetImpulseWait(symbol, positionOpen, decision, direction);
}

const model = process.env.AI_TRADER_MODEL || "llama3.2:latest";
// 2026-10-24: URLs das IAs configuraveis para rodar Chronos/TimesFM/Ollama em
// outra maquina (ex.: VM na nuvem). Precedencia: variavel de ambiente >
// nuvem-ia.json (na pasta da ponte) > 127.0.0.1. Sem nenhum dos dois, o
// comportamento e exatamente o de antes. Nenhuma regra de trading foi alterada.
function lerUrlsNuvem() {
  try {
    const arquivo = path.join(path.dirname(fileURLToPath(import.meta.url)), "nuvem-ia.json");
    const cfg = JSON.parse(fs.readFileSync(arquivo, "utf8").replace(/^\uFEFF/, ""));
    return cfg && typeof cfg === "object" ? cfg : {};
  } catch {
    return {};
  }
}
const urlsNuvem = lerUrlsNuvem();
const CHRONOS_BASE_URL = (process.env.PHOENIX_CHRONOS_URL || urlsNuvem.chronos || "http://127.0.0.1:8765").replace(/\/+$/, "");
const TIMESFM_BASE_URL = (process.env.PHOENIX_TIMESFM_URL || urlsNuvem.timesfm || "http://127.0.0.1:8766").replace(/\/+$/, "");
const OLLAMA_BASE_URL = (process.env.PHOENIX_OLLAMA_URL || urlsNuvem.ollama || "http://127.0.0.1:11434").replace(/\/+$/, "");
const forceDirectionalTest = false;
const bridgeVersion = "AI_TRADER_BRIDGE_OFFICIAL_2026_10_11_INFERENCE_CONTRACT";
const officialEaVersion = "PHOENIX_SUPERVISOR_REBUILD_2026_09_20_RISK_FIRST_STOP_ROOM";
const decisionContractRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_09_20_DECISION_CONTRACT";
const manualLearningRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_09_28_MANUAL_LEARNING_INTEGRITY";
const crossTerminalRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_09_28_CROSS_TERMINAL_IDEMPOTENCY";
const transitionAuthorityRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_10_01_TRANSITION_AUTHORITY";
const independentBreakoutRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_10_01_INDEPENDENT_BREAKOUT";
const reversalEntryParityRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_10_02_REVERSAL_ENTRY_PARITY";
const trendContinuationRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_10_02_TREND_CONTINUATION_AUTHORITY";
const technicalExitAuthorityRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_10_03_TECHNICAL_EXIT_AUTHORITY";
const breakoutExecutionRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_10_07_BREAKOUT_EXECUTION_PRICE";
const localTrendRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_10_08_LOCAL_TREND_CONTEXT";
const latestEaRevision = "PHOENIX_SUPERVISOR_REBUILD_2026_10_09_POSITION_LIFECYCLE";
const localTrendContextBuild = "20261008_LOCAL_TREND_CONTEXT";
const compatibleEaRevisions = new Set([
  decisionContractRevision,
  manualLearningRevision,
  crossTerminalRevision,
  transitionAuthorityRevision,
  independentBreakoutRevision,
  reversalEntryParityRevision,
  trendContinuationRevision,
  technicalExitAuthorityRevision,
  breakoutExecutionRevision,
  localTrendRevision,
  latestEaRevision,
]);
const compatibleEaVersions = new Set([
  officialEaVersion,
  "PHOENIX_SUPERVISOR_REBUILD_2026_09_15_EXECUTION_GUARDS",
]);
const breakoutContinuationMinAiVotesRaw = Number(
  process.env.AI_TRADER_BREAKOUT_CONTINUATION_MIN_AI_VOTES || 2
);
const breakoutContinuationMinAiVotes = Number.isFinite(
  breakoutContinuationMinAiVotesRaw
)
  ? Math.max(0, Math.floor(breakoutContinuationMinAiVotesRaw))
  : 2;
const strategyOnlyMode = !/^(0|false|no|off)$/i.test(
  String(process.env.AI_TRADER_STRATEGY_ONLY_MODE || "1")
);
const memoryHardBlockEnabled =
  !strategyOnlyMode && /^(1|true|yes|on)$/i.test(
  String(process.env.AI_TRADER_MEMORY_HARD_BLOCK || "0")
);
const sameDirectionLossReentryCooldownMs = Number(
  process.env.AI_TRADER_SAME_DIRECTION_LOSS_REENTRY_COOLDOWN_MS || 10 * 60 * 1000
);
const sameDirectionReentryZoneCooldownMs = Number(
  process.env.AI_TRADER_SAME_DIRECTION_REENTRY_ZONE_COOLDOWN_MS || 20 * 60 * 1000
);
const sameDirectionReentrySmallProfitMoney = Number(
  process.env.AI_TRADER_SAME_DIRECTION_REENTRY_SMALL_PROFIT_MONEY || 1.0
);
const sameDirectionReentryMinProgressAtr = Number(
  process.env.AI_TRADER_SAME_DIRECTION_REENTRY_MIN_PROGRESS_ATR || 0.65
);
const supervisorEvaluationTimeoutMs = Number(
  process.env.AI_TRADER_SUPERVISOR_EVALUATION_TIMEOUT_MS || 25 * 1000
);

/* ---- filtro de leitura inicial por ativo (2026-10-21) ----
 * Formato: AI_TRADER_SETUP_ALLOWLIST=BTCUSDm=MACROTREND_ZOOM,ETHUSDm=CORE|MACROTREND_ZOOM
 * Ativo fora da lista = sem filtro. Lista vazia = sem filtro.
 * Compara o primeiro token da leitura inicial (guarded.reason), o mesmo texto
 * que o EA grava em "leitura inicial:" na auditoria. */
function parseSetupAllowlist(raw) {
  const map = new Map();
  for (const part of String(raw || "").split(",")) {
    const [asset, setups] = part.split("=");
    if (!asset || !setups) continue;
    const labels = setups
      .split("|")
      .map(label => label.trim().toUpperCase())
      .filter(Boolean);
    if (labels.length) map.set(asset.trim().toUpperCase(), new Set(labels));
  }
  return map;
}
const setupAllowlist = parseSetupAllowlist(process.env.AI_TRADER_SETUP_ALLOWLIST);
// 2026-10-24: suporte a execucao em nuvem (Linux). Se PHOENIX_MT5_DATA_DIR estiver
// definida, usa esse diretorio como raiz dos dados do MT5 (sincronizados via rclone
// do PC Windows). Caso contrario, mantem o comportamento padrao do Windows (APPDATA).
const envMt5DataDir = process.env.PHOENIX_MT5_DATA_DIR || "";
const commonRoot = path.join(
  envMt5DataDir || process.env.APPDATA,
  envMt5DataDir ? "" : "MetaQuotes",
  envMt5DataDir ? "" : "Terminal",
  envMt5DataDir ? "" : "Common",
  envMt5DataDir ? "" : "Files",
  "AI_Trader"
);
const statusPath = path.join(commonRoot, "bridge-status.txt");
const heartbeatPath = path.join(commonRoot, "bridge-heartbeat.txt");
const lockPath = path.join(commonRoot, "bridge.lock");
const bridgeRoot = path.dirname(fileURLToPath(import.meta.url));
const telegramConfigPath = path.join(bridgeRoot, "telegram-config.json");
const startedAt = Date.now();

const lastRequestKeys = new Map();
const busyFiles = new Set();
const executionSnapshots = new Map();
const channelMapStability = new Map();
let executionSnapshotsReady = false;
let lockOwned = false;
let singleInstanceRefusal = "";
let heartbeatBusy = false;
let lastPollIso = "";
let lastDecisionIso = "";
let lastDecisionSummary = "";
let lastAutoHealSummary = "";
const serviceAutoHeal = {
  chronos: { failures: 0, lastRestartMs: 0, restartingUntilMs: 0 },
  timesfm: { failures: 0, lastRestartMs: 0, restartingUntilMs: 0 },
  ollama: { failures: 0, lastRestartMs: 0, restartingUntilMs: 0 },
};
let lastHeartbeatState = {
  epoch: 0,
  bridgeOk: true,
  chronosOk: false,
  timesfmOk: false,
  ollamaOk: false,
};

function writeAtomic(target, content) {
  const temp = `${target}.${process.pid}.tmp`;
  let lastError;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.writeFileSync(temp, content, "utf8");
      fs.renameSync(temp, target);
      return;
    } catch (error) {
      lastError = error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    fs.unlinkSync(temp);
  } catch {}
  throw lastError;
}

function status(message) {
  writeAtomic(
    statusPath,
    [
      `time=${new Date().toISOString()}`,
      `pid=${process.pid}`,
      `uptime_seconds=${Math.floor((Date.now() - startedAt) / 1000)}`,
      `model=${model}`,
      `host=${os.hostname()}`,
      `bridge_version=${bridgeVersion}`,
      `official_ea_version=${officialEaVersion}`,
      `latest_ea_revision=${latestEaRevision}`,
      `strategy_only_mode=${strategyOnlyMode ? "YES" : "NO"}`,
      `swing_max_net_atr=${envNumber("AI_TRADER_SWING_MAX_NET_ATR", 0)}`,
      `universal_path_max_net_atr=${envNumber("AI_TRADER_MAX_PATH_NET_ATR", 0)}`,
      `min_sell_rsi=${envNumber("AI_TRADER_MIN_SELL_RSI", 30)}`,
      `heartbeat_epoch=${lastHeartbeatState.epoch || 0}`,
      `bridge_ok=${lastHeartbeatState.bridgeOk ? "YES" : "NO"}`,
      `chronos_ok=${lastHeartbeatState.chronosOk ? "YES" : "NO"}`,
      `timesfm_ok=${lastHeartbeatState.timesfmOk ? "YES" : "NO"}`,
      `ollama_ok=${lastHeartbeatState.ollamaOk ? "YES" : "NO"}`,
      `active_requests=${busyFiles.size}`,
      `last_poll=${lastPollIso}`,
      `last_decision=${lastDecisionIso}`,
      `last_decision_summary=${lastDecisionSummary}`,
      `status=${message}`,
      "",
    ].join("\n")
  );
}

function withTimeout(promise, timeoutMs, fallbackFactory) {
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackFactory()), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

function centralSide(value) {
  const side = String(value || "WAIT").trim().toUpperCase();
  return side === "BUY" || side === "SELL" ? side : "WAIT";
}

function channelMapIntactDirection(channelMap) {
  const direction = centralSide(channelMap?.direction);
  if (direction === "WAIT" || channelMap?.channelInvalidatedAgainst) return "WAIT";
  return direction;
}

function channelMapEffectiveDirection(channelMap) {
  const intactDirection = channelMapIntactDirection(channelMap);
  if (intactDirection !== "WAIT") return intactDirection;

  const edgeDirection = centralSide(channelMap?.edgeSignal?.direction);
  if (edgeDirection === "WAIT") return "WAIT";
  const edgeType = String(channelMap?.edgeSignal?.type || "").toUpperCase();
  const edgeConfidence = clamp(
    Number(
      channelMap?.edgeSignal?.confidenceBase ??
        channelMap?.edgeSignal?.confidence ??
        channelMap?.edgeSignal?.confidence_base
    ) || 0,
    0,
    100
  );
  return edgeType.includes("BREAKOUT") && edgeConfidence >= 68 ? edgeDirection : "WAIT";
}

function processIsRunning(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

// 2026-10-15 - REGRA DE INSTANCIA UNICA.
// O lock sozinho nao basta: o Windows recicla PIDs, entao um bridge.lock orfao
// pode apontar para um PID que hoje pertence a outro programa qualquer. A checagem
// antiga aceitava isso como "ponte rodando" (ponte nao subia) ou, no caso inverso,
// apagava o lock de uma ponte viva (duas pontes ao mesmo tempo).
// Agora a propriedade e confirmada pelo heartbeat: o PID do lock tem que bater com
// o PID gravado no heartbeat E o heartbeat tem que ser recente. Isso nao tem como
// dar falso positivo, porque o heartbeat so e escrito por uma ponte de verdade.
function heartbeatOwnership() {
  try {
    const content = fs.readFileSync(heartbeatPath, "utf8");
    const pid = Number(content.match(/(?:^|\n)pid=(\d+)/)?.[1] || 0);
    const time = Number(content.match(/(?:^|\n)epoch=(\d+)/)?.[1] || 0);
    if (!pid) return { ownerPid: 0, ageMs: Infinity };
    return { ownerPid: pid, ageMs: Date.now() - time * 1000 };
  } catch {
    return { ownerPid: 0, ageMs: Infinity };
  }
}

function liveBridgePid() {
  const lockedPid = readLockPid();
  const { ownerPid, ageMs } = heartbeatOwnership();
  const heartbeatFresh = ageMs >= 0 && ageMs < 60 * 1000;
  // so considera dona do lock a ponte que bateu o PID, esta com heartbeat vivo
  // E o processo realmente existe. 2026-11-01: sem processIsRunning, uma ponte
  // morta continuava "dona" do lock por ate 60s (heartbeat ainda fresco) e a
  // nova instancia saia com "already running", impedindo o watchdog de religar.
  if (lockedPid && lockedPid === ownerPid && heartbeatFresh && processIsRunning(lockedPid)) {
    return lockedPid;
  }
  // o heartbeat e a fonte mais confiavel: uma ponte viva sempre tem os dois juntos
  if (ownerPid && ownerPid !== process.pid && heartbeatFresh && processIsRunning(ownerPid)) {
    return ownerPid;
  }
  return 0;
}

function readLockPid() {
  try {
    const content = fs.readFileSync(lockPath, "utf8");
    const match = content.match(/(?:^|\n)pid=(\d+)/);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

function acquireSingleInstanceLock() {
  // antes de qualquer coisa: se existe uma ponte de verdade, esta nova sai na hora
  const alreadyRunning = liveBridgePid();
  if (alreadyRunning) {
    console.log(
      `AI trader bridge already running at pid ${alreadyRunning}. Nenhuma segunda ponte vai subir.`
    );
    singleInstanceRefusal = `already_running_pid_${alreadyRunning}`;
    process.exit(0);
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(
        fd,
        [
          `pid=${process.pid}`,
          `time=${new Date().toISOString()}`,
          `bridge_version=${bridgeVersion}`,
          "",
        ].join("\n"),
        "utf8"
      );
      fs.closeSync(fd);
      lockOwned = true;
      console.log(`Ponte unica: lock adquirido pelo pid ${process.pid}.`);
      return;
    } catch (error) {
      // o lock existe. so remove se NINGUEM de verdade estiver com ele.
      if (liveBridgePid()) {
        const owner = liveBridgePid();
        console.log(
          `AI trader bridge already running at pid ${owner}. Nenhuma segunda ponte vai subir.`
        );
        singleInstanceRefusal = `already_running_pid_${owner}`;
        process.exit(0);
      }
      console.log(`Lock orfao (nenhuma ponte viva) removendo: ${lockPath}`);
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }
  throw new Error("Nao foi possivel criar lock da ponte.");
}

function releaseSingleInstanceLock() {
  if (!lockOwned) return;
  const lockedPid = readLockPid();
  if (lockedPid === process.pid) {
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
  lockOwned = false;
}

function cleanupLegacyBridgeFiles() {
  const archiveRoot = path.join(commonRoot, "archive_legacy");
  const legacyPatterns = [
    /^request(?:_[A-Z0-9]+m?)?\.json$/i,
    /^response(?:_[A-Z0-9]+m?)?\.txt$/i,
    /^execution_(?!supervisor_).+\.txt$/i,
    /^trades_.+\.csv$/i,
    /^trade_metrics_.+\.csv$/i,
    /^bridge-status\.txt\.\d+\.tmp$/i,
  ];

  for (const name of fs.readdirSync(commonRoot)) {
    if (
      name.startsWith("request_supervisor_") ||
      name.startsWith("response_supervisor_") ||
      name.startsWith("execution_supervisor_") ||
      name === "bridge-status.txt" ||
      name === "bridge-heartbeat.txt" ||
      name === "bridge.lock" ||
      name === "supervisor-paused.flag" ||
      name === "archive_legacy"
    ) {
      continue;
    }

    if (!legacyPatterns.some((pattern) => pattern.test(name))) continue;
    fs.mkdirSync(archiveRoot, { recursive: true });
    const source = path.join(commonRoot, name);
    let target = path.join(archiveRoot, name);
    if (fs.existsSync(target)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      target = path.join(archiveRoot, `${stamp}_${name}`);
    }
    try {
      fs.renameSync(source, target);
    } catch {}
  }
}

async function probeService(url, timeoutMs = 2000) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function launchServiceRestart(serviceKey, scriptName) {
  const scriptPath = path.join(bridgeRoot, scriptName);
  if (!fs.existsSync(scriptPath)) {
    lastAutoHealSummary = `${serviceKey}_SCRIPT_NAO_ENCONTRADO_${scriptName}`;
    return false;
  }
  // 2026-10-15: a saida do script ia para o vazio (stdio ignore), o que deixava
  // zero visibilidade quando o auto-heal nao recuperava o servico. Agora tudo vai
  // para autoheal.log, com cabecalho datado para saber quando cada restart comecou.
  const logPath = path.join(bridgeRoot, "autoheal.log");
  let logFd = null;
  try {
    logFd = fs.openSync(logPath, "a");
    fs.writeSync(
      logFd,
      `=== ${serviceKey} ${new Date().toISOString()} script=${scriptName} ===\n`
    );
  } catch {
    logFd = null;
  }
  const child = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
    ],
    {
      // 2026-10-15 - CORRECAO CRITICA DO AUTO-HEAL.
      // Este spawn usava detached:true. No Windows, quando o stdio e redirecionado
      // para arquivos, detached:true faz o powershell iniciar e sair imediatamente
      // com codigo 0 SEM EXECUTAR O SCRIPT (confirmado: nenhum arquivo criado,
      // nenhuma saida, nenhum processo python). O auto-heal "rodava" e nunca
      // recuperava o servico, e como a saida ia para o vazio nao havia como ver.
      // detached:false + unref() mantem o script independente do ciclo de vida da
      // ponte (ele continua rodando se a ponte parar) e ele realmente executa.
      detached: false,
      stdio: ["ignore", logFd ?? "ignore", logFd ?? "ignore"],
      windowsHide: true,
    }
  );
  child.on("error", (error) => {
    lastAutoHealSummary = `${serviceKey}_FAILED_${String(error.message).replace(/[\r\n=]/g, " ")}`;
    try {
      if (logFd !== null) {
        fs.writeSync(logFd, `ERRO NO SPAWN: ${String(error.message)}\n`);
        fs.closeSync(logFd);
      }
    } catch {}
  });
  child.unref();
  serviceAutoHeal[serviceKey].lastRestartMs = Date.now();
  serviceAutoHeal[serviceKey].restartingUntilMs =
    Date.now() + Number(process.env.AI_TRADER_AUTOHEAL_INFLIGHT_MS || 4 * 60 * 1000);
  lastAutoHealSummary = `${serviceKey}_${new Date().toISOString()}`;
  return true;
}

function autoHealService(serviceKey, healthy, scriptName, baseUrl) {
  // 2026-10-24: no Linux (nuvem) quem reinicia os servicos e o systemd.
  // Os scripts .ps1 sao exclusivos do Windows, entao aqui nao ha o que fazer.
  if (process.platform !== "win32") return;
  // 2026-10-24: se a IA esta configurada em outra maquina (nuvem), NAO faz
  // sentido religar a versao local. Sem esta guarda o PC subiria Chronos,
  // TimesFM e Ollama locais a toa, gastando a RAM que a migracao liberou.
  const urlLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(String(baseUrl || ""));
  if (!urlLocal) return;
  const state = serviceAutoHeal[serviceKey];
  if (!state) return;
  if (healthy) {
    state.failures = 0;
    state.restartingUntilMs = 0;
    return;
  }
  state.failures += 1;
  // 2026-10-15: ajustados e tornados configuraveis por variavel de ambiente.
  // O cooldown subiu de 3 para 5 min porque os scripts de restart agora esperam
  // o servico ficar saudavel (ate 150s) antes de sair, e o bloqueio extra evita
  // disparar um segundo restart enquanto o primeiro ainda esta em andamento.
  const startupGraceMs = Number(process.env.AI_TRADER_AUTOHEAL_STARTUP_GRACE_MS || 90 * 1000);
  const restartCooldownMs = Number(process.env.AI_TRADER_AUTOHEAL_COOLDOWN_MS || 5 * 60 * 1000);
  const minFailuresBeforeRestart = Number(process.env.AI_TRADER_AUTOHEAL_MIN_FAILURES || 6);
  const now = Date.now();
  if (now - startedAt < startupGraceMs) return;
  if (state.failures < minFailuresBeforeRestart) return;
  if (state.restartingUntilMs && now < state.restartingUntilMs) return;
  if (now - state.lastRestartMs < restartCooldownMs) return;
  if (launchServiceRestart(serviceKey, scriptName)) {
    // launchServiceRestart ja marcou restartingUntilMs; aqui so fica o registro de status.
    try {
      status(`AUTOHEAL_${serviceKey.toUpperCase()}_RESTART`);
    } catch {}
  }
}

async function writeHeartbeat() {
  if (heartbeatBusy) return;
  heartbeatBusy = true;
  try {
    const [chronosOk, timesfmOk, ollamaOk] = await Promise.all([
      probeService(`${CHRONOS_BASE_URL}/health`),
      probeService(`${TIMESFM_BASE_URL}/health`),
      probeService(`${OLLAMA_BASE_URL}/api/tags`),
    ]);
    const epoch = Math.floor(Date.now() / 1000);
    lastHeartbeatState = {
      epoch,
      bridgeOk: true,
      chronosOk,
      timesfmOk,
      ollamaOk,
    };
    autoHealService("chronos", chronosOk, "start-chronos-service.ps1", CHRONOS_BASE_URL);
    autoHealService("timesfm", timesfmOk, "start-timesfm-service.ps1", TIMESFM_BASE_URL);
    autoHealService("ollama", ollamaOk, "start-ollama-service.ps1", OLLAMA_BASE_URL);
    writeAtomic(
      heartbeatPath,
      [
        `time=${new Date().toISOString()}`,
        `epoch=${epoch}`,
        `pid=${process.pid}`,
        `uptime_seconds=${Math.floor((Date.now() - startedAt) / 1000)}`,
        `bridge_version=${bridgeVersion}`,
        `official_ea_version=${officialEaVersion}`,
        `latest_ea_revision=${latestEaRevision}`,
        `swing_max_net_atr=${envNumber("AI_TRADER_SWING_MAX_NET_ATR", 0)}`,
      `universal_path_max_net_atr=${envNumber("AI_TRADER_MAX_PATH_NET_ATR", 0)}`,
      `min_sell_rsi=${envNumber("AI_TRADER_MIN_SELL_RSI", 30)}`,
        `bridge_ok=YES`,
        `chronos_ok=${chronosOk ? "YES" : "NO"}`,
        `timesfm_ok=${timesfmOk ? "YES" : "NO"}`,
        `ollama_ok=${ollamaOk ? "YES" : "NO"}`,
        `active_requests=${busyFiles.size}`,
        // 2026-10-15: memoria da ponte no heartbeat. O painel mostra isso ao vivo,
        // da para ver se a ponte cresce com o tempo em vez de descobrir no
        // Gerenciador de Tarefas quando ja pesou demais.
        `rss_mb=${Math.round(process.memoryUsage().rss / 1048576)}`,
        `heap_used_mb=${Math.round(process.memoryUsage().heapUsed / 1048576)}`,
        `heap_total_mb=${Math.round(process.memoryUsage().heapTotal / 1048576)}`,
        `heap_limit_mb=${Math.round(v8.getHeapStatistics().heap_size_limit / 1048576)}`,
        `external_mb=${Math.round(process.memoryUsage().external / 1048576)}`,
        `last_poll=${lastPollIso}`,
        `last_decision=${lastDecisionIso}`,
        `last_decision_summary=${lastDecisionSummary}`,
        `chronos_failures=${serviceAutoHeal.chronos.failures}`,
        `timesfm_failures=${serviceAutoHeal.timesfm.failures}`,
        `last_autoheal=${lastAutoHealSummary}`,
        "",
      ].join("\n")
    );
  } finally {
    heartbeatBusy = false;
  }
}

function readKeyValues(content) {
  return Object.fromEntries(
    content
      .split(/\r?\n/)
      .filter((line) => line.includes("="))
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      })
  );
}

function boolish(value) {
  if (typeof value === "boolean") return value;
  return /^(true|1|yes|on)$/i.test(String(value ?? "").trim());
}

function safeFileToken(value, fallback = "UNKNOWN") {
  const safe = String(value || "")
    .replace(/[^A-Za-z0-9_.-]/g, "_")
    .replace(/^_+|_+$/g, "");
  return safe || fallback;
}

function accountFromRequestId(requestId) {
  const match = /_A([A-Za-z0-9_.-]+)_P/.exec(String(requestId || ""));
  return match?.[1] || "";
}

function uniqueByRequestId(records) {
  const seen = new Set();
  const unique = [];
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    const requestId = String(record.request_id || "");
    const key = requestId || `row-${index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(record);
  }
  return unique.reverse();
}

function filterSupervisorRecordsForAccount(records, accountLogin) {
  const account = safeFileToken(accountLogin || "", "");
  const accountRecords = account
    ? records.filter((record) => accountFromRequestId(record.request_id) === account)
    : records;
  return uniqueByRequestId(accountRecords);
}

function requestSupervisorStem(requestPath, request) {
  const fileName = path.basename(requestPath);
  const match = /^request_supervisor_(.+)\.json$/i.exec(fileName);
  if (match?.[1]) return safeFileToken(match[1]);
  const symbol = safeFileToken(request?.symbol || "UNKNOWN");
  const accountLogin = safeFileToken(request?.account_login || "");
  return accountLogin ? `${symbol}_${accountLogin}` : symbol;
}

function requestProcessingKey(request) {
  return [
    request.id || "",
    request.ea_version || "",
    request.ea_revision || "",
    request.open_loss_cap_money ?? "",
    request.position_worst_robot_profit ?? "",
    request.request_epoch ?? "",
    request.request_sequence ?? "",
    request.timeframe ?? "",
    request.tester ?? "",
    request.account_login ?? "",
    request.account_trade_mode ?? "",
    boolish(request.position_open),
    request.open_positions_symbol ?? "",
    request.position_ticket ?? "",
    request.position_direction || "",
  ].join("|");
}

function snapshotMaxAgeMs(request) {
  const period = Number(request.timeframe) || 5;
  return (period <= 1 ? 25 : period <= 5 ? 45 : 60) * 1000;
}

function snapshotProblem(request, now = Date.now()) {
  if (boolish(request.tester)) return "TESTER_BRIDGE_UNSUPPORTED: use replay isolado; nao misturar historico com runtime live";
  if (!compatibleEaVersions.has(String(request.ea_version || ""))) return "VERSION_MISMATCH: reanexe a build oficial";
  if (request.ea_revision && !compatibleEaRevisions.has(request.ea_revision)) return "REVISION_MISMATCH: revisao EA desconhecida";
  if ([localTrendRevision, latestEaRevision].includes(request.ea_revision) && !validLocalTrendContext(request))
    return "INVALID_LOCAL_TREND_CONTEXT: aguardando leitura local independente";
  if (compatibleEaRevisions.has(request.ea_revision) &&
      (typeof request.open_loss_cap_money !== "number" ||
       !Number.isFinite(request.open_loss_cap_money) || request.open_loss_cap_money < 0 ||
       typeof request.position_worst_robot_profit !== "number" ||
       !Number.isFinite(request.position_worst_robot_profit) || request.position_worst_robot_profit > 0)) {
    return "INVALID_RISK_CONTRACT: aguardando limite efetivo do MT5";
  }
  if (boolish(request.strategy_only_mode) !== strategyOnlyMode) return "STRATEGY_MODE_MISMATCH: EA e ponte precisam do mesmo modo de memoria";
  const epoch = Number(request.request_epoch) * 1000;
  if (!Number.isFinite(epoch) || epoch <= 0) return "INVALID_SNAPSHOT_TIME";
  if (epoch - now > 5000) return "SNAPSHOT_CLOCK_AHEAD";
  if (now - epoch > snapshotMaxAgeMs(request)) return "STALE_SNAPSHOT: aguardando leitura atualizada";
  if (!Number.isSafeInteger(Number(request.request_sequence)) || Number(request.request_sequence) < 1) return "INVALID_SNAPSHOT_SEQUENCE";
  const bid = Number(request.bid);
  const ask = Number(request.ask);
  const atr = Number(request.atr);
  if (![bid, ask, atr].every((value) => Number.isFinite(value) && value > 0) || ask < bid) return "INVALID_MARKET_SNAPSHOT";
  return marketSeriesProblem(request);
}

function neutralForecast(name, error) {
  return { ok: false, action: "WAIT", confidence: 0, latency_ms: 0,
    reason: `${name}_UNAVAILABLE ${String(error?.message || error).replace(/[\r\n=]/g, " ")}` };
}

function validateForecast(forecast, name, expectedLast) {
  return checkedForecast(forecast, name, expectedLast);
}

function criticContext(request) {
  const context = Object.fromEntries(Object.entries(request).filter(([key]) => {
    if (/^(closes|opens|highs|lows|tick_volumes)_\d+$/.test(key)) return false;
    return !strategyOnlyMode || !/memory|^q_|win_rate|^state$|^state_|^buy_trades$|^sell_trades$|cold_streak|performance_stats|epsilon/i.test(key);
  }));
  // 2026-11-09: o critico tambem precisa ver o mesmo baseline robusto.
  const volume = volumeStatsForRequest(request);
  context.volume_ratio = volume.ratio;
  context.volume_ratio_mean = Number(volume.ratioMean.toFixed(3));
  context.volume_ratio_median = Number(volume.ratioMedian.toFixed(3));
  context.volume_zscore = Number(volume.zScore.toFixed(2));
  context.volume_percentile = volume.percentile;
  context.volume_baseline = volume.baseline;
  return context;
}

function readPerformanceStats(symbol, accountLogin = "") {
  const summarizeEfficiency = (records) => {
    const valid = records
      .filter((record) => String(record.has_metrics || "").toUpperCase() === "YES")
      .map((record) => ({
        maeR: Number(record.mae_r) || 0,
        mfeR: Number(record.mfe_r) || 0,
        givebackR: Number(record.giveback_r) || 0,
        factor: Number(record.efficiency_factor) || 1,
        label: String(record.efficiency_label || "UNKNOWN"),
      }))
      .slice(-20);
    if (!valid.length) {
      return {
        efficiency_records: 0,
        avg_mae_r: 0,
        avg_mfe_r: 0,
        avg_giveback_r: 0,
        avg_efficiency_factor: 1,
        clean_wins: 0,
        gave_back_profit: 0,
        bad_direction_losses: 0,
      };
    }
    const avg = (key) =>
      Number((valid.reduce((sum, record) => sum + record[key], 0) / valid.length).toFixed(3));
    return {
      efficiency_records: valid.length,
      avg_mae_r: avg("maeR"),
      avg_mfe_r: avg("mfeR"),
      avg_giveback_r: avg("givebackR"),
      avg_efficiency_factor: avg("factor"),
      clean_wins: valid.filter((record) => record.label === "WIN_LIMPO").length,
      gave_back_profit: valid.filter((record) =>
        /DEVOLVEU/.test(record.label)
      ).length,
      bad_direction_losses: valid.filter((record) =>
        record.label === "LOSS_DIRECAO_RUIM"
      ).length,
    };
  };

  const summarizeResults = (results, sample, efficiencyRecords = []) => {
    const recent = results.slice(-20);
    const wins = recent.filter((value) => value > 0);
    const losses = recent.filter((value) => value < 0);
    const grossProfit = wins.reduce((sum, value) => sum + value, 0);
    const grossLoss = Math.abs(losses.reduce((sum, value) => sum + value, 0));
    return {
      sample,
      closed_trades: recent.length,
      wins: wins.length,
      losses: losses.length,
      win_rate: recent.length ? Number(((wins.length / recent.length) * 100).toFixed(1)) : 0,
      net_result: Number(recent.reduce((sum, value) => sum + value, 0).toFixed(2)),
      profit_factor: grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : null,
      trade_efficiency: summarizeEfficiency(efficiencyRecords),
    };
  };

  const supervisorFile = supervisorResultsPath(symbol);
  const efficiencyRecords = readSupervisorEfficiencyRecords(symbol, accountLogin);
  if (fs.existsSync(supervisorFile)) {
    try {
      const lines = fs.readFileSync(supervisorFile, "utf8").trim().split(/\r?\n/);
      if (lines.length >= 2) {
        const headers = lines[0].split(";");
        const requestIdIndex = headers.indexOf("request_id");
        const actionIndex = headers.indexOf("trade_action");
        const resultIndex = headers.indexOf("net_result");
        if (actionIndex >= 0 && resultIndex >= 0) {
          const records = lines
            .slice(1)
            .map((line) => line.split(";"))
            .filter((columns) => ["BUY", "SELL"].includes(columns[actionIndex]))
            .map((columns) => ({
              request_id: requestIdIndex >= 0 ? columns[requestIdIndex] || "" : "",
              net_result: Number(columns[resultIndex]) || 0,
            }));
          const results = filterSupervisorRecordsForAccount(records, accountLogin)
            .map((record) => record.net_result)
            .filter((value) => value !== 0);
          return summarizeResults(
            results,
            "supervisor_results_account_scoped_unique_last_20_closes",
            efficiencyRecords
          );
        }
      }
    } catch {}
  }

  const legacyCandidates = [
    path.join(commonRoot, `trades_${symbol}.csv`),
    path.join(commonRoot, "archive_legacy", `trades_${symbol}.csv`),
  ];
  const logPath = legacyCandidates.find((candidate) => fs.existsSync(candidate));
  if (!logPath) {
    return {
      closed_trades: 0,
      wins: 0,
      losses: 0,
      net_result: 0,
      trade_efficiency: summarizeEfficiency(efficiencyRecords),
    };
  }
  try {
    const lines = fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/);
    if (lines.length < 2) {
      return { closed_trades: 0, wins: 0, losses: 0, net_result: 0 };
    }
    const headers = lines[0].split(";");
    const eventIndex = headers.indexOf("event");
    const resultIndex = headers.indexOf("net_result");
    if (eventIndex < 0 || resultIndex < 0) {
      return { closed_trades: 0, wins: 0, losses: 0, net_result: 0 };
    }
    const results = lines
      .slice(1)
      .map((line) => line.split(";"))
      .filter((columns) => columns[eventIndex] === "CLOSE")
      .map((columns) => Number(columns[resultIndex]) || 0);
    return summarizeResults(results, "legacy_trades_last_20_closes", efficiencyRecords);
  } catch {
    return {
      closed_trades: 0,
      wins: 0,
      losses: 0,
      net_result: 0,
      trade_efficiency: summarizeEfficiency(efficiencyRecords),
    };
  }
}

function supervisorResultsPath(symbol) {
  return path.join(
    process.env.APPDATA,
    "MetaQuotes",
    "Terminal",
    "Common",
    "Files",
    "Phoenix_Supervisor_Files",
    symbol,
    "Logs",
    "Supervisor_Results.csv"
  );
}

function supervisorEfficiencyPath(symbol) {
  return path.join(
    process.env.APPDATA,
    "MetaQuotes",
    "Terminal",
    "Common",
    "Files",
    "Phoenix_Supervisor_Files",
    symbol,
    "Logs",
    "Supervisor_Trade_Efficiency.csv"
  );
}

function readSupervisorEfficiencyRecords(symbol, accountLogin = "") {
  const file = supervisorEfficiencyPath(symbol);
  if (!fs.existsSync(file)) return [];
  try {
    const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
    if (lines.length < 2) return [];
    const headers = lines[0].split(";");
    const records = lines.slice(1).map((line) => {
      const values = line.split(";");
      return Object.fromEntries(headers.map((header, index) => [header, values[index] || ""]));
    });
    return filterSupervisorRecordsForAccount(records, accountLogin).slice(-80);
  } catch {
    return [];
  }
}

function parseSupervisorUtcTime(value) {
  const match = /^(\d{4})\.(\d{2})\.(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(
    String(value || "").trim()
  );
  if (!match) return 0;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

function readLastSupervisorClose(symbol, accountLogin = "") {
  const file = supervisorResultsPath(symbol);
  if (!fs.existsSync(file)) return null;
  try {
    const efficiencyByRequestId = new Map(
      readSupervisorEfficiencyRecords(symbol, accountLogin)
        .filter((record) => record.request_id)
        .map((record) => [String(record.request_id), record])
    );
    const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
    if (lines.length < 2) return null;
    const headers = lines[0].split(";");
    const records = lines.slice(1).map((line) => {
      const values = line.split(";");
      return Object.fromEntries(
        headers.map((header, headerIndex) => [header, values[headerIndex] || ""])
      );
    });
    const scopedRecords = filterSupervisorRecordsForAccount(records, accountLogin);
    for (let index = scopedRecords.length - 1; index >= 0; index -= 1) {
      const record = scopedRecords[index];
      const tradeAction = record.trade_action;
      if (tradeAction !== "BUY" && tradeAction !== "SELL") continue;
      const timeMs = parseSupervisorUtcTime(record.time);
      if (!timeMs) continue;
      const efficiency = efficiencyByRequestId.get(String(record.request_id || "")) || {};
      return {
        timeMs,
        tradeAction,
        requestId: record.request_id || "",
        netResult: Number(record.net_result) || 0,
        entryPrice: Number(efficiency.entry_price) || 0,
        closePrice: Number(efficiency.close_price) || 0,
        mfeR: Number(efficiency.mfe_r) || 0,
        maeR: Number(efficiency.mae_r) || 0,
      };
    }
  } catch {}
  return null;
}

function supervisorMemoryReportPath(symbol) {
  return path.join(
    process.env.APPDATA,
    "MetaQuotes",
    "Terminal",
    "Common",
    "Files",
    "Phoenix_Supervisor_Files",
    symbol,
    "Logs",
    `Phoenix_Memory_${symbol}_PERIOD_M5_LIVE.txt`
  );
}

const memoryReportCache = new Map();
const memorySummaryCache = new Map();

function readPhoenixMemorySummary(symbol) {
  const file = supervisorMemoryReportPath(symbol);
  if (!fs.existsSync(file)) {
    return { symbol, activeStates: 0, realTrades: 0 };
  }
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { symbol, activeStates: 0, realTrades: 0 };
  }
  const cacheKey = `${symbol}:${stat.mtimeMs}:summary`;
  if (memorySummaryCache.has(cacheKey)) return memorySummaryCache.get(cacheKey);

  const summary = { symbol, activeStates: 0, realTrades: 0 };
  try {
    const head = fs.readFileSync(file, "utf8").split(/\r?\n/).slice(0, 80);
    for (const line of head) {
      let match = /Estados ativos na mem.ria:\s*(\d+)/i.exec(line);
      if (match) summary.activeStates = Number(match[1]) || 0;
      match = /Total de Trades REAIS:\s*(\d+)/i.exec(line);
      if (match) summary.realTrades = Number(match[1]) || 0;
    }
  } catch {}

  memorySummaryCache.set(cacheKey, summary);
  if (memorySummaryCache.size > 50) {
    const firstKey = memorySummaryCache.keys().next().value;
    memorySummaryCache.delete(firstKey);
  }
  return summary;
}

function parseDirectionalMemory(line, direction) {
  const pattern = new RegExp(
    `${direction}WR=(?:N/A|([0-9.]+)%).*?\\((\\d+)W\\/(\\d+)L\\)`,
    "i"
  );
  const match = pattern.exec(line || "");
  if (!match) return { trades: 0, winRate: 0 };
  const wins = Number(match[2]) || 0;
  const losses = Number(match[3]) || 0;
  const trades = wins + losses;
  return {
    trades,
    winRate: trades ? wins / trades : 0,
  };
}

function readPhoenixMemoryState(symbol, state) {
  const stateId = Number(state);
  if (!Number.isFinite(stateId) || stateId < 0) return null;
  const file = supervisorMemoryReportPath(symbol);
  if (!fs.existsSync(file)) return null;

  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const cacheKey = `${symbol}:${stateId}:${stat.mtimeMs}`;
  if (memoryReportCache.has(cacheKey)) return memoryReportCache.get(cacheKey);

  let parsed = null;
  try {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const statePattern = new RegExp(
      `Estado\\s+${stateId}:\\s+(\\d+)visitas\\s+\\|\\s+(\\d+)wins.*?\\|\\s+(\\d+)losses\\s+\\|\\s+Lucro:\\s+([-0-9.]+)`,
      "i"
    );
    for (let index = 0; index < lines.length; index += 1) {
      const match = statePattern.exec(lines[index]);
      if (!match) continue;
      const qLine = lines[index + 1] || "";
      const wrLine = lines[index + 2] || "";
      const qBuyMatch = /Q\(BUY\)=([-0-9.]+)/i.exec(qLine);
      const qSellMatch = /Q\(SELL\)=([-0-9.]+)/i.exec(qLine);
      const buy = parseDirectionalMemory(wrLine, "Buy");
      const sell = parseDirectionalMemory(wrLine, "Sell");
      const visits = Number(match[1]) || 0;
      const profit = Number(match[4]) || 0;
      parsed = {
        symbol,
        state: stateId,
        visits,
        wins: Number(match[2]) || 0,
        losses: Number(match[3]) || 0,
        profit,
        avgProfit: visits ? profit / visits : 0,
        buy: {
          q: Number(qBuyMatch?.[1]) || 0,
          winRate: buy.winRate,
          trades: buy.trades,
        },
        sell: {
          q: Number(qSellMatch?.[1]) || 0,
          winRate: sell.winRate,
          trades: sell.trades,
        },
      };
      break;
    }
  } catch {}

  memoryReportCache.set(cacheKey, parsed);
  if (memoryReportCache.size > 500) {
    const firstKey = memoryReportCache.keys().next().value;
    memoryReportCache.delete(firstKey);
  }
  return parsed;
}

function readBorrowedSymbolMemory(symbol, state) {
  let sourceSymbols = [];
  if (/^(SOLUSDm|XRPUSDm)$/i.test(symbol)) {
    sourceSymbols = ["BTCUSDm", "ETHUSDm"];
  } else if (/^XAUUSD[_+]?$/i.test(symbol)) {
    sourceSymbols = ["XAUUSDm"];
  } else {
    return null;
  }

  const sources = sourceSymbols
    .map((source) => readPhoenixMemoryState(source, state))
    .filter((item) => item && item.visits > 0);
  if (!sources.length) return null;
  const summaries = sourceSymbols.map((source) => readPhoenixMemorySummary(source));

  const totalVisits = sources.reduce((sum, item) => sum + item.visits, 0);
  const totalProfit = sources.reduce((sum, item) => sum + item.profit, 0);
  const mergeDirection = (direction) => {
    const totalTrades = sources.reduce(
      (sum, item) => sum + item[direction].trades,
      0
    );
    const weightedQ = sources.reduce(
      (sum, item) => sum + item[direction].q * Math.max(1, item[direction].trades),
      0
    );
    const weightedWinRate = sources.reduce(
      (sum, item) =>
        sum + item[direction].winRate * Math.max(1, item[direction].trades),
      0
    );
    const weight = sources.reduce(
      (sum, item) => sum + Math.max(1, item[direction].trades),
      0
    );
    return {
      q: weight ? weightedQ / weight : 0,
      winRate: weight ? weightedWinRate / weight : 0,
      trades: totalTrades,
    };
  };

  return {
    source: sources.map((item) => item.symbol).join("+"),
    coverageStates: Math.max(0, ...summaries.map((item) => item.activeStates || 0)),
    sourceTrades: summaries.reduce((sum, item) => sum + (item.realTrades || 0), 0),
    visits: totalVisits,
    avgProfit: totalVisits ? totalProfit / totalVisits : 0,
    buy: mergeDirection("buy"),
    sell: mergeDirection("sell"),
  };
}

function supervisorLearningSymbols(symbol) {
  const safeSymbol = String(symbol || "UNKNOWN").replace(/[^A-Za-z0-9_.+-]/g, "_");
  const symbols = [safeSymbol];
  if (/^XAUUSD(?:[_+])?$/i.test(safeSymbol)) {
    symbols.push("XAUUSD+", "XAUUSD_", "XAUUSDm");
  }
  return [...new Set(symbols)];
}

function readSupervisorLearningRecords(symbol, accountLogin = "") {
  const file = supervisorResultsPath(symbol);
  if (!fs.existsSync(file)) return [];
  try {
    const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
    if (lines.length < 2) return [];
    const headers = lines[0].split(";");
    const records = lines.slice(1).map((line) => {
      const values = line.split(";");
      return Object.fromEntries(headers.map((header, index) => [header, values[index]]));
    });
    return filterSupervisorRecordsForAccount(records, accountLogin).slice(-80);
  } catch {
    return [];
  }
}

function readSupervisorLearning(symbol, accountLogin = "") {
  const empty = {
    chronos: {
      count: 0,
      correct: 0,
      buy: 0,
      sell: 0,
      wait: 0,
      accuracy: 0,
      bias: "NONE",
      biasRatio: 0,
      factor: 1,
    },
    timesfm: {
      count: 0,
      correct: 0,
      buy: 0,
      sell: 0,
      wait: 0,
      accuracy: 0,
      bias: "NONE",
      biasRatio: 0,
      factor: 1,
    },
    llama: {
      count: 0,
      correct: 0,
      buy: 0,
      sell: 0,
      wait: 0,
      accuracy: 0,
      bias: "NONE",
      biasRatio: 0,
      factor: 1,
    },
    sourceSymbols: [],
    sampleRecords: 0,
  };
  try {
    const sourceSymbols = supervisorLearningSymbols(symbol);
    const records = sourceSymbols
      .flatMap((sourceSymbol) =>
        readSupervisorLearningRecords(sourceSymbol, accountLogin).map((record) => ({
          ...record,
          __learning_source: sourceSymbol,
        }))
      )
      .sort((a, b) => parseSupervisorUtcTime(a.time) - parseSupervisorUtcTime(b.time))
      .slice(-120);
    empty.sourceSymbols = [
      ...new Set(records.map((record) => record.__learning_source).filter(Boolean)),
    ];
    empty.sampleRecords = records.length;
    for (const record of records) {
      const tradeAction = record.trade_action;
      const net = Number(record.net_result) || 0;
      if (!["BUY", "SELL"].includes(tradeAction) || net === 0) continue;
      for (const key of ["chronos", "timesfm", "llama"]) {
        const prediction = record[key];
        if (prediction === "WAIT") {
          empty[key].wait += 1;
          continue;
        }
        if (!["BUY", "SELL"].includes(prediction)) continue;
        const stats = empty[key];
        stats.count += 1;
        stats[prediction.toLowerCase()] += 1;
        const supportedTrade = prediction === tradeAction;
        if ((net > 0 && supportedTrade) || (net < 0 && !supportedTrade)) {
          stats.correct += 1;
        }
      }
    }
    for (const stats of [empty.chronos, empty.timesfm, empty.llama]) {
      const directionalCount = stats.buy + stats.sell;
      stats.accuracy = stats.count
        ? Number((stats.correct / stats.count).toFixed(3))
        : 0;
      if (directionalCount > 0) {
        const buyRatio = stats.buy / directionalCount;
        const sellRatio = stats.sell / directionalCount;
        if (buyRatio >= 0.8) {
          stats.bias = "BUY";
          stats.biasRatio = Number(buyRatio.toFixed(3));
        } else if (sellRatio >= 0.8) {
          stats.bias = "SELL";
          stats.biasRatio = Number(sellRatio.toFixed(3));
        } else {
          stats.biasRatio = Number(Math.max(buyRatio, sellRatio).toFixed(3));
        }
      }
      if (stats.count >= 8) {
        const smoothedAccuracy = (stats.correct + 3) / (stats.count + 6);
        stats.factor = clamp(0.45 + smoothedAccuracy * 1.15, 0.35, 1.25);
        if (stats.bias !== "NONE" && stats.count >= 10) {
          stats.factor *= stats.biasRatio >= 0.95 ? 0.5 : 0.65;
        }
        if (stats.accuracy < 0.45 && stats.count >= 10) {
          stats.factor *= 0.75;
        }
        stats.factor = Number(clamp(stats.factor, 0.25, 1.25).toFixed(3));
      }
    }
    return empty;
  } catch {
    return empty;
  }
}

function loadTelegramConfig() {
  try {
    const config = JSON.parse(fs.readFileSync(telegramConfigPath, "utf8"));
    if (!config.enabled || !config.botToken || !config.chatId) return null;
    return config;
  } catch {
    return null;
  }
}

function isTesterExecution(values) {
  const mode = String(values.mode || values.run_mode || "").toUpperCase();
  const tester = String(values.tester || values.is_tester || "").toUpperCase();
  return mode === "BACKTEST" || mode === "TESTER" || tester === "YES" || tester === "TRUE" || tester === "1";
}

function telegramDisabledForExecution(config, values) {
  if (!config) return true;
  if (config.disableForTester !== false && isTesterExecution(values)) return true;
  const allowed = config.allowedAccountLogin ?? config.allowedAccountLogins;
  if (allowed) {
    const accountLogin = String(values.account_login || values.accountLogin || "").trim();
    const allowedAccounts = Array.isArray(allowed)
      ? allowed.map((value) => String(value).trim())
      : String(allowed)
          .split(",")
          .map((value) => value.trim());
    if (!accountLogin || !allowedAccounts.includes(accountLogin)) return true;
  }
  return false;
}

async function sendTelegramMessage(config, text) {
  const response = await fetch(
    `https://api.telegram.org/bot${config.botToken}/sendMessage`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: config.chatId, text }),
      signal: AbortSignal.timeout(5000),
    }
  );
  if (!response.ok) throw new Error(`TELEGRAM_HTTP_${response.status}`);
}

function formatTelegramAccountLine(config, values) {
  const accountLogin = String(values.account_login || values.accountLogin || "").trim();
  if (!accountLogin) return "";
  const label = config?.accountLabel ? `${config.accountLabel} | ` : "";
  const mode = values.account_trade_mode || values.accountTradeMode || "-";
  const server = values.account_server || values.accountServer || "-";
  return `Conta: ${label}${mode} ${accountLogin} | ${server}`;
}

function formatExecutionMessage(symbol, values, config = {}) {
  const robot = values.robot_name ? `${values.robot_name} - ` : "";
  const accountLine = formatTelegramAccountLine(config, values);
  if (values.status === "ORDEM_FECHADA") {
    const lines = [
      `${values.result || "RESULTADO"} - ${robot}${symbol}`,
      `Ordem: ${values.direction || "-"} | Lote: ${values.lot || "-"}`,
      `Resultado liquido: ${values.net_result || "0.00"}`,
      `Lucro bruto: ${values.gross_profit || "0.00"}`,
      `Custos: ${values.costs || "0.00"}`,
      `Fechamento: ${values.close_price || "-"}`,
      `Motivo: ${values.close_reason || "-"}`,
      "",
      `TOTAL HOJE (${symbol}): ${values.total_today || "0.00"}`,
      `TOTAL DO ROBO (${symbol}): ${values.total_robot || "0.00"}`,
      `SALDO DA CONTA: ${values.account_balance || "0.00"}`,
    ];
    if (accountLine) lines.splice(1, 0, accountLine);
    return lines.join("\n");
  }
  const heading = {
    ORDEM_ABERTA: "ORDEM ABERTA",
    FALHA: "FALHA AO ABRIR ORDEM",
    VETO: "ENTRADA VETADA",
  }[values.status] || `STATUS: ${values.status || "DESCONHECIDO"}`;
  const lines = [
    `${heading} - ${robot}${symbol}`,
    `Direcao: ${values.execution_action || values.technical_action || "-"}`,
    `Tecnico: ${values.technical_action || "-"} | Score: ${values.technical_score || "-"}`,
    `IA: ${values.ai_action || "-"} | Confianca: ${values.ai_confidence || "-"}%`,
    values.robot_name
      ? `Chronos: ${values.chronos || "-"} | TimesFM: ${values.timesfm || "-"} | Llama: ${values.llama || "-"}`
      : `Confianca hibrida: ${values.hybrid_confidence || "-"}%`,
    `Lote: ${values.lot || "-"}`,
    `Entrada: ${values.entry || "-"}`,
    `Stop: ${values.stop || "-"}`,
    `Alvo: ${values.target || "-"}`,
    `Motivo: ${values.reason || "-"}`,
  ];
  if (accountLine) lines.splice(1, 0, accountLine);
  return lines.join("\n");
}

let notificationsBusy = false;
async function notifyExecutions() {
  if (notificationsBusy) return;
  notificationsBusy = true;
  try { await notifyExecutionsOnce(); }
  finally { notificationsBusy = false; }
}

async function notifyExecutionsOnce() {
  const executionFiles = fs
    .readdirSync(commonRoot)
    .filter((name) => name.startsWith("execution_") && name.endsWith(".txt"));

  if (!executionSnapshotsReady) {
    for (const name of executionFiles) {
      try {
        executionSnapshots.set(name, fs.readFileSync(path.join(commonRoot, name), "utf8"));
      } catch {}
    }
    executionSnapshotsReady = true;
    return;
  }

  const config = loadTelegramConfig();
  for (const name of executionFiles) {
    const executionPath = path.join(commonRoot, name);
    let content;
    try {
      content = fs.readFileSync(executionPath, "utf8");
    } catch {
      continue;
    }
    if (executionSnapshots.get(name) === content) continue;
    executionSnapshots.set(name, content);
    if (!config) continue;

    const values = readKeyValues(content);
    if (telegramDisabledForExecution(config, values)) continue;
    const rawSymbol = name.slice("execution_".length, -".txt".length);
    const symbol = rawSymbol.startsWith("supervisor_")
      ? rawSymbol.slice("supervisor_".length)
      : rawSymbol;
    const ignoredStatuses = new Set([
      "SEM_ORDEM",
      "SEM_ORDEM_ABERTA",
      "MONITORANDO_POSICAO",
    ]);
    if (ignoredStatuses.has(values.status)) continue;
    if (
      values.status === "ORDEM_ABERTA" &&
      (Number(values.open_positions_symbol || 1) <= 0 ||
        String(values.reason || "").toUpperCase().includes("MONITORANDO POSICAO"))
    ) {
      continue;
    }
    try {
      await sendTelegramMessage(config, formatExecutionMessage(symbol, values, config));
    } catch (error) {
      try {
        status(`TELEGRAM_ERROR_${String(error.message).replace(/[\r\n=]/g, " ")}`);
      } catch {}
    }
  }
}

function normalizeDecision(raw, marketData) {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return { action: "WAIT", confidence: 0, reason: "INVALID_RESPONSE" };
  try {
    const parsed = JSON.parse(match[0]);
    if (typeof parsed.confidence !== "number" || !Number.isFinite(parsed.confidence) ||
        parsed.confidence < 0 || parsed.confidence > 100)
      return { action: "WAIT", confidence: 0, reason: "INVALID_CONFIDENCE" };
    let action = ["BUY", "SELL", "WAIT"].includes(parsed.action)
      ? parsed.action
      : "WAIT";
    let confidence = Math.max(0, Math.min(100, Number(parsed.confidence) || 0));
    let reason = String(parsed.reason || "NO_REASON")
      .replace(/[\r\n=]/g, " ")
      .slice(0, 180);
    if (forceDirectionalTest && action === "WAIT") {
      action =
        Number(marketData.ema_fast) >= Number(marketData.ema_slow) ? "BUY" : "SELL";
      confidence = Math.max(20, confidence);
      reason = `FORCED_DEMO_TEST: ${reason}; EMA fallback selected ${action}`;
    }
    return { action, confidence, reason };
  } catch {
    return { action: "WAIT", confidence: 0, reason: "INVALID_JSON" };
  }
}

async function getChronosForecast(request, signal) {
  const response = await fetch(`${CHRONOS_BASE_URL}/forecast`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      closes: requestForecastCloses(request),
      atr: request.atr,
      spread_price: Math.max(0, Number(request.ask) - Number(request.bid)),
    }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`CHRONOS_HTTP_${response.status}`);
  const forecast = await response.json();
  if (!forecast.ok) throw new Error(`CHRONOS_${forecast.error || "ERROR"}`);
  return validateForecast(forecast, "CHRONOS", requestForecastCloses(request).at(-1));
}

async function getTimesFmForecast(request, signal) {
  const response = await fetch(`${TIMESFM_BASE_URL}/forecast`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      closes: requestForecastCloses(request),
      atr: request.atr,
      spread_price: Math.max(0, Number(request.ask) - Number(request.bid)),
    }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`TIMESFM_HTTP_${response.status}`);
  const forecast = await response.json();
  if (!forecast.ok) throw new Error(`TIMESFM_${forecast.error || "ERROR"}`);
  return validateForecast(forecast, "TIMESFM", requestForecastCloses(request).at(-1));
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, Number(value) || 0));
}

function envNumber(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function openLossCapMoneyForRequest(request, symbol) {
  // New EAs export the effective limit, including percent cap and guard OFF (zero).
  // Keep the old policy only for already-loaded EAs during controlled reattachment.
  if (compatibleEaRevisions.has(request.ea_revision)) {
    if (typeof request.open_loss_cap_money !== "number" ||
        !Number.isFinite(request.open_loss_cap_money) || request.open_loss_cap_money < 0) {
      throw new Error("INVALID_RISK_CONTRACT: limite efetivo do MT5 ausente ou invalido");
    }
    return request.open_loss_cap_money;
  }
  const normalizedSymbol = String(symbol || "").toUpperCase();
  const rawCap = normalizedSymbol.includes("BTC")
    ? envNumber("AI_TRADER_BTC_OPEN_LOSS_CAP_MONEY", 2.00)
    : normalizedSymbol.includes("ETH")
      ? envNumber("AI_TRADER_ETH_OPEN_LOSS_CAP_MONEY", 1.50)
      : normalizedSymbol.includes("XAU")
        ? envNumber("AI_TRADER_XAU_OPEN_LOSS_CAP_MONEY", 1.50)
        : envNumber("AI_TRADER_DEFAULT_OPEN_LOSS_CAP_MONEY", 1.50);
  const configuredCap = Math.max(0, rawCap);
  if (!configuredCap) return 0;

  const accountReference = Math.max(
    0,
    Number(request.account_risk_reference) || 0,
    Number(request.account_equity) || 0,
    Number(request.account_balance) || 0
  );
  if (!accountReference) return configuredCap;

  const pctCap = normalizedSymbol.includes("BTC")
    ? accountReference * 0.30
    : accountReference * 0.10;
  return Math.max(0, Math.min(configuredCap, pctCap || configuredCap));
}

function flowScalpProfitTargetMoneyForRequest(request, symbol) {
  return 0;
}

function numericSeries(value) {
  return strictSeries(value);
}

function requestCloses(request) {
  return numericSeries(request.closes_60 || request.candles?.map((candle) => candle.c) || []);
}

function requestHighs(request) {
  const highs = numericSeries(request.highs_60 || request.candles?.map((candle) => candle.h) || []);
  return highs.length ? highs : requestCloses(request);
}

function requestLows(request) {
  const lows = numericSeries(request.lows_60 || request.candles?.map((candle) => candle.l) || []);
  return lows.length ? lows : requestCloses(request);
}

function requestMacroCloses(request) {
  const macro = numericSeries(request.closes_180);
  return macro.length >= 80 ? macro : requestCloses(request);
}

function requestMacroHighs(request) {
  const macro = numericSeries(request.highs_180);
  if (macro.length >= 80) return macro;
  const highs = requestHighs(request);
  return highs.length ? highs : requestMacroCloses(request);
}

function requestMacroLows(request) {
  const macro = numericSeries(request.lows_180);
  if (macro.length >= 80) return macro;
  const lows = requestLows(request);
  return lows.length ? lows : requestMacroCloses(request);
}

function requestVolumeRatio(request) {
  return volumeStatsForRequest(request).ratio;
}

// 2026-11-12: SuperTrend direction from the request series (period 10, mult 3).
function superTrendSnapshot(request, period = 10, mult = 3) {
  const highs = requestMacroHighs(request);
  const lows = requestMacroLows(request);
  const closes = requestMacroCloses(request);
  if (closes.length < period + 2) return { direction: 0, bars: closes.length };
  const atr = average(closes.map((value, index) => {
    if (index === 0) return highs[0] - lows[0];
    const prev = closes[index - 1];
    return Math.max(highs[index] - lows[index], Math.abs(highs[index] - prev), Math.abs(lows[index] - prev));
  }).slice(0, period + 2));
  if (!(atr > 0)) return { direction: 0, bars: closes.length };
  // Wilder ATR progression
  const tr = closes.map((value, index) => {
    if (index === 0) return highs[0] - lows[0];
    const prev = closes[index - 1];
    return Math.max(highs[index] - lows[index], Math.abs(highs[index] - prev), Math.abs(lows[index] - prev));
  });
  let atrSeries = [];
  atrSeries[period - 1] = tr.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  for (let i = period; i < tr.length; i += 1) {
    atrSeries[i] = (atrSeries[i - 1] * (period - 1) + tr[i]) / period;
  }
  const hl2 = closes.map((value, index) => (highs[index] + lows[index]) / 2);
  const basicUb = hl2.map((value, index) => value + mult * (atrSeries[index] || atr));
  const basicLb = hl2.map((value, index) => value - mult * (atrSeries[index] || atr));
  const ub = basicUb.slice();
  const lb = basicLb.slice();
  const trend = new Array(closes.length).fill(1);
  for (let i = 1; i < closes.length; i += 1) {
    ub[i] = (basicUb[i] < ub[i - 1] || closes[i - 1] > ub[i - 1]) ? basicUb[i] : ub[i - 1];
    lb[i] = (basicLb[i] > lb[i - 1] || closes[i - 1] < lb[i - 1]) ? basicLb[i] : lb[i - 1];
    if (trend[i - 1] === 1) trend[i] = closes[i] < lb[i] ? -1 : 1;
    else trend[i] = closes[i] > ub[i] ? 1 : -1;
  }
  return { direction: trend.at(-1), bars: closes.length };
}

// 2026-11-12: RSI(period) on the last period+1 closes of
function rsiShort(closes, period) {
  if (!Array.isArray(closes) || closes.length < period + 1) return 50;
  const slice = closes.slice(-period - 1);
  let gain = 0, loss = 0;
  for (let i = 1; i < slice.length; i += 1) {
    const d = slice[i] - slice[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  gain /= period; loss /= period;
  if (loss === 0) return 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

function requestDirectionalPathQuality(request, direction, lookback = 12) {
  const closes = requestCloses(request).slice(-Math.max(3, lookback));
  const atr = Math.max(0, Number(request.atr) || 0);
  const side = centralSide(direction);
  if (closes.length < 3 || atr <= 0 || side === "WAIT") {
    return { efficiency: 0, netAtr: 0, grossAtr: 0, bars: closes.length };
  }

  let grossMove = 0;
  for (let index = 1; index < closes.length; index += 1) {
    grossMove += Math.abs(closes[index] - closes[index - 1]);
  }
  const rawNet = closes.at(-1) - closes[0];
  const directionalNet = side === "BUY" ? rawNet : -rawNet;
  return {
    efficiency: grossMove > 0 ? clamp(directionalNet / grossMove, 0, 1) : 0,
    netAtr: directionalNet / atr,
    grossAtr: grossMove / atr,
    bars: closes.length,
  };
}

function channelEntryConflictAssessment(request, channelMap, direction, options = {}) {
  const side = centralSide(direction);
  const opposite = side === "BUY" ? "SELL" : side === "SELL" ? "BUY" : "WAIT";
  const edge = channelMap?.edgeSignal;
  const edgeSide = centralSide(edge?.direction);
  const type = String(edge?.type || "").toUpperCase();
  const confidence = Number(edge?.confidenceBase ?? edge?.confidence) || 0;
  const opposed = side !== "WAIT" && edgeSide === opposite;
  const breakoutAgainst = opposed && confidence >= 58 &&
    (type.includes("BREAKOUT") || type.includes("ROMPIDO")) && !options.strongBreakout;
  const path = requestDirectionalPathQuality(request, opposite, 12);
  const sign = opposite === "BUY" ? 1 : -1;
  const shortProgressAtr = Number(edge?.shortSlopeAtr) * sign;
  const lastProgressAtr = Number(edge?.closeChangeAtr) * sign;
  // A long-range channel is not entry timing: require a current, multi-bar reaction.
  const rejectionAgainst = assetProfileFor(request.symbol).id !== "DEFAULT" &&
    opposed && type === "REJEICAO" && confidence >= 54 &&
    path.bars === 12 && path.netAtr >= 0.55 &&
    shortProgressAtr >= 0.25 && lastProgressAtr >= -0.10;
  return {
    breakoutAgainst,
    rejectionAgainst,
    blocked: rejectionAgainst || (breakoutAgainst && !options.marketValidatedOverride),
    opposite,
    path,
    shortProgressAtr: Number.isFinite(shortProgressAtr) ? shortProgressAtr : null,
    lastProgressAtr: Number.isFinite(lastProgressAtr) ? lastProgressAtr : null,
    label: rejectionAgainst
      ? `Reacao de ${opposite === "BUY" ? "compra no fundo" : "venda no topo"}; aguardar retomada da ${side === "BUY" ? "compra" : "venda"}`
      : "Borda do canal contra",
  };
}

function requestForecastCloses(request) {
  const macro = requestMacroCloses(request);
  return macro.length >= 80 ? macro : requestCloses(request);
}

function average(values) {
  return values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : 0;
}

function regressionSlope(values) {
  if (values.length < 2) return 0;
  const n = values.length;
  const xMean = (n - 1) / 2;
  const yMean = average(values);
  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < n; i += 1) {
    const x = i - xMean;
    numerator += x * (values[i] - yMean);
    denominator += x * x;
  }
  return denominator > 0 ? numerator / denominator : 0;
}

function detectTrendDrift(request) {
  const closes = requestCloses(request);
  if (closes.length < 24) return null;

  let atr = Math.abs(Number(request.atr)) || 0;
  if (atr <= 0) {
    const deltas = closes.slice(-14).map((value, index, array) =>
      index === 0 ? 0 : Math.abs(value - array[index - 1])
    );
    atr = average(deltas.slice(1));
  }
  if (atr <= 0) return null;

  const latest = closes.at(-1);
  const rsi = Number(request.rsi) || 50;
  const volumeRatio = requestVolumeRatio(request);

  const netAtr = (bars) => {
    const slice = closes.slice(-bars);
    if (slice.length < bars) return 0;
    return (slice.at(-1) - slice[0]) / atr;
  };
  const stepStats = (bars) => {
    const slice = closes.slice(-bars);
    let up = 0;
    let down = 0;
    for (let i = 1; i < slice.length; i++) {
      if (slice[i] > slice[i - 1]) up += 1;
      else if (slice[i] < slice[i - 1]) down += 1;
    }
    return { up, down, total: Math.max(1, slice.length - 1) };
  };
  const positionInRange = (bars) => {
    const slice = closes.slice(-bars);
    const low = Math.min(...slice);
    const high = Math.max(...slice);
    return high > low ? (latest - low) / (high - low) : 0.5;
  };

  const midNet = netAtr(12);
  const longNet = netAtr(30);
  const shortNet = netAtr(6);
  const steps12 = stepStats(12);
  const steps20 = stepStats(20);
  const fast = average(closes.slice(-5));
  const slow = average(closes.slice(-20));
  const fastSlowAtr = (fast - slow) / atr;
  const pos20 = positionInRange(20);

  const buildCandidate = (direction) => {
    const sign = direction === "BUY" ? 1 : -1;
    const signedMid = midNet * sign;
    const signedLong = longNet * sign;
    const signedShort = shortNet * sign;
    const dirSteps12 = direction === "BUY" ? steps12.up : steps12.down;
    const oppSteps12 = direction === "BUY" ? steps12.down : steps12.up;
    const dirSteps20 = direction === "BUY" ? steps20.up : steps20.down;
    const oppSteps20 = direction === "BUY" ? steps20.down : steps20.up;
    const stepBias =
      ((dirSteps12 - oppSteps12) / steps12.total +
        (dirSteps20 - oppSteps20) / steps20.total) / 2;
    const signedFastSlowAtr = fastSlowAtr * sign;
    const trendMoveOk =
      signedMid >= 1.15 ||
      signedLong >= 2.0 ||
      (signedMid >= 0.75 && signedLong >= 1.35);
    const gradualPressureOk =
      (signedMid >= 1.25 && signedLong >= 1.80 && signedFastSlowAtr >= 0.35) ||
      (signedLong >= 2.20 && signedFastSlowAtr >= 0.55);
    const stepOk = dirSteps12 >= 7 || dirSteps20 >= 12 || gradualPressureOk;
    const structureOk = direction === "BUY"
      ? latest > slow || fastSlowAtr >= 0.10
      : latest < slow || fastSlowAtr <= -0.10;
    const pullbackOk = signedShort >= -0.45;
    const notChasingWrongEnd = direction === "BUY" ? pos20 >= 0.15 : pos20 <= 0.85;
    const rsiOk = direction === "BUY" ? rsi <= 82 : rsi >= 18;

    const volumeBoost = volumeRatio >= 1.15 ? 4 : volumeRatio >= 0.85 ? 1 : -2;
    const strength = clamp(
      44 +
        Math.max(0, signedMid) * 5 +
        Math.max(0, signedLong) * 2 +
        Math.max(0, stepBias) * 12 +
        (structureOk ? 4 : 0) +
        volumeBoost,
      0,
      76
    );

    if (
      trendMoveOk &&
      stepOk &&
      structureOk &&
      pullbackOk &&
      notChasingWrongEnd &&
      rsiOk &&
      strength >= 52
    ) {
      return {
        direction,
        confidenceBase: strength,
        midNetAtr: signedMid,
        longNetAtr: signedLong,
        shortNetAtr: signedShort,
        dirSteps12,
        oppSteps12,
        dirSteps20,
        oppSteps20,
        volumeRatio,
        reason:
          `TRENDFLOW_DRIFT ${direction} 12=${signedMid.toFixed(2)}ATR ` +
          `30=${signedLong.toFixed(2)}ATR passos=${dirSteps12}/${steps12.total} ` +
          `slope=${signedFastSlowAtr.toFixed(2)}ATR ` +
          `vol=${volumeRatio.toFixed(2)}x rsi=${rsi.toFixed(1)}`,
      };
    }
    return null;
  };

  const candidates = [buildCandidate("BUY"), buildCandidate("SELL")]
    .filter(Boolean)
    .sort((a, b) => b.confidenceBase - a.confidenceBase);
  return candidates[0] || null;
}

function detectMacroTrend(request) {
  const closes = requestMacroCloses(request);
  if (closes.length < 50) return null;

  let atr = Math.abs(Number(request.atr)) || 0;
  if (atr <= 0) {
    const deltas = closes.slice(-30).map((value, index, array) =>
      index === 0 ? 0 : Math.abs(value - array[index - 1])
    );
    atr = average(deltas.slice(1));
  }
  if (atr <= 0) return null;

  const latest = closes.at(-1);
  const bars = closes.length;
  const mediumBars = Math.min(90, bars - 1);
  const slopeWindow = closes.slice(-Math.min(120, bars));
  const slopeAtr = regressionSlope(slopeWindow) * slopeWindow.length / atr;
  const fullNetAtr = (latest - closes[0]) / atr;
  const mediumNetAtr = (latest - closes.at(-1 - mediumBars)) / atr;
  const fast = average(closes.slice(-20));
  const slow = average(closes.slice(-60));
  const emaAtr = (fast - slow) / atr;
  const range = closes.slice(-Math.min(120, bars));
  const rangeLow = Math.min(...range);
  const rangeHigh = Math.max(...range);
  const rangePosition = rangeHigh > rangeLow ? (latest - rangeLow) / (rangeHigh - rangeLow) : 0.5;

  const buildCandidate = (direction) => {
    const sign = direction === "BUY" ? 1 : -1;
    const signedFull = fullNetAtr * sign;
    const signedMedium = mediumNetAtr * sign;
    const signedSlope = slopeAtr * sign;
    const signedEma = emaAtr * sign;
    const trendOk =
      signedMedium >= 2.4 ||
      signedFull >= 4.0 ||
      (signedSlope >= 1.75 && signedEma >= 0.35);
    const structureOk = signedEma >= 0.25 && signedSlope >= 0.65;
    const confidence = clamp(
      48 +
        Math.max(0, signedMedium) * 3.5 +
        Math.max(0, signedFull) * 1.3 +
        Math.max(0, signedSlope) * 4 +
        Math.max(0, signedEma) * 6,
      0,
      84
    );

    if (trendOk && structureOk && confidence >= 58) {
      return {
        direction,
        confidenceBase: confidence,
        fullNetAtr: signedFull,
        mediumNetAtr: signedMedium,
        slopeAtr: signedSlope,
        emaAtr: signedEma,
        rangePosition,
        reason:
          `MACROTREND_ZOOM ${direction} ${mediumBars}=${signedMedium.toFixed(2)}ATR ` +
          `full=${signedFull.toFixed(2)}ATR slope=${signedSlope.toFixed(2)}ATR ` +
          `ema=${signedEma.toFixed(2)}ATR pos=${rangePosition.toFixed(2)}`,
      };
    }
    return null;
  };

  const candidates = [buildCandidate("BUY"), buildCandidate("SELL")]
    .filter(Boolean)
    .sort((a, b) => b.confidenceBase - a.confidenceBase);
  return candidates[0] || null;
}

function regressionLine(values) {
  if (values.length < 2) return null;
  const n = values.length;
  const slope = regressionSlope(values);
  const xMean = (n - 1) / 2;
  const intercept = average(values) - slope * xMean;
  return {
    slope,
    start: intercept,
    end: intercept + slope * (n - 1),
    next: intercept + slope * n,
  };
}

function detectChannelMap(request, macroTrend = null, trendDrift = null) {
  const closes = requestMacroCloses(request);
  const highs = requestMacroHighs(request);
  const lows = requestMacroLows(request);
  const bars = Math.min(140, closes.length, highs.length, lows.length);
  if (bars < 60) return null;

  let atr = Math.abs(Number(request.atr)) || 0;
  if (atr <= 0) {
    const deltas = closes.slice(-30).map((value, index, array) =>
      index === 0 ? 0 : Math.abs(value - array[index - 1])
    );
    atr = average(deltas.slice(1));
  }
  if (atr <= 0) return null;

  const closeSlice = closes.slice(-bars);
  const highSlice = highs.slice(-bars);
  const lowSlice = lows.slice(-bars);
  const latest = closeSlice.at(-1);
  if (!Number.isFinite(latest)) return null;

  const highLine = regressionLine(highSlice);
  const lowLine = regressionLine(lowSlice);
  const closeLine = regressionLine(closeSlice);
  if (!highLine || !lowLine || !closeLine) return null;

  const highSlopeAtr = (highLine.slope * bars) / atr;
  const lowSlopeAtr = (lowLine.slope * bars) / atr;
  const closeSlopeAtr = (closeLine.slope * bars) / atr;
  const fullNetAtr = (latest - closeSlice[0]) / atr;
  const upChannel =
    highSlopeAtr >= 1.05 &&
    lowSlopeAtr >= 1.05 &&
    closeSlopeAtr >= 1.20 &&
    fullNetAtr >= 1.80;
  const downChannel =
    highSlopeAtr <= -1.05 &&
    lowSlopeAtr <= -1.05 &&
    closeSlopeAtr <= -1.20 &&
    fullNetAtr <= -1.80;
  if (!upChannel && !downChannel) return null;

  const direction = upChannel && downChannel
    ? closeSlopeAtr >= 0 ? "BUY" : "SELL"
    : upChannel
      ? "BUY"
      : "SELL";
  let upperNow = highLine.end;
  let lowerNow = lowLine.end;
  let upperNext = highLine.next;
  let lowerNext = lowLine.next;
  let upperSlope = highLine.slope;
  let lowerSlope = lowLine.slope;
  if (upperNow < lowerNow) {
    [upperNow, lowerNow] = [lowerNow, upperNow];
    [upperNext, lowerNext] = [lowerNext, upperNext];
    [upperSlope, lowerSlope] = [lowerSlope, upperSlope];
  }

  const avgRange = average(highSlice.map((value, index) => value - lowSlice[index]));
  const width = Math.max(upperNow - lowerNow, avgRange, atr * 0.80);
  if (width <= 0) return null;

  const rawPosition = (latest - lowerNow) / width;
  const position = clamp(rawPosition, 0, 1);
  const lowerOutsideAtr = Math.max(0, (lowerNow - latest) / atr);
  const upperOutsideAtr = Math.max(0, (latest - upperNow) / atr);
  const volumeRatio = requestVolumeRatio(request);
  const rsi = Number(request.rsi) || 50;
  const recentBars = Math.min(5, highSlice.length, lowSlice.length, closeSlice.length);
  const recentHigh = Math.max(...highSlice.slice(-recentBars));
  const recentLow = Math.min(...lowSlice.slice(-recentBars));
  const prevClose = closeSlice.at(-2) ?? latest;
  const shortAnchor = closeSlice.at(-Math.min(7, closeSlice.length)) ?? prevClose;
  const closeChangeAtr = (latest - prevClose) / atr;
  const shortSlopeAtr = (latest - shortAnchor) / atr;
  const breakAgeBarsFor = (side) => {
    const lastIndex = closeSlice.length - 1;
    // 2026-10-15: a janela era de 4 velas. Passado 4 candles sem cruzar a
    // linha de novo, o rompimento virava "antigo" e deixava de existir - o
    // robo perdia o rompimento de vez se nao entrasse na primeira janela.
    // Agora olha 12 velas por padrao (AI_TRADER_BREAK_AGE_BARS).
    const breakAgeWindow = Math.max(
      2,
      Math.round(envNumber("AI_TRADER_BREAK_AGE_BARS", 12))
    );
    const firstIndex = Math.max(1, lastIndex - breakAgeWindow);
    const slope = side === "BUY" ? upperSlope : lowerSlope;
    const lineNow = side === "BUY" ? upperNow : lowerNow;
    for (let index = lastIndex; index >= firstIndex; index -= 1) {
      const barsAgo = lastIndex - index;
      const lineAt = lineNow - slope * barsAgo;
      const previousLineAt = lineNow - slope * (barsAgo + 1);
      const currentClose = closeSlice[index];
      const previousClose = closeSlice[index - 1];
      const crossed = side === "BUY"
        ? currentClose > lineAt + atr * 0.05 && previousClose <= previousLineAt + atr * 0.05
        : currentClose < lineAt - atr * 0.05 && previousClose >= previousLineAt - atr * 0.05;
      if (crossed) return barsAgo;
    }
    return null;
  };
  const buyBreakAgeBars = breakAgeBarsFor("BUY");
  const sellBreakAgeBars = breakAgeBarsFor("SELL");
  const bounceFromLowerAtr = (latest - recentLow) / atr;
  const rejectFromUpperAtr = (recentHigh - latest) / atr;
  const lowerDistanceAtr = (latest - lowerNow) / atr;
  const upperDistanceAtr = (upperNow - latest) / atr;
  const touchedLower =
    recentLow <= lowerNow + atr * 0.45 ||
    lowerDistanceAtr <= 0.45 ||
    lowerOutsideAtr > 0;
  const touchedUpper =
    recentHigh >= upperNow - atr * 0.45 ||
    upperDistanceAtr <= 0.45 ||
    upperOutsideAtr > 0;
  const belowChannel =
    lowerOutsideAtr >= 0.45 ||
    (latest < lowerNow && prevClose < lowerNow && shortSlopeAtr <= -0.45) ||
    (lowerOutsideAtr >= 0.20 && closeChangeAtr <= -0.18 && volumeRatio >= 1.15);
  const aboveChannel =
    upperOutsideAtr >= 0.45 ||
    (latest > upperNow && prevClose > upperNow && shortSlopeAtr >= 0.45) ||
    (upperOutsideAtr >= 0.20 && closeChangeAtr >= 0.18 && volumeRatio >= 1.15);
  // A projected line can cross a falling/rising price without a directional breakout.
  const directionalChannel = assetProfileFor(request.symbol).id !== "DEFAULT";
  // 2026-11-05: exigir fechamento do lado de fora da borda do canal antes de
  // considerar rompimento valido. Sem isso, pavio que toca a linha e fecha de
  // volta dentro do canal gerava sinal falso de BREAKOUT_CONTINUATION.
  // Controlado por AI_TRADER_CHANNEL_CLOSE_BREAK_ATR (default 0.10 ATR de
  // margem; 0 exige apenas o close do lado de fora).
  const minCloseBreakAtr = envNumber("AI_TRADER_CHANNEL_CLOSE_BREAK_ATR", 0.10);
  const closeAboveChannel = latest > upperNow + minCloseBreakAtr * atr;
  const closeBelowChannel = latest < lowerNow - minCloseBreakAtr * atr;
  const advancesAbove = (shortSlopeAtr >= 0.45 && closeChangeAtr >= -0.10) ||
    (buyBreakAgeBars === 0 && closeChangeAtr >= 0.18);
  const advancesBelow = (shortSlopeAtr <= -0.45 && closeChangeAtr <= 0.10) ||
    (sellBreakAgeBars === 0 && closeChangeAtr <= -0.18);
  const breakAboveConfirmed = aboveChannel && closeAboveChannel && (!directionalChannel || advancesAbove);
  const breakBelowConfirmed = belowChannel && closeBelowChannel && (!directionalChannel || advancesBelow);
  const outsideWithoutConfirmation = directionalChannel &&
    ((aboveChannel && !breakAboveConfirmed) || (belowChannel && !breakBelowConfirmed));
  const lowerRejected =
    touchedLower &&
    !belowChannel &&
    bounceFromLowerAtr >= 0.28 &&
    closeChangeAtr >= -0.10 &&
    shortSlopeAtr >= -0.25;
  const upperRejected =
    touchedUpper &&
    !aboveChannel &&
    rejectFromUpperAtr >= 0.28 &&
    closeChangeAtr <= 0.10 &&
    shortSlopeAtr <= 0.25;
  const channelInvalidatedAgainst =
    (direction === "BUY" && belowChannel) ||
    (direction === "SELL" && aboveChannel);
  const widthAtr = width / atr;
  const slopeStrength = Math.min(
    Math.abs(highSlopeAtr),
    Math.abs(lowSlopeAtr),
    Math.abs(closeSlopeAtr)
  );
  const parallelPenalty = Math.abs(highSlopeAtr - lowSlopeAtr) * 1.25;
  const alignedVotes =
    (macroTrend?.direction === direction ? 1 : 0) +
    (trendDrift?.direction === direction ? 1 : 0) +
    (String(request.core_direction || "WAIT").toUpperCase() === direction ? 1 : 0) +
    (String(request.market_flow_direction || "WAIT").toUpperCase() === direction ? 1 : 0);
  const channelZone =
    direction === "BUY"
      ? position <= 0.35
        ? "PULLBACK"
        : position >= 0.82
          ? "TOPO_CUIDADO"
          : "MEIO_CANAL"
      : position >= 0.65
        ? "PULLBACK"
        : position <= 0.18
          ? "FUNDO_CUIDADO"
          : "MEIO_CANAL";
  const outsidePenalty =
    direction === "BUY" ? Math.min(18, lowerOutsideAtr * 12) : Math.min(18, upperOutsideAtr * 12);
  const invalidationPenalty = channelInvalidatedAgainst ? 18 : 0;
  const confidence = clamp(
    46 +
      Math.min(24, slopeStrength * 4.2) +
      Math.min(12, Math.abs(fullNetAtr) * 0.8) +
      alignedVotes * 4 -
      Math.min(12, parallelPenalty) -
      outsidePenalty -
      invalidationPenalty,
    0,
    88
  );
  if (confidence < 54 && !channelInvalidatedAgainst) return null;

  let edgeSignal = null;
  const buildEdgeSignal = (edge, signalDirection, type, baseConfidence, detail) => {
    const target = signalDirection === "BUY" ? upperNext : lowerNext;
    const breakAgeBars = signalDirection === "BUY" ? buyBreakAgeBars : sellBreakAgeBars;
    const alignedEdgeVotes =
      (macroTrend?.direction === signalDirection ? 1 : 0) +
      (trendDrift?.direction === signalDirection ? 1 : 0) +
      (String(request.core_direction || "WAIT").toUpperCase() === signalDirection ? 1 : 0) +
      (String(request.market_flow_direction || "WAIT").toUpperCase() === signalDirection ? 1 : 0);
    const edgeConfidence = clamp(
      baseConfidence +
        alignedEdgeVotes * 4 +
        Math.min(8, Math.abs(shortSlopeAtr) * 4) +
        (volumeRatio >= 1.20 ? 5 : volumeRatio >= 0.90 ? 1 : -3),
      0,
      90
    );
    return {
      direction: signalDirection,
      type,
      edge,
      confidenceBase: edgeConfidence,
      target,
      alignedVotes: alignedEdgeVotes,
      breakAgeBars,
      closeChangeAtr,
      shortSlopeAtr,
      volumeRatio,
      reason:
        `CHANNEL_EDGE ${type} ${signalDirection} ${edge} ${edgeConfidence.toFixed(0)}% ` +
        `pos=${position.toFixed(2)} alvo=${target.toFixed(2)} ` +
        `idadeBreak=${Number.isFinite(breakAgeBars) ? `${breakAgeBars}v` : "antigo"} ` +
        `bounce=${bounceFromLowerAtr.toFixed(2)}ATR reject=${rejectFromUpperAtr.toFixed(2)}ATR ` +
        `dC=${closeChangeAtr.toFixed(2)}ATR slope=${shortSlopeAtr.toFixed(2)}ATR ` +
        `vol=${volumeRatio.toFixed(2)}x rsi=${rsi.toFixed(1)} | ${detail}`,
    };
  };
  if (breakBelowConfirmed) {
    edgeSignal = buildEdgeSignal(
      "FUNDO",
      "SELL",
      "BREAKOUT_CONTINUATION FUNDO_ROMPIDO",
      58,
      "fundo do canal rompeu; procurar proximo fundo"
    );
  } else if (breakAboveConfirmed) {
    edgeSignal = buildEdgeSignal(
      "TOPO",
      "BUY",
      "BREAKOUT_CONTINUATION TOPO_ROMPIDO",
      58,
      "topo do canal rompeu; procurar proximo topo"
    );
  } else if (lowerRejected) {
    edgeSignal = buildEdgeSignal(
      "FUNDO",
      "BUY",
      "REJEICAO",
      54,
      "fundo do canal segurou; procurar proximo topo"
    );
  } else if (upperRejected) {
    edgeSignal = buildEdgeSignal(
      "TOPO",
      "SELL",
      "REJEICAO",
      54,
      "topo do canal segurou; procurar proximo fundo"
    );
  }

  const channelBreakZone = direction === "BUY" ? "TESTE_SUPORTE" : "TESTE_RESISTENCIA";
  const label = `CANAL_${direction === "BUY" ? "ALTA" : "BAIXA"}_${
    outsideWithoutConfirmation ? "FORA_SEM_CONFIRMACAO" : channelInvalidatedAgainst ? channelBreakZone : channelZone
  }`;
  const extremeNote =
    outsideWithoutConfirmation ? "preco fora da linha projetada, sem avanco direcional confirmado" : channelInvalidatedAgainst
      ? direction === "BUY"
        ? "fundo do canal rompeu contra a alta"
        : "topo do canal rompeu contra a baixa"
      : direction === "BUY"
      ? position >= 0.82
        ? "preco perto da borda superior"
        : "ainda ha espaco no canal"
      : position <= 0.18
        ? "preco perto da borda inferior"
        : "ainda ha espaco no canal";

  return {
    direction,
    confidenceBase: confidence,
    label,
    position,
    upperNow,
    lowerNow,
    upperNext,
    lowerNext,
    widthAtr,
    // 2026-11-07: distancia da cotacao atual para fora de cada linha do canal.
    // O portao de rompimento usa isso para nao confundir tendencia esticada
    // (preco ja 1.4 ATR acima da linha ha 11 velas) com rompimento novo.
    upperOutsideAtr,
    lowerOutsideAtr,
    highSlopeAtr,
    lowSlopeAtr,
    closeSlopeAtr,
    fullNetAtr,
    extremeRisk:
      (direction === "BUY" && position >= 0.82) ||
      (direction === "SELL" && position <= 0.18),
    channelInvalidatedAgainst,
    outsideWithoutConfirmation,
    pullbackZone: channelZone === "PULLBACK",
    edgeSignal,
    reason:
      `CHANNEL_MAP ${label} | ${direction} ${confidence.toFixed(0)}% ` +
      `pos=${position.toFixed(2)} raw=${rawPosition.toFixed(2)} width=${widthAtr.toFixed(2)}ATR ` +
      `slopeH=${highSlopeAtr.toFixed(2)} slopeL=${lowSlopeAtr.toFixed(2)} ` +
      `slopeC=${closeSlopeAtr.toFixed(2)} net=${fullNetAtr.toFixed(2)}ATR ` +
      `foraInf=${lowerOutsideAtr.toFixed(2)}ATR foraSup=${upperOutsideAtr.toFixed(2)}ATR ` +
      `nextL=${lowerNext.toFixed(2)} nextH=${upperNext.toFixed(2)} | ${extremeNote}` +
      (edgeSignal ? ` | ${edgeSignal.reason}` : ""),
  };
}

function channelMapStateKey(request) {
  const symbol = String(
    request.symbol ||
      request.local_symbol ||
      request.chart_symbol ||
      request._symbol ||
      "UNKNOWN"
  ).toUpperCase();
  return [symbol, request.timeframe ?? "", request.account_login ?? "",
    request.account_trade_mode ?? "", boolish(request.tester) ? "TESTER" : "LIVE"].join("|");
}

function cloneChannelMap(channelMap) {
  if (!channelMap) return null;
  return {
    ...channelMap,
    edgeSignal: channelMap.edgeSignal ? { ...channelMap.edgeSignal } : null,
  };
}

function channelEdgeStateKey(edgeSignal) {
  if (!edgeSignal) return "WAIT";
  return [
    edgeSignal.direction || "WAIT",
    edgeSignal.type || "",
    edgeSignal.edge || "",
  ].join("|");
}

function alignedChannelEdgeBreakout(channelMap, direction, request = {}) {
  const side = String(direction || "WAIT").toUpperCase();
  const edge = channelMap?.edgeSignal;
  if (!edge || edge.direction !== side) return false;
  const type = String(edge.type || "").toUpperCase();
  if (!type.includes("BREAKOUT_CONTINUATION")) return false;
  const edgeConfidence = clamp(
    Number(edge.confidenceBase ?? edge.confidence ?? edge.confidence_base) || 0,
    0,
    100
  );
  if (edgeConfidence < 68) return false;

  const directionalBreakoutShape =
    (side === "BUY" && type.includes("TOPO_ROMPIDO")) ||
    (side === "SELL" && type.includes("FUNDO_ROMPIDO"));
  if (
    directionalBreakoutShape &&
    edgeConfidence >= 78 &&
    (Number(edge.alignedVotes) || 0) >= 2
  ) {
    return true;
  }

  const coreDirection = String(request.core_direction || "WAIT").toUpperCase();
  const flowDirection = String(request.market_flow_direction || "WAIT").toUpperCase();
  const coreStrength = clamp(Number(request.core_strength) || 0, 0, 100);
  const flowStrength = clamp(Number(request.market_flow_strength) || 0, 0, 100);
  const coreAndFlowAligned =
    coreDirection === side &&
    coreStrength >= 68 &&
    flowDirection === side &&
    flowStrength >= 68;
  const highConfidenceSingleAlignment =
    edgeConfidence >= 78 &&
    (
      coreDirection === side ||
      flowDirection === side ||
      String(request.technical_action || "WAIT").toUpperCase() === side
    );

  return coreAndFlowAligned || highConfidenceSingleAlignment;
}

function stabilizeChannelMap(request, rawChannelMap) {
  const key = channelMapStateKey(request);
  const now = Date.now();
  const cached = channelMapStability.get(key);
  const previous = cached && now - cached.lastSeenMs <= 10 * 60 * 1000 ? cached : null;

  if (!rawChannelMap) {
    if (previous) {
      previous.missing = (previous.missing || 0) + 1;
      previous.lastSeenMs = now;
      if (previous.missing >= 3) channelMapStability.delete(key);
    }
    return null;
  }

  const current = cloneChannelMap(rawChannelMap);
  current.extremeRisk =
    !alignedChannelEdgeBreakout(current, current.direction, request) &&
    (
      (current.direction === "BUY" && (current.position ?? 0.5) >= 0.82) ||
      (current.direction === "SELL" && (current.position ?? 0.5) <= 0.18)
    );
  if (!previous?.stable) {
    channelMapStability.set(key, {
      stable: current,
      pending: null,
      missing: 0,
      lastSeenMs: now,
    });
    return current;
  }

  const stable = previous.stable;
  const directionChanged = stable.direction !== current.direction;
  const currentBreakout = alignedChannelEdgeBreakout(current, current.edgeSignal?.direction, request);
  const strongNewChannel =
    current.confidenceBase >= Math.max(72, (Number(stable.confidenceBase) || 0) + 8) ||
    currentBreakout;

  if (directionChanged) {
    const pending =
      previous.pending?.direction === current.direction
        ? {
            direction: current.direction,
            count: previous.pending.count + 1,
            firstSeenMs: previous.pending.firstSeenMs,
          }
        : { direction: current.direction, count: 1, firstSeenMs: now };

    previous.pending = pending;
    previous.missing = 0;
    previous.lastSeenMs = now;

    if (!strongNewChannel && pending.count < 2) {
      return null;
    }

    current.reason +=
      ` | CHANNEL_STABLE troca_confirmada ${stable.direction}->${current.direction}` +
      ` count=${pending.count}`;
    channelMapStability.set(key, {
      stable: current,
      pending: null,
      missing: 0,
      lastSeenMs: now,
    });
    return current;
  }

  const positionShift = Math.abs((stable.position ?? 0.5) - (current.position ?? 0.5));
  const confidenceShift = Math.abs((Number(stable.confidenceBase) || 0) - (Number(current.confidenceBase) || 0));
  const edgeChanged = channelEdgeStateKey(stable.edgeSignal) !== channelEdgeStateKey(current.edgeSignal);
  const alpha = positionShift > 0.18 || confidenceShift > 14 || edgeChanged ? 0.70 : 0.35;

  current.position = clamp(
    (stable.position ?? 0.5) * (1 - alpha) +
      (current.position ?? 0.5) * alpha,
    0,
    1
  );
  current.confidenceBase = clamp(
    (Number(stable.confidenceBase) || 0) * 0.25 +
      (Number(current.confidenceBase) || 0) * 0.75,
    0,
    90
  );
  current.extremeRisk =
    !alignedChannelEdgeBreakout(current, current.direction, request) &&
    (
      (current.direction === "BUY" && current.position >= 0.82) ||
      (current.direction === "SELL" && current.position <= 0.18)
    );
  current.pullbackZone =
    current.direction === "BUY" ? current.position <= 0.35 : current.position >= 0.65;
  current.reason +=
    ` | CHANNEL_STABLE suavizado pos=${current.position.toFixed(2)}` +
    ` prev=${Number(stable.position ?? 0.5).toFixed(2)}`;

  channelMapStability.set(key, {
    stable: current,
    pending: null,
    missing: 0,
    lastSeenMs: now,
  });
  return current;
}

function priorExtremes(highs, lows, lookback) {
  const size = Math.min(
    Math.max(0, Math.floor(lookback)),
    highs.length - 1,
    lows.length - 1
  );
  if (size < 3) return null;
  const startHigh = Math.max(0, highs.length - 1 - size);
  const startLow = Math.max(0, lows.length - 1 - size);
  const priorHighs = highs.slice(startHigh, highs.length - 1);
  const priorLows = lows.slice(startLow, lows.length - 1);
  if (!priorHighs.length || !priorLows.length) return null;
  return {
    high: Math.max(...priorHighs),
    low: Math.min(...priorLows),
    bars: Math.min(priorHighs.length, priorLows.length),
  };
}

function detectStructureMap(request, macroTrend = null, trendDrift = null, breakoutTrap = null, breakoutContinuation = null) {
  const closes = requestCloses(request);
  const highs = requestHighs(request);
  const lows = requestLows(request);
  const macroCloses = requestMacroCloses(request);
  const macroHighs = requestMacroHighs(request);
  const macroLows = requestMacroLows(request);
  const latest = Number(closes.at(-1) ?? macroCloses.at(-1));
  if (!Number.isFinite(latest)) return null;

  let atr = Math.abs(Number(request.atr)) || 0;
  if (atr <= 0 && closes.length >= 15) {
    const deltas = closes.slice(-14).map((value, index, array) =>
      index === 0 ? 0 : Math.abs(value - array[index - 1])
    );
    atr = average(deltas.slice(1));
  }
  if (atr <= 0) return null;

  const minor = priorExtremes(highs, lows, 12);
  const major = priorExtremes(highs.length >= 50 ? highs : macroHighs, lows.length >= 50 ? lows : macroLows, 48);
  const macro = priorExtremes(macroHighs, macroLows, Math.min(120, macroHighs.length - 1));
  if (!minor && !major && !macro) return null;

  const breakOf = (extreme, scope, thresholdAtr) => {
    if (!extreme) return null;
    const buffer = atr * thresholdAtr;
    if (latest > extreme.high + buffer) {
      return {
        scope,
        direction: "BUY",
        level: extreme.high,
        distanceAtr: (latest - extreme.high) / atr,
      };
    }
    if (latest < extreme.low - buffer) {
      return {
        scope,
        direction: "SELL",
        level: extreme.low,
        distanceAtr: (extreme.low - latest) / atr,
      };
    }
    return null;
  };

  const minorBreak = breakOf(minor, "MINOR", 0.08);
  const majorBreak = breakOf(major, "MAJOR", 0.12);
  const macroBreak = breakOf(macro, "MACRO", 0.16);
  const strongestBreak = macroBreak || majorBreak || minorBreak;
  const macroPosition = macro && macro.high > macro.low
    ? (latest - macro.low) / (macro.high - macro.low)
    : 0.5;

  let broadDirection = "WAIT";
  let broadConfidence = 0;
  if (macroTrend?.direction && macroTrend.confidenceBase >= 58) {
    broadDirection = macroTrend.direction;
    broadConfidence = macroTrend.confidenceBase;
  } else if (trendDrift?.direction && trendDrift.confidenceBase >= 58) {
    broadDirection = trendDrift.direction;
    broadConfidence = trendDrift.confidenceBase;
  } else if (macroCloses.length >= 60) {
    const net = (latest - macroCloses.at(-60)) / atr;
    if (net >= 1.4) {
      broadDirection = "BUY";
      broadConfidence = clamp(52 + net * 4, 52, 72);
    } else if (net <= -1.4) {
      broadDirection = "SELL";
      broadConfidence = clamp(52 + Math.abs(net) * 4, 52, 72);
    }
  }

  const oppositeBreak =
    broadDirection !== "WAIT" &&
    strongestBreak &&
    strongestBreak.direction !== broadDirection
      ? strongestBreak
      : null;
  const sameDirectionBreak =
    broadDirection !== "WAIT" &&
    strongestBreak &&
    strongestBreak.direction === broadDirection
      ? strongestBreak
      : null;
  const recentCloses = closes.slice(-8);
  const recentHighs = (highs.length ? highs : closes).slice(-16);
  const recentLows = (lows.length ? lows : closes).slice(-16);
  const shortNetAtr = recentCloses.length >= 2
    ? (recentCloses.at(-1) - recentCloses[0]) / atr
    : 0;
  const upSteps = recentCloses.filter((value, index, array) => index > 0 && value > array[index - 1]).length;
  const downSteps = recentCloses.filter((value, index, array) => index > 0 && value < array[index - 1]).length;
  const recentHigh = recentHighs.length ? Math.max(...recentHighs) : latest;
  const recentLow = recentLows.length ? Math.min(...recentLows) : latest;
  const fallFromRecentHighAtr = Math.max(0, (recentHigh - latest) / atr);
  const riseFromRecentLowAtr = Math.max(0, (latest - recentLow) / atr);
  const sellImpulseDistance = Math.max(fallFromRecentHighAtr, Math.abs(Math.min(0, shortNetAtr)));
  const buyImpulseDistance = Math.max(riseFromRecentLowAtr, Math.abs(Math.max(0, shortNetAtr)));
  const sellImpulseStrong =
    sellImpulseDistance >= 1.15 &&
    (shortNetAtr <= -0.55 || downSteps >= 4);
  const buyImpulseStrong =
    buyImpulseDistance >= 1.15 &&
    (shortNetAtr >= 0.55 || upSteps >= 4);
  let impulseDirection = "WAIT";
  let impulseDistanceAtr = 0;
  if (!strongestBreak && (sellImpulseStrong || buyImpulseStrong)) {
    if (sellImpulseStrong && (!buyImpulseStrong || sellImpulseDistance >= buyImpulseDistance)) {
      impulseDirection = "SELL";
      impulseDistanceAtr = sellImpulseDistance;
    } else {
      impulseDirection = "BUY";
      impulseDistanceAtr = buyImpulseDistance;
    }
  }
  const impulseAgainstBroad =
    impulseDirection !== "WAIT" &&
    broadDirection !== "WAIT" &&
    impulseDirection !== broadDirection;
  const impulseReversalCandidate =
    impulseAgainstBroad &&
    (impulseDistanceAtr >= 1.55 ||
      (impulseDirection === "SELL" && shortNetAtr <= -0.90) ||
      (impulseDirection === "BUY" && shortNetAtr >= 0.90));
  const impulseContinuation =
    impulseDirection !== "WAIT" &&
    !impulseAgainstBroad;
  const oppositeContinuation =
    oppositeBreak &&
    breakoutContinuation?.direction === oppositeBreak.direction &&
    breakoutContinuation.confidenceBase >= 55;
  const reversalCandidate =
    !!oppositeBreak &&
    (oppositeBreak.scope !== "MINOR" ||
      oppositeBreak.distanceAtr >= 0.90 ||
      !!oppositeContinuation);
  const pullbackAgainstTrend =
    !!oppositeBreak &&
    oppositeBreak.scope === "MINOR" &&
    !reversalCandidate;

  let direction = broadDirection;
  let label = "ESTRUTURA_LATERAL";
  if (reversalCandidate) {
    direction = oppositeBreak.direction;
    label = "REVERSAO_POSSIVEL_" + direction;
  } else if (impulseReversalCandidate) {
    direction = impulseDirection;
    label = `IMPULSO_${direction}_CONTRA_${broadDirection}`;
    broadConfidence = Math.max(
      broadConfidence,
      clamp(54 + impulseDistanceAtr * 7, 56, 78)
    );
  } else if (pullbackAgainstTrend) {
    label = `PULLBACK_${oppositeBreak.direction}_CONTRA_${broadDirection}`;
  } else if (sameDirectionBreak) {
    label = `ROMPIMENTO_${sameDirectionBreak.scope}_${broadDirection}`;
  } else if (impulseContinuation) {
    direction = impulseDirection;
    label = `IMPULSO_${direction}_INTERNO`;
    broadConfidence = Math.max(
      broadConfidence,
      clamp(52 + impulseDistanceAtr * 6, 54, 76)
    );
  } else if (broadDirection !== "WAIT") {
    label = `TENDENCIA_${broadDirection}_SEGURANDO`;
  } else if (strongestBreak) {
    direction = strongestBreak.direction;
    label = `ROMPIMENTO_CURTO_${direction}`;
    broadConfidence = Math.max(broadConfidence, 48 + strongestBreak.distanceAtr * 8);
  }

  const levels = [];
  if (minor) levels.push(`mH=${minor.high.toFixed(2)} mL=${minor.low.toFixed(2)}`);
  if (major) levels.push(`MH=${major.high.toFixed(2)} ML=${major.low.toFixed(2)}`);
  if (macro) levels.push(`macroH=${macro.high.toFixed(2)} macroL=${macro.low.toFixed(2)} pos=${macroPosition.toFixed(2)}`);
  const breakText = strongestBreak
    ? `${strongestBreak.scope}_${strongestBreak.direction} ${strongestBreak.distanceAtr.toFixed(2)}ATR`
    : "sem rompimento";
  const impulseText = impulseDirection !== "WAIT"
    ? ` | impulso=${impulseDirection} ${impulseDistanceAtr.toFixed(2)}ATR short=${shortNetAtr.toFixed(2)}ATR`
    : "";

  return {
    direction,
    broadDirection,
    confidenceBase: clamp(broadConfidence, 0, 88),
    label,
    macroPosition,
    minorHigh: minor?.high || 0,
    minorLow: minor?.low || 0,
    majorHigh: major?.high || 0,
    majorLow: major?.low || 0,
    macroHigh: macro?.high || 0,
    macroLow: macro?.low || 0,
    strongestBreakDirection: strongestBreak?.direction || "WAIT",
    strongestBreakScope: strongestBreak?.scope || "NONE",
    strongestBreakDistanceAtr: strongestBreak?.distanceAtr || 0,
    impulseDirection,
    impulseDistanceAtr,
    impulseShortNetAtr: shortNetAtr,
    impulseAgainstBroad,
    pullbackAgainstTrend,
    reversalCandidate,
    reason: `STRUCTURE_MAP ${label} | amplo=${broadDirection} ${broadConfidence.toFixed(0)}% | ${breakText}${impulseText} | ${levels.join(" | ")}`,
  };
}

function detectBreakoutTrap(request) {
  const closes = requestCloses(request);
  if (closes.length < 10) return null;

  const lookback = 6;
  const latest = closes.at(-1);
  const previous = closes.at(-2);
  const prior = closes.slice(Math.max(0, closes.length - 1 - lookback), closes.length - 1);
  if (prior.length < lookback || !Number.isFinite(latest) || !Number.isFinite(previous)) {
    return null;
  }

  let atr = Math.abs(Number(request.atr)) || 0;
  if (atr <= 0) {
    const deltas = closes.slice(-14).map((value, index, array) =>
      index === 0 ? 0 : Math.abs(value - array[index - 1])
    );
    atr = deltas.reduce((sum, value) => sum + value, 0) / Math.max(1, deltas.length - 1);
  }
  if (atr <= 0) return null;

  const support = Math.min(...prior);
  const resistance = Math.max(...prior);
  const useLiveSpreadBreakout = /^(SOLUSDm|XRPUSDm)$/i.test(String(request.symbol || ""));
  const bid = useLiveSpreadBreakout && Number.isFinite(Number(request.bid)) ? Number(request.bid) : latest;
  const ask = useLiveSpreadBreakout && Number.isFinite(Number(request.ask)) ? Number(request.ask) : latest;
  const upPrice = Math.max(latest, ask);
  const downPrice = Math.min(latest, bid);
  const buffer = atr * 0.03;
  const minimumBreak = atr * 0.10;
  const lastFour = closes.slice(-4);
  const downSteps = lastFour.filter((value, index, array) => index > 0 && value < array[index - 1]).length;
  const upSteps = lastFour.filter((value, index, array) => index > 0 && value > array[index - 1]).length;

  if (
    downPrice <= support - buffer &&
    support - downPrice >= minimumBreak &&
    (downPrice < previous || downSteps >= 2)
  ) {
    return {
      direction: "SELL",
      opposite: "BUY",
      support,
      resistance,
      price: downPrice,
      atr,
      distanceAtr: (support - downPrice) / atr,
      reason: `FUNDO_ROMPIDO suporte=${support.toFixed(2)} preco=${downPrice.toFixed(2)} atr=${atr.toFixed(2)}`,
    };
  }

  if (
    upPrice >= resistance + buffer &&
    upPrice - resistance >= minimumBreak &&
    (upPrice > previous || upSteps >= 2)
  ) {
    return {
      direction: "BUY",
      opposite: "SELL",
      support,
      resistance,
      price: upPrice,
      atr,
      distanceAtr: (upPrice - resistance) / atr,
      reason: `TOPO_ROMPIDO resistencia=${resistance.toFixed(2)} preco=${upPrice.toFixed(2)} atr=${atr.toFixed(2)}`,
    };
  }

  return null;
}

function oppositeOf(direction) {
  return direction === "BUY" ? "SELL" : direction === "SELL" ? "BUY" : "WAIT";
}

function detectBreakoutContinuation(request, breakoutTrap = null) {
  const closes = requestCloses(request);
  if (closes.length < 10) return null;

  const lookback = 6;
  const latest = closes.at(-1);
  const previous = closes.at(-2);
  const prior = closes.slice(Math.max(0, closes.length - 1 - lookback), closes.length - 1);
  if (prior.length < lookback || !Number.isFinite(latest) || !Number.isFinite(previous)) {
    return null;
  }

  let atr = Math.abs(Number(request.atr)) || 0;
  if (atr <= 0) {
    const deltas = closes.slice(-14).map((value, index, array) =>
      index === 0 ? 0 : Math.abs(value - array[index - 1])
    );
    atr = deltas.reduce((sum, value) => sum + value, 0) / Math.max(1, deltas.length - 1);
  }
  if (atr <= 0) return null;

  const support = Math.min(...prior);
  const resistance = Math.max(...prior);
  const useLiveSpreadBreakout = /^(SOLUSDm|XRPUSDm)$/i.test(String(request.symbol || ""));
  const bid = useLiveSpreadBreakout && Number.isFinite(Number(request.bid)) ? Number(request.bid) : latest;
  const ask = useLiveSpreadBreakout && Number.isFinite(Number(request.ask)) ? Number(request.ask) : latest;
  const upPrice = Math.max(latest, ask);
  const downPrice = Math.min(latest, bid);
  const rsi = Number(request.rsi) || 50;
  const lastFour = closes.slice(-4);
  const upSteps = lastFour.filter((value, index, array) => index > 0 && value > array[index - 1]).length;
  const downSteps = lastFour.filter((value, index, array) => index > 0 && value < array[index - 1]).length;
  const topDistanceAtr = (upPrice - resistance) / atr;
  const bottomDistanceAtr = (support - downPrice) / atr;
  const volumeRatio = requestVolumeRatio(request);
  const minDistanceAtr = 0.55;
  const maxRsiBuy = 88;
  const minRsiSell = 12;
  const strongBreakoutByDistanceOrVolume = (distanceAtr) =>
    distanceAtr >= 0.85 || volumeRatio >= 1.35;

  if (
    (breakoutTrap?.direction === "BUY" || latest > resistance) &&
    topDistanceAtr >= minDistanceAtr &&
    upPrice > previous &&
    upSteps >= 2 &&
    (rsi <= maxRsiBuy || strongBreakoutByDistanceOrVolume(topDistanceAtr))
  ) {
    return {
      direction: "BUY",
      opposite: "SELL",
      confidenceBase: clamp(45 + topDistanceAtr * 12 + upSteps * 2, 45, 68),
      distanceAtr: topDistanceAtr,
      referencePrice: resistance,
      atr,
      reason: `BREAKOUT_CONTINUATION BUY topo=${resistance.toFixed(2)} preco=${upPrice.toFixed(2)} distATR=${topDistanceAtr.toFixed(2)} rsi=${rsi.toFixed(1)} vol=${volumeRatio.toFixed(2)}x`,
    };
  }

  if (
    (breakoutTrap?.direction === "SELL" || latest < support) &&
    bottomDistanceAtr >= minDistanceAtr &&
    downPrice < previous &&
    downSteps >= 2 &&
    (rsi >= minRsiSell || strongBreakoutByDistanceOrVolume(bottomDistanceAtr))
  ) {
    return {
      direction: "SELL",
      opposite: "BUY",
      confidenceBase: clamp(45 + bottomDistanceAtr * 12 + downSteps * 2, 45, 68),
      distanceAtr: bottomDistanceAtr,
      referencePrice: support,
      atr,
      reason: `BREAKOUT_CONTINUATION SELL fundo=${support.toFixed(2)} preco=${downPrice.toFixed(2)} distATR=${bottomDistanceAtr.toFixed(2)} rsi=${rsi.toFixed(1)} vol=${volumeRatio.toFixed(2)}x`,
    };
  }

  return null;
}

function detectEarlyTrendContinuation(request, context = {}) {
  const { channelMap = null, trendDrift = null, structureMap = null, macroTrend = null } = context;
  const closes = requestCloses(request);
  if (closes.length < 24) return null;

  let atr = Math.abs(Number(request.atr)) || 0;
  if (atr <= 0) {
    const deltas = closes.slice(-14).map((value, index, array) =>
      index === 0 ? 0 : Math.abs(value - array[index - 1])
    );
    atr = average(deltas.slice(1));
  }
  if (atr <= 0) return null;

  const direction = String(request.core_direction || "WAIT").toUpperCase();
  if (direction !== "BUY" && direction !== "SELL") return null;
  const opposite = oppositeOf(direction);
  const sign = direction === "BUY" ? 1 : -1;
  const coreStrength = clamp(Number(request.core_strength) || 0, 0, 100);
  const marketFlowDirection = String(request.market_flow_direction || "WAIT").toUpperCase();
  const marketFlowStrength = clamp(Number(request.market_flow_strength) || 0, 0, 100);
  const technicalAction = String(request.technical_action || request.phoenix_action || "WAIT").toUpperCase();
  const technicalStrength = Number(request.technical_strength) || 0;
  const rawPhoenixAction = String(request.phoenix_action || "WAIT").toUpperCase();
  const technicalAligned =
    technicalAction === direction &&
    (Math.abs(technicalStrength) >= 1 || rawPhoenixAction === direction);
  const coreAligned = coreStrength >= 70;
  const flowAligned = marketFlowDirection === direction && marketFlowStrength >= 68;
  if (!coreAligned || !flowAligned || !technicalAligned) return null;

  const intactChannelDirection = channelMapIntactDirection(channelMap);
  const effectiveChannelDirection = channelMapEffectiveDirection(channelMap);
  if (
    effectiveChannelDirection !== "WAIT" &&
    effectiveChannelDirection !== direction &&
    channelMap.confidenceBase >= 62 &&
    !alignedChannelEdgeBreakout(channelMap, direction, request)
  ) {
    return null;
  }
  if (channelMap?.edgeSignal) return null;

  let channelPosition = null;
  if (intactChannelDirection === direction) {
    channelPosition = Number(channelMap.position);
    if (channelMap.extremeRisk) return null;
    if (direction === "SELL" && channelPosition <= 0.22) return null;
    if (direction === "BUY" && channelPosition >= 0.78) return null;
  }

  const netAtrForBars = (bars) => {
    const slice = closes.slice(-bars);
    if (slice.length < Math.min(bars, closes.length)) return 0;
    return ((slice.at(-1) - slice[0]) / atr) * sign;
  };
  const stepStats = (bars) => {
    const slice = closes.slice(-bars);
    let directional = 0;
    let oppositeSteps = 0;
    for (let i = 1; i < slice.length; i++) {
      if (direction === "BUY") {
        if (slice[i] > slice[i - 1]) directional += 1;
        else if (slice[i] < slice[i - 1]) oppositeSteps += 1;
      } else {
        if (slice[i] < slice[i - 1]) directional += 1;
        else if (slice[i] > slice[i - 1]) oppositeSteps += 1;
      }
    }
    return { directional, oppositeSteps, total: Math.max(1, slice.length - 1) };
  };

  const recentNetAtr = netAtrForBars(8);
  const midNetAtr = netAtrForBars(14);
  const longNetAtr = netAtrForBars(30);
  const steps8 = stepStats(8);
  const steps16 = stepStats(16);
  const rsi = Number(request.rsi) || 50;
  const volumeRatio = requestVolumeRatio(request);
  if (volumeRatio < 0.65) return null;
  if (direction === "BUY" && rsi >= 78) return null;
  if (direction === "SELL" && rsi <= 22) return null;
  if (recentNetAtr < 0.45 && midNetAtr < 0.85) return null;
  if (longNetAtr < 1.15 && midNetAtr < 1.10) return null;
  if (steps8.directional < 4 && steps16.directional < 8) return null;

  const trendOk =
    trendDrift?.direction === direction &&
    trendDrift.confidenceBase >= 52;
  const structureOk =
    structureMap?.direction === direction &&
    (
      structureMap.confidenceBase >= 52 ||
      (
        structureMap.impulseDirection === direction &&
        structureMap.impulseDistanceAtr >= 0.90
      )
    );
  const macroOk =
    macroTrend?.direction === direction &&
    macroTrend.confidenceBase >= 58;
  const coreNetAtr = (Number(request.core_net_atr) || 0) * sign;
  if (!trendOk && !structureOk && !macroOk && coreNetAtr < 1.40) return null;

  const macroAgainst =
    macroTrend?.direction === opposite &&
    macroTrend.confidenceBase >= 78;
  if (macroAgainst && longNetAtr < 2.0 && marketFlowStrength < 86) return null;

  const channelBonus =
    intactChannelDirection === direction
      ? channelMap.pullbackZone
        ? 6
        : 3
      : 0;
  const confidence = clamp(
    46 +
      Math.max(0, recentNetAtr) * 5 +
      Math.max(0, midNetAtr) * 3 +
      Math.max(0, longNetAtr) * 2 +
      Math.max(0, steps16.directional - steps16.oppositeSteps) * 1.1 +
      (trendOk ? 5 : 0) +
      (structureOk ? 5 : 0) +
      (macroOk ? 4 : 0) +
      (volumeRatio >= 1.10 ? 3 : 0) +
      channelBonus,
    50,
    76
  );
  if (confidence < 56) return null;

  const channelText = Number.isFinite(channelPosition)
    ? `pos=${channelPosition.toFixed(2)}`
    : "semCanal";
  return {
    direction,
    opposite,
    confidenceBase: confidence,
    channelPosition,
    recentNetAtr,
    midNetAtr,
    longNetAtr,
    reason:
      `EARLY_TREND_CONTINUATION ${direction} meioFluxo ${confidence.toFixed(0)}% ` +
      `${channelText} 8=${recentNetAtr.toFixed(2)}ATR ` +
      `14=${midNetAtr.toFixed(2)}ATR 30=${longNetAtr.toFixed(2)}ATR ` +
      `passos=${steps16.directional}/${steps16.total} core=${coreStrength.toFixed(0)}% ` +
      `fluxo=${marketFlowStrength.toFixed(0)}% tecnico=${technicalAction} ` +
      `vol=${volumeRatio.toFixed(2)}x rsi=${rsi.toFixed(1)}`,
  };
}

/* =====================================================================
 * 2026-10-15 - PORTAO DE EXPANSAO
 *
 * Diagnostico do dia 15/10: das 29 entradas, ZERO foram autorizadas por um
 * rompimento. 25 nem sequer tinham leitura de borda. O rompimento valia ate
 * +26 pontos de score (addSource "rompimento") e nao ter rompimento nao
 * descontava nada - macro + core + trendflow bastavam para bater a margem.
 *
 * Esta funcao classifica, para um lado, ate onde o mercado "explodiu" na
 * direcao do trade. Ela olha DUAS coisas, porque o rompimento de canal nao e
 * a unica forma de o mercado explodir:
 *
 *   ROMPIMENTO - topo/fundo do canal furado de verdade, ou continuacao forte
 *   EXPLOSAO   - o preco saiu do extremo recente com forca, com passos
 *                confirmados, mesmo SEM canal desenhado. E o mesmo
 *                fenomeno visto por outra lente: nao ha linha para furar,
 *                mas o movimento existe.
 *   PARCIAL    - so ha indicio fraco (rejeicao, armadilha fraca)
 *   NENHUM     - nada. O trade entrou sem o mercado ter se movido.
 *
 * Regra deliberada: isto e PORTAO COM FOLGA, nunca bloqueio rigido.
 * Quem nao tem desconto pontos e continua podendo entrar. Quem tem
 * expansao recebe bonus, porque o usuario pediu explicitamente para o robo
 * explorar a explosao em vez de apenas respeita-la.
 * ===================================================================== */
function expansionState(direction, context = {}, request = {}) {
  const side = String(direction || "WAIT").toUpperCase();
  const {
    channelMap = null,
    structureMap = null,
    breakoutContinuation = null,
    breakoutTrap = null,
  } = context;
  const base = { side, level: "NENHUM", age: null, distanceAtr: 0, detail: "sem expansao" };
  if (side !== "BUY" && side !== "SELL") return base;

  // confidenceOf e sideOf sao const LOCAIS de buildTrendContext. Esta funcao
  // vive no escopo do modulo, entao precisa do clamp global direto.
  const pct = (value) => clamp(Number(value) || 0, 0, 100);

  const volumeRatio = requestVolumeRatio(request);

  /* ---- 1. rompimento de topo/fundo do canal, na direcao do trade ---- */
  const edge = channelMap?.edgeSignal;
  const edgeType = String(edge?.type || "").toUpperCase();
  const edgeConfidence = pct(edge?.confidenceBase ?? edge?.confidence);
  const token = side === "BUY" ? "TOPO_ROMPIDO" : "FUNDO_ROMPIDO";
  if (
    centralSide(edge?.direction) === side &&
    edgeType.includes("BREAKOUT_CONTINUATION") &&
    edgeType.includes(token) &&
    edgeConfidence >= 62
  ) {
    const age = edge?.breakAgeBars == null ? NaN : Number(edge.breakAgeBars);
    return {
      side,
      level: "ROMPIMENTO",
      age: Number.isFinite(age) ? age : null,
      distanceAtr: 0,
      detail:
        `${token} conf=${edgeConfidence.toFixed(0)}%` +
        (Number.isFinite(age) ? ` idade=${age}v` : " idade=antigo") +
        ` vol=${volumeRatio.toFixed(2)}x`,
    };
  }

  /* ---- 2. continuacao de rompimento (fora do canal) ---- */
  const continuationConfidence = pct(
    breakoutContinuation?.confidenceBase ?? breakoutContinuation?.confidence
  );
  if (
    centralSide(breakoutContinuation?.direction) === side &&
    continuationConfidence >= 60
  ) {
    return {
      side,
      level: "ROMPIMENTO",
      age: null,
      distanceAtr: Number(breakoutContinuation?.distanceAtr) || 0,
      detail:
        `CONTINUACAO conf=${continuationConfidence.toFixed(0)}%` +
        ` vol=${volumeRatio.toFixed(2)}x`,
    };
  }

  if (centralSide(structureMap?.strongestBreakDirection) === side &&
      Number(structureMap?.strongestBreakDistanceAtr) > 0) {
    return { ...base, level: "ROMPIMENTO", distanceAtr: Number(structureMap.strongestBreakDistanceAtr),
      detail: `ESTRUTURA ${structureMap.strongestBreakScope || ""} ${side}` };
  }

  /* ---- 3. EXPLOSAO: o mercado saiu do extremo com forca, sem canal ----
   * O structureMap ja mede isso (impulseDirection / impulseDistanceAtr,
   * >=1,15 ATR com passos confirmados). Reaproveitado em vez de criar
   * conceito novo - Regra 5. */
  const impulseSide = centralSide(structureMap?.impulseDirection);
  const impulseDistance = Number(structureMap?.impulseDistanceAtr) || 0;
  const impulseNet = Number(structureMap?.impulseShortNetAtr) || 0;
  const explosionMin = Math.max(0.4, envNumber("AI_TRADER_EXPLOSION_MIN_ATR", 1.15));
  // o ternario precisa de parenteses: sem eles a precedencia faz o teste
  // virar (A && B && BUY) ? ... : ... e devolve verdadeiro para SELL
  const explosionConfirms =
    side === "BUY" ? impulseNet > 0 : impulseNet < 0;
  if (
    impulseSide === side &&
    impulseDistance >= explosionMin &&
    explosionConfirms &&
    centralSide(breakoutTrap?.direction) === side &&
    Number(breakoutTrap?.distanceAtr) >= 0.40
  ) {
    return {
      side,
      level: "EXPLOSAO",
      age: null,
      distanceAtr: impulseDistance,
      detail:
        `EXPLOSAO ${impulseDistance.toFixed(2)}ATR ` +
        `(net ${impulseNet >= 0 ? "+" : ""}${impulseNet.toFixed(2)}ATR)`,
    };
  }

  /* ---- 4. REJEICAO de borda: tocou a extremidade, voltou e segurou ----
   * 2026-10-15: isto estava sendo tratado como PARCIAL e ficava bloqueado
   * pelo portao de expansao. Mas e justamente o cenario que o usuario pediu
   * ("vender quando o topo segura"), e e uma leitura que o robo ja fazia:
   * L2085 monta REJEICAO/TOPO/SELL e L2077 monta REJEICAO/FUNDO/BUY.
   * A verificacao da extremidade impede o absurdo: rejeitar o topo so vale
   * para VENDER, rejeitar o fundo so vale para COMPRAR. */
  const edgeName = String(edge?.edge || "").toUpperCase();
  const expectedEdge = side === "BUY" ? "FUNDO" : "TOPO";
  if (
    centralSide(edge?.direction) === side &&
    edgeType === "REJEICAO" &&
    edgeName === expectedEdge &&
    edgeConfidence >= 54
  ) {
    return {
      side,
      level: "REJEICAO",
      age: null,
      distanceAtr: 0,
      detail:
        `REJEICAO ${edgeName} conf=${edgeConfidence.toFixed(0)}% ` +
        `(topo segurou -> procura fundo / fundo segurou -> procura topo)`,
    };
  }

  /* ---- 5. so ha indicio fraco: borda fraca, ou armadilha fraca ----
   * Uma rejeicao na extremidade oposta e contraditoria com o lado do trade:
   * "o topo segurou" nao sustenta compra nenhuma. Cai em NENHUM, para nao
   * virar nem um desconto descore. */
  const contradictoryRejection =
    edgeType === "REJEICAO" &&
    edgeName &&
    edgeName !== expectedEdge &&
    centralSide(edge?.direction) === side;

  if (!contradictoryRejection && centralSide(edge?.direction) === side && edgeConfidence >= 54) {
    return {
      side,
      level: "PARCIAL",
      age: null,
      distanceAtr: 0,
      detail: `BORDA ${edgeType || "?"} conf=${edgeConfidence.toFixed(0)}% (sem confirmacao)`,
    };
  }
  if (
    centralSide(breakoutTrap?.direction) === side &&
    (Number(breakoutTrap?.distanceAtr) || 0) >= 0.40
  ) {
    return {
      side,
      level: "PARCIAL",
      age: null,
      distanceAtr: Number(breakoutTrap?.distanceAtr) || 0,
      detail: `ARMADILHA ${Number(breakoutTrap?.distanceAtr).toFixed(2)}ATR (sem confirmacao)`,
    };
  }

  return base;
}

function buildTrendContext(request, context = {}) {
  const {
    channelMap = null,
    trendDrift = null,
    structureMap = null,
    macroTrend = null,
    breakoutTrap = null,
    breakoutContinuation = null,
    earlyTrendContinuation = null,
  } = context;
  const clean = (value) => String(value || "")
    .replace(/[\r\n=]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const sideOf = (value) => {
    const side = String(value || "WAIT").trim().toUpperCase();
    return side === "BUY" || side === "SELL" ? side : "WAIT";
  };
  const confidenceOf = (value, fallback = 0) => {
    const numeric = Number(value);
    return clamp(Number.isFinite(numeric) ? numeric : fallback, 0, 100);
  };
  const book = {
    BUY: { score: 0, reasons: [] },
    SELL: { score: 0, reasons: [] },
  };
  const add = (direction, points, label) => {
    const side = sideOf(direction);
    if (side === "WAIT" || !Number.isFinite(points) || points <= 0) return;
    const value = clamp(points, 0, 36);
    book[side].score += value;
    if (label) book[side].reasons.push(`+${value.toFixed(1)} ${clean(label)}`);
  };
  const subtract = (direction, points, label) => {
    const side = sideOf(direction);
    if (side === "WAIT" || !Number.isFinite(points) || points <= 0) return;
    const value = clamp(points, 0, 36);
    book[side].score -= value;
    if (label) book[side].reasons.push(`-${value.toFixed(1)} ${clean(label)}`);
  };
  const addSource = (name, source, multiplier, floor, ceiling) => {
    const side = sideOf(source?.direction);
    if (side === "WAIT") return;
    const confidence = confidenceOf(source?.confidenceBase ?? source?.confidence);
    if (confidence <= 0) return;
    add(side, clamp(confidence * multiplier, floor, ceiling), `${name} ${side}: ${source?.reason || source?.label || ""}`);
  };

  const coreDirection = sideOf(request.core_direction);
  const coreStrength = confidenceOf(request.core_strength);
  if (coreDirection !== "WAIT" && coreStrength >= 45) {
    add(coreDirection, clamp(coreStrength * 0.22, 7, 22), `core ${coreDirection} ${coreStrength.toFixed(0)}% ${request.core_trend_label || ""}`);
  }

  const flowDirection = sideOf(request.market_flow_direction);
  const flowStrength = confidenceOf(request.market_flow_strength);
  if (flowDirection !== "WAIT" && flowStrength >= 45) {
    add(flowDirection, clamp(flowStrength * 0.18, 6, 18), `fluxo ${flowDirection} ${flowStrength.toFixed(0)}% ${request.market_flow_label || ""}`);
  }

  const volumeRatio = requestVolumeRatio(request);
  const validatedBreakoutAligned = (direction) => {
    const side = sideOf(direction);
    if (side === "WAIT") return false;
    const structureBreakConfirmed = side === "BUY"
      ? request.core_broke_top === true
      : request.core_broke_bottom === true;
    const continuationConfirmed =
      breakoutContinuation?.direction === side &&
      confidenceOf(breakoutContinuation?.confidenceBase ?? breakoutContinuation?.confidence) >= 64 &&
      volumeRatio >= 1.10;
    const rawBreakConfirmed =
      breakoutTrap?.direction === side &&
      (Number(breakoutTrap?.distanceAtr) || 0) >= 0.55 &&
      volumeRatio >= 1.15;
    const channelBreakConfirmed =
      alignedChannelEdgeBreakout(channelMap, side, request) &&
      confidenceOf(channelMap?.edgeSignal?.confidenceBase ?? channelMap?.edgeSignal?.confidence) >= 72 &&
      volumeRatio >= 1.10;
    return structureBreakConfirmed || continuationConfirmed || rawBreakConfirmed || channelBreakConfirmed;
  };

  const trendContextChannelDirection = channelMapIntactDirection(channelMap);
  const trendContextChannelMap = trendContextChannelDirection !== "WAIT" ? channelMap : null;
  addSource("macro", macroTrend, 0.28, 8, 24);
  addSource("trendflow", trendDrift, 0.26, 8, 22);
  addSource("estrutura", structureMap, 0.24, 7, structureMap?.reversalCandidate ? 22 : 20);
  addSource("canal", trendContextChannelMap, trendContextChannelMap?.extremeRisk ? 0.12 : 0.24, 4, trendContextChannelMap?.pullbackZone ? 22 : 18);
  addSource("borda", channelMap?.edgeSignal, 0.30, 7, 24);
  addSource("rompimento", breakoutContinuation, 0.34, 10, 26);
  addSource("tendencia inicial", earlyTrendContinuation, 0.28, 8, 24);

  /* ---- ajustes do portao de expansao (todos por env var, reversiveis) ---- */
  const expansionGateEnabled = envNumber("AI_TRADER_EXPANSION_GATE", 1) !== 0;
  const expansionBySide = { BUY: null, SELL: null };
  const expansionMissingPenalty = Math.max(0, envNumber("AI_TRADER_EXPANSION_MISSING_PENALTY", 16));
  const expansionPartialPenalty = Math.max(0, envNumber("AI_TRADER_EXPANSION_PARTIAL_PENALTY", 6));
  const expansionBreakoutBonus = Math.max(0, envNumber("AI_TRADER_EXPANSION_BREAKOUT_BONUS", 6));
  const expansionExplosionBonus = Math.max(0, envNumber("AI_TRADER_EXPANSION_EXPLOSION_BONUS", 12));
  const expansionRejectionBonus = Math.max(0, envNumber("AI_TRADER_EXPANSION_REJECTION_BONUS", 8));
  if (breakoutTrap) {
    add(
      breakoutTrap.direction,
      clamp(9 + (Number(breakoutTrap.distanceAtr) || 0) * 10, 8, 24),
      `rompimento bruto ${breakoutTrap.reason || ""}`
    );
  }

  for (const direction of ["BUY", "SELL"]) {
    const opposite = oppositeOf(direction);
    const macroOpposite =
      sideOf(macroTrend?.direction) === opposite &&
      confidenceOf(macroTrend?.confidenceBase ?? macroTrend?.confidence) >= 70;
    const flowOpposite =
      flowDirection === opposite &&
      flowStrength >= 70;
    const structureOpposite =
      sideOf(structureMap?.direction) === opposite &&
      confidenceOf(structureMap?.confidenceBase ?? structureMap?.confidence) >= 65;
    const alignedBreakout = validatedBreakoutAligned(direction);

    /* ---- PORTAO DE EXPANSAO (2026-10-15) ----
     * Regra pedida: o rompimento/explosao tem que ter acontecido para dar
     * entrada, mas SEM apertar o cinto. Entao e desconto, nunca bloqueio:
     * quem nao tem expansao perde pontos e ainda pode entrar; quem tem recebe
     * bonus, para o robo explorar a explosao em vez de so respeita-la.
     * A escape abaixo existe para o robo nao travar em mercado sem canal. */
    const expansion = expansionState(direction, context, request);
    if (expansionGateEnabled) {
      const coreAligned =
        sideOf(request.core_direction) === direction &&
        confidenceOf(request.core_strength) >= 78;
      const flowAlignedHere =
        flowDirection === direction &&
        flowStrength >= 78;
      const macroAlignedHere =
        sideOf(macroTrend?.direction) === direction &&
        confidenceOf(macroTrend?.confidenceBase ?? macroTrend?.confidence) >= 78;
      // concordancia total e forte: e o mercado inteiro apontando para o lado,
      // ainda que sem canal. A escolha do usuario foi nao travar o robo.
      const unanimousAlignment = coreAligned && flowAlignedHere && macroAlignedHere;

      if (expansion.level === "NENHUM") {
        if (!unanimousAlignment) {
          subtract(direction, expansionMissingPenalty, `sem expansao ${direction}`);
        }
      } else if (expansion.level === "REJEICAO") {
        // Rejeicao de borda e leitura mais fraca que rompimento, entao paga
        // menos que a explosao. Quem a usa no portao ainda passa pelo piso de
        // score definido em AI_TRADER_REJECTION_MIN_SCORE.
        if (!unanimousAlignment) {
          add(direction, expansionRejectionBonus,
            `expansao REJEICAO ${direction} | ${expansion.detail}`);
        }
      } else if (expansion.level === "PARCIAL") {
        if (!unanimousAlignment) {
          subtract(direction, expansionPartialPenalty, `expansao parcial ${direction}`);
        }
      } else {
        // ROMPIMENTO ou EXPLOSAO: bonus para explorar o movimento.
        // EXPLOSAO paga mais que rompimento de canal, porque e o movimento
        // efetivo do preco e nao depende de linha ter sido desenhada.
        const bonus =
          expansion.level === "EXPLOSAO"
            ? expansionExplosionBonus
            : expansionBreakoutBonus;
        add(direction, bonus, `expansao ${expansion.level} ${direction} | ${expansion.detail}`);
      }
    }
    // guarda para auditoria: o painel e o log precisam saber o que foi visto
    expansionBySide[direction] = expansion;

    if ((macroOpposite || flowOpposite) && !alignedBreakout) {
      subtract(direction, macroOpposite && flowOpposite ? 16 : 9, `macro/fluxo contra ${direction}`);
    }
    if (structureOpposite && !alignedBreakout) {
      subtract(direction, 8, `estrutura contra ${direction}`);
    }
    if (
      trendContextChannelDirection === direction &&
      trendContextChannelMap.extremeRisk &&
      !alignedBreakout
    ) {
      subtract(direction, 18, `extremo de canal sem rompimento ${direction}`);
    }
  }

  for (const direction of ["BUY", "SELL"]) {
    book[direction].score = clamp(book[direction].score, 0, 100);
  }
  const ranked = ["BUY", "SELL"]
    .map((direction) => ({ direction, ...book[direction] }))
    .sort((a, b) => b.score - a.score);
  const top = ranked[0];
  const other = ranked[1];
  const margin = top.score - other.score;
  const oppositeTop = oppositeOf(top.direction);
  const topScore = top.score;
  const breakoutAligned = validatedBreakoutAligned(top.direction);
  const pullbackZone =
    trendContextChannelDirection === top.direction &&
    trendContextChannelMap.pullbackZone;
  const channelExtreme =
    trendContextChannelDirection === top.direction &&
    trendContextChannelMap.extremeRisk &&
    !breakoutAligned;
  const macroAligned =
    sideOf(macroTrend?.direction) === top.direction &&
    confidenceOf(macroTrend?.confidenceBase ?? macroTrend?.confidence) >= 62;
  const driftAligned =
    sideOf(trendDrift?.direction) === top.direction &&
    confidenceOf(trendDrift?.confidenceBase ?? trendDrift?.confidence) >= 58;
  const coreAligned =
    coreDirection === top.direction &&
    coreStrength >= 58;
  const flowAligned =
    flowDirection === top.direction &&
    flowStrength >= 58;
  const structureImpulse =
    structureMap?.direction === top.direction &&
    (
      structureMap.impulseDirection === top.direction ||
      String(structureMap.label || "").toUpperCase().includes("IMPULSO")
    );
  const counterTrend =
    (
      sideOf(macroTrend?.direction) === oppositeTop &&
      confidenceOf(macroTrend?.confidenceBase ?? macroTrend?.confidence) >= 72
    ) ||
    (
      flowDirection === oppositeTop &&
      flowStrength >= 72 &&
      !breakoutAligned
    );
  let regime = "INDEFINIDO";
  if (breakoutAligned) {
    regime = "ROMPIMENTO";
  } else if (pullbackZone) {
    regime = "PULLBACK_TENDENCIA";
  } else if ((macroAligned && driftAligned) || (coreAligned && flowAligned && (macroAligned || driftAligned))) {
    regime = "TENDENCIA_FORTE";
  } else if (structureImpulse) {
    regime = "IMPULSO_INTERNO";
  } else if (topScore >= 34 && margin >= 8) {
    regime = "TENDENCIA_FRACA";
  }

  let direction = top.direction;
  let confidenceBase = clamp(topScore + margin * 0.30, 0, 88);
  if (topScore < 30 || margin < 7) {
    direction = "WAIT";
    regime = "INDEFINIDO";
    confidenceBase = clamp(topScore, 0, 55);
  }
  if (channelExtreme) {
    direction = "WAIT";
    regime = "EXTREMO_CUIDADO";
    confidenceBase = Math.min(confidenceBase, 58);
  }
  if (counterTrend && !breakoutAligned && topScore < 58) {
    direction = "WAIT";
    regime = "CONFLITO_TENDENCIA";
    confidenceBase = Math.min(confidenceBase, 54);
  }

  const topReasons = top.reasons.slice(0, 4).join("; ") || "sem evidencia limpa";
  return {
    direction,
    opposite: direction === "WAIT" ? "WAIT" : oppositeOf(direction),
    regime,
    confidenceBase,
    // 2026-10-15: estado do portao de expansao por lado, para auditoria
    expansion: expansionBySide,
    buyScore: book.BUY.score,
    sellScore: book.SELL.score,
    margin,
    breakoutAligned,
    pullbackZone,
    channelExtreme,
    counterTrend,
    alignedWithMacro: macroAligned,
    alignedWithTrendFlow: driftAligned,
    alignedWithCore: coreAligned,
    alignedWithFlow: flowAligned,
    reason:
      `TREND_CONTEXT ${direction} regime=${regime} conf=${confidenceBase.toFixed(0)} ` +
      `buy=${book.BUY.score.toFixed(1)} sell=${book.SELL.score.toFixed(1)} margem=${margin.toFixed(1)} | ${topReasons}`,
  };
}

function validLocalTrendContext(request) {
  return request.local_trend_build === localTrendContextBuild &&
    ["BUY", "SELL", "WAIT"].includes(request.core_raw_direction) &&
    typeof request.core_raw_strength === "number" &&
    Number.isFinite(request.core_raw_strength) &&
    request.core_raw_strength >= 0 && request.core_raw_strength <= 100 &&
    typeof request.market_flow_held === "boolean";
}

function localTrendEntryRequest(request) {
  const positionOpen = boolish(request.position_open) || Number(request.open_positions_symbol) > 0;
  if (positionOpen || assetProfileFor(request.symbol).id === "DEFAULT" || !validLocalTrendContext(request))
    return request;
  // Preserve the held regime for monitoring, but do not recycle it as fresh entry evidence.
  return {
    ...request,
    core_direction: request.core_raw_direction,
    core_strength: request.core_raw_strength,
    core_trend_label: `LEITURA LOCAL ${request.core_raw_direction} ${request.core_raw_strength}`,
    market_flow_strength: request.market_flow_held ? 0 : request.market_flow_strength,
  };
}

async function evaluateSupervisor(request, signal) {
  const seriesProblem = marketSeriesProblem(request);
  if (seriesProblem) throw new Error(seriesProblem);
  request = localTrendEntryRequest(request);
  const assetProfile = assetProfileFor(request.symbol);
  const [chronos, timesfm] = await Promise.all([
    getChronosForecast(request, signal).catch((error) => neutralForecast("CHRONOS", error)),
    getTimesFmForecast(request, signal).catch((error) => neutralForecast("TIMESFM", error)),
  ]);
  signal?.throwIfAborted();
  const criticRequest = criticContext(request);
  const breakoutTrap = detectBreakoutTrap(request);
  const breakoutContinuation = detectBreakoutContinuation(request, breakoutTrap);
  const trendDrift = detectTrendDrift(request);
  const macroTrend = detectMacroTrend(request);
  const channelMap = stabilizeChannelMap(
    request,
    detectChannelMap(request, macroTrend, trendDrift)
  );
  const structureMap = detectStructureMap(request, macroTrend, trendDrift, breakoutTrap, breakoutContinuation);
  const earlyTrendContinuation = detectEarlyTrendContinuation(request, {
    channelMap,
    trendDrift,
    structureMap,
    macroTrend,
  });
  const trendContext = buildTrendContext(request, {
    channelMap,
    trendDrift,
    structureMap,
    macroTrend,
    breakoutTrap,
    breakoutContinuation,
    earlyTrendContinuation,
  });
  const channelExtremeAgainst = (direction) => {
    if (!channelMap || channelMapIntactDirection(channelMap) !== direction || !channelMap.extremeRisk) return false;
    const alignedChannelBreakout = alignedChannelEdgeBreakout(channelMap, direction, request);
    const alignedBreakout =
      breakoutContinuation?.direction === direction &&
      breakoutContinuation.confidenceBase >= 60;
    const strongTrapBreak =
      breakoutTrap?.direction === direction &&
      (breakoutTrap.distanceAtr >= 0.70 || requestVolumeRatio(request) >= 1.35);
    return !(alignedChannelBreakout || alignedBreakout || strongTrapBreak);
  };

  const prompt = strategyOnlyMode ? null : [
    "You are an independent trading candidate generator in a Phoenix-supervised ensemble.",
    strategyOnlyMode
      ? "STRATEGY_ONLY_MODE is active: ignore Phoenix memory, Q-values, win rates and historical state performance when choosing BUY, SELL or WAIT."
      : "The Phoenix memory is historical experience for the current market state and validates risk.",
    "Chronos and TimesFM are independent numeric forecasts.",
    "Evaluate BUY, SELL or WAIT. Do not require unanimous agreement.",
    "If Phoenix is WAIT, you may propose BUY or SELL only when the forecasts show a clear opportunity.",
    "Do not default to BUY. BUY, SELL and WAIT must be equally available.",
    strategyOnlyMode
      ? "If numeric forecasts, current structure, trend flow and technical action conflict, return WAIT instead of forcing a side."
      : "If numeric forecasts, Phoenix memory and technical action conflict, return WAIT instead of forcing a side.",
    "Return BUY only when supplied evidence explicitly supports upward continuation or reversal.",
    "Return SELL when supplied evidence explicitly supports downside continuation or reversal.",
    "If market structure says FUNDO_ROMPIDO, do not treat low RSI as automatic BUY.",
    "If market structure says TOPO_ROMPIDO, do not treat high RSI as automatic SELL.",
    "A strong TOPO_ROMPIDO continuation may justify BUY despite high RSI; a strong FUNDO_ROMPIDO continuation may justify SELL despite low RSI.",
    "MARKET_FLOW is the persistent dominant flow from the EA. Treat one or two opposite candles as pullback unless MARKET_STRUCTURE confirms a strong opposite break.",
    strategyOnlyMode
      ? "Do not favor or punish a direction because of profitable or losing memory; use current strategy evidence only."
      : "Favor directions supported by profitable Phoenix memory with enough visits.",
    strategyOnlyMode
      ? "Historical state memory may be logged, but it is not decision evidence in this run."
      : "Do not chase a forecast that strongly conflicts with profitable state memory.",
    ...(strategyOnlyMode ? [] : [
      "If the state has few samples, good market evidence may justify a small exploratory trade.",
      "Use net profit and direction-specific win rates, not win rate alone.",
    ]),
    "Return only JSON with action, confidence and a short reason.",
    'Schema: {"action":"BUY|SELL|WAIT","confidence":0-100,"reason":"short reason"}.',
    `CHRONOS=${JSON.stringify(chronos)}`,
    `TIMESFM=${JSON.stringify(timesfm)}`,
    `MARKET_STRUCTURE=${JSON.stringify(breakoutTrap || { direction: "NONE" })}`,
    `BREAKOUT_CONTINUATION=${JSON.stringify(breakoutContinuation || { direction: "NONE" })}`,
    `EARLY_TREND_CONTINUATION=${JSON.stringify(earlyTrendContinuation || { direction: "NONE" })}`,
    `TREND_CONTEXT=${JSON.stringify(trendContext || { direction: "WAIT" })}`,
    `TREND_DRIFT=${JSON.stringify(trendDrift || { direction: "NONE" })}`,
    `MACRO_TREND=${JSON.stringify(macroTrend || { direction: "NONE" })}`,
    `CHANNEL_MAP=${JSON.stringify(channelMap || { direction: "NONE" })}`,
    `CHANNEL_EDGE=${JSON.stringify(channelMap?.edgeSignal || { direction: "NONE" })}`,
    `STRUCTURE_MAP=${JSON.stringify(structureMap || { direction: "NONE" })}`,
    `CORE_TREND=${JSON.stringify({
      label: request.core_trend_label || "UNKNOWN",
      direction: request.core_direction || "WAIT",
      strength: Number(request.core_strength) || 0,
      structure: request.core_structure || "",
      buyVotes: Number(request.core_buy_votes) || 0,
      sellVotes: Number(request.core_sell_votes) || 0,
      brokeTop: boolish(request.core_broke_top),
      brokeBottom: boolish(request.core_broke_bottom),
      pullbackAgainstTrend: boolish(request.core_pullback_against_trend),
      reversalCandidate: boolish(request.core_reversal_candidate),
      recentHigh: Number(request.core_recent_high) || 0,
      recentLow: Number(request.core_recent_low) || 0,
      slopeAtr: Number(request.core_slope_atr) || 0,
      netAtr: Number(request.core_net_atr) || 0,
    })}`,
    `MARKET_FLOW=${JSON.stringify({
      direction: request.market_flow_direction || "WAIT",
      strength: Number(request.market_flow_strength) || 0,
      label: request.market_flow_label || "",
      reason: request.market_flow_reason || "",
    })}`,
    `RSI_CONTEXT=${JSON.stringify({
      rsi: Number(request.rsi) || 0,
      rsiExtreme: (Number(request.rsi) < 30 || Number(request.rsi) > 70),
      netAtr: Number(request.core_net_atr) || 0,
      note: Number(request.rsi) < 30 ? "RSI muito vendido - SELL pode ser esticado" : Number(request.rsi) > 70 ? "RSI muito comprado - BUY pode ser esticado" : "RSI neutro",
    })}`,
    `PHOENIX_CONTEXT=${JSON.stringify(criticRequest)}`,
  ].join("\n");
  let critic;
  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        prompt: strategyOnlyMode ? buildStrategyCriticPrompt(criticRequest, {
          chronos, timesfm, breakoutTrap, breakoutContinuation, earlyTrendContinuation,
          trendContext, trendDrift, macroTrend, channelMap, structureMap,
        }) : prompt,
        stream: false,
        format: "json",
        options: strategyOnlyMode ? criticOptions : { temperature: 0, num_predict: 100, num_ctx: 2048 },
      }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error(`OLLAMA_HTTP_${response.status}`);
    const payload = await response.json();
    critic = normalizeDecision(payload.response || "", request);
  } catch (error) {
    critic = {
      action: "WAIT",
      confidence: 0,
      reason: `LLAMA_OFFLINE ${String(error.message).replace(/[\r\n=]/g, " ")}`,
    };
  }

  signal?.throwIfAborted();
  const scores = { BUY: 0, SELL: 0 };
  const supervisorSymbol = String(request.symbol || "UNKNOWN")
    .replace(/[^A-Za-z0-9_.-]/g, "_");
  const learning = strategyOnlyMode
    ? readSupervisorLearning("__STRATEGY_ONLY_NO_HISTORY__", "")
    : readSupervisorLearning(supervisorSymbol, request.account_login);
  const rawPhoenixAction = String(request.phoenix_action || "WAIT");
  const technicalAction = String(request.technical_action || rawPhoenixAction || "WAIT");
  const technicalStrength = Number(request.technical_strength) || 0;
  const technicalStrengthDirection =
    technicalStrength > 0 ? "BUY" : technicalStrength < 0 ? "SELL" : "WAIT";
  const technicalStrong =
    request.technical_strong === true ||
    String(request.technical_strong || "").toLowerCase() === "true" ||
    Math.abs(technicalStrength) >= 2;

  const visits = Math.max(0, Number(request.state_visits) || 0);
  const avgProfit = Number(request.state_avg_profit) || 0;
  const decisionMemoryEnabled = !strategyOnlyMode;
  const memoryMinVisits = assetProfile.memory.minVisits;
  const borrowedSymbolMemory = decisionMemoryEnabled
    ? readBorrowedSymbolMemory(
      supervisorSymbol,
      request.state
    )
    : null;
  const useBorrowedCryptoMemory =
    decisionMemoryEnabled &&
    visits < memoryMinVisits &&
    borrowedSymbolMemory &&
    borrowedSymbolMemory.visits >= memoryMinVisits;
  const memoryVisits = useBorrowedCryptoMemory
    ? borrowedSymbolMemory.visits
    : visits;
  const memoryAvgProfit = useBorrowedCryptoMemory
    ? borrowedSymbolMemory.avgProfit
    : avgProfit;
  const memoryTrusted =
    decisionMemoryEnabled &&
    memoryVisits >= memoryMinVisits &&
    memoryAvgProfit > 0;
  const borrowedMemoryNote = decisionMemoryEnabled && useBorrowedCryptoMemory
    ? `memoria emprestada ${borrowedSymbolMemory.source} estado=${request.state} visitas=${borrowedSymbolMemory.visits} avg=${borrowedSymbolMemory.avgProfit.toFixed(2)}`
    : "";
  const effectiveForecast = (name, key, value) => {
    const stats = learning[key] || {};
    const confidence = clamp(value.confidence, 0, 100);
    const factor = clamp(stats.factor ?? 1, 0.25, 1.25);
    return {
      name,
      key,
      value: value.action,
      confidence,
      adjustedConfidence: clamp(confidence * factor, 0, 100),
      factor,
      bias: stats.bias || "NONE",
      biasRatio: Number(stats.biasRatio) || 0,
      accuracy: Number(stats.accuracy) || 0,
      count: Number(stats.count) || 0,
    };
  };
  const entryTrend = trendContext?.direction;
  const entryOpposite = entryTrend === "BUY" ? "SELL" : entryTrend === "SELL" ? "BUY" : "WAIT";
  const entryContext = {
    enabled: request.forecast_context_build === forecastContextBuild,
    positionOpen: boolish(request.position_open) || Number(request.open_positions_symbol || 0) > 0,
    trend: entryTrend,
    coreSide: request.core_direction,
    coreStrength: Number(request.core_strength) || 0,
    flowSide: request.market_flow_direction,
    flowStrength: Number(request.market_flow_strength) || 0,
    macroSide: macroTrend?.direction,
    macroStrength: Number(macroTrend?.confidenceBase) || 0,
    breakoutConfirmed:
      alignedChannelEdgeBreakout(channelMap, entryTrend, request) ||
      (breakoutContinuation?.direction === entryTrend && breakoutContinuation.confidenceBase >= 68),
    opposingStructure:
      structureMap?.direction === entryOpposite ||
      (
        structureMap?.impulseDirection === entryOpposite &&
        structureMap.impulseDistanceAtr >= assetProfile.entry.strongOppositeImpulseAtr
      ) ||
      channelMap?.edgeSignal?.direction === entryOpposite ||
      breakoutTrap?.direction === entryOpposite,
  };
  const chronosEntry = entryForecastContext(chronos, entryContext);
  const timesfmEntry = entryForecastContext(timesfm, entryContext);
  const allForecasts = [
    effectiveForecast("Chronos", "chronos", { ...chronos, action: chronosEntry.action }),
    effectiveForecast("TimesFM", "timesfm", { ...timesfm, action: timesfmEntry.action }),
    effectiveForecast("Llama", "llama", critic),
  ];
  const consensusFor = (direction, minConfidence = 52) => {
    const matching = allForecasts.filter(
      (forecast) =>
        direction !== "WAIT" &&
        forecast.value === direction &&
        clamp(forecast.adjustedConfidence, 0, 100) >= minConfidence
    );
    const strongest = matching.length
      ? Math.max(...matching.map((forecast) => clamp(forecast.adjustedConfidence, 0, 100)))
      : 0;
    const average = matching.length
      ? matching.reduce((sum, forecast) => sum + clamp(forecast.adjustedConfidence, 0, 100), 0) /
        matching.length
      : 0;
    return { direction, matching, strongest, average };
  };
  const directionStats = (direction) => {
    const key = direction.toLowerCase();
    const ownStats = {
      key,
      q: Number(request[`q_${key}`]) || 0,
      winRate: clamp(request[`${key}_win_rate`], 0, 1),
      trades: Math.max(0, Number(request[`${key}_trades`]) || 0),
    };
    if (
      useBorrowedCryptoMemory &&
      (direction === "BUY" || direction === "SELL") &&
      ownStats.trades < Math.min(3, memoryMinVisits)
    ) {
      const borrowedStats = borrowedSymbolMemory[key];
      if (borrowedStats && borrowedStats.trades > 0) {
        return {
          key,
          q: borrowedStats.q,
          winRate: borrowedStats.winRate,
          trades: borrowedStats.trades,
        };
      }
    }
    return {
      ...ownStats,
    };
  };
  const stateBlocked =
    decisionMemoryEnabled &&
    (
      request.state_blocked === true ||
      String(request.state_blocked || "").toLowerCase() === "true"
    );
  const lowSampleState =
    decisionMemoryEnabled &&
    memoryVisits < memoryMinVisits;
  const memorySoftLossLimit = assetProfile.memory.softLossLimit;
  const memoryHardLossLimit = assetProfile.memory.hardLossLimit;
  const memorySevereLossLimit = assetProfile.memory.severeLossLimit;
  const sandboxCryptoSymbol = /^(SOLUSDm|XRPUSDm)$/i.test(supervisorSymbol);
  const ownDirectionTrades = (direction) => {
    if (direction !== "BUY" && direction !== "SELL") return 0;
    return Math.max(
      0,
      Number(request[`${direction.toLowerCase()}_trades`]) || 0
    );
  };
  const hasNoOwnMemoryFor = (direction) =>
    decisionMemoryEnabled &&
    sandboxCryptoSymbol &&
    visits < memoryMinVisits &&
    ownDirectionTrades(direction) === 0;
  const strongAiConsensusFor = (direction) => {
    const consensus = consensusFor(direction);
    return (
      consensus.matching.length === 3 &&
      consensus.average >= 78 &&
      consensus.strongest >= 80
    )
      ? consensus
      : null;
  };
  const directionHasHardBadMemory = (direction) => {
    if (!decisionMemoryEnabled) return false;
    if (direction !== "BUY" && direction !== "SELL") return true;
    const stats = directionStats(direction);
    const enoughStateEvidence = memoryVisits >= assetProfile.memory.hardStateMinVisits;
    const enoughDirectionEvidence = stats.trades >= assetProfile.memory.hardDirectionMinTrades;
    const enoughTrades = stats.trades >= assetProfile.memory.hardStatisticalMinTrades;
    const statisticallyWeak = stats.q <= 0 && stats.winRate < 0.35;
    const extremeLowSample =
      assetProfile.id === "XAU" &&
      memoryAvgProfit <= memorySevereLossLimit &&
      stats.trades < assetProfile.memory.hardStatisticalMinTrades &&
      !stateBlocked;
    const smallLowSampleLoss =
      memoryAvgProfit >= memorySoftLossLimit &&
      !enoughStateEvidence &&
      !enoughDirectionEvidence;
    if (smallLowSampleLoss) return false;
    if (extremeLowSample) return false;
    return (
      enoughTrades &&
      statisticallyWeak &&
      (
        (memoryAvgProfit <= memoryHardLossLimit &&
          (enoughStateEvidence || enoughDirectionEvidence || stateBlocked)) ||
        memoryAvgProfit <= memorySevereLossLimit
      )
    );
  };
   const directionHasBadMemory = (direction) => {
      if (!decisionMemoryEnabled) return false;
      if (direction !== "BUY" && direction !== "SELL") return true;
      if (directionHasHardBadMemory(direction)) return true;
      if (lowSampleState) return false;
      const stats = directionStats(direction);
      if (
        stateBlocked &&
        memoryAvgProfit < memorySoftLossLimit &&
        stats.trades >= 3
      ) {
        return true;
      }
      return (
         memoryAvgProfit < 0 &&
         stats.trades >= 5 &&
      (stats.q <= 0 || stats.winRate < 0.45)
    );
  };
  const directionHasMemorySupport = (direction, compareDirection = null) => {
    if (!decisionMemoryEnabled) return false;
    if (direction !== "BUY" && direction !== "SELL") return false;
    if (stateBlocked || lowSampleState) return false;
    const stats = directionStats(direction);
    const compareStats =
      compareDirection === "BUY" || compareDirection === "SELL"
        ? directionStats(compareDirection)
        : null;
    const directionMinTrades = Math.min(5, Math.max(3, memoryMinVisits));
    const hasDirectionalSample = stats.trades >= directionMinTrades;
    const profitableStateSupport =
      memoryAvgProfit > 0 &&
      hasDirectionalSample &&
      stats.winRate >= 0.38 &&
      stats.q >= -0.05;
    const strongWinRateSupport =
      stats.trades >= 5 &&
      memoryAvgProfit > 0 &&
      stats.winRate >= 0.55 &&
      stats.q >= 0;
    const strongQSupport =
      stats.trades >= 5 &&
      memoryAvgProfit > 0 &&
      stats.q > 0.25 &&
      stats.winRate >= 0.45;
    const beatsComparedDirection =
      !compareStats ||
      stats.q >= compareStats.q ||
      (stats.winRate >= compareStats.winRate + 0.12 &&
        stats.trades >= directionMinTrades);
    return (
      (profitableStateSupport || strongWinRateSupport || strongQSupport) &&
      beatsComparedDirection
    );
  };
  const phoenixHasMemorySupport =
    decisionMemoryEnabled && directionHasMemorySupport(rawPhoenixAction);
  const phoenixAction = decisionMemoryEnabled
    ? (phoenixHasMemorySupport ? rawPhoenixAction : "WAIT")
    : rawPhoenixAction;
  const phoenixMemoryNotes = strategyOnlyMode
    ? ["MODO ESTRATEGIA: memoria ignorada na decisao"]
    : [];
  if (decisionMemoryEnabled && rawPhoenixAction !== "WAIT" && !phoenixHasMemorySupport) {
    phoenixMemoryNotes.push(
      `Phoenix bruto ${rawPhoenixAction} neutralizado: memoria sem suporte direcional confiavel`
    );
  }
  if (borrowedMemoryNote) phoenixMemoryNotes.push(borrowedMemoryNote);
  const phoenixMemoryNote = phoenixMemoryNotes.join(" | ");
  if (scores[phoenixAction] !== undefined) scores[phoenixAction] += 30;
  const oppositeAction =
    phoenixAction === "BUY" ? "SELL" : phoenixAction === "SELL" ? "BUY" : "WAIT";
  const positionOpen =
    request.position_open === true ||
    String(request.position_open || "").toLowerCase() === "true" ||
    Number(request.open_positions_symbol || 0) > 0;
  const positionDirection = String(request.position_direction || "NONE");
  const positionOpposite =
    positionDirection === "BUY"
      ? "SELL"
      : positionDirection === "SELL"
        ? "BUY"
        : "WAIT";
  const positionProfit = Number(request.position_profit) || 0;
  const positionPoints = Number(request.position_points) || 0;
  const positionAgeMinutes = Number(request.position_age_minutes) || 0;
  const positionLot = Number(request.position_lot) || 0;
  const positionEntry = Number(request.position_entry) || 0;
  const positionStop = Number(request.position_stop) || 0;
  const positionTarget = Number(request.position_target) || 0;
  const accountBalance = Math.max(0, Number(request.account_balance) || 0);
  const accountEquity = Math.max(0, Number(request.account_equity) || 0);
  const accountFreeMargin = Math.max(0, Number(request.account_free_margin) || 0);
  const accountMargin = Math.max(0, Number(request.account_margin) || 0);
  const accountMarginLevel = Math.max(0, Number(request.account_margin_level) || 0);
  const accountRiskReference = Math.max(
    0,
    Number(request.account_risk_reference) ||
      (accountBalance > 0 && accountEquity > 0
        ? Math.min(accountBalance, accountEquity)
        : accountEquity || accountBalance)
  );
  const accountHasContext = accountBalance > 0 || accountEquity > 0 || accountFreeMargin > 0;
  const accountOpenDrawdownPct = Math.max(
    0,
    Number(request.account_open_drawdown_pct) ||
      (accountBalance > 0 && accountEquity > 0 && accountEquity < accountBalance
        ? ((accountBalance - accountEquity) / accountBalance) * 100
        : 0)
  );
  const accountDailyDrawdownPct = Math.max(
    0,
    Number(request.account_daily_drawdown_pct) || 0
  );
  const accountFreeMarginRatio =
    accountEquity > 0 && accountFreeMargin > 0 ? accountFreeMargin / accountEquity : 1;
  const buildAccountRiskContext = () => {
    if (!accountHasContext) {
      return {
        riskLotMult: 1,
        riskLevel: "SEM_BANCA",
        riskContext: "sem contexto de banca no request",
      };
    }
    let riskLotMult = 1.0;
    const reasons = [];
    const applyRisk = (multiplier, label) => {
      if (!Number.isFinite(multiplier) || multiplier <= 0) return;
      riskLotMult = Math.min(riskLotMult, clamp(multiplier, 0.05, 1.0));
      if (label) reasons.push(label);
    };

    if (accountDailyDrawdownPct >= 25) {
      applyRisk(0.20, `drawdown diario extremo ${accountDailyDrawdownPct.toFixed(1)}%`);
    } else if (accountDailyDrawdownPct >= 15) {
      applyRisk(0.30, `drawdown diario ${accountDailyDrawdownPct.toFixed(1)}%`);
    } else if (accountDailyDrawdownPct >= 10) {
      applyRisk(0.40, `drawdown diario ${accountDailyDrawdownPct.toFixed(1)}%`);
    } else if (accountDailyDrawdownPct >= 6) {
      applyRisk(0.55, `drawdown diario ${accountDailyDrawdownPct.toFixed(1)}%`);
    } else if (accountDailyDrawdownPct >= 3) {
      applyRisk(0.75, `drawdown diario ${accountDailyDrawdownPct.toFixed(1)}%`);
    }

    if (accountOpenDrawdownPct >= 8) {
      applyRisk(0.50, `equity abaixo do saldo ${accountOpenDrawdownPct.toFixed(1)}%`);
    } else if (accountOpenDrawdownPct >= 4) {
      applyRisk(0.70, `equity abaixo do saldo ${accountOpenDrawdownPct.toFixed(1)}%`);
    }

    if (accountMarginLevel > 0 && accountMarginLevel < 150) {
      applyRisk(0.35, `nivel de margem ${accountMarginLevel.toFixed(0)}%`);
    } else if (accountMarginLevel > 0 && accountMarginLevel < 250) {
      applyRisk(0.60, `nivel de margem ${accountMarginLevel.toFixed(0)}%`);
    }

    if (accountFreeMarginRatio < 0.20) {
      applyRisk(0.35, `margem livre ${(accountFreeMarginRatio * 100).toFixed(0)}% da equity`);
    } else if (accountFreeMarginRatio < 0.40) {
      applyRisk(0.60, `margem livre ${(accountFreeMarginRatio * 100).toFixed(0)}% da equity`);
    }

    if (accountRiskReference > 0 && accountRiskReference < 25) {
      applyRisk(0.25, `banca muito pequena $${accountRiskReference.toFixed(2)}`);
    } else if (accountRiskReference > 0 && accountRiskReference < 50) {
      applyRisk(0.40, `banca pequena $${accountRiskReference.toFixed(2)}`);
    } else if (accountRiskReference > 0 && accountRiskReference < 100) {
      applyRisk(0.65, `banca em crescimento $${accountRiskReference.toFixed(2)}`);
    }

    const riskLevel =
      riskLotMult <= 0.45 ? "ALTO" :
      riskLotMult <= 0.70 ? "MODERADO" :
      riskLotMult < 0.999 ? "BAIXO" :
      "OK";
    const baseContext =
      `saldo=${accountBalance.toFixed(2)} equity=${accountEquity.toFixed(2)} ` +
      `livre=${accountFreeMargin.toFixed(2)} ref=${accountRiskReference.toFixed(2)}`;
    return {
      riskLotMult,
      riskLevel,
      riskContext: `${baseContext}${reasons.length ? " | " + reasons.join(" | ") : " | banca ok"}`,
    };
  };
  const accountRisk = buildAccountRiskContext();
  const lastClose = readLastSupervisorClose(supervisorSymbol, request.account_login);
  const requestEntryQualityScore = Number(request.entry_quality_score) || 0;
  const requestEntryQualityLabel = String(request.entry_quality_label || "").toUpperCase();
  const requestEntryQualitySetup = String(request.entry_quality_setup || "").toUpperCase();
  const requestEntryQualityLotMult = Number(request.entry_quality_lot_mult);
  const requestEntryQualityBlocks =
    requestEntryQualityLabel.includes("BLOQUEAR") ||
    (Number.isFinite(requestEntryQualityLotMult) && requestEntryQualityLotMult <= 0) ||
    (requestEntryQualityScore > 0 && requestEntryQualityScore < 45);
  const flowDominantEntryQuality = requestEntryQualitySetup.includes("FLUXO_FORTE");
  const structuralConfirmationFor = (direction) => {
    const side = centralSide(direction);
    if (side === "WAIT") return false;

    const volumeRatio = requestVolumeRatio(request);
    const edge = channelMap?.edgeSignal;
    const edgeDirection = centralSide(edge?.direction);
    const edgeConfidence = centralConfidence(edge?.confidenceBase ?? edge?.confidence);
    const edgeType = String(edge?.type || "").toUpperCase();
    const channelEdgeConfirmed =
      edgeDirection === side &&
      edgeConfidence >= 68 &&
      (
        edgeType.includes("BREAKOUT") ||
        edgeType.includes("REJEICAO") ||
        alignedChannelEdgeBreakout(channelMap, side, request)
      );

    const structureText = `${structureMap?.label || ""} ${structureMap?.reason || ""}`.toUpperCase();
    const internalStructureOnly =
      structureText.includes("_INTERNO") ||
      structureText.includes("SEM ROMPIMENTO");
    const structureConfirmed =
      structureMap?.direction === side &&
      centralConfidence(structureMap?.confidenceBase ?? structureMap?.confidence) >= 68 &&
      (
        !internalStructureOnly ||
        (
          volumeRatio >= 1.20 &&
          channelEdgeConfirmed
        )
      ) &&
      (
        structureText.includes("ROMPIMENTO") ||
        structureText.includes("REVERS") ||
        structureText.includes("PULLBACK") ||
        volumeRatio >= 1.15 ||
        (
          structureMap?.impulseDirection === side &&
          Number(structureMap?.impulseDistanceAtr || 0) >= 1.35 &&
          !internalStructureOnly
        )
      );

    const channelPullbackConfirmed =
      channelMapIntactDirection(channelMap) === side &&
      !!channelMap?.pullbackZone &&
      centralConfidence(channelMap?.confidenceBase ?? channelMap?.confidence) >= 72 &&
      (
        channelEdgeConfirmed ||
        structureConfirmed ||
        (
          technicalAction === side &&
          Math.abs(technicalStrength) >= 2 &&
          volumeRatio >= 1.10
        )
      );

    return (
      channelEdgeConfirmed ||
      structureConfirmed ||
      channelPullbackConfirmed ||
      (
        breakoutContinuation?.direction === side &&
        centralConfidence(breakoutContinuation.confidenceBase ?? breakoutContinuation.confidence) >= 62 &&
        volumeRatio >= 1.15
      ) ||
      (
        earlyTrendContinuation?.direction === side &&
        centralConfidence(earlyTrendContinuation.confidenceBase ?? earlyTrendContinuation.confidence) >= 64 &&
        (channelEdgeConfirmed || structureConfirmed)
      )
    );
  };
  const applySameDirectionLossReentryGuard = (decision) => {
    if (
      positionOpen ||
      !lastClose ||
      (decision.action !== "BUY" && decision.action !== "SELL") ||
      decision.action !== lastClose.tradeAction ||
      lastClose.netResult > sameDirectionReentrySmallProfitMoney
    ) {
      return decision;
    }

    const ageMs = Date.now() - lastClose.timeMs;
    const cooldownMs = Math.max(
      lastClose.netResult <= 0 ? sameDirectionLossReentryCooldownMs : 0,
      sameDirectionReentryZoneCooldownMs
    );
    if (ageMs < 0 || ageMs >= cooldownMs) return decision;

    const bid = Number(request.bid) || 0;
    const ask = Number(request.ask) || 0;
    const currentPrice = bid > 0 && ask > 0
      ? (bid + ask) / 2
      : Number(request.close ?? request.price ?? 0) || 0;
    const referencePrice = lastClose.closePrice || lastClose.entryPrice || 0;
    const atr = Math.max(Number(request.atr) || 0, 0);
    const favorableProgress = currentPrice > 0 && referencePrice > 0
      ? decision.action === "BUY"
        ? currentPrice - referencePrice
        : referencePrice - currentPrice
      : 0;
    const favorableProgressAtr = atr > 0 ? favorableProgress / atr : 0;
    const flowSide = centralSide(request.market_flow_direction);
    const flowStrength = centralConfidence(request.market_flow_strength);
    const coreSide = centralSide(request.core_direction);
    const coreStrength = centralConfidence(request.core_strength);
    const freshContinuation =
      favorableProgressAtr >= sameDirectionReentryMinProgressAtr &&
      (
        (flowSide === decision.action && flowStrength >= 70) ||
        (coreSide === decision.action && coreStrength >= 70) ||
        structuralConfirmationFor(decision.action) ||
        strongBreakoutContextFor(decision.action)
      );
    if (freshContinuation) return decision;

    const ageMinutes = Math.max(0, ageMs / 60000);
    const cooldownMinutes = cooldownMs / 60000;
    return {
      ...decision,
      action: "WAIT",
      confidence: Math.min(clamp(decision.confidence, 0, 100), 44),
      reason:
        `WAIT reentrada ${lastClose.tradeAction}: ultima ${lastClose.tradeAction} fechou ha ${ageMinutes.toFixed(1)}min ` +
        `com resultado ${lastClose.netResult.toFixed(2)}; progresso=${favorableProgressAtr.toFixed(2)} ATR ` +
        `(min=${sameDirectionReentryMinProgressAtr.toFixed(2)}). ` +
        `Aguardando ${cooldownMinutes.toFixed(0)}min ou novo fluxo/rompimento antes de repetir a mesma zona | ` +
        `${decision.reason || ""}`,
      buyScore: lastClose.tradeAction === "BUY" ? 0 : decision.buyScore,
      sellScore: lastClose.tradeAction === "SELL" ? 0 : decision.sellScore,
    };
  };
  const strongBreakoutContextFor = (direction, options = {}) => {
    if (direction !== "BUY" && direction !== "SELL") return false;
    const volumeRatio = requestVolumeRatio(request);
    const rsi = Number(request.rsi) || 50;
    const stretched =
      (direction === "BUY" && rsi >= 80) ||
      (direction === "SELL" && rsi <= 20);
    if (stretched) return false;

    const coreDirection = String(request.core_direction || "WAIT").toUpperCase();
    const coreStrength = clamp(Number(request.core_strength) || 0, 0, 100);
    const flowDirection = String(request.market_flow_direction || "WAIT").toUpperCase();
    const flowStrength = clamp(Number(request.market_flow_strength) || 0, 0, 100);
    const technicalAligned = technicalAction === direction;
    const phoenixAligned = rawPhoenixAction === direction;
    const coreAligned = coreDirection === direction && coreStrength >= 78;
    const flowAligned = flowDirection === direction && flowStrength >= 78;
    const hasAlignedContext =
      technicalAligned ||
      phoenixAligned ||
      (coreAligned && flowAligned);

    // 2026-11-07: o portao usa este caminho como "contexto forte de
    // rompimento". Uma borda de 11 velas com preco 1.40 ATR fora da linha
    // (ETH 02:32) nao pode passar so porque o fluxo e o volume estao fortes.
    // So o uso do portao pede `requireFreshEdge`; os outros usos mantem o
    // comportamento anterior.
    const edgeMaxAgeBars = Math.max(
      0,
      envNumber("AI_TRADER_BREAKOUT_EDGE_MAX_AGE_BARS", 2)
    );
    const edgeMinOutsideAtr = Math.max(
      0,
      envNumber("AI_TRADER_BREAKOUT_EDGE_MIN_OUTSIDE_ATR", 0.05)
    );
    const edgeAgeBars =
      channelMap?.edgeSignal?.breakAgeBars == null
        ? NaN
        : Number(channelMap.edgeSignal.breakAgeBars);
    const edgeOutsideAtr =
      direction === "BUY"
        ? Number(channelMap?.upperOutsideAtr) || 0
        : Number(channelMap?.lowerOutsideAtr) || 0;
    const freshBreakoutEdge =
      Number.isFinite(edgeAgeBars) &&
      edgeAgeBars <= edgeMaxAgeBars &&
      edgeOutsideAtr >= edgeMinOutsideAtr;

    const channelEdgeBreakout =
      (!options.requireFreshEdge || freshBreakoutEdge) &&
      alignedChannelEdgeBreakout(channelMap, direction, request) &&
      clamp(Number(channelMap?.edgeSignal?.confidenceBase) || 0, 0, 100) >= 76 &&
      volumeRatio >= 1.20;
    const continuationBreakout =
      breakoutContinuation?.direction === direction &&
      breakoutContinuation.confidenceBase >= 64 &&
      volumeRatio >= 1.20;

    return hasAlignedContext && (channelEdgeBreakout || continuationBreakout);
  };
  const materiallyBadMemoryFor = (direction) => {
    if (!decisionMemoryEnabled) return false;
    if (direction !== "BUY" && direction !== "SELL") return false;
    if (directionHasMemorySupport(direction)) return false;
    if (directionHasHardBadMemory(direction)) return true;

    const stats = directionStats(direction);
    const enoughStateEvidence =
      memoryVisits >= assetProfile.memory.materialStateMinVisits;
    const enoughDirectionEvidence =
      stats.trades >= assetProfile.memory.materialDirectionMinTrades;
    const stateLossLimit =
      memoryVisits >= assetProfile.memory.materialMatureStateVisits
        ? assetProfile.memory.materialMatureStateLossLimit
        : assetProfile.memory.materialStateLossLimit;
    const stateMaterialLoss =
      enoughStateEvidence &&
      memoryAvgProfit <= stateLossLimit;
    const directionMaterialLoss =
      enoughDirectionEvidence &&
      memoryAvgProfit <= assetProfile.memory.materialDirectionLossLimit &&
      stats.q <= 0 &&
      stats.winRate < 0.42;

    return stateBlocked || stateMaterialLoss || directionMaterialLoss;
  };
  const marketValidatedOverrideFor = (direction, consensus = null) => {
    if (direction !== "BUY" && direction !== "SELL") return false;
    const support = consensus || consensusFor(direction, 55);
    const aiCount = support.matching.length;
    const averageAi = Number(support.average) || 0;
    const coreAligned =
      String(request.core_direction || "WAIT").toUpperCase() === direction &&
      clamp(Number(request.core_strength) || 0, 0, 100) >= 78;
    const flowAligned =
      String(request.market_flow_direction || "WAIT").toUpperCase() === direction &&
      clamp(Number(request.market_flow_strength) || 0, 0, 100) >= 78;
    const technicalAligned =
      technicalAction === direction &&
      (technicalStrong || Math.abs(technicalStrength) >= 1);
    const phoenixAligned = rawPhoenixAction === direction;
    const structureConfirmed = structuralConfirmationFor(direction);
    const breakoutConfirmed = strongBreakoutContextFor(direction);

    return (
      (
        aiCount >= 2 &&
        averageAi >= 58 &&
        (structureConfirmed || breakoutConfirmed || (coreAligned && flowAligned))
      ) ||
      (
        aiCount >= 1 &&
        averageAi >= 62 &&
        breakoutConfirmed &&
        coreAligned &&
        flowAligned &&
        (technicalAligned || phoenixAligned)
      ) ||
      (
        aiCount >= 3 &&
        averageAi >= 78
      )
    );
  };
  // The unified engine owns final entry blockers. Keep only the immediate same-direction loss cooldown before scoring.
  const applyCentralEntryGuards = (decision) => applySameDirectionLossReentryGuard(decision);
  const centralSide = (value) => {
    const side = String(value || "WAIT").trim().toUpperCase();
    return side === "BUY" || side === "SELL" ? side : "WAIT";
  };
  const centralConfidence = (value, fallback = 0) => {
    const numeric = Number(value);
    return clamp(Number.isFinite(numeric) ? numeric : fallback, 0, 100);
  };
  const buildUnifiedEvidenceScore = (seedDecision = {}) => {
    const book = {
      BUY: { score: 0, reasons: [], support: 0, families: new Map() },
      SELL: { score: 0, reasons: [], support: 0, families: new Map() },
    };
    const clean = (value) => String(value || "").replace(/[\r\n=]+/g, " ").replace(/\s+/g, " ").trim();
    const add = (direction, points, label, family = label) => {
      const side = centralSide(direction);
      if (side === "WAIT" || !Number.isFinite(points) || points <= 0) return;
      const value = clamp(points, 0, 45);
      // Correlated readings corroborate the same evidence; they are not extra votes.
      const previous = book[side].families.get(family);
      if (previous && previous.value >= value) return;
      book[side].score += value - (previous?.value || 0);
      const index = previous ? previous.index : book[side].reasons.length;
      if (!previous) book[side].support += 1;
      book[side].reasons[index] = `+${value.toFixed(1)} ${clean(label)}`;
      book[side].families.set(family, { value, index });
    };
    const subtract = (direction, points, label) => {
      const side = centralSide(direction);
      if (side === "WAIT" || !Number.isFinite(points) || points <= 0) return;
      const value = clamp(points, 0, 45);
      book[side].score -= value;
      if (label) book[side].reasons.push(`-${value.toFixed(1)} ${clean(label)}`);
    };
    const seedSide = centralSide(seedDecision.action);

    for (const forecast of allForecasts) {
      const side = centralSide(forecast.value);
      if (side === "WAIT") continue;
      const confidence = centralConfidence(forecast.adjustedConfidence, forecast.confidence);
      if (confidence < 50) continue;
      const weight =
        forecast.name === "Chronos" ? 15 :
        forecast.name === "TimesFM" ? 12 :
        10;
      add(
        side,
        weight * confidence / 100,
        `${forecast.name} ${side} conf=${confidence.toFixed(0)}% fator=${forecast.factor.toFixed(2)}`
      );
    }

    const requestCoreDirection = centralSide(request.core_direction);
    const requestCoreStrength = centralConfidence(request.core_strength);
    if (requestCoreDirection !== "WAIT" && requestCoreStrength >= 45) {
      add(
        requestCoreDirection,
        clamp(requestCoreStrength * 0.26, 8, 26),
        `core ${requestCoreDirection} ${requestCoreStrength.toFixed(0)}% ${request.core_trend_label || ""}`, "local_trend"
      );
    }

    const requestMarketFlowDirection = centralSide(request.market_flow_direction);
    const requestMarketFlowStrength = centralConfidence(request.market_flow_strength);
    const effectiveChannelDirection = channelMapEffectiveDirection(channelMap);
    if (requestMarketFlowDirection !== "WAIT" && requestMarketFlowStrength >= 45) {
      add(
        requestMarketFlowDirection,
        clamp(requestMarketFlowStrength * 0.16, 6, 16),
        `fluxo ${requestMarketFlowDirection} ${requestMarketFlowStrength.toFixed(0)}% ${request.market_flow_label || ""}`, "local_trend"
      );
    }

    if (technicalAction === "BUY" || technicalAction === "SELL") {
      const technicalHasIndependentContext =
        requestCoreDirection === technicalAction ||
        requestMarketFlowDirection === technicalAction ||
        centralSide(structureMap?.direction) === technicalAction ||
        centralSide(trendDrift?.direction) === technicalAction ||
        centralSide(macroTrend?.direction) === technicalAction ||
        effectiveChannelDirection === technicalAction ||
        centralSide(channelMap?.edgeSignal?.direction) === technicalAction;
      add(
        technicalAction,
        technicalStrong
          ? (technicalHasIndependentContext ? 14 : 7)
          : (technicalHasIndependentContext ? 8 : 4),
        `tecnico ${technicalAction} forca=${technicalStrength}${technicalHasIndependentContext ? "" : " sem contexto independente"}`, "local_trend"
      );
    }

    if (rawPhoenixAction === "BUY" || rawPhoenixAction === "SELL") {
      if (strategyOnlyMode) {
        add(rawPhoenixAction, 12, `Phoenix estrategia ${rawPhoenixAction}`, "local_trend");
      } else if (phoenixHasMemorySupport) {
        add(rawPhoenixAction, 16, `Phoenix bruto ${rawPhoenixAction} com memoria`);
      } else if (lowSampleState) {
        add(rawPhoenixAction, 3, `Phoenix bruto ${rawPhoenixAction} baixa amostra`);
      }
    }
    if (phoenixAction !== rawPhoenixAction && (phoenixAction === "BUY" || phoenixAction === "SELL")) {
      add(phoenixAction, 8, `Phoenix efetivo ${phoenixAction}`, "local_trend");
    }

    const addDetector = (name, source, multiplier, floor, ceiling) => {
      const side = centralSide(source?.direction);
      if (side === "WAIT") return;
      const confidence = centralConfidence(source?.confidenceBase ?? source?.confidence);
      const family = name === "macro" ? "macro_trend" : name === "trendflow" ? "local_trend" : "structure";
      add(side, clamp(confidence * multiplier, floor, ceiling), `${name} ${side}: ${source?.reason || source?.label || ""}`, family);
    };
    const scoringChannelDirection = channelMapIntactDirection(channelMap);
    const scoringChannelMap = scoringChannelDirection !== "WAIT" ? channelMap : null;
    addDetector("macro", macroTrend, 0.34, 10, 28);
    addDetector("trendflow", trendDrift, 0.32, 9, 26);
    addDetector("estrutura", structureMap, 0.28, 8, 24);
    addDetector("canal", scoringChannelMap, scoringChannelMap?.extremeRisk ? 0.16 : 0.30, 5, scoringChannelMap?.pullbackZone ? 28 : 24);
    addDetector("borda canal", channelMap?.edgeSignal, 0.38, 8, 30);
    addDetector("rompimento", breakoutContinuation, 0.42, 12, 34);
    addDetector("tendencia inicial", earlyTrendContinuation, 0.36, 10, 30);
    const trendContextScoreSide = centralSide(trendContext?.direction);
    const trendContextConfidence = centralConfidence(trendContext?.confidenceBase);
    const trendContextAlreadyRepresented =
      trendContextScoreSide !== "WAIT" &&
      (
        requestCoreDirection === trendContextScoreSide ||
        requestMarketFlowDirection === trendContextScoreSide ||
        centralSide(macroTrend?.direction) === trendContextScoreSide ||
        centralSide(trendDrift?.direction) === trendContextScoreSide ||
        centralSide(structureMap?.direction) === trendContextScoreSide ||
        effectiveChannelDirection === trendContextScoreSide ||
        centralSide(channelMap?.edgeSignal?.direction) === trendContextScoreSide ||
        centralSide(breakoutContinuation?.direction) === trendContextScoreSide ||
        centralSide(earlyTrendContinuation?.direction) === trendContextScoreSide
      );
    if (!trendContextAlreadyRepresented) {
      addDetector("contexto tendencia", trendContext, 0.22, 6, 18);
    } else if (trendContextConfidence >= 58) {
      add(
        trendContextScoreSide,
        clamp(trendContextConfidence * 0.07, 3, 7),
        `contexto confirma ${trendContextScoreSide}: ${trendContext?.regime || ""}`, "structure"
      );
    }
    const trendContextSide = centralSide(trendContext?.direction);
    if (trendContextSide !== "WAIT") {
      if (["ROMPIMENTO", "PULLBACK_TENDENCIA", "TENDENCIA_FORTE", "IMPULSO_INTERNO"].includes(trendContext.regime)) {
        add(
          trendContextSide,
          clamp((Number(trendContext.confidenceBase) || 0) * 0.10, 4, 9),
          `regime ${trendContext.regime}`, "structure"
        );
      }
      if (
        (Number(trendContext.confidenceBase) || 0) >= 64 &&
        (Number(trendContext.margin) || 0) >= 12
      ) {
        subtract(
          oppositeOf(trendContextSide),
          clamp(((Number(trendContext.confidenceBase) || 0) - 58) * 0.20, 3, 8),
          `contexto consolidado ${trendContextSide} contra ${oppositeOf(trendContextSide)}`
        );
      }
    }
    if (breakoutTrap) {
      add(
        breakoutTrap.direction,
        clamp(12 + breakoutTrap.distanceAtr * 12, 10, 30),
        `estrutura rompida ${breakoutTrap.reason}`, "structure"
      );
    }

    const volumeRatio = requestVolumeRatio(request);
    for (const direction of ["BUY", "SELL"]) {
      if (decisionMemoryEnabled) {
        const stats = directionStats(direction);
        if (directionHasMemorySupport(direction)) {
          add(
            direction,
            14,
            `memoria apoia ${direction} q=${stats.q.toFixed(2)} wr=${(stats.winRate * 100).toFixed(1)}% trades=${stats.trades}`
          );
        } else if (directionHasHardBadMemory(direction)) {
          subtract(
            direction,
            20,
            `memoria ruim forte ${direction} q=${stats.q.toFixed(2)} wr=${(stats.winRate * 100).toFixed(1)}% trades=${stats.trades}`
          );
        } else if (directionHasBadMemory(direction)) {
          subtract(
            direction,
            10,
            `memoria ruim ${direction} q=${stats.q.toFixed(2)} wr=${(stats.winRate * 100).toFixed(1)}% trades=${stats.trades}`
          );
        } else if (lowSampleState && hasNoOwnMemoryFor(direction)) {
          add(direction, 3, `sandbox sem memoria propria ${direction}`);
        }

        if (materiallyBadMemoryFor(direction)) {
          subtract(
            direction,
            assetProfile.memory.materialPenalty,
            `memoria materialmente ruim exige confirmacao ${direction} avg=${memoryAvgProfit.toFixed(2)} visitas=${memoryVisits}`
          );
        }

        if (
          memoryVisits >= Math.max(6, Math.floor(memoryMinVisits * 0.5)) &&
          memoryAvgProfit <= memoryHardLossLimit &&
          !directionHasMemorySupport(direction)
        ) {
          subtract(
            direction,
            8,
            `estado com prejuizo relevante avg=${memoryAvgProfit.toFixed(2)} visitas=${memoryVisits}`
          );
        }
      }

      if (channelExtremeAgainst(direction)) {
        subtract(direction, 28, `extremo de canal contra ${direction} sem rompimento confirmado`);
      }
      if (requestEntryQualityBlocks && !memoryTrusted && seedSide === direction) {
        subtract(direction, 10, `qualidade de entrada fraca ${requestEntryQualityLabel || requestEntryQualityScore.toFixed(0)}`);
      }
      if (volumeRatio < 0.85 && !strongBreakoutContextFor(direction)) {
        subtract(direction, 4, `volume fraco ${volumeRatio.toFixed(2)}x`);
      }
    }

    // 2026-10-15 - MORFOLOGIA DE CANDLE (opcao A escolhida pelo usuario).
    // O EA ja manda opens/highs/lows/tick_volumes de 60 e 180 barras, mas ate
    // aqui a ponte so usava closes: nenhuma leitura de vela entrava no score.
    // Este bloco le o OHLCV que ja chega e produz evidencia de grafico no mesmo
    // formato das outras (peso + texto), sem chamar modelo e sem latencia.
    //
    // ATIVACAO CONSERVADORA E ESCOPADA (decisao do usuario):
    //   - so no XAUUSDm, que e onde a entrada de 15:02 perdeu 4,73
    //   - peso 60%, para nao virar dobradica no score
    //   - desligavel sem mexer em codigo (variaveis de ambiente abaixo)
    //
    // Deliberadamente NAO e aplicado em BTC e ETH: em teste BTC leu -38 contra
    // (preco na maxima do periodo), o que zeraria a margem BUY dele. Aqui so
    // serve de alerta se o mercado virou - ainda nao como sentenca.
    const candleMorphAtivos = String(process.env.AI_TRADER_CANDLE_MORPH_ASSETS || "XAUUSDm")
      .split(",").map((s) => s.trim()).filter(Boolean);
    const candleMorphPeso = Number(process.env.AI_TRADER_CANDLE_MORPH_WEIGHT || 0.60);
    if (candleMorphAtivos.length > 0 && candleMorphPeso > 0 &&
        candleMorphAtivos.includes(String(request.symbol || ""))) {
      const leitura = chartRead(request, { n: 12, peso: candleMorphPeso });
      // cada familia entra uma vez, no maior peso - evita contagem repetida
      const porFamilia = new Map();
      for (const ev of leitura.evidences || []) {
        const chave = `candle_${ev.tipo}`;
        const anterior = porFamilia.get(chave);
        if (!anterior || Math.abs(ev.peso) > Math.abs(anterior.peso)) porFamilia.set(chave, ev);
      }
      for (const ev of porFamilia.values()) {
        if (ev.peso >= 0) {
          add("BUY", ev.peso, `vela ${ev.texto}`, `candle_${ev.tipo}`);
        } else {
          add("SELL", -ev.peso, `vela ${ev.texto}`, `candle_${ev.tipo}`);
        }
      }
    }

    // 2026-11-04 - INTELIGENCIA DE VELA BTC/ETH/XAU (padroes nomeados + forca).
    // Le o mesmo OHLCV do request, nao chama modelo e nao bloqueia nada:
    // adiciona no maximo duas familias de evidencia (candle_intel e
    // candle_pattern). Quando a entrada chega tarde ou em exaustao, o proprio
    // modulo reduz a conviccao, deixando as outras evidencias decidirem.
    // Config: AI_TRADER_CANDLE_INTEL_ASSETS (default BTCUSDm,ETHUSDm,XAUUSDm)
    //         AI_TRADER_CANDLE_INTEL_WEIGHT (default 0.80; 0 desliga)
    const candleIntelAtivos = String(process.env.AI_TRADER_CANDLE_INTEL_ASSETS || "BTCUSDm,ETHUSDm,XAUUSDm")
      .split(",").map((s) => s.trim()).filter(Boolean);
    const candleIntelPeso = envNumber("AI_TRADER_CANDLE_INTEL_WEIGHT", 0.80);
    let candleIntel = null;
    if (candleIntelAtivos.length > 0 && candleIntelPeso > 0 &&
        candleIntelAtivos.includes(String(request.symbol || ""))) {
      try {
        candleIntel = candleIntelligence(request, { weight: candleIntelPeso });
        if (candleIntel?.ok) {
          for (const ev of candleIntel.evidence || []) {
            add(ev.side, ev.points, ev.text, ev.family || "candle_intel");
          }
        }
      } catch (error) {
        candleIntel = { ok: false, reason: String(error?.message || error) };
      }
    }

    for (const direction of ["BUY", "SELL"]) {
      book[direction].score = clamp(book[direction].score, 0, 100);
    }
    const ranked = ["BUY", "SELL"]
      .map((direction) => ({ direction, ...book[direction] }))
      .sort((a, b) => b.score - a.score);
    const top = ranked[0];
    const other = ranked[1];
    return {
      buyScore: book.BUY.score,
      sellScore: book.SELL.score,
      buySupport: book.BUY.support,
      sellSupport: book.SELL.support,
      top,
      other,
      margin: top.score - other.score,
      candleIntel: candleIntel?.ok
        ? {
          score: candleIntel.score,
          direction: candleIntel.direction,
          regime: candleIntel.regime,
          phase: candleIntel.phase,
          timing: candleIntel.timing?.label,
          lateScore: candleIntel.timing?.lateScore,
          extensionAtr: candleIntel.timing?.extensionAtr,
          pullbackAtr: candleIntel.timing?.pullbackAtr,
          exhaustion: candleIntel.timing?.exhaustion,
          trendStrength: candleIntel.trend?.strength,
          trendDirection: candleIntel.trend?.direction,
          patterns: (candleIntel.patterns || []).map((p) => p.label),
          reason: candleIntel.timing?.reason || "",
          evidence: candleIntel.evidence || [],
        }
        : candleIntel
          ? { ok: false, reason: candleIntel.reason || "indisponivel" }
          : null,
      reason:
        `${top.direction}=${top.score.toFixed(1)} ${other.direction}=${other.score.toFixed(1)} ` +
        `margem=${(top.score - other.score).toFixed(1)} | ` +
        `${top.reasons.slice(0, 5).join("; ") || "sem evidencia dominante"}`,
    };
  };
  const applyUnifiedDecisionEngine = (decision) => {
    const pauseDecision = assetPauseDecision(supervisorSymbol, positionOpen, decision);
    if (pauseDecision !== decision) return pauseDecision;
    // 2026-10-23: guarda de perda diaria (A corte do dia por banca; B pausa por
    // stops no simbolo). So bloqueia entradas NOVAS: uma posicao aberta segue
    // sendo gerenciada normalmente (SL/TP/trailing/protection). O bloqueio vira
    // WAIT com entryBlockCode DAY_LOSS_CUT / DAY_STOPS_CUT e motivo legivel -
    // o EA registra como ENTRY_BLOCK, então fica no relatorio e no painel.
    let newEntryCapRiskMoney = 0;
    try {
      newEntryCapRiskMoney = openLossCapMoneyForRequest(request, supervisorSymbol);
    } catch (error) {
      // 2026-11-11: o request ja passou pela validacao de contrato (snapshotProblem)
      // antes de chegar aqui; se mesmo assim falhar, nao interdita e nao agenda.
      newEntryCapRiskMoney = 0;
    }
    const dayGuarded = dayGuardDecision(supervisorSymbol, positionOpen, decision, {
      balance: accountBalance,
      accountLogin: request.account_login || "",
      commonRoot,
      newEntryRiskMoney: newEntryCapRiskMoney,
      accountDailyDrawdownPct,
    });
    if (dayGuarded !== decision) return dayGuarded;
    // 2026-10-24: falha de segurança de IA (opção D). Se Chronos, TimesFM e
    // Ollama estiverem todos fora, não permite entradas novas. Posicao aberta
    // segue sendo gerenciada normalmente. Fonte de verdade: o heartbeat do
    // bridge (lastHeartbeatState), recalculado a cada ciclo (~3s).
    const iaGuarded = iaFailSafeDecision(supervisorSymbol, positionOpen, decision, {
      chronosOk: lastHeartbeatState.chronosOk,
      timesfmOk: lastHeartbeatState.timesfmOk,
      ollamaOk: lastHeartbeatState.ollamaOk,
    });
    if (iaGuarded !== decision) return iaGuarded;
    const central = buildUnifiedEvidenceScore(decision);
    const topSide = central.top.direction;
    // Reentry limits must check the side that will actually be sent, not a discarded seed.
    const candidate = positionOpen ? decision : { ...decision, action: topSide };
    const guarded = applyCentralEntryGuards(candidate);
    let topScore = central.top.score;
    let otherScore = central.other.score;
    let margin = central.margin;
    let centralReason = central.reason;
    const originalSide = centralSide(candidate.action);
    const guardedSide = centralSide(guarded.action);
    const centralFields = {
      centralEngine: "UNIFIED_EVIDENCE_V1+TREND_CONTEXT",
      assetProfile: assetProfile.id,
      centralBuyScore: central.buyScore,
      centralSellScore: central.sellScore,
      centralMargin: margin,
      centralReason,
      candleIntelScore: central.candleIntel?.score ?? null,
      candleIntelDirection: central.candleIntel?.direction || null,
      candleIntelRegime: central.candleIntel?.regime || null,
      candleIntelPhase: central.candleIntel?.phase || null,
      candleIntelTiming: central.candleIntel?.timing || null,
      candleIntelLateScore: central.candleIntel?.lateScore ?? null,
      candleIntelExhaustion: central.candleIntel?.exhaustion ?? null,
      candleIntelTrend: central.candleIntel?.trendStrength ?? null,
      candleIntelPatterns: central.candleIntel?.patterns || [],
      candleIntelReason: central.candleIntel?.reason || "",
      candleIntelEvidence: central.candleIntel?.evidence || [],
      trendContextDirection: trendContext?.direction || "WAIT",
      trendContextRegime: trendContext?.regime || "INDEFINIDO",
      trendContextConfidence: trendContext?.confidenceBase || 0,
      trendContextBuyScore: trendContext?.buyScore || 0,
      trendContextSellScore: trendContext?.sellScore || 0,
      trendContextMargin: trendContext?.margin || 0,
      trendContextReason: trendContext?.reason || "",
      accountBalance,
      accountEquity,
      accountFreeMargin,
      accountMargin,
      accountMarginLevel,
      accountRiskReference,
      accountOpenDrawdownPct,
      accountDailyDrawdownPct,
      riskLotMult: accountRisk.riskLotMult,
      riskLevel: accountRisk.riskLevel,
      riskContext: accountRisk.riskContext,
      buyScore: central.buyScore,
      sellScore: central.sellScore,
    };
    const accountRiskSuffix =
      accountRisk.riskLotMult < 0.999
        ? ` | risco_banca ${accountRisk.riskLevel}: lote x${accountRisk.riskLotMult.toFixed(2)} | ${accountRisk.riskContext}`
        : "";

    if (positionOpen) {
      const ownSide = centralSide(positionDirection);
      const oppositeSide = oppositeOf(ownSide);
      const ownScore = ownSide === "WAIT" ? 0 : (ownSide === "BUY" ? central.buyScore : central.sellScore);
      const oppositeScore = oppositeSide === "WAIT" ? 0 : (oppositeSide === "BUY" ? central.buyScore : central.sellScore);
      let advice = guarded.positionAdvice || "HOLD";
      const positionMarketFlowSide = centralSide(request.market_flow_direction);
      const positionMarketFlowStrength = centralConfidence(request.market_flow_strength);
      const positionCoreSide = centralSide(request.core_direction);
      const positionCoreStrength = centralConfidence(request.core_strength);
      const coreBreakAgainstPosition =
        ownSide === "BUY"
          ? boolish(request.core_broke_bottom)
          : ownSide === "SELL"
            ? boolish(request.core_broke_top)
            : false;
      const centralOwnDominates =
        ownSide !== "WAIT" &&
        ownScore >= oppositeScore + 18 &&
        ownScore >= 52;
      const strongContextWithPosition =
        (
          positionMarketFlowSide === ownSide &&
          positionMarketFlowStrength >= 68
        ) ||
        (
          positionCoreSide === ownSide &&
          positionCoreStrength >= 68 &&
          !coreBreakAgainstPosition
        );
      const adviceUpper = String(advice || "").toUpperCase();
      const hardExitAdvice =
        /FECHAR_SCALP_LUCRO|SAIR_PERDA_LIMITE_REAL/.test(adviceUpper);
      const softProtectiveAdvice =
        /SAIR_PERDA_CONFIRMADA|REVERSAO|ATENCAO|PROTEGER/.test(adviceUpper);
      if (
        centralOwnDominates &&
        strongContextWithPosition &&
        !hardExitAdvice &&
        softProtectiveAdvice
      ) {
        advice = "HOLD_TENDENCIA";
      }
      const protectiveAdviceAlreadyRaised =
        /FECHAR|SAIR|REVERSAO|ATENCAO|PROTEGER/.test(String(advice || "").toUpperCase());
      if (ownSide !== "WAIT" && !protectiveAdviceAlreadyRaised) {
        // 2026-10-15: reversao mais EXIGENTE. O usuarioCasi na conta ($41) e a auditoria
        // mostrando fechamento de reversao sempre no preco medio (nunca em winner).
        // Exige divergencia maior e score contrario mais alto antes de reverter.
        // Auditoria 22/09-15/10: SUPERVISOR_ADVICE_CLOSE = 21 fechamentos, 0 vencedores.
        if (oppositeScore >= ownScore + 36 && oppositeScore >= 72) {
          advice = positionProfit > 0 ? "PROTEGER_REVERSAO_FORTE" : "FECHAR_REVERSAO_FORTE";
        } else if (oppositeScore >= ownScore + 24 && oppositeScore >= 64) {
          advice = positionProfit > 0 ? "PROTEGER" : "ATENCAO_CONTRA";
        } else if (ownScore >= oppositeScore + 12 && ownScore >= 52) {
          advice = "HOLD_TENDENCIA";
        }
      }
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        confidence: clamp(Math.max(guarded.confidence || 0, topScore), 0, 100),
        reason:
          `CENTRAL MONITOR ${ownSide}: proprio=${ownScore.toFixed(1)} contra=${oppositeScore.toFixed(1)} ` +
          `=> ${advice}${accountRiskSuffix} | ${guarded.reason || ""}`,
        positionAdvice: advice,
      };
    }

    const sharedChaseBlock = entryChaseBlock(request, topSide);
    const sharedBreakoutBlock = entryBreakoutBlock(request, topSide);
    const breakoutEntryPrice = breakoutEntryPriceAssessment(request, topSide, breakoutContinuation, assetProfile);

    const topConsensus = consensusFor(topSide, 55);
    const oppositeTopSide = oppositeOf(topSide);
    const oppositeConsensus = consensusFor(oppositeTopSide, 55);
    const centralAiSupportCount = topConsensus.matching.length;
    const centralMemorySupportsTop = directionHasMemorySupport(topSide);
    const materialBadMemoryTop = materiallyBadMemoryFor(topSide);
    const marketValidatedOverrideTop = marketValidatedOverrideFor(topSide, topConsensus);
    const channelEdgeDirectionForTop = centralSide(channelMap?.edgeSignal?.direction);
    const channelEdgeConfidenceForTop = centralConfidence(
      channelMap?.edgeSignal?.confidenceBase ?? channelMap?.edgeSignal?.confidence
    );
    const channelEdgeTypeForTop = String(channelMap?.edgeSignal?.type || "").toUpperCase();
    const channelEntryConflict = channelEntryConflictAssessment(request, channelMap, topSide, {
      strongBreakout: strongBreakoutContextFor(topSide),
      marketValidatedOverride: marketValidatedOverrideTop,
    });
    const channelEdgeAgainstTop =
      channelEntryConflict.breakoutAgainst || channelEntryConflict.rejectionAgainst;
    const volumeRatioForCentral = requestVolumeRatio(request);
    const strongPureBreakout =
      strongBreakoutContextFor(topSide) ||
      (
        breakoutContinuation?.direction === topSide &&
        breakoutContinuation.confidenceBase >= 64 &&
        volumeRatioForCentral >= 1.15
      ) ||
      (
        breakoutTrap?.direction === topSide &&
        breakoutTrap.distanceAtr >= 0.55 &&
        volumeRatioForCentral >= 1.20
    );
    const trendContextSideForTop = centralSide(trendContext?.direction);
    const trendContextConfidenceForTop = centralConfidence(trendContext?.confidenceBase);
    const trendContextRegimeForTop = String(trendContext?.regime || "").toUpperCase();
    const clearTrendContext =
      trendContextSideForTop === topSide &&
      trendContextConfidenceForTop >= 58 &&
      !trendContext?.counterTrend &&
      !trendContext?.channelExtreme;
    const strongContext =
      strongPureBreakout ||
      (
        clearTrendContext &&
        ["ROMPIMENTO", "PULLBACK_TENDENCIA", "TENDENCIA_FORTE", "IMPULSO_INTERNO"].includes(trendContextRegimeForTop)
      ) ||
      (
        breakoutContinuation?.direction === topSide &&
        breakoutContinuation.confidenceBase >= 58
      ) ||
      (
        earlyTrendContinuation?.direction === topSide &&
        earlyTrendContinuation.confidenceBase >= 60
      ) ||
      (
        macroTrend?.direction === topSide &&
        macroTrend.confidenceBase >= 68 &&
        (trendDrift?.direction === topSide || centralSide(request.market_flow_direction) === topSide)
      ) ||
      (
        channelMap?.edgeSignal?.direction === topSide &&
        clamp(Number(channelMap?.edgeSignal?.confidenceBase) || 0, 0, 100) >= 70
      );
    const alignedChannelBreakoutForTop =
      channelEdgeDirectionForTop === topSide &&
      channelEdgeConfidenceForTop >= 72 &&
      (
        channelEdgeTypeForTop.includes("BREAKOUT") ||
        channelEdgeTypeForTop.includes("ROMPIDO")
      );
    const alignedChannelContinuationForTop =
      channelEdgeDirectionForTop === topSide &&
      channelEdgeConfidenceForTop >= 62 &&
      (
        channelEdgeTypeForTop.includes("BREAKOUT") ||
        channelEdgeTypeForTop.includes("ROMPIDO")
      );
    const alignedStructureBreakoutForTop =
      centralSide(structureMap?.direction) === topSide &&
      /ROMPIMENTO|BREAKOUT/.test(String(structureMap?.label || "").toUpperCase());
    const alignedStructureImpulseForTop =
      centralSide(structureMap?.direction) === topSide &&
      /IMPULSO/.test(String(structureMap?.label || "").toUpperCase()) &&
      centralConfidence(structureMap?.confidenceBase ?? structureMap?.confidence) >=
        assetProfile.entry.structureImpulseConfidence &&
      (
        clearTrendContext ||
        alignedChannelContinuationForTop ||
        centralSide(trendDrift?.direction) === topSide
      );
    const structuralConfirmationTop = structuralConfirmationFor(topSide);
    let cleanDirectionalEvidenceTop =
      strongPureBreakout ||
      alignedChannelBreakoutForTop ||
      alignedStructureBreakoutForTop ||
      alignedStructureImpulseForTop ||
      structuralConfirmationTop;
    const marketFlowSideForTop = centralSide(request.market_flow_direction);
    const marketFlowStrengthForTop = centralConfidence(request.market_flow_strength);
    const coreSideForTop = centralSide(request.core_direction);
    const coreStrengthForTop = centralConfidence(request.core_strength);
    const localAlignedForTop =
      (
        marketFlowSideForTop === topSide &&
        marketFlowStrengthForTop >= 58
      ) ||
      (
        coreSideForTop === topSide &&
        coreStrengthForTop >= 58
      );
    const macroTrendAlignedForTop =
      centralSide(macroTrend?.direction) === topSide &&
      centralConfidence(macroTrend?.confidenceBase ?? macroTrend?.confidence) >= 62;
    const trendDriftAlignedForTop =
      centralSide(trendDrift?.direction) === topSide &&
      centralConfidence(trendDrift?.confidenceBase ?? trendDrift?.confidence) >= 58;
    const rsiForCentral = Number(request.rsi) || 50;
    const earlyTransitionEntry = earlyTransitionEntryAssessment({
      direction: topSide,
      edgeType: channelEdgeTypeForTop,
      breakAgeBars: channelMap?.edgeSignal?.breakAgeBars,
      edgeConfidence: channelEdgeConfidenceForTop,
      trendDirection: trendDrift?.direction,
      trendConfidence: trendDrift?.confidenceBase ?? trendDrift?.confidence,
      volumeRatio: volumeRatioForCentral,
      aiSupportCount: centralAiSupportCount,
      aiStrongest: topConsensus.strongest,
      score: topScore,
      margin,
      rsi: rsiForCentral,
      coreDirection: coreSideForTop,
      coreStrength: coreStrengthForTop,
      flowDirection: marketFlowSideForTop,
      flowStrength: marketFlowStrengthForTop,
      macroDirection: macroTrend?.direction,
      channelDirection: channelMap?.direction,
      channelInvalidatedAgainst: channelMap?.channelInvalidatedAgainst,
      channelUnavailable:
        channelEdgeDirectionForTop === "WAIT" &&
        channelEdgeConfidenceForTop <= 0 &&
        centralSide(channelMap?.direction) === "WAIT",
      structureBreakConfirmed:
        topSide === "BUY" ? request.core_broke_top === true : request.core_broke_bottom === true,
      technicalDirection: technicalAction,
      technicalStrong,
      technicalStrength,
      phoenixDirection: rawPhoenixAction,
      breakoutDirection: breakoutContinuation?.direction,
      breakoutConfidence: breakoutContinuation?.confidenceBase ?? breakoutContinuation?.confidence,
      breakoutDistanceAtr: breakoutEntryPrice.enabled
        ? breakoutEntryPrice.distanceAtr ?? Infinity : breakoutContinuation?.distanceAtr,
      oppositeAiSupportCount: oppositeConsensus.matching.length,
    }, assetProfile);
    const swingContinuationPath = requestDirectionalPathQuality(request, topSide, 12);
    const swingMaxNetAtr = envNumber("AI_TRADER_SWING_MAX_NET_ATR", 0);
    // 2026-11-11: o mesmo teto vale para a transicao fresca. Sem isso, 15 das
    // 83 entradas com pathNet>3.0 ainda furavam o chase gate por esse bypass.
    const swingPathBeyondCap =
      swingMaxNetAtr > 0 && swingContinuationPath.netAtr > swingMaxNetAtr;
    // 2026-11-11: PORTAO UNIVERSAL. O teto de swing protegia so a rota de
    // chase_bypass; entradas normais de rompimento continuavam entrando com
    // 83 trades em pathNet>3.0 acumulando -$45,67 no historico. Esse gate vale
    // para qualquer nova entrada (manage de posicao nunca colide). 0 desliga.
    const universalPathMaxNetAtr = envNumber("AI_TRADER_MAX_PATH_NET_ATR", 0);
    const universalPathBlock =
      !positionOpen &&
      universalPathMaxNetAtr > 0 &&
      swingContinuationPath.netAtr > universalPathMaxNetAtr;
    // 2026-11-12: filtro composto ST(10,3) + RSI(2) (backtest completo:
    // SELL rsi2<20 + ST=down, BUY rsi2>55 + ST=up: 66% win, +$96.83).
    // Entrada só quando tendência e momentum concordam. Default desligado.
    const stRsi2Filter = envNumber("AI_TRADER_ST_RSI2_FILTER", 0);
    const stSnapshot = superTrendSnapshot(request, 10, 3);
    const rsi2Short = rsiShort(requestCloses(request), 2);
    const stRsi2Block =
      !positionOpen &&
      stRsi2Filter !== 0 &&
      ((topSide === "BUY" && (stSnapshot.direction !== 1 || rsi2Short <= 55)) ||
       (topSide === "SELL" && (stSnapshot.direction !== -1 || rsi2Short >= 20)));
    // 2026-11-12: backtest historico mostrou que vender sobrevendido (RSI<30)
    // perde de forma sistematica (n=65, 42% win, -$43,50; rsi<25 -$27,44 a 30%).
    // Sell com RSI abaixo deste teto e bloqueado para este bot (default 30).
    // Rollback com AI_TRADER_MIN_SELL_RSI=0.
    const minSellRsi = envNumber("AI_TRADER_MIN_SELL_RSI", 30);
    const sellRsiBlock =
      !positionOpen &&
      topSide === "SELL" &&
      minSellRsi > 0 &&
      rsiForCentral < minSellRsi;
    const freshTransitionBreakForTop =
      !positionOpen && earlyTransitionEntry.qualified && !swingPathBeyondCap;
    if (freshTransitionBreakForTop) {
      cleanDirectionalEvidenceTop = true;
    }
    const macroAndDriftAgreeTop = macroTrendAlignedForTop && trendDriftAlignedForTop;
    const centralTrendConfirmationTop =
      clearTrendContext &&
      localAlignedForTop &&
      ["ROMPIMENTO", "TENDENCIA_FORTE", "IMPULSO_INTERNO", "PULLBACK_TENDENCIA"].includes(trendContextRegimeForTop) &&
      (
        trendContextConfidenceForTop >= assetProfile.entry.trendConfirmConfidence ||
        (
          macroTrendAlignedForTop &&
          trendContextConfidenceForTop >= assetProfile.entry.trendConfirmMacroConfidence &&
          topScore >= assetProfile.entry.trendConfirmScore
        )
      );
    if (centralTrendConfirmationTop) {
      cleanDirectionalEvidenceTop = true;
    }
    const notStretchedForContinuation =
      topSide === "BUY" ? rsiForCentral < assetProfile.entry.continuationRsiBuyMax :
      topSide === "SELL" ? rsiForCentral > assetProfile.entry.continuationRsiSellMin :
      false;
    const channelMapLabelForTop = String(channelMap?.label || "").toUpperCase();
    const channelMapPositionForTop = Number(channelMap?.position ?? 0);
    const sameDirectionChannelExtremeForTop =
      channelMapIntactDirection(channelMap) === topSide &&
      (
        Boolean(channelMap?.extremeRisk) ||
        channelMapLabelForTop.includes("TOPO_CUIDADO") ||
        channelMapLabelForTop.includes("FUNDO_CUIDADO") ||
        (topSide === "BUY" && channelMapPositionForTop >= 0.82) ||
        (topSide === "SELL" && channelMapPositionForTop <= 0.18)
      );
    const directionalChannelBreakoutForTop =
      alignedChannelBreakoutForTop &&
      channelEdgeTypeForTop.includes("BREAKOUT_CONTINUATION") &&
      (
        topSide === "BUY"
          ? channelEdgeTypeForTop.includes("TOPO_ROMPIDO")
          : channelEdgeTypeForTop.includes("FUNDO_ROMPIDO")
      );
    const flowConfirmsChannelBreakoutTop =
      marketFlowSideForTop === topSide &&
      marketFlowStrengthForTop >= assetProfile.entry.breakoutFlowStrength &&
      coreSideForTop === topSide &&
      coreStrengthForTop >= assetProfile.entry.breakoutCoreStrength;
    const structureConfirmsChannelBreakoutTop =
      alignedStructureBreakoutForTop ||
      alignedStructureImpulseForTop ||
      centralTrendConfirmationTop ||
      (
        clearTrendContext &&
        ["ROMPIMENTO", "TENDENCIA_FORTE", "IMPULSO_INTERNO"].includes(trendContextRegimeForTop)
      ) ||
      macroAndDriftAgreeTop;
    const strongChannelBreakoutContinuationTop =
      directionalChannelBreakoutForTop &&
      flowConfirmsChannelBreakoutTop &&
      structureConfirmsChannelBreakoutTop &&
      volumeRatioForCentral >= assetProfile.entry.breakoutVolumeRatio &&
      channelEdgeConfidenceForTop >= assetProfile.entry.breakoutEdgeConfidence;
    if (strongChannelBreakoutContinuationTop) {
      cleanDirectionalEvidenceTop = true;
    }
    const freshMacroBreakoutForTop =
      strongChannelBreakoutContinuationTop ||
      (
        (strongPureBreakout || alignedStructureBreakoutForTop) &&
        flowConfirmsChannelBreakoutTop &&
        volumeRatioForCentral >= assetProfile.entry.breakoutVolumeRatio
      );
    const macroExtremeEntry = macroExtremeEntryAssessment({
      direction: topSide,
      rangePosition: macroTrend?.rangePosition,
      coreDirection: coreSideForTop,
      coreStrength: coreStrengthForTop,
      channelDirection: channelMapIntactDirection(channelMap),
      channelLabel: channelMap?.label,
      channelPosition: channelMap?.position,
      channelExtremeRisk: Boolean(channelMap?.extremeRisk),
      aiSupportCount: centralAiSupportCount,
      aiAverage: topConsensus.average,
      aiStrongest: topConsensus.strongest,
      strongBreakout: freshMacroBreakoutForTop,
    }, assetProfile);
    const lateMacroChaseForTop =
      !positionOpen &&
      macroExtremeEntry.blocked &&
      !freshTransitionBreakForTop;
    /* ---- tendencia andando libera a ponta do canal (2026-10-15) ----
     * Achado: em 15/10, entre 22:05 e 22:14, o robo marcou score 87 e o
     * UNICO bloqueio era CHANNEL_CHASE. Como o canal estava integro e o preco
     * so desceu andando, nenhuma das saidas de continuacao acima podia abrir:
     * todas exigiam rompimento de canal. Faltava a saida que o proprio codigo
     * ja reconhece em strongContext: regime de tendencia forte na direcao.
     *
     * A liberacao e estreita de proposito:
     *   - so vale com o canal intacto NA MESMA direcao do trade (nao e compra
     *     no topo de canal de alta, e venda andando com canal de baixa);
     *   - so vale com clearTrendContext em regime de TENDENCIA_FORCE,
     *     ROMPIMENTO ou IMPULSO_INTERNO - range lateral nunca entra aqui;
     *   - exige score alto (AI_TRADER_TREND_EXTREME_MIN_SCORE, padrao 80).
     *     A janela perdida marcou 87, entao 80 a libera sem afrouxar demais.
     * Reversivel por ambiente: AI_TRADER_TREND_EXTREME_RELEASE=0 desliga. */
    const trendExtremeReleaseFloor = Math.max(
      0,
      envNumber("AI_TRADER_TREND_EXTREME_MIN_SCORE", 80)
    );
    /* ---- controle do extremo absoluto (2026-10-17) ----
     * O usuario mantem a liberacao: entrar na forca do movimento e um bom
     * gatilho e ele nao quer perder. O que ele quer e CONTROLAR, nao remover.
     *
     * Caso concreto que motivou isto: BTC em 16/10 16:06, SELL liberado com
     * score 81 e regime ROMPIMENTO, e mesmo assim os numeros eram de fundo
     * esgotado:
     *   pos do canal   0,00   (extremo absoluto)
     *   pos do macro   0,00
     *   RSI            24,5   (vendido)
     *   idadeBreak     12 velas (rompimento velho)
     * O proprio robô imprimiu "fundo do canal rompeu; procurar proximo fundo".
     * A leitura estava certa; o FIM do movimento ja tinha passado.
     *
     * Entao a liberacao continua, mas nao pode ser usada na beira do extremo
     * com o oscilador esgotado. Isso nao e tendencia andando: e tentar entrar
     * no ultimo suspiro antes da reversao.
     */
    const extremeGuardOn = envNumber("AI_TRADER_TREND_EXTREME_GUARD", 1) !== 0;
    const extremePosEdge = Math.max(0, envNumber("AI_TRADER_TREND_EXTREME_EDGE_POS", 0.10));
    const exhaustedRsi = Math.max(1, envNumber("AI_TRADER_TREND_EXTREME_EXHAUSTED_RSI", 28));
    const staleBreakBars = Math.max(1, envNumber("AI_TRADER_TREND_EXTREME_STALE_BARS", 10));
    const atAbsoluteEdge =
      (topSide === "BUY" && channelMapPositionForTop >= 1 - extremePosEdge) ||
      (topSide === "SELL" && channelMapPositionForTop <= extremePosEdge);
    const rsiExhaustedForTop =
      topSide === "SELL" ? rsiForCentral <= exhaustedRsi : rsiForCentral >= 100 - exhaustedRsi;
    // a idade do rompimento vive no proprio edge; Number(null) seria 0 e
    // pareceria "rompimento novo", entao converte null em NaN explicitamente
    const breakAgeForTop =
      channelMap?.edgeSignal?.breakAgeBars == null ? NaN : Number(channelMap.edgeSignal.breakAgeBars);
    const breakStaleForTop =
      Number.isFinite(breakAgeForTop) && breakAgeForTop >= staleBreakBars;
    const trendExtremeBlocked =
      extremeGuardOn &&
      atAbsoluteEdge &&
      (rsiExhaustedForTop || breakStaleForTop);
    const trendExtremeRelease =
      envNumber("AI_TRADER_TREND_EXTREME_RELEASE", 1) !== 0 &&
      sameDirectionChannelExtremeForTop &&
      clearTrendContext &&
      ["TENDENCIA_FORCE", "ROMPIMENTO", "IMPULSO_INTERNO"].includes(trendContextRegimeForTop) &&
      topScore >= trendExtremeReleaseFloor &&
      !trendExtremeBlocked;
    const channelExtremeContinuationOk =
      !sameDirectionChannelExtremeForTop ||
      trendExtremeRelease ||
      strongChannelBreakoutContinuationTop ||
      (
        alignedChannelBreakoutForTop &&
        channelEdgeConfidenceForTop >= assetProfile.entry.extremeBreakoutEdgeConfidence &&
        volumeRatioForCentral >= assetProfile.entry.extremeBreakoutVolumeRatio &&
        notStretchedForContinuation &&
        (
          strongPureBreakout ||
          alignedStructureBreakoutForTop ||
          alignedStructureImpulseForTop ||
          earlyTrendContinuation?.direction === topSide
        )
      );
    const lateChannelChaseForTop =
      sameDirectionChannelExtremeForTop &&
      !channelExtremeContinuationOk;
    const oppositeStructureImpulseAgainstTop =
      centralSide(structureMap?.direction) === oppositeTopSide &&
      /IMPULSO/.test(String(structureMap?.label || "").toUpperCase()) &&
      Number(structureMap?.impulseDistanceAtr || 0) >=
        assetProfile.entry.oppositeStructureImpulseAtr;
    const centralConflictForecastSupport = decisiveConflictForecastSupport(
      centralAiSupportCount,
      topConsensus.average,
      topConsensus.strongest,
      assetProfile
    );
    const centralOppositeImpulseResolved =
      centralConflictForecastSupport &&
      rawPhoenixAction === topSide &&
      technicalAction === topSide &&
      marketFlowSideForTop === topSide &&
      marketFlowStrengthForTop >= assetProfile.entry.breakoutFlowStrength &&
      coreSideForTop === topSide &&
      coreStrengthForTop >= assetProfile.entry.breakoutCoreStrength;
    const unresolvedOppositeImpulseForTop =
      oppositeStructureImpulseAgainstTop &&
      (assetProfile.id !== "DEFAULT" || channelBreakoutConflictsWithImpulse(channelMap, structureMap, assetProfile)) &&
      !centralOppositeImpulseResolved;
    const entryQualityMinVolume = assetProfile.entry.entryQualityMinVolume;
    const cleanStrongMarketOverrideTop =
      strongContext &&
      topScore >= 88 &&
      margin >= 30 &&
      (centralAiSupportCount >= 1 || strongChannelBreakoutContinuationTop) &&
      !channelEdgeAgainstTop &&
      !unresolvedOppositeImpulseForTop &&
      (
        strongPureBreakout ||
        alignedChannelBreakoutForTop ||
        alignedStructureBreakoutForTop
      );
    const relaxedStrongContext =
      strongContext &&
      cleanDirectionalEvidenceTop &&
      !channelEdgeAgainstTop;
    const noAiNoMemoryForTop =
      decisionMemoryEnabled &&
      centralAiSupportCount === 0 &&
      !centralMemorySupportsTop;
    const transitionMinimumScore = earlyTransitionEntry.mode === "BREAKOUT"
      ? assetProfile.entry.independentBreakoutMinimumScore
      : assetProfile.entry.earlyTransitionMinimumScore;
    const transitionMinimumMargin = earlyTransitionEntry.mode === "BREAKOUT"
      ? assetProfile.entry.independentBreakoutMinimumMargin
      : assetProfile.entry.earlyTransitionMinimumMargin;
    // 2026-10-15 - aplicacao de auditoria historica (214 trades, 22/09 a 15/10).
    // O MEIO do canal e onde existe PnL: +$1,47/trade com 64,7% de acerto (n=17).
    // As BORDAS nao pagam: fundo -$0,04/trade (n=70) e topo -$0,12/trade (n=68).
    // As duas vendas que falharam em 15/10 estavam em pos 0.00 e pos 0.28 (fundo).
    // Escopo restrito a BTCUSDm em validacao; ETH e XAU seguem com o piso normal.
    const edgeScoreSymbol = String(request.symbol || "").toUpperCase();
    const channelPosForEdge = Number(channelMap?.position);
    const channelAtEntryEdge =
      !positionOpen &&
      edgeScoreSymbol.startsWith("BTC") &&
      Number.isFinite(channelPosForEdge) &&
      (channelPosForEdge < 0.35 || channelPosForEdge > 0.65);
    const edgeMinimumScore = channelAtEntryEdge ? 78 : 0;
    let minimumScore = Math.max(edgeMinimumScore, configuredScoreFloor(request), freshTransitionBreakForTop
      ? transitionMinimumScore
      : noAiNoMemoryForTop && centralTrendConfirmationTop
      ? 58
      : noAiNoMemoryForTop && !strongPureBreakout
      ? 72
      : relaxedStrongContext
        ? 58
        : topConsensus.matching.length >= 2
          ? 60
          : 64);
    const minimumMargin = freshTransitionBreakForTop
      ? transitionMinimumMargin
      : noAiNoMemoryForTop && centralTrendConfirmationTop
      ? 10
      : noAiNoMemoryForTop && !strongPureBreakout
      ? 18
      : relaxedStrongContext
        ? 10
        : topConsensus.matching.length >= 2
          ? 12
          : 14;
    const guardForcedWait = originalSide !== "WAIT" && guardedSide === "WAIT";
    const sameDirectionLossCooldownForcedWait =
      guardForcedWait &&
      /WAIT reentrada/i.test(String(guarded.reason || ""));
    const guardOverrideAllowed =
      !sameDirectionLossCooldownForcedWait &&
      (
        cleanStrongMarketOverrideTop ||
        (
          topScore >= 76 &&
          margin >= 20 &&
          topConsensus.matching.length >= 2 &&
          (!memoryHardBlockEnabled || !directionHasHardBadMemory(topSide))
        )
      );
    const reliableDirectionalSupportTop =
      centralMemorySupportsTop ||
      centralAiSupportCount >= 1 ||
      clearTrendContext ||
      cleanDirectionalEvidenceTop ||
      (localAlignedForTop && (macroTrendAlignedForTop || trendDriftAlignedForTop)) ||
      macroAndDriftAgreeTop;
    const liveFlowAgainstTop =
      marketFlowSideForTop === oppositeTopSide &&
      marketFlowStrengthForTop >= 68 &&
      !strongPureBreakout &&
      !alignedStructureBreakoutForTop &&
      !alignedStructureImpulseForTop;
    const liveCoreAgainstTop =
      coreSideForTop === oppositeTopSide &&
      coreStrengthForTop >= 72 &&
      !strongPureBreakout &&
      !alignedStructureBreakoutForTop &&
      !alignedStructureImpulseForTop;
    const swingContinuationAuthority = swingContinuationEntryAssessment({
      direction: topSide,
      positionOpen,
      sharedChaseBlocked: Boolean(sharedChaseBlock),
      relaxedStrongContext,
      localAligned: localAlignedForTop,
      score: topScore,
      margin,
      rsi: rsiForCentral,
      pathEfficiency: swingContinuationPath.efficiency,
      pathNetAtr: swingContinuationPath.netAtr,
      maxPathNetAtr: swingMaxNetAtr,
      volumeRatio: volumeRatioForCentral,
      centralTrendConfirmation: centralTrendConfirmationTop,
      macroAndDriftAgree: macroAndDriftAgreeTop,
      strongChannelBreakout: strongChannelBreakoutContinuationTop,
      alignedStructureBreakout: alignedStructureBreakoutForTop,
      alignedStructureImpulse: alignedStructureImpulseForTop,
      earlyTrendDirection: earlyTrendContinuation?.direction,
      earlyTrendConfidence:
        earlyTrendContinuation?.confidenceBase ?? earlyTrendContinuation?.confidence,
      lateMacroChase: lateMacroChaseForTop,
      lateChannelChase: lateChannelChaseForTop,
      channelEdgeAgainst: channelEdgeAgainstTop,
      oppositeStructureImpulse: unresolvedOppositeImpulseForTop,
      liveFlowAgainst: liveFlowAgainstTop,
      liveCoreAgainst: liveCoreAgainstTop,
    }, assetProfile);
    // 2026-11-25: o override de swing passava por cima do chase gate até com
    // RSI 22-25 (esticado). Agora, se o RSI está no extremo (esticado), o
    // override não é mais aceito — o preço já andou demais.
    const swingOverrideBlockedByRsi =
      (topSide === "SELL" && rsiForCentral < 30) ||
      (topSide === "BUY" && rsiForCentral > 70);
    const confirmedSwingContinuationForTop =
      swingContinuationAuthority.qualified && !swingOverrideBlockedByRsi;
    const effectiveSharedChaseBlock =
      sharedChaseBlock &&
      !freshTransitionBreakForTop &&
      !confirmedSwingContinuationForTop
        ? sharedChaseBlock
        : null;

    const recentPerformance = request.performance_stats || {};
    const recentClosedTrades = Number(recentPerformance.closed_trades) || 0;
    const recentWinRate = Number(recentPerformance.win_rate) || 0;
    const recentNetResult = Number(recentPerformance.net_result) || 0;
    const recentProfitFactorRaw = Number(recentPerformance.profit_factor);
    const recentProfitFactor = Number.isFinite(recentProfitFactorRaw)
      ? recentProfitFactorRaw
      : recentNetResult >= 0
        ? 999
        : 0;
    const recentBadDirectionLosses =
      Number(recentPerformance.trade_efficiency?.bad_direction_losses) || 0;
    const recentPerformanceRedFlag =
      recentClosedTrades >= 12 &&
      recentNetResult < 0 &&
      (
        recentWinRate < 35 ||
        recentProfitFactor < 0.80 ||
        recentBadDirectionLosses >= 8
      );
    const recentPerformanceCritical =
      recentClosedTrades >= 10 &&
      recentNetResult < 0 &&
      (
        recentWinRate <= 10 ||
        recentProfitFactor < 0.35 ||
        recentBadDirectionLosses >= 10
      );
    /* ---- REGUA DE PRECO ESTICADO (2026-10-17) ----
     * Pedido do usuario: nao entrar quando o preco esta muito esticado, mas
     * SEM matar totalmente. Hoje tudo contra esticado e bloqueio seco
     * (MACRO_CHASE, CHANNEL_CHASE, MT5_SWING_CHASE): ou passa ou nao passa.
     *
     * Aqui virou REGUA: em vez de bloquear, desconta pontos do score conforme
     * o quanto o preco esta esticado. Leve ainda entra, muito esticado quase
     * nao entra, e so o extremo absoluto com oscilador esgotado e bloqueado -
     * esse caso ja e coberto pela guarda da liberacao de tendencia.
     *
     * Medida: posicao no intervalo macro (macroTrend.rangePosition), que ja
     * era calculada no codigo (L1772) e ja alimentava macroExtremeEntry. Para
     * SELL o que estica e a BAIXA do intervalo, entao a extensao e invertida.
     * Nao entra nada novo aqui.
     *
     * Vale para BTC, ETH e XAU: usa o macro, que existe nos tres.
     */
    const stretchGuardOn = envNumber("AI_TRADER_STRETCH_RULER", 1) !== 0;
    const stretchLeve = envNumber("AI_TRADER_STRETCH_LEVE_POS", 0.75);
    const stretchForte = envNumber("AI_TRADER_STRETCH_FORTE_POS", 0.90);
    const stretchMaximo = envNumber("AI_TRADER_STRETCH_MAXIMO_POS", 0.97);
    const stretchPenaLeve = envNumber("AI_TRADER_STRETCH_PENALTY_LEVE", 8);
    const stretchPenaForte = envNumber("AI_TRADER_STRETCH_PENALTY_FORTE", 18);
    /* ---- beira absoluta do macro (2026-10-19) ----
     * Medicao em 12 dias de auditoria do BTC: as 6 entradas feitas com
     * extensao >= 0,95 fecharam 7,26 liquido contra. As duas compras de
     * 19/10 (topo do range) tinham score bruto 100 e 89,4 - o desconto de
     * 18 num score saturado nao muda nada, e elas passaram.
     *
     * Na beira absoluta o preco nao esta "esticado", esta no limite: comprar
     * topo ou vender fundo ali so com prova de rompimento propria (caminhos
     * earlyTransition/independentBreakout), nao com score inflado por leitura
     * velha que ja aconteceu. Entao a beira absoluta ganha desconto maior E
     * piso 78 - o mesmo piso que ja vale na beira do canal.
     *
     * ETH: NAO usa esta zona - replay de 20 dias deu -1,22 (85 entradas): o ETH
     * comprava topo e seguia subindo, entao a regra tirava mais lucro do que
     * perda. Fica de fora por AI_TRADER_STRETCH_EXTREMO_ASSETS. XAU: +1,95 em
     * 4 dias (amostra pequena, positivo). Escopo ajustavel por variavel.
     */
    const stretchExtremoAtivos = String(
      process.env.AI_TRADER_STRETCH_EXTREMO_ASSETS || "BTCUSDm,ETHUSDm,XAUUSDm",
    ).split(",").map((s) => s.trim()).filter(Boolean);
    const stretchExtremo = envNumber("AI_TRADER_STRETCH_EXTREMO_POS", 0.95);
    const stretchPenaExtrema = envNumber("AI_TRADER_STRETCH_EXTREMO_PENALTY", 30);
    const stretchPisoExtremo = envNumber("AI_TRADER_STRETCH_EXTREMO_FLOOR", 78);
    const macroRangePosForTop = clamp(Number(macroTrend?.rangePosition ?? 0.5), 0, 1);
    const extensaoForTop =
      topSide === "BUY" ? macroRangePosForTop : 1 - macroRangePosForTop;
    const naBeiraAbsolutaDoMacro =
      stretchGuardOn &&
      topSide !== "WAIT" &&
      extensaoForTop >= stretchExtremo &&
      stretchExtremoAtivos.includes(String(request.symbol || ""));
    if (naBeiraAbsolutaDoMacro) minimumScore = Math.max(minimumScore, stretchPisoExtremo);
    const stretchPenalty =
      !stretchGuardOn || topSide === "WAIT" ? 0
        : naBeiraAbsolutaDoMacro ? stretchPenaExtrema
        : extensaoForTop >= stretchMaximo ? stretchPenaForte
        : extensaoForTop >= stretchForte ? stretchPenaForte
        : extensaoForTop >= stretchLeve ? stretchPenaLeve
        : 0;

    const recentPerformancePenalty = !decisionMemoryEnabled ? 0 :
      recentPerformanceCritical ? 10 : recentPerformanceRedFlag ? 6 : 0;
    if (stretchPenalty > 0 && topSide !== "WAIT") {
      topScore = clamp(topScore - stretchPenalty, 0, 100);
      margin = topScore - otherScore;
      centralReason =
        `${centralReason}; preco esticado no macro penaliza ${topSide} -${stretchPenalty} ` +
        `(pos macro=${macroRangePosForTop.toFixed(2)}, extensao=${extensaoForTop.toFixed(2)})` +
        (naBeiraAbsolutaDoMacro ? `; beira absoluta do macro exige score ${minimumScore}` : "");
      if (topSide === "BUY") {
        centralFields.centralBuyScore = topScore;
        centralFields.buyScore = topScore;
      } else {
        centralFields.centralSellScore = topScore;
        centralFields.sellScore = topScore;
      }
      centralFields.centralMargin = margin;
      centralFields.centralReason = centralReason;
    }
    if (recentPerformancePenalty > 0 && topSide !== "WAIT") {
      topScore = clamp(topScore - recentPerformancePenalty, 0, 100);
      margin = topScore - otherScore;
      centralReason =
        `${centralReason}; desempenho recente penaliza ${topSide} -${recentPerformancePenalty} ` +
        `(WR=${recentWinRate.toFixed(1)}%, PF=${recentProfitFactor.toFixed(2)}, ` +
        `net=${recentNetResult.toFixed(2)}, loss_direcao=${recentBadDirectionLosses})`;
      if (topSide === "BUY") {
        centralFields.centralBuyScore = topScore;
        centralFields.buyScore = topScore;
      } else {
        centralFields.centralSellScore = topScore;
        centralFields.sellScore = topScore;
      }
      centralFields.centralMargin = margin;
      centralFields.centralReason = centralReason;
    }

    const noQualityContradiction =
      requestEntryQualityBlocks &&
      topSide !== "WAIT" &&
      !freshTransitionBreakForTop &&
      !centralMemorySupportsTop &&
      !centralTrendConfirmationTop &&
      !strongPureBreakout &&
      (
        volumeRatioForCentral < entryQualityMinVolume ||
        oppositeStructureImpulseAgainstTop ||
        (
          centralAiSupportCount < 2 &&
          !alignedChannelBreakoutForTop &&
          !alignedChannelContinuationForTop &&
          !alignedStructureBreakoutForTop &&
          !alignedStructureImpulseForTop
        )
      );

    const entryExpansion = expansionState(topSide,
      { channelMap, structureMap, breakoutContinuation, breakoutTrap }, request);
    /* ---- portao de expansao (2026-10-15) ----
     * Exige confirmacao antes da entrada, mas nao trava o robo:
     *   ROMPIMENTO / EXPLOSAO  -> libera sempre
     *   REJEICAO               -> libera so com score forte (piso 68)
     *   PARCIAL / NENHUM       -> espera mais
     * A rejeicao so conta na extremidade correta: topo rejeitado libera VENDA,
     * fundo rejeitado libera COMPRA. Rejeitar o topo para comprar fica bloqueado. */
    const rejectionScoreFloor = Math.max(0, envNumber("AI_TRADER_REJECTION_MIN_SCORE", 68));
    const expansionReleased =
      entryExpansion.level === "ROMPIMENTO" ||
      entryExpansion.level === "EXPLOSAO" ||
      (entryExpansion.level === "REJEICAO" && topScore >= rejectionScoreFloor);
    const expansionPending = !positionOpen &&
      ["BTC", "ETH", "XAU"].some(asset => String(supervisorSymbol).startsWith(asset)) &&
      envNumber("AI_TRADER_EXPANSION_GATE", 1) !== 0 &&
      !expansionReleased;
    /* ---- filtro de leitura inicial (2026-10-21) ----
     * Vale so para novas entradas. Posicao aberta, saida e gestao seguem normais.
     * Quando o ativo tem lista, a leitura inicial precisa estar nela. */
    const setupAllowlistForSymbol =
      setupAllowlist.get(String(supervisorSymbol || "").toUpperCase()) || null;
    const initialSetupLabelForTop =
      guardedSide !== "WAIT"
        ? String(guarded.reason || "").trim().split(/\s+/)[0].toUpperCase()
        : "";
    const setupFilterBlocked =
      topSide !== "WAIT" &&
      !!setupAllowlistForSymbol &&
      !setupAllowlistForSymbol.has(initialSetupLabelForTop);
    const setupFilterLabel = setupAllowlistForSymbol
      ? `Leitura inicial ${initialSetupLabelForTop || "SEM_LEITURA"} fora da lista permitida ` +
        `(${[...setupAllowlistForSymbol].join("/")})`
      : "Sem filtro de leitura";

    /* ---- portao de rompimento confirmado (2026-11-06) ----
     * Pedido do usuario: nao entrar em tendencia inicial antes da borda, em
     * rejeicao de borda nem em leitura sem rompimento. Entrada nova so passa
     * quando existe confirmacao propria de rompimento:
     *   - borda do canal rompida na direcao (BREAKOUT_CONTINUATION +
     *     TOPO_ROMPIDO/FUNDO_ROMPIDO) com confianca minima;
     *   - continuacao de rompimento recente (6 velas) FORTE: confianca >=60
     *     e distancia >=0.85 ATR ou volume >=1.35x. Continuacao fraca de
     *     0.55-0.85 ATR sem volume nao confirma (casos 16:55/19:03 XAU 06/11);
     *   - rompimento de extremo com distancia >= 0.55 ATR e volume;
     *   - transicao de rompimento qualificada (earlyTransitionEntry);
     *   - contexto forte de rompimento ja reconhecido pelo motor.
     * Estrutura MAJOR/MACRO sozinha NAO confirma: ela nao tem idade e pode
     * estar velha (caso 04/11 05:55 BTC, que entrou em tendencia inicial).
     * REJEICAO de borda tambem NAO confirma. Desligavel por
     * AI_TRADER_REQUIRE_BREAKOUT_CONFIRMATION=0.
     */
    const requireBreakoutConfirmation =
      envNumber("AI_TRADER_REQUIRE_BREAKOUT_CONFIRMATION", 1) !== 0;
    const breakoutEdgeMinConfidence = Math.max(
      0,
      envNumber("AI_TRADER_BREAKOUT_EDGE_MIN_CONF", 62)
    );
    // 2026-11-07: borda do canal so confirma rompimento NOVO. O caso ETH
    // 02:32 de 07/11 passou apenas por `byChannelEdge` com idadeBreak=11v,
    // preco 1.40 ATR acima da linha e macro pos=0.93: nao era rompimento,
    // era fim de movimento. Exigir idade <=2 velas e preco ainda do lado de
    // fora da borda. Configuravel por AI_TRADER_BREAKOUT_EDGE_MAX_AGE_BARS.
    const breakoutEdgeMaxAgeBars = Math.max(
      0,
      envNumber("AI_TRADER_BREAKOUT_EDGE_MAX_AGE_BARS", 2)
    );
    const breakoutEdgeMinOutsideAtr = Math.max(
      0,
      envNumber("AI_TRADER_BREAKOUT_EDGE_MIN_OUTSIDE_ATR", 0.05)
    );
    const breakoutContinuationMinConfidence = Math.max(
      0,
      envNumber("AI_TRADER_BREAKOUT_CONTINUATION_MIN_CONF", 60)
    );
    const breakoutContinuationStrongDistanceAtr = Math.max(
      0,
      envNumber("AI_TRADER_BREAKOUT_CONTINUATION_STRONG_ATR", 0.85)
    );
    const breakoutContinuationStrongVolume = Math.max(
      0,
      envNumber("AI_TRADER_BREAKOUT_CONTINUATION_STRONG_VOLUME", 1.35)
    );
    const breakoutTrapMinDistanceAtr = Math.max(
      0,
      envNumber("AI_TRADER_BREAKOUT_TRAP_MIN_ATR", 0.55)
    );
    const breakoutTrapMinVolume = Math.max(
      0,
      envNumber("AI_TRADER_BREAKOUT_TRAP_MIN_VOLUME", 1.20)
    );
    const breakoutDirectionalToken =
      topSide === "BUY" ? "TOPO_ROMPIDO"
        : topSide === "SELL" ? "FUNDO_ROMPIDO" : "";
    const breakoutContinuationConfidence = centralConfidence(
      breakoutContinuation?.confidenceBase ?? breakoutContinuation?.confidence
    );
    // Rompimento de continuacao so e forte com distancia OU volume. Sem isso,
    // um micro-rompimento de 0.55-0.85 ATR passa com confianca 60 e volume
    // fraco, que foi exatamente a entrada 16:55/19:03 de 06/11.
    const breakoutContinuationStrong =
      (Number(breakoutContinuation?.distanceAtr) || 0) >=
        breakoutContinuationStrongDistanceAtr ||
      volumeRatioForCentral >= breakoutContinuationStrongVolume;
    const breakoutEdgeAgeBars =
      channelMap?.edgeSignal?.breakAgeBars == null
        ? NaN
        : Number(channelMap.edgeSignal.breakAgeBars);
    const breakoutEdgeFresh =
      Number.isFinite(breakoutEdgeAgeBars) &&
      breakoutEdgeAgeBars <= breakoutEdgeMaxAgeBars;
    const breakoutEdgeOutsideAtr =
      topSide === "BUY"
        ? Number(channelMap?.upperOutsideAtr) || 0
        : topSide === "SELL"
          ? Number(channelMap?.lowerOutsideAtr) || 0
          : 0;
    const breakoutEdgeOutside =
      topSide !== "WAIT" &&
      breakoutEdgeOutsideAtr >= breakoutEdgeMinOutsideAtr;
    const breakoutByChannelEdge =
      topSide !== "WAIT" &&
      channelEdgeDirectionForTop === topSide &&
      channelEdgeTypeForTop.includes("BREAKOUT_CONTINUATION") &&
      channelEdgeTypeForTop.includes(breakoutDirectionalToken) &&
      channelEdgeConfidenceForTop >= breakoutEdgeMinConfidence &&
      breakoutEdgeFresh &&
      breakoutEdgeOutside;
    const breakoutByContinuation =
      topSide !== "WAIT" &&
      centralSide(breakoutContinuation?.direction) === topSide &&
      breakoutContinuationConfidence >= breakoutContinuationMinConfidence &&
      breakoutContinuationStrong;
    const breakoutByTrap =
      topSide !== "WAIT" &&
      centralSide(breakoutTrap?.direction) === topSide &&
      (Number(breakoutTrap?.distanceAtr) || 0) >= breakoutTrapMinDistanceAtr &&
      volumeRatioForCentral >= breakoutTrapMinVolume;
    const breakoutByTransition = freshTransitionBreakForTop === true;
    const breakoutByStrongContext = strongBreakoutContextFor(topSide, { requireFreshEdge: true });
    const breakoutConfirmation = {
      required: requireBreakoutConfirmation,
      confirmed:
        !requireBreakoutConfirmation ||
        breakoutByChannelEdge ||
        breakoutByContinuation ||
        breakoutByTrap ||
        breakoutByTransition ||
        breakoutByStrongContext,
      byChannelEdge: breakoutByChannelEdge,
      byContinuation: breakoutByContinuation,
      byTrap: breakoutByTrap,
      byTransition: breakoutByTransition,
      byStrongContext: breakoutByStrongContext,
      edgeType: channelEdgeTypeForTop || null,
      edgeDirection: channelEdgeDirectionForTop || "WAIT",
      edgeConfidence: channelEdgeConfidenceForTop,
      edgeBreakAgeBars: channelMap?.edgeSignal?.breakAgeBars ?? null,
      edgeFresh: breakoutEdgeFresh,
      edgeMaxAgeBars: breakoutEdgeMaxAgeBars,
      edgeOutsideAtr: breakoutEdgeOutsideAtr,
      edgeMinOutsideAtr: breakoutEdgeMinOutsideAtr,
      continuationDirection: breakoutContinuation?.direction || "WAIT",
      continuationConfidence: breakoutContinuationConfidence,
      continuationDistanceAtr: Number(breakoutContinuation?.distanceAtr) || 0,
      continuationStrong: breakoutContinuationStrong,
      trapDirection: breakoutTrap?.direction || "WAIT",
      trapDistanceAtr: Number(breakoutTrap?.distanceAtr) || 0,
      transitionMode: earlyTransitionEntry.mode,
      structureLabel: structureMap?.label || "",
      thresholds: {
        edgeConfidence: breakoutEdgeMinConfidence,
        edgeMaxAgeBars: breakoutEdgeMaxAgeBars,
        edgeMinOutsideAtr: breakoutEdgeMinOutsideAtr,
        continuationConfidence: breakoutContinuationMinConfidence,
        continuationStrongDistanceAtr: breakoutContinuationStrongDistanceAtr,
        continuationStrongVolume: breakoutContinuationStrongVolume,
        trapDistanceAtr: breakoutTrapMinDistanceAtr,
        trapVolume: breakoutTrapMinVolume,
      },
    };
    // 2026-11-12: excessao cirurgica de "BREAKOUT_UNCONFIRMED" — so com volume
    // alto (volumeRatio >= AI_TRADER_BREAKOUT_UNCONFIRMED_VOL, default 1.6).
    // Backtest 22/09-12/11: 19 sinais vol>=1.6 -> 74% acerto, +13.9R; o
    // rompimento se confirma no volume antes do kanji fechar. Rollback: 0.
    const breakoutUnconfirmedMinVolume = envNumber("AI_TRADER_BREAKOUT_UNCONFIRMED_VOL", 1.6);
    const breakoutUnconfirmedViaHighVolume =
      topSide !== "WAIT" &&
      requireBreakoutConfirmation &&
      !breakoutConfirmation.confirmed &&
      breakoutUnconfirmedMinVolume > 0 &&
      volumeRatioForCentral >= breakoutUnconfirmedMinVolume;
    const breakoutUnconfirmed =
      topSide !== "WAIT" &&
      requireBreakoutConfirmation &&
      !breakoutConfirmation.confirmed &&
      !breakoutUnconfirmedViaHighVolume;
    // 2026-11-13: portao cirurgico espelhando o pedido do usuario - trap FRACO
    // sozinho nao abre entrada nova. Confirmacao por "trap" isolada (sem canal,
    // sem continuacao, sem transicao, sem contexto forte) NAO e rompimento
    // confirmado; foi exatamente assim que o XAU comprou no topo das 05:20.
    // Rollback com AI_TRADER_TRAP_ONLY_GATE=0.
    const trapOnlyGate = envNumber("AI_TRADER_TRAP_ONLY_GATE", 0);
    const trapOnlyConfirmationBlock =
      !positionOpen &&
      trapOnlyGate !== 0 &&
      requireBreakoutConfirmation &&
      breakoutConfirmation.byTrap &&
      !breakoutConfirmation.byContinuation &&
      !breakoutConfirmation.byChannelEdge &&
      !breakoutConfirmation.byTransition &&
      !breakoutConfirmation.byStrongContext;

    // Diagnostic predicates are also the execution predicates: no second rule set.
    const entryChecks = [
      ["SETUP_FILTER", setupFilterBlocked, setupFilterLabel],
      ["WAIT_EXPANSION", expansionPending, `Aguardar expansao (rejeicao exige score ${rejectionScoreFloor}): ${entryExpansion.detail}`],
      ["BREAKOUT_UNCONFIRMED", breakoutUnconfirmed, "Sem rompimento confirmado (borda/continuacao/transicao)"],
      ["TRAP_ONLY_CONFIRMATION", trapOnlyConfirmationBlock, "Confirmacao fraca: apenas trap isolado - sem rompimento confirmado"],
      [breakoutEntryPrice.code || "BREAKOUT_PRICE_CHASE", breakoutEntryPrice.blocked, breakoutEntryPrice.reason || "Preco executavel do rompimento"],
      [sharedBreakoutBlock?.code || "MT5_BREAKOUT_AGAINST", !!sharedBreakoutBlock, sharedBreakoutBlock?.reason || "Rompimento contrario do MT5"],
      [effectiveSharedChaseBlock?.code || "MT5_SWING_CHASE", !!effectiveSharedChaseBlock, "Distancia swing do MT5"],
      ["CHANNEL_CHASE", lateChannelChaseForTop, "Extremo do canal"],
      ["MACRO_CHASE", lateMacroChaseForTop, "Tendencia macro esticada sem continuacao"],
      ["MAX_PATH_NET_ATR", universalPathBlock, `Extensao ${swingContinuationPath.netAtr.toFixed(2)}ATR > teto ${universalPathMaxNetAtr.toFixed(2)}ATR`],
      ["SELL_OVERSOLD", sellRsiBlock, `Vender sobrevendido: rsi ${rsiForCentral.toFixed(1)} < ${minSellRsi.toFixed(0)}`],
      ["ST_RSI2_FILTER", stRsi2Block, `ST(10,3)=${stSnapshot.direction > 0 ? "up" : stSnapshot.direction < 0 ? "down" : "plano"} rsi2=${rsi2Short.toFixed(1)} — tendência e momentum não concordam`],
      ["OPPOSITE_IMPULSE", preserveOfficialAssetImpulseWait(supervisorSymbol, positionOpen, decision, topSide) || unresolvedOppositeImpulseForTop, "Impulso contrario sem confirmacao"],
      ["ENTRY_QUALITY", noQualityContradiction && !cleanStrongMarketOverrideTop, "Qualidade de entrada insuficiente"],
      ["MEMORY_CONFIRMATION", memoryHardBlockEnabled && materialBadMemoryTop && !(marketValidatedOverrideTop || cleanStrongMarketOverrideTop), "Memoria exige confirmacao"],
      ["CHANNEL_AGAINST", channelEntryConflict.blocked, channelEntryConflict.label],
      ["NO_CONFIRMATION", noAiNoMemoryForTop && !centralMemorySupportsTop && !cleanDirectionalEvidenceTop && !centralTrendConfirmationTop, "Sem confirmacao de IA ou estrutura"],
      ["WEAK_SUPPORT", !reliableDirectionalSupportTop, "Suporte direcional fraco"],
      ["LIVE_CONTEXT_AGAINST", liveFlowAgainstTop || liveCoreAgainstTop, "Fluxo ou tendencia contra"],
      ["REENTRY_GUARD", guardForcedWait && !guardOverrideAllowed, "Protecao de reentrada"],
      ["LOW_SCORE", topScore < minimumScore, `Score ${topScore.toFixed(1)} < ${minimumScore}`],
      ["LOW_MARGIN", margin < minimumMargin && !freshTransitionBreakForTop, `Margem de pontos ${margin.toFixed(1)} < ${minimumMargin}`],
      ["INTERNAL_CONFLICT", guardedSide !== "WAIT" && guardedSide !== topSide && margin < 16 && !strongContext, "Conflito entre sinais"],
    ];
    const blocked = new Set(entryChecks.filter(([, fails]) => fails).map(([code]) => code));
    const entryDiagnostics = {
      build: "20260926_ENTRY_DIAGNOSTICS", scope: "CENTRAL_SIGNAL_ONLY", side: topSide,
      exceptions: {
        breakoutUnconfirmedViaHighVolume,
        highVolumeThreshold: breakoutUnconfirmedMinVolume,
        stRsi2Filter: stRsi2Filter !== 0,
        superTrendDirection: stSnapshot.direction,
        rsi2Short,
      },
      checks: entryChecks.map(([code, fails, label]) => ({code, blocked: !!fails, label})),
      setupFilter: {
        allowlist: setupAllowlistForSymbol ? [...setupAllowlistForSymbol] : null,
        initial: initialSetupLabelForTop || null,
        blocked: setupFilterBlocked,
      },
      score: topScore, minimumScore, margin, minimumMargin,
      earlyTransitionBreak: {
        qualified: freshTransitionBreakForTop,
        mode: earlyTransitionEntry.mode,
        channelQualified: earlyTransitionEntry.channelTransitionQualified,
        structuralQualified: earlyTransitionEntry.structuralTransitionQualified,
        independentBreakoutQualified: earlyTransitionEntry.independentBreakoutQualified,
        breakAgeBars: earlyTransitionEntry.breakAgeBars,
        edgeConfidence: earlyTransitionEntry.edgeConfidence,
        trendConfidence: earlyTransitionEntry.trendConfidence,
        volumeRatio: earlyTransitionEntry.volumeRatio,
        aiImpulse: earlyTransitionEntry.aiImpulse,
        volumeImpulse: earlyTransitionEntry.volumeImpulse,
        reversesPriorChannel: earlyTransitionEntry.reversesPriorChannel,
        channelUnavailable: earlyTransitionEntry.channelUnavailable,
        structureBreakConfirmed: earlyTransitionEntry.structureBreakConfirmed,
        breakoutDirection: earlyTransitionEntry.breakoutDirection,
        breakoutConfidence: earlyTransitionEntry.breakoutConfidence,
        breakoutDistanceAtr: earlyTransitionEntry.breakoutDistanceAtr,
        oppositeAiSupportCount: earlyTransitionEntry.oppositeAiSupportCount,
      },
      swingContinuationAuthority,
      channelEntryConflict,
      breakoutConfirmation,
      breakoutEntryPrice,
      // 2026-10-15: tendencia andando liberando a ponta do canal
      trendExtremeRelease,
      trendExtremeReleaseFloor,
      trendExtremeBlocked,
      trendExtremeBlockWhy:
        !trendExtremeBlocked ? ""
          : !extremeGuardOn ? "guarda desligada"
          : !atAbsoluteEdge ? "nao esta na beira"
          : rsiExhaustedForTop ? `RSI ${rsiForCentral.toFixed(1)} esgotado`
          : breakStaleForTop ? `rompimento com ${breakAgeForTop} velas`
          : "sem motivo",
      trendContextRegimeForTop,
      channelExtremePos: channelMap?.position ?? null,
      // 2026-10-17: regua de preco esticado (desconto, nao bloqueio)
      stretchPenalty,
      stretchExtensao: topSide === "WAIT" ? null : Number(extensaoForTop.toFixed(3)),
      stretchMacroPos: Number(macroRangePosForTop.toFixed(3)),
      stretchBeiraAbsoluta: naBeiraAbsolutaDoMacro,
      executionChecks: "NOT_EVALUATED_MARGIN_SPREAD_STOPS_BROKER",
    };
    const entryBlockSummary = entryChecks.filter(([, fails]) => fails).map(([, , label]) => label).join(" | ");
    Object.assign(centralFields, { entryDiagnostics, entryBlockSummary, breakoutEntryPrice, entryExpansion, breakoutConfirmation });
    if (setupFilterBlocked) return {
      ...guarded, ...centralFields, action: "WAIT",
      entryBlockCode: "SETUP_FILTER", entryBlockedSide: topSide,
      confidence: Math.min(clamp(topScore, 0, 88), 52),
      reason:
        `CENTRAL WAIT leitura nao permitida: ${initialSetupLabelForTop || "SEM_LEITURA"} ` +
        `(permitido: ${[...setupAllowlistForSymbol].join(", ")} | score ${topScore.toFixed(1)}) | ` +
        `${centralReason}${accountRiskSuffix}`,
    };
    if (breakoutUnconfirmed) return {
      ...guarded, ...centralFields, action: "WAIT",
      entryBlockCode: "BREAKOUT_UNCONFIRMED", entryBlockedSide: topSide,
      confidence: Math.min(clamp(topScore, 0, 88), 52),
      reason:
        `CENTRAL WAIT ${topSide}: sem rompimento confirmado ` +
        `(borda=${breakoutConfirmation.edgeType || "NENHUMA"} ` +
        `${breakoutConfirmation.edgeConfidence.toFixed(0)}%, ` +
        `continuacao=${breakoutConfirmation.continuationDirection} ` +
        `${breakoutConfirmation.continuationConfidence.toFixed(0)}%, ` +
        `estrutura=${breakoutConfirmation.structureLabel || "NENHUMA"}, ` +
        `transicao=${breakoutConfirmation.transitionMode}) | ` +
        `${centralReason}${accountRiskSuffix}`,
    };
    if (expansionPending) return {
      ...guarded, ...centralFields, action: "WAIT",
      entryBlockCode: "WAIT_EXPANSION", entryBlockedSide: topSide,
      confidence: Math.min(clamp(topScore, 0, 88), 52),
      reason: `CENTRAL WAIT aguardar rompimento ${topSide}: ${entryExpansion.detail} | ${centralReason}${accountRiskSuffix}`,
    };
    if (breakoutEntryPrice.blocked) return {
      ...guarded, ...centralFields, action: "WAIT",
      entryBlockCode: breakoutEntryPrice.code, entryBlockedSide: topSide,
      confidence: Math.min(clamp(topScore, 0, 88), 52),
      reason: `CENTRAL WAIT ${breakoutEntryPrice.reason} | ${centralReason}${accountRiskSuffix}`,
    };
    // Preserve the original early-return result, even when memory would change scores later.
    if (effectiveSharedChaseBlock) return {
      ...guarded,
      ...centralFields,
      action: "WAIT",
      entryBlockCode: effectiveSharedChaseBlock.code,
      entryBlockedSide: topSide,
      confidence: Math.min(clamp(topScore, 0, 88), 52),
      reason:
        `CENTRAL WAIT filtro compartilhado: ${effectiveSharedChaseBlock.reason} | ` +
        `${centralReason}${accountRiskSuffix}`,
      entryDiagnostics,
      entryBlockSummary,
    };
    if (sharedBreakoutBlock) return {
      ...guarded, ...centralFields, action: "WAIT",
      entryBlockCode: sharedBreakoutBlock.code, entryBlockedSide: topSide,
      confidence: Math.min(clamp(topScore, 0, 88), 52),
      reason: `CENTRAL WAIT filtro compartilhado: ${sharedBreakoutBlock.reason} | ${centralReason}${accountRiskSuffix}`,
    };

    if (blocked.has("CHANNEL_CHASE")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        confidence: Math.min(clamp(topScore, 0, 88), 52),
        reason:
          `CENTRAL WAIT evitar chase no canal: ${topSide} marcou score alto, mas ` +
          `${channelMap?.label || "canal"} esta em zona extrema ` +
          `pos=${channelMapPositionForTop.toFixed(2)}, borda=${channelEdgeDirectionForTop} ` +
          `${channelEdgeConfidenceForTop.toFixed(0)}%, vol=${volumeRatioForCentral.toFixed(2)}x, ` +
          `rsi=${rsiForCentral.toFixed(1)}. Precisa rompimento forte com volume/estrutura, ou aguardar pullback | ` +
          `${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("MACRO_CHASE")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        entryBlockCode: "MACRO_CHASE",
        entryBlockedSide: topSide,
        confidence: Math.min(clamp(topScore, 0, 88), 52),
        reason:
          `CENTRAL WAIT evitar entrada tardia: ${topSide} chegou ao extremo macro ` +
          `pos=${macroExtremeEntry.rangePosition.toFixed(2)} sem continuacao confirmada. ` +
          `Rompimento=${macroExtremeEntry.breakoutContinuation ? "SIM" : "NAO"}, ` +
          `canalComEspaco=${macroExtremeEntry.coreChannelContinuation ? "SIM" : "NAO"}, ` +
          `IAsFortes=${macroExtremeEntry.aiContinuation ? "SIM" : "NAO"}. ` +
          `Aguardar rompimento novo ou pullback | ${centralReason}${accountRiskSuffix}`,
      };
    }

    // 2026-11-11: portao universal de extensao. 83 trades com pathNet>3.0
    // acumularam -$45,67; o teto de swing protegia so a rota de bypass.
    if (blocked.has("MAX_PATH_NET_ATR")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        entryBlockCode: "MAX_PATH_NET_ATR",
        entryBlockedSide: topSide,
        confidence: Math.min(clamp(topScore, 0, 88), 52),
        reason:
          `CENTRAL WAIT ${topSide}: movimento esticado ${swingContinuationPath.netAtr.toFixed(2)}ATR ` +
          `(teto ${universalPathMaxNetAtr.toFixed(2)}ATR) - nao ha continuacao rentavel em ` +
          `entrada tao estendida | ${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("TRAP_ONLY_CONFIRMATION")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        entryBlockCode: "TRAP_ONLY_CONFIRMATION",
        entryBlockedSide: topSide,
        confidence: Math.min(clamp(topScore, 0, 88), 52),
        reason:
          `CENTRAL WAIT ${topSide}: rompimento nao confirmado - ` +
          `confirmacao veio apenas de trap fraco (sem canal/continuacao/transicao/contexto forte) - ` +
          `aguarda confirmacao real | ${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("ST_RSI2_FILTER")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        entryBlockCode: "ST_RSI2_FILTER",
        entryBlockedSide: topSide,
        confidence: Math.min(clamp(topScore, 0, 88), 52),
        reason:
          `CENTRAL WAIT ${topSide}: tendencia e momentum nao concordam ` +
          `(ST=${stSnapshot.direction > 0 ? "subida" : stSnapshot.direction < 0 ? "queda" : "indefinido"} rsi2=${rsi2Short.toFixed(1)}) - ` +
          `entra so com confirmacao | ${centralReason}${accountRiskSuffix}`,
      };
    }

    // 2026-11-12: backtest: vender com rsi < 30 perde de forma sistematica
    // (n=65, 42% win, -$43,50). O bot compra momentum com rsi>75 (funciona),
    // mas vende sobrevendido (quebra). Bloquear o lado que sangra.
    if (blocked.has("SELL_OVERSOLD")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        entryBlockCode: "SELL_OVERSOLD",
        entryBlockedSide: topSide,
        confidence: Math.min(clamp(topScore, 0, 88), 52),
        reason:
          `CENTRAL WAIT ${topSide}: sobrevendido (rsi ${rsiForCentral.toFixed(1)} < ${minSellRsi.toFixed(0)}) - ` +
          `vender agora e chase de fundo; aguardar pullback ou confirmacao real | ` +
          `${centralReason}${accountRiskSuffix}`,
      };
    }

    // The central score must not erase an unresolved, same-side entry veto.
    if (blocked.has("OPPOSITE_IMPULSE")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        entryBlockCode: "OPPOSITE_IMPULSE",
        entryBlockedSide: topSide,
        confidence: Math.min(clamp(topScore, 0, 88), 48),
        reason: `CENTRAL WAIT ${topSide}: impulso contrario ${structureMap?.label || oppositeTopSide}; ` +
          `aguardando retomada local. Core=${coreSideForTop} ${coreStrengthForTop.toFixed(0)}, ` +
          `fluxo mantido=${request.market_flow_held === true ? "SIM" : "NAO"} | ${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("ENTRY_QUALITY")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        confidence: Math.min(clamp(topScore, 0, 88), 48),
        reason:
          `CENTRAL WAIT qualidade de entrada fraca: ${topSide} tinha score, mas ` +
          `qualidade=${requestEntryQualityLabel || "SEM_SCORE"} ${requestEntryQualityScore.toFixed(0)}, ` +
          `setup=${requestEntryQualitySetup || "NENHUM"}, vol=${volumeRatioForCentral.toFixed(2)}x ` +
          `(min=${entryQualityMinVolume.toFixed(2)}x), estruturaContra=${oppositeStructureImpulseAgainstTop ? "SIM" : "NAO"}, ` +
          `IAs=${centralAiSupportCount}/3. Demo e real exigem o mesmo setup/volume/estrutura limpos antes de operar | ` +
          `${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("MEMORY_CONFIRMATION")) {
      const stats = directionStats(topSide);
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        confidence: Math.min(clamp(topScore, 0, 88), 48),
        reason:
          `CENTRAL WAIT memoria ruim exige confirmacao: ${topSide} ` +
          `avg=${memoryAvgProfit.toFixed(2)} visitas=${memoryVisits} ` +
          `q=${stats.q.toFixed(2)} wr=${(stats.winRate * 100).toFixed(1)}% trades=${stats.trades}. ` +
          `Precisa 2 IAs ou rompimento/estrutura forte antes de ignorar memoria | ` +
          `${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("CHANNEL_AGAINST")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        entryBlockCode: "CHANNEL_AGAINST",
        entryBlockedSide: topSide,
        confidence: Math.min(clamp(topScore, 0, 88), 48),
        reason:
          `CENTRAL WAIT ${channelEntryConflict.label}: score queria ${topSide}, mas canal marcou ` +
          `${channelEdgeTypeForTop || "BORDA"} ${channelEdgeDirectionForTop} ` +
          `${channelEdgeConfidenceForTop.toFixed(0)}%. ` +
          (channelEntryConflict.rejectionAgainst
            ? `Reacao em 12 velas=${channelEntryConflict.path.netAtr.toFixed(2)}ATR, trecho recente=${channelEntryConflict.shortProgressAtr.toFixed(2)}ATR. `
            : "") +
          `Precisa rompimento forte/confirmacao real antes de entrar contra a borda | ` +
          `${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("NO_CONFIRMATION")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        confidence: Math.min(clamp(topScore, 0, 88), 48),
        reason:
          `CENTRAL WAIT sem confirmacao real: ${topSide} tem score, mas sem IA ou estrutura limpa. ` +
          `${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("WEAK_SUPPORT")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        confidence: Math.min(clamp(topScore, 0, 88), 50),
        reason:
          `CENTRAL WAIT confirmacao fraca: ${topSide} marcou score, mas sem IA >=55, ` +
          `core/fluxo local ou rompimento limpo a favor. ` +
          `core=${coreSideForTop} ${coreStrengthForTop.toFixed(0)}%, ` +
          `fluxo=${marketFlowSideForTop} ${marketFlowStrengthForTop.toFixed(0)}% | ` +
          `${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("LIVE_CONTEXT_AGAINST")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        confidence: Math.min(clamp(topScore, 0, 88), 48),
        reason:
          `CENTRAL WAIT contexto contra: score queria ${topSide}, ` +
          `fluxo=${marketFlowSideForTop} ${marketFlowStrengthForTop.toFixed(0)}%, ` +
          `core=${coreSideForTop} ${coreStrengthForTop.toFixed(0)}%. ` +
          `Precisa rompimento/estrutura confirmada antes de entrar contra o fluxo atual | ` +
          `${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("REENTRY_GUARD")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        confidence: Math.min(clamp(Math.max(guarded.confidence || 0, topScore), 0, 100), 55),
        reason:
          `CENTRAL WAIT reentrada protegida: ${centralReason} | ` +
          `${guarded.reason || ""}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("LOW_SCORE") || blocked.has("LOW_MARGIN")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        confidence: clamp(topScore, 0, 70),
        reason:
          `CENTRAL WAIT: evidencia insuficiente para entrada ` +
          `(min=${minimumScore}/${minimumMargin}, atual=${topScore.toFixed(1)}/${margin.toFixed(1)}) | ` +
          `${centralReason}${accountRiskSuffix}`,
      };
    }

    if (blocked.has("INTERNAL_CONFLICT")) {
      return {
        ...guarded,
        ...centralFields,
        action: "WAIT",
        confidence: clamp(topScore, 0, 75),
        reason:
          `CENTRAL WAIT conflito interno: sinal inicial=${guardedSide}, score central=${topSide} ` +
          `margem=${margin.toFixed(1)} | ${centralReason}${accountRiskSuffix}`,
      };
    }

    const initialReasonSuffix =
      guarded.reason && guardedSide !== "WAIT"
        ? ` | leitura inicial: ${guarded.reason}`
        : "";

    return {
      ...guarded,
      ...centralFields,
      action: topSide,
      entryTransitionAuthorized: freshTransitionBreakForTop,
      entryTransitionMode: freshTransitionBreakForTop ? earlyTransitionEntry.mode : "NONE",
      entrySwingContinuationAuthorized: confirmedSwingContinuationForTop,
      entrySwingContinuationMode: confirmedSwingContinuationForTop ? swingContinuationAuthority.mode : "NONE",
      confidence: clamp(topScore, 45, 88),
      reason:
        `CENTRAL ${topSide}${freshTransitionBreakForTop ? ` TRANSICAO_ROMPIMENTO_${earlyTransitionEntry.mode}` : ""}: ${centralReason}` +
        accountRiskSuffix +
        initialReasonSuffix,
    };
  };
  const supervisorDecision = (decision) => ({
    phoenixRawAction: rawPhoenixAction,
    phoenixAction,
    technicalAction,
    technicalStrength,
    technicalStrong,
    chronosAction: chronos.action || "WAIT",
    chronosConfidence: chronos.confidence || 0,
    chronosLatencyMs: chronos.latency_ms || 0,
    timesfmAction: timesfm.action || "WAIT",
    timesfmConfidence: timesfm.confidence || 0,
    timesfmLatencyMs: timesfm.latency_ms || 0,
    criticAction: critic.action || "WAIT",
    criticConfidence: critic.confidence || 0,
    trendContextDirection: trendContext?.direction || "WAIT",
    trendContextRegime: trendContext?.regime || "INDEFINIDO",
    trendContextConfidence: trendContext?.confidenceBase || 0,
    trendContextBuyScore: trendContext?.buyScore || 0,
    trendContextSellScore: trendContext?.sellScore || 0,
    trendContextMargin: trendContext?.margin || 0,
    trendContextReason: trendContext?.reason || "",
    trendFlowAction: trendDrift?.direction || "WAIT",
    trendFlowConfidence: trendDrift?.confidenceBase || 0,
    trendFlowReason: trendDrift?.reason || "",
    macroTrendAction: macroTrend?.direction || "WAIT",
    macroTrendConfidence: macroTrend?.confidenceBase || 0,
    macroTrendReason: macroTrend?.reason || "",
    coreTrendLabel: request.core_trend_label || "UNKNOWN",
    coreTrendDirection: request.core_direction || "WAIT",
    coreTrendStrength: Number(request.core_strength) || 0,
    coreTrendStructure: request.core_structure || "",
    marketFlowDirection: request.market_flow_direction || "WAIT",
    marketFlowStrength: Number(request.market_flow_strength) || 0,
    marketFlowLabel: request.market_flow_label || "",
    marketFlowReason: request.market_flow_reason || "",
    structureMapLabel: structureMap?.label || "",
    structureMapDirection: structureMap?.direction || "WAIT",
    structureMapReason: structureMap?.reason || "",
    channelMapLabel: channelMap?.label || "",
    channelMapDirection: channelMapEffectiveDirection(channelMap),
    channelMapConfidence: channelMap?.confidenceBase || 0,
    channelMapPosition: channelMap?.position ?? 0,
    channelMapReason: channelMap?.reason || "",
    channelEdgeDirection: channelMap?.edgeSignal?.direction || "WAIT",
    channelEdgeType: channelMap?.edgeSignal?.type || "",
    channelEdgeEdge: channelMap?.edgeSignal?.edge || "",
    channelEdgeConfidence: channelMap?.edgeSignal?.confidenceBase || 0,
    channelEdgeReason: channelMap?.edgeSignal?.reason || "",
    // 2026-10-15: portao de expansao (rompimento ou explosao)
    expansionBuyLevel: trendContext?.expansion?.BUY?.level || "DESCONHECIDO",
    expansionSellLevel: trendContext?.expansion?.SELL?.level || "DESCONHECIDO",
    expansionBuyDetail: trendContext?.expansion?.BUY?.detail || "",
    expansionSellDetail: trendContext?.expansion?.SELL?.detail || "",
    expansionBuyDistanceAtr: trendContext?.expansion?.BUY?.distanceAtr || 0,
    expansionSellDistanceAtr: trendContext?.expansion?.SELL?.distanceAtr || 0,
    expansionGateOn: envNumber("AI_TRADER_EXPANSION_GATE", 1) !== 0,
    earlyTrendAction: earlyTrendContinuation?.direction || "WAIT",
    earlyTrendConfidence: earlyTrendContinuation?.confidenceBase || 0,
    earlyTrendReason: earlyTrendContinuation?.reason || "",
    phoenixMemorySupport: phoenixHasMemorySupport,
    memoryTrusted,
    memoryNote: phoenixMemoryNote,
    strategyOnlyMode,
    borrowedMemorySource: useBorrowedCryptoMemory ? borrowedSymbolMemory.source : "",
    borrowedMemoryStates: useBorrowedCryptoMemory ? borrowedSymbolMemory.coverageStates : 0,
    borrowedMemorySourceTrades: useBorrowedCryptoMemory ? borrowedSymbolMemory.sourceTrades : 0,
    borrowedMemoryCurrentStateVisits: useBorrowedCryptoMemory ? borrowedSymbolMemory.visits : 0,
    borrowedMemoryCurrentStateAvg: useBorrowedCryptoMemory ? borrowedSymbolMemory.avgProfit : 0,
    entryTransitionAuthorized: decision.entryTransitionAuthorized === true,
    entryTransitionMode: decision.entryTransitionMode || "NONE",
    positionOpen,
    positionDirection,
    positionProfit,
    positionPoints,
    positionAgeMinutes,
    positionLot,
    positionEntry,
    positionStop,
    positionTarget,
    learning,
    ...applyUnifiedDecisionEngine(decision),
    forecastContextBuild,
    chronosEntryAction: chronosEntry.action,
    chronosEntryRole: chronosEntry.role,
    timesfmEntryAction: timesfmEntry.action,
    timesfmEntryRole: timesfmEntry.role,
    chronosAction: chronos.action || "WAIT",
    chronosConfidence: chronos.confidence || 0,
    chronosLatencyMs: chronos.latency_ms || 0,
    timesfmAction: timesfm.action || "WAIT",
    timesfmConfidence: timesfm.confidence || 0,
    timesfmLatencyMs: timesfm.latency_ms || 0,
    criticAction: critic.action || "WAIT",
    criticConfidence: critic.confidence || 0,
  });
  const buildCoreDecision = () => {
    const book = {
      BUY: { score: 0, reasons: [] },
      SELL: { score: 0, reasons: [] },
    };
    const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const add = (direction, points, label) => {
      if (!book[direction] || !Number.isFinite(points) || points <= 0) return;
      book[direction].score += points;
      if (label) book[direction].reasons.push(`${clean(label)} +${points.toFixed(1)}`);
    };
    const subtract = (direction, points, label) => {
      if (!book[direction] || !Number.isFinite(points) || points <= 0) return;
      book[direction].score -= points;
      if (label) book[direction].reasons.push(`${clean(label)} -${points.toFixed(1)}`);
    };
    const volumeRatio = requestVolumeRatio(request);
    const rsi = Number(request.rsi) || 50;
    const marketFlowDirection = String(request.market_flow_direction || "WAIT").toUpperCase();
    const marketFlowStrength = clamp(Number(request.market_flow_strength) || 0, 0, 100);

    if (breakoutTrap) {
      add(
        breakoutTrap.direction,
        22 + clamp(breakoutTrap.distanceAtr * 10, 0, 20),
        breakoutTrap.reason
      );
      if (volumeRatio >= 1.25) {
        add(
          breakoutTrap.direction,
          clamp((volumeRatio - 1) * 10, 3, 12),
          `volume rompimento ${volumeRatio.toFixed(2)}x`
        );
      }
    }

    if (breakoutContinuation) {
      add(
        breakoutContinuation.direction,
        clamp(breakoutContinuation.confidenceBase * 0.55, 24, 38),
        breakoutContinuation.reason
      );
    }

    if (earlyTrendContinuation) {
      add(
        earlyTrendContinuation.direction,
        clamp(earlyTrendContinuation.confidenceBase * 0.44, 22, 34),
        earlyTrendContinuation.reason
      );
    }

    if (macroTrend) {
      add(
        macroTrend.direction,
        clamp(macroTrend.confidenceBase * 0.50, 28, 44),
        macroTrend.reason
      );
    }

    if (structureMap && (structureMap.direction === "BUY" || structureMap.direction === "SELL")) {
      add(
        structureMap.direction,
        clamp(structureMap.confidenceBase * 0.32, 14, structureMap.reversalCandidate ? 30 : 24),
        structureMap.reason
      );
      if (structureMap.pullbackAgainstTrend && structureMap.broadDirection !== "WAIT") {
        subtract(
          oppositeOf(structureMap.broadDirection),
          clamp(structureMap.confidenceBase * 0.18, 8, 16),
          `rompimento curto tratado como pullback contra ${structureMap.broadDirection}`
        );
      }
      if (
        structureMap.impulseDirection === structureMap.direction &&
        structureMap.impulseDistanceAtr >= 1.15 &&
        rawPhoenixAction === structureMap.direction &&
        technicalAction === structureMap.direction
      ) {
        add(
          structureMap.direction,
          clamp(4 + structureMap.impulseDistanceAtr * 3, 6, 13),
          `impulso estrutural ${structureMap.direction} ${structureMap.impulseDistanceAtr.toFixed(2)}ATR`
        );
      }
    }

    const coreChannelDirection = channelMapIntactDirection(channelMap);
    if (channelMap && (coreChannelDirection === "BUY" || coreChannelDirection === "SELL" || channelMap.edgeSignal)) {
      const sameBreakout =
        breakoutContinuation?.direction === coreChannelDirection ||
        breakoutTrap?.direction === coreChannelDirection ||
        alignedChannelEdgeBreakout(channelMap, coreChannelDirection, request);
      if (coreChannelDirection !== "WAIT") {
        const baseWeight = channelMap.extremeRisk && !sameBreakout ? 0.24 : 0.38;
        add(
          coreChannelDirection,
          clamp(
            channelMap.confidenceBase * baseWeight,
            channelMap.extremeRisk && !sameBreakout ? 10 : 18,
            channelMap.pullbackZone ? 34 : 30
          ),
          channelMap.reason
        );
        if (channelMap.pullbackZone) {
          add(
            coreChannelDirection,
            5,
            `entrada em pullback do canal ${coreChannelDirection}`
          );
        }
      }
      if (channelMap.edgeSignal) {
        const edge = channelMap.edgeSignal;
        const edgeDirection = String(edge.direction || "WAIT").toUpperCase();
        const edgeConfidence = clamp(
          Number(edge.confidenceBase ?? edge.confidence ?? edge.confidence_base) || 0,
          0,
          100
        );
        const edgeOpposite = oppositeOf(edgeDirection);
        const technicalForEdge = technicalAction === edgeDirection;
        const phoenixForEdge = rawPhoenixAction === edgeDirection;
        const flowForEdge =
          marketFlowDirection === edgeDirection &&
          marketFlowStrength >= 65;
        const coreForEdge =
          String(request.core_direction || "WAIT").toUpperCase() === edgeDirection &&
          clamp(Number(request.core_strength) || 0, 0, 100) >= 65;
        const confirmedEdge =
          alignedChannelEdgeBreakout(channelMap, edgeDirection, request) ||
          edgeConfidence >= 80 ||
          (
            edgeConfidence >= 70 &&
            (technicalForEdge || phoenixForEdge || flowForEdge || coreForEdge)
          );
        const hardOppositeEdge =
          technicalAction === edgeOpposite &&
          Math.abs(technicalStrength) >= 1 &&
          rawPhoenixAction === edgeOpposite &&
          !flowForEdge &&
          !coreForEdge &&
          edgeConfidence < 68;

        if (confirmedEdge && !hardOppositeEdge) {
          add(
            edgeDirection,
            clamp(edgeConfidence * 0.52, 24, 42),
            edge.reason
          );
          subtract(
            edgeOpposite,
            String(edge.type || "").includes("REJEICAO") ? 18 : 24,
            `borda do canal confirmou ${edgeDirection}: ${edge.type}`
          );
        } else if (edgeConfidence >= 58) {
          add(
            edgeDirection,
            clamp(edgeConfidence * 0.12, 5, 9),
            `borda do canal sem confirmacao forte: ${edge.type}`
          );
        }
      }
      if (coreChannelDirection !== "WAIT" && channelMap.extremeRisk && !sameBreakout) {
        subtract(
          coreChannelDirection,
          26,
          `canal ${coreChannelDirection} no extremo sem rompimento forte`
        );
        if (coreChannelDirection === "BUY") {
          subtract("BUY", 10, "topo do canal exige confirmacao de rompimento");
        } else if (coreChannelDirection === "SELL") {
          subtract("SELL", 10, "fundo do canal exige confirmacao de rompimento");
        }
      }
    }

    if (trendDrift) {
      add(
        trendDrift.direction,
        clamp(trendDrift.confidenceBase * 0.46, 24, 38),
        trendDrift.reason
      );
    }

    if (trendContext?.direction === "BUY" || trendContext?.direction === "SELL") {
      add(
        trendContext.direction,
        clamp((Number(trendContext.confidenceBase) || 0) * 0.26, 10, 22),
        trendContext.reason
      );
      if ((Number(trendContext.confidenceBase) || 0) >= 64 && !trendContext.channelExtreme) {
        subtract(
          oppositeOf(trendContext.direction),
          clamp(((Number(trendContext.confidenceBase) || 0) - 58) * 0.18, 3, 8),
          `contexto de tendencia contra ${oppositeOf(trendContext.direction)}`
        );
      }
    }

    if ((marketFlowDirection === "BUY" || marketFlowDirection === "SELL") && marketFlowStrength >= 50) {
      add(
        marketFlowDirection,
        clamp(marketFlowStrength * 0.16, 7, 16),
        `fluxo persistente ${marketFlowDirection} ${marketFlowStrength.toFixed(0)}%`
      );
      if (marketFlowStrength >= 68) {
        const oppositeFlow = oppositeOf(marketFlowDirection);
        subtract(
          oppositeFlow,
          clamp((marketFlowStrength - 58) * 0.45, 6, 18),
          `fluxo forte ${marketFlowDirection} ${marketFlowStrength.toFixed(0)}% contra ${oppositeFlow}`
        );
      }
    }

    if (technicalAction === "BUY" || technicalAction === "SELL") {
      add(
        technicalAction,
        technicalStrong ? 22 : 12,
        `tecnico ${technicalAction} forca=${technicalStrength}`
      );
    }

    if (rawPhoenixAction === "BUY" || rawPhoenixAction === "SELL") {
      add(rawPhoenixAction, phoenixAction === rawPhoenixAction ? 18 : 9, `Phoenix ${rawPhoenixAction}`);
    }

    for (const forecast of allForecasts) {
      if (forecast.value !== "BUY" && forecast.value !== "SELL") continue;
      const baseWeight =
        forecast.name === "Chronos" ? 14 :
        forecast.name === "TimesFM" ? 10 :
        8;
      const reliability = strategyOnlyMode
        ? 1
        : clamp(0.80 + forecast.accuracy * 0.30, 0.75, 1.05);
      add(
        forecast.value,
        baseWeight * clamp(forecast.confidence, 0, 100) / 100 * reliability,
        `${forecast.name} ${forecast.value} ${forecast.confidence.toFixed(0)}%`
      );
    }

    if (decisionMemoryEnabled) {
      for (const direction of ["BUY", "SELL"]) {
        const stats = directionStats(direction);
        if (directionHasMemorySupport(direction)) {
          add(
            direction,
            14,
            `memoria apoia ${direction} q=${stats.q.toFixed(2)} wr=${(stats.winRate * 100).toFixed(1)}%`
          );
        } else if (directionHasHardBadMemory(direction)) {
          subtract(
            direction,
            18,
            `memoria ruim forte ${direction} q=${stats.q.toFixed(2)} wr=${(stats.winRate * 100).toFixed(1)}%`
          );
        } else if (directionHasBadMemory(direction)) {
          subtract(
            direction,
            10,
            `memoria ruim ${direction} q=${stats.q.toFixed(2)} wr=${(stats.winRate * 100).toFixed(1)}%`
          );
        }

        if (stats.trades >= 3 && stats.q > 0) {
          add(direction, clamp(stats.q * 4, 1, 8), `Q ${direction}=${stats.q.toFixed(2)}`);
        }
        if (stats.trades >= 5 && stats.winRate >= 0.52) {
          add(direction, clamp((stats.winRate - 0.50) * 28, 1, 8), `WR ${direction} ${(stats.winRate * 100).toFixed(1)}%`);
        }
      }
    }

    const channelContextDirection = channelMapEffectiveDirection(channelMap);
    const hasBuyContinuationContext =
      breakoutTrap?.direction === "BUY" ||
      breakoutContinuation?.direction === "BUY" ||
      earlyTrendContinuation?.direction === "BUY" ||
      channelContextDirection === "BUY" ||
      structureMap?.direction === "BUY" ||
      macroTrend?.direction === "BUY" ||
      trendDrift?.direction === "BUY";
    const hasSellContinuationContext =
      breakoutTrap?.direction === "SELL" ||
      breakoutContinuation?.direction === "SELL" ||
      earlyTrendContinuation?.direction === "SELL" ||
      channelContextDirection === "SELL" ||
      structureMap?.direction === "SELL" ||
      macroTrend?.direction === "SELL" ||
      trendDrift?.direction === "SELL";
    if (rsi >= 84 && !hasBuyContinuationContext) {
      subtract("BUY", 8, `RSI alto sem continuacao ${rsi.toFixed(1)}`);
    }
    if (rsi <= 16 && !hasSellContinuationContext) {
      subtract("SELL", 8, `RSI baixo sem continuacao ${rsi.toFixed(1)}`);
    }

    book.BUY.score = clamp(book.BUY.score, 0, 100);
    book.SELL.score = clamp(book.SELL.score, 0, 100);
    const ranked = Object.entries(book)
      .map(([direction, data]) => ({ direction, ...data }))
      .sort((a, b) => b.score - a.score);
    const top = ranked[0];
    const other = ranked[1];
    const margin = top.score - other.score;
    const clearStructure =
      breakoutTrap?.direction === top.direction &&
      (breakoutTrap.distanceAtr >= 0.35 || volumeRatio >= 1.25);
    const clearContinuation =
      breakoutContinuation?.direction === top.direction &&
      breakoutContinuation.confidenceBase >= 50;
    const clearEarlyContinuation =
      earlyTrendContinuation?.direction === top.direction &&
      earlyTrendContinuation.confidenceBase >= 58;
    const clearTrendContext =
      trendContext?.direction === top.direction &&
      trendContext.confidenceBase >= 58 &&
      !trendContext.counterTrend &&
      !trendContext.channelExtreme;
    const clearMacro =
      macroTrend?.direction === top.direction &&
      macroTrend.confidenceBase >= 62;
    const clearFlow =
      trendDrift?.direction === top.direction &&
      trendDrift.confidenceBase >= 58;
    const clearStructureMap =
      structureMap?.direction === top.direction &&
      structureMap.confidenceBase >= 55;
    const clearStructureImpulse =
      structureMap?.direction === top.direction &&
      structureMap.impulseDirection === top.direction &&
      structureMap.impulseDistanceAtr >= 1.15 &&
      rawPhoenixAction === top.direction &&
      technicalAction === top.direction;
    const clearChannel =
      channelMapIntactDirection(channelMap) === top.direction &&
      channelMap.confidenceBase >= 58;
    const clearChannelEdge =
      channelMap?.edgeSignal?.direction === top.direction &&
      channelMap.edgeSignal.confidenceBase >= 54;
    const clearMarketFlow =
      marketFlowDirection === top.direction &&
      marketFlowStrength >= 58;
    const clearTechnical =
      technicalAction === top.direction &&
      (technicalStrong || Math.abs(technicalStrength) >= 1);
    const forecastsForTop = allForecasts.filter(
      (forecast) =>
        forecast.value === top.direction &&
        forecast.confidence >= 55
    );
    const forecastSupportStrengthForTop = forecastsForTop.length
      ? forecastsForTop.reduce((sum, forecast) => sum + forecast.confidence, 0) /
        forecastsForTop.length
      : 0;
    const clearForecast = forecastsForTop.length > 0;
    const evidenceCount = [
      clearStructure,
      clearContinuation,
      clearEarlyContinuation,
      clearTrendContext,
      clearMacro,
      clearFlow,
      clearStructureMap,
      clearStructureImpulse,
      clearChannel,
      clearChannelEdge,
      clearMarketFlow,
      clearTechnical,
      clearForecast,
      rawPhoenixAction === top.direction,
      phoenixAction === top.direction,
    ].filter(Boolean).length;
    const oppositeTop = top.direction === "BUY" ? "SELL" : "BUY";
    const forecastsAgainstTop = allForecasts.filter(
      (forecast) =>
        forecast.value === oppositeTop &&
        forecast.confidence >= 52
    );
    const macroAgainstTop =
      macroTrend?.direction === oppositeTop &&
      macroTrend.confidenceBase >= 70;
    const lowParticipation = volumeRatio < 1.05;
    const stretchedCounterMove =
      (top.direction === "BUY" && rsi >= 74) ||
      (top.direction === "SELL" && rsi <= 26);
    const counterMacroForecastGuard =
      macroAgainstTop &&
      forecastsAgainstTop.length >= 1 &&
      !clearForecast &&
      (lowParticipation || stretchedCounterMove);
    const coreStructureText = String(request.core_structure || "").toUpperCase();
    const marketFlowReasonText = String(request.market_flow_reason || "").toUpperCase();
    const staleHeldFlowGuard =
      macroAgainstTop &&
      forecastsAgainstTop.length >= 1 &&
      marketFlowDirection === top.direction &&
      coreStructureText.includes("FLUXO_") &&
      marketFlowReasonText.includes("RAW=WAIT");
    const threshold =
      clearStructureImpulse && (clearTechnical || top.score >= 48)
        ? 42
        : clearTrendContext && (clearTechnical || clearMarketFlow || clearFlow || clearMacro || top.score >= 52)
          ? 43
        : clearEarlyContinuation && (clearTechnical || clearMarketFlow || clearFlow || top.score >= 52)
          ? 43
        : clearStructure && (clearMacro || clearFlow || clearTechnical || top.score >= 56)
        ? 42
        : clearStructure
          ? 45
            : clearChannelEdge && (clearTechnical || clearForecast || clearFlow || top.score >= 52)
              ? 44
            : clearMacro && (clearFlow || clearStructureMap || clearChannel || clearChannelEdge)
               ? 45
            : clearMacro || clearFlow || clearStructureMap || clearChannel || clearChannelEdge || clearMarketFlow || clearTechnical
              ? 48
              : Math.min(clamp(request.minimum_score || 55, 45, 60), 55);
    const hardBadMemory = memoryHardBlockEnabled && directionHasHardBadMemory(top.direction);
    const materialBadMemory = materiallyBadMemoryFor(top.direction);
    const materialBadMemoryBlocks = memoryHardBlockEnabled && materialBadMemory;
    const hardBadMemoryOverrideAllowed =
      marketValidatedOverrideFor(top.direction, {
        direction: top.direction,
        matching: forecastsForTop,
        strongest: forecastsForTop.length
          ? Math.max(...forecastsForTop.map((forecast) => forecast.confidence))
          : 0,
        average: forecastSupportStrengthForTop,
      });
    const strongestForecastForTop = forecastsForTop.length
      ? Math.max(...forecastsForTop.map((forecast) => forecast.confidence))
      : 0;
    const decisiveConflictAiSupport = decisiveConflictForecastSupport(
      forecastsForTop.length,
      forecastSupportStrengthForTop,
      strongestForecastForTop,
      assetProfile
    );
    const freshOppositeChannelConflict = channelBreakoutConflictsWithImpulse(
      channelMap,
      structureMap,
      assetProfile
    );
    const strongOppositeImpulseGuard =
      structureMap?.impulseDirection === oppositeTop &&
      structureMap.impulseDistanceAtr >= assetProfile.entry.strongOppositeImpulseAtr &&
      !(
        rawPhoenixAction === top.direction &&
        clearFlow &&
        clearMarketFlow &&
        decisiveConflictAiSupport &&
        top.score >= 72
      );
    const decisiveConflictBreakout =
      strongOppositeImpulseGuard &&
      freshOppositeChannelConflict &&
      !hardBadMemory &&
      clearChannelEdge &&
      channelMap?.edgeSignal?.type === "BREAKOUT_CONTINUATION" &&
      clearTechnical &&
      top.score >= threshold &&
      margin >= 6 &&
      evidenceCount >= 3 &&
      decisiveConflictAiSupport &&
      (
        (rawPhoenixAction === top.direction && technicalAction === top.direction)
      );
    const channelExtremeBlocksTop = channelExtremeAgainst(top.direction);
    const entryQualityScore = Number(request.entry_quality_score) || 0;
    const entryQualityLabel = String(request.entry_quality_label || "").toUpperCase();
    const entryQualityLotMult = Number(request.entry_quality_lot_mult);
    const entryQualityBlocks =
      entryQualityLabel.includes("BLOQUEAR") ||
      (Number.isFinite(entryQualityLotMult) && entryQualityLotMult <= 0) ||
      (entryQualityScore > 0 && entryQualityScore < 45);
    const averageForecastAgainstTop = forecastsAgainstTop.length
      ? forecastsAgainstTop.reduce((sum, forecast) => sum + forecast.confidence, 0) /
        forecastsAgainstTop.length
      : 0;
    const qualityCounterAiGuard =
      entryQualityBlocks &&
      !memoryTrusted &&
      forecastsForTop.length === 0 &&
      forecastsAgainstTop.length >= 2 &&
      averageForecastAgainstTop >= 52 &&
      !clearContinuation &&
      !clearEarlyContinuation &&
      !(clearStructure && volumeRatio >= 1.25);
    const noAiSupportCounterGuard =
      !memoryTrusted &&
      forecastsForTop.length === 0 &&
      forecastsAgainstTop.length >= 2 &&
      averageForecastAgainstTop >= 52 &&
      !clearContinuation &&
      !clearEarlyContinuation &&
      !clearMacro &&
      !(clearStructure && volumeRatio >= 1.25) &&
      !(
        structuralConfirmationFor(top.direction) &&
        volumeRatio >= 1.05 &&
        (!memoryHardBlockEnabled || !directionHasBadMemory(top.direction))
      );
    const channelBreakoutEdgeForTop =
      clearChannelEdge &&
      String(channelMap?.edgeSignal?.type || "")
        .toUpperCase()
        .includes("BREAKOUT_CONTINUATION") &&
      clamp(Number(channelMap?.edgeSignal?.confidenceBase) || 0, 0, 100) >= 68;
    const cleanMarketBreakoutOverride =
      !hardBadMemory &&
      top.score >= 88 &&
      margin >= 30 &&
      forecastsForTop.length >= 1 &&
      !channelExtremeBlocksTop &&
      (
        clearContinuation ||
        channelBreakoutEdgeForTop ||
        clearStructureMap ||
        (clearMacro && clearFlow && clearChannelEdge)
      );
    const memoryOverrideAllowed =
      hardBadMemoryOverrideAllowed ||
      cleanMarketBreakoutOverride;
    const technicalOnlyCoreWithoutConfirmation =
      !memoryTrusted &&
      !phoenixHasMemorySupport &&
      forecastsForTop.length === 0 &&
      !clearContinuation &&
      !channelBreakoutEdgeForTop &&
      !(clearStructure && volumeRatio >= 1.25);
    const flowOnlyQualityGuard =
      flowDominantEntryQuality &&
      !memoryTrusted &&
      !phoenixHasMemorySupport &&
      forecastsForTop.length === 0 &&
      !structuralConfirmationFor(top.direction) &&
      !clearContinuation &&
      !clearEarlyContinuation &&
      !channelBreakoutEdgeForTop;
    const cryptoSymbolNeedsAiSupport = /^(BTC|ETH)/i.test(supervisorSymbol);
    const cryptoNoAiBreakoutException =
      clearStructure &&
      channelBreakoutEdgeForTop &&
      clearTechnical &&
      volumeRatio >= 1.35 &&
      top.score >= Math.max(threshold, 82) &&
      !stretchedCounterMove &&
      (!memoryHardBlockEnabled || !directionHasBadMemory(top.direction));
    const cryptoNoAiSupportGuard =
      cryptoSymbolNeedsAiSupport &&
      forecastsForTop.length === 0 &&
      !cryptoNoAiBreakoutException;
    const requestCoreDirectionForTop = String(request.core_direction || "WAIT").toUpperCase();
    const requestCoreStrengthForTop = clamp(Number(request.core_strength) || 0, 0, 100);
    const coreBreaksForTop =
      top.direction === "BUY"
        ? boolish(request.core_broke_top)
        : top.direction === "SELL"
          ? boolish(request.core_broke_bottom)
          : false;
    const strongMarketFlowAgainstTop =
      marketFlowDirection === oppositeTop &&
      marketFlowStrength >= 68;
    const confirmedReversalAgainstFlow =
      (
        requestCoreDirectionForTop === top.direction &&
        requestCoreStrengthForTop >= 82 &&
        coreBreaksForTop &&
        volumeRatio >= 1.15 &&
        (clearTechnical || clearStructureMap || clearChannelEdge)
      ) ||
      (
        clearContinuation &&
        breakoutContinuation.confidenceBase >= 70 &&
        volumeRatio >= 1.25 &&
        (clearTechnical || clearStructureMap || clearChannelEdge)
      ) ||
      (
        clearStructureImpulse &&
        volumeRatio >= 1.10
      ) ||
      (
        channelBreakoutEdgeForTop &&
        clearTechnical &&
        volumeRatio >= 1.25
      );

    if (channelExtremeBlocksTop) {
      const sideText = top.direction === "BUY" ? "topo" : "fundo";
      return {
        action: "WAIT",
        confidence: Math.min(clamp(top.score, 0, 88), 44),
        reason:
          `CORE WAIT canal extremo: ${top.direction} no ${sideText} do canal sem rompimento confirmado | ` +
          `${channelMap.reason} | ${top.reasons.slice(0, 5).join("; ") || "sem direcao limpa"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: top.direction === "BUY" ? 0 : book.BUY.score,
        sellScore: top.direction === "SELL" ? 0 : book.SELL.score,
        learning,
      };
    }

    if (strongMarketFlowAgainstTop && !confirmedReversalAgainstFlow) {
      return {
        action: "WAIT",
        confidence: Math.min(clamp(top.score, 0, 88), 44),
        reason:
          `CORE WAIT fluxo forte contra: score queria ${top.direction}, mas MarketFlow ` +
          `${marketFlowDirection} ${marketFlowStrength.toFixed(0)}% ainda domina. ` +
          `Entrada contra fluxo so passa com rompimento/reversao confirmado | ` +
          `${top.reasons.slice(0, 5).join("; ") || "sem direcao limpa"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: top.direction === "BUY" ? 0 : book.BUY.score,
        sellScore: top.direction === "SELL" ? 0 : book.SELL.score,
        learning,
      };
    }

    if (counterMacroForecastGuard) {
      return {
        action: "WAIT",
        confidence: clamp(top.score, 0, 88),
        reason:
          `CORE WAIT contra macro: ${top.direction} score=${top.score.toFixed(1)} ` +
          `mas macro/${forecastsAgainstTop.map((forecast) => forecast.name).join("+")} apontam ${oppositeTop} ` +
          `| vol=${volumeRatio.toFixed(2)}x rsi=${rsi.toFixed(1)} | ${top.reasons.slice(0, 4).join("; ")}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: book.BUY.score,
        sellScore: book.SELL.score,
        learning,
      };
    }

    if (strongOppositeImpulseGuard && !decisiveConflictBreakout) {
      return {
        action: "WAIT",
        entryBlockCode: "OPPOSITE_IMPULSE",
        entryBlockedSide: top.direction,
        confidence: clamp(top.score, 0, 88),
        reason:
          `CORE WAIT impulso contra canal: ${oppositeTop} ` +
          `${structureMap.impulseDistanceAtr.toFixed(2)}ATR com tecnico ${technicalAction}; ` +
          `bloqueando ${top.direction} ate fluxo confirmar | ${structureMap.reason}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: book.BUY.score,
        sellScore: book.SELL.score,
        learning,
      };
    }

    if (decisiveConflictBreakout) {
      return {
        action: top.direction,
        confidence: clamp(top.score, 45, 88),
        reason:
          `CORE ${top.direction} desempate: canal/borda + tecnico/IAs superaram impulso contra ` +
          `${oppositeTop} ${structureMap.impulseDistanceAtr.toFixed(2)}ATR | ` +
          `${top.reasons.slice(0, 6).join("; ")} | contra=${other.reasons.slice(0, 3).join("; ") || "pouco"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: book.BUY.score,
        sellScore: book.SELL.score,
        learning,
      };
    }

    if (staleHeldFlowGuard) {
      return {
        action: "WAIT",
        confidence: clamp(top.score, 0, 88),
        reason:
          `CORE WAIT fluxo antigo contestado: ${top.direction} score=${top.score.toFixed(1)} ` +
          `mas macro/${forecastsAgainstTop.map((forecast) => forecast.name).join("+")} apontam ${oppositeTop} ` +
          `| ${clean(request.market_flow_reason)} | ${top.reasons.slice(0, 4).join("; ")}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: book.BUY.score,
        sellScore: book.SELL.score,
        learning,
      };
    }

    if (qualityCounterAiGuard || noAiSupportCounterGuard) {
      return {
        action: "WAIT",
        confidence: Math.min(clamp(top.score, 0, 88), 44),
        reason:
          `CORE WAIT IA contra sem suporte: ${top.direction} score=${top.score.toFixed(1)} ` +
          `mas qualidade=${entryQualityLabel || "-"} ${entryQualityScore.toFixed(0)} ` +
          `e ${forecastsAgainstTop.map((forecast) => forecast.name).join("+")} apontam ${oppositeTop} ` +
          `(media=${averageForecastAgainstTop.toFixed(0)}%) sem IA a favor | ` +
          `${top.reasons.slice(0, 5).join("; ") || "sem direcao limpa"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: top.direction === "BUY" ? 0 : book.BUY.score,
        sellScore: top.direction === "SELL" ? 0 : book.SELL.score,
        learning,
      };
    }

    if (flowOnlyQualityGuard) {
      return {
        action: "WAIT",
        confidence: Math.min(clamp(top.score, 0, 88), 44),
        reason:
          `CORE WAIT fluxo sem estrutura: ${top.direction} score=${top.score.toFixed(1)} ` +
          `veio como ${requestEntryQualitySetup || "FLUXO"}, mas sem IA a favor ` +
          `e sem rompimento/borda/canal confirmado | ` +
          `${top.reasons.slice(0, 5).join("; ") || "sem direcao limpa"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: top.direction === "BUY" ? 0 : book.BUY.score,
        sellScore: top.direction === "SELL" ? 0 : book.SELL.score,
        learning,
      };
    }

    if (technicalOnlyCoreWithoutConfirmation) {
      return {
        action: "WAIT",
        confidence: Math.min(clamp(top.score, 0, 88), 44),
        reason:
          `CORE WAIT sem confirmacao externa: ${top.direction} score=${top.score.toFixed(1)} ` +
          `com Chronos/TimesFM/Llama sem apoio. ` +
          `Permitido so rompimento forte confirmado ou IA a favor | ` +
          `${top.reasons.slice(0, 5).join("; ") || "sem direcao limpa"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: top.direction === "BUY" ? 0 : book.BUY.score,
        sellScore: top.direction === "SELL" ? 0 : book.SELL.score,
        learning,
      };
    }

    if (cryptoNoAiSupportGuard) {
      return {
        action: "WAIT",
        confidence: Math.min(clamp(top.score, 0, 88), 44),
        reason:
          `CORE WAIT cripto sem apoio das IAs: ${top.direction} score=${top.score.toFixed(1)} ` +
          `com Chronos/TimesFM/Llama em WAIT ou sem confirmar. ` +
          `BTC/ETH exigem ao menos 1 IA a favor, exceto rompimento forte ` +
          `(estrutura+canal+volume>=1.35x sem RSI esticado). | ` +
          `${top.reasons.slice(0, 5).join("; ") || "sem direcao limpa"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: top.direction === "BUY" ? 0 : book.BUY.score,
        sellScore: top.direction === "SELL" ? 0 : book.SELL.score,
        learning,
      };
    }

    if ((hardBadMemory || materialBadMemoryBlocks) && !memoryOverrideAllowed) {
      const stats = directionStats(top.direction);
      return {
        action: "WAIT",
        confidence: clamp(top.score, 0, 88),
        reason:
          `CORE WAIT memoria ruim exige confirmacao: ${top.direction} score=${top.score.toFixed(1)} ` +
          `mas estado/direcao esta ruim (avg=${memoryAvgProfit.toFixed(2)}, ` +
          `q=${stats.q.toFixed(2)}, wr=${(stats.winRate * 100).toFixed(1)}%, ` +
          `trades=${stats.trades}) e IAs confirmam ${forecastsForTop.length}/3 ` +
          `(media=${forecastSupportStrengthForTop.toFixed(0)}%) | ` +
          `${top.reasons.slice(0, 5).join("; ") || "sem direcao limpa"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: book.BUY.score,
        sellScore: book.SELL.score,
        learning,
      };
    }

    if (
      top.score >= threshold &&
      margin >= 7 &&
      evidenceCount >= 1 &&
      (!(hardBadMemory || materialBadMemoryBlocks) || memoryOverrideAllowed)
    ) {
      return {
        action: top.direction,
        confidence: clamp(top.score, 45, 92),
        reason:
          `CORE ${top.direction} score=${top.score.toFixed(1)} margem=${margin.toFixed(1)} min=${threshold.toFixed(0)} | ` +
          `${top.reasons.slice(0, 6).join("; ")} | contra=${other.reasons.slice(0, 3).join("; ") || "pouco"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: book.BUY.score,
        sellScore: book.SELL.score,
        learning,
      };
    }

    return {
      action: "WAIT",
      confidence: clamp(top.score, 0, 100),
      reason:
        `CORE WAIT score=${top.score.toFixed(1)} margem=${margin.toFixed(1)} min=${threshold.toFixed(0)} evidencias=${evidenceCount} | ` +
        `${top.reasons.slice(0, 5).join("; ") || "sem direcao limpa"}`,
      chronosAction: chronos.action,
      chronosConfidence: chronos.confidence,
      chronosLatencyMs: chronos.latency_ms,
      timesfmAction: timesfm.action,
      timesfmConfidence: timesfm.confidence,
      timesfmLatencyMs: timesfm.latency_ms,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      buyScore: book.BUY.score,
      sellScore: book.SELL.score,
      learning,
    };
  };
  if (stateBlocked) {
    return supervisorDecision({
      action: "WAIT",
      confidence: 0,
      reason: `WAIT ${supervisorSymbol}: estado bloqueado pelo Phoenix`,
      chronosAction: chronos.action,
      chronosConfidence: chronos.confidence,
      chronosLatencyMs: chronos.latency_ms,
      timesfmAction: timesfm.action,
      timesfmConfidence: timesfm.confidence,
      timesfmLatencyMs: timesfm.latency_ms,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      buyScore: 0,
      sellScore: 0,
      learning,
    });
  }
  if (positionOpen) {
    const againstPosition =
      positionOpposite !== "WAIT" ? consensusFor(positionOpposite, 58) : null;
    const withPosition =
      positionDirection === "BUY" || positionDirection === "SELL"
        ? consensusFor(positionDirection, 52)
        : null;
    const coreDirection = String(request.core_direction || "WAIT").toUpperCase();
    const coreStrength = clamp(Number(request.core_strength) || 0, 0, 100);
    const coreStructure = String(request.core_structure || "");
    const marketFlowDirection = String(request.market_flow_direction || "WAIT").toUpperCase();
    const marketFlowStrength = clamp(Number(request.market_flow_strength) || 0, 0, 100);
    const coreBreaksAgainst =
      positionDirection === "BUY"
        ? boolish(request.core_broke_bottom)
        : positionDirection === "SELL"
          ? boolish(request.core_broke_top)
          : false;
    const coreOppositeBreakout =
      positionOpposite !== "WAIT" &&
      coreDirection === positionOpposite &&
      coreBreaksAgainst &&
      (coreStrength >= 68 || boolish(request.core_reversal_candidate));
    const coreWithPosition =
      positionDirection !== "WAIT" &&
      coreDirection === positionDirection &&
      coreStrength >= 58 &&
      !coreBreaksAgainst;
    const trendFlowOpposite =
      positionOpposite !== "WAIT" && (trendDrift?.direction || "WAIT") === positionOpposite;
    const trendFlowWith =
      positionDirection !== "WAIT" && (trendDrift?.direction || "WAIT") === positionDirection;
    const monitorChannelDirection = channelMapIntactDirection(channelMap);
    const channelOpposite =
      positionOpposite !== "WAIT" &&
      monitorChannelDirection === positionOpposite &&
      channelMap.confidenceBase >= 62;
    const channelWith =
      positionDirection !== "WAIT" &&
      monitorChannelDirection === positionDirection &&
      channelMap.confidenceBase >= 55;
    const channelEdgeOpposite =
      positionOpposite !== "WAIT" &&
      channelMap?.edgeSignal?.direction === positionOpposite &&
      channelMap.edgeSignal.confidenceBase >= 54;
    const channelEdgeWith =
      positionDirection !== "WAIT" &&
      channelMap?.edgeSignal?.direction === positionDirection &&
      channelMap.edgeSignal.confidenceBase >= 54;
    const structureOpposite =
      positionOpposite !== "WAIT" &&
      structureMap?.direction === positionOpposite &&
      (structureMap.confidenceBase >= 55 ||
        structureMap.impulseDirection === positionOpposite ||
        String(structureMap.label || "").includes("IMPULSO"));
    const structureWith =
      positionDirection !== "WAIT" &&
      structureMap?.direction === positionDirection &&
      structureMap.confidenceBase >= 55;
    const breakoutTrapOpposite =
      positionOpposite !== "WAIT" &&
      breakoutTrap?.direction === positionOpposite &&
      breakoutTrap.distanceAtr >= 0.10;
    const breakoutTrapWith =
      positionDirection !== "WAIT" &&
      breakoutTrap?.direction === positionDirection &&
      breakoutTrap.distanceAtr >= 0.10;
    const marketFlowOpposite =
      positionOpposite !== "WAIT" && marketFlowDirection === positionOpposite && marketFlowStrength >= 58;
    const marketFlowWith =
      positionDirection !== "WAIT" && marketFlowDirection === positionDirection && marketFlowStrength >= 50;
    const strongMarketFlowOpposite =
      marketFlowOpposite && marketFlowStrength >= 72;
    const againstCount =
      (againstPosition ? againstPosition.matching.length : 0) +
      (trendFlowOpposite ? 1 : 0) +
      (channelOpposite ? 1 : 0) +
      (channelEdgeOpposite ? 1 : 0) +
      (structureOpposite ? 2 : 0) +
      (breakoutTrapOpposite ? 2 : 0) +
      (marketFlowOpposite ? (strongMarketFlowOpposite ? 2 : 1) : 0) +
      (coreOppositeBreakout ? 2 : 0);
    const withCount =
      (withPosition ? withPosition.matching.length : 0) +
      (trendFlowWith ? 1 : 0) +
      (channelWith ? 1 : 0) +
      (channelEdgeWith ? 1 : 0) +
      (structureWith ? 1 : 0) +
      (breakoutTrapWith ? 1 : 0) +
      (marketFlowWith ? 1 : 0) +
      (coreWithPosition ? (coreStrength >= 72 ? 2 : 1) : 0);
    const primaryOppositeStructure =
      coreOppositeBreakout ||
      breakoutTrapOpposite ||
      structureOpposite ||
      channelEdgeOpposite;
    const losingPosition = positionProfit < 0 || positionPoints < 0;
    // 2026-10-15 - ESCADA DE REVERSAO (usuario pediu meio-termo, aplicado aos 3 ativos).
    // Problema encontrado: a posicao era fechada por SAIR_PERDA_CONFIRMADA com sinal
    // contrario de apenas 22 pontos - valor MUITO abaixo do proprio piso de entrada (64).
    // O robo nunca abriria com 22, mas fechava o que tinha. Assimetria de criterios.
    // Agora a reversao e gradual: >=45 so AVISA (ATENCAO_CONTRA), >=58 fecha de verdade.
    const oppositeMonitorScore = againstPosition ? Number(againstPosition.strongest) || 0 : 0;
    const openLossCapMoney = openLossCapMoneyForRequest(request, supervisorSymbol);
    const lossCapProfit = compatibleEaRevisions.has(request.ea_revision)
      ? request.position_worst_robot_profit : positionProfit;
    const openLossCapHit =
      openLossCapMoney > 0 && Number.isFinite(lossCapProfit) && lossCapProfit <= -openLossCapMoney;
    const scalpProfitTargetMoney = flowScalpProfitTargetMoneyForRequest(request, supervisorSymbol);
    const scalpProfitReady =
      scalpProfitTargetMoney > 0 &&
      Number.isFinite(positionProfit) &&
      positionProfit >= scalpProfitTargetMoney;
    const cleanOppositeContext =
      againstCount >= 2 &&
      withCount <= 1 &&
      (
        primaryOppositeStructure ||
        trendFlowOpposite ||
        marketFlowOpposite ||
        channelOpposite
      );
    const strongWithContext =
      coreWithPosition ||
      (marketFlowWith && marketFlowStrength >= 68);
    const cleanOppositeAllowed =
      cleanOppositeContext &&
      !(strongWithContext && withCount >= 2 && againstCount <= 2);
    // 2026-11-06: caso XAU 16:05 - core/fluxo BUY 84, 3 sinais a favor e
    // estrutura curta contra 63% disparavam REVERSAO_POSSIVEL; o EA apertava
    // o SL para entrada+$1 e cortava um trade que depois fez +$18.62.
    // Com core E fluxo fortes a favor, "reversao possivel" de estrutura curta
    // nao deve apertar stop: espera reversao confirmada (fluxo oposto forte,
    // perda confirmada) ou o SL/cap original. Vale so para XAU por enquanto.
    const suppressWeakReversal =
      /XAU/i.test(String(supervisorSymbol || request.symbol || "")) &&
      coreWithPosition &&
      marketFlowWith &&
      marketFlowStrength >= 68 &&
      withCount >= 3 &&
      !strongMarketFlowOpposite;
    const possibleReversalAdvice =
      primaryOppositeStructure && !suppressWeakReversal;
    const cautionAdvice =
      !suppressWeakReversal &&
      againstCount >= 2 &&
      ((againstPosition ? againstPosition.strongest : 0) >= 70 || positionProfit < 0);
    const scalpProfitShouldClose =
      scalpProfitReady &&
      !openLossCapHit;
    // Montado aqui (e nao antes) porque depende de cleanOppositeAllowed, declarado acima.
    const reversalSetupPresent =
      cleanOppositeAllowed || (strongMarketFlowOpposite && withCount <= 1);
    const advice =
      openLossCapHit
        ? "SAIR_PERDA_LIMITE_REAL"
        : scalpProfitShouldClose
        ? "FECHAR_SCALP_LUCRO"
        : losingPosition && reversalSetupPresent && oppositeMonitorScore >= 58
        ? "SAIR_PERDA_CONFIRMADA"
        : losingPosition && reversalSetupPresent && oppositeMonitorScore >= 45
        ? "ATENCAO_CONTRA"
        : positionProfit > 0 && strongMarketFlowOpposite && withCount <= 1
        ? "PROTEGER"
        : possibleReversalAdvice
        ? "REVERSAO_POSSIVEL"
        : cautionAdvice
        ? "ATENCAO_CONTRA"
        : "HOLD";
    const monitorConfidence = Math.max(
      withPosition ? withPosition.strongest : 0,
      againstPosition ? againstPosition.strongest : 0,
      coreOppositeBreakout ? coreStrength : 0,
      trendFlowOpposite ? clamp(trendDrift?.confidenceBase || 0, 0, 100) : 0,
      channelOpposite || channelWith || channelEdgeOpposite || channelEdgeWith
        ? clamp(
            channelMap?.edgeSignal?.confidenceBase ||
              channelMap?.confidenceBase ||
              0,
            0,
            100
          )
        : 0,
      structureOpposite || structureWith ? clamp(structureMap?.confidenceBase || 0, 0, 100) : 0,
      breakoutTrapOpposite || breakoutTrapWith ? clamp(55 + (breakoutTrap?.distanceAtr || 0) * 18, 0, 90) : 0,
      marketFlowOpposite || marketFlowWith ? marketFlowStrength : 0,
      openLossCapHit ? 100 : 0,
      scalpProfitShouldClose ? 85 : 0,
      Math.min(85, Math.abs(positionPoints))
    );
    const coreNote = coreOppositeBreakout
      ? ` | Core contra ${coreStrength.toFixed(0)}% ${coreStructure || ""}`.trimEnd()
      : coreWithPosition
        ? ` | Core a favor ${coreStrength.toFixed(0)}% ${coreStructure || ""}`.trimEnd()
      : "";
    const flowNote = trendFlowOpposite ? " | TrendFlow contra" : "";
    const channelNote = channelOpposite
      ? ` | Canal contra ${clamp(channelMap?.confidenceBase || 0, 0, 100).toFixed(0)}%`
      : channelWith
        ? ` | Canal a favor ${clamp(channelMap?.confidenceBase || 0, 0, 100).toFixed(0)}%`
        : "";
    const channelEdgeNote = channelEdgeOpposite
      ? ` | Borda contra ${clamp(channelMap?.edgeSignal?.confidenceBase || 0, 0, 100).toFixed(0)}%`
      : channelEdgeWith
        ? ` | Borda a favor ${clamp(channelMap?.edgeSignal?.confidenceBase || 0, 0, 100).toFixed(0)}%`
        : "";
    const structureNote = structureOpposite
      ? ` | Estrutura contra ${clamp(structureMap?.confidenceBase || 0, 0, 100).toFixed(0)}%`
      : structureWith
        ? ` | Estrutura a favor ${clamp(structureMap?.confidenceBase || 0, 0, 100).toFixed(0)}%`
        : "";
    const breakoutNote = breakoutTrapOpposite
      ? ` | Rompimento contra ${breakoutTrap.distanceAtr.toFixed(2)}ATR`
      : breakoutTrapWith
        ? ` | Rompimento a favor ${breakoutTrap.distanceAtr.toFixed(2)}ATR`
        : "";
    const marketFlowNote = marketFlowOpposite
      ? ` | MarketFlow contra ${marketFlowStrength.toFixed(0)}%`
      : marketFlowWith
        ? ` | MarketFlow a favor ${marketFlowStrength.toFixed(0)}%`
        : "";
    const lossCapNote = openLossCapHit
      ? ` | Limite perda real $${openLossCapMoney.toFixed(2)}`
      : "";
    const scalpProfitNote = scalpProfitReady
      ? ` | Scalp lucro $${positionProfit.toFixed(2)}/$${scalpProfitTargetMoney.toFixed(2)}`
      : "";
    return supervisorDecision({
      action: "WAIT",
      confidence: clamp(monitorConfidence, 0, 100),
      reason:
        `MONITOR ${supervisorSymbol}: posicao ${positionDirection} lote ${positionLot.toFixed(2)} ` +
        `P/L ${positionProfit.toFixed(2)} (${positionPoints.toFixed(1)} pts) ` +
        `idade ${positionAgeMinutes.toFixed(1)}min | ${advice} | ` +
        `IA a favor=${withCount} contra=${againstCount}${coreNote}${flowNote}${channelNote}${channelEdgeNote}${structureNote}${breakoutNote}${marketFlowNote}${lossCapNote}${scalpProfitNote}`,
      positionAdvice: advice,
      positionAdviceDebug: {
        strongWithContext,
        withCount,
        againstCount,
        suppressWeakReversal,
        primaryOppositeStructure,
        strongMarketFlowOpposite,
      },
      chronosAction: chronos.action,
      chronosConfidence: chronos.confidence,
      chronosLatencyMs: chronos.latency_ms,
      timesfmAction: timesfm.action,
      timesfmConfidence: timesfm.confidence,
      timesfmLatencyMs: timesfm.latency_ms,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      buyScore: positionDirection === "BUY" && withPosition ? withPosition.average : 0,
      sellScore: positionDirection === "SELL" && withPosition ? withPosition.average : 0,
      learning,
    });
  }
  if (sandboxCryptoSymbol && breakoutContinuation) {
    const sandboxDirection = breakoutContinuation.direction;
    const sandboxOpposite = oppositeOf(sandboxDirection);
    const sandboxAgainst = consensusFor(sandboxOpposite, 58);
    const technicalBreakoutStrong =
      (rawPhoenixAction === sandboxDirection &&
        breakoutContinuation.confidenceBase >= 52) ||
      (breakoutTrap?.direction === sandboxDirection &&
        breakoutContinuation.confidenceBase >= 54);
    const tooMuchSandboxOpposition =
      sandboxAgainst.matching.length >= 2 &&
      sandboxAgainst.average >= 65;
    const singleStrongSandboxOpposition =
      sandboxAgainst.matching.length >= 1 &&
      sandboxAgainst.strongest >= 70 &&
      !technicalBreakoutStrong;

    if (
      hasNoOwnMemoryFor(sandboxDirection) &&
      technicalBreakoutStrong &&
      !tooMuchSandboxOpposition &&
      !singleStrongSandboxOpposition &&
      !stateBlocked
    ) {
      const confidence = clamp(
        Math.max(breakoutContinuation.confidenceBase, 48),
        45,
        62
      );
      return supervisorDecision({
        action: sandboxDirection,
        confidence,
        reason:
          `SANDBOX_CRYPTO ${sandboxDirection}: ${supervisorSymbol} sem memoria propria ` +
          `+ rompimento tecnico forte | ${breakoutContinuation.reason} | ` +
          `contra=${sandboxAgainst.matching.map((forecast) => forecast.name).join("+") || "nenhum"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: sandboxDirection === "BUY" ? confidence : 0,
        sellScore: sandboxDirection === "SELL" ? confidence : 0,
        learning,
      });
    }
  }
  if (
    sandboxCryptoSymbol &&
    !breakoutContinuation &&
    (rawPhoenixAction === "BUY" || rawPhoenixAction === "SELL")
  ) {
    const sandboxDirection = rawPhoenixAction;
    const sandboxOpposite = oppositeOf(sandboxDirection);
    const sandboxWith = consensusFor(sandboxDirection, 52);
    const sandboxAgainst = consensusFor(sandboxOpposite, 58);
    const rsi = Number(request.rsi) || 50;
    const rsiAllowsTrend =
      sandboxDirection === "BUY" ? rsi >= 30 : rsi <= 70;
    const tooMuchSandboxOpposition =
      sandboxAgainst.matching.length >= 2 &&
      sandboxAgainst.average >= 65;
    const singleStrongSandboxOpposition =
      sandboxAgainst.matching.length >= 1 &&
      sandboxAgainst.strongest >= 65 &&
      sandboxWith.matching.length < 2;

    if (
      hasNoOwnMemoryFor(sandboxDirection) &&
      rsiAllowsTrend &&
      !tooMuchSandboxOpposition &&
      !singleStrongSandboxOpposition &&
      !stateBlocked
    ) {
      const oppositionPenalty = sandboxAgainst.matching.length ? 5 : 0;
      const confidence = clamp(
        47 + sandboxWith.matching.length * 3 - oppositionPenalty,
        45,
        56
      );
      return supervisorDecision({
        action: sandboxDirection,
        confidence,
        reason:
          `SANDBOX_CRYPTO_TREND ${sandboxDirection}: ${supervisorSymbol} sem memoria propria ` +
          `+ Phoenix tecnico forte sem rompimento | RSI=${rsi.toFixed(1)} | ` +
          `confirma=${sandboxWith.matching.map((forecast) => forecast.name).join("+") || "Phoenix"} ` +
          `contra=${sandboxAgainst.matching.map((forecast) => forecast.name).join("+") || "nenhum"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: sandboxDirection === "BUY" ? confidence : 0,
        sellScore: sandboxDirection === "SELL" ? confidence : 0,
        learning,
      });
    }
  }
  if (earlyTrendContinuation) {
    const earlyDirection = earlyTrendContinuation.direction;
    const earlyOpposite = oppositeOf(earlyDirection);
    const earlySupport = consensusFor(earlyDirection, 55);
    const earlyAgainst = consensusFor(earlyOpposite, 55);
    const rawPhoenixHelps = rawPhoenixAction === earlyDirection;
    const earlyMemorySupport = directionHasMemorySupport(earlyDirection);
    const technicalEarlyStrong =
      technicalAction === earlyDirection &&
      (technicalStrong || Math.abs(technicalStrength) >= 1) &&
      (technicalStrengthDirection === "WAIT" ||
        technicalStrengthDirection === earlyDirection);
    const tooMuchOpposition =
      earlyAgainst.matching.length >= 2 &&
      earlyAgainst.average >= 68 &&
      earlySupport.matching.length === 0;

    if (
      !tooMuchOpposition &&
      !channelExtremeAgainst(earlyDirection) &&
      (!memoryHardBlockEnabled || !directionHasHardBadMemory(earlyDirection)) &&
      technicalEarlyStrong &&
      (
        earlySupport.matching.length >= 1 ||
        earlyMemorySupport
      )
    ) {
      const oppositionPenalty = earlyAgainst.matching.length
        ? Math.min(10, earlyAgainst.average * 0.08)
        : 0;
      const confidence = clamp(
        earlyTrendContinuation.confidenceBase +
          (rawPhoenixHelps ? 2 : 0) +
          Math.min(4, earlySupport.matching.length * 2) -
          oppositionPenalty,
        45,
        74
      );
      return supervisorDecision({
        action: earlyDirection,
        confidence,
        reason:
          `${earlyTrendContinuation.reason} | entrada antecipada antes da borda do canal ` +
          `| confirma=${earlySupport.matching.map((forecast) => forecast.name).join("+") || (strategyOnlyMode ? "estrategia" : "memoria")} ` +
          `contra=${earlyAgainst.matching.map((forecast) => forecast.name).join("+") || "nenhum"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: earlyDirection === "BUY" ? confidence : 0,
        sellScore: earlyDirection === "SELL" ? confidence : 0,
        learning,
      });
    }
  }
  if (breakoutContinuation) {
    const continuationDirection = breakoutContinuation.direction;
    const continuationOpposite = oppositeOf(continuationDirection);
    const continuationSupport = consensusFor(continuationDirection, 55);
    const continuationAgainst = consensusFor(continuationOpposite, 55);
    const continuationVolumeRatio = requestVolumeRatio(request);
    const rawPhoenixHelps = rawPhoenixAction === continuationDirection;
    const aiConfirms =
      continuationSupport.matching.length >= breakoutContinuationMinAiVotes;
    const technicalContinuationStrong =
      technicalAction === continuationDirection &&
      technicalStrong &&
      (technicalStrengthDirection === "WAIT" ||
        technicalStrengthDirection === continuationDirection);
    const breakoutCoreAligned =
      centralSide(request.core_direction) === continuationDirection &&
      centralConfidence(request.core_strength) >= 78;
    const breakoutFlowAligned =
      centralSide(request.market_flow_direction) === continuationDirection &&
      centralConfidence(request.market_flow_strength) >= 78;
    const breakoutTrendDriftAligned =
      trendDrift?.direction === continuationDirection &&
      centralConfidence(trendDrift?.confidenceBase ?? trendDrift?.confidence) >= 58;
    const technicalOverrideBreakout =
      technicalContinuationStrong &&
      rawPhoenixHelps &&
      continuationSupport.matching.length >= 1 &&
      continuationSupport.strongest >= 70 &&
      continuationAgainst.matching.length === 0 &&
      breakoutContinuation.confidenceBase >= 60;
    const channelBreakoutConfirms =
      alignedChannelEdgeBreakout(channelMap, continuationDirection, request) &&
      rawPhoenixHelps &&
      (
        technicalAction === continuationDirection ||
        trendDrift?.direction === continuationDirection ||
        structureMap?.direction === continuationDirection
      );
    const edgeSignal = channelMap?.edgeSignal;
    const edgeType = String(edgeSignal?.type || "").toUpperCase();
    const directionalBreakoutToken =
      continuationDirection === "BUY" ? "TOPO_ROMPIDO" : "FUNDO_ROMPIDO";
    const directionalEdgeBreakout =
      edgeSignal?.direction === continuationDirection &&
      edgeType.includes("BREAKOUT_CONTINUATION") &&
      edgeType.includes(directionalBreakoutToken);
    const edgeConfidence = clamp(
      Number(edgeSignal?.confidenceBase ?? edgeSignal?.confidence ?? edgeSignal?.confidence_base) || 0,
      0,
      100
    );
    const structureReason = String(structureMap?.reason || "").toUpperCase();
    const structureBreakoutAligned =
      structureMap?.direction === continuationDirection &&
      (
        structureReason.includes(directionalBreakoutToken) ||
        Number(structureMap?.confidenceBase || 0) >= 64
      );
    const breakoutStructureOrChannelAligned =
      channelBreakoutConfirms ||
      (directionalEdgeBreakout && edgeConfidence >= 66) ||
      structureBreakoutAligned ||
      (
        structureMap?.direction === continuationDirection &&
        centralConfidence(structureMap?.confidenceBase ?? structureMap?.confidence) >= 70
      );
    const phoenixTechnicalBreakoutConfirms =
      rawPhoenixHelps &&
      technicalAction === continuationDirection &&
      Math.abs(technicalStrength) >= 1 &&
      breakoutContinuation.confidenceBase >= 62 &&
      continuationVolumeRatio >= 1.25 &&
      breakoutStructureOrChannelAligned;
    const dominantMarketBreakoutConfirms =
      breakoutContinuation.confidenceBase >= 64 &&
      continuationVolumeRatio >= 1.18 &&
      breakoutCoreAligned &&
      breakoutFlowAligned &&
      (
        breakoutTrendDriftAligned ||
        breakoutStructureOrChannelAligned ||
        (
          breakoutTrap?.direction === continuationDirection &&
          Number(breakoutTrap.distanceAtr || 0) >= 0.55
        )
      );
    const marketBreakoutConfirms =
      continuationAgainst.matching.length <= 1 &&
      (phoenixTechnicalBreakoutConfirms || dominantMarketBreakoutConfirms);
    const breakoutConfirmationOk =
      aiConfirms ||
      technicalOverrideBreakout ||
      channelBreakoutConfirms ||
      marketBreakoutConfirms;
    const phoenixOnlyAgainstTwo =
      rawPhoenixHelps &&
      continuationSupport.matching.length === 0 &&
      continuationAgainst.matching.length >= 2;
    const rsi = Number(request.rsi) || 50;
    const chaseRisk =
      (continuationDirection === "BUY" && rsi >= 80) ||
      (continuationDirection === "SELL" && rsi <= 20);
    const singleOpposition =
      continuationAgainst.matching.length >= 1 &&
      continuationAgainst.strongest >= 55;
    const weakSupportAgainstOpposition =
      continuationSupport.matching.length < 2 &&
      !channelBreakoutConfirms &&
      !marketBreakoutConfirms &&
      !technicalContinuationStrong &&
      !(
        rawPhoenixHelps &&
        continuationSupport.matching.length >= 1 &&
        breakoutContinuation.confidenceBase >= 60
      );
    const chaseOpposed =
      chaseRisk &&
      continuationAgainst.matching.length >= 1 &&
      continuationSupport.matching.length < 2 &&
      !marketBreakoutConfirms;
    const tooMuchOpposition =
      continuationAgainst.matching.length >= 2 &&
      (continuationAgainst.average >= 65 ||
        (phoenixOnlyAgainstTwo && !technicalContinuationStrong)) ||
      (singleOpposition && weakSupportAgainstOpposition) ||
      chaseOpposed;

    if (!breakoutConfirmationOk) {
      return supervisorDecision({
        action: "WAIT",
        confidence: clamp(
          Math.min(breakoutContinuation.confidenceBase, 44),
          0,
          44
        ),
        reason:
          `WAIT breakout sem confirmacao: ${breakoutContinuation.reason} | ` +
          `IAs ${continuationSupport.matching.length}/${breakoutContinuationMinAiVotes} ` +
          `contra=${continuationAgainst.matching
            .map((forecast) => forecast.name)
            .join("+") || "nenhum"} ` +
          `Phoenix=${rawPhoenixAction} tecnico=${technicalAction} forca=${technicalStrength}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: 0,
        sellScore: 0,
        learning,
      });
    }

    if (
      breakoutConfirmationOk &&
      !tooMuchOpposition &&
      (!memoryHardBlockEnabled || !directionHasBadMemory(continuationDirection))
    ) {
      const oppositionPenalty = continuationAgainst.matching.length
        ? Math.min(12, continuationAgainst.strongest * 0.1)
        : 0;
      const confidence = clamp(
        Math.max(
          breakoutContinuation.confidenceBase,
          continuationSupport.strongest - 30,
          rawPhoenixHelps ? 50 : 0
        ) - oppositionPenalty,
        45,
        72
      );
      return supervisorDecision({
        action: continuationDirection,
        confidence,
        reason:
          `${breakoutContinuation.reason} | confirma=${continuationSupport.matching
            .map((forecast) => forecast.name)
            .join("+") || (dominantMarketBreakoutConfirms ? "Core+Fluxo+Mercado" : marketBreakoutConfirms ? "Phoenix+Tecnico+estrutura" : "Phoenix")} ` +
          `minIA=${breakoutContinuationMinAiVotes} ` +
          `contra=${continuationAgainst.matching
            .map((forecast) => forecast.name)
            .join("+") || "nenhum"}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: continuationDirection === "BUY" ? confidence : 0,
        sellScore: continuationDirection === "SELL" ? confidence : 0,
        learning,
      });
    }
  }
  if (trendDrift) {
    const driftDirection = trendDrift.direction;
    const driftOpposite = oppositeOf(driftDirection);
    const driftSupport = consensusFor(driftDirection, 52);
    const driftAgainst = consensusFor(driftOpposite, 58);
    const macroAligned =
      macroTrend?.direction === driftDirection &&
      macroTrend.confidenceBase >= 58;
    const rawPhoenixAligned = rawPhoenixAction === driftDirection;
    const technicalSameDirection =
      technicalAction === driftDirection &&
      (technicalStrengthDirection === "WAIT" ||
        technicalStrengthDirection === driftDirection);
    const directionalLongNetAtr =
      driftDirection === "SELL"
        ? -Number(trendDrift.longNetAtr || 0)
        : Number(trendDrift.longNetAtr || 0);
    const directionalShortNetAtr =
      driftDirection === "SELL"
        ? -Number(trendDrift.shortNetAtr || 0)
        : Number(trendDrift.shortNetAtr || 0);
    const technicalAligned =
      technicalSameDirection &&
      (technicalStrong ||
        (Math.abs(technicalStrength) >= 1 &&
          trendDrift.confidenceBase >= 58 &&
          directionalLongNetAtr >= 1.70));
    const coreStrongAligned =
      String(request.core_direction || "WAIT").toUpperCase() === driftDirection &&
      clamp(Number(request.core_strength) || 0, 0, 100) >= 82;
    const flowStrongAligned =
      String(request.market_flow_direction || "WAIT").toUpperCase() === driftDirection &&
      clamp(Number(request.market_flow_strength) || 0, 0, 100) >= 82;
    const structureStrongAligned =
      structureMap?.direction === driftDirection &&
      Number(structureMap.confidenceBase || 0) >= 64;
    const channelBreakoutAligned =
      alignedChannelEdgeBreakout(channelMap, driftDirection, request);
    const channelEdgeStrongBreakout =
      channelMap?.edgeSignal?.direction === driftDirection &&
      String(channelMap.edgeSignal.type || "").toUpperCase().includes("BREAKOUT_CONTINUATION") &&
      clamp(Number(channelMap.edgeSignal.confidenceBase) || 0, 0, 100) >= 76;
    const strongDirectionalContext =
      rawPhoenixAligned &&
      technicalSameDirection &&
      coreStrongAligned &&
      flowStrongAligned &&
      trendDrift.confidenceBase >= 68 &&
      (
        channelBreakoutAligned ||
        channelEdgeStrongBreakout ||
        structureStrongAligned ||
        directionalLongNetAtr >= 2.2 ||
        directionalShortNetAtr >= 1.4
      );
    const weakModelOpposition =
      driftAgainst.matching.length >= 2 &&
      driftAgainst.strongest < 68;
    const heavyOpposition =
      (driftAgainst.matching.length >= 2 &&
        !(strongDirectionalContext && weakModelOpposition)) ||
      (driftAgainst.strongest >= 72 && !strongDirectionalContext);
    const flowStrongEnough =
      trendDrift.confidenceBase >= 60 ||
      trendDrift.volumeRatio >= 1.05 ||
      driftSupport.matching.length >= 1;
    const driftHasExternalConfirmation = driftSupport.matching.length >= 1;
    const driftHasMemoryConfirmation = directionHasMemorySupport(driftDirection);
    const driftRsi = Number(request.rsi) || 50;
    const driftOverextendedChase =
      (driftDirection === "SELL" && driftRsi <= 25) ||
      (driftDirection === "BUY" && driftRsi >= 75);
    const macroFlowPermission =
      macroAligned &&
      rawPhoenixAction !== driftOpposite &&
      (technicalAligned ||
        technicalSameDirection ||
        driftSupport.matching.length >= 1);

    if (
      ((rawPhoenixAligned && technicalAligned) || macroFlowPermission) &&
      flowStrongEnough &&
      !heavyOpposition &&
      (!memoryHardBlockEnabled || !directionHasHardBadMemory(driftDirection))
    ) {
      if (
        !driftHasExternalConfirmation &&
        (
          !driftHasMemoryConfirmation ||
          driftOverextendedChase
        )
      ) {
        return supervisorDecision({
          action: "WAIT",
          confidence: clamp(trendDrift.confidenceBase, 0, 68),
          reason:
            `WAIT TrendFlow sem confirmacao externa: ${trendDrift.reason} ` +
            `| confirma=TrendFlow apenas ` +
            `${strategyOnlyMode ? "memoria=OFF" : `memoria=${memoryAvgProfit.toFixed(2)}`} ` +
            `rsi=${driftRsi.toFixed(1)} ` +
            `${driftOverextendedChase ? "| evita perseguir movimento esticado" : ""}`,
          chronosAction: chronos.action,
          chronosConfidence: chronos.confidence,
          chronosLatencyMs: chronos.latency_ms,
          timesfmAction: timesfm.action,
          timesfmConfidence: timesfm.confidence,
          timesfmLatencyMs: timesfm.latency_ms,
          criticAction: critic.action,
          criticConfidence: critic.confidence,
          buyScore: 0,
          sellScore: 0,
          learning,
        });
      }
      const confidence = clamp(
        Math.max(
          trendDrift.confidenceBase,
          technicalStrong ? 58 : 0,
          driftSupport.strongest - 8
        ) - (driftAgainst.matching.length ? 6 : 0),
        48,
        76
      );
      return supervisorDecision({
        action: driftDirection,
        confidence,
        reason:
          `${trendDrift.reason} | Phoenix+tecnico alinhado ` +
          `${macroAligned ? "| macro a favor " : ""}` +
          `confirma=${driftSupport.matching
            .map((forecast) => forecast.name)
            .join("+") || "TrendFlow"} ` +
          `contra=${driftAgainst.matching
            .map((forecast) => forecast.name)
            .join("+") || "nenhum"} ` +
          `${strategyOnlyMode ? "memoria=OFF" : `memoria=${memoryAvgProfit.toFixed(2)}`}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: driftDirection === "BUY" ? confidence : 0,
        sellScore: driftDirection === "SELL" ? confidence : 0,
        learning,
      });
    }

    if (rawPhoenixAligned && technicalAligned && heavyOpposition) {
      return supervisorDecision({
        action: "WAIT",
        confidence: clamp(driftAgainst.strongest, 0, 70),
        reason:
          `WAIT TrendFlow bloqueado: ${trendDrift.reason} mas ` +
          `${driftAgainst.matching
            .map((forecast) => forecast.name)
            .join("+")} contra`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: 0,
        sellScore: 0,
        learning,
      });
    }
  }
  if (macroTrend) {
    const macroDirection = macroTrend.direction;
    const macroOpposite = oppositeOf(macroDirection);
    const macroSupport = consensusFor(macroDirection, 52);
    const macroAgainst = consensusFor(macroOpposite, 58);
    const technicalMacroAligned =
      technicalAction === macroDirection &&
      Math.abs(technicalStrength) >= 1 &&
      (technicalStrengthDirection === "WAIT" ||
        technicalStrengthDirection === macroDirection);
    const phoenixAllowsMacro =
      rawPhoenixAction === macroDirection ||
      rawPhoenixAction === "WAIT";
    const localAgainst =
      trendDrift &&
      trendDrift.direction !== macroDirection &&
      trendDrift.confidenceBase >= 58;
    const heavyMacroOpposition =
      macroAgainst.matching.length >= 2 ||
      macroAgainst.strongest >= 72;

    if (
      macroTrend.confidenceBase >= 66 &&
      phoenixAllowsMacro &&
      (technicalMacroAligned || macroSupport.matching.length >= 1) &&
      !localAgainst &&
      !heavyMacroOpposition &&
      (!memoryHardBlockEnabled || !directionHasHardBadMemory(macroDirection))
    ) {
      const confidence = clamp(
        Math.max(
          macroTrend.confidenceBase,
          technicalMacroAligned ? 58 : 0,
          macroSupport.strongest - 8
        ) - (macroAgainst.matching.length ? 6 : 0),
        48,
        78
      );
      return supervisorDecision({
        action: macroDirection,
        confidence,
        reason:
          `${macroTrend.reason} | tendencia clara de zoom ` +
          `confirma=${macroSupport.matching
            .map((forecast) => forecast.name)
            .join("+") || "MacroTrend"} ` +
          `contra=${macroAgainst.matching
            .map((forecast) => forecast.name)
            .join("+") || "nenhum"} ` +
          `Phoenix=${rawPhoenixAction} tecnico=${technicalAction}`,
        chronosAction: chronos.action,
        chronosConfidence: chronos.confidence,
        chronosLatencyMs: chronos.latency_ms,
        timesfmAction: timesfm.action,
        timesfmConfidence: timesfm.confidence,
        timesfmLatencyMs: timesfm.latency_ms,
        criticAction: critic.action,
        criticConfidence: critic.confidence,
        buyScore: macroDirection === "BUY" ? confidence : 0,
        sellScore: macroDirection === "SELL" ? confidence : 0,
        learning,
      });
    }
  }
  const strongTechnicalTrendCandidates = ["BUY", "SELL"]
    .map((direction) => {
      const support = consensusFor(direction, 55);
      const against = consensusFor(oppositeOf(direction), 58);
      const technicalStrongAligned =
        rawPhoenixAction === direction &&
        technicalAction === direction &&
        technicalStrong &&
        (technicalStrengthDirection === "WAIT" ||
          technicalStrengthDirection === direction);
      const legacyStrongProxy =
        !("technical_strength" in request) &&
        rawPhoenixAction === direction &&
        support.matching.length >= 2 &&
        support.average >= 68 &&
        support.strongest >= 75;
      const tooMuchOpposition =
        against.matching.length >= 2 &&
        against.average >= 65;
      return {
        direction,
        support,
        against,
        technicalStrongAligned,
        legacyStrongProxy,
        tooMuchOpposition,
      };
    })
    .filter(
      (candidate) =>
        (candidate.technicalStrongAligned || candidate.legacyStrongProxy) &&
        candidate.support.matching.length >= 2 &&
        candidate.support.average >= 60 &&
        candidate.support.strongest >= 63 &&
        !candidate.tooMuchOpposition &&
        (!memoryHardBlockEnabled || !directionHasHardBadMemory(candidate.direction))
    )
    .sort(
      (a, b) =>
        b.support.matching.length - a.support.matching.length ||
        b.support.average - a.support.average ||
        b.support.strongest - a.support.strongest
    );
  const strongTechnicalTrend = strongTechnicalTrendCandidates[0];
  if (strongTechnicalTrend) {
    const confidence = clamp(
      Math.max(
        strongTechnicalTrend.support.average,
        strongTechnicalTrend.support.strongest - 5,
        technicalStrong ? 58 : 50
      ),
      50,
      86
    );
    return supervisorDecision({
      action: strongTechnicalTrend.direction,
      confidence,
      reason:
        `TREND FORTE ${strongTechnicalTrend.direction}: tecnico=${technicalAction} ` +
        `forca=${technicalStrength} + ${strongTechnicalTrend.support.matching
          .map((forecast) => forecast.name)
          .join("+")} | ${strategyOnlyMode ? "memoria=OFF" : `memoria avg=${memoryAvgProfit.toFixed(2)} visitas=${memoryVisits} sem bloqueio duro`}`,
      chronosAction: chronos.action,
      chronosConfidence: chronos.confidence,
      chronosLatencyMs: chronos.latency_ms,
      timesfmAction: timesfm.action,
      timesfmConfidence: timesfm.confidence,
      timesfmLatencyMs: timesfm.latency_ms,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      buyScore: strongTechnicalTrend.direction === "BUY" ? confidence : 0,
      sellScore: strongTechnicalTrend.direction === "SELL" ? confidence : 0,
      learning,
    });
  }
  const fullConsensusCandidates = ["BUY", "SELL"]
    .map((direction) => strongAiConsensusFor(direction))
    .filter(
      (candidate) =>
        candidate &&
        phoenixAction === candidate.direction
    )
    .sort((a, b) => b.average - a.average || b.strongest - a.strongest);
  const fullConsensus = fullConsensusCandidates[0];
  if (fullConsensus) {
    return supervisorDecision({
      action: fullConsensus.direction,
      confidence: 100,
      reason: `AI FULL ${fullConsensus.direction}: Phoenix+Chronos+TimesFM+Llama alinhados | peso total`,
      chronosAction: chronos.action,
      chronosConfidence: chronos.confidence,
      chronosLatencyMs: chronos.latency_ms,
      timesfmAction: timesfm.action,
      timesfmConfidence: timesfm.confidence,
      timesfmLatencyMs: timesfm.latency_ms,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      buyScore: fullConsensus.direction === "BUY" ? 100 : 0,
      sellScore: fullConsensus.direction === "SELL" ? 100 : 0,
      learning,
    });
  }
  const threeAiChallengeCandidates = ["BUY", "SELL"]
    .map((direction) => strongAiConsensusFor(direction))
    .filter(
      (candidate) =>
        candidate &&
        phoenixAction !== candidate.direction
    )
    .sort((a, b) => b.average - a.average || b.strongest - a.strongest);
  const threeAiMemoryChallenge = threeAiChallengeCandidates[0];
  if (threeAiMemoryChallenge) {
    return supervisorDecision({
      action: threeAiMemoryChallenge.direction,
      confidence: clamp(
        Math.max(threeAiMemoryChallenge.average, threeAiMemoryChallenge.strongest - 5),
        45,
        85
      ),
      reason: `AI CHALLENGE ${threeAiMemoryChallenge.direction}: Chronos+TimesFM+Llama 3/3 fortes | Phoenix ${rawPhoenixAction}->${phoenixAction} | ${strategyOnlyMode ? "estrategia pura" : "memoria desafiada"}`,
      chronosAction: chronos.action,
      chronosConfidence: chronos.confidence,
      chronosLatencyMs: chronos.latency_ms,
      timesfmAction: timesfm.action,
      timesfmConfidence: timesfm.confidence,
      timesfmLatencyMs: timesfm.latency_ms,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      buyScore: threeAiMemoryChallenge.direction === "BUY" ? threeAiMemoryChallenge.average : 0,
      sellScore: threeAiMemoryChallenge.direction === "SELL" ? threeAiMemoryChallenge.average : 0,
      learning,
    });
  }
  const opposing = consensusFor(oppositeAction);
  const opposingForecasts = opposing.matching;
  const strongestOpposition = opposing.strongest;
  const oppositeStats =
    oppositeAction === "BUY" || oppositeAction === "SELL"
      ? directionStats(oppositeAction)
      : { key: "wait", q: 0, winRate: 0, trades: 0 };
  const phoenixStats =
    phoenixAction === "BUY" || phoenixAction === "SELL"
      ? directionStats(phoenixAction)
      : { key: "wait", q: 0, winRate: 0, trades: 0 };
  const overrideNeedsMemorySupport = memoryHardBlockEnabled;
  const overrideHasMemorySupport =
    lowSampleState || directionHasMemorySupport(oppositeAction, phoenixAction);
  const threeAiChallenge =
    oppositeAction !== "WAIT" ? strongAiConsensusFor(oppositeAction) : null;
  const canAiOverridePhoenix =
    !memoryTrusted &&
    ((opposingForecasts.length >= 2 &&
      strongestOpposition >= 70 &&
      (!memoryHardBlockEnabled || !directionHasBadMemory(oppositeAction)) &&
      (!overrideNeedsMemorySupport || overrideHasMemorySupport)) ||
      threeAiChallenge);
  if (canAiOverridePhoenix) {
    const challenge = threeAiChallenge || opposing;
    const avgOpposition = challenge.average;
    return supervisorDecision({
      action: oppositeAction,
      confidence: clamp(Math.max(avgOpposition, strongestOpposition - 5), 45, 85),
      reason: `${threeAiChallenge ? "AI CHALLENGE" : "AI OVERRIDE"} ${oppositeAction}: ${challenge.matching
        .map((forecast) => forecast.name)
        .join("+")} contra Phoenix ${rawPhoenixAction}->${phoenixAction} ${threeAiChallenge ? (strategyOnlyMode ? "3/3 IAs fortes" : "3/3 IAs fortes desafiam memoria") : (strategyOnlyMode ? "estrategia atual sem confirmacao do Phoenix" : "estado sem lucro confiavel")}`,
      chronosAction: chronos.action,
      chronosConfidence: chronos.confidence,
      chronosLatencyMs: chronos.latency_ms,
      timesfmAction: timesfm.action,
      timesfmConfidence: timesfm.confidence,
      timesfmLatencyMs: timesfm.latency_ms,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      buyScore: oppositeAction === "BUY" ? avgOpposition : 0,
      sellScore: oppositeAction === "SELL" ? avgOpposition : 0,
      learning,
    });
  }
  if (
    opposingForecasts.length >= 2 &&
    overrideNeedsMemorySupport &&
    !overrideHasMemorySupport &&
    !threeAiChallenge
  ) {
    return supervisorDecision({
      action: "WAIT",
      confidence: clamp(strongestOpposition, 0, 100),
      reason: `WAIT ${supervisorSymbol} override bloqueado: memoria nao apoia ${oppositeAction} (avg=${memoryAvgProfit.toFixed(2)}, q_${oppositeStats.key}=${oppositeStats.q.toFixed(2)}, q_${phoenixStats.key}=${phoenixStats.q.toFixed(2)}, wr_${oppositeStats.key}=${(oppositeStats.winRate * 100).toFixed(1)}%)`,
      chronosAction: chronos.action,
      chronosConfidence: chronos.confidence,
      chronosLatencyMs: chronos.latency_ms,
      timesfmAction: timesfm.action,
      timesfmConfidence: timesfm.confidence,
      timesfmLatencyMs: timesfm.latency_ms,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      buyScore: 0,
      sellScore: 0,
      learning,
    });
  }
  const aiFirstCandidates = [consensusFor("BUY"), consensusFor("SELL")]
    .filter(
      (candidate) =>
        candidate.matching.length >= 2 &&
        candidate.strongest >= 62 &&
        candidate.average >= 58 &&
        (!memoryHardBlockEnabled || !directionHasBadMemory(candidate.direction)) &&
        (
          !memoryHardBlockEnabled ||
          lowSampleState ||
          directionHasMemorySupport(candidate.direction)
        )
    )
    .sort(
      (a, b) =>
        b.matching.length - a.matching.length ||
        b.average - a.average ||
        b.strongest - a.strongest
    );
  const aiFirstCandidate = aiFirstCandidates[0];
  if (
    aiFirstCandidate &&
    (phoenixAction === "WAIT" || (lowSampleState && phoenixAction !== aiFirstCandidate.direction))
  ) {
    return supervisorDecision({
      action: aiFirstCandidate.direction,
      confidence: clamp(Math.max(aiFirstCandidate.average, aiFirstCandidate.strongest - 5), 45, 85),
      reason: `AI FIRST ${aiFirstCandidate.direction}: ${aiFirstCandidate.matching
        .map((forecast) => forecast.name)
        .join("+")} | Phoenix ${rawPhoenixAction}->${phoenixAction} | ${strategyOnlyMode ? "estrategia pura" : (lowSampleState ? "estado com pouca amostra" : "memoria apoia")}`,
      chronosAction: chronos.action,
      chronosConfidence: chronos.confidence,
      chronosLatencyMs: chronos.latency_ms,
      timesfmAction: timesfm.action,
      timesfmConfidence: timesfm.confidence,
      timesfmLatencyMs: timesfm.latency_ms,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      buyScore: aiFirstCandidate.direction === "BUY" ? aiFirstCandidate.average : 0,
      sellScore: aiFirstCandidate.direction === "SELL" ? aiFirstCandidate.average : 0,
      learning,
    });
  }
  if (opposingForecasts.length >= 2) {
    return supervisorDecision({
      action: "WAIT",
      confidence: clamp(strongestOpposition, 0, 100),
      reason: `WAIT veto: ${opposingForecasts
        .map((forecast) => forecast.name)
        .join("+")} contra Phoenix ${rawPhoenixAction}->${phoenixAction}`,
      chronosAction: chronos.action,
      chronosConfidence: chronos.confidence,
      chronosLatencyMs: chronos.latency_ms,
      timesfmAction: timesfm.action,
      timesfmConfidence: timesfm.confidence,
      timesfmLatencyMs: timesfm.latency_ms,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      buyScore: 0,
      sellScore: 0,
      learning,
    });
  }
  return supervisorDecision(buildCoreDecision());
}

async function evaluate(request) {
  const chronos = await getChronosForecast(request);
  const criticRequest = { ...request };
  // O critico deve ver o mesmo baseline usado pelo motor deterministico.
  const criticVolume = volumeStatsForRequest(request);
  criticRequest.volume_ratio = criticVolume.ratio;
  criticRequest.volume_ratio_mean = Number(criticVolume.ratioMean.toFixed(3));
  criticRequest.volume_ratio_median = Number(criticVolume.ratioMedian.toFixed(3));
  criticRequest.volume_zscore = Number(criticVolume.zScore.toFixed(2));
  criticRequest.volume_percentile = criticVolume.percentile;
  criticRequest.volume_baseline = criticVolume.baseline;
  delete criticRequest.closes_60;
  const prompt = [
    "You are the risk critic for a numeric Chronos market forecast.",
    "Use only the supplied numeric data. Do not invent indicators.",
    "Chronos is the primary directional decision. Check it against market structure.",
    "Return the same direction when it is reasonable.",
    "Return the opposite direction only with strong contradictory numeric evidence.",
    "Return WAIT when the forecast is directionless or the contradiction is severe.",
    "The spread is acceptable whenever spread_points is less than or equal to max_spread_points.",
    "Never describe an acceptable spread as excessive.",
    "Account balance and P/L are risk context only; never change market direction to recover losses.",
    "performance_stats summarizes up to the last 20 closed trades from the local CSV.",
    "performance_stats.trade_efficiency summarizes MFE/MAE execution quality; use it to explain risk quality, not to invent direction.",
    "Poor performance alone must never change BUY or SELL into WAIT.",
    "It may reduce confidence by at most 10 points, but market evidence must determine the action.",
    "Never reverse direction, increase confidence, or chase losses because of performance_stats.",
    "Use projected_high, projected_low, support and resistance when explaining available price room.",
    "market_regime is a deterministic classifier: TENDENCIA, LATERAL, EXPLOSAO or TRANSICAO.",
    "setup_type identifies continuation, pullback, breakout or range reversal.",
    "ADX, volume_ratio, signal_change_60_pct and confirmation_change_24_pct summarize wider context.",
    "timeframe identifies the signal timeframe; confirmation EMA fields represent its higher-timeframe filter.",
    "Evaluate the setup according to its regime instead of applying one generic rule to every market.",
    "technical_action and technical_score come from deterministic rules.",
    "Confirm the technical action when market structure supports it; oppose it only with strong contradictory evidence.",
    "Use WAIT when market evidence is conflicting, directionless, or confidence is below 60.",
    'Return only JSON: {"action":"BUY|SELL|WAIT","confidence":0-100,"reason":"short reason"}.',
    `CHRONOS_FORECAST=${JSON.stringify(chronos)}`,
    `MARKET_DATA=${JSON.stringify(criticRequest)}`,
  ].join("\n");

  const response = await fetch(`${OLLAMA_BASE_URL}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      prompt,
      stream: false,
      format: "json",
      options: {
        temperature: 0,
        num_predict: 100,
        num_ctx: 2048,
      },
    }),
  });
  if (!response.ok) throw new Error(`OLLAMA_HTTP_${response.status}`);
  const payload = await response.json();
  const critic = normalizeDecision(payload.response || "", request);
  if (chronos.action === "WAIT") {
    return {
      action: "WAIT",
      confidence: chronos.confidence,
      reason: `CHRONOS WAIT delta ${chronos.delta}; ${critic.reason}`,
      chronosAction: chronos.action,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      chronosLatencyMs: chronos.latency_ms,
    };
  }
  const criticOpposes =
    (critic.action === "BUY" || critic.action === "SELL") &&
    critic.action !== chronos.action &&
    critic.confidence >= 70;
  if (criticOpposes) {
    return {
      action: "WAIT",
      confidence: critic.confidence,
      reason: `LLAMA VETOU ${chronos.action}: ${critic.reason}`,
      chronosAction: chronos.action,
      criticAction: critic.action,
      criticConfidence: critic.confidence,
      chronosLatencyMs: chronos.latency_ms,
    };
  }
  const criticAgrees = critic.action === chronos.action;
  const confidence = criticAgrees
    ? chronos.confidence * 0.7 + critic.confidence * 0.3
    : Math.max(50, chronos.confidence - 5);
  return {
    action: chronos.action,
    confidence,
    reason: `CHRONOS ${chronos.action} ${chronos.projected_3} (${chronos.latency_ms}ms); LLAMA ${critic.action}`,
    chronosAction: chronos.action,
    criticAction: critic.action,
    criticConfidence: critic.confidence,
    chronosLatencyMs: chronos.latency_ms,
  };
}

async function processRequest(requestPath, evaluateRequest = evaluateSupervisor, timeoutMs = supervisorEvaluationTimeoutMs) {
  const fileName = path.basename(requestPath);
  if (busyFiles.has(fileName)) return;
  try {
    if (Date.now() - fs.statSync(requestPath).mtimeMs > 10 * 60 * 1000) return;
  } catch {
    return;
  }
  let request;
  try {
    request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
  } catch {
    return;
  }
  if (!request.id) return;
  // Entry quality is calculated inside the EA at execution time. Old snapshots in
  // request files can be stale and must not bias the central decision engine.
  request.entry_quality_score = 0;
  request.entry_quality_label = "SEM_SCORE";
  request.entry_quality_setup = "NENHUM";
  request.entry_quality_lot_mult = 1;
  const requestKey = requestProcessingKey(request);
  if (requestKey === lastRequestKeys.get(fileName)) return;
  const rawSymbol = String(request.symbol || "UNKNOWN");
  const safeSymbol = safeFileToken(rawSymbol);
  const supervisorStem = requestSupervisorStem(requestPath, request);
  const strategyId = String(request.strategy_id || "")
    .replace(/[^A-Za-z0-9_.-]/g, "_");
  if (strategyId !== "supervisor") return;
  request.performance_stats = readPerformanceStats(
    safeSymbol,
    request.account_login
  );

  let finalStatusMessage = null;
  const eaVersion = String(request.ea_version || "UNKNOWN");
  const versionStatus =
    compatibleEaVersions.has(eaVersion) ? "VERSION_OK" : "VERSION_MISMATCH";
  const activeBody = [
    `time=${new Date().toISOString()}`,
    `symbol=${rawSymbol}`,
    `account_login=${request.account_login || ""}`,
    `account_trade_mode=${request.account_trade_mode ?? ""}`,
    `ea_version=${eaVersion}`,
    `ea_revision=${request.ea_revision || "LEGACY"}`,
    `expected_ea_version=${officialEaVersion}`,
    `bridge_version=${bridgeVersion}`,
    `strategy_only_mode=${strategyOnlyMode ? "YES" : "NO"}`,
    `bridge_pid=${process.pid}`,
    `heartbeat_epoch=${lastHeartbeatState.epoch || 0}`,
    `version_status=${versionStatus}`,
    `request_id=${request.id}`,
    "",
  ].join("\n");
  const responseName = strategyId
    ? `response_${strategyId}_${supervisorStem}.txt`
    : `response_${supervisorStem}.txt`;
  const responsePath = path.join(commonRoot, responseName);
  const responsePaths = [responsePath];
  if (supervisorStem === safeSymbol && rawSymbol !== safeSymbol) {
    responsePaths.push(
      path.join(
        commonRoot,
        strategyId
          ? `response_${strategyId}_${rawSymbol}.txt`
          : `response_${rawSymbol}.txt`
      )
    );
  }
  const controller = new AbortController();
  const snapshotStillCurrent = () => {
    try {
      const current = JSON.parse(fs.readFileSync(requestPath, "utf8"));
      return requestProcessingKey(current) === requestKey;
    } catch {
      return false;
    }
  };
  busyFiles.add(fileName);
  try {
    writeAtomic(path.join(commonRoot, `active_supervisor_${supervisorStem}.txt`), activeBody);
    if (supervisorStem === safeSymbol && rawSymbol !== safeSymbol) {
      writeAtomic(path.join(commonRoot, `active_supervisor_${rawSymbol}.txt`), activeBody);
    }
    const problem = snapshotProblem(request);
    if (problem) throw new Error(problem);
    status(`ANALYZING_${request.id}`);
    const decision = await withTimeout(
      evaluateRequest(request, controller.signal),
      timeoutMs,
      () => ({
        action: "WAIT",
        confidence: 0,
        reason: `BRIDGE_TIMEOUT avaliacao passou de ${Math.round(timeoutMs / 1000)}s; aguardando proximo ciclo`,
        phoenixRawAction: request.phoenix_action || "WAIT",
        phoenixAction: "WAIT",
        technicalAction: request.technical_action || "WAIT",
        technicalStrength: request.technical_strength || 0,
        technicalStrong: false,
        chronosAction: "WAIT",
        chronosConfidence: 0,
        chronosLatencyMs: 0,
        timesfmAction: "WAIT",
        timesfmConfidence: 0,
        timesfmLatencyMs: 0,
        criticAction: "WAIT",
        criticConfidence: 0,
        centralEngine: "TIMEOUT_GUARD",
        centralBuyScore: 0,
        centralSellScore: 0,
        centralMargin: 0,
        centralReason: "avaliacao da ponte excedeu timeout",
        accountBalance: request.account_balance || 0,
        accountEquity: request.account_equity || 0,
        accountFreeMargin: request.account_free_margin || 0,
        accountMargin: request.account_margin || 0,
        accountMarginLevel: request.account_margin_level || 0,
        accountRiskReference: request.account_risk_reference || 0,
      })
    );
    controller.abort();
    if (!snapshotStillCurrent()) {
      finalStatusMessage = `SUPERSEDED_${request.id}`;
      return;
    }
    const expired = snapshotProblem(request);
    if (expired) throw new Error(expired);
    if (!["BUY", "SELL", "WAIT"].includes(decision.action) ||
        !Number.isFinite(decision.confidence) || decision.confidence < 0 || decision.confidence > 100) {
      throw new Error("INVALID_DECISION");
    }
    const finalDecisionSide = centralSide(decision.action);
    const centralBuyScore = Number(decision.centralBuyScore ?? decision.buyScore) || 0;
    const centralSellScore = Number(decision.centralSellScore ?? decision.sellScore) || 0;
    const responseEntryQualityScore =
      finalDecisionSide === "BUY"
        ? centralBuyScore
        : finalDecisionSide === "SELL"
          ? centralSellScore
          : Math.max(centralBuyScore, centralSellScore, Number(decision.confidence) || 0);
    const responseEntryQualityLabel =
      finalDecisionSide === "WAIT"
        ? "AGUARDANDO"
        : responseEntryQualityScore >= 75
          ? "FORTE"
          : responseEntryQualityScore >= 55
            ? "MEDIA"
            : "FRACA";
    const responseEntryQualitySetup =
      finalDecisionSide === "WAIT"
        ? "SEM_ENTRADA"
        : decision.trendContextRegime ||
          decision.centralEngine ||
          "MOTOR_CENTRAL";
    const responseEntryQualityLotMult =
      Number.isFinite(Number(decision.riskLotMult))
        ? Number(decision.riskLotMult)
        : request.entry_quality_lot_mult ?? 1;
    const phoenixEffectiveAction =
      decision.phoenixAction || request.phoenix_action || "WAIT";
    const decisionSource = strategyOnlyMode
      ? "ESTRATEGIA"
      : finalDecisionSide !== "WAIT" &&
        centralSide(phoenixEffectiveAction) !== finalDecisionSide
          ? "MOTOR_CENTRAL"
          : "PHOENIX_MEMORIA";
    const volumeInfo = volumeStatsForRequest(request);
    const responseBody = [
        `id=${request.id}`,
        `request_epoch=${request.request_epoch}`,
        `request_sequence=${request.request_sequence}`,
        `action=${decision.action}`,
        `confidence=${decision.confidence.toFixed(0)}`,
        `reason=${decision.reason}`,
        `official=true`,
        `version_status=${versionStatus}`,
        `ea_version=${eaVersion}`,
        `ea_revision=${request.ea_revision || "LEGACY"}`,
        `expected_ea_version=${officialEaVersion}`,
        `bridge_version=${bridgeVersion}`,
        `strategy_only_mode=${strategyOnlyMode ? "YES" : "NO"}`,
        `bridge_pid=${process.pid}`,
        `heartbeat_epoch=${lastHeartbeatState.epoch || 0}`,
        `response_epoch=${Math.floor(Date.now() / 1000)}`,
        `account_login=${request.account_login || ""}`,
        `account_trade_mode=${request.account_trade_mode ?? ""}`,
        `engine=${strategyId === "supervisor" ? "PHOENIX_CHRONOS_TIMESFM_LLAMA" : "CHRONOS_LLAMA"}`,
        `volume_ratio=${volumeInfo.ratio.toFixed(3)}`,
        `volume_ratio_mean=${volumeInfo.ratioMean.toFixed(3)}`,
        `volume_ratio_median=${volumeInfo.ratioMedian.toFixed(3)}`,
        `volume_ratio_trimmed=${volumeInfo.ratioTrimmed.toFixed(3)}`,
        `volume_baseline=${volumeInfo.baseline}`,
        `volume_zscore=${volumeInfo.zScore.toFixed(2)}`,
        `volume_percentile=${volumeInfo.percentile}`,
        `asset_profile=${decision.assetProfile || assetProfileFor(request.symbol).id}`,
        `phoenix_raw_action=${decision.phoenixRawAction || request.phoenix_action || "WAIT"}`,
        `phoenix_effective_action=${phoenixEffectiveAction}`,
        `decision_source=${decisionSource}`,
        `technical_action=${decision.technicalAction || request.technical_action || "WAIT"}`,
        `technical_strength=${decision.technicalStrength ?? request.technical_strength ?? 0}`,
        `technical_strong=${decision.technicalStrong ? "YES" : "NO"}`,
        `trend_context_direction=${decision.trendContextDirection || "WAIT"}`,
        `trend_context_regime=${decision.trendContextRegime || "INDEFINIDO"}`,
        `trend_context_confidence=${decision.trendContextConfidence || 0}`,
        `trend_context_buy_score=${decision.trendContextBuyScore || 0}`,
        `trend_context_sell_score=${decision.trendContextSellScore || 0}`,
        `trend_context_margin=${decision.trendContextMargin || 0}`,
        `trend_context_reason=${decision.trendContextReason || ""}`,
        `trendflow_action=${decision.trendFlowAction || "WAIT"}`,
        `trendflow_confidence=${decision.trendFlowConfidence || 0}`,
        `trendflow_reason=${decision.trendFlowReason || ""}`,
        `macrotrend_action=${decision.macroTrendAction || "WAIT"}`,
        `macrotrend_confidence=${decision.macroTrendConfidence || 0}`,
        `macrotrend_reason=${decision.macroTrendReason || ""}`,
        `core_trend_label=${decision.coreTrendLabel || request.core_trend_label || "UNKNOWN"}`,
        `core_direction=${decision.coreTrendDirection || request.core_direction || "WAIT"}`,
        `core_strength=${decision.coreTrendStrength ?? request.core_strength ?? 0}`,
        `core_structure=${decision.coreTrendStructure || request.core_structure || ""}`,
        `market_flow_direction=${decision.marketFlowDirection || request.market_flow_direction || "WAIT"}`,
        `market_flow_strength=${decision.marketFlowStrength ?? request.market_flow_strength ?? 0}`,
        `market_flow_label=${decision.marketFlowLabel || request.market_flow_label || ""}`,
        `market_flow_reason=${decision.marketFlowReason || request.market_flow_reason || ""}`,
        `structure_map_label=${decision.structureMapLabel || ""}`,
        `structure_map_direction=${decision.structureMapDirection || "WAIT"}`,
        `structure_map_reason=${decision.structureMapReason || ""}`,
        `channel_map_label=${decision.channelMapLabel || ""}`,
        `channel_map_direction=${decision.channelMapDirection || "WAIT"}`,
        `channel_map_confidence=${decision.channelMapConfidence || 0}`,
        `channel_map_position=${decision.channelMapPosition || 0}`,
        `channel_map_reason=${decision.channelMapReason || ""}`,
        `channel_edge_direction=${decision.channelEdgeDirection || "WAIT"}`,
        `channel_edge_type=${decision.channelEdgeType || ""}`,
        `channel_edge_edge=${decision.channelEdgeEdge || ""}`,
        `channel_edge_confidence=${decision.channelEdgeConfidence || 0}`,
        `channel_edge_reason=${decision.channelEdgeReason || ""}`,
        `early_trend_action=${decision.earlyTrendAction || "WAIT"}`,
        `early_trend_confidence=${decision.earlyTrendConfidence || 0}`,
        `early_trend_reason=${decision.earlyTrendReason || ""}`,
        `entry_quality_score=${responseEntryQualityScore.toFixed(1)}`,
        `entry_quality_label=${responseEntryQualityLabel}`,
        `entry_quality_setup=${responseEntryQualitySetup}`,
        `entry_quality_lot_mult=${responseEntryQualityLotMult}`,
        `phoenix_memory_support=${decision.phoenixMemorySupport ? "YES" : "NO"}`,
        `memory_trusted=${decision.memoryTrusted ? "YES" : "NO"}`,
        `memory_note=${decision.memoryNote || ""}`,
        `borrowed_memory_source=${decision.borrowedMemorySource || ""}`,
        `borrowed_memory_states=${decision.borrowedMemoryStates || 0}`,
        `borrowed_memory_source_trades=${decision.borrowedMemorySourceTrades || 0}`,
        `borrowed_memory_current_state_visits=${decision.borrowedMemoryCurrentStateVisits || 0}`,
        `borrowed_memory_current_state_avg=${decision.borrowedMemoryCurrentStateAvg || 0}`,
        `market_structure=${decision.marketStructure || ""}`,
        `position_open=${decision.positionOpen ? "YES" : "NO"}`,
        `position_direction=${decision.positionDirection || "NONE"}`,
        `position_lot=${decision.positionLot || 0}`,
        `position_entry=${decision.positionEntry || 0}`,
        `position_stop=${decision.positionStop || 0}`,
        `position_target=${decision.positionTarget || 0}`,
        `position_profit=${decision.positionProfit || 0}`,
        `position_points=${decision.positionPoints || 0}`,
        `position_age_minutes=${decision.positionAgeMinutes || 0}`,
        `position_advice=${decision.positionAdvice || ""}`,
        `account_balance=${decision.accountBalance || request.account_balance || 0}`,
        `account_equity=${decision.accountEquity || request.account_equity || 0}`,
        `account_free_margin=${decision.accountFreeMargin || request.account_free_margin || 0}`,
        `account_margin=${decision.accountMargin || request.account_margin || 0}`,
        `account_margin_level=${decision.accountMarginLevel || request.account_margin_level || 0}`,
        `account_risk_reference=${decision.accountRiskReference || request.account_risk_reference || 0}`,
        `account_open_drawdown_pct=${decision.accountOpenDrawdownPct || request.account_open_drawdown_pct || 0}`,
        `account_daily_drawdown_pct=${decision.accountDailyDrawdownPct || request.account_daily_drawdown_pct || 0}`,
        `risk_lot_mult=${decision.riskLotMult ?? 1}`,
        `risk_level=${decision.riskLevel || ""}`,
        `risk_context=${decision.riskContext || ""}`,
        `chronos_action=${decision.chronosAction || "WAIT"}`,
        `forecast_context_build=${decision.forecastContextBuild || ""}`,
        `entry_gate_build=${request.entry_chase_gate?.build || ""}`,
        `entry_block_code=${decision.entryBlockCode || ""}`,
        `entry_blocked_side=${decision.entryBlockedSide || ""}`,
        `entry_price_build=20261007_BREAKOUT_PRICE`,
        `entry_price_enabled=${decision.breakoutEntryPrice?.enabled ? "YES" : "NO"}`,
        `entry_price_side=${decision.breakoutEntryPrice?.side || "WAIT"}`,
        `entry_price_reference=${decision.breakoutEntryPrice?.reference || 0}`,
        `entry_price_atr=${decision.breakoutEntryPrice?.atr || 0}`,
        `entry_price_max_distance_atr=${decision.breakoutEntryPrice?.maximumDistanceAtr || 0}`,
        `entry_transition_authorized=${decision.entryTransitionAuthorized ? "YES" : "NO"}`,
        `entry_transition_mode=${decision.entryTransitionMode || "NONE"}`,
        `entry_swing_continuation_authorized=${decision.entrySwingContinuationAuthorized ? "YES" : "NO"}`,
        `entry_swing_continuation_mode=${decision.entrySwingContinuationMode || "NONE"}`,
        `decision_build=20260926_ENTRY_DIAGNOSTICS`,
        `breakout_gate_build=${request.entry_breakout_gate?.build || ""}`,
        `entry_block_summary=${decision.entryBlockSummary || ""}`,
        `entry_diagnostics=${JSON.stringify(decision.entryDiagnostics || { scope: "NOT_EVALUATED" })}`,
        `chronos_entry_action=${decision.chronosEntryAction || decision.chronosAction || "WAIT"}`,
        `chronos_entry_role=${decision.chronosEntryRole || "RAW"}`,
        `timesfm_entry_action=${decision.timesfmEntryAction || decision.timesfmAction || "WAIT"}`,
        `timesfm_entry_role=${decision.timesfmEntryRole || "RAW"}`,
        `llama_action=${decision.criticAction || "WAIT"}`,
        `llama_confidence=${decision.criticConfidence || 0}`,
        `chronos_latency_ms=${decision.chronosLatencyMs || 0}`,
        `chronos_confidence=${decision.chronosConfidence || 0}`,
        `timesfm_action=${decision.timesfmAction || "WAIT"}`,
        `timesfm_confidence=${decision.timesfmConfidence || 0}`,
        `timesfm_latency_ms=${decision.timesfmLatencyMs || 0}`,
        `chronos_factor=${decision.learning?.chronos?.factor || 1}`,
        `chronos_accuracy=${decision.learning?.chronos?.accuracy || 0}`,
        `chronos_bias=${decision.learning?.chronos?.bias || "NONE"}`,
        `timesfm_factor=${decision.learning?.timesfm?.factor || 1}`,
        `timesfm_accuracy=${decision.learning?.timesfm?.accuracy || 0}`,
        `timesfm_bias=${decision.learning?.timesfm?.bias || "NONE"}`,
        `llama_factor=${decision.learning?.llama?.factor || 1}`,
        `llama_accuracy=${decision.learning?.llama?.accuracy || 0}`,
        `llama_bias=${decision.learning?.llama?.bias || "NONE"}`,
        `learning_sources=${(decision.learning?.sourceSymbols || []).join(",")}`,
        `learning_sample_records=${decision.learning?.sampleRecords || 0}`,
        `trade_efficiency_records=${request.performance_stats?.trade_efficiency?.efficiency_records || 0}`,
        `trade_efficiency_avg_mfe_r=${request.performance_stats?.trade_efficiency?.avg_mfe_r || 0}`,
        `trade_efficiency_avg_mae_r=${request.performance_stats?.trade_efficiency?.avg_mae_r || 0}`,
        `trade_efficiency_avg_giveback_r=${request.performance_stats?.trade_efficiency?.avg_giveback_r || 0}`,
        `trade_efficiency_clean_wins=${request.performance_stats?.trade_efficiency?.clean_wins || 0}`,
        `trade_efficiency_gave_back_profit=${request.performance_stats?.trade_efficiency?.gave_back_profit || 0}`,
        `trade_efficiency_bad_direction_losses=${request.performance_stats?.trade_efficiency?.bad_direction_losses || 0}`,
        `decision_engine=${decision.centralEngine || ""}`,
        `central_buy_score=${decision.centralBuyScore ?? decision.buyScore ?? 0}`,
        `central_sell_score=${decision.centralSellScore ?? decision.sellScore ?? 0}`,
        `central_margin=${decision.centralMargin ?? 0}`,
        `central_reason=${decision.centralReason ?? ""}`,
        `buy_score=${decision.buyScore ?? 0}`,
        `sell_score=${decision.sellScore ?? 0}`,
        `time=${new Date().toISOString()}`,
        "",
      ].join("\n");
    for (const targetResponsePath of responsePaths) {
      writeAtomic(targetResponsePath, responseBody);
    }
    lastRequestKeys.set(fileName, requestKey);
    lastDecisionIso = new Date().toISOString();
    recordDecision(commonRoot, request, decision, bridgeVersion);
    lastDecisionSummary = `${supervisorStem}_${decision.action}_${versionStatus}`;
    finalStatusMessage = `READY_${request.id}_${decision.action}_${versionStatus}`;
  } catch (error) {
    try {
      if (!snapshotStillCurrent()) {
        finalStatusMessage = `SUPERSEDED_${request.id}`;
        return;
      }
      const safeReason = String(error.message).replace(/[\r\n=]/g, " ");
      const errorPositionOpen =
        request.position_open === true ||
        String(request.position_open || "").trim().toLowerCase() === "true";
      const errorResponseBody = [
          `id=${request.id}`,
          `request_epoch=${request.request_epoch || 0}`,
          `request_sequence=${request.request_sequence || 0}`,
          `action=WAIT`,
          `confidence=0`,
          `reason=${safeReason}`,
          `official=true`,
          `version_status=${versionStatus}`,
          `ea_version=${eaVersion}`,
          `ea_revision=${request.ea_revision || "LEGACY"}`,
          `expected_ea_version=${officialEaVersion}`,
          `bridge_version=${bridgeVersion}`,
          `strategy_only_mode=${strategyOnlyMode ? "YES" : "NO"}`,
          `bridge_pid=${process.pid}`,
          `heartbeat_epoch=${lastHeartbeatState.epoch || 0}`,
          `response_epoch=${Math.floor(Date.now() / 1000)}`,
          `account_login=${request.account_login || ""}`,
          `account_trade_mode=${request.account_trade_mode ?? ""}`,
          `engine=${strategyId === "supervisor" ? "PHOENIX_CHRONOS_TIMESFM_LLAMA" : "CHRONOS_LLAMA"}`,
          `asset_profile=${assetProfileFor(request.symbol).id}`,
          `phoenix_raw_action=${request.phoenix_action || "WAIT"}`,
          `phoenix_effective_action=WAIT`,
          `phoenix_memory_support=NO`,
          `memory_trusted=NO`,
          `memory_note=`,
          `position_open=${errorPositionOpen ? "YES" : "NO"}`,
          `position_direction=${request.position_direction || "NONE"}`,
          `position_lot=${request.position_lot || 0}`,
          `position_entry=${request.position_entry || 0}`,
          `position_stop=${request.position_stop || 0}`,
          `position_target=${request.position_target || 0}`,
          `position_profit=${request.position_profit || 0}`,
          `position_points=${request.position_points || 0}`,
          `position_age_minutes=${request.position_age_minutes || 0}`,
          `position_advice=`,
          `account_balance=${request.account_balance || 0}`,
          `account_equity=${request.account_equity || 0}`,
          `account_free_margin=${request.account_free_margin || 0}`,
          `account_margin=${request.account_margin || 0}`,
          `account_margin_level=${request.account_margin_level || 0}`,
          `account_risk_reference=${request.account_risk_reference || 0}`,
          `account_open_drawdown_pct=${request.account_open_drawdown_pct || 0}`,
          `account_daily_drawdown_pct=${request.account_daily_drawdown_pct || 0}`,
          `risk_lot_mult=1`,
          `risk_level=`,
          `risk_context=`,
          `chronos_action=WAIT`,
          `llama_action=WAIT`,
          `llama_confidence=0`,
          `chronos_latency_ms=0`,
          `chronos_confidence=0`,
          `timesfm_action=WAIT`,
          `timesfm_confidence=0`,
          `timesfm_latency_ms=0`,
          `decision_engine=`,
          `central_buy_score=0`,
          `central_sell_score=0`,
          `central_margin=0`,
          `central_reason=`,
          `buy_score=0`,
          `sell_score=0`,
          `time=${new Date().toISOString()}`,
          "",
        ].join("\n");
      for (const targetResponsePath of responsePaths) {
        writeAtomic(targetResponsePath, errorResponseBody);
      }
      finalStatusMessage = `ERROR_${safeReason}`;
    } catch {}
  } finally {
    controller.abort();
    busyFiles.delete(fileName);
    if (finalStatusMessage) {
      try {
        status(finalStatusMessage);
      } catch {}
    }
  }
}

async function poll() {
  lastPollIso = new Date().toISOString();
  const requests = fs
    .readdirSync(commonRoot)
    .filter((name) => name.startsWith("request_supervisor_") && name.endsWith(".json"));
  await Promise.all(requests.map((name) => processRequest(path.join(commonRoot, name))));
  await notifyExecutions();
}

// Importing the engine for offline regression tests must not start services or touch live files.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.mkdirSync(commonRoot, { recursive: true });
  acquireSingleInstanceLock();
  process.on("exit", releaseSingleInstanceLock);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => { releaseSingleInstanceLock(); process.exit(0); });
  }
  cleanupLegacyBridgeFiles();
  status("STARTED");
  console.log(`AI trader bridge running with ${model}`);
  const reportError = (prefix, error) => {
    console.error(`${prefix}: ${error.message}`);
    try { status(`${prefix}_${String(error.message).replace(/[\r\n=]/g, " ")}`); } catch {}
  };
  const heartbeat = () => writeHeartbeat().catch((error) => reportError("HEARTBEAT_ERROR", error));
  heartbeat();
  setInterval(heartbeat, 5000);
  // Per-file busy locks allow BTC to refresh while another model/symbol is slow.
  setInterval(() => { poll().catch((error) => reportError("POLL_ERROR", error)); }, 500);
}

export { processRequest, evaluateSupervisor, channelMapStateKey, stabilizeChannelMap,
  snapshotProblem, requestProcessingKey, criticContext, validateForecast, boolish,
  localTrendEntryRequest, validLocalTrendContext,
  openLossCapMoneyForRequest, preserveBtcImpulseWait, preserveOfficialAssetImpulseWait,
  buildTrendContext, requestDirectionalPathQuality, channelEntryConflictAssessment,
  detectChannelMap, detectBreakoutContinuation };

