import { ITEM_STATUSES, ITEM_STATUS_LABELS } from "./contract.ts";
import type { HistoryEntry, ItemStatus } from "./contract.ts";
import type { Storage } from "./storage.ts";

/**
 * Where each work item stands, kept apart from the scan so it survives new scans of the same site.
 *   items/<host>/<itemId>.json   { status, history }
 * An item with no file is at its default status (to do, or not counted for third-party code).
 */
export interface ItemState {
  status: ItemStatus;
  /** Newest last. Only ever added to. */
  history: HistoryEntry[];
  updatedAt: string;
}

/** The most entries kept per item. Older ones fall off the front. */
export const MAX_ITEM_HISTORY = 200;
/** Longest note a person can add. */
export const MAX_NOTE = 2_000;

/** Item ids are 16 hex characters (see worklist.ts). */
export const ITEM_ID = /^[a-f0-9]{16}$/;

/** A person-readable reason a change to an item was refused. */
export class ItemError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The folder a site's item states live in: the host without "www.", so both spellings share one list. */
export function siteHost(startUrl: string): string {
  try {
    return new URL(startUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "unknown";
  }
}

const itemKey = (host: string, id: string) => `items/${host}/${id}.json`;

function checkKey(host: string, id: string) {
  if (!ITEM_ID.test(id)) throw new ItemError("INVALID_ITEM_ID", "That is not an item id.");
  if (!/^[a-z0-9.-]+$/.test(host)) throw new ItemError("INVALID_HOST", "That is not a site host.");
}

export function isItemStatus(value: unknown): value is ItemStatus {
  return typeof value === "string" && (ITEM_STATUSES as string[]).includes(value);
}

export async function readItemState(storage: Storage, host: string, id: string): Promise<ItemState | null> {
  checkKey(host, id);
  const bytes = await storage.get(itemKey(host, id));
  if (!bytes) return null;
  try {
    const state = JSON.parse(Buffer.from(bytes).toString("utf8")) as ItemState;
    return isItemStatus(state?.status) ? { ...state, history: Array.isArray(state.history) ? state.history : [] } : null;
  } catch {
    return null;
  }
}

/** Every saved state for a site, by item id. */
export async function readItemStates(storage: Storage, host: string): Promise<Map<string, ItemState>> {
  const prefix = `items/${host}/`;
  const keys = (await storage.list(prefix)).filter((k) => k.endsWith(".json"));
  const out = new Map<string, ItemState>();
  await Promise.all(
    keys.map(async (k) => {
      const id = k.slice(prefix.length, -".json".length);
      if (!ITEM_ID.test(id)) return;
      const state = await readItemState(storage, host, id);
      if (state) out.set(id, state);
    }),
  );
  return out;
}

async function writeItemState(storage: Storage, host: string, id: string, state: ItemState): Promise<void> {
  checkKey(host, id);
  const trimmed = { ...state, history: state.history.slice(-MAX_ITEM_HISTORY) };
  await storage.put(itemKey(host, id), Buffer.from(JSON.stringify(trimmed)), "application/json");
}

type NewEntry = Omit<HistoryEntry, "at">;

/**
 * Add one line to an item's trail, and change its status when `status` is given.
 * `current` is the item's status as shown, used when nothing has been saved for it yet.
 */
export async function appendItem(
  storage: Storage,
  host: string,
  id: string,
  entry: NewEntry,
  now: Date,
  opts: { status?: ItemStatus; current?: ItemStatus } = {},
): Promise<ItemState> {
  const at = now.toISOString();
  const existing = await readItemState(storage, host, id);
  const status = opts.status ?? existing?.status ?? opts.current ?? "open";
  const next: ItemState = { status, history: [...(existing?.history ?? []), { at, ...entry }], updatedAt: at };
  await writeItemState(storage, host, id, next);
  return next;
}

/**
 * A person moves an item. Writes a history line saying from what to what. Saving the same status again
 * changes nothing and writes nothing.
 */
export async function setItemStatus(
  storage: Storage,
  host: string,
  id: string,
  status: ItemStatus,
  now: Date,
  current?: ItemStatus,
): Promise<ItemState> {
  if (!isItemStatus(status)) throw new ItemError("INVALID_STATUS", `Status must be one of: ${ITEM_STATUSES.join(", ")}.`);
  const existing = await readItemState(storage, host, id);
  const before = existing?.status ?? current ?? "open";
  if (before === status && existing) return existing;
  if (before === status) return { status, history: [], updatedAt: now.toISOString() };
  return appendItem(
    storage,
    host,
    id,
    { by: "person", kind: "work", text: `Moved from ${ITEM_STATUS_LABELS[before]} to ${ITEM_STATUS_LABELS[status]}.` },
    now,
    { status, current: before },
  );
}

/** A person adds a note. Empty notes are refused. */
export async function addItemNote(
  storage: Storage,
  host: string,
  id: string,
  note: string,
  now: Date,
  current?: ItemStatus,
): Promise<ItemState> {
  const text = typeof note === "string" ? note.trim() : "";
  if (!text) throw new ItemError("EMPTY_NOTE", "Write something in the note first.");
  if (text.length > MAX_NOTE) throw new ItemError("NOTE_TOO_LONG", `Keep notes under ${MAX_NOTE} characters.`);
  return appendItem(storage, host, id, { by: "person", kind: "note", text }, now, { current });
}

/** Statuses that a scan which no longer finds the problem moves to verified. */
const CLEARED_BY_SCAN: ReadonlySet<ItemStatus> = new Set(["open", "in_progress", "fixed"]);

export interface ReconcileResult {
  verified: string[];
  reopened: string[];
}

/**
 * After a new scan of the same site: items no longer found that were to do, in progress or fixed become
 * verified; items found again after being verified go back to to do. Each move writes a dated line.
 * Waiting on client and not counted are left as they are.
 *
 * `previous` should only hold items the new scan could have found again (their pages were scanned), so a
 * smaller scan does not mark everything it skipped as verified. `status` is the item's status as shown.
 */
export async function reconcileAfterScan(
  storage: Storage,
  host: string,
  previous: { id: string; status: ItemStatus }[],
  currentItemIds: Iterable<string>,
  scannedAt: string,
): Promise<ReconcileResult> {
  const current = new Set(currentItemIds);
  const date = scannedAt.slice(0, 10);
  const now = new Date(scannedAt);
  const at = Number.isNaN(now.getTime()) ? new Date() : now;
  const states = await readItemStates(storage, host);
  const result: ReconcileResult = { verified: [], reopened: [] };

  for (const item of previous) {
    if (current.has(item.id)) continue;
    const status = states.get(item.id)?.status ?? item.status;
    if (!CLEARED_BY_SCAN.has(status)) continue;
    await appendItem(storage, host, item.id, { by: "system", kind: "rescan", text: `Not found in the scan of ${date}.` }, at, {
      status: "verified",
      current: status,
    });
    result.verified.push(item.id);
  }

  for (const id of current) {
    if (states.get(id)?.status !== "verified") continue;
    await appendItem(storage, host, id, { by: "system", kind: "rescan", text: `Found again in the scan of ${date}, so it is back on the list.` }, at, {
      status: "open",
    });
    result.reopened.push(id);
  }
  return result;
}
