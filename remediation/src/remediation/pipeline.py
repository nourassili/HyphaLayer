"""Audit a PDF, apply metadata and tagging, then audit the output. No model calls."""

from __future__ import annotations

import hashlib
import shutil
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from pypdf import PdfReader

TOOL_VERSION = "pdf-remediate-v1"
MIN_TEXT_CHARS = 25
PDF_TOOLS = Path(__file__).resolve().parents[2] / "pdf_tools"

if str(PDF_TOOLS) not in sys.path:
    sys.path.insert(0, str(PDF_TOOLS))

import pdf_accessibility_audit  # noqa: E402
import pdf_metadata_fix  # noqa: E402
import pdf_structure_generator  # noqa: E402


@dataclass
class PipelineResult:
    """Outcome of one no-model remediation pass."""

    blocked: bool
    category: str | None
    message: str | None
    before: dict[str, Any]
    after: dict[str, Any] | None = None
    output_bytes: bytes | None = None
    path_used: str | None = None
    fixes: dict[str, Any] = field(default_factory=dict)
    before_sha256: str = ""
    after_sha256: str | None = None

    @property
    def audit_diff(self) -> dict[str, Any] | None:
        if self.after is None:
            return None
        return {
            "before": pdf_accessibility_audit.summarize_audit(self.before),
            "after": pdf_accessibility_audit.summarize_audit(self.after),
        }


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def run_pipeline(source: Path, work_dir: Path) -> PipelineResult:
    """Copy source into work_dir, remediate it, and return audits plus output bytes."""
    work_dir.mkdir(parents=True, exist_ok=True)
    working = work_dir / "source.pdf"
    shutil.copyfile(source, working)
    before_bytes = working.read_bytes()
    before_sha = sha256_bytes(before_bytes)

    blocked = _blocked_reason(working)
    if blocked:
        try:
            before = pdf_accessibility_audit.audit_pdf(str(working))
        except Exception as exc:
            before = {"file": str(working), "error": str(exc).split("\n")[0], "page_count": 0}
        return PipelineResult(
            blocked=True,
            category=blocked[0],
            message=blocked[1],
            before=before,
            before_sha256=before_sha,
        )
    before = pdf_accessibility_audit.audit_pdf(str(working))
    if "error" in before:
        return PipelineResult(
            blocked=True,
            category="unreadable",
            message=str(before.get("error") or "the PDF could not be audited"),
            before=before,
            before_sha256=before_sha,
        )

    fixes = build_fixes(before, working)
    tagged = bool(before.get("structure", {}).get("has_structure_tree"))
    if tagged:
        applied = pdf_metadata_fix.apply_fixes(str(working), fixes)
        output_path = Path(applied["output"])
        path_used = "metadata"
    else:
        if not pdf_structure_generator.PIKEPDF_AVAILABLE:
            return PipelineResult(
                blocked=True,
                category="pikepdf_missing",
                message="pikepdf is not installed, so an untagged PDF cannot be tagged",
                before=before,
                fixes=fixes,
                before_sha256=before_sha,
            )
        output_path = work_dir / "source_accessible.pdf"
        generated = pdf_structure_generator.generate_structure_tree(
            str(working), str(output_path), fixes=fixes
        )
        if generated.get("error"):
            return PipelineResult(
                blocked=True,
                category="tag_failed",
                message=str(generated["error"]),
                before=before,
                fixes=fixes,
                before_sha256=before_sha,
            )
        path_used = "structure"

    after = pdf_accessibility_audit.audit_pdf(str(output_path))
    if "error" in after:
        raise RuntimeError(str(after.get("error") or "the fixed PDF could not be audited"))
    output_bytes = output_path.read_bytes()
    return PipelineResult(
        blocked=False,
        category=None,
        message=None,
        before=before,
        after=after,
        output_bytes=output_bytes,
        path_used=path_used,
        fixes=fixes,
        before_sha256=before_sha,
        after_sha256=sha256_bytes(output_bytes),
    )


def build_fixes(audit: dict[str, Any], pdf_path: Path) -> dict[str, Any]:
    """Fixes that do not need a model: title, language, flags, bookmarks."""
    fixes: dict[str, Any] = {
        "display_doc_title": True,
        "set_pdfua": True,
    }
    title_check = audit.get("document_properties", {}).get("document_title", {})
    if title_check.get("status") in {"fail", "warn"}:
        inferred = _infer_title(pdf_path)
        if inferred:
            fixes["title"] = inferred
    language = audit.get("accessibility_flags", {}).get("language", {})
    if language.get("status") != "pass":
        fixes["language"] = "en-US"
    navigation = audit.get("navigation", {})
    if navigation.get("page_count", 0) > 1 and not navigation.get("has_bookmarks"):
        fixes["generate_bookmarks"] = True
    if audit.get("structure", {}).get("has_structure_tree"):
        fixes["set_tagged"] = True
    return fixes


def _blocked_reason(path: Path) -> tuple[str, str] | None:
    try:
        reader = PdfReader(str(path))
    except Exception as exc:
        message = str(exc).split("\n")[0]
        lowered = message.lower()
        if "encrypt" in lowered or "cryptography" in lowered or "aes" in lowered:
            return ("encrypted", "the PDF is encrypted")
        return ("unreadable", message)
    if getattr(reader, "is_encrypted", False):
        try:
            unlocked = reader.decrypt("")
        except Exception:
            unlocked = 0
        if not unlocked:
            return ("encrypted", "the PDF is encrypted")
    if _text_chars(reader) < MIN_TEXT_CHARS:
        return ("scanned", "no extractable text; OCR is needed before tagging")
    return None


def _text_chars(reader: PdfReader) -> int:
    total = 0
    for page in reader.pages[:3]:
        try:
            text = page.extract_text() or ""
        except Exception:
            text = ""
        total += len("".join(text.split()))
        if total >= MIN_TEXT_CHARS:
            return total
    return total


def _infer_title(pdf_path: Path) -> str | None:
    try:
        reader = PdfReader(str(pdf_path))
        if not reader.pages:
            return None
        title = pdf_metadata_fix._extract_page_title(reader.pages[0])
    except Exception:
        return None
    cleaned = (title or "").strip()
    return cleaned or None
