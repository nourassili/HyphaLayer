import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { EXTRACTION_SCHEMA_VERSION } from "@hyphalayer/types";
import {
  attachRenders,
  extractDocument,
  loadPdf,
  metadataFindings,
  normalizeLanguage,
  parsePdfDate,
  readRawMetadata,
  normalizeMetadata,
  readStructureTree,
  renderPages,
  resolveStructureText,
  sampleText,
  selectPagesToRender,
} from "../src/index.ts";
import { blankPdf, mixedPdf, taggedPdf } from "./fixtures.ts";

test("normalizeLanguage cleans case and separators and rejects non-tags", () => {
  assert.equal(normalizeLanguage("en-us"), "en-US");
  assert.equal(normalizeLanguage(" EN_gb "), "en-GB");
  assert.equal(normalizeLanguage("zh-hant-TW"), "zh-Hant-TW");
  assert.equal(normalizeLanguage("fr"), "fr");
  assert.equal(normalizeLanguage(""), null);
  assert.equal(normalizeLanguage("English"), null);
  assert.equal(normalizeLanguage(null), null);
});

test("parsePdfDate handles full, partial, offset and malformed dates", () => {
  assert.equal(parsePdfDate("D:20240131120000Z"), "2024-01-31T12:00:00.000Z");
  assert.equal(parsePdfDate("D:20240131120000+05'30'"), "2024-01-31T06:30:00.000Z");
  assert.equal(parsePdfDate("D:2024"), "2024-01-01T00:00:00.000Z");
  assert.equal(parsePdfDate("not a date"), null);
  assert.equal(parsePdfDate(undefined), null);
});

test("metadata keeps the raw values and a normalized copy", async () => {
  const bytes = await taggedPdf({ title: "  Council Agenda ", lang: "en_us" });
  const doc = await loadPdf(bytes);
  const raw = readRawMetadata(doc, bytes);
  const meta = normalizeMetadata(doc, raw);
  assert.equal(raw.info.Title, "  Council Agenda ");
  assert.equal(raw.lang, "en_us");
  assert.match(raw.header ?? "", /^%PDF-1\.\d$/);
  assert.equal(meta.title, "Council Agenda");
  assert.equal(meta.language, "en-US");
  assert.equal(meta.isTagged, true);
  assert.equal(meta.isEncrypted, false);
  assert.equal(meta.pageCount, 2);
  assert.equal(meta.producer, "hyphalayer-test");
  assert.equal(meta.creator, "fixtures");
  assert.match(meta.pdfVersion ?? "", /^1\.\d$/);
  assert.deepEqual(metadataFindings(raw, meta), []);
});

test("a missing title and a missing language are immediate findings", async () => {
  const bytes = await taggedPdf();
  const doc = await loadPdf(bytes);
  const raw = readRawMetadata(doc, bytes);
  const findings = metadataFindings(raw, normalizeMetadata(doc, raw));
  assert.deepEqual(findings.map((f) => f.wcagCriterion).sort(), ["2.4.2", "3.1.1"]);
  assert.ok(findings.every((f) => f.dimension === "documentMetadata"));
});

test("a language that is not a valid tag counts as missing and keeps the raw value as evidence", async () => {
  const bytes = await taggedPdf({ title: "Agenda", lang: "English" });
  const doc = await loadPdf(bytes);
  const raw = readRawMetadata(doc, bytes);
  const [finding] = metadataFindings(raw, normalizeMetadata(doc, raw));
  assert.equal(finding.wcagCriterion, "3.1.1");
  assert.deepEqual(finding.evidence, { rawLang: "English" });
});

test("structure tree gives pages, alt text, boxes, captions and header cells", async () => {
  const bytes = await taggedPdf();
  const tree = readStructureTree(await loadPdf(bytes));
  assert.equal(tree.hasStructTree, true);
  assert.equal(tree.truncated, false);

  // A custom tag mapped to H1 through /RoleMap is still a heading.
  assert.equal(tree.headings.length, 1);
  assert.equal(tree.headings[0].level, 1);
  assert.equal(tree.headings[0].page, 1);

  assert.equal(tree.figures.length, 2);
  const [withAlt, bare] = tree.figures;
  assert.equal(withAlt.alt, "Bar chart of the budget by year");
  assert.equal(withAlt.page, 2);
  assert.deepEqual(withAlt.bbox, { x0: 50, y0: 100, x1: 450, y1: 350 }); // corners given in any order
  assert.equal(bare.alt, null);
  assert.equal(bare.bbox, null);
  assert.equal(bare.caption, null);

  assert.equal(tree.tables.length, 1);
  assert.equal(tree.tables[0].headerCells, 2);
  assert.equal(tree.tables[0].page, 2);

  // Positions follow document order.
  const positions = [...tree.headings, ...tree.figures, ...tree.tables].map((e) => e.position).sort((a, b) => a - b);
  assert.deepEqual(positions, [0, 1, 2, 3]);
});

test("heading and caption text that lives in page content is resolved through its MCID", async () => {
  const bytes = await taggedPdf();
  const tree = readStructureTree(await loadPdf(bytes));
  assert.equal(tree.headings[0].text, null);
  assert.deepEqual(await resolveStructureText(tree, bytes), []);
  assert.equal(tree.headings[0].text, "Annual Report");
  assert.equal(tree.figures[0].caption, "Figure 1: Budget by year");
  // The caption sits between the two figures but belongs to only one of them.
  assert.equal(tree.figures[1].caption, null);
});

test("a cyclic structure tree ends instead of hanging", async () => {
  const tree = readStructureTree(await loadPdf(await taggedPdf({ cycle: true })));
  assert.equal(tree.hasStructTree, true);
  assert.ok(tree.headings.length >= 1);
});

test("the node limit stops the walk and says so", async () => {
  const tree = readStructureTree(await loadPdf(await taggedPdf()), { maxNodes: 3, maxDepth: 40 });
  assert.equal(tree.truncated, true);
});

test("an untagged file has an empty structure", async () => {
  const tree = readStructureTree(await loadPdf(await blankPdf()));
  assert.equal(tree.hasStructTree, false);
  assert.deepEqual([tree.headings, tree.figures, tree.tables], [[], [], []]);
});

test("text sampling counts characters per page and marks scanned pages", async () => {
  const mixed = await sampleText(await mixedPdf());
  assert.equal(mixed.hasText, true);
  assert.match(mixed.sample, /city council/);
  assert.deepEqual(mixed.pages.map((p) => p.isScanned), [false, true]);
  assert.ok(mixed.pages[0].charCount > 25);
  assert.equal(mixed.pages[1].charCount, 0);

  const scan = await sampleText(await blankPdf(5));
  assert.equal(scan.hasText, false);
  assert.equal(scan.sample, "");
  assert.equal(scan.pages.length, 3); // only the first three pages are sampled
});

test("the text sample is capped", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage();
  for (let i = 0; i < 40; i++) page.drawText("lorem ipsum dolor sit amet ".repeat(8) + i, { x: 10, y: 800 - i * 18, size: 8 });
  const { sample } = await sampleText(await doc.save());
  assert.ok(sample.length <= 4_000 && sample.length > 3_000, `sample length ${sample.length}`);
});

test("pages to render: page 1 always, figure and table pages, capped", () => {
  const pages = [
    { page: 1, hasFigure: false, hasTable: false },
    { page: 4, hasFigure: true, hasTable: false },
    { page: 9, hasFigure: false, hasTable: true },
  ];
  assert.deepEqual(selectPagesToRender(pages), { pages: [1, 4, 9], skipped: 0 });
  assert.deepEqual(selectPagesToRender([{ page: 7, hasFigure: true, hasTable: false }]), { pages: [1, 7], skipped: 0 });
  assert.deepEqual(selectPagesToRender(pages, 2), { pages: [1, 4], skipped: 1 });
});

test("extractDocument returns one versioned, JSON-safe payload", async () => {
  const payload = await extractDocument(await taggedPdf({ title: "Agenda" }), { now: new Date("2026-01-01T00:00:00Z") });
  assert.equal(payload.schemaVersion, EXTRACTION_SCHEMA_VERSION);
  assert.equal(payload.extractedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(payload.metadata.normalized.title, "Agenda");
  assert.equal(payload.structure.headings[0].text, "Annual Report");
  assert.equal(payload.structure.figures[0].caption, "Figure 1: Budget by year");
  assert.equal(payload.text.isScanned, false);
  assert.match(payload.text.sample, /Annual Report/);
  assert.deepEqual(payload.immediateFindings.map((f) => f.wcagCriterion), ["3.1.1"]);
  assert.deepEqual(payload.pages.map((p) => [p.page, p.hasFigure, p.hasTable]), [[1, false, false], [2, true, true]]);
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload);
  assert.equal(payload.pages.every((p) => p.render === null), true);
});

test("a scan is flagged as scanned and still gets page 1 listed", async () => {
  const payload = await extractDocument(await blankPdf(4));
  assert.equal(payload.text.isScanned, true);
  assert.equal(payload.structure.hasStructTree, false);
  assert.deepEqual(payload.pages.map((p) => p.page), [1, 2, 3]);
  assert.ok(payload.pages.every((p) => p.isScanned === true));
});

test("extraction throws on a file that is not a PDF", async () => {
  await assert.rejects(extractDocument(new TextEncoder().encode("this is not a pdf at all")));
});

test("attachRenders records storage keys without changing the input", async () => {
  const payload = await extractDocument(await taggedPdf());
  const next = attachRenders(payload, [{ page: 1, storageKey: "renders/a/p1.png", widthPx: 10, heightPx: 20 }], ["w"]);
  assert.deepEqual(next.pages[0].render, { storageKey: "renders/a/p1.png", widthPx: 10, heightPx: 20 });
  assert.equal(next.pages[1].render, null);
  assert.equal(payload.pages[0].render, null);
  assert.deepEqual(next.warnings.slice(-1), ["w"]);
});

test("renderPages draws PNGs with pdf.js and skips pages that do not exist", { timeout: 90_000 }, async () => {
  const { rendered, warnings } = await renderPages(await taggedPdf(), [1, 2, 99]);
  assert.deepEqual(warnings, []);
  assert.deepEqual(rendered.map((r) => r.page), [1, 2]);
  for (const r of rendered) {
    assert.deepEqual([...r.png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // PNG signature
    // A4 (595 x 842 pt) at scale 1.5
    assert.equal(r.widthPx, 893);
    assert.equal(r.heightPx, 1263);
    assert.equal(r.png.readUInt32BE(16), r.widthPx);
  }
  assert.ok(rendered[0].png.length > 1_000, "page with text should not be an empty image");
});
