import type { ItemStatus, WorkItem } from "./contract.ts";
import type { FetchOne } from "./documents.ts";
import { appendItem } from "./items.ts";
import type { Storage } from "./storage.ts";
import type { FormSummary, Violation } from "./types.ts";
import { HAND_CHECK_CODES, formSignature } from "./webForms.ts";
import { rescanDocument } from "./workflow.ts";
import { groupMatches, groupWebFindings } from "./worklist.ts";
import type { SiteRecord } from "./sites.ts";

/** Most pages one re-check opens. */
export const MAX_RECHECK_PAGES = 5;

/** What a runner saw on one page: its violations for the asked rules, or why it could not look. */
export interface RecheckPage {
  url: string;
  violations?: Violation[];
  error?: string;
}

/** Opens each page and runs axe with only the given rules. Replaced in tests. */
export type RecheckRunner = (urls: string[], ruleIds: string[]) => Promise<RecheckPage[]>;

export type RecheckOutcome = "gone" | "still_there" | "could_not_check";

export interface RecheckResult {
  item: WorkItem;
  outcome: RecheckOutcome;
  /** One plain sentence. Also written to the item's history when something was checked. */
  text: string;
  /** The status the item should now have. */
  status: ItemStatus;
}

/** What a form runner saw on one page: the forms found there (with their issues), or why it could not look. */
export interface FormRecheckPage {
  url: string;
  forms?: FormSummary[];
  error?: string;
}

/** Opens each page and collects its forms. Replaced in tests. */
export type FormRunner = (urls: string[]) => Promise<FormRecheckPage[]>;

/** The real form runner: one browser for the whole re-check, closed at the end. */
export const playwrightFormRunner: FormRunner = async (urls) => {
  const [{ chromium }, { collectForms }, { USER_AGENT }] = await Promise.all([
    import("playwright"),
    import("./webForms.ts"),
    import("./robots.ts"),
  ]);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ userAgent: USER_AGENT });
    const page = await context.newPage();
    const out: FormRecheckPage[] = [];
    for (const url of urls) {
      try {
        const res = await page.goto(url, { waitUntil: "load", timeout: 30_000 });
        if (res && !res.ok()) {
          out.push({ url, error: `HTTP ${res.status()}` });
          continue;
        }
        out.push({ url, forms: await collectForms(page, url, await page.title()) });
      } catch (err) {
        out.push({ url, error: err instanceof Error ? err.message.split("\n")[0] : String(err) });
      }
    }
    return out;
  } finally {
    await browser.close();
  }
};

/** The real runner: one browser for the whole re-check, closed at the end. */
export const playwrightRunner: RecheckRunner = async (urls, ruleIds) => {
  const [{ chromium }, { default: AxeBuilder }, { toViolations }, { USER_AGENT }] = await Promise.all([
    import("playwright"),
    import("@axe-core/playwright"),
    import("./scan.ts"),
    import("./robots.ts"),
  ]);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ userAgent: USER_AGENT });
    const page = await context.newPage();
    const out: RecheckPage[] = [];
    for (const url of urls) {
      try {
        const res = await page.goto(url, { waitUntil: "load", timeout: 30_000 });
        if (res && !res.ok()) {
          out.push({ url, error: `HTTP ${res.status()}` });
          continue;
        }
        const results = await new AxeBuilder({ page }).withRules(ruleIds).analyze();
        out.push({ url, violations: await toViolations(page, results) });
      } catch (err) {
        out.push({ url, error: err instanceof Error ? err.message.split("\n")[0] : String(err) });
      }
    }
    return out;
  } finally {
    await browser.close();
  }
};

export interface RecheckDeps {
  runner?: RecheckRunner;
  /** Collects the forms on pages, for "form" items. */
  formRunner?: FormRunner;
  /** Downloads one PDF. Needed for PDF items; without it they cannot be checked. */
  fetchOne?: FetchOne;
  now?: () => Date;
  complianceDate?: string;
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const BROKEN = new Set(["scanned", "untagged", "incomplete", "encrypted", "unreadable"]);

/**
 * Re-run the test behind one item and move it: gone means verified; still there after "fixed" means back
 * to in progress. Writes a history line whenever something was actually checked. Returns the outcome
 * with the item as it was; the caller rebuilds the view to show the new state (see reportApi.ts).
 */
export async function recheckItem(
  storage: Storage,
  host: string,
  site: SiteRecord,
  item: WorkItem,
  deps: RecheckDeps = {},
): Promise<RecheckResult> {
  const now = (deps.now ?? (() => new Date()))();
  const date = now.toISOString().slice(0, 10);
  const done = async (outcome: RecheckOutcome, text: string, status: ItemStatus, record = true): Promise<RecheckResult> => {
    if (record) {
      await appendItem(storage, host, item.id, { by: "system", kind: "rescan", text }, now, { status, current: item.status });
    }
    return { item, outcome, text, status };
  };
  const gone = (text: string) => done("gone", text, item.status === "excluded" ? "excluded" : "verified");
  const still = (text: string) => {
    const back = item.status === "fixed";
    return done("still_there", back ? text + " Moved back to In progress." : text, back ? "in_progress" : item.status);
  };

  if (item.kind === "media") {
    return done("could_not_check", "Captions can only be checked by playing the video. Check it by hand, then mark it verified.", item.status, false);
  }

  if (item.kind === "pdf") {
    const files = item.pdf?.files ?? [];
    if (files.length !== 1) {
      return done("could_not_check", `This item groups ${plural(files.length, "file")}. Re-check them one at a time on the Documents tab.`, item.status, false);
    }
    const file = files[0];
    if (!file.documentId || !deps.fetchOne) {
      return done("could_not_check", "This file has not been saved for re-checking yet. Add it on the Documents tab first.", item.status, false);
    }
    const result = await rescanDocument(storage, file.documentId, deps.fetchOne, { now: () => now, complianceDate: deps.complianceDate });
    if (!result) return done("could_not_check", "The saved copy of this file could not be found.", item.status, false);
    if (result.outcome === "download_failed") {
      return done("could_not_check", `Could not download the file on ${date}: ${result.record.failure?.message ?? "the request failed"}.`, item.status);
    }
    if (result.outcome === "unchanged") return still(`Re-checked on ${date}: the file on the website has not changed.`);
    const hint = result.record.hint;
    if (hint && BROKEN.has(hint)) return still(`Re-checked on ${date}: a new version is up, but it still has the same kind of problem.`);
    if (file.hint === "verify") {
      return done("could_not_check", `Re-checked on ${date}: a new version is up. Tools cannot prove a tagged PDF is accessible, so check it by hand.`, item.status);
    }
    return gone(`Re-checked on ${date}: the new version is tagged with a title and language. Spot-check it with a screen reader.`);
  }

  if (item.kind === "form") {
    const saved = (item.forms ?? []).filter((f) => f.kind === "web");
    const code = saved[0]?.issues[0]?.code;
    if (!code) return done("could_not_check", "This item is not about a web form the scan can look at again. Check it by hand.", item.status, false);
    const sigs = new Set(saved.map((f) => formSignature(f)));
    const selectors = new Set(saved.map((f) => f.selector).filter(Boolean));
    const urls = item.pages.slice(0, MAX_RECHECK_PAGES);
    let seen: FormRecheckPage[];
    try {
      seen = await (deps.formRunner ?? playwrightFormRunner)(urls);
    } catch (err) {
      return done("could_not_check", `Could not open the pages to re-check: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}.`, item.status);
    }
    const checked = seen.filter((p) => p.forms);
    if (checked.length === 0) {
      const why = seen.find((p) => p.error)?.error;
      return done("could_not_check", `Could not open the pages to re-check on ${date}${why ? ": " + why : ""}.`, item.status);
    }
    // The same form is one with the same address and field names; failing that, the same place in the page.
    const matches = checked.map((p) => {
      const same = p.forms!.filter((f) => sigs.has(formSignature({ ...f, page: f.page ?? p.url })));
      return { url: p.url, forms: same.length ? same : p.forms!.filter((f) => f.selector && selectors.has(f.selector)) };
    });
    const found = matches.filter((m) => m.forms.length > 0);
    if (found.length === 0) {
      return done("could_not_check", `The form was not found on the pages checked on ${date}. It may have been changed or removed: run a new scan.`, item.status, false);
    }
    const scope =
      checked.length === item.pages.length
        ? `Re-checked ${plural(checked.length, "page")} on ${date}`
        : `Re-checked ${checked.length} of the ${plural(item.pages.length, "page")} on ${date}`;
    const stillOn = found.filter((m) => m.forms.some((f) => f.issues.some((i) => i.code === code)));
    if (stillOn.length === 0) return gone(`${scope}: the problem was not found.`);
    if (HAND_CHECK_CODES.has(code)) {
      return done("could_not_check", `${scope}: this is still on ${plural(stillOn.length, "page")}. Tools cannot tell whether it works well, so test it by hand, then mark it verified.`, item.status, false);
    }
    return still(`${scope}: still found on ${plural(stillOn.length, "page")}.`);
  }

  const findings = site.summary.findings ?? [];
  const group = groupWebFindings(findings).find((g) => g.id === item.id);
  if (!group) return done("could_not_check", "This item is not in the saved scan any more. Run a new scan.", item.status, false);
  const sitewideKeys = new Set(findings.filter((f) => f.scope === "sitewide").map((f) => f.key));
  const urls = item.pages.slice(0, MAX_RECHECK_PAGES);
  const runner = deps.runner ?? playwrightRunner;
  let pages: RecheckPage[];
  try {
    pages = await runner(urls, [group.ruleId]);
  } catch (err) {
    return done("could_not_check", `Could not open the pages to re-check: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}.`, item.status);
  }
  const checked = pages.filter((p) => p.violations);
  if (checked.length === 0) {
    const why = pages.find((p) => p.error)?.error;
    return done("could_not_check", `Could not open the pages to re-check on ${date}${why ? ": " + why : ""}.`, item.status);
  }
  const found = checked.filter((p) => p.violations!.some((v) => groupMatches(group, v, p.url, sitewideKeys)));
  const scope =
    checked.length === item.pages.length
      ? `Re-checked ${plural(checked.length, "page")} on ${date}`
      : `Re-checked ${checked.length} of the ${plural(item.pages.length, "page")} on ${date}`;
  if (found.length === 0) return gone(`${scope}: the problem was not found.`);
  return still(`${scope}: still found on ${plural(found.length, "page")}.`);
}
