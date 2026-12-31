"""Fake decide helpers for worker tests that set a model key."""

from __future__ import annotations

from remediation.agent import DecideResult


def loop_decide(obs: dict, **kwargs) -> DecideResult:
    """Pick the same next tool the old code-owned loop would run."""
    allowed = list(obs.get("allowed_tools") or [])
    failing = set(obs.get("failing_checks") or [])
    fixable = set(obs.get("fixable_checks") or [])
    used = list(obs.get("tools_used") or [])
    if "reaudit" in allowed:
        action = "reaudit"
    elif "ocr" in allowed:
        action = "ocr"
    elif (
        "describe" in allowed
        and ("figure_alt_text" in failing or "descriptive_links" in failing)
        and (not used or used[-1] != "describe")
    ):
        action = "describe"
    elif used and not fixable:
        action = "stop"
    elif "generate_structure" in allowed:
        action = "generate_structure"
    elif "pikepdf_followup" in allowed:
        action = "pikepdf_followup"
    elif "fix_metadata" in allowed:
        action = "fix_metadata"
    else:
        action = "stop"
    return DecideResult(action=action, prompt_tokens=1, completion_tokens=1, model="fake", provider="test")


def install_loop_decide(monkeypatch) -> None:
    monkeypatch.setattr("remediation.agent.decide", loop_decide)


def install_scripted_decide(monkeypatch, actions: list[str], *, prompt_tokens: int = 2, completion_tokens: int = 1):
    remaining = list(actions)

    def fake_decide(obs: dict, **kwargs) -> DecideResult:
        if not remaining:
            action = "stop"
        else:
            action = remaining.pop(0)
        return DecideResult(
            action=action,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            model="fake",
            provider="test",
        )

    monkeypatch.setattr("remediation.agent.decide", fake_decide)
    return remaining
