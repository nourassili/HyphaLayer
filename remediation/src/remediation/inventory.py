"""List figures and links that need descriptions, using the plugin scripts' indexes."""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from pypdf import PdfReader

PDF_TOOLS = Path(__file__).resolve().parents[2] / "pdf_tools"
if str(PDF_TOOLS) not in sys.path:
    sys.path.insert(0, str(PDF_TOOLS))

import pdf_structure_generator  # noqa: E402

GENERIC_LINK_TEXT = {"click here", "here", "link", "more", "read more"}
MAX_FIGURES = 30
NEARBY_TEXT_CHARS = 800


@dataclass
class FigureItem:
    index: int
    page: int
    nearby_text: str = ""
    width: int | None = None
    height: int | None = None


@dataclass
class LinkItem:
    key: str
    page: int
    annot_index: int
    uri: str
    contents: str
    nearby_text: str = ""


@dataclass
class Inventory:
    tagged: bool
    figures: list[FigureItem] = field(default_factory=list)
    links: list[LinkItem] = field(default_factory=list)
    omitted_figures: int = 0
    omitted_links: int = 0
    needs_title: bool = False

    @property
    def pages(self) -> list[int]:
        pages = {item.page for item in self.figures}
        pages.update(item.page for item in self.links)
        if self.needs_title:
            pages.add(1)
        return sorted(pages)

    @property
    def empty(self) -> bool:
        return not self.figures and not self.links and not self.needs_title


def build_inventory(pdf_path: Path, audit: dict[str, Any], *, max_figures: int = MAX_FIGURES) -> Inventory:
    """Figures and links the plugin scripts can key, plus whether a title is missing."""
    tagged = bool(audit.get("structure", {}).get("has_structure_tree"))
    reader = PdfReader(str(pdf_path))
    page_text = _page_texts(reader)
    figures = _tagged_figures(audit, page_text) if tagged else _untagged_figures(pdf_path, page_text)
    omitted_figures = max(0, len(figures) - max_figures)
    figures = figures[:max_figures]
    links = _links_needing_descriptions(reader, page_text)
    title_status = audit.get("document_properties", {}).get("document_title", {}).get("status")
    return Inventory(
        tagged=tagged,
        figures=figures,
        links=links,
        omitted_figures=omitted_figures,
        needs_title=title_status in {"fail", "warn"},
    )


def inventory_payload(inventory: Inventory) -> dict[str, Any]:
    """JSON the vision model is allowed to see, without page images."""
    return {
        "tagged": inventory.tagged,
        "needs_title": inventory.needs_title,
        "omitted_figures": inventory.omitted_figures,
        "figures": [
            {
                "index": str(item.index),
                "page": item.page,
                "nearby_text": item.nearby_text,
                "width": item.width,
                "height": item.height,
            }
            for item in inventory.figures
        ],
        "links": [
            {
                "key": item.key,
                "page": item.page,
                "uri": item.uri,
                "contents": item.contents,
                "nearby_text": item.nearby_text,
            }
            for item in inventory.links
        ],
    }


def _tagged_figures(audit: dict[str, Any], page_text: dict[int, str]) -> list[FigureItem]:
    missing = audit.get("structure", {}).get("figure_analysis", {}).get("figures_missing_alt") or []
    figures: list[FigureItem] = []
    for item in missing:
        page = int(item.get("page") or 1)
        figures.append(
            FigureItem(
                index=int(item.get("index", len(figures))),
                page=page,
                nearby_text=page_text.get(page, ""),
            )
        )
    return figures


def _untagged_figures(pdf_path: Path, page_text: dict[int, str]) -> list[FigureItem]:
    if not pdf_structure_generator.PIKEPDF_AVAILABLE:
        return []
    import pikepdf

    pdf = pikepdf.Pdf.open(str(pdf_path))
    try:
        page_count = len(pdf.pages)
        image_counts: dict[str, int] = {}
        all_raw_images = []
        for page_num in range(page_count):
            all_raw_images.append(
                pdf_structure_generator._detect_page_images(pdf.pages[page_num], image_counts)
            )
        repeated_threshold = max(3, int(page_count * 0.8))
        repeated_images = {key for key, count in image_counts.items() if count >= repeated_threshold}
        figures: list[FigureItem] = []
        figure_index = 0
        for page_num, images in enumerate(all_raw_images):
            page = page_num + 1
            for img in images:
                if img.get("img_key") in repeated_images:
                    continue
                figures.append(
                    FigureItem(
                        index=figure_index,
                        page=page,
                        nearby_text=page_text.get(page, ""),
                        width=img.get("width"),
                        height=img.get("height"),
                    )
                )
                figure_index += 1
        return figures
    finally:
        pdf.close()


def _links_needing_descriptions(reader: PdfReader, page_text: dict[int, str]) -> list[LinkItem]:
    links: list[LinkItem] = []
    for page_num, page in enumerate(reader.pages):
        annots = page.get("/Annots")
        if not annots:
            continue
        annots = _resolve(annots)
        if not isinstance(annots, list):
            continue
        link_idx = 0
        page_no = page_num + 1
        for annot_ref in annots:
            annot = _resolve(annot_ref)
            if not isinstance(annot, dict):
                continue
            subtype = str(annot.get("/Subtype", ""))
            if subtype not in ("/Link", "Link"):
                continue
            contents = str(annot.get("/Contents", "") or "").strip()
            action = annot.get("/A")
            uri = ""
            if action:
                action = _resolve(action)
                uri = str(action.get("/URI", "") or "")
            if _link_needs_description(contents):
                links.append(
                    LinkItem(
                        key=f"{page_no}_{link_idx}",
                        page=page_no,
                        annot_index=link_idx,
                        uri=uri,
                        contents=contents,
                        nearby_text=page_text.get(page_no, ""),
                    )
                )
            link_idx += 1
    return links


def _link_needs_description(contents: str) -> bool:
    if not contents:
        return True
    if contents.lower() in GENERIC_LINK_TEXT:
        return True
    return bool(re.match(r"https?://", contents))


def _page_texts(reader: PdfReader) -> dict[int, str]:
    texts: dict[int, str] = {}
    for page_num, page in enumerate(reader.pages):
        try:
            text = page.extract_text() or ""
        except Exception:
            text = ""
        cleaned = re.sub(r"\s+", " ", text).strip()
        texts[page_num + 1] = cleaned[:NEARBY_TEXT_CHARS]
    return texts


def _resolve(obj: Any) -> Any:
    from pypdf.generic import NumberObject

    if isinstance(obj, (int, float, str, bytes, bool)):
        return obj
    if isinstance(obj, NumberObject):
        return obj
    try:
        while hasattr(obj, "get_object") and not isinstance(obj, NumberObject):
            resolved = obj.get_object()
            if resolved is obj:
                break
            obj = resolved
    except Exception:
        return obj
    return obj
