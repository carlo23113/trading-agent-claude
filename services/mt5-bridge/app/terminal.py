"""The only module that touches the MetaTrader5 package, and only its read functions."""

import importlib
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

READ_FUNCTIONS = (
    "account_info",
    "symbol_info",
    "symbol_info_tick",
    "copy_rates_range",
    "positions_get",
    "orders_get",
)
TIMEFRAMES = {"M5": 5, "M15": 15, "H1": 16385, "H4": 16388, "D1": 16408}


class TerminalUnavailableError(Exception):
    """The terminal is not installed, not running, or returned nothing."""


@dataclass(frozen=True, slots=True)
class ReadOnlyTerminal:
    """Holds the read functions and nothing else, so no trading call is reachable from here."""

    account_info: Callable[[], Any]
    symbol_info: Callable[[str], Any]
    symbol_info_tick: Callable[[str], Any]
    copy_rates_range: Callable[..., Any]
    positions_get: Callable[[], Any]
    orders_get: Callable[[], Any]


def read_only(module: Any) -> ReadOnlyTerminal:
    return ReadOnlyTerminal(**{name: getattr(module, name) for name in READ_FUNCTIONS})


def connect(terminal_path: str | None) -> ReadOnlyTerminal:
    """Attach to a terminal the operator has already logged in. No credentials are passed."""
    try:
        module = importlib.import_module("MetaTrader5")
    except ImportError as error:
        raise TerminalUnavailableError("the MetaTrader5 package is not installed") from error
    if not (module.initialize(terminal_path) if terminal_path else module.initialize()):
        raise TerminalUnavailableError("the MetaTrader 5 terminal could not be initialised")
    return read_only(module)
