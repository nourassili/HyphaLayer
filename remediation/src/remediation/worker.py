"""Claim remediation jobs, checkpoint each step, and resume from the last stored PDF."""

from __future__ import annotations

import argparse
import os
import tempfile
import time
from pathlib import Path
from typing import Any
from uuid import UUID

import psycopg
from psycopg.rows import dict_row

from remediation.accept import accepts, failing_checks
from remediation import agent as agent_mod
from remediation.agent import WRITE_ACTIONS, allowed_tools, observation, refuse_reason
from remediation.blobs import BlobExistsError, BlobStore, artifact_key
from remediation.breaker import is_open, is_provider_error, record_failure, record_success
from remediation.claim import (
    DEFAULT_LEASE,
    LeaseLost,
    claim,
    complete,
    fail_or_retry,
    heartbeat,
    needs_review,
    record_step,
)
from remediation.config import (
    blob_root,
    cost_micros_for_tokens,
    database_url,
    load_env_file,
    max_agent_steps,
    max_fix_passes,
    max_job_cost_micros,
    max_job_tokens,
)
from remediation.describe import DescribeError, DescribeResult, resolve_model
from remediation.enqueue import Job
from remediation.failures import classify_failure
from remediation.migrate import migrate
from remediation import ocr as ocr_mod
from remediation.ocr import OcrResult
from remediation.trace import configure_tracing, span
from remediation.pipeline import (
    TOOL_VERSION,
    _PassBlocked,
    _apply_pass,
    _blocked_reason,
    _describe_missing,
    _has_followup_fix,
    _needs_new_descriptions,
    apply_named_tool,
    build_fixes,
    build_remaining_fixes,
    fixable_checks,
    needs_ocr,
    pdf_accessibility_audit,
    sha256_bytes,
)

WORKER_ID_ENV = "WORKER_ID"


def process_one(
    conn: psycopg.Connection,
    blobs: BlobStore,
    job: Job,
    *,
    worker_id: str,
) -> str:
    """Run one leased job. Returns the status the job was left in."""
    configure_tracing()
    with span(
        "job",
        job_id=str(job.id),
        client_id=str(job.client_id),
        document_id=str(job.document_id),
        pipeline_version=job.pipeline_version,
    ):
        return _process_one(conn, blobs, job, worker_id=worker_id)


def _process_one(
    conn: psycopg.Connection,
    blobs: BlobStore,
    job: Job,
    *,
    worker_id: str,
) -> str:
    heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
    blob_key = _document_blob_key(conn, job.document_id)
    source = blobs.get(blob_key)
    if source is None:
        needs_review(
            conn,
            job_id=job.id,
            worker_id=worker_id,
            category="missing_source",
            message="the stored source PDF is missing",
        )
        return "needs_review"

    def _beat() -> None:
        heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)

    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        source_path = work / "source.pdf"
        source_path.write_bytes(source)
        try:
            return _run_job(conn, blobs, job, worker_id=worker_id, work=work, source_path=source_path, on_batch=_beat)
        except DescribeError as exc:
            message = str(exc).split("\n")[0]
            if is_provider_error(message):
                record_failure(conn)
            return fail_or_retry(
                conn,
                job_id=job.id,
                worker_id=worker_id,
                category="describe_error",
                message=message,
            )
        except Exception as exc:
            return fail_or_retry(
                conn,
                job_id=job.id,
                worker_id=worker_id,
                category="pipeline_error",
                message=str(exc).split("\n")[0],
            )


def _run_job(
    conn: psycopg.Connection,
    blobs: BlobStore,
    job: Job,
    *,
    worker_id: str,
    work: Path,
    source_path: Path,
    on_batch,
) -> str:
    source_bytes = source_path.read_bytes()
    source_sha = sha256_bytes(source_bytes)
    steps = _load_steps(conn, job.id)
    audit_step = _step_named(steps, "audit")
    if audit_step is None:
        blocked = _blocked_reason(source_path)
        if blocked:
            try:
                with span("audit"):
                    before = pdf_accessibility_audit.audit_pdf(str(source_path))
            except Exception as exc:
                before = {"file": str(source_path), "error": str(exc).split("\n")[0], "page_count": 0}
        else:
            with span("audit"):
                before = pdf_accessibility_audit.audit_pdf(str(source_path))
            if "error" in before:
                blocked = ("unreadable", str(before.get("error") or "the PDF could not be audited"))
        record_step(
            conn,
            job_id=job.id,
            seq=0,
            step_name="audit",
            tool_version=TOOL_VERSION,
            input_sha256=source_sha,
            audit_json=before,
        )
        heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
        steps = _load_steps(conn, job.id)
    else:
        before = audit_step["audit_json"] or {}
        blocked = _blocked_reason(source_path)
        if blocked is None and "error" in before:
            blocked = ("unreadable", str(before.get("error") or "the PDF could not be audited"))

    if blocked and not (blocked[0] == "scanned" and resolve_model() is not None):
        needs_review(
            conn,
            job_id=job.id,
            worker_id=worker_id,
            category=blocked[0],
            message=blocked[1],
        )
        return "needs_review"

    known_alts: dict[str, str] = {}
    known_links: dict[str, str] = {}
    described_results: list[DescribeResult] = []
    for step in steps:
        if step["step_name"] != "describe":
            continue
        described = DescribeResult.from_json(
            step["audit_json"],
            prompt_tokens=step["prompt_tokens"],
            completion_tokens=step["completion_tokens"],
        )
        described_results.append(described)
        for key, value in described.alt_texts.items():
            if value and key not in known_alts:
                known_alts[key] = value
        for key, value in described.link_descriptions.items():
            if value and key not in known_links:
                known_links[key] = value

    if resolve_model() is not None:
        return _run_agent_job(
            conn,
            blobs,
            job,
            worker_id=worker_id,
            work=work,
            source_path=source_path,
            source_sha=source_sha,
            before=before,
            known_alts=known_alts,
            known_links=known_links,
            described_results=described_results,
            on_batch=on_batch,
        )

    current_path = source_path
    current_audit = before
    current_sha = source_sha
    structure_output = False
    passes_done = 0
    stop_reason: str | None = None
    pass_limit = max_fix_passes()

    while True:
        steps = _load_steps(conn, job.id)
        fix_steps = [step for step in steps if step["step_name"] == "fix"]
        if passes_done < len(fix_steps):
            fix_step = fix_steps[passes_done]
            artifact = blobs.get(str(fix_step["output_blob_key"])) if fix_step["output_blob_key"] else None
            if artifact is None:
                raise RuntimeError(f"artifact for pass {passes_done + 1} is missing")
            current_path = work / f"pass-{passes_done + 1}.pdf"
            current_path.write_bytes(artifact)
            path_used = str((fix_step["audit_json"] or {}).get("path_used") or "")
            if path_used == "structure":
                structure_output = True
            reaudit = _reaudit_for(steps, str(fix_step["output_sha256"]))
            if reaudit is None:
                with span("reaudit"):
                    after = _audit_or_raise(current_path)
                record_step(
                    conn,
                    job_id=job.id,
                    seq=_next_seq(steps),
                    step_name="reaudit",
                    tool_version=TOOL_VERSION,
                    input_sha256=str(fix_step["output_sha256"]),
                    output_sha256=str(fix_step["output_sha256"]),
                    output_blob_key=str(fix_step["output_blob_key"]),
                    audit_json=after,
                    audit_diff={
                        "before": pdf_accessibility_audit.summarize_audit(current_audit),
                        "after": pdf_accessibility_audit.summarize_audit(after),
                    },
                )
                heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
            else:
                after = reaudit["audit_json"] or {}
            remaining_before = fixable_checks(current_audit)
            current_audit = after
            current_sha = str(fix_step["output_sha256"])
            passes_done += 1
            next_remaining = fixable_checks(after)
            if passes_done > 1 and not next_remaining < remaining_before:
                stop_reason = "the audit stopped improving"
                break
            if not next_remaining:
                break
            tokens_used, cost_used = _job_spend(_load_steps(conn, job.id))
            at_cap = tokens_used >= max_job_tokens() or cost_used >= max_job_cost_micros()
            last_pass_described = _describe_for(_load_steps(conn, job.id), str(fix_step["input_sha256"])) is not None
            if at_cap and not last_pass_described:
                stop_reason = "the token cap" if tokens_used >= max_job_tokens() else "the cost cap"
                break
            if stop_reason in {"the token cap", "the cost cap"} and not last_pass_described:
                break
            if passes_done >= pass_limit:
                stop_reason = "the fix-pass cap"
                break
            continue

        if passes_done >= pass_limit:
            stop_reason = "the fix-pass cap"
            break
        remaining = fixable_checks(current_audit)
        if passes_done and not remaining:
            break
        fixes = (
            build_fixes(current_audit, current_path)
            if not passes_done
            else build_remaining_fixes(current_audit, current_path, remaining)
        )
        stored_describe = _describe_for(steps, current_sha)
        tokens_used, cost_used = _job_spend(steps)
        at_token_cap = tokens_used >= max_job_tokens()
        at_cost_cap = cost_used >= max_job_cost_micros()
        if stored_describe is not None:
            described = DescribeResult.from_json(
                stored_describe["audit_json"],
                prompt_tokens=stored_describe["prompt_tokens"],
                completion_tokens=stored_describe["completion_tokens"],
            )
            if known_alts:
                fixes["alt_texts"] = dict(known_alts)
            if known_links:
                fixes["link_descriptions"] = dict(known_links)
            if described.title and "title" not in fixes:
                title_status = current_audit.get("document_properties", {}).get("document_title", {}).get("status")
                if title_status in {"fail", "warn"}:
                    fixes["title"] = described.title
            if described.subject and "subject" not in fixes:
                fixes["subject"] = described.subject
        elif at_token_cap or at_cost_cap:
            stop_reason = "the token cap" if at_token_cap else "the cost cap"
            described = _describe_missing(
                current_path,
                current_audit,
                fixes,
                known_alts=known_alts,
                known_links=known_links,
                describe_fn=None,
                http_post=None,
                on_batch=on_batch,
                ask_model=False,
            )
        else:
            with span("describe"):
                described = _describe_missing(
                    current_path,
                    current_audit,
                    fixes,
                    known_alts=known_alts,
                    known_links=known_links,
                    describe_fn=None,
                    http_post=None,
                    on_batch=on_batch,
                    ask_model=not passes_done
                    or _needs_new_descriptions(current_audit, remaining, known_alts, known_links),
                )
            if described is not None:
                tokens = described.prompt_tokens + described.completion_tokens
                record_step(
                    conn,
                    job_id=job.id,
                    seq=_next_seq(steps),
                    step_name="describe",
                    tool_version=TOOL_VERSION,
                    input_sha256=current_sha,
                    audit_json=described.as_json(),
                    prompt_tokens=described.prompt_tokens or None,
                    completion_tokens=described.completion_tokens or None,
                    cost_micros=cost_micros_for_tokens(tokens) or None,
                )
                described_results.append(described)
                record_success(conn)
                heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
                steps = _load_steps(conn, job.id)
        if passes_done and not _has_followup_fix(fixes, remaining):
            break
        try:
            with span("fix"):
                output_path, path_used = _apply_pass(
                    current_path,
                    work / f"pass-{passes_done + 1}.pdf",
                    fixes,
                    has_structure=bool(current_audit.get("structure", {}).get("has_structure_tree")),
                    structure_output=structure_output,
                )
        except _PassBlocked as blocked_pass:
            if passes_done:
                break
            needs_review(
                conn,
                job_id=job.id,
                worker_id=worker_id,
                category=blocked_pass.category,
                message=blocked_pass.message,
            )
            return "needs_review"
        output_bytes = output_path.read_bytes()
        output_sha = sha256_bytes(output_bytes)
        out_key = artifact_key(job.id, passes_done + 1)
        _store_artifact(blobs, out_key, output_bytes)
        record_step(
            conn,
            job_id=job.id,
            seq=_next_seq(_load_steps(conn, job.id)),
            step_name="fix",
            tool_version=TOOL_VERSION,
            input_sha256=current_sha,
            output_sha256=output_sha,
            output_blob_key=out_key,
            audit_json={"path_used": path_used, "fixes": fixes},
        )
        heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
        current_path = output_path
        current_sha = output_sha
        if path_used == "structure":
            structure_output = True
        # Re-audit on the next loop turn, including after a crash between fix and reaudit.
        continue

    return _finish_job(
        conn,
        job,
        worker_id=worker_id,
        current_audit=current_audit,
        stop_reason=stop_reason,
        described_results=described_results,
    )


def _finish_job(
    conn: psycopg.Connection,
    job: Job,
    *,
    worker_id: str,
    current_audit: dict[str, Any],
    stop_reason: str | None,
    described_results: list[DescribeResult],
) -> str:
    if accepts(current_audit):
        complete(conn, job_id=job.id, worker_id=worker_id)
        return "succeeded"
    failed = failing_checks(current_audit)
    category, matched = classify_failure(current_audit, stop_reason)
    review_message = "The final audit did not pass: " + ", ".join(failed) + "."
    if matched:
        review_message = "Categories: " + ", ".join(matched) + ". " + review_message
    if stop_reason:
        review_message += " Stopped at " + stop_reason + "."
    described = next((item for item in described_results if item is not None), None)
    if described is not None and (described.omitted_pages or described.omitted_figures):
        review_message += " Some pages or figures were over the describe cap and still need a person."
    needs_review(
        conn,
        job_id=job.id,
        worker_id=worker_id,
        category=category,
        message=review_message,
    )
    return "needs_review"


def _run_agent_job(
    conn: psycopg.Connection,
    blobs: BlobStore,
    job: Job,
    *,
    worker_id: str,
    work: Path,
    source_path: Path,
    source_sha: str,
    before: dict[str, Any],
    known_alts: dict[str, str],
    known_links: dict[str, str],
    described_results: list[DescribeResult],
    on_batch,
) -> str:
    current_path = source_path
    current_audit = before
    current_sha = source_sha
    structure_output = False
    needs_reaudit = False
    passes_done = 0
    tools_used: list[str] = []
    pending_action: str | None = None
    illegal_streak = 0
    last_refusal: str | None = None
    stop_reason: str | None = None
    ocr_omitted = False
    pass_limit = max_fix_passes()
    step_limit = max_agent_steps()

    steps = _load_steps(conn, job.id)
    for step in steps:
        name = step["step_name"]
        payload = step["audit_json"] or {}
        if name == "decide":
            action = str(payload.get("action") or "")
            if payload.get("refused"):
                illegal_streak += 1
                last_refusal = str(payload.get("reason") or "the action was refused")
                pending_action = None
            else:
                illegal_streak = 0
                last_refusal = None
                pending_action = action
            continue
        if name == "describe":
            pending_action = None
            tools_used.append("describe")
            continue
        if name in {"fix", "ocr"}:
            pending_action = None
            artifact = blobs.get(str(step["output_blob_key"])) if step["output_blob_key"] else None
            if artifact is None:
                raise RuntimeError(f"artifact for pass {passes_done + 1} is missing")
            current_path = work / f"pass-{passes_done + 1}.pdf"
            current_path.write_bytes(artifact)
            current_sha = str(step["output_sha256"])
            path_used = str(payload.get("path_used") or "")
            tool_name = str(payload.get("tool") or name)
            if path_used == "structure" or tool_name == "generate_structure":
                structure_output = True
            if name == "ocr" and payload.get("omitted_pages"):
                ocr_omitted = True
            tools_used.append(tool_name or name)
            passes_done += 1
            needs_reaudit = True
            continue
        if name == "reaudit":
            pending_action = None
            current_audit = payload
            needs_reaudit = False
            tools_used.append("reaudit")

    if pending_action == "stop":
        return _finish_job(
            conn,
            job,
            worker_id=worker_id,
            current_audit=current_audit,
            stop_reason="the model stopped",
            described_results=described_results,
        )
    if illegal_streak >= 2:
        return _finish_job(
            conn,
            job,
            worker_id=worker_id,
            current_audit=current_audit,
            stop_reason="two illegal actions",
            described_results=described_results,
        )

    while True:
        if accepts(current_audit) and not needs_reaudit:
            return _finish_job(
                conn,
                job,
                worker_id=worker_id,
                current_audit=current_audit,
                stop_reason=None,
                described_results=described_results,
            )
        steps = _load_steps(conn, job.id)
        tokens_used, cost_used = _job_spend(steps)
        at_token_cap = tokens_used >= max_job_tokens()
        at_cost_cap = cost_used >= max_job_cost_micros()
        tool_calls = sum(1 for item in tools_used if item != "stop")
        if pending_action is None:
            if (
                not needs_reaudit
                and passes_done > 0
                and (at_token_cap or at_cost_cap)
            ):
                stop_reason = "the token cap" if at_token_cap else "the cost cap"
                break
            if not needs_reaudit and passes_done >= pass_limit:
                stop_reason = "the fix-pass cap"
                break
            if not needs_reaudit and tool_calls >= step_limit:
                stop_reason = "the agent-step cap"
                break
            else:
                has_structure = bool(current_audit.get("structure", {}).get("has_structure_tree"))
                scan_needs_ocr = needs_ocr(current_path)
                allowed = allowed_tools(
                    has_structure=has_structure,
                    structure_output=structure_output,
                    needs_reaudit=needs_reaudit,
                    needs_ocr=scan_needs_ocr,
                )
                obs = observation(
                    audit_summary=pdf_accessibility_audit.summarize_audit(current_audit),
                    failing=failing_checks(current_audit),
                    tools_used=list(tools_used),
                    allowed=allowed,
                    has_structure=has_structure,
                    structure_output=structure_output,
                    needs_reaudit=needs_reaudit,
                    last_refusal=last_refusal,
                    fixable=sorted(fixable_checks(current_audit)),
                    needs_ocr=scan_needs_ocr,
                )
                decided = agent_mod.decide(obs)
                tokens = decided.prompt_tokens + decided.completion_tokens
                has_structure = bool(current_audit.get("structure", {}).get("has_structure_tree"))
                reason = refuse_reason(
                    decided.action,
                    has_structure=has_structure,
                    structure_output=structure_output,
                    needs_reaudit=needs_reaudit,
                    needs_ocr=scan_needs_ocr,
                )
                decide_turn = sum(1 for step in steps if step["step_name"] == "decide")
                record_step(
                    conn,
                    job_id=job.id,
                    seq=_next_seq(steps),
                    step_name="decide",
                    tool_version=TOOL_VERSION,
                    input_sha256=_decide_sha(current_sha, decide_turn),
                    audit_json={
                        "action": decided.action,
                        "refused": reason is not None,
                        "reason": reason,
                        "allowed_tools": allowed,
                        "model": decided.model,
                        "provider": decided.provider,
                    },
                    prompt_tokens=decided.prompt_tokens or None,
                    completion_tokens=decided.completion_tokens or None,
                    cost_micros=cost_micros_for_tokens(tokens) or None,
                )
                record_success(conn)
                heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
                if reason is not None:
                    illegal_streak += 1
                    last_refusal = reason
                    pending_action = None
                    if illegal_streak >= 2:
                        stop_reason = "two illegal actions"
                        break
                    continue
                illegal_streak = 0
                last_refusal = None
                pending_action = decided.action

        action = pending_action
        pending_action = None
        if action == "stop":
            stop_reason = "the model stopped"
            break
        if action == "reaudit":
            with span("reaudit"):
                after = _audit_or_raise(current_path)
            record_step(
                conn,
                job_id=job.id,
                seq=_next_seq(_load_steps(conn, job.id)),
                step_name="reaudit",
                tool_version=TOOL_VERSION,
                input_sha256=current_sha,
                output_sha256=current_sha,
                audit_json=after,
                audit_diff={
                    "before": pdf_accessibility_audit.summarize_audit(current_audit),
                    "after": pdf_accessibility_audit.summarize_audit(after),
                },
            )
            heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
            current_audit = after
            needs_reaudit = False
            tools_used.append("reaudit")
            if ocr_omitted:
                stop_reason = "OCR pages over the render cap"
                break
            if "ocr" in tools_used and needs_ocr(current_path):
                needs_review(
                    conn,
                    job_id=job.id,
                    worker_id=worker_id,
                    category="scanned",
                    message="OCR did not recover enough extractable text",
                )
                return "needs_review"
            continue
        if action == "ocr":
            tokens_used, cost_used = _job_spend(_load_steps(conn, job.id))
            if tokens_used >= max_job_tokens() or cost_used >= max_job_cost_micros():
                stop_reason = "the token cap" if tokens_used >= max_job_tokens() else "the cost cap"
                break
            stored_ocr = _ocr_for(_load_steps(conn, job.id), current_sha)
            if stored_ocr is not None:
                payload = stored_ocr["audit_json"] or {}
                ocr_result = OcrResult(
                    page_texts={int(key): str(value) for key, value in (payload.get("page_texts") or {}).items()},
                    omitted_pages=list(payload.get("omitted_pages") or []),
                    prompt_tokens=int(stored_ocr["prompt_tokens"] or 0),
                    completion_tokens=int(stored_ocr["completion_tokens"] or 0),
                )
                output_path = work / f"pass-{passes_done + 1}.pdf"
                if stored_ocr.get("output_blob_key"):
                    artifact = blobs.get(str(stored_ocr["output_blob_key"]))
                    if artifact is None:
                        raise RuntimeError("OCR artifact is missing")
                    output_path.write_bytes(artifact)
                else:
                    ocr_mod.write_text_layer(current_path, output_path, ocr_result.page_texts)
            else:
                with span("ocr"):
                    ocr_result = ocr_mod.ocr_pdf(current_path, on_batch=on_batch)
                output_path = work / f"pass-{passes_done + 1}.pdf"
                ocr_mod.write_text_layer(current_path, output_path, ocr_result.page_texts)
                output_bytes = output_path.read_bytes()
                output_sha = sha256_bytes(output_bytes)
                out_key = artifact_key(job.id, passes_done + 1)
                _store_artifact(blobs, out_key, output_bytes)
                tokens = ocr_result.prompt_tokens + ocr_result.completion_tokens
                record_step(
                    conn,
                    job_id=job.id,
                    seq=_next_seq(_load_steps(conn, job.id)),
                    step_name="ocr",
                    tool_version=TOOL_VERSION,
                    input_sha256=current_sha,
                    output_sha256=output_sha,
                    output_blob_key=out_key,
                    audit_json={
                        "tool": "ocr",
                        "page_texts": {str(page): text for page, text in ocr_result.page_texts.items()},
                        "omitted_pages": ocr_result.omitted_pages,
                        "model": ocr_result.model,
                        "provider": ocr_result.provider,
                    },
                    prompt_tokens=ocr_result.prompt_tokens or None,
                    completion_tokens=ocr_result.completion_tokens or None,
                    cost_micros=cost_micros_for_tokens(tokens) or None,
                )
                record_success(conn)
                heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
                current_path = output_path
                current_sha = output_sha
                if ocr_result.omitted_pages:
                    ocr_omitted = True
                passes_done += 1
                needs_reaudit = True
                tools_used.append("ocr")
                continue
            output_bytes = output_path.read_bytes()
            output_sha = sha256_bytes(output_bytes)
            current_path = output_path
            current_sha = output_sha
            if ocr_result.omitted_pages:
                ocr_omitted = True
            passes_done += 1
            needs_reaudit = True
            tools_used.append("ocr")
            continue
        if action == "describe":
            tokens_used, cost_used = _job_spend(_load_steps(conn, job.id))
            if tokens_used >= max_job_tokens() or cost_used >= max_job_cost_micros():
                stop_reason = "the token cap" if tokens_used >= max_job_tokens() else "the cost cap"
                break
            remaining = fixable_checks(current_audit)
            fixes = (
                build_fixes(current_audit, current_path)
                if not passes_done
                else build_remaining_fixes(current_audit, current_path, remaining)
            )
            stored_describe = _describe_for(_load_steps(conn, job.id), current_sha)
            if stored_describe is not None:
                described = DescribeResult.from_json(
                    stored_describe["audit_json"],
                    prompt_tokens=stored_describe["prompt_tokens"],
                    completion_tokens=stored_describe["completion_tokens"],
                )
            else:
                with span("describe"):
                    described = _describe_missing(
                        current_path,
                        current_audit,
                        fixes,
                        known_alts=known_alts,
                        known_links=known_links,
                        describe_fn=None,
                        http_post=None,
                        on_batch=on_batch,
                        ask_model=True,
                    )
                if described is None:
                    described = DescribeResult()
                tokens = described.prompt_tokens + described.completion_tokens
                record_step(
                    conn,
                    job_id=job.id,
                    seq=_next_seq(_load_steps(conn, job.id)),
                    step_name="describe",
                    tool_version=TOOL_VERSION,
                    input_sha256=current_sha,
                    audit_json=described.as_json(),
                    prompt_tokens=described.prompt_tokens or None,
                    completion_tokens=described.completion_tokens or None,
                    cost_micros=cost_micros_for_tokens(tokens) or None,
                )
                described_results.append(described)
                record_success(conn)
                heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
            for key, value in described.alt_texts.items():
                if value and key not in known_alts:
                    known_alts[key] = value
            for key, value in described.link_descriptions.items():
                if value and key not in known_links:
                    known_links[key] = value
            tools_used.append("describe")
            continue
        if action in WRITE_ACTIONS:
            remaining = fixable_checks(current_audit)
            fixes = (
                build_fixes(current_audit, current_path)
                if not passes_done
                else build_remaining_fixes(current_audit, current_path, remaining)
            )
            if known_alts:
                fixes["alt_texts"] = dict(known_alts)
            if known_links:
                fixes["link_descriptions"] = dict(known_links)
            has_structure = bool(current_audit.get("structure", {}).get("has_structure_tree"))
            if not has_structure:
                fixes.pop("set_tagged", None)
            try:
                output_path, path_used = apply_named_tool(
                    action,
                    current_path,
                    work / f"pass-{passes_done + 1}.pdf",
                    fixes,
                    has_structure=has_structure,
                    structure_output=structure_output,
                )
            except _PassBlocked as blocked_pass:
                if passes_done:
                    stop_reason = blocked_pass.message
                    break
                needs_review(
                    conn,
                    job_id=job.id,
                    worker_id=worker_id,
                    category=blocked_pass.category,
                    message=blocked_pass.message,
                )
                return "needs_review"
            output_bytes = output_path.read_bytes()
            output_sha = sha256_bytes(output_bytes)
            out_key = artifact_key(job.id, passes_done + 1)
            _store_artifact(blobs, out_key, output_bytes)
            record_step(
                conn,
                job_id=job.id,
                seq=_next_seq(_load_steps(conn, job.id)),
                step_name="fix",
                tool_version=TOOL_VERSION,
                input_sha256=current_sha,
                output_sha256=output_sha,
                output_blob_key=out_key,
                audit_json={"path_used": path_used, "tool": action, "fixes": fixes},
            )
            heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
            current_path = work / f"pass-{passes_done + 1}.pdf"
            current_path.write_bytes(output_bytes)
            current_sha = output_sha
            if path_used == "structure":
                structure_output = True
            passes_done += 1
            needs_reaudit = True
            tools_used.append(action)
            continue
        stop_reason = "the model stopped"
        break

    return _finish_job(
        conn,
        job,
        worker_id=worker_id,
        current_audit=current_audit,
        stop_reason=stop_reason,
        described_results=described_results,
    )


def _decide_sha(current_sha: str, turn: int) -> str:
    return sha256_bytes(f"{current_sha}:decide:{turn}".encode("utf-8"))


def process_available(
    conn: psycopg.Connection,
    blobs: BlobStore,
    *,
    worker_id: str,
    limit: int = 1,
) -> int:
    """Claim and run up to limit due jobs. Returns how many were handled."""
    if is_open(conn):
        return 0
    handled = 0
    for job in claim(conn, worker_id=worker_id, limit=limit):
        try:
            process_one(conn, blobs, job, worker_id=worker_id)
        except LeaseLost:
            pass
        handled += 1
    return handled


def run_worker(
    *,
    worker_id: str,
    interval_s: float = 5.0,
    once: bool = False,
) -> None:
    load_env_file()
    configure_tracing()
    url = database_url()
    blobs = BlobStore(blob_root())
    blobs.root.mkdir(parents=True, exist_ok=True)
    with psycopg.connect(url) as conn:
        migrate(conn)
        while True:
            try:
                n = process_available(conn, blobs, worker_id=worker_id)
                if n:
                    print(f"Handled {n} job{'s' if n != 1 else ''}.")
            except Exception as exc:
                print(f"Worker pass failed: {exc}")
            if once:
                return
            time.sleep(interval_s)


def _load_steps(conn: psycopg.Connection, job_id: UUID) -> list[dict[str, Any]]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT seq, step_name, input_sha256, output_sha256, output_blob_key,
                   audit_json, audit_diff, prompt_tokens, completion_tokens, cost_micros
            FROM job_steps
            WHERE job_id = %s
            ORDER BY seq
            """,
            (job_id,),
        )
        return list(cur.fetchall())


def _step_named(steps: list[dict[str, Any]], name: str) -> dict[str, Any] | None:
    for step in steps:
        if step["step_name"] == name:
            return step
    return None


def _describe_for(steps: list[dict[str, Any]], input_sha256: str) -> dict[str, Any] | None:
    for step in steps:
        if step["step_name"] == "describe" and step["input_sha256"] == input_sha256:
            return step
    return None


def _ocr_for(steps: list[dict[str, Any]], input_sha256: str) -> dict[str, Any] | None:
    for step in steps:
        if step["step_name"] == "ocr" and step["input_sha256"] == input_sha256:
            return step
    return None


def _reaudit_for(steps: list[dict[str, Any]], output_sha256: str) -> dict[str, Any] | None:
    for step in steps:
        if step["step_name"] == "reaudit" and step["input_sha256"] == output_sha256:
            return step
    return None


def _job_spend(steps: list[dict[str, Any]]) -> tuple[int, int]:
    tokens = 0
    cost = 0
    for step in steps:
        if step["step_name"] not in {"describe", "decide", "ocr"}:
            continue
        step_tokens = int(step["prompt_tokens"] or 0) + int(step["completion_tokens"] or 0)
        tokens += step_tokens
        if step["cost_micros"] is not None:
            cost += int(step["cost_micros"])
        else:
            cost += cost_micros_for_tokens(step_tokens)
    return tokens, cost


def _next_seq(steps: list[dict[str, Any]]) -> int:
    if not steps:
        return 0
    return int(steps[-1]["seq"]) + 1


def _audit_or_raise(path: Path) -> dict[str, Any]:
    after = pdf_accessibility_audit.audit_pdf(str(path))
    if "error" in after:
        raise RuntimeError(str(after.get("error") or "the fixed PDF could not be audited"))
    return after


def _document_blob_key(conn: psycopg.Connection, document_id: UUID) -> str:
    row = conn.execute(
        "SELECT blob_key FROM documents WHERE id = %s",
        (document_id,),
    ).fetchone()
    if row is None:
        raise RuntimeError(f"document {document_id} is missing")
    return str(row[0])


def _store_artifact(blobs: BlobStore, key: str, data: bytes) -> None:
    if blobs.exists(key):
        existing = blobs.get(key)
        if existing != data:
            raise RuntimeError(f"artifact {key} already exists with different bytes")
        return
    try:
        blobs.put_new(key, data)
    except BlobExistsError:
        existing = blobs.get(key)
        if existing != data:
            raise RuntimeError(f"artifact {key} already exists with different bytes")


def main() -> None:
    load_env_file()
    parser = argparse.ArgumentParser(description="Run the PDF remediation worker.")
    parser.add_argument("--once", action="store_true", help="Claim due jobs once and exit.")
    parser.add_argument("--interval", type=float, default=5.0, help="Seconds between queue polls.")
    parser.add_argument("--worker-id", default=os.environ.get(WORKER_ID_ENV, "worker-1"))
    args = parser.parse_args()
    run_worker(worker_id=args.worker_id, interval_s=args.interval, once=args.once)


if __name__ == "__main__":
    main()
