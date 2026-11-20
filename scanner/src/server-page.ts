import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * The web app is three plain files in src/web (HTML, CSS, JavaScript) and two font files
 * from node_modules. No build step. Fonts are served from here, not a CDN, so a visit to this
 * page never tells a third party who is using it.
 */
const WEB = new URL("./web/", import.meta.url);
const require = createRequire(import.meta.url);

function fontFile(pkg: string, file: string): string {
  return join(dirname(require.resolve(`${pkg}/package.json`)), "files", file);
}

const FONTS: Record<string, string> = {
  "/assets/public-sans.woff2": fontFile("@fontsource-variable/public-sans", "public-sans-latin-wght-normal.woff2"),
  "/assets/source-serif-4.woff2": fontFile("@fontsource-variable/source-serif-4", "source-serif-4-latin-opsz-normal.woff2"),
};

const TEXT: Record<string, { file: string; type: string }> = {
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
};

export interface WebAsset {
  type: string;
  body: Buffer | string;
  /** Safe to cache for a year: the file never changes under the same name. */
  immutable: boolean;
}

/** The file for a request path, or undefined when the path is not one of ours. */
export function webAsset(path: string): WebAsset | undefined {
  const font = FONTS[path];
  if (font) return { type: "font/woff2", body: readFileSync(font), immutable: true };
  const text = TEXT[path];
  if (text) return { type: text.type, body: readFileSync(new URL(text.file, WEB), "utf8"), immutable: false };
  return undefined;
}

/** The page itself. Read on each request so an edit shows up on reload. */
export function pageHtml(): string {
  return readFileSync(new URL("index.html", WEB), "utf8");
}
