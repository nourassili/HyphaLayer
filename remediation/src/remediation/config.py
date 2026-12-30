"""Environment for the remediation queue, blob store, and worker."""

from __future__ import annotations

import os
from pathlib import Path

DEFAULT_CLIENT_NAME = "myceliacheck"
DEFAULT_PIPELINE_VERSION = "pdf-remediate-v2"
DEFAULT_MAX_FIX_PASSES = 3
DEFAULT_MAX_AGENT_STEPS = 12
DEFAULT_MAX_JOB_TOKENS = 100_000
DEFAULT_MAX_JOB_COST_MICROS = 500_000
DEFAULT_COST_MICROS_PER_1K_TOKENS = 1000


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


def max_fix_passes() -> int:
    return _positive_int("MAX_FIX_PASSES", DEFAULT_MAX_FIX_PASSES)


def max_agent_steps() -> int:
    return _positive_int("MAX_AGENT_STEPS", DEFAULT_MAX_AGENT_STEPS)


def max_job_tokens() -> int:
    return _positive_int("MAX_JOB_TOKENS", DEFAULT_MAX_JOB_TOKENS)


def max_job_cost_micros() -> int:
    return _positive_int("MAX_JOB_COST_MICROS", DEFAULT_MAX_JOB_COST_MICROS)


def cost_micros_per_1k_tokens() -> int:
    return _positive_int("COST_MICROS_PER_1K_TOKENS", DEFAULT_COST_MICROS_PER_1K_TOKENS)


def cost_micros_for_tokens(tokens: int) -> int:
    if tokens <= 0:
        return 0
    return (tokens * cost_micros_per_1k_tokens()) // 1000


def _positive_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    value = int(raw)
    if value < 1:
        raise ValueError(f"{name} must be at least 1")
    return value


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
