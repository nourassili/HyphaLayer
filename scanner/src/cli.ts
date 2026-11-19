import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { compareScans, parseScan, serializeScan } from "./compare.ts";
import { crawl } from "./crawl.ts";
import { renderReport } from "./report.ts";
import { complianceDateFor, parseComplianceDate } from "./triage.ts";
import { loadEnvFile, reviewScan } from "./review.ts";

const USAGE =
  "Usage: npm run scan -- <url> [--max-pages 30] [--out reports/report.html] [--delay-ms 1000]\n" +
  "                       [--skip-pdfs] [--max-pdfs 100] [--max-verify 100]\n" +
  "                       [--seed <url>]... [--sitemap] [--json <path>] [--compare previous.json] [--skip-review]\n" +
  "                       [--ignore-robots]\n" +
  "                       [--population 25000 | --compliance-date 2028-04-26]";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "max-pages": { type: "string", default: "30" },
      out: { type: "string", default: "reports/report.html" },
      "delay-ms": { type: "string", default: "1000" },
      "skip-pdfs": { type: "boolean", default: false },
      "max-pdfs": { type: "string", default: "100" },
      "max-verify": { type: "string", default: "100" },
      seed: { type: "string", multiple: true },
      sitemap: { type: "boolean", default: false },
      json: { type: "string" },
      compare: { type: "string" },
      "skip-review": { type: "boolean", default: false },
      "ignore-robots": { type: "boolean", default: false },
      population: { type: "string" },
      "compliance-date": { type: "string" },
    },
  });

  const url = positionals[0];
  if (!url) {
    console.error(USAGE);
    process.exit(2);
  }
  try {
    new URL(url);
  } catch {
    console.error(`Not a valid URL: ${url}\n${USAGE}`);
    process.exit(2);
  }

  const maxPages = Number(values["max-pages"]);
  const delayMs = Number(values["delay-ms"]);
  const maxPdfs = Number(values["max-pdfs"]);
  const maxVerify = Number(values["max-verify"]);
  if (!Number.isInteger(maxPages) || maxPages < 1 || !Number.isFinite(delayMs) || delayMs < 0) {
    console.error(`Invalid --max-pages or --delay-ms.\n${USAGE}`);
    process.exit(2);
  }
  if (!Number.isInteger(maxPdfs) || maxPdfs < 0 || !Number.isInteger(maxVerify) || maxVerify < 0) {
    console.error(`Invalid --max-pdfs or --max-verify.\n${USAGE}`);
    process.exit(2);
  }

  let complianceDate: string | undefined;
  if (values["compliance-date"] !== undefined) {
    complianceDate = parseComplianceDate(values["compliance-date"]) ?? undefined;
    if (!complianceDate) {
      console.error(`Invalid --compliance-date (use YYYY-MM-DD).\n${USAGE}`);
      process.exit(2);
    }
  } else if (values.population !== undefined) {
    const population = Number(values.population);
    if (!Number.isInteger(population) || population < 0) {
      console.error(`Invalid --population.\n${USAGE}`);
      process.exit(2);
    }
    complianceDate = complianceDateFor(population);
  }

  // Read the previous scan first so a bad path fails before a long crawl.
  let previous;
  if (values.compare) {
    try {
      previous = parseScan(await readFile(values.compare, "utf8"));
    } catch (err) {
      console.error(`Cannot use --compare ${values.compare}: ${err instanceof Error ? err.message : err}`);
      process.exit(2);
    }
  }

  try {
    loadEnvFile(await readFile(".env", "utf8"));
  } catch {
    // No .env file. The review step stays off unless OPENAI_API_KEY is already set.
  }

  const out = values.out!;
  const summary = await crawl({
    startUrl: url,
    maxPages,
    delayMs,
    maxVerify,
    seeds: values.seed,
    sitemap: values.sitemap,
    maxPdfs: values["skip-pdfs"] ? undefined : maxPdfs,
    evidenceDir: out.replace(/\.html?$/i, "") + "-evidence",
    ignoreRobots: values["ignore-robots"],
    complianceDate,
  });
  await mkdir(dirname(out), { recursive: true });
  const comparison = previous ? compareScans(previous, summary) : undefined;
  if (!values["skip-review"]) {
    try {
      summary.review = await reviewScan(summary);
    } catch (err) {
      summary.reviewError = err instanceof Error ? err.message.split("\n")[0] : String(err);
    }
  }
  await writeFile(out, renderReport(summary, { comparison }), "utf8");

  // Saved next to the report so next month's scan can be compared with --compare.
  const jsonPath = values.json ?? out.replace(/\.html?$/i, "") + ".json";
  await mkdir(dirname(jsonPath), { recursive: true });
  await writeFile(jsonPath, serializeScan(summary), "utf8");

  console.log(
    `Scanned ${summary.pages.length} page(s), ${summary.findings.length} finding(s), ` +
      `${summary.skipped.length} skipped, ${summary.pdfLinks.length} PDF(s) found` +
      (summary.pdfsInspected ? `, ${summary.pdfs.length} analyzed` : "") +
      `. Report: ${out}, data: ${jsonPath}` +
      (summary.evidenceDir ? `, screenshots: ${summary.evidenceDir}` : "") +
      (summary.review ? `, review notes: ${summary.review.notes.length}` : summary.reviewError ? `, review failed: ${summary.reviewError}` : "") +
      (comparison
        ? `. Since last scan: ${comparison.added.length} new, ${comparison.fixed.length} fixed, ${comparison.unchanged.length} unchanged.`
        : "."),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
