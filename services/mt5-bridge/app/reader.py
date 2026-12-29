"""Turns terminal data into shared contracts. Every read first proves which account is connected."""

import hashlib
import json
import math
import threading
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any, Literal
from zoneinfo import ZoneInfo

from app.config import Settings
from app.identity import ExpectedDemo, ReportedAccount, assert_expected_demo
from app.models.contracts import AccountSnapshot, Bar, Instrument, Quote
from app.terminal import TIMEFRAMES, ReadOnlyTerminal, TerminalUnavailableError

Timeframe = Literal["M5", "M15", "H1", "H4", "D1"]
DURATION: dict[Timeframe, timedelta] = {
    "M5": timedelta(minutes=5),
    "M15": timedelta(minutes=15),
    "H1": timedelta(hours=1),
    "H4": timedelta(hours=4),
    "D1": timedelta(days=1),
}
OPERATIONS = {
    0: [],
    1: ["BUY", "CLOSE"],
    2: ["SELL", "CLOSE"],
    3: ["CLOSE"],
    4: ["BUY", "SELL", "CLOSE"],
}


class DataRefusedError(Exception):
    """The terminal answered, but the answer cannot be trusted."""


def iso(at: datetime) -> str:
    return at.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def decimal(value: float, digits: int | None = None) -> str:
    """Exact decimal text: at the instrument's precision, or as the shortest faithful form."""
    if not math.isfinite(value):
        raise DataRefusedError("the terminal returned a non-finite number")
    if digits is not None:
        return f"{value:.{digits}f}"
    text = format(Decimal(repr(value)), "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


class Mt5Reader:
    def __init__(
        self,
        terminal: ReadOnlyTerminal,
        settings: Settings,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._terminal = terminal
        self._settings = settings
        self._now = now
        self._zone = ZoneInfo(settings.server_timezone)
        self._expected = ExpectedDemo(settings.expected_demo_account, settings.expected_demo_server)
        # The MetaTrader5 package is one shared connection.
        self._lock = threading.Lock()

    def account(self) -> AccountSnapshot:
        with self._lock:
            info = self._verified_account()
            now = iso(self._now())
            return AccountSnapshot(
                schemaVersion="1.0",
                accountId=f"mt5-demo-{hashlib.sha256(str(info.login).encode()).hexdigest()[:12]}",
                mode="DEMO",
                brokerServer=info.server,
                brokerTradeMode="DEMO",
                currency=info.currency,
                # MT5 gives account state no timestamp of its own.
                brokerAt=now,
                receivedAt=now,
                equity=decimal(info.equity, 2),
                balance=decimal(info.balance, 2),
                marginFree=decimal(info.margin_free, 2),
                marginUsed=decimal(info.margin, 2),
                positionsFingerprint=self._fingerprint(),
                source="DEMO_BROKER",
            )

    def instrument(self) -> Instrument:
        with self._lock:
            self._verified_account()
            info = self._symbol()
            filling = [name for bit, name in ((1, "FOK"), (2, "IOC")) if info.filling_mode & bit]
            return Instrument.model_validate(
                {
                    "schemaVersion": "1.0",
                    "symbol": "XAUUSD",
                    "brokerSymbol": info.name,
                    "digits": info.digits,
                    "point": decimal(info.point, info.digits),
                    "tickSize": decimal(info.trade_tick_size),
                    "tickValue": decimal(info.trade_tick_value),
                    "contractSize": decimal(info.trade_contract_size),
                    "volumeMin": decimal(info.volume_min),
                    "volumeMax": decimal(info.volume_max),
                    "volumeStep": decimal(info.volume_step),
                    "stopsLevelPoints": info.trade_stops_level,
                    "freezeLevelPoints": info.trade_freeze_level,
                    # RETURN has no flag of its own; it is what remains when neither is offered.
                    "fillingModes": filling or ["RETURN"],
                    "allowedOperations": OPERATIONS.get(info.trade_mode, []),
                    "marginCurrency": info.currency_margin,
                    "profitCurrency": info.currency_profit,
                    "version": 1,
                    "capturedAt": iso(self._now()),
                    "source": "DEMO_BROKER",
                }
            )

    def quote(self) -> Quote:
        with self._lock:
            self._verified_account()
            info = self._symbol()
            tick = self._required(self._terminal.symbol_info_tick(info.name), "tick")
            if not 0 < tick.bid < tick.ask:
                raise DataRefusedError("the terminal returned an inverted or empty quote")
            return Quote(
                schemaVersion="1.0",
                id=f"mt5-{tick.time_msc}",
                symbol="XAUUSD",
                brokerSymbol=info.name,
                bid=decimal(tick.bid, info.digits),
                ask=decimal(tick.ask, info.digits),
                brokerAt=iso(self._past(tick.time_msc / 1000)),
                receivedAt=iso(self._now()),
                sequence=tick.time_msc,
                source="DEMO_BROKER",
            )

    def bars(self, timeframe: Timeframe, start: datetime, end: datetime) -> list[Bar]:
        """Closed bars opening in [start, end). The forming bar is never returned."""
        with self._lock:
            self._verified_account()
            info = self._symbol()
            # The tick proves the configured zone still matches the server before bars are trusted.
            tick = self._required(self._terminal.symbol_info_tick(info.name), "tick")
            self._past(tick.time_msc / 1000)
            rates = self._required(
                self._terminal.copy_rates_range(
                    info.name,
                    TIMEFRAMES[timeframe],
                    self._to_server(start),
                    self._to_server(end),
                ),
                "bars",
            )
            now = self._now()
            result = []
            for rate in rates:
                opened = self._from_server(int(rate["time"]))
                closed = self._from_server(int(rate["time"]) + DURATION[timeframe].total_seconds())
                if closed > now or not start <= opened < end:
                    continue
                result.append(
                    Bar(
                        schemaVersion="1.0",
                        symbol="XAUUSD",
                        brokerSymbol=info.name,
                        timeframe=timeframe,
                        openAt=iso(opened),
                        closeAt=iso(closed),
                        availableAt=iso(closed),
                        open=decimal(float(rate["open"]), info.digits),
                        high=decimal(float(rate["high"]), info.digits),
                        low=decimal(float(rate["low"]), info.digits),
                        close=decimal(float(rate["close"]), info.digits),
                        tickVolume=int(rate["tick_volume"]),
                        spreadPoints=int(rate["spread"]),
                        closed=True,
                        revision=0,
                        source="DEMO_BROKER",
                    )
                )
            return result

    def _verified_account(self) -> Any:
        info = self._terminal.account_info()
        reported = info and ReportedAccount(info.login, info.server, info.trade_mode)
        assert_expected_demo(reported, self._expected)
        return info

    def _symbol(self) -> Any:
        info = self._required(self._terminal.symbol_info(self._settings.broker_symbol), "symbol")
        if info.name != self._settings.broker_symbol:
            raise DataRefusedError("the terminal returned a different symbol")
        return info

    def _fingerprint(self) -> str:
        positions = self._required(self._terminal.positions_get(), "positions")
        orders = self._required(self._terminal.orders_get(), "orders")
        state = [
            sorted([p.ticket, p.type, repr(p.volume), repr(p.sl), repr(p.tp)] for p in positions),
            sorted([o.ticket, o.type, repr(o.volume_current)] for o in orders),
        ]
        return hashlib.sha256(json.dumps(state).encode()).hexdigest()

    @staticmethod
    def _required(value: Any, what: str) -> Any:
        # The package reports failure as None, which must not be read as "empty".
        if value is None:
            raise TerminalUnavailableError(f"the terminal returned no {what}")
        return value

    def _from_server(self, stamp: float) -> datetime:
        """The stamp encodes the server's wall clock as if it were UTC."""
        wall = datetime.fromtimestamp(stamp, UTC).replace(tzinfo=self._zone)
        return wall.astimezone(UTC)

    def _to_server(self, at: datetime) -> datetime:
        return at.astimezone(self._zone).replace(tzinfo=UTC)

    def _past(self, stamp: float) -> datetime:
        at = self._from_server(stamp)
        if at - self._now() > timedelta(milliseconds=self._settings.max_clock_skew_ms):
            raise DataRefusedError("tick is in the future: check MT5_SERVER_TIMEZONE and the clock")
        return at
