"""Claim a due job with FOR UPDATE SKIP LOCKED and hold it under a lease."""

from __future__ import annotations

from datetime import timedelta
from typing import Any
from uuid import UUID

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Json

from remediation.enqueue import Job, job_from_row

DEFAULT_LEASE = timedelta(minutes=5)
MAX_ATTEMPTS = 3
RETRY_DELAY = timedelta(minutes=1)

_CLAIM = """
WITH due_clients AS (
    SELECT DISTINCT client_id
    FROM jobs
    WHERE next_run_at <= now()
      AND (
        status IN ('queued', 'retry_wait')
        OR (status = 'leased' AND lease_until <= now())
      )
),
picked_client AS (
    SELECT c.id
    FROM clients c
    INNER JOIN due_clients d ON d.client_id = c.id
    ORDER BY c.last_claimed_at NULLS FIRST, c.created_at, c.id
    FOR UPDATE OF c SKIP LOCKED
    LIMIT 1
),
picked AS (
    SELECT jobs.id
    FROM jobs
    INNER JOIN picked_client ON jobs.client_id = picked_client.id
    WHERE jobs.next_run_at <= now()
      AND (
        jobs.status IN ('queued', 'retry_wait')
        OR (jobs.status = 'leased' AND jobs.lease_until <= now())
      )
    ORDER BY jobs.next_run_at, jobs.id
    FOR UPDATE OF jobs SKIP LOCKED
    LIMIT %s
),
leased AS (
    UPDATE jobs
    SET status = 'leased',
        leased_by = %s,
        lease_until = now() + %s,
        updated_at = now()
    FROM picked
    WHERE jobs.id = picked.id
    RETURNING
        jobs.id, jobs.client_id, jobs.document_id, jobs.pipeline_version,
        jobs.status, jobs.attempt, jobs.lease_until, jobs.leased_by
),
stamped AS (
    UPDATE clients
    SET last_claimed_at = now()
    WHERE id IN (SELECT client_id FROM leased)
    RETURNING id
)
SELECT
    leased.id, leased.client_id, leased.document_id, leased.pipeline_version,
    leased.status, leased.attempt, leased.lease_until, leased.leased_by
FROM leased
"""

_HEARTBEAT = """
UPDATE jobs
SET lease_until = now() + %s,
    updated_at = now()
WHERE id = %s AND status = 'leased' AND leased_by = %s
RETURNING id
"""

_COMPLETE = """
UPDATE jobs
SET status = 'succeeded',
    lease_until = NULL,
    leased_by = NULL,
    updated_at = now()
WHERE id = %s AND status = 'leased' AND leased_by = %s
RETURNING id
"""

_RELEASE = """
UPDATE jobs
SET status = 'queued',
    lease_until = NULL,
    leased_by = NULL,
    next_run_at = now(),
    updated_at = now()
WHERE id = %s AND status = 'leased' AND leased_by = %s
RETURNING id
"""

_NEEDS_REVIEW = """
UPDATE jobs
SET status = 'needs_review',
    lease_until = NULL,
    leased_by = NULL,
    failure_category = %s,
    failure_message = %s,
    updated_at = now()
WHERE id = %s AND status = 'leased' AND leased_by = %s
RETURNING id
"""

_RETRY = """
UPDATE jobs
SET status = 'retry_wait',
    lease_until = NULL,
    leased_by = NULL,
    attempt = attempt + 1,
    next_run_at = now() + %s,
    failure_category = %s,
    failure_message = %s,
    updated_at = now()
WHERE id = %s AND status = 'leased' AND leased_by = %s
RETURNING id, attempt
"""

_DEAD = """
UPDATE jobs
SET status = 'dead',
    lease_until = NULL,
    leased_by = NULL,
    attempt = attempt + 1,
    failure_category = %s,
    failure_message = %s,
    updated_at = now()
WHERE id = %s AND status = 'leased' AND leased_by = %s
RETURNING id
"""


class LeaseLost(Exception):
    """The worker no longer holds this job, or the job does not exist."""

    def __init__(self, job_id: UUID) -> None:
        super().__init__(f"lease lost for job {job_id}")
        self.job_id = job_id


def claim(
    conn: psycopg.Connection,
    *,
    worker_id: str,
    limit: int = 1,
    lease: timedelta = DEFAULT_LEASE,
) -> list[Job]:
    """Lock the least recently served due client, then that client's due jobs.

    Postgres runs FOR UPDATE SKIP LOCKED on the client row and the job rows.
    A second claim skips a client another worker already locked and takes the
    next due client.
    """
    worker = _worker(worker_id)
    if limit < 1:
        raise ValueError("limit must be at least 1")
    if lease <= timedelta(0):
        raise ValueError("lease must be positive")

    with conn.transaction():
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(_CLAIM, (limit, worker, lease))
            rows = cur.fetchall()
    return [job_from_row(row) for row in rows]


def heartbeat(
    conn: psycopg.Connection,
    *,
    job_id: UUID,
    worker_id: str,
    lease: timedelta = DEFAULT_LEASE,
) -> bool:
    """Extend the lease if this worker still holds the job.

    A late heartbeat still succeeds when the lease has expired and nobody else
    has claimed the row. Returns false when another worker holds it, or the
    job is no longer leased.
    """
    worker = _worker(worker_id)
    if lease <= timedelta(0):
        raise ValueError("lease must be positive")
    with conn.transaction():
        row = conn.execute(_HEARTBEAT, (lease, job_id, worker)).fetchone()
    return row is not None


def complete(conn: psycopg.Connection, *, job_id: UUID, worker_id: str) -> None:
    """Mark the job succeeded and clear the lease. The source blob is left as it is."""
    _finish(conn, _COMPLETE, job_id=job_id, worker_id=worker_id)


def release(conn: psycopg.Connection, *, job_id: UUID, worker_id: str) -> None:
    """Put the job back on the queue so another worker can claim it immediately."""
    _finish(conn, _RELEASE, job_id=job_id, worker_id=worker_id)


def needs_review(
    conn: psycopg.Connection,
    *,
    job_id: UUID,
    worker_id: str,
    category: str,
    message: str,
) -> None:
    """Stop the job for a person. The lease is cleared."""
    worker = _worker(worker_id)
    with conn.transaction():
        row = conn.execute(
            _NEEDS_REVIEW,
            (category, message, job_id, worker),
        ).fetchone()
    if row is None:
        raise LeaseLost(job_id)


def fail_or_retry(
    conn: psycopg.Connection,
    *,
    job_id: UUID,
    worker_id: str,
    category: str,
    message: str,
    max_attempts: int = MAX_ATTEMPTS,
    retry_delay: timedelta = RETRY_DELAY,
) -> str:
    """Retry a failed job, or mark it dead after too many attempts. Returns the new status."""
    worker = _worker(worker_id)
    if max_attempts < 1:
        raise ValueError("max_attempts must be at least 1")
    with conn.transaction():
        current = conn.execute(
            "SELECT attempt FROM jobs WHERE id = %s AND status = 'leased' AND leased_by = %s",
            (job_id, worker),
        ).fetchone()
        if current is None:
            raise LeaseLost(job_id)
        next_attempt = int(current[0]) + 1
        if next_attempt >= max_attempts:
            row = conn.execute(_DEAD, (category, message, job_id, worker)).fetchone()
            status = "dead"
        else:
            row = conn.execute(
                _RETRY,
                (retry_delay, category, message, job_id, worker),
            ).fetchone()
            status = "retry_wait"
    if row is None:
        raise LeaseLost(job_id)
    return status


def record_step(
    conn: psycopg.Connection,
    *,
    job_id: UUID,
    seq: int,
    step_name: str,
    tool_version: str,
    input_sha256: str,
    output_sha256: str | None = None,
    output_blob_key: str | None = None,
    audit_json: dict[str, Any] | None = None,
    audit_diff: dict[str, Any] | None = None,
    prompt_tokens: int | None = None,
    completion_tokens: int | None = None,
    cost_micros: int | None = None,
) -> None:
    """Write one job_steps row. A retry with the same input is left as it is."""
    if seq < 0:
        raise ValueError("seq must be zero or greater")
    with conn.transaction():
        conn.execute(
            """
            INSERT INTO job_steps (
                job_id, seq, step_name, tool_version, input_sha256,
                output_sha256, output_blob_key, audit_json, audit_diff,
                prompt_tokens, completion_tokens, cost_micros
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            ON CONFLICT (job_id, step_name, input_sha256, tool_version) DO NOTHING
            """,
            (
                job_id,
                seq,
                step_name,
                tool_version,
                input_sha256,
                output_sha256,
                output_blob_key,
                Json(audit_json) if audit_json is not None else None,
                Json(audit_diff) if audit_diff is not None else None,
                prompt_tokens,
                completion_tokens,
                cost_micros,
            ),
        )
        conn.execute(
            """
            UPDATE jobs
            SET last_step = GREATEST(last_step, %s),
                updated_at = now()
            WHERE id = %s
            """,
            (seq, job_id),
        )


def _finish(conn: psycopg.Connection, statement: str, *, job_id: UUID, worker_id: str) -> None:
    worker = _worker(worker_id)
    with conn.transaction():
        row = conn.execute(statement, (job_id, worker)).fetchone()
    if row is None:
        raise LeaseLost(job_id)


def _worker(worker_id: str) -> str:
    worker = worker_id.strip()
    if not worker:
        raise ValueError("worker_id is required")
    return worker
