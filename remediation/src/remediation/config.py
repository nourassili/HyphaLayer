"""Environment for the remediation queue, blob store, and worker."""

from __future__ import annotations

import os
from pathlib import Path

DEFAULT_CLIENT_NAME = "myceliacheck"
DEFAULT_PIPELINE_VERSION = "pdf-remediate-v2"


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


def load_env_file(path: Path | None = None) -> None:
    """Read KEY=value lines. Existing environment variables are left as they are."""
    env_path = path or Path.cwd() / ".env"
    try:
        text = env_path.read_text(encoding="utf-8")
    except OSError:
        return
    for line in text.split("\n"):
        trimmed = line.strip()
        if not trimmed or trimmed.startswith("#"):
            continue
        eq = trimmed.find("=")
        if eq < 1:
            continue
        name = trimmed[:eq].strip()
        value = trimmed[eq + 1 :].strip()
        if (value.startswith('"') and value.endswith('"')) or (
            value.startswith("'") and value.endswith("'")
        ):
            value = value[1:-1]
        if os.environ.get(name) is None:
            os.environ[name] = value
