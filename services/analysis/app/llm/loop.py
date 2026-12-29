"""Runs one model conversation inside hard limits. Whatever goes wrong, the answer is WAIT."""

import asyncio
import hashlib
import json
import time
import unicodedata
from collections.abc import Callable
from typing import Any

from app.llm.model import Model, ToolCall, ToolResult
from app.llm.prompt import PROMPT, PROMPT_HASH, PROMPT_VERSION
from app.llm.tools import SUBMIT, TOOLS, SubmitArguments, Toolbox, ToolError, parse
from app.models.contracts import Decision, DecisionRequest, DecisionRun


async def decide(request: DecisionRequest, model: Model) -> DecisionRun:
    run = _Run(request, model)
    code: str | None = None
    try:
        async with asyncio.timeout(request.limits.timeoutMs / 1000):
            decision = await run.converse()
    except TimeoutError:
        code = "TIMEOUT"
    except ToolError as error:
        code = error.code
    except Exception:
        # The provider's message may contain anything, including secrets, so it is not passed on.
        code = "PROVIDER_ERROR"
    if code is not None:
        decision = _wait(request, code)
    return DecisionRun.model_validate(
        {
            "schemaVersion": "1.0",
            "runId": request.runId,
            "snapshotId": request.snapshot.id,
            "provider": model.provider,
            "model": model.name,
            "promptVersion": PROMPT_VERSION,
            "promptHash": PROMPT_HASH,
            "errorCode": code,
            "decision": decision.model_dump(),
            "toolCalls": run.log,
            "inputTokens": run.input_tokens,
            "outputTokens": run.output_tokens,
            "latencyMs": _since(run.started),
        }
    )


class _Run:
    def __init__(self, request: DecisionRequest, model: Model) -> None:
        self.request, self.model = request, model
        self.started = time.monotonic()
        self.log: list[dict[str, Any]] = []
        self.input_tokens = self.output_tokens = 0

    async def converse(self) -> Decision:
        toolbox, history = Toolbox(self.request), list[ToolResult]()
        task = json.dumps(
            {"snapshotId": self.request.snapshot.id, "macroSnapshotId": self.request.macro.id}
        )
        limits = self.request.limits
        while True:
            reply = await self.model.respond(PROMPT, task, tuple(history), TOOLS)
            self.input_tokens += reply.input_tokens
            self.output_tokens += reply.output_tokens
            if self.input_tokens + self.output_tokens > limits.maxTokens:
                raise ToolError("TOKEN_LIMIT")
            if reply.refused:
                raise ToolError("REFUSAL")
            # Exactly one call at a time, so a decision never races the facts it rests on.
            if len(reply.calls) != 1:
                raise ToolError("INVALID_OUTPUT")
            (call,) = reply.calls
            if call.name == SUBMIT:
                return self._logged(call, self._submit)
            if len(history) >= limits.maxToolCalls:
                raise ToolError("TOO_MANY_TOOL_CALLS")
            content = self._logged(call, toolbox.answer)
            history.append(ToolResult(call, content))

    def _submit(self, call: ToolCall) -> tuple[Decision, None]:
        return check(self.request, call.arguments), None

    def _logged[T](self, call: ToolCall, action: Callable[[ToolCall], tuple[T, str | None]]) -> T:
        """Records hashes, not contents: enough to prove what was exchanged."""
        known = {tool["name"] for tool in TOOLS}
        entry = {
            "ordinal": len(self.log),
            # An invented name is outside text, so it is not stored.
            "tool": call.name if call.name in known else "unknown",
            "accepted": False,
            "argsHash": _hash(call.arguments),
            "resultHash": None,
            "latencyMs": 0,
        }
        self.log.append(entry)
        started = time.monotonic()
        result, content = action(call)
        entry |= {
            "accepted": True,
            "resultHash": None if content is None else _hash(content),
            "latencyMs": _since(started),
        }
        return result


def check(request: DecisionRequest, arguments: str) -> Decision:
    """Accepts a decision only if everything it refers to was offered in this request."""
    given = parse(SubmitArguments, arguments, "INVALID_OUTPUT")
    if given.snapshotId != request.snapshot.id:
        raise ToolError("WRONG_SNAPSHOT")
    if len(set(given.evidenceIds)) != len(given.evidenceIds):
        raise ToolError("INVALID_EVIDENCE")
    known = {x.evidenceId for e in request.evaluations for x in e.evidence}
    known |= {x.evidenceId for x in request.macro.events}
    if given.action == "SELECT":
        offered = {c.candidateId: c for e in request.evaluations for c in e.candidates}
        candidate = offered.get(given.candidateId or "")
        if candidate is None:
            raise ToolError("UNKNOWN_CANDIDATE")
        if given.reasonCode != "SETUP_ELIGIBLE":
            raise ToolError("INVALID_OUTPUT")
        # It must rest on this candidate's own evidence, not only on something else.
        if not set(given.evidenceIds) & set(candidate.evidenceIds):
            raise ToolError("INVALID_EVIDENCE")
    elif given.candidateId is not None or given.reasonCode == "SETUP_ELIGIBLE":
        raise ToolError("INVALID_OUTPUT")
    if not set(given.evidenceIds) <= known:
        raise ToolError("INVALID_EVIDENCE")
    try:
        return Decision.model_validate(
            {"schemaVersion": "1.0", **given.model_dump(), "summary": _printable(given.summary)}
        )
    except ValueError as error:
        raise ToolError("INVALID_OUTPUT") from error


def _wait(request: DecisionRequest, code: str) -> Decision:
    return Decision(
        schemaVersion="1.0",
        action="WAIT",
        snapshotId=request.snapshot.id,
        candidateId=None,
        evidenceIds=[],
        reasonCode="DATA_UNAVAILABLE",
        summary=f"No usable answer from the model ({code}).",
    )


def _printable(text: str) -> str:
    """Drops control and direction-changing characters, which can disguise what is shown."""
    kept = (c if unicodedata.category(c)[0] != "C" else " " for c in text)
    return " ".join("".join(kept).split())


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()


def _since(started: float) -> int:
    return round((time.monotonic() - started) * 1000)
