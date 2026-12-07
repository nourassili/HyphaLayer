"""Claim a due job with FOR UPDATE SKIP LOCKED and hold it under a lease."""

from __future__ import annotations

from datetime import timedelta
from uuid import UUID

import psycopg
from psycopg.rows import dict_row

from remediation.enqueue import Job, job_from_row

DEFAULT_LEASE = timedelta(minutes=5)

_CLAIM = """
WITH picked AS (
    SELECT id FROM jobs
    WHERE next_run_at <= now()
      AND (
        status = 'queued'
        OR (status = 'leased' AND lease_until <= now())
      )
    ORDER BY next_run_at, id
    FOR UPDATE SKIP LOCKED
    LIMIT %s
)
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
    """Lock due jobs, mark them leased, and commit.

    Postgres runs FOR UPDATE SKIP LOCKED inside the statement below. A second
    claim running at the same time skips those rows instead of taking them.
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
