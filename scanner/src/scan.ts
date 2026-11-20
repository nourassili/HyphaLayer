import AxeBuilder from "@axe-core/playwright";
import type { AxeResults } from "axe-core";
import type { Page } from "playwright";
import type { ElementBox } from "./contract.ts";
import { detectPlatform } from "./platform.ts";
import { collectForms } from "./webForms.ts";
import type { Impact, ImageEvidence, Landmark, MediaEmbed, NamedControl, PageResult, Violation } from "./types.ts";

export const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

function toImpact(value: string | null | undefined): Impact {
  return value === "critical" || value === "serious" || value === "minor"
    ? value
    : "moderate";
}

/** Landmark for each selector (same order), or null if it can't be resolved or sits outside one. */
export async function findLandmarks(page: Page, selectors: (string | null)[]): Promise<(Landmark | null)[]> {
  if (selectors.length === 0) return [];
  // Runs in the browser. Kept free of named inner functions so the TS loader adds no helpers to it.
  return page.evaluate((sels) => {
    return sels.map((sel) => {
      if (!sel) return null;
      try {
        const el = document.querySelector(sel);
        const lm = el?.closest(
          "header, nav, footer, main, [role=banner], [role=navigation], [role=contentinfo], [role=main]",
        );
        if (!lm) return null;
        const role = lm.getAttribute("role");
        const name = role ?? lm.tagName.toLowerCase();
        if (name === "header" || name === "banner") return "header";
        if (name === "nav" || name === "navigation") return "nav";
        if (name === "footer" || name === "contentinfo") return "footer";
        return "main";
      } catch {
        return null;
      }
    });
  }, selectors);
}

const MAX_TREE = 12_000;
const MAX_IMAGES = 40;
const MAX_LINKS = 80;
const MAX_BUTTONS = 40;

export interface PageEvidence {
  tree: string;
  images: ImageEvidence[];
  links: NamedControl[];
  buttons: NamedControl[];
}

/** Accessibility tree plus the names a later review step has to judge. Caps keep the saved scan small. */
export async function collectEvidence(page: Page): Promise<PageEvidence> {
  let tree = "";
  try {
    tree = await page.locator("body").ariaSnapshot({ mode: "ai" });
  } catch {
    tree = "";
  }
  if (tree.length > MAX_TREE) tree = tree.slice(0, MAX_TREE);

  // Runs in the browser. Kept free of named inner functions so the TS loader adds no helpers to it.
  const named = await page.evaluate((limits) => {
    const images: { src: string; alt: string | null }[] = [];
    const imgs = document.querySelectorAll("img");
    for (let i = 0; i < imgs.length && images.length < limits.maxImages; i++) {
      const img = imgs[i] as HTMLImageElement;
      images.push({ src: img.currentSrc || img.getAttribute("src") || "", alt: img.getAttribute("alt") });
    }
    const links: { name: string; href: string }[] = [];
    const anchors = document.querySelectorAll("a[href]");
    for (let i = 0; i < anchors.length && links.length < limits.maxLinks; i++) {
      const a = anchors[i] as HTMLAnchorElement;
      const name = (a.getAttribute("aria-label") || a.innerText || a.getAttribute("title") || "").replace(/\s+/g, " ").trim();
      links.push({ name, href: a.getAttribute("href") || "" });
    }
    const buttons: { name: string }[] = [];
    const controls = document.querySelectorAll("button, input[type=button], input[type=submit], [role=button]");
    for (let i = 0; i < controls.length && buttons.length < limits.maxButtons; i++) {
      const el = controls[i] as HTMLElement;
      const value = el instanceof HTMLInputElement ? el.value : "";
      const name = (el.getAttribute("aria-label") || value || el.innerText || "").replace(/\s+/g, " ").trim();
      buttons.push({ name });
    }
    return { images, links, buttons };
  }, { maxImages: MAX_IMAGES, maxLinks: MAX_LINKS, maxButtons: MAX_BUTTONS });

  return { tree, ...named };
}

/**
 * Where each element (same order as the selectors) sits on the full page, in CSS pixels, so a
 * screenshot of the whole page can be boxed. Null when the selector is not plain, matches nothing,
 * or the element takes up no space.
 */
export async function findBoxes(page: Page, selectors: (string | null)[]): Promise<(ElementBox | null)[]> {
  if (selectors.length === 0) return [];
  // Runs in the browser. Kept free of named inner functions so the TS loader adds no helpers to it.
  return page.evaluate((sels) => {
    return sels.map((sel) => {
      if (!sel) return null;
      try {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return {
          x: Math.round(r.left + window.scrollX),
          y: Math.round(r.top + window.scrollY),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      } catch {
        return null;
      }
    });
  }, selectors);
}

/** Origin of the iframe each outer selector points at, or null when it is not an iframe with a usable src. */
export async function findFrameOrigins(page: Page, selectors: (string | null)[]): Promise<(string | null)[]> {
  if (selectors.every((s) => s === null)) return selectors.map(() => null);
  return page.evaluate((sels) => {
    return sels.map((sel) => {
      if (!sel) return null;
      try {
        const el = document.querySelector(sel);
        const src = el && (el.tagName === "IFRAME" || el.tagName === "FRAME") ? el.getAttribute("src") : null;
        if (!src) return null;
        const u = new URL(src, location.href);
        return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
      } catch {
        return null;
      }
    });
  }, selectors);
}

/** Hosts whose iframes are video or audio players. Matched on the host and its parent domains. */
const MEDIA_HOSTS: [RegExp, string][] = [
  [/(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/, "YouTube"],
  [/(^|\.)vimeo\.com$/, "Vimeo"],
  [/(^|\.)(wistia\.com|wistia\.net|wi\.st)$/, "Wistia"],
  [/(^|\.)(brightcove\.net|brightcove\.com|bcove\.video)$/, "Brightcove"],
  [/(^|\.)kaltura\.com$/, "Kaltura"],
  [/(^|\.)soundcloud\.com$/, "SoundCloud"],
  [/(^|\.)spotify\.com$/, "Spotify"],
  [/(^|\.)granicus\.com$/, "Granicus"],
  [/(^|\.)(civicclerk\.com|civicplus\.com)$/, "CivicClerk"],
  [/(^|\.)(swagit\.com|boxcast\.tv|livestream\.com|facebook\.com)$/, "Video player"],
];

/** The video or audio service an iframe src belongs to, or null when it is not one we know. */
export function mediaProvider(src: string): string | null {
  let u: URL;
  try {
    u = new URL(src);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  for (const [re, name] of MEDIA_HOSTS) {
    if (!re.test(host)) continue;
    // Granicus and CivicPlus also host plain web pages; only their player paths count as media.
    if (name === "Granicus" && !/mediaplayer|player|video|archive/i.test(u.pathname + u.search)) return null;
    if (name === "CivicClerk" && !/player|video|media/i.test(u.pathname + u.search)) return null;
    // Facebook iframes are mostly like buttons; only its video plugin is a player.
    if (host.endsWith("facebook.com") && !/video/i.test(u.pathname)) return null;
    return name;
  }
  return null;
}

const MAX_MEDIA = 20;

interface RawMedia {
  kind: "iframe" | "video" | "audio";
  src: string;
  title: string | null;
  hasCaptions: boolean;
}

/** Turn what the browser saw into media embeds: known players only, page files with their caption state. */
export function toMedia(raw: RawMedia[]): MediaEmbed[] {
  const out: MediaEmbed[] = [];
  for (const m of raw) {
    if (out.length >= MAX_MEDIA) break;
    if (m.kind === "iframe") {
      const provider = mediaProvider(m.src);
      if (provider) out.push({ kind: "iframe", src: m.src, provider, title: m.title, captions: "unknown" });
    } else {
      out.push({
        kind: m.kind,
        src: m.src,
        provider: m.kind === "video" ? "Video" : "Audio",
        title: m.title,
        captions: m.hasCaptions ? "present" : "none",
      });
    }
  }
  return out;
}

/** Iframes, <video> and <audio> on the page, with src resolved and whether a captions track exists. */
export async function collectMedia(page: Page): Promise<MediaEmbed[]> {
  try {
    const raw = await page.evaluate(() => {
      const out: { kind: "iframe" | "video" | "audio"; src: string; title: string | null; hasCaptions: boolean }[] = [];
      const els = document.querySelectorAll("iframe, video, audio");
      for (let i = 0; i < els.length && out.length < 60; i++) {
        const el = els[i] as HTMLElement;
        const tag = el.tagName.toLowerCase() as "iframe" | "video" | "audio";
        let src = el.getAttribute("src") || "";
        if (!src && tag !== "iframe") {
          const source = el.querySelector("source[src]");
          src = source ? source.getAttribute("src") || "" : "";
        }
        try {
          src = src ? new URL(src, location.href).href : "";
        } catch {
          src = "";
        }
        const tracks = el.querySelectorAll("track");
        let hasCaptions = false;
        for (let t = 0; t < tracks.length; t++) {
          const kind = (tracks[t].getAttribute("kind") || "subtitles").toLowerCase();
          if (kind === "captions" || kind === "subtitles") hasCaptions = true;
        }
        const title = el.getAttribute("title") || el.getAttribute("aria-label") || null;
        out.push({ kind: tag, src, title, hasCaptions });
      }
      return out;
    });
    return toMedia(raw);
  } catch {
    return [];
  }
}

/** Full width and height of the page in CSS pixels; null when it cannot be read. */
export async function pageSizeOf(page: Page): Promise<{ width: number; height: number } | null> {
  try {
    return await page.evaluate(() => ({
      width: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0),
      height: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
    }));
  } catch {
    return null;
  }
}

/** Plain selector for the element itself, or for the outer iframe when the element is inside one. */
function selectorsOf(target: AxeResults["violations"][number]["nodes"][number]["target"]) {
  const first = target[0];
  const plain = target.length === 1 && typeof first === "string" ? first : null;
  const frame = target.length > 1 && typeof first === "string" ? first : null;
  return { plain, frame };
}

/**
 * Turn axe results into violations: landmark, box and frame origin for each node.
 * Shared by the scan and by a re-check of one item, so both build the same finding keys.
 */
export async function toViolations(page: Page, results: Pick<AxeResults, "violations">): Promise<Violation[]> {
  const nodes = results.violations.flatMap((v) => v.nodes.map((node) => ({ v, node })));
  // Only plain selectors can be looked up in the page; shadow DOM and iframe targets are arrays.
  const sels = nodes.map(({ node }) => selectorsOf(node.target));
  const plain = sels.map((s) => s.plain);
  const [landmarks, boxes, frames] = await Promise.all([
    findLandmarks(page, plain),
    findBoxes(page, plain).catch(() => plain.map(() => null)),
    findFrameOrigins(page, sels.map((s) => s.frame)).catch(() => sels.map(() => null)),
  ]);

  return nodes.map(({ v, node }, i) => {
    const violation: Violation = {
      ruleId: v.id,
      impact: toImpact(node.impact ?? v.impact),
      help: v.help,
      helpUrl: v.helpUrl,
      target: node.target.map((t) => (Array.isArray(t) ? t.join(" ") : String(t))).join(" >> "),
      html: node.html,
      landmark: landmarks[i],
    };
    if (boxes[i]) violation.box = boxes[i]!;
    if (frames[i]) violation.frameOrigin = frames[i]!;
    return violation;
  });
}

/** Where a page screenshot goes: a file path, a callback that stores the bytes, or both. */
export interface ScreenshotTarget {
  /** File name recorded on the page. */
  name: string;
  /** Write the image to this path (PNG or JPEG by extension). */
  path?: string;
  /** Hand the JPEG bytes to the caller. Returns the storage key it was saved under, if any. */
  save?: (name: string, bytes: Uint8Array) => Promise<string | void> | string | void;
}

/** JPEG quality for stored screenshots: small enough to keep one per page, sharp enough to read. */
export const SCREENSHOT_QUALITY = 60;

/** Run axe on the loaded page and collect the facts the report needs. */
export async function scanPage(
  page: Page,
  url: string,
  pdfLinks: string[],
  shot?: string | ScreenshotTarget,
): Promise<PageResult> {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const html = await page.content();
  const violations = await toViolations(page, results);

  const evidence = await collectEvidence(page);
  const media = await collectMedia(page);
  const forms = await collectForms(page, url, await page.title());
  const size = await pageSizeOf(page);

  const target: ScreenshotTarget | undefined =
    typeof shot === "string" ? { name: shot.split(/[\\/]/).pop()!, path: shot } : shot;
  let screenshot: string | undefined;
  let screenshotKey: string | undefined;
  if (target) {
    try {
      const jpeg = !target.path || /\.jpe?g$/i.test(target.path);
      const bytes = await page.screenshot({
        path: target.path,
        fullPage: true,
        type: jpeg ? "jpeg" : "png",
        ...(jpeg ? { quality: SCREENSHOT_QUALITY } : {}),
      });
      screenshot = target.name;
      if (target.save) screenshotKey = (await target.save(target.name, new Uint8Array(bytes))) || undefined;
    } catch {
      screenshot = undefined;
      screenshotKey = undefined;
    }
  }

  const result: PageResult = {
    url,
    title: await page.title(),
    lang: await page.evaluate(() => document.documentElement.getAttribute("lang")),
    platform: detectPlatform(html),
    pdfLinks,
    violations,
    tree: evidence.tree,
    images: evidence.images,
    links: evidence.links,
    buttons: evidence.buttons,
    screenshot,
    media,
  };
  if (forms.length) result.forms = forms;
  if (screenshotKey) result.screenshotKey = screenshotKey;
  if (size && size.width > 0 && size.height > 0) result.pageSize = size;
  return result;
}
