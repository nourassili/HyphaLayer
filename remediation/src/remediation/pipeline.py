"""Audit a PDF, optionally describe figures and links, then tag or fix metadata."""

from __future__ import annotations

import hashlib
import shutil
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from pypdf import PdfReader

from remediation.config import DEFAULT_MAX_FIX_PASSES, max_fix_passes
from remediation.describe import DescribeResult, describe_pdf, resolve_model
from remediation.inventory import build_inventory
from remediation.trace import span

TOOL_VERSION = "pdf-remediate-v2"
MIN_TEXT_CHARS = 25
MAX_FIX_PASSES = DEFAULT_MAX_FIX_PASSES
FIXABLE_CHECKS = frozenset(
    {
        "structure_tree",
        "language",
        "document_title",
        "display_doc_title",
        "tagged_pdf",
        "pdfua_identifier",
        "bookmarks",
        "figure_alt_text",
        "descriptive_links",
    }
)
PDF_TOOLS = Path(__file__).resolve().parents[2] / "pdf_tools"

if str(PDF_TOOLS) not in sys.path:
    sys.path.insert(0, str(PDF_TOOLS))

import pdf_accessibility_audit  # noqa: E402
import pdf_metadata_fix  # noqa: E402
import pdf_structure_generator  # noqa: E402

DescribeFn = Callable[..., DescribeResult]


@dataclass
class PipelinePass:
    """One fix and the audit of its output."""

    path_used: str
    fixes: dict[str, Any]
    input_sha256: str
    output_sha256: str
    output_bytes: bytes
    before: dict[str, Any]
    after: dict[str, Any]
    describe: DescribeResult | None = None

    @property
    def audit_diff(self) -> dict[str, Any]:
        return {
            "before": pdf_accessibility_audit.summarize_audit(self.before),
            "after": pdf_accessibility_audit.summarize_audit(self.after),
        }


@dataclass
class PipelineResult:
    """Outcome of the remediation loop. `after` is the audit of the last PDF."""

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
    passes: list[PipelinePass] = field(default_factory=list)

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

    known_alts: dict[str, str] = {}
    known_links: dict[str, str] = {}
    passes: list[PipelinePass] = []
    current_path = working
    current_audit = before
    current_sha = before_sha
    structure_output = False

    while len(passes) < max_fix_passes():
        remaining = fixable_checks(current_audit)
        if passes and not remaining:
            break
        fixes = build_fixes(current_audit, current_path) if not passes else build_remaining_fixes(
            current_audit, current_path, remaining
        )
        described = _describe_missing(
            current_path,
            current_audit,
            fixes,
            known_alts=known_alts,
            known_links=known_links,
            describe_fn=describe_fn,
            http_post=http_post,
            on_batch=on_batch,
            ask_model=not passes or _needs_new_descriptions(current_audit, remaining, known_alts, known_links),
        )
        if passes and not _has_followup_fix(fixes, remaining):
            break
        try:
            output_path, path_used = _apply_pass(
                current_path,
                work_dir / f"pass-{len(passes) + 1}.pdf",
                fixes,
                has_structure=bool(current_audit.get("structure", {}).get("has_structure_tree")),
                structure_output=structure_output,
            )
        except _PassBlocked as blocked_pass:
            if passes:
                break
            return PipelineResult(
                blocked=True,
                category=blocked_pass.category,
                message=blocked_pass.message,
                before=before,
                fixes=fixes,
                before_sha256=before_sha,
                describe=described,
            )
        after = pdf_accessibility_audit.audit_pdf(str(output_path))
        if "error" in after:
            raise RuntimeError(str(after.get("error") or "the fixed PDF could not be audited"))
        output_bytes = output_path.read_bytes()
        output_sha = sha256_bytes(output_bytes)
        passes.append(
            PipelinePass(
                path_used=path_used,
                fixes=dict(fixes),
                input_sha256=current_sha,
                output_sha256=output_sha,
                output_bytes=output_bytes,
                before=current_audit,
                after=after,
                describe=described,
            )
        )
        if path_used == "structure":
            structure_output = True
        next_remaining = fixable_checks(after)
        if passes and len(passes) > 1 and not next_remaining < remaining:
            break
        if not next_remaining:
            break
        current_path = output_path
        current_audit = after
        current_sha = output_sha

    if not passes:
        raise RuntimeError("the pipeline produced no output")
    last = passes[-1]
    return PipelineResult(
        blocked=False,
        category=None,
        message=None,
        before=before,
        after=last.after,
        output_bytes=last.output_bytes,
        path_used=passes[0].path_used,
        fixes=last.fixes,
        before_sha256=before_sha,
        after_sha256=last.output_sha256,
        describe=last.describe or next((item.describe for item in passes if item.describe), None),
        passes=passes,
    )


class _PassBlocked(Exception):
    def __init__(self, category: str, message: str) -> None:
        super().__init__(message)
        self.category = category
        self.message = message


def fixable_checks(audit: dict[str, Any]) -> frozenset[str]:
    """Checks this pipeline can still change. Other warnings stay for a person."""
    checks = audit.get("all_checks") or {}
    found = {
        name
        for name in FIXABLE_CHECKS
        if (checks.get(name) or {}).get("status") in {"fail", "warn"}
    }
    if not audit.get("structure", {}).get("has_structure_tree"):
        found.add("structure_tree")
    return frozenset(found)


def build_remaining_fixes(audit: dict[str, Any], pdf_path: Path, remaining: frozenset[str]) -> dict[str, Any]:
    """Fixes for the checks that are still failing. Already-passing fields stay out."""
    fixes: dict[str, Any] = {}
    if "display_doc_title" in remaining:
        fixes["display_doc_title"] = True
    if "pdfua_identifier" in remaining:
        fixes["set_pdfua"] = True
    if "tagged_pdf" in remaining:
        fixes["set_tagged"] = True
    if "document_title" in remaining:
        inferred = _infer_title(pdf_path)
        if inferred:
            fixes["title"] = inferred
    if "language" in remaining:
        fixes["language"] = "en-US"
    if "bookmarks" in remaining:
        fixes["generate_bookmarks"] = True
    return fixes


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


def _describe_missing(
    pdf_path: Path,
    audit: dict[str, Any],
    fixes: dict[str, Any],
    *,
    known_alts: dict[str, str],
    known_links: dict[str, str],
    describe_fn: DescribeFn | None,
    http_post: Callable[..., dict[str, Any]] | None,
    on_batch: Callable[[], None] | None,
    ask_model: bool,
) -> DescribeResult | None:
    """Reuse descriptions already returned, and ask only for ones still missing."""
    if known_alts:
        fixes["alt_texts"] = dict(known_alts)
    if known_links:
        fixes["link_descriptions"] = dict(known_links)
    if not ask_model:
        return None
    described = _maybe_describe(
        pdf_path,
        audit,
        fixes,
        describe_fn=describe_fn,
        http_post=http_post,
        on_batch=on_batch,
    )
    if described is None:
        return None
    for key, value in described.alt_texts.items():
        if value and key not in known_alts:
            known_alts[key] = value
    for key, value in described.link_descriptions.items():
        if value and key not in known_links:
            known_links[key] = value
    if known_alts:
        fixes["alt_texts"] = dict(known_alts)
    if known_links:
        fixes["link_descriptions"] = dict(known_links)
    return described


def _needs_new_descriptions(
    audit: dict[str, Any],
    remaining: frozenset[str],
    known_alts: dict[str, str],
    known_links: dict[str, str],
) -> bool:
    if "figure_alt_text" in remaining:
        missing = audit.get("structure", {}).get("figure_analysis", {}).get("figures_missing_alt") or []
        if any(str(item.get("index")) not in known_alts for item in missing):
            return True
    if "descriptive_links" in remaining and not known_links:
        return True
    if "document_title" in remaining:
        return True
    return False


def _has_followup_fix(fixes: dict[str, Any], remaining: frozenset[str]) -> bool:
    if "structure_tree" in remaining:
        return True
    if fixes.get("alt_texts") or fixes.get("link_descriptions"):
        return True
    return any(
        key in fixes
        for key in (
            "title",
            "language",
            "display_doc_title",
            "set_pdfua",
            "set_tagged",
            "generate_bookmarks",
            "subject",
        )
    )


def _apply_pass(
    source: Path,
    output_path: Path,
    fixes: dict[str, Any],
    *,
    has_structure: bool,
    structure_output: bool,
) -> tuple[Path, str]:
    if not has_structure:
        return apply_named_tool(
            "generate_structure",
            source,
            output_path,
            fixes,
            has_structure=has_structure,
            structure_output=structure_output,
        )
    if structure_output:
        return apply_named_tool(
            "pikepdf_followup",
            source,
            output_path,
            fixes,
            has_structure=has_structure,
            structure_output=structure_output,
        )
    return apply_named_tool(
        "fix_metadata",
        source,
        output_path,
        fixes,
        has_structure=has_structure,
        structure_output=structure_output,
    )


def apply_named_tool(
    tool: str,
    source: Path,
    output_path: Path,
    fixes: dict[str, Any],
    *,
    has_structure: bool,
    structure_output: bool,
) -> tuple[Path, str]:
    """Run one writer the harness already allowed. Never tag a file with no structure tree."""
    safe_fixes = dict(fixes)
    if not has_structure:
        safe_fixes.pop("set_tagged", None)
    if tool == "generate_structure":
        if has_structure:
            raise _PassBlocked("tag_failed", "generate_structure runs only when there is no structure tree")
        if not pdf_structure_generator.PIKEPDF_AVAILABLE:
            raise _PassBlocked("pikepdf_missing", "pikepdf is not installed, so an untagged PDF cannot be tagged")
        with span("fix", path_used="structure"):
            generated = pdf_structure_generator.generate_structure_tree(
                str(source), str(output_path), fixes=safe_fixes
            )
        if generated.get("error"):
            raise _PassBlocked("tag_failed", str(generated["error"]))
        return output_path, "structure"
    if tool == "pikepdf_followup":
        if not structure_output:
            raise _PassBlocked("tag_failed", "pikepdf_followup runs only after structure-generator output")
        with span("fix", path_used="pikepdf"):
            _apply_pikepdf_followup(source, output_path, safe_fixes)
        return output_path, "pikepdf"
    if tool == "fix_metadata":
        if not has_structure or structure_output:
            raise _PassBlocked("tag_failed", "fix_metadata never runs on structure-generator output")
        with span("fix", path_used="metadata"):
            applied = pdf_metadata_fix.apply_fixes(str(source), safe_fixes)
        return Path(applied["output"]), "metadata"
    raise _PassBlocked("tag_failed", f"{tool} is not a writer")


def _apply_pikepdf_followup(source: Path, output_path: Path, fixes: dict[str, Any]) -> None:
    """Apply leftover metadata, alt text, and link text without pypdf."""
    import pikepdf

    with pikepdf.Pdf.open(str(source)) as pdf:
        pdf_structure_generator._apply_pikepdf_metadata(pdf, fixes)
        if fixes.get("set_tagged"):
            if "/MarkInfo" not in pdf.Root:
                pdf.Root["/MarkInfo"] = pikepdf.Dictionary()
            pdf.Root["/MarkInfo"]["/Marked"] = True
        if fixes.get("alt_texts"):
            _set_figure_alts(pdf, fixes["alt_texts"])
        if fixes.get("link_descriptions"):
            pdf_structure_generator._apply_pikepdf_link_descriptions(pdf, fixes["link_descriptions"])
        if fixes.get("generate_bookmarks"):
            _add_page_bookmarks(pdf)
        pdf.save(str(output_path))


def _set_figure_alts(pdf: Any, alt_texts: dict[str, str]) -> None:
    root = pdf.Root.get("/StructTreeRoot")
    if root is None:
        return
    import pikepdf

    index = 0

    def walk(node: Any) -> None:
        nonlocal index
        if not isinstance(node, pikepdf.Dictionary):
            return
        tag = str(node.get("/S", ""))
        if tag in {"/Figure", "Figure"}:
            text = alt_texts.get(str(index))
            if text:
                node["/Alt"] = pikepdf.String(text)
            index += 1
        kids = node.get("/K")
        if isinstance(kids, pikepdf.Array):
            for child in kids:
                if isinstance(child, pikepdf.Dictionary):
                    walk(child)
        elif isinstance(kids, pikepdf.Dictionary):
            walk(kids)

    walk(root)


def _add_page_bookmarks(pdf: Any) -> None:
    import pikepdf

    with pdf.open_outline() as outline:
        if any(True for _ in outline.root):
            return
        for page_num in range(len(pdf.pages)):
            outline.root.append(pikepdf.OutlineItem(f"Page {page_num + 1}", page_num))


def needs_ocr(path: Path) -> bool:
    """True when the PDF has too little extractable text to tag."""
    try:
        reader = PdfReader(str(path))
    except Exception:
        return False
    if getattr(reader, "is_encrypted", False):
        return False
    return _text_chars(reader) < MIN_TEXT_CHARS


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
