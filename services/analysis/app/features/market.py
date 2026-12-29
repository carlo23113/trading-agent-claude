"""Frozen view of the market that features and strategies read. It cannot contain the future."""

import itertools
import math
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from types import MappingProxyType

from app.models.contracts import AnalysisRequest

Timeframe = str
TIMEFRAMES: tuple[Timeframe, ...] = ("M5", "M15", "H1", "H4", "D1")


class LookAheadError(ValueError):
    """The input contains something that was not known at asOf."""


@dataclass(frozen=True, slots=True)
class Candle:
    """Prices are floats for analysis only. Order prices are rebuilt as decimals on the tick."""

    open_at: datetime
    close_at: datetime
    available_at: datetime
    open: float
    high: float
    low: float
    close: float

    @property
    def range(self) -> float:
        return self.high - self.low


@dataclass(frozen=True, slots=True)
class Market:
    as_of: datetime
    bid: float
    ask: float
    quote_at: datetime
    candles: Mapping[Timeframe, tuple[Candle, ...]]


def build_market(request: AnalysisRequest) -> Market:
    """Convert and check the request. Anything unavailable at asOf is an error, not filtered."""
    as_of = datetime.fromisoformat(request.asOf)
    quote_at = datetime.fromisoformat(request.quote.brokerAt)
    # A small skew between the broker clock and ours is judged by the caller's freshness limits.
    if quote_at - as_of > timedelta(seconds=10):
        raise LookAheadError("the quote is later than asOf")

    grouped: dict[Timeframe, list[Candle]] = {timeframe: [] for timeframe in TIMEFRAMES}
    for bar in request.bars:
        candle = Candle(
            open_at=datetime.fromisoformat(bar.openAt),
            close_at=datetime.fromisoformat(bar.closeAt),
            available_at=datetime.fromisoformat(bar.availableAt),
            open=float(bar.open),
            high=float(bar.high),
            low=float(bar.low),
            close=float(bar.close),
        )
        if not bar.closed or candle.available_at > as_of or candle.close_at > as_of:
            raise LookAheadError(f"{bar.timeframe} bar {bar.openAt} was not closed at asOf")
        if not all(map(math.isfinite, (candle.open, candle.high, candle.low, candle.close))):
            raise ValueError(f"{bar.timeframe} bar {bar.openAt} is not finite")
        grouped[bar.timeframe].append(candle)
    for timeframe, candles in grouped.items():
        opens = [candle.open_at for candle in candles]
        if any(a >= b for a, b in itertools.pairwise(opens)):
            raise ValueError(f"{timeframe} bars must be unique and in time order")
    return Market(
        as_of=as_of,
        bid=float(request.quote.bid),
        ask=float(request.quote.ask),
        quote_at=quote_at,
        candles=MappingProxyType({tf: tuple(candles) for tf, candles in grouped.items()}),
    )
