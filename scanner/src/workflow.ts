import { createHash } from "node:crypto";
import { decisionOf } from "./contract.ts";
import { pdfKey, queueKey, readRecord, withHistory, writeRecord } from "./documents.ts";
import type { DocumentRecord, FetchOne } from "./documents.ts";
import { PDF_HINT_LABELS } from "./pdf.ts";
import type { Storage } from "./storage.ts";
import { DEFAULT_COMPLIANCE_DATE } from "./triage.ts";
import type { PdfHint } from "./types.ts";
import { processOne } from "./worker.ts";

/** Hints that mean the file still needs the same kind of work. */
const STILL_BROKEN: ReadonlySet<PdfHint> = new Set(["scanned", "untagged", "incomplete", "encrypted", "unreadable"]);

export type RescanOutcome = "unchanged" | "changed" | "download_failed";

export interface RescanResult {
  outcome: RescanOutcome;
  record: DocumentRecord;
  /** True when the file still shows the problem it was marked for, so the work was reopened. */
  reopened: boolean;
}

/**
 * Download the live file again and check it the way the first scan did. It never says a file is fixed:
 * it reports what changed and leaves the confirmation to a person. A file that has not changed is left
 * as it was. A file that looks as broken as before sends the work back to "in progress".
 */
export async function rescanDocument(
  storage: Storage,
  id: string,
  fetchOne: FetchOne,
  opts: { now?: () => Date; complianceDate?: string } = {},
): Promise<RescanResult | null> {
  const now = opts.now ?? (() => new Date());
  const record = await readRecord(storage, id);
  if (!record) return null;

  const fetched = await fetchOne(record.url);
  if (!fetched.ok) {
    const next = withHistory(
      { ...record, updatedAt: now().toISOString() },
      { by: "system", kind: "rescan", text: "Re-scan could not download the file: " + fetched.failure.message },
    );
    await writeRecord(storage, next);
    return { outcome: "download_failed", record: next, reopened: false };
  }

  const sha256 = createHash("sha256").update(fetched.bytes).digest("hex");
  if (record.sha256 === sha256 && record.status === "analyzed") {
    const next = withHistory(
      { ...record, updatedAt: now().toISOString() },
      { by: "system", kind: "rescan", text: "Re-scan found the same file as before. Nothing has changed on the website yet." },
    );
    await writeRecord(storage, next);
    return { outcome: "unchanged", record: next, reopened: false };
  }

  const before = record.hint;
  if (!(await storage.exists(pdfKey(sha256)))) await storage.put(pdfKey(sha256), fetched.bytes, "application/pdf");
  await writeRecord(storage, {
    ...record,
    status: "fetched",
    sha256,
    bytes: fetched.bytes.length,
    lastModified: fetched.lastModified,
    updatedAt: now().toISOString(),
  });
  await storage.put(queueKey(id), new Uint8Array());
  // Analyze here rather than waiting for the worker, so the person sees the result straight away.
  const analyzed = await processOne(storage, id, now, opts.complianceDate ?? DEFAULT_COMPLIANCE_DATE);
  if (!analyzed) return null;

  const after = analyzed.hint;
  const label = (h: PdfHint | undefined) => (h ? PDF_HINT_LABELS[h].toLowerCase() : "unknown");
  const still = !!after && STILL_BROKEN.has(after);
  const reopen = still && decisionOf(analyzed) === "fix" && analyzed.work === "fixed";

  let text = "Re-scan found a new version. Before: " + label(before) + ". Now: " + label(after) + ".";
  if (after === "verify") text += " It still needs a person to check it before it counts as fixed.";
  else if (reopen) text += " The problem is still there, so the work is back in progress.";

  let next = withHistory({ ...analyzed, updatedAt: now().toISOString() }, { by: "system", kind: "rescan", text });
  if (reopen) {
    next = withHistory({ ...next, work: "in_progress" }, { by: "system", kind: "work", text: "Reopened because the new file still looks the same way." });
  }
  await writeRecord(storage, next);
  return { outcome: "changed", record: next, reopened: reopen };
}
