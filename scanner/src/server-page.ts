/**
 * The single page the server serves. Plain HTML, CSS and a little script, no build step.
 * No backticks or dollar-brace in here: the whole page is one template string.
 *
 * Three tabs on one page, in the order the work happens: crawl a site, store its PDFs,
 * analyze the stored copies. Spacing comes from one scale (--s1 to --s7) and every
 * gap on the page is one of those steps. Status is always written out in words.
 */
export const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MyceliaCheck scanner</title>
<style>
  :root {
    --ground: #e9eeea;
    --panel: #f8faf7;
    --sunk: #dfe7e2;
    --ink: #17262a;
    --muted: #485a55;
    --line: #bccac3;
    --line-strong: #7d908a;
    --thread: #2c6a59;
    --action: #134e41;
    --action-ink: #f8faf7;
    --bad: #9a2026;
    --warn: #86490b;
    --focus: #0b62a4;
    --radius: 4px;
    /* The spacing scale. Every gap, padding and margin below is one of these. */
    --s1: 4px; --s2: 8px; --s3: 12px; --s4: 16px; --s5: 24px; --s6: 32px; --s7: 48px;
    --serif: Charter, "Iowan Old Style", "Bitstream Charter", Georgia, serif;
    --sans: "Avenir Next", "Segoe UI", Roboto, system-ui, sans-serif;
    --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  }
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; background: var(--ground); color: var(--ink); font: 1rem/1.55 var(--sans); }
  h1, h2, h3 { font-family: var(--serif); line-height: 1.25; margin: 0; }
  p { margin: 0; }
  a { color: var(--action); text-underline-offset: 3px; }
  :focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
  [hidden] { display: none !important; }

  .page { max-width: 68rem; margin: 0 auto; padding: var(--s6) var(--s4) var(--s7); }
  .brand { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--s1) var(--s4); margin-bottom: var(--s5); }
  .brand h1 { font-size: 1.5rem; }
  .brand p { color: var(--muted); }

  /* Tabs */
  .tabs { display: flex; gap: var(--s1); border-bottom: 2px solid var(--line); overflow-x: auto; }
  .tab { appearance: none; background: none; border: 0; border-bottom: 4px solid transparent; margin-bottom: -2px; padding: var(--s3) var(--s5) var(--s2); text-align: left; cursor: pointer; color: var(--muted); font: inherit; min-width: 11rem; }
  .tab b { display: block; font: 700 1.05rem/1.3 var(--serif); color: var(--ink); }
  .tab span { display: block; font-size: 0.875rem; }
  .tab:hover { background: rgba(255, 255, 255, 0.5); }
  .tab[aria-selected="true"] { border-bottom-color: var(--thread); background: var(--panel); color: var(--ink); }
  .tab[data-state="problem"] span { color: var(--bad); font-weight: 600; }
  .tab[data-state="active"] span { color: var(--thread); font-weight: 600; }

  .panel { background: var(--panel); border: 1px solid var(--line); border-top: 0; padding: var(--s6); }
  .panel > * + *, #out > * + * { margin-top: var(--s5); }
  #out > .block + .row, #out > div + .row { margin-top: var(--s5); }
  [role=status]:empty, #worker-note:empty, #summary:empty, #stored:empty, #out:empty { display: none; }
  .intro { max-width: 46rem; color: var(--muted); }
  .intro b { color: var(--ink); }
  h2 { font-size: 1.375rem; }
  h3 { font-size: 1.0625rem; }

  /* Forms */
  .form { display: grid; gap: var(--s4); max-width: 46rem; }
  .field label, .field legend { display: block; font-weight: 600; margin-bottom: var(--s2); padding: 0; }
  .field small { display: block; color: var(--muted); margin-top: var(--s2); font-size: 0.875rem; }
  input[type=url], input[type=password], input[type=number], textarea, select {
    font: inherit; color: inherit; background: #fff; border: 1.5px solid var(--line-strong); border-radius: var(--radius); padding: var(--s2) var(--s3); width: 100%;
  }
  input:disabled { background: var(--sunk); color: var(--muted); }
  textarea { min-height: 9rem; resize: vertical; font: 0.875rem/1.5 var(--mono); }
  .limits { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--s4); border: 0; padding: 0; margin: 0; }
  .limit { border: 1px solid var(--line); border-radius: var(--radius); padding: var(--s4); background: #fff; margin: 0; min-width: 0; }
  .limit legend { padding: 0 var(--s1); }
  .check { display: flex; align-items: center; gap: var(--s2); margin-top: var(--s3); font-weight: 400; }
  .check input { width: 1.1rem; height: 1.1rem; margin: 0; accent-color: var(--action); }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s3); }

  button, .button { font: inherit; font-weight: 600; border-radius: var(--radius); padding: var(--s2) var(--s4); cursor: pointer; border: 1.5px solid var(--action); background: var(--action); color: var(--action-ink); text-decoration: none; display: inline-block; }
  button:not(.tab):not(.link):not(.quiet):not(.danger):hover:not(:disabled) { background: #0d3a30; }
  button.quiet, .button.quiet { background: transparent; color: var(--action); }
  button.quiet:hover:not(:disabled) { background: rgba(19, 78, 65, 0.1); }
  button.danger { background: transparent; color: var(--bad); border-color: var(--bad); }
  button.danger:hover:not(:disabled) { background: rgba(154, 32, 38, 0.08); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }

  /* Messages */
  .note { padding: var(--s3) var(--s4); border-left: 4px solid var(--thread); background: #fff; border-radius: 0 var(--radius) var(--radius) 0; max-width: 46rem; }
  .note.bad { border-left-color: var(--bad); }
  .note.warn { border-left-color: var(--warn); }
  .note code { font-family: var(--mono); font-size: 0.9em; background: var(--sunk); padding: 0 var(--s1); border-radius: var(--radius); }
  .progress { max-width: 46rem; }
  .progress progress { width: 100%; height: 0.5rem; accent-color: var(--thread); margin-top: var(--s2); }

  /* Numbers at a glance */
  .glance { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); border: 1px solid var(--line); border-radius: var(--radius); background: #fff; margin: 0; padding: 0; list-style: none; }
  .glance li { padding: var(--s4); border-right: 1px solid var(--line); }
  .glance li:last-child { border-right: 0; }
  .glance b { display: block; font: 700 1.625rem/1.2 var(--serif); }
  .glance span { color: var(--muted); font-size: 0.875rem; }

  /* Tables and pager */
  .block > * + * { margin-top: var(--s3); }
  .block .sub { color: var(--muted); font-size: 0.9375rem; }
  .scroll { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); background: #fff; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: var(--s3) var(--s4); border-bottom: 1px solid var(--line); vertical-align: top; }
  tbody tr:last-child td { border-bottom: 0; }
  th { font-size: 0.875rem; font-weight: 600; color: var(--muted); background: var(--sunk); white-space: nowrap; }
  td { overflow-wrap: anywhere; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .name { font-weight: 600; }
  .sub-line { display: block; color: var(--muted); font-size: 0.875rem; }
  .link { background: none; border: 0; padding: 0; color: var(--action); font-weight: 600; text-align: left; text-decoration: underline; text-underline-offset: 3px; }
  .link:hover:not(:disabled) { background: none; text-decoration-thickness: 2px; }
  .pager { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--s3); }
  .pager .count { color: var(--muted); font-size: 0.9375rem; }
  .pager ul { display: flex; flex-wrap: wrap; gap: var(--s1); list-style: none; margin: 0; padding: 0; }
  .pager button { min-width: 2.5rem; padding: var(--s1) var(--s3); }
  .pager button[aria-current="page"] { background: var(--action); color: var(--action-ink); }
  .pager .gap { align-self: center; padding: 0 var(--s1); color: var(--muted); }
  .tag { display: inline-block; padding: 0 var(--s2); border: 1.5px solid currentColor; border-radius: var(--radius); font-size: 0.8125rem; font-weight: 600; white-space: nowrap; }
  .tag.ok { color: var(--thread); } .tag.bad { color: var(--bad); } .tag.wait { color: var(--warn); }
  .tag.fix { color: var(--bad); } .tag.archive { color: var(--warn); } .tag.human { color: var(--muted); }
  .actions { display: grid; gap: var(--s4); max-width: 46rem; }
  .actions h3 { font-size: 1.0625rem; }
  .empty { padding: var(--s5); border: 1.5px dashed var(--line-strong); border-radius: var(--radius); color: var(--muted); max-width: 46rem; }
  .toolbar { display: flex; flex-wrap: wrap; align-items: end; gap: var(--s4); }
  .toolbar select { width: auto; min-width: 14rem; }

  /* Document detail */
  dialog { border: 1px solid var(--ink); border-radius: 0; background: var(--panel); color: var(--ink); padding: 0; width: min(36rem, 100vw); height: 100dvh; max-height: 100dvh; margin: 0 0 0 auto; }
  dialog::backdrop { background: rgba(23, 38, 42, 0.5); }
  .detail { padding: var(--s5); }
  .detail > * + * { margin-top: var(--s4); }
  .detail h2 { overflow-wrap: anywhere; }
  .detail dl { display: grid; grid-template-columns: 9rem minmax(0, 1fr); gap: var(--s3) var(--s4); margin: 0; }
  .detail dt { color: var(--muted); } .detail dd { margin: 0; overflow-wrap: anywhere; }
  .sample { background: var(--sunk); padding: var(--s3); border-radius: var(--radius); font-size: 0.875rem; max-height: 12rem; overflow: auto; white-space: pre-wrap; }

  @media (max-width: 52rem) {
    .limits { grid-template-columns: 1fr; }
    .panel { padding: var(--s4); }
    .tab { min-width: 0; padding: var(--s3) var(--s3) var(--s2); flex: 1; }
    .glance li { border-right: 0; border-bottom: 1px solid var(--line); }
    .glance li:last-child { border-bottom: 0; }
    .detail dl { grid-template-columns: 1fr; gap: var(--s1); }
    .detail dd { margin-bottom: var(--s3); }
  }
</style>
</head>
<body>
<div class="page">
  <header class="brand">
    <h1>MyceliaCheck</h1>
    <p>Accessibility scanner for public websites and their PDFs</p>
  </header>
  <p class="note warn">Draft. This is not a conformance claim. A suggestion from the model is not a decision until you approve it.</p>

  <section id="gate" class="panel" aria-labelledby="gate-h" style="border-top: 1px solid var(--line)">
    <h2 id="gate-h">Enter the access code</h2>
    <p class="intro">This scanner fetches pages on your behalf, so only people with the code can use it.</p>
    <form id="login" class="form">
      <div class="field"><label for="code">Access code</label><input id="code" type="password" autocomplete="current-password" required></div>
      <div class="row"><button type="submit">Sign in</button></div>
    </form>
    <p id="msg-login" role="status"></p>
  </section>

  <div id="app" hidden>
    <div class="tabs" role="tablist" aria-label="Steps">
      <button class="tab" role="tab" id="tab-crawl" aria-controls="panel-crawl" aria-selected="true" data-tab="crawl" data-state="idle"><b>1. Crawl</b><span>Ready</span></button>
      <button class="tab" role="tab" id="tab-store" aria-controls="panel-store" aria-selected="false" tabindex="-1" data-tab="store" data-state="idle"><b>2. Store PDFs</b><span>Nothing stored</span></button>
      <button class="tab" role="tab" id="tab-analyze" aria-controls="panel-analyze" aria-selected="false" tabindex="-1" data-tab="analyze" data-state="idle"><b>3. Analyze</b><span>Nothing to analyze</span></button>
    </div>

    <!-- 1. Crawl -->
    <section class="panel" role="tabpanel" id="panel-crawl" aria-labelledby="tab-crawl">
      <h2>Crawl a website</h2>
      <p class="intro">Visits the site, follows its links, and checks every page it reaches for accessibility problems. It also finds PDF links and gives each one a quick check. Nothing is saved until you store the PDFs in the next tab.</p>

      <form id="start" class="form">
        <div class="field"><label for="url">Website address</label><input id="url" type="url" placeholder="https://www.example.gov" required></div>
        <div class="field">
          <label for="population">Town population, optional</label>
          <input id="population" type="number" min="0" inputmode="numeric" placeholder="25000">
          <small>50,000 or more uses April 26, 2027. Under 50,000 uses April 26, 2028. Leave this blank to use April 26, 2027.</small>
        </div>
        <fieldset class="limits">
          <legend class="sr-only" style="position:absolute;left:-9999px">Limits</legend>
          <fieldset class="limit field">
            <legend>Pages to check</legend>
            <input id="pages" type="number" min="1" value="10" aria-label="Number of pages">
            <label class="check"><input id="pages-all" type="checkbox"> No limit</label>
          </fieldset>
          <fieldset class="limit field">
            <legend>PDFs to read</legend>
            <input id="pdfs" type="number" min="0" value="10" aria-label="Number of PDFs">
            <label class="check"><input id="pdfs-all" type="checkbox"> No limit</label>
          </fieldset>
          <fieldset class="limit field">
            <legend>Time limit</legend>
            <input id="minutes" type="number" min="1" max="240" value="10" required aria-label="Minutes">
            <small>minutes, always applies. When it runs out the crawl stops and keeps what it found.</small>
          </fieldset>
        </fieldset>
        <div class="row">
          <button type="submit" id="go">Start crawl</button>
          <button type="button" id="stop" class="danger" hidden>Stop and keep results</button>
        </div>
      </form>

      <div id="progress" class="progress" hidden aria-live="off">
        <p id="progress-text"></p>
        <progress id="progress-bar" max="100" value="0" aria-label="Time used"></progress>
      </div>
      <p id="msg-crawl" role="status"></p>
      <div id="out"></div>
    </section>

    <!-- 2. Store -->
    <section class="panel" role="tabpanel" id="panel-store" aria-labelledby="tab-store" hidden>
      <h2>Store PDFs</h2>
      <p class="intro">Saves a <b>permanent copy</b> of each PDF in your R2 bucket. Analysis then works from those copies instead of the live site, so a file that is slow, changes, or is taken down does not affect the results. A PDF that has not changed since you last stored it is skipped, so running this twice costs nothing.</p>

      <form id="batch" class="form">
        <div class="field">
          <label for="urls">PDF addresses</label>
          <textarea id="urls" spellcheck="false" placeholder="https://www.example.gov/files/agenda.pdf"></textarea>
          <small>One address per line, up to 200 at a time.</small>
        </div>
        <div class="row">
          <button type="submit" id="send">Store PDFs</button>
          <button type="button" class="quiet" id="fill" hidden>Add the PDFs found by the crawl</button>
        </div>
      </form>
      <p id="msg-store" role="status"></p>
      <div id="stored"></div>
    </section>

    <!-- 3. Analyze -->
    <section class="panel" role="tabpanel" id="panel-analyze" aria-labelledby="tab-analyze" hidden>
      <h2>Decide on stored PDFs</h2>
      <p class="intro">Work through each file and record a decision: <b>fix</b>, <b>archive</b>, <b>keep</b>, or <b>replace with a web page</b>. Ask for a suggestion when you want a model to read the stored text. Approve it, or pick a different decision. Nothing is decided until you do.</p>
      <div id="worker-note"></div>
      <p id="msg-analyze" role="status"></p>
      <div id="summary"></div>
      <div id="decision-glance"></div>
      <div id="action-glance"></div>
      <div class="toolbar">
        <div class="field"><label for="decision-filter">Decision</label>
          <select id="decision-filter">
            <option value="undecided" selected>Undecided (queue)</option>
            <option value="">All decisions</option>
            <option value="fix">Fix</option>
            <option value="archive">Archive</option>
            <option value="keep">Keep</option>
            <option value="replace">Replace with web page</option>
          </select>
        </div>
        <div class="field"><label for="filter">Status</label>
          <select id="filter">
            <option value="">All statuses</option>
            <option value="analyzed">Analyzed</option>
            <option value="fetched">Waiting for analysis</option>
            <option value="analyzing">Being analyzed</option>
            <option value="analysis_failed">Could not be analyzed</option>
            <option value="fetch_failed">Could not be downloaded</option>
          </select>
        </div>
        <div class="field"><label for="action-filter">Suggested</label>
          <select id="action-filter">
            <option value="">All suggestions</option>
            <option value="fix">Likely fix</option>
            <option value="archive-review">Review for archive</option>
            <option value="human">Needs a human</option>
          </select>
        </div>
        <div class="field">
          <label class="check" for="site-only"><input id="site-only" type="checkbox" checked> Only this site's PDFs</label>
        </div>
        <div class="row" style="align-self:end">
          <button type="button" class="quiet" id="suggest-all">Suggest for undecided</button>
          <a class="button quiet" id="export-csv" href="/api/documents/export.csv?decision=undecided">Download CSV</a>
        </div>
      </div>
      <div id="docs"></div>
    </section>
  </div>
</div>

<dialog id="detail" aria-labelledby="detail-h"><div class="detail" id="detail-body"></div></dialog>

<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
const PER_PAGE = 10;

const STATUS = {
  discovered: ["Found", "wait"], fetched: ["Waiting for analysis", "wait"], fetch_failed: ["Download failed", "bad"],
  skipped: ["Skipped", "wait"], analyzing: ["Being analyzed", "wait"], analyzed: ["Analyzed", "ok"], analysis_failed: ["Analysis failed", "bad"],
};
const HINT = {
  scanned: "Scanned image, needs OCR then tagging", untagged: "Untagged, needs remediation", incomplete: "Tagged but missing title or language",
  verify: "Tagged, verify by hand", encrypted: "Encrypted, check by hand", unreadable: "Could not analyze",
};
const ACTION = {
  fix: ["Likely fix", "fix"], "archive-review": ["Review for archive", "archive"], human: ["Needs a human", "human"],
};
const DECISION = {
  fix: ["Fix", "fix"], archive: ["Archive", "archive"], keep: ["Keep", "ok"], replace: ["Replace", "wait"], undecided: ["Undecided", "wait"],
};
const tag = (status) => { const s = STATUS[status] || [status, "wait"]; return "<span class='tag " + s[1] + "'>" + esc(s[0]) + "</span>"; };
const actionTag = (action) => { const a = ACTION[action]; return a ? "<span class='tag " + a[1] + "'>" + esc(a[0]) + "</span>" : ""; };
const decisionTag = (d) => { const x = DECISION[d || "undecided"]; return "<span class='tag " + x[1] + "'>" + esc(x[0]) + "</span>"; };
const fileName = (u) => { try { const p = new URL(u).pathname.split("/").filter(Boolean).pop(); return decodeURIComponent(p || u); } catch { return u; } };
const hostOf = (u) => { try { return new URL(u).host; } catch { return ""; } };
const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };

async function api(path, body, method) {
  try {
    const opts = body != null || method
      ? { method: method || "POST", headers: { "Content-Type": "application/json" }, body: body != null ? JSON.stringify(body) : undefined }
      : {};
    const res = await fetch(path, opts);
    const type = res.headers.get("content-type") || "";
    if (type.includes("application/json")) return await res.json();
    return { ok: res.ok, error: res.ok ? undefined : { code: "BAD_RESPONSE", message: "Unexpected response from the server." } };
  } catch {
    return { ok: false, error: { code: "NETWORK", message: "Could not reach the server. Check that it is still running." } };
  }
}
function note(id, text, kind) { $("msg-" + id).innerHTML = text ? "<span class='note " + (kind || "") + "' style='display:block'>" + esc(text) + "</span>" : ""; }

/* ---------- Tabs ---------- */
const TABS = ["crawl", "store", "analyze"];
function selectTab(name, focus) {
  TABS.forEach((t) => {
    const on = t === name;
    const tab = $("tab-" + t);
    tab.setAttribute("aria-selected", on); tab.tabIndex = on ? 0 : -1;
    $("panel-" + t).hidden = !on;
    if (on && focus) tab.focus();
  });
  if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
  if (name === "analyze") loadDocs(); else clearTimeout(docsTimer);
}
TABS.forEach((t, i) => {
  $("tab-" + t).addEventListener("click", () => selectTab(t));
  $("tab-" + t).addEventListener("keydown", (e) => {
    const to = { ArrowRight: (i + 1) % 3, ArrowLeft: (i + 2) % 3, Home: 0, End: 2 }[e.key];
    if (to !== undefined) { e.preventDefault(); selectTab(TABS[to], true); }
  });
});
function tabState(name, state, text) { const t = $("tab-" + name); t.dataset.state = state; t.querySelector("span").textContent = text; }

/* ---------- Tables with numbered pages ---------- */
function pageButtons(page, last) {
  const set = new Set([1, last, page - 1, page, page + 1]);
  const nums = [...set].filter((n) => n >= 1 && n <= last).sort((a, b) => a - b);
  let html = "", prev = 0;
  for (const n of nums) {
    if (n - prev > 1) html += "<li class='gap' aria-hidden='true'>...</li>";
    html += "<li><button type='button' class='quiet' data-go='" + n + "'" + (n === page ? " aria-current='page'" : "") + " aria-label='Page " + n + "'>" + n + "</button></li>";
    prev = n;
  }
  return "<nav class='pager' aria-label='Pages'><span class='count'>PAGER_COUNT</span><ul>" +
    "<li><button type='button' class='quiet' data-go='" + (page - 1) + "'" + (page <= 1 ? " disabled" : "") + ">Previous</button></li>" + html +
    "<li><button type='button' class='quiet' data-go='" + (page + 1) + "'" + (page >= last ? " disabled" : "") + ">Next</button></li></ul></nav>";
}
function tableHtml(head, rows, numCols) {
  return "<div class='scroll'><table><thead><tr>" + head.map((h, i) => "<th scope='col'" + ((numCols || []).includes(i) ? " class='num'" : "") + ">" + esc(h) + "</th>").join("") +
    "</tr></thead><tbody>" + rows.map((r) => "<tr>" + r.map((c, i) => "<td" + ((numCols || []).includes(i) ? " class='num'" : "") + ">" + c + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>";
}
/* A table held in the browser, ten rows to a page. */
function pagedTable(el, title, sub, head, rows, numCols) {
  if (!rows.length) { el.innerHTML = ""; return; }
  let page = 1;
  const last = Math.ceil(rows.length / PER_PAGE);
  const draw = () => {
    const from = (page - 1) * PER_PAGE;
    const pager = last > 1 ? pageButtons(page, last).replace("PAGER_COUNT", "Showing " + (from + 1) + " to " + Math.min(from + PER_PAGE, rows.length) + " of " + rows.length) : "";
    el.innerHTML = "<div class='block'><h3>" + esc(title) + "</h3>" + (sub ? "<p class='sub'>" + esc(sub) + "</p>" : "") +
      tableHtml(head, rows.slice(from, from + PER_PAGE), numCols) + pager + "</div>";
    el.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => {
      page = Number(b.dataset.go); draw();
      el.querySelector("[aria-current]")?.focus();
    }));
  };
  draw();
}

function glance(items) {
  return "<ul class='glance'>" + items.map((i) => "<li><b>" + i[0] + "</b><span>" + esc(i[1]) + "</span></li>").join("") + "</ul>";
}

/* ---------- Crawl ---------- */
let crawlPdfs = [], crawlTimer = null, tick = null;

function setRunning(on) {
  $("go").disabled = on; $("stop").hidden = !on; $("stop").disabled = false; $("stop").textContent = "Stop and keep results";
  $("progress").hidden = !on;
  clearInterval(tick);
}

function renderCrawl(r, shareToken) {
  const imp = r.findingsByImpact;
  crawlPdfs = r.pdfs.map((p) => ({ url: p.url, linkedFrom: p.linkedFrom || [] }));
  $("fill").hidden = crawlPdfs.length === 0;
  $("fill").textContent = "Add the " + plural(crawlPdfs.length, "PDF") + " found by the crawl";
  const notices = [];
  if (r.stoppedBy === "time") notices.push(["warn", "The time limit ran out before the crawl finished. " + (r.unscanned ? plural(r.unscanned, "page") + " found but not checked. " : "") + "These results cover what was checked. Run it again with a longer limit to cover the rest."]);
  if (r.stoppedBy === "user") notices.push(["warn", "You stopped the crawl early. " + (r.unscanned ? plural(r.unscanned, "page") + " found but not checked. " : "") + "These results cover what was checked."]);
  if (!r.stoppedBy && r.unscanned) notices.push(["warn", plural(r.unscanned, "page") + " found but not checked because of the page limit."]);
  if (r.pdfsNotInspected) notices.push(["warn", plural(r.pdfsNotInspected, "PDF") + " found but not read. You can still store all " + r.pdfsFound + " in the next tab."]);

  const a = r.pdfActions || { fix: 0, "archive-review": 0, human: 0 };
  const report = shareToken
    ? "<p class='note'>Saved. Share this dated report: <a href='/r/" + esc(shareToken) + "'>" + esc(location.origin + "/r/" + shareToken) + "</a>. It includes each PDF decision and the date it was recorded. A model suggestion stays a suggestion until you approve it.</p>"
    : "<p class='note warn'>This crawl is only kept until the server restarts.</p>";
  $("out").innerHTML =
    "<div class='block'><h3>Results for " + esc(r.startUrl) + "</h3>" +
    report +
    (r.complianceDate ? "<p class='sub'>Archive hints use " + esc(r.complianceDate) + ".</p>" : "") +
    notices.map((n) => "<p class='note " + n[0] + "'>" + esc(n[1]) + "</p>").join("") +
    glance([
      [r.pagesScanned, "pages checked" + (r.pagesSkipped.length ? ", " + r.pagesSkipped.length + " skipped" : "")],
      [r.findings, imp.critical + " critical, " + imp.serious + " serious, " + imp.moderate + " moderate, " + imp.minor + " minor"],
      [r.pdfsFound, "PDFs found, " + r.pdfsAnalyzed + " read"],
      [esc(r.platform || "Unknown"), "platform"],
    ]) +
    (r.pdfsAnalyzed ? glance([[a.fix, "likely fix"], [a["archive-review"], "review for archive"], [a.human, "need a human"]]) : "") +
    "</div>" +
    "<div id='t-pdfs'></div><div id='t-fail'></div><div id='t-skip'></div>" +
    (crawlPdfs.length ? "<div class='row'><button type='button' id='to-store'>Store these " + plural(crawlPdfs.length, "PDF") + "</button></div>" : "");
  pagedTable($("t-pdfs"), "PDFs read during the crawl", "Suggested next step from structure and whether the file looks still in use. Store them for the full analyze list.",
    ["File", "Action", "Next step"], r.pdfs.map((p) => [
      "<span class='name'>" + esc(fileName(p.url)) + "</span><span class='sub-line'>" + esc(p.url) + "</span>",
      p.action ? actionTag(p.action) : esc(HINT[p.hint] || p.hint),
      esc(p.nextStep || (p.failure || HINT[p.hint] || "")),
    ]));
  pagedTable($("t-fail"), "Files that could not be downloaded or read", "", ["Reason", "Files", "Examples"],
    r.failures.map((f) => [esc(f.code), f.count, esc(f.examples.map((e) => e.url).join(", "))]), [1]);
  pagedTable($("t-skip"), "Pages skipped", "", ["Page", "Why"], r.pagesSkipped.map((s) => [esc(s.url), esc(s.reason)]));
  $("to-store")?.addEventListener("click", () => { $("urls").value = crawlPdfs.map((p) => p.url).join("\\n"); selectTab("store", true); });
}

function showProgress(scan) {
  const limit = scan.timeLimitMinutes * 60000, started = Date.parse(scan.startedAt);
  const paint = () => {
    const used = Date.now() - started;
    $("progress-text").textContent = "Crawling " + scan.startUrl + ". " + plural(scan.progress.pages, "page") + " checked, " + plural(scan.progress.pdfsFound, "PDF") + " found. " + clock(used) + " of " + clock(limit) + " used.";
    $("progress-bar").value = Math.min(100, (used / limit) * 100);
  };
  paint(); clearInterval(tick); tick = setInterval(paint, 1000);
}

async function poll(id) {
  clearTimeout(crawlTimer);
  const res = await api("/api/scans/" + id);
  if (!res.ok) { note("crawl", res.error.message, "bad"); tabState("crawl", "problem", "Stopped"); setRunning(false); return; }
  const scan = res.data;
  if (scan.status === "running") {
    $("go").disabled = true; $("stop").hidden = false; $("progress").hidden = false; $("stop").dataset.id = id;
    showProgress(scan); tabState("crawl", "active", plural(scan.progress.pages, "page") + " so far");
    crawlTimer = setTimeout(() => poll(id), 2000); return;
  }
  setRunning(false);
  if (scan.status === "failed") { note("crawl", "The crawl failed: " + scan.error, "bad"); tabState("crawl", "problem", "Failed"); return; }
  note("crawl", "");
  tabState("crawl", "done", plural(scan.result.pagesScanned, "page") + ", " + plural(scan.result.pdfsFound, "PDF"));
  if (scan.shareToken) $("site-only").checked = true;
  renderCrawl(scan.result, scan.shareToken);
}

$("pages-all").addEventListener("change", () => { $("pages").disabled = $("pages-all").checked; });
$("pdfs-all").addEventListener("change", () => { $("pdfs").disabled = $("pdfs-all").checked; });

$("start").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("out").innerHTML = ""; note("crawl", ""); $("go").disabled = true;
  const body = {
    url: $("url").value,
    maxPages: $("pages-all").checked ? null : Number($("pages").value),
    maxPdfs: $("pdfs-all").checked ? null : Number($("pdfs").value),
    timeLimitMinutes: Number($("minutes").value),
  };
  if ($("population").value.trim()) body.population = Number($("population").value);
  const res = await api("/api/scans", body);
  if (!res.ok) { note("crawl", res.error.message, "bad"); $("go").disabled = false; if (res.error.code === "UNAUTHORIZED") show(false); return; }
  tabState("crawl", "active", "Starting");
  poll(res.data.id);
});

$("stop").addEventListener("click", async () => {
  $("stop").disabled = true; $("stop").textContent = "Stopping...";
  const res = await api("/api/scans/" + $("stop").dataset.id + "/stop", {});
  if (!res.ok) note("crawl", res.error.message, "bad");
});

/* ---------- Store ---------- */
$("fill").addEventListener("click", () => { $("urls").value = crawlPdfs.map((p) => p.url).join("\\n"); $("urls").focus(); });

const OUTCOME = { queued: ["Stored, waiting for analysis", "wait"], unchanged: ["Already stored, unchanged", "ok"], fetch_failed: ["Could not be downloaded", "bad"] };

$("batch").addEventListener("submit", async (e) => {
  e.preventDefault();
  const urls = $("urls").value.split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
  if (!urls.length) return note("store", "Add at least one PDF address.", "bad");
  $("send").disabled = true; $("stored").innerHTML = "";
  note("store", "Downloading " + plural(urls.length, "file") + ". This can take a minute.");
  const foundOn = {};
  for (const p of crawlPdfs) if (urls.includes(p.url) && p.linkedFrom && p.linkedFrom.length) foundOn[p.url] = p.linkedFrom;
  const res = await api("/api/documents/batch", { urls, foundOn });
  $("send").disabled = false;
  if (!res.ok) {
    const first = res.error.details && res.error.details.invalid ? " For example: " + res.error.details.invalid[0] : "";
    return note("store", res.error.message + first, "bad");
  }
  const d = res.data;
  note("store", d.queued + " stored for analysis, " + d.unchanged + " already stored, " + d.failed + " could not be downloaded.", d.failed > 0 && d.queued === 0 ? "bad" : "");
  pagedTable($("stored"), "This batch", "", ["File", "Result"], d.results.map((r) => [
    "<span class='name'>" + esc(fileName(r.url)) + "</span><span class='sub-line'>" + esc(r.url) + "</span>",
    "<span class='tag " + OUTCOME[r.outcome][1] + "'>" + OUTCOME[r.outcome][0] + "</span>" + (r.message ? "<span class='sub-line'>" + esc(r.message) + "</span>" : ""),
  ]));
  refreshCounts();
});

/* ---------- Analyze ---------- */
let docsPage = 1, docsTimer = null;

async function refreshCounts() {
  const sum = await api("/api/documents/summary");
  if (!sum.ok) {
    if (sum.error.code === "STORAGE_NOT_CONFIGURED") { tabState("store", "problem", "Storage not set up"); tabState("analyze", "problem", "Storage not set up"); }
    return null;
  }
  const c = sum.data.counts, waiting = c.fetched + c.analyzing;
  const left = sum.data.undecided ?? sum.data.total;
  tabState("store", "idle", sum.data.total ? plural(sum.data.total, "PDF") + " stored" : "Nothing stored");
  tabState("analyze", left ? "active" : waiting ? "active" : c.analysis_failed ? "problem" : "idle",
    sum.data.total === 0 ? "Nothing to decide" : plural(left, "undecided"));
  return sum.data;
}

function exportHref() {
  const q = new URLSearchParams();
  const decision = $("decision-filter").value;
  const action = $("action-filter").value;
  if (decision) q.set("decision", decision);
  if (action) q.set("action", action);
  if ($("site-only").checked) q.set("site", "current");
  const s = q.toString();
  return "/api/documents/export.csv" + (s ? "?" + s : "");
}

function suggestionCell(d) {
  if (d.suggestion) {
    const label = (DECISION[d.suggestion.decision] || [d.suggestion.decision])[0];
    return "<span class='name'>" + esc(label) + "</span><span class='sub-line'>" + esc(d.suggestion.text) + "</span>" +
      "<button type='button' class='quiet' data-approve='" + esc(d.id) + "' data-decision='" + esc(d.suggestion.decision) + "' data-text='" + esc(d.suggestion.text) + "'>Approve</button>";
  }
  if (d.status === "analyzed" || d.status === "analysis_failed") {
    return "<button type='button' class='quiet' data-suggest='" + esc(d.id) + "'>Suggest</button>" +
      (d.suggestionError ? "<span class='sub-line'>" + esc(d.suggestionError) + "</span>" : "");
  }
  return "<span class='sub-line'>After analysis</span>";
}

function decideButtons(id) {
  return ["fix", "archive", "keep", "replace"].map((d) =>
    "<button type='button' class='quiet' data-decide='" + d + "' data-id='" + esc(id) + "'>" + DECISION[d][0] + "</button>",
  ).join("");
}

async function saveDecision(id, decision, text) {
  const body = { decision };
  if (text != null) body.decisionNote = text;
  const res = await api("/api/documents/" + id, body, "PATCH");
  if (!res.ok) { note("analyze", res.error.message, "bad"); return false; }
  note("analyze", "");
  await loadDocs();
  return true;
}

async function loadDocs() {
  clearTimeout(docsTimer);
  const status = $("filter").value;
  const action = $("action-filter").value;
  const decision = $("decision-filter").value;
  $("export-csv").href = exportHref();
  const [list, rawSum] = await Promise.all([
    api("/api/documents?page=" + docsPage + "&pageSize=" + PER_PAGE + (status ? "&status=" + status : "") + (action ? "&action=" + encodeURIComponent(action) : "") + (decision ? "&decision=" + encodeURIComponent(decision) : "") + ($("site-only").checked ? "&site=current" : "")),
    refreshCounts(),
  ]);
  if (!list.ok) {
    $("summary").innerHTML = ""; $("decision-glance").innerHTML = ""; $("action-glance").innerHTML = ""; $("worker-note").innerHTML = "";
    $("docs").innerHTML = "<p class='empty'>" + esc(list.error.message) + "</p>";
    if (list.error.code === "UNAUTHORIZED") show(false);
    return;
  }
  let sum = rawSum;
  if ($("site-only").checked) {
    const again = await api("/api/documents/summary?site=current");
    if (again.ok) sum = again.data;
  }
  if (!sum) {
    $("docs").innerHTML = "<p class='empty'>Could not load the PDF list.</p>";
    return;
  }
  const c = sum.counts, waiting = c.fetched + c.analyzing;
  const bd = sum.byDecision || { fix: 0, archive: 0, keep: 0, replace: 0, undecided: sum.total };
  const ba = sum.byAction || { fix: 0, "archive-review": 0, human: 0 };
  $("worker-note").innerHTML = waiting
    ? "<p class='note warn'>" + plural(waiting, "file") + " waiting. If this number does not go down, the worker is not running. Start it in a terminal with <code>npm run worker</code>.</p>" : "";
  $("summary").innerHTML = "";
  $("decision-glance").innerHTML = sum.total
    ? "<div class='block'><h3>Decisions</h3><p class='sub'>" + plural(bd.undecided, "file") + " still need a decision.</p>" +
      glance([[bd.undecided, "undecided"], [bd.fix, "fix"], [bd.archive, "archive"], [bd.keep, "keep"], [bd.replace, "replace"]]) + "</div>"
    : "";
  $("action-glance").innerHTML = c.analyzed
    ? "<div class='block'><h3>Suggested buckets</h3><p class='sub'>Hints only. Your decision above is what counts.</p>" +
      glance([[ba.fix, "likely fix"], [ba["archive-review"], "review for archive"], [ba.human, "need a human"]]) + "</div>"
    : "";

  if (!list.data.length) {
    const empty = !sum.total
      ? ($("site-only").checked
        ? "No PDFs from the saved site are stored yet. On Crawl, store the PDFs the crawl found, then decide on each one here."
        : "Nothing stored yet. Add PDFs in the Store PDFs tab and they will appear here.")
      : decision === "undecided" && !status && !action
        ? "Nothing left to decide."
        : "No documents match this filter.";
    $("docs").innerHTML = "<p class='empty'>" + empty + "</p>";
  } else {
    const m = list.meta, last = Math.max(1, Math.ceil(m.total / m.pageSize)), from = (m.page - 1) * m.pageSize;
    $("docs").innerHTML = "<div class='block'>" + tableHtml(["File", "Decision", "Suggested", "Model", "Next step"], list.data.map((d) => [
      "<button type='button' class='link' data-id='" + esc(d.id) + "'>" + esc(fileName(d.url)) + "</button><span class='sub-line'>" + esc(hostOf(d.url)) + "</span>",
      decisionTag(d.decision) + "<span class='sub-line'>" + decideButtons(d.id) + "</span>",
      d.action ? actionTag(d.action) : tag(d.status),
      suggestionCell(d),
      esc(d.nextStep || (d.hint ? HINT[d.hint] : d.failure ? d.failure.message : "")),
    ])) + (last > 1 ? pageButtons(m.page, last).replace("PAGER_COUNT", "Showing " + (from + 1) + " to " + (from + list.data.length) + " of " + m.total) : "") + "</div>";
    $("docs").querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => { docsPage = Number(b.dataset.go); loadDocs(); }));
  }
  if (waiting && !$("panel-analyze").hidden) docsTimer = setTimeout(loadDocs, 4000);
}

async function openDoc(id) {
  const res = await api("/api/documents/" + id);
  if (!res.ok) return;
  const d = res.data, a = d.analysis, s = a && a.structure;
  const row = (k, v) => "<dt>" + k + "</dt><dd>" + v + "</dd>";
  $("detail-body").innerHTML =
    "<h2 id='detail-h'>" + esc(fileName(d.url)) + "</h2><p>" + decisionTag(d.decision) + " " + tag(d.status) + (d.action ? " " + actionTag(d.action) : "") + "</p>" +
    (d.nextStep ? "<p class='note'>" + esc(d.nextStep) + "</p>" : "") +
    (d.suggestion
      ? "<p class='note'>Model suggestion, not a decision: <b>" + esc((DECISION[d.suggestion.decision] || [d.suggestion.decision])[0]) + "</b>. " + esc(d.suggestion.text) + "</p><div class='row'><button type='button' id='approve-suggestion'>Approve suggestion</button></div>"
      : (d.status === "analyzed" || d.status === "analysis_failed" ? "<div class='row'><button type='button' class='quiet' id='ask-suggestion'>Suggest a decision</button></div>" : "")) +
    "<div class='field'><label for='decision-note'>Note (optional)</label><input id='decision-note' type='text' maxlength='500' value='" + esc(d.decisionNote || "") + "'></div>" +
    "<div class='row' id='decide-row'>" + decideButtons(d.id) +
      "<button type='button' class='quiet' data-decide='undecided' data-id='" + esc(d.id) + "'>Clear</button></div>" +
    "<dl>" + row("Address", esc(d.url)) +
    (d.hint ? row("Finding", esc(HINT[d.hint])) : "") +
    (d.useReason ? row("Use hint", esc(d.useReason)) : "") +
    (d.pages != null ? row("Pages", d.pages) : "") +
    (d.bytes != null ? row("Size", (d.bytes / 1024 / 1024).toFixed(2) + " MB") : "") +
    (d.failure ? row("What went wrong", esc(d.failure.message)) : "") +
    (a ? row("Tagged", a.tagged ? "Yes" : "No") + row("Title", esc(a.title || "None")) + row("Language", esc(a.lang || "None")) +
      row("Text", a.hasText ? "Has selectable text" : "No selectable text") +
      row("Structure", s.headings.length || s.tables || s.figures ? esc((s.headings.slice(0, 6).join(", ") || "No headings") + "; " + plural(s.tables, "table") + "; " + plural(s.figures, "figure") + ", " + s.figuresWithAlt + " with alt text") : "No headings, tables, or figures") +
      row("Last changed", esc(a.modified ? a.modified.slice(0, 10) : "Unknown") + (a.archiveCandidate ? " (possible archive candidate)" : "")) : "") +
    (d.foundOn.length ? row("Found on", d.foundOn.map(esc).join("<br>")) : "") + "</dl>" +
    (a && a.textSample ? "<h3>Start of the text</h3><div class='sample'>" + esc(a.textSample) + "</div>" : "") +
    "<div class='row'>" + (d.fileUrl ? "<a class='button quiet' href='" + esc(d.fileUrl) + "' target='_blank' rel='noopener'>Open the stored file</a>" : "") + "<button type='button' id='close'>Close</button></div>";
  $("close").onclick = () => $("detail").close();
  const approve = $("approve-suggestion");
  if (approve) approve.onclick = async () => {
    const ok = await saveDecision(d.id, d.suggestion.decision, $("decision-note").value || d.suggestion.text);
    if (ok) $("detail").close();
  };
  const ask = $("ask-suggestion");
  if (ask) ask.onclick = async () => { $("detail").close(); await askSuggestion(d.id); };
  $("decide-row").querySelectorAll("[data-decide]").forEach((b) => b.addEventListener("click", async () => {
    const ok = await saveDecision(b.dataset.id, b.dataset.decide, $("decision-note").value);
    if (ok) $("detail").close();
  }));
  $("detail").showModal();
}
async function askSuggestion(id) {
  note("analyze", "Reading the file and drafting a suggestion.");
  const res = await api("/api/documents/" + id + "/suggest", {});
  if (!res.ok) { note("analyze", res.error.message, "bad"); return; }
  note("analyze", "Suggestion ready. It is not a decision until you approve it.");
  await loadDocs();
}

$("suggest-all").addEventListener("click", async () => {
  $("suggest-all").disabled = true;
  note("analyze", "Drafting suggestions for undecided files. Each one waits for your approval.");
  const res = await api("/api/documents/suggest" + ($("site-only").checked ? "?site=current" : ""), {});
  $("suggest-all").disabled = false;
  if (!res.ok) { note("analyze", res.error.message, "bad"); return; }
  const n = res.data.suggested, f = res.data.failed;
  note("analyze", n + " suggestion" + (n === 1 ? "" : "s") + " ready" + (f ? ", " + f + " failed" : "") + ". Nothing is decided until you approve.");
  await loadDocs();
});

$("docs").addEventListener("click", async (e) => {
  const approve = e.target.closest("[data-approve]");
  if (approve) { await saveDecision(approve.dataset.id, approve.dataset.decision, approve.dataset.text); return; }
  const suggest = e.target.closest("[data-suggest]");
  if (suggest) { await askSuggestion(suggest.dataset.suggest); return; }
  const decide = e.target.closest("[data-decide]");
  if (decide) { await saveDecision(decide.dataset.id, decide.dataset.decide); return; }
  const b = e.target.closest("button.link");
  if (b) openDoc(b.dataset.id);
});
$("filter").addEventListener("change", () => { docsPage = 1; loadDocs(); });
$("action-filter").addEventListener("change", () => { docsPage = 1; loadDocs(); });
$("decision-filter").addEventListener("change", () => { docsPage = 1; loadDocs(); });
$("site-only").addEventListener("change", () => { docsPage = 1; loadDocs(); });

/* ---------- Sign in and start up ---------- */
$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await api("/api/auth", { code: $("code").value });
  if (!res.ok) return note("login", res.error.message, "bad");
  $("code").value = ""; note("login", ""); show(true);
});

async function show(signedIn) {
  $("gate").hidden = signedIn; $("app").hidden = !signedIn;
  if (!signedIn) return;
  const start = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "crawl";
  selectTab(start);
  refreshCounts();
  // Pick up a crawl that is running or finished, so a reload does not lose it.
  const latest = await api("/api/scans/latest");
  $("site-only").checked = !!(latest.ok && latest.data && latest.data.status === "done");
  if (latest.ok && latest.data) poll(latest.data.id);
}

api("/api/session").then((res) => show(res.ok));
</script>
</body>
</html>`;
