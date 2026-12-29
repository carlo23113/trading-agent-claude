from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Any

import pytest
from hypothesis import given
from hypothesis import strategies as st

from app.features.indicators import atr_series, ema_series, percentile_rank, rsi, swings
from app.features.market import Candle, LookAheadError, build_market
from app.features.registry import REGISTRY, compute_features
from tests.scenario import AS_OF, NOW, change_bars, parse, rising_pullback, z

prices = st.floats(min_value=1000, max_value=9000, allow_nan=False)


def candles(closes: list[float], spread: float = 1.0) -> list[Candle]:
    out = []
    for i, close in enumerate(closes):
        start = NOW + timedelta(minutes=5 * i)
        end = start + timedelta(minutes=5)
        before = closes[i - 1] if i else close
        high, low = max(before, close) + spread, min(before, close) - spread
        out.append(Candle(start, end, end, before, high, low, close))
    return out


def test_ema_matches_a_hand_calculation() -> None:
    assert ema_series([1, 2, 3, 6, 6], 3) == [2, 4, 5]
    assert ema_series([1, 2], 3) == []


def test_atr_matches_a_hand_calculation() -> None:
    # True ranges after the first candle: 2+10, then 2, then 2.
    assert atr_series(candles([100, 110, 110, 110]), 2) == [7, 4.5]
    assert atr_series(candles([100, 110]), 2) == []


def test_rsi_limits() -> None:
    assert rsi([float(i) for i in range(20)], 14) == 100
    assert rsi([float(-i) for i in range(20)], 14) == 0
    assert rsi([5.0] * 20, 14) == 50
    assert rsi([1, 2, 1], 2) == 50
    assert rsi([1.0] * 14, 14) is None


def test_percentile_rank() -> None:
    assert percentile_rank([1, 2, 3, 4], 4) == 1
    assert percentile_rank([4, 3, 2, 1], 4) == 0.25
    assert percentile_rank([1, 2], 4) is None


def test_a_swing_is_unknown_until_its_third_following_close() -> None:
    closes = [1.0, 2, 3, 9, 3, 2, 1]
    assert swings(candles(closes[:-1], 0), "HIGH", 3, 3) == []
    (swing,) = swings(candles(closes, 0), "HIGH", 3, 3)
    assert swing.price == 9
    assert swing.confirmed_by.close_at == swing.candle.close_at + timedelta(minutes=15)


def test_of_equal_extremes_the_first_is_the_swing() -> None:
    flat = [
        Candle(c.open_at, c.close_at, c.available_at, 1, high, 0, 1)
        for c, high in zip(candles([1.0] * 8), [1, 1, 1, 5, 5, 1, 1, 1], strict=True)
    ]
    assert [s.candle for s in swings(flat, "HIGH", 3, 3)] == [flat[3]]


@given(st.lists(prices, min_size=60, max_size=90), st.integers(0, 30), prices)
def test_indicators_never_change_when_the_future_does(
    closes: list[float], cut: int, future: float
) -> None:
    """Values at bar n must be the same whatever happens after bar n."""
    n = len(closes) - cut
    past, whole = candles(closes[:n]), candles(closes[:n] + [future] * cut)
    size = len(ema_series(closes[:n], 20))
    assert ema_series(closes[:n], 20) == ema_series([c.close for c in whole], 20)[:size]
    size = len(atr_series(past, 14))
    assert atr_series(past, 14) == atr_series(whole, 14)[:size]
    known = [s for s in swings(whole, "HIGH", 3, 3) if s.confirmed_by.close_at <= past[-1].close_at]
    assert swings(past, "HIGH", 3, 3) == known


def test_the_newest_bar_is_used_and_nothing_later_is_accepted() -> None:
    base = rising_pullback()
    features = compute_features(build_market(parse(base)))
    assert all(v.available_at <= AS_OF for v in features.values.values())

    def later(field: str) -> Callable[[list[dict[str, Any]]], None]:
        return lambda bars: bars[-1].update({field: z(AS_OF + timedelta(milliseconds=1))})

    for timeframe in REGISTRY:
        for field in ("availableAt", "closeAt"):
            with pytest.raises(LookAheadError):
                build_market(parse(change_bars(base, timeframe, later(field))))
        with pytest.raises(LookAheadError):
            unfinished = change_bars(base, timeframe, lambda bars: bars[-1].update(closed=False))
            build_market(parse(unfinished))


def test_a_future_quote_is_refused() -> None:
    base = rising_pullback()
    base["quote"]["brokerAt"] = z(AS_OF + timedelta(minutes=1))
    with pytest.raises(LookAheadError):
        build_market(parse(base))


def test_bars_out_of_order_or_repeated_are_refused() -> None:
    base = rising_pullback()
    for bars in (base["bars"][::-1], [base["bars"][0], *base["bars"]]):
        with pytest.raises(ValueError, match="time order"):
            build_market(parse(base | {"bars": bars}))


def test_missing_history_gives_null_and_never_zero() -> None:
    features = compute_features(build_market(parse(rising_pullback(bars=[]))))
    assert {v.value for v in features.values.values()} == {None}
    assert features.regime == "UNKNOWN"


def test_swing_features_carry_their_confirmation_time() -> None:
    features = compute_features(build_market(parse(rising_pullback())))
    swing = features.swing_lows["M15"]
    assert swing is not None
    assert features.values["M15.swing_low"].available_at == swing.confirmed_by.available_at
    assert swing.confirmed_by.available_at > swing.candle.available_at


def test_unknown_feature_names_fail_loudly() -> None:
    features = compute_features(build_market(parse(rising_pullback())))
    with pytest.raises(KeyError):
        features.get("M15.typo")


def test_times_are_utc() -> None:
    market = build_market(parse(rising_pullback()))
    assert market.as_of == AS_OF
    assert isinstance(market.as_of, datetime)
    assert market.as_of.utcoffset() == timedelta(0)
