import type { Finding, ScanSummary } from "./types.ts";

/** Bump when the saved file's shape changes in a way old files cannot be compared. */
export const SAVED_SCAN_VERSION = 1;

export interface SavedScan {
  version: number;
  summary: ScanSummary;
}

export function serializeScan(summary: ScanSummary): string {
  const saved: SavedScan = { version: SAVED_SCAN_VERSION, summary };
  return JSON.stringify(saved, null, 2) + "\n";
}

/** Read a file written by serializeScan. Throws an Error with a plain message if it is not one. */
export function parseScan(text: string): ScanSummary {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("not valid JSON");
  }
  const saved = data as Partial<SavedScan> | null;
  if (!saved || typeof saved !== "object" || typeof saved.version !== "number" || !saved.summary) {
    throw new Error("not a saved scan (expected a .json file written by this tool)");
  }
  if (saved.version !== SAVED_SCAN_VERSION) {
    throw new Error(`saved scan is version ${saved.version}, this tool reads version ${SAVED_SCAN_VERSION}`);
  }
  const s = saved.summary;
  if (!Array.isArray(s.pages) || !Array.isArray(s.findings) || !Array.isArray(s.pdfLinks)) {
    throw new Error("saved scan is missing pages, findings or PDF links");
  }
  return s;
}

export interface Comparison {
  previousScannedAt: string;
  previousUrl: string;
  /** In this scan but not the last one. */
  added: Finding[];
  /** In the last scan, absent now, on a page that was scanned again. */
  fixed: Finding[];
  /** In the last scan, absent now, but none of its pages were scanned this time, so it is not known to be fixed. */
  notRechecked: Finding[];
  /** In both scans. */
  unchanged: Finding[];
  newPdfs: string[];
  removedPdfs: string[];
  /** True when the two scans did not cover the same pages, so differences may be coverage rather than change. */
  coverageDiffers: boolean;
  /** True when the previous scan was of a different site. */
  differentSite: boolean;
}

/** What changed since the previous scan, matched by each finding's stable key. */
export function compareScans(previous: ScanSummary, current: ScanSummary): Comparison {
  const prevKeys = new Map(previous.findings.map((f) => [f.key, f]));
  const currKeys = new Map(current.findings.map((f) => [f.key, f]));
  const currPages = new Set(current.pages.map((p) => p.url));
  const prevPages = new Set(previous.pages.map((p) => p.url));

  const added = current.findings.filter((f) => !prevKeys.has(f.key));
  const unchanged = current.findings.filter((f) => prevKeys.has(f.key));
  const gone = previous.findings.filter((f) => !currKeys.has(f.key));
  const fixed = gone.filter((f) => f.pages.some((p) => currPages.has(p)));
  const notRechecked = gone.filter((f) => !f.pages.some((p) => currPages.has(p)));

  const prevPdfs = new Set(previous.pdfLinks);
  const currPdfs = new Set(current.pdfLinks);

  const sameCoverage = prevPages.size === currPages.size && [...prevPages].every((p) => currPages.has(p));

  return {
    previousScannedAt: previous.scannedAt,
    previousUrl: previous.startUrl,
    added,
    fixed,
    notRechecked,
    unchanged,
    newPdfs: current.pdfLinks.filter((u) => !prevPdfs.has(u)),
    removedPdfs: previous.pdfLinks.filter((u) => !currPdfs.has(u)),
    coverageDiffers: !sameCoverage,
    differentSite: new URL(previous.startUrl).origin !== new URL(current.startUrl).origin,
  };
}
