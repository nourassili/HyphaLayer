import { readFile } from "node:fs/promises";
import { listRecords, pdfKey, queueKey, readRecord, withHistory, writeRecord } from "./documents.ts";
import type { DocumentRecord } from "./documents.ts";
import { analyzeFetched } from "./pdf.ts";
import { storageFromEnv } from "./storage.ts";
import { pdfAction, pdfNextStep } from "./pdfActions.ts";
import { loadEnvFile, reviewKey, suggestFromDocument, suggestInputFrom } from "./review.ts";
import type { FreshSuggestion } from "./review.ts";
import { storageForApp } from "./storage.ts";
import type { Storage } from "./storage.ts";
import { DEFAULT_COMPLIANCE_DATE, classifyUse } from "./triage.ts";

/** Turns one analyzed PDF into a suggestion. Absent means leave the record's suggestion alone. */
export type PdfSuggester = (record: DocumentRecord) => Promise<FreshSuggestion | undefined>;

/** Analyze one queued document from the bucket. Never throws for a bad file; it is recorded as failed. */
export async function processOne(
  storage: Storage,
  id: string,
  now: () => Date = () => new Date(),
  complianceDate: string = DEFAULT_COMPLIANCE_DATE,
  suggest?: PdfSuggester,
): Promise<DocumentRecord | null> {
  const record = await readRecord(storage, id);
  if (!record || !record.sha256) {
    // A marker with no record cannot be worked on; drop it so it does not come back.
    await storage.delete(queueKey(id));
    return null;
  }

  await writeRecord(storage, { ...record, status: "analyzing", updatedAt: now().toISOString() });
  const bytes = await storage.get(pdfKey(record.sha256));
  let next: DocumentRecord;

  if (!bytes) {
    next = {
      ...record,
      status: "analysis_failed",
      hint: "unreadable",
      failure: { stage: "analyze", code: "PARSE_ERROR", message: "the stored file is missing from the bucket" },
    };
  } else {
    const result = await analyzeFetched(record.url, bytes, record.lastModified ?? null, { now: now() });
    if (result.failure) {
      next = { ...record, status: "analysis_failed", hint: result.hint, bytes: result.bytes, failure: result.failure };
    } else {
      const { use, reason } = classifyUse(
        { url: record.url, modified: result.modified ?? null },
        record.foundOn,
        complianceDate,
      );
      const analysis = {
        tagged: result.tagged ?? false,
        title: result.title ?? null,
        lang: result.lang ?? null,
        hasText: result.hasText ?? false,
        textSample: result.textSample ?? "",
        structure: result.structure!,
        ...(result.form ? { form: result.form } : {}),
        modified: result.modified ?? null,
        archiveCandidate: result.archiveCandidate ?? false,
      };
      const actionInput = { hint: result.hint, use, archiveCandidate: analysis.archiveCandidate };
      // Spread keeps decision / decidedAt / decisionNote from the existing record.
      next = {
        ...record,
        status: "analyzed",
        failure: undefined,
        hint: result.hint,
        pages: result.pages,
        bytes: result.bytes,
        use,
        useReason: reason,
        action: pdfAction(actionInput),
        nextStep: pdfNextStep(actionInput),
        analysis,
      };
    }
  }

  if (next.status === "analysis_failed" && next.hint) {
    const { use, reason } = classifyUse(
      { url: record.url, modified: next.analysis?.modified ?? record.lastModified ?? null },
      record.foundOn,
      complianceDate,
    );
    const actionInput = { hint: next.hint, use, archiveCandidate: next.analysis?.archiveCandidate };
    next = { ...next, use, useReason: reason, action: pdfAction(actionInput), nextStep: pdfNextStep(actionInput) };
  }

  if (suggest && (next.status === "analyzed" || next.status === "analysis_failed")) {
    try {
      const suggestion = await suggest(next);
      if (suggestion) {
        next = { ...next, suggestion: { ...suggestion, suggestedAt: now().toISOString() }, suggestionError: undefined };
        next = withHistory(next, { at: now().toISOString(), by: "model", kind: "suggested", text: "Suggested: " + suggestion.decision + ". " + suggestion.text });
      }
    } catch (err) {
      next = { ...next, suggestionError: err instanceof Error ? err.message.split("\n")[0] : String(err) };
    }
  }

  next.updatedAt = now().toISOString();
  await writeRecord(storage, next);
  await storage.delete(queueKey(id));
  return next;
}

/**
 * Analyze everything waiting. Also picks up records left "analyzing" by a worker
 * that was stopped halfway, because their marker is still in the queue.
 * Returns how many documents were handled.
 */
export async function processQueue(storage: Storage, now?: () => Date, suggest?: PdfSuggester): Promise<number> {
  const markers = await storage.list("queue/");
  let handled = 0;
  for (const key of markers) {
    await processOne(storage, key.slice("queue/".length), now, undefined, suggest);
    handled++;
  }
  return handled;
}

/** Put every fetched or failed-analysis document back in the queue, e.g. after fixing the analyzer. */
export async function requeueAll(storage: Storage): Promise<number> {
  const records = await listRecords(storage);
  const again = records.filter((r) => r.sha256 && (r.status === "fetched" || r.status === "analysis_failed" || r.status === "analyzing"));
  for (const r of again) await storage.put(queueKey(r.id), new Uint8Array());
  return again.length;
}

export async function runWorker(storage: Storage, opts: { intervalMs?: number; signal?: AbortSignal; suggest?: PdfSuggester } = {}): Promise<void> {
  const interval = opts.intervalMs ?? 5_000;
  while (!opts.signal?.aborted) {
    try {
      const n = await processQueue(storage, undefined, opts.suggest);
      if (n > 0) console.log(`Analyzed ${n} document${n === 1 ? "" : "s"}.`);
    } catch (err) {
      // A bucket outage should not kill the worker; try again on the next pass.
      console.error("Worker pass failed:", err instanceof Error ? err.message : err);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

// Run only when started directly (npm run worker), not when imported by tests.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    loadEnvFile(await readFile(".env", "utf8"));
  } catch {
    // No .env file; the variables may be set in the environment.
  }
  const choice = storageForApp();
  if (!choice.storage) {
    console.error(choice.problem);
    process.exit(2);
  }
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());
  const suggest = reviewKey() ? (record: DocumentRecord) => suggestFromDocument(suggestInputFrom(record)) : undefined;
  console.log(`Worker watching ${choice.label} for PDFs to analyze. Ctrl+C to stop.`);
  await runWorker(choice.storage, { signal: controller.signal, suggest });
}
