import { randomBytes } from "node:crypto";
import type { Storage } from "./storage.ts";
import type { PageResult, ScanSummary } from "./types.ts";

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

const MAX_LINK_HOSTS = 30;
const MAX_FORM_FIELDS = 60;

/** Hosts of the page's links that leave its own host, e.g. a payment processor. Capped. */
export function linkHostsOf(page: Pick<PageResult, "url" | "links" | "linkHosts">): string[] {
  if (page.linkHosts) return page.linkHosts;
  let own = "";
  try {
    own = new URL(page.url).hostname;
  } catch {
    return [];
  }
  const hosts = new Set<string>();
  for (const link of page.links ?? []) {
    try {
      const u = new URL(link.href ?? "", page.url);
      if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname !== own) hosts.add(u.hostname.toLowerCase());
    } catch {
      // not a link we can read
    }
    if (hosts.size >= MAX_LINK_HOSTS) break;
  }
  return [...hosts].sort();
}

/**
 * A copy of the scan small enough to keep and render.
 * Page text, image lists, the accessibility tree and PDF text samples stay off this record.
 * What the accessibility report needs stays: page size, media, the screenshot key and off-site link hosts.
 * Finding examples (with their element boxes) are kept in `findings`, so page violations are dropped.
 * PDF text used for a suggestion lives on the document record instead.
 */
export function forReport(summary: ScanSummary): ScanSummary {
  return {
    ...summary,
    evidenceDir: undefined,
    pages: summary.pages.map((p) => {
      const page: PageResult = {
        url: p.url,
        title: p.title,
        lang: p.lang,
        platform: p.platform,
        pdfLinks: p.pdfLinks,
        violations: [],
      };
      if (p.screenshotKey) page.screenshotKey = p.screenshotKey;
      if (p.pageSize) page.pageSize = p.pageSize;
      if (p.media?.length) page.media = p.media;
      if (p.forms?.length) page.forms = p.forms.map((f) => ({ ...f, fields: f.fields.slice(0, MAX_FORM_FIELDS) }));
      const hosts = linkHostsOf(p);
      if (hosts.length) page.linkHosts = hosts;
      return page;
    }),
    pdfs: summary.pdfs.map((p) => {
      const copy = { ...p };
      delete copy.textSample;
      if (copy.form && copy.form.fields.length > 60) copy.form = { ...copy.form, fields: copy.form.fields.slice(0, 60), fieldsTruncated: true };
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
