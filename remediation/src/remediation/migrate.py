"""Apply SQL migrations once and record them in schema_migrations."""

from __future__ import annotations

from pathlib import Path

import psycopg

def default_migrations_dir() -> Path:
    """Directory of *.sql files shipped next to this package."""
    return Path(__file__).resolve().parents[2] / "migrations"


def sql_statements(script: str) -> list[str]:
    """Split a migration script into statements. Lines may carry -- comments."""
    kept: list[str] = []
    for line in script.splitlines():
        comment = line.find("--")
        if comment >= 0:
            line = line[:comment]
        kept.append(line)
    return [part.strip() for part in "\n".join(kept).split(";") if part.strip()]


def migrate(conn: psycopg.Connection, migrations_dir: Path | None = None) -> list[str]:
    """Apply any unrecorded migrations. Returns the versions applied on this call.

    A second call is a no-op aside from ensuring schema_migrations exists.
    Each migration file and its version row commit together, so a failed file
    is not recorded and can be retried.
    """
    directory = migrations_dir or default_migrations_dir()
    if not directory.is_dir():
        raise FileNotFoundError(f"migrations directory not found: {directory}")

    with conn.transaction():
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version text PRIMARY KEY,
                applied_at timestamptz NOT NULL DEFAULT now()
            )
            """
        )

    applied: list[str] = []
    for path in sorted(directory.glob("*.sql")):
        version = path.name
        with conn.transaction():
            found = conn.execute(
                "SELECT 1 FROM schema_migrations WHERE version = %s",
                (version,),
            ).fetchone()
            if found:
                continue
            for statement in sql_statements(path.read_text(encoding="utf-8")):
                conn.execute(statement)
            conn.execute(
                "INSERT INTO schema_migrations (version) VALUES (%s)",
                (version,),
            )
            applied.append(version)
    return applied
