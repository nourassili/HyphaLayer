"""Claim remediation jobs, run the PDF pipeline, and succeed only when the rubric passes."""

from __future__ import annotations

import argparse
import os
import tempfile
import time
from pathlib import Path
from uuid import UUID

import psycopg

from remediation.blobs import BlobExistsError, BlobStore, artifact_key
from remediation.accept import accepts, failing_checks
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
from remediation.config import blob_root, database_url, load_env_file
from remediation.describe import DescribeError
from remediation.enqueue import Job
from remediation.migrate import migrate
from remediation.pipeline import TOOL_VERSION, run_pipeline

WORKER_ID_ENV = "WORKER_ID"


def process_one(
    conn: psycopg.Connection,
    blobs: BlobStore,
    job: Job,
    *,
    worker_id: str,
) -> str:
    """Run one leased job. Returns the status the job was left in."""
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
            result = run_pipeline(source_path, work / "work", on_batch=_beat)
        except DescribeError as exc:
            return fail_or_retry(
                conn,
                job_id=job.id,
                worker_id=worker_id,
                category="describe_error",
                message=str(exc).split("\n")[0],
            )
        except Exception as exc:
            return fail_or_retry(
                conn,
                job_id=job.id,
                worker_id=worker_id,
                category="pipeline_error",
                message=str(exc).split("\n")[0],
            )

    heartbeat(conn, job_id=job.id, worker_id=worker_id, lease=DEFAULT_LEASE)
    record_step(
        conn,
        job_id=job.id,
        seq=0,
        step_name="audit",
        tool_version=TOOL_VERSION,
        input_sha256=result.before_sha256,
        audit_json=result.before,
    )

    if result.blocked:
        needs_review(
            conn,
            job_id=job.id,
            worker_id=worker_id,
            category=result.category or "blocked",
            message=result.message or "this PDF needs a person",
        )
        return "needs_review"

    seq = 1
    for pass_number, item in enumerate(result.passes, start=1):
        if item.describe is not None:
            record_step(
                conn,
                job_id=job.id,
                seq=seq,
                step_name="describe",
                tool_version=TOOL_VERSION,
                input_sha256=item.input_sha256,
                audit_json=item.describe.as_json(),
                prompt_tokens=item.describe.prompt_tokens or None,
                completion_tokens=item.describe.completion_tokens or None,
            )
            seq += 1
        out_key = artifact_key(job.id, pass_number)
        _store_artifact(blobs, out_key, item.output_bytes)
        record_step(
            conn,
            job_id=job.id,
            seq=seq,
            step_name="fix",
            tool_version=TOOL_VERSION,
            input_sha256=item.input_sha256,
            output_sha256=item.output_sha256,
            output_blob_key=out_key,
            audit_json={"path_used": item.path_used, "fixes": item.fixes},
        )
        seq += 1
        record_step(
            conn,
            job_id=job.id,
            seq=seq,
            step_name="reaudit",
            tool_version=TOOL_VERSION,
            input_sha256=item.output_sha256,
            output_sha256=item.output_sha256,
            output_blob_key=out_key,
            audit_json=item.after,
            audit_diff=item.audit_diff,
        )
        seq += 1
    if accepts(result.after):
        complete(conn, job_id=job.id, worker_id=worker_id)
        return "succeeded"
    failed = failing_checks(result.after)
    review_message = "The final audit did not pass: " + ", ".join(failed) + "."
    described = next((item.describe for item in result.passes if item.describe is not None), None)
    if described is not None and (described.omitted_pages or described.omitted_figures):
        review_message += " Some pages or figures were over the describe cap and still need a person."
    needs_review(
        conn,
        job_id=job.id,
        worker_id=worker_id,
        category="human_review",
        message=review_message,
    )
    return "needs_review"


def process_available(
    conn: psycopg.Connection,
    blobs: BlobStore,
    *,
    worker_id: str,
    limit: int = 1,
) -> int:
    """Claim and run up to limit due jobs. Returns how many were handled."""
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
