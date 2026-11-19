import type { DocumentStatus } from "@hyphalayer/types";

/**
 * Which status a document may move to from each status.
 * A status may repeat when a queue job is retried. Documents can be re-run from
 * extracted, ready or failed by going back to queued.
 */
export const TRANSITIONS: Record<DocumentStatus, readonly DocumentStatus[]> = {
  queued: ["extracting", "failed"],
  extracting: ["extracting", "extracted", "failed"],
  extracted: ["assessing", "queued", "failed"],
  assessing: ["assessing", "ready", "failed"],
  ready: ["queued"],
  failed: ["queued"],
};

export function canTransition(from: DocumentStatus, to: DocumentStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Statuses a document may be in right before moving to `to`. */
export function allowedFrom(to: DocumentStatus): DocumentStatus[] {
  return (Object.keys(TRANSITIONS) as DocumentStatus[]).filter((from) => canTransition(from, to));
}

const MAX_REASON = 1_000;

/** A failure reason that is always non-empty and short enough to show in the UI. */
export function failureReason(err: unknown): string {
  const text = (err instanceof Error ? err.message : String(err ?? "")).replace(/\s+/g, " ").trim();
  return (text || "Unknown error").slice(0, MAX_REASON);
}
