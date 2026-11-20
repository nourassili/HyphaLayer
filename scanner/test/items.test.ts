import assert from "node:assert/strict";
import test from "node:test";
import type { WorkItem } from "../src/contract.ts";
import { documentId, readRecord, setDecision, setWork, uploadBatch } from "../src/documents.ts";
import type { FetchOne } from "../src/documents.ts";
import { groupFindings } from "../src/group.ts";
import { ItemError, addItemNote, readItemState, readItemStates, reconcileAfterScan, setItemStatus, siteHost } from "../src/items.ts";
import { recheckItem } from "../src/recheck.ts";
import type { RecheckRunner } from "../src/recheck.ts";
import { afterScanSaved, getReport, patchReportItem, recheckReportItem, reportCsv } from "../src/reportApi.ts";
import { saveSite } from "../src/sites.ts";
import { MemoryStorage } from "../src/storage.ts";
import type { PageResult, ScanSummary, Violation } from "../src/types.ts";
import { processQueue } from "../src/worker.ts";
import { buildReportView } from "../src/worklist.ts";
import { textPdf } from "./pdf-fixtures.ts";

const S = "https://www.city.test";
const HOST = "city.test";
const ID = "0123456789abcdef";
const at = (iso: string) => new Date(iso);

function v(ruleId: string, html: string, extra: Partial<Violation> = {}): Violation {
  return { ruleId, impact: "serious", help: ruleId, helpUrl: "u", target: "#f", html, landmark: "main", ...extra };
}
function page(path: string, violations: Violation[] = [], extra: Partial<PageResult> = {}): PageResult {
  return { url: S + path, title: path, lang: "en", platform: null, pdfLinks: [], violations, ...extra };
}
function summary(pages: PageResult[], scannedAt = "2026-11-20T12:00:00.000Z", extra: Partial<ScanSummary> = {}): ScanSummary {
  return { startUrl: S + "/", scannedAt, pages, skipped: [], platform: null, pdfLinks: [], pdfsInspected: true, pdfs: [], pdfsNotInspected: 0, findings: groupFindings(pages), ...extra };
}
const save = (storage: MemoryStorage, id: string, s: ScanSummary) => saveSite(storage, { id, startUrl: s.startUrl, startedAt: s.scannedAt, summary: s });

test("the site host drops www so both spellings share one list", () => {
  assert.equal(siteHost("https://www.city.test/x"), "city.test");
  assert.equal(siteHost("https://City.Test"), "city.test");
});

test("status changes and notes are saved with a dated history line, and bad input is refused", async () => {
  const storage = new MemoryStorage();
  const s1 = await setItemStatus(storage, HOST, ID, "in_progress", at("2026-11-20T10:00:00Z"));
  assert.equal(s1.status, "in_progress");
  assert.deepEqual(s1.history, [{ at: "2026-11-20T10:00:00.000Z", by: "person", kind: "work", text: "Moved from To do to In progress." }]);

  const same = await setItemStatus(storage, HOST, ID, "in_progress", at("2026-11-20T11:00:00Z"));
  assert.equal(same.history.length, 1, "saving the same status writes nothing");

  await addItemNote(storage, HOST, ID, "  Vendor says next week.  ", at("2026-11-20T12:00:00Z"));
  const saved = (await readItemState(storage, HOST, ID))!;
  assert.equal(saved.status, "in_progress");
  assert.equal(saved.history.at(-1)!.text, "Vendor says next week.");
  assert.equal(saved.history.at(-1)!.kind, "note");

  // A third-party item starts as not counted; moving it says so.
  const tp = await setItemStatus(storage, HOST, "fedcba9876543210", "open", at("2026-11-20T10:00:00Z"), "excluded");
  assert.match(tp.history[0].text, /from Not counted to To do/);

  await assert.rejects(setItemStatus(storage, HOST, ID, "done" as never, new Date()), (e) => e instanceof ItemError && e.code === "INVALID_STATUS");
  await assert.rejects(addItemNote(storage, HOST, ID, "   ", new Date()), (e) => e instanceof ItemError && e.code === "EMPTY_NOTE");
  await assert.rejects(setItemStatus(storage, HOST, "../../x", "open", new Date()), (e) => e instanceof ItemError);
  assert.deepEqual([...(await readItemStates(storage, HOST)).keys()].sort(), [ID, "fedcba9876543210"].sort());
});

test("reconcile: gone items become verified, verified items found again go back to to do, others are left alone", async () => {
  const storage = new MemoryStorage();
  const [fixed, open, waiting, back, stays] = ["a", "b", "c", "d", "e"].map((c) => c.repeat(16));
  await setItemStatus(storage, HOST, fixed, "fixed", new Date());
  await setItemStatus(storage, HOST, waiting, "waiting_client", new Date());
  await setItemStatus(storage, HOST, back, "verified", new Date());

  const result = await reconcileAfterScan(
    storage,
    HOST,
    [fixed, open, waiting, back, stays].map((id) => ({ id, status: "open" as const })),
    [back, stays],
    "2026-12-01T09:00:00.000Z",
  );
  assert.deepEqual(result.verified.sort(), [fixed, open].sort());
  assert.deepEqual(result.reopened, [back]);
  const states = await readItemStates(storage, HOST);
  assert.equal(states.get(fixed)!.status, "verified");
  assert.equal(states.get(fixed)!.history.at(-1)!.text, "Not found in the scan of 2026-12-01.");
  assert.equal(states.get(fixed)!.history.at(-1)!.by, "system");
  assert.equal(states.get(open)!.status, "verified");
  assert.equal(states.get(waiting)!.status, "waiting_client");
  assert.equal(states.get(back)!.status, "open");
  assert.match(states.get(back)!.history.at(-1)!.text, /Found again in the scan of 2026-12-01/);
  assert.equal(states.has(stays), false);
});

test("the report API: no site, a view, PATCH with history, CSV, and bad input", async () => {
  const storage = new MemoryStorage();
  assert.equal((await getReport(storage)).status, 404);
  assert.equal((await getReport(storage)).body.ok, false);

  await save(storage, "s1", summary([page("/a", [v("label", "<input>")])]));
  const got = await getReport(storage);
  assert.equal(got.status, 200);
  if (!got.body.ok) throw new Error("expected a view");
  const item = got.body.data.items[0];

  const patched = await patchReportItem(storage, item.id, { status: "fixed", note: "Labels added" }, at("2026-11-21T10:00:00Z"));
  assert.equal(patched.status, 200);
  if (!patched.body.ok) throw new Error("expected an item");
  assert.equal(patched.body.data.status, "fixed");
  assert.deepEqual(patched.body.data.history.map((h) => h.kind), ["work", "note"]);

  assert.equal((await patchReportItem(storage, item.id, { status: "nope" })).status, 400);
  assert.equal((await patchReportItem(storage, item.id, {})).status, 400);
  assert.equal((await patchReportItem(storage, item.id, { note: " " })).status, 400);
  assert.equal((await patchReportItem(storage, "ffffffffffffffff", { status: "open" })).status, 404);
  assert.equal((await patchReportItem(storage, "../x", { status: "open" })).status, 404);

  const csv = await reportCsv(storage);
  assert.ok("csv" in csv);
  if ("csv" in csv) {
    assert.match(csv.csv, /Fixed, needs re-check/);
    assert.equal(csv.filename, "worklist-city.test-2026-11-20.csv");
  }
});

test("after a new scan of the same site, fixed items it no longer finds are verified; skipped pages are left alone", async () => {
  const storage = new MemoryStorage();
  const first = await save(storage, "s1", summary([page("/a", [v("label", "<input>")]), page("/b", [v("image-alt", "<img>")])]));
  const view = buildReportView(first);
  const label = view.items.find((i) => i.ruleIds[0] === "label")!;
  const img = view.items.find((i) => i.ruleIds[0] === "image-alt")!;
  await patchReportItem(storage, label.id, { status: "fixed" });

  // The second scan only looked at /a, and the label problem is gone.
  const second = await save(storage, "s2", summary([page("/a")], "2026-12-01T09:00:00.000Z"));
  const result = await afterScanSaved(storage, first, second);
  assert.deepEqual(result!.verified, [label.id]);
  const states = await readItemStates(storage, HOST);
  assert.equal(states.get(label.id)!.status, "verified");
  assert.equal(states.has(img.id), false, "/b was not scanned, so its item is not touched");

  // A different site is never reconciled against.
  const other = await saveSite(storage, { id: "s3", startUrl: "https://elsewhere.test/", startedAt: "x", summary: { ...summary([]), startUrl: "https://elsewhere.test/" } });
  assert.equal(await afterScanSaved(storage, second, other), null);
});

/** A runner that reports the given violations for each page, and remembers what it was asked. */
function fakeRunner(byPage: Record<string, Violation[] | "error">) {
  const calls: { urls: string[]; ruleIds: string[] }[] = [];
  const runner: RecheckRunner = async (urls, ruleIds) => {
    calls.push({ urls, ruleIds });
    return urls.map((url) => {
      const found = byPage[url];
      return found === "error" ? { url, error: "net::ERR_NAME_NOT_RESOLVED" } : { url, violations: found ?? [] };
    });
  };
  return { runner, calls };
}

test("re-check: gone moves the item to verified; still there after fixed goes back to in progress", async () => {
  const storage = new MemoryStorage();
  const pages = Array.from({ length: 7 }, (_, i) => page(`/p${i}`, [v("label", '<input class="q">')]));
  await save(storage, "s1", summary(pages));
  const id = (await getReport(storage)).body.ok ? ((await getReport(storage)).body as { data: { items: WorkItem[] } }).data.items[0].id : "";

  await patchReportItem(storage, id, { status: "fixed" });
  const still = fakeRunner({ [S + "/p1"]: [v("label", '<input class="q">')] });
  const r1 = await recheckReportItem(storage, id, { runner: still.runner, now: () => at("2026-11-22T10:00:00Z") });
  assert.ok(r1.body.ok);
  if (!r1.body.ok) return;
  assert.equal(r1.body.data.outcome, "still_there");
  assert.equal(r1.body.data.item.status, "in_progress");
  assert.match(r1.body.data.text, /Re-checked 5 of the 7 pages on 2026-11-22: still found on 1 page\. Moved back to In progress\./);
  assert.deepEqual(still.calls[0], { urls: pages.slice(0, 5).map((p) => p.url), ruleIds: ["label"] });

  // The same rule on a different kind of element is not this item.
  const other = fakeRunner({ [S + "/p0"]: [v("label", '<select class="other">', { target: ".other" })] });
  const r2 = await recheckReportItem(storage, id, { runner: other.runner });
  assert.ok(r2.body.ok && r2.body.data.outcome === "gone");
  if (!r2.body.ok) return;
  assert.equal(r2.body.data.item.status, "verified");
  assert.equal(r2.body.data.item.history.at(-1)!.kind, "rescan");

  const down = fakeRunner(Object.fromEntries(pages.map((p) => [p.url, "error" as const])));
  const r3 = await recheckReportItem(storage, id, { runner: down.runner });
  assert.ok(r3.body.ok && r3.body.data.outcome === "could_not_check");
  if (!r3.body.ok) return;
  assert.equal(r3.body.data.item.status, "verified", "a failed re-check moves nothing");
  assert.match(r3.body.data.text, /ERR_NAME_NOT_RESOLVED/);
});

test("re-check of a merged contrast item ignores the template's own contrast problems", async () => {
  const storage = new MemoryStorage();
  const nav = v("color-contrast", '<a class="nav">', { landmark: "nav", target: ".nav" });
  const pages = [
    page("/a", [nav, v("color-contrast", '<p class="x">', { target: ".x" })]),
    page("/b", [nav]),
    page("/c", [nav, v("color-contrast", '<p class="y">', { target: ".y" })]),
  ];
  const first = await save(storage, "s1", summary(pages));
  const item = buildReportView(first).items.find((i) => i.ruleIds[0] === "color-contrast" && i.owner === "content")!;
  const onlyNav = fakeRunner({ [S + "/a"]: [nav], [S + "/c"]: [nav] });
  const r = await recheckItem(storage, HOST, first, item, { runner: onlyNav.runner });
  assert.equal(r.outcome, "gone");
  const newOne = fakeRunner({ [S + "/c"]: [v("color-contrast", '<span class="z">', { target: ".z" })] });
  assert.equal((await recheckItem(storage, HOST, first, item, { runner: newOne.runner })).outcome, "still_there");
});

test("re-check of a PDF: a single file uses the document re-scan, a group cannot be checked at once", async () => {
  const storage = new MemoryStorage();
  const url = S + "/forms/permit.pdf";
  let bytes = await textPdf();
  const fetchOne: FetchOne = async () => ({ ok: true, bytes, lastModified: null });
  await uploadBatch(storage, [{ url, foundOn: [S + "/permits"] }], fetchOne);
  await processQueue(storage);
  await setDecision(storage, documentId(url), { decision: "fix" });
  await setWork(storage, documentId(url), { work: "fixed" });

  const s = summary([page("/permits")], undefined, {
    pdfLinks: [url, S + "/old/a.pdf", S + "/old/b.pdf"],
    pdfs: [
      { url, hint: "untagged", use: "in-use", linkedFrom: [S + "/permits"] },
      { url: S + "/old/a.pdf", hint: "untagged", use: "pre-deadline" },
      { url: S + "/old/b.pdf", hint: "untagged", use: "pre-deadline" },
    ],
  });
  await save(storage, "s1", s);
  const view = (await getReport(storage)).body as { ok: true; data: { items: WorkItem[] } };
  const single = view.data.items.find((i) => i.pdf?.files.length === 1)!;
  const group = view.data.items.find((i) => (i.pdf?.files.length ?? 0) > 1)!;

  const unchanged = await recheckReportItem(storage, single.id, { fetchOne });
  assert.ok(unchanged.body.ok && unchanged.body.data.outcome === "still_there");

  bytes = await textPdf({ tagged: true, title: "Permit form", lang: "en-US" });
  const repaired = await recheckReportItem(storage, single.id, { fetchOne });
  assert.ok(repaired.body.ok);
  if (!repaired.body.ok) return;
  assert.equal(repaired.body.data.outcome, "gone");
  assert.equal(repaired.body.data.item.status, "verified");
  assert.equal(repaired.body.data.item.pdf!.files[0].hint, "verify", "the item shows the re-scanned file");
  assert.equal((await readRecord(storage, documentId(url)))!.hint, "verify");

  const grouped = await recheckReportItem(storage, group.id, { fetchOne });
  assert.ok(grouped.body.ok && grouped.body.data.outcome === "could_not_check");
  if (grouped.body.ok) assert.match(grouped.body.data.text, /groups 2 files/);
});
