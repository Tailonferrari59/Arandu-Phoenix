import json
import math
import os
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import torch
from chronos import BaseChronosPipeline
from forecast_contract import CONTRACT_BUILD, validated_input, validate_prices


MODEL_ID = "amazon/chronos-bolt-small"
pipeline = BaseChronosPipeline.from_pretrained(MODEL_ID, device_map="cpu")

# 2026-10-24: permite escutar em outra interface (ex.: Tailscale na VM da nuvem).
# Sem a variavel, continua 127.0.0.1 (comportamento local original).
HOST = os.environ.get("PHOENIX_BIND_HOST", "127.0.0.1")


def forecast(payload):
    closes, atr, spread_price = validated_input(payload, 12)

    context = torch.tensor(closes[-120:], dtype=torch.float32)
    if not torch.isfinite(context).all() or not (context > 0).all():
        raise ValueError("INVALID_FLOAT32_CANDLES")
    started = time.perf_counter()
    quantiles, mean = pipeline.predict_quantiles(
        context,
        prediction_length=3,
        quantile_levels=[0.1, 0.5, 0.9],
    )
    elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
    values = quantiles[0].tolist()
    if len(values) != 3 or any(len(row) != 3 for row in values):
        raise ValueError("INVALID_FORECAST_SHAPE")
    validate_prices([value for row in values for value in row])
    if any(not row[0] <= row[1] <= row[2] for row in values):
        raise ValueError("INVALID_FORECAST_QUANTILES")
    last_price = closes[-1]
    projected = float(values[-1][1])
    low = min(float(row[0]) for row in values)
    high = max(float(row[2]) for row in values)
    delta = projected - last_price
    minimum_move = max(atr * 0.20, spread_price * 1.5)
    uncertainty = max(high - low, minimum_move)

    action = "WAIT"
    if delta >= minimum_move:
        action = "BUY"
    elif delta <= -minimum_move:
        action = "SELL"

    strength = abs(delta) / uncertainty if uncertainty > 0 else 0.0
    confidence = max(50.0, min(90.0, 50.0 + strength * 50.0))
    if action == "WAIT":
        confidence = min(confidence, 59.0)

    return {
        "action": action,
        "confidence": round(confidence),
        "last": last_price,
        "projected_3": round(projected, 8),
        "low_3": round(low, 8),
        "high_3": round(high, 8),
        "delta": round(delta, 8),
        "minimum_move": round(minimum_move, 8),
        "latency_ms": elapsed_ms,
        "model": MODEL_ID,
        "contract_build": CONTRACT_BUILD,
    }


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/health":
            self.send_error(404)
            return
        self.send_json({"ok": True, "model": MODEL_ID, "contract_build": CONTRACT_BUILD})

    def do_POST(self):
        if self.path != "/forecast":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(length))
            self.send_json({"ok": True, **forecast(payload)})
        except Exception as error:
            self.send_json({"ok": False, "error": str(error)}, status=400)

    def send_json(self, payload, status=200):
        body = json.dumps(payload, allow_nan=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        return


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, 8765), Handler)
    server.serve_forever()
