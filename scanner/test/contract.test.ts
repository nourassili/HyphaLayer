import assert from "node:assert/strict";
import test from "node:test";
import { fail, groupFailures, ok } from "../src/contract.ts";
import type { PdfResult } from "../src/types.ts";

test("ok and fail build the two response shapes", () => {
  assert.deepEqual(ok({ a: 1 }), { ok: true, data: { a: 1 } });
  assert.deepEqual(ok([], { page: 1, pageSize: 50, total: 0 }).meta, { page: 1, pageSize: 50, total: 0 });
  assert.deepEqual(fail("UNAUTHORIZED", "Enter the access code."), {
    ok: false,
    error: { code: "UNAUTHORIZED", message: "Enter the access code." },
  });
});

test("groupFailures counts by code, busiest first, and skips files that worked", () => {
  const miss = (n: number): PdfResult => ({
    url: `https://example.test/${n}.pdf`,
    hint: "unreadable",
    failure: { stage: "fetch", code: "HTTP_ERROR", message: "HTTP 404", httpStatus: 404 },
  });
  const results: PdfResult[] = [
    { url: "https://example.test/ok.pdf", hint: "verify" },
    { url: "https://example.test/html.pdf", hint: "unreadable", failure: { stage: "fetch", code: "NOT_PDF", message: "response is not a PDF" } },
    ...[1, 2, 3, 4, 5, 6, 7].map(miss),
  ];
  const groups = groupFailures(results);
  assert.deepEqual(groups.map((g) => [g.code, g.count]), [["HTTP_ERROR", 7], ["NOT_PDF", 1]]);
  assert.equal(groups[0].examples.length, 5);
});
