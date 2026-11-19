import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { crawl } from "../src/crawl.ts";
import { parseRobots, USER_AGENT } from "../src/robots.ts";
import { textPdf } from "./pdf-fixtures.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "site");

test("the longest matching rule wins, and Allow wins a tie", () => {
  const r = parseRobots("User-agent: *\nDisallow: /private/\nAllow: /private/public.html\nDisallow: /tie\nAllow: /tie\n");
  assert.equal(r.allows("https://x.test/private/secret.html"), false);
  assert.equal(r.allows("https://x.test/private/public.html"), true);
  assert.equal(r.allows("https://x.test/tie"), true);
  assert.equal(r.allows("https://x.test/other"), true);
});

test("wildcards, end anchors and query strings work in paths", () => {
  const r = parseRobots("User-agent: *\nDisallow: /*.pdf$\nDisallow: /search?\n");
  assert.equal(r.allows("https://x.test/a/b.pdf"), false);
  assert.equal(r.allows("https://x.test/a/b.pdf?x=1"), true);
  assert.equal(r.allows("https://x.test/search?q=1"), false);
  assert.equal(r.allows("https://x.test/about"), true);
});

test("a group naming this scanner beats the * group", () => {
  const text = "User-agent: *\nDisallow: /\n\nUser-agent: MyceliaCheckScanner\nDisallow: /admin\n";
  const r = parseRobots(text);
  assert.equal(r.allows("https://x.test/about"), true);
  assert.equal(r.allows("https://x.test/admin/users"), false);
});

test("stacked user-agent lines share rules, comments are ignored, an empty Disallow allows everything", () => {
  const r = parseRobots("User-agent: googlebot\nUser-agent: *\n# no crawling here\nDisallow: /nope # really\n");
  assert.equal(r.allows("https://x.test/nope"), false);
  assert.equal(parseRobots("User-agent: *\nDisallow:\n").allows("https://x.test/anything"), true);
});

test("crawl-delay is read in milliseconds and capped", () => {
  assert.equal(parseRobots("User-agent: *\nCrawl-delay: 5\n").crawlDelayMs, 5000);
  assert.equal(parseRobots("User-agent: *\nCrawl-delay: 99999\n").crawlDelayMs, 30_000);
  assert.equal(parseRobots("User-agent: *\n").crawlDelayMs, 0);
});

test("robots.txt itself is always readable", () => {
  assert.equal(parseRobots("User-agent: *\nDisallow: /\n").allows("https://x.test/robots.txt"), true);
});

let server: Server;
let baseUrl: string;
let robotsStatus = 200;
const seenAgents = new Set<string>();
const requested: string[] = [];

before(async () => {
  const blockedPdf = await textPdf();
  const okPdf = await textPdf({ tagged: true, title: "Budget", lang: "en" });
  server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    seenAgents.add(String(req.headers["user-agent"]));
    requested.push(`${req.method} ${path}`);
    if (path === "/robots.txt") {
      if (robotsStatus === 200) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\nDisallow: /contact.html\nDisallow: /docs/\n");
      } else {
        res.writeHead(robotsStatus);
        res.end();
      }
      return;
    }
    if (path === "/docs/agenda.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(blockedPdf);
      return;
    }
    if (path === "/DocumentCenter/View/12/Budget-2025") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(okPdf);
      return;
    }
    if (path === "/media/banner") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from("x"));
      return;
    }
    try {
      const body = await readFile(join(root, path === "/" ? "index.html" : path));
      res.writeHead(200, { "content-type": "text/html" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server?.close();
});

test("pages and PDFs that robots.txt disallows are never requested, and everything is sent with our user agent", async () => {
  robotsStatus = 200;
  seenAgents.clear();
  requested.length = 0;
  const summary = await crawl({ startUrl: `${baseUrl}/`, maxPages: 10, delayMs: 0, maxPdfs: 10 });

  assert.deepEqual(summary.pages.map((p) => new URL(p.url).pathname).sort(), ["/", "/about.html"]);
  const contact = summary.skipped.find((s) => s.url.endsWith("/contact.html"));
  assert.equal(contact?.reason, "blocked by robots.txt");
  assert.equal(requested.includes("GET /contact.html"), false);

  assert.equal(summary.pdfLinks.length, 2); // still listed, so the report is honest about what exists
  const blocked = summary.pdfs.find((p) => p.url.endsWith("/docs/agenda.pdf"));
  assert.equal(blocked?.failure?.code, "ROBOTS_BLOCKED");
  assert.equal(requested.includes("GET /docs/agenda.pdf"), false);
  assert.equal(summary.pdfs.find((p) => p.url.includes("Budget-2025"))?.failure, undefined);

  assert.deepEqual([...seenAgents], [USER_AGENT]);
});

test("--ignore-robots lets the crawl reach disallowed pages", async () => {
  robotsStatus = 200;
  const summary = await crawl({ startUrl: `${baseUrl}/`, maxPages: 10, delayMs: 0, ignoreRobots: true });
  assert.ok(summary.pages.some((p) => p.url.endsWith("/contact.html")));
});

test("a missing robots.txt allows everything", async () => {
  robotsStatus = 404;
  const summary = await crawl({ startUrl: `${baseUrl}/`, maxPages: 10, delayMs: 0 });
  assert.ok(summary.pages.some((p) => p.url.endsWith("/contact.html")));
});

test("a robots.txt that errors leaves the site alone", async () => {
  robotsStatus = 503;
  requested.length = 0;
  const summary = await crawl({ startUrl: `${baseUrl}/`, maxPages: 10, delayMs: 0 });
  assert.equal(summary.pages.length, 0);
  assert.match(summary.skipped[0].reason, /robots\.txt could not be read/);
  assert.deepEqual(requested.filter((r) => r !== "GET /robots.txt"), []);
});
