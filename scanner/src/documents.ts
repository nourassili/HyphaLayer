import { createHash } from "node:crypto";
import type { Assignee, DocDecision, DocumentAnalysis, DocumentRow, DocStatus, HistoryEntry, WorkState } from "./contract.ts";
import { ASSIGNEES, DECISION_LABELS, DOC_DECISIONS, WORK_STATES, decisionOf, stageOf } from "./contract.ts";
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
  /** Every change a person, the model or the system made. Only ever added to. */
  history?: HistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

/** The most entries kept per file. Older ones fall off the front. */
export const MAX_HISTORY = 200;

/** A copy of the record with one more line in its trail. */
export function withHistory(record: DocumentRecord, entry: Omit<HistoryEntry, "at"> & { at?: string }): DocumentRecord {
  const at = entry.at ?? record.updatedAt ?? new Date().toISOString();
  const history = [...(record.history ?? []), { at, by: entry.by, kind: entry.kind, text: entry.text }];
  return { ...record, history: history.slice(-MAX_HISTORY) };
}

/** A person-readable reason a request to change the workflow was refused. */
export class WorkflowError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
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

const needsWork = (d: DocDecision) => d === "fix" || d === "replace";

/** Record a human decision. Returning to undecided clears the decision, the note and any work in progress. */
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
  const before = decisionOf(record);
  let next: DocumentRecord;
  if (input.decision === "undecided") {
    next = { ...record, decision: "undecided", decidedAt: undefined, decisionNote: undefined, assignee: undefined, work: undefined, updatedAt: now };
  } else {
    // A new decision starts the work over. Saving the same decision again, e.g. to edit the note, does not.
    const keepWork = needsWork(input.decision) && before === input.decision;
    next = {
      ...record,
      decision: input.decision,
      decidedAt: now,
      decisionNote: note,
      work: needsWork(input.decision) ? (keepWork ? record.work ?? "open" : "open") : undefined,
      assignee: keepWork ? record.assignee : undefined,
      updatedAt: now,
    };
  }
  if (before !== input.decision) {
    next = withHistory(next, {
      at: now,
      by: "person",
      kind: "decided",
      text: input.decision === "undecided" ? "Cleared the decision." : "Decided: " + DECISION_LABELS[input.decision] + "." + (note ? " Note: " + note : ""),
    });
  } else if (note !== record.decisionNote && input.decision !== "undecided") {
    next = withHistory(next, { at: now, by: "person", kind: "note", text: note ? "Changed the note: " + note : "Removed the note." });
  }
  await writeRecord(storage, next);
  return next;
}

export interface SetWorkInput {
  work?: WorkState;
  /** null clears the assignee. */
  assignee?: Assignee | null;
  now?: () => Date;
}

/**
 * Move a fix or replace file along: assign it, start it, mark it fixed, confirm it. Only files a person
 * decided to fix or replace have work. Each change writes a line to the trail.
 */
export async function setWork(storage: Storage, id: string, input: SetWorkInput): Promise<DocumentRecord | null> {
  const record = await readRecord(storage, id);
  if (!record) return null;
  const decision = decisionOf(record);
  if (!needsWork(decision)) {
    throw new WorkflowError("NO_WORK", "Only files marked fix or replace have work to track. Record that decision first.");
  }
  if (input.work !== undefined && !WORK_STATES.includes(input.work)) throw new WorkflowError("INVALID_WORK", `Work must be one of: ${WORK_STATES.join(", ")}.`);
  if (input.assignee != null && !ASSIGNEES.includes(input.assignee)) throw new WorkflowError("INVALID_ASSIGNEE", `Assignee must be one of: ${ASSIGNEES.join(", ")}.`);

  const now = (input.now ?? (() => new Date()))().toISOString();
  const current: WorkState = record.work ?? "open";
  let next: DocumentRecord = { ...record, updatedAt: now };

  if (input.assignee !== undefined && input.assignee !== (record.assignee ?? null)) {
    next.assignee = input.assignee ?? undefined;
    next = withHistory(next, {
      at: now,
      by: "person",
      kind: "assigned",
      text: input.assignee ? "Assigned to the " + input.assignee + "." : "Removed the assignment.",
    });
    // Handing it to someone starts the work.
    if (input.assignee && current === "open" && input.work === undefined) next.work = "in_progress";
  }

  if (input.work !== undefined && input.work !== current) {
    if (input.work === "verified" && current !== "fixed") {
      throw new WorkflowError("NOT_FIXED", "Mark the file as fixed and re-scan it before confirming it.");
    }
    next.work = input.work;
    const text = {
      open: "Reopened. The file needs more work.",
      in_progress: "Work started.",
      fixed: "Marked as fixed. Re-scan the file to check it.",
      verified: "Confirmed by a person after re-scanning.",
    }[input.work];
    next = withHistory(next, { at: now, by: "person", kind: "work", text });
  }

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
  const header = ["url", "decision", "decisionNote", "suggestedAction", "nextStep", "hint", "use", "useReason", "status", "stage", "assignee", "modelSuggestion", "modelNote"];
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
        csvCell(stageOf(r)),
        csvCell(r.assignee),
        csvCell(r.suggestion?.decision),
        csvCell(r.suggestion?.text),
      ].join(","),
    );
  }
  return lines.join("\n") + "\n";
}

/** Every line of every file's trail, oldest first. The dated record to hand a regulator or a lawyer. */
export function evidenceToCsv(records: DocumentRecord[]): string {
  const rows = records.flatMap((r) => (r.history ?? []).map((h) => ({ r, h })));
  rows.sort((a, b) => a.h.at.localeCompare(b.h.at) || a.r.url.localeCompare(b.r.url));
  const lines = [["date", "file", "address", "who", "event", "detail"].join(",")];
  for (const { r, h } of rows) {
    const file = (() => { try { return decodeURIComponent(new URL(r.url).pathname.split("/").filter(Boolean).pop() ?? r.url); } catch { return r.url; } })();
    lines.push([csvCell(h.at), csvCell(file), csvCell(r.url), csvCell(h.by), csvCell(h.kind), csvCell(h.text)].join(","));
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
    // Everything a person did to the file (decision, work, history, suggestion) survives a new upload.
    const kept = {
      decision: existing?.decision,
      decidedAt: existing?.decidedAt,
      decisionNote: existing?.decisionNote,
      assignee: existing?.assignee,
      work: existing?.work,
      suggestion: existing?.suggestion,
      history: existing?.history,
    };
    const base = {
      id,
      url: item.url,
      foundOn: item.foundOn ?? existing?.foundOn ?? [],
      createdAt: existing?.createdAt ?? now().toISOString(),
      updatedAt: now().toISOString(),
    };
    const born = (r: DocumentRecord): DocumentRecord =>
      existing ? r : withHistory(r, { at: r.updatedAt, by: "system", kind: "found", text: "Found on the website and saved a copy." });

    const fetched = await fetchOne(item.url);
    if (!fetched.ok) {
      const hint = "unreadable" as const;
      const actionInput = { hint };
      await writeRecord(storage, born({
        ...base,
        ...kept,
        status: "fetch_failed",
        hint,
        failure: fetched.failure,
        bytes: fetched.bytes,
        lastModified: fetched.lastModified,
        action: pdfAction(actionInput),
        nextStep: pdfNextStep(actionInput),
      }));
      return { id, url: item.url, outcome: "fetch_failed", status: "fetch_failed", message: fetched.failure.message };
    }

    const sha256 = createHash("sha256").update(fetched.bytes).digest("hex");
    const settled = existing && existing.sha256 === sha256 && existing.status !== "fetch_failed" && existing.status !== "analysis_failed";
    if (settled) return { id, url: item.url, outcome: "unchanged", status: existing.status };

    if (!(await storage.exists(pdfKey(sha256)))) await storage.put(pdfKey(sha256), fetched.bytes, "application/pdf");
    await writeRecord(storage, born({
      ...base,
      ...kept,
      status: "fetched",
      sha256,
      bytes: fetched.bytes.length,
      lastModified: fetched.lastModified,
    }));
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
