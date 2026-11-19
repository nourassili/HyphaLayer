import { PDFBool, PDFDict, PDFName, PDFRef, type PDFDocument } from "pdf-lib";
import type { ImmediateFinding, NormalizedPdfMetadata, RawPdfMetadata } from "@hyphalayer/types";
import { decodeRaw, safe } from "./util.ts";

const INFO_KEYS = ["Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate"];

function lookupDict(doc: PDFDocument, value: unknown): PDFDict | null {
  const v = value instanceof PDFRef ? safe(() => doc.context.lookup(value)) : value;
  return v instanceof PDFDict ? v : null;
}

function infoDict(doc: PDFDocument): PDFDict | null {
  return lookupDict(doc, doc.context.trailerInfo.Info);
}

/** Read metadata exactly as written in the file. Nothing here is cleaned up. */
export function readRawMetadata(doc: PDFDocument, bytes: Uint8Array): RawPdfMetadata {
  const catalog = doc.catalog;
  const info: Record<string, string> = {};
  const dict = infoDict(doc);
  if (dict) {
    for (const key of INFO_KEYS) {
      const value = safe(() => decodeRaw(dict.lookup(PDFName.of(key))));
      if (value !== null && value !== undefined) info[key] = value;
    }
  }
  const markInfo = safe(() => catalog.lookupMaybe(PDFName.of("MarkInfo"), PDFDict));
  const marked = safe(() => markInfo?.lookupMaybe(PDFName.of("Marked"), PDFBool)?.asBoolean()) ?? null;
  const prefs = safe(() => catalog.lookupMaybe(PDFName.of("ViewerPreferences"), PDFDict));
  const displayDocTitle = safe(() => prefs?.lookupMaybe(PDFName.of("DisplayDocTitle"), PDFBool)?.asBoolean()) ?? null;
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  return {
    info,
    lang: safe(() => decodeRaw(catalog.lookup(PDFName.of("Lang")))),
    header: head.match(/%PDF-\d+\.\d+/)?.[0] ?? null,
    catalogVersion: safe(() => decodeRaw(catalog.lookup(PDFName.of("Version")))),
    marked,
    hasStructTreeRoot: catalog.has(PDFName.of("StructTreeRoot")),
    displayDocTitle,
  };
}

/** "en_us" and " EN-us " both become "en-US". Anything that is not a plausible language tag becomes null. */
export function normalizeLanguage(raw: string | null | undefined): string | null {
  const cleaned = raw?.trim().replace(/_/g, "-");
  if (!cleaned || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(cleaned)) return null;
  const [primary, ...rest] = cleaned.split("-");
  return [
    primary.toLowerCase(),
    ...rest.map((part) => {
      if (part.length === 2 && /^[A-Za-z]+$/.test(part)) return part.toUpperCase(); // region
      if (part.length === 4 && /^[A-Za-z]+$/.test(part)) return part[0].toUpperCase() + part.slice(1).toLowerCase(); // script
      return part;
    }),
  ].join("-");
}

/** PDF date strings look like D:20240131120000+05'30'. Parts after the year are optional. Returns ISO or null. */
export function parsePdfDate(raw: string | null | undefined): string | null {
  const m = raw?.trim().match(/^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(Z|[+-]\d{2}(?:'?\d{2}'?)?)?/);
  if (!m) return null;
  const [, y, mo = "01", d = "01", h = "00", mi = "00", s = "00", tz = "Z"] = m;
  let offset = "Z";
  if (tz !== "Z") {
    const digits = tz.replace(/'/g, "");
    offset = `${digits.slice(0, 3)}:${digits.slice(3, 5) || "00"}`;
  }
  const t = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}${offset}`);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function clean(value: string | undefined): string | null {
  return value?.trim() || null;
}

function versionOf(raw: RawPdfMetadata): string | null {
  const header = raw.header?.replace("%PDF-", "") ?? null;
  const catalog = raw.catalogVersion?.trim() || null;
  if (!header) return catalog;
  if (!catalog) return header;
  // A catalog /Version overrides the header only when it is newer.
  return Number.parseFloat(catalog) > Number.parseFloat(header) ? catalog : header;
}

export function normalizeMetadata(doc: PDFDocument, raw: RawPdfMetadata): NormalizedPdfMetadata {
  return {
    title: clean(raw.info.Title),
    author: clean(raw.info.Author),
    language: normalizeLanguage(raw.lang),
    isTagged: raw.marked === true && raw.hasStructTreeRoot,
    isEncrypted: doc.isEncrypted,
    pageCount: doc.getPageCount(),
    pdfVersion: versionOf(raw),
    producer: clean(raw.info.Producer),
    creator: clean(raw.info.Creator),
    createdAt: parsePdfDate(raw.info.CreationDate),
    modifiedAt: parsePdfDate(raw.info.ModDate),
    hasAcroform: doc.catalog.has(PDFName.of("AcroForm")),
  };
}

/** Findings that need no model: WCAG 2.4.2 (page titled) and 3.1.1 (language of page). */
export function metadataFindings(raw: RawPdfMetadata, meta: NormalizedPdfMetadata): ImmediateFinding[] {
  const out: ImmediateFinding[] = [];
  if (!meta.title) {
    out.push({
      dimension: "documentMetadata",
      wcagCriterion: "2.4.2",
      severity: "medium",
      reason: raw.info.Title === undefined ? "The document has no title." : "The document title is empty.",
      recommendation: "Set a descriptive title in the document properties and turn on 'Display document title'.",
      evidence: { rawTitle: raw.info.Title ?? null },
    });
  }
  if (!meta.language) {
    out.push({
      dimension: "documentMetadata",
      wcagCriterion: "3.1.1",
      severity: "high",
      reason: raw.lang === null ? "The document does not declare a language." : `The declared language "${raw.lang}" is not a valid language tag.`,
      recommendation: "Set the document language (for example en-US) so screen readers use the right pronunciation.",
      evidence: { rawLang: raw.lang },
    });
  }
  return out;
}
