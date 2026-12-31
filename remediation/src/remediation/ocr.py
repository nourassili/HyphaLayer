"""OCR scanned pages with the vision model and write an extractable text layer."""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from remediation import describe as describe_mod
from remediation.describe import DescribeError, ModelCall, resolve_model
from remediation.render import MAX_PAGES, render_pages
from remediation.trace import set_attributes, span

BATCH_PAGES = 4
MAX_TOKENS = 4096
SYSTEM = (
    "You read scanned PDF pages. "
    "Return JSON only: {\"pages\":{\"1\":\"the text on page 1\"}}. "
    "Use the page numbers given in the prompt. "
    "Copy the visible text. Do not invent a title or say the PDF conforms to WCAG."
)

HttpPost = Callable[[str, dict[str, str], dict[str, Any]], dict[str, Any]]
OcrFn = Callable[..., "OcrResult"]


@dataclass
class OcrResult:
    page_texts: dict[int, str] = field(default_factory=dict)
    omitted_pages: list[int] = field(default_factory=list)
    prompt_tokens: int = 0
    completion_tokens: int = 0
    model: str = ""
    provider: str = ""

    def combined_text(self) -> str:
        return " ".join(self.page_texts[page] for page in sorted(self.page_texts) if self.page_texts[page])

    def as_json(self) -> dict[str, Any]:
        return {
            "page_texts": {str(page): text for page, text in self.page_texts.items()},
            "omitted_pages": self.omitted_pages,
            "model": self.model,
            "provider": self.provider,
        }


def ocr_pdf(
    pdf_path: Path,
    *,
    model: ModelCall | None = None,
    http_post: HttpPost | None = None,
    on_batch: Callable[[], None] | None = None,
) -> OcrResult:
    """Render pages and ask the vision model for the text on each page."""
    call = model if model is not None else resolve_model()
    if call is None:
        raise DescribeError("no model key is set")
    post = http_post or describe_mod._http_post
    page_count = _page_count(pdf_path)
    rendered, skipped = render_pages(pdf_path, list(range(1, page_count + 1)), max_pages=MAX_PAGES)
    result = OcrResult(omitted_pages=skipped, model=call.model, provider=call.provider)
    pages = sorted(rendered)
    for start in range(0, len(pages), BATCH_PAGES):
        batch = pages[start : start + BATCH_PAGES]
        if on_batch:
            on_batch()
        body = _request_body(call, batch, rendered)
        with span("ocr", provider=call.provider, model=call.model, batch_pages=len(batch)) as ocr_span:
            try:
                response = post(call.url, describe_mod._headers(call), body)
            except DescribeError:
                raise
            except Exception as exc:
                raise DescribeError(str(exc).split("\n")[0]) from exc
            parsed, prompt_tokens, completion_tokens = describe_mod._parse_response(call, response)
            set_attributes(
                ocr_span,
                {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                },
            )
        result.prompt_tokens += prompt_tokens
        result.completion_tokens += completion_tokens
        _merge_pages(result, parsed, set(batch))
    return result


def write_text_layer(source: Path, output_path: Path, page_texts: dict[int, str]) -> Path:
    """Copy source to output_path and add extractable text for each OCR page."""
    import pikepdf

    with pikepdf.Pdf.open(str(source)) as pdf:
        for page_no, text in sorted(page_texts.items()):
            cleaned = " ".join(str(text).split())
            if not cleaned or page_no < 1 or page_no > len(pdf.pages):
                continue
            _add_page_text(pdf, pdf.pages[page_no - 1], cleaned)
        pdf.save(str(output_path))
    return output_path


def _page_count(pdf_path: Path) -> int:
    from pypdf import PdfReader

    return len(PdfReader(str(pdf_path)).pages)


def _request_body(call: ModelCall, pages: list[int], rendered: dict[int, bytes]) -> dict[str, Any]:
    user_text = "Read the text on these scanned pages. Page numbers: " + json.dumps(pages)
    if call.provider == "anthropic":
        content: list[dict[str, Any]] = []
        for page in pages:
            content.append(
                {
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": "image/png",
                        "data": base64.b64encode(rendered[page]).decode("ascii"),
                    },
                }
            )
            content.append({"type": "text", "text": f"Page {page}."})
        content.append({"type": "text", "text": user_text})
        return {
            "model": call.model,
            "max_tokens": MAX_TOKENS,
            "system": SYSTEM,
            "messages": [{"role": "user", "content": content}],
        }
    content = [{"type": "text", "text": user_text}]
    for page in pages:
        content.append({"type": "text", "text": f"Page {page}."})
        content.append(
            {
                "type": "image_url",
                "image_url": {
                    "url": "data:image/png;base64," + base64.b64encode(rendered[page]).decode("ascii")
                },
            }
        )
    return {
        "model": call.model,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": content},
        ],
    }


def _merge_pages(result: OcrResult, parsed: dict[str, Any], allowed: set[int]) -> None:
    pages = parsed.get("pages") or {}
    if not isinstance(pages, dict):
        return
    for key, value in pages.items():
        try:
            page_no = int(key)
        except (TypeError, ValueError):
            continue
        text = str(value).strip()
        if page_no in allowed and text:
            result.page_texts[page_no] = text[:8000]


def _add_page_text(pdf: Any, page: Any, text: str) -> None:
    import pikepdf

    font = pikepdf.Dictionary(
        Type=pikepdf.Name.Font,
        Subtype=pikepdf.Name.Type1,
        BaseFont=pikepdf.Name.Helvetica,
    )
    resources = page.get("/Resources")
    if resources is None:
        resources = pikepdf.Dictionary()
        page["/Resources"] = resources
    fonts = resources.get("/Font")
    if fonts is None:
        fonts = pikepdf.Dictionary()
        resources["/Font"] = fonts
    fonts["/Focr"] = pdf.make_indirect(font)
    escaped = _pdf_escape(text)
    stream = f"BT /Focr 10 Tf 3 Tr 36 36 Td ({escaped}) Tj ET".encode("latin-1", "replace")
    extra = pdf.make_stream(stream)
    contents = page.get("/Contents")
    if contents is None:
        page["/Contents"] = extra
    elif isinstance(contents, pikepdf.Array):
        contents.append(extra)
    else:
        page["/Contents"] = pikepdf.Array([contents, extra])


def _pdf_escape(text: str) -> str:
    return (
        text.replace("\\", "\\\\")
        .replace("(", "\\(")
        .replace(")", "\\)")
        .replace("\r", " ")
        .replace("\n", " ")
    )
