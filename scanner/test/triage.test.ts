import assert from "node:assert/strict";
import test from "node:test";
import { renderReport } from "../src/report.ts";
import {
  classifyUse,
  complianceDateFor,
  linkedFromPages,
  looksLikeService,
  parseComplianceDate,
  withUse,
} from "../src/triage.ts";
import type { PageResult, PdfResult, ScanSummary } from "../src/types.ts";

const DATE = "2027-04-26";
const page = (path: string, pdfLinks: string[]) => ({ url: `https://town.test${path}`, pdfLinks }) as PageResult;

test("population picks the compliance date", () => {
  assert.equal(complianceDateFor(50_000), "2027-04-26");
  assert.equal(complianceDateFor(120_000), "2027-04-26");
  assert.equal(complianceDateFor(49_999), "2028-04-26");
  assert.equal(complianceDateFor(0), "2028-04-26");
});

test("compliance dates must be real YYYY-MM-DD dates", () => {
  assert.equal(parseComplianceDate("2028-04-26"), "2028-04-26");
  assert.equal(parseComplianceDate("2028-02-31"), null);
  assert.equal(parseComplianceDate("04/26/2028"), null);
  assert.equal(parseComplianceDate("soon"), null);
});

test("service words match whole words only", () => {
  assert.equal(looksLikeService("https://town.test/permits/apply"), true);
  assert.equal(looksLikeService("https://town.test/Pay-Your-Bill"), true);
  assert.equal(looksLikeService("https://town.test/docs/building_permit_form.pdf"), true);
  assert.equal(looksLikeService("https://town.test/government/information"), false); // "form" inside a word
  assert.equal(looksLikeService("https://town.test/meetings/2019/agenda.pdf"), false);
  // A generic /services/ section (common on Revize and similar) is not enough on its own.
  assert.equal(looksLikeService("https://town.test/services/index.php"), false);
  assert.equal(looksLikeService("https://town.test/services/planning_development/ulurp.php"), false);
  assert.equal(looksLikeService("https://town.test/services/health_human_services/index.php"), false);
});

test("a PDF linked from a transactional page is likely still in use, even when it is old", () => {
  const r = classifyUse({ url: "https://town.test/docs/a.pdf", modified: "2015-01-01T00:00:00.000Z" }, ["https://town.test/permits"], DATE);
  assert.equal(r.use, "in-use");
  assert.match(r.reason, /\/permits/);
});

test("a PDF linked only from a generic /services/ page is judged by its date, not flagged in-use", () => {
  const r = classifyUse(
    { url: "https://town.test/docs/bylaws.pdf", modified: "2019-05-01T00:00:00.000Z" },
    ["https://town.test/services/planning_development/ulurp.php"],
    DATE,
  );
  assert.equal(r.use, "pre-deadline");
  assert.match(r.reason, /not linked from a service page/);
});

test("a form-like file name counts as in use even with no linking page", () => {
  const r = classifyUse({ url: "https://town.test/docs/dog-license-application.pdf", modified: "2015-01-01T00:00:00.000Z" }, [], DATE);
  assert.equal(r.use, "in-use");
});

test("an old PDF only linked from meeting pages is a possible archive candidate", () => {
  const r = classifyUse({ url: "https://town.test/docs/agenda.pdf", modified: "2019-05-01T00:00:00.000Z" }, ["https://town.test/meetings"], DATE);
  assert.equal(r.use, "pre-deadline");
  assert.match(r.reason, /before 2027-04-26/);
});

test("the deadline itself counts as after, and a missing date is unknown", () => {
  const url = "https://town.test/docs/x.pdf";
  assert.equal(classifyUse({ url, modified: "2027-04-26T00:00:00.000Z" }, [], DATE).use, "after-deadline");
  assert.equal(classifyUse({ url, modified: "2027-04-25T23:59:59.000Z" }, [], DATE).use, "pre-deadline");
  assert.equal(classifyUse({ url, modified: null }, [], DATE).use, "unknown");
  assert.equal(classifyUse({ url, modified: "not a date" }, [], DATE).use, "unknown");
});

test("the same file is judged against whichever date was given", () => {
  const p = { url: "https://town.test/docs/x.pdf", modified: "2027-09-01T00:00:00.000Z" };
  assert.equal(classifyUse(p, [], "2027-04-26").use, "after-deadline");
  assert.equal(classifyUse(p, [], "2028-04-26").use, "pre-deadline");
});

test("withUse finds the linking pages and leaves the input alone", () => {
  const agenda = "https://town.test/docs/agenda.pdf";
  const pages = [page("/meetings", [agenda]), page("/pay-a-bill", [agenda]), page("/about", [])];
  assert.deepEqual(linkedFromPages(agenda, pages), ["https://town.test/meetings", "https://town.test/pay-a-bill"]);

  const input: PdfResult[] = [{ url: agenda, hint: "verify", modified: "2019-05-01T00:00:00.000Z" }];
  const [out] = withUse(input, pages, DATE);
  assert.equal(out.use, "in-use");
  assert.equal(out.linkedFrom?.length, 2);
  assert.equal(input[0].use, undefined);
});

test("the report shows the compliance date, counts by hint and a reason per file", () => {
  const pdfs = withUse(
    [
      { url: "https://town.test/docs/agenda.pdf", hint: "verify", modified: "2019-05-01T00:00:00.000Z" },
      { url: "https://town.test/docs/form.pdf", hint: "untagged", modified: "2024-01-01T00:00:00.000Z" },
    ],
    [page("/meetings", ["https://town.test/docs/agenda.pdf"])],
    DATE,
  );
  const summary = {
    startUrl: "https://town.test/",
    scannedAt: "2026-11-18T00:00:00.000Z",
    pages: [page("/meetings", ["https://town.test/docs/agenda.pdf"])],
    skipped: [],
    platform: null,
    pdfLinks: pdfs.map((p) => p.url),
    pdfsInspected: true,
    pdfs,
    pdfsNotInspected: 0,
    complianceDate: DATE,
    findings: [],
  } as unknown as ScanSummary;
  const html = renderReport(summary);
  assert.ok(html.includes("compliance date of 2027-04-26"));
  assert.ok(html.includes("1 likely still in use"));
  assert.ok(html.includes("1 dated before it"));
  assert.ok(html.includes("Possible archive candidate"));
  assert.ok(html.includes("the file name looks like a form or application"));
  assert.ok(html.includes("hints, not legal conclusions"));
});
