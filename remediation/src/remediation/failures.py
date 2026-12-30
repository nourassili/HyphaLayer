"""Classify a needs_review job from the final audit and the loop stop reason."""

from __future__ import annotations

from typing import Any

INVALID_STRUCTURE = "invalid_structure"
MISSING_ALT_TEXT = "missing_alt_text"
BROKEN_TABLES = "broken_tables"
LOOP_NOT_CONVERGING = "loop_not_converging"
BAD_READING_ORDER = "bad_reading_order"
HUMAN_REVIEW = "human_review"

WRITTEN_CATEGORIES = (
    INVALID_STRUCTURE,
    MISSING_ALT_TEXT,
    BROKEN_TABLES,
    LOOP_NOT_CONVERGING,
    BAD_READING_ORDER,
)

NON_CONVERGING_STOPS = frozenset(
    {
        "the audit stopped improving",
        "the fix-pass cap",
        "the token cap",
        "the cost cap",
        "the agent-step cap",
        "two illegal actions",
    }
)


def matching_failures(audit: dict[str, Any] | None, stop_reason: str | None = None) -> list[str]:
    """Return every detectable category that matches, in primary-category order."""
    matched: list[str] = []
    if not audit or "error" in audit:
        matched.append(INVALID_STRUCTURE)
    else:
        checks = audit.get("all_checks") or {}
        structure = (checks.get("structure_tree") or {}).get("status")
        tagged = (checks.get("tagged_pdf") or {}).get("status")
        if structure != "pass" or tagged != "pass":
            matched.append(INVALID_STRUCTURE)
        if (checks.get("figure_alt_text") or {}).get("status") == "fail":
            matched.append(MISSING_ALT_TEXT)
        if (checks.get("table_headers") or {}).get("status") in {"warn", "fail"}:
            matched.append(BROKEN_TABLES)
    if stop_reason in NON_CONVERGING_STOPS:
        matched.append(LOOP_NOT_CONVERGING)
    return matched


def classify_failure(
    audit: dict[str, Any] | None,
    stop_reason: str | None = None,
) -> tuple[str, list[str]]:
    """Primary category and every matching category. Leftovers stay human_review."""
    matched = matching_failures(audit, stop_reason)
    if not matched:
        return HUMAN_REVIEW, []
    return matched[0], matched
