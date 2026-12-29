from fastapi import APIRouter, HTTPException

from app.engine import analyze
from app.models.contracts import AnalysisRequest, AnalysisResult, StrategyDefinition
from app.strategies import definitions

router = APIRouter(prefix="/internal/v1")


@router.get("/strategies")
def list_strategies() -> list[StrategyDefinition]:
    return definitions()


@router.post("/analyze")
def run_analysis(request: AnalysisRequest) -> AnalysisResult:
    """A pure calculation. It is a POST only because the input is large."""
    try:
        return analyze(request)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
