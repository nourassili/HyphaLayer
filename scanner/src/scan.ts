import AxeBuilder from "@axe-core/playwright";
import type { Page } from "playwright";
import { detectPlatform } from "./platform.ts";
import type { Impact, Landmark, PageResult, Violation } from "./types.ts";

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

/** Run axe on the loaded page and collect the facts the report needs. */
export async function scanPage(page: Page, url: string, pdfLinks: string[]): Promise<PageResult> {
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

  return {
    url,
    title: await page.title(),
    lang: await page.evaluate(() => document.documentElement.getAttribute("lang")),
    platform: detectPlatform(html),
    pdfLinks,
    violations,
  };
}
