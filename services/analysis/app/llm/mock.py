"""A stand-in for a model: a fixed rule, free, offline and the same every time.

It has no judgement. Its choices say nothing about how a real model would decide.
"""

import json
from collections.abc import Sequence
from typing import Any

from app.llm.model import Reply, ToolCall, ToolResult


class MockModel:
    provider = "MOCK"
    name = "mock-rule-1"

    async def respond(
        self,
        instructions: str,
        task: str,
        history: Sequence[ToolResult],
        tools: Sequence[dict[str, Any]],
    ) -> Reply:
        ids = json.loads(task)
        snapshot = {"snapshotId": ids["snapshotId"]}
        steps = [
            ("get_market_snapshot", snapshot),
            ("get_strategy_candidates", snapshot),
            ("get_macro_context", {"macroSnapshotId": ids["macroSnapshotId"]}),
        ]
        if len(history) < len(steps):
            name, arguments = steps[len(history)]
        else:
            name, arguments = "submit_decision", self._choose(ids["snapshotId"], history)
        return Reply(calls=[ToolCall(f"call-{len(history)}", name, json.dumps(arguments))])

    @staticmethod
    def _choose(snapshot_id: str, history: Sequence[ToolResult]) -> dict[str, Any]:
        market, offered, macro = (json.loads(result.content) for result in history)

        def answer(action: str, reason: str, summary: str, **more: Any) -> dict[str, Any]:
            return {
                "action": action,
                "snapshotId": snapshot_id,
                "candidateId": None,
                "evidenceIds": [],
                "reasonCode": reason,
                "summary": summary,
            } | more

        if market["status"] != "FRESH":
            return answer("WAIT", "DATA_UNAVAILABLE", "The snapshot is not complete and fresh.")
        if macro["riskFlag"] != "NORMAL":
            return answer("WAIT", "NEWS_RISK", "A high-impact release is close.")
        candidates = offered["candidates"]
        if not candidates:
            return answer("WAIT", "NO_SETUP", "No candidate was offered.")
        if len({c["side"] for c in candidates}) > 1:
            return answer("WAIT", "CONFLICT", "Candidates point in opposite directions.")
        first = candidates[0]
        return answer(
            "SELECT",
            "SETUP_ELIGIBLE",
            f"Fixed rule: took the first of {len(candidates)} candidates. No news is close.",
            candidateId=first["candidateId"],
            evidenceIds=first["evidenceIds"],
        )
