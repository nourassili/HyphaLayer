import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeLink } from "../src/crawl.ts";
import { groupFindings, htmlSignature, normalizeTarget } from "../src/group.ts";
import { escapeHtml, renderReport } from "../src/report.ts";
import type { PageResult, Violation } from "../src/types.ts";

function violation(
  ruleId: string,
  target: string,
  impact: Violation["impact"] = "serious",
  landmark: Violation["landmark"] = null,
  html = "<x>",
): Violation {
  return {
    ruleId,
    impact,
    help: `${ruleId} help`,
    helpUrl: `https://example.test/${ruleId}`,
    target,
    html,
    landmark,
  };
}

function page(url: string, violations: Violation[]): PageResult {
  return { url, title: url, lang: "en", platform: null, pdfLinks: [], violations };
}

test("same rule and target across pages collapses into one finding", () => {
  const nav = violation("button-name", "#menu");
  const findings = groupFindings([page("/a", [nav]), page("/b", [nav]), page("/c", [nav])]);
  assert.equal(findings.length, 1);
  assert.deepEqual(findings[0].pages, ["/a", "/b", "/c"]);
});

test("sitewide when on at least half the pages, otherwise page content", () => {
  const shared = violation("button-name", "#menu");
  const once = violation("image-alt", "#hero");
  const pages = [page("/a", [shared, once]), page("/b", [shared]), page("/c", [shared]), page("/d", [])];
  const byRule = Object.fromEntries(groupFindings(pages).map((f) => [f.ruleId, f]));
  assert.equal(byRule["button-name"].scope, "sitewide"); // 3 of 4
  assert.equal(byRule["image-alt"].scope, "page"); // 1 of 4

  const half = groupFindings([page("/a", [once]), page("/b", [])]);
  assert.equal(half[0].scope, "sitewide"); // exactly half counts
});

test("a single scanned page never reports sitewide", () => {
  const findings = groupFindings([page("/only", [violation("image-alt", "#hero")])]);
  assert.equal(findings[0].scope, "page");
});

test("the same selector counts once per page and findings sort by impact", () => {
  const dup = violation("link-name", "a.x", "minor");
  const bad = violation("image-alt", "#hero", "critical");
  const findings = groupFindings([page("/a", [dup, dup, bad])]);
  assert.equal(findings.find((f) => f.ruleId === "link-name")!.pages.length, 1);
  assert.equal(findings[0].impact, "critical");
});

test("normalizeTarget strips position-only pseudo-classes", () => {
  assert.equal(
    normalizeTarget(".col:nth-child(2) > .list-group-item:nth-child(10) > a[aria-label=\"New Window\"]"),
    ".col > .list-group-item > a[aria-label=\"New Window\"]",
  );
  assert.equal(normalizeTarget("ul > li:first-child > a:last-of-type"), "ul > li > a");
  assert.equal(normalizeTarget("li:nth-last-child(2n+1) a"), "li a");
  assert.equal(normalizeTarget("a:not(.x)"), "a:not(.x)");
});

test("htmlSignature ignores hrefs, ids, text and sorts classes", () => {
  const a = htmlSignature('<a class="text-dark b" href="/one" id="x" onclick="go()">One</a>');
  const b = htmlSignature("<a href='/two' class='b  text-dark'>Two, longer text</a>");
  assert.equal(a.replace("|onclick", ""), b);
  assert.equal(b, "a|class=b.text-dark");
  assert.notEqual(htmlSignature('<a class="icon" href="/x">'), htmlSignature('<a class="other" href="/x">'));
  assert.notEqual(htmlSignature('<a aria-label="New Window">'), htmlSignature("<a>"));
  assert.equal(htmlSignature('<img src="data:image/gif;base64,AAA=" id="hero">'), "img|");
  assert.equal(htmlSignature('<a class="trunc" href="/very/long/url'), "a|class=trunc");
});

test("the same component with different hrefs and selectors collapses into one finding", () => {
  const links = ["a[href$=\"x\"]", "p > a[href$=\"y\"][title=\"Link to Y\"]", "p > a"].map((target, i) =>
    violation("link-in-text-block", target, "serious", "main", `<a class="text-dark" href="/${i}" title="t${i}">Link ${i}</a>`),
  );
  const other = violation("link-in-text-block", "a.btn", "serious", "main", '<a class="btn" href="/z">Z</a>');
  const findings = groupFindings([page("/a", links), page("/b", [other])]);
  assert.equal(findings.length, 2);
  const merged = findings.find((f) => f.instances === 3)!;
  assert.deepEqual(merged.pages, ["/a"]);
  assert.equal(merged.examples.length, 3);
});

test("the same markup in different regions or under different rules stays separate", () => {
  const html = '<a class="icon" href="/x"></a>';
  const findings = groupFindings([
    page("/a", [
      violation("link-name", "footer a", "serious", "footer", html),
      violation("link-name", "main a", "serious", "main", html),
      violation("button-name", "footer a", "serious", "footer", html),
    ]),
  ]);
  assert.equal(findings.length, 3);
});

test("examples are capped", () => {
  const many = Array.from({ length: 20 }, (_, i) => violation("image-alt", `img:nth-child(${i})`));
  assert.equal(groupFindings([page("/a", many)])[0].examples.length, 5);
  assert.equal(groupFindings([page("/a", many)])[0].instances, 20);
});

test("the same component at different list positions collapses into one finding", () => {
  const items = [1, 2, 3].map((n) => violation("link-name", `ul > li:nth-child(${n}) > a`));
  const findings = groupFindings([page("/a", items), page("/b", []), page("/c", []), page("/d", [])]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].instances, 3);
  assert.equal(findings[0].pages.length, 1);
  assert.equal(findings[0].target, "ul > li > a");
});

test("instances count elements while pages count pages", () => {
  const v = violation("link-name", "footer a");
  const findings = groupFindings([page("/a", [v, v]), page("/b", [v]), page("/c", [])]);
  assert.equal(findings[0].instances, 3);
  assert.deepEqual(findings[0].pages, ["/a", "/b"]);
});

test("header, nav and footer findings on two pages are sitewide even below half the pages", () => {
  const inNav = violation("link-name", "nav a", "serious", "nav");
  const inMain = violation("image-alt", "main img", "serious", "main");
  const pages = [
    page("/a", [inNav, inMain]),
    page("/b", [inNav, inMain]),
    page("/c", []),
    page("/d", []),
    page("/e", []),
    page("/f", []),
  ];
  const byRule = Object.fromEntries(groupFindings(pages).map((f) => [f.ruleId, f]));
  assert.equal(byRule["link-name"].scope, "sitewide"); // 2 of 6, but in the nav
  assert.equal(byRule["link-name"].landmark, "nav");
  assert.equal(byRule["image-alt"].scope, "page"); // 2 of 6 in main content

  const once = groupFindings([page("/a", [inNav]), page("/b", []), page("/c", []), page("/d", [])]);
  assert.equal(once[0].scope, "page"); // template region but only one page
});

test("link normalization drops hashes, other origins, non-http, and index.html duplicates", () => {
  const origin = "https://city.example";
  const base = "https://city.example/a/";
  assert.equal(normalizeLink("/news#top", base, origin), "https://city.example/news");
  assert.equal(normalizeLink("/index.html", base, origin), "https://city.example/");
  assert.equal(normalizeLink("https://other.example/", base, origin), null);
  assert.equal(normalizeLink("mailto:a@b.c", base, origin), null);
  assert.equal(normalizeLink("tel:5055550100", base, origin), null);
});

test("report escapes site-derived HTML", () => {
  assert.equal(escapeHtml(`<img onerror="x">`), "&lt;img onerror=&quot;x&quot;&gt;");
  const hostile = { ...violation("image-alt", "#hero"), html: "<script>alert(1)</script>" };
  const pages = [page("/a", [hostile]), page("/b", [])];
  const html = renderReport({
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
  });
  assert.ok(!html.includes("<script>alert(1)"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
});
