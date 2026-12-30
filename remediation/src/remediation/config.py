"""Environment for the remediation queue, blob store, and worker."""

from __future__ import annotations

import os
from pathlib import Path

DEFAULT_CLIENT_NAME = "myceliacheck"
DEFAULT_PIPELINE_VERSION = "pdf-remediate-v1"


def database_url() -> str:
    url = os.environ.get("DATABASE_URL", "").strip()
    if not url:
        raise RuntimeError("DATABASE_URL is required")
    return url


def blob_root() -> Path:
    raw = os.environ.get("BLOB_ROOT", "").strip()
    if raw:
        return Path(raw)
    return Path(__file__).resolve().parents[2] / "blobs"
