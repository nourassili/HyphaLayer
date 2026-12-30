"""Enqueue one PDF for the MyceliaCheck remediation pipeline. Prints JSON."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import psycopg

from remediation.blobs import BlobStore
from remediation.config import (
    DEFAULT_CLIENT_NAME,
    DEFAULT_PIPELINE_VERSION,
    blob_root,
    database_url,
    load_env_file,
)
from remediation.enqueue import enqueue, get_or_create_client
from remediation.migrate import migrate


def enqueue_pdf(pdf_bytes: bytes, *, client_name: str = DEFAULT_CLIENT_NAME) -> dict[str, str]:
    blobs = BlobStore(blob_root())
    blobs.root.mkdir(parents=True, exist_ok=True)
    with psycopg.connect(database_url()) as conn:
        migrate(conn)
        client = get_or_create_client(conn, name=client_name)
        job = enqueue(
            conn,
            blobs,
            client_id=client.id,
            pdf_bytes=pdf_bytes,
            pipeline_version=DEFAULT_PIPELINE_VERSION,
        )
    return {"jobId": str(job.id), "status": job.status}


def main() -> None:
    load_env_file()
    parser = argparse.ArgumentParser(description="Enqueue a PDF for remediation.")
    parser.add_argument("--pdf", required=True, help="Path to the source PDF.")
    parser.add_argument("--client", default=DEFAULT_CLIENT_NAME)
    args = parser.parse_args()
    path = Path(args.pdf)
    if not path.is_file():
        print(json.dumps({"error": f"PDF not found: {path}"}))
        sys.exit(1)
    try:
        result = enqueue_pdf(path.read_bytes(), client_name=args.client)
    except Exception as exc:
        print(json.dumps({"error": str(exc).split("\n")[0]}))
        sys.exit(1)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
