"""The feature registry: the single implementation for paper, demo and replay."""

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from types import MappingProxyType
from typing import Literal

from app.features.indicators import (
    Swing,
    atr_series,
    ema_series,
    percentile_rank,
    rsi,
    swings,
)
from app.features.market import Candle, Market, Timeframe

#: Bump on any change that can alter a value.
FEATURE_VERSION = "1.0.0"

PIVOT_LEFT = 3
PIVOT_RIGHT = 3
SLOPE_BARS = 5
#: An EMA counts as sloping once it moves this many ATRs in SLOPE_BARS bars.
MIN_SLOPE_ATR = 0.05
#: A break of structure needs a close this many ATRs beyond the swing, not just a wick.
BREAK_BUFFER_ATR = 0.1
PERCENTILE_WINDOW = 100

Regime = Literal["TREND", "RANGE", "UNKNOWN"]


@dataclass(frozen=True, slots=True)
class Value:
    value: float | None
    available_at: datetime


@dataclass(frozen=True, slots=True)
class FeatureSet:
    values: Mapping[str, Value]
    swing_highs: Mapping[Timeframe, Swing | None]
    swing_lows: Mapping[Timeframe, Swing | None]
    regime: Regime

    def get(self, name: str) -> float | None:
        """Raises KeyError for an unknown name, so a typo cannot look like missing data."""
        return self.values[name].value


Compute = Callable[[Sequence[Candle]], float | None]


def _last(series: Sequence[float]) -> float | None:
    return series[-1] if series else None


def _closes(candles: Sequence[Candle]) -> list[float]:
    return [candle.close for candle in candles]


def _ema(period: int) -> Compute:
    return lambda candles: _last(ema_series(_closes(candles), period))


def _atr(candles: Sequence[Candle]) -> float | None:
    return _last(atr_series(candles, 14))


def _slope(candles: Sequence[Candle]) -> float | None:
    """Change of the EMA 50 over SLOPE_BARS bars, in ATRs."""
    series, atr = ema_series(_closes(candles), 50), _atr(candles)
    if len(series) <= SLOPE_BARS or not atr:
        return None
    return (series[-1] - series[-1 - SLOPE_BARS]) / atr


def _bias(candles: Sequence[Candle]) -> float | None:
    """1 or -1 when price, EMA order and slope all agree on a direction, otherwise 0."""
    fast, slow, slope = _ema(20)(candles), _ema(50)(candles), _slope(candles)
    if fast is None or slow is None or slope is None:
        return None
    close = candles[-1].close
    if close > slow and fast > slow and slope > MIN_SLOPE_ATR:
        return 1.0
    if close < slow and fast < slow and slope < -MIN_SLOPE_ATR:
        return -1.0
    return 0.0


def _atr_percentile(candles: Sequence[Candle]) -> float | None:
    return percentile_rank(atr_series(candles, 14), PERCENTILE_WINDOW)


def _body_ratio(candles: Sequence[Candle]) -> float | None:
    """Signed body as a share of the range: 1 closes at its high, -1 at its low."""
    if not candles:
        return None
    last = candles[-1]
    return (last.close - last.open) / last.range if last.range else 0.0


def _structure(candles: Sequence[Candle]) -> float | None:
    """1 for higher highs and higher lows, -1 for lower ones, 0 when mixed."""
    highs = swings(candles, "HIGH", PIVOT_LEFT, PIVOT_RIGHT)[-2:]
    lows = swings(candles, "LOW", PIVOT_LEFT, PIVOT_RIGHT)[-2:]
    if len(highs) < 2 or len(lows) < 2:
        return None
    if highs[1].price > highs[0].price and lows[1].price > lows[0].price:
        return 1.0
    if highs[1].price < highs[0].price and lows[1].price < lows[0].price:
        return -1.0
    return 0.0


def _break(candles: Sequence[Candle]) -> float | None:
    """1 or -1 when the newest close is beyond the last confirmed swing by the buffer."""
    atr = _atr(candles)
    highs = swings(candles, "HIGH", PIVOT_LEFT, PIVOT_RIGHT)
    lows = swings(candles, "LOW", PIVOT_LEFT, PIVOT_RIGHT)
    if atr is None or not highs or not lows:
        return None
    close, buffer = candles[-1].close, BREAK_BUFFER_ATR * atr
    if close > highs[-1].price + buffer:
        return 1.0
    return -1.0 if close < lows[-1].price - buffer else 0.0


REGISTRY: Mapping[Timeframe, Mapping[str, Compute]] = MappingProxyType(
    {
        "M5": {"ema_20": _ema(20), "atr_14": _atr, "body_ratio": _body_ratio},
        "M15": {
            "ema_20": _ema(20),
            "ema_50": _ema(50),
            "atr_14": _atr,
            "atr_percentile": _atr_percentile,
            "rsi_14": lambda candles: rsi(_closes(candles), 14),
            "structure": _structure,
            "break": _break,
        },
        "H1": {
            "ema_20": _ema(20),
            "ema_50": _ema(50),
            "ema_200": _ema(200),
            "ema_50_slope": _slope,
            "atr_14": _atr,
            "bias": _bias,
            "structure": _structure,
        },
        "H4": {
            "ema_20": _ema(20),
            "ema_50": _ema(50),
            "ema_200": _ema(200),
            "ema_50_slope": _slope,
            "atr_14": _atr,
            "bias": _bias,
        },
        "D1": {
            "previous_high": lambda candles: candles[-1].high if candles else None,
            "previous_low": lambda candles: candles[-1].low if candles else None,
        },
    }
)


def compute_features(market: Market) -> FeatureSet:
    values: dict[str, Value] = {}
    highs: dict[Timeframe, Swing | None] = {}
    lows: dict[Timeframe, Swing | None] = {}
    for timeframe, features in REGISTRY.items():
        candles = market.candles[timeframe]
        # Without candles there is no value, and that fact is known at asOf.
        available = max((c.available_at for c in candles), default=market.as_of)
        for name, compute in features.items():
            values[f"{timeframe}.{name}"] = Value(compute(candles), available)
        for kind, target in (("HIGH", highs), ("LOW", lows)):
            found = swings(candles, kind, PIVOT_LEFT, PIVOT_RIGHT)  # type: ignore[arg-type]
            target[timeframe] = found[-1] if found else None
        for label, swing in (("high", highs[timeframe]), ("low", lows[timeframe])):
            values[f"{timeframe}.swing_{label}"] = Value(
                swing.price if swing else None,
                swing.confirmed_by.available_at if swing else available,
            )
    atr = values["M15.atr_14"]
    values["quote.spread_atr"] = Value(
        (market.ask - market.bid) / atr.value if atr.value else None,
        min(market.as_of, max(market.quote_at, atr.available_at)),
    )
    return FeatureSet(
        values=MappingProxyType(values),
        swing_highs=MappingProxyType(highs),
        swing_lows=MappingProxyType(lows),
        regime=_regime(values["H1.bias"].value, values["H4.bias"].value),
    )


def _regime(h1: float | None, h4: float | None) -> Regime:
    if h1 is None or h4 is None:
        return "UNKNOWN"
    if h1 == h4:
        return "TREND" if h1 else "RANGE"
    return "UNKNOWN"
