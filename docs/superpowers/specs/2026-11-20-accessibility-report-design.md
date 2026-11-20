# Accessibility report view and worklist

Date: 2026-11-20. Status: approved shape, building.

## Why

The static HTML report lists 13 findings, three overlapping PDF tables (220 rows, most "Undecided") and no way to act. Our agency audits a site with the client (a city, or a private firm such as a real-estate company) and then does the fixes. We need one view that tells us what is wrong, what to do about it, and where each thing stands.

Flow: **run a scan → it is saved → open the accessibility report view → work the list.**

## Goals

- One worklist across web pages, PDFs and media. One row per *thing to do*, not per error.
- Rank comes from axe severity only: critical P1, serious P2, moderate P3, minor P4.
- "What it's used for" (payments, applications, meetings, contact, general) is a **filter**, never the rank.
- Each item shows: what is wrong, who is affected, the fix (code before/after when possible), where (pages + screenshot with the element boxed), history.
- Our team moves items through: To do → In progress → (Waiting on client) → Fixed → Verified, or Not counted. A re-check re-runs the test and moves the item.
- Coverage is stated up front: pages and PDFs not checked are scan limits, not passes.
- Third-party problems (e.g. inside a YouTube iframe) are shown as "Not counted", outside totals.

## Non-goals (for now)

- No client-facing report view or button for it.
- No form for recording client answers. "Waiting on client" is only a status our team sets.
- No sign-in changes. No hand-tested "key tasks" table.

## Look

Work off `accessibility-action-mockups.html` (repo root) and `scanner/mockups/review-workspace.html` (workspace view only). Muted green, amber only for "needs attention", red text only for P1. Georgia/Source Serif headings, stat row with top border, list on the left, detail on the right (screenshot viewer + audit panel). The app's existing tokens in `src/web/app.css` apply.

## API (types in `src/contract.ts`: `ReportView`, `WorkItem`, `ItemStatus`, ...)

- `GET /api/report` → `ApiResponse<ReportView>` for the latest saved site. 404 `NO_SITE` when nothing has been scanned.
- `PATCH /api/report/items/:id` body `{ status?: ItemStatus, note?: string }` → `ApiResponse<WorkItem>`. Every change adds a history entry.
- `POST /api/report/items/:id/recheck` → `ApiResponse<{ item: WorkItem; outcome: "gone" | "still_there" | "could_not_check"; text: string }>`. Web: re-run axe for the item's rules on its pages (cap 5). PDF: existing `rescanDocument`. Gone → `verified`; still there after `fixed` → back to `in_progress`.
- `GET /api/report/export.csv` → the worklist as CSV.
- `GET /api/shots/<key>` → a saved screenshot (PNG/JPEG).

## How items are built (data side)

- **Web.** Start from `groupFindings`. Then merge findings that are one fix:
  (a) same rule, same page set, selectors equal once trailing digits in ids are dropped (`#lib-1`, `#lib-3` → one item);
  (b) `link-in-text-block` and `color-contrast` findings in page content merge into one item per rule ("likely one stylesheet rule"), keeping the sub-groups as examples.
  Owner: `third-party` when the element is inside a cross-origin iframe; `template` when the finding is sitewide; else `content`.
- **PDF.** In-use files are one item each. Files the triage calls archive candidates are grouped by folder (e.g. `/media/rfps_docs/`, 104 files → one item). Unreadable files form one group. Severity for PDFs (our call, since axe has none): in use and scanned/untagged/encrypted → critical; in use and incomplete → serious; unreadable → moderate; archive-candidate groups → minor.
- **Media.** The scan records iframes from video hosts (YouTube, Vimeo, ...) and `<video>`/`<audio>` with whether a captions/subtitles `<track>` exists. One item per page with media. Captions are "unknown, check by hand" for hosted players. Severity serious.
- **Used for.** From page URL, title and outbound links (e.g. a link to a payment processor → payments). An item's `usedFor` is the union over its pages.
- **Status store.** `items/<host>/<itemId>.json` holds status + history, so state survives new scans of the same site. On a new scan, an item that is no longer found and was `fixed` becomes `verified` with a "not found in scan of <date>" history line; an `open` item no longer found also becomes `verified` with that line.
- **Screenshots.** The server scan saves one full-page screenshot per page into storage and the scan records each element's bounding box (plain selectors only) and page size.
- **Bug.** Encrypted PDFs currently show encrypted bytes as title and language. Return null for both when the file is encrypted.

## Left to the builders

Exact layout details, CSV columns, copy wording within the app's plain-language style, test shape.
