"""Demo-only identity guard.

Decides from the trade mode the broker reports, never from an account name or request body.
The MetaTrader5 package is not a dependency yet; the integers mirror its documented
ACCOUNT_TRADE_MODE_* constants and must be re-verified against the package in Phase 1.
"""

from dataclasses import dataclass

ACCOUNT_TRADE_MODE_DEMO = 0
ACCOUNT_TRADE_MODE_CONTEST = 1
ACCOUNT_TRADE_MODE_REAL = 2


class IdentityRefusedError(Exception):
    """The connected account is not the expected demo account."""


@dataclass(frozen=True, slots=True)
class ExpectedDemo:
    login: int
    server: str


@dataclass(frozen=True, slots=True)
class ReportedAccount:
    login: int
    server: str
    trade_mode: int


def assert_expected_demo(reported: ReportedAccount | None, expected: ExpectedDemo | None) -> None:
    """Raise unless the account is positively identified as the one expected demo account."""
    if expected is None:
        raise IdentityRefusedError("no expected demo account is configured")
    if reported is None:
        raise IdentityRefusedError("account identity is unavailable")
    if reported.trade_mode != ACCOUNT_TRADE_MODE_DEMO:
        raise IdentityRefusedError("account trade mode is not DEMO")
    if reported.login != expected.login or reported.server != expected.server:
        raise IdentityRefusedError("account does not match the expected demo identity")
