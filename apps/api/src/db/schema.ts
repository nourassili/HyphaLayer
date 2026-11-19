import {
  pgTable,
  uuid,
  text,
  boolean,
  integer,
  real,
  timestamp,
  jsonb,
  unique,
  index,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { DOCUMENT_STATUSES } from "@hyphalayer/types";

// ---------------------------------------------------------------------------
// Better Auth tables — managed by Better Auth, defined here so drizzle-kit
// includes them in db:push. Do not edit these manually.
// ---------------------------------------------------------------------------
export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("emailVerified").notNull(),
  image: text("image"),
  createdAt: timestamp("createdAt").notNull(),
  updatedAt: timestamp("updatedAt").notNull(),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expiresAt").notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("createdAt").notNull(),
  updatedAt: timestamp("updatedAt").notNull(),
  ipAddress: text("ipAddress"),
  userAgent: text("userAgent"),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  activeOrganizationId: text("activeOrganizationId"),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("accountId").notNull(),
  providerId: text("providerId").notNull(),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("accessToken"),
  refreshToken: text("refreshToken"),
  idToken: text("idToken"),
  accessTokenExpiresAt: timestamp("accessTokenExpiresAt"),
  refreshTokenExpiresAt: timestamp("refreshTokenExpiresAt"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("createdAt").notNull(),
  updatedAt: timestamp("updatedAt").notNull(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expiresAt").notNull(),
  createdAt: timestamp("createdAt"),
  updatedAt: timestamp("updatedAt"),
});

// Organization plugin
export const organization = pgTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").unique(),
  logo: text("logo"),
  createdAt: timestamp("createdAt").notNull(),
  metadata: text("metadata"),
});

export const member = pgTable("member", {
  id: text("id").primaryKey(),
  organizationId: text("organizationId")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  role: text("role").notNull(),
  createdAt: timestamp("createdAt").notNull(),
});

export const invitation = pgTable("invitation", {
  id: text("id").primaryKey(),
  organizationId: text("organizationId")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role"),
  status: text("status").notNull(),
  expiresAt: timestamp("expiresAt").notNull(),
  inviterId: text("inviterId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  createdAt: timestamp("createdAt").notNull(),
});

// ---------------------------------------------------------------------------
// Documents — one row per uploaded PDF
// org_id references Better Auth's organization table (managed separately)
// ---------------------------------------------------------------------------
export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id").notNull(),
    filename: text("filename").notNull(),            // sanitized storage name
    originalFilename: text("original_filename").notNull(),
    fileHash: text("file_hash").notNull(),           // SHA-256; used for dedup
    storagePath: text("storage_path").notNull(),     // local path or S3 key
    storageProvider: text("storage_provider").notNull().default("local"),
    bytes: integer("bytes"),
    pageCount: integer("page_count"),
    pdfVersion: text("pdf_version"),
    producer: text("producer"),
    // queued → extracting → extracted → assessing → ready → failed (see documents/lifecycle.ts)
    status: text("status").notNull().default("queued"),
    // Why the document is in "failed". Required in that state, cleared when it leaves it.
    errorMessage: text("error_message"),
    uploadedBy: text("uploaded_by"),                // Better Auth user id
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // Same file uploaded twice by the same org is a no-op
    orgHashUniq: unique("documents_org_hash_uniq").on(t.orgId, t.fileHash),
    orgIdIdx: index("documents_org_id_idx").on(t.orgId),
    statusIdx: index("documents_status_idx").on(t.status),
    statusValid: check("documents_status_valid", sql.raw(`status in (${DOCUMENT_STATUSES.map((v) => `'${v}'`).join(", ")})`)),
    failedHasReason: check("documents_failed_has_reason", sql`status <> 'failed' or (error_message is not null and error_message <> '')`),
  })
);

// ---------------------------------------------------------------------------
// Document metadata — top-level PDF properties extracted in Stage 2
// ---------------------------------------------------------------------------
export const documentMetadata = pgTable("document_metadata", {
  id: uuid("id").primaryKey().defaultRandom(),
  documentId: uuid("document_id")
    .notNull()
    .unique()
    .references(() => documents.id, { onDelete: "cascade" }),
  title: text("title"),
  author: text("author"),
  language: text("language"),
  isTagged: boolean("is_tagged"),
  isEncrypted: boolean("is_encrypted"),
  hasText: boolean("has_text"),
  hasAcroform: boolean("has_acroform"),
  textSample: text("text_sample"),                  // first ~4000 chars
  rawMetadata: jsonb("raw_metadata"),               // as written in the file: Info dict, /Lang, header, ...
  normalizedMetadata: jsonb("normalized_metadata"), // cleaned copy: trimmed title, BCP 47 language, ISO dates
  modifiedAt: text("modified_at"),                  // ISO date from PDF metadata
  isArchiveCandidate: boolean("is_archive_candidate"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Extracted elements — every structural piece of the document
// element_type: heading | figure | table | table_cell | form_field |
//               link | bookmark | paragraph | page_text
// attributes is a flexible JSONB bag per element type:
//   heading:    { level: "H2", text: "Revenue" }
//   figure:     { altText: "...", hasAlt: true, caption: "...", isDecorative: false }
//   table:      { rows: 5, cols: 3, headerCells: 3, isComplex: false }
//   form_field: { partialName: "...", tooltip: "...", fieldType: "Tx", isRequired: true }
//   link:       { text: "...", uri: "...", isExternal: true }
//   bookmark:   { label: "...", destinationPage: 3, depth: 1 }
// ---------------------------------------------------------------------------
export const extractedElements = pgTable(
  "extracted_elements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    elementType: text("element_type").notNull(),
    pageNumber: integer("page_number"),
    positionInTree: integer("position_in_tree"),    // traversal order
    boundingBox: jsonb("bounding_box"),             // { x0, y0, x1, y1 }
    attributes: jsonb("attributes").notNull().default({}),
    extractedText: text("extracted_text"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    docIdx: index("elements_document_id_idx").on(t.documentId),
    typeIdx: index("elements_type_idx").on(t.elementType),
  })
);

// ---------------------------------------------------------------------------
// Extractions — the full payload the LLM layer reads, one per document per
// schema version. Stored so assessments can be re-run without re-extracting.
// ---------------------------------------------------------------------------
export const documentExtractions = pgTable(
  "document_extractions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    schemaVersion: integer("schema_version").notNull(),
    payload: jsonb("payload").notNull(),           // ExtractionPayload from @hyphalayer/types
    extractedAt: timestamp("extracted_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    docVersionUniq: unique("document_extractions_doc_version_uniq").on(t.documentId, t.schemaVersion),
  })
);

// ---------------------------------------------------------------------------
// Rendered pages — PNG stored locally (or S3 later); storage_path is the key
// Page 1 is always rendered, plus pages with figures or tables
// ---------------------------------------------------------------------------
export const renderedPages = pgTable(
  "rendered_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    pageNumber: integer("page_number").notNull(),
    storagePath: text("storage_path").notNull(),
    storageProvider: text("storage_provider").notNull().default("local"),
    widthPx: integer("width_px"),
    heightPx: integer("height_px"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    docPageUniq: unique("rendered_pages_doc_page_uniq").on(t.documentId, t.pageNumber),
  })
);

// ---------------------------------------------------------------------------
// Assessments — one per dimension per document
// A single document can have multiple assessments of the same dimension
// (e.g., after a prompt change or model upgrade — old ones are preserved)
// ---------------------------------------------------------------------------
export const assessments = pgTable(
  "assessments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    standard: text("standard").notNull().default("wcag22aa"), // wcag22aa | pdfua | section508
    dimension: text("dimension").notNull(),
    assessmentMethod: text("assessment_method").notNull(), // deterministic | llm | human
    modelId: text("model_id"),                             // e.g. "claude-sonnet-4-6"
    promptVersion: text("prompt_version"),                 // e.g. "alt-text-v1.2"
    // pass | fail | needs_review | not_applicable | unable_to_assess
    status: text("status").notNull(),
    confidence: real("confidence"),
    rawResponse: jsonb("raw_response"),                    // full LLM response, never discarded
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    docIdx: index("assessments_document_id_idx").on(t.documentId),
  })
);

// ---------------------------------------------------------------------------
// Findings — individual accessibility issues linked to a document element
// ---------------------------------------------------------------------------
export const findings = pgTable(
  "findings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    assessmentId: uuid("assessment_id").references(() => assessments.id),
    elementId: uuid("element_id").references(() => extractedElements.id),
    wcagCriterion: text("wcag_criterion"),              // e.g. "1.1.1", "1.3.1"
    dimension: text("dimension").notNull(),
    // critical | high | medium | low | informational
    severity: text("severity").notNull(),
    // open | in_progress | resolved | verified | false_positive
    status: text("status").notNull().default("open"),
    pageNumber: integer("page_number"),
    // { actualAltText, surroundingText, visualDescription, ... }
    evidence: jsonb("evidence"),
    explanation: text("explanation"),
    recommendation: text("recommendation"),
    detectionMethod: text("detection_method").notNull(), // deterministic | llm
    confidence: real("confidence"),
    humanReviewRequired: boolean("human_review_required").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    docIdx: index("findings_document_id_idx").on(t.documentId),
    statusIdx: index("findings_status_idx").on(t.status),
    severityIdx: index("findings_severity_idx").on(t.severity),
  })
);

// ---------------------------------------------------------------------------
// Human reviews — reviewer decisions on individual findings
// The original automated result is never overwritten; this is additive
// ---------------------------------------------------------------------------
export const humanReviews = pgTable("human_reviews", {
  id: uuid("id").primaryKey().defaultRandom(),
  findingId: uuid("finding_id")
    .notNull()
    .references(() => findings.id, { onDelete: "cascade" }),
  reviewerId: text("reviewer_id").notNull(),             // Better Auth user id
  // confirmed | rejected | false_positive | escalated
  decision: text("decision").notNull(),
  comments: text("comments"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }).notNull().defaultNow(),
});
