"""The no-model pipeline audits, tags or fixes metadata, and re-audits."""

from __future__ import annotations

from pathlib import Path

import pytest

from remediation.pipeline import pdf_metadata_fix, run_pipeline
from tests.pdf_fixtures import blank_pdf_bytes, encrypted_pdf_bytes, text_pdf_bytes


def _write(tmp_path: Path, data: bytes, name: str = "source.pdf") -> Path:
    path = tmp_path / name
    path.write_bytes(data)
    return path


def test_untagged_text_pdf_gets_a_structure_tree(tmp_path: Path) -> None:
    source = _write(tmp_path, text_pdf_bytes())
    result = run_pipeline(source, tmp_path / "work")

    assert result.blocked is False
    assert result.path_used == "structure"
    assert result.output_bytes
    assert result.after is not None
    assert result.after["structure"]["has_structure_tree"] is True
    assert result.fixes.get("language") == "en-US"
    assert "alt_texts" not in result.fixes
    assert "author" not in result.fixes
    assert result.audit_diff is not None


def test_tagged_pdf_uses_metadata_fix_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    first = run_pipeline(_write(tmp_path, text_pdf_bytes(), "raw.pdf"), tmp_path / "tag")
    assert first.output_bytes
    tagged = _write(tmp_path, first.output_bytes, "tagged.pdf")

    called = {"structure": 0}
    original = __import__("pdf_structure_generator").generate_structure_tree

    def wrapped(*args, **kwargs):
        called["structure"] += 1
        return original(*args, **kwargs)

    monkeypatch.setattr("remediation.pipeline.pdf_structure_generator.generate_structure_tree", wrapped)
    result = run_pipeline(tagged, tmp_path / "meta")

    assert result.blocked is False
    assert result.path_used == "metadata"
    assert called["structure"] == 0
    assert result.fixes.get("set_tagged") is True


def test_structure_path_does_not_run_pypdf_metadata_fix(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    calls = {"metadata": 0}
    original = pdf_metadata_fix.apply_fixes

    def wrapped(*args, **kwargs):
        calls["metadata"] += 1
        return original(*args, **kwargs)

    monkeypatch.setattr("remediation.pipeline.pdf_metadata_fix.apply_fixes", wrapped)
    result = run_pipeline(_write(tmp_path, text_pdf_bytes()), tmp_path / "work")

    assert result.path_used == "structure"
    assert calls["metadata"] == 0


def test_encrypted_pdf_is_blocked(tmp_path: Path) -> None:
    result = run_pipeline(_write(tmp_path, encrypted_pdf_bytes()), tmp_path / "work")
    assert result.blocked is True
    assert result.category == "encrypted"
    assert result.output_bytes is None


def test_scanned_pdf_is_blocked(tmp_path: Path) -> None:
    result = run_pipeline(_write(tmp_path, blank_pdf_bytes()), tmp_path / "work")
    assert result.blocked is True
    assert result.category == "scanned"
    assert result.output_bytes is None


def test_unreadable_file_is_blocked(tmp_path: Path) -> None:
    result = run_pipeline(_write(tmp_path, b"not a pdf"), tmp_path / "work")
    assert result.blocked is True
    assert result.category == "unreadable"
