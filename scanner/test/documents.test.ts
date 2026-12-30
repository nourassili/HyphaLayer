import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { listRecords, pdfKey, readRecord, uploadBatch, documentId } from "../src/documents.ts";
import type { FetchOne } from "../src/documents.ts";
import { createApp } from "../src/server.ts";
import { MemoryStorage } from "../src/storage.ts";
import { processQueue } from "../src/worker.ts";
import { textPdf } from "./pdf-fixtures.ts";

const A = "https://example.test/a.pdf";
const B = "https://example.test/b.pdf";
const BAD = "https://example.test/gone.pdf";

async function fakeFetch(): Promise<FetchOne> {
  const pdf = await textPdf();
  return async (url) =>
    url === BAD
      ? { ok: false, failure: { stage: "fetch", code: "HTTP_ERROR", message: "HTTP 404", httpStatus: 404 }, lastModified: null }
      : { ok: true, bytes: pdf, lastModified: null };
}

test("a batch stores each file once, queues it, and records failures", async () => {
  const storage = new MemoryStorage();
  const results = await uploadBatch(storage, [{ url: A }, { url: B }, { url: A }, { url: BAD }], await fakeFetch());
  assert.deepEqual(results.map((r) => r.outcome), ["queued", "queued", "fetch_failed"]);
  // A and B have identical bytes, so there is one stored copy.
  assert.equal((await storage.list("pdfs/")).length, 1);
  assert.equal((await storage.list("queue/")).length, 2);
  assert.equal((await readRecord(storage, documentId(BAD)))?.failure?.code, "HTTP_ERROR");
});

test("uploading the same list again does not queue unchanged files twice", async () => {
  const storage = new MemoryStorage();
  const fetchOne = await fakeFetch();
  await uploadBatch(storage, [{ url: A }], fetchOne);
  await processQueue(storage);
  const again = await uploadBatch(storage, [{ url: A }], fetchOne);
  assert.equal(again[0].outcome, "unchanged");
  assert.equal(again[0].status, "analyzed");
  assert.equal((await storage.list("queue/")).length, 0);
});

test("the worker analyzes from the bucket and clears the queue", async () => {
  const storage = new MemoryStorage();
  await uploadBatch(storage, [{ url: A }], await fakeFetch());
  assert.equal(await processQueue(storage), 1);
  const record = (await readRecord(storage, documentId(A)))!;
  assert.equal(record.status, "analyzed");
  assert.equal(record.pages, 1);
  assert.equal(record.analysis?.hasText, true);
  assert.equal((await storage.list("queue/")).length, 0);
});

test("a stored file that is not readable ends as analysis_failed, not a crash", async () => {
  const storage = new MemoryStorage();
  const junk: FetchOne = async () => ({ ok: true, bytes: new TextEncoder().encode("%PDF-1.4 not really"), lastModified: null });
  await uploadBatch(storage, [{ url: A }], junk);
  await processQueue(storage);
  const record = (await readRecord(storage, documentId(A)))!;
  assert.equal(record.status, "analysis_failed");
  assert.equal(record.failure?.stage, "analyze");
});

test("a file missing from the bucket is reported, not thrown", async () => {
  const storage = new MemoryStorage();
  await uploadBatch(storage, [{ url: A }], await fakeFetch());
  const rec = (await listRecords(storage))[0];
  await storage.delete(pdfKey(rec.sha256!));
  await processQueue(storage);
  assert.equal((await readRecord(storage, rec.id))?.status, "analysis_failed");
});

async function withApp(storage: MemoryStorage | undefined, fn: (base: string, cookie: string) => Promise<void>) {
  const fetchOne = await fakeFetch();
  const server = createApp({
    writeCode: "secret",
    storage,
    openFetcher: async () => ({ fetchOne, close: async () => {} }),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const login = await fetch(`${base}/api/auth`, { method: "POST", body: JSON.stringify({ code: "secret" }) });
    await fn(base, login.headers.get("set-cookie")!.split(";")[0]);
  } finally {
    server.close();
  }
}

test("document endpoints: batch, list, detail, summary", async () => {
  const storage = new MemoryStorage();
  await withApp(storage, async (base, cookie) => {
    const h = { Cookie: cookie };
    const batch = await fetch(`${base}/api/documents/batch`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ urls: [A, B, BAD], foundOn: { [A]: ["https://example.test/permits"] } }),
    });
    const b = (await batch.json()) as { ok: true; data: { queued: number; failed: number } };
    assert.deepEqual([batch.status, b.data.queued, b.data.failed], [200, 2, 1]);

    await processQueue(storage);

    const list = (await (await fetch(`${base}/api/documents?status=analyzed&pageSize=1`, { headers: h })).json()) as {
      data: { id: string; action?: string; nextStep?: string }[];
      meta: { total: number; page: number; pageSize: number };
    };
    assert.deepEqual([list.data.length, list.meta.total, list.meta.pageSize], [1, 2, 1]);
    assert.ok(list.data[0].action);
    assert.ok(list.data[0].nextStep);

    const detail = (await (await fetch(`${base}/api/documents/${list.data[0].id}`, { headers: h })).json()) as {
      data: { status: string; fileUrl: string; analysis: { hasText: boolean }; action?: string; foundOn: string[] };
    };
    assert.equal(detail.data.status, "analyzed");
    assert.match(detail.data.fileUrl, /^memory:\/\/pdfs\//);
    assert.equal(detail.data.analysis.hasText, true);

    const summary = (await (await fetch(`${base}/api/documents/summary`, { headers: h })).json()) as {
      data: { total: number; counts: Record<string, number>; byAction: Record<string, number> };
    };
    assert.deepEqual([summary.data.total, summary.data.counts.analyzed, summary.data.counts.fetch_failed], [3, 2, 1]);
    assert.equal(summary.data.byAction.fix + summary.data.byAction["archive-review"] + summary.data.byAction.human, 3);

    const byAction = await fetch(`${base}/api/documents?action=fix`, { headers: h });
    assert.equal(byAction.status, 200);
    assert.equal((await fetch(`${base}/api/documents/0000000000000000`, { headers: h })).status, 404);
    assert.equal((await fetch(`${base}/api/documents?status=nope`, { headers: h })).status, 400);
    assert.equal((await fetch(`${base}/api/documents?action=nope`, { headers: h })).status, 400);
  });
});

test("a decision can be set, filtered, exported, and survives re-analysis", async () => {
  const storage = new MemoryStorage();
  await withApp(storage, async (base, cookie) => {
    const h = { Cookie: cookie, "Content-Type": "application/json" };
    await fetch(`${base}/api/documents/batch`, { method: "POST", headers: h, body: JSON.stringify({ urls: [A] }) });
    await processQueue(storage);
    const id = (await listRecords(storage))[0].id;

    const bad = await fetch(`${base}/api/documents/${id}`, { method: "PATCH", headers: h, body: JSON.stringify({ decision: "nope" }) });
    assert.equal(bad.status, 400);

    const set = await fetch(`${base}/api/documents/${id}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ decision: "archive", decisionNote: "old agenda" }),
    });
    const body = (await set.json()) as { data: { decision: string; decisionNote: string; decidedAt: string } };
    assert.equal(set.status, 200);
    assert.equal(body.data.decision, "archive");
    assert.equal(body.data.decisionNote, "old agenda");
    assert.ok(body.data.decidedAt);

    const filtered = (await (await fetch(`${base}/api/documents?decision=archive`, { headers: { Cookie: cookie } })).json()) as {
      data: { id: string }[];
      meta: { total: number };
    };
    assert.equal(filtered.meta.total, 1);
    assert.equal(filtered.data[0].id, id);

    const summary = (await (await fetch(`${base}/api/documents/summary`, { headers: { Cookie: cookie } })).json()) as {
      data: { byDecision: Record<string, number>; undecided: number };
    };
    assert.equal(summary.data.byDecision.archive, 1);
    assert.equal(summary.data.undecided, 0);

    const csv = await fetch(`${base}/api/documents/export.csv?decision=archive`, { headers: { Cookie: cookie } });
    const text = await csv.text();
    assert.equal(csv.headers.get("content-type")?.includes("text/csv"), true);
    assert.match(text, /^url,decision,decisionNote,suggestedAction/);
    assert.match(text, /archive/);
    assert.match(text, /old agenda/);

    await storage.put(`queue/${id}`, new Uint8Array());
    await processQueue(storage);
    const again = (await readRecord(storage, id))!;
    assert.equal(again.decision, "archive");
    assert.equal(again.decisionNote, "old agenda");
    assert.equal(again.status, "analyzed");

    const cleared = await fetch(`${base}/api/documents/${id}`, { method: "PATCH", headers: h, body: JSON.stringify({ decision: "undecided" }) });
    const clearedBody = (await cleared.json()) as { data: { decision: string; decidedAt?: string } };
    assert.equal(clearedBody.data.decision, "undecided");
    assert.equal(clearedBody.data.decidedAt, undefined);
    assert.equal((await fetch(`${base}/api/documents?decision=nope`, { headers: { Cookie: cookie } })).status, 400);
  });
});

test("the worker can store a model suggestion without recording a decision", async () => {
  const storage = new MemoryStorage();
  await uploadBatch(storage, [{ url: A }], await fakeFetch());
  await processQueue(storage, undefined, async () => ({ decision: "keep", text: "Leave it.", confidence: "low", model: "test" }));
  const rec = (await readRecord(storage, documentId(A)))!;
  assert.equal(rec.status, "analyzed");
  assert.equal(rec.suggestion?.decision, "keep");
  assert.equal(rec.suggestion?.text, "Leave it.");
  assert.equal(rec.decision, undefined);
});

test("a suggestion waits for approval and the report then shows that approval", async () => {
  const storage = new MemoryStorage();
  const fetchOne = await fakeFetch();
  const server = createApp({
    writeCode: "secret",
    storage,
    openFetcher: async () => ({ fetchOne, close: async () => {} }),
    suggestDecision: async () => ({ decision: "archive", text: "Old agenda.", confidence: "high", model: "test-model" }),
    runScan: async () => ({
      startUrl: "https://example.test/",
      scannedAt: "2026-11-19T15:00:00.000Z",
      pages: [],
      skipped: [],
      platform: null,
      pdfLinks: [A],
      pdfsInspected: true,
      pdfs: [{ url: A, hint: "untagged" }],
      pdfsNotInspected: 0,
      findings: [],
    }),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const login = await fetch(`${base}/api/auth`, { method: "POST", body: JSON.stringify({ code: "secret" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const h = { Cookie: cookie, "Content-Type": "application/json" };
    await fetch(`${base}/api/documents/batch`, { method: "POST", headers: h, body: JSON.stringify({ urls: [A] }) });
    await processQueue(storage);
    const id = documentId(A);

    const suggested = await fetch(`${base}/api/documents/${id}/suggest`, { method: "POST", headers: h, body: "{}" });
    const body = (await suggested.json()) as { data: { decision: string; suggestion: { decision: string; text: string } } };
    assert.equal(suggested.status, 200);
    assert.equal(body.data.decision, "undecided");
    assert.equal(body.data.suggestion.decision, "archive");
    assert.equal(body.data.suggestion.text, "Old agenda.");

    const started = (await (await fetch(`${base}/api/scans`, { method: "POST", headers: h, body: JSON.stringify({ url: "https://example.test/" }) })).json()) as { data: { id: string } };
    let share = "";
    for (let i = 0; i < 20 && !share; i++) {
      await new Promise((r) => setTimeout(r, 15));
      const scan = (await (await fetch(`${base}/api/scans/${started.data.id}`, { headers: { Cookie: cookie } })).json()) as { data: { status: string; shareToken?: string } };
      if (scan.data.status === "done") share = scan.data.shareToken ?? "";
    }
    const before = await (await fetch(`${base}/r/${share}`)).text();
    assert.match(before, /Undecided/);
    assert.match(before, /Old agenda/);
    assert.equal(before.includes("approved the suggestion"), false);

    const approved = await fetch(`${base}/api/documents/${id}`, { method: "PATCH", headers: h, body: JSON.stringify({ decision: "archive", decisionNote: "Old agenda." }) });
    assert.equal(approved.status, 200);
    const after = await (await fetch(`${base}/r/${share}`)).text();
    assert.match(after, /Archive \(approved the suggestion\)/);
    assert.match(after, /Old agenda/);
  } finally {
    server.close();
  }
});

test("worker attaches use and an action when foundOn marks a service page", async () => {
  const storage = new MemoryStorage();
  await uploadBatch(storage, [{ url: A, foundOn: ["https://example.test/permits/apply"] }], await fakeFetch());
  await processQueue(storage);
  const rec = (await listRecords(storage))[0];
  assert.equal(rec.status, "analyzed");
  assert.equal(rec.use, "in-use");
  assert.equal(rec.action, "fix"); // text fixture PDF is untagged
  assert.match(rec.nextStep ?? "", /untagged|needed/i);
});

test("marking a stored PDF fix enqueues it once, and archive does not", async () => {
  const storage = new MemoryStorage();
  const calls: number[] = [];
  const fetchOne = await fakeFetch();
  const server = createApp({
    writeCode: "secret",
    storage,
    openFetcher: async () => ({ fetchOne, close: async () => {} }),
    enqueueFix: async (bytes) => {
      calls.push(bytes.length);
      return "11111111-1111-1111-1111-111111111111";
    },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const login = await fetch(`${base}/api/auth`, { method: "POST", body: JSON.stringify({ code: "secret" }) });
    const h = { Cookie: login.headers.get("set-cookie")!.split(";")[0], "Content-Type": "application/json" };
    await fetch(`${base}/api/documents/batch`, { method: "POST", headers: h, body: JSON.stringify({ urls: [A] }) });
    await processQueue(storage);
    const id = (await listRecords(storage))[0].id;

    const archived = await fetch(`${base}/api/documents/${id}`, { method: "PATCH", headers: h, body: JSON.stringify({ decision: "archive" }) });
    assert.equal(archived.status, 200);
    assert.equal(calls.length, 0);
    assert.equal((await readRecord(storage, id))?.jobId, undefined);

    const first = await fetch(`${base}/api/documents/${id}`, { method: "PATCH", headers: h, body: JSON.stringify({ decision: "fix" }) });
    const firstBody = (await first.json()) as { data: { decision: string; jobId?: string } };
    assert.equal(first.status, 200);
    assert.equal(firstBody.data.decision, "fix");
    assert.equal(firstBody.data.jobId, "11111111-1111-1111-1111-111111111111");
    assert.equal(calls.length, 1);

    const second = await fetch(`${base}/api/documents/${id}`, { method: "PATCH", headers: h, body: JSON.stringify({ decision: "fix" }) });
    const secondBody = (await second.json()) as { data: { jobId?: string } };
    assert.equal(secondBody.data.jobId, "11111111-1111-1111-1111-111111111111");
    assert.equal(calls.length, 2);

    const detail = (await (await fetch(`${base}/api/documents/${id}`, { headers: h })).json()) as { data: { jobId?: string } };
    assert.equal(detail.data.jobId, "11111111-1111-1111-1111-111111111111");
  } finally {
    server.close();
  }
});

test("document endpoints reject bad input, need sign-in, and say when storage is off", async () => {
  await withApp(new MemoryStorage(), async (base, cookie) => {
    assert.equal((await fetch(`${base}/api/documents`)).status, 401);
    const post = (body: unknown) => fetch(`${base}/api/documents/batch`, { method: "POST", headers: { Cookie: cookie }, body: JSON.stringify(body) });
    assert.equal((await post({ urls: [] })).status, 400);
    assert.equal((await post({ urls: ["ftp://x/a.pdf"] })).status, 400);
    assert.equal((await post({ urls: Array.from({ length: 201 }, (_, i) => `https://e.test/${i}.pdf`) })).status, 400);
  });
  await withApp(undefined, async (base, cookie) => {
    const res = await fetch(`${base}/api/documents`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 503);
  });
});
