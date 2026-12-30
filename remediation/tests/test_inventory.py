"""Inventory keys match the plugin scripts' figure and link indexes."""

from __future__ import annotations

from pathlib import Path

from remediation.inventory import build_inventory
from remediation.pipeline import pdf_accessibility_audit, run_pipeline
from remediation.render import render_pages
from tests.pdf_fixtures import figure_link_pdf_bytes, text_pdf_bytes


def _write(tmp_path: Path, data: bytes, name: str = "source.pdf") -> Path:
    path = tmp_path / name
    path.write_bytes(data)
    return path


def test_untagged_inventory_finds_content_image_and_link(tmp_path: Path) -> None:
    source = _write(tmp_path, figure_link_pdf_bytes())
    audit = pdf_accessibility_audit.audit_pdf(str(source))
    inventory = build_inventory(source, audit)

    assert inventory.tagged is False
    assert [item.index for item in inventory.figures] == [0]
    assert inventory.figures[0].page == 1
    assert [item.key for item in inventory.links] == ["1_0"]
    assert inventory.links[0].uri == "https://example.test/agenda"


def test_tagged_inventory_uses_structure_figure_index(tmp_path: Path) -> None:
    raw = _write(tmp_path, figure_link_pdf_bytes(), "raw.pdf")
    tagged = run_pipeline(raw, tmp_path / "tag")
    assert tagged.output_bytes
    source = _write(tmp_path, tagged.output_bytes, "tagged.pdf")
    audit = pdf_accessibility_audit.audit_pdf(str(source))
    inventory = build_inventory(source, audit)

    assert inventory.tagged is True
    assert audit["structure"]["has_structure_tree"] is True
    assert [item.index for item in inventory.figures] == [0]
    assert [item.key for item in inventory.links] == ["1_0"]


def test_text_pdf_has_no_figures_or_undescribed_links(tmp_path: Path) -> None:
    source = _write(tmp_path, text_pdf_bytes())
    audit = pdf_accessibility_audit.audit_pdf(str(source))
    inventory = build_inventory(source, audit)
    assert inventory.figures == []
    assert inventory.links == []


def test_render_pages_writes_png(tmp_path: Path) -> None:
    source = _write(tmp_path, figure_link_pdf_bytes())
    rendered, skipped = render_pages(source, [1])
    assert skipped == []
    assert rendered[1].startswith(b"\x89PNG")
