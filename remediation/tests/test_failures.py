"""Failure categories come from the final audit and the loop stop reason."""

from __future__ import annotations

from remediation.failures import classify_failure


def _audit(**statuses: str) -> dict:
    checks = {
        "structure_tree": {"status": "pass"},
        "tagged_pdf": {"status": "pass"},
        "language": {"status": "pass"},
        "document_title": {"status": "pass"},
        "display_doc_title": {"status": "pass"},
        "pdfua_identifier": {"status": "pass"},
        "font_embedding": {"status": "pass"},
        "heading_hierarchy": {"status": "pass"},
    }
    for name, status in statuses.items():
        checks[name] = {"status": status}
    return {"all_checks": checks}


def test_missing_structure_tree_is_invalid_structure() -> None:
    category, matched = classify_failure(_audit(structure_tree="fail", tagged_pdf="fail"))
    assert category == "invalid_structure"
    assert matched[0] == "invalid_structure"


def test_missing_figure_alt_text_is_missing_alt_text() -> None:
    category, matched = classify_failure(_audit(figure_alt_text="fail"))
    assert category == "missing_alt_text"
    assert "missing_alt_text" in matched


def test_table_without_headers_is_broken_tables() -> None:
    category, matched = classify_failure(_audit(table_headers="warn"))
    assert category == "broken_tables"
    assert "broken_tables" in matched


def test_cap_stop_is_loop_not_converging_when_no_earlier_category_matches() -> None:
    category, matched = classify_failure(_audit(font_embedding="warn"), "the token cap")
    assert category == "loop_not_converging"
    assert matched == ["loop_not_converging"]


def test_no_progress_stop_is_loop_not_converging() -> None:
    category, _matched = classify_failure(_audit(), "the audit stopped improving")
    assert category == "loop_not_converging"


def test_font_leftover_stays_human_review() -> None:
    category, matched = classify_failure(_audit(font_embedding="warn"))
    assert category == "human_review"
    assert matched == []


def test_reading_order_is_not_guessed() -> None:
    _category, matched = classify_failure(_audit(font_embedding="warn"))
    assert "bad_reading_order" not in matched
