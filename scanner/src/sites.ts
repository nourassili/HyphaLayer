import { randomBytes } from "node:crypto";
import type { Storage } from "./storage.ts";
import type { ScanSummary } from "./types.ts";

/** Pointer to the one site the app is working on. Older scans stay reachable by their share link. */
export const LATEST_KEY = "sites/latest";

export interface SiteRecord {
  id: string;
  /** Secret for the public report URL. Knowing it is the only way to open the report. */
  shareToken: string;
  startUrl: string;
  startedAt: string;
  scannedAt: string;
  complianceDate?: string;
  summary: ScanSummary;
}

export const siteKey = (id: string) => `sites/${id}.json`;
export const sharePointer = (token: string) => `shares/${token}`;

/**
 * A copy of the scan small enough to keep and render.
 * Page text, image lists and PDF text samples stay off this record.
 * PDF text used for a suggestion lives on the document record instead.
 */
export function forReport(summary: ScanSummary): ScanSummary {
  return {
    ...summary,
    evidenceDir: undefined,
    pages: summary.pages.map((p) => ({
      url: p.url,
      title: p.title,
      lang: p.lang,
      platform: p.platform,
      pdfLinks: p.pdfLinks,
      violations: [],
    })),
    pdfs: summary.pdfs.map((p) => {
      const copy = { ...p };
      delete copy.textSample;
      return copy;
    }),
  };
}

export async function saveSite(
  storage: Storage,
  input: { id: string; startUrl: string; startedAt: string; summary: ScanSummary },
): Promise<SiteRecord> {
  const shareToken = randomBytes(16).toString("hex");
  const summary = forReport(input.summary);
  const record: SiteRecord = {
    id: input.id,
    shareToken,
    startUrl: input.startUrl,
    startedAt: input.startedAt,
    scannedAt: summary.scannedAt,
    complianceDate: summary.complianceDate,
    summary,
  };
  await storage.put(siteKey(input.id), Buffer.from(JSON.stringify(record)), "application/json");
  await storage.put(sharePointer(shareToken), Buffer.from(input.id), "text/plain");
  await storage.put(LATEST_KEY, Buffer.from(input.id), "text/plain");
  return record;
}

export async function readSite(storage: Storage, id: string): Promise<SiteRecord | null> {
  const bytes = await storage.get(siteKey(id));
  if (!bytes) return null;
  try {
    const record = JSON.parse(Buffer.from(bytes).toString("utf8")) as SiteRecord;
    if (!record?.id || !record.summary || !record.shareToken) return null;
    return record;
  } catch {
    return null;
  }
}

export async function readLatestSite(storage: Storage): Promise<SiteRecord | null> {
  const bytes = await storage.get(LATEST_KEY);
  if (!bytes) return null;
  const id = Buffer.from(bytes).toString("utf8").trim();
  return id ? readSite(storage, id) : null;
}

/**
 * Add PDF addresses to the current site, so files a person adds by hand show up in the same review
 * as the ones the crawl found. Returns the site, or null when nothing has been scanned yet.
 */
export async function addPdfLinks(storage: Storage, urls: string[]): Promise<SiteRecord | null> {
  const site = await readLatestSite(storage);
  if (!site) return null;
  const merged = [...new Set([...site.summary.pdfLinks, ...urls])];
  if (merged.length === site.summary.pdfLinks.length) return site;
  const next: SiteRecord = { ...site, summary: { ...site.summary, pdfLinks: merged } };
  await storage.put(siteKey(site.id), Buffer.from(JSON.stringify(next)), "application/json");
  return next;
}

export async function siteByShare(storage: Storage, token: string): Promise<SiteRecord | null> {
  if (!/^[a-f0-9]{32}$/.test(token)) return null;
  const bytes = await storage.get(sharePointer(token));
  if (!bytes) return null;
  return readSite(storage, Buffer.from(bytes).toString("utf8").trim());
}
