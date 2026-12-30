"""Decide whether a finished audit is good enough to mark the job succeeded."""

from __future__ import annotations

from typing import Any

ALWAYS_REQUIRED = (
    "structure_tree",
    "tagged_pdf",
    "language",
    "document_title",
    "display_doc_title",
    "pdfua_identifier",
    "font_embedding",
    "heading_hierarchy",
)
REQUIRED_WHEN_PRESENT = (
    "figure_alt_text",
    "table_headers",
    "descriptive_links",
    "bookmarks",
)


def failing_checks(audit: dict[str, Any] | None) -> list[str]:
    """Required checks that are missing, failed, or warned. Empty means the rubric passes."""
    if not audit or "error" in audit:
        return ["audit_error"]
    checks = audit.get("all_checks") or {}
    failed: list[str] = []
    for name in ALWAYS_REQUIRED:
        status = (checks.get(name) or {}).get("status")
        if status != "pass":
            failed.append(name)
    for name in REQUIRED_WHEN_PRESENT:
        if name not in checks:
            continue
        if (checks.get(name) or {}).get("status") != "pass":
            failed.append(name)
    return failed


def accepts(audit: dict[str, Any] | None) -> bool:
    """True only when every required check on the final audit is pass."""
    return not failing_checks(audit)
