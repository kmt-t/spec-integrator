from __future__ import annotations

from dataclasses import dataclass

from spec_integrator.config import Config
from spec_integrator.judge.llm_backend import (
    call_openai_chat,
    call_system_one,
    get_backend_protocol,
)


@dataclass(frozen=True)
class Checksheet:
    """A named set of typed review questions over one evidence unit."""

    name: str
    state: dict[str, object]
    questions: dict[str, dict[str, object]]

    def payload(self) -> dict[str, object]:
        return {"state": self.state, "questions": self.questions}


def submit_checksheet(
    config: Config,
    sheet: Checksheet,
    model: str | None = None,
    backend: str = "cloud",
) -> dict:
    """Submit one checksheet through the configured backend endpoint."""
    protocol = get_backend_protocol(config, backend)
    if protocol == "openai_chat":
        return call_openai_chat(config, sheet.state, sheet.questions, model, backend)
    return call_system_one(config, sheet.state, sheet.questions, model, backend)
