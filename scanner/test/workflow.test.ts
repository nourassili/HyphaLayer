import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { STAGES, stageOf } from "../src/contract.ts";
import type { Dashboard } from "../src/contract.ts";
import { documentId, evidenceToCsv, listRecords, readRecord, setDecision, setWork, uploadBatch, WorkflowError } from "../src/documents.ts";
import type { FetchOne } from "../src/documents.ts";
import { createApp } from "../src/server.ts";
import { saveSite } from "../src/sites.ts";
import { MemoryStorage } from "../src/storage.ts";
import type { ScanSummary } from "../src/types.ts";
import { processQueue } from "../src/worker.ts";
import { rescanDocument } from "../src/workflow.ts";
import { makePdf, textPdf } from "./pdf-fixtures.ts";

const A = "https://example.test/permit-form.pdf";
const fixed = (iso: string) => () => new Date(iso);

/** A fetcher whose file can be swapped, like a page the town replaces. */
function swappable(first: Uint8Array) {
  let bytes = first;
  const fetchOne: FetchOne = async () => ({ ok: true, bytes, lastModified: null });
  return { fetchOne, set: (b: Uint8Array) => { bytes = b; } };
}

async function analyzed(storage: MemoryStorage, fetchOne: FetchOne) {
  await uploadBatch(storage, [{ url: A }], fetchOne);
  await processQueue(storage);
  return documentId(A);
}

test("the stage comes from the decision and the work, nothing else", () => {
  assert.equal(stageOf({}), "decide");
  assert.equal(stageOf({ decision: "undecided" }), "decide");
  assert.equal(stageOf({ decision: "archive" }), "done");
  assert.equal(stageOf({ decision: "keep" }), "done");
  assert.equal(stageOf({ decision: "fix" }), "fix");
  assert.equal(stageOf({ decision: "fix", assignee: "vendor" }), "progress");
  assert.equal(stageOf({ decision: "replace", work: "in_progress" }), "progress");
  assert.equal(stageOf({ decision: "fix", work: "fixed", assignee: "agency" }), "verify");
  assert.equal(stageOf({ decision: "fix", work: "verified" }), "done");
  assert.deepEqual(STAGES, ["decide", "fix", "progress", "verify", "done"]);
});

test("a decision, an assignment and each step of the work are written to the trail with their dates", async () => {
  const storage = new MemoryStorage();
  const id = await analyzed(storage, swappable(await textPdf()).fetchOne);

  await setDecision(storage, id, { decision: "fix", decisionNote: "Residents use it", now: fixed("2026-11-01T10:00:00Z") });
  await setWork(storage, id, { assignee: "vendor", now: fixed("2026-11-02T10:00:00Z") });
  let r = (await readRecord(storage, id))!;
  assert.equal(r.work, "in_progress", "handing it to someone starts the work");
  assert.equal(stageOf(r), "progress");

  await setWork(storage, id, { work: "fixed", now: fixed("2026-11-03T10:00:00Z") });
  await setWork(storage, id, { work: "verified", now: fixed("2026-11-04T10:00:00Z") });
  r = (await readRecord(storage, id))!;
  assert.equal(stageOf(r), "done");

  const kinds = r.history!.map((h) => h.kind);
  assert.deepEqual(kinds, ["found", "decided", "assigned", "work", "work"]);
  assert.deepEqual(r.history!.slice(1).map((h) => h.at), ["2026-11-01T10:00:00.000Z", "2026-11-02T10:00:00.000Z", "2026-11-03T10:00:00.000Z", "2026-11-04T10:00:00.000Z"]);
  assert.match(r.history![1].text, /Decided: Fix\. Note: Residents use it/);
});

test("work can only be tracked for fix and replace, and only a fixed file can be confirmed", async () => {
  const storage = new MemoryStorage();
  const id = await analyzed(storage, swappable(await textPdf()).fetchOne);

  await assert.rejects(setWork(storage, id, { assignee: "agency" }), (e) => e instanceof WorkflowError && e.code === "NO_WORK");
  await setDecision(storage, id, { decision: "replace" });
  await assert.rejects(setWork(storage, id, { work: "verified" }), (e) => e instanceof WorkflowError && e.code === "NOT_FIXED");
  await assert.rejects(setWork(storage, id, { assignee: "janitor" as never }), (e) => e instanceof WorkflowError && e.code === "INVALID_ASSIGNEE");
});

test("changing the decision starts the work over, and saving the same decision keeps it", async () => {
  const storage = new MemoryStorage();
  const id = await analyzed(storage, swappable(await textPdf()).fetchOne);
  await setDecision(storage, id, { decision: "fix" });
  await setWork(storage, id, { assignee: "agency" });

  await setDecision(storage, id, { decision: "fix", decisionNote: "edited note" });
  assert.equal((await readRecord(storage, id))!.assignee, "agency");

  await setDecision(storage, id, { decision: "archive" });
  const archived = (await readRecord(storage, id))!;
  assert.equal(archived.assignee, undefined);
  assert.equal(archived.work, undefined);
  assert.equal(stageOf(archived), "done");

  await setDecision(storage, id, { decision: "undecided" });
  assert.equal(stageOf((await readRecord(storage, id))!), "decide");
});

test("saving the list again keeps the decision, the owner and the trail", async () => {
  const storage = new MemoryStorage();
  const sw = swappable(await textPdf());
  const id = await analyzed(storage, sw.fetchOne);
  await setDecision(storage, id, { decision: "fix" });
  await setWork(storage, id, { assignee: "vendor" });

  sw.set(await textPdf({ tagged: true, title: "Permit form", lang: "en-US" }));
  await uploadBatch(storage, [{ url: A }], sw.fetchOne);
  const r = (await readRecord(storage, id))!;
  assert.equal(r.status, "fetched");
  assert.equal(r.assignee, "vendor");
  assert.equal(r.decision, "fix");
  assert.equal(r.history!.length, 3);
});

test("a re-scan of an unchanged file says so and changes no stage", async () => {
  const storage = new MemoryStorage();
  const sw = swappable(await textPdf());
  const id = await analyzed(storage, sw.fetchOne);
  await setDecision(storage, id, { decision: "fix" });
  await setWork(storage, id, { work: "fixed" });

  const out = await rescanDocument(storage, id, sw.fetchOne);
  assert.equal(out!.outcome, "unchanged");
  assert.equal(stageOf(out!.record), "verify");
  assert.match(out!.record.history!.at(-1)!.text, /same file as before/);
});

test("a re-scan that finds a repaired file reports before and after, and leaves confirming to a person", async () => {
  const storage = new MemoryStorage();
  const sw = swappable(await textPdf());
  const id = await analyzed(storage, sw.fetchOne);
  assert.equal((await readRecord(storage, id))!.hint, "untagged");
  await setDecision(storage, id, { decision: "fix" });
  await setWork(storage, id, { work: "fixed" });

  sw.set(await textPdf({ tagged: true, title: "Permit form", lang: "en-US" }));
  const out = await rescanDocument(storage, id, sw.fetchOne);
  assert.equal(out!.outcome, "changed");
  assert.equal(out!.reopened, false);
  assert.equal(out!.record.hint, "verify");
  assert.equal(stageOf(out!.record), "verify", "still waiting for a person to confirm");
  const line = out!.record.history!.at(-1)!;
  assert.equal(line.by, "system");
  assert.match(line.text, /Before: untagged.*Now: tagged, verify by hand/i);
});

test("a re-scan that finds the same problem sends the work back", async () => {
  const storage = new MemoryStorage();
  const sw = swappable(await textPdf());
  const id = await analyzed(storage, sw.fetchOne);
  await setDecision(storage, id, { decision: "fix" });
  await setWork(storage, id, { work: "fixed" });

  sw.set(await makePdf({ text: "A different untagged file, edited but not repaired." }));
  const out = await rescanDocument(storage, id, sw.fetchOne);
  assert.equal(out!.outcome, "changed");
  assert.equal(out!.reopened, true);
  assert.equal(stageOf(out!.record), "progress");
});

test("a download that fails during a re-scan keeps the earlier results", async () => {
  const storage = new MemoryStorage();
  const id = await analyzed(storage, swappable(await textPdf()).fetchOne);
  const before = (await readRecord(storage, id))!;
  const down: FetchOne = async () => ({ ok: false, failure: { stage: "fetch", code: "HTTP_ERROR", message: "HTTP 503", httpStatus: 503 }, lastModified: null });

  const out = await rescanDocument(storage, id, down);
  assert.equal(out!.outcome, "download_failed");
  assert.equal(out!.record.status, "analyzed");
  assert.equal(out!.record.hint, before.hint);
  assert.match(out!.record.history!.at(-1)!.text, /HTTP 503/);
  assert.equal(await rescanDocument(storage, "0000000000000000", down), null);
});

test("the evidence trail lists every dated event, oldest first, as CSV", async () => {
  const storage = new MemoryStorage();
  const id = await analyzed(storage, swappable(await textPdf()).fetchOne);
  await setDecision(storage, id, { decision: "archive", decisionNote: 'Old, "closed" minutes', now: fixed("2026-12-01T09:00:00Z") });
  const csv = evidenceToCsv(await listRecords(storage));
  const lines = csv.trim().split("\n");
  assert.equal(lines[0], "date,file,address,who,event,detail");
  assert.equal(lines.length, 3);
  assert.match(lines[1], /permit-form\.pdf.*system,found/);
  assert.match(lines[2], /2026-12-01.*person,decided.*"Decided: Archive\. Note: Old, ""closed"" minutes"/);
});

async function withApp(storage: MemoryStorage, fetchOne: FetchOne, fn: (base: string, h: Record<string, string>) => Promise<void>) {
  const server = createApp({
    writeCode: "secret",
    storage,
    openFetcher: async () => ({ fetchOne, close: async () => {} }),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const login = await fetch(`${base}/api/auth`, { method: "POST", body: JSON.stringify({ code: "secret" }) });
    await fn(base, { Cookie: login.headers.get("set-cookie")!.split(";")[0], "Content-Type": "application/json" });
  } finally {
    server.close();
  }
}

test("the API moves a file through the whole loop and the dashboard counts it at each stage", async () => {
  const storage = new MemoryStorage();
  const sw = swappable(await textPdf());
  const id = await analyzed(storage, sw.fetchOne);

  await withApp(storage, sw.fetchOne, async (base, h) => {
    const dash = async () => ((await (await fetch(`${base}/api/documents/dashboard`, { headers: h })).json()) as { data: Dashboard }).data;
    const patch = (body: unknown) => fetch(`${base}/api/documents/${id}`, { method: "PATCH", headers: h, body: JSON.stringify(body) });

    assert.equal((await dash()).byStage.decide, 1);
    assert.equal((await dash()).site, null);

    assert.equal((await patch({ decision: "fix" })).status, 200);
    assert.equal((await dash()).byStage.fix, 1);

    assert.equal((await patch({ assignee: "vendor" })).status, 200);
    let d = await dash();
    assert.equal(d.byStage.progress, 1);
    assert.equal(d.byAssignee.vendor, 1);

    assert.equal((await patch({ work: "fixed" })).status, 200);
    assert.equal((await dash()).byStage.verify, 1);

    sw.set(await textPdf({ tagged: true, title: "Permit form", lang: "en-US" }));
    const rescan = await fetch(`${base}/api/documents/${id}/rescan`, { method: "POST", headers: h, body: "{}" });
    const rescanned = (await rescan.json()) as { ok: true; data: { outcome: string; document: { hint: string; history: unknown[] } } };
    assert.equal(rescanned.data.outcome, "changed");
    assert.equal(rescanned.data.document.hint, "verify");

    assert.equal((await patch({ work: "verified" })).status, 200);
    d = await dash();
    assert.equal(d.byStage.done, 1);
    assert.ok(d.activity.length >= 5 && d.activity.every((a) => a.kind !== "found"));
    assert.ok(d.activity[0].at >= d.activity.at(-1)!.at, "newest first");

    const evidence = await fetch(`${base}/api/documents/evidence.csv`, { headers: h });
    assert.match(evidence.headers.get("content-disposition")!, /evidence-trail\.csv/);
    assert.match(await evidence.text(), /Confirmed by a person after re-scanning/);

    const listed = (await (await fetch(`${base}/api/documents?stage=done`, { headers: h })).json()) as { data: { stage: string }[] };
    assert.deepEqual(listed.data.map((r) => r.stage), ["done"]);
  });
});

test("the API refuses work on an undecided file, a bad owner and a bad stage", async () => {
  const storage = new MemoryStorage();
  const sw = swappable(await textPdf());
  const id = await analyzed(storage, sw.fetchOne);
  await withApp(storage, sw.fetchOne, async (base, h) => {
    const patch = async (body: unknown) => fetch(`${base}/api/documents/${id}`, { method: "PATCH", headers: h, body: JSON.stringify(body) });
    const noWork = await patch({ assignee: "vendor" });
    assert.equal(noWork.status, 409);
    assert.equal(((await noWork.json()) as { error: { code: string } }).error.code, "NO_WORK");
    assert.equal((await patch({ assignee: "robot" })).status, 400);
    assert.equal((await patch({})).status, 400);
    assert.equal((await fetch(`${base}/api/documents?stage=nope`, { headers: h })).status, 400);
    assert.equal((await fetch(`${base}/api/documents/0000000000000000/rescan`, { method: "POST", headers: h, body: "{}" })).status, 404);
  });
});

test("the page and its fonts are served without a sign-in, and nothing else is", async () => {
  await withApp(new MemoryStorage(), async () => ({ ok: false, failure: { stage: "fetch", code: "HTTP_ERROR", message: "x" }, lastModified: null }), async (base) => {
    const page = await fetch(`${base}/`);
    assert.match(await page.text(), /MyceliaCheck/);
    assert.match((await (await fetch(`${base}/app.js`)).text()), /MyceliaCheck web app/);
    assert.match((await (await fetch(`${base}/app.css`)).text()), /@font-face/);
    const font = await fetch(`${base}/assets/public-sans.woff2`);
    assert.equal(font.headers.get("content-type"), "font/woff2");
    assert.ok((await font.arrayBuffer()).byteLength > 10_000);
    assert.equal((await fetch(`${base}/assets/../../package.json`)).status, 404);
    assert.equal((await fetch(`${base}/api/documents/dashboard`)).status, 401);
  });
});

const siteOf = (startUrl: string, pdfLinks: string[]): ScanSummary => ({
  startUrl,
  scannedAt: "2026-11-19T00:00:00.000Z",
  pages: [],
  skipped: [],
  platform: null,
  pdfLinks,
  pdfsInspected: false,
  pdfs: [],
  pdfsNotInspected: 0,
  findings: [],
  complianceDate: "2027-04-26",
});

test("the queue holds only the site scanned last: nothing before a scan, nothing from older sites", async () => {
  const storage = new MemoryStorage();
  const sw = swappable(await textPdf());
  const OTHER = "https://other.test/old-report.pdf";
  await uploadBatch(storage, [{ url: OTHER }], sw.fetchOne);

  await withApp(storage, sw.fetchOne, async (base, h) => {
    const ids = async () => ((await (await fetch(`${base}/api/documents?site=current`, { headers: h })).json()) as { data: { url: string }[] }).data.map((r) => r.url);
    const dash = async () => ((await (await fetch(`${base}/api/documents/dashboard?site=current`, { headers: h })).json()) as { data: Dashboard }).data;

    assert.deepEqual(await ids(), [], "no scan yet, so nothing to review");
    assert.equal((await dash()).total, 0);

    await saveSite(storage, { id: "aaaaaaaaaaaa", startUrl: "https://one.test/", startedAt: "2026-11-19T00:00:00.000Z", summary: siteOf("https://one.test/", []) });
    assert.deepEqual(await ids(), [], "the older site's file stays out of this review");

    // A file added by hand joins the site being reviewed.
    const add = await fetch(`${base}/api/documents/batch`, { method: "POST", headers: h, body: JSON.stringify({ urls: [A] }) });
    assert.equal(add.status, 200);
    assert.deepEqual(await ids(), [A]);
    assert.equal((await dash()).total, 1);

    // Scanning a different site starts a fresh review.
    await saveSite(storage, { id: "bbbbbbbbbbbb", startUrl: "https://two.test/", startedAt: "2026-11-19T01:00:00.000Z", summary: siteOf("https://two.test/", [OTHER]) });
    assert.deepEqual(await ids(), [OTHER]);
  });
});
