import { errors } from "playwright";
import type { APIRequestContext } from "playwright";
import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFName, PDFRef, PDFString, PDFHexString } from "pdf-lib";
import { readPdfForm } from "./pdfForms.ts";
import type { DocFailure, FormSummary, PdfHint, PdfResult, PdfStructure } from "./types.ts";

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
  /** Fillable fields and what is wrong with them. Undefined when there is no form or it could not be read. */
  form?: FormSummary;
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

/**
 * False for strings that are clearly not text: control characters, the replacement character, or mostly
 * Latin-1 symbols and accented letters (what encrypted bytes look like when read as PDFDocEncoding).
 * Real titles in any script pass, including ones with a few accents.
 */
export function looksLikeText(s: string): boolean {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufffd]/.test(s)) return false;
  const chars = [...s.replace(/\s+/g, "")];
  if (chars.length === 0) return false;
  const latin1 = chars.filter((c) => c >= "\u00a0" && c <= "\u00ff").length;
  return latin1 / chars.length <= 0.3;
}

/** Title or language as text, or null when it is missing or garbage. */
function cleanText(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text && looksLikeText(text) ? text : null;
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
export async function analyzePdf(bytes: Uint8Array, opts: { name?: string } = {}): Promise<PdfAnalysis> {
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
  // In an encrypted file the title and language are encrypted bytes too; reading them gives garbage.
  const sampled = encrypted ? { hasText: false, sample: "" } : await sampleText(bytes);

  const tagged = marked && hasStructTree;
  const form = encrypted ? undefined : readPdfForm(doc, { tagged, textSample: sampled.sample, name: opts.name });

  return {
    pages: doc.getPageCount(),
    tagged,
    title: encrypted ? null : cleanText(title),
    lang: encrypted ? null : cleanText(lang),
    hasText: sampled.hasText,
    textSample: sampled.sample,
    structure: encrypted ? emptyStructure() : readStructure(doc),
    ...(form ? { form } : {}),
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

function unreadable(url: string, failure: DocFailure, extra: Partial<PdfResult> = {}): PdfResult {
  return { url, hint: "unreadable", note: failure.message, failure, ...extra };
}

export interface InspectOptions {
  timeoutMs?: number;
  maxBytes?: number;
  now?: Date;
}

/** What the crawler keeps from a download: the bytes, plus what the server said about them. */
export interface FetchedPdf {
  ok: true;
  bytes: Uint8Array;
  lastModified: string | null;
}

export interface FetchFailed {
  ok: false;
  failure: DocFailure;
  /** Size in bytes when the server reported it or the body arrived. */
  bytes?: number;
  lastModified: string | null;
}

function tooLarge(length: number, maxBytes: number): DocFailure {
  return {
    stage: "fetch",
    code: "TOO_LARGE",
    message: `file is ${(length / 1024 / 1024).toFixed(0)} MB, over the ${maxBytes / 1024 / 1024} MB limit`,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message.split("\n")[0] : String(err);
}

/**
 * Download one PDF without analyzing it. Never throws: a file that cannot be
 * fetched, is too big, or is not a PDF comes back as a typed failure.
 * This is the half of inspection that belongs with the crawler.
 */
export async function fetchPdf(
  url: string,
  request: APIRequestContext,
  opts: Pick<InspectOptions, "timeoutMs" | "maxBytes"> = {},
): Promise<FetchedPdf | FetchFailed> {
  const timeout = opts.timeoutMs ?? 30_000;
  const maxBytes = opts.maxBytes ?? MAX_PDF_BYTES;
  let lastModified: string | null = null;

  try {
    // A HEAD request lets an oversized file be skipped before it is downloaded.
    const head = await request.fetch(url, { method: "HEAD", timeout, failOnStatusCode: false }).catch(() => null);
    if (head?.ok()) {
      const length = Number(head.headers()["content-length"]);
      lastModified = lastModifiedHeader(head.headers()["last-modified"]);
      if (Number.isFinite(length) && length > maxBytes) {
        return { ok: false, failure: tooLarge(length, maxBytes), bytes: length, lastModified };
      }
    }

    const res = await request.get(url, { timeout, failOnStatusCode: false });
    if (!res.ok()) {
      return {
        ok: false,
        failure: { stage: "fetch", code: "HTTP_ERROR", message: `HTTP ${res.status()}`, httpStatus: res.status() },
        lastModified,
      };
    }
    lastModified ??= lastModifiedHeader(res.headers()["last-modified"]);
    const body = await res.body();
    if (body.length > maxBytes) {
      return { ok: false, failure: tooLarge(body.length, maxBytes), bytes: body.length, lastModified };
    }
    if (!body.subarray(0, 1024).toString("latin1").includes("%PDF-")) {
      return {
        ok: false,
        failure: { stage: "fetch", code: "NOT_PDF", message: "response is not a PDF" },
        bytes: body.length,
        lastModified,
      };
    }
    return { ok: true, bytes: new Uint8Array(body), lastModified };
  } catch (err) {
    const message = errorMessage(err);
    const code = err instanceof errors.TimeoutError ? "TIMEOUT" : "NETWORK_ERROR";
    return { ok: false, failure: { stage: "fetch", code, message }, lastModified };
  }
}

/**
 * Analyze bytes already in hand. Needs no browser and no network, so it can
 * run anywhere the bytes can be read. Never throws.
 */
export async function analyzeFetched(
  url: string,
  bytes: Uint8Array,
  lastModified: string | null,
  opts: Pick<InspectOptions, "timeoutMs" | "now"> = {},
): Promise<PdfResult> {
  const timeout = opts.timeoutMs ?? 30_000;
  try {
    const analysis = await withTimeout(analyzePdf(bytes, { name: url }), timeout);
    const modified = analysis.modified ?? lastModified;
    return {
      url,
      hint: triage(analysis),
      bytes: bytes.length,
      pages: analysis.pages,
      tagged: analysis.tagged,
      title: analysis.title,
      lang: analysis.lang,
      hasText: analysis.hasText,
      textSample: analysis.textSample,
      structure: analysis.structure,
      ...(analysis.form ? { form: analysis.form } : {}),
      modified,
      archiveCandidate: isOld(modified, opts.now),
    };
  } catch (err) {
    const message = errorMessage(err);
    const code = err instanceof AnalysisTimeout ? "TIMEOUT" : "PARSE_ERROR";
    return unreadable(url, { stage: "analyze", code, message }, { bytes: bytes.length, modified: lastModified });
  }
}

/** Download one PDF and analyze it: fetchPdf then analyzeFetched. Never throws. */
export async function inspectPdf(
  url: string,
  request: APIRequestContext,
  opts: InspectOptions = {},
): Promise<PdfResult> {
  const fetched = await fetchPdf(url, request, opts);
  if (!fetched.ok) {
    return unreadable(url, fetched.failure, {
      bytes: fetched.bytes,
      modified: fetched.lastModified,
      archiveCandidate: isOld(fetched.lastModified, opts.now),
    });
  }
  return analyzeFetched(url, fetched.bytes, fetched.lastModified, opts);
}

/** Thrown when analysis runs past its time limit. Checked by type, not by message text. */
export class AnalysisTimeout extends Error {
  constructor() {
    super("analysis timed out");
    this.name = "AnalysisTimeout";
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AnalysisTimeout()), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
