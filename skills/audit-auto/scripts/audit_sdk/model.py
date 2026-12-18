"""Tool-free host model calls for review-group sync only. Material review stays in the main conversation."""

from __future__ import annotations

import json
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Protocol

from .errors import Blocked

Part = dict[str, str]


class ModelUnavailable(Blocked):
    """Leave the group's cursor alone while the host or its model is unavailable."""


@dataclass
class JsonRequest:
    system: str
    parts: list[Part]


class Model(Protocol):
    def json(self, request: JsonRequest) -> Any: ...


class HostModel:
    def __init__(self, env: Mapping[str, str]):
        # Also allow a manual sync from a built checkout, outside the host's command environment.
        self.entry = env.get("AGENT_MODEL_CLI") or str(Path(__file__).resolve().parents[4] / "dist/agent/model-cli.js")

    def json(self, request: JsonRequest) -> Any:
        payload = json.dumps({"system": request.system, "parts": request.parts}, ensure_ascii=False).encode("utf-8")
        try:
            result = subprocess.run(["node", self.entry], input=payload, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    timeout=600, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except (OSError, subprocess.SubprocessError):
            raise ModelUnavailable("Cannot run the host model for rule sync. Check Node.js and AGENT_MODEL_CLI") from None
        if result.returncode:
            raise ModelUnavailable("Rule sync could not reach the host model. Check the build, agent login and quota")
        try:
            text = result.stdout.decode("utf-8").strip()
            fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", text, re.DOTALL | re.IGNORECASE)
            data = json.loads(fenced[1] if fenced else text)
            if isinstance(data, list) or isinstance(data, dict) and isinstance(data.get("operations"), list):
                return data
        except ValueError:
            pass
        raise Blocked("The host model did not return valid rule operations")
