import { openWithPdfjs } from "./pdfjs.ts";
import { squash } from "./util.ts";

/** Text is only looked for on the first few pages; that is enough to tell a text PDF from a scan. */
export const TEXT_PAGES = 3;
/** How much of that text is kept for a later review step. */
export const MAX_TEXT_SAMPLE = 4_000;
/** Fewer non-space characters than this counts as "no text". Applies to a page and to the sample as a whole. */
export const MIN_TEXT_CHARS = 25;

export interface PageText {
  page: number;
  /** Non-space characters on the page. */
  charCount: number;
  isScanned: boolean;
}

export interface TextSample {
  /** Capped text from the sampled pages. Empty when there is none. */
  sample: string;
  pages: PageText[];
  /** True when the sampled pages together have enough text to be a text document. */
  hasText: boolean;
}

export const EMPTY_TEXT_SAMPLE: TextSample = { sample: "", pages: [], hasText: false };

/** Read text from the first pages and count characters per page so scanned pages can be told apart. */
export function sampleText(bytes: Uint8Array): Promise<TextSample> {
  return openWithPdfjs(bytes, async (pdf) => {
    const parts: string[] = [];
    const pages: PageText[] = [];
    let sampleLen = 0;
    let total = 0;
    const last = Math.min(pdf.numPages, TEXT_PAGES);
    for (let n = 1; n <= last; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      let chars = 0;
      for (const item of content.items) {
        if (!("str" in item)) continue;
        chars += item.str.replace(/\s+/g, "").length;
        if (sampleLen < MAX_TEXT_SAMPLE) {
          parts.push(item.str);
          sampleLen += item.str.length;
        }
      }
      page.cleanup();
      total += chars;
      pages.push({ page: n, charCount: chars, isScanned: chars < MIN_TEXT_CHARS });
    }
    return { sample: squash(parts.join(" ")).slice(0, MAX_TEXT_SAMPLE), pages, hasText: total >= MIN_TEXT_CHARS };
  });
}
