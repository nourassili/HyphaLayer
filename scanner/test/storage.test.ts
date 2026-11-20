import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { documentId, readRecord, uploadBatch } from "../src/documents.ts";
import type { FetchOne } from "../src/documents.ts";
import { createApp } from "../src/server.ts";
import { LocalStorage, MemoryStorage, MirroredStorage, storageFromEnv } from "../src/storage.ts";
import { processQueue } from "../src/worker.ts";
import { textPdf } from "./pdf-fixtures.ts";

const tmp = () => mkdtemp(join(tmpdir(), "hl-storage-"));
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array | null) => (b ? new TextDecoder().decode(b) : null);

test("LocalStorage stores, reads, lists, and deletes, and a missing key is null", async () => {
  const s = new LocalStorage(await tmp());
  await s.put("pdfs/a.pdf", bytes("one"));
  await s.put("docs/x.json", bytes("two"));
  assert.equal(text(await s.get("pdfs/a.pdf")), "one");
  assert.equal(await s.exists("docs/x.json"), true);
  assert.deepEqual(await s.list("pdfs/"), ["pdfs/a.pdf"]);
  assert.deepEqual(await s.list(""), ["docs/x.json", "pdfs/a.pdf"]);
  await s.delete("pdfs/a.pdf");
  assert.equal(await s.get("pdfs/a.pdf"), null);
  assert.equal(await s.exists("pdfs/a.pdf"), false);
  assert.deepEqual(await s.list("nothing/"), []);
});

test("LocalStorage refuses keys that escape its folder and leaves no temp files", async () => {
  const dir = await tmp();
  const s = new LocalStorage(dir);
  await assert.rejects(s.put("../escape.txt", bytes("x")), /unsafe storage key/);
  await assert.rejects(s.get("/etc/passwd"), /unsafe storage key/);
  await s.put("a/b.txt", bytes("x"));
  assert.deepEqual(await readdir(join(dir, "a")), ["b.txt"]);
});

test("MirroredStorage writes to both, reads local first, and fills the local copy from R2", async () => {
  const remote = new MemoryStorage();
  const local = new MemoryStorage();
  const both = new MirroredStorage(remote, local);
  await both.put("k", bytes("v"));
  assert.equal(text(await remote.get("k")), "v");
  assert.equal(text(await local.get("k")), "v");

  await remote.put("only-remote", bytes("r"));
  assert.equal(await local.exists("only-remote"), false);
  assert.equal(text(await both.get("only-remote")), "r");
  assert.equal(text(await local.get("only-remote")), "r"); // filled on first read
  assert.deepEqual(await both.list(""), ["k", "only-remote"]);

  await both.delete("k");
  assert.equal(await remote.exists("k"), false);
  assert.equal(await local.exists("k"), false);
});

test("storageFromEnv picks a provider and says what is wrong when it cannot", () => {
  const r2 = { R2_ACCOUNT_ID: "a", R2_ACCESS_KEY_ID: "b", R2_SECRET_ACCESS_KEY: "c", R2_BUCKET: "bucket" };
  assert.match((storageFromEnv({ ...r2 }) as { label: string }).label, /R2 bucket bucket$/);
  assert.match((storageFromEnv({ ...r2, STORAGE_PROVIDER: "both", STORAGE_LOCAL_DIR: "cache" }) as { label: string }).label, /with a local copy in cache/);
  assert.match((storageFromEnv({ STORAGE_PROVIDER: "local" }) as { label: string }).label, /local folder storage/);
  assert.match((storageFromEnv({}) as { problem: string }).problem, /No storage is set up/);
  assert.match((storageFromEnv({ STORAGE_PROVIDER: "r2" }) as { problem: string }).problem, /needs R2/);
  assert.match((storageFromEnv({ STORAGE_PROVIDER: "s3" }) as { problem: string }).problem, /must be r2, local or both/);
});

test("the whole pipeline runs on local storage, and a re-run is skipped", async () => {
  const s = new LocalStorage(await tmp());
  const pdf = await textPdf();
  const fetchOne: FetchOne = async () => ({ ok: true, bytes: pdf, lastModified: null });
  const url = "https://example.test/a.pdf";
  assert.equal((await uploadBatch(s, [{ url }], fetchOne))[0].outcome, "queued");
  assert.equal(await processQueue(s), 1);
  assert.equal((await readRecord(s, documentId(url)))?.status, "analyzed");
  assert.equal((await uploadBatch(s, [{ url }], fetchOne))[0].outcome, "unchanged");
  assert.equal((await s.list("queue/")).length, 0);
});

test("a stored file is served from local storage, and only valid keys are served", async () => {
  const storage = new LocalStorage(await tmp());
  const pdf = await textPdf();
  const url = "https://example.test/a.pdf";
  await uploadBatch(storage, [{ url }], async () => ({ ok: true, bytes: pdf, lastModified: null }));
  const record = (await readRecord(storage, documentId(url)))!;

  const server = createApp({ writeCode: "secret", storage });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/api/stored/pdfs/${record.sha256}.pdf`)).status, 401);
    const cookie = (await fetch(`${base}/api/auth`, { method: "POST", body: JSON.stringify({ code: "secret" }) })).headers.get("set-cookie")!.split(";")[0];
    const h = { Cookie: cookie };

    const file = await fetch(`${base}/api/stored/pdfs/${record.sha256}.pdf`, { headers: h });
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), "application/pdf");
    assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");

    const detail = (await (await fetch(`${base}/api/documents/${record.id}`, { headers: h })).json()) as { data: { fileUrl: string } };
    assert.equal(detail.data.fileUrl, `/api/stored/pdfs/${record.sha256}.pdf`);

    assert.equal((await fetch(`${base}/api/stored/pdfs/${"0".repeat(64)}.pdf`, { headers: h })).status, 404);
    assert.equal((await fetch(`${base}/api/stored/docs/${record.id}.json`, { headers: h })).status, 404); // records are not served
    assert.equal((await fetch(`${base}/api/stored/pdfs/..%2F..%2Fsecret.pdf`, { headers: h })).status, 404);
  } finally {
    server.close();
  }
});
