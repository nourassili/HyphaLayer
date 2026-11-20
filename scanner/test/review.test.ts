import assert from "node:assert/strict";
import { test } from "node:test";
import { anthropicMessagesUrl, buildPayload, loadEnvFile, parseReview, parseSuggestion, resolveModel, reviewScan, suggestFromDocument } from "../src/review.ts";
import type { ScanSummary } from "../src/types.ts";

function summary(): ScanSummary {
  return {
    startUrl: "https://example.test/",
    scannedAt: "2026-11-17T00:00:00.000Z",
    pages: [
      {
        url: "https://example.test/",
        title: "Home",
        lang: "en",
        platform: null,
        pdfLinks: [],
        violations: [],
        tree: '- heading "Pay a bill"',
        images: [{ src: "/seal.png", alt: null }],
        links: [{ name: "", href: "/pay" }],
      },
    ],
    skipped: [],
    platform: null,
    pdfLinks: ["https://example.test/a.pdf"],
    pdfsInspected: true,
    pdfs: [
      {
        url: "https://example.test/a.pdf",
        hint: "untagged",
        textSample: "City council agenda",
        structure: { headings: [], tables: 1, headerCells: 0, figures: 0, figuresWithAlt: 0 },
      },
    ],
    pdfsNotInspected: 0,
    findings: [],
  };
}

test("loadEnvFile fills missing variables and leaves existing ones", () => {
  const savedKey = process.env.OPENAI_API_KEY;
  const savedModel = process.env.OPENAI_MODEL;
  process.env.OPENAI_API_KEY = "already";
  delete process.env.OPENAI_MODEL;
  try {
    loadEnvFile('OPENAI_API_KEY=from-file\nOPENAI_MODEL="gpt-4o-mini"\n# comment\n\nnot a pair\n');
    assert.equal(process.env.OPENAI_API_KEY, "already");
    assert.equal(process.env.OPENAI_MODEL, "gpt-4o-mini");
  } finally {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
    if (savedModel === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = savedModel;
  }
});

test("parseReview keeps notes for sent URLs and drops the rest", () => {
  const allowed = new Set(["https://example.test/", "https://example.test/a.pdf"]);
  const notes = parseReview(
    JSON.stringify({
      notes: [
        { url: "https://example.test/", kind: "page", text: "The seal image has no text.", confidence: "high" },
        { url: "https://example.test/a.pdf", kind: "pdf", text: "Needs a person.", confidence: "maybe" },
        { url: "https://elsewhere.test/", kind: "page", text: "Ignore me.", confidence: "high" },
        { url: "https://example.test/", kind: "nope", text: "Bad kind." },
      ],
    }),
    allowed,
  );
  assert.equal(notes.length, 2);
  assert.equal(notes[0].confidence, "high");
  assert.equal(notes[1].confidence, "low");
  assert.deepEqual(parseReview("not json", allowed), []);
});

test("reviewScan does nothing without an API key", async () => {
  const savedOpen = process.env.OPENAI_API_KEY;
  const savedAnthropic = process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    assert.equal(await reviewScan(summary(), { fetchImpl: async () => { throw new Error("should not be called"); } }), undefined);
  } finally {
    if (savedOpen === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedOpen;
    if (savedAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedAnthropic;
  }
});

test("reviewScan sends the evidence and keeps the model's notes", async () => {
  let auth = "";
  let sent = "";
  const fetchImpl: typeof fetch = async (_url, init) => {
    auth = String((init?.headers as Record<string, string>).Authorization);
    sent = String(init?.body);
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                notes: [{ url: "https://example.test/a.pdf", kind: "pdf", text: "Table has no header cells.", confidence: "high" }],
              }),
            },
          },
        ],
      }),
      { status: 200 },
    );
  };
  const review = await reviewScan(summary(), { apiKey: "test-key", fetchImpl });
  assert.ok(auth.startsWith("Bearer "));
  assert.ok(sent.includes("City council agenda"));
  assert.equal(review?.notes.length, 1);
  assert.equal(review?.notes[0].text, "Table has no header cells.");
  assert.equal(buildPayload(summary()).omitted, 0);
});

test("reviewScan reports a failed request instead of inventing notes", async () => {
  const fetchImpl: typeof fetch = async () => new Response("no", { status: 401 });
  await assert.rejects(reviewScan(summary(), { apiKey: "test-key", fetchImpl }), /HTTP 401/);
});

test("parseSuggestion keeps one of the four decisions and drops anything else", () => {
  const ok = parseSuggestion(JSON.stringify({ decision: "archive", text: "Old agenda.", confidence: "high" }));
  assert.equal(ok?.decision, "archive");
  assert.equal(ok?.confidence, "high");
  assert.equal(parseSuggestion(JSON.stringify({ decision: "exempt", text: "No." })) , null);
  assert.equal(parseSuggestion(JSON.stringify({ decision: "fix", text: "  " })), null);
  assert.equal(parseSuggestion("nope"), null);
  const low = parseSuggestion(JSON.stringify({ decision: "keep", text: "Still posted.", confidence: "maybe" }));
  assert.equal(low?.confidence, "low");
});

test("suggestFromDocument does nothing without an API key and does not decide on its own", async () => {
  const savedOpen = process.env.OPENAI_API_KEY;
  const savedAnthropic = process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    assert.equal(
      await suggestFromDocument({ url: "https://example.test/a.pdf", textSample: "agenda" }, { fetchImpl: async () => { throw new Error("should not be called"); } }),
      undefined,
    );
  } finally {
    if (savedOpen === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedOpen;
    if (savedAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedAnthropic;
  }
});

test("an Anthropic key, including a full Azure messages URL, is the call that gets made", async () => {
  const saved = {
    anthropic: process.env.ANTHROPIC_API_KEY,
    base: process.env.ANTHROPIC_BASE_URL,
    model: process.env.ANTHROPIC_MODEL,
    openai: process.env.OPENAI_API_KEY,
  };
  process.env.ANTHROPIC_API_KEY = "anthropic-test";
  process.env.ANTHROPIC_BASE_URL = "https://example.services.ai.azure.com/anthropic/v1/messages";
  delete process.env.ANTHROPIC_MODEL;
  process.env.OPENAI_API_KEY = "should-not-be-used";
  let url = "";
  let headers: Record<string, string> = {};
  let body = "";
  const fetchImpl: typeof fetch = async (input, init) => {
    url = String(input);
    headers = init?.headers as Record<string, string>;
    body = String(init?.body);
    return new Response(
      JSON.stringify({
        content: [{ type: "text", text: "```json\n{\"decision\":\"archive\",\"text\":\"Old agenda.\",\"confidence\":\"high\"}\n```" }],
      }),
      { status: 200 },
    );
  };
  try {
    assert.equal(anthropicMessagesUrl(process.env.ANTHROPIC_BASE_URL), process.env.ANTHROPIC_BASE_URL);
    assert.equal(resolveModel()?.provider, "anthropic");
    const suggestion = await suggestFromDocument({ url: "https://example.test/a.pdf", textSample: "agenda" }, { fetchImpl });
    assert.equal(url, "https://example.services.ai.azure.com/anthropic/v1/messages");
    assert.equal(headers["api-key"], "anthropic-test");
    assert.equal(headers["x-api-key"], "anthropic-test");
    assert.equal(headers["anthropic-version"], "2023-06-01");
    assert.match(body, /claude-sonnet-5-5/);
    assert.equal(body.includes("temperature"), false);
    assert.equal(suggestion?.decision, "archive");
    assert.equal(suggestion?.text, "Old agenda.");
    assert.equal(suggestion?.model, "claude-sonnet-5-5");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      const key = name === "anthropic" ? "ANTHROPIC_API_KEY" : name === "base" ? "ANTHROPIC_BASE_URL" : name === "model" ? "ANTHROPIC_MODEL" : "OPENAI_API_KEY";
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
