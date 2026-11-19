import "dotenv/config";
import { Worker } from "bullmq";
import type { PdfAnalysisJobData } from "@hyphalayer/types";
import { db } from "../db/index.ts";
import { documents } from "../db/schema.ts";
import { eq } from "drizzle-orm";
import { connection } from "./index.ts";

const worker = new Worker<PdfAnalysisJobData>(
  "pdf-analysis",
  async (job) => {
    const { documentId } = job.data;
    console.log(`[worker] Starting analysis for document ${documentId}`);

    // Mark as extracting
    await db
      .update(documents)
      .set({ status: "extracting", updatedAt: new Date() })
      .where(eq(documents.id, documentId));

    // Sprint 2: wire in the actual extraction pipeline here
    // Sprint 3: wire in the LLM assessment here
    // For now, just log and mark extracted so we can verify the queue works
    await new Promise((r) => setTimeout(r, 500));

    await db
      .update(documents)
      .set({ status: "extracted", updatedAt: new Date() })
      .where(eq(documents.id, documentId));

    console.log(`[worker] Finished document ${documentId}`);
  },
  {
    connection,
    concurrency: 2,
  }
);

worker.on("failed", async (job, err) => {
  if (!job) return;
  console.error(`[worker] Job ${job.id} failed:`, err.message);
  await db
    .update(documents)
    .set({
      status: "failed",
      errorMessage: err.message,
      updatedAt: new Date(),
    })
    .where(eq(documents.id, job.data.documentId));
});

console.log("[worker] PDF analysis worker started");
