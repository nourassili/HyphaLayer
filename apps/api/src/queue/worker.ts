import "dotenv/config";
import { UnrecoverableError, Worker } from "bullmq";
import type { PdfAnalysisJobData } from "@hyphalayer/types";
import { attachRenders, extractDocument, renderPages, selectPagesToRender } from "@hyphalayer/pdf-extract";
import { markFailed, markStatus } from "../documents/status.ts";
import { persistExtraction } from "../extraction/persist.ts";
import { storage } from "../storage/index.ts";
import { connection } from "./index.ts";

const message = (err: unknown) => (err instanceof Error ? err.message.split("\n")[0] : String(err));

const worker = new Worker<PdfAnalysisJobData>(
  "pdf-analysis",
  async (job) => {
    const { documentId, orgId, storagePath } = job.data;
    console.log(`[worker] Starting extraction for document ${documentId}`);
    await markStatus(documentId, "extracting");

    const bytes = await storage.get(storagePath);
    const pdf = new Uint8Array(bytes);

    let payload;
    try {
      payload = await extractDocument(pdf);
    } catch (err) {
      // The same bytes will fail the same way, so do not retry.
      throw new UnrecoverableError(`The PDF could not be read: ${message(err)}`);
    }

    // Page images are for the assessment step; a page that cannot be rendered is a warning, not a failure.
    const stored: { page: number; storageKey: string; widthPx: number; heightPx: number }[] = [];
    const warnings: string[] = [];
    const { pages, skipped } = selectPagesToRender(payload.pages);
    if (skipped > 0) warnings.push(`${skipped} more pages with figures or tables were not rendered (limit reached).`);
    if (!payload.metadata.normalized.isEncrypted) {
      try {
        const result = await renderPages(pdf, pages);
        warnings.push(...result.warnings);
        for (const r of result.rendered) {
          const storageKey = `renders/${orgId}/${documentId}/page-${r.page}.png`;
          await storage.put(storageKey, r.png);
          stored.push({ page: r.page, storageKey, widthPx: r.widthPx, heightPx: r.heightPx });
        }
      } catch (err) {
        warnings.push(`Pages could not be rendered: ${message(err)}`);
      }
    }

    await persistExtraction(documentId, attachRenders(payload, stored, warnings));
    await markStatus(documentId, "extracted");
    console.log(`[worker] Finished extraction for document ${documentId} (${stored.length} pages rendered, ${warnings.length} warnings)`);
    // Sprint 3: the assessing step runs from here, reading the stored extraction.
  },
  {
    connection,
    concurrency: 2,
  }
);

worker.on("failed", async (job, err) => {
  if (!job) return;
  console.error(`[worker] Job ${job.id} failed (attempt ${job.attemptsMade}):`, err.message);
  // The queue retries with backoff; the document has failed only when no attempt is left.
  const finalAttempt = err instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
  if (!finalAttempt) return;
  try {
    await markFailed(job.data.documentId, err);
  } catch (e) {
    console.error(`[worker] Could not mark document ${job.data.documentId} as failed:`, message(e));
  }
});

console.log("[worker] PDF analysis worker started");
