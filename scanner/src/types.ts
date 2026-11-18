export type Impact = "critical" | "serious" | "moderate" | "minor";

/** The page region an element sits in. Header, nav and footer usually come from the site template. */
export type Landmark = "header" | "nav" | "footer" | "main";

/** One axe violation node on one page, before grouping. */
export interface Violation {
  ruleId: string;
  impact: Impact;
  help: string;
  helpUrl: string;
  /** axe target selector, joined for nested frames. */
  target: string;
  html: string;
  /** Null when the element is outside any landmark or its selector could not be resolved. */
  landmark: Landmark | null;
}

export interface ImageEvidence {
  src: string;
  /** Null when the attribute is missing. An empty string is an explicit blank alt. */
  alt: string | null;
}

export interface NamedControl {
  /** Accessible name as read from aria-label, visible text, or title. */
  name: string;
  href?: string;
}

export interface PageResult {
  url: string;
  title: string;
  lang: string | null;
  /** Detected CMS or vendor, e.g. "WordPress" or "Granicus (possible)"; null when unknown. */
  platform: string | null;
  pdfLinks: string[];
  violations: Violation[];
  /** Capped accessibility tree. Saved so a later review step can judge meaning. */
  tree?: string;
  images?: ImageEvidence[];
  links?: NamedControl[];
  buttons?: NamedControl[];
  /** File name of the full-page screenshot, inside evidenceDir. */
  screenshot?: string;
}

export interface SkippedPage {
  url: string;
  reason: string;
}

/** One concrete occurrence of a finding, so the fixer can find it. */
export interface Example {
  page: string;
  target: string;
  html: string;
}

export interface Finding {
  /** Stable id for the same problem in the same component; used to compare scans over time. */
  key: string;
  ruleId: string;
  impact: Impact;
  help: string;
  helpUrl: string;
  target: string;
  /** One example of the offending HTML. */
  html: string;
  /** Landmark of the first instance seen. */
  landmark: Landmark | null;
  pages: string[];
  /** Number of offending elements across all pages (pages.length counts pages only). */
  instances: number;
  /** The first few occurrences (capped), starting with the one shown as target/html. */
  examples: Example[];
  scope: "sitewide" | "page";
}

/** What the PDF structure tree says. Counts only; a person still checks reading order. */
export interface PdfStructure {
  /** Structure roles such as "H1" or "H1: Agenda", capped. */
  headings: string[];
  tables: number;
  headerCells: number;
  figures: number;
  figuresWithAlt: number;
}

/** Rule-based first guess about a PDF. A person makes the archive, remove, web page or fix decision. */
export type PdfHint =
  | "scanned" // no extractable text: image-only, needs OCR before it can be tagged
  | "untagged" // has text but no structure tree: needs tagging
  | "incomplete" // tagged, but missing a title or language
  | "verify" // tagged with title and language: check by hand, tools can't prove it is accessible
  | "encrypted"
  | "unreadable"; // could not be downloaded or parsed

export interface PdfResult {
  url: string;
  hint: PdfHint;
  /** Why the file could not be analyzed (hint "unreadable"), or other notes. */
  note?: string;
  bytes?: number;
  pages?: number;
  tagged?: boolean;
  title?: string | null;
  lang?: string | null;
  /** Extractable text found on the first pages. */
  hasText?: boolean;
  /** Text from the first pages, capped. Empty when the file is a scan or encrypted. */
  textSample?: string;
  /** Headings, tables, and figures read from the structure tree. */
  structure?: PdfStructure;
  /** ISO date from the PDF's modification date or the Last-Modified header. */
  modified?: string | null;
  /** True when the file looks old. A hint only; the archive exception depends on more than age. */
  archiveCandidate?: boolean;
}

export interface ScanSummary {
  startUrl: string;
  scannedAt: string;
  pages: PageResult[];
  skipped: SkippedPage[];
  /** Detected CMS or vendor, e.g. "WordPress" or "Granicus (possible)"; null when unknown. */
  platform: string | null;
  pdfLinks: string[];
  /** True when the PDFs were downloaded and analyzed (otherwise they are only listed). */
  pdfsInspected: boolean;
  pdfs: PdfResult[];
  /** PDF links beyond the --max-pdfs limit, which were listed but not analyzed. */
  pdfsNotInspected: number;
  /** URLs still waiting when the page limit was reached. Absent on scans saved before this field existed. */
  unscanned?: number;
  /** Directory of full-page screenshots, when the crawl was asked to save them. */
  evidenceDir?: string;
  /** Present only when a model reviewed the saved evidence. */
  review?: ScanReview;
  /** Set when a review was requested and the model call failed. The scan itself still succeeded. */
  reviewError?: string;
  findings: Finding[];
}

export interface ReviewNote {
  url: string;
  kind: "page" | "pdf";
  /** One sentence. A judgment about the evidence, not a conformance claim. */
  text: string;
  confidence: "high" | "low";
}

export interface ScanReview {
  model: string;
  notes: ReviewNote[];
  /** Pages and PDFs left out of the request because of the cap. */
  omitted: number;
}
