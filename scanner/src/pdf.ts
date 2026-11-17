import type { APIRequestContext } from "playwright";
import { PDFBool, PDFDict, PDFDocument, PDFName, PDFString, PDFHexString } from "pdf-lib";
import type { PdfHint, PdfResult } from "./types.ts";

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
  return null;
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
