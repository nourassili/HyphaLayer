import type { ItemExample, ItemOwner, UsedFor, WorkItem } from "./contract.ts";
import { FORM_COPY } from "./formCopy.ts";
import { shotUrl } from "./shots.ts";
import type { FormIssue, FormSummary, PageResult } from "./types.ts";
import { formSignature, isPaymentTool, wcagForIssue } from "./webForms.ts";
import { itemId, rankOf, unionUsedFor, usedForPage } from "./worklist.ts";

/*
 * Turns the forms on the scanned pages into worklist items: one item per issue code and form shape,
 * merged across the pages the same form appears on. Pure. worklist.ts imports this and this imports
 * helpers from worklist.ts; both only use each other inside functions, so the cycle is harmless.
 */

type Item = Omit<WorkItem, "status" | "history">;

interface PageInfoLike {
  page?: PageResult;
  usedFor: UsedFor[];
}

const MAX_EXAMPLES = 10;
const MAX_FORMS_ON_ITEM = 5;
/** A form on more than half of at least four pages comes from the site template. */
const MIN_PAGES_FOR_SITEWIDE = 4;

interface Entry {
  page: string;
  form: FormSummary;
  issue: FormIssue;
}

function snippet(form: FormSummary, issue: FormIssue): string {
  if (form.fieldCount === 0) return `<iframe src="${form.action ?? ""}"></iframe>`;
  const byName = new Map(form.fields.map((f) => [f.name, f]));
  const parts = issue.fields.slice(0, 3).map((n) => {
    const f = byName.get(n);
    return f ? `<${f.kind === "dropdown" ? "select" : "input"} name="${n}"${f.group ? ' data-group="' + f.group + '"' : ""}>` : n;
  });
  const head = `<form${form.action ? ` action="${form.action}"` : ""}>`;
  return [head, ...parts].join(" … ");
}

/** The kind of radio or checkbox groups an issue is about, for the title. */
function groupKind(form: FormSummary, issue: FormIssue): "radio" | "checkbox" | "both" {
  const kinds = new Set(form.fields.filter((f) => f.group && issue.fields.includes(f.group)).map((f) => f.kind));
  if (kinds.size === 1 && kinds.has("radio")) return "radio";
  if (kinds.size === 1 && kinds.has("checkbox")) return "checkbox";
  return "both";
}

function formName(form: FormSummary, pageTitle: string | undefined): string {
  return (form.name || pageTitle || "Form").replace(/\s+/g, " ").trim().slice(0, 80) || "Form";
}

function formUsedFor(entries: Entry[], pages: Map<string, PageInfoLike>): UsedFor[] {
  const lists: UsedFor[][] = [];
  for (const e of entries) {
    lists.push(pages.get(e.page)?.usedFor ?? usedForPage({ url: e.page }));
    let url = e.page;
    try {
      if (e.form.action) url = new URL(e.form.action, e.page).href;
    } catch {
      // keep the page address
    }
    // The form's own address and name are a signal of what it is for; they never change the rank.
    const own = usedForPage({ url, title: e.form.name ?? undefined });
    lists.push(own);
    if (isPaymentTool(e.form.thirdPartyHost)) lists.push(["payments"]);
  }
  return unionUsedFor(lists);
}

/**
 * Items for every form issue on the scanned pages. Informational issues (CAPTCHA, embedded tool,
 * multi-step, file upload) become items too, worded as "check by hand"; they stay open until a person
 * marks them verified. The owner is "content" even for an embedded tool: the site owner chose the
 * vendor. "template" when the same form is on most pages.
 */
export function formItems(scanned: PageResult[], pages: Map<string, PageInfoLike>): Item[] {
  const groups = new Map<string, Entry[]>();
  const pagesWithForm = new Map<string, Set<string>>();
  for (const p of scanned) {
    for (const form of p.forms ?? []) {
      if (form.kind !== "web") continue;
      const sig = formSignature(form);
      if (!pagesWithForm.has(sig)) pagesWithForm.set(sig, new Set());
      pagesWithForm.get(sig)!.add(p.url);
      for (const issue of form.issues ?? []) {
        const key = `${issue.code}\u0000${sig}`;
        groups.set(key, [...(groups.get(key) ?? []), { page: p.url, form: { ...form, page: form.page ?? p.url }, issue }]);
      }
    }
  }

  const out: Item[] = [];
  for (const [key, entries] of groups) {
    const [code, sig] = key.split("\u0000");
    const copy = FORM_COPY[code];
    if (!copy) continue;
    entries.sort((a, b) => a.page.localeCompare(b.page));
    const first = entries[0];
    const pageList = [...new Set(entries.map((e) => e.page))];
    const sitewide = scanned.length >= MIN_PAGES_FOR_SITEWIDE && (pagesWithForm.get(sig)?.size ?? 0) * 2 > scanned.length;
    const owner: ItemOwner = sitewide ? "template" : "content";
    const title = `${formName(first.form, pages.get(first.page)?.page?.title)}: ${copy.title(first.issue.count, {
      kind: code === "group-no-legend" ? groupKind(first.form, first.issue) : undefined,
      host: first.form.thirdPartyHost,
    })}`;

    let fixText = copy.fix;
    if (owner === "template") fixText += " This form is on most pages, so it is fixed once in the template or form component.";
    if (pageList.length > 1 && owner !== "template") fixText += ` The same form is on ${pageList.length} pages; fixing it once fixes them all.`;
    const fix: WorkItem["fix"] = { text: fixText };
    if (copy.before) fix.before = copy.before;
    if (copy.after) fix.after = copy.after;

    const examples: ItemExample[] = entries.slice(0, MAX_EXAMPLES).map((e) => {
      const info = pages.get(e.page)?.page;
      const ex: ItemExample = { page: e.page, target: e.form.selector ?? "form", html: snippet(e.form, e.issue) };
      if (info?.screenshotKey) {
        ex.screenshotUrl = shotUrl(info.screenshotKey);
        if (info.pageSize) ex.pageSize = info.pageSize;
      }
      return ex;
    });

    // One entry per page, each carrying only this item's issue, so the item says exactly what it is about.
    const forms: FormSummary[] = [];
    const seen = new Set<string>();
    for (const e of entries) {
      if (seen.has(e.page) || forms.length >= MAX_FORMS_ON_ITEM) continue;
      seen.add(e.page);
      forms.push({ ...e.form, issues: [e.issue] });
    }

    out.push({
      id: itemId("form", code, sig),
      kind: "form",
      title,
      severity: copy.severity,
      rank: rankOf(copy.severity),
      owner,
      usedFor: formUsedFor(entries, pages),
      count: entries.reduce((n, e) => n + e.issue.count, 0),
      pages: pageList,
      ruleIds: [],
      wcag: first.issue.wcag?.length ? first.issue.wcag : wcagForIssue(code),
      why: copy.why,
      fix,
      helpUrl: copy.helpUrl,
      examples,
      forms,
    });
  }
  return out;
}
