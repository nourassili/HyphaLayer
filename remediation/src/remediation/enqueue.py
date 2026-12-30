"""Store a source PDF once and return the same job for the same submission."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import datetime
from uuid import UUID, uuid4

import psycopg
from psycopg.rows import dict_row

from remediation.blobs import BlobExistsError, BlobStore, document_key


class ClientNotFound(LookupError):
    """enqueue was called with a client id that is not in the database."""


class BlobConflict(Exception):
    """A stored object does not match the sha256 in its key."""

    def __init__(self, key: str) -> None:
        super().__init__(f"blob {key} does not match its content hash")
        self.key = key


@dataclass(frozen=True)
class Client:
    id: UUID
    name: str


@dataclass(frozen=True)
class Job:
    id: UUID
    client_id: UUID
    document_id: UUID
    pipeline_version: str
    status: str
    attempt: int
    lease_until: datetime | None
    leased_by: str | None = None


def create_client(conn: psycopg.Connection, *, name: str) -> Client:
    """Insert a client and commit. The name is stored trimmed."""
    cleaned = name.strip()
    if not cleaned:
        raise ValueError("client name is required")
    client = Client(id=uuid4(), name=cleaned)
    with conn.transaction():
        conn.execute(
            "INSERT INTO clients (id, name) VALUES (%s, %s)",
            (client.id, client.name),
        )
    return client


def get_or_create_client(conn: psycopg.Connection, *, name: str) -> Client:
    """Return the named client, creating it when this is the first enqueue."""
    cleaned = name.strip()
    if not cleaned:
        raise ValueError("client name is required")
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT id, name FROM clients WHERE name = %s ORDER BY created_at, id LIMIT 1",
            (cleaned,),
        )
        row = cur.fetchone()
    if row:
        return Client(id=row["id"], name=row["name"])
    return create_client(conn, name=cleaned)


def enqueue(
    conn: psycopg.Connection,
    blobs: BlobStore,
    *,
    client_id: UUID,
    pdf_bytes: bytes,
    pipeline_version: str,
) -> Job:
    """Store pdf_bytes once and insert a queued job, or return the job already there.

    The blob is written before the document and job transaction. A crash after the
    write leaves an object the next enqueue reuses. A rolled-back transaction never
    points a document row at a key that was not written.
    """
    version = pipeline_version.strip()
    if not version:
        raise ValueError("pipeline_version is required")

    sha = hashlib.sha256(pdf_bytes).hexdigest()
    key = document_key(sha)
    _require_client(conn, client_id)
    _ensure_source_blob(blobs, key, sha, pdf_bytes)

    with conn.transaction():
        document_id = _insert_document(
            conn,
            client_id=client_id,
            sha=sha,
            byte_size=len(pdf_bytes),
            blob_key=key,
        )
        return _insert_job(
            conn,
            client_id=client_id,
            document_id=document_id,
            pipeline_version=version,
        )


def _require_client(conn: psycopg.Connection, client_id: UUID) -> None:
    with conn.transaction():
        row = conn.execute("SELECT 1 FROM clients WHERE id = %s", (client_id,)).fetchone()
    if row is None:
        raise ClientNotFound(str(client_id))


def _ensure_source_blob(blobs: BlobStore, key: str, sha: str, pdf_bytes: bytes) -> None:
    if blobs.exists(key):
        _require_hash(blobs, key, sha)
        return
    try:
        blobs.put_new(key, pdf_bytes)
    except BlobExistsError:
        _require_hash(blobs, key, sha)


def _require_hash(blobs: BlobStore, key: str, sha: str) -> None:
    stored = blobs.get(key)
    if stored is None or hashlib.sha256(stored).hexdigest() != sha:
        raise BlobConflict(key)


def _insert_document(
    conn: psycopg.Connection,
    *,
    client_id: UUID,
    sha: str,
    byte_size: int,
    blob_key: str,
) -> UUID:
    new_id = uuid4()
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            INSERT INTO documents (id, client_id, source_sha256, byte_size, blob_key)
            VALUES (%s, %s, %s, %s, %s)
            ON CONFLICT (client_id, source_sha256) DO NOTHING
            RETURNING id
            """,
            (new_id, client_id, sha, byte_size, blob_key),
        )
        row = cur.fetchone()
        if row:
            return row["id"]
        cur.execute(
            """
            SELECT id FROM documents
            WHERE client_id = %s AND source_sha256 = %s
            """,
            (client_id, sha),
        )
        existing = cur.fetchone()
    if existing is None:
        raise RuntimeError("document row missing after insert")
    return existing["id"]


def _insert_job(
    conn: psycopg.Connection,
    *,
    client_id: UUID,
    document_id: UUID,
    pipeline_version: str,
) -> Job:
    new_id = uuid4()
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            INSERT INTO jobs (id, client_id, document_id, pipeline_version)
            VALUES (%s, %s, %s, %s)
            ON CONFLICT (client_id, document_id, pipeline_version) DO NOTHING
            RETURNING
                id, client_id, document_id, pipeline_version, status, attempt,
                lease_until, leased_by
            """,
            (new_id, client_id, document_id, pipeline_version),
        )
        row = cur.fetchone()
        if row is None:
            cur.execute(
                """
                SELECT
                    id, client_id, document_id, pipeline_version, status, attempt,
                    lease_until, leased_by
                FROM jobs
                WHERE client_id = %s AND document_id = %s AND pipeline_version = %s
                """,
                (client_id, document_id, pipeline_version),
            )
            row = cur.fetchone()
    if row is None:
        raise RuntimeError("job row missing after insert")
    return job_from_row(row)


def job_from_row(row: dict) -> Job:
    return Job(
        id=row["id"],
        client_id=row["client_id"],
        document_id=row["document_id"],
        pipeline_version=row["pipeline_version"],
        status=row["status"],
        attempt=row["attempt"],
        lease_until=row["lease_until"],
        leased_by=row["leased_by"],
    )
