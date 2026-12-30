"""The vision client parses model JSON and never needs a live API."""

from __future__ import annotations

from pathlib import Path

from remediation.describe import DescribeError, ModelCall, describe_pdf, resolve_model
from remediation.inventory import build_inventory
from remediation.pipeline import pdf_accessibility_audit
from tests.pdf_fixtures import figure_link_pdf_bytes


def test_resolve_model_prefers_anthropic(monkeypatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "anthropic-key")
    monkeypatch.setenv("OPENAI_API_KEY", "openai-key")
    call = resolve_model()
    assert call is not None
    assert call.provider == "anthropic"


def test_describe_pdf_keeps_only_inventory_keys(tmp_path: Path) -> None:
    source = tmp_path / "source.pdf"
    source.write_bytes(figure_link_pdf_bytes())
    audit = pdf_accessibility_audit.audit_pdf(str(source))
    inventory = build_inventory(source, audit)

    def fake_post(url, headers, body):
        return {
            "content": [
                {
                    "text": (
                        '{"alt_texts":{"0":"A red square on the agenda.","9":"ignore"},'
                        '"link_descriptions":{"1_0":"City council agenda PDF","2_0":"ignore"},'
                        '"title":"City council agenda","author":"Nope"}'
                    )
                }
            ],
            "usage": {"input_tokens": 11, "output_tokens": 7},
        }

    result = describe_pdf(
        source,
        inventory,
        model=ModelCall("anthropic", "k", "claude-test", "https://example.test/messages"),
        http_post=fake_post,
    )
    assert result.alt_texts == {"0": "A red square on the agenda."}
    assert result.link_descriptions == {"1_0": "City council agenda PDF"}
    assert result.title == "City council agenda"
    assert result.prompt_tokens == 11
    assert result.completion_tokens == 7
    assert "author" not in result.as_json()


def test_describe_pdf_raises_on_http_failure(tmp_path: Path) -> None:
    source = tmp_path / "source.pdf"
    source.write_bytes(figure_link_pdf_bytes())
    audit = pdf_accessibility_audit.audit_pdf(str(source))
    inventory = build_inventory(source, audit)

    def boom(url, headers, body):
        raise DescribeError("model request failed: HTTP 500")

    try:
        describe_pdf(
            source,
            inventory,
            model=ModelCall("openai", "k", "gpt-test", "https://example.test/chat"),
            http_post=boom,
        )
    except DescribeError as exc:
        assert "HTTP 500" in str(exc)
    else:
        raise AssertionError("expected DescribeError")
