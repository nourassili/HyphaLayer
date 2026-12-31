"""Job, tool, and model spans stay free of secrets and image bytes."""

from __future__ import annotations

import json

import psycopg
import pytest
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from remediation.blobs import BlobStore
from remediation.enqueue import create_client, enqueue
from remediation.trace import configure_tracing, reset_tracing
from remediation.worker import process_available
from tests.pdf_fixtures import figure_link_pdf_bytes, text_pdf_bytes


@pytest.fixture
def spans() -> InMemorySpanExporter:
    exporter = InMemorySpanExporter()
    reset_tracing()
    configure_tracing(exporter)
    yield exporter
    reset_tracing()


def _attr_blob(exporter: InMemorySpanExporter) -> str:
    parts: list[str] = []
    for item in exporter.get_finished_spans():
        parts.append(item.name)
        for key, value in (item.attributes or {}).items():
            parts.append(str(key))
            parts.append(str(value))
    return "\n".join(parts)


def test_text_pdf_job_records_audit_fix_and_reaudit_spans(
    conn: psycopg.Connection, blobs: BlobStore, spans: InMemorySpanExporter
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
    finished = spans.get_finished_spans()
    names = [item.name for item in finished]
    assert "job" in names
    assert "audit" in names
    assert "fix" in names
    assert "reaudit" in names
    job_span = next(item for item in finished if item.name == "job")
    assert job_span.attributes is not None
    assert job_span.attributes.get("job_id") == str(job.id)


def test_figure_job_records_model_span_without_secrets(
    conn: psycopg.Connection, blobs: BlobStore, spans: InMemorySpanExporter, monkeypatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "secret-test-key")

    def fake_post(url, headers, body):
        blob = json.dumps(body)
        if "allowed_tools" in blob:
            content = '{"action":"stop"}'
            messages = body.get("messages") or []
            user = ""
            for message in messages:
                if message.get("role") == "user":
                    user = str(message.get("content") or "")
            marker = "Observation JSON:\n"
            if marker in user:
                obs = json.loads(user.split(marker, 1)[1])
                allowed = obs.get("allowed_tools") or []
                failing = set(obs.get("failing_checks") or [])
                fixable = set(obs.get("fixable_checks") or [])
                used = obs.get("tools_used") or []
                if "reaudit" in allowed:
                    action = "reaudit"
                elif "ocr" in allowed:
                    action = "ocr"
                elif (
                    "describe" in allowed
                    and ("figure_alt_text" in failing or "descriptive_links" in failing)
                    and (not used or used[-1] != "describe")
                ):
                    action = "describe"
                elif used and not fixable:
                    action = "stop"
                elif "generate_structure" in allowed:
                    action = "generate_structure"
                elif "pikepdf_followup" in allowed:
                    action = "pikepdf_followup"
                else:
                    action = "stop"
                content = json.dumps({"action": action})
            return {
                "choices": [{"message": {"content": content}}],
                "usage": {"prompt_tokens": 2, "completion_tokens": 1},
            }
        return {
            "choices": [
                {
                    "message": {
                        "content": (
                            '{"alt_texts":{"0":"A red square on the agenda."},'
                            '"link_descriptions":{"1_0":"City council agenda PDF"}}'
                        )
                    }
                }
            ],
            "usage": {"prompt_tokens": 9, "completion_tokens": 5},
        }

    monkeypatch.setattr("remediation.describe._http_post", fake_post)
    client = create_client(conn, name="myceliacheck")
    enqueue(
        conn,
        blobs,
        client_id=client.id,
        pdf_bytes=figure_link_pdf_bytes(),
        pipeline_version="pdf-remediate-v2",
    )
    process_available(conn, blobs, worker_id="worker-a")
    finished = spans.get_finished_spans()
    names = [item.name for item in finished]
    assert "describe" in names
    assert "decide" in names
    assert "render" in names
    model = next(item for item in finished if item.name == "model")
    assert model.attributes is not None
    assert model.attributes.get("provider") == "openai"
    assert model.attributes.get("prompt_tokens") == 9
    assert model.attributes.get("completion_tokens") == 5
    blob = _attr_blob(spans)
    assert "secret-test-key" not in blob
    assert "PNG" not in blob
    assert "iVBOR" not in blob
