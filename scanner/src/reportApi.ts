import { fail, ok } from "./contract.ts";
import type { ApiResponse, ReportView, WorkItem } from "./contract.ts";
import { listRecords } from "./documents.ts";
import type { DocumentRecord } from "./documents.ts";
import { ITEM_ID, ItemError, addItemNote, isItemStatus, readItemStates, reconcileAfterScan, setItemStatus, siteHost } from "./items.ts";
import type { ItemState, ReconcileResult } from "./items.ts";
import { recheckItem } from "./recheck.ts";
import type { RecheckDeps, RecheckOutcome } from "./recheck.ts";
import { readLatestSite } from "./sites.ts";
import type { SiteRecord } from "./sites.ts";
import type { Storage } from "./storage.ts";
import { buildReportView, recheckedBy, worklistToCsv } from "./worklist.ts";

/*
 * The accessibility report endpoints, minus HTTP. Each returns the status code and body to send,
 * so a route in server.ts is one line.
 */

export interface ApiResult<T> {
  status: number;
  body: ApiResponse<T>;
}

const NO_SITE = (): ApiResult<never> => ({ status: 404, body: fail("NO_SITE", "No site has been scanned yet. Run a scan first.") });
const NO_ITEM = (): ApiResult<never> => ({ status: 404, body: fail("ITEM_NOT_FOUND", "There is no item with that id in the latest scan.") });

interface Loaded {
  site: SiteRecord;
  host: string;
  states: Map<string, ItemState>;
  documents: DocumentRecord[];
  view: ReportView;
}

/** The latest site, its saved item states and document records, and the view built from them. */
export async function loadReport(storage: Storage): Promise<Loaded | null> {
  const site = await readLatestSite(storage);
  if (!site) return null;
  const host = siteHost(site.startUrl);
  const [states, documents] = await Promise.all([readItemStates(storage, host), listRecords(storage)]);
  return { site, host, states, documents, view: buildReportView(site, { states, documents }) };
}

/** GET /api/report */
export async function getReport(storage: Storage): Promise<ApiResult<ReportView>> {
  const loaded = await loadReport(storage);
  return loaded ? { status: 200, body: ok(loaded.view) } : NO_SITE();
}

async function freshItem(storage: Storage, id: string): Promise<WorkItem | undefined> {
  return (await loadReport(storage))?.view.items.find((i) => i.id === id);
}

/** PATCH /api/report/items/:id with { status?, note? }. Every change adds a history line. */
export async function patchReportItem(storage: Storage, id: string, body: unknown, now: Date = new Date()): Promise<ApiResult<WorkItem>> {
  if (!ITEM_ID.test(id)) return NO_ITEM();
  const input = (body && typeof body === "object" ? body : {}) as { status?: unknown; note?: unknown };
  if (input.status === undefined && input.note === undefined) {
    return { status: 400, body: fail("NOTHING_TO_CHANGE", "Send a status, a note, or both.") };
  }
  if (input.status !== undefined && !isItemStatus(input.status)) {
    return { status: 400, body: fail("INVALID_STATUS", "That is not a status an item can have.") };
  }
  if (input.note !== undefined && typeof input.note !== "string") {
    return { status: 400, body: fail("INVALID_NOTE", "A note must be text.") };
  }
  const loaded = await loadReport(storage);
  if (!loaded) return NO_SITE();
  const item = loaded.view.items.find((i) => i.id === id);
  if (!item) return NO_ITEM();
  try {
    let current = item.status;
    if (input.status !== undefined) current = (await setItemStatus(storage, loaded.host, id, input.status, now, current)).status;
    if (input.note !== undefined) await addItemNote(storage, loaded.host, id, input.note, now, current);
  } catch (err) {
    if (err instanceof ItemError) return { status: 400, body: fail(err.code, err.message) };
    throw err;
  }
  return { status: 200, body: ok((await freshItem(storage, id)) ?? item) };
}

/** POST /api/report/items/:id/recheck */
export async function recheckReportItem(
  storage: Storage,
  id: string,
  deps: RecheckDeps = {},
): Promise<ApiResult<{ item: WorkItem; outcome: RecheckOutcome; text: string }>> {
  if (!ITEM_ID.test(id)) return NO_ITEM();
  const loaded = await loadReport(storage);
  if (!loaded) return NO_SITE();
  const item = loaded.view.items.find((i) => i.id === id);
  if (!item) return NO_ITEM();
  const result = await recheckItem(storage, loaded.host, loaded.site, item, {
    complianceDate: loaded.site.complianceDate ?? loaded.site.summary.complianceDate,
    ...deps,
  });
  const fresh = (await freshItem(storage, id)) ?? { ...item, status: result.status };
  return { status: 200, body: ok({ item: fresh, outcome: result.outcome, text: result.text }) };
}

/** GET /api/report/export.csv. Body is the CSV text, or an error to send as JSON. */
export async function reportCsv(storage: Storage): Promise<{ status: 200; csv: string; filename: string } | ApiResult<never>> {
  const loaded = await loadReport(storage);
  if (!loaded) return NO_SITE();
  const day = loaded.view.site.scannedAt.slice(0, 10);
  return { status: 200, csv: worklistToCsv(loaded.view.items), filename: `worklist-${loaded.host}-${day}.csv` };
}

/**
 * Call after saveSite, with the site that was latest before it. When both are the same site, items the
 * new scan no longer finds move to verified, and verified items it finds again go back to to do.
 * Only items the new scan could have found are touched (their pages, or files, were checked again).
 */
export async function afterScanSaved(storage: Storage, previous: SiteRecord | null, next: SiteRecord): Promise<ReconcileResult | null> {
  if (!previous || previous.id === next.id) return null;
  const host = siteHost(next.startUrl);
  if (siteHost(previous.startUrl) !== host) return null;
  const [states, documents] = await Promise.all([readItemStates(storage, host), listRecords(storage)]);
  const before = buildReportView(previous, { states, documents }).items;
  const after = buildReportView(next, { states, documents }).items;
  const eligible = recheckedBy(next, before, documents);
  return reconcileAfterScan(
    storage,
    host,
    before.filter((i) => eligible.has(i.id)).map((i) => ({ id: i.id, status: i.status })),
    after.map((i) => i.id),
    next.scannedAt,
  );
}
