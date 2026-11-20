# MyceliaCheck

A draft WCAG 2.1 AA accessibility scanner for public websites, aimed at local-government-style sites.

It crawls a site, runs [axe-core](https://github.com/dequelabs/axe-core) on each page, groups repeated failures, checks linked PDFs, and writes an HTML report.

## Why

Under the DOJ's ADA Title II web rule, US state and local governments must make their web content and mobile apps meet WCAG 2.1 Level AA. In April 2026 the DOJ [extended the compliance dates](https://www.federalregister.gov/documents/2026/04/20/2026-07663/extension-of-compliance-dates-for-nondiscrimination-on-the-basis-of-disability-accessibility-of-web) by one year:

| Entity | Compliance date |
| --- | --- |
| Population of 50,000 or more | April 26, 2027 |
| Population under 50,000, and special district governments | April 26, 2028 |

The rule has exceptions, such as archived content and some pre-existing documents. Existing ADA obligations also still apply before these dates. This tool does not decide which exceptions apply to you. See the [DOJ fact sheet](https://www.ada.gov/resources/2024-03-08-web-rule/) and ask counsel.

Most scanners hand a small town a 400-item list with no priority. This project aims to help decide what to fix first, what is a vendor template problem versus a content problem, and which PDFs need work. Today it covers scanning, grouping, vendor/site-wide tagging, PDF triage hints and scan comparison.


## Features

- **Crawl**: follows internal links, with optional seed URLs and sitemap discovery
- **Scan**: axe-core via Playwright, with screenshot evidence
- **Group**: collapses repeated failures into one finding
- **PDFs**: finds and analyzes linked PDFs
- **Platform detection**: identifies CMSs such as CivicPlus, Revize, Drupal and WordPress
- **Compare**: shows new, fixed and unchanged issues against a previous scan
- **AI review** (optional): an OpenAI model adds notes on the saved evidence. It does not decide WCAG conformance.

## Usage

Requires Node.js 20 or newer.

```bash
cd scanner
npm install
npx playwright install chromium
npm run scan -- https://example.com
```

Outputs `reports/report.html`, plus a `.json` file and a screenshots folder next to it.

Options:

| Flag | Purpose |
| --- | --- |
| `--max-pages <n>` | Page limit (default 30) |
| `--delay-ms <n>` | Pause between requests to the site (default 1000). A longer `Crawl-delay` in `robots.txt` wins, up to 30 seconds. |
| `--out <path>` | Report path (default `reports/report.html`) |
| `--json <path>` | Where to save the scan data (default: next to the report) |
| `--sitemap`, `--seed <url>` | Add pages beyond link crawling |
| `--skip-pdfs` | Skip PDF analysis |
| `--max-pdfs <n>` | Cap on PDFs downloaded and analyzed (default 100) |
| `--max-verify <n>` | Cap on `HEAD` requests used to identify extensionless document links (default 100) |
| `--compare <prev.json>` | Diff against an earlier scan |
| `--skip-review` | Disable AI review |
| `--ignore-robots` | Do not read `robots.txt`. Only for sites you own or have permission to scan. |
| `--population <n>` | Town population. Picks the ADA compliance date: 50,000 or more is April 26, 2027, under 50,000 is April 26, 2028. |
| `--compliance-date <YYYY-MM-DD>` | Set the compliance date directly. Overrides `--population`. Default: 2027-04-26. |

For AI review, copy `scanner/.env.example` to `scanner/.env` and set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. Without a key, the scan still runs on axe-core and the PDF checks.

### PDF triage hints

Each PDF gets a hint based on its structure. A hint says what kind of work is likely, not whether the file conforms.

| Hint | Meaning |
| --- | --- |
| `scanned` | No extractable text. Needs OCR before it can be tagged. |
| `untagged` | Has text but no structure tree. Needs tagging. |
| `incomplete` | Tagged, but missing a title or language. |
| `verify` | Tagged with title and language. A person still has to check it. |
| `encrypted` | Encrypted. Text was not sampled, so check by hand. |
| `unreadable` | Could not be downloaded or parsed. |

### Archive hints (the pre-existing documents exception)

The ADA rule can exempt PDFs posted before the compliance date, but not if people still use the file to apply for or reach a service. Each analyzed PDF gets a hint from two facts: its date, and which pages link to it.

| Hint | Meaning |
| --- | --- |
| Likely still in use | Linked from a transactional page (pay, bill, permit, license, apply, form, request, register, renew, enroll), or the file name looks like a form. A generic `/services/` section does not count. Fix these first, whatever the date. |
| Possible archive candidate | Dated before the compliance date and not linked from a service page. |
| Dated after the deadline | Modified on or after the compliance date. The exception does not cover it. |
| Date unknown | No usable date in the file or from the server. |

These are hints, not legal conclusions. A file's modified date is not the date it was posted, metadata is often missing or wrong, and a link from a service page is judged from the page address, not the page's meaning. A person, and ideally counsel, decides.

### Forms (fillable PDFs)

PDFs with an AcroForm get a `form` summary: field count, the first 60 fields (kind, name, page, tooltip, required flag; a radio group is one field) and a list of issues. Checked:

- fields with no tooltip (/TU) or button caption (WCAG 1.3.1, 3.3.2, 4.1.2)
- the file is untagged, or tagged with no Form elements in the structure tree (1.3.1, 4.1.2)
- pages with fields whose tab order is not "use document structure" (2.4.3)
- text says "required" but no field has the required flag (3.3.2)
- XFA (dynamic) forms (4.1.2)
- a file that looks like a form (name or opening text) but has no fields: raised as a question, not a failure

A form with unlabeled fields in a file that is in use is rated critical in the worklist; other form problems on such a file are at least serious. Not checked: whether tooltips are meaningful, whether the tab order matches the visual order, field help text, error handling, or whether a field's tag really sits in the right place. Encrypted files are not read. Web forms are a separate check.

### Forms (web)

Every `<form>`, and every group of fields with a button that is not inside a `<form>`, gets a `forms` entry on its page: the fields (name, kind, label and where the label came from, required, group), whether it looks multi-step, and a list of issues. Embedded form, survey, booking and payment tools (Typeform, JotForm, Google Forms, Paymentus and similar, matched by host) are listed as a form with no fields. axe still reports controls with no name at all; the form check adds only what axe does not:

- radio or checkbox groups with no `fieldset`/`legend` or named `role=group` (1.3.1, 3.3.2)
- fields whose only name is a placeholder (3.3.2, 1.3.1)
- fields that look required (asterisk or the word "required") with no `required`/`aria-required` (3.3.2, 4.1.2)
- personal-data fields (name, email, phone, address, birth date, card number...) with no `autocomplete` (1.3.5)
- visible error messages, or `aria-invalid` fields, not tied to a field with `aria-describedby`/`aria-errormessage` (3.3.1, 4.1.3)
- a form with several fields and no submit button (2.1.1); controls with a positive `tabindex` (2.4.3)

Only flagged, never passed or failed: a CAPTCHA (1.1.1, 3.3.8), an embedded form tool whose fields cannot be seen (ask the vendor for a VPAT), multi-step forms (errors, progress and focus between steps), and file uploads (keyboard use, drag-and-drop alternative). These become worklist items worded "check by hand" that stay open until a person marks them verified; a re-check can say they are gone but never that they work. Error handling can only be judged from messages on the page at scan time; messages that appear after a failed submit have to be tested by hand. Items for the same form on several pages are one item.

## Limitations

- **Only scan sites you are allowed to scan.** The crawler obeys `robots.txt` (Allow, Disallow, wildcards and `Crawl-delay`) and identifies itself as `MyceliaCheckScanner`. Pages and PDFs it disallows are skipped and listed in the report. If `robots.txt` returns a server error or cannot be reached, the site is left alone. A missing `robots.txt` (404) allows everything. `--ignore-robots` turns this off, for sites you own or have permission to scan. Keep `--delay-ms` polite.
- **Not a conformance verdict.** Automated checks catch only part of WCAG. The report is a draft to work from. Never describe a site as "compliant" because of it.
- **Coverage is capped.** The crawl stops at `--max-pages`, and PDF analysis stops at `--max-pdfs`.
- **AI review sends data to a third party.** With `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` set, trimmed page text, link and image names, and PDF text samples are sent to that provider. Use `--skip-review` or leave the keys unset for content you cannot share. Review notes are suggestions, shown separately from axe findings.

## How information flows

![MyceliaCheck workflow](scanner/workflow.png)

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

## The web app

`npm run serve` starts the web app (set `WRITE_CODE` in `scanner/.env`; `npm run worker` analyzes saved PDFs in a second terminal). It has three views, built around the loop in the diagram above:

| View | What it is for |
| --- | --- |
| **Dashboard** | One headline (files left before the deadline), a thread of five stages (to decide, to fix, in progress, to verify, done), a short "what needs you next" list, recent activity, and the evidence trail download. |
| **Review queue** | Every PDF from the site you scanned last, with the buttons for its stage: decide (fix, archive, keep, replace, or approve a model suggestion), give it to the agency or the vendor, mark it fixed, re-scan, confirm. Each file opens in a drawer with its scan results and history. |
| **Scan a website** | Crawl a site, then save the PDFs it found in one step. |

A file's stage comes from its decision and its work state, so it cannot drift: *undecided* is to decide; *archive* and *keep* are done; *fix* and *replace* go to fix, then in progress (once someone owns it), then to verify (marked fixed), then done (a person confirmed it after a re-scan). A re-scan downloads the live file again and reports what changed. It never declares a file fixed: if the file still looks as broken as before, the work goes back to in progress, otherwise a person confirms.

The queue only holds the site scanned last. Scan another site and the review starts fresh; files from earlier scans stay in storage but are not shown, because the app has no sign-in to tell people apart.

Every decision, assignment, re-scan and confirmation is saved with its date on the file's record. `GET /api/documents/evidence.csv` exports the whole trail, oldest first.

The page is plain files in `scanner/src/web/` (no build step). Its two fonts, Public Sans and Source Serif 4, come from npm packages and are served by the app itself, so the page makes no third-party requests.

## Development

```bash
cd scanner
npm test          # run tests (needs Chromium: npx playwright install chromium)
npm run typecheck # type-check
```

## Layout

```
scanner/
  src/      crawl, robots, scan, group, pdf, triage, platform, compare, review, report, cli
  src/web/  the web app: index.html, app.css, app.js
  test/     unit and fixture tests
  fixtures/ sample site for tests
```

> Automated checks catch only part of WCAG. Treat results as a starting point, not a conformance verdict.
