import type { PageResult, PdfResult, PdfUse } from "./types.ts";

/**
 * ADA Title II web rule compliance dates, as extended by the DOJ in April 2026.
 * Population of 50,000 or more; and under 50,000 plus special district governments.
 */
export const LARGE_ENTITY_DATE = "2027-04-26";
export const SMALL_ENTITY_DATE = "2028-04-26";
export const POPULATION_THRESHOLD = 50_000;

/** Used when the caller says nothing: the earlier date, so fewer files look like archive candidates. */
export const DEFAULT_COMPLIANCE_DATE = LARGE_ENTITY_DATE;

export function complianceDateFor(population: number): string {
  return population >= POPULATION_THRESHOLD ? LARGE_ENTITY_DATE : SMALL_ENTITY_DATE;
}

export const USE_LABELS: Record<PdfUse, string> = {
  "in-use": "Likely still in use",
  "pre-deadline": "Possible archive candidate",
  "after-deadline": "Dated after the deadline",
  unknown: "Date unknown",
};

/**
 * Words that mark a page, or a file name, as part of getting something done:
 * paying, applying, requesting, registering. Matched against whole words in the path.
 *
 * "service" / "services" is not included. Many municipal sites use /services/ as a
 * section for everything (news, bylaws, budgets), so matching it would flag almost
 * every PDF as still in use.
 */
const SERVICE_WORD = /^(?:pay\w*|bill\w*|permits?|licen[sc]es?|applica\w*|apply|forms?|regist\w*|requests?|renew\w*|enroll\w*|signup)$/;

function words(url: string): string[] {
  try {
    return new URL(url).pathname.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  } catch {
    return [];
  }
}

export function looksLikeService(url: string): boolean {
  return words(url).some((w) => SERVICE_WORD.test(w));
}

/** Pages that link to this PDF. A PDF found only in a sitemap has none. */
export function linkedFromPages(pdfUrl: string, pages: PageResult[]): string[] {
  return pages.filter((p) => p.pdfLinks.includes(pdfUrl)).map((p) => p.url);
}

function day(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * A first guess about whether the pre-existing documents exception might apply.
 * It never says "exempt": the exception also depends on whether the file is still used
 * to apply for or reach a service, and a person has to decide that.
 */
export function classifyUse(
  pdf: Pick<PdfResult, "url" | "modified">,
  linkedFrom: string[],
  complianceDate: string,
): { use: PdfUse; reason: string } {
  const servicePage = linkedFrom.find(looksLikeService);
  if (servicePage) {
    return { use: "in-use", reason: `linked from a service page (${new URL(servicePage).pathname})` };
  }
  if (looksLikeService(pdf.url)) {
    return { use: "in-use", reason: "the file name looks like a form or application" };
  }

  const modified = pdf.modified ? Date.parse(pdf.modified) : NaN;
  if (Number.isNaN(modified)) {
    return { use: "unknown", reason: "the file has no usable date" };
  }
  const cutoff = Date.parse(`${complianceDate}T00:00:00Z`);
  if (modified < cutoff) {
    return {
      use: "pre-deadline",
      reason: `last modified ${day(pdf.modified!)}, before ${complianceDate}, and not linked from a service page`,
    };
  }
  return { use: "after-deadline", reason: `last modified ${day(pdf.modified!)}, on or after ${complianceDate}` };
}

/** Add `use`, `useReason` and `linkedFrom` to every analyzed PDF. Returns new objects. */
export function withUse(pdfs: PdfResult[], pages: PageResult[], complianceDate: string): PdfResult[] {
  return pdfs.map((p) => {
    const linkedFrom = linkedFromPages(p.url, pages);
    const { use, reason } = classifyUse(p, linkedFrom, complianceDate);
    return { ...p, linkedFrom, use, useReason: reason };
  });
}

export function parseComplianceDate(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const t = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== value ? null : value;
}
