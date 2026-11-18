import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPayload, loadEnvFile, parseReview, reviewScan } from "../src/review.ts";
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
  const saved = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.equal(await reviewScan(summary(), { fetchImpl: async () => { throw new Error("should not be called"); } }), undefined);
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = saved;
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
