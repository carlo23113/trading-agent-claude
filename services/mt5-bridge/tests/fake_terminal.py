"""Stands in for the MetaTrader5 module. Times are server wall-clock stamps, as MT5 sends them."""

from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from zoneinfo import ZoneInfo

SERVER_ZONE = "Europe/Athens"  # UTC+2 in winter, UTC+3 in summer
NOW = datetime(2026, 12, 2, 14, 5, 1, tzinfo=UTC)


def stamp(at: datetime) -> int:
    return int(at.astimezone(ZoneInfo(SERVER_ZONE)).replace(tzinfo=UTC).timestamp())


class FakeMt5:
    def __init__(self) -> None:
        self.account: Any = SimpleNamespace(
            login=1001,
            server="Fictional-Demo",
            trade_mode=0,
            currency="USD",
            equity=10000.0,
            balance=10000.0,
            margin_free=9900.5,
            margin=99.5,
        )
        self.symbol: Any = SimpleNamespace(
            name="XAUUSDm",
            digits=2,
            point=0.01,
            trade_tick_size=0.01,
            trade_tick_value=1.0,
            trade_contract_size=100.0,
            volume_min=0.01,
            volume_max=50.0,
            volume_step=0.01,
            trade_stops_level=10,
            trade_freeze_level=0,
            filling_mode=2,
            trade_mode=4,
            currency_margin="XAU",
            currency_profit="USD",
        )
        self.tick: Any = SimpleNamespace(bid=3999.9, ask=4000.1, time_msc=stamp(NOW) * 1000)
        self.rates: Any = [self.rate(datetime(2026, 12, 2, 13, m, tzinfo=UTC)) for m in (50, 55)]
        self.rates += [self.rate(datetime(2026, 12, 2, 14, m, tzinfo=UTC)) for m in (0, 5)]
        self.positions: Any = ()
        self.requested: Any = None

    @staticmethod
    def rate(at: datetime) -> dict[str, float]:
        prices = {"open": 4000.1, "high": 4001.0, "low": 3999.0, "close": 4000.0}
        return {"time": stamp(at), **prices, "tick_volume": 120, "spread": 20}

    def account_info(self) -> Any:
        return self.account

    def symbol_info(self, _name: str) -> Any:
        return self.symbol

    def symbol_info_tick(self, _name: str) -> Any:
        return self.tick

    def copy_rates_range(self, *args: Any) -> Any:
        self.requested = args
        return self.rates

    def positions_get(self) -> Any:
        return self.positions

    def orders_get(self) -> Any:
        return ()

    def order_send(self, _request: Any) -> Any:
        raise AssertionError("a trading function was called")
