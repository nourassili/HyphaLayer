"""Migration applies once and leaves the tables the enqueue path relies on."""

from __future__ import annotations

import psycopg
import pytest

from remediation.enqueue import create_client, enqueue
from remediation.migrate import migrate

EXPECTED_COLUMNS = {
    "clients": {"id", "name", "created_at", "last_claimed_at"},
    "documents": {"id", "client_id", "source_sha256", "byte_size", "blob_key", "created_at"},
    "jobs": {
        "id",
        "client_id",
        "document_id",
        "pipeline_version",
        "status",
        "attempt",
        "lease_until",
        "leased_by",
        "last_step",
        "next_run_at",
        "failure_category",
        "failure_message",
        "created_at",
        "updated_at",
    },
    "provider_breaker": {"id", "consecutive_failures", "open_until"},
    "job_steps": {
        "job_id",
        "seq",
        "step_name",
        "tool_version",
        "input_sha256",
        "output_sha256",
        "output_blob_key",
        "audit_json",
        "audit_diff",
        "prompt_tokens",
        "completion_tokens",
        "cost_micros",
        "created_at",
    },
}


def test_migrate_twice(database_url: str) -> None:
    with psycopg.connect(database_url) as conn:
        first = migrate(conn)
        second = migrate(conn)
        assert first == [
            "001_schema.sql",
            "002_claim_index.sql",
            "003_retry_claim_index.sql",
            "004_client_lanes.sql",
            "005_provider_breaker.sql",
        ]
        assert second == []
        recorded = conn.execute("SELECT count(*) FROM schema_migrations").fetchone()
        assert recorded is not None
        assert recorded[0] == 5
        index = conn.execute(
            """
            SELECT indexdef FROM pg_indexes
            WHERE schemaname = 'public' AND indexname = 'jobs_claimable_idx'
            """
        ).fetchone()
        assert index is not None
        assert "next_run_at" in index[0] and "queued" in index[0] and "leased" in index[0] and "retry_wait" in index[0]
        lane_index = conn.execute(
            """
            SELECT indexdef FROM pg_indexes
            WHERE schemaname = 'public' AND indexname = 'jobs_client_claimable_idx'
            """
        ).fetchone()
        assert lane_index is not None
        assert "client_id" in lane_index[0] and "next_run_at" in lane_index[0]
        for table, expected in EXPECTED_COLUMNS.items():
            rows = conn.execute(
                """
                SELECT column_name FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = %s
                """,
                (table,),
            ).fetchall()
            assert {row[0] for row in rows} == expected


def test_job_status_check(conn: psycopg.Connection, blobs) -> None:
    client = create_client(conn, name="Ada County")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=b"%PDF-1.4 status",
        pipeline_version="v1",
    )
    with pytest.raises(psycopg.errors.CheckViolation):
        with conn.transaction():
            conn.execute("UPDATE jobs SET status = 'bogus' WHERE id = %s", (job.id,))
    row = conn.execute("SELECT status FROM jobs WHERE id = %s", (job.id,)).fetchone()
    assert row is not None
    assert row[0] == "queued"
