import json
import os
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import torch
import timesfm
from forecast_contract import CONTRACT_BUILD, validated_input, validate_prices


# 2026-10-24: permite escutar em outra interface (ex.: Tailscale na VM da nuvem).
# Sem a variavel, continua 127.0.0.1 (comportamento local original).
HOST = os.environ.get("PHOENIX_BIND_HOST", "127.0.0.1")
PORT = 8766
MODEL_ID = os.environ.get("TIMESFM_MODEL", "google/timesfm-2.5-200m-pytorch")

torch.set_num_threads(max(1, min(4, (os.cpu_count() or 4) // 2)))
torch.set_float32_matmul_precision("high")

model = timesfm.TimesFM_2p5_200M_torch.from_pretrained(MODEL_ID)
model.compile(
    timesfm.ForecastConfig(
        max_context=1024,
        max_horizon=16,
        normalize_inputs=True,
        use_continuous_quantile_head=True,
        force_flip_invariance=True,
        infer_is_positive=True,
        fix_quantile_crossing=True,
    )
)


def forecast(payload):
    raw_closes, atr, spread = validated_input(payload, 20)
    closes = np.asarray(raw_closes, dtype=np.float32)
    if not np.isfinite(closes).all() or (closes <= 0).any():
        raise ValueError("INVALID_FLOAT32_CANDLES")

    started = time.perf_counter()
    point, quantiles = model.forecast(horizon=3, inputs=[closes[-1024:]])
    path = np.asarray(point[0], dtype=np.float64)
    if path.shape != (3,):
        raise ValueError("INVALID_FORECAST_SHAPE")
    validate_prices(path.tolist())
    projected = float(path[-1])
    current = float(closes[-1])
    delta = projected - current
    threshold = max(spread * 2.0, atr * 0.08)

    action = "WAIT"
    if delta > threshold:
        action = "BUY"
    elif delta < -threshold:
        action = "SELL"

    confidence = min(92.0, 50.0 + abs(delta) / atr * 25.0)
    if action == "WAIT":
        confidence = min(confidence, 55.0)

    result = {
        "ok": True,
        "contract_build": CONTRACT_BUILD,
        "action": action,
        "confidence": round(confidence, 2),
        "current": current,
        "projected_3": round(projected, 8),
        "delta": round(delta, 8),
        "path": [round(float(value), 8) for value in path],
        "latency_ms": round((time.perf_counter() - started) * 1000, 1),
    }
    if quantiles is not None:
        result["quantile_shape"] = list(np.asarray(quantiles).shape)
    return result


class Handler(BaseHTTPRequestHandler):
    def send_json(self, status, payload):
        body = json.dumps(payload, allow_nan=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self.send_json(200, {"ok": True, "model": MODEL_ID, "contract_build": CONTRACT_BUILD})
        else:
            self.send_json(404, {"ok": False, "error": "not_found"})

    def do_POST(self):
        if self.path != "/forecast":
            self.send_json(404, {"ok": False, "error": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length) or b"{}")
            self.send_json(200, forecast(payload))
        except Exception as error:
            self.send_json(400, {"ok": False, "error": str(error)})

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
