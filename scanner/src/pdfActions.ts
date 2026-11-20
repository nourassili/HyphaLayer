import type { PdfHint, PdfResult, PdfUse } from "./types.ts";

/**
 * What a person should do next with a PDF, from the signals we already have.
 * Hints only — never a legal conclusion or a conformance claim.
 */
export type PdfAction = "fix" | "archive-review" | "human";

export const ACTION_LABELS: Record<PdfAction, string> = {
  fix: "Likely fix",
  "archive-review": "Review for archive",
  human: "Needs a human",
};

/** Structural problems that usually mean remediation or replacement if the file is still needed. */
const NEEDS_FIX: ReadonlySet<PdfHint> = new Set(["scanned", "untagged", "incomplete", "encrypted"]);

export interface PdfActionInput {
  hint: PdfHint;
  use?: PdfUse;
  archiveCandidate?: boolean;
}

/** Pick one action bucket from hint + use/archive signals. */
export function pdfAction(p: PdfActionInput): PdfAction {
  if (p.hint === "unreadable") return "human";
  if (p.use === "unknown") return "human";
  // Pre-deadline (or the older 3-year flag) and not in use: spend time on archive review first.
  if (p.use === "pre-deadline" || (p.use === undefined && p.archiveCandidate)) return "archive-review";
  if (NEEDS_FIX.has(p.hint)) return "fix";
  return "human";
}

/** One plain sentence a clerk can act on. */
export function pdfNextStep(p: PdfActionInput): string {
  const action = pdfAction(p);
  if (action === "archive-review") {
    return "Dated before the compliance window and not clearly tied to a live service — review for archive, remove, or keep.";
  }
  if (action === "fix") {
    switch (p.hint) {
      case "scanned":
        return "Likely still needed and looks like a scan — OCR then tag, or replace with a web page.";
      case "untagged":
        return "Likely still needed and untagged — remediate or replace with a web page.";
      case "incomplete":
        return "Likely still needed — add a document title and/or language, then verify by hand.";
      case "encrypted":
        return "Likely still needed but encrypted — unlock or replace so it can be checked.";
      default:
        return "Likely still needed — fix accessibility issues or replace with a web page.";
    }
  }
  switch (p.hint) {
    case "unreadable":
      return "Could not download or read this file — check the link, then decide fix vs archive.";
    case "verify":
      return "Looks structured — spot-check with a screen reader; tools cannot prove it is accessible.";
    default:
      return "Not enough signal to auto-sort — a person should decide fix vs archive.";
  }
}

export interface PdfActionRow {
  url: string;
  action: PdfAction;
  nextStep: string;
  hint: PdfHint;
  use?: PdfUse;
}

export interface PdfActionSummary {
  fix: number;
  "archive-review": number;
  human: number;
  rows: PdfActionRow[];
}

/** Attach action + nextStep and count each bucket. Stable URL order within a bucket. */
export function summarizePdfActions(pdfs: PdfResult[]): PdfActionSummary {
  const rows: PdfActionRow[] = pdfs.map((p) => ({
    url: p.url,
    action: pdfAction(p),
    nextStep: pdfNextStep(p),
    hint: p.hint,
    use: p.use,
  }));
  const order: PdfAction[] = ["fix", "archive-review", "human"];
  rows.sort((a, b) => order.indexOf(a.action) - order.indexOf(b.action) || a.url.localeCompare(b.url));
  const summary: PdfActionSummary = { fix: 0, "archive-review": 0, human: 0, rows };
  for (const r of rows) summary[r.action]++;
  return summary;
}
