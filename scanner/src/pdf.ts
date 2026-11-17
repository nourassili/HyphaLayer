import type { APIRequestContext } from "playwright";
import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFName, PDFRef, PDFString, PDFHexString } from "pdf-lib";
import type { PdfHint, PdfResult, PdfStructure } from "./types.ts";

/** Files larger than this are listed but not downloaded. */
export const MAX_PDF_BYTES = 50 * 1024 * 1024;
/** Text is only looked for on the first few pages; that is enough to tell a text PDF from a scan. */
const TEXT_PAGES = 3;
/** How much of that text is kept for a later review step. */
const MAX_TEXT_SAMPLE = 4_000;
/** Fewer non-space characters than this on the sampled pages counts as "no text". */
const MIN_TEXT_CHARS = 25;
/** A file not modified for this long is flagged as a possible archive candidate. */
const ARCHIVE_AGE_YEARS = 3;
const MAX_STRUCT_NODES = 2_000;
const MAX_STRUCT_DEPTH = 12;
const MAX_HEADINGS = 20;

export const PDF_HINT_LABELS: Record<PdfHint, string> = {
  scanned: "Scanned image, needs OCR then tagging",
  untagged: "Untagged, needs remediation",
  incomplete: "Tagged but missing title or language",
  verify: "Tagged, verify by hand",
  encrypted: "Encrypted, check by hand",
  unreadable: "Could not analyze",
};

export interface PdfAnalysis {
  pages: number;
  tagged: boolean;
  title: string | null;
  lang: string | null;
  hasText: boolean;
  /** Text from the first pages, capped. Empty when there is none. */
  textSample: string;
  structure: PdfStructure;
  encrypted: boolean;
  /** ISO date from the PDF's own modification date, if present. */
  modified: string | null;
}

function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

function decodeText(value: unknown): string | null {
  if (value instanceof PDFString || value instanceof PDFHexString) {
    const text = value.decodeText().trim();
    return text || null;
  }
  if (value instanceof PDFName) {
    const text = value.decodeText().replace(/^\//, "").trim();
    return text || null;
  }
  return null;
}

export function emptyStructure(): PdfStructure {
  return { headings: [], tables: 0, headerCells: 0, figures: 0, figuresWithAlt: 0 };
}

/** A short line for the report. Empty structure is still a finding: the file has no headings or figures to read. */
export function structureLabel(s: PdfStructure): string {
  if (s.headings.length === 0 && s.tables === 0 && s.figures === 0) return "No headings, tables, or figures";
  const parts: string[] = [];
  if (s.headings.length) parts.push(s.headings.slice(0, 6).join(", "));
  parts.push(`${s.tables} ${s.tables === 1 ? "table" : "tables"}`);
  if (s.tables > 0 && s.headerCells === 0) parts.push("no header cells");
  const figures = `${s.figures} ${s.figures === 1 ? "figure" : "figures"}`;
  parts.push(s.figures > 0 ? `${figures}, ${s.figuresWithAlt} with alt` : figures);
  return parts.join("; ");
}

/** Walk the structure tree. Stops early on a huge or cyclic tree so one bad file cannot hang the scan. */
export function readStructure(doc: PDFDocument): PdfStructure {
  const acc = emptyStructure();
  const root = safe(() => doc.catalog.lookup(PDFName.of("StructTreeRoot")));
  if (!(root instanceof PDFDict)) return acc;
  walkStruct(root, doc, acc, 0, new Set());
  return acc;
}

function walkStruct(node: unknown, doc: PDFDocument, acc: PdfStructure, depth: number, seen: Set<string>): void {
  if (node == null || depth > MAX_STRUCT_DEPTH || seen.size > MAX_STRUCT_NODES) return;
  if (node instanceof PDFRef) {
    const key = node.toString();
    if (seen.has(key)) return;
    seen.add(key);
    walkStruct(safe(() => doc.context.lookup(node)), doc, acc, depth, seen);
    return;
  }
  if (node instanceof PDFArray) {
    for (let i = 0; i < node.size(); i++) walkStruct(safe(() => node.lookup(i)), doc, acc, depth + 1, seen);
    return;
  }
  if (!(node instanceof PDFDict)) return;
  const type = decodeText(safe(() => node.get(PDFName.of("S"))));
  if (type && /^H[1-6]$/.test(type) && acc.headings.length < MAX_HEADINGS) {
    const text = textOf(doc, safe(() => node.lookup(PDFName.of("ActualText"))));
    acc.headings.push(text ? `${type}: ${text.slice(0, 80)}` : type);
  }
  if (type === "Table") acc.tables++;
  if (type === "TH") acc.headerCells++;
  if (type === "Figure") {
    acc.figures++;
    const alt = textOf(doc, safe(() => node.lookup(PDFName.of("Alt")))) ?? textOf(doc, safe(() => node.lookup(PDFName.of("ActualText"))));
    if (alt) acc.figuresWithAlt++;
  }
  walkStruct(safe(() => node.lookup(PDFName.of("K"))), doc, acc, depth + 1, seen);
}

function textOf(doc: PDFDocument, value: unknown): string | null {
  if (value instanceof PDFRef) return textOf(doc, safe(() => doc.context.lookup(value)));
  return decodeText(value);
}

/** Read structure facts from the document catalog and sample the text of the first pages. */
export async function analyzePdf(bytes: Uint8Array): Promise<PdfAnalysis> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });

  const catalog = doc.catalog;
  const markInfo = catalog.lookupMaybe(PDFName.of("MarkInfo"), PDFDict);
  const marked = markInfo?.lookupMaybe(PDFName.of("Marked"), PDFBool)?.asBoolean() === true;
  const hasStructTree = catalog.has(PDFName.of("StructTreeRoot"));
  // Real-world files often have malformed metadata (pdf-lib throws on a bad date string).
  // That must not hide everything else we learned about the file.
  const lang = safe(() => decodeText(catalog.lookupMaybe(PDFName.of("Lang"), PDFString, PDFHexString)));
  const modified = safe(() => doc.getModificationDate());
  const title = safe(() => doc.getTitle()?.trim() || null);

  const encrypted = doc.isEncrypted;
  const sampled = encrypted ? { hasText: false, sample: "" } : await sampleText(bytes);

  return {
    pages: doc.getPageCount(),
    tagged: marked && hasStructTree,
    title: title ?? null,
    lang: lang ?? null,
    hasText: sampled.hasText,
    textSample: sampled.sample,
    structure: encrypted ? emptyStructure() : readStructure(doc),
    encrypted,
    modified: modified && !Number.isNaN(modified.getTime()) ? modified.toISOString() : null,
  };
}

async function sampleText(bytes: Uint8Array): Promise<{ hasText: boolean; sample: string }> {
  // Loaded on demand: pdf.js is large and only needed when PDFs are inspected.
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // pdf.js takes ownership of the buffer it is given, so hand it a copy.
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  });
  const pdf = await task.promise;
  try {
    let chars = 0;
    const parts: string[] = [];
    let sampleLen = 0;
    const last = Math.min(pdf.numPages, TEXT_PAGES);
    for (let n = 1; n <= last; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (!("str" in item)) continue;
        chars += item.str.replace(/\s+/g, "").length;
        if (sampleLen < MAX_TEXT_SAMPLE) {
          parts.push(item.str);
          sampleLen += item.str.length;
        }
      }
      page.cleanup();
    }
    const sample = parts.join(" ").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_SAMPLE);
    return { hasText: chars >= MIN_TEXT_CHARS, sample };
  } finally {
    await task.destroy();
  }
}

/** First-pass triage from the analysis. Hints only; a person decides what to do with each file. */
export function triage(a: PdfAnalysis): PdfHint {
  if (a.encrypted) return "encrypted";
  if (!a.hasText) return "scanned";
  if (!a.tagged) return "untagged";
  if (!a.title || !a.lang) return "incomplete";
  return "verify";
}

/** True when the date is more than ARCHIVE_AGE_YEARS before `now`. */
export function isOld(iso: string | null | undefined, now: Date = new Date()): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return false;
  const cutoff = new Date(now);
  cutoff.setFullYear(cutoff.getFullYear() - ARCHIVE_AGE_YEARS);
  return t < cutoff.getTime();
}

function lastModifiedHeader(value: string | undefined): string | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function unreadable(url: string, note: string, extra: Partial<PdfResult> = {}): PdfResult {
  return { url, hint: "unreadable", note, ...extra };
}

export interface InspectOptions {
  timeoutMs?: number;
  maxBytes?: number;
  now?: Date;
}

/**
 * Download one PDF and analyze it. Never throws: a file that cannot be
 * fetched or parsed comes back as hint "unreadable" with a note.
 */
export async function inspectPdf(
  url: string,
  request: APIRequestContext,
  opts: InspectOptions = {},
): Promise<PdfResult> {
  const timeout = opts.timeoutMs ?? 30_000;
  const maxBytes = opts.maxBytes ?? MAX_PDF_BYTES;
  let headerModified: string | null = null;

  try {
    // A HEAD request lets an oversized file be skipped before it is downloaded.
    const head = await request.fetch(url, { method: "HEAD", timeout, failOnStatusCode: false }).catch(() => null);
    if (head?.ok()) {
      const length = Number(head.headers()["content-length"]);
      headerModified = lastModifiedHeader(head.headers()["last-modified"]);
      if (Number.isFinite(length) && length > maxBytes) {
        return unreadable(url, `file is ${(length / 1024 / 1024).toFixed(0)} MB, over the ${maxBytes / 1024 / 1024} MB limit`, {
          bytes: length,
          modified: headerModified,
          archiveCandidate: isOld(headerModified, opts.now),
        });
      }
    }

    const res = await request.get(url, { timeout, failOnStatusCode: false });
    if (!res.ok()) return unreadable(url, `HTTP ${res.status()}`);
    headerModified ??= lastModifiedHeader(res.headers()["last-modified"]);
    const body = await res.body();
    if (body.length > maxBytes) {
      return unreadable(url, `file is ${(body.length / 1024 / 1024).toFixed(0)} MB, over the ${maxBytes / 1024 / 1024} MB limit`, {
        bytes: body.length,
      });
    }
    if (!body.subarray(0, 1024).toString("latin1").includes("%PDF-")) {
      return unreadable(url, "response is not a PDF", { bytes: body.length });
    }

    const analysis = await withTimeout(analyzePdf(new Uint8Array(body)), timeout, "analysis timed out");
    const modified = analysis.modified ?? headerModified;
    return {
      url,
      hint: triage(analysis),
      bytes: body.length,
      pages: analysis.pages,
      tagged: analysis.tagged,
      title: analysis.title,
      lang: analysis.lang,
      hasText: analysis.hasText,
      textSample: analysis.textSample,
      structure: analysis.structure,
      modified,
      archiveCandidate: isOld(modified, opts.now),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return unreadable(url, message, { modified: headerModified });
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
