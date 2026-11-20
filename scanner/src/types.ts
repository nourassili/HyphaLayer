import type { ElementBox } from "./contract.ts";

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
  /** Where the element sits on the full page, in CSS pixels. Absent when it could not be measured. */
  box?: ElementBox;
  /** Origin of the iframe the element is inside, e.g. "https://www.youtube.com". Absent for the page itself. */
  frameOrigin?: string;
}

/** A video or audio player on a page. Captions on hosted players can only be checked by hand. */
export interface MediaEmbed {
  kind: "iframe" | "video" | "audio";
  src: string;
  /** "YouTube", "Vimeo", ... for hosted players; "Video" or "Audio" for the page's own files. */
  provider: string;
  title: string | null;
  /** "present" or "none" for <video>/<audio> with or without a captions track; "unknown" for hosted players. */
  captions: "present" | "none" | "unknown";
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
  /** File name of the full-page screenshot, inside evidenceDir or handed to onScreenshot. */
  screenshot?: string;
  /** Storage key the screenshot was saved under, when the caller stored it (see crawl's onScreenshot). */
  screenshotKey?: string;
  /** Full size of the page in CSS pixels, the frame element boxes are measured in. */
  pageSize?: { width: number; height: number };
  /** Video and audio players found on the page. */
  media?: MediaEmbed[];
  /** Forms found on the page, with what the scan could see about each field. */
  forms?: FormSummary[];
  /** Hosts of off-site links, kept on the saved site so "used for" can be worked out later. */
  linkHosts?: string[];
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
  box?: ElementBox;
  frameOrigin?: string;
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
  /** Set when the first instance sits inside an iframe. */
  frameOrigin?: string;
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

export type FailureStage = "fetch" | "analyze";

/** Machine-readable reason, so failures can be counted and grouped in a report. */
export type FailureCode =
  | "HTTP_ERROR" // server answered with a non-2xx status
  | "TIMEOUT"
  | "NETWORK_ERROR" // DNS, connection reset, TLS and the like
  | "TOO_LARGE"
  | "NOT_PDF" // response body is not a PDF (often an HTML error page)
  | "PARSE_ERROR" // downloaded, but the file could not be read
  | "OVER_LIMIT" // found, but left alone because of the --max-pdfs limit
  | "ROBOTS_BLOCKED"; // robots.txt does not allow the request, or could not be read

export interface DocFailure {
  stage: FailureStage;
  code: FailureCode;
  message: string;
  httpStatus?: number;
}

/**
 * A first guess about the ADA pre-existing documents exception. A hint, never a verdict:
 * the exception also depends on whether the file is still used to reach a service.
 */
export type PdfUse =
  | "in-use" // linked from a service page, or named like a form
  | "pre-deadline" // dated before the compliance date and not linked from a service page
  | "after-deadline" // dated on or after the compliance date
  | "unknown"; // no usable date

export interface PdfResult {
  url: string;
  hint: PdfHint;
  /** Why the file could not be analyzed (hint "unreadable"), or other notes. Same text as failure.message. */
  note?: string;
  /** Set when the file could not be fetched or analyzed (hint "unreadable"). */
  failure?: DocFailure;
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
  /** Fillable fields, when the file has a form. */
  form?: FormSummary;
  /** ISO date from the PDF's modification date or the Last-Modified header. */
  modified?: string | null;
  /** True when the file is over 3 years old. Superseded by `use`, kept so older saved scans still read. */
  archiveCandidate?: boolean;
  /** Pages that link to this file. Empty when it was found only in a sitemap. */
  linkedFrom?: string[];
  use?: PdfUse;
  /** One plain sentence on why `use` was chosen. */
  useReason?: string;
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
  /** The date `use` was judged against (YYYY-MM-DD). Absent on scans saved before this field existed. */
  complianceDate?: string;
  /** URLs still waiting when the page limit was reached. Absent on scans saved before this field existed. */
  unscanned?: number;
  /** Set when the crawl ended early: the time limit ran out, or a person stopped it. */
  stoppedBy?: "time" | "user";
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

/* ---------- Forms: PDF fields and web forms share one shape so the report can show both ---------- */

export type FormFieldKind = "text" | "checkbox" | "radio" | "dropdown" | "list" | "button" | "signature" | "file" | "other";

export interface FormFieldInfo {
  /** Field name (PDF) or the control's name or id (web). */
  name: string;
  kind: FormFieldKind;
  /** What a screen reader would announce: the PDF tooltip, or the web accessible name. Null when there is none. */
  label: string | null;
  /** Web only: where the name came from. "placeholder" and "none" are the weak cases. */
  labelSource?: "label" | "aria-label" | "aria-labelledby" | "title" | "placeholder" | "none";
  required: boolean;
  /** PDF: 1-based page the field sits on. */
  page?: number;
  /** Web: selector that finds the control again. */
  selector?: string;
  /** Radio buttons and checkboxes that share a name are one group; this is that name. */
  group?: string;
  /** PDF radio groups: how many choices the group has. */
  options?: number;
}

/** One kind of problem on one form. Codes are short and stable so they can be counted. */
export interface FormIssue {
  code: string;
  /** One plain sentence. */
  text: string;
  /** WCAG success criteria it relates to, e.g. "3.3.2". */
  wcag: string[];
  /** Fields affected. */
  count: number;
  /** A few field names so the fixer can find them. Capped. */
  fields: string[];
}

export interface FormSummary {
  kind: "pdf" | "web";
  /** Web: the page the form is on. */
  page?: string;
  /** Web: selector for the <form> or the embedding iframe. */
  selector?: string;
  /** Web: a human name for the form: its aria-label, nearest heading or legend, else the page title. */
  name?: string | null;
  /** Web: where the form submits to, as written. */
  action?: string | null;
  /** Web: set when the form is an embed from another site (Typeform, JotForm, Google Forms, a payment page...). */
  thirdPartyHost?: string | null;
  fieldCount: number;
  /** The first fields only (capped), in reading order. */
  fields: FormFieldInfo[];
  fieldsTruncated?: boolean;
  /** Web: more than one step or page of questions. */
  multiStep?: boolean;
  issues: FormIssue[];
}
