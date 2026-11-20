import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { crawl } from "../src/crawl.ts";
import { renderReport } from "../src/report.ts";
import type { ScanSummary } from "../src/types.ts";
import { textPdf } from "./pdf-fixtures.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "site");

let server: Server;
let baseUrl: string;
let summary: ScanSummary;

before(async () => {
  const untaggedPdf = await textPdf();
  const taggedPdf = await textPdf({ tagged: true, title: "Budget", lang: "en" });
  server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    try {
      // Generated on the fly: a normal .pdf, a document-center link with no extension, and a non-PDF media file.
      if (path === "/docs/agenda.pdf") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(untaggedPdf);
        return;
      }
      if (path === "/DocumentCenter/View/12/Budget-2025") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(taggedPdf);
        return;
      }
      if (path === "/sitemap.xml") {
        const host = `http://${req.headers.host}`;
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(
          `<?xml version="1.0"?><urlset><url><loc>${host}/zzz.html</loc></url>` +
            `<url><loc>${host}/meetings.html</loc></url><url><loc>${host}/about.html?a=1&amp;b=2</loc></url></urlset>`,
        );
        return;
      }
      // A page with a frame from another origin (localhost vs 127.0.0.1) and two videos, one with captions.
      if (path === "/watch.html") {
        const port = (req.headers.host ?? "").split(":")[1];
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<!doctype html><html lang="en"><head><title>Watch the council meeting</title></head><body><main>` +
            `<h1>Watch</h1><img id="still" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="40" height="30">` +
            `<iframe title="Widget" src="http://localhost:${port}/frame.html" width="300" height="100"></iframe>` +
            `<video id="v1" src="/clip.mp4" width="160" height="90"></video>` +
            `<video id="v2" width="160" height="90"><source src="/clip2.mp4"><track kind="captions" src="/clip2.vtt"></video>` +
            `</main></body></html>`,
        );
        return;
      }
      if (path === "/frame.html") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><html lang="en"><head><title>Widget</title></head><body><button class="play"></button></body></html>`);
        return;
      }
      if (path === "/media/banner") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(Buffer.from("not really a png"));
        return;
      }
      if (path.includes("..")) throw new Error("bad path");
      const body = await readFile(join(root, path === "/" ? "index.html" : path));
      res.writeHead(200, { "content-type": "text/html" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
  summary = await crawl({ startUrl: `${baseUrl}/`, maxPages: 10, delayMs: 0, maxPdfs: 10 });
});

after(() => {
  server?.close();
});

test("crawls the three fixture pages and finds both PDFs, with and without the .pdf extension", () => {
  assert.equal(summary.pages.length, 3);
  assert.equal(summary.skipped.length, 0); // the media link is checked, not crawled as a page
  assert.deepEqual(summary.pdfLinks.map((p) => new URL(p).pathname), [
    "/DocumentCenter/View/12/Budget-2025",
    "/docs/agenda.pdf",
  ]);
  assert.equal(summary.platform, "CivicPlus"); // the fixture links to a /DocumentCenter/ file
});

test("the shared nav button collapses into one sitewide finding", () => {
  const nav = summary.findings.filter((f) => f.ruleId === "button-name");
  assert.equal(nav.length, 1);
  assert.equal(nav[0].scope, "sitewide");
  assert.equal(nav[0].pages.length, 3);
});

test("repeated footer icon links collapse into one sitewide template finding", () => {
  const links = summary.findings.filter((f) => f.ruleId === "link-name");
  assert.equal(links.length, 1);
  assert.equal(links[0].scope, "sitewide");
  assert.equal(links[0].landmark, "footer");
  assert.equal(links[0].pages.length, 3);
  assert.equal(links[0].instances, 6);
});

test("the image without alt stays on one page", () => {
  const img = summary.findings.filter((f) => f.ruleId === "image-alt");
  assert.equal(img.length, 1);
  assert.equal(img[0].scope, "page");
  assert.equal(img[0].pages.length, 1);
  assert.ok(img[0].pages[0].endsWith("/index.html") || img[0].pages[0].endsWith("/"));
});

test("PDFs are downloaded and triaged", () => {
  assert.equal(summary.pdfsInspected, true);
  const byPath = Object.fromEntries(summary.pdfs.map((p) => [new URL(p.url).pathname, p]));
  assert.equal(byPath["/docs/agenda.pdf"].hint, "untagged");
  assert.equal(byPath["/DocumentCenter/View/12/Budget-2025"].hint, "verify");
  assert.equal(byPath["/docs/agenda.pdf"].pages, 1);
  assert.match(byPath["/docs/agenda.pdf"].textSample ?? "", /city council/);
});

test("each page keeps an accessibility tree, image text, and link names", () => {
  const home = summary.pages[0];
  assert.match(home.tree ?? "", /Fixture home/);
  assert.ok(home.images?.some((img) => img.alt === null));
  assert.ok(home.links?.some((link) => link.name.includes("Council agenda")));
  assert.ok(home.buttons?.some((button) => button.name === ""));
});

test("a screenshot is written when an evidence directory is set", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scan-evidence-"));
  const s = await crawl({ startUrl: `${baseUrl}/`, maxPages: 1, delayMs: 0, evidenceDir: dir });
  const file = s.pages[0].screenshot;
  assert.ok(file);
  const info = await stat(join(dir, file!));
  assert.ok(info.size > 100);
  assert.equal(s.evidenceDir, dir);
});

test("report renders the draft banner, findings, and PDFs", () => {
  const html = renderReport(summary);
  assert.ok(html.includes("Draft."));
  assert.ok(html.includes("button-name"));
  assert.ok(html.includes("agenda.pdf"));
});

const paths = (s: ScanSummary) => s.pages.map((p) => new URL(p.url).pathname);

test("seed pages are scanned right after the start page, even when nothing links to them", async () => {
  const s = await crawl({ startUrl: `${baseUrl}/`, maxPages: 2, delayMs: 0, seeds: ["/permits.html"] });
  assert.deepEqual(paths(s), ["/", "/permits.html"]);
});

test("a seed outside the site is reported, not crawled", async () => {
  const s = await crawl({ startUrl: `${baseUrl}/`, maxPages: 1, delayMs: 0, seeds: ["https://elsewhere.example/x"] });
  assert.deepEqual(paths(s), ["/"]);
  assert.ok(s.skipped.some((k) => k.reason.includes("seed ignored")));
});

test("links from loaded pages are scanned before sitemap URLs, key sitemap pages before the rest", async () => {
  // The home page links to about and contact. "contact" is a key page, so it is scanned before about.
  // meetings.html is only in the sitemap. A budget of 3 is spent on pages that loaded, not on the sitemap.
  const s = await crawl({ startUrl: `${baseUrl}/`, maxPages: 3, delayMs: 0, sitemap: true });
  assert.deepEqual(paths(s), ["/", "/contact.html", "/about.html"]);
  assert.ok((s.unscanned ?? 0) > 0);

  // Spare budget takes the key sitemap page next, and leaves the ordinary sitemap page waiting.
  const more = await crawl({ startUrl: `${baseUrl}/`, maxPages: 4, delayMs: 0, sitemap: true });
  const morePaths = paths(more);
  assert.equal(morePaths[3], "/meetings.html");
  assert.ok(!morePaths.includes("/zzz.html"));

  // With room to spare the leftover sitemap page is scanned too, after the key one.
  const all = await crawl({ startUrl: `${baseUrl}/`, maxPages: 10, delayMs: 0, sitemap: true });
  const allPaths = paths(all);
  assert.ok(allPaths.includes("/zzz.html"));
  assert.ok(allPaths.indexOf("/meetings.html") < allPaths.indexOf("/zzz.html"));
});

test("element boxes, a cross-site frame, media and a stored JPEG screenshot are recorded", async () => {
  const stored = new Map<string, Uint8Array>();
  const s = await crawl({
    startUrl: `${baseUrl}/watch.html`,
    maxPages: 1,
    delayMs: 0,
    onScreenshot: (name, bytes) => {
      stored.set(name, bytes);
      return `site1/${name}`;
    },
  });
  const p = s.pages[0];
  assert.ok(p.pageSize && p.pageSize.width > 0 && p.pageSize.height > 0);

  const img = p.violations.find((v) => v.ruleId === "image-alt");
  assert.ok(img?.box, "the image's position is measured");
  assert.equal(img!.box!.width, 40);
  assert.equal(img!.box!.height, 30);
  assert.equal(img!.frameOrigin, undefined);

  const framed = p.violations.find((v) => v.ruleId === "button-name");
  assert.ok(framed, "axe looks inside the frame");
  assert.equal(framed!.frameOrigin, `http://localhost:${new URL(baseUrl).port}`);
  assert.equal(framed!.box, undefined, "elements inside frames are not boxed");
  assert.equal(s.findings.find((f) => f.ruleId === "button-name")!.frameOrigin, framed!.frameOrigin);

  assert.deepEqual(
    p.media!.map((m) => [m.kind, m.captions, new URL(m.src).pathname]),
    [
      ["video", "none", "/clip.mp4"],
      ["video", "present", "/clip2.mp4"],
    ],
  );

  assert.equal(stored.size, 1);
  assert.equal(p.screenshotKey, `site1/${p.screenshot}`);
  assert.match(p.screenshot!, /\.jpg$/);
  const bytes = stored.get(p.screenshot!)!;
  assert.deepEqual([bytes[0], bytes[1]], [0xff, 0xd8], "a JPEG");
});
