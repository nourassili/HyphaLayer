import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { request as playwrightRequest, type APIRequestContext } from "playwright";
import { classifyLink, isPossibleDocument, probeKind, registrableDomain } from "../src/crawl.ts";
import { AnalysisTimeout, analyzeFetched, analyzePdf, inspectPdf, isOld, looksLikeText, triage, withTimeout } from "../src/pdf.ts";
import { encryptedPdf, makePdf, textPdf } from "./pdf-fixtures.ts";

let server: Server;
let base: string;
let api: APIRequestContext;

before(async () => {
  const big = Buffer.alloc(2048, 0x20);
  const routes = new Map<string, () => Promise<{ type: string; body: Buffer | Uint8Array }>>([
    ["/ok.pdf", async () => ({ type: "application/pdf", body: await textPdf({ tagged: true, title: "Agenda", lang: "en-US" }) })],
    ["/untagged.pdf", async () => ({ type: "application/pdf", body: await textPdf() })],
    ["/blank.pdf", async () => ({ type: "application/pdf", body: await makePdf() })],
    ["/html.pdf", async () => ({ type: "text/html", body: Buffer.from("<html>login</html>") })],
    ["/corrupt.pdf", async () => ({ type: "application/pdf", body: Buffer.from("%PDF-1.7\nthis is not a real pdf") })],
    [
      "/slow.pdf",
      async () => {
        await new Promise((r) => setTimeout(r, 1500));
        return { type: "application/pdf", body: Buffer.from("%PDF-1.7\n") };
      },
    ],
    ["/big.pdf", async () => ({ type: "application/pdf", body: Buffer.concat([Buffer.from("%PDF-1.7\n"), big]) })],
  ]);
  server = createServer(async (req, res) => {
    const route = routes.get((req.url ?? "/").split("?")[0]);
    if (!route) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const { type, body } = await route();
    res.writeHead(200, {
      "content-type": type,
      "content-length": body.length,
      "last-modified": "Wed, 01 Jan 2020 00:00:00 GMT",
    });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api = await playwrightRequest.newContext();
});

after(async () => {
  await api?.dispose();
  server?.close();
});

test("analyzePdf reads tagging, title, language, page count and text", async () => {
  const a = await analyzePdf(await textPdf({ tagged: true, title: "Agenda", lang: "en-US", pages: 3 }));
  assert.equal(a.pages, 3);
  assert.equal(a.tagged, true);
  assert.equal(a.title, "Agenda");
  assert.equal(a.lang, "en-US");
  assert.equal(a.hasText, true);
  assert.match(a.textSample, /city council/);
  assert.equal(triage(a), "verify");

  const plain = await analyzePdf(await textPdf());
  assert.equal(plain.tagged, false);
  assert.equal(plain.lang, null);
  assert.equal(triage(plain), "untagged");
});

test("readStructure counts headings, tables, header cells, and figure alt text", async () => {
  const a = await analyzePdf(await textPdf({ withStructure: true, title: "Agenda", lang: "en" }));
  assert.deepEqual(a.structure.headings, ["H1: Agenda"]);
  assert.equal(a.structure.tables, 1);
  assert.equal(a.structure.headerCells, 1);
  assert.equal(a.structure.figures, 2);
  assert.equal(a.structure.figuresWithAlt, 1);

  const plain = await analyzePdf(await textPdf());
  assert.deepEqual(plain.structure, { headings: [], tables: 0, headerCells: 0, figures: 0, figuresWithAlt: 0 });
});

test("triage: a page with no text is a scan, missing language is incomplete", async () => {
  const blank = await analyzePdf(await makePdf());
  assert.equal(blank.hasText, false);
  assert.equal(blank.textSample, "");
  assert.equal(triage(blank), "scanned");

  const noLang = await analyzePdf(await textPdf({ tagged: true, title: "Agenda" }));
  assert.equal(noLang.tagged, true);
  assert.equal(triage(noLang), "incomplete");

  assert.equal(triage({ ...noLang, encrypted: true }), "encrypted");
});

test("a malformed modification date does not stop the rest of the analysis", async () => {
  const a = await analyzePdf(await textPdf({ tagged: true, title: "Agenda", lang: "en", rawModDate: "not a date \u0013\u00ff" }));
  assert.equal(a.modified, null);
  assert.equal(a.tagged, true);
  assert.equal(a.title, "Agenda");
  assert.equal(triage(a), "verify");
});

test("analyzePdf rejects on a corrupt file", async () => {
  await assert.rejects(analyzePdf(new TextEncoder().encode("%PDF-1.7\nnot really")));
});

test("isOld compares against a cutoff of three years", () => {
  const now = new Date("2026-11-16T00:00:00Z");
  assert.equal(isOld("2023-01-01T00:00:00Z", now), true);
  assert.equal(isOld("2024-06-01T00:00:00Z", now), false);
  assert.equal(isOld(null, now), false);
  assert.equal(isOld("garbage", now), false);
});

test("inspectPdf downloads and analyzes a good file", async () => {
  const r = await inspectPdf(`${base}/ok.pdf`, api, { now: new Date("2026-11-16T00:00:00Z") });
  assert.equal(r.hint, "verify");
  assert.equal(r.pages, 1);
  assert.equal(r.tagged, true);
  assert.ok(r.bytes! > 0);
  assert.ok(r.modified);
});

test("inspectPdf flags untagged and scanned files", async () => {
  assert.equal((await inspectPdf(`${base}/untagged.pdf`, api)).hint, "untagged");
  assert.equal((await inspectPdf(`${base}/blank.pdf`, api)).hint, "scanned");
});

test("inspectPdf reports files it cannot read instead of throwing", async () => {
  const missing = await inspectPdf(`${base}/missing.pdf`, api);
  assert.equal(missing.hint, "unreadable");
  assert.match(missing.note!, /404/);
  assert.deepEqual(missing.failure, { stage: "fetch", code: "HTTP_ERROR", message: "HTTP 404", httpStatus: 404 });

  const html = await inspectPdf(`${base}/html.pdf`, api);
  assert.equal(html.hint, "unreadable");
  assert.match(html.note!, /not a PDF/);
  assert.equal(html.failure?.code, "NOT_PDF");

  const corrupt = await inspectPdf(`${base}/corrupt.pdf`, api);
  assert.equal(corrupt.hint, "unreadable");
  assert.ok(corrupt.note);
  assert.equal(corrupt.failure?.stage, "analyze");

  const big = await inspectPdf(`${base}/big.pdf`, api, { maxBytes: 1024 });
  assert.equal(big.hint, "unreadable");
  assert.match(big.note!, /limit/);
  assert.equal(big.failure?.code, "TOO_LARGE");
});

test("registrableDomain keeps the site, drops subdomains", () => {
  assert.equal(registrableDomain("www.santafenm.gov"), "santafenm.gov");
  assert.equal(registrableDomain("files.santafenm.gov"), "santafenm.gov");
  assert.equal(registrableDomain("docs.cityofdeming.nm.us"), "cityofdeming.nm.us");
  assert.equal(registrableDomain("townofx.nm.us"), "townofx.nm.us");
  assert.equal(registrableDomain("127.0.0.1"), "127.0.0.1");
  assert.equal(registrableDomain("localhost"), "localhost");
});

test("classifyLink separates pages, PDFs, document candidates and strangers", () => {
  const base = "https://www.city.gov/news/";
  const origin = "https://www.city.gov";
  assert.deepEqual(classifyLink("/about", base, origin), { kind: "page", url: "https://www.city.gov/about" });
  assert.deepEqual(classifyLink("/files/a.pdf#page=2", base, origin), { kind: "pdf", url: "https://www.city.gov/files/a.pdf" });
  assert.deepEqual(classifyLink("https://files.city.gov/a.pdf", base, origin), { kind: "pdf", url: "https://files.city.gov/a.pdf" });
  assert.deepEqual(classifyLink("/DocumentCenter/View/123/Budget-2025", base, origin), {
    kind: "candidate",
    url: "https://www.city.gov/DocumentCenter/View/123/Budget-2025",
    sameOrigin: true,
  });
  assert.equal(classifyLink("https://cdn.city.gov/media/x", base, origin).kind, "candidate");
  assert.equal(classifyLink("https://other.example/a.pdf", base, origin).kind, "ignore");
  assert.equal(classifyLink("https://other.example/about", base, origin).kind, "ignore");
  assert.equal(classifyLink("https://files.city.gov/about", base, origin).kind, "ignore"); // other host: documents only
  assert.equal(classifyLink("mailto:a@b.c", base, origin).kind, "ignore");
});

test("isPossibleDocument matches document-system paths but not images or plain pages", () => {
  assert.equal(isPossibleDocument("https://c.gov/DocumentCenter/View/9/Minutes"), true);
  assert.equal(isPossibleDocument("https://c.gov/wp-content/uploads/2024/05/agenda"), true);
  assert.equal(isPossibleDocument("https://c.gov/wp-content/uploads/2024/05/photo.jpg"), false);
  assert.equal(isPossibleDocument("https://c.gov/about"), false);
  assert.equal(isPossibleDocument("https://c.gov/a.pdf"), false);
});

test("probeKind reads content type and download filename", () => {
  assert.equal(probeKind({ "content-type": "application/pdf" }), "pdf");
  assert.equal(probeKind({ "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="Budget.pdf"' }), "pdf");
  assert.equal(probeKind({ "content-type": "text/html; charset=utf-8" }), "html");
  assert.equal(probeKind({ "content-type": "image/png" }), "other");
  assert.equal(probeKind({}), "error");
});

test("a slow download is a TIMEOUT, a refused connection is not", async () => {
  const slow = await inspectPdf(`${base}/slow.pdf`, api, { timeoutMs: 200 });
  assert.equal(slow.failure?.stage, "fetch");
  assert.equal(slow.failure?.code, "TIMEOUT");

  const refused = await inspectPdf("http://127.0.0.1:1/x.pdf", api, { timeoutMs: 2000 });
  assert.equal(refused.failure?.code, "NETWORK_ERROR");
});

test("withTimeout rejects with AnalysisTimeout, and only analysis timeouts become TIMEOUT", async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 10), AnalysisTimeout);
  assert.equal(await withTimeout(Promise.resolve("done"), 1000), "done");

  const bad = await analyzeFetched("https://example.test/b.pdf", new TextEncoder().encode("%PDF-1.7\nnope"), null);
  assert.equal(bad.failure?.stage, "analyze");
  assert.equal(bad.failure?.code, "PARSE_ERROR");
});

test("an encrypted PDF reports no title or language instead of encrypted bytes", async () => {
  const a = await analyzePdf(await encryptedPdf());
  assert.equal(a.encrypted, true);
  assert.equal(a.title, null);
  assert.equal(a.lang, null);
  assert.equal(triage(a), "encrypted");
});

test("a title that is clearly not text is dropped, real titles in any script are kept", async () => {
  assert.equal(looksLikeText("n3\u00b8\u00ecm\u00de"), false);
  assert.equal(looksLikeText("abc\u0001"), false);
  assert.equal(looksLikeText("Procès-verbal de la réunion"), true);
  assert.equal(looksLikeText("市議会の議事録"), true);
  assert.equal(looksLikeText("Agenda"), true);
  const a = await analyzePdf(await textPdf({ tagged: true, title: "n3\u00b8\u00ecm\u00de", lang: "en" }));
  assert.equal(a.title, null);
  assert.equal(a.lang, "en");
});
