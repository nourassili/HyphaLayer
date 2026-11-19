import { and, eq } from "drizzle-orm";
import type { ExtractionPayload } from "@hyphalayer/types";
import { db } from "../db/index.ts";
import { documentExtractions, documentMetadata, documents, extractedElements, findings, renderedPages } from "../db/schema.ts";

type ElementRow = typeof extractedElements.$inferInsert;

/** One row per heading, figure and table, in the order they appear in the structure tree. */
export function elementRows(documentId: string, payload: ExtractionPayload): ElementRow[] {
  const { headings, figures, tables } = payload.structure;
  const rows: ElementRow[] = [
    ...headings.map((h): ElementRow => ({
      documentId,
      elementType: "heading",
      pageNumber: h.page,
      positionInTree: h.position,
      attributes: { level: `H${h.level}`, text: h.text },
      extractedText: h.text,
    })),
    ...figures.map((f): ElementRow => ({
      documentId,
      elementType: "figure",
      pageNumber: f.page,
      positionInTree: f.position,
      boundingBox: f.bbox,
      attributes: { altText: f.alt, hasAlt: Boolean(f.alt || f.actualText), actualText: f.actualText, caption: f.caption },
      extractedText: f.alt || f.actualText || null,
    })),
    ...tables.map((t): ElementRow => ({
      documentId,
      elementType: "table",
      pageNumber: t.page,
      positionInTree: t.position,
      boundingBox: t.bbox,
      attributes: { headerCells: t.headerCells },
    })),
  ];
  return rows.sort((a, b) => (a.positionInTree ?? 0) - (b.positionInTree ?? 0));
}

/**
 * Save everything one extraction produced, replacing what an earlier run saved, in a single transaction.
 * Findings a person has already acted on (anything not "open") are left alone.
 */
export async function persistExtraction(documentId: string, payload: ExtractionPayload): Promise<void> {
  const { raw, normalized } = payload.metadata;
  await db.transaction(async (tx) => {
    await tx
      .update(documents)
      .set({ pageCount: normalized.pageCount, pdfVersion: normalized.pdfVersion, producer: normalized.producer, updatedAt: new Date() })
      .where(eq(documents.id, documentId));

    const metadata = {
      title: normalized.title,
      author: normalized.author,
      language: normalized.language,
      isTagged: normalized.isTagged,
      isEncrypted: normalized.isEncrypted,
      hasText: !payload.text.isScanned && !normalized.isEncrypted,
      hasAcroform: normalized.hasAcroform,
      textSample: payload.text.sample,
      rawMetadata: raw,
      normalizedMetadata: normalized,
      modifiedAt: normalized.modifiedAt,
    };
    await tx.insert(documentMetadata).values({ documentId, ...metadata }).onConflictDoUpdate({ target: documentMetadata.documentId, set: metadata });

    await tx.delete(extractedElements).where(eq(extractedElements.documentId, documentId));
    const rows = elementRows(documentId, payload);
    if (rows.length) await tx.insert(extractedElements).values(rows);

    await tx
      .delete(findings)
      .where(and(eq(findings.documentId, documentId), eq(findings.dimension, "documentMetadata"), eq(findings.detectionMethod, "deterministic"), eq(findings.status, "open")));
    if (payload.immediateFindings.length) {
      await tx.insert(findings).values(
        payload.immediateFindings.map((f) => ({
          documentId,
          wcagCriterion: f.wcagCriterion,
          dimension: f.dimension,
          severity: f.severity,
          evidence: f.evidence,
          explanation: f.reason,
          recommendation: f.recommendation,
          detectionMethod: "deterministic",
          confidence: 1,
          humanReviewRequired: false,
        })),
      );
    }

    await tx.delete(renderedPages).where(eq(renderedPages.documentId, documentId));
    const renders = payload.pages.flatMap((p) => (p.render ? [{ documentId, pageNumber: p.page, storagePath: p.render.storageKey, widthPx: p.render.widthPx, heightPx: p.render.heightPx }] : []));
    if (renders.length) await tx.insert(renderedPages).values(renders);

    const stored = { payload, extractedAt: new Date(payload.extractedAt) };
    await tx
      .insert(documentExtractions)
      .values({ documentId, schemaVersion: payload.schemaVersion, ...stored })
      .onConflictDoUpdate({ target: [documentExtractions.documentId, documentExtractions.schemaVersion], set: stored });
  });
}
