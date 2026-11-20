import type { PdfAction } from "./pdfActions.ts";
import type { DocFailure, FormSummary, Impact, PdfHint, PdfResult, PdfStructure, PdfUse } from "./types.ts";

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

/** Who does the fixing. The vendor owns template problems, the agency owns its own content. */
export type Assignee = "agency" | "vendor";
export const ASSIGNEES: Assignee[] = ["agency", "vendor"];

/** Where the work is once a file is marked fix or replace. */
export type WorkState = "open" | "in_progress" | "fixed" | "verified";
export const WORK_STATES: WorkState[] = ["open", "in_progress", "fixed", "verified"];

/**
 * The column a file sits in on the dashboard. Derived from decision and work, never stored,
 * so it cannot drift out of step with them.
 */
export type Stage = "decide" | "fix" | "progress" | "verify" | "done";
export const STAGES: Stage[] = ["decide", "fix", "progress", "verify", "done"];

export const STAGE_LABELS: Record<Stage, string> = {
  decide: "To decide",
  fix: "To fix",
  progress: "In progress",
  verify: "To verify",
  done: "Done",
};

export function stageOf(r: { decision?: DocDecision; work?: WorkState; assignee?: Assignee }): Stage {
  const decision = decisionOf(r);
  if (decision === "undecided") return "decide";
  if (decision === "archive" || decision === "keep") return "done";
  if (r.work === "verified") return "done";
  if (r.work === "fixed") return "verify";
  if (r.work === "in_progress" || r.assignee) return "progress";
  return "fix";
}

/** One dated line in a file's trail. The trail is the evidence, so entries are only ever added. */
export interface HistoryEntry {
  at: string;
  /** Who did it: a person at the keyboard, the model, or the system (scan, re-scan). */
  by: "person" | "model" | "system";
  kind: "found" | "suggested" | "decided" | "assigned" | "work" | "rescan" | "note";
  /** One plain sentence. */
  text: string;
}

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
  /** Who is doing the work, and how far along it is. Only meaningful for fix and replace. */
  assignee?: Assignee;
  work?: WorkState;
  /** Derived from the fields above. Always sent, so the page never has to work it out. */
  stage?: Stage;
}

/** Everything the side panel shows for one PDF. */
export interface DocumentDetail extends DocumentRow {
  analysis?: DocumentAnalysis;
  /** Newest last. */
  history?: HistoryEntry[];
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
  /** Fillable fields, when the file has a form. Absent in older records. */
  form?: FormSummary;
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
  byStage: Record<Stage, number>;
}

/** One line in the activity feed: a history entry plus the file it belongs to. */
export interface ActivityItem extends HistoryEntry {
  id: string;
  url: string;
}

/** What the dashboard shows. One request, so the page paints in one go. */
export interface Dashboard {
  site: {
    startUrl: string;
    scannedAt: string;
    platform: string | null;
    pagesScanned: number;
    findings: number;
    complianceDate: string;
    /** Whole days from today to the compliance date. Negative once it has passed. */
    daysLeft: number;
  } | null;
  total: number;
  byStage: Record<Stage, number>;
  /** Files waiting on the worker, or that could not be read. */
  waiting: number;
  failed: number;
  /** Fix and replace files, split by who owns the work. */
  byAssignee: Record<Assignee | "unassigned", number>;
  /** Files with a model suggestion nobody has approved yet. */
  suggestions: number;
  /** Files likely still in use that have no decision. */
  inUseUndecided: number;
  activity: ActivityItem[];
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

/* ---------- Accessibility report view: one worklist across web pages, PDFs and media ---------- */

/** What kind of thing a work item is about. */
export type ItemKind = "web" | "pdf" | "media" | "form";

/** Who can change the thing that causes the problem. */
export type ItemOwner =
  | "content" // the site owner's own page content
  | "template" // the site theme or layout, shared by many pages
  | "third-party"; // code the site owner cannot change, e.g. a YouTube player inside an iframe

/** Where the work is. Set by our team; re-checks can move it too. */
export type ItemStatus = "open" | "in_progress" | "waiting_client" | "fixed" | "verified" | "excluded";
export const ITEM_STATUSES: ItemStatus[] = ["open", "in_progress", "waiting_client", "fixed", "verified", "excluded"];
export const ITEM_STATUS_LABELS: Record<ItemStatus, string> = {
  open: "To do",
  in_progress: "In progress",
  waiting_client: "Waiting on client",
  fixed: "Fixed, needs re-check",
  verified: "Verified",
  excluded: "Not counted",
};

/** What the affected pages are used for. A filter, never the rank. */
export type UsedFor = "payments" | "applications" | "meetings" | "contact" | "general";
export const USED_FOR: UsedFor[] = ["payments", "applications", "meetings", "contact", "general"];
export const USED_FOR_LABELS: Record<UsedFor, string> = {
  payments: "Payments",
  applications: "Applications and forms",
  meetings: "Meetings and records",
  contact: "Contact and requests",
  general: "General information",
};

/** Rank comes only from severity: critical P1, serious P2, moderate P3, minor P4. */
export type Rank = "P1" | "P2" | "P3" | "P4";

/** Where a failing element sat in the saved screenshot, in CSS pixels of the full page. */
export interface ElementBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ItemExample {
  page: string;
  target: string;
  html: string;
  /** Present when the scan saved a screenshot of this page. Same-origin URL the app can load. */
  screenshotUrl?: string;
  /** Present when the element's position could be measured. */
  box?: ElementBox;
  /** Full-page size of the screenshot, so the box can be scaled. */
  pageSize?: { width: number; height: number };
}

export interface WorkItem {
  /** Stable across scans of the same site, so status carries over. */
  id: string;
  kind: ItemKind;
  /** One plain sentence: what is wrong. */
  title: string;
  severity: Impact;
  rank: Rank;
  owner: ItemOwner;
  usedFor: UsedFor[];
  status: ItemStatus;
  /** Number of failing elements (web), files (pdf) or embeds (media). */
  count: number;
  pages: string[];
  /** axe rule ids merged into this item. Empty for PDFs and media. */
  ruleIds: string[];
  /** WCAG success criteria, e.g. "1.4.1". */
  wcag: string[];
  /** Who is affected and why it matters. Plain language. */
  why: string;
  /** What to change. `before`/`after` are short code snippets when we can propose one. */
  fix: { text: string; before?: string; after?: string };
  helpUrl?: string;
  examples: ItemExample[];
  /** Set for kind "pdf". A group item lists several files in `files`. */
  /** Forms this item is about: the form(s) on a page, or the fields in a PDF. Present on kind "form" and on PDF items that are forms. */
  forms?: FormSummary[];
  pdf?: {
    files: { url: string; hint: PdfHint; use?: PdfUse; pages?: number; documentId?: string }[];
    nextStep: string;
  };
  /** Set for kind "media". */
  media?: {
    embeds: { page: string; src: string; provider: string; title: string | null; captions: "present" | "none" | "unknown" }[];
  };
  /** Newest last. Status changes, notes, re-check results. */
  history: HistoryEntry[];
}

export interface ReportView {
  site: {
    startUrl: string;
    scannedAt: string;
    platform: string | null;
    complianceDate: string;
  };
  coverage: {
    pagesScanned: number;
    /** Pages found but not scanned because of the page limit. */
    pagesNotScanned: number;
    pdfsFound: number;
    pdfsAnalyzed: number;
    skipped: { url: string; reason: string }[];
    stoppedBy?: "time" | "user";
  };
  /** All items. The page filters and sorts them; sizes stay in the hundreds. */
  items: WorkItem[];
}
