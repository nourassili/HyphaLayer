import assert from "node:assert/strict";
import test from "node:test";
import { documentId } from "../src/documents.ts";
import type { DocumentRecord } from "../src/documents.ts";
import { groupFindings } from "../src/group.ts";
import { forReport } from "../src/sites.ts";
import type { SiteRecord } from "../src/sites.ts";
import type { Finding, FormSummary, Impact, PageResult, PdfResult, ScanSummary, Violation } from "../src/types.ts";
import {
  buildReportView,
  dropIdDigits,
  groupWebFindings,
  isThirdPartyFrame,
  pdfFolder,
  recheckedBy,
  sitewideHosts,
  unionUsedFor,
  usedForPage,
  worklistToCsv,
} from "../src/worklist.ts";

const S = "https://city.test";

function v(ruleId: string, html: string, extra: Partial<Violation> = {}): Violation {
  return { ruleId, impact: "serious", help: `${ruleId} help`, helpUrl: `https://axe/${ruleId}`, target: "x", html, landmark: "main", ...extra };
}

function page(path: string, violations: Violation[] = [], extra: Partial<PageResult> = {}): PageResult {
  return { url: S + path, title: path, lang: "en", platform: null, pdfLinks: [], violations, ...extra };
}

function summary(pages: PageResult[], extra: Partial<ScanSummary> = {}): ScanSummary {
  return {
    startUrl: S + "/",
    scannedAt: "2026-11-20T12:00:00.000Z",
    pages,
    skipped: [],
    platform: null,
    pdfLinks: [],
    pdfsInspected: true,
    pdfs: [],
    pdfsNotInspected: 0,
    findings: groupFindings(pages),
    ...extra,
  };
}

function site(s: ScanSummary, id = "site1"): SiteRecord {
  return { id, shareToken: "t", startUrl: s.startUrl, startedAt: s.scannedAt, scannedAt: s.scannedAt, summary: forReport(s) };
}

function finding(extra: Partial<Finding>): Finding {
  return {
    key: "k",
    ruleId: "label",
    impact: "serious",
    help: "h",
    helpUrl: "u",
    target: "x",
    html: "<input>",
    landmark: "main",
    pages: [S + "/a"],
    instances: 1,
    examples: [{ page: S + "/a", target: "x", html: "<input>" }],
    scope: "page",
    ...extra,
  };
}

test("selectors that differ only in trailing id digits are one item", () => {
  assert.equal(dropIdDigits("#lib-1 > a"), "#lib- > a");
  assert.equal(dropIdDigits("#lib-12"), "#lib-");
  assert.equal(dropIdDigits(".card #x9.y"), ".card #x.y");

  const a = finding({ key: "k1", target: "#lib-1", html: '<input class="a">', instances: 2 });
  const b = finding({ key: "k2", target: "#lib-3", html: '<input class="b">', instances: 3, impact: "critical" });
  const otherPages = finding({ key: "k3", target: "#lib-4", pages: [S + "/b"] });
  const groups = groupWebFindings([a, b, otherPages]);
  assert.equal(groups.length, 2);
  const merged = groups.find((g) => g.findings.length === 2)!;
  assert.deepEqual(merged.findings.map((f) => f.key).sort(), ["k1", "k2"]);

  const view = buildReportView(site(summary([page("/a"), page("/b")], { findings: [a, b, otherPages] })));
  const item = view.items.find((i) => i.count === 5)!;
  assert.equal(item.severity, "critical", "the highest severity of the merged findings");
  assert.equal(item.rank, "P1");
});

test("page-content link-in-text-block and color-contrast findings merge into one item per rule, sitewide ones stay apart", () => {
  const pages = ["/a", "/b", "/c", "/d"].map((p) => S + p);
  const findings: Finding[] = [
    finding({ key: "c1", ruleId: "color-contrast", target: ".x", pages: [pages[0]], examples: [{ page: pages[0], target: ".x", html: "<p class=x>" }] }),
    finding({ key: "c2", ruleId: "color-contrast", target: ".y", pages: [pages[1]], impact: "critical", examples: [{ page: pages[1], target: ".y", html: "<p class=y>" }] }),
    finding({ key: "c3", ruleId: "color-contrast", target: ".nav", pages, scope: "sitewide", landmark: "nav" }),
    finding({ key: "l1", ruleId: "link-in-text-block", target: "p > a", pages: [pages[0]] }),
    finding({ key: "l2", ruleId: "link-in-text-block", target: "li > a", pages: [pages[2]] }),
  ];
  const view = buildReportView(site(summary(pages.map((u) => page(new URL(u).pathname)), { findings })));
  const contrast = view.items.filter((i) => i.ruleIds.includes("color-contrast"));
  assert.equal(contrast.length, 2);
  const content = contrast.find((i) => i.owner === "content")!;
  assert.equal(content.pages.length, 2);
  assert.equal(content.severity, "critical");
  assert.deepEqual(content.examples.map((e) => e.target).sort(), [".x", ".y"], "every sub-group keeps an example");
  assert.match(content.fix.text, /2 groups/);
  assert.equal(contrast.find((i) => i.owner === "template")!.pages.length, 4);

  const links = view.items.filter((i) => i.ruleIds.includes("link-in-text-block"));
  assert.equal(links.length, 1);
  assert.equal(links[0].count, 2);
  assert.ok(links[0].fix.before && links[0].fix.after, "a generic before/after is honest for this rule");
  assert.deepEqual(links[0].wcag, ["1.4.1"]);
});

test("owner: a cross-site iframe is third-party and not counted, sitewide is template, else content", () => {
  assert.equal(isThirdPartyFrame("https://www.youtube.com", S + "/a"), true);
  assert.equal(isThirdPartyFrame("https://video.city.test", S + "/a"), false, "another host of the same site");
  assert.equal(isThirdPartyFrame(undefined, S + "/a"), false);

  const pages = [page("/a"), page("/b"), page("/c")];
  const findings: Finding[] = [
    finding({
      key: "yt",
      ruleId: "button-name",
      target: "iframe >> button",
      frameOrigin: "https://www.youtube.com",
      examples: [{ page: S + "/a", target: "iframe >> button", html: "<button>", frameOrigin: "https://www.youtube.com" }],
    }),
    finding({ key: "menu", ruleId: "button-name", target: "#menu", pages: pages.map((p) => p.url), scope: "sitewide", landmark: "header" }),
    finding({ key: "img", ruleId: "image-alt", target: "img", html: "<img>" }),
  ];
  const view = buildReportView(site(summary(pages, { findings })));
  const yt = view.items.find((i) => i.owner === "third-party")!;
  assert.equal(yt.status, "excluded");
  assert.match(yt.fix.text, /youtube\.com/);
  assert.equal(yt.fix.before, undefined);
  assert.equal(view.items.at(-1)!.id, yt.id, "not counted items sort last");
  assert.equal(view.items.find((i) => i.ruleIds[0] === "button-name" && i.owner === "template")!.status, "open");
  const img = view.items.find((i) => i.ruleIds[0] === "image-alt")!;
  assert.equal(img.owner, "content");
  assert.deepEqual(img.wcag, ["1.1.1"]);

  // A saved state wins over the not-counted default.
  const kept = buildReportView(site(summary(pages, { findings })), {
    states: new Map([[yt.id, { status: "open" as const, history: [], updatedAt: "x" }]]),
  });
  assert.equal(kept.items.find((i) => i.id === yt.id)!.status, "open");
});

test("examples carry the screenshot, the element box and the page size", () => {
  const box = { x: 10, y: 20, width: 30, height: 40 };
  const p = page("/a", [v("image-alt", '<img src="a.png">', { box })], {
    screenshotKey: "site1/001-a.jpg",
    pageSize: { width: 1280, height: 3000 },
  });
  const noShot = page("/b", [v("label", "<input>", { box })]);
  const view = buildReportView(site(summary([p, noShot])));
  const img = view.items.find((i) => i.ruleIds[0] === "image-alt")!;
  assert.deepEqual(img.examples[0], {
    page: S + "/a",
    target: "x",
    html: '<img src="a.png">',
    screenshotUrl: "/api/shots/site1/001-a.jpg",
    pageSize: { width: 1280, height: 3000 },
    box,
  });
  const label = view.items.find((i) => i.ruleIds[0] === "label")!;
  assert.equal(label.examples[0].screenshotUrl, undefined);
  assert.equal(label.examples[0].box, undefined, "a box without a screenshot is no use");
});

function pdf(path: string, hint: PdfResult["hint"], use: PdfResult["use"], linkedFrom: string[] = []): PdfResult {
  return { url: S + path, hint, use, linkedFrom, pages: 2 };
}

test("PDFs: in-use files are one item each, archive candidates group by folder, unreadable files form one group", () => {
  const pdfs = [
    pdf("/forms/permit.pdf", "untagged", "in-use", [S + "/permits"]),
    pdf("/forms/scan.pdf", "scanned", "in-use"),
    pdf("/forms/locked.pdf", "encrypted", "in-use"),
    pdf("/forms/partial.pdf", "incomplete", "in-use"),
    pdf("/forms/good.pdf", "verify", "in-use"),
    pdf("/media/rfps_docs/a.pdf", "untagged", "pre-deadline"),
    pdf("/media/rfps_docs/b.pdf", "scanned", "pre-deadline"),
    pdf("/media/old/c.pdf", "untagged", "pre-deadline"),
    { url: S + "/gone.pdf", hint: "unreadable", failure: { stage: "fetch", code: "HTTP_ERROR", message: "HTTP 404" } },
    { url: S + "/gone2.pdf", hint: "unreadable" },
  ] as PdfResult[];
  const s = summary([page("/permits")], { pdfs, pdfLinks: pdfs.map((p) => p.url) });
  const docs = [{ id: documentId(S + "/forms/permit.pdf"), url: S + "/forms/permit.pdf", status: "analyzed", hint: "untagged", foundOn: [] } as unknown as DocumentRecord];
  const view = buildReportView(site(s), { documents: docs });
  const items = view.items.filter((i) => i.kind === "pdf");
  const by = (re: RegExp) => items.find((i) => i.pdf!.files.some((f) => re.test(f.url)))!;

  assert.equal(by(/permit/).severity, "critical");
  assert.equal(by(/permit/).pdf!.files[0].documentId, documentId(S + "/forms/permit.pdf"));
  assert.equal(by(/scan\.pdf/).severity, "critical");
  assert.equal(by(/locked/).severity, "critical");
  assert.equal(by(/partial/).severity, "serious");
  assert.equal(by(/good/).severity, "moderate");
  assert.equal(by(/good/).pdf!.files[0].documentId, undefined, "no record, no link");
  assert.match(by(/permit/).title, /permit\.pdf/);
  assert.ok(by(/permit/).pdf!.nextStep.length > 0);

  const rfps = by(/rfps_docs/);
  assert.equal(rfps.count, 2);
  assert.equal(rfps.severity, "minor");
  assert.equal(rfps.rank, "P4");
  assert.match(rfps.title, /2 older PDFs in \/media\/rfps_docs\//);
  assert.notEqual(by(/old\/c/).id, rfps.id);

  const unreadable = by(/gone/);
  assert.equal(unreadable.count, 2);
  assert.equal(unreadable.severity, "moderate");
  assert.equal(items.length, 5 + 2 + 1);

  assert.equal(view.coverage.pdfsFound, 10);
  assert.equal(view.coverage.pdfsAnalyzed, 8);
});

test("a re-scanned document record updates the PDF item", () => {
  const url = S + "/forms/permit.pdf";
  const s = summary([page("/permits")], { pdfs: [pdf("/forms/permit.pdf", "untagged", "in-use")], pdfLinks: [url] });
  const record = { id: documentId(url), url, status: "analyzed", hint: "verify", use: "in-use", foundOn: [] } as unknown as DocumentRecord;
  const before = buildReportView(site(s)).items[0];
  const after = buildReportView(site(s), { documents: [record] }).items[0];
  assert.equal(before.id, after.id);
  assert.equal(after.pdf!.files[0].hint, "verify");
  assert.equal(after.severity, "moderate");
});

test("PDF folders drop trailing number folders so document-center links group together", () => {
  assert.equal(pdfFolder("https://c.gov/DocumentCenter/View/123/Budget"), "https://c.gov/DocumentCenter/View/");
  assert.equal(pdfFolder("https://c.gov/wp-content/uploads/2021/05/a.pdf"), "https://c.gov/wp-content/uploads/");
  assert.equal(pdfFolder("https://c.gov/a.pdf"), "https://c.gov/");
});

test("media: one item per page, captions known for <video>, unknown for hosted players", () => {
  const p = page("/meetings", [], {
    media: [
      { kind: "iframe", src: "https://www.youtube.com/embed/x", provider: "YouTube", title: "Council", captions: "unknown" },
      { kind: "video", src: S + "/clip.mp4", provider: "Video", title: null, captions: "none" },
    ],
  });
  const q = page("/news", [], { media: [{ kind: "video", src: S + "/b.mp4", provider: "Video", title: null, captions: "present" }] });
  const view = buildReportView(site(summary([p, q, page("/plain")])));
  const media = view.items.filter((i) => i.kind === "media");
  assert.equal(media.length, 2);
  const m = media.find((i) => i.pages[0].endsWith("/meetings"))!;
  assert.equal(m.severity, "serious");
  assert.equal(m.count, 2);
  assert.deepEqual(m.media!.embeds.map((e) => e.captions), ["unknown", "none"]);
  assert.match(m.title, /no captions/);
  assert.match(m.fix.text, /Automatic captions do not count/);
  assert.match(m.fix.text, /audio description/);
  assert.deepEqual(m.usedFor, ["meetings"]);
  assert.match(media.find((i) => i.pages[0].endsWith("/news"))!.title, /accurate/);
});

test("used for: page address, title and payment or meeting hosts; sitewide links are ignored", () => {
  assert.deepEqual(usedForPage({ url: S + "/pay-a-bill" }), ["payments"]);
  assert.deepEqual(usedForPage({ url: S + "/utilities", linkHosts: ["ipn.paymentus.com"] }), ["payments"]);
  assert.deepEqual(usedForPage({ url: S + "/x", linkHosts: ["checkout.stripe.com"] }), ["payments"]);
  assert.deepEqual(usedForPage({ url: S + "/building/permits" }), ["applications"]);
  assert.deepEqual(usedForPage({ url: S + "/x", title: "Sign-up for alerts" }), ["applications"]);
  assert.deepEqual(usedForPage({ url: S + "/AgendaCenter" }), ["meetings"]);
  assert.deepEqual(usedForPage({ url: S + "/x", linkHosts: ["cityx.legistar.com"] }), ["meetings"]);
  assert.deepEqual(usedForPage({ url: S + "/report-a-pothole" }), ["contact"]);
  assert.deepEqual(usedForPage({ url: S + "/contact-us" }), ["contact"]);
  assert.deepEqual(usedForPage({ url: S + "/about" }), ["general"]);
  assert.deepEqual(usedForPage({ url: S + "/payroll" }), ["general"], "payroll is not paying a bill");
  assert.deepEqual(usedForPage({ url: S + "/x", linkHosts: ["ipn.paymentus.com"] }, new Set(["ipn.paymentus.com"])), ["general"]);

  assert.deepEqual(unionUsedFor([["general"], ["meetings"], ["payments"]]), ["payments", "meetings"]);
  assert.deepEqual(unionUsedFor([]), ["general"]);

  const many = ["/a", "/b", "/c", "/d"].map((p) => ({ linkHosts: ["ipn.paymentus.com", ...(p === "/a" ? ["x.legistar.com"] : [])] }));
  assert.deepEqual([...sitewideHosts(many)], ["ipn.paymentus.com"]);
  assert.equal(sitewideHosts(many.slice(0, 3)).size, 0, "too few pages to tell");
});

test("an item's used for is the union over its pages; a PDF uses its linking pages and its file name", () => {
  const pages = [page("/pay", [v("label", "<input>")]), page("/council-meetings", [v("label", "<input>")])];
  const view = buildReportView(site(summary(pages, { pdfs: [pdf("/docs/application-form.pdf", "untagged", "in-use", [S + "/council-meetings"])], pdfLinks: [S + "/docs/application-form.pdf"] })));
  assert.deepEqual(view.items.find((i) => i.kind === "web")!.usedFor, ["payments", "meetings"]);
  assert.deepEqual(view.items.find((i) => i.kind === "pdf")!.usedFor, ["applications", "meetings"]);
});

test("item ids are the same scan after scan, and differ by kind", () => {
  const make = (extra: Violation[] = []) =>
    buildReportView(
      site(
        summary([page("/a", [v("image-alt", "<img class=hero>"), ...extra], { media: [{ kind: "video", src: "v", provider: "Video", title: null, captions: "none" }] })], {
          pdfs: [pdf("/f.pdf", "untagged", "in-use")],
          pdfLinks: [S + "/f.pdf"],
        }),
      ),
    ).items.map((i) => i.id);
  const one = make();
  const two = make([v("label", "<input>")]);
  for (const id of one) assert.ok(two.includes(id), "every first-scan item has the same id in the second");
  assert.equal(new Set(two).size, two.length);
  for (const id of two) assert.match(id, /^[a-f0-9]{16}$/);
});

test("coverage comes from the scan", () => {
  const s = summary([page("/a")], { unscanned: 12, skipped: [{ url: S + "/x", reason: "HTTP 404" }], stoppedBy: "time", pdfLinks: [S + "/a.pdf", S + "/b.pdf"] });
  const view = buildReportView(site(s));
  assert.deepEqual(view.coverage, { pagesScanned: 1, pagesNotScanned: 12, pdfsFound: 2, pdfsAnalyzed: 0, skipped: [{ url: S + "/x", reason: "HTTP 404" }], stoppedBy: "time" });
  assert.equal(view.site.complianceDate, "2027-04-26");
});

test("an old saved site without the new fields still builds a view", () => {
  const old = {
    id: "old",
    shareToken: "t",
    startUrl: S + "/",
    startedAt: "2026-01-01T00:00:00.000Z",
    scannedAt: "2026-01-01T00:00:00.000Z",
    summary: {
      startUrl: S + "/",
      scannedAt: "2026-01-01T00:00:00.000Z",
      pages: [{ url: S + "/", title: "Home", lang: "en", platform: null, pdfLinks: [], violations: [] }],
      skipped: [],
      platform: null,
      pdfLinks: [S + "/a.pdf"],
      pdfsInspected: true,
      pdfs: [{ url: S + "/a.pdf", hint: "untagged", archiveCandidate: true }],
      pdfsNotInspected: 0,
      findings: [
        {
          key: "k",
          ruleId: "link-name",
          impact: "serious" as Impact,
          help: "Links must have discernible text",
          helpUrl: "u",
          target: "a",
          html: "<a>",
          landmark: "footer",
          pages: [S + "/"],
          instances: 1,
          examples: [{ page: S + "/", target: "a", html: "<a>" }],
          scope: "page",
        },
      ],
    },
  } as SiteRecord;
  const view = buildReportView(old);
  assert.equal(view.items.length, 2);
  assert.equal(view.items[0].title, "Links have no name");
  assert.equal(view.items[1].kind, "pdf");
  assert.equal(view.items[1].severity, "minor", "old archive flag still counts as an archive candidate");
});

test("forReport keeps what the report needs and drops the heavy parts", () => {
  const p = page("/a", [v("label", "<input>", { box: { x: 1, y: 2, width: 3, height: 4 } })], {
    tree: "big tree",
    images: [{ src: "a.png", alt: null }],
    links: [{ name: "Pay", href: "https://ipn.paymentus.com/x" }, { name: "Home", href: "/" }],
    screenshot: "001-a.jpg",
    screenshotKey: "site1/001-a.jpg",
    pageSize: { width: 1280, height: 2000 },
    media: [{ kind: "video", src: "v", provider: "Video", title: null, captions: "none" }],
  });
  const saved = forReport(summary([p]));
  const sp = saved.pages[0];
  assert.equal(sp.tree, undefined);
  assert.equal(sp.images, undefined);
  assert.equal(sp.links, undefined);
  assert.deepEqual(sp.violations, []);
  assert.deepEqual(sp.linkHosts, ["ipn.paymentus.com"]);
  assert.equal(sp.screenshotKey, "site1/001-a.jpg");
  assert.deepEqual(sp.pageSize, { width: 1280, height: 2000 });
  assert.equal(sp.media!.length, 1);
  assert.deepEqual(saved.findings[0].examples[0].box, { x: 1, y: 2, width: 3, height: 4 });
});

test("recheckedBy only counts items the new scan looked at", () => {
  const prev = site(summary([page("/a", [v("label", "<input>")]), page("/b", [v("image-alt", "<img>")])]));
  const items = buildReportView(prev).items;
  const next = site(summary([page("/a")]), "site2");
  const ids = recheckedBy(next, items);
  assert.ok(ids.has(items.find((i) => i.pages[0].endsWith("/a"))!.id));
  assert.ok(!ids.has(items.find((i) => i.pages[0].endsWith("/b"))!.id));
});

test("CSV escapes commas, quotes and new lines", () => {
  const view = buildReportView(site(summary([page("/a", [v("label", "<input>")])])));
  const item = { ...view.items[0], title: 'Say "hi", then\nleave' };
  const csv = worklistToCsv([item]);
  const [header, row] = csv.split("\n", 2);
  assert.equal(header, "rank,severity,kind,title,status,owner,used for,count,pages,wcag,fix,id");
  assert.ok(row.startsWith('P2,serious,web,"Say ""hi"", then'));
  assert.ok(csv.includes("To do"));
  assert.ok(csv.endsWith("\n"));
});

test("known video and audio hosts are media; other iframes are not", async () => {
  const { mediaProvider, toMedia } = await import("../src/scan.ts");
  assert.equal(mediaProvider("https://www.youtube.com/embed/abc"), "YouTube");
  assert.equal(mediaProvider("https://www.youtube-nocookie.com/embed/abc"), "YouTube");
  assert.equal(mediaProvider("https://player.vimeo.com/video/1"), "Vimeo");
  assert.equal(mediaProvider("https://fast.wistia.net/embed/iframe/x"), "Wistia");
  assert.equal(mediaProvider("https://w.soundcloud.com/player/?url=x"), "SoundCloud");
  assert.equal(mediaProvider("https://city.granicus.com/MediaPlayer.php?view_id=1"), "Granicus");
  assert.equal(mediaProvider("https://city.granicus.com/ViewPublisher.php"), null, "a Granicus agenda list is not a player");
  assert.equal(mediaProvider("https://www.google.com/maps/embed?x"), null);
  assert.equal(mediaProvider("https://www.facebook.com/plugins/like.php"), null);
  assert.equal(mediaProvider("not a url"), null);

  assert.deepEqual(
    toMedia([
      { kind: "iframe", src: "https://www.youtube.com/embed/abc", title: "Council", hasCaptions: false },
      { kind: "iframe", src: "https://maps.example/embed", title: null, hasCaptions: false },
      { kind: "audio", src: S + "/a.mp3", title: null, hasCaptions: false },
    ]),
    [
      { kind: "iframe", src: "https://www.youtube.com/embed/abc", provider: "YouTube", title: "Council", captions: "unknown" },
      { kind: "audio", src: S + "/a.mp3", provider: "Audio", title: null, captions: "none" },
    ],
  );
});

test("screenshots are stored under shots/<siteId>/ and only safe keys are read back", async () => {
  const { MemoryStorage } = await import("../src/storage.ts");
  const { isShotKey, readShot, screenshotSaver } = await import("../src/shots.ts");
  const storage = new MemoryStorage();
  const save = screenshotSaver(storage, "abc123");
  assert.equal(await save("001-home.jpg", new Uint8Array([0xff, 0xd8])), "abc123/001-home.jpg");
  assert.ok(storage.objects.has("shots/abc123/001-home.jpg"));
  const shot = await readShot(storage, "abc123/001-home.jpg");
  assert.equal(shot!.contentType, "image/jpeg");
  assert.equal(await readShot(storage, "abc123/missing.jpg"), null);
  for (const bad of ["../docs/x.jpg", "abc123/../../x.jpg", "abc123/x.pdf", "a/b/c.jpg", "abc123/.jpg"]) assert.equal(isShotKey(bad), false, bad);
});

test("PDF forms: an in-use form with unlabeled fields is critical even when tagged, and says why", () => {
  const form: FormSummary = {
    kind: "pdf",
    fieldCount: 25,
    fields: [],
    issues: [
      { code: "no-label", text: "x", wcag: ["1.3.1", "3.3.2", "4.1.2"], count: 18, fields: ["first_name", "phone"] },
      { code: "tab-order", text: "y", wcag: ["2.4.3"], count: 2, fields: ["page 1", "page 2"] },
    ],
  };
  const tagged = (path: string, use: PdfResult["use"], f?: FormSummary): PdfResult => ({ ...pdf(path, "verify", use), form: f });
  const pdfs = [tagged("/forms/permit-application.pdf", "in-use", form), tagged("/forms/old.pdf", "pre-deadline", form), tagged("/forms/plain.pdf", "in-use")];
  const view = buildReportView(site(summary([page("/permits")], { pdfs, pdfLinks: pdfs.map((p) => p.url) })));
  const items = view.items.filter((i) => i.kind === "pdf");
  const live = items.find((i) => i.pdf!.files[0].url.endsWith("permit-application.pdf"))!;
  assert.equal(live.severity, "critical");
  assert.equal(live.title, "Permit application has 25 fillable fields and 18 have no label");
  assert.match(live.why, /18 of 25 fields have no label/);
  assert.match(live.why, /edit text/);
  assert.match(live.fix.text, /Tooltip/);
  assert.match(live.fix.text, /first_name, phone/);
  assert.match(live.fix.text, /Use Document Structure/);
  assert.equal(live.forms![0], form);
  assert.ok(live.wcag.includes("2.4.3"));

  const old = items.find((i) => i.pdf!.files[0].url.endsWith("old.pdf"))!;
  assert.equal(old.severity, "minor", "a file not in use keeps the archive mapping");
  const plain = items.find((i) => i.pdf!.files[0].url.endsWith("plain.pdf"))!;
  assert.equal(plain.severity, "moderate");
  assert.equal(plain.forms, undefined);

  const onlyTabs = { ...form, issues: [form.issues[1]] };
  const view2 = buildReportView(site(summary([page("/permits")], { pdfs: [tagged("/forms/t.pdf", "in-use", onlyTabs)], pdfLinks: [S + "/forms/t.pdf"] })));
  assert.equal(view2.items.find((i) => i.kind === "pdf")!.severity, "serious");
});
