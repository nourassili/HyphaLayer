// Document processing lifecycle
export type DocumentStatus =
  | "queued"
  | "extracting"
  | "extracted"
  | "assessing"
  | "ready"
  | "failed";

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
  | "plainLanguage";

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
