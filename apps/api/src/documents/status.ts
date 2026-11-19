import { and, eq, inArray } from "drizzle-orm";
import type { DocumentStatus } from "@hyphalayer/types";
import { db } from "../db/index.ts";
import { documents } from "../db/schema.ts";
import { allowedFrom, failureReason } from "./lifecycle.ts";

export class InvalidTransitionError extends Error {
  constructor(documentId: string, to: DocumentStatus) {
    super(`Document ${documentId} cannot move to "${to}" from its current status`);
  }
}

/** Move a document to a non-failed status. Throws if the lifecycle does not allow it from where the document is. */
export async function markStatus(documentId: string, to: Exclude<DocumentStatus, "failed">): Promise<void> {
  const rows = await db
    .update(documents)
    // Leaving "failed" (a re-run) clears the old reason.
    .set({ status: to, errorMessage: null, updatedAt: new Date() })
    .where(and(eq(documents.id, documentId), inArray(documents.status, allowedFrom(to))))
    .returning({ id: documents.id });
  if (rows.length === 0) throw new InvalidTransitionError(documentId, to);
}

/** Move a document to "failed". A reason is required; the database also refuses a failed row without one. */
export async function markFailed(documentId: string, reason: unknown): Promise<void> {
  const rows = await db
    .update(documents)
    .set({ status: "failed", errorMessage: failureReason(reason), updatedAt: new Date() })
    .where(and(eq(documents.id, documentId), inArray(documents.status, allowedFrom("failed"))))
    .returning({ id: documents.id });
  if (rows.length === 0) throw new InvalidTransitionError(documentId, "failed");
}
