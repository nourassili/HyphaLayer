import { createHash } from "node:crypto";
import type { ItemExample, ItemOwner, ItemStatus, Rank, ReportView, UsedFor, WorkItem } from "./contract.ts";
import { ITEM_STATUS_LABELS, USED_FOR_LABELS } from "./contract.ts";
import { registrableDomain } from "./crawl.ts";
import { csvCell, documentId } from "./documents.ts";
import type { DocumentRecord } from "./documents.ts";
import { findingKey, normalizeTarget } from "./group.ts";
import type { ItemState } from "./items.ts";
import { pdfAction, pdfNextStep } from "./pdfActions.ts";
import { FALLBACK_FIX, FALLBACK_WHY, RULE_COPY, pdfFormCopy, pdfFormProblems, wcagFor } from "./ruleCopy.ts";
import { shotUrl } from "./shots.ts";
import { formItems } from "./webFormItems.ts";
import type { SiteRecord } from "./sites.ts";
import { DEFAULT_COMPLIANCE_DATE } from "./triage.ts";
import type { Finding, FormSummary, Impact, MediaEmbed, PageResult, PdfHint, PdfUse, Violation } from "./types.ts";

/*
 * Turns one saved site into the accessibility worklist: one row per thing to do, across web pages,
 * PDFs and media. Pure: no storage, no network. The caller reads item states and document records.
 */

const IMPACT_ORDER: Record<Impact, number> = { critical: 0, serious: 1, moderate: 2, minor: 3 };
const RANKS: Record<Impact, Rank> = { critical: "P1", serious: "P2", moderate: "P3", minor: "P4" };

/** Rank comes only from severity. */
export const rankOf = (impact: Impact): Rank => RANKS[impact];

export function highestImpact(impacts: Impact[]): Impact {
  return impacts.reduce<Impact>((best, i) => (IMPACT_ORDER[i] < IMPACT_ORDER[best] ? i : best), "minor");
}

/** 16 hex characters from the parts. The same parts always give the same id, scan after scan. */
export function itemId(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/* ---------- Used for ---------- */

/** Hosts of payment processors cities and firms send people to. Matched on the host and its parents. */
const PAYMENT_HOSTS = /(^|\.)(paymentus\.com|invoicecloud\.com|paystar\.io|municipay\.com|govpaynet\.com|govpay\.net|stripe\.com|paypal\.com|officialpayments\.com|xpress-pay\.com|xpressbillpay\.com|payit\.com|nicusa\.com|point-and-pay\.com|pointandpay\.net|ipayment\.info|forte\.net|tylertech\.com\/pay)$/;
const MEETING_HOSTS = /(^|\.)(civicclerk\.com|legistar\.com|granicus\.com|iqm2\.com|novusagenda\.com|primegov\.com|boarddocs\.com|agendacenter\.\w+)$/;

/** Words in a page address or title. Hyphens and slashes split words, so "pay-a-bill" has "pay". */
const PAYMENTS_WORDS = /\b(pay|payments?|paybill|billpay|bill-?pay|pay-?online|online-?payments?|epay|utility-?billing|checkout)\b/;
const APPLICATIONS_WORDS = /\b(apply|applications?|permits?|licen[cs]es?|licensing|register|registration|sign-?up|forms?|enroll(ment)?)\b/;
const MEETINGS_WORDS = /\b(meetings?|agendas?|minutes|council|agendacenter|civicclerk|legistar|granicus)\b/;
const CONTACT_WORDS = /\b(contact(-?us)?|report-?a|requests?|311|feedback|service-?requests?)\b/;

export interface PageSignals {
  url: string;
  title?: string;
  linkHosts?: string[];
}

function words(url: string, title?: string): string {
  let path = url;
  try {
    const u = new URL(url);
    path = decodeURIComponent(u.pathname + " " + u.search);
  } catch {
    // keep the raw text
  }
  // camelCase and underscores become separate words, so "PayBill" and "pay_bill" both read as "pay bill".
  const spaced = (path + " " + (title ?? "")).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
  return spaced.toLowerCase();
}

/**
 * What a page is used for, from its address, title and the hosts it links to. A filter, never the rank.
 * `ignoreHosts` holds hosts linked from most pages (the site menu), which say nothing about one page.
 */
export function usedForPage(p: PageSignals, ignoreHosts: ReadonlySet<string> = new Set()): UsedFor[] {
  const text = words(p.url, p.title);
  const hosts = (p.linkHosts ?? []).filter((h) => !ignoreHosts.has(h));
  const out = new Set<UsedFor>();
  if (PAYMENTS_WORDS.test(text) || hosts.some((h) => PAYMENT_HOSTS.test(h))) out.add("payments");
  if (APPLICATIONS_WORDS.test(text)) out.add("applications");
  if (MEETINGS_WORDS.test(text) || hosts.some((h) => MEETING_HOSTS.test(h))) out.add("meetings");
  if (CONTACT_WORDS.test(text)) out.add("contact");
  return out.size ? [...out] : ["general"];
}

/** Union over pages, in the fixed order. "general" only when nothing more specific was found. */
export function unionUsedFor(lists: UsedFor[][]): UsedFor[] {
  const all = new Set(lists.flat());
  if (all.size > 1) all.delete("general");
  if (all.size === 0) all.add("general");
  return (Object.keys(USED_FOR_LABELS) as UsedFor[]).filter((u) => all.has(u));
}

/**
 * Hosts linked from more than half the pages (when there are at least four): these come from the site's
 * menu or footer, so a "Pay a bill" link in the footer does not make every page a payments page.
 */
export function sitewideHosts(pages: Pick<PageResult, "linkHosts">[]): Set<string> {
  const out = new Set<string>();
  if (pages.length < 4) return out;
  const counts = new Map<string, number>();
  for (const p of pages) for (const h of new Set(p.linkHosts ?? [])) counts.set(h, (counts.get(h) ?? 0) + 1);
  for (const [h, n] of counts) if (n * 2 > pages.length) out.add(h);
  return out;
}

/* ---------- Web items ---------- */

/** Rules whose page-content findings are usually one stylesheet rule, so they merge into one item. */
export const CONTENT_MERGE_RULES: ReadonlySet<string> = new Set(["link-in-text-block", "color-contrast"]);

/** Drop trailing digits from ids in a selector: "#lib-1 > a" and "#lib-3 > a" both become "#lib- > a". */
export function dropIdDigits(selector: string): string {
  return selector.replace(/#([A-Za-z_-][\w-]*?)\d+(?=$|[^\w-])/g, "#$1");
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * True when the element is inside a frame from another site. A frame on another host of the same site
 * (video.city.gov inside www.city.gov) is still the site owner's own.
 */
export function isThirdPartyFrame(frameOrigin: string | undefined, pageUrl: string): boolean {
  if (!frameOrigin) return false;
  const page = originOf(pageUrl);
  if (!page || page === frameOrigin) return false;
  try {
    return registrableDomain(new URL(frameOrigin).hostname) !== registrableDomain(new URL(page).hostname);
  } catch {
    return false;
  }
}

function thirdPartyOf(f: Finding): string | null {
  const ex = f.examples.find((e) => isThirdPartyFrame(e.frameOrigin, e.page));
  if (ex) return ex.frameOrigin!;
  if (f.frameOrigin && isThirdPartyFrame(f.frameOrigin, f.pages[0] ?? "")) return f.frameOrigin;
  return null;
}

/** A set of findings that are one fix. */
export interface WebGroup {
  id: string;
  /** "rule": every page-content finding of one rule. "same": findings equal once id digits are dropped. */
  kind: "rule" | "same";
  ruleId: string;
  findings: Finding[];
  /** Origin of the third-party frame the problem sits in, when it does. */
  thirdParty: string | null;
  /** The selector shared by a "same" group, with id digits dropped. */
  selector: string;
}

/**
 * Merge findings that are one fix:
 *  (a) same rule, same pages, and the same selector once trailing digits in ids are dropped;
 *  (b) every page-content (not sitewide) link-in-text-block finding is one item, and likewise
 *      color-contrast: "likely one stylesheet rule". Third-party findings are never merged this way.
 */
export function groupWebFindings(findings: Finding[]): WebGroup[] {
  const groups = new Map<string, WebGroup>();
  for (const f of findings) {
    const thirdParty = thirdPartyOf(f);
    const selector = dropIdDigits(normalizeTarget(f.target));
    const byRule = f.scope === "page" && !thirdParty && CONTENT_MERGE_RULES.has(f.ruleId);
    const key = byRule
      ? `rule\u0000${f.ruleId}`
      : `same\u0000${f.ruleId}\u0000${[...f.pages].sort().join(" ")}\u0000${selector}\u0000${thirdParty ?? ""}`;
    let g = groups.get(key);
    if (!g) {
      g = { id: "", kind: byRule ? "rule" : "same", ruleId: f.ruleId, findings: [], thirdParty, selector };
      groups.set(key, g);
    }
    g.findings.push(f);
  }
  for (const g of groups.values()) {
    // A rule group is the same item however many sub-groups it has. A "same" group keeps the id of its
    // smallest finding key, so an item that gains or loses a look-alike keeps its status.
    g.id = g.kind === "rule" ? itemId("web-rule", g.ruleId) : itemId("web", g.findings.map((f) => f.key).sort()[0]);
  }
  return [...groups.values()];
}

/** Does a violation from a re-check belong to this group? Uses the same keys as the scan. */
export function groupMatches(g: WebGroup, v: Violation, pageUrl: string, sitewideKeys: ReadonlySet<string>): boolean {
  if (v.ruleId !== g.ruleId) return false;
  const key = findingKey(v);
  if (g.kind === "rule") {
    // Any page-content instance of the rule counts, but not the template's own or a third party's.
    return !sitewideKeys.has(key) && !isThirdPartyFrame(v.frameOrigin, pageUrl);
  }
  if (g.findings.some((f) => f.key === key)) return true;
  return dropIdDigits(normalizeTarget(v.target)) === g.selector;
}

const MAX_EXAMPLES = 10;

interface PageInfo {
  page?: PageResult;
  usedFor: UsedFor[];
}

function exampleFor(ex: { page: string; target: string; html: string; box?: ItemExample["box"] }, pages: Map<string, PageInfo>): ItemExample {
  const page = pages.get(ex.page)?.page;
  const out: ItemExample = { page: ex.page, target: ex.target, html: ex.html };
  if (page?.screenshotKey) {
    out.screenshotUrl = shotUrl(page.screenshotKey);
    if (page.pageSize) out.pageSize = page.pageSize;
    if (ex.box) out.box = ex.box;
  }
  return out;
}

/** Examples taken in turns from each finding, so every merged sub-group is shown. */
function roundRobinExamples(findings: Finding[], pages: Map<string, PageInfo>): ItemExample[] {
  const out: ItemExample[] = [];
  for (let i = 0; out.length < MAX_EXAMPLES; i++) {
    let added = false;
    for (const f of findings) {
      const ex = f.examples[i];
      if (!ex) continue;
      added = true;
      out.push(exampleFor(ex, pages));
      if (out.length >= MAX_EXAMPLES) break;
    }
    if (!added) break;
  }
  return out;
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

function hostOf(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}

export function webItem(g: WebGroup, pages: Map<string, PageInfo>): Omit<WorkItem, "status" | "history"> {
  const findings = [...g.findings].sort((a, b) => IMPACT_ORDER[a.impact] - IMPACT_ORDER[b.impact] || b.instances - a.instances);
  const first = findings[0];
  const copy = RULE_COPY[g.ruleId];
  const owner: ItemOwner = g.thirdParty ? "third-party" : findings.some((f) => f.scope === "sitewide") ? "template" : "content";
  const pageList = [...new Set(findings.flatMap((f) => f.pages))];
  const count = findings.reduce((n, f) => n + f.instances, 0);

  let fixText = copy?.fix ?? FALLBACK_FIX;
  if (g.kind === "rule" && findings.length > 1) {
    fixText += ` The scan found ${plural(findings.length, "group")} of elements on ${plural(pageList.length, "page")}; fixing the shared style should clear them together.`;
  }
  if (owner === "template") fixText += " This sits in the site template, so it is fixed once for every page, possibly by the web vendor.";
  if (g.thirdParty) {
    fixText = `This is inside a player or widget from ${hostOf(g.thirdParty)}. The site owner cannot change that code: ask the vendor, or choose an embed that passes. It is not counted in the totals.`;
  }
  const fix: WorkItem["fix"] = { text: fixText };
  if (copy?.before && !g.thirdParty) fix.before = copy.before;
  if (copy?.after && !g.thirdParty) fix.after = copy.after;

  return {
    id: g.id,
    kind: "web",
    title: copy?.title ?? first.help,
    severity: highestImpact(findings.map((f) => f.impact)),
    rank: rankOf(highestImpact(findings.map((f) => f.impact))),
    owner,
    usedFor: unionUsedFor(pageList.map((u) => pages.get(u)?.usedFor ?? usedForPage({ url: u }))),
    count,
    pages: pageList,
    ruleIds: [g.ruleId],
    wcag: wcagFor(g.ruleId),
    why: copy?.why ?? FALLBACK_WHY,
    fix,
    helpUrl: first.helpUrl,
    examples: roundRobinExamples(findings, pages),
  };
}

/* ---------- PDF items ---------- */

export interface PdfFile {
  url: string;
  hint: PdfHint;
  use?: PdfUse;
  pages?: number;
  archiveCandidate?: boolean;
  form?: FormSummary;
  linkedFrom: string[];
}

/**
 * Every PDF the worklist knows about: the scan's results, updated by the document records (a re-scan
 * of a file changes its record, and the worklist should show that). Records only count for links the
 * site has.
 */
export function pdfFiles(site: SiteRecord, documents: DocumentRecord[] = []): PdfFile[] {
  const byUrl = new Map<string, PdfFile>();
  for (const p of site.summary.pdfs ?? []) {
    byUrl.set(p.url, { url: p.url, hint: p.hint, use: p.use, pages: p.pages, archiveCandidate: p.archiveCandidate, form: p.form, linkedFrom: p.linkedFrom ?? [] });
  }
  const known = new Set([...(site.summary.pdfLinks ?? []), ...byUrl.keys()]);
  for (const r of documents) {
    if (!known.has(r.url) || !r.hint) continue;
    const prev = byUrl.get(r.url);
    byUrl.set(r.url, {
      url: r.url,
      hint: r.hint,
      use: r.use ?? prev?.use,
      pages: r.pages ?? prev?.pages,
      archiveCandidate: r.analysis?.archiveCandidate ?? prev?.archiveCandidate,
      form: r.analysis?.form ?? prev?.form,
      linkedFrom: prev?.linkedFrom?.length ? prev.linkedFrom : r.foundOn ?? [],
    });
  }
  return [...byUrl.values()].sort((a, b) => a.url.localeCompare(b.url));
}

/** "in-use" files are one item each; archive candidates group by folder; unreadable files group together. */
export function pdfBucket(f: PdfFile): "single" | "archive" | "unreadable" {
  if (f.hint === "unreadable") return "unreadable";
  if (pdfAction(f) === "archive-review") return "archive";
  return "single";
}

/** Our call, since axe has none for PDFs. */
export function pdfSeverity(bucket: "single" | "archive" | "unreadable", hint: PdfHint): Impact {
  if (bucket === "archive") return "minor";
  if (bucket === "unreadable") return "moderate";
  if (hint === "scanned" || hint === "untagged" || hint === "encrypted") return "critical";
  if (hint === "incomplete") return "serious";
  return "moderate";
}

/**
 * A file still used to reach a service with unlabeled fields blocks that service for screen reader users,
 * even when it is tagged. Other form problems on such a file are at least serious. Files not in use keep
 * the usual severity.
 */
export function formSeverity(base: Impact, form: FormSummary | undefined, inUse: boolean): Impact {
  const problems = pdfFormProblems(form);
  if (!inUse || problems.length === 0) return base;
  return highestImpact([base, problems.some((i) => i.code === "no-label") ? "critical" : "serious"]);
}

/**
 * The folder a PDF sits in, for grouping archive candidates. Trailing all-number folders are dropped,
 * so CivicPlus "/DocumentCenter/View/123/Budget" and WordPress "/uploads/2021/05/" group sensibly.
 */
export function pdfFolder(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    parts.pop();
    while (parts.length && /^\d+$/.test(parts[parts.length - 1])) parts.pop();
    return u.origin + "/" + parts.map((p) => p + "/").join("");
  } catch {
    return url;
  }
}

function fileName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? url);
  } catch {
    return url;
  }
}

function pathOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return url;
  }
}

const PDF_WCAG: Record<PdfHint, string[]> = {
  scanned: ["1.1.1", "1.3.1"],
  untagged: ["1.3.1", "1.3.2"],
  incomplete: ["2.4.2", "3.1.1"],
  verify: ["1.3.1"],
  encrypted: [],
  unreadable: [],
};

const PDF_COPY: Record<Exclude<PdfHint, "unreadable">, { title: string; why: string }> = {
  scanned: {
    title: "Scanned PDF with no readable text",
    why: "It is a picture of a page. Screen reader users get nothing, and nobody can search it or enlarge the text cleanly.",
  },
  untagged: {
    title: "PDF has no tags",
    why: "Without tags a screen reader cannot tell headings, lists and tables apart, and may read the text out of order.",
  },
  incomplete: {
    title: "PDF is missing its title or language",
    why: "Screen readers announce the file name instead of a title, and may read the text in the wrong voice.",
  },
  encrypted: {
    title: "PDF is locked, so it cannot be checked",
    why: "Locked files can block screen readers and stop us from checking the file at all.",
  },
  verify: {
    title: "Tagged PDF needs a check by hand",
    why: "The file is tagged and has a title and language, but tools cannot prove the reading order, headings and alt text are right.",
  },
};

function pdfUsedFor(files: PdfFile[], pages: Map<string, PageInfo>): UsedFor[] {
  const lists: UsedFor[][] = [];
  for (const f of files) {
    for (const p of f.linkedFrom) lists.push(pages.get(p)?.usedFor ?? usedForPage({ url: p }));
    lists.push(usedForPage({ url: f.url }));
  }
  return unionUsedFor(lists);
}

export function pdfItems(files: PdfFile[], pages: Map<string, PageInfo>, documents: DocumentRecord[] = []): Omit<WorkItem, "status" | "history">[] {
  const hasRecord = new Set(documents.map((d) => d.url));
  const entry = (f: PdfFile) => {
    const e: NonNullable<WorkItem["pdf"]>["files"][number] = { url: f.url, hint: f.hint };
    if (f.use) e.use = f.use;
    if (f.pages !== undefined) e.pages = f.pages;
    if (hasRecord.has(f.url)) e.documentId = documentId(f.url);
    return e;
  };
  const base = (files: PdfFile[]) => ({
    kind: "pdf" as const,
    owner: "content" as const,
    usedFor: pdfUsedFor(files, pages),
    count: files.length,
    pages: [...new Set(files.flatMap((f) => f.linkedFrom))],
    ruleIds: [],
    examples: [],
  });

  const items: Omit<WorkItem, "status" | "history">[] = [];
  const folders = new Map<string, PdfFile[]>();
  const unreadable: PdfFile[] = [];

  for (const f of files) {
    const bucket = pdfBucket(f);
    if (bucket === "unreadable") unreadable.push(f);
    else if (bucket === "archive") folders.set(pdfFolder(f.url), [...(folders.get(pdfFolder(f.url)) ?? []), f]);
    else {
      const copy = PDF_COPY[f.hint as Exclude<PdfHint, "unreadable">];
      const severity = pdfSeverity("single", f.hint);
      const nextStep = pdfNextStep(f);
      const inUse = f.use === "in-use";
      const formCopy = f.form ? pdfFormCopy(f.form, fileName(f.url), inUse) : null;
      const item: Omit<WorkItem, "status" | "history"> = {
        ...base([f]),
        id: itemId("pdf", f.url),
        title: `${copy.title}: ${fileName(f.url)}`,
        severity,
        rank: rankOf(severity),
        wcag: PDF_WCAG[f.hint],
        why: copy.why + (inUse ? " It looks like it is still used to reach a service." : ""),
        fix: { text: nextStep },
        pdf: { files: [entry(f)], nextStep },
      };
      if (f.form) {
        item.forms = [f.form];
        if (formCopy) {
          item.title = formCopy.title;
          item.severity = formSeverity(severity, f.form, inUse);
          item.rank = rankOf(item.severity);
          item.wcag = [...new Set([...item.wcag, ...formCopy.wcag])];
          item.why = `${formCopy.why} ${copy.why}` + (inUse ? " It looks like it is still used to reach a service." : "");
          item.fix = { text: `${formCopy.fix} Also: ${nextStep}` };
        } else if (f.form.issues.some((i) => i.code === "fillable-missing")) {
          item.why += " It looks like a form but has no fillable fields, so people have to print it and write by hand. Ask the owner whether a fillable or web version is needed.";
        }
      }
      items.push(item);
    }
  }

  for (const [folder, group] of [...folders].sort(([a], [b]) => a.localeCompare(b))) {
    const nextStep = pdfNextStep(group[0]);
    items.push({
      ...base(group),
      id: itemId("pdf-folder", folder),
      title: `${plural(group.length, "older PDF")} in ${pathOf(folder)} may be archive ${group.length === 1 ? "candidate" : "candidates"}`,
      severity: "minor",
      rank: "P4",
      wcag: [],
      why: "Older files that nobody needs to reach a service may fall under the pre-existing documents exception. Each still needs a decision, and a file that is still in use has to be fixed.",
      fix: { text: nextStep + " Moving them to an archive page that says how to ask for an accessible copy is a common choice." },
      pdf: { files: group.map(entry), nextStep },
    });
  }

  if (unreadable.length) {
    const nextStep = pdfNextStep(unreadable[0]);
    items.push({
      ...base(unreadable),
      id: itemId("pdf-unreadable"),
      title: `${plural(unreadable.length, "PDF")} could not be downloaded or read`,
      severity: "moderate",
      rank: "P3",
      wcag: [],
      why: "These files were not checked. Broken links also stop everyone from getting the document.",
      fix: { text: nextStep },
      pdf: { files: unreadable.map(entry), nextStep },
    });
  }
  return items;
}

/* ---------- Media items ---------- */

export function mediaItem(page: PageResult, info: PageInfo): Omit<WorkItem, "status" | "history"> | null {
  const media = page.media ?? [];
  if (media.length === 0) return null;
  const uncaptioned = media.filter((m) => m.captions === "none");
  const hasAudio = media.some((m) => m.kind === "audio" || /soundcloud|spotify/i.test(m.provider));
  const title = uncaptioned.length
    ? `${uncaptioned.length === 1 ? "A video or audio file" : `${uncaptioned.length} video or audio files`} on this page ${uncaptioned.length === 1 ? "has" : "have"} no captions`
    : media.every((m) => m.captions === "present")
      ? "Check that the captions on this page's video are accurate"
      : `${media.length === 1 ? "A video player" : `${media.length} video players`} on this page ${media.length === 1 ? "needs" : "need"} a captions check`;
  const examples: ItemExample[] = media.slice(0, MAX_EXAMPLES).map((m) =>
    exampleFor({ page: page.url, target: m.kind, html: embedHtml(m) }, new Map([[page.url, info]])),
  );
  return {
    id: itemId(page.url, "media"),
    kind: "media",
    title,
    severity: "serious",
    rank: "P2",
    owner: "content",
    usedFor: info.usedFor,
    count: media.length,
    pages: [page.url],
    ruleIds: [],
    wcag: hasAudio ? ["1.2.1", "1.2.2", "1.2.5"] : ["1.2.2", "1.2.5"],
    why: "People who are Deaf or hard of hearing need accurate captions to follow what is said. People who are blind need what is only shown on screen described.",
    fix: {
      text:
        "Play each video and check it has accurate captions. Automatic captions do not count until a person has corrected them. " +
        "Where important things are only shown, not said, add audio description or a text version. For hosted players, upload the captions to the video service.",
    },
    examples,
    media: {
      embeds: media.map((m) => ({ page: page.url, src: m.src, provider: m.provider, title: m.title, captions: m.captions })),
    },
  };
}

function embedHtml(m: MediaEmbed): string {
  const title = m.title ? ` title="${m.title.replace(/"/g, "&quot;")}"` : "";
  if (m.kind === "iframe") return `<iframe src="${m.src}"${title}></iframe>`;
  return `<${m.kind} src="${m.src}"${title}>${m.captions === "present" ? '<track kind="captions">' : ""}</${m.kind}>`;
}

/* ---------- The whole view ---------- */

export interface BuildOptions {
  /** Saved states by item id (see items.ts). */
  states?: ReadonlyMap<string, ItemState>;
  /** Document records, so PDF items can link to them and show re-scan results. */
  documents?: DocumentRecord[];
}

function pageInfos(site: SiteRecord): Map<string, PageInfo> {
  const pages = site.summary.pages ?? [];
  const ignore = sitewideHosts(pages);
  return new Map(pages.map((p) => [p.url, { page: p, usedFor: usedForPage(p, ignore) }]));
}

const KIND_ORDER = { web: 0, form: 1, pdf: 2, media: 3 } as const;

export function sortItems(items: WorkItem[]): WorkItem[] {
  return items.sort(
    (a, b) =>
      Number(a.status === "excluded") - Number(b.status === "excluded") ||
      a.rank.localeCompare(b.rank) ||
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      b.count - a.count ||
      a.title.localeCompare(b.title) ||
      a.id.localeCompare(b.id),
  );
}

/** Every item with its saved status and history laid over it. Third-party items start as not counted. */
export function buildReportView(site: SiteRecord, opts: BuildOptions = {}): ReportView {
  const s = site.summary;
  const pages = pageInfos(site);
  const states = opts.states ?? new Map<string, ItemState>();
  const documents = opts.documents ?? [];

  const raw = [
    ...groupWebFindings(s.findings ?? []).map((g) => webItem(g, pages)),
    ...formItems(s.pages ?? [], pages),
    ...pdfItems(pdfFiles(site, documents), pages, documents),
    ...(s.pages ?? []).map((p) => mediaItem(p, pages.get(p.url)!)).filter((i): i is NonNullable<typeof i> => i !== null),
  ];

  const items: WorkItem[] = raw.map((item) => {
    const state = states.get(item.id);
    const fallback: ItemStatus = item.owner === "third-party" ? "excluded" : "open";
    return { ...item, status: state?.status ?? fallback, history: state?.history ?? [] };
  });

  const files = pdfFiles(site, documents);
  return {
    site: {
      startUrl: s.startUrl ?? site.startUrl,
      scannedAt: s.scannedAt ?? site.scannedAt,
      platform: s.platform ?? null,
      complianceDate: site.complianceDate ?? s.complianceDate ?? DEFAULT_COMPLIANCE_DATE,
    },
    coverage: {
      pagesScanned: (s.pages ?? []).length,
      pagesNotScanned: s.unscanned ?? 0,
      pdfsFound: (s.pdfLinks ?? []).length,
      pdfsAnalyzed: files.filter((f) => f.hint !== "unreadable").length,
      skipped: (s.skipped ?? []).map((k) => ({ url: k.url, reason: k.reason })),
      ...(s.stoppedBy ? { stoppedBy: s.stoppedBy } : {}),
    },
    items: sortItems(items),
  };
}

/**
 * Item ids the new scan could have found again: web and media items with a page the scan looked at,
 * and PDF items whose files were all checked again or whose linking pages were all scanned (a file
 * taken off those pages is gone). Used to keep a smaller scan from verifying everything it skipped.
 */
export function recheckedBy(next: SiteRecord, items: Pick<WorkItem, "id" | "kind" | "pages" | "pdf">[], documents: DocumentRecord[] = []): Set<string> {
  const scanned = new Set((next.summary.pages ?? []).map((p) => p.url));
  const checkedFiles = new Set(pdfFiles(next, documents).map((f) => f.url));
  const out = new Set<string>();
  for (const item of items) {
    if (item.kind === "pdf") {
      const filesChecked = !!item.pdf?.files.every((f) => checkedFiles.has(f.url));
      const pagesScanned = item.pages.length > 0 && item.pages.every((p) => scanned.has(p));
      if (filesChecked || pagesScanned) out.add(item.id);
    } else if (item.pages.some((p) => scanned.has(p))) {
      out.add(item.id);
    }
  }
  return out;
}

/* ---------- CSV ---------- */

/** The worklist as a spreadsheet: one line per item. */
export function worklistToCsv(items: WorkItem[]): string {
  const header = ["rank", "severity", "kind", "title", "status", "owner", "used for", "count", "pages", "wcag", "fix", "id"];
  const lines = [header.join(",")];
  for (const i of items) {
    lines.push(
      [
        i.rank,
        i.severity,
        i.kind,
        i.title,
        ITEM_STATUS_LABELS[i.status] ?? i.status,
        i.owner,
        i.usedFor.map((u) => USED_FOR_LABELS[u] ?? u).join("; "),
        i.count,
        i.pages.join(" "),
        i.wcag.join("; "),
        i.fix.text,
        i.id,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
}
