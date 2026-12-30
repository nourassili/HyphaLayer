"""Audit a PDF, optionally describe figures and links, then tag or fix metadata."""

from __future__ import annotations

import hashlib
import shutil
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from pypdf import PdfReader

from remediation.describe import DescribeResult, describe_pdf, resolve_model
from remediation.inventory import build_inventory

TOOL_VERSION = "pdf-remediate-v2"
MIN_TEXT_CHARS = 25
PDF_TOOLS = Path(__file__).resolve().parents[2] / "pdf_tools"

if str(PDF_TOOLS) not in sys.path:
    sys.path.insert(0, str(PDF_TOOLS))

import pdf_accessibility_audit  # noqa: E402
import pdf_metadata_fix  # noqa: E402
import pdf_structure_generator  # noqa: E402

DescribeFn = Callable[..., DescribeResult]


@dataclass
class PipelineResult:
    """Outcome of one remediation pass."""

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
    describe: DescribeResult | None = None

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


def run_pipeline(
    source: Path,
    work_dir: Path,
    *,
    describe_fn: DescribeFn | None = None,
    http_post: Callable[..., dict[str, Any]] | None = None,
    on_batch: Callable[[], None] | None = None,
) -> PipelineResult:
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
    described = _maybe_describe(
        working,
        before,
        fixes,
        describe_fn=describe_fn,
        http_post=http_post,
        on_batch=on_batch,
    )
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
                describe=described,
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
                describe=described,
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
        describe=described,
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


def _maybe_describe(
    pdf_path: Path,
    audit: dict[str, Any],
    fixes: dict[str, Any],
    *,
    describe_fn: DescribeFn | None,
    http_post: Callable[..., dict[str, Any]] | None,
    on_batch: Callable[[], None] | None,
) -> DescribeResult | None:
    if describe_fn is None and resolve_model() is None:
        return None
    inventory = build_inventory(pdf_path, audit)
    if inventory.empty:
        return None
    if describe_fn is not None:
        described = describe_fn(pdf_path, inventory)
    else:
        described = describe_pdf(pdf_path, inventory, http_post=http_post, on_batch=on_batch)
    if described.alt_texts:
        fixes["alt_texts"] = described.alt_texts
    if described.link_descriptions:
        fixes["link_descriptions"] = described.link_descriptions
    title_status = audit.get("document_properties", {}).get("document_title", {}).get("status")
    if title_status in {"fail", "warn"} and described.title:
        fixes["title"] = described.title
    if described.subject and "subject" not in fixes:
        fixes["subject"] = described.subject
    return described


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
