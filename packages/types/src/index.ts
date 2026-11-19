// Document processing lifecycle
export const DOCUMENT_STATUSES = ["queued", "extracting", "extracted", "assessing", "ready", "failed"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

// Assessment outcome per dimension
export type AssessmentStatus =
  | "pass"
  | "fail"
  | "needs_review"
  | "not_applicable"
  | "unable_to_assess";

// Finding severity
export type Severity = "critical" | "high" | "medium" | "low" | "informational";

// Finding lifecycle
export type FindingStatus =
  | "open"
  | "in_progress"
  | "resolved"
  | "verified"
  | "false_positive";

// Reviewer decision on a finding
export type ReviewDecision =
  | "confirmed"
  | "rejected"
  | "false_positive"
  | "escalated";

// Storage backends
export type StorageProviderType = "local" | "s3";

// Accessibility dimensions evaluated per document
export type AssessmentDimension =
  | "altTextQuality"
  | "headingStructure"
  | "tableHeaders"
  | "formLabels"
  | "linkText"
  | "colorContrast"
  | "readingOrder"
  | "navigation"
  | "plainLanguage"
  | "documentMetadata";

// Accessibility standards
export type AccessibilityStandard = "wcag22aa" | "pdfua" | "section508";

// User roles within an organization
export type OrgRole = "admin" | "analyst" | "reviewer";

// BullMQ job payloads
export interface PdfAnalysisJobData {
  documentId: string;
  orgId: string;
  storagePath: string;
  storageProvider: StorageProviderType;
}

// Structured LLM finding (what the LLM returns per dimension)
export interface LlmFinding {
  dimension: AssessmentDimension;
  status: AssessmentStatus;
  severity: Severity;
  location?: { page?: number; elementId?: string };
  evidence?: Record<string, unknown>;
  reason: string;
  recommendation: string;
  confidence: number;
  humanReviewRequired: boolean;
}

// What GET /api/documents/:id/status returns. The frontend polls this.
// errorMessage is always set when status is "failed".
export interface DocumentStatusResponse {
  id: string;
  status: DocumentStatus;
  errorMessage: string | null;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Extraction schema — the single JSON payload per document that the LLM layer
// reads. Bump EXTRACTION_SCHEMA_VERSION on any breaking change; payloads are
// stored per version so old extractions stay readable.
// ---------------------------------------------------------------------------
export const EXTRACTION_SCHEMA_VERSION = 1;

/** PDF user-space points, origin at the bottom-left of the page. */
export interface BoundingBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface RawPdfMetadata {
  /** Entries of the document Info dictionary as written, keyed by name (Title, Producer, ...). */
  info: Record<string, string>;
  /** /Lang from the catalog as written. */
  lang: string | null;
  /** First line of the file, e.g. "%PDF-1.7". */
  header: string | null;
  /** /Version from the catalog, which overrides the header when present. */
  catalogVersion: string | null;
  marked: boolean | null;
  hasStructTreeRoot: boolean;
  displayDocTitle: boolean | null;
}

export interface NormalizedPdfMetadata {
  title: string | null;
  author: string | null;
  /** BCP 47 style, e.g. "en-US". Null when missing or not a valid tag. */
  language: string | null;
  isTagged: boolean;
  isEncrypted: boolean;
  pageCount: number;
  pdfVersion: string | null;
  producer: string | null;
  creator: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  hasAcroform: boolean;
}

/** A problem that is certain from the metadata alone, so it needs no model. */
export interface ImmediateFinding {
  dimension: AssessmentDimension;
  wcagCriterion: string;
  severity: Severity;
  reason: string;
  recommendation: string;
  evidence: Record<string, unknown>;
}

export interface ExtractedHeading {
  position: number;
  /** 1 to 6. */
  level: number;
  text: string | null;
  page: number | null;
}

export interface ExtractedFigure {
  position: number;
  page: number | null;
  bbox: BoundingBox | null;
  /** Alt string. Null when there is no /Alt; "" when /Alt is present but empty. */
  alt: string | null;
  actualText: string | null;
  /** Text of an adjacent or nested Caption element. */
  caption: string | null;
}

export interface ExtractedTable {
  position: number;
  page: number | null;
  bbox: BoundingBox | null;
  headerCells: number;
}

export interface ExtractedPage {
  page: number;
  /** Non-space characters. Null for pages that were not sampled for text. */
  charCount: number | null;
  /** True when a sampled page has too little text to be a text page. Null if not sampled. */
  isScanned: boolean | null;
  hasFigure: boolean;
  hasTable: boolean;
  /** Where the rendered PNG is stored. Null when the page was not rendered. */
  render: { storageKey: string; widthPx: number; heightPx: number } | null;
}

export interface ExtractionPayload {
  schemaVersion: number;
  extractedAt: string;
  metadata: { raw: RawPdfMetadata; normalized: NormalizedPdfMetadata };
  /** Present for every document, including ones with no structure tree. */
  structure: {
    hasStructTree: boolean;
    headings: ExtractedHeading[];
    figures: ExtractedFigure[];
    tables: ExtractedTable[];
    /** Structure nodes were not read because the tree was too large or too deep. */
    truncated: boolean;
  };
  text: {
    /** First pages only, capped. Empty for scans and encrypted files. */
    sample: string;
    sampledPages: number;
    /** True when the sampled pages together have too little text. */
    isScanned: boolean;
  };
  pages: ExtractedPage[];
  /** Metadata problems found without a model: missing title, missing language. */
  immediateFindings: ImmediateFinding[];
  /** Things that did not work but did not stop extraction (a page that failed to render, ...). */
  warnings: string[];
}
