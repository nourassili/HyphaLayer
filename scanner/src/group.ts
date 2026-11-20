import type { Finding, Impact, PageResult, Violation } from "./types.ts";

const IMPACT_ORDER: Record<Impact, number> = {
  critical: 0,
  serious: 1,
  moderate: 2,
  minor: 3,
};

const MAX_EXAMPLES = 5;

/**
 * Strip position-only pseudo-classes from an axe selector so the same
 * component repeated in a list ("li:nth-child(1) > a", "li:nth-child(2) > a")
 * becomes one selector.
 */
export function normalizeTarget(target: string): string {
  return target
    .replace(/:nth-(?:last-)?(?:child|of-type)\([^)]*\)/g, "")
    .replace(/:(?:first|last|only)-(?:child|of-type)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Attributes whose values differ between instances of the same component, so they are ignored. */
const VOLATILE_ATTRS = new Set(["href", "src", "srcset", "id", "title", "style", "name", "for", "value", "alt"]);
/** Attributes whose values are part of what makes a component what it is. */
const STABLE_VALUE_ATTRS = new Set(["class", "role", "type", "aria-label", "rel", "target"]);

/**
 * A fingerprint of the element's opening tag: tag name, class list and a few
 * stable attribute values, plus the names of the other attributes. Text,
 * hrefs, ids and similar per-instance values are left out, so the 25 links in
 * a list or the same menu button on every page share one signature.
 */
export function htmlSignature(html: string): string {
  const open = /^\s*<\s*([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>?/.exec(html);
  if (!open) return html.trim().slice(0, 80);
  const tag = open[1].toLowerCase();
  const parts: string[] = [];
  const attrRe = /([^\s=\/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  for (const m of open[2].matchAll(attrRe)) {
    const name = m[1].toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? "";
    if (VOLATILE_ATTRS.has(name) || name.startsWith("data-") || name.startsWith("on")) continue;
    if (name === "class") {
      parts.push(`class=${value.split(/\s+/).filter(Boolean).sort().join(".")}`);
    } else if (STABLE_VALUE_ATTRS.has(name)) {
      parts.push(`${name}=${value.trim()}`);
    } else {
      parts.push(name);
    }
  }
  return `${tag}|${parts.sort().join("|")}`;
}

/**
 * Stable key shared by violations that are the same problem in the same
 * component: rule id, the page region it is in, and the element's HTML
 * signature. Selectors are not part of the key because axe builds them from
 * list positions and href values, which differ per instance.
 */
export function findingKey(v: Pick<Violation, "ruleId" | "landmark" | "html">): string {
  return `${v.ruleId}\u0000${v.landmark ?? ""}\u0000${htmlSignature(v.html)}`;
}

/**
 * Collapse repeated failures into findings. Key is rule id + landmark + HTML
 * signature (see findingKey), so one broken menu on 30 pages is one finding
 * with 30 pages, and 25 identical links in body text are one finding.
 * A finding is "sitewide" when it appears on at least half the scanned
 * pages, or when it sits in the header, nav or footer on at least two pages
 * (those regions come from the site template). Otherwise it is page content.
 */
export function groupFindings(pages: PageResult[]): Finding[] {
  const byKey = new Map<string, Finding>();

  for (const page of pages) {
    for (const v of page.violations) {
      const key = findingKey(v);
      let finding = byKey.get(key);
      if (!finding) {
        finding = {
          key,
          ruleId: v.ruleId,
          impact: v.impact,
          help: v.help,
          helpUrl: v.helpUrl,
          target: normalizeTarget(v.target),
          html: v.html,
          landmark: v.landmark,
          pages: [],
          instances: 0,
          examples: [],
          scope: "page",
          ...(v.frameOrigin ? { frameOrigin: v.frameOrigin } : {}),
        };
        byKey.set(key, finding);
      }
      finding.instances++;
      if (finding.examples.length < MAX_EXAMPLES) {
        finding.examples.push({
          page: page.url,
          target: normalizeTarget(v.target),
          html: v.html,
          ...(v.box ? { box: v.box } : {}),
          ...(v.frameOrigin ? { frameOrigin: v.frameOrigin } : {}),
        });
      }
      if (!finding.pages.includes(page.url)) finding.pages.push(page.url);
    }
  }

  const total = pages.length;
  const findings = [...byKey.values()];
  for (const f of findings) {
    // With a single page there is nothing to compare against, so call it page content.
    const templateRegion = f.landmark === "header" || f.landmark === "nav" || f.landmark === "footer";
    f.scope =
      total >= 2 && (f.pages.length * 2 >= total || (templateRegion && f.pages.length >= 2))
        ? "sitewide"
        : "page";
  }

  return findings.sort(
    (a, b) =>
      IMPACT_ORDER[a.impact] - IMPACT_ORDER[b.impact] ||
      b.pages.length - a.pages.length ||
      a.ruleId.localeCompare(b.ruleId) ||
      a.target.localeCompare(b.target),
  );
}
