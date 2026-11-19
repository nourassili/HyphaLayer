import { PDFDict, PDFDocument, PDFName, PDFOperator, PDFOperatorNames, PDFPage, PDFString, StandardFonts, type PDFFont, type PDFRef } from "pdf-lib";

const BODY = "The regular meeting of the city council will be held on the first Tuesday of the month.";

export interface TaggedOptions {
  title?: string;
  lang?: string;
  /** A struct element that points back at its own parent, to make sure the walk ends. */
  cycle?: boolean;
}

/** Draw text inside a marked-content sequence with the given MCID, the way tagged PDFs do. */
function tagged(doc: PDFDocument, page: PDFPage, font: PDFFont, tag: string, mcid: number, text: string, y: number): void {
  // pdf-lib writes a dictionary operand fine, but its operator type only lists names and arrays.
  const props = doc.context.obj({ MCID: mcid }) as never;
  page.pushOperators(PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of(tag), props]));
  page.drawText(text, { x: 40, y, size: 14, font });
  page.pushOperators(PDFOperator.of(PDFOperatorNames.EndMarkedContent));
}

/**
 * Two pages.
 *   1: heading (custom tag mapped to H1, text only in page content) and body text.
 *   2: a figure with alt and a bounding box, its caption (a sibling, text only in page content),
 *      a second figure with no alt, and a table with two header cells.
 */
export async function taggedPdf(opts: TaggedOptions = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage();
  const p2 = doc.addPage();
  tagged(doc, p1, font, "H1", 0, "Annual Report", 700);
  tagged(doc, p1, font, "P", 1, BODY, 660);
  tagged(doc, p2, font, "Caption", 0, "Figure 1: Budget by year", 400);
  tagged(doc, p2, font, "P", 1, "Revenue grew steadily across every department this year.", 600);

  const ctx = doc.context;
  const ref = (obj: object): PDFRef => ctx.register(ctx.obj(obj as never));
  const pg1 = p1.ref;
  const pg2 = p2.ref;

  const heading = ref({ Type: "StructElem", S: "Heading1", Pg: pg1, K: 0 });
  const body = ref({ Type: "StructElem", S: "P", Pg: pg1, K: 1 });
  const figure = ref({
    Type: "StructElem",
    S: "Figure",
    Pg: pg2,
    Alt: PDFString.of("Bar chart of the budget by year"),
    A: ctx.obj({ O: "Layout", BBox: [450, 100, 50, 350] }),
  });
  const caption = ref({ Type: "StructElem", S: "Caption", Pg: pg2, K: 0 });
  const bare = ref({ Type: "StructElem", S: "Figure", Pg: pg2 });
  const th1 = ref({ Type: "StructElem", S: "TH", Pg: pg2 });
  const th2 = ref({ Type: "StructElem", S: "TH", Pg: pg2 });
  const td = ref({ Type: "StructElem", S: "TD", Pg: pg2 });
  const row = ref({ Type: "StructElem", S: "TR", Pg: pg2, K: [th1, th2, td] });
  const table = ref({ Type: "StructElem", S: "Table", Pg: pg2, K: [row] });
  const kids = [heading, body, figure, caption, bare, table];
  const root = ref({ Type: "StructTreeRoot", RoleMap: { Heading1: "H1" }, K: kids });
  if (opts.cycle) {
    const loop = ref({ Type: "StructElem", S: "Div", K: [] });
    ctx.lookup(loop, PDFDict).set(PDFName.of("K"), ctx.obj([loop, table]));
    ctx.lookup(root, PDFDict).set(PDFName.of("K"), ctx.obj([...kids, loop]));
  }
  doc.catalog.set(PDFName.of("StructTreeRoot"), root);
  doc.catalog.set(PDFName.of("MarkInfo"), ctx.obj({ Marked: true }));

  if (opts.title) doc.setTitle(opts.title);
  if (opts.lang) doc.catalog.set(PDFName.of("Lang"), PDFString.of(opts.lang));
  doc.setProducer("hyphalayer-test");
  doc.setCreator("fixtures");
  return doc.save({ updateFieldAppearances: false });
}

/** Blank pages with no text, which is what a scan looks like to a text reader. */
export async function blankPdf(pages = 2): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage();
  return doc.save();
}

/** Page 1 has text; page 2 is blank. */
export async function mixedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage().drawText(BODY, { x: 40, y: 700, size: 12, font });
  doc.addPage();
  return doc.save();
}
