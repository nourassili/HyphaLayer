import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ASSIGNEES, DOC_DECISIONS, STAGES, WORK_STATES, decisionOf, fail, groupFailures, ok, stageOf } from "./contract.ts";
import type { ActivityItem, ApiResponse, Assignee, Dashboard, DocDecision, DocumentSummary, FailureGroup, ModelSuggestion, Stage, WorkState } from "./contract.ts";
import { crawl } from "./crawl.ts";
import { MAX_BATCH, WorkflowError, documentsToCsv, evidenceToCsv, listRecords, readRecord, setDecision, setWork, uploadBatch, withHistory, writeRecord } from "./documents.ts";
import type { DocumentRecord, FetchOne } from "./documents.ts";
import { fetchPdf } from "./pdf.ts";
import { pdfAction, pdfNextStep } from "./pdfActions.ts";
import type { PdfAction } from "./pdfActions.ts";
import { renderReport } from "./report.ts";
import type { ReportDecision } from "./report.ts";
import { loadEnvFile, suggestFromDocument, suggestInputFrom } from "./review.ts";
import type { FreshSuggestion } from "./review.ts";
import { addPdfLinks, readLatestSite, saveSite, siteByShare } from "./sites.ts";
import { storageForApp } from "./storage.ts";
import type { Storage } from "./storage.ts";
import { request as playwrightRequest } from "playwright";
import type { DocStatus, DocumentDetail, DocumentRow } from "./contract.ts";
import { pageHtml, webAsset } from "./server-page.ts";
import { rescanDocument } from "./workflow.ts";
import { afterScanSaved, getReport, patchReportItem, recheckReportItem, reportCsv } from "./reportApi.ts";
import { readShot, screenshotSaver } from "./shots.ts";
import { complianceDateFor, DEFAULT_COMPLIANCE_DATE } from "./triage.ts";
import type { Impact, PdfHint, PdfUse, ScanSummary } from "./types.ts";

const COOKIE = "hl_session";
const DEFAULT_PAGES = 10;
const DEFAULT_PDFS = 10;
const DEFAULT_MINUTES = 10;
const MAX_MINUTES = 240;

/** What the page shows for a finished scan. Basic counts only. */
export interface ScanBrief {
  startUrl: string;
  scannedAt: string;
  platform: string | null;
  pagesScanned: number;
  pagesSkipped: { url: string; reason: string }[];
  findings: number;
  findingsByImpact: Record<Impact, number>;
  pdfsFound: number;
  /** Every PDF address the crawl found, read or not. This is what "save the PDFs" saves. */
  pdfUrls: string[];
  pdfsAnalyzed: number;
  pdfsNotInspected: number;
  pdfs: {
    url: string;
    hint: PdfHint;
    failure?: string;
    linkedFrom?: string[];
    use?: PdfUse;
    action?: PdfAction;
    nextStep?: string;
  }[];
  failures: FailureGroup[];
  /** Set when the crawl ended early. */
  stoppedBy?: "time" | "user";
  /** Pages found but not scanned because the crawl ended or hit its page limit. */
  unscanned: number;
  /** Action buckets for analyzed PDFs in this crawl. */
  pdfActions?: Record<PdfAction, number>;
  complianceDate?: string;
}

export function briefOf(s: ScanSummary): ScanBrief {
  const byImpact: Record<Impact, number> = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const f of s.findings) byImpact[f.impact]++;
  const pdfActions: Record<PdfAction, number> = { fix: 0, "archive-review": 0, human: 0 };
  const pdfs = s.pdfs.map((p) => {
    const action = pdfAction(p);
    const nextStep = pdfNextStep(p);
    pdfActions[action]++;
    return {
      url: p.url,
      hint: p.hint,
      failure: p.failure?.message,
      linkedFrom: p.linkedFrom,
      use: p.use,
      action,
      nextStep,
    };
  });
  return {
    startUrl: s.startUrl,
    scannedAt: s.scannedAt,
    platform: s.platform,
    pagesScanned: s.pages.length,
    pagesSkipped: s.skipped,
    findings: s.findings.length,
    findingsByImpact: byImpact,
    pdfsFound: s.pdfLinks.length,
    pdfUrls: [...new Set([...s.pdfLinks, ...s.pdfs.map((p) => p.url)])],
    pdfsAnalyzed: s.pdfs.length,
    pdfsNotInspected: s.pdfsNotInspected,
    pdfs,
    failures: groupFailures(s.pdfs),
    stoppedBy: s.stoppedBy,
    unscanned: s.unscanned ?? 0,
    pdfActions,
    complianceDate: s.complianceDate,
  };
}

export type ScanState =
  | { id: string; status: "running"; startUrl: string; startedAt: string; timeLimitMinutes: number; progress: { pages: number; pdfsFound: number } }
  | { id: string; status: "done"; startUrl: string; result: ScanBrief; shareToken?: string }
  | { id: string; status: "failed"; startUrl: string; error: string };

export interface AppOptions {
  /** Code a person types to get in. When empty the server refuses everything. */
  writeCode: string;
  /** Runs one crawl. Replaced in tests. */
  runScan?: typeof crawl;
  /** Where PDFs and their records are kept. Without it the document endpoints answer 503. */
  storage?: Storage;
  /** Why there is no storage, shown to the person when they try to use it. */
  storageProblem?: string;
  /** Opens a downloader for one batch. Replaced in tests; the default uses Playwright's HTTP client. */
  openFetcher?: () => Promise<{ fetchOne: FetchOne; close: () => Promise<void> }>;
  /**
   * Asks a model for one PDF suggestion. Replaced in tests.
   * The default calls the model when ANTHROPIC_API_KEY or OPENAI_API_KEY is set, and returns undefined when neither is.
   * A suggestion is never written into the person's decision.
   */
  suggestDecision?: (record: DocumentRecord) => Promise<FreshSuggestion | undefined>;
}

const DOC_STATUSES: DocStatus[] = ["discovered", "fetched", "fetch_failed", "skipped", "analyzing", "analyzed", "analysis_failed"];
const FILE_LINK_SECONDS = 300;
const MAX_PAGE_SIZE = 100;

async function defaultFetcher() {
  const context = await playwrightRequest.newContext();
  return { fetchOne: ((url) => fetchPdf(url, context)) as FetchOne, close: () => context.dispose() };
}

function rowOf(r: DocumentRecord): DocumentRow {
  return {
    id: r.id,
    url: r.url,
    status: r.status,
    hint: r.hint,
    pages: r.pages,
    bytes: r.bytes,
    foundOn: r.foundOn,
    failure: r.failure,
    use: r.use,
    useReason: r.useReason,
    action: r.action,
    nextStep: r.nextStep,
    decision: decisionOf(r),
    decidedAt: r.decidedAt,
    decisionNote: r.decisionNote,
    suggestion: r.suggestion,
    suggestionError: r.suggestionError,
    assignee: r.assignee,
    work: r.work,
    stage: stageOf(r),
  };
}

function emptyByStage(): Record<Stage, number> {
  return { decide: 0, fix: 0, progress: 0, verify: 0, done: 0 };
}

/** Whole days from today (UTC) to a YYYY-MM-DD date. Negative once it has passed. */
export function daysUntil(date: string, now: Date = new Date()): number {
  const target = Date.parse(date + "T00:00:00Z");
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((target - today) / 86_400_000);
}

function emptyByDecision(): Record<DocDecision, number> {
  return { fix: 0, archive: 0, keep: 0, replace: 0, undecided: 0 };
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function send<T>(res: ServerResponse, status: number, body: ApiResponse<T>, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage, limit = 10_000): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new Error("body is not valid JSON");
  }
}

function cookieOf(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return undefined;
}

/**
 * A limit from the form. Missing means the default, null means no limit,
 * and a whole number at or above the minimum is used as given.
 */
export function parseLimit(value: unknown, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  if (value === null) return Number.POSITIVE_INFINITY;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

function positiveInt(value: unknown, fallback: number, cap: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, cap) : fallback;
}

function sendHtml(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

/** A suggestion call that failed in a way the UI can show. */
class SuggestionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const SUGGEST_BATCH = 8;

export function createApp(opts: AppOptions) {
  const sessions = new Set<string>();
  const scans = new Map<string, ScanState>();
  const stops = new Map<string, AbortController>();
  let latestId: string | undefined;
  const runScan = opts.runScan ?? crawl;
  const suggestFn = opts.suggestDecision ?? ((record: DocumentRecord) => suggestFromDocument(suggestInputFrom(record)));
  let running = false;

  function remember(site: { id: string; startUrl: string; summary: ScanSummary; shareToken: string }) {
    scans.set(site.id, { id: site.id, status: "done", startUrl: site.startUrl, result: briefOf(site.summary), shareToken: site.shareToken });
    latestId = site.id;
  }

  // Load the saved site before serving it, and never let that overwrite a crawl started in this process.
  const restored = opts.storage
    ? readLatestSite(opts.storage)
        .then((site) => {
          if (site && latestId === undefined) remember(site);
        })
        .catch((err) => {
          console.error("Could not restore the saved site:", err instanceof Error ? err.message : err);
        })
    : Promise.resolve();

  async function detailOf(record: DocumentRecord): Promise<DocumentDetail> {
    const detail: DocumentDetail = { ...rowOf(record), analysis: record.analysis, history: record.history };
    if (record.sha256 && opts.storage) detail.fileUrl = await opts.storage.signedUrl(`pdfs/${record.sha256}.pdf`, FILE_LINK_SECONDS);
    return detail;
  }

  async function limitToSite(records: DocumentRecord[], siteParam: string | null): Promise<DocumentRecord[]> {
    if (siteParam !== "current" || !opts.storage) return records;
    const site = await readLatestSite(opts.storage);
    const allow = new Set(site?.summary.pdfLinks ?? []);
    return records.filter((r) => allow.has(r.url));
  }

  async function applySuggestion(storage: Storage, record: DocumentRecord): Promise<DocumentRecord> {
    if (record.status !== "analyzed" && record.status !== "analysis_failed") {
      throw new SuggestionError("NOT_ANALYZED", "This file has not been analyzed yet. Wait for the worker, then ask for a suggestion.");
    }
    let suggestion: FreshSuggestion | undefined;
    try {
      suggestion = await suggestFn(record);
    } catch (err) {
      const message = err instanceof Error ? err.message.split("\n")[0] : "The model request failed.";
      await writeRecord(storage, { ...record, suggestionError: message, updatedAt: new Date().toISOString() });
      throw new SuggestionError("SUGGESTION_FAILED", message);
    }
    if (!suggestion) {
      throw new SuggestionError("NO_MODEL", "No model is configured. Set ANTHROPIC_API_KEY or OPENAI_API_KEY and try again. You can still record a decision yourself.");
    }
    const now = new Date().toISOString();
    const saved: DocumentRecord = withHistory(
      {
        ...record,
        suggestion: { ...suggestion, suggestedAt: now },
        suggestionError: undefined,
        updatedAt: now,
      },
      { at: now, by: "model", kind: "suggested", text: "Suggested: " + suggestion.decision + ". " + suggestion.text },
    );
    await writeRecord(storage, saved);
    return saved;
  }

  async function sharedReport(storage: Storage, token: string): Promise<string | null> {
    const site = await siteByShare(storage, token);
    if (!site) return null;
    const records = await listRecords(storage);
    const byUrl = new Map(records.map((r) => [r.url, r]));
    const urls = [...new Set([...site.summary.pdfLinks, ...site.summary.pdfs.map((p) => p.url)])];
    const decisions: ReportDecision[] = urls.map((pdfUrl) => {
      const record = byUrl.get(pdfUrl);
      const suggestion: ModelSuggestion | undefined = record?.suggestion;
      return {
        url: pdfUrl,
        decision: record ? decisionOf(record) : "undecided",
        decidedAt: record?.decidedAt,
        decisionNote: record?.decisionNote,
        suggestion: suggestion ? { decision: suggestion.decision, text: suggestion.text, model: suggestion.model } : undefined,
      };
    });
    return renderReport(site.summary, { decisions, preparedAt: new Date().toISOString() });
  }

  const authed = (req: IncomingMessage) => {
    const token = cookieOf(req, COOKIE);
    return opts.writeCode !== "" && token !== undefined && sessions.has(token);
  };

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    try {
      if (req.method === "GET" && path === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(pageHtml());
        return;
      }

      if (req.method === "GET") {
        const asset = webAsset(path);
        if (asset) {
          res.writeHead(200, { "Content-Type": asset.type, "Cache-Control": asset.immutable ? "public, max-age=31536000, immutable" : "no-store" });
          res.end(asset.body);
          return;
        }
      }

      if (req.method === "POST" && path === "/api/auth") {
        const body = (await readJson(req)) as { code?: unknown };
        if (opts.writeCode === "") return send(res, 503, fail("AUTH_NOT_CONFIGURED", "The server has no WRITE_CODE set, so it is locked."));
        if (typeof body.code !== "string" || !sameText(body.code, opts.writeCode)) {
          return send(res, 401, fail("UNAUTHORIZED", "That code is not right."));
        }
        const token = randomBytes(24).toString("hex");
        sessions.add(token);
        return send(res, 200, ok({ signedIn: true }), {
          "Set-Cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`,
        });
      }

      const share = /^\/r\/([a-f0-9]{32})$/.exec(path);
      if (req.method === "GET" && share) {
        if (!opts.storage) {
          sendHtml(res, 503, "<!doctype html><title>Report</title><p>This report cannot be opened because storage is not set up.</p>");
          return;
        }
        const html = await sharedReport(opts.storage, share[1]);
        if (!html) {
          sendHtml(res, 404, "<!doctype html><title>Report</title><p>This report link is not valid.</p>");
          return;
        }
        sendHtml(res, 200, html);
        return;
      }

      if (!path.startsWith("/api/")) return send(res, 404, fail("NOT_FOUND", "No such page."));
      if (!authed(req)) return send(res, 401, fail("UNAUTHORIZED", "Enter the access code first."));

      if (req.method === "GET" && path === "/api/session") return send(res, 200, ok({ signedIn: true }));

      if (path === "/api/report" || path.startsWith("/api/report/") || path.startsWith("/api/shots/")) {
        const storage = opts.storage;
        if (!storage) return send(res, 503, fail("STORAGE_NOT_CONFIGURED", opts.storageProblem ?? "Document storage is not set up."));

        if (req.method === "GET" && path === "/api/report") {
          const r = await getReport(storage);
          return send(res, r.status, r.body);
        }
        if (req.method === "GET" && path === "/api/report/export.csv") {
          const r = await reportCsv(storage);
          if ("csv" in r) {
            res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${r.filename}"`, "Cache-Control": "no-store" });
            res.end(r.csv);
            return;
          }
          return send(res, r.status, r.body);
        }
        const item = /^\/api\/report\/items\/([a-f0-9]{16})(\/recheck)?$/.exec(path);
        if (item && req.method === "PATCH" && !item[2]) {
          const r = await patchReportItem(storage, item[1], await readJson(req));
          return send(res, r.status, r.body);
        }
        if (item && req.method === "POST" && item[2]) {
          const fetcher = await (opts.openFetcher ?? defaultFetcher)();
          try {
            const r = await recheckReportItem(storage, item[1], { fetchOne: fetcher.fetchOne });
            return send(res, r.status, r.body);
          } finally {
            await fetcher.close();
          }
        }
        const shot = /^\/api\/shots\/(.+)$/.exec(path);
        if (req.method === "GET" && shot) {
          const found = await readShot(storage, decodeURIComponent(shot[1]));
          if (!found) return send(res, 404, fail("FILE_NOT_FOUND", "That screenshot is not saved."));
          res.writeHead(200, { "Content-Type": found.contentType, "Cache-Control": "private, max-age=3600" });
          res.end(Buffer.from(found.bytes));
          return;
        }
        return send(res, 404, fail("NOT_FOUND", "No such page."));
      }

      if (req.method === "POST" && path === "/api/scans") {
        const body = (await readJson(req)) as { url?: unknown; maxPages?: unknown; maxPdfs?: unknown; timeLimitMinutes?: unknown; population?: unknown };
        let start: URL;
        try {
          start = new URL(String(body.url ?? ""));
          if (start.protocol !== "http:" && start.protocol !== "https:") throw new Error();
        } catch {
          return send(res, 400, fail("INVALID_URL", "Enter a full web address starting with http:// or https://."));
        }
        if (running) return send(res, 409, fail("SCAN_RUNNING", "A scan is already running. Wait for it to finish or stop it."));

        let complianceDate = DEFAULT_COMPLIANCE_DATE;
        if (body.population !== undefined && body.population !== null && body.population !== "") {
          const population = typeof body.population === "number" ? body.population : Number(body.population);
          if (!Number.isInteger(population) || population < 0) {
            return send(res, 400, fail("INVALID_POPULATION", "Population must be a whole number, or left blank."));
          }
          complianceDate = complianceDateFor(population);
        }

        // Pages and PDFs may be unlimited (null). The time limit is always set, so a crawl cannot run forever.
        const minutes = Math.min(parseLimit(body.timeLimitMinutes, DEFAULT_MINUTES, 1), MAX_MINUTES);
        const id = randomBytes(6).toString("hex");
        const controller = new AbortController();
        const running0: ScanState = {
          id,
          status: "running",
          startUrl: start.href,
          startedAt: new Date().toISOString(),
          timeLimitMinutes: minutes,
          progress: { pages: 0, pdfsFound: 0 },
        };
        scans.set(id, running0);
        stops.set(id, controller);
        latestId = id;
        running = true;
        runScan({
          startUrl: start.href,
          maxPages: parseLimit(body.maxPages, DEFAULT_PAGES, 1),
          maxPdfs: parseLimit(body.maxPdfs, DEFAULT_PDFS, 0),
          delayMs: 500,
          timeLimitMs: minutes * 60_000,
          signal: controller.signal,
          complianceDate,
          onScreenshot: opts.storage ? screenshotSaver(opts.storage, id) : undefined,
          onProgress: (progress) => {
            if (running0.status === "running") running0.progress = progress;
          },
        })
          .then(async (summary) => {
            let shareToken: string | undefined;
            if (opts.storage) {
              try {
                const previous = await readLatestSite(opts.storage);
                const saved = await saveSite(opts.storage, { id, startUrl: start.href, startedAt: running0.status === "running" ? running0.startedAt : new Date().toISOString(), summary });
                shareToken = saved.shareToken;
                try {
                  await afterScanSaved(opts.storage, previous, saved);
                } catch (err) {
                  console.error("Could not update the report items:", err instanceof Error ? err.message : err);
                }
              } catch (err) {
                console.error("Could not save the site:", err instanceof Error ? err.message : err);
              }
            }
            scans.set(id, { id, status: "done", startUrl: start.href, result: briefOf(summary), shareToken });
          })
          .catch((err) =>
            scans.set(id, {
              id,
              status: "failed",
              startUrl: start.href,
              error: err instanceof Error ? err.message.split("\n")[0] : String(err),
            }),
          )
          .finally(() => {
            running = false;
            stops.delete(id);
          });
        return send(res, 202, ok({ id, status: "running" as const }));
      }

      // The stored PDF itself, for storage that has no signed links (a local folder).
      const stored = /^\/api\/stored\/(pdfs\/[a-f0-9]{64}\.pdf)$/.exec(path);
      if (req.method === "GET" && stored) {
        if (!opts.storage) return send(res, 503, fail("STORAGE_NOT_CONFIGURED", opts.storageProblem ?? "Document storage is not set up."));
        const bytes = await opts.storage.get(stored[1]);
        if (!bytes) return send(res, 404, fail("FILE_NOT_FOUND", "That file is not in storage."));
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": "inline", "Cache-Control": "no-store" });
        res.end(Buffer.from(bytes));
        return;
      }

      if (path.startsWith("/api/documents")) {
        const storage = opts.storage;
        if (!storage) return send(res, 503, fail("STORAGE_NOT_CONFIGURED", opts.storageProblem ?? "Document storage is not set up."));

        if (req.method === "POST" && path === "/api/documents/batch") {
          const body = (await readJson(req, 100_000)) as { urls?: unknown; foundOn?: unknown };
          if (!Array.isArray(body.urls) || body.urls.length === 0) {
            return send(res, 400, fail("INVALID_BATCH", "Send a list of PDF addresses in \"urls\"."));
          }
          if (body.urls.length > MAX_BATCH) {
            return send(res, 400, fail("BATCH_TOO_LARGE", `Send at most ${MAX_BATCH} addresses at a time.`));
          }
          // Optional map of PDF URL → pages that linked to it (from a crawl).
          const foundOnMap =
            body.foundOn && typeof body.foundOn === "object" && !Array.isArray(body.foundOn)
              ? (body.foundOn as Record<string, unknown>)
              : {};
          const bad: string[] = [];
          const items: { url: string; foundOn?: string[] }[] = [];
          for (const raw of body.urls) {
            try {
              const u = new URL(String(raw).trim());
              if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
              const linked = foundOnMap[u.href] ?? foundOnMap[String(raw).trim()];
              const foundOn = Array.isArray(linked) ? linked.map(String).filter(Boolean) : undefined;
              items.push(foundOn?.length ? { url: u.href, foundOn } : { url: u.href });
            } catch {
              bad.push(String(raw));
            }
          }
          if (bad.length > 0) {
            return send(res, 400, fail("INVALID_URL", `${bad.length} of the addresses are not full web addresses.`, { invalid: bad.slice(0, 10) }));
          }
          const fetcher = await (opts.openFetcher ?? defaultFetcher)();
          try {
            const results = await uploadBatch(storage, items, fetcher.fetchOne);
            // Files added by hand belong to the site being reviewed, so they appear in its queue.
            await addPdfLinks(storage, results.filter((r) => r.outcome !== "fetch_failed").map((r) => r.url));
            const count = (o: string) => results.filter((r) => r.outcome === o).length;
            return send(res, 200, ok({ queued: count("queued"), unchanged: count("unchanged"), failed: count("fetch_failed"), results }));
          } finally {
            await fetcher.close();
          }
        }

        if (req.method === "GET" && path === "/api/documents/export.csv") {
          const decisionFilter = url.searchParams.get("decision");
          if (decisionFilter && !DOC_DECISIONS.includes(decisionFilter as DocDecision)) {
            return send(res, 400, fail("INVALID_DECISION", `Decision must be one of: ${DOC_DECISIONS.join(", ")}.`));
          }
          const actionFilter = url.searchParams.get("action");
          const ACTIONS: PdfAction[] = ["fix", "archive-review", "human"];
          if (actionFilter && !ACTIONS.includes(actionFilter as PdfAction)) {
            return send(res, 400, fail("INVALID_ACTION", `Action must be one of: ${ACTIONS.join(", ")}.`));
          }
          const all = (await listRecords(storage))
            .filter((r) => !decisionFilter || decisionOf(r) === decisionFilter)
            .filter((r) => {
              if (!actionFilter) return true;
              const action =
                r.action ??
                (r.hint ? pdfAction({ hint: r.hint, use: r.use, archiveCandidate: r.analysis?.archiveCandidate }) : undefined);
              return action === actionFilter;
            })
            .sort((a, b) => a.url.localeCompare(b.url));
          const rowsForExport = await limitToSite(all, url.searchParams.get("site"));
          const csv = documentsToCsv(rowsForExport);
          res.writeHead(200, {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="pdf-decisions.csv"`,
            "Cache-Control": "no-store",
          });
          res.end(csv);
          return;
        }

        if (req.method === "GET" && path === "/api/documents") {
          const status = url.searchParams.get("status");
          if (status && status !== "failed" && !DOC_STATUSES.includes(status as DocStatus)) {
            return send(res, 400, fail("INVALID_STATUS", `Status must be one of: ${DOC_STATUSES.join(", ")}.`));
          }
          const actionFilter = url.searchParams.get("action");
          const ACTIONS: PdfAction[] = ["fix", "archive-review", "human"];
          if (actionFilter && !ACTIONS.includes(actionFilter as PdfAction)) {
            return send(res, 400, fail("INVALID_ACTION", `Action must be one of: ${ACTIONS.join(", ")}.`));
          }
          const decisionFilter = url.searchParams.get("decision");
          if (decisionFilter && !DOC_DECISIONS.includes(decisionFilter as DocDecision)) {
            return send(res, 400, fail("INVALID_DECISION", `Decision must be one of: ${DOC_DECISIONS.join(", ")}.`));
          }
          const stageFilter = url.searchParams.get("stage");
          if (stageFilter && !STAGES.includes(stageFilter as Stage)) {
            return send(res, 400, fail("INVALID_STAGE", `Stage must be one of: ${STAGES.join(", ")}.`));
          }
          const query = (url.searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 100);
          const pageSize = positiveInt(url.searchParams.get("pageSize"), 25, MAX_PAGE_SIZE);
          const all = (await listRecords(storage))
            .filter((r) => !status || (status === "failed" ? r.status === "fetch_failed" || r.status === "analysis_failed" : r.status === status))
            .filter((r) => !stageFilter || stageOf(r) === stageFilter)
            .filter((r) => !query || r.url.toLowerCase().includes(query))
            .filter((r) => !decisionFilter || decisionOf(r) === decisionFilter)
            .filter((r) => {
              if (!actionFilter) return true;
              const action =
                r.action ??
                (r.hint ? pdfAction({ hint: r.hint, use: r.use, archiveCandidate: r.analysis?.archiveCandidate }) : undefined);
              return action === actionFilter;
            })
            // Files that look still in use first, then by address: a stable order, so rows do not jump while the worker runs.
            .sort((a, b) => Number(b.use === "in-use") - Number(a.use === "in-use") || a.url.localeCompare(b.url));
          const listed = await limitToSite(all, url.searchParams.get("site"));
          const lastPage = Math.max(1, Math.ceil(listed.length / pageSize));
          const page = Math.min(positiveInt(url.searchParams.get("page"), 1, Number.MAX_SAFE_INTEGER), lastPage);
          const rows = listed.slice((page - 1) * pageSize, page * pageSize).map(rowOf);
          return send(res, 200, ok(rows, { page, pageSize, total: listed.length }));
        }

        if (req.method === "GET" && path === "/api/documents/summary") {
          const all = await limitToSite(await listRecords(storage), url.searchParams.get("site"));
          const counts = Object.fromEntries(DOC_STATUSES.map((s) => [s, 0])) as Record<DocStatus, number>;
          const byHint: Partial<Record<PdfHint, number>> = {};
          const byAction: Record<PdfAction, number> = { fix: 0, "archive-review": 0, human: 0 };
          const byDecision = emptyByDecision();
          const byStage = emptyByStage();
          let archiveCandidates = 0;
          for (const r of all) {
            counts[r.status]++;
            byStage[stageOf(r)]++;
            if (r.hint) byHint[r.hint] = (byHint[r.hint] ?? 0) + 1;
            if (r.action) byAction[r.action]++;
            else if (r.hint) byAction[pdfAction({ hint: r.hint, use: r.use, archiveCandidate: r.analysis?.archiveCandidate })]++;
            byDecision[decisionOf(r)]++;
            if (r.analysis?.archiveCandidate || r.use === "pre-deadline") archiveCandidates++;
          }
          const summary: DocumentSummary = {
            total: all.length,
            counts,
            byHint,
            archiveCandidates,
            byAction,
            byDecision,
            undecided: byDecision.undecided,
            byStage,
          };
          return send(res, 200, ok(summary));
        }

        if (req.method === "GET" && path === "/api/documents/evidence.csv") {
          const records = await limitToSite(await listRecords(storage), url.searchParams.get("site"));
          res.writeHead(200, {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="evidence-trail.csv"`,
            "Cache-Control": "no-store",
          });
          res.end(evidenceToCsv(records));
          return;
        }

        if (req.method === "GET" && path === "/api/documents/dashboard") {
          const records = await limitToSite(await listRecords(storage), url.searchParams.get("site"));
          const site = opts.storage ? await readLatestSite(opts.storage) : null;
          const byStage = emptyByStage();
          const byAssignee: Dashboard["byAssignee"] = { agency: 0, vendor: 0, unassigned: 0 };
          let waiting = 0;
          let failed = 0;
          let suggestions = 0;
          let inUseUndecided = 0;
          const activity: ActivityItem[] = [];
          for (const r of records) {
            const stage = stageOf(r);
            byStage[stage]++;
            if (r.status === "fetched" || r.status === "analyzing") waiting++;
            if (r.status === "fetch_failed" || r.status === "analysis_failed") failed++;
            if (decisionOf(r) === "undecided") {
              if (r.suggestion) suggestions++;
              if (r.use === "in-use") inUseUndecided++;
            }
            if (stage === "fix" || stage === "progress" || stage === "verify") byAssignee[r.assignee ?? "unassigned"]++;
            // "Found on the website" is one line per file and would bury the decisions. It stays in the evidence trail.
            for (const h of r.history ?? []) if (h.kind !== "found") activity.push({ ...h, id: r.id, url: r.url });
          }
          activity.sort((a, b) => b.at.localeCompare(a.at));
          const complianceDate = site?.summary.complianceDate ?? DEFAULT_COMPLIANCE_DATE;
          const data: Dashboard = {
            site: site
              ? {
                  startUrl: site.startUrl,
                  scannedAt: site.scannedAt,
                  platform: site.summary.platform,
                  pagesScanned: site.summary.pages.length,
                  findings: site.summary.findings.length,
                  complianceDate,
                  daysLeft: daysUntil(complianceDate),
                }
              : null,
            total: records.length,
            byStage,
            waiting,
            failed,
            byAssignee,
            suggestions,
            inUseUndecided,
            activity: activity.slice(0, 8),
          };
          return send(res, 200, ok(data));
        }

        const rescan = /^\/api\/documents\/([a-f0-9]{16})\/rescan$/.exec(path);
        if (rescan && req.method === "POST") {
          const site = await readLatestSite(storage);
          const fetcher = await (opts.openFetcher ?? defaultFetcher)();
          try {
            const result = await rescanDocument(storage, rescan[1], fetcher.fetchOne, { complianceDate: site?.summary.complianceDate });
            if (!result) return send(res, 404, fail("DOCUMENT_NOT_FOUND", "No document with that id."));
            return send(res, 200, ok({ outcome: result.outcome, reopened: result.reopened, document: await detailOf(result.record) }));
          } finally {
            await fetcher.close();
          }
        }

        if (req.method === "POST" && path === "/api/documents/suggest") {
          const pending = (await listRecords(storage)).filter(
            (r) => decisionOf(r) === "undecided" && !r.suggestion && (r.status === "analyzed" || r.status === "analysis_failed"),
          );
          const todo = (await limitToSite(pending, url.searchParams.get("site"))).slice(0, SUGGEST_BATCH);
          let suggested = 0;
          let failed = 0;
          let firstError: SuggestionError | undefined;
          for (const record of todo) {
            try {
              await applySuggestion(storage, record);
              suggested++;
            } catch (err) {
              failed++;
              if (!firstError) firstError = err instanceof SuggestionError ? err : new SuggestionError("SUGGESTION_FAILED", err instanceof Error ? err.message : "The model request failed.");
              if (firstError.code === "NO_MODEL") break;
            }
          }
          if (suggested === 0 && firstError) {
            const status = firstError.code === "NO_MODEL" ? 503 : 502;
            return send(res, status, fail(firstError.code, firstError.message));
          }
          return send(res, 200, ok({ suggested, failed }));
        }

        const suggestOne = /^\/api\/documents\/([a-f0-9]{16})\/suggest$/.exec(path);
        if (suggestOne && req.method === "POST") {
          const record = await readRecord(storage, suggestOne[1]);
          if (!record) return send(res, 404, fail("DOCUMENT_NOT_FOUND", "No document with that id."));
          try {
            return send(res, 200, ok(await detailOf(await applySuggestion(storage, record))));
          } catch (err) {
            if (err instanceof SuggestionError) {
              const status = err.code === "NOT_ANALYZED" ? 409 : err.code === "NO_MODEL" ? 503 : 502;
              return send(res, status, fail(err.code, err.message));
            }
            throw err;
          }
        }

        const doc = /^\/api\/documents\/([a-f0-9]{16})$/.exec(path);
        if (doc && req.method === "PATCH") {
          const body = (await readJson(req)) as { decision?: unknown; decisionNote?: unknown; work?: unknown; assignee?: unknown };
          const hasWork = body.work !== undefined || body.assignee !== undefined;
          if (body.decision === undefined && !hasWork) {
            return send(res, 400, fail("INVALID_DECISION", `Decision must be one of: ${DOC_DECISIONS.join(", ")}.`));
          }
          let updated: DocumentRecord | null = null;
          if (body.decision !== undefined) {
            if (typeof body.decision !== "string" || !DOC_DECISIONS.includes(body.decision as DocDecision)) {
              return send(res, 400, fail("INVALID_DECISION", `Decision must be one of: ${DOC_DECISIONS.join(", ")}.`));
            }
            if (body.decisionNote !== undefined && typeof body.decisionNote !== "string") {
              return send(res, 400, fail("INVALID_NOTE", "decisionNote must be text when provided."));
            }
            const note = typeof body.decisionNote === "string" ? body.decisionNote : undefined;
            if (note !== undefined && note.length > 500) {
              return send(res, 400, fail("NOTE_TOO_LONG", "Keep the note under 500 characters."));
            }
            updated = await setDecision(storage, doc[1], { decision: body.decision as DocDecision, decisionNote: note });
            if (!updated) return send(res, 404, fail("DOCUMENT_NOT_FOUND", "No document with that id."));
          }
          if (hasWork) {
            if (body.work !== undefined && (typeof body.work !== "string" || !WORK_STATES.includes(body.work as WorkState))) {
              return send(res, 400, fail("INVALID_WORK", `Work must be one of: ${WORK_STATES.join(", ")}.`));
            }
            if (body.assignee !== undefined && body.assignee !== null && !ASSIGNEES.includes(body.assignee as Assignee)) {
              return send(res, 400, fail("INVALID_ASSIGNEE", `Assignee must be one of: ${ASSIGNEES.join(", ")}.`));
            }
            try {
              updated = await setWork(storage, doc[1], { work: body.work as WorkState | undefined, assignee: body.assignee as Assignee | null | undefined });
            } catch (err) {
              if (err instanceof WorkflowError) return send(res, 409, fail(err.code, err.message));
              throw err;
            }
            if (!updated) return send(res, 404, fail("DOCUMENT_NOT_FOUND", "No document with that id."));
          }
          return send(res, 200, ok(await detailOf(updated!)));
        }

        if (req.method === "GET" && doc) {
          const record = await readRecord(storage, doc[1]);
          if (!record) return send(res, 404, fail("DOCUMENT_NOT_FOUND", "No document with that id."));
          return send(res, 200, ok(await detailOf(record)));
        }
        return send(res, 404, fail("NOT_FOUND", "No such endpoint."));
      }

      if (req.method === "GET" && path === "/api/scans/latest") {
        await restored;
        return send(res, 200, ok((latestId && scans.get(latestId)) || null));
      }

      const stop = /^\/api\/scans\/([a-f0-9]+)\/stop$/.exec(path);
      if (req.method === "POST" && stop) {
        const controller = stops.get(stop[1]);
        if (!controller) return send(res, 409, fail("SCAN_NOT_RUNNING", "That scan is not running."));
        controller.abort();
        return send(res, 202, ok({ stopping: true }));
      }

      const match = /^\/api\/scans\/([a-f0-9]+)$/.exec(path);
      if (req.method === "GET" && match) {
        await restored;
        const scan = scans.get(match[1]);
        return scan ? send(res, 200, ok(scan)) : send(res, 404, fail("SCAN_NOT_FOUND", "No scan with that id."));
      }

      return send(res, 404, fail("NOT_FOUND", "No such endpoint."));
    } catch (err) {
      const message = err instanceof Error ? err.message : "bad request";
      send(res, 400, fail("BAD_REQUEST", message));
    }
  });
}

// Start listening only when run directly (npm run serve), not when imported by tests.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    loadEnvFile(await readFile(".env", "utf8"));
  } catch {
    // No .env file; WRITE_CODE may still be set in the environment.
  }
  const writeCode = process.env.WRITE_CODE?.trim() ?? "";
  const port = Number(process.env.PORT) || 3001;
  if (!writeCode) console.warn("WRITE_CODE is not set. The server will refuse every request until it is.");
  const choice = storageForApp();
  if (choice.storage) console.log(`Storing PDFs in ${choice.label}.`);
  else console.warn(`The document endpoints are off. ${choice.problem}`);
  createApp({ writeCode, storage: choice.storage ?? undefined, storageProblem: choice.storage ? undefined : choice.problem }).listen(port, () => console.log(`MyceliaCheck scanner on http://localhost:${port}`));
}
