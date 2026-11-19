import { PDFDocument } from "pdf-lib";
import { EXTRACTION_SCHEMA_VERSION, type ExtractedPage, type ExtractionPayload } from "@hyphalayer/types";
import { metadataFindings, normalizeMetadata, readRawMetadata } from "./metadata.ts";
import { publicStructure, readStructureTree, resolveStructureText, emptyTree, DEFAULT_LIMITS, type StructureLimits } from "./structure.ts";
import { EMPTY_TEXT_SAMPLE, TEXT_PAGES, sampleText, type TextSample } from "./text.ts";

export interface ExtractOptions {
  limits?: StructureLimits;
  now?: Date;
}

/** Load a PDF the way extraction needs it: tolerant of the malformed objects found in real files. */
export function loadPdf(bytes: Uint8Array): Promise<PDFDocument> {
  return PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
}

/**
 * Read everything the assessment step needs from a PDF and return it as one payload.
 * Rendering is a separate step (renderPages) because it needs a browser and storage;
 * the caller attaches the stored keys with attachRenders.
 * Throws when the file cannot be parsed at all. Anything less is a warning in the payload.
 */
export async function extractDocument(bytes: Uint8Array, opts: ExtractOptions = {}): Promise<ExtractionPayload> {
  const doc = await loadPdf(bytes);
  const raw = readRawMetadata(doc, bytes);
  const normalized = normalizeMetadata(doc, raw);
  const warnings: string[] = [];

  if (raw.lang && !normalized.language) warnings.push(`The declared language "${raw.lang}" is not a valid language tag.`);

  let tree = emptyTree();
  let text: TextSample = EMPTY_TEXT_SAMPLE;
  if (normalized.isEncrypted) {
    // With encryption ignored, the bytes are still scrambled, so reading further would only produce garbage.
    warnings.push("The file is encrypted, so structure and text were not read.");
  } else {
    tree = readStructureTree(doc, opts.limits ?? DEFAULT_LIMITS);
    if (tree.truncated) warnings.push("The structure tree is very large or deeply nested and was only partly read.");
    try {
      text = await sampleText(bytes);
    } catch (err) {
      warnings.push(`Text could not be read: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    }
    warnings.push(...(await resolveStructureText(tree, bytes)));
  }
  const structure = publicStructure(tree);

  // Only pages that matter are listed: the sampled ones, page 1, and any with a figure or table.
  const figurePages = new Set(structure.figures.map((f) => f.page).filter((p): p is number => p !== null));
  const tablePages = new Set(structure.tables.map((t) => t.page).filter((p): p is number => p !== null));
  const sampled = new Map(text.pages.map((p) => [p.page, p]));
  const listed = new Set<number>([1, ...sampled.keys(), ...figurePages, ...tablePages]);
  const pages: ExtractedPage[] = [...listed]
    .filter((n) => n >= 1 && n <= normalized.pageCount)
    .sort((a, b) => a - b)
    .map((n) => ({
      page: n,
      charCount: sampled.get(n)?.charCount ?? null,
      isScanned: sampled.get(n)?.isScanned ?? null,
      hasFigure: figurePages.has(n),
      hasTable: tablePages.has(n),
      render: null,
    }));

  return {
    schemaVersion: EXTRACTION_SCHEMA_VERSION,
    extractedAt: (opts.now ?? new Date()).toISOString(),
    metadata: { raw, normalized },
    structure,
    text: { sample: text.sample, sampledPages: text.pages.length || Math.min(TEXT_PAGES, normalized.pageCount), isScanned: !normalized.isEncrypted && !text.hasText },
    pages,
    immediateFindings: metadataFindings(raw, normalized),
    warnings,
  };
}

/** Record where each rendered page was stored. Returns a new payload; the input is not changed. */
export function attachRenders(
  payload: ExtractionPayload,
  renders: { page: number; storageKey: string; widthPx: number; heightPx: number }[],
  warnings: string[] = [],
): ExtractionPayload {
  const byPage = new Map(renders.map((r) => [r.page, r]));
  return {
    ...payload,
    pages: payload.pages.map((p) => {
      const r = byPage.get(p.page);
      return r ? { ...p, render: { storageKey: r.storageKey, widthPx: r.widthPx, heightPx: r.heightPx } } : p;
    }),
    warnings: [...payload.warnings, ...warnings],
  };
}
