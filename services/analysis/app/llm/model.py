"""What the loop needs from a model. An adapter only translates; it decides nothing."""

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Protocol


@dataclass(frozen=True, slots=True)
class ToolCall:
    call_id: str
    name: str
    #: Exactly as the model wrote it. The loop parses and checks it.
    arguments: str


@dataclass(frozen=True, slots=True)
class ToolResult:
    call: ToolCall
    content: str


@dataclass(frozen=True, slots=True)
class Reply:
    calls: Sequence[ToolCall] = ()
    text: str = ""
    refused: bool = False
    input_tokens: int = 0
    output_tokens: int = 0


class Model(Protocol):
    @property
    def provider(self) -> str: ...
    @property
    def name(self) -> str: ...

    async def respond(
        self,
        instructions: str,
        task: str,
        history: Sequence[ToolResult],
        tools: Sequence[dict[str, Any]],
    ) -> Reply:
        """Stateless: everything the model may know is in the arguments."""
        ...
