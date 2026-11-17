import AxeBuilder from "@axe-core/playwright";
import type { Page } from "playwright";
import { detectPlatform } from "./platform.ts";
import type { Impact, ImageEvidence, Landmark, NamedControl, PageResult, Violation } from "./types.ts";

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

/** Run axe on the loaded page and collect the facts the report needs. */
export async function scanPage(page: Page, url: string, pdfLinks: string[], screenshotPath?: string): Promise<PageResult> {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const html = await page.content();

  const nodes = results.violations.flatMap((v) => v.nodes.map((node) => ({ v, node })));
  // Only plain selectors can be looked up in the page; shadow DOM and iframe targets are arrays.
  const selectors = nodes.map(({ node }) =>
    node.target.length === 1 && typeof node.target[0] === "string" ? node.target[0] : null,
  );
  const landmarks = await findLandmarks(page, selectors);

  const violations: Violation[] = nodes.map(({ v, node }, i) => ({
    ruleId: v.id,
    impact: toImpact(node.impact ?? v.impact),
    help: v.help,
    helpUrl: v.helpUrl,
    target: node.target.map((t) => (Array.isArray(t) ? t.join(" ") : String(t))).join(" >> "),
    html: node.html,
    landmark: landmarks[i],
  }));

  const evidence = await collectEvidence(page);
  let screenshot: string | undefined;
  if (screenshotPath) {
    try {
      await page.screenshot({ path: screenshotPath, fullPage: true });
      screenshot = screenshotPath.split(/[\\/]/).pop();
    } catch {
      screenshot = undefined;
    }
  }

  return {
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
  };
}
