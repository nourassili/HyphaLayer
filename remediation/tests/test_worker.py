"""The worker claims a job, writes an artifact, and stops at needs_review."""

from __future__ import annotations

import psycopg

from remediation.blobs import BlobStore, artifact_key
from remediation.claim import claim, fail_or_retry, needs_review
from remediation.enqueue import create_client, enqueue
from remediation.worker import process_available
from tests.pdf_fixtures import blank_pdf_bytes, text_pdf_bytes


def test_worker_fixes_a_text_pdf_and_marks_needs_review(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=text_pdf_bytes(),
        pipeline_version="pdf-remediate-v1",
    )

    assert process_available(conn, blobs, worker_id="worker-a") == 1

    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("needs_review", "human_review")
    artifact = blobs.get(artifact_key(job.id, 1))
    assert artifact is not None and artifact.startswith(b"%PDF")
    steps = conn.execute(
        "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
        (job.id,),
    ).fetchall()
    assert [step[0] for step in steps] == ["audit", "fix", "reaudit"]
    assert claim(conn, worker_id="worker-b", limit=1) == []


def test_worker_sends_a_scan_to_needs_review_without_an_artifact(
    conn: psycopg.Connection, blobs: BlobStore
) -> None:
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=blank_pdf_bytes(),
        pipeline_version="pdf-remediate-v1",
    )

    process_available(conn, blobs, worker_id="worker-a")

    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("needs_review", "scanned")
    assert blobs.get(artifact_key(job.id, 1)) is None
    steps = conn.execute(
        "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
        (job.id,),
    ).fetchall()
    assert [step[0] for step in steps] == ["audit"]


def test_enqueue_twice_is_one_job(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="myceliacheck")
    pdf = text_pdf_bytes()
    first = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="pdf-remediate-v1")
    second = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="pdf-remediate-v1")
    assert first.id == second.id


def test_needs_review_and_retry_clear_the_lease(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="Ada County")
    review_job = enqueue(conn, blobs, client_id=client.id, pdf_bytes=b"%PDF-1.4 review", pipeline_version="v1")
    retry_job = enqueue(conn, blobs, client_id=client.id, pdf_bytes=b"%PDF-1.4 retry", pipeline_version="v1")

    claimed = {job.id: job for job in claim(conn, worker_id="a", limit=2)}
    needs_review(conn, job_id=review_job.id, worker_id="a", category="human_review", message="check this")
    status = fail_or_retry(conn, job_id=retry_job.id, worker_id="a", category="pipeline_error", message="boom")

    assert claimed[review_job.id].id == review_job.id
    review = conn.execute("SELECT status, leased_by FROM jobs WHERE id = %s", (review_job.id,)).fetchone()
    retry = conn.execute("SELECT status, attempt, leased_by FROM jobs WHERE id = %s", (retry_job.id,)).fetchone()
    assert review == ("needs_review", None)
    assert status == "retry_wait"
    assert retry == ("retry_wait", 1, None)
