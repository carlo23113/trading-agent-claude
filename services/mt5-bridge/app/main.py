"""MT5 bridge, read-only. There is no endpoint, function or setting that can place an order.

Run on the Windows host: uv run uvicorn --factory app.main:from_environment --host 127.0.0.1
"""

import secrets
from datetime import datetime
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import AwareDatetime, BaseModel

from app.config import Settings
from app.identity import IdentityRefusedError
from app.models.contracts import AccountSnapshot, Bar, Instrument, Quote
from app.reader import DURATION, DataRefusedError, Mt5Reader, Timeframe
from app.terminal import TerminalUnavailableError, connect

MAX_BARS = 5000


class Health(BaseModel):
    status: Literal["ok"] = "ok"
    service: Literal["mt5-bridge"] = "mt5-bridge"
    writes_enabled: Literal[False] = False


def create_app(settings: Settings, reader: Mt5Reader) -> FastAPI:
    app = FastAPI(title="XAUUSD MT5 bridge", version="0.2.0", docs_url=None, redoc_url=None)
    bearer = HTTPBearer(auto_error=False)
    token = settings.bridge_read_token.get_secret_value().encode()

    def authorised(
        credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    ) -> None:
        supplied = credentials.credentials.encode() if credentials else b""
        if not secrets.compare_digest(supplied, token):
            raise HTTPException(401, "a valid service token is required")

    @app.exception_handler(IdentityRefusedError)
    @app.exception_handler(TerminalUnavailableError)
    @app.exception_handler(DataRefusedError)
    def unavailable(_request: Request, error: Exception) -> JSONResponse:
        code = {
            IdentityRefusedError: "IDENTITY_REFUSED",
            TerminalUnavailableError: "TERMINAL_UNAVAILABLE",
            DataRefusedError: "DATA_REFUSED",
        }[type(error)]
        return JSONResponse({"code": code, "message": str(error)}, status_code=503)

    @app.get("/internal/v1/health")
    def health() -> Health:
        return Health()

    guard = [Depends(authorised)]

    @app.get("/internal/v1/account", dependencies=guard)
    def account() -> AccountSnapshot:
        return reader.account()

    @app.get("/internal/v1/instruments", dependencies=guard)
    def instruments() -> list[Instrument]:
        return [reader.instrument()]

    @app.get("/internal/v1/quotes", dependencies=guard)
    def quotes() -> Quote:
        return reader.quote()

    @app.get("/internal/v1/bars", dependencies=guard)
    def bars(
        timeframe: Timeframe,
        start: Annotated[AwareDatetime, Query(alias="from")],
        end: Annotated[AwareDatetime, Query(alias="to")],
    ) -> list[Bar]:
        _check_range(timeframe, start, end)
        return reader.bars(timeframe, start, end)

    return app


def _check_range(timeframe: Timeframe, start: datetime, end: datetime) -> None:
    if not start < end or (end - start) / DURATION[timeframe] > MAX_BARS:
        raise HTTPException(422, f"the range must be positive and at most {MAX_BARS} bars")


def from_environment() -> FastAPI:
    settings = Settings()
    return create_app(settings, Mt5Reader(connect(settings.terminal_path), settings))
