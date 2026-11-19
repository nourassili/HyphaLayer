# hyphalayer

A draft WCAG 2.1 AA accessibility scanner for public websites, aimed at local-government-style sites.

It crawls a site, runs [axe-core](https://github.com/dequelabs/axe-core) on each page, groups repeated failures, checks linked PDFs, and writes an HTML report.


## Features

- **Crawl**: follows internal links, with optional seed URLs and sitemap discovery
- **Scan**: axe-core via Playwright, with screenshot evidence
- **Group**: collapses repeated failures into one finding
- **PDFs**: finds and analyzes linked PDFs
- **Platform detection**: identifies CMSs such as CivicPlus, Revize, Drupal and WordPress
- **Compare**: shows new, fixed and unchanged issues against a previous scan
- **AI review** (optional): an OpenAI model adds notes on the saved evidence. It does not decide WCAG conformance.

## Usage

```bash
cd scanner
npm install
npx playwright install chromium
npm run scan -- https://example.com
```

Outputs `reports/report.html`, plus a `.json` file and a screenshots folder next to it.

Common options:

| Flag | Purpose |
| --- | --- |
| `--max-pages <n>` | Page limit (default 30) |
| `--out <path>` | Report path |
| `--sitemap`, `--seed <url>` | Add pages beyond link crawling |
| `--skip-pdfs` | Skip PDF analysis |
| `--compare <prev.json>` | Diff against an earlier scan |
| `--skip-review` | Disable AI review |

For AI review, copy `scanner/.env.example` to `scanner/.env` and set `OPENAI_API_KEY`. Without a key, the scan still runs on axe-core and the PDF checks.

## How information flows

![hyphalayer workflow](scanner/workflow.png)

### 1. End to end

```mermaid
flowchart LR
    CLI["CLI<br/>url + flags"] --> Crawl

    subgraph Collect
        Crawl["Crawl<br/>(Playwright)"] --> Scan["Scan each page<br/>(axe-core)"]
        Crawl --> PDF["Inspect PDFs"]
    end

    Scan --> Group["Group repeated<br/>failures"]
    Group --> Summary[("ScanSummary")]
    PDF --> Summary

    Summary --> Review["AI review<br/>(optional)"]
    Review --> Summary
    Prev[("Previous scan .json")] --> Compare
    Summary --> Compare["Compare<br/>(optional)"]

    Summary --> Report
    Compare --> Report["Render report"]

    Report --> HTML[/"report.html"/]
    Summary --> JSON[/"report.json"/]
    Scan --> Shots[/"screenshots"/]
```

### 2. Inside the crawl

```mermaid
flowchart TD
    Start["Start URL + --seed URLs"] --> Queue
    Sitemap["--sitemap<br/>(robots.txt, sitemap.xml)"] --> Classify

    Queue["Page queue"] --> Load["Load page"]
    Load -->|"HTTP error or not HTML"| Skipped[/"Skipped list"/]
    Load -->|ok| Links["Collect links"]
    Links --> Classify{"Classify link"}

    Classify -->|"same-site page"| Queue
    Classify -->|".pdf"| PdfList["PDF list"]
    Classify -->|"document-like path"| Probe["HEAD request"]
    Classify -->|"external or other"| Drop["Ignored"]

    Probe -->|PDF| PdfList
    Probe -->|HTML| Queue
    Probe -->|other| Drop

    Load -->|ok| Axe["axe-core scan<br/>+ evidence + screenshot"]
    Axe --> Pages[("Page results")]
    PdfList --> Inspect["Download and analyze"]
    Inspect --> PdfResults[("PDF results")]
```

The crawl stops at `--max-pages`. Links found on loaded pages are preferred over sitemap-only URLs, which fill whatever budget is left (key resident-service URLs first).

### 3. What each stage produces

```mermaid
flowchart LR
    A["axe-core"] -->|"Violation<br/>one element, one page"| B["Group"]
    B -->|"Finding<br/>one problem, many pages<br/>with a stable key"| C["Report"]
    P["PDF analysis"] -->|"PdfResult<br/>tagged? text? title? hint"| C
    E["Page evidence<br/>tree, images, links"] -->|"text only"| R["AI review"]
    P -->|"headings, text sample"| R
    R -->|"ReviewNote<br/>one sentence + confidence"| C
    B -->|"stable keys"| D["Compare"]
    D -->|"new / fixed / unchanged"| C
```

The AI step only sees text: a trimmed accessibility tree, image and link names, and PDF text samples. It does not see screenshots. Its notes are shown separately from the axe findings.

## Development

```bash
npm test          # run tests
npm run typecheck # type-check
```

## Layout

```
scanner/
  src/      crawl, scan, group, pdf, platform, compare, review, report, cli
  test/     unit and fixture tests
  fixtures/ sample site for tests
```

> Automated checks catch only part of WCAG. Treat results as a starting point, not a conformance verdict.
