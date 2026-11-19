import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, type PDFDocument } from "pdf-lib";
import type { BoundingBox, ExtractedFigure, ExtractedHeading, ExtractedTable } from "@hyphalayer/types";
import { openWithPdfjs } from "./pdfjs.ts";
import { decodeText, safe, squash, textOf } from "./util.ts";

export interface StructureLimits {
  /** Struct elements visited before the walk stops and the result is marked truncated. */
  maxNodes: number;
  maxDepth: number;
}

export const DEFAULT_LIMITS: StructureLimits = { maxNodes: 20_000, maxDepth: 40 };
const MAX_ROLE_HOPS = 5;
/** Marked-content text is looked up on at most this many pages. */
const MAX_TEXT_PAGES = 100;
const MAX_HEADING_TEXT = 300;
const MAX_CAPTION_TEXT = 500;

/** A piece of page content that belongs to a structure element. */
export interface McidRef {
  page: number;
  mcid: number;
}

export type TreeHeading = ExtractedHeading & { mcids: McidRef[] };
export type TreeFigure = ExtractedFigure & { captionMcids: McidRef[] };
export type TreeTable = ExtractedTable;

/** What the structure tree says. Text that lives in page content is not resolved yet; see resolveStructureText. */
export interface StructureTree {
  hasStructTree: boolean;
  headings: TreeHeading[];
  figures: TreeFigure[];
  tables: TreeTable[];
  truncated: boolean;
}

interface SNode {
  type: string | null;
  dict: PDFDict;
  page: number | null;
  kids: SNode[];
  /** Content that belongs directly to this element. */
  mcids: McidRef[];
}

export function emptyTree(): StructureTree {
  return { hasStructTree: false, headings: [], figures: [], tables: [], truncated: false };
}

class Walker {
  nodes = 0;
  truncated = false;
  private seen = new Set<string>();

  constructor(
    private doc: PDFDocument,
    private pageByRef: Map<string, number>,
    private roles: PDFDict | null,
    private limits: StructureLimits,
  ) {}

  /** Standard role for a tag, following /RoleMap (so a custom "Heading1" is read as H1). */
  private role(tag: string | null): string | null {
    let current = tag;
    for (let i = 0; i < MAX_ROLE_HOPS && current && this.roles; i++) {
      const mapped = safe(() => decodeText(this.roles!.lookup(PDFName.of(current!))));
      if (!mapped || mapped === current) break;
      current = mapped;
    }
    return current;
  }

  private pageOf(dict: PDFDict): number | null {
    const pg = safe(() => dict.get(PDFName.of("Pg")));
    return pg instanceof PDFRef ? (this.pageByRef.get(pg.toString()) ?? null) : null;
  }

  /** Walk the K entry of a struct element (or of the root). Kids can be elements, marked-content ids, or references to either. */
  kids(k: unknown, page: number | null, depth: number, out: { nodes: SNode[]; mcids: McidRef[] }): void {
    if (k == null) return;
    if (depth > this.limits.maxDepth) {
      this.truncated = true;
      return;
    }
    if (k instanceof PDFRef) {
      const key = k.toString();
      if (this.seen.has(key)) return;
      this.seen.add(key);
      this.kids(safe(() => this.doc.context.lookup(k)), page, depth, out);
      return;
    }
    if (k instanceof PDFArray) {
      for (let i = 0; i < k.size(); i++) this.kids(k.get(i), page, depth, out);
      return;
    }
    if (k instanceof PDFNumber) {
      if (page !== null) out.mcids.push({ page, mcid: k.asNumber() });
      return;
    }
    if (!(k instanceof PDFDict)) return;

    const type = safe(() => decodeText(k.get(PDFName.of("Type"))));
    if (type === "MCR") {
      const mcid = safe(() => k.lookup(PDFName.of("MCID")));
      const mcrPage = this.pageOf(k) ?? page;
      if (mcid instanceof PDFNumber && mcrPage !== null) out.mcids.push({ page: mcrPage, mcid: mcid.asNumber() });
      return;
    }
    if (type === "OBJR") return;

    if (this.nodes >= this.limits.maxNodes) {
      this.truncated = true;
      return;
    }
    this.nodes++;
    const tag = safe(() => decodeText(k.get(PDFName.of("S"))));
    const node: SNode = { type: this.role(tag), dict: k, page: this.pageOf(k) ?? page, kids: [], mcids: [] };
    const inner = { nodes: node.kids, mcids: node.mcids };
    this.kids(safe(() => k.get(PDFName.of("K"))), node.page, depth + 1, inner);
    // An element with no /Pg of its own takes the page of the first thing inside it.
    node.page ??= node.mcids[0]?.page ?? node.kids.find((n) => n.page !== null)?.page ?? null;
    out.nodes.push(node);
  }
}

function numbers(value: unknown): number[] | null {
  if (!(value instanceof PDFArray) || value.size() !== 4) return null;
  const out: number[] = [];
  for (let i = 0; i < 4; i++) {
    const n = value.get(i);
    if (!(n instanceof PDFNumber)) return null;
    out.push(n.asNumber());
  }
  return out;
}

/** /BBox lives in a layout attribute object, which may be a dict, an array of dicts and revision numbers, or a reference. */
function bboxOf(doc: PDFDocument, dict: PDFDict): BoundingBox | null {
  const find = (value: unknown, depth = 0): BoundingBox | null => {
    if (depth > 3) return null;
    if (value instanceof PDFRef) return find(safe(() => doc.context.lookup(value)), depth + 1);
    if (value instanceof PDFArray) {
      for (let i = 0; i < value.size(); i++) {
        const found = find(value.get(i), depth + 1);
        if (found) return found;
      }
      return null;
    }
    if (value instanceof PDFDict) {
      const box = numbers(safe(() => value.lookup(PDFName.of("BBox"))));
      if (box) {
        const [a, b, c, d] = box;
        return { x0: Math.min(a, c), y0: Math.min(b, d), x1: Math.max(a, c), y1: Math.max(b, d) };
      }
    }
    return null;
  };
  return find(safe(() => dict.get(PDFName.of("A"))));
}

function contentOf(node: SNode): McidRef[] {
  return [...node.mcids, ...node.kids.flatMap(contentOf)];
}

function countHeaderCells(node: SNode): number {
  let n = node.type === "TH" ? 1 : 0;
  for (const kid of node.kids) if (kid.type !== "Table") n += countHeaderCells(kid);
  return n;
}

/**
 * Walk the structure tree. Stops early on a huge or cyclic tree so one bad file cannot hang extraction.
 * Text that is stored in page content (most headings and captions) is left null here; resolveStructureText fills it in.
 */
export function readStructureTree(doc: PDFDocument, limits: StructureLimits = DEFAULT_LIMITS): StructureTree {
  const root = safe(() => doc.catalog.lookup(PDFName.of("StructTreeRoot")));
  if (!(root instanceof PDFDict)) return emptyTree();

  const pageByRef = new Map<string, number>();
  safe(() => doc.getPages().forEach((p, i) => pageByRef.set(p.ref.toString(), i + 1)));
  const roleMap = safe(() => root.lookupMaybe(PDFName.of("RoleMap"), PDFDict)) ?? null;

  const walker = new Walker(doc, pageByRef, roleMap, limits);
  const top: { nodes: SNode[]; mcids: McidRef[] } = { nodes: [], mcids: [] };
  walker.kids(safe(() => root.get(PDFName.of("K"))), null, 0, top);

  const tree: StructureTree = { hasStructTree: true, headings: [], figures: [], tables: [], truncated: walker.truncated };
  let position = 0;

  // A caption describes one figure. One inside a figure is that figure's; otherwise a figure takes the caption
  // right after it (captions usually sit below), or failing that right before it. A caption is never shared.
  const claimed = new Set<SNode>();
  const captionOf = (siblings: SNode[], index: number): SNode | null => {
    const inside = siblings[index].kids.find((k) => k.type === "Caption");
    const candidates = [inside, siblings[index + 1], siblings[index - 1]];
    for (const c of candidates) {
      if (c?.type === "Caption" && !claimed.has(c)) {
        claimed.add(c);
        return c;
      }
    }
    return null;
  };

  const visit = (siblings: SNode[]): void => {
    siblings.forEach((node, i) => {
      const heading = node.type?.match(/^H([1-6])$/);
      if (heading) {
        const text = safe(() => textOf(doc, node.dict.lookup(PDFName.of("ActualText"))));
        tree.headings.push({
          position: position++,
          level: Number(heading[1]),
          text: text ? text.slice(0, MAX_HEADING_TEXT) : null,
          page: node.page,
          mcids: text ? [] : contentOf(node),
        });
      } else if (node.type === "Figure") {
        const alt = safe(() => textOf(doc, node.dict.lookup(PDFName.of("Alt")))) ?? null;
        const actual = safe(() => textOf(doc, node.dict.lookup(PDFName.of("ActualText")))) || null;
        const cap = captionOf(siblings, i);
        const capText = cap
          ? safe(() => textOf(doc, cap.dict.lookup(PDFName.of("ActualText")))) || safe(() => textOf(doc, cap.dict.lookup(PDFName.of("Alt")))) || null
          : null;
        tree.figures.push({
          position: position++,
          page: node.page,
          bbox: bboxOf(doc, node.dict),
          alt,
          actualText: actual,
          caption: capText,
          captionMcids: cap && !capText ? contentOf(cap) : [],
        });
      } else if (node.type === "Table") {
        tree.tables.push({ position: position++, page: node.page, bbox: bboxOf(doc, node.dict), headerCells: countHeaderCells(node) });
      }
      visit(node.kids);
    });
  };
  visit(top.nodes);
  return tree;
}

/** Text of each marked-content sequence on the given pages, keyed "page:mcid". */
async function markedContentText(bytes: Uint8Array, pages: number[]): Promise<Map<string, string>> {
  return openWithPdfjs(bytes, async (pdf) => {
    const out = new Map<string, string>();
    for (const n of pages) {
      if (n < 1 || n > pdf.numPages) continue;
      const page = await pdf.getPage(n);
      const content = await page.getTextContent({ includeMarkedContent: true });
      // Text belongs to the innermost sequence that has an id.
      const stack: (number | null)[] = [];
      const parts = new Map<number, string>();
      for (const item of content.items) {
        if ("str" in item) {
          const open = [...stack].reverse().find((id) => id !== null);
          if (open != null) parts.set(open, (parts.get(open) ?? "") + item.str + (item.hasEOL ? " " : ""));
        } else if (item.type === "beginMarkedContentProps") {
          const id = /_mc(\d+)$/.exec(item.id ?? "");
          stack.push(id ? Number(id[1]) : null);
        } else if (item.type === "beginMarkedContent") {
          stack.push(null);
        } else if (item.type === "endMarkedContent") {
          stack.pop();
        }
      }
      for (const [mcid, text] of parts) out.set(`${n}:${mcid}`, squash(text));
      page.cleanup();
    }
    return out;
  });
}

function joinText(mcids: McidRef[], lookup: Map<string, string>, max: number): string | null {
  const text = squash(mcids.map((m) => lookup.get(`${m.page}:${m.mcid}`) ?? "").join(" "));
  return text ? text.slice(0, max) : null;
}

/**
 * Fill in heading and caption text that is stored in page content rather than in /ActualText.
 * Returns warnings; a failure here leaves the text null and does not fail extraction.
 */
export async function resolveStructureText(tree: StructureTree, bytes: Uint8Array): Promise<string[]> {
  const needed = new Set<number>();
  for (const h of tree.headings) if (h.text === null) h.mcids.forEach((m) => needed.add(m.page));
  for (const f of tree.figures) if (f.caption === null) f.captionMcids.forEach((m) => needed.add(m.page));
  if (needed.size === 0) return [];

  const warnings: string[] = [];
  const pages = [...needed].sort((a, b) => a - b);
  if (pages.length > MAX_TEXT_PAGES) warnings.push(`Heading and caption text was only read on the first ${MAX_TEXT_PAGES} of ${pages.length} pages that have headings or captions.`);
  try {
    const lookup = await markedContentText(bytes, pages.slice(0, MAX_TEXT_PAGES));
    for (const h of tree.headings) if (h.text === null) h.text = joinText(h.mcids, lookup, MAX_HEADING_TEXT);
    for (const f of tree.figures) if (f.caption === null) f.caption = joinText(f.captionMcids, lookup, MAX_CAPTION_TEXT);
  } catch (err) {
    warnings.push(`Could not read heading and caption text from page content: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
  return warnings;
}

/** Drop the bookkeeping used while resolving text. */
export function publicStructure(tree: StructureTree) {
  return {
    hasStructTree: tree.hasStructTree,
    headings: tree.headings.map(({ mcids: _m, ...h }): ExtractedHeading => h),
    figures: tree.figures.map(({ captionMcids: _c, ...f }): ExtractedFigure => f),
    tables: tree.tables,
    truncated: tree.truncated,
  };
}
