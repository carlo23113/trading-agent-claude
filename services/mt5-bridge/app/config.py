"""Bridge settings. The MT5 password is never one of them: the operator logs in to the terminal."""

from typing import Annotated, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import AfterValidator, Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


def _known_zone(name: str) -> str:
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError) as error:
        raise ValueError("must be an IANA time zone") from error
    return name


class Settings(BaseSettings):
    """Every field without a default must be set, or the bridge does not start."""

    model_config = SettingsConfigDict(env_prefix="MT5_", extra="ignore")

    expected_demo_account: Annotated[int, Field(gt=0)]
    expected_demo_server: Annotated[str, Field(min_length=1)]
    broker_symbol: Annotated[str, Field(pattern=r"^[\w.#+-]{1,64}$")]
    # MT5 stamps bars and ticks with the broker's wall clock, not UTC, so the zone is required.
    server_timezone: Annotated[str, AfterValidator(_known_zone)]
    bridge_read_token: Annotated[SecretStr, Field(min_length=32)]
    terminal_path: str | None = None
    max_clock_skew_ms: Annotated[int, Field(ge=0, le=10_000)] = 2000
    allow_live_trading: Literal["false"] = "false"
