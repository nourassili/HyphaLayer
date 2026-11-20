import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzePdf } from "../src/pdf.ts";
import { encryptedPdf, formPdf, makePdf, textPdf } from "./pdf-fixtures.ts";

const codes = (f: { issues: { code: string }[] } | undefined) => (f?.issues ?? []).map((i) => i.code).sort();

test("form: kinds, counts, and the radio group counts once", async () => {
  const a = await analyzePdf(await formPdf());
  assert.ok(a.form);
  assert.equal(a.form.kind, "pdf");
  assert.equal(a.form.fieldCount, 6, "text, radio group, 2 checkboxes, dropdown, button");
  const kinds = a.form.fields.map((f) => f.kind).sort();
  assert.deepEqual(kinds, ["button", "checkbox", "checkbox", "dropdown", "radio", "text"]);
  const radio = a.form.fields.find((f) => f.kind === "radio")!;
  assert.equal(radio.options, 3);
  assert.equal(radio.group, "contact_by");
  assert.ok(a.form.fields.every((f) => f.page === 1));
  assert.equal(a.form.fields[0].name, "full_name", "top of the page comes first");
});

test("form: missing tooltips are no-label, present tooltips are not", async () => {
  const bare = await analyzePdf(await formPdf());
  const no = bare.form!.issues.find((i) => i.code === "no-label")!;
  assert.equal(no.count, 5, "the button has its caption");
  assert.ok(no.fields.length <= 8);

  const labelled = await analyzePdf(await formPdf({ tooltips: true }));
  assert.ok(!codes(labelled.form).includes("no-label"));
  assert.equal(labelled.form!.fields[0].label, "Tooltip for full_name");
});

test("form: a button with a caption is not flagged", async () => {
  const a = await analyzePdf(await formPdf({ tooltips: false }));
  const submit = a.form!.fields.find((f) => f.name === "submit")!;
  assert.equal(submit.label, "Send", "the button caption counts as its name");
  assert.equal(a.form!.issues.find((i) => i.code === "no-label")!.count, 5);
});

test("form: required flag and the no-required-mark rule", async () => {
  const says = "Fields marked required must be completed.";
  const unmarked = await analyzePdf(await formPdf({ text: says }));
  assert.ok(codes(unmarked.form).includes("no-required-mark"));
  const marked = await analyzePdf(await formPdf({ text: says, required: true }));
  assert.equal(marked.form!.fields.find((f) => f.name === "full_name")!.required, true);
  assert.ok(!codes(marked.form).includes("no-required-mark"));
  const silent = await analyzePdf(await formPdf());
  assert.ok(!codes(silent.form).includes("no-required-mark"), "no mention of required, no issue");
});

test("form: tab order must be structure order", async () => {
  const bad = await analyzePdf(await formPdf());
  assert.ok(codes(bad.form).includes("tab-order"));
  const good = await analyzePdf(await formPdf({ tabsStructure: true }));
  assert.ok(!codes(good.form).includes("tab-order"));
});

test("form: untagged, or tagged without Form elements, is no-structure", async () => {
  assert.ok(codes((await analyzePdf(await formPdf())).form).includes("no-structure"));
  const tagged = await analyzePdf(await formPdf({ tagged: true }));
  assert.ok(codes(tagged.form).includes("no-structure"));
  const ok = await analyzePdf(await formPdf({ tagged: true, formElements: true, tooltips: true, tabsStructure: true }));
  assert.deepEqual(codes(ok.form), []);
});

test("form: XFA is flagged", async () => {
  const a = await analyzePdf(await formPdf({ xfa: true }));
  const xfa = a.form!.issues.find((i) => i.code === "xfa")!;
  assert.deepEqual(xfa.wcag, ["4.1.2"]);
});

test("form: an encrypted file has no form; an unreadable form leaves the analysis intact", async () => {
  assert.equal((await analyzePdf(await encryptedPdf())).form, undefined);
  const a = await analyzePdf(await formPdf({ brokenFields: true, text: "Notes" }));
  assert.equal(a.pages, 1);
  assert.equal(a.form, undefined);
});

test("form: a file with no fields is only a question when it looks like a form", async () => {
  const flat = await analyzePdf(await textPdf({ text: "Application for a parking permit. Print and return." }), { name: "https://x.test/parking.pdf" });
  assert.deepEqual(codes(flat.form), ["fillable-missing"]);
  assert.equal(flat.form!.fieldCount, 0);
  assert.equal((await analyzePdf(await textPdf())).form, undefined);
  assert.equal((await analyzePdf(await makePdf())).form, undefined);
  const byName = await analyzePdf(await textPdf(), { name: "https://x.test/files/Permit_Request.pdf" });
  assert.deepEqual(codes(byName.form), ["fillable-missing"]);
});

const permit = fileURLToPath(new URL("../fixtures/pdfs/01-permit-application-form.pdf", import.meta.url));
test("form: the permit application fixture has no labelled fields", { skip: !existsSync(permit) }, async () => {
  const a = await analyzePdf(new Uint8Array(await readFile(permit)));
  assert.ok(a.form);
  // build.ts: 7+1 radio group+4+2 on page 1, 8+1+3 on page 2, 5 on page 3 = 31 fields (33 widgets).
  assert.equal(a.form.fieldCount, 31);
  assert.equal(a.form.fields.length, 31);
  assert.ok(a.form.fields.every((f) => f.label === null));
  assert.equal(a.form.issues.find((i) => i.code === "no-label")!.count, 31);
  assert.deepEqual(codes(a.form), ["no-label", "no-required-mark", "no-structure", "tab-order"]);
  assert.equal(a.form.fields.find((f) => f.kind === "radio")!.options, 3);
});
