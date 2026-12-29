"""Analysis settings. This service has no broker, database or queue configuration by design."""

from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore")

    # LIVE is not an accepted value, so the process cannot start with it.
    trading_mode: Literal["BACKTEST", "PAPER", "DEMO"] = "PAPER"
    allow_live_trading: Literal["false"] = "false"
    live_execution_compiled: Literal["false"] = "false"
    llm_provider: Literal["MOCK"] = "MOCK"
