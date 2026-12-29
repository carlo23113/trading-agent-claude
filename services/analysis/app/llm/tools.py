"""The complete list of what a model can do: read the frozen request, and hand in a decision.

No tool can reach a database, the network, a file or a broker, because none is given one.
"""

import json
import re
from collections.abc import Callable
from typing import Any

from pydantic import BaseModel, ConfigDict, ValidationError

from app.llm.model import ToolCall
from app.models.contracts import DecisionRequest

SUBMIT = "submit_decision"
MAX_ARGUMENTS = 8_000


class ToolError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class _Arguments(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class SnapshotArguments(_Arguments):
    snapshotId: str


class MacroArguments(_Arguments):
    macroSnapshotId: str


class StatsArguments(_Arguments):
    strategyId: str
    version: str
    asOf: str


class SubmitArguments(_Arguments):
    action: str
    snapshotId: str
    candidateId: str | None
    evidenceIds: list[str]
    reasonCode: str
    summary: str


def _function(name: str, description: str, properties: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": "function",
        "name": name,
        "description": description,
        "strict": True,
        "parameters": {
            "type": "object",
            "additionalProperties": False,
            "properties": properties,
            "required": list(properties),
        },
    }


_TEXT = {"type": "string"}
_SNAPSHOT = {"snapshotId": _TEXT}
TOOLS: tuple[dict[str, Any], ...] = (
    _function("get_market_snapshot", "Features, regime and freshness of the snapshot.", _SNAPSHOT),
    _function("get_strategy_candidates", "Eligible candidates and their evidence.", _SNAPSHOT),
    _function(
        "get_macro_context", "Economic releases and blackout state.", {"macroSnapshotId": _TEXT}
    ),
    _function("get_exposure_summary", "Summary of open risk.", _SNAPSHOT),
    _function(
        "get_strategy_stats",
        "Past results of a strategy, with sample size.",
        {"strategyId": _TEXT, "version": _TEXT, "asOf": _TEXT},
    ),
    _function(
        SUBMIT,
        "Hand in the decision. This records advice; it places no order.",
        {
            "action": {"type": "string", "enum": ["SELECT", "WAIT"]},
            "snapshotId": _TEXT,
            "candidateId": {"type": ["string", "null"]},
            "evidenceIds": {"type": "array", "items": _TEXT},
            "reasonCode": {
                "type": "string",
                "enum": [
                    "SETUP_ELIGIBLE",
                    "NO_SETUP",
                    "CONFLICT",
                    "DATA_UNAVAILABLE",
                    "NEWS_RISK",
                ],
            },
            "summary": _TEXT,
        },
    ),
)


def parse[T: BaseModel](model: type[T], arguments: str, code: str) -> T:
    if len(arguments) > MAX_ARGUMENTS:
        raise ToolError(code)
    try:
        return model.model_validate_json(arguments)
    except ValidationError as error:
        raise ToolError(code) from error


class Toolbox:
    """Answers read-only calls for exactly one request."""

    def __init__(self, request: DecisionRequest) -> None:
        self._request = request
        self._readers: dict[str, Callable[[str], Any]] = {
            "get_market_snapshot": self._market,
            "get_strategy_candidates": self._candidates,
            "get_macro_context": self._macro,
            "get_exposure_summary": self._exposure,
            "get_strategy_stats": self._stats,
        }

    def answer(self, call: ToolCall) -> tuple[str, str]:
        """The content twice: once to send, once to hash for the log."""
        content = self.read(call.name, call.arguments)
        return content, content

    def read(self, name: str, arguments: str) -> str:
        reader = self._readers.get(name)
        if reader is None:
            raise ToolError("FORBIDDEN_TOOL")
        return json.dumps(_plain(reader(arguments)), sort_keys=True, separators=(",", ":"))

    def _own_snapshot(self, arguments: str) -> None:
        asked = parse(SnapshotArguments, arguments, "INVALID_TOOL_ARGUMENTS").snapshotId
        if asked != self._request.snapshot.id:
            raise ToolError("WRONG_SNAPSHOT")

    def _market(self, arguments: str) -> Any:
        self._own_snapshot(arguments)
        s = self._request.snapshot
        return {
            "snapshotId": s.id,
            "asOf": s.asOf,
            "status": s.status,
            "missingFields": s.missingFields,
            "regime": s.regime,
            "features": [f.model_dump() for f in s.features],
        }

    def _candidates(self, arguments: str) -> Any:
        self._own_snapshot(arguments)
        return {
            "candidates": [c.model_dump() for e in self._request.evaluations for c in e.candidates],
            "evidence": [x.model_dump() for e in self._request.evaluations for x in e.evidence],
        }

    def _macro(self, arguments: str) -> Any:
        asked = parse(MacroArguments, arguments, "INVALID_TOOL_ARGUMENTS").macroSnapshotId
        if asked != self._request.macro.id:
            raise ToolError("WRONG_SNAPSHOT")
        # Which providers we use is not the model's business.
        return self._request.macro.model_dump(exclude={"sources", "contentHash", "source"})

    def _exposure(self, arguments: str) -> Any:
        self._own_snapshot(arguments)
        return {"status": "UNAVAILABLE", "reason": "No risk ledger exists yet"}

    def _stats(self, arguments: str) -> Any:
        asked = parse(StatsArguments, arguments, "INVALID_TOOL_ARGUMENTS")
        offered = {(e.strategyId, e.strategyVersion) for e in self._request.evaluations}
        if (asked.strategyId, asked.version) not in offered:
            raise ToolError("INVALID_TOOL_ARGUMENTS")
        if asked.asOf != self._request.snapshot.asOf:
            raise ToolError("WRONG_SNAPSHOT")
        return {"status": "UNAVAILABLE", "sampleSize": 0, "reason": "Not evaluated yet"}


# Everything we send is an identifier, a number or a time, none of which contain spaces. Anything
# else can only have come from outside, and might try to give orders.
_SAFE = re.compile(r"[A-Za-z0-9_.:@+/-]{0,128}")


def _plain(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _plain(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_plain(item) for item in value]
    if isinstance(value, str) and not _SAFE.fullmatch(value):
        return "[text removed]"
    return value
