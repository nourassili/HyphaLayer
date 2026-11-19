import type { Comparison } from "./compare.ts";
import { DECISION_LABELS } from "./contract.ts";
import type { DocDecision, ModelSuggestion } from "./contract.ts";
import { PDF_HINT_LABELS, structureLabel } from "./pdf.ts";
import { ACTION_LABELS, summarizePdfActions } from "./pdfActions.ts";
import type { PdfAction } from "./pdfActions.ts";
import { USE_LABELS } from "./triage.ts";
import type { Finding, Impact, PdfHint, PdfResult, PdfUse, ScanReview, ScanSummary } from "./types.ts";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const IMPACTS: Impact[] = ["critical", "serious", "moderate", "minor"];
const IMPACT_ORDER: Record<Impact, number> = { critical: 0, serious: 1, moderate: 2, minor: 3 };

const TOP_COUNT = 5;

/** Who is likely able to change the thing that causes a finding. */
export type Fixer = "template" | "agency";

/**
 * Sitewide findings come from the theme or layout (header, nav, footer, shared
 * CSS), which on a hosted platform may be changeable only by the web vendor.
 * Everything else is content the agency edits itself.
 */
export function fixerFor(f: Finding): Fixer {
  return f.scope === "sitewide" ? "template" : "agency";
}

export const FIXER_LABELS: Record<Fixer, string> = {
  template: "Template (may need the web vendor)",
  agency: "Agency-controlled content",
};

/** Most important findings first: severity, then template-level before page content, then how many elements. */
export function topFindings(findings: Finding[], n = TOP_COUNT): Finding[] {
  return [...findings]
    .sort(
      (a, b) =>
        IMPACT_ORDER[a.impact] - IMPACT_ORDER[b.impact] ||
        Number(b.scope === "sitewide") - Number(a.scope === "sitewide") ||
        b.instances - a.instances ||
        a.ruleId.localeCompare(b.ruleId),
    )
    .slice(0, n);
}

export interface RuleTotal {
  ruleId: string;
  help: string;
  findings: number;
  instances: number;
  pages: number;
}

/** One row per axe rule, busiest first. */
export function totalsByRule(findings: Finding[]): RuleTotal[] {
  const byRule = new Map<string, RuleTotal & { pageSet: Set<string> }>();
  for (const f of findings) {
    let t = byRule.get(f.ruleId);
    if (!t) {
      t = { ruleId: f.ruleId, help: f.help, findings: 0, instances: 0, pages: 0, pageSet: new Set() };
      byRule.set(f.ruleId, t);
    }
    t.findings++;
    t.instances += f.instances;
    for (const p of f.pages) t.pageSet.add(p);
  }
  return [...byRule.values()]
    .map(({ pageSet, ...t }) => ({ ...t, pages: pageSet.size }))
    .sort((a, b) => b.instances - a.instances || a.ruleId.localeCompare(b.ruleId));
}

export interface PdfTotals {
  found: number;
  analyzed: number;
  notAnalyzed: number;
  pages: number;
  byHint: Partial<Record<PdfHint, number>>;
  archiveCandidates: number;
  /** Counts by ADA-exception hint. Empty for scans saved before it existed. */
  byUse: Partial<Record<PdfUse, number>>;
}

export function pdfTotals(s: ScanSummary): PdfTotals {
  const byHint: Partial<Record<PdfHint, number>> = {};
  let pages = 0;
  let archiveCandidates = 0;
  const byUse: Partial<Record<PdfUse, number>> = {};
  for (const p of s.pdfs) {
    if (p.use) byUse[p.use] = (byUse[p.use] ?? 0) + 1;
    byHint[p.hint] = (byHint[p.hint] ?? 0) + 1;
    pages += p.pages ?? 0;
    if (p.archiveCandidate) archiveCandidates++;
  }
  return {
    found: s.pdfLinks.length,
    analyzed: s.pdfs.length,
    notAnalyzed: s.pdfLinks.length - s.pdfs.length,
    pages,
    byHint,
    archiveCandidates,
    byUse,
  };
}

function useLine(byUse: Partial<Record<PdfUse, number>>, complianceDate: string): string {
  const n = (u: PdfUse) => byUse[u] ?? 0;
  return (
    `Against the compliance date of ${complianceDate}: ${n("in-use")} likely still in use (fix these first), ` +
    `${n("pre-deadline")} dated before it and not linked from a service page (possible archive candidates), ` +
    `${n("after-deadline")} dated after it, ${n("unknown")} with no usable date. These are hints, not legal conclusions.`
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function formatBytes(n: number | undefined): string {
  if (n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const yesNo = (v: boolean | undefined) => (v === undefined ? "" : v ? "Yes" : "No");

function findingHtml(f: Finding): string {
  const pages = f.pages.map((p) => `<li>${escapeHtml(p)}</li>`).join("");
  const more = f.examples.slice(1);
  const moreHtml = more.length
    ? `<details><summary>More examples (${more.length}${f.instances > f.examples.length ? ` of ${f.instances}` : ""})</summary>${more
        .map(
          (e) =>
            `<p>${escapeHtml(e.page)}<br>Element: <code>${escapeHtml(e.target)}</code></p><pre>${escapeHtml(e.html)}</pre>`,
        )
        .join("")}</details>`
    : "";
  return `
  <article class="finding ${f.impact}">
    <h3>${escapeHtml(f.help)} <span class="rule">${escapeHtml(f.ruleId)}</span></h3>
    <p class="meta"><strong>${f.impact}</strong> · ${plural(f.instances, "element")} on ${plural(f.pages.length, "page")} · ${escapeHtml(FIXER_LABELS[fixerFor(f)])}${f.landmark ? ` · in ${escapeHtml(f.landmark)}` : ""}</p>
    <p>Element: <code>${escapeHtml(f.target)}</code></p>
    <pre>${escapeHtml(f.html)}</pre>
    ${moreHtml}
    <p><a href="${escapeHtml(f.helpUrl)}">How to fix (axe-core guidance)</a></p>
    <details><summary>Pages affected</summary><ul>${pages}</ul></details>
  </article>`;
}

function summaryHtml(s: ScanSummary): string {
  const severityRows = IMPACTS.map((impact) => {
    const fs = s.findings.filter((f) => f.impact === impact);
    return `<tr><th scope="row">${impact}</th><td>${fs.length}</td><td>${fs.reduce((n, f) => n + f.instances, 0)}</td></tr>`;
  }).join("");

  const top = topFindings(s.findings);
  const topHtml = top.length
    ? `<ol>${top
        .map(
          (f) =>
            `<li><strong>${escapeHtml(f.help)}</strong> <span class="rule">${escapeHtml(f.ruleId)}</span>: ${f.impact}, ${plural(f.instances, "element")} on ${plural(f.pages.length, "page")}. ${escapeHtml(FIXER_LABELS[fixerFor(f)])}.</li>`,
        )
        .join("")}</ol>`
    : "<p>No automated findings.</p>";

  const rules = totalsByRule(s.findings);
  const ruleRows = rules
    .map(
      (r) =>
        `<tr><th scope="row">${escapeHtml(r.help)} <span class="rule">${escapeHtml(r.ruleId)}</span></th><td>${r.findings}</td><td>${r.instances}</td><td>${r.pages}</td></tr>`,
    )
    .join("");

  const t = pdfTotals(s);
  const pdfLine = !t.found
    ? "No PDF links found on the scanned pages."
    : s.pdfsInspected
      ? `${plural(t.found, "PDF")} found, ${t.analyzed} analyzed${t.pages ? ` (${plural(t.pages, "page")})` : ""}. ` +
        (Object.entries(t.byHint)
          .map(([hint, n]) => `${n} ${PDF_HINT_LABELS[hint as PdfHint].toLowerCase()}`)
          .join("; ") || "") +
        (s.complianceDate ? `. ${useLine(t.byUse, s.complianceDate)}` : t.archiveCandidates ? `. ${plural(t.archiveCandidates, "file")} not modified in 3 years (possible archive candidates).` : ".") +
        (t.notAnalyzed > 0 ? ` ${t.notAnalyzed} not analyzed (over the limit).` : "")
      : `${plural(t.found, "PDF")} found, not tested.`;

  return `
<h2>Summary</h2>
<table>
  <caption>Findings by severity</caption>
  <thead><tr><th scope="col">Severity</th><th scope="col">Findings</th><th scope="col">Elements</th></tr></thead>
  <tbody>${severityRows}</tbody>
</table>
<h3>Top ${top.length || TOP_COUNT} to fix first</h3>
${topHtml}
${
  rules.length
    ? `<table>
  <caption>Findings by rule</caption>
  <thead><tr><th scope="col">Rule</th><th scope="col">Findings</th><th scope="col">Elements</th><th scope="col">Pages</th></tr></thead>
  <tbody>${ruleRows}</tbody>
</table>`
    : ""
}
<h3>PDFs</h3>
<p>${escapeHtml(pdfLine)}</p>`;
}

function vendorHtml(template: Finding[]): string {
  if (!template.length) return "";
  return `
<h2>List for the web vendor</h2>
<p>These problems come from the site's template or theme. Where the agency cannot edit templates, this is the list to send to whoever can.</p>
<ul>${template
    .map(
      (f) =>
        `<li><strong>${escapeHtml(f.help)}</strong> (<span class="rule">${escapeHtml(f.ruleId)}</span>, ${f.impact}): ${plural(f.instances, "element")} on ${plural(f.pages.length, "page")}${f.landmark ? `, in the ${escapeHtml(f.landmark)}` : ""}. Example: <code>${escapeHtml(f.target)}</code></li>`,
    )
    .join("")}</ul>`;
}

function pdfRow(p: PdfResult): string {
  const triage = escapeHtml(PDF_HINT_LABELS[p.hint]) + (p.note ? ` (${escapeHtml(p.note)})` : "");
  const old = p.use
    ? `${USE_LABELS[p.use]}${p.useReason ? ` (${p.useReason})` : ""}`
    : p.archiveCandidate
      ? "Possible archive candidate"
      : "";
  return `<tr>
    <th scope="row"><a href="${escapeHtml(p.url)}">${escapeHtml(p.url)}</a></th>
    <td>${p.pages ?? ""}</td>
    <td>${escapeHtml(formatBytes(p.bytes))}</td>
    <td>${yesNo(p.hasText)}</td>
    <td>${yesNo(p.tagged)}</td>
    <td>${escapeHtml(p.title ?? "")}</td>
    <td>${escapeHtml(p.lang ?? "")}</td>
    <td>${escapeHtml(p.modified?.slice(0, 10) ?? "")}</td>
    <td>${p.structure ? escapeHtml(structureLabel(p.structure)) : ""}</td>
    <td>${triage}</td>
    <td>${old}</td>
  </tr>`;
}

function actionBucketHtml(action: PdfAction, rows: ReturnType<typeof summarizePdfActions>["rows"], sample = 8): string {
  const list = rows.filter((r) => r.action === action);
  if (!list.length) return "";
  const shown = list.slice(0, sample);
  const more = list.length - shown.length;
  return `
<section class="action-bucket">
  <h3>${escapeHtml(ACTION_LABELS[action])} (${list.length})</h3>
  <ul>${shown
    .map(
      (r) =>
        `<li><a href="${escapeHtml(r.url)}">${escapeHtml(r.url)}</a> — ${escapeHtml(r.nextStep)}</li>`,
    )
    .join("")}</ul>
  ${more > 0 ? `<p>${more} more in this bucket — see the inventory below.</p>` : ""}
</section>`;
}

function pdfActionsHtml(s: ScanSummary): string {
  if (!s.pdfs.length) return "";
  const summary = summarizePdfActions(s.pdfs);
  return `
<h2>PDF actions</h2>
<p>A first cut of what to do with each analyzed file, from structure and whether it looks still in use. These are hints for triage, not legal advice. A person still decides archive, remove, replace with a web page, or fix.</p>
<p><strong>${summary.fix}</strong> likely fix · <strong>${summary["archive-review"]}</strong> review for archive · <strong>${summary.human}</strong> need a human</p>
${actionBucketHtml("fix", summary.rows)}
${actionBucketHtml("archive-review", summary.rows)}
${actionBucketHtml("human", summary.rows)}`;
}

function pdfsHtml(s: ScanSummary): string {
  if (!s.pdfLinks.length) return "<h2>PDFs</h2><p>No PDF links found on the scanned pages.</p>";
  if (!s.pdfsInspected) {
    return `<h2>PDFs found (not tested)</h2><ul>${s.pdfLinks
      .map((p) => `<li>${escapeHtml(p)} <em>(not tested)</em></li>`)
      .join("")}</ul>`;
  }
  const analyzed = new Set(s.pdfs.map((p) => p.url));
  const rest = s.pdfLinks.filter((u) => !analyzed.has(u));
  return `
${pdfActionsHtml(s)}
<h2>PDF inventory</h2>
<p>First-pass triage from each file's structure. These are hints only. A person decides whether each file should be archived, removed, turned into a web page, or fixed, and the archive exception depends on more than a file's date: it does not apply to files still used to apply for or reach a service. A tagged file still needs a manual check, because no tool can prove a PDF is accessible.</p>
<div class="scroll">
<table>
  <caption>PDFs analyzed</caption>
  <thead><tr>
    <th scope="col">File</th><th scope="col">Pages</th><th scope="col">Size</th><th scope="col">Has text</th><th scope="col">Tagged</th>
    <th scope="col">Title</th><th scope="col">Language</th><th scope="col">Modified</th><th scope="col">Structure</th><th scope="col">Triage hint</th><th scope="col">Archive hint</th>
  </tr></thead>
  <tbody>${s.pdfs.map(pdfRow).join("")}</tbody>
</table>
</div>
${rest.length ? `<h3>Not analyzed (${rest.length})</h3><ul>${rest.map((u) => `<li>${escapeHtml(u)}</li>`).join("")}</ul>` : ""}`;
}

const MANUAL_CHECKLIST: [string, string][] = [
  ["Keyboard", "Reach and use every menu, form, button, dialog and link with Tab, Shift+Tab, Enter, Space and Esc. Focus is always visible and never trapped. A skip link exists."],
  ["Screen reader", "Headings, landmarks and reading order make sense. Images have useful descriptions. Form fields, errors and status messages are announced."],
  ["Zoom and reflow", "At 200% zoom and a 320 pixel wide window nothing is cut off or overlaps and nothing needs sideways scrolling. Text spacing changes do not break the layout."],
  ["Content", "Link and button text makes sense on its own. Color is never the only signal. Page titles and the page language are correct. Plain language is used for key services."],
  ["Forms and payments", "Required fields, instructions and error messages are clear. Payment, permit and contact flows work from start to finish by keyboard and screen reader."],
  ["Media", "Videos have captions and, where needed, audio description. Meeting recordings and live streams are covered."],
  ["Documents", "PDFs and other files are tagged, readable in order, and have titles, language and described images. Check each by hand."],
];

export function manualChecklistHtml(): string {
  return `
<h2>Needs manual testing</h2>
<p>Automated rules cannot decide these. A person has to check each area before anything is called accessible.</p>
<ul>${MANUAL_CHECKLIST.map(([k, v]) => `<li><strong>${escapeHtml(k)}.</strong> ${escapeHtml(v)}</li>`).join("")}</ul>`;
}

function findingListHtml(findings: Finding[]): string {
  return `<ul>${findings
    .map(
      (f) =>
        `<li><strong>${escapeHtml(f.help)}</strong> (<span class="rule">${escapeHtml(f.ruleId)}</span>, ${f.impact}): ${plural(f.instances, "element")} on ${plural(f.pages.length, "page")}. Example: <code>${escapeHtml(f.target)}</code></li>`,
    )
    .join("")}</ul>`;
}

/** The "since last scan" section for recurring reports. */
export function comparisonHtml(c: Comparison): string {
  const when = escapeHtml(c.previousScannedAt);
  const notes: string[] = [];
  if (c.differentSite) {
    notes.push(`The earlier scan was of a different site (${escapeHtml(c.previousUrl)}), so these differences are not meaningful.`);
  }
  if (c.coverageDiffers) {
    notes.push("The two scans did not cover the same pages, so some differences may come from coverage rather than real change.");
  }
  if (c.notRechecked.length) {
    notes.push(`${plural(c.notRechecked.length, "earlier finding")} could not be rechecked because none of its pages were scanned this time.`);
  }
  return `
<h2>Since last scan</h2>
<p>Compared with the scan from ${when}: <strong>${c.added.length} new</strong>, <strong>${c.fixed.length} fixed</strong>, ${c.unchanged.length} unchanged${c.notRechecked.length ? `, ${c.notRechecked.length} not rechecked` : ""}. ${plural(c.newPdfs.length, "new PDF")} and ${plural(c.removedPdfs.length, "PDF")} no longer linked.</p>
${notes.map((n) => `<p class="note">${n}</p>`).join("")}
${c.added.length ? `<h3>New findings</h3>${findingListHtml(c.added)}` : ""}
${c.fixed.length ? `<h3>Fixed since last scan</h3>${findingListHtml(c.fixed)}` : ""}
${c.newPdfs.length ? `<h3>New PDFs</h3><ul>${c.newPdfs.map((u) => `<li>${escapeHtml(u)}</li>`).join("")}</ul>` : ""}`;
}

/** Model notes, kept apart from the automated findings. */
export function reviewHtml(review?: ScanReview, error?: string): string {
  if (!review && !error) return "";
  const notes = review?.notes.length
    ? `<ul>${review.notes
        .map(
          (n) =>
            `<li><strong>${escapeHtml(n.kind)}</strong> ${escapeHtml(n.url)} (${escapeHtml(n.confidence)}): ${escapeHtml(n.text)}</li>`,
        )
        .join("")}</ul>`
    : "<p>No notes returned.</p>";
  const omitted = review && review.omitted > 0 ? `<p>${review.omitted} pages or PDFs were left out of the review because of the cap.</p>` : "";
  const failed = error ? `<p class="note">The review request failed: ${escapeHtml(error)}</p>` : "";
  return `
<h2>Model notes</h2>
<p class="banner"><strong>Not a conformance finding.</strong> These sentences are a model's reading of the saved evidence${review ? ` (${escapeHtml(review.model)})` : ""}. A person still decides what to fix.</p>
${failed}
${review ? notes : ""}
${omitted}`;
}

/** One PDF on the shared report: the person's decision, and the suggestion they may have approved. */
export interface ReportDecision {
  url: string;
  decision: DocDecision;
  decidedAt?: string;
  decisionNote?: string;
  suggestion?: Pick<ModelSuggestion, "decision" | "text" | "model">;
}

export interface RenderOptions {
  /** Differences from a previous scan, shown after the summary. */
  comparison?: Comparison;
  /** When set, the report lists a decision for every PDF. Omitted on a CLI render that has no decision log. */
  decisions?: ReportDecision[];
  /** When this copy of the report was prepared. */
  preparedAt?: string;
}

function decisionsHtml(rows: ReportDecision[] | undefined): string {
  if (!rows) return "";
  if (!rows.length) return "<h2>Decisions</h2><p>No PDFs were found on this scan.</p>";
  const body = rows
    .map((r) => {
      const approved = r.suggestion && r.decision !== "undecided" && r.decision === r.suggestion.decision;
      const suggestion = r.suggestion
        ? `${escapeHtml(DECISION_LABELS[r.suggestion.decision])}: ${escapeHtml(r.suggestion.text)} (${escapeHtml(r.suggestion.model)})`
        : "";
      return `<tr>
    <th scope="row">${escapeHtml(r.url)}</th>
    <td>${escapeHtml(DECISION_LABELS[r.decision])}${approved ? " (approved the suggestion)" : ""}</td>
    <td>${escapeHtml(r.decidedAt ? r.decidedAt.slice(0, 10) : "")}</td>
    <td>${escapeHtml(r.decisionNote ?? "")}</td>
    <td>${suggestion}</td>
  </tr>`;
    })
    .join("");
  return `
<h2>Decisions</h2>
<p>The findings in this report are from this scan. The decision column is what a person recorded, with the date they recorded it. A model suggestion is not a decision until it is approved. This is not a conformance claim.</p>
<div class="scroll">
<table>
  <caption>PDF decisions</caption>
  <thead><tr><th scope="col">File</th><th scope="col">Decision</th><th scope="col">Decided</th><th scope="col">Note</th><th scope="col">Model suggestion</th></tr></thead>
  <tbody>${body}</tbody>
</table>
</div>`;
}

/** Render a self-contained HTML report. All site-derived strings are escaped. */
export function renderReport(s: ScanSummary, opts: RenderOptions = {}): string {
  const sitewide = s.findings.filter((f) => f.scope === "sitewide");
  const pageLevel = s.findings.filter((f) => f.scope === "page");
  const skipped = s.skipped.length
    ? `<h2>Skipped pages</h2><ul>${s.skipped
        .map((k) => `<li>${escapeHtml(k.url)}: ${escapeHtml(k.reason)}</li>`)
        .join("")}</ul>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Accessibility scan draft: ${escapeHtml(s.startUrl)}</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 60rem; margin: 2rem auto; padding: 0 1rem; color: #1a1a1a; }
  .banner { background: #fff3cd; border: 2px solid #8a6d00; padding: .75rem 1rem; }
  .finding { border-left: 6px solid #555; background: #f6f6f6; padding: .5rem 1rem; margin: 1rem 0; }
  .finding.critical { border-color: #7a0000; }
  .finding.serious { border-color: #b34700; }
  .finding.moderate { border-color: #8a6d00; }
  .finding.minor { border-color: #4a4a4a; }
  .rule { font: 0.8em monospace; color: #444; }
  .meta { margin: 0; color: #333; }
  pre { white-space: pre-wrap; word-break: break-word; background: #fff; padding: .5rem; border: 1px solid #ccc; }
  a { color: #0645ad; }
  table { border-collapse: collapse; margin: 1rem 0; width: 100%; }
  caption { text-align: left; font-weight: 600; padding-bottom: .25rem; }
  th, td { border: 1px solid #bbb; padding: .3rem .5rem; text-align: left; vertical-align: top; }
  thead th { background: #eee; }
  .note { background: #eef3fb; border-left: 4px solid #0645ad; padding: .4rem .75rem; }
  .scroll { overflow-x: auto; }
  td, th[scope=row] { word-break: break-word; }
</style>
</head>
<body>
<main>
<h1>Accessibility scan (draft)</h1>
<p class="banner"><strong>Draft.</strong> Automated checks only. This is not a conformance claim and covers only the WCAG 2.1 AA rules a browser can decide. A person must review it and test keyboard use, screen reader use, content meaning, and documents.</p>
<ul>
  <li>Site: ${escapeHtml(s.startUrl)}</li>
  <li>Scanned: ${escapeHtml(s.scannedAt)}</li>
  <li>Pages scanned: ${s.pages.length}</li>
  ${s.unscanned ? `<li>Pages not crawled because of the page limit: ${s.unscanned}</li>` : ""}
  <li>Platform detected: ${s.platform ? escapeHtml(s.platform) : "not detected"}</li>
  <li>Findings: ${s.findings.length} (${sitewide.length} sitewide, ${pageLevel.length} page content)</li>
  <li>PDFs found: ${s.pdfLinks.length}</li>
  ${opts.preparedAt ? `<li>This report prepared: ${escapeHtml(opts.preparedAt)}</li>` : ""}
  ${s.pages.some((p) => p.tree) ? "<li>Saved for later review: accessibility tree, image text, link names, and PDF text samples.</li>" : ""}
  ${s.evidenceDir ? `<li>Screenshots: ${escapeHtml(s.evidenceDir)}</li>` : ""}
</ul>
${summaryHtml(s)}
${decisionsHtml(opts.decisions)}
${opts.comparison ? comparisonHtml(opts.comparison) : ""}
${reviewHtml(s.review, s.reviewError)}

<h2>Sitewide findings (template)</h2>
${sitewide.length ? sitewide.map(findingHtml).join("") : "<p>None.</p>"}

<h2>Page content findings</h2>
${pageLevel.length ? pageLevel.map(findingHtml).join("") : "<p>None.</p>"}
${vendorHtml(sitewide)}
${pdfsHtml(s)}
${manualChecklistHtml()}
${skipped}
</main>
</body>
</html>
`;
}
