import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { crawl } from "../src/crawl.ts";
import type { WorkItem } from "../src/contract.ts";
import { groupFindings } from "../src/group.ts";
import { recheckItem } from "../src/recheck.ts";
import type { FormRunner } from "../src/recheck.ts";
import { forReport, readSite, saveSite, siteKey } from "../src/sites.ts";
import type { SiteRecord } from "../src/sites.ts";
import { MemoryStorage } from "../src/storage.ts";
import type { FormFieldInfo, FormSummary, PageResult, ScanSummary } from "../src/types.ts";
import { buildForms, formIssues, formSignature, formToolProvider, personalDataToken, validAutocomplete } from "../src/webForms.ts";
import type { RawField, RawForm } from "../src/webForms.ts";
import { buildReportView } from "../src/worklist.ts";

/* ---------- Pure issue logic ---------- */

function field(extra: Partial<RawField> = {}): RawField {
  return {
    name: "f",
    tag: "input",
    type: "text",
    kind: "text",
    label: "Field",
    labelSource: "label",
    labelRaw: "Field",
    placeholder: null,
    required: false,
    autocomplete: null,
    tabindex: null,
    selector: "#f",
    ariaInvalid: false,
    errorLinked: false,
    ...extra,
  };
}

function form(fields: RawField[], extra: Partial<RawForm> = {}): RawForm {
  return {
    tag: "form",
    selector: "#form",
    action: "/send",
    actionResolved: "https://city.test/send",
    name: "Test form",
    fields,
    fieldsTotal: fields.length,
    hasSubmit: true,
    multiStep: false,
    errors: [],
    captcha: null,
    positiveTabindex: [],
    ...extra,
  };
}

const codes = (f: RawForm) => formIssues(f).map((i) => i.code);
const radio = (name: string, id: string, labeled = false) =>
  field({ name, type: "radio", kind: "radio", label: id, labelRaw: id, group: name, groupLabeled: labeled, selector: "#" + id });

test("group-no-legend fires for radio and checkbox groups without a legend or named group, not with one", () => {
  assert.deepEqual(codes(form([radio("who", "a"), radio("who", "b")])), ["group-no-legend"]);
  assert.deepEqual(codes(form([radio("who", "a", true), radio("who", "b", true)])), []);
  const single = [radio("agree", "x")];
  single[0].group = undefined;
  assert.deepEqual(codes(form(single)), [], "a lone radio or checkbox is not a group");
  const boxes = ["a", "b", "c"].map((id) => field({ name: "t" + id, type: "checkbox", kind: "checkbox", group: "checkboxes-1", groupLabeled: false, selector: "#" + id }));
  const issue = formIssues(form(boxes)).find((i) => i.code === "group-no-legend")!;
  assert.equal(issue.count, 1);
  assert.deepEqual(issue.fields, ["checkboxes-1"]);
});

test("placeholder-only fires on placeholder labels, never on fields with no name at all (axe reports those)", () => {
  assert.deepEqual(codes(form([field({ labelSource: "placeholder", label: "Notes", labelRaw: "" })])), ["placeholder-only"]);
  assert.deepEqual(codes(form([field({ labelSource: "none", label: null, labelRaw: "" })])), []);
  assert.deepEqual(codes(form([field({ labelSource: "aria-label" })])), []);
});

test("required-not-programmatic fires on an asterisk or the word required without the attribute", () => {
  assert.deepEqual(codes(form([field({ labelRaw: "Parcel *" })])), ["required-not-programmatic"]);
  assert.deepEqual(codes(form([field({ labelRaw: "Email (required)" })])), ["required-not-programmatic"]);
  assert.deepEqual(codes(form([field({ labelRaw: "Parcel *", required: true })])), []);
  assert.deepEqual(codes(form([field({ labelRaw: "Parcel" })])), []);
});

test("no-autocomplete fires on personal-data fields only, and 'off' does not count", () => {
  assert.deepEqual(codes(form([field({ label: "Email", labelRaw: "Email", name: "email" })])), ["no-autocomplete"]);
  assert.deepEqual(codes(form([field({ label: "Phone", labelRaw: "Phone", autocomplete: "off" })])), ["no-autocomplete"]);
  assert.deepEqual(codes(form([field({ label: "Email", labelRaw: "Email", autocomplete: "email" })])), []);
  assert.deepEqual(codes(form([field({ label: "Project name", labelRaw: "Project name" })])), [], "not about the user");
  assert.deepEqual(codes(form([field({ label: "Property address", labelRaw: "Property address" })])), []);
  assert.equal(personalDataToken(field({ label: "ZIP code" })), "postal-code");
  assert.equal(personalDataToken(field({ label: "Date of birth" })), "bday");
  assert.equal(personalDataToken(field({ label: "Card number" })), "cc-number");
  assert.equal(personalDataToken(field({ label: "Comments" })), null);
  assert.equal(validAutocomplete("section-a shipping postal-code"), true);
  assert.equal(validAutocomplete("on"), false);
});

test("error-not-linked fires for visible errors no field points at, and for aria-invalid fields with no message", () => {
  const err = { text: "Enter a phone number", selector: ".error", referenced: false, isSummary: false };
  assert.deepEqual(codes(form([field()], { errors: [err] })), ["error-not-linked"]);
  assert.deepEqual(codes(form([field()], { errors: [{ ...err, referenced: true }] })), []);
  assert.deepEqual(codes(form([field()], { errors: [{ ...err, isSummary: true }] })), [], "an error summary links to the fields");
  assert.deepEqual(codes(form([field({ ariaInvalid: true })])), ["error-not-linked"]);
  assert.deepEqual(codes(form([field({ ariaInvalid: true, errorLinked: true })])), []);
  assert.deepEqual(codes(form([field()])), [], "an empty form with no error text yields no issue");
});

test("no-submit fires on a form with several fields and no button, not on a one-field search or a multi-step form", () => {
  assert.deepEqual(codes(form([field(), field({ name: "g" })], { hasSubmit: false })), ["no-submit"]);
  assert.deepEqual(codes(form([field()], { hasSubmit: false })), [], "Enter submits a single text field");
  assert.deepEqual(codes(form([field(), field({ name: "g" })], { hasSubmit: true })), []);
  assert.deepEqual(codes(form([field(), field({ name: "g" })], { hasSubmit: false, multiStep: true })), ["multi-step"]);
  assert.deepEqual(codes(form([field(), field({ name: "g" })], { hasSubmit: false, tag: "group" })), [], "a group is only found when it has a button");
});

test("positive-tabindex, captcha, multi-step and file-upload", () => {
  assert.deepEqual(codes(form([field({ tabindex: 2 })])), ["positive-tabindex"]);
  assert.deepEqual(codes(form([field({ tabindex: 0 })])), []);
  assert.deepEqual(codes(form([field()], { positiveTabindex: ["next"] })), ["positive-tabindex"]);
  assert.deepEqual(codes(form([field()], { captcha: "hCaptcha" })), ["captcha"]);
  assert.deepEqual(codes(form([field()], { multiStep: true })), ["multi-step"]);
  const up = formIssues(form([field({ name: "plans", type: "file", kind: "file" })]));
  assert.deepEqual(up.map((i) => i.code), ["file-upload"]);
  assert.deepEqual(up[0].fields, ["plans"]);
});

test("issue field lists are capped at 8 and carry WCAG criteria", () => {
  const many = Array.from({ length: 12 }, (_, i) => field({ name: "p" + i, labelSource: "placeholder", labelRaw: "" }));
  const issue = formIssues(form(many)).find((i) => i.code === "placeholder-only")!;
  assert.equal(issue.count, 12);
  assert.equal(issue.fields.length, 8);
  assert.deepEqual(issue.wcag, ["3.3.2", "1.3.1"]);
});

test("known form tools are recognised by host (and path for Google Forms); off-site actions are marked", () => {
  assert.equal(formToolProvider("https://form.typeform.com/to/x")?.name, "Typeform");
  assert.equal(formToolProvider("https://docs.google.com/forms/d/e/1/viewform")?.name, "Google Forms");
  assert.equal(formToolProvider("https://docs.google.com/document/d/1"), null);
  assert.equal(formToolProvider("https://forms.gle/abc")?.name, "Google Forms");
  assert.equal(formToolProvider("https://city.paymentus.com/x")?.payment, true);
  assert.equal(formToolProvider("https://www.youtube.com/embed/x"), null);

  const raw = { forms: [form([field()], { action: "https://news.mailer.example/join", actionResolved: "https://news.mailer.example/join" })], iframes: [] };
  assert.equal(buildForms(raw, "https://city.test/a")[0].thirdPartyHost, "news.mailer.example");
  const same = { forms: [form([field()], { actionResolved: "https://www.city.test/send" })], iframes: [] };
  assert.equal(buildForms(same, "https://city.test/a")[0].thirdPartyHost, null);
});

test("an embedded form tool becomes a summary with no fields and a third-party-form issue", () => {
  const out = buildForms(
    {
      forms: [],
      iframes: [
        { src: "https://form.jotform.com/1", title: "Pickup", selector: "iframe", name: null },
        { src: "https://www.youtube.com/embed/x", title: null, selector: "iframe:nth-of-type(2)", name: null },
      ],
    },
    "https://city.test/a",
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].fieldCount, 0);
  assert.equal(out[0].thirdPartyHost, "JotForm");
  assert.deepEqual(out[0].issues.map((i) => i.code), ["third-party-form"]);
});

/* ---------- The browser collection, on fixture pages ---------- */

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "forms");
let server: Server;
let baseUrl: string;
const scanned: Record<string, PageResult> = {};

before(async () => {
  server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    try {
      if (path.includes("..")) throw new Error("bad path");
      const body = await readFile(join(root, path));
      res.writeHead(200, { "content-type": "text/html" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const name of ["permit", "embed", "good"]) {
    const s = await crawl({ startUrl: `${baseUrl}/${name}.html`, maxPages: 1, delayMs: 0 });
    scanned[name] = s.pages[0];
  }
});

after(() => {
  server?.close();
});

const issueCodes = (f: FormSummary) => f.issues.map((i) => i.code);

test("permit.html: every planted problem is found, and the well-built group is not reported", () => {
  const forms = scanned.permit.forms!;
  assert.equal(forms.length, 1);
  const f = forms[0];
  assert.equal(f.name, "Permit application");
  assert.equal(f.action, "/permits/submit");
  assert.equal(f.multiStep, true);
  assert.equal(f.fieldCount, 15);
  assert.deepEqual(issueCodes(f), [
    "group-no-legend",
    "placeholder-only",
    "required-not-programmatic",
    "no-autocomplete",
    "error-not-linked",
    "positive-tabindex",
    "captcha",
    "multi-step",
    "file-upload",
  ]);
  const by = (code: string) => f.issues.find((i) => i.code === code)!;
  assert.deepEqual(by("group-no-legend").fields, ["who", "work"], "the fieldset group named 'contact' is fine");
  assert.deepEqual(by("placeholder-only").fields, ["applicant_name", "applicant_email", "phone"]);
  assert.deepEqual(by("required-not-programmatic").fields, ["mailing_address", "parcel"], "contact_email has required and is fine");
  assert.equal(by("no-autocomplete").count, 4, "contact_email has autocomplete and is fine");
  assert.equal(by("error-not-linked").count, 1);
  assert.equal(by("captcha").fields[0], "reCAPTCHA");
  const contact = f.fields.filter((x) => x.group === "contact");
  assert.equal(contact.length, 2);
});

test("embed.html: both embedded form tools are found, each with no inspectable fields", () => {
  const forms = scanned.embed.forms!;
  assert.deepEqual(forms.map((f) => f.thirdPartyHost), ["Typeform", "JotForm"]);
  for (const f of forms) {
    assert.equal(f.fieldCount, 0);
    assert.deepEqual(issueCodes(f), ["third-party-form"]);
  }
  assert.equal(forms[0].name, "Resident survey");
});

test("good.html: a well-built form has no issues", () => {
  const forms = scanned.good.forms!;
  assert.equal(forms.length, 1);
  assert.equal(forms[0].fieldCount, 10);
  assert.deepEqual(forms[0].issues, []);
});

/* ---------- Worklist items ---------- */

const S = "https://city.test";

function pageWith(path: string, forms: FormSummary[], extra: Partial<PageResult> = {}): PageResult {
  return { url: S + path, title: path, lang: "en", platform: null, pdfLinks: [], violations: [], forms: forms.map((f) => ({ ...f, page: S + path })), ...extra };
}

function summaryOf(pages: PageResult[]): ScanSummary {
  return {
    startUrl: S + "/",
    scannedAt: "2026-11-20T12:00:00.000Z",
    pages,
    skipped: [],
    platform: null,
    pdfLinks: [],
    pdfsInspected: true,
    pdfs: [],
    pdfsNotInspected: 0,
    findings: groupFindings(pages),
  };
}

function siteOf(s: ScanSummary): SiteRecord {
  return { id: "s1", shareToken: "t", startUrl: s.startUrl, startedAt: s.scannedAt, scannedAt: s.scannedAt, summary: forReport(s) };
}

const info = (name: string, kind: FormFieldInfo["kind"] = "text", extra: Partial<FormFieldInfo> = {}): FormFieldInfo => ({ name, kind, label: name, required: false, ...extra });

function permitForm(over: Partial<FormSummary> = {}): FormSummary {
  const fields = [info("who", "radio", { group: "who" }), info("who", "radio", { group: "who" }), info("size", "radio", { group: "size" }), info("size", "radio", { group: "size" }), info("phone")];
  return {
    kind: "web",
    selector: "#permit",
    action: "/permits/submit",
    name: "Permit application",
    fieldCount: fields.length,
    fields,
    issues: [
      { code: "group-no-legend", text: "t", wcag: ["1.3.1", "3.3.2"], count: 2, fields: ["who", "size"] },
      { code: "no-autocomplete", text: "t", wcag: ["1.3.5"], count: 1, fields: ["phone"] },
      { code: "no-submit", text: "t", wcag: ["2.1.1"], count: 1, fields: [] },
    ],
    ...over,
  };
}

const formItemsOf = (view: ReturnType<typeof buildReportView>) => view.items.filter((i) => i.kind === "form");

test("form issues become form items with severity, rank, copy, WCAG and the affected form", () => {
  const site = siteOf(summaryOf([pageWith("/permits/apply", [permitForm()]), pageWith("/about", [])]));
  const items = formItemsOf(buildReportView(site));
  assert.equal(items.length, 3);
  const group = items.find((i) => i.title.includes("group label"))!;
  assert.equal(group.title, "Permit application: 2 radio groups have no group label");
  assert.equal(group.severity, "serious");
  assert.equal(group.rank, "P2");
  assert.deepEqual(group.wcag, ["1.3.1", "3.3.2"]);
  assert.equal(group.owner, "content");
  assert.ok(group.usedFor.includes("applications"));
  assert.ok(group.fix.before?.includes("<legend>") === false && group.fix.after?.includes("<legend>"));
  assert.match(group.helpUrl ?? "", /^https:\/\/www\.w3\.org\//);
  assert.equal(group.forms!.length, 1);
  assert.deepEqual(group.forms![0].issues.map((i) => i.code), ["group-no-legend"]);
  assert.equal(group.forms![0].fields.length, 5);
  assert.equal(group.status, "open");
  const submit = items.find((i) => i.title.includes("no submit"))!;
  assert.equal(submit.severity, "critical");
  assert.equal(submit.rank, "P1");
  assert.equal(items.find((i) => i.title.includes("autocomplete"))!.severity, "moderate");
});

test("the same form on several pages is one item per issue; a different form is another", () => {
  const pages = ["/a", "/b", "/c"].map((p) => pageWith(p, [permitForm()]));
  const other = pageWith("/d", [permitForm({ action: "/other", fields: [info("x"), info("y")] })]);
  const items = formItemsOf(buildReportView(siteOf(summaryOf([...pages, other, pageWith("/e", []), pageWith("/f", [])]))));
  const groups = items.filter((i) => i.title.includes("group label"));
  assert.equal(groups.length, 2);
  const merged = groups.find((i) => i.pages.length === 3)!;
  assert.equal(merged.count, 6);
  assert.equal(merged.forms!.length, 3);
  assert.equal(merged.owner, "content", "3 of 6 pages is not most pages");
});

test("a form on most pages is a template item", () => {
  const pages = ["/a", "/b", "/c", "/d"].map((p) => pageWith(p, [permitForm()]));
  const items = formItemsOf(buildReportView(siteOf(summaryOf(pages))));
  assert.ok(items.every((i) => i.owner === "template"));
});

test("item ids are stable across scans and status carries over; a changed label keeps the id", () => {
  const first = formItemsOf(buildReportView(siteOf(summaryOf([pageWith("/a", [permitForm()])]))));
  const relabeled = permitForm();
  relabeled.fields = relabeled.fields.map((f) => ({ ...f, label: f.label + " (changed)" }));
  const second = formItemsOf(buildReportView(siteOf(summaryOf([pageWith("/a", [relabeled]), pageWith("/z", [])]))));
  assert.deepEqual(first.map((i) => i.id).sort(), second.map((i) => i.id).sort());
  assert.equal(new Set(first.map((i) => i.id)).size, 3);
});

test("an embedded form tool is one informational item owned by the site (content), open, and not excluded", () => {
  const embed: FormSummary = {
    kind: "web",
    selector: "iframe",
    action: "https://form.typeform.com/to/abc",
    thirdPartyHost: "Typeform",
    name: "Resident survey",
    fieldCount: 0,
    fields: [],
    issues: [{ code: "third-party-form", text: "t", wcag: ["4.1.2"], count: 1, fields: ["Typeform"] }],
  };
  const pay: FormSummary = { ...embed, action: "https://city.paymentus.com/x", thirdPartyHost: "Paymentus", name: "Pay your bill" };
  const items = formItemsOf(buildReportView(siteOf(summaryOf([pageWith("/survey", [embed]), pageWith("/other", [embed]), pageWith("/bill", [pay])]))));
  assert.equal(items.length, 2);
  const survey = items.find((i) => i.forms![0].thirdPartyHost === "Typeform")!;
  assert.equal(survey.owner, "content");
  assert.equal(survey.status, "open");
  assert.equal(survey.severity, "moderate");
  assert.equal(survey.pages.length, 2);
  assert.match(survey.title, /Typeform.*check by hand/);
  assert.match(survey.fix.text, /VPAT/);
  assert.ok(items.find((i) => i.forms![0].thirdPartyHost === "Paymentus")!.usedFor.includes("payments"));
});

test("multi-step and file-upload are minor reminders to check by hand", () => {
  const f = permitForm({
    issues: [
      { code: "multi-step", text: "t", wcag: [], count: 1, fields: [] },
      { code: "file-upload", text: "t", wcag: [], count: 1, fields: ["plans"] },
      { code: "captcha", text: "t", wcag: [], count: 1, fields: ["reCAPTCHA"] },
    ],
  });
  const items = formItemsOf(buildReportView(siteOf(summaryOf([pageWith("/a", [f])]))));
  const by = (s: string) => items.find((i) => i.title.includes(s))!;
  assert.equal(by("Multi-step").severity, "minor");
  assert.equal(by("Multi-step").rank, "P4");
  assert.match(by("file upload").title, /check by hand/);
  assert.equal(by("CAPTCHA").severity, "serious");
  assert.ok(items.every((i) => i.status === "open"));
});

/* ---------- Saved sites ---------- */

test("forReport keeps forms with fields capped at 60, and an old saved site without forms still builds a view", async () => {
  const many = permitForm({ fields: Array.from({ length: 80 }, (_, i) => info("f" + i)), fieldCount: 80 });
  const kept = forReport(summaryOf([pageWith("/a", [many])]));
  assert.equal(kept.pages[0].forms![0].fields.length, 60);
  assert.equal(kept.pages[0].forms![0].fieldCount, 80);

  const storage = new MemoryStorage();
  const rec = await saveSite(storage, { id: "s1", startUrl: S + "/", startedAt: "x", summary: summaryOf([pageWith("/a", [permitForm()])]) });
  const back = await readSite(storage, "s1");
  assert.equal(back!.summary.pages[0].forms![0].issues.length, 3);
  assert.ok(rec.shareToken);

  const old = JSON.parse(JSON.stringify(back)) as SiteRecord;
  for (const p of old.summary.pages) delete p.forms;
  const view = buildReportView(old);
  assert.equal(formItemsOf(view).length, 0);
  await storage.put(siteKey("old"), Buffer.from(JSON.stringify({ ...old, id: "old" })));
  assert.ok(await readSite(storage, "old"));
});

test("formSignature ignores digits in field names and the page origin", () => {
  const a = permitForm({ page: "https://a.test/x", fields: [info("field_1"), info("field_2")] });
  const b = permitForm({ page: "https://a.test/y", fields: [info("field_7"), info("field_8")] });
  assert.equal(formSignature(a), formSignature(b));
});

/* ---------- Re-check ---------- */

function runnerFor(byPage: Record<string, FormSummary[] | "error">) {
  const calls: string[][] = [];
  const runner: FormRunner = async (urls) => {
    calls.push(urls);
    return urls.map((url) => (byPage[url] === "error" ? { url, error: "net::ERR_FAILED" } : { url, forms: (byPage[url] as FormSummary[] | undefined) ?? [] }));
  };
  return { runner, calls };
}

async function itemFor(site: SiteRecord, title: string): Promise<WorkItem> {
  return buildReportView(site).items.find((i) => i.kind === "form" && i.title.includes(title))!;
}

test("re-check of a form item: gone when the issue no longer applies to the same form, still there when it does", async () => {
  const storage = new MemoryStorage();
  const site = siteOf(summaryOf([pageWith("/a", [permitForm()]), pageWith("/b", [permitForm()])]));
  const item = await itemFor(site, "group label");
  assert.equal(item.status, "open");

  const fixedForm = permitForm({ issues: [{ code: "no-submit", text: "t", wcag: [], count: 1, fields: [] }] });
  const r1 = runnerFor({ [S + "/a"]: [fixedForm], [S + "/b"]: [fixedForm] });
  const gone = await recheckItem(storage, "city.test", site, item, { formRunner: r1.runner, now: () => new Date("2026-11-22T10:00:00Z") });
  assert.equal(gone.outcome, "gone");
  assert.equal(gone.status, "verified");
  assert.deepEqual(r1.calls[0], [S + "/a", S + "/b"]);

  const r2 = runnerFor({ [S + "/a"]: [fixedForm], [S + "/b"]: [permitForm()] });
  const still = await recheckItem(storage, "city.test", site, item, { formRunner: r2.runner });
  assert.equal(still.outcome, "still_there");
  assert.match(still.text, /still found on 1 page/);

  const r3 = runnerFor({ [S + "/a"]: [], [S + "/b"]: [] });
  assert.equal((await recheckItem(storage, "city.test", site, item, { formRunner: r3.runner })).outcome, "could_not_check", "the form is not there: do not call it fixed");

  const r4 = runnerFor({ [S + "/a"]: "error", [S + "/b"]: "error" });
  const down = await recheckItem(storage, "city.test", site, item, { formRunner: r4.runner });
  assert.equal(down.outcome, "could_not_check");
  assert.match(down.text, /ERR_FAILED/);
});

test("re-check of a hand-check item that is still present asks for a test by hand and moves nothing", async () => {
  const storage = new MemoryStorage();
  const f = permitForm({ issues: [{ code: "captcha", text: "t", wcag: [], count: 1, fields: ["reCAPTCHA"] }] });
  const site = siteOf(summaryOf([pageWith("/a", [f])]));
  const item = await itemFor(site, "CAPTCHA");
  const present = await recheckItem(storage, "city.test", site, item, { formRunner: runnerFor({ [S + "/a"]: [f] }).runner });
  assert.equal(present.outcome, "could_not_check");
  assert.equal(present.status, item.status);
  const removed = await recheckItem(storage, "city.test", site, item, { formRunner: runnerFor({ [S + "/a"]: [{ ...f, issues: [] }] }).runner });
  assert.equal(removed.outcome, "gone");
});
