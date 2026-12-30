import type { PdfAction } from "./pdfActions.ts";
import type { DocFailure, PdfHint, PdfResult, PdfStructure, PdfUse } from "./types.ts";

/**
 * The shape of every API response. The web app checks `ok` and nothing else
 * to know whether to read `data` or `error`.
 */
export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export interface ApiSuccess<T> {
  ok: true;
  data: T;
  meta?: PageMeta;
}

export interface ApiFailure {
  ok: false;
  error: ApiError;
}

export interface ApiError {
  /** Stable code the UI can switch on, e.g. "UNAUTHORIZED" or "SCAN_NOT_FOUND". */
  code: string;
  /** Plain sentence safe to show a person. */
  message: string;
  details?: unknown;
}

export interface PageMeta {
  page: number;
  pageSize: number;
  total: number;
}

export function ok<T>(data: T, meta?: PageMeta): ApiSuccess<T> {
  return meta ? { ok: true, data, meta } : { ok: true, data };
}

export function fail(code: string, message: string, details?: unknown): ApiFailure {
  return { ok: false, error: details === undefined ? { code, message } : { code, message, details } };
}

/** Where one PDF is in its life, from found on a page to analyzed. */
export type DocStatus =
  | "discovered" // link seen, not fetched yet
  | "fetched" // bytes are stored, waiting for analysis
  | "fetch_failed"
  | "skipped" // not fetched on purpose, e.g. over the --max-pdfs limit
  | "analyzing"
  | "analyzed"
  | "analysis_failed";

/**
 * What a person decided to do with a PDF. Separate from the system's suggested `action`.
 * Missing on older records means undecided.
 */
export type DocDecision = "fix" | "archive" | "keep" | "replace" | "undecided";

export const DOC_DECISIONS: DocDecision[] = ["fix", "archive", "keep", "replace", "undecided"];

export const DECISION_LABELS: Record<DocDecision, string> = {
  fix: "Fix",
  archive: "Archive",
  keep: "Keep",
  replace: "Replace with web page",
  undecided: "Undecided",
};

/** A model's proposed decision. It is not the decision until a person approves it. */
export interface ModelSuggestion {
  decision: Exclude<DocDecision, "undecided">;
  /** One sentence a clerk can act on. */
  text: string;
  confidence: "high" | "low";
  model: string;
  suggestedAt: string;
}

/** Treat missing decision as undecided for filters and counts. */
export function decisionOf(r: { decision?: DocDecision }): DocDecision {
  return r.decision && DOC_DECISIONS.includes(r.decision) ? r.decision : "undecided";
}

/** One line in the list of PDFs. */
export interface DocumentRow {
  id: string;
  url: string;
  status: DocStatus;
  /** Present once analysis has run. */
  hint?: PdfHint;
  pages?: number;
  bytes?: number;
  /** Pages the link was found on. */
  foundOn: string[];
  failure?: DocFailure;
  /** ADA-ish use hint once analysis (and optional foundOn pages) have run. */
  use?: PdfUse;
  useReason?: string;
  /** What to do next: fix, review for archive, or needs a human. */
  action?: PdfAction;
  nextStep?: string;
  /** Human decision; default undecided when absent. */
  decision?: DocDecision;
  decidedAt?: string;
  decisionNote?: string;
  /** Model proposal. Shown separately and ignored until a person records a decision. */
  suggestion?: ModelSuggestion;
  suggestionError?: string;
  /** Remediation job created when a person marks this file fix. */
  jobId?: string;
}

/** Everything the side panel shows for one PDF. */
export interface DocumentDetail extends DocumentRow {
  analysis?: DocumentAnalysis;
  /** Short-lived link to the stored file. */
  fileUrl?: string;
}

export interface DocumentAnalysis {
  tagged: boolean;
  title: string | null;
  lang: string | null;
  hasText: boolean;
  textSample: string;
  structure: PdfStructure;
  modified: string | null;
  archiveCandidate: boolean;
}

/** Counts for the Analyze tab glance. */
export interface DocumentSummary {
  total: number;
  counts: Record<DocStatus, number>;
  byHint: Partial<Record<PdfHint, number>>;
  archiveCandidates: number;
  byAction: Record<PdfAction, number>;
  byDecision: Record<DocDecision, number>;
  /** How many still need a human decision. */
  undecided: number;
}

export interface FailureGroup {
  code: DocFailure["code"];
  count: number;
  /** A few concrete files, so the report reader can open them. */
  examples: { url: string; message: string }[];
}

/** The overall report for one scan: what worked, what did not, and why. */
export interface ScanReport {
  scanId: string;
  startUrl: string;
  counts: Record<DocStatus, number>;
  byHint: Partial<Record<PdfHint, number>>;
  failures: FailureGroup[];
  pagesSkipped: { url: string; reason: string }[];
  archiveCandidates: number;
}

const MAX_FAILURE_EXAMPLES = 5;

/** Group failed PDFs by reason. Results without a failure are ignored. */
export function groupFailures(results: PdfResult[]): FailureGroup[] {
  const groups = new Map<DocFailure["code"], FailureGroup>();
  for (const r of results) {
    if (!r.failure) continue;
    let g = groups.get(r.failure.code);
    if (!g) {
      g = { code: r.failure.code, count: 0, examples: [] };
      groups.set(r.failure.code, g);
    }
    g.count++;
    if (g.examples.length < MAX_FAILURE_EXAMPLES) g.examples.push({ url: r.url, message: r.failure.message });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}
