"""Render selected PDF pages to PNG bytes for the vision model."""

from __future__ import annotations

import io
from pathlib import Path

from remediation.trace import span

MAX_PAGES = 20
RENDER_SCALE = 1.5


def render_pages(
    pdf_path: Path,
    pages: list[int],
    *,
    max_pages: int = MAX_PAGES,
    scale: float = RENDER_SCALE,
) -> tuple[dict[int, bytes], list[int]]:
    """Render 1-indexed pages. Returns PNG bytes by page and pages skipped by the cap."""
    wanted = sorted({page for page in pages if page >= 1})
    skipped = wanted[max_pages:]
    wanted = wanted[:max_pages]
    if not wanted:
        return {}, skipped

    import pypdfium2 as pdfium

    with span("render", pages=len(wanted)):
        document = pdfium.PdfDocument(str(pdf_path))
        rendered: dict[int, bytes] = {}
        try:
            page_count = len(document)
            for page_no in wanted:
                if page_no > page_count:
                    continue
                page = document[page_no - 1]
                bitmap = page.render(scale=scale)
                image = bitmap.to_pil()
                buf = io.BytesIO()
                image.save(buf, format="PNG")
                rendered[page_no] = buf.getvalue()
        finally:
            document.close()
        return rendered, skipped
