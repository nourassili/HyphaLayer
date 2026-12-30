"""The worker claims a job, writes an artifact, and succeeds only when the rubric passes."""

from __future__ import annotations

import tempfile
from pathlib import Path

import pikepdf
import psycopg

from remediation.blobs import BlobStore, artifact_key
from remediation.claim import claim, fail_or_retry, needs_review, record_step
from remediation.describe import DescribeError, DescribeResult
from remediation.enqueue import create_client, enqueue
from remediation.pipeline import TOOL_VERSION, pdf_accessibility_audit, run_pipeline, sha256_bytes
from remediation.worker import process_available
from tests.agent_helpers import install_loop_decide
from tests.pdf_fixtures import blank_pdf_bytes, figure_link_pdf_bytes, text_pdf_bytes


def test_worker_fixes_a_text_pdf_and_marks_needs_review(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="myceliacheck")
    job = enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=text_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )

    assert process_available(conn, blobs, worker_id="worker-a") == 1

    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("needs_review", "human_review")
    artifact = blobs.get(artifact_key(job.id, 1))
    assert artifact is not None and artifact.startswith(b"%PDF")
    steps = conn.execute(
        "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
        (job.id,),
    ).fetchall()
    assert [step[0] for step in steps] == ["audit", "fix", "reaudit"]
    assert claim(conn, worker_id="worker-b", limit=1) == []


def test_worker_sends_a_scan_to_needs_review_without_an_artifact(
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


def test_enqueue_twice_is_one_job(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="myceliacheck")
    pdf = text_pdf_bytes()
    first = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="pdf-remediate-v2")
    second = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="pdf-remediate-v2")
    assert first.id == second.id


def test_needs_review_and_retry_clear_the_lease(conn: psycopg.Connection, blobs: BlobStore) -> None:
    client = create_client(conn, name="Ada County")
    review_job = enqueue(conn, blobs, client_id=client.id, pdf_bytes=b"%PDF-1.4 review", pipeline_version="v1")
    retry_job = enqueue(conn, blobs, client_id=client.id, pdf_bytes=b"%PDF-1.4 retry", pipeline_version="v1")

    claimed = {job.id: job for job in claim(conn, worker_id="a", limit=2)}
    needs_review(conn, job_id=review_job.id, worker_id="a", category="human_review", message="check this")
    status = fail_or_retry(conn, job_id=retry_job.id, worker_id="a", category="pipeline_error", message="boom")

    assert claimed[review_job.id].id == review_job.id
    review = conn.execute("SELECT status, leased_by FROM jobs WHERE id = %s", (review_job.id,)).fetchone()
    retry = conn.execute("SELECT status, attempt, leased_by FROM jobs WHERE id = %s", (retry_job.id,)).fetchone()
    assert review == ("needs_review", None)
    assert status == "retry_wait"
    assert retry == ("retry_wait", 1, None)


def test_worker_records_describe_step_when_model_runs(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_loop_decide(monkeypatch)

    def fake_describe(pdf_path, inventory, **kwargs):
        return DescribeResult(
            alt_texts={"0": "A red square beside the agenda title."},
            link_descriptions={"1_0": "City council meeting agenda"},
            title="City council meeting agenda",
            prompt_tokens=9,
            completion_tokens=5,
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
    assert row == ("needs_review", "human_review")
    describe = conn.execute(
        """
        SELECT prompt_tokens, completion_tokens
        FROM job_steps
        WHERE job_id = %s AND step_name = 'describe'
        ORDER BY seq
        """,
        (job.id,),
    ).fetchone()
    assert describe == (9, 5)
    names = [
        step[0]
        for step in conn.execute(
            "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
            (job.id,),
        ).fetchall()
    ]
    assert "decide" in names
    assert "describe" in names
    assert "fix" in names
    assert "reaudit" in names


def test_worker_records_a_fix_and_reaudit_for_each_pass(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_loop_decide(monkeypatch)
    calls = {"n": 0}

    def fake_describe(pdf_path, inventory, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            return DescribeResult()
        return DescribeResult(
            alt_texts={"0": "A red square beside the agenda title."},
            link_descriptions={"1_0": "City council meeting agenda"},
            prompt_tokens=3,
            completion_tokens=2,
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
    assert row == ("needs_review", "human_review")
    names = [
        step[0]
        for step in conn.execute(
            "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
            (job.id,),
        ).fetchall()
    ]
    assert names.count("describe") == 2
    assert names.count("fix") == 2
    assert names.count("reaudit") == 2
    first = blobs.get(artifact_key(job.id, 1))
    second = blobs.get(artifact_key(job.id, 2))
    assert first is not None and first.startswith(b"%PDF")
    assert second is not None and second.startswith(b"%PDF")


def _passing_audit() -> dict:
    return {
        "all_checks": {
            "structure_tree": {"status": "pass"},
            "tagged_pdf": {"status": "pass"},
            "language": {"status": "pass"},
            "document_title": {"status": "pass"},
            "display_doc_title": {"status": "pass"},
            "pdfua_identifier": {"status": "pass"},
            "font_embedding": {"status": "pass"},
            "heading_hierarchy": {"status": "pass"},
            "author": {"status": "warn"},
            "subject": {"status": "warn"},
        }
    }


def test_worker_succeeds_when_the_final_audit_passes(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    real_audit = pdf_accessibility_audit.audit_pdf
    calls = {"n": 0}

    def wrapped(path: str):
        calls["n"] += 1
        result = real_audit(path)
        if calls["n"] == 1:
            return result
        passing = _passing_audit()
        passing["structure"] = {"has_structure_tree": True}
        return passing

    monkeypatch.setattr("remediation.worker.pdf_accessibility_audit.audit_pdf", wrapped)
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
    assert row == ("succeeded", None)
    assert claim(conn, worker_id="worker-b", limit=1) == []


def test_worker_keeps_a_figure_pdf_without_alt_text_in_needs_review(
    conn: psycopg.Connection, blobs: BlobStore
) -> None:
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
        "SELECT status, failure_category, failure_message FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row[0] == "needs_review"
    assert row[1] == "missing_alt_text"
    assert "figure_alt_text" in (row[2] or "")


def _expire_lease(conn: psycopg.Connection, job_id) -> None:
    conn.execute(
        "UPDATE jobs SET lease_until = now() - interval '1 minute' WHERE id = %s",
        (job_id,),
    )


def _first_pass(pdf: bytes) -> tuple[dict, bytes, dict]:
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "source.pdf"
        source.write_bytes(pdf)
        result = run_pipeline(source, Path(tmp) / "work")
        assert result.after is not None
        assert result.output_bytes is not None
        return result.before, result.output_bytes, result.after


def test_resume_after_reaudit_does_not_retag(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    pdf = text_pdf_bytes()
    client = create_client(conn, name="myceliacheck")
    job = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="pdf-remediate-v2")
    claimed = claim(conn, worker_id="worker-a", limit=1)[0]
    before, output, after = _first_pass(pdf)
    source_sha = sha256_bytes(pdf)
    output_sha = sha256_bytes(output)
    out_key = artifact_key(job.id, 1)
    blobs.put_new(out_key, output)
    record_step(
        conn,
        job_id=job.id,
        seq=0,
        step_name="audit",
        tool_version=TOOL_VERSION,
        input_sha256=source_sha,
        audit_json=before,
    )
    record_step(
        conn,
        job_id=job.id,
        seq=1,
        step_name="fix",
        tool_version=TOOL_VERSION,
        input_sha256=source_sha,
        output_sha256=output_sha,
        output_blob_key=out_key,
        audit_json={"path_used": "structure", "fixes": {"language": "en-US"}},
    )
    record_step(
        conn,
        job_id=job.id,
        seq=2,
        step_name="reaudit",
        tool_version=TOOL_VERSION,
        input_sha256=output_sha,
        output_sha256=output_sha,
        output_blob_key=out_key,
        audit_json=after,
    )
    _expire_lease(conn, claimed.id)

    calls = {"structure": 0}
    original = __import__("pdf_structure_generator").generate_structure_tree

    def wrapped(*args, **kwargs):
        calls["structure"] += 1
        return original(*args, **kwargs)

    monkeypatch.setattr("remediation.pipeline.pdf_structure_generator.generate_structure_tree", wrapped)
    process_available(conn, blobs, worker_id="worker-b")
    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert calls["structure"] == 0
    assert row == ("needs_review", "human_review")
    steps = conn.execute(
        "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
        (job.id,),
    ).fetchall()
    assert [step[0] for step in steps] == ["audit", "fix", "reaudit"]


def test_resume_after_describe_reuses_stored_alt_text(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_loop_decide(monkeypatch)
    pdf = figure_link_pdf_bytes()
    client = create_client(conn, name="myceliacheck")
    job = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="pdf-remediate-v2")
    claimed = claim(conn, worker_id="worker-a", limit=1)[0]
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "source.pdf"
        source.write_bytes(pdf)
        before = pdf_accessibility_audit.audit_pdf(str(source))
    source_sha = sha256_bytes(pdf)
    described = DescribeResult(
        alt_texts={"0": "A red square beside the agenda title."},
        link_descriptions={"1_0": "City council meeting agenda"},
        title="City council meeting agenda",
        prompt_tokens=4,
        completion_tokens=3,
        model="fake",
        provider="test",
    )
    record_step(
        conn,
        job_id=job.id,
        seq=0,
        step_name="audit",
        tool_version=TOOL_VERSION,
        input_sha256=source_sha,
        audit_json=before,
    )
    record_step(
        conn,
        job_id=job.id,
        seq=1,
        step_name="describe",
        tool_version=TOOL_VERSION,
        input_sha256=source_sha,
        audit_json=described.as_json(),
        prompt_tokens=4,
        completion_tokens=3,
    )
    _expire_lease(conn, claimed.id)

    def boom(pdf_path, inventory, **kwargs):
        raise AssertionError("describe should not run again")

    monkeypatch.setattr("remediation.pipeline.describe_pdf", boom)
    process_available(conn, blobs, worker_id="worker-b")
    artifact = blobs.get(artifact_key(job.id, 1))
    assert artifact is not None
    out = Path(blobs.path_for(artifact_key(job.id, 1)))
    with pikepdf.Pdf.open(out) as pdf_out:
        alts = []

        def walk(node) -> None:
            if not isinstance(node, pikepdf.Dictionary):
                return
            if str(node.get("/S", "")) in ("/Figure", "Figure") and node.get("/Alt"):
                alts.append(str(node.get("/Alt")))
            kids = node.get("/K")
            if isinstance(kids, pikepdf.Array):
                for child in kids:
                    walk(child)
            elif isinstance(kids, pikepdf.Dictionary):
                walk(kids)

        root = pdf_out.Root.get("/StructTreeRoot")
        if root is not None:
            walk(root)
    assert "A red square beside the agenda title." in alts
    names = [
        step[0]
        for step in conn.execute(
            "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
            (job.id,),
        ).fetchall()
    ]
    assert names[:2] == ["audit", "describe"]
    assert "fix" in names
    assert "reaudit" in names


def test_resume_after_fix_reaudits_the_stored_artifact(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    pdf = text_pdf_bytes()
    client = create_client(conn, name="myceliacheck")
    job = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="pdf-remediate-v2")
    claimed = claim(conn, worker_id="worker-a", limit=1)[0]
    before, output, _after = _first_pass(pdf)
    source_sha = sha256_bytes(pdf)
    output_sha = sha256_bytes(output)
    out_key = artifact_key(job.id, 1)
    blobs.put_new(out_key, output)
    record_step(
        conn,
        job_id=job.id,
        seq=0,
        step_name="audit",
        tool_version=TOOL_VERSION,
        input_sha256=source_sha,
        audit_json=before,
    )
    record_step(
        conn,
        job_id=job.id,
        seq=1,
        step_name="fix",
        tool_version=TOOL_VERSION,
        input_sha256=source_sha,
        output_sha256=output_sha,
        output_blob_key=out_key,
        audit_json={"path_used": "structure", "fixes": {"language": "en-US"}},
    )
    _expire_lease(conn, claimed.id)

    def boom(*args, **kwargs):
        raise AssertionError("the source PDF should not be rewritten")

    monkeypatch.setattr("remediation.pipeline.pdf_structure_generator.generate_structure_tree", boom)
    process_available(conn, blobs, worker_id="worker-b")
    steps = conn.execute(
        "SELECT step_name FROM job_steps WHERE job_id = %s ORDER BY seq",
        (job.id,),
    ).fetchall()
    assert [step[0] for step in steps] == ["audit", "fix", "reaudit"]
    assert blobs.get(out_key) == output
    row = conn.execute(
        "SELECT status, failure_category FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("needs_review", "human_review")


def test_describe_step_stores_cost_micros(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setenv("COST_MICROS_PER_1K_TOKENS", "1000")
    install_loop_decide(monkeypatch)

    def fake_describe(pdf_path, inventory, **kwargs):
        return DescribeResult(
            alt_texts={"0": "A red square beside the agenda title."},
            link_descriptions={"1_0": "City council meeting agenda"},
            prompt_tokens=9,
            completion_tokens=5,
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
        "SELECT cost_micros FROM job_steps WHERE job_id = %s AND step_name = 'describe'",
        (job.id,),
    ).fetchone()
    assert row == (14,)


def test_token_cap_skips_a_later_describe(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setenv("MAX_JOB_TOKENS", "10")
    install_loop_decide(monkeypatch)
    calls = {"n": 0}

    def fake_describe(pdf_path, inventory, **kwargs):
        calls["n"] += 1
        return DescribeResult(
            prompt_tokens=9,
            completion_tokens=5,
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
        "SELECT status, failure_category, failure_message FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert calls["n"] == 1
    assert row[0] == "needs_review"
    assert row[1] == "missing_alt_text"
    assert "token cap" in (row[2] or "")
    assert "loop_not_converging" in (row[2] or "")
    describes = conn.execute(
        "SELECT count(*) FROM job_steps WHERE job_id = %s AND step_name = 'describe'",
        (job.id,),
    ).fetchone()
    assert describes == (1,)


def test_resume_counts_stored_describe_tokens_toward_the_cap(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("MAX_JOB_TOKENS", "10")
    pdf = figure_link_pdf_bytes()
    client = create_client(conn, name="myceliacheck")
    job = enqueue(conn, blobs, client_id=client.id, pdf_bytes=pdf, pipeline_version="pdf-remediate-v2")
    claimed = claim(conn, worker_id="worker-a", limit=1)[0]
    before, output, after = _first_pass_with_describe(pdf)
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_loop_decide(monkeypatch)
    source_sha = sha256_bytes(pdf)
    output_sha = sha256_bytes(output)
    out_key = artifact_key(job.id, 1)
    blobs.put_new(out_key, output)
    record_step(
        conn,
        job_id=job.id,
        seq=0,
        step_name="audit",
        tool_version=TOOL_VERSION,
        input_sha256=source_sha,
        audit_json=before,
    )
    record_step(
        conn,
        job_id=job.id,
        seq=1,
        step_name="describe",
        tool_version=TOOL_VERSION,
        input_sha256=source_sha,
        audit_json=DescribeResult(prompt_tokens=9, completion_tokens=5).as_json(),
        prompt_tokens=9,
        completion_tokens=5,
        cost_micros=14,
    )
    record_step(
        conn,
        job_id=job.id,
        seq=2,
        step_name="fix",
        tool_version=TOOL_VERSION,
        input_sha256=source_sha,
        output_sha256=output_sha,
        output_blob_key=out_key,
        audit_json={"path_used": "structure", "fixes": {}},
    )
    record_step(
        conn,
        job_id=job.id,
        seq=3,
        step_name="reaudit",
        tool_version=TOOL_VERSION,
        input_sha256=output_sha,
        output_sha256=output_sha,
        output_blob_key=out_key,
        audit_json=after,
    )
    _expire_lease(conn, claimed.id)

    def boom(pdf_path, inventory, **kwargs):
        raise AssertionError("describe should not run after the token cap")

    monkeypatch.setattr("remediation.pipeline.describe_pdf", boom)
    process_available(conn, blobs, worker_id="worker-b")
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
    assert describes == (1,)


def _first_pass_with_describe(pdf: bytes) -> tuple[dict, bytes, dict]:
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "source.pdf"
        source.write_bytes(pdf)
        result = run_pipeline(source, Path(tmp) / "work")
        assert result.after is not None
        assert result.output_bytes is not None
        return result.before, result.output_bytes, result.after


def test_worker_retries_when_describe_fails(
    conn: psycopg.Connection, blobs: BlobStore, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    install_loop_decide(monkeypatch)

    def boom(pdf_path, inventory, **kwargs):
        raise DescribeError("model request failed: HTTP 500")

    monkeypatch.setattr("remediation.pipeline.describe_pdf", boom)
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
        "SELECT status, failure_category, attempt FROM jobs WHERE id = %s",
        (job.id,),
    ).fetchone()
    assert row == ("retry_wait", "describe_error", 1)
    assert blobs.get(artifact_key(job.id, 1)) is None
