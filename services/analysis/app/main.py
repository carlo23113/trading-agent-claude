from fastapi import FastAPI

from app.api.analysis import router as analysis_router
from app.api.decision import build_router as build_decision_router
from app.api.health import build_router
from app.config import Settings
from app.llm.mock import MockModel


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    app = FastAPI(title="XAUUSD analysis", version="0.1.0")
    app.include_router(build_router(settings.llm_provider))
    app.include_router(analysis_router)
    # MOCK is the only provider the settings accept.
    app.include_router(build_decision_router(MockModel()))
    return app


app = create_app()
