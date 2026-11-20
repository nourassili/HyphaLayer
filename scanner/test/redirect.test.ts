import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { crawl } from "../src/crawl.ts";
import { textPdf } from "./pdf-fixtures.ts";

/**
 * santafenm.gov sends www.santafenm.gov to santafenm.gov. Every link on the page then points at the bare
 * domain, so a crawl that keeps the typed host as "the site" found one page and no PDFs.
 */
test("a start address that redirects to the bare domain still crawls the whole site", async () => {
  const pdf = await textPdf();
  let port = 0;
  const server = createServer((req, res) => {
    const host = String(req.headers.host ?? "");
    const path = (req.url ?? "/").split("?")[0];
    if (host.startsWith("www.")) {
      res.writeHead(301, { location: `http://site.localhost:${port}${path}` });
      res.end();
      return;
    }
    if (path === "/files/budget.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(pdf);
      return;
    }
    const page = (title: string, links: string) =>
      `<!doctype html><html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1>${links}</main></body></html>`;
    res.writeHead(200, { "content-type": "text/html" });
    if (path === "/") res.end(page("Home", `<a href="http://site.localhost:${port}/about">About</a> <a href="/files/budget.pdf">Budget</a>`));
    else if (path === "/about") res.end(page("About", `<a href="/files/budget.pdf">Budget</a>`));
    else res.end(page("Other", ""));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  try {
    const summary = await crawl({ startUrl: `http://www.site.localhost:${port}/`, maxPages: 5, delayMs: 0, ignoreRobots: true, maxPdfs: 5 });
    assert.deepEqual(summary.pages.map((p) => new URL(p.url).pathname).sort(), ["/", "/about"]);
    assert.equal(summary.pdfLinks.length, 1);
    assert.equal(summary.skipped.length, 0);
  } finally {
    server.close();
  }
});
