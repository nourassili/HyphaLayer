"""Enqueue stores each source PDF once and returns the existing job."""

from __future__ import annotations

import hashlib

import psycopg
import pytest

from remediation.blobs import BlobStore, document_key
from remediation.enqueue import BlobConflict, create_client, enqueue


def _count(conn: psycopg.Connection, table: str) -> int:
    if table not in {"documents", "jobs"}:
        raise AssertionError(table)
    row = conn.execute(f"SELECT count(*) FROM {table}").fetchone()
    assert row is not None
    return int(row[0])


def _source_files(blobs: BlobStore) -> list:
    directory = blobs.root / "documents"
    if not directory.exists():
        return []
    return sorted(directory.glob("*.pdf"))


def test_enqueue_twice_returns_the_same_job(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="Ada County")
    pdf = b"%PDF-1.4 same-file"
    first = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="v1")
    key = document_key(hashlib.sha256(pdf).hexdigest())
    written_at = blobs.path_for(key).stat().st_mtime_ns

    second = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="v1")

    assert first.id == second.id
    assert first.document_id == second.document_id
    assert second.status == "queued"
    assert second.attempt == 0
    assert second.lease_until is None
    assert _count(conn, "documents") == 1
    assert _count(conn, "jobs") == 1
    assert len(_source_files(blobs)) == 1
    assert blobs.get(key) == pdf
    assert blobs.path_for(key).stat().st_mtime_ns == written_at

    lease = conn.execute(
        "SELECT leased_by FROM jobs WHERE id = %s",
        (first.id,),
    ).fetchone()
    assert lease is not None
    assert lease[0] is None


def test_new_pipeline_version_adds_a_job_and_reuses_the_blob(
    conn: psycopg.Connection, blobs: BlobStore
) -> None:
    client = create_client(conn, name="Ada County")
    pdf = b"%PDF-1.4 versioned"
    first = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="v1")
    second = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="v2")

    assert first.id != second.id
    assert first.document_id == second.document_id
    assert _count(conn, "jobs") == 2
    assert _count(conn, "documents") == 1
    assert len(_source_files(blobs)) == 1


def test_different_bytes_create_a_second_document(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="Ada County")
    first = enqueue(conn, blobs, client_id=client.id, pdf_bytes=b"%PDF-1.4 one", pipeline_version="v1")
    second = enqueue(conn, blobs, client_id=client.id, pdf_bytes=b"%PDF-1.4 two", pipeline_version="v1")

    assert first.document_id != second.document_id
    assert _count(conn, "documents") == 2
    assert len(_source_files(blobs)) == 2


def test_second_client_reuses_the_blob(conn: psycopg.Connection, blobs: BlobStore) -> None:
    first_client = create_client(conn, name="Ada County")
    second_client = create_client(conn, name="Boise")
    pdf = b"%PDF-1.4 shared"
    first = enqueue(conn, blobs, client_id=first_client.id, pdf_bytes=pdf, pipeline_version="v1")
    second = enqueue(conn, blobs, client_id=second_client.id, pdf_bytes=pdf, pipeline_version="v1")

    assert first.id != second.id
    assert first.document_id != second.document_id
    assert _count(conn, "documents") == 2
    assert _count(conn, "jobs") == 2
    assert len(_source_files(blobs)) == 1


def test_enqueue_refuses_a_blob_whose_bytes_do_not_match_the_hash(
    conn: psycopg.Connection, blobs: BlobStore
) -> None:
    client = create_client(conn, name="Ada County")
    pdf = b"%PDF-1.4 honest"
    key = document_key(hashlib.sha256(pdf).hexdigest())
    path = blobs.path_for(key)
    path.parent.mkdir(parents=True)
    path.write_bytes(b"corrupt")

    with pytest.raises(BlobConflict):
        enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="v1")

    assert path.read_bytes() == b"corrupt"
    assert _count(conn, "documents") == 0
    assert _count(conn, "jobs") == 0
