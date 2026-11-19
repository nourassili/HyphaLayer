import { PDFHexString, PDFName, PDFString, PDFRef, type PDFDocument } from "pdf-lib";

/** Real-world PDFs have malformed objects; one bad lookup must not hide everything else we learned. */
export function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

/** Decode a PDF string or name. Returns "" for an empty string so callers can tell it from absent. */
export function decodeRaw(value: unknown): string | null {
  if (value instanceof PDFString || value instanceof PDFHexString) return value.decodeText();
  if (value instanceof PDFName) return value.decodeText().replace(/^\//, "");
  return null;
}

export function decodeText(value: unknown): string | null {
  return decodeRaw(value)?.trim() || null;
}

/** Follow a reference, then decode. Returns "" when the string is present but empty. */
export function textOf(doc: PDFDocument, value: unknown): string | null {
  if (value instanceof PDFRef) return textOf(doc, safe(() => doc.context.lookup(value)));
  return decodeRaw(value)?.trim() ?? null;
}

export function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
