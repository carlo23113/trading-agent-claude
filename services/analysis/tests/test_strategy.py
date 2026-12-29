import json
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

import pytest
from fastapi.testclient import TestClient
from hypothesis import given
from hypothesis import strategies as st

from app.config import Settings
from app.engine import analyze
from app.main import create_app
from app.models.contracts import AnalysisResult, StrategyEvaluation
from app.strategies.base import ceil_tick, floor_tick
from app.strategies.trend_pullback import in_session
from tests.scenario import (
    AS_OF,
    MIRROR,
    NOW,
    bar,
    change_bars,
    mirrored,
    parse,
    rising_pullback,
    z,
)


def evaluate(request: dict[str, Any]) -> StrategyEvaluation:
    (evaluation,) = analyze(parse(request)).evaluations
    return evaluation


def reasons(request: dict[str, Any]) -> list[str]:
    evaluation = evaluate(request)
    assert evaluation.candidates == []
    assert evaluation.evidence == []
    return evaluation.reasons


def test_a_pullback_in_an_uptrend_proposes_a_buy() -> None:
    evaluation = evaluate(rising_pullback())
    assert (evaluation.outcome, evaluation.reasons) == ("CANDIDATE", [])
    (c,) = evaluation.candidates
    low, high = Decimal(c.entryMin), Decimal(c.entryMax)
    stop, target = Decimal(c.stopLoss), Decimal(c.takeProfit)
    assert c.side == "BUY"
    assert stop < low <= high < target
    assert (target - high) / (high - stop) >= 2
    assert c.expiresAt == "2026-01-14T14:01:30.000Z"
    assert c.evidenceIds == [e.evidenceId for e in evaluation.evidence]
    assert all(datetime.fromisoformat(e.availableAt) <= AS_OF for e in evaluation.evidence)


def test_selling_is_the_exact_mirror_of_buying() -> None:
    (buy,) = evaluate(rising_pullback()).candidates
    (sell,) = evaluate(mirrored(rising_pullback())).candidates
    assert sell.side == "SELL"
    for sold, bought in (
        (sell.entryMin, buy.entryMax),
        (sell.entryMax, buy.entryMin),
        (sell.stopLoss, buy.stopLoss),
        (sell.takeProfit, buy.takeProfit),
    ):
        assert Decimal(sold) == MIRROR - Decimal(bought)


def test_the_same_input_gives_the_same_bytes() -> None:
    first = analyze(parse(rising_pullback()))
    again = analyze(parse(json.loads(json.dumps(rising_pullback()))))
    assert first.model_dump_json() == again.model_dump_json()


def test_the_candidate_id_follows_the_setup_not_the_snapshot() -> None:
    (a,) = evaluate(rising_pullback()).candidates
    (b,) = evaluate(rising_pullback(snapshotId="another")).candidates
    assert (a.candidateId, b.snapshotId) == (b.candidateId, "another")


def test_a_disabled_strategy_cannot_propose() -> None:
    request = rising_pullback()
    request["strategies"][0]["enabled"] = False
    assert evaluate(request).outcome == "DISABLED"
    assert reasons(request) == []


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ({"version": "9.9.9"}, "UNKNOWN_VERSION"),
        ({"strategyId": "unknown_v1"}, "UNKNOWN_VERSION"),
        ({"codeHash": "0" * 64}, "CODE_CHANGED"),
    ],
)
def test_an_unrecognised_strategy_cannot_propose(change: dict[str, str], reason: str) -> None:
    request = rising_pullback()
    request["strategies"][0] |= change
    assert evaluate(request).outcome == "NOT_ELIGIBLE"
    assert reasons(request) == [reason]


def test_a_strategy_not_asked_for_is_not_run() -> None:
    assert analyze(parse(rising_pullback(strategies=[]))).evaluations == []


def test_data_that_is_not_fresh_cannot_propose() -> None:
    request = rising_pullback(dataStatus="NOT_FRESH")
    assert evaluate(request).outcome == "NOT_ELIGIBLE"
    assert reasons(request) == ["DATA_NOT_FRESH"]


def test_a_news_blackout_cannot_propose_and_keeps_its_reasons() -> None:
    request = rising_pullback(entryBlocks=["NEWS_BLACKOUT", "SOURCES_DISAGREE"])
    assert evaluate(request).outcome == "NOT_ELIGIBLE"
    assert reasons(request) == ["NEWS_BLACKOUT", "SOURCES_DISAGREE"]


def replace_last(request: dict[str, Any], timeframe: str, **values: str) -> dict[str, Any]:
    return change_bars(request, timeframe, lambda bars: bars[-1].update(values))


def test_refusals_say_why() -> None:
    base = rising_pullback()
    quote = base["quote"]
    last = next(b for b in reversed(base["bars"]) if b["timeframe"] == "M5")
    price = float(last["close"])

    assert reasons(base | {"quote": quote | {"ask": f"{price + 3:.2f}"}}) == ["SPREAD_TOO_WIDE"]
    assert reasons(replace_last(base, "M5", close=last["open"])) == ["NO_TRIGGER"]
    # A daily high just overhead leaves too little room.
    near = {"high": f"{price + 2:.2f}", "close": f"{price - 5:.2f}"}
    assert reasons(replace_last(base, "D1", **near)) == ["TARGET_TOO_CLOSE"]
    # H4 falling while H1 rises.
    falling = [b for b in mirrored(base)["bars"] if b["timeframe"] == "H4"]
    mixed = [b for b in base["bars"] if b["timeframe"] != "H4"] + falling
    assert reasons(base | {"bars": mixed}) == ["NO_TREND"]
    without = [b for b in base["bars"] if b["timeframe"] != "H4"]
    assert reasons(base | {"bars": without}) == ["WARMING_UP:H4.bias"]
    late = AS_OF + timedelta(seconds=60)
    assert reasons(base | {"asOf": z(late)}) == ["TRIGGER_TOO_OLD"]


def test_a_level_far_enough_ahead_becomes_the_target() -> None:
    base = rising_pullback()
    price = float(base["quote"]["ask"])
    evaluation = evaluate(replace_last(base, "D1", high=f"{price + 15:.2f}"))
    assert evaluation.candidates[0].takeProfit == f"{price + 15:.2f}"
    assert evaluation.evidence[-1].evidenceId == "d1-target"


def test_a_running_day_cannot_supply_a_target() -> None:
    today = bar("D1", NOW + timedelta(hours=10), (4000, 9000, 3000, 4000))
    base = rising_pullback()
    response = TestClient(create_app(Settings())).post(
        "/internal/v1/analyze", json=base | {"bars": [*base["bars"], today]}
    )
    assert response.status_code == 422
    assert "not closed" in response.json()["detail"]


def test_the_endpoint_returns_what_the_engine_returns() -> None:
    client = TestClient(create_app(Settings()))
    response = client.post("/internal/v1/analyze", json=rising_pullback())
    assert AnalysisResult.model_validate(response.json()) == analyze(parse(rising_pullback()))
    (definition,) = client.get("/internal/v1/strategies").json()
    assert definition["strategyId"] == "trend_pullback_v1"
    assert definition["parameters"]["min_reward_risk"] == "2"


@pytest.mark.parametrize(
    ("at", "open_"),
    [
        # London opens at 08:00 local time: 08:00 UTC in winter, 07:00 UTC in summer.
        (datetime(2026, 1, 14, 7, 30, tzinfo=UTC), False),
        (datetime(2026, 7, 15, 7, 30, tzinfo=UTC), True),
        # New York closes at 17:00 local time.
        (datetime(2026, 1, 14, 21, 59, tzinfo=UTC), True),
        (datetime(2026, 7, 15, 21, 30, tzinfo=UTC), False),
        (datetime(2026, 1, 17, 14, 0, tzinfo=UTC), False),
    ],
)
def test_sessions_follow_local_time(at: datetime, open_: bool) -> None:
    assert in_session(at) is open_


@given(st.decimals(min_value=1000, max_value=9000, places=2))
def test_a_price_already_on_the_tick_is_left_alone(price: Decimal) -> None:
    tick = Decimal("0.01")
    assert floor_tick(float(price), tick) == ceil_tick(float(price), tick) == price
