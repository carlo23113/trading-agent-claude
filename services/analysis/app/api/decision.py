from fastapi import APIRouter

from app.llm.loop import decide
from app.llm.model import Model
from app.models.contracts import DecisionRequest, DecisionRun


def build_router(model: Model) -> APIRouter:
    router = APIRouter(prefix="/internal/v1")

    @router.post("/decide")
    async def run_decision(request: DecisionRequest) -> DecisionRun:
        """Asks the model to pick a candidate or wait. The result is advice, not an order."""
        return await decide(request, model)

    return router
