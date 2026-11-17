import assert from "node:assert/strict";
import { test } from "node:test";
import { compareScans, parseScan, serializeScan } from "../src/compare.ts";
import { groupFindings } from "../src/group.ts";
import { renderReport } from "../src/report.ts";
import { isKeyPage, parseSitemap, sitemapsFromRobots } from "../src/sitemap.ts";
import type { PageResult, ScanSummary, Violation } from "../src/types.ts";

function v(ruleId: string, html: string, landmark: Violation["landmark"] = null): Violation {
  return { ruleId, impact: "serious", help: `${ruleId} help`, helpUrl: "https://example.test/h", target: ruleId, html, landmark };
}

const page = (url: string, violations: Violation[]): PageResult => ({
  url,
  title: url,
  lang: "en",
  platform: null,
  pdfLinks: [],
  violations,
});

function scan(pages: PageResult[], pdfLinks: string[] = [], scannedAt = "2026-11-01T00:00:00.000Z"): ScanSummary {
  return {
    startUrl: "https://example.test/",
    scannedAt,
    pages,
    skipped: [],
    platform: null,
    pdfLinks,
    pdfsInspected: false,
    pdfs: [],
    pdfsNotInspected: 0,
    findings: groupFindings(pages),
  };
}

const menu = v("button-name", '<button class="menu"></button>', "nav");
const hero = v("image-alt", '<img class="hero">', "main");
const logo = v("image-alt", '<img class="logo">', "header");

test("compare finds new, fixed and unchanged findings", () => {
  const before = scan([page("/a", [menu, hero]), page("/b", [menu])]);
  const after = scan([page("/a", [menu, logo]), page("/b", [menu])]);
  const c = compareScans(before, after);
  assert.deepEqual(c.added.map((f) => f.ruleId), ["image-alt"]); // logo is new
  assert.deepEqual(c.fixed.map((f) => f.key), [before.findings.find((f) => f.landmark === "main")!.key]); // hero is gone
  assert.deepEqual(c.unchanged.map((f) => f.ruleId), ["button-name"]);
  assert.equal(c.coverageDiffers, false);
});

test("a finding on a page that was not scanned again is not called fixed", () => {
  const before = scan([page("/a", [hero]), page("/b", [])]);
  const after = scan([page("/b", [])]);
  const c = compareScans(before, after);
  assert.equal(c.fixed.length, 0);
  assert.equal(c.notRechecked.length, 1);
  assert.equal(c.coverageDiffers, true);
});

test("the same problem keeps its key when the first instance changes", () => {
  const before = scan([page("/a", [v("image-alt", '<img class="hero" src="/1.png">', "main")])]);
  const after = scan([page("/z", [v("image-alt", '<img class="hero" src="/2.png" id="x">', "main")])]);
  assert.equal(before.findings[0].key, after.findings[0].key);
});

test("compare reports new PDFs and ones no longer linked", () => {
  const c = compareScans(scan([], ["/a.pdf", "/b.pdf"]), scan([], ["/b.pdf", "/c.pdf"]));
  assert.deepEqual(c.newPdfs, ["/c.pdf"]);
  assert.deepEqual(c.removedPdfs, ["/a.pdf"]);
});

test("saved scans round-trip and bad files give a clear error", () => {
  const s = scan([page("/a", [menu])], ["/a.pdf"]);
  const back = parseScan(serializeScan(s));
  assert.deepEqual(back.findings, s.findings);
  assert.deepEqual(back.pdfLinks, ["/a.pdf"]);
  assert.throws(() => parseScan("nope"), /not valid JSON/);
  assert.throws(() => parseScan("{}"), /not a saved scan/);
  assert.throws(() => parseScan(JSON.stringify({ version: 99, summary: s })), /version 99/);
  assert.throws(() => parseScan(JSON.stringify({ version: 1, summary: { pages: [] } })), /missing/);
});

test("the report shows the comparison section and escapes its text", () => {
  const evil = v("image-alt", '<img class="<script>">', "main");
  const before = scan([page("/a", [menu])]);
  const after = scan([page("/a", [menu, { ...evil, target: "<script>x</script>" }])], ["/new.pdf"]);
  const html = renderReport(after, { comparison: compareScans(before, after) });
  assert.ok(html.includes("Since last scan"));
  assert.ok(html.includes("<strong>1 new</strong>"));
  assert.ok(html.includes("New PDFs"));
  assert.ok(!html.includes("<script>x</script>"));
  assert.ok(!renderReport(after).includes("Since last scan"));
});

test("parseSitemap reads pages and nested sitemaps and decodes entities", () => {
  const xml = `<?xml version="1.0"?><urlset>
    <url><loc>https://c.gov/a?x=1&amp;y=2</loc><lastmod>2026-01-01</lastmod></url>
    <url><loc><![CDATA[https://c.gov/b]]></loc></url></urlset>`;
  assert.deepEqual(parseSitemap(xml).urls, ["https://c.gov/a?x=1&y=2", "https://c.gov/b"]);
  const index = `<sitemapindex><sitemap><loc>https://c.gov/s1.xml</loc></sitemap></sitemapindex>`;
  assert.deepEqual(parseSitemap(index), { urls: [], sitemaps: ["https://c.gov/s1.xml"] });
  assert.deepEqual(parseSitemap("garbage"), { urls: [], sitemaps: [] });
});

test("robots.txt sitemap lines and key page detection", () => {
  assert.deepEqual(sitemapsFromRobots("User-agent: *\nDisallow: /x\nSitemap: https://c.gov/sm.xml\nsitemap:https://c.gov/2.xml"), [
    "https://c.gov/sm.xml",
    "https://c.gov/2.xml",
  ]);
  assert.equal(isKeyPage("https://c.gov/pay-your-bill"), true);
  assert.equal(isKeyPage("https://c.gov/building-permits"), true);
  assert.equal(isKeyPage("https://c.gov/city-council/meeting-agendas"), true);
  assert.equal(isKeyPage("https://c.gov/history-of-the-city"), false);
});
