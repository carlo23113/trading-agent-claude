from pathlib import Path

import pytest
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


def test_source_contains_no_trading_call() -> None:
    for path in (Path(__file__).parents[1] / "app").rglob("*.py"):
        source = path.read_text()
        assert "order_send" not in source, path
        assert "order_check" not in source, path
