"""OpenTelemetry spans for one remediation job, its tools, and model calls."""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SimpleSpanProcessor, SpanExporter
from opentelemetry.trace import Span, Tracer

_CONFIGURED = False
_PROVIDER: TracerProvider | None = None


def configure_tracing(exporter: SpanExporter | None = None) -> None:
    """Install a tracer provider. Tests pass an in-memory exporter."""
    global _CONFIGURED, _PROVIDER
    if exporter is None and _CONFIGURED:
        return
    provider = TracerProvider(resource=Resource.create({"service.name": "remediation"}))
    if exporter is not None:
        provider.add_span_processor(SimpleSpanProcessor(exporter))
    else:
        endpoint = os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip()
        if endpoint:
            from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

            provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    if _PROVIDER is not None:
        _PROVIDER.shutdown()
    _PROVIDER = provider
    _CONFIGURED = True


def reset_tracing() -> None:
    """Drop the current provider so a test can install a fresh exporter."""
    global _CONFIGURED, _PROVIDER
    if _PROVIDER is not None:
        _PROVIDER.shutdown()
    _PROVIDER = None
    _CONFIGURED = False


@contextmanager
def span(name: str, **attributes: Any) -> Iterator[Span]:
    configure_tracing()
    tracer = _tracer()
    with tracer.start_as_current_span(name) as current:
        set_attributes(current, attributes)
        yield current


def _tracer() -> Tracer:
    if _PROVIDER is None:
        configure_tracing()
    assert _PROVIDER is not None
    return _PROVIDER.get_tracer("remediation")


def set_attributes(current: Span, attributes: dict[str, Any]) -> None:
    for key, value in attributes.items():
        if value is None:
            continue
        if isinstance(value, (bool, int, float, str)):
            current.set_attribute(key, value)
        else:
            current.set_attribute(key, str(value))
