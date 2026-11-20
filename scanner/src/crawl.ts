import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import type { APIRequestContext } from "playwright";
import { scanPage } from "./scan.ts";
import type { PageResult, PdfResult, ScanSummary, SkippedPage } from "./types.ts";
import { groupFindings } from "./group.ts";
import { inspectPdf } from "./pdf.ts";
import { pickPlatform } from "./platform.ts";
import { ALLOW_ALL, blockedReason, loadRobots, USER_AGENT } from "./robots.ts";
import type { Robots } from "./robots.ts";
import { DEFAULT_COMPLIANCE_DATE, withUse } from "./triage.ts";
import { isKeyPage, loadSitemapUrls } from "./sitemap.ts";

export interface CrawlOptions {
  startUrl: string;
  maxPages: number;
  delayMs: number;
  timeoutMs?: number;
  /** Most links that may be checked with a request to see whether they are PDFs. Default 100. */
  maxVerify?: number;
  /** Extra pages to scan right after the start page, e.g. "/pay-a-bill". Relative URLs resolve against the start URL. */
  seeds?: string[];
  /**
   * Read the site's sitemap. URLs found only there are scanned after links from pages that loaded.
   * Key resident-service URLs come before the rest of the sitemap, and only fill spare budget.
   */
  sitemap?: boolean;
  /** When set, download and analyze up to this many PDFs. Left unset, PDFs are only listed. */
  maxPdfs?: number;
  /** When set, write one full-page screenshot per scanned page into this directory. */
  evidenceDir?: string;
  /**
   * When set, take one full-page JPEG screenshot per scanned page and hand it over, e.g. to put it in
   * storage. Return the storage key, and it is recorded on the page as `screenshotKey`.
   * See screenshotSaver in shots.ts.
   */
  onScreenshot?: (name: string, bytes: Uint8Array) => Promise<string | void> | string | void;
  /** Stop the whole crawl after this long and return what was found so far. Unset means no limit. */
  timeLimitMs?: number;
  /** Stop early and return what was found so far, e.g. when a person presses Stop. */
  signal?: AbortSignal;
  /** Called after each page, so a caller can show progress. */
  onProgress?: (p: { pages: number; pdfsFound: number }) => void;
  /** Skip robots.txt. Only for sites you own or have permission to scan. Default false. */
  ignoreRobots?: boolean;
  /** YYYY-MM-DD. PDFs dated before this and not linked from a service page are possible archive candidates. */
  complianceDate?: string;
}

/** Share of the time limit the page crawl may use when PDFs are also to be read. The rest is kept for the PDFs. */
export const PAGE_SHARE_OF_TIME = 0.7;

/** A short file name for a page screenshot. */
export function screenshotName(index: number, url: string): string {
  let slug = "page";
  try {
    slug = new URL(url).pathname.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 40) || "page";
  } catch {
    slug = "page";
  }
  return `${String(index + 1).padStart(3, "0")}-${slug}.jpg`;
}

/** Normalize a link: drop the hash, return null for anything off-origin or non-http. */
export function normalizeLink(href: string, base: string, origin: string): string | null {
  let u: URL;
  try {
    u = new URL(href, base);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.origin !== origin) return null;
  u.hash = "";
  // "/docs/index.html" and "/docs/" are the same page; scan it once.
  u.pathname = u.pathname.replace(/\/index\.html?$/i, "/");
  return u.href;
}

export function isPdf(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith(".pdf");
  } catch {
    return false;
  }
}

/**
 * Registrable domain, approximated without a public suffix list:
 * "www.santafenm.gov" -> "santafenm.gov", "docs.cityof.nm.us" -> "cityof.nm.us".
 * A two-letter top level with a short label before it ("nm.us", "co.uk")
 * keeps one more label. IP addresses and single-label hosts are returned whole.
 */
export function registrableDomain(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (/^[\d.]+$/.test(h) || h.includes(":")) return h;
  const labels = h.split(".");
  if (labels.length <= 2) return h;
  const tld = labels[labels.length - 1];
  const second = labels[labels.length - 2];
  const keep = tld.length === 2 && second.length <= 3 ? 3 : 2;
  return labels.slice(-keep).join(".");
}

/**
 * Paths where document management systems serve files without a ".pdf"
 * extension (CivicPlus "/DocumentCenter/View/123/Budget"), or where uploads
 * usually live. Such links are checked with a request before being trusted.
 */
const DOCUMENT_PATHS = [
  /\/DocumentCenter\/(?:Home\/)?View\//i,
  /\/ArchiveCenter\/ViewFile\//i,
  /\/ImageRepository\/Document/i,
  /\/media\//i,
  /\/sites\/[^/]+\/files\//i,
  /\/wp-content\/uploads\//i,
];

/** Extensions that are plainly not PDFs, so a request to check them would be wasted. */
const NOT_PDF_EXTENSION = /\.(?:jpe?g|png|gif|svg|webp|ico|css|js|mp[34]|mov|zip|docx?|xlsx?|pptx?|csv|txt)$/i;

export function isPossibleDocument(url: string): boolean {
  try {
    const path = new URL(url).pathname;
    if (isPdf(url) || NOT_PDF_EXTENSION.test(path)) return false;
    return DOCUMENT_PATHS.some((re) => re.test(path));
  } catch {
    return false;
  }
}

export type LinkClass =
  | { kind: "page"; url: string }
  | { kind: "pdf"; url: string }
  | { kind: "candidate"; url: string; sameOrigin: boolean }
  | { kind: "ignore" };

/**
 * Decide what a link is. Pages stay on the start origin. Documents may also
 * live on another host of the same site (files.example.gov, a CDN subdomain).
 */
export function classifyLink(href: string, base: string, origin: string): LinkClass {
  let u: URL;
  try {
    u = new URL(href, base);
  } catch {
    return { kind: "ignore" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { kind: "ignore" };
  u.hash = "";
  const sameOrigin = u.origin === origin;
  if (!sameOrigin && registrableDomain(u.hostname) !== registrableDomain(new URL(origin).hostname)) {
    return { kind: "ignore" };
  }
  if (isPdf(u.href)) return { kind: "pdf", url: u.href };
  if (isPossibleDocument(u.href)) return { kind: "candidate", url: u.href, sameOrigin };
  if (!sameOrigin) return { kind: "ignore" };
  return { kind: "page", url: normalizeLink(u.href, u.href, origin) ?? u.href };
}

export type Probe = "pdf" | "html" | "other" | "error";

export function probeKind(headers: Record<string, string>): Probe {
  const type = (headers["content-type"] ?? "").toLowerCase();
  const disposition = headers["content-disposition"] ?? "";
  if (type.includes("application/pdf") || type.includes("application/x-pdf")) return "pdf";
  if (/filename\*?=.*\.pdf/i.test(disposition)) return "pdf";
  if (type.includes("html")) return "html";
  return type ? "other" : "error";
}

/** Ask the server what a link is. HEAD first; some servers refuse it, so fall back to a one-byte GET. */
export async function probeDocument(request: APIRequestContext, url: string, timeout: number): Promise<Probe> {
  const head = await request.fetch(url, { method: "HEAD", timeout, failOnStatusCode: false }).catch(() => null);
  if (head && head.ok() && head.headers()["content-type"]) return probeKind(head.headers());
  const get = await request
    .get(url, { timeout, failOnStatusCode: false, headers: { Range: "bytes=0-0" } })
    .catch(() => null);
  if (!get || !get.ok()) return "error";
  return probeKind(get.headers());
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function crawl(opts: CrawlOptions): Promise<ScanSummary> {
  const start = new URL(opts.startUrl);
  let origin = start.origin;
  const timeout = opts.timeoutMs ?? 30_000;
  const complianceDate = opts.complianceDate ?? DEFAULT_COMPLIANCE_DATE;
  const maxVerify = opts.maxVerify ?? 100;

  if (opts.evidenceDir) await mkdir(opts.evidenceDir, { recursive: true });

  const browser = await chromium.launch();
  const context = await browser.newContext({ userAgent: USER_AGENT });
  const page = await context.newPage();

  // robots.txt is read once per origin. Documents can live on another host of the same site.
  const robotsByOrigin = new Map<string, Robots>();
  const robotsFor = async (url: string): Promise<Robots> => {
    if (opts.ignoreRobots) return ALLOW_ALL;
    const o = new URL(url).origin;
    let r = robotsByOrigin.get(o);
    if (!r) {
      r = await loadRobots(context.request, o, timeout);
      robotsByOrigin.set(o, r);
    }
    return r;
  };
  // The site's own crawl-delay, when longer than ours, sets the pace.
  const startRobots = await robotsFor(start.href);
  const delayMs = Math.max(opts.delayMs, startRobots.crawlDelayMs);

  const queue: string[] = [normalizeLink(start.href, start.href, origin)!];
  /** Sitemap URLs for resident services. Scanned only after links from pages that loaded. */
  const sitemapKey: string[] = [];
  /** Other sitemap URLs. Scanned last, and only while the page budget remains. */
  const sitemapRest: string[] = [];
  const seen = new Set(queue);
  const pages: PageResult[] = [];
  const skipped: SkippedPage[] = [];
  const pdfs = new Set<string>();
  const probed = new Map<string, Probe>();
  let verifyRequests = 0;
  const pdfResults: PdfResult[] = [];
  let pdfsNotInspected = 0;
  const pending = () => queue.length + sitemapKey.length + sitemapRest.length;

  const startedAt = Date.now();
  const readsPdfs = opts.maxPdfs !== undefined && opts.maxPdfs > 0;
  const limit = opts.timeLimitMs;
  const pageDeadline = limit === undefined ? Infinity : startedAt + limit * (readsPdfs ? PAGE_SHARE_OF_TIME : 1);
  const finalDeadline = limit === undefined ? Infinity : startedAt + limit;
  let stoppedBy: "time" | "user" | undefined;
  /** True when the crawl should stop now. Remembers the first reason. */
  const stopReason = (deadline: number): boolean => {
    if (opts.signal?.aborted) {
      stoppedBy ??= "user";
      return true;
    }
    if (Date.now() >= deadline) {
      stoppedBy ??= "time";
      return true;
    }
    return false;
  };

  try {
    for (const seed of opts.seeds ?? []) {
      const link = classifyLink(seed, start.href, origin);
      if (link.kind !== "page") {
        skipped.push({ url: seed, reason: "seed ignored (not a page on this site)" });
      } else if (!seen.has(link.url)) {
        seen.add(link.url);
        queue.push(link.url);
      }
    }

    if (opts.sitemap) {
      for (const loc of await loadSitemapUrls(context.request, origin, timeout)) {
        const link = classifyLink(loc, start.href, origin);
        if (link.kind === "pdf") {
          pdfs.add(link.url);
        } else if (link.kind === "page" && !seen.has(link.url)) {
          seen.add(link.url);
          (isKeyPage(link.url) ? sitemapKey : sitemapRest).push(link.url);
        }
      }
    }

    // Links discovered on a loaded page are inserted here, after the start page and seeds,
    // and ahead of ordinary discovered links. Sitemap URLs stay in their own lists.
    let liveAt = queue.length;

    const pullWaiting = (url: string): boolean => {
      for (const list of [sitemapKey, sitemapRest]) {
        const i = list.indexOf(url);
        if (i !== -1) {
          list.splice(i, 1);
          return true;
        }
      }
      return false;
    };

    const enqueueLive = (url: string) => {
      if (isKeyPage(url)) {
        queue.splice(liveAt, 0, url);
        liveAt++;
      } else {
        queue.push(url);
      }
    };

    // A link on a page that loaded is real navigation. Prefer it over a sitemap URL
    // that may 404, which is common on municipal sites with stale flat sitemaps.
    const considerPage = (url: string) => {
      if (seen.has(url)) {
        if (pullWaiting(url)) enqueueLive(url);
        return;
      }
      seen.add(url);
      enqueueLive(url);
    };

    while (pending() > 0 && pages.length < opts.maxPages && !stopReason(pageDeadline)) {
      const fromQueue = queue.length > 0;
      const url = (queue.shift() ?? sitemapKey.shift() ?? sitemapRest.shift())!;
      // The shifted URL sat before the discovery point. Keep that point lined up.
      if (fromQueue && liveAt > 0) liveAt--;
      const pageRobots = await robotsFor(url);
      if (!pageRobots.allows(url)) {
        skipped.push({ url, reason: blockedReason(pageRobots) });
        continue;
      }
      try {
        const response = await page.goto(url, { waitUntil: "load", timeout });
        const type = response?.headers()["content-type"] ?? "";
        if (response && !response.ok()) {
          skipped.push({ url, reason: `HTTP ${response.status()}` });
          continue;
        }
        if (type && !type.includes("html")) {
          skipped.push({ url, reason: `not HTML (${type.split(";")[0]})` });
          continue;
        }

        // A start address that redirects (www to the bare domain, or the reverse) moves the site's origin with it.
        // Without this every link on the page looks like it leaves the site, and the crawl ends after one page.
        if (pages.length === 0) {
          const landed = new URL(page.url());
          if (landed.origin !== origin && registrableDomain(landed.hostname) === registrableDomain(new URL(origin).hostname)) {
            origin = landed.origin;
          }
        }

        const hrefs = await page.$$eval("a[href]", (as) =>
          as.map((a) => (a as HTMLAnchorElement).getAttribute("href") ?? ""),
        );
        const pagePdfs: string[] = [];
        for (const href of hrefs) {
          const link = classifyLink(href, page.url(), origin);
          if (link.kind === "pdf") {
            pdfs.add(link.url);
            pagePdfs.push(link.url);
          } else if (link.kind === "page") {
            considerPage(link.url);
          } else if (link.kind === "candidate") {
            let kind = probed.get(link.url);
            if (kind === undefined) {
              if (verifyRequests >= maxVerify) continue;
              if (!(await robotsFor(link.url)).allows(link.url)) continue;
              verifyRequests++;
              if (delayMs > 0) await sleep(delayMs);
              kind = await probeDocument(context.request, link.url, timeout);
              probed.set(link.url, kind);
            }
            if (kind === "pdf") {
              pdfs.add(link.url);
              pagePdfs.push(link.url);
            } else if (kind === "html" && link.sameOrigin) {
              // A folder or listing page rather than a file: crawl it like any other page.
              considerPage(normalizeLink(link.url, link.url, origin)!);
            }
          }
        }

        const name = screenshotName(pages.length, page.url());
        const shot =
          opts.evidenceDir || opts.onScreenshot
            ? { name, path: opts.evidenceDir ? join(opts.evidenceDir, name) : undefined, save: opts.onScreenshot }
            : undefined;
        pages.push(await scanPage(page, page.url(), pagePdfs, shot));
        opts.onProgress?.({ pages: pages.length, pdfsFound: pdfs.size });
      } catch (err) {
        skipped.push({ url, reason: err instanceof Error ? err.message.split("\n")[0] : String(err) });
      }
      if (pending() > 0 && pages.length < opts.maxPages) await sleep(delayMs);
    }

    if (opts.maxPdfs !== undefined) {
      const list = [...pdfs].sort();
      const chosen = list.slice(0, opts.maxPdfs);
      pdfsNotInspected = list.length - chosen.length;
      for (const [i, url] of chosen.entries()) {
        if (stopReason(finalDeadline)) {
          pdfsNotInspected += chosen.length - i;
          break;
        }
        const pdfRobots = await robotsFor(url);
        if (!pdfRobots.allows(url)) {
          const note = blockedReason(pdfRobots);
          pdfResults.push({
            url,
            hint: "unreadable",
            note,
            failure: { stage: "fetch", code: "ROBOTS_BLOCKED", message: note },
          });
          continue;
        }
        if (i > 0 && delayMs > 0) await sleep(delayMs);
        pdfResults.push(await inspectPdf(url, context.request, { timeoutMs: timeout }));
      }
    }
  } finally {
    await browser.close();
  }

  return {
    startUrl: start.href,
    scannedAt: new Date().toISOString(),
    pages,
    skipped,
    platform: pickPlatform(pages.map((p) => p.platform)),
    pdfLinks: [...pdfs].sort(),
    pdfsInspected: opts.maxPdfs !== undefined,
    pdfs: withUse(pdfResults, pages, complianceDate),
    complianceDate: opts.maxPdfs !== undefined ? complianceDate : undefined,
    pdfsNotInspected,
    unscanned: pending(),
    stoppedBy,
    evidenceDir: opts.evidenceDir,
    findings: groupFindings(pages),
  };
}
