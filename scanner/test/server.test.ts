import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createApp } from "../src/server.ts";
import type { ScanSummary } from "../src/types.ts";

const summary = (startUrl: string): ScanSummary => ({
  startUrl,
  scannedAt: "2026-11-18T00:00:00.000Z",
  pages: [],
  skipped: [],
  platform: null,
  pdfLinks: [],
  pdfsInspected: true,
  pdfs: [],
  pdfsNotInspected: 0,
  findings: [],
});

async function withServer(writeCode: string, fn: (base: string) => Promise<void>) {
  const server = createApp({ writeCode, runScan: async (o) => summary(o.startUrl) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

const post = (url: string, body: unknown, cookie?: string) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });

test("every API route is locked until the right code is entered", async () => {
  await withServer("secret", async (base) => {
    assert.equal((await fetch(`${base}/api/session`)).status, 401);
    assert.equal((await post(`${base}/api/scans`, { url: "https://example.test" })).status, 401);
    assert.equal((await post(`${base}/api/auth`, { code: "wrong" })).status, 401);

    const login = await post(`${base}/api/auth`, { code: "secret" });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    assert.equal((await fetch(`${base}/api/session`, { headers: { Cookie: cookie } })).status, 200);
  });
});

test("a server with no code set refuses everyone, even an empty code", async () => {
  await withServer("", async (base) => {
    assert.equal((await post(`${base}/api/auth`, { code: "" })).status, 503);
    assert.equal((await fetch(`${base}/api/session`, { headers: { Cookie: "hl_session=" } })).status, 401);
  });
});

test("a signed-in user can start a scan and read the result", async () => {
  await withServer("secret", async (base) => {
    const cookie = (await post(`${base}/api/auth`, { code: "secret" })).headers.get("set-cookie")!.split(";")[0];

    const bad = await post(`${base}/api/scans`, { url: "ftp://nope" }, cookie);
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: { code: string } }).error.code, "INVALID_URL");

    const started = (await (await post(`${base}/api/scans`, { url: "https://example.test" }, cookie)).json()) as { ok: true; data: { id: string } };
    await new Promise((r) => setTimeout(r, 20));
    const got = (await (await fetch(`${base}/api/scans/${started.data.id}`, { headers: { Cookie: cookie } })).json()) as {
      data: { status: string; result: { startUrl: string; pagesScanned: number } };
    };
    assert.equal(got.data.status, "done");
    assert.equal(got.data.result.pagesScanned, 0);
  });
});
