from typing import Literal

from fastapi import APIRouter
from pydantic import BaseModel


class Health(BaseModel):
    status: Literal["ok"] = "ok"
    service: Literal["analysis"] = "analysis"
    llm_provider: str


def build_router(llm_provider: str) -> APIRouter:
    router = APIRouter()

    @router.get("/health")
    def health() -> Health:
        return Health(llm_provider=llm_provider)

    return router
