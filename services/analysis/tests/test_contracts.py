"""The generated models must agree with the TypeScript side on the same fixtures."""

import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel, ValidationError

from app.models import contracts

DATA = Path(__file__).parents[3] / "packages/test-fixtures/data"


def load(name: str) -> Any:
    return json.loads((DATA / f"{name}.json").read_text())


@pytest.mark.parametrize(
    ("model", "fixture"),
    [
        (contracts.Quote, "quote"),
        (contracts.Instrument, "instrument"),
        (contracts.AccountSnapshot, "account-simulated"),
        (contracts.MarketSnapshot, "market-snapshot"),
        (contracts.MacroSnapshot, "macro-snapshot"),
        (contracts.Candidate, "candidate"),
        (contracts.Decision, "decision"),
        (contracts.ApprovedIntent, "intent-open"),
    ],
)
def test_fixture_round_trips(model: type[BaseModel], fixture: str) -> None:
    data = load(fixture)
    assert model.model_validate(data).model_dump(mode="json") == data


def test_bars_round_trip() -> None:
    for bar in load("bars"):
        assert contracts.Bar.model_validate(bar).model_dump(mode="json") == bar


@pytest.mark.parametrize(
    ("model", "fixture", "change"),
    [
        (contracts.ApprovedIntent, "intent-open", {"mode": "LIVE"}),
        (contracts.ApprovedIntent, "intent-open", {"leverage": "500"}),
        (contracts.Quote, "quote", {"bid": 3999.9}),
        (contracts.Quote, "quote", {"bid": "0.00"}),
        (contracts.Quote, "quote", {"symbol": "EURUSD"}),
        (contracts.Quote, "quote", {"brokerAt": "2026-12-01T14:05:01+08:00"}),
        (contracts.Decision, "decision", {"quantity": "1.00"}),
    ],
)
def test_rejections_match_typescript(
    model: type[BaseModel], fixture: str, change: dict[str, Any]
) -> None:
    with pytest.raises(ValidationError):
        model.model_validate({**load(fixture), **change})
