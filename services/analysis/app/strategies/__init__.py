"""Every known strategy, and the hash that ties a version to the code behind it."""

import hashlib
from pathlib import Path

from app.models.contracts import StrategyDefinition
from app.strategies.base import Strategy
from app.strategies.trend_pullback import TrendPullback

STRATEGIES: tuple[Strategy, ...] = (TrendPullback(),)


def code_hash() -> str:
    """Covers the engine, features and strategies: a change to any can change a candidate."""
    root = Path(__file__).parents[1]
    digest = hashlib.sha256()
    sources = [root / "engine.py", *root.glob("features/*.py"), *root.glob("strategies/*.py")]
    for path in sorted(sources):
        digest.update(path.relative_to(root).as_posix().encode())
        # Line endings may differ between checkouts without changing behaviour.
        digest.update(path.read_bytes().replace(b"\r\n", b"\n"))
    return digest.hexdigest()


CODE_HASH = code_hash()


def definitions() -> list[StrategyDefinition]:
    return [
        StrategyDefinition(
            strategyId=strategy.strategy_id,
            version=strategy.version,
            description=strategy.description,
            codeHash=CODE_HASH,
            parameters=strategy.parameters.published(),
        )
        for strategy in STRATEGIES
    ]
