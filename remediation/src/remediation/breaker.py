"""Pause claiming after consecutive model-provider failures."""

from __future__ import annotations

from datetime import timedelta

import psycopg

FAILURE_THRESHOLD = 3
OPEN_FOR = timedelta(minutes=1)


def is_provider_error(message: str) -> bool:
    """True for HTTP, network, or timeout failures from the vision client."""
    return message.startswith("model request failed")


def is_open(conn: psycopg.Connection) -> bool:
    row = conn.execute(
        "SELECT open_until IS NOT NULL AND open_until > now() FROM provider_breaker WHERE id = 1"
    ).fetchone()
    return bool(row and row[0])


def record_failure(conn: psycopg.Connection) -> None:
    with conn.transaction():
        conn.execute(
            """
            UPDATE provider_breaker
            SET consecutive_failures = consecutive_failures + 1,
                open_until = CASE
                    WHEN consecutive_failures + 1 >= %s THEN now() + %s
                    ELSE open_until
                END
            WHERE id = 1
            """,
            (FAILURE_THRESHOLD, OPEN_FOR),
        )


def record_success(conn: psycopg.Connection) -> None:
    with conn.transaction():
        conn.execute(
            """
            UPDATE provider_breaker
            SET consecutive_failures = 0,
                open_until = NULL
            WHERE id = 1
            """
        )
