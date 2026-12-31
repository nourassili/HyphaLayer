"""Score a frozen PDF set and compare two eval reports."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import tempfile
import time
from pathlib import Path
from typing import Any
from uuid import uuid4

import psycopg
from psycopg.rows import dict_row

from remediation.accept import failing_checks
from remediation.blobs import BlobStore
from remediation.claim import claim
from remediation.config import DEFAULT_PIPELINE_VERSION, database_url, load_env_file
from remediation.enqueue import create_client, enqueue
from remediation.migrate import migrate
from remediation.worker import process_one

SMALL_EDIT_CHECKS = frozenset({"font_embedding", "heading_hierarchy"})
ACCEPTANCE_BAR = 0.70
MODEL_ENV = (
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_MODEL",
    "OPENAI_API_KEY",
    "OPENAI_MODEL",
)


class ManifestError(ValueError):
    """A frozen eval file is missing or does not match its recorded hash."""


def default_eval_root() -> Path:
    return Path(__file__).resolve().parents[2] / "eval"


def load_manifest(eval_root: Path | None = None) -> list[dict[str, Any]]:
    root = eval_root or default_eval_root()
    path = root / "manifest.json"
    payload = json.loads(path.read_text(encoding="utf-8"))
    files = payload.get("files")
    if not isinstance(files, list) or not files:
        raise ManifestError("manifest.json has no files")
    loaded: list[dict[str, Any]] = []
    for row in files:
        pdf_path = root / str(row["path"])
        data = pdf_path.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if digest != row["sha256"]:
            raise ManifestError(f"{row['id']} does not match the frozen hash")
        loaded.append({**row, "bytes": data, "abs_path": pdf_path})
    return loaded


def small_edit_accepted(status: str, remaining_checks: list[str]) -> bool:
    """True when the rubric passed, or only clerk font and heading leftovers remain."""
    if status == "succeeded":
        return True
    if status != "needs_review" or not remaining_checks:
        return False
    return set(remaining_checks) <= SMALL_EDIT_CHECKS


def rubric_passed(status: str) -> bool:
    return status == "succeeded"


def run_eval(
    conn: psycopg.Connection,
    blobs: BlobStore,
    *,
    eval_root: Path | None = None,
    live_model: bool = False,
    worker_id: str = "eval-worker",
) -> dict[str, Any]:
    """Enqueue the frozen set, run the worker, and return a scored report."""
    if not live_model:
        for name in MODEL_ENV:
            os.environ.pop(name, None)

    files = load_manifest(eval_root)
    client = create_client(conn, name=f"eval-{uuid4().hex}")
    jobs: dict[str, dict[str, Any]] = {}
    for row in files:
        job = enqueue(
            conn,
            blobs,
            client_id=client.id,
            pdf_bytes=row["bytes"],
            pipeline_version=DEFAULT_PIPELINE_VERSION,
        )
        jobs[str(job.id)] = row

    durations: dict[str, int] = {}
    while True:
        claimed = claim(conn, worker_id=worker_id, limit=1)
        if not claimed:
            break
        job = claimed[0]
        started = time.perf_counter()
        process_one(conn, blobs, job, worker_id=worker_id)
        durations[str(job.id)] = int((time.perf_counter() - started) * 1000)

    scored = [_score_job(conn, job_id, jobs[job_id], durations.get(job_id, 0)) for job_id in jobs]
    held_out = [item for item in scored if item["split"] == "held_out"]
    return {
        "pipeline_version": DEFAULT_PIPELINE_VERSION,
        "live_model": live_model,
        "files": scored,
        "held_out": _summarize(held_out),
        "tune": _summarize([item for item in scored if item["split"] == "tune"]),
    }


def compare_reports(before: dict[str, Any], after: dict[str, Any]) -> dict[str, Any]:
    """Held-out deltas and one sentence on small-edit acceptance."""
    left = before["held_out"]
    right = after["held_out"]
    before_pct = _pct(left["small_edit_acceptance"])
    after_pct = _pct(right["small_edit_acceptance"])
    return {
        "small_edit_acceptance_delta": round(right["small_edit_acceptance"] - left["small_edit_acceptance"], 10),
        "rubric_pass_rate_delta": round(right["rubric_pass_rate"] - left["rubric_pass_rate"], 10),
        "mean_iterations_delta": round(right["mean_iterations"] - left["mean_iterations"], 10),
        "mean_cost_per_page_delta": round(right["mean_cost_per_page"] - left["mean_cost_per_page"], 10),
        "mean_duration_ms_delta": round(right["mean_duration_ms"] - left["mean_duration_ms"], 10),
        "sentence": f"Acceptance moved from {before_pct} to {after_pct}.",
    }


def format_compare(delta: dict[str, Any]) -> str:
    lines = [
        delta["sentence"],
        f"small_edit_acceptance_delta: {delta['small_edit_acceptance_delta']}",
        f"rubric_pass_rate_delta: {delta['rubric_pass_rate_delta']}",
        f"mean_iterations_delta: {delta['mean_iterations_delta']}",
        f"mean_cost_per_page_delta: {delta['mean_cost_per_page_delta']}",
        f"mean_duration_ms_delta: {delta['mean_duration_ms_delta']}",
    ]
    return "\n".join(lines)


def _score_job(
    conn: psycopg.Connection,
    job_id: str,
    manifest_row: dict[str, Any],
    duration_ms: int,
) -> dict[str, Any]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT status, failure_category FROM jobs WHERE id = %s",
            (job_id,),
        )
        job = cur.fetchone()
        cur.execute(
            """
            SELECT step_name, audit_json, cost_micros
            FROM job_steps
            WHERE job_id = %s
            ORDER BY seq
            """,
            (job_id,),
        )
        steps = list(cur.fetchall())
    if job is None:
        raise RuntimeError(f"eval job {job_id} is missing")

    remaining = failing_checks(_final_audit(steps))
    iterations = sum(1 for step in steps if step["step_name"] == "fix")
    cost = sum(
        int(step["cost_micros"] or 0)
        for step in steps
        if step["step_name"] in {"describe", "decide", "ocr"}
    )
    pages = int(manifest_row["pages"] or 0)
    status = str(job["status"])
    return {
        "id": manifest_row["id"],
        "split": manifest_row["split"],
        "status": status,
        "failure_category": job["failure_category"],
        "iterations": iterations,
        "cost_micros": cost,
        "pages": pages,
        "cost_per_page": (cost / pages) if pages else 0,
        "duration_ms": duration_ms,
        "remaining_checks": remaining,
        "rubric_passed": rubric_passed(status),
        "small_edit_accepted": small_edit_accepted(status, remaining),
    }


def _final_audit(steps: list[dict[str, Any]]) -> dict[str, Any] | None:
    for step in reversed(steps):
        if step["step_name"] in {"reaudit", "audit"} and step["audit_json"]:
            return step["audit_json"]
    return None


def _summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
    count = len(rows)
    if count == 0:
        return {
            "files": 0,
            "small_edit_acceptance": 0.0,
            "rubric_pass_rate": 0.0,
            "mean_iterations": 0.0,
            "mean_cost_per_page": 0.0,
            "mean_duration_ms": 0.0,
            "failure_categories": {},
            "meets_bar": False,
        }
    categories: dict[str, int] = {}
    for row in rows:
        category = row["failure_category"] or ("succeeded" if row["status"] == "succeeded" else "none")
        categories[category] = categories.get(category, 0) + 1
    small_edit = sum(1 for row in rows if row["small_edit_accepted"]) / count
    return {
        "files": count,
        "small_edit_acceptance": small_edit,
        "rubric_pass_rate": sum(1 for row in rows if row["rubric_passed"]) / count,
        "mean_iterations": sum(row["iterations"] for row in rows) / count,
        "mean_cost_per_page": sum(row["cost_per_page"] for row in rows) / count,
        "mean_duration_ms": sum(row["duration_ms"] for row in rows) / count,
        "failure_categories": categories,
        "meets_bar": small_edit >= ACCEPTANCE_BAR,
    }


def _pct(rate: float) -> str:
    return f"{rate * 100:.0f}%"


def main() -> None:
    load_env_file()
    parser = argparse.ArgumentParser(description="Run or compare frozen PDF remediation evals.")
    sub = parser.add_subparsers(dest="command", required=True)

    run_parser = sub.add_parser("run", help="Remediate the frozen set and write a report.")
    run_parser.add_argument("--out", default="eval-report.json", help="Report path.")
    run_parser.add_argument(
        "--live-model",
        action="store_true",
        help="Keep ANTHROPIC_API_KEY or OPENAI_API_KEY. The default run clears model keys.",
    )
    run_parser.add_argument("--eval-root", default=None, help="Folder with manifest.json and fixtures.")

    compare_parser = sub.add_parser("compare", help="Compare two eval reports.")
    compare_parser.add_argument("before")
    compare_parser.add_argument("after")

    args = parser.parse_args()
    if args.command == "compare":
        before = json.loads(Path(args.before).read_text(encoding="utf-8"))
        after = json.loads(Path(args.after).read_text(encoding="utf-8"))
        print(format_compare(compare_reports(before, after)))
        return

    url = database_url()
    eval_root = Path(args.eval_root) if args.eval_root else default_eval_root()
    with tempfile.TemporaryDirectory() as tmp:
        blobs = BlobStore(Path(tmp))
        blobs.root.mkdir(parents=True, exist_ok=True)
        with psycopg.connect(url) as conn:
            migrate(conn)
            report = run_eval(
                conn,
                blobs,
                eval_root=eval_root,
                live_model=args.live_model,
            )
    Path(args.out).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    held = report["held_out"]
    print(
        "Held-out small-edit acceptance "
        f"{_pct(held['small_edit_acceptance'])} "
        f"({held['files']} files). Report: {args.out}"
    )


if __name__ == "__main__":
    main()
