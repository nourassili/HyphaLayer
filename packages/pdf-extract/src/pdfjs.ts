/** pdf.js is large and only needed when text is read, so it is loaded on demand. */
export async function openWithPdfjs<T>(
  bytes: Uint8Array,
  fn: (pdf: import("pdfjs-dist/types/src/display/api").PDFDocumentProxy) => Promise<T>,
): Promise<T> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // pdf.js takes ownership of the buffer it is given, so hand it a copy.
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  const pdf = await task.promise;
  try {
    return await fn(pdf);
  } finally {
    await task.destroy();
  }
}
