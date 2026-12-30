"""The provider breaker opens after consecutive model failures and pauses claiming."""

from __future__ import annotations

import psycopg

from remediation.blobs import BlobStore
from remediation.breaker import is_open, record_failure, record_success
from remediation.claim import claim
from remediation.describe import DescribeError, DescribeResult
from remediation.enqueue import create_client, enqueue
from remediation.worker import process_available
from tests.agent_helpers import install_loop_decide
from tests.pdf_fixtures import figure_link_pdf_bytes, text_pdf_bytes


def test_three_provider_failures_open_the_breaker(conn: psycopg.Connection) -> None:
    assert is_open(conn) is False
    record_failure(conn)
    record_failure(conn)
    assert is_open(conn) is False
    record_failure(conn)
    assert is_open(conn) is True
    row = conn.execute(
        "SELECT consecutive_failures FROM provider_breaker WHERE id = 1"
    ).fetchone()
    assert row == (3,)


def test_success_resets_consecutive_failures(conn: psycopg.Connection) -> None:
    record_failure(conn)
    record_failure(conn)
    record_success(conn)
    row = conn.execute(
        "SELECT consecutive_failures, open_until FROM provider_breaker WHERE id = 1"
    ).fetchone()
    assert row == (0, None)
    assert is_open(conn) is False


def test_open_breaker_claims_nothing(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="myceliacheck")
    enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=text_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    record_failure(conn)
    record_failure(conn)
    record_failure(conn)
    assert process_available(conn, blobs, worker_id="worker-a") == 0
    assert claim(conn, worker_id="worker-b", limit=1)


def test_claim_resumes_after_open_until(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=text_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    record_failure(conn)
    record_failure(conn)
    record_failure(conn)
    with conn.transaction():
        conn.execute(
            "UPDATE provider_breaker SET open_until = now() - interval '1 second' WHERE id = 1"
        )
    assert is_open(conn) is False
    assert process_available(conn, blobs, worker_id="worker-a") == 1
    row = conn.execute("SELECT status FROM jobs WHERE id = %s", (job.id,)).fetchone()
    assert row is not None
    assert row[0] == "needs_review"


def test_successful_describe_resets_the_breaker(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_loop_decide(monkeypatch)
    record_failure(conn)
    record_failure(conn)

    def fake_describe(pdf_path, inventory, **kwargs):
        return DescribeResult(
            alt_texts={"0": "A red square on the agenda."},
            link_descriptions={"1_0": "City council agenda PDF"},
            prompt_tokens=4,
            completion_tokens=3,
        )

    monkeypatch.setattr("remediation.pipeline.describe_pdf", fake_describe)
    client = create_client(conn, name="myceliacheck")
    enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=figure_link_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    row = conn.execute(
        "SELECT consecutive_failures, open_until FROM provider_breaker WHERE id = 1"
    ).fetchone()
    assert row == (0, None)


def test_one_describe_error_still_retries_the_job(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_loop_decide(monkeypatch)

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
    failures = conn.execute(
        "SELECT consecutive_failures FROM provider_breaker WHERE id = 1"
    ).fetchone()
    assert failures == (1,)
    assert is_open(conn) is False


def test_no_model_text_pdf_runs_while_breaker_is_closed(
    conn: psycopg.Connection, blobs: BlobStore
) -> None:
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=text_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    assert is_open(conn) is False
    assert process_available(conn, blobs, worker_id="worker-a") == 1
    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("needs_review", "human_review")
