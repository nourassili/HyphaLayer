import type { PageResult, PdfResult, ReviewNote, ScanReview, ScanSummary } from "./types.ts";

export const DEFAULT_MODEL = "gpt-4o-mini";
export const MAX_REVIEW_PAGES = 8;
export const MAX_REVIEW_PDFS = 8;

const SYSTEM = [
  "You review website accessibility evidence.",
  "You do not decide whether a site conforms to WCAG.",
  "Judge only what the evidence shows: whether image text and link names make sense, whether heading levels look skipped, what a PDF is for, and one disposition of archive, replace-with-html, remediate, or needs-person.",
  'Return JSON {"notes":[{"url":"...","kind":"page"|"pdf","text":"one sentence","confidence":"high"|"low"}]}.',
  "Use high only when the evidence states the fact directly.",
].join(" ");

/** The key from the environment. Empty or missing means the review step stays off. */
export function reviewKey(): string | undefined {
  const key = process.env.OPENAI_API_KEY?.trim();
  return key || undefined;
}

/** Read KEY=value lines. Existing environment variables are left as they are. */
export function loadEnvFile(text: string): void {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const name = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[name] === undefined) process.env[name] = value;
  }
}

export interface ReviewPayload {
  pages: ReturnType<typeof pagePayload>[];
  pdfs: ReturnType<typeof pdfPayload>[];
  omitted: number;
}

export function buildPayload(summary: ScanSummary): ReviewPayload {
  const pages = summary.pages.slice(0, MAX_REVIEW_PAGES).map(pagePayload);
  const pdfs = summary.pdfs.slice(0, MAX_REVIEW_PDFS).map(pdfPayload);
  const omitted =
    Math.max(0, summary.pages.length - pages.length) + Math.max(0, summary.pdfs.length - pdfs.length);
  return { pages, pdfs, omitted };
}

function pagePayload(p: PageResult) {
  const findings = [...new Set(p.violations.map((v) => v.help))].slice(0, 8);
  return {
    url: p.url,
    title: p.title,
    tree: (p.tree ?? "").slice(0, 2_000),
    imagesMissingAlt: (p.images ?? []).filter((img) => !img.alt).map((img) => img.src).slice(0, 15),
    emptyLinks: (p.links ?? []).filter((link) => !link.name).map((link) => link.href).slice(0, 15),
    findings,
  };
}

function pdfPayload(p: PdfResult) {
  return {
    url: p.url,
    hint: p.hint,
    title: p.title ?? "",
    headings: p.structure?.headings.slice(0, 8) ?? [],
    tables: p.structure?.tables ?? 0,
    headerCells: p.structure?.headerCells ?? 0,
    figures: p.structure?.figures ?? 0,
    figuresWithAlt: p.structure?.figuresWithAlt ?? 0,
    textSample: (p.textSample ?? "").slice(0, 1_500),
  };
}

/** Keep notes that name a page or PDF we sent. Drop anything else. */
export function parseReview(body: string, allowed: Set<string>): ReviewNote[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  const notes = (data as { notes?: unknown } | null)?.notes;
  if (!Array.isArray(notes)) return [];
  const out: ReviewNote[] = [];
  for (const note of notes) {
    if (!note || typeof note !== "object") continue;
    const item = note as Record<string, unknown>;
    const url = typeof item.url === "string" ? item.url : "";
    const kind = item.kind === "pdf" ? "pdf" : item.kind === "page" ? "page" : null;
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!url || !kind || !text || !allowed.has(url)) continue;
    out.push({
      url,
      kind,
      text: text.slice(0, 500),
      confidence: item.confidence === "high" ? "high" : "low",
    });
  }
  return out;
}

export interface ReviewOptions {
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Ask a model to comment on the saved evidence. Returns undefined when no API key is set,
 * so a scan still finishes with nothing but the automated checks.
 */
export async function reviewScan(summary: ScanSummary, opts: ReviewOptions = {}): Promise<ScanReview | undefined> {
  const apiKey = opts.apiKey ?? reviewKey();
  if (!apiKey) return undefined;
  const payload = buildPayload(summary);
  const model = opts.model ?? (process.env.OPENAI_MODEL?.trim() || DEFAULT_MODEL);
  if (payload.pages.length === 0 && payload.pdfs.length === 0) return { model, notes: [], omitted: 0 };

  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: JSON.stringify({ pages: payload.pages, pdfs: payload.pdfs }) },
      ],
    }),
  });
  if (!res.ok) throw new Error(`review request failed: HTTP ${res.status}`);
  const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const content = json.choices?.[0]?.message?.content ?? "";
  const allowed = new Set([...payload.pages.map((p) => p.url), ...payload.pdfs.map((p) => p.url)]);
  return { model, notes: parseReview(content, allowed), omitted: payload.omitted };
}
