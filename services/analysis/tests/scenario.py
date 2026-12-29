"""Hand-built markets. All prices are invented."""

import json
from collections.abc import Callable, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any

from app.models.contracts import AnalysisRequest
from app.strategies import definitions
from tests.test_contracts import load

MINUTES = {"M5": 5, "M15": 15, "H1": 60, "H4": 240, "D1": 1440}
#: A Wednesday, during London hours.
NOW = datetime(2026, 1, 14, 14, 0, tzinfo=UTC)
AS_OF = NOW + timedelta(seconds=1)
#: Mirroring around this price turns a rising market into the same market falling.
MIRROR = 8000


def z(at: datetime) -> str:
    return at.isoformat().replace("+00:00", "Z")


def bar(timeframe: str, close_at: datetime, prices: Sequence[float]) -> dict[str, Any]:
    o, h, low, c = (f"{p:.2f}" for p in prices)
    return {
        "schemaVersion": "1.0",
        "symbol": "XAUUSD",
        "brokerSymbol": "XAUUSD.sim",
        "timeframe": timeframe,
        "openAt": z(close_at - timedelta(minutes=MINUTES[timeframe])),
        "closeAt": z(close_at),
        "availableAt": z(close_at),
        "open": o,
        "high": h,
        "low": low,
        "close": c,
        "tickVolume": 100,
        "spreadPoints": 20,
        "closed": True,
        "revision": 0,
        "source": "SIMULATED",
    }


def series(timeframe: str, closes: Sequence[float], last_close: datetime) -> list[dict[str, Any]]:
    step = timedelta(minutes=MINUTES[timeframe])
    first = last_close - step * (len(closes) - 1)
    out, previous = [], closes[0]
    for i, close in enumerate(closes):
        prices = (previous, max(previous, close) + 0.3, min(previous, close) - 0.3, close)
        out.append(bar(timeframe, first + step * i, prices))
        previous = close
    return out


def rising_pullback(**changes: Any) -> dict[str, Any]:
    """An uptrend on H1 and H4, an M15 dip to the EMA 20-50 zone, and an M5 turn upwards."""
    m15 = [4000 + 0.5 * i for i in range(80)]
    top = m15[-1]
    m15 += [top - 1.5, top - 3, top - 4.5, top - 5.5, top - 5, top - 4.5, top - 4]
    end = m15[-1]
    m5 = [end - 1 + 0.02 * i for i in range(30)] + [end - 1.2, end]
    request = {
        "schemaVersion": "1.0",
        "snapshotId": "snapshot-test",
        "asOf": z(AS_OF),
        "dataStatus": "FRESH",
        "entryBlocks": [],
        "instrument": load("instrument"),
        "quote": load("quote")
        | {
            "bid": f"{end - 0.1:.2f}",
            "ask": f"{end + 0.1:.2f}",
            "brokerAt": z(AS_OF),
            "receivedAt": z(AS_OF),
        },
        "bars": [
            *series("M5", m5, NOW),
            *series("M15", m15, NOW),
            *series("H1", [end - 220 + i for i in range(221)], NOW),
            *series("H4", [end - 440 + 2 * i for i in range(221)], NOW - timedelta(hours=2)),
            *series("D1", [end - 60, end - 40, end - 20], NOW - timedelta(hours=14)),
        ],
        "strategies": [
            {
                "strategyId": d.strategyId,
                "version": d.version,
                "codeHash": d.codeHash,
                "enabled": True,
            }
            for d in definitions()
        ],
    }
    return request | changes


def mirrored(request: dict[str, Any]) -> dict[str, Any]:
    def flip(price: str) -> str:
        return f"{MIRROR - float(price):.2f}"

    quote = request["quote"]
    return request | {
        "quote": quote | {"bid": flip(quote["ask"]), "ask": flip(quote["bid"])},
        "bars": [
            b
            | {
                "open": flip(b["open"]),
                "close": flip(b["close"]),
                "high": flip(b["low"]),
                "low": flip(b["high"]),
            }
            for b in request["bars"]
        ],
    }


def change_bars(
    request: dict[str, Any], timeframe: str, change: Callable[[list[dict[str, Any]]], None]
) -> dict[str, Any]:
    copy: dict[str, Any] = json.loads(json.dumps(request))
    chosen = [b for b in copy["bars"] if b["timeframe"] == timeframe]
    change(chosen)
    return copy


def parse(request: dict[str, Any]) -> AnalysisRequest:
    return AnalysisRequest.model_validate(request)
