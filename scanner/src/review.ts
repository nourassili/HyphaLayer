import type { ModelSuggestion } from "./contract.ts";
import type { PageResult, PdfResult, ReviewNote, ScanReview, ScanSummary } from "./types.ts";

export const DEFAULT_MODEL = "gpt-4o-mini";
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";
export const MAX_REVIEW_PAGES = 8;
export const MAX_REVIEW_PDFS = 8;
const ANTHROPIC_VERSION = "2023-06-01";

const SYSTEM = [
  "You review website accessibility evidence.",
  "You do not decide whether a site conforms to WCAG.",
  "Judge only what the evidence shows: whether image text and link names make sense, whether heading levels look skipped, what a PDF is for, and one disposition of archive, replace-with-html, remediate, or needs-person.",
  'Return JSON {"notes":[{"url":"...","kind":"page"|"pdf","text":"one sentence","confidence":"high"|"low"}]}.',
  "Use high only when the evidence states the fact directly.",
].join(" ");

export type ModelProvider = "anthropic" | "openai";

export interface ModelCall {
  provider: ModelProvider;
  apiKey: string;
  model: string;
  url: string;
}

/**
 * Which model call to make. An Anthropic key wins, including an Azure messages URL.
 * An OpenAI key is used only when no Anthropic key is set.
 * A key passed in options stays on the OpenAI path.
 */
export function resolveModel(opts: ReviewOptions = {}): ModelCall | undefined {
  const explicit = opts.apiKey?.trim();
  if (explicit) {
    return {
      provider: "openai",
      apiKey: explicit,
      model: opts.model?.trim() || process.env.OPENAI_MODEL?.trim() || DEFAULT_MODEL,
      url: "https://api.openai.com/v1/chat/completions",
    };
  }
  const anthropic = process.env.ANTHROPIC_API_KEY?.trim();
  if (anthropic) {
    return {
      provider: "anthropic",
      apiKey: anthropic,
      model: opts.model?.trim() || process.env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL,
      url: anthropicMessagesUrl(process.env.ANTHROPIC_BASE_URL),
    };
  }
  const openai = process.env.OPENAI_API_KEY?.trim();
  if (!openai) return undefined;
  return {
    provider: "openai",
    apiKey: openai,
    model: opts.model?.trim() || process.env.OPENAI_MODEL?.trim() || DEFAULT_MODEL,
    url: "https://api.openai.com/v1/chat/completions",
  };
}

/** The messages endpoint. A full URL is used as given. A host gets /v1/messages added. */
export function anthropicMessagesUrl(raw: string | undefined): string {
  const base = (raw?.trim() || "https://api.anthropic.com").replace(/\/$/, "");
  if (base.endsWith("/messages")) return base;
  if (base.endsWith("/v1")) return `${base}/messages`;
  return `${base}/v1/messages`;
}

/** The key from the environment. Empty or missing means the review step stays off. */
export function reviewKey(): string | undefined {
  return resolveModel()?.apiKey;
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

/** Drop a markdown fence so a JSON reply still parses. */
export function unwrapJson(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  return (fenced ? fenced[1] : trimmed).trim();
}

async function errorDetail(res: Response): Promise<string> {
  const detail = (await res.text()).replace(/\s+/g, " ").trim().slice(0, 240);
  return detail ? ` ${detail}` : "";
}

/** One completion. Anthropic uses the messages API. OpenAI uses chat completions. */
async function complete(call: ModelCall, system: string, user: string, doFetch: typeof fetch): Promise<string> {
  if (call.provider === "anthropic") {
    const res = await doFetch(call.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-key": call.apiKey,
        "x-api-key": call.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: call.model,
        max_tokens: 1024,
        system,
        messages: [{ role: "user", content: user }],
      }),
    });
    if (!res.ok) throw new Error(`model request failed: HTTP ${res.status}${await errorDetail(res)}`);
    const json = (await res.json()) as { content?: { text?: string }[] };
    return unwrapJson((json.content ?? []).map((part) => part.text ?? "").join(""));
  }

  const res = await doFetch(call.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${call.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: call.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`model request failed: HTTP ${res.status}${await errorDetail(res)}`);
  const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return unwrapJson(json.choices?.[0]?.message?.content ?? "");
}

/**
 * Ask a model to comment on the saved evidence. Returns undefined when no API key is set,
 * so a scan still finishes with nothing but the automated checks.
 */
export async function reviewScan(summary: ScanSummary, opts: ReviewOptions = {}): Promise<ScanReview | undefined> {
  const call = resolveModel(opts);
  if (!call) return undefined;
  const payload = buildPayload(summary);
  if (payload.pages.length === 0 && payload.pdfs.length === 0) return { model: call.model, notes: [], omitted: 0 };

  const content = await complete(call, SYSTEM, JSON.stringify({ pages: payload.pages, pdfs: payload.pdfs }), opts.fetchImpl ?? fetch);
  const allowed = new Set([...payload.pages.map((p) => p.url), ...payload.pdfs.map((p) => p.url)]);
  return { model: call.model, notes: parseReview(content, allowed), omitted: payload.omitted };
}

const SUGGEST_DECISIONS = new Set(["fix", "archive", "keep", "replace"]);

const SUGGEST_SYSTEM = [
  "You suggest what a clerk should do with one PDF from a local-government website.",
  "You do not decide, and you never say the file or the site conforms to WCAG.",
  "Choose exactly one of: fix (people still need it and it needs remediation), archive (it looks like an old record that can be archived), keep (still needed and nothing here shows it must be remediated), replace (it should become a web page).",
  'Return JSON {"decision":"fix"|"archive"|"keep"|"replace","text":"one sentence a clerk can act on","confidence":"high"|"low"}.',
  "Use high only when the evidence states the fact directly.",
].join(" ");

/** What the model is allowed to see for one stored PDF. */
export interface SuggestInput {
  url: string;
  hint?: string;
  use?: string;
  useReason?: string;
  title?: string | null;
  headings?: string[];
  textSample?: string;
  nextStep?: string;
}

/** A fresh model reply, before it is stored. suggestedAt is added when a person asks for it. */
export type FreshSuggestion = Omit<ModelSuggestion, "suggestedAt">;

export function suggestInputFrom(doc: {
  url: string;
  hint?: string;
  use?: string;
  useReason?: string;
  nextStep?: string;
  analysis?: { title: string | null; textSample: string; structure: { headings: string[] } };
}): SuggestInput {
  return {
    url: doc.url,
    hint: doc.hint,
    use: doc.use,
    useReason: doc.useReason,
    title: doc.analysis?.title,
    headings: doc.analysis?.structure.headings.slice(0, 12),
    textSample: (doc.analysis?.textSample ?? "").slice(0, 4_000),
    nextStep: doc.nextStep,
  };
}

/** Keep a reply that names one of the four decisions. Drop anything else. */
export function parseSuggestion(body: string): Omit<FreshSuggestion, "model"> | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const item = data as Record<string, unknown>;
  const decision = typeof item.decision === "string" ? item.decision : "";
  const text = typeof item.text === "string" ? item.text.trim() : "";
  if (!SUGGEST_DECISIONS.has(decision) || !text) return null;
  return {
    decision: decision as FreshSuggestion["decision"],
    text: text.slice(0, 500),
    confidence: item.confidence === "high" ? "high" : "low",
  };
}

/**
 * Ask a model what to do with one PDF. Returns undefined when no API key is set.
 * The caller stores the reply as a suggestion and leaves the person's decision alone.
 */
export async function suggestFromDocument(doc: SuggestInput, opts: ReviewOptions = {}): Promise<FreshSuggestion | undefined> {
  const call = resolveModel(opts);
  if (!call) return undefined;
  const content = await complete(
    call,
    SUGGEST_SYSTEM,
    JSON.stringify({
      url: doc.url,
      hint: doc.hint ?? "",
      use: doc.use ?? "",
      useReason: doc.useReason ?? "",
      title: doc.title ?? "",
      headings: doc.headings ?? [],
      nextStep: doc.nextStep ?? "",
      textSample: (doc.textSample ?? "").slice(0, 4_000),
    }),
    opts.fetchImpl ?? fetch,
  );
  const parsed = parseSuggestion(content);
  if (!parsed) throw new Error("the model did not return a usable suggestion");
  return { ...parsed, model: call.model };
}
