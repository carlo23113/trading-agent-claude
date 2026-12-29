"""Bridge skeleton. There is no terminal connection and no write endpoint in this release."""

from typing import Literal

from fastapi import FastAPI
from pydantic import BaseModel


class Health(BaseModel):
    status: Literal["ok"] = "ok"
    service: Literal["mt5-bridge"] = "mt5-bridge"
    terminal: Literal["NOT_IMPLEMENTED"] = "NOT_IMPLEMENTED"
    writes_enabled: Literal[False] = False


def create_app() -> FastAPI:
    app = FastAPI(title="XAUUSD MT5 bridge", version="0.1.0")

    @app.get("/internal/v1/health")
    def health() -> Health:
        return Health()

    return app


app = create_app()
