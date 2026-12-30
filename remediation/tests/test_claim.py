"""Claim locks one due job per worker, and an expired lease can be taken again."""

from __future__ import annotations

import hashlib
from concurrent.futures import ThreadPoolExecutor

import psycopg
import pytest

from remediation.blobs import BlobStore, document_key
from remediation.claim import LeaseLost, claim, complete, heartbeat, release
from remediation.enqueue import Job, create_client, enqueue


def _queued(conn: psycopg.Connection, blobs: BlobStore, pdf: bytes, version: str = "v1") -> Job:
    client = create_client(conn, name="Ada County")
    return enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version=version)


def test_two_connections_claim_one_job(conn: psycopg.Connection, database_url: str, blobs: BlobStore) -> None:
    _queued(conn, blobs, b"%PDF-1.4 only")

    def take(worker: str) -> list[Job]:
        with psycopg.connect(database_url) as other:
            return claim(other, worker_id=worker, limit=1)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [future.result() for future in (pool.submit(take, "a"), pool.submit(take, "b"))]

    winners = [job for batch in results for job in batch]
    assert len(winners) == 1
    assert winners[0].status == "leased"
    assert winners[0].leased_by in {"a", "b"}
    assert winners[0].attempt == 0


def test_two_jobs_go_to_different_workers(conn: psycopg.Connection, database_url: str, blobs: BlobStore) -> None:
    client = create_client(conn, name="Ada County")
    enqueue(conn, blobs, client_id=client.id, pdf_bytes=b"%PDF-1.4 one", pipeline_version="v1")
    enqueue(conn, blobs, client_id=client.id, pdf_bytes=b"%PDF-1.4 two", pipeline_version="v1")

    def take(worker: str) -> list[Job]:
        with psycopg.connect(database_url) as other:
            return claim(other, worker_id=worker, limit=1)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [future.result() for future in (pool.submit(take, "a"), pool.submit(take, "b"))]

    ids = [job.id for batch in results for job in batch]
    assert len(ids) == 2
    assert len(set(ids)) == 2


def test_future_next_run_at_is_not_claimed(conn: psycopg.Connection, blobs: BlobStore) -> None:
    job = _queued(conn, blobs, b"%PDF-1.4 later")
    with conn.transaction():
        conn.execute(
            "UPDATE jobs SET next_run_at = now() + interval '1 hour' WHERE id = %s",
            (job.id,),
        )
    assert claim(conn, worker_id="a", limit=1) == []


def test_expired_lease_is_claimed_again_and_the_old_worker_loses_it(
    conn: psycopg.Connection, blobs: BlobStore
) -> None:
    job = _queued(conn, blobs, b"%PDF-1.4 crash")
    first = claim(conn, worker_id="a", limit=1)
    assert first[0].id == job.id
    assert first[0].attempt == 0

    with conn.transaction():
        conn.execute(
            "UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = %s",
            (job.id,),
        )

    second = claim(conn, worker_id="b", limit=1)
    assert [item.id for item in second] == [job.id]
    assert second[0].leased_by == "b"
    assert second[0].attempt == 0
    assert heartbeat(conn, job_id=job.id, worker_id="a") is False


def test_release_makes_the_job_claimable_again(conn: psycopg.Connection, blobs: BlobStore) -> None:
    job = _queued(conn, blobs, b"%PDF-1.4 release")
    claim(conn, worker_id="a", limit=1)
    release(conn, job_id=job.id, worker_id="a")

    row = conn.execute(
        "SELECT status, lease_until, leased_by FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("queued", None, None)

    again = claim(conn, worker_id="b", limit=1)
    assert [item.id for item in again] == [job.id]

    with pytest.raises(LeaseLost):
        release(conn, job_id=job.id, worker_id="a")


def test_complete_leaves_succeeded_and_a_later_claim_skips_it(
    conn: psycopg.Connection, blobs: BlobStore
) -> None:
    job = _queued(conn, blobs, b"%PDF-1.4 done")
    claim(conn, worker_id="a", limit=1)
    complete(conn, job_id=job.id, worker_id="a")

    row = conn.execute(
        "SELECT status, lease_until, leased_by, attempt FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("succeeded", None, None, 0)
    assert claim(conn, worker_id="b", limit=1) == []
    with pytest.raises(LeaseLost):
        complete(conn, job_id=job.id, worker_id="a")


def test_claim_heartbeat_complete_and_release_leave_the_source_blob(
    conn: psycopg.Connection, blobs: BlobStore
) -> None:
    pdf = b"%PDF-1.4 source"
    job = _queued(conn, blobs, pdf)
    key = document_key(hashlib.sha256(pdf).hexdigest())
    assert blobs.get(key) == pdf

    claim(conn, worker_id="a", limit=1)
    assert heartbeat(conn, job_id=job.id, worker_id="a") is True
    assert blobs.get(key) == pdf

    release(conn, job_id=job.id, worker_id="a")
    assert blobs.get(key) == pdf

    claim(conn, worker_id="b", limit=1)
    complete(conn, job_id=job.id, worker_id="b")
    assert blobs.get(key) == pdf
