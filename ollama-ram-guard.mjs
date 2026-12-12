/**
 * ollama-ram-guard.mjs - guarda de RAM do runner do Ollama
 *
 * 2026-11-06: substitui a tarefa agendada do Windows "Phoenix - Ollama RAM Guard".
 * Roda DENTRO do processo do painel (importado por painel-raciocinio.mjs), entao:
 *   - nao abre janela nenhuma;
 *   - nao existe tarefa agendada;
 *   - so age enquanto o robo esta de pe.
 *
 * Condicoes para agir (todas verdadeiras):
 *   1. heartbeat da ponte fresco (< 90s);
 *   2. bridge_ok=YES;
 *   3. active_requests=0 (conferido duas vezes, com 3s de intervalo);
 *   4. nenhuma posicao aberta nos execution_supervisor_*.txt;
 *   5. llama-server acima do limite de RAM (padrao 1600 MB).
 *
 * Quando age: descarrega o modelo (keep_alive=0) e faz uma chamada minima para
 * reaquecer, devolvendo a RAM sem derrubar a ponte. Nao toca em MT5, EA,
 * posicoes, escala nem na logica de trading.
 *
 * Uso manual (teste):
 *   node ollama-ram-guard.mjs --once --dry-run
 *   node ollama-ram-guard.mjs --once --limit-mb=1 --dry-run
 *   node ollama-ram-guard.mjs                (laco continuo avulso)
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const THIS_FILE = fileURLToPath(import.meta.url);
const ROOT = path.dirname(THIS_FILE);
const IS_MAIN = Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === THIS_FILE.toLowerCase();

const AI_DIR = path.join(
  process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
  "MetaQuotes", "Terminal", "Common", "Files", "AI_Trader"
);
const HEARTBEAT = path.join(AI_DIR, "bridge-heartbeat.txt");
const LOG_FILE = path.join(ROOT, "ollama-ram-guard.log");
const PID_FILE = path.join(ROOT, "ollama-ram-guard.pid");

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(`--${name}`);
const argValue = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const DRY_RUN = hasFlag("dry-run") || process.env.PHOENIX_GUARD_DRY_RUN === "1";
const ONCE = hasFlag("once");
const LIMIT_MB = Math.max(100, Number(argValue("limit-mb", process.env.PHOENIX_GUARD_LIMIT_MB || 1600)) || 1600);
const INTERVAL_MS = Math.max(60_000, Number(argValue("interval-ms", process.env.PHOENIX_GUARD_INTERVAL_MS || 600_000)) || 600_000);
const MODEL = String(argValue("model", process.env.PHOENIX_GUARD_MODEL || "llama3.2:latest"));
const OLLAMA_URL = String(process.env.PHOENIX_OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const HB_MAX_AGE_S = Math.max(30, Number(process.env.PHOENIX_GUARD_HB_MAX_AGE_S || 90) || 90);

/* ------------------------------------------------------------------ util */

function ts() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
         `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function log(msg) {
  const line = `[${ts()}] ${msg}`;
  try { fs.appendFileSync(LOG_FILE, line + "\n", "utf8"); } catch {}
  try { console.log(line); } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readHeartbeat() {
  try {
    const st = fs.statSync(HEARTBEAT);
    const txt = fs.readFileSync(HEARTBEAT, "utf8");
    const kv = {};
    for (const raw of txt.split(/\r?\n/)) {
      const i = raw.indexOf("=");
      if (i > 0) kv[raw.slice(0, i).trim()] = raw.slice(i + 1).trim();
    }
    return { ageS: Math.round((Date.now() - st.mtimeMs) / 1000), kv };
  } catch {
    return null;
  }
}

/** Retorna o nome do arquivo supervisor com posicao aberta, ou null. */
function openPositionFile() {
  try {
    const arquivos = fs.readdirSync(AI_DIR).filter((f) => /^execution_supervisor_.*\.txt$/i.test(f));
    for (const nome of arquivos) {
      let txt = "";
      try { txt = fs.readFileSync(path.join(AI_DIR, nome), "utf8"); } catch { continue; }

      const ops = txt.match(/^open_positions_symbol=(\d+)\s*$/m);
      if (ops && Number(ops[1]) > 0) return nome;

      const src = txt.match(/^position_source=(.*)$/m);
      if (src && src[1].trim() && src[1].trim().toUpperCase() !== "NONE") return nome;

      const lot = txt.match(/^lot=([0-9]+(?:[.,][0-9]+)?)\s*$/m);
      if (lot && Number(lot[1].replace(",", ".")) > 0) return nome;
    }
  } catch {}
  return null;
}

/** Runner do Ollama (llama-server) — leitura de RSS por plataforma. */
function getRunner() {
  // 2026-11-19: no Linux o llama-server corre como utilizador "ollama", por isso
  // nao ha PowerShell nenhum para consultar. Leu-se o RSS direto do "ps".
  if (process.platform === "linux") {
    return new Promise((resolve) => {
      execFile("ps", ["-eo", "pid=,rss=,comm="], { timeout: 10_000 }, (err, stdout) => {
        if (err) return resolve(null);
        let best = null;
        for (const line of String(stdout || "").split(/\r?\n/)) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
          if (!m) continue;
          if (path.basename(m[3].trim()) !== "llama-server") continue;
          const pid = Number(m[1]);
          const mb = Math.round(Number(m[2]) / 1024);
          if (!Number.isFinite(pid) || !Number.isFinite(mb)) continue;
          if (!best || mb > best.mb) best = { pid, mb };
        }
        resolve(best);
      });
    });
  }
  return new Promise((resolve) => {
    const ps =
      "Get-CimInstance Win32_Process -Filter \"Name='llama-server.exe'\" | " +
      "Select-Object -First 1 | ForEach-Object { '{0}|{1}' -f $_.ProcessId, [int]($_.WorkingSetSize/1MB) }";
    const encoded = Buffer.from(ps, "utf16le").toString("base64");
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: 20_000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const line = String(stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
        if (!line) return resolve(null);
        const [pidTxt, mbTxt] = line.split("|");
        const pid = Number(pidTxt);
        const mb = Number(mbTxt);
        if (!Number.isFinite(pid) || !Number.isFinite(mb)) return resolve(null);
        resolve({ pid, mb });
      }
    );
  });
}

async function ollamaGenerate(body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function waitRunnerGone(maxMs) {
  const inicio = Date.now();
  while (Date.now() - inicio < maxMs) {
    const r = await getRunner();
    if (!r) return true;
    await sleep(1000);
  }
  return false;
}

/* ----------------------------------------------------------------- check */

async function runCheck({ quiet = false } = {}) {
  const hb = readHeartbeat();
  if (!hb) {
    log("ponte sem heartbeat - guarda inativo (robo parado?)");
    return { acted: false, reason: "sem_heartbeat" };
  }
  if (hb.ageS > HB_MAX_AGE_S) {
    log(`heartbeat com ${hb.ageS}s (limite ${HB_MAX_AGE_S}s) - guarda inativo`);
    return { acted: false, reason: "heartbeat_velho" };
  }
  if (String(hb.kv.bridge_ok || "").toUpperCase() !== "YES") {
    log(`bridge_ok=${hb.kv.bridge_ok || "?"} - guarda inativo`);
    return { acted: false, reason: "ponte_nao_ok" };
  }

  const runner = await getRunner();
  if (!runner) {
    if (!quiet || DRY_RUN) log("nenhum llama-server ativo - nada a fazer");
    return { acted: false, reason: "sem_runner" };
  }
  if (runner.mb < LIMIT_MB) {
    if (DRY_RUN) log(`dry-run: runner PID ${runner.pid} com ${runner.mb} MB < limite ${LIMIT_MB} MB - nada a fazer`);
    return { acted: false, reason: "abaixo_do_limite", mb: runner.mb };
  }

  const active = String(hb.kv.active_requests ?? "").trim();
  const pos = openPositionFile();
  log(
    `runner PID ${runner.pid} com ${runner.mb} MB >= limite ${LIMIT_MB} MB | ` +
    `bridge_ok=${hb.kv.bridge_ok} active_requests=${active || "?"} ` +
    `posicao_aberta=${pos ? `SIM (${pos})` : "NAO"}`
  );

  if (active !== "0") { log("ha requisicoes ativas - adiando"); return { acted: false, reason: "requisicoes_ativas" }; }
  if (pos) { log("ha posicao aberta - adiando"); return { acted: false, reason: "posicao_aberta" }; }

  if (DRY_RUN) {
    log("dry-run: condicoes atendidas; descarregaria o modelo agora");
    return { acted: false, reason: "dry_run" };
  }

  // Segunda checagem: reduz a chance de pegar uma inferencia no meio.
  await sleep(3000);
  const hb2 = readHeartbeat();
  if (!hb2 || String(hb2.kv.active_requests ?? "").trim() !== "0") {
    log(`requisicoes ativas na segunda checagem (${hb2?.kv?.active_requests ?? "?"}) - adiando`);
    return { acted: false, reason: "requisicoes_ativas_2" };
  }
  if (openPositionFile()) {
    log("posicao aberta na segunda checagem - adiando");
    return { acted: false, reason: "posicao_aberta_2" };
  }

  const antes = runner.mb;
  log("descarregando o modelo para limpar a RAM...");
  try {
    await ollamaGenerate({ model: MODEL, keep_alive: 0 }, 30_000);
  } catch (e) {
    log(`aviso: falha ao descarregar (${e?.message || e}); tentando de novo...`);
  }

  let saiu = await waitRunnerGone(12_000);
  if (!saiu) {
    log("runner ainda vivo; tentando novamente...");
    try {
      await ollamaGenerate({ model: MODEL, keep_alive: 0 }, 30_000);
    } catch (e) {
      log(`aviso: segunda tentativa falhou (${e?.message || e})`);
    }
    saiu = await waitRunnerGone(12_000);
  }
  if (!saiu) {
    log("nao foi possivel descarregar o runner - abortando");
    return { acted: false, reason: "runner_preso" };
  }

  log("runner descarregado; aquecendo o modelo...");
  try {
    await ollamaGenerate(
      { model: MODEL, prompt: "ok", stream: false, options: { num_predict: 1 } },
      90_000
    );
  } catch (e) {
    log(`aviso: aquecimento falhou (${e?.message || e}); a ponte recarrega na proxima chamada`);
  }

  await sleep(2000);
  const depois = await getRunner();
  if (depois) {
    log(`runner recarregado: PID ${depois.pid} | antes=${antes} MB depois=${depois.mb} MB | liberado=${antes - depois.mb} MB`);
  } else {
    log("modelo aquecido, mas o runner ainda nao apareceu; a ponte recarrega na proxima chamada");
  }
  lastAction = { em: new Date().toISOString(), beforeMb: antes, afterMb: depois?.mb ?? null };
  snapshotCache = { at: 0, value: null };
  return { acted: true, beforeMb: antes, afterMb: depois?.mb ?? null };
}

/* ------------------------------------------------------------------ lock */

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function acquireLock() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
    if (pid && pid !== process.pid && pidAlive(pid)) return false;
  } catch {}
  try { fs.writeFileSync(PID_FILE, String(process.pid), "utf8"); } catch {}
  return true;
}

function releaseLock() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
    if (pid === process.pid) fs.unlinkSync(PID_FILE);
  } catch {}
}

/* ------------------------------------------------------------- interface */

let guardTimer = null;
let guardRunning = false;
let guardStartedAt = 0;
let lastAction = null;
let snapshotCache = { at: 0, value: null };

export function startOllamaRamGuard() {
  if (process.env.PHOENIX_GUARD_DISABLED === "1") {
    log("guarda desabilitado por PHOENIX_GUARD_DISABLED=1");
    return;
  }
  if (guardTimer) return;
  if (!acquireLock()) {
    log("outro guarda ja esta ativo - nao iniciando outro");
    return;
  }

  guardStartedAt = Date.now();
  log(
    `guarda de RAM do Ollama ativo | limite=${LIMIT_MB} MB | ` +
    `intervalo=${Math.round(INTERVAL_MS / 60_000)} min | modelo=${MODEL}`
  );

  const tick = async () => {
    if (guardRunning) return;
    guardRunning = true;
    try {
      const hb = readHeartbeat();
      const saudavel = Boolean(hb) && hb.ageS <= HB_MAX_AGE_S &&
        String(hb.kv.bridge_ok || "").toUpperCase() === "YES";
      await runCheck({ quiet: saudavel });
    } catch (e) {
      log(`erro inesperado: ${e?.stack || e?.message || e}`);
    } finally {
      guardRunning = false;
    }
  };

  // Primeira checagem 60s depois da subida; depois a cada intervalo.
  const first = setTimeout(tick, 60_000);
  if (typeof first.unref === "function") first.unref();
  guardTimer = setInterval(tick, INTERVAL_MS);
  if (typeof guardTimer.unref === "function") guardTimer.unref();

  const limpar = () => releaseLock();
  process.once("exit", limpar);
  process.once("SIGINT", () => { limpar(); process.exit(0); });
  process.once("SIGTERM", () => { limpar(); process.exit(0); });
}

export function stopOllamaRamGuard() {
  if (guardTimer) {
    clearInterval(guardTimer);
    guardTimer = null;
  }
  releaseLock();
}

export function ollamaRamGuardStatus() {
  return {
    ativo: Boolean(guardTimer),
    rodandoAgora: guardRunning,
    desde: guardStartedAt ? new Date(guardStartedAt).toISOString() : null,
    limiteMb: LIMIT_MB,
    intervaloMin: Math.round(INTERVAL_MS / 60_000),
    modelo: MODEL,
    dryRun: DRY_RUN,
    ultimaAcao: lastAction
  };
}

/**
 * Estado atual para o painel. Faz no maximo uma leitura de processo a cada 8s,
 * para varias abas nao dispararem PowerShell sem necessidade.
 */
export async function ollamaRamGuardSnapshot() {
  const agora = Date.now();
  if (snapshotCache.value && agora - snapshotCache.at < 8000) return snapshotCache.value;

  const status = ollamaRamGuardStatus();
  const hb = readHeartbeat();
  const runner = await getRunner();

  const ponteOk = Boolean(hb) && hb.ageS <= HB_MAX_AGE_S &&
    String(hb.kv.bridge_ok || "").toUpperCase() === "YES";

  let estado = "inativo";
  if (!status.ativo) estado = "desligado";
  else if (ponteOk) {
    if (!runner) estado = "sem_runner";
    else if (runner.mb >= LIMIT_MB) estado = "acima";
    else estado = "ok";
  }

  const value = {
    ...status,
    estado,
    runner,
    heartbeat: hb
      ? {
          ageS: hb.ageS,
          bridgeOk: hb.kv.bridge_ok || null,
          activeRequests: hb.kv.active_requests ?? null
        }
      : null,
    medidoEm: new Date().toISOString()
  };
  snapshotCache = { at: agora, value };
  return value;
}

/* -------------------------------------------------------------------- CLI */

if (IS_MAIN) {
  (async () => {
    if (ONCE) {
      log(`execucao unica${DRY_RUN ? " (dry-run)" : ""} | limite=${LIMIT_MB} MB | modelo=${MODEL}`);
      const r = await runCheck({ quiet: false });
      log(`fim: ${JSON.stringify(r)}`);
      return;
    }

    if (!acquireLock()) {
      log("outro guarda ja esta ativo - saindo");
      return;
    }
    log(
      `guarda avulso ativo | limite=${LIMIT_MB} MB | ` +
      `intervalo=${Math.round(INTERVAL_MS / 60_000)} min | modelo=${MODEL}`
    );
    const tick = async () => {
      if (guardRunning) return;
      guardRunning = true;
      try { await runCheck({ quiet: true }); }
      catch (e) { log(`erro inesperado: ${e?.stack || e?.message || e}`); }
      finally { guardRunning = false; }
    };
    await tick();
    setInterval(tick, INTERVAL_MS);
    process.once("exit", releaseLock);
    process.once("SIGINT", () => { releaseLock(); process.exit(0); });
    process.once("SIGTERM", () => { releaseLock(); process.exit(0); });
  })().catch((e) => {
    log(`erro fatal: ${e?.stack || e?.message || e}`);
    process.exitCode = 1;
  });
}
