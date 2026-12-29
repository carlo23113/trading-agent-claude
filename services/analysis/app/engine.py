"""Request in, result out. No clock, network, storage or model call."""

import math

from app.features.market import build_market
from app.features.registry import FEATURE_VERSION, compute_features
from app.models.contracts import AnalysisRequest, AnalysisResult, Feature, StrategyEvaluation
from app.strategies import CODE_HASH, STRATEGIES
from app.strategies.base import Context, Outcome
from app.strategies.trend_pullback import iso


def analyze(request: AnalysisRequest) -> AnalysisResult:
    market = build_market(request)
    features = compute_features(market)
    context = Context(request.snapshotId, market, features, request.instrument)
    known = {(s.strategy_id, s.version): s for s in STRATEGIES}

    evaluations = []
    for asked in request.strategies:
        strategy = known.get((asked.strategyId, asked.version))
        if not asked.enabled:
            status, outcome = "DISABLED", Outcome()
        elif strategy is None:
            status, outcome = "NOT_ELIGIBLE", Outcome(reasons=["UNKNOWN_VERSION"])
        elif asked.codeHash != CODE_HASH:
            status, outcome = "NOT_ELIGIBLE", Outcome(reasons=["CODE_CHANGED"])
        elif request.dataStatus != "FRESH":
            status, outcome = "NOT_ELIGIBLE", Outcome(reasons=["DATA_NOT_FRESH"])
        elif request.entryBlocks:
            status, outcome = "NOT_ELIGIBLE", Outcome(reasons=request.entryBlocks)
        else:
            outcome = strategy.evaluate(context)
            status = "CANDIDATE" if outcome.candidates else "NO_SETUP"
        evaluations.append(
            StrategyEvaluation.model_validate(
                {
                    "strategyId": asked.strategyId,
                    "strategyVersion": asked.version,
                    "outcome": status,
                    "reasons": list(outcome.reasons),
                    "candidates": [c.model_dump() for c in outcome.candidates],
                    "evidence": [e.model_dump() for e in outcome.evidence],
                }
            )
        )
    return AnalysisResult(
        schemaVersion="1.0",
        snapshotId=request.snapshotId,
        asOf=request.asOf,
        featureVersion=FEATURE_VERSION,
        features=[
            Feature(
                name=name,
                version=FEATURE_VERSION,
                value=None if item.value is None else _decimal(name, item.value),
                availableAt=iso(item.available_at),
            )
            for name, item in features.values.items()
        ],
        regime=features.regime,
        evaluations=evaluations,
    )


def _decimal(name: str, value: float) -> str:
    if not math.isfinite(value):
        raise ValueError(f"{name} is not finite")
    return f"{value:.8f}"
