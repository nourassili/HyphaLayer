import { createHash } from "node:crypto";
import type { DocDecision, DocumentAnalysis, DocumentRow, DocStatus } from "./contract.ts";
import { DOC_DECISIONS } from "./contract.ts";
import type { FetchedPdf, FetchFailed } from "./pdf.ts";
import { pdfAction, pdfNextStep } from "./pdfActions.ts";
import type { Storage } from "./storage.ts";

/**
 * Bucket layout. The bucket is the only thing the uploader, worker and server share.
 *   pdfs/<sha256>.pdf   the file itself, one copy per distinct content
 *   docs/<id>.json      one record per PDF link
 *   queue/<id>          an empty marker: this record is waiting for analysis
 */
export const pdfKey = (sha256: string) => `pdfs/${sha256}.pdf`;
export const docKey = (id: string) => `docs/${id}.json`;
export const queueKey = (id: string) => `queue/${id}`;

/** What is saved for each PDF link. */
export interface DocumentRecord extends DocumentRow {
  sha256?: string;
  lastModified?: string | null;
  analysis?: DocumentAnalysis;
  createdAt: string;
  updatedAt: string;
}

/** The same link always gets the same id, so uploading a list twice does not double it. */
export function documentId(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 16);
}

export async function readRecord(storage: Storage, id: string): Promise<DocumentRecord | null> {
  const bytes = await storage.get(docKey(id));
  return bytes ? (JSON.parse(Buffer.from(bytes).toString("utf8")) as DocumentRecord) : null;
}

export async function writeRecord(storage: Storage, record: DocumentRecord): Promise<void> {
  await storage.put(docKey(record.id), Buffer.from(JSON.stringify(record)), "application/json");
}

export async function listRecords(storage: Storage): Promise<DocumentRecord[]> {
  const keys = await storage.list("docs/");
  const records = await Promise.all(keys.map((k) => readRecord(storage, k.slice("docs/".length, -".json".length))));
  return records.filter((r): r is DocumentRecord => r !== null);
}

export interface SetDecisionInput {
  decision: DocDecision;
  decisionNote?: string;
  now?: () => Date;
}

/** Record a human decision. Clears decidedAt/note when returning to undecided. */
export async function setDecision(
  storage: Storage,
  id: string,
  input: SetDecisionInput,
): Promise<DocumentRecord | null> {
  if (!DOC_DECISIONS.includes(input.decision)) return null;
  const record = await readRecord(storage, id);
  if (!record) return null;
  const now = (input.now ?? (() => new Date()))().toISOString();
  const note = input.decisionNote?.trim() || undefined;
  const next: DocumentRecord =
    input.decision === "undecided"
      ? { ...record, decision: "undecided", decidedAt: undefined, decisionNote: undefined, updatedAt: now }
      : { ...record, decision: input.decision, decidedAt: now, decisionNote: note, updatedAt: now };
  await writeRecord(storage, next);
  return next;
}

/** Escape one CSV cell. */
export function csvCell(value: string | number | undefined | null): string {
  const s = value == null ? "" : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One CSV line per document for handoff lists. */
export function documentsToCsv(records: DocumentRecord[]): string {
  const header = ["url", "decision", "decisionNote", "suggestedAction", "nextStep", "hint", "use", "useReason", "status", "modelSuggestion", "modelNote"];
  const lines = [header.join(",")];
  for (const r of records) {
    lines.push(
      [
        csvCell(r.url),
        csvCell(r.decision ?? "undecided"),
        csvCell(r.decisionNote),
        csvCell(r.action),
        csvCell(r.nextStep),
        csvCell(r.hint),
        csvCell(r.use),
        csvCell(r.useReason),
        csvCell(r.status),
        csvCell(r.suggestion?.decision),
        csvCell(r.suggestion?.text),
      ].join(","),
    );
  }
  return lines.join("\n") + "\n";
}

export interface BatchItem {
  url: string;
  /** Pages the link was found on. */
  foundOn?: string[];
}

export type BatchOutcome = "queued" | "unchanged" | "fetch_failed";

export interface BatchResult {
  id: string;
  url: string;
  outcome: BatchOutcome;
  status: DocStatus;
  message?: string;
}

export interface BatchOptions {
  concurrency?: number;
  now?: () => Date;
}

/** Most links one batch may hold. Keeps a single request from running for minutes. */
export const MAX_BATCH = 200;

export type FetchOne = (url: string) => Promise<FetchedPdf | FetchFailed>;

/**
 * Fetch each PDF, store it in the bucket, and queue it for analysis.
 * A link whose content has not changed since the last upload is left alone.
 * Never throws for one bad file: it becomes a "fetch_failed" record.
 */
export async function uploadBatch(
  storage: Storage,
  items: BatchItem[],
  fetchOne: FetchOne,
  opts: BatchOptions = {},
): Promise<BatchResult[]> {
  const now = opts.now ?? (() => new Date());
  const unique = new Map<string, BatchItem>();
  for (const item of items) if (!unique.has(item.url)) unique.set(item.url, item);

  const queue = [...unique.values()];
  const results: BatchResult[] = new Array(queue.length);
  let next = 0;

  const one = async (item: BatchItem): Promise<BatchResult> => {
    const id = documentId(item.url);
    const existing = await readRecord(storage, id);
    const base = {
      id,
      url: item.url,
      foundOn: item.foundOn ?? existing?.foundOn ?? [],
      createdAt: existing?.createdAt ?? now().toISOString(),
      updatedAt: now().toISOString(),
    };

    const fetched = await fetchOne(item.url);
    if (!fetched.ok) {
      const hint = "unreadable" as const;
      const actionInput = { hint };
      await writeRecord(storage, {
        ...base,
        status: "fetch_failed",
        hint,
        failure: fetched.failure,
        bytes: fetched.bytes,
        lastModified: fetched.lastModified,
        action: pdfAction(actionInput),
        nextStep: pdfNextStep(actionInput),
        decision: existing?.decision,
        decidedAt: existing?.decidedAt,
        decisionNote: existing?.decisionNote,
        jobId: existing?.jobId,
      });
      return { id, url: item.url, outcome: "fetch_failed", status: "fetch_failed", message: fetched.failure.message };
    }

    const sha256 = createHash("sha256").update(fetched.bytes).digest("hex");
    const settled = existing && existing.sha256 === sha256 && existing.status !== "fetch_failed" && existing.status !== "analysis_failed";
    if (settled) return { id, url: item.url, outcome: "unchanged", status: existing.status };

    if (!(await storage.exists(pdfKey(sha256)))) await storage.put(pdfKey(sha256), fetched.bytes, "application/pdf");
    await writeRecord(storage, {
      ...base,
      status: "fetched",
      sha256,
      bytes: fetched.bytes.length,
      lastModified: fetched.lastModified,
      decision: existing?.decision,
      decidedAt: existing?.decidedAt,
      decisionNote: existing?.decisionNote,
      jobId: existing?.jobId,
    });
    // The marker goes last: the worker never sees a record whose file is not yet stored.
    await storage.put(queueKey(id), new Uint8Array());
    return { id, url: item.url, outcome: "queued", status: "fetched" };
  };

  const lane = async () => {
    while (next < queue.length) {
      const i = next++;
      try {
        results[i] = await one(queue[i]);
      } catch (err) {
        // The bucket itself failed (network, credentials). Report it per link, keep going.
        const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
        results[i] = { id: documentId(queue[i].url), url: queue[i].url, outcome: "fetch_failed", status: "fetch_failed", message };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, queue.length)) }, lane));
  return results;
}
