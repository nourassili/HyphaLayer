"""The acceptance rubric passes only when every required check is pass."""

from __future__ import annotations

from remediation.accept import accepts, failing_checks


def _audit(**overrides: str) -> dict:
    checks = {
        "structure_tree": {"status": "pass"},
        "tagged_pdf": {"status": "pass"},
        "language": {"status": "pass"},
        "document_title": {"status": "pass"},
        "display_doc_title": {"status": "pass"},
        "pdfua_identifier": {"status": "pass"},
        "font_embedding": {"status": "pass"},
        "heading_hierarchy": {"status": "pass"},
        "author": {"status": "warn"},
        "subject": {"status": "warn"},
        "keywords": {"status": "info"},
    }
    for name, status in overrides.items():
        checks[name] = {"status": status}
    return {"all_checks": checks}


def test_passing_audit_is_accepted_despite_author_and_subject_warnings() -> None:
    audit = _audit()
    assert accepts(audit) is True
    assert failing_checks(audit) == []


def test_missing_alt_text_is_rejected() -> None:
    audit = _audit(figure_alt_text="fail")
    assert accepts(audit) is False
    assert "figure_alt_text" in failing_checks(audit)


def test_unembedded_fonts_are_rejected() -> None:
    audit = _audit(font_embedding="warn")
    assert accepts(audit) is False
    assert "font_embedding" in failing_checks(audit)


def test_heading_warning_is_rejected() -> None:
    audit = _audit(heading_hierarchy="warn")
    assert accepts(audit) is False
    assert "heading_hierarchy" in failing_checks(audit)


def test_audit_error_is_rejected() -> None:
    assert accepts({"error": "could not read"}) is False
    assert accepts(None) is False
