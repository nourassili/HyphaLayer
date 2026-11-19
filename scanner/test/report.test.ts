import assert from "node:assert/strict";
import { test } from "node:test";
import { groupFindings } from "../src/group.ts";
import { detectPlatform, pickPlatform } from "../src/platform.ts";
import { fixerFor, manualChecklistHtml, pdfTotals, renderReport, topFindings, totalsByRule } from "../src/report.ts";
import type { PageResult, PdfResult, ScanSummary, Violation } from "../src/types.ts";

function v(ruleId: string, impact: Violation["impact"], html: string, landmark: Violation["landmark"] = null): Violation {
  return { ruleId, impact, help: `${ruleId} help`, helpUrl: `https://example.test/${ruleId}`, target: ruleId, html, landmark };
}

function page(url: string, violations: Violation[]): PageResult {
  return { url, title: url, lang: "en", platform: null, pdfLinks: [], violations };
}

function summary(pages: PageResult[], extra: Partial<ScanSummary> = {}): ScanSummary {
  return {
    startUrl: "https://example.test/",
    scannedAt: "2026-01-01T00:00:00.000Z",
    pages,
    skipped: [],
    platform: null,
    pdfLinks: [],
    pdfsInspected: false,
    pdfs: [],
    pdfsNotInspected: 0,
    findings: groupFindings(pages),
    ...extra,
  };
}

const menu = v("button-name", "critical", '<button class="menu"></button>', "nav");
const hero = v("image-alt", "critical", '<img class="hero">', "main");
const contrast = v("color-contrast", "serious", '<p class="muted">x</p>', "main");

const pages = [
  page("/a", [menu, hero, hero, contrast]),
  page("/b", [menu]),
  page("/c", []),
  page("/d", []),
];

test("template-level findings are tagged for the vendor, page content for the agency", () => {
  const s = summary(pages);
  const byRule = Object.fromEntries(s.findings.map((f) => [f.ruleId, f]));
  assert.equal(fixerFor(byRule["button-name"]), "template");
  assert.equal(fixerFor(byRule["image-alt"]), "agency");
});

test("top findings rank by severity, then template before content, then size", () => {
  const top = topFindings(summary(pages).findings, 3).map((f) => f.ruleId);
  assert.deepEqual(top, ["button-name", "image-alt", "color-contrast"]);
  assert.equal(topFindings(summary(pages).findings, 1).length, 1);
});

test("totals by rule add up elements and distinct pages", () => {
  const rows = totalsByRule(summary(pages).findings);
  const img = rows.find((r) => r.ruleId === "image-alt")!;
  assert.equal(img.instances, 2);
  assert.equal(img.pages, 1);
  assert.equal(rows[0].instances >= rows[rows.length - 1].instances, true);
});

test("report shows summary, vendor list, platform and the manual testing checklist", () => {
  const html = renderReport(summary(pages, { platform: "CivicPlus" }));
  assert.ok(html.includes("<h2>Summary</h2>"));
  assert.ok(html.includes("Top 3 to fix first"));
  assert.ok(html.includes("List for the web vendor"));
  assert.ok(html.includes("Platform detected: CivicPlus"));
  assert.ok(html.includes("Needs manual testing"));
  assert.ok(html.includes("Template (may need the web vendor)"));
  assert.ok(html.includes("Agency-controlled content"));
  // Template findings come before page content findings.
  assert.ok(html.indexOf("Sitewide findings") < html.indexOf("Page content findings"));
  assert.ok(manualChecklistHtml().includes("Screen reader"));
});

test("with no template findings the vendor list is left out", () => {
  const html = renderReport(summary([page("/a", [hero]), page("/b", []), page("/c", [])]));
  assert.ok(!html.includes("List for the web vendor"));
});

const pdfs: PdfResult[] = [
  { url: "https://example.test/a.pdf", hint: "untagged", pages: 10, bytes: 2048, hasText: true, tagged: false, modified: "2019-05-01T00:00:00.000Z", archiveCandidate: true },
  { url: "https://example.test/b.pdf", hint: "scanned", pages: 5, bytes: 3 * 1024 * 1024, hasText: false, tagged: false },
  { url: "https://example.test/c.pdf", hint: "unreadable", note: "HTTP 404" },
  { url: "https://example.test/d.pdf", hint: "verify", pages: 2, tagged: true, hasText: true, title: "<b>Agenda</b>", lang: "en" },
];

test("PDF totals count hints, pages and archive candidates", () => {
  const t = pdfTotals(
    summary([page("/a", [])], { pdfLinks: [...pdfs.map((p) => p.url), "https://example.test/e.pdf"], pdfsInspected: true, pdfs }),
  );
  assert.equal(t.found, 5);
  assert.equal(t.analyzed, 4);
  assert.equal(t.notAnalyzed, 1);
  assert.equal(t.pages, 17);
  assert.equal(t.archiveCandidates, 1);
  assert.equal(t.byHint.untagged, 1);
  assert.equal(t.byHint.unreadable, 1);
});

test("PDF inventory table renders triage and escapes file metadata", () => {
  const html = renderReport(
    summary([page("/a", [])], { pdfLinks: pdfs.map((p) => p.url), pdfsInspected: true, pdfs }),
  );
  assert.ok(html.includes("PDF inventory"));
  assert.ok(html.includes("Scanned image, needs OCR then tagging"));
  assert.ok(html.includes("Could not analyze (HTTP 404)"));
  assert.ok(html.includes("Possible archive candidate"));
  assert.ok(html.includes("&lt;b&gt;Agenda&lt;/b&gt;"));
  assert.ok(!html.includes("<b>Agenda</b>"));
  assert.ok(html.includes("3.0 MB"));
});

test("a shared report lists the person's decision apart from the model suggestion", () => {
  const html = renderReport(summary([page("/a", [])], { pdfLinks: ["https://example.test/a.pdf"] }), {
    preparedAt: "2026-11-19T12:00:00.000Z",
    decisions: [
      {
        url: "https://example.test/a.pdf",
        decision: "archive",
        decidedAt: "2026-11-19T00:00:00.000Z",
        decisionNote: "<note>",
        suggestion: { decision: "archive", text: "<b>old</b>", model: "test" },
      },
    ],
  });
  assert.ok(html.includes("PDF decisions"));
  assert.ok(html.includes("approved the suggestion"));
  assert.ok(html.includes("&lt;note&gt;"));
  assert.ok(html.includes("&lt;b&gt;old&lt;/b&gt;"));
  assert.ok(!html.includes("<b>old</b>"));
  assert.ok(html.includes("This report prepared: 2026-11-19T12:00:00.000Z"));
  assert.ok(html.includes("not a conformance claim"));
});

test("PDFs that were not analyzed are listed as not tested", () => {
  const html = renderReport(summary([page("/a", [])], { pdfLinks: ["https://example.test/a.pdf"] }));
  assert.ok(html.includes("PDFs found (not tested)"));
  assert.ok(html.includes("a.pdf"));
});

test("platform detection recognizes common government site platforms", () => {
  assert.equal(detectPlatform('<link href="/wp-content/themes/x/style.css">'), "WordPress");
  assert.equal(detectPlatform('<meta name="Generator" content="Drupal 10 (https://www.drupal.org)">'), "Drupal");
  assert.equal(detectPlatform('<a href="/DocumentCenter/View/12/Budget">Budget</a>'), "CivicPlus");
  assert.equal(detectPlatform('<a href="https://www.revize.com">Powered by Revize</a>'), "Revize");
  assert.equal(detectPlatform('<img src="https://static1.squarespace.com/a.png">'), "Squarespace");
  assert.equal(detectPlatform('<img src="https://static.wixstatic.com/a.png">'), "Wix");
  assert.equal(detectPlatform("<html><body>plain</body></html>"), null);
});

test("an embedded govDelivery or Granicus link alone is only a possible platform", () => {
  assert.equal(detectPlatform('<script src="https://content.govdelivery.com/x.js"></script>'), "Granicus (possible)");
  assert.equal(
    detectPlatform('<link href="/wp-content/a.css"><a href="https://public.govdelivery.com/accounts/X">Sign up</a>'),
    "WordPress",
  );
});

test("pickPlatform returns the most common detection", () => {
  assert.equal(pickPlatform([null, "WordPress", "WordPress", "Drupal"]), "WordPress");
  assert.equal(pickPlatform([null, null]), null);
});
