import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createApp } from "../src/server.ts";
import { MemoryStorage } from "../src/storage.ts";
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

test("a finished scan is saved, the report link works without a login, and a restart still has the site", async () => {
  const storage = new MemoryStorage();
  const scanned: ScanSummary = {
    startUrl: "https://example.test/",
    scannedAt: "2026-11-19T15:00:00.000Z",
    pages: [{ url: "https://example.test/", title: "Home", lang: "en", platform: null, pdfLinks: ["https://example.test/a.pdf"], violations: [], tree: "secret tree" }],
    skipped: [],
    platform: "CivicPlus",
    pdfLinks: ["https://example.test/a.pdf"],
    pdfsInspected: true,
    pdfs: [{ url: "https://example.test/a.pdf", hint: "untagged", textSample: "secret agenda" }],
    pdfsNotInspected: 0,
    complianceDate: "2027-04-26",
    findings: [],
  };
  const listen = async () => {
    const server = createApp({
      writeCode: "secret",
      storage,
      runScan: async (o) => ({ ...scanned, complianceDate: o.complianceDate ?? scanned.complianceDate }),
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const first = await listen();
  try {
    const cookie = (await post(`${first.base}/api/auth`, { code: "secret" })).headers.get("set-cookie")!.split(";")[0];
    const started = (await (await post(`${first.base}/api/scans`, { url: "https://example.test/", population: 12000 }, cookie)).json()) as { data: { id: string } };
    let got: { data: { status: string; shareToken?: string; result: { complianceDate?: string } } } | undefined;
    for (let i = 0; i < 20 && got?.data.status !== "done" && got?.data.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 15));
      got = (await (await fetch(`${first.base}/api/scans/${started.data.id}`, { headers: { Cookie: cookie } })).json()) as typeof got;
    }
    assert.equal(got?.data.status, "done");
    assert.equal(got?.data.result.complianceDate, "2028-04-26");
    assert.match(got?.data.shareToken ?? "", /^[a-f0-9]{32}$/);
    const report = await fetch(`${first.base}/r/${got?.data.shareToken}`);
    const html = await report.text();
    assert.equal(report.status, 200);
    assert.match(html, /not a conformance claim/);
    assert.match(html, /Undecided/);
    assert.match(html, /example\.test\/a\.pdf/);
    assert.equal(html.includes("secret agenda"), false);
    assert.equal(html.includes("secret tree"), false);
    const savedKey = [...storage.objects.keys()].find((k) => k.startsWith("sites/") && k.endsWith(".json"));
    assert.ok(savedKey);
    const savedText = Buffer.from(storage.objects.get(savedKey!)!).toString("utf8");
    assert.equal(savedText.includes("secret agenda"), false);
    assert.equal(savedText.includes("secret tree"), false);
  } finally {
    first.server.close();
  }

  const second = await listen();
  try {
    const cookie = (await post(`${second.base}/api/auth`, { code: "secret" })).headers.get("set-cookie")!.split(";")[0];
    const latest = (await (await fetch(`${second.base}/api/scans/latest`, { headers: { Cookie: cookie } })).json()) as {
      data: { status: string; shareToken: string; result: { startUrl: string } };
    };
    assert.equal(latest.data.status, "done");
    assert.equal(latest.data.result.startUrl, "https://example.test/");
    assert.match(latest.data.shareToken, /^[a-f0-9]{32}$/);
    assert.equal((await fetch(`${second.base}/r/nope`)).status, 404);
  } finally {
    second.server.close();
  }
});
