import assert from "node:assert/strict";
import test from "node:test";
import { pdfAction, pdfNextStep, summarizePdfActions } from "../src/pdfActions.ts";
import { renderReport } from "../src/report.ts";
import type { PdfResult, ScanSummary } from "../src/types.ts";

test("in-use files that need remediation are likely fix", () => {
  assert.equal(pdfAction({ hint: "untagged", use: "in-use" }), "fix");
  assert.equal(pdfAction({ hint: "scanned", use: "in-use" }), "fix");
  assert.equal(pdfAction({ hint: "incomplete", use: "after-deadline" }), "fix");
  assert.match(pdfNextStep({ hint: "untagged", use: "in-use" }), /untagged/i);
});

test("pre-deadline or old archive candidates go to archive review", () => {
  assert.equal(pdfAction({ hint: "untagged", use: "pre-deadline" }), "archive-review");
  assert.equal(pdfAction({ hint: "scanned", archiveCandidate: true }), "archive-review");
  assert.match(pdfNextStep({ hint: "untagged", use: "pre-deadline" }), /archive/i);
});

test("unknown dates, verify, and unreadable need a human", () => {
  assert.equal(pdfAction({ hint: "untagged", use: "unknown" }), "human");
  assert.equal(pdfAction({ hint: "verify", use: "in-use" }), "human");
  assert.equal(pdfAction({ hint: "unreadable" }), "human");
});

test("summarizePdfActions counts buckets and sorts fix first", () => {
  const pdfs = [
    { url: "https://t.test/c.pdf", hint: "verify", use: "in-use" },
    { url: "https://t.test/a.pdf", hint: "untagged", use: "in-use" },
    { url: "https://t.test/b.pdf", hint: "scanned", use: "pre-deadline" },
  ] as PdfResult[];
  const s = summarizePdfActions(pdfs);
  assert.deepEqual([s.fix, s["archive-review"], s.human], [1, 1, 1]);
  assert.deepEqual(
    s.rows.map((r) => r.action),
    ["fix", "archive-review", "human"],
  );
});

test("the report leads with PDF action buckets", () => {
  const pdfs = [
    { url: "https://town.test/docs/agenda.pdf", hint: "scanned", use: "pre-deadline", useReason: "old" },
    { url: "https://town.test/docs/permit.pdf", hint: "untagged", use: "in-use", useReason: "form" },
  ] as PdfResult[];
  const html = renderReport({
    startUrl: "https://town.test/",
    scannedAt: "2026-11-19T00:00:00.000Z",
    pages: [],
    skipped: [],
    platform: null,
    pdfLinks: pdfs.map((p) => p.url),
    pdfsInspected: true,
    pdfs,
    pdfsNotInspected: 0,
    complianceDate: "2027-04-26",
    findings: [],
  } as ScanSummary);
  assert.ok(html.includes("PDF actions"));
  assert.ok(html.includes("Likely fix"));
  assert.ok(html.includes("Review for archive"));
  assert.ok(html.includes("1</strong> likely fix"));
  assert.ok(html.includes("permit.pdf"));
  assert.ok(html.includes("agenda.pdf"));
});
