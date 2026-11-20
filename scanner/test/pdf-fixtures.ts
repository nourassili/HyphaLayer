import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts } from "pdf-lib";

export interface PdfSpec {
  /** Text drawn on the first page. Omit for a blank page, which looks like a scan. */
  text?: string;
  tagged?: boolean;
  title?: string;
  lang?: string;
  modified?: Date;
  pages?: number;
  /** Written as-is into the document info, to simulate a malformed date. */
  rawModDate?: string;
  /** Add an H1, a table with a header cell, one figure with alt text, and one without. */
  withStructure?: boolean;
}

const SENTENCE = "The regular meeting of the city council will be held on the first Tuesday of the month.";

/** Build a small PDF with the requested accessibility properties. */
export async function makePdf(spec: PdfSpec = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < (spec.pages ?? 1); i++) {
    const page = doc.addPage();
    if (spec.text !== undefined && i === 0) page.drawText(spec.text, { x: 40, y: 700, size: 12, font });
  }
  if (spec.tagged || spec.withStructure) {
    doc.catalog.set(PDFName.of("MarkInfo"), doc.context.obj({ Marked: true }));
  }
  if (spec.withStructure) {
    const h1 = doc.context.obj({ Type: "StructElem", S: "H1", ActualText: PDFString.of("Agenda") });
    const th = doc.context.obj({ Type: "StructElem", S: "TH" });
    const table = doc.context.obj({ Type: "StructElem", S: "Table", K: [th] });
    const described = doc.context.obj({ Type: "StructElem", S: "Figure", Alt: PDFString.of("City seal") });
    const bare = doc.context.obj({ Type: "StructElem", S: "Figure" });
    doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.obj({ Type: "StructTreeRoot", K: [h1, table, described, bare] }));
  } else if (spec.tagged) {
    doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.obj({ Type: "StructTreeRoot" }));
  }
  if (spec.title) doc.setTitle(spec.title);
  if (spec.lang) doc.catalog.set(PDFName.of("Lang"), PDFString.of(spec.lang));
  if (spec.modified) doc.setModificationDate(spec.modified);
  if (spec.rawModDate) doc.context.lookup(doc.context.trailerInfo.Info, PDFDict).set(PDFName.of("ModDate"), PDFString.of(spec.rawModDate));
  return doc.save({ updateFieldAppearances: false });
}

export const textPdf = (extra: PdfSpec = {}) => makePdf({ text: SENTENCE, ...extra });

/**
 * A PDF that says it is encrypted, with a title and language made of the kind of bytes an encrypted
 * string decodes to. The page content is left readable; only the encryption flag matters to analyzePdf.
 */
export async function encryptedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.load(await textPdf({ tagged: true }));
  const garbage = PDFHexString.of("6e33b8ec6dde9f02c1a7");
  doc.context.lookup(doc.context.trailerInfo.Info, PDFDict).set(PDFName.of("Title"), garbage);
  doc.catalog.set(PDFName.of("Lang"), PDFHexString.of("d7e3a9f1"));
  const encrypt = doc.context.obj({ Filter: "Standard", V: 2, R: 3, Length: 128, P: -3904 });
  doc.context.trailerInfo.Encrypt = doc.context.register(encrypt);
  return doc.save({ updateFieldAppearances: false });
}

/* ---------- Forms ---------- */

export interface FormSpec {
  /** Text drawn on page 1, which is also what the analyzer samples. */
  text?: string;
  tagged?: boolean;
  /** Add a /Form struct element so the fields count as tagged. Needs tagged. */
  formElements?: boolean;
  tooltips?: boolean;
  required?: boolean;
  tabsStructure?: boolean;
  xfa?: boolean;
  /** Corrupt the AcroForm /Fields entry so reading it fails. */
  brokenFields?: boolean;
}

/** One text field, a radio group of 3, 2 checkboxes, a dropdown and a push button, all on page 1. */
export async function formPdf(spec: FormSpec = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage();
  page.drawText(spec.text ?? "Please complete this page.", { x: 40, y: 760, size: 12, font });
  const form = doc.getForm();
  const place = (y: number) => ({ x: 40, y, width: 120, height: 16 });
  const name = form.createTextField("full_name");
  name.addToPage(page, place(700));
  const radio = form.createRadioGroup("contact_by");
  ["Phone", "Email", "Mail"].forEach((o, i) => radio.addOptionToPage(o, page, { x: 40 + i * 30, y: 660, width: 14, height: 14 }));
  form.createCheckBox("agree").addToPage(page, place(620));
  form.createCheckBox("newsletter").addToPage(page, place(590));
  const dd = form.createDropdown("district");
  dd.addOptions(["North", "South"]);
  dd.addToPage(page, place(550));
  form.createButton("submit").addToPage("Send", page, place(510));
  if (spec.required) name.enableRequired();
  const fields = doc.catalog.lookup(PDFName.of("AcroForm"), PDFDict).lookup(PDFName.of("Fields"), PDFArray);
  const terminals: PDFDict[] = [];
  for (let i = 0; i < fields.size(); i++) terminals.push(fields.lookup(i, PDFDict));
  if (spec.tooltips) for (const f of terminals) f.set(PDFName.of("TU"), PDFString.of("Tooltip for " + (f.lookup(PDFName.of("T"), PDFString, PDFHexString).decodeText())));
  if (spec.tabsStructure) page.node.set(PDFName.of("Tabs"), PDFName.of("S"));
  if (spec.tagged) {
    doc.catalog.set(PDFName.of("MarkInfo"), doc.context.obj({ Marked: true }));
    const kids = spec.formElements ? [doc.context.obj({ Type: "StructElem", S: "Form" })] : [doc.context.obj({ Type: "StructElem", S: "P" })];
    doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.obj({ Type: "StructTreeRoot", K: kids }));
  }
  if (spec.xfa) doc.catalog.lookup(PDFName.of("AcroForm"), PDFDict).set(PDFName.of("XFA"), doc.context.obj([PDFString.of("template"), PDFString.of("<xdp/>")]));
  if (spec.brokenFields) doc.catalog.lookup(PDFName.of("AcroForm"), PDFDict).set(PDFName.of("Fields"), PDFName.of("Garbage"));
  return doc.save({ updateFieldAppearances: false });
}
