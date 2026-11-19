import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { MAX_BATCH, uploadBatch } from "./documents.ts";
import type { FetchOne } from "./documents.ts";
import { fetchPdf } from "./pdf.ts";
import { loadEnvFile } from "./review.ts";
import { R2Storage, R2_ENV_HELP, r2ConfigFromEnv } from "./storage.ts";
import { request } from "playwright";

const USAGE =
  "Usage: npm run upload -- <pdf-url>... [--urls list.txt] [--dir ./pdfs]\n" +
  "  --urls  a text file with one PDF address per line\n" +
  "  --dir   a folder of PDF files on this computer";

try {
  loadEnvFile(await readFile(".env", "utf8"));
} catch {
  // No .env file; the variables may be set in the environment.
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { urls: { type: "string" }, dir: { type: "string" } },
});

const config = r2ConfigFromEnv();
if (!config) {
  console.error(`R2 is not configured. ${R2_ENV_HELP}`);
  process.exit(2);
}

const urls = [...positionals];
if (values.urls) {
  const text = await readFile(values.urls, "utf8");
  urls.push(...text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
}
const local = new Map<string, Uint8Array>();
if (values.dir) {
  for (const name of await readdir(values.dir)) {
    if (!name.toLowerCase().endsWith(".pdf")) continue;
    const href = pathToFileURL(resolve(join(values.dir, name))).href;
    local.set(href, new Uint8Array(await readFile(join(values.dir, name))));
    urls.push(href);
  }
}
if (urls.length === 0) {
  console.error(USAGE);
  process.exit(2);
}

const context = await request.newContext();
const fetchOne: FetchOne = async (url) => {
  const bytes = local.get(url);
  if (bytes) return { ok: true, bytes, lastModified: null };
  return fetchPdf(url, context);
};

const storage = new R2Storage(config);
let queued = 0;
let unchanged = 0;
const failures: string[] = [];
for (let i = 0; i < urls.length; i += MAX_BATCH) {
  for (const r of await uploadBatch(storage, urls.slice(i, i + MAX_BATCH).map((url) => ({ url })), fetchOne)) {
    if (r.outcome === "queued") queued++;
    else if (r.outcome === "unchanged") unchanged++;
    else failures.push(`${r.url}: ${r.message}`);
  }
}
await context.dispose();
console.log(`Queued ${queued}, unchanged ${unchanged}, failed ${failures.length}.`);
for (const f of failures) console.log(`  ${f}`);
process.exit(failures.length > 0 ? 1 : 0);
