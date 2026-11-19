import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { chromium } from "playwright";

/** Page 1 plus every page with a figure or table, but never more than this many. */
export const MAX_RENDERED_PAGES = 25;
const SCALE = 1.5;
/** Longest side in pixels. Keeps posters and maps from exceeding browser canvas limits. */
const MAX_DIMENSION_PX = 2_000;
const ORIGIN = "https://pdfjs.local";

export interface RenderedPage {
  page: number;
  png: Buffer;
  widthPx: number;
  heightPx: number;
}

export interface RenderResult {
  rendered: RenderedPage[];
  warnings: string[];
}

/** Page 1 always, then pages that hold a figure or table, in page order, up to the cap. */
export function selectPagesToRender(
  pages: { page: number; hasFigure: boolean; hasTable: boolean }[],
  max = MAX_RENDERED_PAGES,
): { pages: number[]; skipped: number } {
  const wanted = new Set<number>([1]);
  for (const p of pages) if (p.hasFigure || p.hasTable) wanted.add(p.page);
  const sorted = [...wanted].sort((a, b) => a - b);
  return { pages: sorted.slice(0, max), skipped: Math.max(0, sorted.length - max) };
}

// Runs inside the browser page. pdf.js draws to a canvas there, which is the renderer the ticket asks for.
const PAGE_SCRIPT = `
import * as pdfjs from "${ORIGIN}/pdf.mjs";
pdfjs.GlobalWorkerOptions.workerSrc = "${ORIGIN}/pdf.worker.mjs";
let pdf;
window.__open = async () => {
  pdf = await pdfjs.getDocument({ url: "${ORIGIN}/doc.pdf", verbosity: 0 }).promise;
  return pdf.numPages;
};
window.__render = async (n, scale, maxDim) => {
  const page = await pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.min(scale, maxDim / Math.max(base.width, base.height)) });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport }).promise;
  page.cleanup();
  const url = canvas.toDataURL("image/png");
  return { data: url.slice(url.indexOf(",") + 1), width: canvas.width, height: canvas.height };
};
window.__ready = true;
`;

/**
 * Render the given pages (1-based) to PNG with pdf.js in headless Chromium.
 * A page that fails to render is reported in warnings and left out; the rest still come back.
 * Throws only when the browser itself cannot start or the file cannot be opened.
 */
export async function renderPages(bytes: Uint8Array, pages: number[], opts: { timeoutMs?: number } = {}): Promise<RenderResult> {
  if (pages.length === 0) return { rendered: [], warnings: [] };
  const timeout = opts.timeoutMs ?? 60_000;
  const build = join(dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")), "build");
  const [lib, worker] = await Promise.all([readFile(join(build, "pdf.mjs")), readFile(join(build, "pdf.worker.mjs"))]);

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    // Everything the page loads is served from memory, so rendering needs no network and no files on disk.
    await context.route(`${ORIGIN}/**`, (route) => {
      const path = new URL(route.request().url()).pathname;
      const js = { "content-type": "text/javascript" };
      if (path === "/pdf.mjs") return route.fulfill({ body: lib, headers: js });
      if (path === "/pdf.worker.mjs") return route.fulfill({ body: worker, headers: js });
      if (path === "/doc.pdf") return route.fulfill({ body: Buffer.from(bytes), contentType: "application/pdf" });
      return route.fulfill({ body: "<!doctype html><meta charset=utf-8><title>render</title>", contentType: "text/html" });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    await page.goto(`${ORIGIN}/index.html`);
    await page.addScriptTag({ type: "module", content: PAGE_SCRIPT });
    await page.waitForFunction("window.__ready === true");
    const numPages = (await page.evaluate("window.__open()")) as number;

    const rendered: RenderedPage[] = [];
    const warnings: string[] = [];
    for (const n of pages) {
      if (n < 1 || n > numPages) continue;
      try {
        const out = (await page.evaluate(`window.__render(${n}, ${SCALE}, ${MAX_DIMENSION_PX})`)) as { data: string; width: number; height: number };
        rendered.push({ page: n, png: Buffer.from(out.data, "base64"), widthPx: out.width, heightPx: out.height });
      } catch (err) {
        warnings.push(`Page ${n} could not be rendered: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
      }
    }
    return { rendered, warnings };
  } finally {
    await browser.close();
  }
}
