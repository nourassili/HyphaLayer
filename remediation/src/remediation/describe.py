"""Ask a vision model for PDF alt text, link descriptions, and a missing title."""

from __future__ import annotations

import base64
import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable

from remediation.inventory import Inventory, inventory_payload
from remediation.render import render_pages
from remediation.trace import set_attributes, span

DEFAULT_MODEL = "gpt-4o-mini"
DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5"
ANTHROPIC_VERSION = "2023-06-01"
BATCH_PAGES = 4
MAX_TOKENS = 2048

SYSTEM = (
    "You write accessibility descriptions for one PDF. "
    "Use the page images and the inventory. "
    "Return JSON only: "
    '{"alt_texts":{"0":"one or two sentences"},'
    '"link_descriptions":{"1_0":"descriptive link text"},'
    '"title":"optional document title","subject":"optional short subject"}. '
    "Use only figure indexes and link keys from the inventory. "
    "Do not invent an author. Do not say the PDF conforms to WCAG."
)

HttpPost = Callable[[str, dict[str, str], dict[str, Any]], dict[str, Any]]


class DescribeError(Exception):
    """The vision model could not return usable descriptions."""


@dataclass
class ModelCall:
    provider: str
    api_key: str
    model: str
    url: str


@dataclass
class DescribeResult:
    alt_texts: dict[str, str] = field(default_factory=dict)
    link_descriptions: dict[str, str] = field(default_factory=dict)
    title: str | None = None
    subject: str | None = None
    prompt_tokens: int = 0
    completion_tokens: int = 0
    omitted_pages: list[int] = field(default_factory=list)
    omitted_figures: int = 0
    model: str = ""
    provider: str = ""

    def as_json(self) -> dict[str, Any]:
        return {
            "alt_texts": self.alt_texts,
            "link_descriptions": self.link_descriptions,
            "title": self.title,
            "subject": self.subject,
            "omitted_pages": self.omitted_pages,
            "omitted_figures": self.omitted_figures,
            "model": self.model,
            "provider": self.provider,
        }

    @classmethod
    def from_json(
        cls,
        data: dict[str, Any] | None,
        *,
        prompt_tokens: int | None = None,
        completion_tokens: int | None = None,
    ) -> DescribeResult:
        payload = data or {}
        return cls(
            alt_texts=dict(payload.get("alt_texts") or {}),
            link_descriptions=dict(payload.get("link_descriptions") or {}),
            title=payload.get("title"),
            subject=payload.get("subject"),
            prompt_tokens=int(prompt_tokens or 0),
            completion_tokens=int(completion_tokens or 0),
            omitted_pages=list(payload.get("omitted_pages") or []),
            omitted_figures=int(payload.get("omitted_figures") or 0),
            model=str(payload.get("model") or ""),
            provider=str(payload.get("provider") or ""),
        )


def resolve_model() -> ModelCall | None:
    """Anthropic key wins. OpenAI is used only when no Anthropic key is set."""
    anthropic = os.environ.get("ANTHROPIC_API_KEY", "").strip()
    if anthropic:
        return ModelCall(
            provider="anthropic",
            api_key=anthropic,
            model=os.environ.get("ANTHROPIC_MODEL", "").strip() or DEFAULT_ANTHROPIC_MODEL,
            url=_anthropic_messages_url(os.environ.get("ANTHROPIC_BASE_URL")),
        )
    openai = os.environ.get("OPENAI_API_KEY", "").strip()
    if not openai:
        return None
    return ModelCall(
        provider="openai",
        api_key=openai,
        model=os.environ.get("OPENAI_MODEL", "").strip() or DEFAULT_MODEL,
        url="https://api.openai.com/v1/chat/completions",
    )


def describe_pdf(
    pdf_path,
    inventory: Inventory,
    *,
    model: ModelCall | None = None,
    http_post: HttpPost | None = None,
    on_batch: Callable[[], None] | None = None,
) -> DescribeResult:
    """Render inventory pages and ask the model for descriptions."""
    call = model if model is not None else resolve_model()
    if call is None:
        raise DescribeError("no model key is set")
    post = http_post or _http_post
    rendered, skipped = render_pages(pdf_path, inventory.pages)
    result = DescribeResult(
        omitted_pages=skipped,
        omitted_figures=inventory.omitted_figures,
        model=call.model,
        provider=call.provider,
    )
    pages = sorted(rendered)
    if not pages:
        return result

    allowed_figures = {str(item.index) for item in inventory.figures}
    allowed_links = {item.key for item in inventory.links}
    payload = inventory_payload(inventory)

    for start in range(0, len(pages), BATCH_PAGES):
        batch = pages[start : start + BATCH_PAGES]
        if on_batch:
            on_batch()
        batch_payload = _payload_for_pages(payload, batch)
        body = _request_body(call, batch, rendered, batch_payload)
        with span(
            "model",
            provider=call.provider,
            model=call.model,
            batch_pages=len(batch),
        ) as model_span:
            try:
                response = post(call.url, _headers(call), body)
            except DescribeError:
                raise
            except Exception as exc:
                raise DescribeError(str(exc).split("\n")[0]) from exc
            parsed, prompt_tokens, completion_tokens = _parse_response(call, response)
            set_attributes(
                model_span,
                {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                },
            )
        result.prompt_tokens += prompt_tokens
        result.completion_tokens += completion_tokens
        _merge_parsed(result, parsed, allowed_figures, allowed_links, inventory.needs_title)
    return result


def _payload_for_pages(payload: dict[str, Any], pages: list[int]) -> dict[str, Any]:
    page_set = set(pages)
    return {
        "tagged": payload["tagged"],
        "needs_title": payload["needs_title"] and 1 in page_set,
        "figures": [item for item in payload["figures"] if item["page"] in page_set],
        "links": [item for item in payload["links"] if item["page"] in page_set],
        "pages": pages,
    }


def _request_body(
    call: ModelCall,
    pages: list[int],
    rendered: dict[int, bytes],
    payload: dict[str, Any],
) -> dict[str, Any]:
    user_text = (
        "Describe the figures and links on these pages. "
        "Inventory JSON:\n" + json.dumps(payload)
    )
    if call.provider == "anthropic":
        content: list[dict[str, Any]] = []
        for page in pages:
            content.append(
                {
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": "image/png",
                        "data": base64.b64encode(rendered[page]).decode("ascii"),
                    },
                }
            )
            content.append({"type": "text", "text": f"Page {page}."})
        content.append({"type": "text", "text": user_text})
        return {
            "model": call.model,
            "max_tokens": MAX_TOKENS,
            "system": SYSTEM,
            "messages": [{"role": "user", "content": content}],
        }

    content = [{"type": "text", "text": user_text}]
    for page in pages:
        content.append({"type": "text", "text": f"Page {page}."})
        content.append(
            {
                "type": "image_url",
                "image_url": {
                    "url": "data:image/png;base64," + base64.b64encode(rendered[page]).decode("ascii")
                },
            }
        )
    return {
        "model": call.model,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": content},
        ],
    }


def _headers(call: ModelCall) -> dict[str, str]:
    if call.provider == "anthropic":
        return {
            "Content-Type": "application/json",
            "api-key": call.api_key,
            "x-api-key": call.api_key,
            "anthropic-version": ANTHROPIC_VERSION,
        }
    return {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {call.api_key}",
    }


def _parse_response(call: ModelCall, response: dict[str, Any]) -> tuple[dict[str, Any], int, int]:
    if call.provider == "anthropic":
        parts = response.get("content") or []
        text = "".join(str(part.get("text") or "") for part in parts if isinstance(part, dict))
        usage = response.get("usage") or {}
        prompt_tokens = int(usage.get("input_tokens") or 0)
        completion_tokens = int(usage.get("output_tokens") or 0)
    else:
        choices = response.get("choices") or []
        message = (choices[0] or {}).get("message") if choices else {}
        text = str((message or {}).get("content") or "")
        usage = response.get("usage") or {}
        prompt_tokens = int(usage.get("prompt_tokens") or 0)
        completion_tokens = int(usage.get("completion_tokens") or 0)
    parsed = _parse_json(text)
    return parsed, prompt_tokens, completion_tokens


def _parse_json(text: str) -> dict[str, Any]:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.strip("`")
        if cleaned.lower().startswith("json"):
            cleaned = cleaned[4:]
        cleaned = cleaned.strip()
    try:
        data = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise DescribeError("the model did not return JSON") from exc
    if not isinstance(data, dict):
        raise DescribeError("the model did not return a JSON object")
    return data


def _merge_parsed(
    result: DescribeResult,
    parsed: dict[str, Any],
    allowed_figures: set[str],
    allowed_links: set[str],
    needs_title: bool,
) -> None:
    alt_texts = parsed.get("alt_texts") or {}
    if isinstance(alt_texts, dict):
        for key, value in alt_texts.items():
            index = str(key)
            text = str(value).strip()
            if index in allowed_figures and text:
                result.alt_texts[index] = text[:500]
    links = parsed.get("link_descriptions") or {}
    if isinstance(links, dict):
        for key, value in links.items():
            link_key = str(key)
            text = str(value).strip()
            if link_key in allowed_links and text:
                result.link_descriptions[link_key] = text[:300]
    if needs_title and not result.title:
        title = str(parsed.get("title") or "").strip()
        if title:
            result.title = title[:200]
        subject = str(parsed.get("subject") or "").strip()
        if subject:
            result.subject = subject[:300]


def _anthropic_messages_url(raw: str | None) -> str:
    base = (raw or "https://api.anthropic.com").strip().rstrip("/")
    if base.endswith("/messages"):
        return base
    if base.endswith("/v1"):
        return f"{base}/messages"
    return f"{base}/v1/messages"


def _http_post(url: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            raw = response.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace").replace("\n", " ")[:240]
        raise DescribeError(f"model request failed: HTTP {exc.code} {detail}".strip()) from exc
    except urllib.error.URLError as exc:
        raise DescribeError(f"model request failed: {exc.reason}") from exc
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise DescribeError("the model response was not JSON") from exc
    if not isinstance(data, dict):
        raise DescribeError("the model response was not a JSON object")
    return data
