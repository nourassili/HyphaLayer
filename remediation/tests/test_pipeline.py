"""The pipeline audits, optionally describes, tags or fixes metadata, and re-audits."""

from __future__ import annotations

from pathlib import Path

import pikepdf
import pytest

from remediation.describe import DescribeResult
from remediation.pipeline import fixable_checks, pdf_metadata_fix, run_pipeline
from tests.pdf_fixtures import (
    blank_pdf_bytes,
    encrypted_pdf_bytes,
    figure_link_pdf_bytes,
    text_pdf_bytes,
)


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


def _fake_describe(pdf_path: Path, inventory) -> DescribeResult:
    return DescribeResult(
        alt_texts={str(item.index): "A red square beside the agenda title." for item in inventory.figures},
        link_descriptions={item.key: "City council meeting agenda" for item in inventory.links},
        title="City council meeting agenda" if inventory.needs_title else None,
        prompt_tokens=4,
        completion_tokens=6,
        model="fake",
        provider="test",
    )


def test_no_model_key_keeps_alt_texts_out(tmp_path: Path) -> None:
    result = run_pipeline(_write(tmp_path, figure_link_pdf_bytes()), tmp_path / "work")
    assert result.describe is None
    assert "alt_texts" not in result.fixes
    assert "link_descriptions" not in result.fixes


def test_describe_adds_alt_text_on_untagged_pdf(tmp_path: Path) -> None:
    result = run_pipeline(
        _write(tmp_path, figure_link_pdf_bytes()),
        tmp_path / "work",
        describe_fn=_fake_describe,
    )
    assert result.describe is not None
    assert result.fixes["alt_texts"]["0"] == "A red square beside the agenda title."
    assert result.fixes["link_descriptions"]["1_0"] == "City council meeting agenda"
    assert result.output_bytes
    out = tmp_path / "out.pdf"
    out.write_bytes(result.output_bytes)
    with pikepdf.Pdf.open(out) as pdf:
        figure_alts = _figure_alts(pdf)
        contents = str(pdf.pages[0].Annots[0].get("/Contents", ""))
    assert "A red square beside the agenda title." in figure_alts
    assert contents == "City council meeting agenda"


def test_describe_adds_alt_text_on_tagged_pdf(tmp_path: Path) -> None:
    first = run_pipeline(_write(tmp_path, figure_link_pdf_bytes(), "raw.pdf"), tmp_path / "tag")
    assert first.output_bytes
    tagged = _write(tmp_path, first.output_bytes, "tagged.pdf")
    result = run_pipeline(tagged, tmp_path / "meta", describe_fn=_fake_describe)
    assert result.path_used == "metadata"
    assert result.fixes["alt_texts"]["0"] == "A red square beside the agenda title."
    assert result.output_bytes
    out = tmp_path / "tagged-out.pdf"
    out.write_bytes(result.output_bytes)
    with pikepdf.Pdf.open(out) as pdf:
        assert "A red square beside the agenda title." in _figure_alts(pdf)
        assert str(pdf.pages[0].Annots[0].get("/Contents", "")) == "City council meeting agenda"


def test_blocked_pdfs_do_not_call_describe(tmp_path: Path) -> None:
    called = {"n": 0}

    def tracking(pdf_path, inventory):
        called["n"] += 1
        return DescribeResult()

    encrypted = run_pipeline(
        _write(tmp_path, encrypted_pdf_bytes(), "enc.pdf"),
        tmp_path / "enc",
        describe_fn=tracking,
    )
    scanned = run_pipeline(
        _write(tmp_path, blank_pdf_bytes(), "scan.pdf"),
        tmp_path / "scan",
        describe_fn=tracking,
    )
    assert encrypted.blocked is True
    assert scanned.blocked is True
    assert called["n"] == 0


def test_second_pass_fills_alt_text_the_first_describe_missed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = {"describe": 0, "metadata": 0}
    original = pdf_metadata_fix.apply_fixes

    def wrapped_fix(*args, **kwargs):
        calls["metadata"] += 1
        return original(*args, **kwargs)

    def describe(pdf_path, inventory):
        calls["describe"] += 1
        if calls["describe"] == 1:
            return DescribeResult()
        return DescribeResult(
            alt_texts={str(item.index): "A red square beside the agenda title." for item in inventory.figures},
            link_descriptions={item.key: "City council meeting agenda" for item in inventory.links},
        )

    monkeypatch.setattr("remediation.pipeline.pdf_metadata_fix.apply_fixes", wrapped_fix)
    result = run_pipeline(
        _write(tmp_path, figure_link_pdf_bytes()),
        tmp_path / "work",
        describe_fn=describe,
    )

    assert calls["describe"] == 2
    assert calls["metadata"] == 0
    assert len(result.passes) == 2
    assert result.passes[0].path_used == "structure"
    assert result.passes[1].path_used == "pikepdf"
    assert result.after is not None
    assert result.after["all_checks"]["figure_alt_text"]["status"] == "pass"
    assert result.output_bytes
    out = tmp_path / "out.pdf"
    out.write_bytes(result.output_bytes)
    with pikepdf.Pdf.open(out) as pdf:
        assert "A red square beside the agenda title." in _figure_alts(pdf)


def test_clean_first_reaudit_does_not_run_a_second_fix(tmp_path: Path) -> None:
    result = run_pipeline(_write(tmp_path, text_pdf_bytes()), tmp_path / "work")
    assert result.after is not None
    assert fixable_checks(result.after) == frozenset()
    assert len(result.passes) == 1


def test_second_pass_without_progress_keeps_the_last_pdf(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = {"describe": 0}

    def describe(pdf_path, inventory):
        calls["describe"] += 1
        if calls["describe"] == 1:
            return DescribeResult()
        return DescribeResult(
            alt_texts={str(item.index): "A red square beside the agenda title." for item in inventory.figures},
        )

    def copy_only(source: Path, output_path: Path, fixes: dict) -> None:
        output_path.write_bytes(source.read_bytes())

    monkeypatch.setattr("remediation.pipeline._apply_pikepdf_followup", copy_only)
    result = run_pipeline(
        _write(tmp_path, figure_link_pdf_bytes()),
        tmp_path / "work",
        describe_fn=describe,
    )

    assert calls["describe"] == 2
    assert len(result.passes) == 2
    assert result.after is not None
    assert "figure_alt_text" in fixable_checks(result.after)
    assert result.output_bytes == result.passes[-1].output_bytes
    assert result.after_sha256 == result.passes[-1].output_sha256


def _figure_alts(pdf: pikepdf.Pdf) -> list[str]:
    found: list[str] = []

    def walk(node) -> None:
        if not isinstance(node, pikepdf.Dictionary):
            return
        tag = str(node.get("/S", ""))
        if tag in ("/Figure", "Figure") and node.get("/Alt"):
            found.append(str(node.get("/Alt")))
        kids = node.get("/K")
        if isinstance(kids, pikepdf.Array):
            for child in kids:
                walk(child)
        elif isinstance(kids, pikepdf.Dictionary):
            walk(kids)

    root = pdf.Root.get("/StructTreeRoot")
    if root is not None:
        walk(root)
    return found
