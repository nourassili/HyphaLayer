"""The model chooses tools. The harness still refuses illegal writes and decides success."""

from __future__ import annotations

import psycopg

from remediation.agent import allowed_tools, refuse_reason
from remediation.blobs import BlobStore, artifact_key
from remediation.describe import DescribeResult
from remediation.enqueue import create_client, enqueue
from remediation.worker import process_available
from tests.agent_helpers import install_loop_decide, install_scripted_decide
from tests.pdf_fixtures import blank_pdf_bytes, figure_link_pdf_bytes, text_pdf_bytes


def test_allowed_tools_follow_the_file_state() -> None:
    assert allowed_tools(has_structure=False, structure_output=False, needs_reaudit=False) == [
        "describe",
        "generate_structure",
        "stop",
    ]
    assert allowed_tools(has_structure=True, structure_output=True, needs_reaudit=False) == [
        "describe",
        "pikepdf_followup",
        "stop",
    ]
    assert allowed_tools(has_structure=True, structure_output=False, needs_reaudit=True) == ["reaudit"]
    assert allowed_tools(
        has_structure=False, structure_output=False, needs_reaudit=False, needs_ocr=True
    ) == ["ocr", "stop"]
    assert (
        refuse_reason(
            "fix_metadata",
            has_structure=True,
            structure_output=True,
            needs_reaudit=False,
        )
        == "fix_metadata never runs on structure-generator output"
    )


def test_fake_model_describes_tags_reaudits_and_stops(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_scripted_decide(monkeypatch, ["describe", "generate_structure", "reaudit", "stop"])

    def fake_describe(pdf_path, inventory, **kwargs):
        return DescribeResult(
            alt_texts={"0": "A red square beside the agenda title."},
            link_descriptions={"1_0": "City council meeting agenda"},
            prompt_tokens=4,
            completion_tokens=3,
            model="fake",
            provider="test",
        )

    monkeypatch.setattr("remediation.pipeline.describe_pdf", fake_describe)
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=figure_link_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row[0] == "needs_review"
    steps = [
        item[0]
        for item in conn.execute(
            "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
            (job.id,),
        ).fetchall()
    ]
    assert "describe" in steps
    assert "fix" in steps
    assert "reaudit" in steps
    assert "decide" in steps
    assert blobs.get(artifact_key(job.id, 1)) is not None
    path_used = conn.execute(
        "SELECT audit_json->>'path_used' FROM job_steps WHERE job_id = %s AND step_name = 'fix'",
        (job.id,),
    ).fetchone()
    assert path_used == ("structure",)


def test_harness_refuses_fix_metadata_on_structure_generator_output(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_scripted_decide(
        monkeypatch,
        ["generate_structure", "reaudit", "fix_metadata", "stop"],
    )
    calls = {"metadata": 0}

    def boom(*args, **kwargs):
        calls["metadata"] += 1
        raise AssertionError("pypdf metadata fix must not run on structure-generator output")

    monkeypatch.setattr("remediation.pipeline.pdf_metadata_fix.apply_fixes", boom)
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=text_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    refused = conn.execute(
        """
        SELECT audit_json->>'action', audit_json->>'refused', audit_json->>'reason'
        FROM job_steps
        WHERE job_id = %s AND step_name = 'decide' AND audit_json->>'refused' = 'true'
        """,
        (job.id,),
    ).fetchall()
    assert calls["metadata"] == 0
    assert refused
    assert refused[0][0] == "fix_metadata"
    assert "structure-generator" in (refused[0][2] or "")
    row = conn.execute("SELECT status FROM jobs WHERE id = %s", (job.id,)).fetchone()
    assert row[0] == "needs_review"


def test_two_illegal_actions_stop_at_needs_review(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_scripted_decide(monkeypatch, ["fix_metadata", "pikepdf_followup"])
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=text_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    row = conn.execute(
        "SELECT status, failure_message FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row[0] == "needs_review"
    assert "two illegal actions" in (row[1] or "")
    assert blobs.get(artifact_key(job.id, 1)) is None
    decides = conn.execute(
        "SELECT count(*) FROM job_steps WHERE job_id = %s AND step_name = 'decide'",
        (job.id,),
    ).fetchone()
    assert decides == (2,)


def test_decide_step_stores_tokens_and_counts_toward_the_cap(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setenv("MAX_JOB_TOKENS", "4")
    install_scripted_decide(
        monkeypatch,
        ["describe", "generate_structure"],
        prompt_tokens=3,
        completion_tokens=2,
    )

    def fake_describe(pdf_path, inventory, **kwargs):
        return DescribeResult(prompt_tokens=0, completion_tokens=0, model="fake", provider="test")

    monkeypatch.setattr("remediation.pipeline.describe_pdf", fake_describe)
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=figure_link_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    decide = conn.execute(
        """
        SELECT prompt_tokens, completion_tokens, cost_micros
        FROM job_steps
        WHERE job_id = %s AND step_name = 'decide'
        ORDER BY seq
        """,
        (job.id,),
    ).fetchone()
    assert decide == (3, 2, 5)
    row = conn.execute(
        "SELECT status, failure_message FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row[0] == "needs_review"
    assert "token cap" in (row[1] or "")
    describes = conn.execute(
        "SELECT count(*) FROM job_steps WHERE job_id = %s AND step_name = 'describe'",
        (job.id,),
    ).fetchone()
    assert describes[0] <= 1


def test_no_model_text_pdf_still_follows_the_code_loop(
    conn: psycopg.Connection, blobs: BlobStore
) -> None:
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=text_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("needs_review", "human_review")
    steps = conn.execute(
        "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
        (job.id,),
    ).fetchall()
    assert [step[0] for step in steps] == ["audit", "fix", "reaudit"]


def test_scan_still_stops_before_any_writer(
    conn: psycopg.Connection, blobs: BlobStore
) -> None:
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=blank_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("needs_review", "scanned")
    assert blobs.get(artifact_key(job.id, 1)) is None
    steps = conn.execute(
        "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
        (job.id,),
    ).fetchall()
    assert [step[0] for step in steps] == ["audit"]
