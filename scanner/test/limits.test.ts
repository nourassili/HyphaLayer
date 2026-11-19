import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { crawl } from "../src/crawl.ts";
import type { CrawlOptions } from "../src/crawl.ts";
import { createApp, parseLimit } from "../src/server.ts";
import type { ScanSummary } from "../src/types.ts";
import { textPdf } from "./pdf-fixtures.ts";

test("parseLimit: missing is the default, null is no limit, bad values fall back", () => {
  assert.equal(parseLimit(undefined, 10, 1), 10);
  assert.equal(parseLimit(null, 10, 1), Infinity);
  assert.equal(parseLimit(25, 10, 1), 25);
  assert.equal(parseLimit("25", 10, 1), 25);
  assert.equal(parseLimit(0, 10, 1), 10); // pages need at least one
  assert.equal(parseLimit(0, 10, 0), 0); // zero PDFs means read none
  assert.equal(parseLimit(-3, 10, 0), 10);
  assert.equal(parseLimit(2.5, 10, 1), 10);
});

async function withSite(fn: (base: string) => Promise<void>) {
  const pdf = await textPdf();
  const site = createServer((req, res) => {
    const path = req.url ?? "/";
    if (path.endsWith(".pdf")) {
      res.writeHead(200, { "content-type": "application/pdf" });
      return void res.end(pdf);
    }
    const links = ["/a", "/b", "/c"].map((p) => `<a href="${p}">${p}</a>`).join("");
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Page</h1>${links}<a href="/f.pdf">file</a></main></body></html>`);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${(site.address() as AddressInfo).port}`);
  } finally {
    site.close();
  }
}

test("a crawl with no page or PDF limit covers the whole site", async () => {
  await withSite(async (base) => {
    const s = await crawl({ startUrl: `${base}/`, maxPages: Infinity, maxPdfs: Infinity, delayMs: 0 });
    assert.equal(s.pages.length, 4);
    assert.equal(s.pdfs.length, 1);
    assert.equal(s.stoppedBy, undefined);
  });
});

test("a crawl that runs out of time returns what it has and says why", async () => {
  await withSite(async (base) => {
    const s = await crawl({ startUrl: `${base}/`, maxPages: Infinity, delayMs: 0, timeLimitMs: 1 });
    assert.equal(s.stoppedBy, "time");
    assert.ok(s.pages.length < 4);
  });
});

test("stopping a crawl keeps the pages already checked", async () => {
  await withSite(async (base) => {
    const controller = new AbortController();
    const s = await crawl({
      startUrl: `${base}/`,
      maxPages: Infinity,
      delayMs: 0,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    });
    assert.equal(s.stoppedBy, "user");
    assert.equal(s.pages.length, 1);
  });
});

const empty = (startUrl: string): ScanSummary => ({
  startUrl, scannedAt: "2026-11-18T00:00:00.000Z", pages: [], skipped: [], platform: null,
  pdfLinks: [], pdfsInspected: true, pdfs: [], pdfsNotInspected: 0, findings: [],
});

test("the server passes no-limit and the time limit to the crawl, and can stop it", async () => {
  let seen: CrawlOptions | undefined;
  const server = createApp({
    writeCode: "secret",
    runScan: (o) => {
      seen = o;
      return new Promise((resolve) => o.signal?.addEventListener("abort", () => resolve({ ...empty(o.startUrl), stoppedBy: "user" })));
    },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const cookie = (await fetch(`${base}/api/auth`, { method: "POST", body: JSON.stringify({ code: "secret" }) })).headers.get("set-cookie")!.split(";")[0];
    const h = { Cookie: cookie };
    const call = (path: string, body?: unknown) => fetch(base + path, { method: body ? "POST" : "GET", headers: h, body: body ? JSON.stringify(body) : undefined });

    assert.equal(((await (await call("/api/scans/latest")).json()) as { data: unknown }).data, null);

    const started = (await (await call("/api/scans", { url: "https://example.test", maxPages: null, maxPdfs: null, timeLimitMinutes: 999 })).json()) as { data: { id: string } };
    assert.equal(seen!.maxPages, Infinity);
    assert.equal(seen!.maxPdfs, Infinity);
    assert.equal(seen!.timeLimitMs, 240 * 60_000); // capped at four hours

    const latest = (await (await call("/api/scans/latest")).json()) as { data: { id: string; status: string; progress: unknown } };
    assert.deepEqual([latest.data.id, latest.data.status], [started.data.id, "running"]);
    assert.equal((await call("/api/scans", { url: "https://example.test" })).status, 409);

    assert.equal((await call(`/api/scans/${started.data.id}/stop`, {})).status, 202);
    await new Promise((r) => setTimeout(r, 20));
    const done = (await (await call(`/api/scans/${started.data.id}`)).json()) as { data: { status: string; result: { stoppedBy: string } } };
    assert.deepEqual([done.data.status, done.data.result.stoppedBy], ["done", "user"]);
    assert.equal((await call(`/api/scans/${started.data.id}/stop`, {})).status, 409);
  } finally {
    server.close();
  }
});
