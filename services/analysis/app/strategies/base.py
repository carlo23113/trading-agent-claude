"""What a strategy is. A strategy is a pure function of its context and parameters."""

from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass, field
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal
from typing import Any, ClassVar

from pydantic import BaseModel, ConfigDict

from app.features.market import Market
from app.features.registry import FeatureSet
from app.models.contracts import Candidate, Evidence, Instrument


class Parameters(BaseModel):
    """Research hypotheses with explicit units in their names, not validated trading rules."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    def published(self) -> dict[str, Any]:
        return {
            name: value if isinstance(value, int) else str(value)
            for name, value in self.model_dump().items()
        }


@dataclass(frozen=True, slots=True)
class Context:
    snapshot_id: str
    market: Market
    features: FeatureSet
    instrument: Instrument


@dataclass(frozen=True, slots=True)
class Outcome:
    """Either candidates with their evidence, or the reasons there are none."""

    reasons: Sequence[str] = ()
    candidates: Sequence[Candidate] = ()
    evidence: Sequence[Evidence] = field(default=())


class Strategy(ABC):
    strategy_id: ClassVar[str]
    version: ClassVar[str]
    description: ClassVar[str]
    parameters: Parameters

    @abstractmethod
    def evaluate(self, context: Context) -> Outcome: ...


def floor_tick(price: float | Decimal, tick: Decimal) -> Decimal:
    return (exact(price) / tick).to_integral_value(ROUND_FLOOR) * tick


def ceil_tick(price: float | Decimal, tick: Decimal) -> Decimal:
    return (exact(price) / tick).to_integral_value(ROUND_CEILING) * tick


def exact(price: float | Decimal) -> Decimal:
    """Drops binary noise, so a level at 4050.60 is not floored to 4050.59."""
    return price if isinstance(price, Decimal) else Decimal(f"{price:.8f}")
