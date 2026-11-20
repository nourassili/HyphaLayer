import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from "pdf-lib";
import type { FormFieldInfo, FormFieldKind, FormIssue, FormSummary } from "./types.ts";

/** Fields kept in the summary. The count and the issues always cover every field. */
export const MAX_FORM_FIELDS = 60;
const MAX_WALK_FIELDS = 5_000;
const MAX_FIELD_DEPTH = 12;
const MAX_ISSUE_NAMES = 8;
const MAX_STRUCT_NODES = 5_000;
const MAX_STRUCT_DEPTH = 40;

// Field flag bits (PDF 32000-1 tables 221, 226, 228, 230).
const FF_REQUIRED = 1 << 1;
const FF_RADIO = 1 << 15;
const FF_PUSHBUTTON = 1 << 16;
const FF_COMBO = 1 << 17;

function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

function text(value: unknown): string | null {
  if (value instanceof PDFString || value instanceof PDFHexString) return value.decodeText().trim() || null;
  return null;
}

function nameOf(value: unknown): string | null {
  return value instanceof PDFName ? value.decodeText().replace(/^\//, "") : null;
}

interface RawField {
  name: string;
  kind: FormFieldKind;
  label: string | null;
  required: boolean;
  group?: string;
  options?: number;
  widgets: PDFDict[];
  widgetRefs: string[];
}

function lookupDict(parent: PDFDict | PDFArray, keyOrIndex: PDFName | number): { dict: PDFDict; ref: string | null } | null {
  const raw = parent instanceof PDFArray ? safe(() => parent.get(keyOrIndex as number)) : safe(() => parent.get(keyOrIndex as PDFName));
  const dict = parent instanceof PDFArray ? safe(() => parent.lookup(keyOrIndex as number)) : safe(() => parent.lookup(keyOrIndex as PDFName));
  return dict instanceof PDFDict ? { dict, ref: raw instanceof PDFRef ? raw.toString() : null } : null;
}

function flagsOf(dict: PDFDict, inherited: number): number {
  const v = safe(() => dict.lookup(PDFName.of("Ff")));
  return v instanceof PDFNumber ? v.asNumber() : inherited;
}

function kindOf(ft: string | null, ff: number): FormFieldKind {
  if (ft === "Tx") return "text";
  if (ft === "Sig") return "signature";
  if (ft === "Ch") return ff & FF_COMBO ? "dropdown" : "list";
  if (ft === "Btn") return ff & FF_PUSHBUTTON ? "button" : ff & FF_RADIO ? "radio" : "checkbox";
  return "other";
}

function captionOf(widget: PDFDict): string | null {
  const mk = safe(() => widget.lookup(PDFName.of("MK")));
  return mk instanceof PDFDict ? text(safe(() => mk.lookup(PDFName.of("CA")))) : null;
}

function collect(doc: PDFDocument): { fields: RawField[]; truncated: boolean } {
  const out: RawField[] = [];
  const seen = new Set<string>();
  let truncated = false;
  const acro = safe(() => doc.catalog.lookup(PDFName.of("AcroForm")));
  if (!(acro instanceof PDFDict)) return { fields: out, truncated };
  const roots = safe(() => acro.lookup(PDFName.of("Fields")));
  if (!(roots instanceof PDFArray)) return { fields: out, truncated };

  const visit = (node: PDFDict, ref: string | null, parentName: string, ft: string | null, ff: number, depth: number): void => {
    if (depth > MAX_FIELD_DEPTH) return;
    if (out.length >= MAX_WALK_FIELDS) {
      truncated = true;
      return;
    }
    if (ref) {
      if (seen.has(ref)) return;
      seen.add(ref);
    }
    const t = text(safe(() => node.lookup(PDFName.of("T"))));
    const name = t ? (parentName ? `${parentName}.${t}` : t) : parentName;
    const nextFt = nameOf(safe(() => node.lookup(PDFName.of("FT")))) ?? ft;
    const nextFf = flagsOf(node, ff);

    const kidsArr = safe(() => node.lookup(PDFName.of("Kids")));
    const kids: { dict: PDFDict; ref: string | null }[] = [];
    if (kidsArr instanceof PDFArray) {
      for (let i = 0; i < kidsArr.size(); i++) {
        const k = lookupDict(kidsArr, i);
        if (k) kids.push(k);
      }
    }
    const fieldKids = kids.filter((k) => safe(() => k.dict.has(PDFName.of("T"))));
    if (fieldKids.length > 0) {
      for (const k of fieldKids) visit(k.dict, k.ref, name, nextFt, nextFf, depth + 1);
      return;
    }

    // A terminal field: its kids (if any) are widgets.
    const widgets = kids.length ? kids.map((k) => k.dict) : [node];
    const widgetRefs = kids.length ? kids.map((k) => k.ref ?? "") : [ref ?? ""];
    const kind = kindOf(nextFt, nextFf);
    let label = text(safe(() => node.lookup(PDFName.of("TU"))));
    if (!label && kind === "button") label = widgets.map(captionOf).find((c) => c) ?? null;
    const field: RawField = { name: name || "(unnamed)", kind, label, required: (nextFf & FF_REQUIRED) !== 0, widgets, widgetRefs };
    if (kind === "radio") {
      field.group = field.name;
      field.options = widgets.length;
    } else if (kind === "checkbox" && parentName) {
      field.group = parentName;
    }
    out.push(field);
  };

  for (let i = 0; i < roots.size(); i++) {
    const r = lookupDict(roots, i);
    if (r) visit(r.dict, r.ref, "", null, 0, 0);
  }
  return { fields: out, truncated };
}

interface PageFacts {
  /** Widget object ref -> 1-based page number. */
  pageOfWidget: Map<string, number>;
  /** Pages that have widgets, with their /Tabs value. */
  withWidgets: { page: number; tabs: string | null }[];
}

function pageFacts(doc: PDFDocument): PageFacts {
  const pageOfWidget = new Map<string, number>();
  const withWidgets: PageFacts["withWidgets"] = [];
  const pages = doc.getPages();
  pages.forEach((p, idx) => {
    const annots = safe(() => p.node.lookup(PDFName.of("Annots")));
    if (!(annots instanceof PDFArray)) return;
    let hasWidget = false;
    for (let i = 0; i < annots.size(); i++) {
      const a = lookupDict(annots, i);
      if (!a || nameOf(safe(() => a.dict.lookup(PDFName.of("Subtype")))) !== "Widget") continue;
      hasWidget = true;
      if (a.ref) pageOfWidget.set(a.ref, idx + 1);
    }
    if (hasWidget) withWidgets.push({ page: idx + 1, tabs: nameOf(safe(() => p.node.lookup(PDFName.of("Tabs")))) });
  });
  return { pageOfWidget, withWidgets };
}

function rectOf(widget: PDFDict): { x: number; y: number } | null {
  const r = safe(() => widget.lookup(PDFName.of("Rect")));
  if (!(r instanceof PDFArray) || r.size() < 4) return null;
  const n = [0, 1, 2, 3].map((i) => {
    const v = safe(() => r.lookup(i));
    return v instanceof PDFNumber ? v.asNumber() : NaN;
  });
  if (n.some(Number.isNaN)) return null;
  return { x: Math.min(n[0], n[2]), y: Math.max(n[1], n[3]) };
}

/** True when any structure element is a Form, searching the tree with a size and depth cap. */
export function hasFormElements(doc: PDFDocument): boolean {
  const root = safe(() => doc.catalog.lookup(PDFName.of("StructTreeRoot")));
  if (!(root instanceof PDFDict)) return false;
  const seen = new Set<string>();
  let visited = 0;
  const walk = (node: unknown, depth: number): boolean => {
    if (node == null || depth > MAX_STRUCT_DEPTH || visited > MAX_STRUCT_NODES) return false;
    if (node instanceof PDFRef) {
      const key = node.toString();
      if (seen.has(key)) return false;
      seen.add(key);
      return walk(safe(() => doc.context.lookup(node)), depth);
    }
    visited++;
    if (node instanceof PDFArray) {
      for (let i = 0; i < node.size(); i++) if (walk(safe(() => node.get(i)), depth + 1)) return true;
      return false;
    }
    if (!(node instanceof PDFDict)) return false;
    if (nameOf(safe(() => node.lookup(PDFName.of("S")))) === "Form") return true;
    return walk(safe(() => node.get(PDFName.of("K"))), depth + 1);
  };
  return walk(root, 0);
}

function issue(code: string, text: string, wcag: string[], names: string[], count = names.length): FormIssue {
  return { code, text, wcag, count, fields: names.slice(0, MAX_ISSUE_NAMES) };
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

export interface FormContext {
  tagged: boolean;
  textSample: string;
  /** File name or URL, used only to guess that a file with no fields was meant to be a form. */
  name?: string;
}

function looksLikeForm(ctx: FormContext, pages: number): boolean {
  if (pages > 10) return false;
  const name = (ctx.name ?? "").replace(/[_\-+.%/]|\.pdf$/gi, " ");
  const head = ctx.textSample.slice(0, 300);
  const re = /\b(application|form|request)\b/i;
  return re.test(name.split(/\s+/).slice(-8).join(" ")) || re.test(head);
}

/**
 * Read the fillable form of a PDF and list what would stop someone using it with a screen reader or
 * keyboard. Returns undefined when there is no form worth reporting. Never throws.
 */
export function readPdfForm(doc: PDFDocument, ctx: FormContext): FormSummary | undefined {
  try {
    const acro = safe(() => doc.catalog.lookup(PDFName.of("AcroForm")));
    const xfa = acro instanceof PDFDict && safe(() => acro.has(PDFName.of("XFA"))) === true;
    const { fields: raw } = collect(doc);
    const facts = pageFacts(doc);

    const pageOf = (f: RawField): number | undefined => {
      for (const r of f.widgetRefs) {
        const p = r ? facts.pageOfWidget.get(r) : undefined;
        if (p) return p;
      }
      return undefined;
    };
    const placed = raw.map((f, i) => ({ f, i, page: pageOf(f), pos: rectOf(f.widgets[0]) }));
    placed.sort((a, b) => {
      if ((a.page ?? 1e9) !== (b.page ?? 1e9)) return (a.page ?? 1e9) - (b.page ?? 1e9);
      if (a.pos && b.pos) {
        if (Math.abs(a.pos.y - b.pos.y) > 6) return b.pos.y - a.pos.y;
        if (a.pos.x !== b.pos.x) return a.pos.x - b.pos.x;
      }
      return a.i - b.i;
    });

    const fields: FormFieldInfo[] = placed.slice(0, MAX_FORM_FIELDS).map(({ f, page }) => {
      const info: FormFieldInfo = { name: f.name, kind: f.kind, label: f.label, required: f.required };
      if (page) info.page = page;
      if (f.group) info.group = f.group;
      if (f.options !== undefined) info.options = f.options;
      return info;
    });

    const issues: FormIssue[] = [];
    const total = raw.length;

    if (total === 0 && !xfa) {
      if (!looksLikeForm(ctx, doc.getPageCount())) return undefined;
      issues.push(
        issue("fillable-missing", "This looks like a form but has no fillable fields, so people have to print it and write by hand. Is a fillable or web version needed?", [], [], 0),
      );
      return { kind: "pdf", fieldCount: 0, fields: [], issues };
    }

    const unlabeled = placed.filter(({ f }) => !f.label).map(({ f }) => f.name);
    if (unlabeled.length) {
      issues.push(
        issue("no-label", `${unlabeled.length} of ${plural(total, "field")} ${unlabeled.length === 1 ? "has" : "have"} no label, so a screen reader cannot say what to enter.`, ["1.3.1", "3.3.2", "4.1.2"], unlabeled),
      );
    }

    if (total > 0 && (!ctx.tagged || !hasFormElements(doc))) {
      issues.push(
        issue(
          "no-structure",
          ctx.tagged
            ? "The file is tagged, but none of the fields are tagged as Form elements, so assistive technology may skip them."
            : "The file has fields but no tags, so assistive technology cannot tell how the fields relate to the text.",
          ["1.3.1", "4.1.2"],
          [],
          total,
        ),
      );
    }

    const badTabs = facts.withWidgets.filter((p) => p.tabs !== "S");
    if (badTabs.length) {
      issues.push(
        issue("tab-order", `Tab order is not set to follow the document structure on ${plural(badTabs.length, "page")}, so keyboard users may jump around the form.`, ["2.4.3"], badTabs.map((p) => `page ${p.page}`)),
      );
    }

    const saysRequired = /\brequired\b/i.test(ctx.textSample) || raw.some((f) => /\brequired\b/i.test(f.name));
    if (total > 0 && saysRequired && !raw.some((f) => f.required)) {
      issues.push(
        issue("no-required-mark", "The form mentions required fields, but no field is marked required, so a screen reader cannot announce which ones must be filled in.", ["3.3.2"], [], total),
      );
    }

    if (xfa) {
      issues.push(
        issue("xfa", "This is a dynamic (XFA) form. Many screen readers and viewers cannot read these, so it needs rebuilding as a standard PDF form or a web form.", ["4.1.2"], [], total),
      );
    }

    const summary: FormSummary = { kind: "pdf", fieldCount: total, fields, issues };
    if (total > fields.length) summary.fieldsTruncated = true;
    return summary;
  } catch {
    return undefined;
  }
}
