from fastapi import FastAPI

from app.api.analysis import router as analysis_router
from app.api.health import build_router
from app.config import Settings


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    app = FastAPI(title="XAUUSD analysis", version="0.1.0")
    app.include_router(build_router(settings.llm_provider))
    app.include_router(analysis_router)
    return app


app = create_app()
