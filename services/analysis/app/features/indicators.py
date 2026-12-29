"""Indicator maths on closed candles.

Only +, -, * and / are used, so results are bit-identical on every platform. Each function returns
None until it has enough history; it never estimates.
"""

import itertools
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from app.features.market import Candle


def ema_series(values: Sequence[float], period: int) -> list[float]:
    """EMA from the period-th value onward, seeded with the simple average of the first ones."""
    if len(values) < period:
        return []
    current = sum(values[:period]) / period
    series = [current]
    weight = 2 / (period + 1)
    for value in values[period:]:
        current += (value - current) * weight
        series.append(current)
    return series


def true_ranges(candles: Sequence[Candle]) -> list[float]:
    return [
        max(now.high, before.close) - min(now.low, before.close)
        for before, now in itertools.pairwise(candles)
    ]


def atr_series(candles: Sequence[Candle], period: int) -> list[float]:
    """Wilder's average true range."""
    ranges = true_ranges(candles)
    if len(ranges) < period:
        return []
    current = sum(ranges[:period]) / period
    series = [current]
    for value in ranges[period:]:
        current += (value - current) / period
        series.append(current)
    return series


def rsi(closes: Sequence[float], period: int) -> float | None:
    """Wilder's RSI. A window without any movement is neutral."""
    if len(closes) <= period:
        return None
    changes = [b - a for a, b in itertools.pairwise(closes)]
    gain = sum(max(c, 0.0) for c in changes[:period]) / period
    loss = sum(max(-c, 0.0) for c in changes[:period]) / period
    for change in changes[period:]:
        gain += (max(change, 0.0) - gain) / period
        loss += (max(-change, 0.0) - loss) / period
    return 50.0 if gain + loss == 0 else 100 * gain / (gain + loss)


def percentile_rank(values: Sequence[float], window: int) -> float | None:
    """Share of the last `window` values that are at or below the newest one."""
    if len(values) < window:
        return None
    recent = values[-window:]
    return sum(value <= recent[-1] for value in recent) / window


@dataclass(frozen=True, slots=True)
class Swing:
    kind: Literal["HIGH", "LOW"]
    price: float
    candle: Candle
    #: The candle whose close confirmed the swing. Before it, the swing was not known.
    confirmed_by: Candle


def swings(
    candles: Sequence[Candle], kind: Literal["HIGH", "LOW"], left: int, right: int
) -> list[Swing]:
    """Confirmed pivots, oldest first.

    A pivot is strictly beyond the `left` candles before it and at least equal to the `right`
    candles after it, so of several equal extremes the first one counts.
    """
    sign = 1 if kind == "HIGH" else -1
    prices = [sign * (c.high if kind == "HIGH" else c.low) for c in candles]
    found = []
    for i in range(left, len(candles) - right):
        before, after = prices[i - left : i], prices[i + 1 : i + right + 1]
        if all(prices[i] > p for p in before) and all(prices[i] >= p for p in after):
            found.append(Swing(kind, sign * prices[i], candles[i], candles[i + right]))
    return found
