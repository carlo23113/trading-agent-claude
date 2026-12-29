from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from hypothesis import given
from hypothesis import strategies as st

from app.identity import (
    ACCOUNT_TRADE_MODE_CONTEST,
    ACCOUNT_TRADE_MODE_DEMO,
    ACCOUNT_TRADE_MODE_REAL,
    ExpectedDemo,
    IdentityRefusedError,
    ReportedAccount,
    assert_expected_demo,
)
from app.main import create_app

EXPECTED = ExpectedDemo(login=1001, server="Fictional-Demo")
DEMO = ReportedAccount(login=1001, server="Fictional-Demo", trade_mode=ACCOUNT_TRADE_MODE_DEMO)


def test_expected_demo_is_accepted() -> None:
    assert_expected_demo(DEMO, EXPECTED)


@pytest.mark.parametrize(
    ("reported", "expected"),
    [
        (ReportedAccount(1001, "Fictional-Demo", ACCOUNT_TRADE_MODE_REAL), EXPECTED),
        (ReportedAccount(1001, "Fictional-Demo", ACCOUNT_TRADE_MODE_CONTEST), EXPECTED),
        (ReportedAccount(1002, "Fictional-Demo", ACCOUNT_TRADE_MODE_DEMO), EXPECTED),
        (ReportedAccount(1001, "Fictional-Live", ACCOUNT_TRADE_MODE_DEMO), EXPECTED),
        (None, EXPECTED),
        (DEMO, None),
    ],
)
def test_everything_else_is_refused(
    reported: ReportedAccount | None, expected: ExpectedDemo | None
) -> None:
    with pytest.raises(IdentityRefusedError):
        assert_expected_demo(reported, expected)


@given(st.integers().filter(lambda mode: mode != ACCOUNT_TRADE_MODE_DEMO))
def test_unknown_trade_modes_are_refused(mode: int) -> None:
    with pytest.raises(IdentityRefusedError):
        assert_expected_demo(ReportedAccount(1001, "Fictional-Demo", mode), EXPECTED)


def test_only_health_is_exposed() -> None:
    app = create_app()
    paths = app.openapi()["paths"]
    assert {path: set(ops) for path, ops in paths.items()} == {"/internal/v1/health": {"get"}}
    assert TestClient(app).get("/internal/v1/health").json()["writes_enabled"] is False


def test_no_order_submission_code_exists() -> None:
    for path in (Path(__file__).parents[1] / "app").rglob("*.py"):
        source = path.read_text()
        assert "order_send" not in source
        assert "import MetaTrader5" not in source
