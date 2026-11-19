import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DOC_DECISIONS, decisionOf, fail, groupFailures, ok } from "./contract.ts";
import type { ApiResponse, DocDecision, DocumentSummary, FailureGroup } from "./contract.ts";
import { crawl } from "./crawl.ts";
import { MAX_BATCH, documentsToCsv, listRecords, readRecord, setDecision, uploadBatch } from "./documents.ts";
import type { DocumentRecord, FetchOne } from "./documents.ts";
import { fetchPdf } from "./pdf.ts";
import { pdfAction, pdfNextStep } from "./pdfActions.ts";
import type { PdfAction } from "./pdfActions.ts";
import { storageFromEnv } from "./storage.ts";
import type { Storage } from "./storage.ts";
import { request as playwrightRequest } from "playwright";
import type { DocStatus, DocumentDetail, DocumentRow } from "./contract.ts";
import { PAGE_HTML } from "./server-page.ts";
import { loadEnvFile } from "./review.ts";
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
    pdfsAnalyzed: s.pdfs.length,
    pdfsNotInspected: s.pdfsNotInspected,
    pdfs,
    failures: groupFailures(s.pdfs),
    stoppedBy: s.stoppedBy,
    unscanned: s.unscanned ?? 0,
    pdfActions,
  };
}

export type ScanState =
  | { id: string; status: "running"; startUrl: string; startedAt: string; timeLimitMinutes: number; progress: { pages: number; pdfsFound: number } }
  | { id: string; status: "done"; startUrl: string; result: ScanBrief }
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
  };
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

export function createApp(opts: AppOptions) {
  const sessions = new Set<string>();
  const scans = new Map<string, ScanState>();
  const stops = new Map<string, AbortController>();
  let latestId: string | undefined;
  const runScan = opts.runScan ?? crawl;
  let running = false;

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
        res.end(PAGE_HTML);
        return;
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

      if (!path.startsWith("/api/")) return send(res, 404, fail("NOT_FOUND", "No such page."));
      if (!authed(req)) return send(res, 401, fail("UNAUTHORIZED", "Enter the access code first."));

      if (req.method === "GET" && path === "/api/session") return send(res, 200, ok({ signedIn: true }));

      if (req.method === "POST" && path === "/api/scans") {
        const body = (await readJson(req)) as { url?: unknown; maxPages?: unknown; maxPdfs?: unknown; timeLimitMinutes?: unknown };
        let start: URL;
        try {
          start = new URL(String(body.url ?? ""));
          if (start.protocol !== "http:" && start.protocol !== "https:") throw new Error();
        } catch {
          return send(res, 400, fail("INVALID_URL", "Enter a full web address starting with http:// or https://."));
        }
        if (running) return send(res, 409, fail("SCAN_RUNNING", "A scan is already running. Wait for it to finish or stop it."));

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
          onProgress: (progress) => {
            if (running0.status === "running") running0.progress = progress;
          },
        })
          .then((summary) => scans.set(id, { id, status: "done", startUrl: start.href, result: briefOf(summary) }))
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
          const csv = documentsToCsv(all);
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
          if (status && !DOC_STATUSES.includes(status as DocStatus)) {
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
          const pageSize = positiveInt(url.searchParams.get("pageSize"), 25, MAX_PAGE_SIZE);
          const all = (await listRecords(storage))
            .filter((r) => !status || r.status === status)
            .filter((r) => !decisionFilter || decisionOf(r) === decisionFilter)
            .filter((r) => {
              if (!actionFilter) return true;
              const action =
                r.action ??
                (r.hint ? pdfAction({ hint: r.hint, use: r.use, archiveCandidate: r.analysis?.archiveCandidate }) : undefined);
              return action === actionFilter;
            })
            .sort((a, b) => a.url.localeCompare(b.url)); // a stable order, so rows do not jump while the worker runs
          const lastPage = Math.max(1, Math.ceil(all.length / pageSize));
          const page = Math.min(positiveInt(url.searchParams.get("page"), 1, Number.MAX_SAFE_INTEGER), lastPage);
          const rows = all.slice((page - 1) * pageSize, page * pageSize).map(rowOf);
          return send(res, 200, ok(rows, { page, pageSize, total: all.length }));
        }

        if (req.method === "GET" && path === "/api/documents/summary") {
          const all = await listRecords(storage);
          const counts = Object.fromEntries(DOC_STATUSES.map((s) => [s, 0])) as Record<DocStatus, number>;
          const byHint: Partial<Record<PdfHint, number>> = {};
          const byAction: Record<PdfAction, number> = { fix: 0, "archive-review": 0, human: 0 };
          const byDecision = emptyByDecision();
          let archiveCandidates = 0;
          for (const r of all) {
            counts[r.status]++;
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
          };
          return send(res, 200, ok(summary));
        }

        const doc = /^\/api\/documents\/([a-f0-9]{16})$/.exec(path);
        if (doc && req.method === "PATCH") {
          const body = (await readJson(req)) as { decision?: unknown; decisionNote?: unknown };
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
          const updated = await setDecision(storage, doc[1], {
            decision: body.decision as DocDecision,
            decisionNote: note,
          });
          if (!updated) return send(res, 404, fail("DOCUMENT_NOT_FOUND", "No document with that id."));
          const detail: DocumentDetail = { ...rowOf(updated), analysis: updated.analysis };
          if (updated.sha256) detail.fileUrl = await storage.signedUrl(`pdfs/${updated.sha256}.pdf`, FILE_LINK_SECONDS);
          return send(res, 200, ok(detail));
        }

        if (req.method === "GET" && doc) {
          const record = await readRecord(storage, doc[1]);
          if (!record) return send(res, 404, fail("DOCUMENT_NOT_FOUND", "No document with that id."));
          const detail: DocumentDetail = { ...rowOf(record), analysis: record.analysis };
          if (record.sha256) detail.fileUrl = await storage.signedUrl(`pdfs/${record.sha256}.pdf`, FILE_LINK_SECONDS);
          return send(res, 200, ok(detail));
        }
        return send(res, 404, fail("NOT_FOUND", "No such endpoint."));
      }

      if (req.method === "GET" && path === "/api/scans/latest") {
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
  const choice = storageFromEnv();
  if (choice.storage) console.log(`Storing PDFs in ${choice.label}.`);
  else console.warn(`The document endpoints are off. ${choice.problem}`);
  createApp({ writeCode, storage: choice.storage ?? undefined, storageProblem: choice.storage ? undefined : choice.problem }).listen(port, () => console.log(`Hyphalayer scanner on http://localhost:${port}`));
}
