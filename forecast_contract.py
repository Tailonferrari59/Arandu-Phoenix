import math

CONTRACT_BUILD = "20261011_INFERENCE_CONTRACT"


def validated_input(payload, minimum):
    closes = payload.get("closes")
    if not isinstance(closes, list) or not minimum <= len(closes) <= 1024:
        raise ValueError("INVALID_CANDLE_COUNT")
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or
           not math.isfinite(v) or v <= 0 for v in closes):
        raise ValueError("INVALID_CANDLE_PRICE")
    atr, spread = payload.get("atr"), payload.get("spread_price")
    for value, positive in ((atr, True), (spread, False)):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            raise ValueError("INVALID_MARKET_SCALE")
        if value < 0 or (positive and value == 0):
            raise ValueError("INVALID_MARKET_SCALE")
    return [float(v) for v in closes], float(atr), float(spread)


def validate_prices(values):
    if not values or any(not math.isfinite(float(v)) or float(v) <= 0 for v in values):
        raise ValueError("INVALID_FORECAST_PRICE")
