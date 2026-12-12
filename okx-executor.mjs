import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const executorVersion = "OKX_EXECUTOR_2026_08_10_DEMO_DRY_SAFE";
const bridgeRoot = path.dirname(process.argv[1]);
const commonRoot = path.join(
  process.env.APPDATA,
  "MetaQuotes",
  "Terminal",
  "Common",
  "Files",
  "AI_Trader"
);
const configPath = path.join(bridgeRoot, "okx-config.json");
const statusPath = path.join(commonRoot, "okx-status.txt");
const statePath = path.join(commonRoot, "okx-executor-state.json");
const logPath = path.join(commonRoot, "okx-orders-log.jsonl");
const startedAt = Date.now();

fs.mkdirSync(commonRoot, { recursive: true });

const defaults = {
  enabled: false,
  demo: true,
  allow_orders: false,
  base_url: "https://www.okx.com",
  poll_ms: 2000,
  min_confidence: 80,
  max_signal_age_seconds: 20,
  order_cooldown_seconds: 180,
  balance_ccy: "USDT",
  live_ack: "",
  symbols: {
    BTCUSDm: {
      enabled: true,
      instId: "BTC-USDT-SWAP",
      tdMode: "cross",
      ordType: "market",
      sz: "1",
      posMode: "net",
    },
    ETHUSDm: {
      enabled: true,
      instId: "ETH-USDT-SWAP",
      tdMode: "cross",
      ordType: "market",
      sz: "1",
      posMode: "net",
    },
  },
};

function writeAtomic(target, content) {
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, content, "utf8");
  fs.renameSync(temp, target);
}

function clean(value) {
  return String(value ?? "").replace(/[\r\n=]/g, " ").trim();
}

function boolish(value, fallback = false) {
  if (value === true || value === false) return value;
  const text = String(value ?? "").trim().toLowerCase();
  if (["true", "yes", "1", "sim"].includes(text)) return true;
  if (["false", "no", "0", "nao", "não"].includes(text)) return false;
  return fallback;
}

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function mergeConfig(base, override) {
  const merged = {
    ...base,
    ...(override || {}),
    symbols: {
      ...(base.symbols || {}),
      ...((override && override.symbols) || {}),
    },
  };
  for (const [symbol, symbolConfig] of Object.entries(merged.symbols || {})) {
    merged.symbols[symbol] = {
      ...((base.symbols || {})[symbol] || {}),
      ...(symbolConfig || {}),
    };
  }
  return merged;
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function loadConfig() {
  const fileConfig = readJson(configPath, {});
  const cfg = mergeConfig(defaults, fileConfig);
  cfg.enabled = boolish(process.env.OKX_EXECUTOR_ENABLED, boolish(cfg.enabled));
  cfg.demo = boolish(process.env.OKX_DEMO, boolish(cfg.demo, true));
  cfg.allow_orders = boolish(
    process.env.OKX_ALLOW_ORDERS,
    boolish(cfg.allow_orders)
  );
  cfg.api_key = process.env.OKX_API_KEY || cfg.api_key || "";
  cfg.api_secret = process.env.OKX_API_SECRET || cfg.api_secret || "";
  cfg.api_passphrase =
    process.env.OKX_API_PASSPHRASE || cfg.api_passphrase || "";
  cfg.live_ack = process.env.OKX_LIVE_ACK || cfg.live_ack || "";
  cfg.poll_ms = Math.max(1000, number(cfg.poll_ms, defaults.poll_ms));
  cfg.min_confidence = Math.max(0, number(cfg.min_confidence, defaults.min_confidence));
  cfg.max_signal_age_seconds = Math.max(
    5,
    number(cfg.max_signal_age_seconds, defaults.max_signal_age_seconds)
  );
  cfg.order_cooldown_seconds = Math.max(
    0,
    number(cfg.order_cooldown_seconds, defaults.order_cooldown_seconds)
  );
  return cfg;
}

function apiReady(cfg) {
  return Boolean(cfg.api_key && cfg.api_secret && cfg.api_passphrase);
}

function readKeyFile(file) {
  const out = {};
  try {
    const content = fs.readFileSync(file, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const separator = line.indexOf("=");
      if (separator <= 0) continue;
      out[line.slice(0, separator)] = line.slice(separator + 1);
    }
  } catch {}
  return out;
}

function readState() {
  return readJson(statePath, { processed: {}, cooldown: {} }) || {
    processed: {},
    cooldown: {},
  };
}

function writeState(state) {
  writeAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

function appendLog(event) {
  fs.appendFileSync(logPath, `${JSON.stringify(event)}\n`, "utf8");
}

function responseSignal(symbol) {
  const file = path.join(commonRoot, `response_supervisor_${symbol}.txt`);
  const values = readKeyFile(file);
  const action = String(values.action || "WAIT").toUpperCase();
  const confidence = number(values.confidence);
  const signalTime = Date.parse(values.time || "");
  const ageSeconds = Number.isFinite(signalTime)
    ? Math.max(0, Math.round((Date.now() - signalTime) / 1000))
    : 999999;
  return {
    symbol,
    id: values.id || "",
    action,
    confidence,
    reason: values.reason || "",
    bridgeVersion: values.bridge_version || "",
    positionOpen: String(values.position_open || "NO").toUpperCase() === "YES",
    ageSeconds,
    file,
  };
}

function signature(timestamp, method, requestPath, body, secret) {
  const prehash = `${timestamp}${method.toUpperCase()}${requestPath}${body}`;
  return crypto
    .createHmac("sha256", secret)
    .update(prehash)
    .digest("base64");
}

async function okxRequest(cfg, method, requestPath, body = null, auth = true) {
  const bodyText = body ? JSON.stringify(body) : "";
  const headers = {
    "Content-Type": "application/json",
  };
  if (cfg.demo) headers["x-simulated-trading"] = "1";
  if (auth) {
    const timestamp = new Date().toISOString();
    headers["OK-ACCESS-KEY"] = cfg.api_key;
    headers["OK-ACCESS-SIGN"] = signature(
      timestamp,
      method,
      requestPath,
      bodyText,
      cfg.api_secret
    );
    headers["OK-ACCESS-TIMESTAMP"] = timestamp;
    headers["OK-ACCESS-PASSPHRASE"] = cfg.api_passphrase;
  }
  const response = await fetch(`${cfg.base_url}${requestPath}`, {
    method,
    headers,
    body: body ? bodyText : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { raw: text };
  }
  if (!response.ok) {
    throw new Error(`HTTP_${response.status}_${clean(text).slice(0, 160)}`);
  }
  if (payload.code && payload.code !== "0") {
    throw new Error(`OKX_${payload.code}_${clean(payload.msg || text).slice(0, 160)}`);
  }
  return payload;
}

async function accountSnapshot(cfg) {
  if (!apiReady(cfg)) return { balance: "", positions: [] };
  const balance = await okxRequest(
    cfg,
    "GET",
    `/api/v5/account/balance?ccy=${encodeURIComponent(cfg.balance_ccy || "USDT")}`
  );
  let positions = [];
  try {
    const positionsPayload = await okxRequest(cfg, "GET", "/api/v5/account/positions");
    positions = positionsPayload.data || [];
  } catch {}
  return { balance, positions };
}

function signalToOrderBody(signal, symbolConfig) {
  const side = signal.action === "BUY" ? "buy" : "sell";
  const body = {
    instId: symbolConfig.instId,
    tdMode: symbolConfig.tdMode || "cross",
    side,
    ordType: symbolConfig.ordType || "market",
    sz: String(symbolConfig.sz || ""),
    clOrdId: clientOrderId(signal),
  };
  if (symbolConfig.posMode === "long_short") {
    body.posSide = side === "buy" ? "long" : "short";
  }
  if (symbolConfig.reduceOnly === true) body.reduceOnly = "true";
  return body;
}

function clientOrderId(signal) {
  const hash = crypto
    .createHash("sha1")
    .update(`${signal.symbol}|${signal.id}|${signal.action}`)
    .digest("hex")
    .slice(0, 10)
    .toUpperCase();
  return `PHX${Date.now().toString(36).toUpperCase()}${hash}`.slice(0, 32);
}

function statusLines(status, extra = {}) {
  return [
    `time=${new Date().toISOString()}`,
    `pid=${process.pid}`,
    `host=${os.hostname()}`,
    `uptime_seconds=${Math.floor((Date.now() - startedAt) / 1000)}`,
    `executor_version=${executorVersion}`,
    `status=${status}`,
    ...Object.entries(extra).map(([key, value]) => `${key}=${clean(value)}`),
    "",
  ].join("\n");
}

async function tick() {
  const cfg = loadConfig();
  const ready = apiReady(cfg);
  const state = readState();
  const extra = {
    enabled: cfg.enabled ? "YES" : "NO",
    demo: cfg.demo ? "YES" : "NO",
    allow_orders: cfg.allow_orders ? "YES" : "NO",
    api_ready: ready ? "YES" : "NO",
    base_url: cfg.base_url,
    last_event: "",
  };

  if (!cfg.enabled) {
    writeAtomic(statusPath, statusLines("DISABLED", extra));
    return cfg.poll_ms;
  }

  if (!cfg.demo && cfg.allow_orders && cfg.live_ack !== "EU_ENTENDO_O_RISCO_OKX_REAL") {
    extra.allow_orders = "NO";
    extra.live_ack = "MISSING";
    writeAtomic(statusPath, statusLines("LIVE_ACK_REQUIRED", extra));
    return cfg.poll_ms;
  }

  if (!ready) {
    writeAtomic(statusPath, statusLines("WAIT_API_KEYS", extra));
    return cfg.poll_ms;
  }

  let snapshot = { balance: "", positions: [] };
  try {
    snapshot = await accountSnapshot(cfg);
    extra.okx_balance_ok = "YES";
    extra.okx_positions = snapshot.positions.length;
  } catch (error) {
    extra.okx_balance_ok = "NO";
    extra.last_error = error.message;
  }

  const candidates = [];
  for (const [symbol, symbolConfig] of Object.entries(cfg.symbols || {})) {
    if (symbolConfig.enabled === false) continue;
    if (!symbolConfig.instId || !symbolConfig.sz) continue;
    const signal = responseSignal(symbol);
    if (signal.action !== "BUY" && signal.action !== "SELL") continue;
    if (signal.confidence < cfg.min_confidence) continue;
    if (signal.ageSeconds > cfg.max_signal_age_seconds) continue;
    candidates.push({ signal, symbolConfig });
  }

  for (const candidate of candidates) {
    const { signal, symbolConfig } = candidate;
    const signalKey = `${signal.symbol}|${signal.id}|${signal.action}`;
    const cooldownKey = `${signal.symbol}|${signal.action}`;
    const cooldownUntil = Number(state.cooldown?.[cooldownKey] || 0);
    extra.last_signal = signalKey;
    extra.last_confidence = signal.confidence;
    extra.last_reason = signal.reason;

    if (state.processed?.[signalKey]) {
      extra.last_event = "SIGNAL_ALREADY_PROCESSED";
      continue;
    }
    if (Date.now() < cooldownUntil) {
      extra.last_event = "COOLDOWN";
      continue;
    }

    const orderBody = signalToOrderBody(signal, symbolConfig);
    const event = {
      time: new Date().toISOString(),
      mode: cfg.demo ? "DEMO" : "LIVE",
      allowOrders: cfg.allow_orders,
      signal,
      order: orderBody,
    };

    if (!cfg.allow_orders) {
      event.result = "DRY_RUN";
      appendLog(event);
      state.processed[signalKey] = {
        time: event.time,
        result: "DRY_RUN",
      };
      state.cooldown[cooldownKey] =
        Date.now() + cfg.order_cooldown_seconds * 1000;
      writeState(state);
      extra.last_event = `DRY_RUN_${signal.symbol}_${signal.action}`;
      writeAtomic(statusPath, statusLines("DRY_RUN_SIGNAL", extra));
      return cfg.poll_ms;
    }

    try {
      const result = await okxRequest(
        cfg,
        "POST",
        "/api/v5/trade/order",
        orderBody
      );
      event.result = "ORDER_SENT";
      event.okx = result;
      appendLog(event);
      state.processed[signalKey] = {
        time: event.time,
        result: "ORDER_SENT",
        okx: result,
      };
      state.cooldown[cooldownKey] =
        Date.now() + cfg.order_cooldown_seconds * 1000;
      writeState(state);
      extra.last_event = `ORDER_SENT_${signal.symbol}_${signal.action}`;
      extra.last_order_id = result.data?.[0]?.ordId || "";
      writeAtomic(statusPath, statusLines("ORDER_SENT", extra));
      return cfg.poll_ms;
    } catch (error) {
      event.result = "ORDER_ERROR";
      event.error = error.message;
      appendLog(event);
      extra.last_event = `ORDER_ERROR_${signal.symbol}_${signal.action}`;
      extra.last_error = error.message;
      writeAtomic(statusPath, statusLines("ORDER_ERROR", extra));
      return cfg.poll_ms;
    }
  }

  writeAtomic(statusPath, statusLines("READY_NO_SIGNAL", extra));
  return cfg.poll_ms;
}

async function main() {
  while (true) {
    let delay = defaults.poll_ms;
    try {
      delay = await tick();
    } catch (error) {
      writeAtomic(
        statusPath,
        statusLines("ERROR", {
          enabled: "UNKNOWN",
          demo: "UNKNOWN",
          allow_orders: "UNKNOWN",
          api_ready: "UNKNOWN",
          last_error: error.message,
        })
      );
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

main();
