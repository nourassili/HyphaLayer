import { Router } from "express";
import multer from "multer";
import { createHash } from "node:crypto";
import { db } from "../db/index.ts";
import { documents } from "../db/schema.ts";
import { eq, and } from "drizzle-orm";
import type { DocumentStatus, DocumentStatusResponse } from "@hyphalayer/types";
import { storage } from "../storage/index.ts";
import { pdfAnalysisQueue } from "../queue/index.ts";
import { requireAuth, type AuthedRequest } from "../middleware/requireAuth.ts";

export const documentsRouter = Router();

// Keep files in memory for hashing before we decide the storage key
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === "application/pdf") return cb(null, true);
    cb(new Error("Only PDF files are accepted"));
  },
});

// POST /api/documents
// Upload a PDF, deduplicate by hash, enqueue analysis
documentsRouter.post(
  "/",
  requireAuth,
  upload.single("file"),
  async (req, res) => {
    const authed = req as AuthedRequest;

    if (!req.file) {
      res.status(400).json({ error: "No file uploaded" });
      return;
    }

    const buffer = req.file.buffer;
    const fileHash = createHash("sha256").update(buffer).digest("hex");
    const orgId = authed.session.orgId;

    // Dedup: same file + same org → return existing document
    const existing = await db.query.documents.findFirst({
      where: and(
        eq(documents.orgId, orgId),
        eq(documents.fileHash, fileHash)
      ),
    });

    if (existing) {
      res.status(200).json({ document: existing, deduplicated: true });
      return;
    }

    const docId = crypto.randomUUID();
    const storageKey = `uploads/${orgId}/${docId}.pdf`;

    await storage.put(storageKey, buffer);

    const [doc] = await db
      .insert(documents)
      .values({
        id: docId,
        orgId,
        filename: `${docId}.pdf`,
        originalFilename: req.file.originalname,
        fileHash,
        storagePath: storageKey,
        storageProvider: "local",
        bytes: buffer.length,
        uploadedBy: authed.session.userId,
        status: "queued",
      })
      .returning();

    await pdfAnalysisQueue.add("analyze", {
      documentId: doc.id,
      orgId: doc.orgId,
      storagePath: doc.storagePath,
      storageProvider: "local",
    });

    res.status(201).json({ document: doc, deduplicated: false });
  }
);

// GET /api/documents/:id/status
// Small and cheap on purpose: the frontend polls this while a document is processing.
documentsRouter.get("/:id/status", requireAuth, async (req, res) => {
  const authed = req as AuthedRequest;
  const doc = await db.query.documents.findFirst({
    columns: { id: true, status: true, errorMessage: true, updatedAt: true },
    where: and(eq(documents.id, req.params.id), eq(documents.orgId, authed.session.orgId)),
  });
  if (!doc) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const body: DocumentStatusResponse = {
    id: doc.id,
    status: doc.status as DocumentStatus,
    errorMessage: doc.errorMessage,
    updatedAt: doc.updatedAt.toISOString(),
  };
  res.json(body);
});

// GET /api/documents/:id
documentsRouter.get("/:id", requireAuth, async (req, res) => {
  const authed = req as AuthedRequest;
  const doc = await db.query.documents.findFirst({
    where: and(
      eq(documents.id, req.params.id),
      eq(documents.orgId, authed.session.orgId)
    ),
  });
  if (!doc) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json({ document: doc });
});

// GET /api/documents
documentsRouter.get("/", requireAuth, async (req, res) => {
  const authed = req as AuthedRequest;
  const docs = await db.query.documents.findMany({
    where: eq(documents.orgId, authed.session.orgId),
    orderBy: (d, { desc }) => [desc(d.createdAt)],
  });
  res.json({ documents: docs });
});
