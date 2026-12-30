"""The worker claims a job, writes an artifact, and stops at needs_review."""

from __future__ import annotations

import psycopg

from remediation.blobs import BlobStore, artifact_key
from remediation.claim import claim, fail_or_retry, needs_review
from remediation.describe import DescribeError, DescribeResult
from remediation.enqueue import create_client, enqueue
from remediation.worker import process_available
from tests.pdf_fixtures import blank_pdf_bytes, figure_link_pdf_bytes, text_pdf_bytes


def test_worker_fixes_a_text_pdf_and_marks_needs_review(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=text_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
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
        pipeline_version="pdf-remediate-v2",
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
    first = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="pdf-remediate-v2")
    second = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="pdf-remediate-v2")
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


def test_worker_records_describe_step_when_model_runs(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")

    def fake_describe(pdf_path, inventory, **kwargs):
        return DescribeResult(
            alt_texts={"0": "A red square beside the agenda title."},
            link_descriptions={"1_0": "City council meeting agenda"},
            title="City council meeting agenda",
            prompt_tokens=9,
            completion_tokens=5,
            model="fake",
            provider="test",
        )

    monkeypatch.setattr("remediation.pipeline.describe_pdf", fake_describe)
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=figure_link_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("needs_review", "human_review")
    steps = conn.execute(
        "SELECT step_name, prompt_tokens, completion_tokens FROM job_steps WHERE job_id = %s ORDER BY seq",
        (job.id,),
    ).fetchall()
    assert [step[0] for step in steps] == ["audit", "describe", "fix", "reaudit"]
    assert steps[1][1] == 9
    assert steps[1][2] == 5


def test_worker_records_a_fix_and_reaudit_for_each_pass(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    calls = {"n": 0}

    def fake_describe(pdf_path, inventory, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            return DescribeResult()
        return DescribeResult(
            alt_texts={"0": "A red square beside the agenda title."},
            link_descriptions={"1_0": "City council meeting agenda"},
            prompt_tokens=3,
            completion_tokens=2,
            model="fake",
            provider="test",
        )

    monkeypatch.setattr("remediation.pipeline.describe_pdf", fake_describe)
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=figure_link_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("needs_review", "human_review")
    steps = conn.execute(
        "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
        (job.id,),
    ).fetchall()
    assert [step[0] for step in steps] == [
        "audit",
        "describe",
        "fix",
        "reaudit",
        "describe",
        "fix",
        "reaudit",
    ]
    first = blobs.get(artifact_key(job.id, 1))
    second = blobs.get(artifact_key(job.id, 2))
    assert first is not None and first.startswith(b"%PDF")
    assert second is not None and second.startswith(b"%PDF")


def test_worker_retries_when_describe_fails(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")

    def boom(pdf_path, inventory, **kwargs):
        raise DescribeError("model request failed: HTTP 500")

    monkeypatch.setattr("remediation.pipeline.describe_pdf", boom)
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=figure_link_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    row = conn.execute(
        "SELECT status, failure_category, attempt FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("retry_wait", "describe_error", 1)
    assert blobs.get(artifact_key(job.id, 1)) is None
