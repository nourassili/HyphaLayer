"""Vision OCR writes a text layer so a scan can enter the rest of the agent loop."""

from __future__ import annotations

from pathlib import Path

import psycopg
from pypdf import PdfReader

from remediation.blobs import BlobStore, artifact_key
from remediation.enqueue import create_client, enqueue
from remediation.ocr import OcrResult, write_text_layer
from remediation.worker import process_available
from tests.agent_helpers import install_loop_decide, install_scripted_decide
from tests.pdf_fixtures import blank_pdf_bytes, encrypted_pdf_bytes, scan_pdf_bytes

SCAN_TEXT = "City council meeting agenda for Tuesday evening."


def test_write_text_layer_makes_scan_text_extractable(tmp_path: Path) -> None:
    source = tmp_path / "scan.pdf"
    source.write_bytes(scan_pdf_bytes())
    before = PdfReader(str(source)).pages[0].extract_text() or ""
    assert len("".join(before.split())) < 25
    output = tmp_path / "ocr.pdf"
    write_text_layer(source, output, {1: SCAN_TEXT})
    after = PdfReader(str(output)).pages[0].extract_text() or ""
    assert "City council meeting agenda" in after


def test_fake_ocr_lets_a_scan_be_tagged(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_scripted_decide(monkeypatch, ["ocr", "reaudit", "generate_structure", "reaudit", "stop"])

    def fake_ocr(pdf_path, **kwargs):
        return OcrResult(
            page_texts={1: SCAN_TEXT},
            prompt_tokens=8,
            completion_tokens=6,
            model="fake",
            provider="test",
        )

    monkeypatch.setattr("remediation.ocr.ocr_pdf", fake_ocr)
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=scan_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    names = [
        step[0]
        for step in conn.execute(
            "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
            (job.id,),
        ).fetchall()
    ]
    assert "ocr" in names
    assert "fix" in names
    assert "reaudit" in names
    ocr_artifact = blobs.get(artifact_key(job.id, 1))
    tagged = blobs.get(artifact_key(job.id, 2))
    assert ocr_artifact is not None and ocr_artifact.startswith(b"%PDF")
    assert tagged is not None and tagged.startswith(b"%PDF")
    out = Path(blobs.path_for(artifact_key(job.id, 1)))
    text = PdfReader(str(out)).pages[0].extract_text() or ""
    assert "City council meeting agenda" in text
    row = conn.execute("SELECT status FROM jobs WHERE id = %s", (job.id,)).fetchone()
    assert row[0] in {"needs_review", "succeeded"}


def test_harness_refuses_tagging_before_ocr(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_scripted_decide(
        monkeypatch,
        ["generate_structure", "ocr", "reaudit", "generate_structure", "reaudit", "stop"],
    )

    def fake_ocr(pdf_path, **kwargs):
        return OcrResult(page_texts={1: SCAN_TEXT}, prompt_tokens=4, completion_tokens=3)

    monkeypatch.setattr("remediation.ocr.ocr_pdf", fake_ocr)
    calls = {"structure": 0}
    original = __import__("remediation.pipeline", fromlist=["pdf_structure_generator"]).pdf_structure_generator.generate_structure_tree

    def wrapped(*args, **kwargs):
        calls["structure"] += 1
        return original(*args, **kwargs)

    monkeypatch.setattr("remediation.pipeline.pdf_structure_generator.generate_structure_tree", wrapped)
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=scan_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    refused = conn.execute(
        """
        SELECT audit_json->>'action', audit_json->>'reason'
        FROM job_steps
        WHERE job_id = %s AND step_name = 'decide' AND audit_json->>'refused' = 'true'
        """,
        (job.id,),
    ).fetchall()
    assert refused
    assert refused[0][0] == "generate_structure"
    assert "OCR" in (refused[0][1] or "")
    names = [
        step[0]
        for step in conn.execute(
            "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
            (job.id,),
        ).fetchall()
    ]
    assert names.index("ocr") < names.index("fix")
    assert calls["structure"] == 1


def test_ocr_tokens_count_toward_the_job_cap(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setenv("MAX_JOB_TOKENS", "10")
    install_scripted_decide(
        monkeypatch,
        ["ocr", "reaudit", "generate_structure"],
        prompt_tokens=1,
        completion_tokens=1,
    )

    def fake_ocr(pdf_path, **kwargs):
        return OcrResult(page_texts={1: SCAN_TEXT}, prompt_tokens=8, completion_tokens=6)

    monkeypatch.setattr("remediation.ocr.ocr_pdf", fake_ocr)
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=scan_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    ocr = conn.execute(
        """
        SELECT prompt_tokens, completion_tokens, cost_micros
        FROM job_steps
        WHERE job_id = %s AND step_name = 'ocr'
        """,
        (job.id,),
    ).fetchone()
    assert ocr == (8, 6, 14)
    row = conn.execute(
        "SELECT status, failure_message FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row[0] == "needs_review"
    assert "token cap" in (row[1] or "")
    assert blobs.get(artifact_key(job.id, 2)) is None


def test_scan_without_a_model_key_still_stops(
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


def test_encrypted_file_still_stops_when_a_key_is_set(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_loop_decide(monkeypatch)
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=encrypted_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("needs_review", "encrypted")
    assert blobs.get(artifact_key(job.id, 1)) is None
