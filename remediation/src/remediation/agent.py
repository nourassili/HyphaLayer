"""Ask the model which remediation tool to run next. The harness still allows or refuses it."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Callable

from remediation import describe as describe_mod
from remediation.describe import DescribeError, ModelCall, resolve_model
from remediation.trace import set_attributes, span

ACTIONS = (
    "ocr",
    "describe",
    "generate_structure",
    "fix_metadata",
    "pikepdf_followup",
    "reaudit",
    "stop",
)
WRITE_ACTIONS = frozenset({"generate_structure", "fix_metadata", "pikepdf_followup"})
MAX_TOKENS = 256
SYSTEM = (
    "You choose the next remediation tool for one PDF. "
    "Return JSON only: {\"action\":\"describe\"}. "
    "Use only a tool from allowed_tools. "
    "Do not claim the PDF is compliant. The harness decides success. "
    "Choose stop when no allowed tool can help."
)

HttpPost = Callable[[str, dict[str, str], dict[str, Any]], dict[str, Any]]


@dataclass
class DecideResult:
    action: str
    prompt_tokens: int = 0
    completion_tokens: int = 0
    model: str = ""
    provider: str = ""

    def as_json(self) -> dict[str, Any]:
        return {
            "action": self.action,
            "model": self.model,
            "provider": self.provider,
        }


def allowed_tools(
    *,
    has_structure: bool,
    structure_output: bool,
    needs_reaudit: bool,
    needs_ocr: bool = False,
) -> list[str]:
    """Tools the harness will accept for the current file state."""
    if needs_reaudit:
        return ["reaudit"]
    if needs_ocr:
        return ["ocr", "stop"]
    allowed = ["describe", "stop"]
    if not has_structure:
        allowed.insert(1, "generate_structure")
    elif structure_output:
        allowed.insert(1, "pikepdf_followup")
    else:
        allowed.insert(1, "fix_metadata")
    return allowed


def refuse_reason(
    action: str,
    *,
    has_structure: bool,
    structure_output: bool,
    needs_reaudit: bool,
    needs_ocr: bool = False,
) -> str | None:
    """Why the harness refuses this action, or None when it is allowed."""
    allowed = allowed_tools(
        has_structure=has_structure,
        structure_output=structure_output,
        needs_reaudit=needs_reaudit,
        needs_ocr=needs_ocr,
    )
    if action not in ACTIONS:
        return "the action is not a known tool"
    if needs_reaudit and action != "reaudit":
        return "the next tool after a write must be reaudit"
    if needs_ocr and action not in {"ocr", "stop", "reaudit"}:
        return "a scan must be OCRed before any other tool"
    if action == "ocr" and not needs_ocr:
        return "ocr runs only when the PDF has too little extractable text"
    if action == "generate_structure" and has_structure:
        return "generate_structure runs only when there is no structure tree"
    if action == "fix_metadata" and not has_structure:
        return "fix_metadata needs a structure tree"
    if action == "fix_metadata" and structure_output:
        return "fix_metadata never runs on structure-generator output"
    if action == "pikepdf_followup" and not structure_output:
        return "pikepdf_followup runs only after structure-generator output"
    if action == "reaudit" and not needs_reaudit:
        return "reaudit runs after a write"
    if action not in allowed:
        return "the action is not allowed for this file"
    return None


def observation(
    *,
    audit_summary: dict[str, Any],
    failing: list[str],
    tools_used: list[str],
    allowed: list[str],
    has_structure: bool,
    structure_output: bool,
    needs_reaudit: bool,
    last_refusal: str | None = None,
    fixable: list[str] | None = None,
    needs_ocr: bool = False,
) -> dict[str, Any]:
    payload = {
        "audit_summary": audit_summary,
        "failing_checks": failing,
        "fixable_checks": list(fixable or []),
        "tools_used": tools_used,
        "allowed_tools": allowed,
        "has_structure_tree": has_structure,
        "structure_generator_output": structure_output,
        "needs_reaudit": needs_reaudit,
        "needs_ocr": needs_ocr,
    }
    if last_refusal:
        payload["last_refusal"] = last_refusal
    return payload


def decide(
    obs: dict[str, Any],
    *,
    model: ModelCall | None = None,
    http_post: HttpPost | None = None,
) -> DecideResult:
    """Ask the model for one JSON action. PDF bytes are not sent."""
    call = model if model is not None else resolve_model()
    if call is None:
        raise DescribeError("no model key is set")
    post = http_post or describe_mod._http_post
    body = _request_body(call, obs)
    with span("decide", provider=call.provider, model=call.model) as decide_span:
        try:
            response = post(call.url, describe_mod._headers(call), body)
        except DescribeError:
            raise
        except Exception as exc:
            raise DescribeError(str(exc).split("\n")[0]) from exc
        parsed, prompt_tokens, completion_tokens = describe_mod._parse_response(call, response)
        set_attributes(
            decide_span,
            {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
            },
        )
    action = str(parsed.get("action") or "").strip()
    return DecideResult(
        action=action,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        model=call.model,
        provider=call.provider,
    )


def _request_body(call: ModelCall, obs: dict[str, Any]) -> dict[str, Any]:
    user_text = (
        "Choose the next tool for this PDF. Observation JSON:\n" + json.dumps(obs, sort_keys=True)
    )
    if call.provider == "anthropic":
        return {
            "model": call.model,
            "max_tokens": MAX_TOKENS,
            "system": SYSTEM,
            "messages": [{"role": "user", "content": user_text}],
        }
    return {
        "model": call.model,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": user_text},
        ],
    }
