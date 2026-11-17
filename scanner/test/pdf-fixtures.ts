import { PDFDict, PDFDocument, PDFName, PDFString, StandardFonts } from "pdf-lib";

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
