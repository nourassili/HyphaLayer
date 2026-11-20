/* MyceliaCheck web app. Plain JavaScript, no build step. */
"use strict";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
const PER_PAGE = 10;

const dateTime = (iso) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
const dateShort = (iso) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(iso));
const dateLong = (ymd) => new Intl.DateTimeFormat(undefined, { dateStyle: "long" }).format(new Date(ymd + "T12:00:00"));
const fileName = (u) => { try { const p = new URL(u).pathname.split("/").filter(Boolean).pop(); return decodeURIComponent(p || u); } catch { return u; } };
const hostOf = (u) => { try { return new URL(u).host; } catch { return ""; } };
const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };

/* ---------- Words the page uses ---------- */
const STAGES = ["decide", "fix", "progress", "verify", "done"];
const STAGE = {
  decide: { name: "To decide" },
  fix: { name: "To fix" },
  progress: { name: "In progress" },
  verify: { name: "To verify" },
  done: { name: "Done" },
};
const STAGE_HELP = {
  all: "Every PDF from the site you scanned, whatever its stage.",
  decide: "Decide what should happen to each file. Files that look still in use come first.",
  fix: "These files need repair. Give each one an owner: the vendor when the problem comes from their template or system, the agency when staff wrote the content.",
  progress: "Someone is working on these. Mark a file as fixed once the new version is on the website.",
  verify: "The new file should be live. Re-scan it, check it by hand, then confirm it.",
  done: "These files are verified, archived or kept. Reopen one if something changes.",
  problem: "These files could not be downloaded or read. Open one to see why.",
};
const DECISION = { fix: "Fix", archive: "Archive", keep: "Keep", replace: "Replace", undecided: "Undecided" };
const DECISION_TIP = {
  fix: "People still need this file and it needs repair.",
  archive: "An old record nobody needs to reach.",
  keep: "Still needed, and nothing here needs repair.",
  replace: "Turn it into a web page and retire the PDF.",
};
const HINT = {
  scanned: "A scanned image with no text. It needs text recognition, then tagging.",
  untagged: "Has text but no structure. It needs tagging.",
  incomplete: "Tagged, but missing a title or language.",
  verify: "Tagged with a title and language. A person still has to check it.",
  encrypted: "Encrypted, so it could not be read. Check it by hand.",
  unreadable: "Could not be read.",
};
const WHO = { person: "Staff", model: "Model", system: "Scanner" };

const badge = (stage) => `<span class="badge" data-stage="${stage}"><i></i>${esc(STAGE[stage].name)}</span>`;

/* ---------- State ---------- */
const state = {
  view: "report",
  hasSite: false,
  stage: "decide",
  status: "",
  q: "",
  page: 1,
  crawlPdfs: [],
  openDoc: null,
};
let queueTimer = null;
let crawlTimer = null;
let tick = null;

/* ---------- Plumbing ---------- */
async function api(path, body, method) {
  try {
    const opts = body != null || method
      ? { method: method || "POST", headers: { "Content-Type": "application/json" }, body: body != null ? JSON.stringify(body) : undefined }
      : {};
    const res = await fetch(path, opts);
    const type = res.headers.get("content-type") || "";
    if (type.includes("application/json")) {
      const json = await res.json();
      if (!json.ok && json.error && json.error.code === "UNAUTHORIZED") showGate();
      return json;
    }
    return { ok: res.ok, error: res.ok ? undefined : { code: "BAD_RESPONSE", message: "The server sent a reply this page cannot read." } };
  } catch {
    return { ok: false, error: { code: "NETWORK", message: "Could not reach the server. Check that it is still running, then try again." } };
  }
}

let toastTimer = null;
function toast(text, bad) {
  const t = $("toast");
  t.textContent = text;
  t.className = "toast" + (bad ? " bad" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, bad ? 7000 : 4000);
}

function message(id, text, kind) {
  $(id).innerHTML = text ? `<p class="note ${kind || ""}">${esc(text)}</p>` : "";
}

function errorBlock(error, retryId) {
  const storage = error.code === "STORAGE_NOT_CONFIGURED";
  return `<div class="empty"><h3>${storage ? "Document storage is not set up" : "This could not be loaded"}</h3>
    <p>${esc(error.message)}</p>
    ${storage ? "" : `<button class="btn" type="button" id="${retryId}">Try again</button>`}</div>`;
}

/* The queue only ever holds the site scanned last. Nothing from earlier scans is shown. */
const withSite = (path) => path + (path.includes("?") ? "&" : "?") + "site=current";

/* ---------- Views ---------- */
const VIEWS = ["report", "queue", "scan"];
$("queue").tabIndex = -1;

function go(view, opts) {
  opts = opts || {};
  state.view = view;
  VIEWS.forEach((v) => {
    const on = v === view;
    $("tab-" + v).setAttribute("aria-selected", on);
    $("tab-" + v).tabIndex = on ? 0 : -1;
    $("view-" + v).hidden = !on;
  });
  if (opts.stage !== undefined) { state.stage = opts.stage; state.status = opts.status || ""; state.q = ""; $("search").value = ""; state.page = 1; }
  document.body.dataset.view = view;
  if (location.hash !== "#" + view) history.replaceState(null, "", "#" + view);
  clearTimeout(queueTimer);
  if (view === "report") loadReport();
  if (view === "queue") loadQueue();
  if (opts.focus) $("main").focus();
}

VIEWS.forEach((v, i) => {
  $("tab-" + v).addEventListener("click", () => go(v));
  $("tab-" + v).addEventListener("keydown", (e) => {
    const n = VIEWS.length;
    const to = { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 }[e.key];
    if (to !== undefined) { e.preventDefault(); go(VIEWS[to]); $("tab-" + VIEWS[to]).focus(); }
  });
});

/* One request feeds the tab count and the queue's stage chips. */
async function fetchDash() {
  const res = await api(withSite("/api/documents/dashboard"));
  if (res.ok) paintChrome(res.data);
  return res;
}

function paintChrome(d) {
  const n = d.byStage.decide;
  $("pill").hidden = n === 0;
  $("pill").textContent = n;
  $("pill").setAttribute("aria-label", plural(n, "file") + " to decide");
  const scope = $("scope");
  if (d.site) {
    scope.hidden = false;
    scope.innerHTML = `Reviewing <b>${esc(hostOf(d.site.startUrl))}</b>.`;
  } else {
    scope.hidden = true;
  }
}

/* ---------- Accessibility report ---------- */
/* One worklist across web pages, PDFs and media, from GET /api/report (ReportView in src/contract.ts).
   The list is on the left, the selected item on the right. Rank comes only from severity. */
const ITEM_STATUS = { open: "To do", in_progress: "In progress", waiting_client: "Waiting on client", fixed: "Fixed, needs re-check", verified: "Verified", excluded: "Not counted" }; // ITEM_STATUS_LABELS
const USED_FOR = { payments: "Payments", applications: "Applications and forms", meetings: "Meetings and records", contact: "Contact and requests", general: "General information" }; // USED_FOR_LABELS
const KINDS = [["all", "All"], ["web", "Web"], ["form", "Forms"], ["pdf", "PDFs"], ["media", "Media"]];
const KIND_NAME = { web: "Web", form: "Form", pdf: "PDF", media: "Media" };
const STATUS_FILTERS = [["any", "Any status"], ["open", "To do"], ["in_progress", "In progress"], ["waiting_client", "Waiting on client"], ["fixed", "Fixed"], ["verified", "Verified"]];
const OWNER = { content: "Site content", template: "Site template, shared by many pages", "third-party": "Third party, outside the site owner's control" };
const PDF_USE = { "in-use": "likely still in use", "pre-deadline": "dated before the compliance date", "after-deadline": "dated after the compliance date", unknown: "date unknown" };
const CAPTIONS = { present: "Captions found", none: "No captions", unknown: "Captions unknown, check by hand" };
const ITEM_DONE = {
  in_progress: "Started. It is in progress.",
  waiting_client: "Marked as waiting on the client.",
  fixed: "Marked fixed. Re-check it once the change is live.",
  excluded: "Marked not counted. It no longer counts in the totals.",
  open: "Reopened. It is back on the to-do list.",
};
const REPORT_PER_PAGE = 6;
const rp = { data: null, kind: "all", status: "any", usedFor: "", q: "", page: 1, selected: null };

const notCounted = (i) => i.owner === "third-party" || i.status === "excluded";
const findItem = (id) => rp.data && rp.data.items.find((i) => i.id === id);
const pathOf = (u) => {
  try { const x = new URL(u); return x.host === hostOf(rp.data.site.startUrl) ? x.pathname : x.host + (x.pathname === "/" ? "" : x.pathname); } catch { return u; }
};
const countWord = (i) => plural(i.count, { web: "element", form: "field", pdf: "file", media: "embed" }[i.kind]);

const hasForms = (i) => !!(i.forms && i.forms.length);
const inKind = (i, k) => k === "all" || (k === "form" ? hasForms(i) : i.kind === k);
const formFieldCount = (i) => (i.forms || []).reduce((n, f) => n + f.fieldCount, 0);
/** One line under a worklist row or the detail title. */
function metaParts(i, withWcag) {
  let parts;
  if (i.kind === "form") parts = ["Form", plural(formFieldCount(i), "field"), i.pages[0] ? pathOf(i.pages[0]) : ""];
  else if (i.kind === "pdf" && hasForms(i)) parts = ["PDF", "form", plural(formFieldCount(i), "field")];
  else parts = [KIND_NAME[i.kind], countWord(i), plural(i.pages.length, "page"), i.pages[0] && !withWcag ? pathOf(i.pages[0]) : ""];
  if (withWcag && i.wcag.length) parts.push("WCAG " + i.wcag.join(", "));
  return parts.filter(Boolean);
}

function matches(i, skip) {
  if (skip !== "kind" && !inKind(i, rp.kind)) return false;
  if (skip !== "status" && rp.status !== "any" && i.status !== rp.status) return false;
  if (rp.usedFor && !i.usedFor.includes(rp.usedFor)) return false;
  if (rp.q) {
    const q = rp.q.toLowerCase();
    if (!i.title.toLowerCase().includes(q) && !i.pages.some((p) => p.toLowerCase().includes(q))) return false;
  }
  return true;
}
const byRank = (a, b) => a.rank.localeCompare(b.rank) || b.count - a.count || a.title.localeCompare(b.title);
/** Filtered and sorted: counted items first, then the ones outside the site owner's control. */
function reportRows() {
  const list = rp.data.items.filter((i) => matches(i)).sort(byRank);
  return [...list.filter((i) => !notCounted(i)), ...list.filter(notCounted)];
}

async function loadReport() {
  const box = $("rp");
  if (!rp.data) box.innerHTML = `<p class="lede">Loading the report.</p>`;
  const res = await api("/api/report");
  if (!res.ok) {
    rp.data = null;
    box.innerHTML = res.error.code === "NO_SITE"
      ? `<div class="view-head"><h2>Accessibility review</h2></div>
         <div class="empty"><h3>No website has been scanned yet</h3>
           <p>The report is built from the last saved scan. Scan a website, and the problems on its pages, PDFs and media show up here as one worklist.</p>
           <button class="btn" type="button" data-go="scan">Scan a website</button></div>`
      : `<div class="view-head"><h2>Accessibility review</h2></div>${errorBlock(res.error, "retry-report")}`;
    $("retry-report")?.addEventListener("click", loadReport);
    return;
  }
  rp.data = res.data;
  if (!findItem(rp.selected)) rp.selected = (reportRows()[0] || rp.data.items[0] || {}).id || null;
  paintReport();
}

function paintReport() {
  const d = rp.data, site = d.site;
  const facts = [hostOf(site.startUrl), site.platform, `Compliance date ${dateLong(site.complianceDate)}`, `Scanned ${dateShort(site.scannedAt)}`].filter(Boolean);
  $("rp").innerHTML =
    `<div class="rp-head">
       <div class="view-head"><h2>Accessibility review</h2><p class="lede">${facts.map(esc).join(" · ")}</p></div>
       <div class="row"><a class="btn quiet" href="/api/report/export.csv">Download worklist (CSV)</a><button class="btn quiet" type="button" data-go="scan">Run a new scan</button></div>
     </div>
     <ul class="rp-stats" id="rp-stats" aria-label="Scan overview"></ul>
     ${coverageHtml(d.coverage)}
     <section class="rp-list" aria-labelledby="rp-list-h">
         <div class="rp-list-head">
           <h3 id="rp-list-h">Worklist</h3>
           <p class="help">One row per thing to do, so a fix that covers 127 elements is one row. Ranked by severity only.</p>
           <dl class="rp-legend" aria-label="What the ranks mean">
             <div><dt class="p1">P1 · Critical</dt><dd>Stops some people from using it at all.</dd></div>
             <div><dt>P2 · Serious</dt><dd>A major barrier. Many people hit it.</dd></div>
             <div><dt>P3 · Moderate</dt><dd>Makes it harder. There is a workaround.</dd></div>
             <div><dt>P4 · Minor</dt><dd>Small annoyance, or a file to archive.</dd></div>
           </dl>
           <p class="help rp-legend-note">Web ranks come from the scanner's severity. PDFs have none, so we set theirs from the file's problem and whether people still use it.</p>
           <div class="rp-tabs" role="tablist" aria-label="Kind of item">${KINDS.map(([k, label]) =>
             `<button type="button" role="tab" class="rp-tab" id="rp-tab-${k}" data-rp-kind="${k}" aria-controls="rp-table">${esc(label)} <b>${d.items.filter((i) => inKind(i, k)).length}</b></button>`).join("")}</div>
           <div class="rp-filters" role="group" aria-labelledby="rp-status-l"><span class="label" id="rp-status-l">Status</span>${STATUS_FILTERS.map(([k, label]) =>
             `<button type="button" class="rp-filter" data-rp-status="${k}">${esc(label)} <b></b></button>`).join("")}</div>
           <div class="rp-tools">
             <div class="field"><label for="rp-used">Used for</label>
               <select id="rp-used" aria-describedby="rp-used-help"><option value="">Any use</option>${Object.entries(USED_FOR).map(([k, v]) => `<option value="${k}"${rp.usedFor === k ? " selected" : ""}>${esc(v)}</option>`).join("")}</select>
               <span class="help" id="rp-used-help">Filters the list. It never changes the rank.</span></div>
             <div class="field"><label for="rp-q">Find an item</label><input id="rp-q" type="search" autocomplete="off" placeholder="Words from the title or a page address" value="${esc(rp.q)}"></div>
           </div>
         </div>
     </section>
     <section class="rp-list-items" aria-label="Worklist items">
       <div id="rp-table" role="tabpanel" tabindex="-1"></div>
       <div class="rp-pager" id="rp-pager"></div>
     </section>
     <section class="rp-detail" id="rp-detail" aria-label="Selected item" tabindex="0"></section>`;
  paintStats();
  paintList();
  paintDetail();
}

function paintStats() {
  const d = rp.data, c = d.coverage, counted = d.items.filter((i) => !notCounted(i));
  const web = counted.filter((i) => i.kind === "web");
  const inUse = d.items.filter((i) => i.kind === "pdf" && i.pdf).reduce((n, i) => n + i.pdf.files.filter((f) => f.use === "in-use").length, 0);
  const media = counted.filter((i) => i.kind === "media").reduce((n, i) => n + i.count, 0);
  const forms = counted.filter(hasForms), formBad = forms.filter((i) => i.status !== "verified").length;
  const todo = counted.filter((i) => i.status !== "verified").length;
  const stat = (big, small) => `<li><strong>${big}</strong><span>${small}</span></li>`;
  $("rp-stats").innerHTML =
    stat(`${c.pagesScanned} / ${c.pagesScanned + c.pagesNotScanned}`, "pages checked / found") +
    stat(web.length, `web fixes · from ${plural(web.reduce((n, i) => n + i.count, 0), "failing element")}${forms.length ? ` · ${plural(forms.length, "form")}, ${formBad} with problems` : ""}`) +
    stat(c.pdfsFound, `PDFs · ${inUse} likely in use · ${c.pdfsAnalyzed} analyzed`) +
    stat(media, `${media === 1 ? "video or audio embed" : "video and audio embeds"} · captions to check`) +
    stat(todo, `${todo === 1 ? "item" : "items"} still to do, of ${counted.length} counted`);
}

function coverageHtml(c) {
  const parts = [];
  if (c.pagesNotScanned) parts.push(`${plural(c.pagesNotScanned, "page was", "pages were")} found but not scanned`);
  if (c.pdfsFound > c.pdfsAnalyzed) parts.push(`${plural(c.pdfsFound - c.pdfsAnalyzed, "PDF was", "PDFs were")} not analyzed`);
  if (c.skipped.length) parts.push(`${plural(c.skipped.length, "page was", "pages were")} skipped because of errors`);
  if (c.stoppedBy === "time") parts.push("the scan stopped early when its time limit ran out");
  if (c.stoppedBy === "user") parts.push("the scan was stopped early by hand");
  if (!parts.length) return `<p class="note">Every page and PDF the scan found was checked. Automated checks still catch only part of WCAG.</p>`;
  const list = parts.length > 1 ? parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1] : parts[0];
  return `<div class="rp-coverage"><p><strong>Coverage:</strong> ${esc(list[0].toUpperCase() + list.slice(1))}. These are scan limits, not proof that the unchecked content is accessible.</p>
    ${c.skipped.length ? `<details><summary>Pages skipped</summary><ul>${c.skipped.map((s) => `<li><span class="rp-url">${esc(s.url)}</span> ${esc(s.reason)}</li>`).join("")}</ul></details>` : ""}</div>`;
}

function paintList() {
  const items = rp.data.items;
  const box = $("rp-table");
  document.querySelectorAll("[data-rp-kind]").forEach((t) => {
    const on = t.dataset.rpKind === rp.kind;
    t.setAttribute("aria-selected", on); t.tabIndex = on ? 0 : -1;
  });
  $("rp-table").setAttribute("aria-labelledby", "rp-tab-" + rp.kind);
  document.querySelectorAll("[data-rp-status]").forEach((b) => {
    const k = b.dataset.rpStatus;
    b.setAttribute("aria-pressed", k === rp.status);
    b.querySelector("b").textContent = items.filter((i) => matches(i, "status") && (k === "any" || i.status === k)).length;
  });

  const rows = reportRows();
  if (!rows.length) {
    box.innerHTML = `<div class="rp-empty"><p><b>Nothing matches.</b> ${rp.q ? "Try a shorter search, or" : "Try"} another status or use.</p><button type="button" class="btn quiet small" data-rp-clear>Show everything</button></div>`;
    $("rp-pager").innerHTML = "";
    return;
  }
  const last = Math.max(1, Math.ceil(rows.length / REPORT_PER_PAGE));
  rp.page = Math.min(rp.page, last);
  const from = (rp.page - 1) * REPORT_PER_PAGE;
  const shown = rows.slice(from, from + REPORT_PER_PAGE);
  let grouped = false;
  const body = shown.map((i) => {
    let heading = "";
    if (notCounted(i) && !grouped) { grouped = true; heading = `<tr class="rp-group"><th scope="rowgroup" colspan="3">Not counted · outside the site owner's control</th></tr>`; }
    const sel = i.id === rp.selected;
    const meta = metaParts(i);
    return heading + `<tr data-row="${esc(i.id)}"${sel ? ' class="active"' : ""}>
      <td class="rp-rank${i.rank === "P1" && !notCounted(i) ? " p1" : ""}">${notCounted(i) ? `<span aria-hidden="true">–</span><span class="sr">Not ranked</span>` : esc(i.rank)}</td>
      <td><button type="button" class="rp-open" data-item="${esc(i.id)}"${sel ? ' aria-current="true"' : ""}>${esc(i.title)}</button><span class="rp-meta">${meta.map(esc).join(" · ")}</span></td>
      <td class="rp-state" data-status="${i.status}">${esc(ITEM_STATUS[i.status])}</td></tr>`;
  }).join("");
  box.innerHTML = `<table class="rp-table"><caption class="sr">Worklist, sorted by rank, then by size.</caption>
      <colgroup><col class="c-rank"><col><col class="c-state"></colgroup>
      <thead><tr><th scope="col">Rank</th><th scope="col">Item</th><th scope="col">Status</th></tr></thead><tbody>${body}</tbody></table>`;
  $("rp-pager").innerHTML = last > 1 ? pager(rp.page, last, `Rows ${from + 1} to ${from + shown.length} of ${rows.length}`) : `<span class="count">${plural(rows.length, "row")}</span>`;
}

/* After a filter change: repaint, and follow the list if it no longer shows the selected item. */
function refilter() {
  rp.page = 1;
  paintList();
  const rows = reportRows();
  if (rows.length && !rows.some((i) => i.id === rp.selected)) { rp.selected = rows[0].id; paintList(); paintDetail(); }
}

function itemActions(i) {
  const b = (act, label, main) => `<button type="button" class="btn ${main ? "" : "quiet"} small" data-rp-act="${act}">${esc(label)}</button>`;
  const s = i.status, out = [];
  if (s === "open") out.push(b("in_progress", "Start", true), b("waiting_client", "Waiting on client"), b("fixed", "Mark fixed"), b("recheck", "Re-check"), b("excluded", "Not counted"));
  if (s === "in_progress") out.push(b("fixed", "Mark fixed", true), b("waiting_client", "Waiting on client"), b("recheck", "Re-check"), b("excluded", "Not counted"));
  if (s === "waiting_client") out.push(b("in_progress", "Start", true), b("fixed", "Mark fixed"), b("excluded", "Not counted"));
  if (s === "fixed") out.push(b("recheck", "Re-check", true), b("open", "Reopen"));
  if (s === "verified" || s === "excluded") out.push(b("open", "Reopen"));
  return out.join("") + b("note", "Add note");
}

function viewerHtml(i) {
  const ex = i.examples.find((e) => e.screenshotUrl);
  if (!ex) {
    const why = i.kind === "pdf" ? "PDFs have no page screenshot. Open a file from the Where list to see it."
      : "No screenshot was saved for this item. Open a page from the Where list to see it.";
    return `<p class="rp-noshot"><b>No screenshot.</b> ${esc(why)}</p>`;
  }
  const where = pathOf(ex.page);
  const b = ex.box, ps = ex.pageSize;
  const pct = (v, of) => ((v / of) * 100).toFixed(3) + "%";
  const mark = b && ps
    ? `<div class="rp-box${b.y < 40 ? " below" : ""}" style="left:${pct(b.x, ps.width)};top:${pct(b.y, ps.height)};width:${pct(b.width, ps.width)};height:${pct(b.height, ps.height)}"><span>${esc(ex.target)}</span></div>`
    : "";
  return `<figure class="rp-figure">
      <div class="rp-viewer-bar"><span>Screenshot saved at scan time · ${esc(where)}</span><a href="${esc(ex.screenshotUrl)}" target="_blank" rel="noopener">Open full size</a></div>
      <div class="rp-shot-scroll" id="rp-shot-scroll" tabindex="0" aria-label="Screenshot, scrolls">
        <div class="rp-shot"${ps ? ` style="aspect-ratio:${ps.width} / ${ps.height}"` : ""}><img src="${esc(ex.screenshotUrl)}" alt="The page ${esc(where)} as the scan saw it">${mark}</div>
      </div>
      <figcaption>${mark ? `The outlined box marks <code>${esc(ex.target)}</code>.` : `The position of <code>${esc(ex.target)}</code> was not measured, so nothing is outlined.`}</figcaption>
    </figure>`;
}

function listMore(entries, shown, more) {
  if (entries.length <= shown) return `<ul class="rp-where">${entries.join("")}</ul>`;
  return `<ul class="rp-where">${entries.slice(0, shown).join("")}</ul>
    <details class="rp-more"><summary>${esc(more(entries.length - shown))}</summary><ul class="rp-where">${entries.slice(shown).join("")}</ul></details>`;
}

const FIELD_TYPE = { text: "Text", checkbox: "Checkbox", radio: "Radio group", dropdown: "Dropdown", list: "List box", button: "Button", signature: "Signature", file: "File upload", other: "Other" };
const LABEL_SRC = { label: "from label", "aria-label": "from aria-label", "aria-labelledby": "from aria-labelledby", title: "from title", placeholder: "placeholder only" };
const HAND_CHECK = new Set(["captcha", "third-party-form", "multi-step", "file-upload"]);

function fieldRow(f, isPdf, affected) {
  const typ = (FIELD_TYPE[f.kind] || "Other") + (f.kind === "radio" && f.options ? ` (${plural(f.options, "option")})` : "");
  const weak = f.labelSource === "placeholder" ? "Placeholder only" : (!f.label || f.labelSource === "none") ? "No label" : "";
  let label;
  if (weak && !(f.label && weak === "Placeholder only")) label = `<b class="rp-weak">${weak}</b>`;
  else if (weak) label = `<b class="rp-weak">${weak}</b><span class="sub">${esc(f.label)}</span>`;
  else label = `${esc(f.label)}${!isPdf && LABEL_SRC[f.labelSource] ? `<span class="sub">${LABEL_SRC[f.labelSource]}</span>` : ""}`;
  return `<tr${weak ? ' class="weak"' : ""}><th scope="row">${esc(f.name || "(unnamed)")}${affected ? `<span class="rp-aff">Affected</span>` : ""}</th><td>${esc(typ)}</td><td>${label}</td><td>${f.required ? "Yes" : "No"}</td>${isPdf ? `<td>${f.page || ""}</td>` : ""}</tr>`;
}

function formHtml(f, i) {
  const isPdf = f.kind === "pdf";
  const hit = new Set(f.issues.flatMap((x) => x.fields || []));
  /* An issue lists at most a few field names. For the label problems the table can tell for itself which rows match,
     so every such row is marked, not only the ones named in the capped list. */
  const labelIssue = f.issues.some((x) => x.code === "no-label" && x.count > (x.fields || []).length);
  const placeholderIssue = f.issues.some((x) => x.code === "placeholder-only" && x.count > (x.fields || []).length);
  const isHit = (x) => hit.has(x.name) || (labelIssue && (!x.label || x.labelSource === "none")) || (placeholderIssue && x.labelSource === "placeholder");
  const title = f.name || (isPdf ? "Fillable PDF form" : f.page ? pathOf(f.page) : "Form");
  let pages = "";
  if (isPdf) { const file = i.pdf && i.pdf.files[0]; pages = file && file.pages ? plural(file.pages, "page") : ""; }
  const where = !isPdf && f.page ? `<a href="${esc(f.page)}" target="_blank" rel="noopener">${esc(pathOf(f.page))}</a>` : esc(pages);
  const badges = [f.multiStep ? "Multi-step" : "", f.thirdPartyHost ? "Embedded: " + f.thirdPartyHost : "", plural(f.fieldCount, "field")].filter(Boolean);
  let body;
  if (f.thirdPartyHost && f.fieldCount === 0) {
    body = `<p class="rp-formnote">This form is built by ${esc(f.thirdPartyHost)}. The scan cannot see inside it. Ask the vendor for their accessibility conformance report (VPAT) and test it by hand.</p>`;
  } else if (!f.fields.length) {
    body = `<p class="sub">No fields were read from this form.</p>`;
  } else {
    const rows = f.fields.map((x) => fieldRow(x, isPdf, isHit(x)));
    const head = `<thead><tr><th scope="col">Field</th><th scope="col">Type</th><th scope="col">Label</th><th scope="col">Required</th>${isPdf ? `<th scope="col">Page</th>` : ""}</tr></thead>`;
    const table = (r, cap) => `<div class="rp-tablewrap"><table class="rp-fields">${cap ? `<caption>${cap}</caption>` : ""}${head}<tbody>${r.join("")}</tbody></table></div>`;
    body = table(rows.slice(0, 12), "Fields in this form") +
      (rows.length > 12 ? `<details class="rp-more"><summary>Show all ${rows.length} fields</summary>${table(rows.slice(12), "More fields in this form")}</details>` : "") +
      (f.fieldsTruncated ? `<p class="sub">Showing the first ${f.fields.length} fields.</p>` : "");
  }
  const issues = f.issues.length ? `<ul class="rp-fissues">${f.issues.map((x) => `<li>${HAND_CHECK.has(x.code) ? `<b class="rp-hand">Check by hand</b> ` : ""}${esc(x.text)} ${(x.wcag || []).map((w) => `<span class="rp-chip">WCAG ${esc(w)}</span>`).join(" ")}${x.count && f.fieldCount ? `<span class="sub">${plural(x.count, "field")}</span>` : ""}</li>`).join("")}</ul>` : "";
  return `<div class="rp-form"><h5>${esc(title)}</h5><p class="rp-formmeta">${where ? where + " · " : ""}${badges.map((b) => `<span class="rp-badge">${esc(b)}</span>`).join(" ")}</p>${body}${issues}</div>`;
}

function formsHtml(i) {
  const all = i.forms.map((f) => formHtml(f, i));
  if (all.length <= 5) return all.join("");
  return all.slice(0, 5).join("") + `<details class="rp-more"><summary>Show ${plural(all.length - 5, "more form")}</summary>${all.slice(5).join("")}</details>`;
}

function whereHtml(i) {
  const link = (u, text) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(text || pathOf(u))}</a>`;
  if (i.kind === "pdf" && i.pdf) {
    const files = i.pdf.files.map((f) => `<li>${link(f.url, fileName(f.url))}<span class="sub">${esc([HINT[f.hint], f.pages ? plural(f.pages, "page") : "", f.use ? PDF_USE[f.use] : ""].filter(Boolean).join(" · "))}</span></li>`);
    const pages = i.pages.length ? `<p class="sub">Linked from ${i.pages.map((p) => link(p)).join(", ")}</p>` : "";
    return listMore(files, 8, (n) => `Show the other ${plural(n, "file")}`) + pages;
  }
  if (i.kind === "media" && i.media) {
    return listMore(i.media.embeds.map((m) => `<li><b>${esc(m.title || "Untitled embed")}</b><span class="sub">${esc(m.provider)} · ${link(m.page)} · ${esc(CAPTIONS[m.captions])}</span></li>`), 8, (n) => `Show ${plural(n, "more embed")}`);
  }
  const pages = listMore(i.pages.map((p) => `<li>${link(p)}</li>`), 6, (n) => `Show ${plural(n, "more page")}`);
  const els = i.examples.length ? `<p class="k">Examples</p><ul class="rp-where">${i.examples.slice(0, 5).map((e) => `<li><code>${esc(e.target)}</code><span class="sub">on ${esc(pathOf(e.page))}</span></li>`).join("")}</ul>` : "";
  return `<p class="k">${plural(i.pages.length, "page")}</p>` + pages + els;
}

function paintDetail() {
  const box = $("rp-detail"), i = findItem(rp.selected);
  if (!i) { box.innerHTML = `<div class="rp-pick"><p>Pick an item from the worklist to see what is wrong and how to fix it.</p></div>`; return; }
  const meta = metaParts(i, true);
  const nc = notCounted(i);
  const fact = (k, v) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`;
  const code = i.fix.before || i.fix.after
    ? `<div class="rp-code">${i.fix.before ? `<p class="k">Before</p><pre><code>${esc(i.fix.before)}</code></pre>` : ""}${i.fix.after ? `<p class="k">After</p><pre><code>${esc(i.fix.after)}</code></pre>` : ""}</div>` : "";
  const next = i.pdf && i.pdf.nextStep && i.pdf.nextStep !== i.fix.text ? `<p><b>Next step:</b> ${esc(i.pdf.nextStep)}</p>` : "";
  const history = i.history.slice().reverse();
  box.setAttribute("aria-labelledby", "rp-d-h"); box.removeAttribute("aria-label");
  box.innerHTML =
    `<header class="rp-detail-head">
       <h3 id="rp-d-h" tabindex="-1">${esc(i.title)}</h3>
       <p class="rp-meta">${meta.map(esc).join(" · ")}</p>
       <dl class="rp-facts">
         ${fact("Rank", nc ? "Not ranked" : `<span class="rp-rank${i.rank === "P1" ? " p1" : ""}">${esc(i.rank)}</span>, ${esc(i.severity)}`)}
         ${fact("Status", `<span class="rp-state" data-status="${i.status}">${esc(ITEM_STATUS[i.status])}</span>`)}
         ${fact("Owner", esc(OWNER[i.owner]))}
         ${fact("Used for", esc(i.usedFor.map((u) => USED_FOR[u]).join(", ") || "Not known"))}
       </dl>
       <div class="rp-acts" role="group" aria-label="Change this item">${itemActions(i)}</div>
       <form class="rp-note" id="rp-note" hidden>
         <label for="rp-note-text">Note</label>
         <input id="rp-note-text" type="text" maxlength="500" required>
         <button class="btn small" type="submit">Save note</button><button class="btn quiet small" type="button" data-rp-act="note-cancel">Cancel</button>
       </form>
     </header>
     <div class="rp-split${i.examples.some((e) => e.screenshotUrl) ? "" : " no-shot"}">
       <div class="rp-viewer">${viewerHtml(i)}</div>
       <div class="rp-audit">
         <section><h4>What's wrong</h4><p>${esc(i.why)}</p></section>
         <section><h4>Fix</h4><p>${esc(i.fix.text)}</p>${next}${code}</section>
         ${hasForms(i) ? `<section><h4>Form</h4>${formsHtml(i)}</section>` : ""}
         <section><h4>Where</h4>${whereHtml(i)}</section>
         ${i.helpUrl ? `<p><a href="${esc(i.helpUrl)}" target="_blank" rel="noopener">How to fix (axe guidance)</a></p>` : ""}
         <section><h4>History</h4>${history.length ? `<ol class="history">${history.map((h) => `<li><time datetime="${esc(h.at)}">${esc(dateTime(h.at))}, ${esc((WHO[h.by] || h.by).toLowerCase())}</time><p>${esc(h.text)}</p></li>`).join("")}</ol>` : `<p class="lede">Nothing recorded yet.</p>`}</section>
       </div>
     </div>`;
  scrollToBox();
}

/* Scroll the screenshot so the outlined element sits in the upper third of the viewer. */
function scrollToBox() {
  const sc = $("rp-shot-scroll"), mark = sc && sc.querySelector(".rp-box");
  if (!mark) return;
  requestAnimationFrame(() => { sc.scrollTop = Math.max(0, mark.offsetTop - sc.clientHeight / 3); });
}

function selectItem(id) {
  rp.selected = id;
  paintList();
  paintDetail();
  $("rp-d-h").focus();
}

async function itemAct(act, btn) {
  const i = findItem(rp.selected);
  if (!i) return;
  if (act === "note") { $("rp-note").hidden = false; $("rp-note-text").focus(); return; }
  if (act === "note-cancel") { $("rp-note").hidden = true; $("rp-detail").querySelector('[data-rp-act="note"]').focus(); return; }
  btn.disabled = true; btn.setAttribute("aria-busy", "true");
  const url = "/api/report/items/" + encodeURIComponent(i.id);
  let res, text, bad = false;
  if (act === "recheck") {
    toast("Checking again.");
    res = await api(url + "/recheck", {});
    if (res.ok) { text = res.data.text; bad = res.data.outcome === "could_not_check"; res = { ok: true, data: res.data.item }; }
  } else {
    res = await api(url, { status: act }, "PATCH");
    text = ITEM_DONE[act];
  }
  if (!res.ok) { btn.disabled = false; btn.removeAttribute("aria-busy"); toast(res.error.message, true); return; }
  afterItemChange(res.data, text, bad);
}

function afterItemChange(item, text, bad) {
  const at = rp.data.items.findIndex((x) => x.id === item.id);
  if (at >= 0) rp.data.items[at] = item;
  toast(text, bad);
  paintStats();
  paintList();
  paintDetail();
  const first = $("rp-detail").querySelector("[data-rp-act]");
  (first || $("rp-d-h")).focus();
}

$("rp").addEventListener("click", (e) => {
  const open = e.target.closest("[data-item]");
  if (open) { selectItem(open.dataset.item); return; }
  const row = e.target.closest("tr[data-row]");
  if (row && !e.target.closest("a, button")) { selectItem(row.dataset.row); return; }
  const kind = e.target.closest("[data-rp-kind]");
  if (kind) { rp.kind = kind.dataset.rpKind; rp.page = 1; refilter(); return; }
  const st = e.target.closest("[data-rp-status]");
  if (st) { rp.status = st.dataset.rpStatus; rp.page = 1; refilter(); return; }
  const pg = e.target.closest("[data-go-page]");
  if (pg) { rp.page = Number(pg.dataset.goPage); paintList(); ($("rp-pager").querySelector("[data-go-page][aria-current]") || $("rp-table")).focus(); return; }
  if (e.target.closest("[data-rp-clear]")) {
    Object.assign(rp, { kind: "all", status: "any", usedFor: "", q: "", page: 1 });
    $("rp-used").value = ""; $("rp-q").value = "";
    paintList(); $("rp-table").focus(); return;
  }
  const act = e.target.closest("[data-rp-act]");
  if (act) itemAct(act.dataset.rpAct, act);
});

$("rp").addEventListener("keydown", (e) => {
  const tab = e.target.closest("[data-rp-kind]");
  if (!tab) return;
  const at = KINDS.findIndex(([k]) => k === tab.dataset.rpKind), n = KINDS.length;
  const to = { ArrowRight: (at + 1) % n, ArrowLeft: (at + n - 1) % n, Home: 0, End: n - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  rp.kind = KINDS[to][0]; rp.page = 1; refilter();
  $("rp-tab-" + rp.kind).focus();
});

$("rp").addEventListener("change", (e) => {
  if (e.target.id === "rp-used") { rp.usedFor = e.target.value; rp.page = 1; refilter(); }
});

let rpSearchTimer = null;
$("rp").addEventListener("input", (e) => {
  if (e.target.id !== "rp-q") return;
  clearTimeout(rpSearchTimer);
  rpSearchTimer = setTimeout(() => { rp.q = e.target.value.trim(); rp.page = 1; refilter(); }, 200);
});

$("rp").addEventListener("submit", async (e) => {
  if (e.target.id !== "rp-note") return;
  e.preventDefault();
  const i = findItem(rp.selected), note = $("rp-note-text").value.trim();
  if (!i || !note) return;
  const res = await api("/api/report/items/" + encodeURIComponent(i.id), { note }, "PATCH");
  if (!res.ok) { toast(res.error.message, true); return; }
  afterItemChange(res.data, "Note saved.");
});

document.addEventListener("click", (e) => {
  const g = e.target.closest("[data-go]");
  if (g) go(g.dataset.go, { focus: true });
});

/* ---------- Review queue ---------- */
function chipsHtml(d) {
  const s = d.byStage;
  const chip = (key, label, count, stage) =>
    `<button type="button" class="chip" aria-pressed="${state.stage === key && !state.status}" data-chip="${key}"${stage ? ` data-stage="${stage}"` : ""}>${stage ? "<i></i>" : ""}${esc(label)} <b>${count}</b></button>`;
  return chip("all", "All", d.total) + STAGES.map((st) => chip(st, STAGE[st].name, s[st], st)).join("") +
    (d.failed > 0 ? `<button type="button" class="chip" aria-pressed="${state.status === "failed"}" data-chip="problem">Could not be read <b>${d.failed}</b></button>` : "");
}

$("chips").addEventListener("click", (e) => {
  const c = e.target.closest("[data-chip]");
  if (!c) return;
  const key = c.dataset.chip;
  state.stage = key === "problem" ? "all" : key;
  state.status = key === "problem" ? "failed" : "";
  state.page = 1;
  loadQueue();
});

let searchTimer = null;
$("search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.q = $("search").value.trim(); state.page = 1; loadQueue(); }, 250);
});

function listQuery(extra) {
  const q = new URLSearchParams({ page: state.page, pageSize: PER_PAGE });
  if (state.stage !== "all") q.set("stage", state.stage);
  if (state.status) q.set("status", state.status);
  if (state.q) q.set("q", state.q);
  q.set("site", "current");
  return q.toString() + (extra || "");
}

async function loadQueue(focusId) {
  clearTimeout(queueTimer);
  const [list, dashRes] = await Promise.all([api("/api/documents?" + listQuery()), fetchDash()]);
  const box = $("queue");
  if (!list.ok || !dashRes.ok) {
    const error = (!list.ok ? list : dashRes).error;
    $("chips").innerHTML = ""; $("queue-note").innerHTML = "";
    box.innerHTML = errorBlock(error, "retry-queue");
    $("retry-queue")?.addEventListener("click", () => loadQueue());
    return;
  }
  const d = dashRes.data;
  const helpKey = state.status === "failed" ? "problem" : state.stage;
  $("stage-help").textContent = STAGE_HELP[helpKey];
  $("chips").innerHTML = chipsHtml(d);
  $("suggest-all").hidden = !(state.stage === "decide" || state.stage === "all");
  const exportQ = new URLSearchParams();
  if (state.stage !== "all" && state.stage === "decide") exportQ.set("decision", "undecided");
  exportQ.set("site", "current");
  $("export-csv").href = "/api/documents/export.csv" + (exportQ.toString() ? "?" + exportQ : "");

  $("queue-note").innerHTML = d.waiting
    ? `<p class="note warn">${esc(plural(d.waiting, "file"))} waiting to be analyzed. If this does not go down, the worker is not running. Start it in a terminal with <code>npm run worker</code>.</p>`
    : "";

  if (!list.data.length) {
    let empty;
    if (d.total === 0) empty = `<div class="empty"><h3>No PDFs are saved yet</h3><p>Scan a website, then save the PDFs it finds. Each one will appear here to review.</p><button class="btn" type="button" data-go="scan">Scan a website</button></div>`;
    else if (state.stage === "decide" && !state.q && !state.status) empty = `<div class="empty"><h3>Nothing is waiting for a decision</h3><p>Every file has a decision. Look at the other stages to see what comes next.</p><button class="btn quiet" type="button" id="clear-filters">Show all files</button></div>`;
    else empty = `<div class="empty"><h3>No files match</h3><p>${state.q ? "Try a shorter search, or look at all stages." : "There are no files at this stage."}</p>${state.stage !== "all" || state.q ? `<button class="btn quiet" type="button" id="clear-filters">Show all files</button>` : ""}</div>`;
    box.innerHTML = empty;
    if (focusId) box.focus();
    $("clear-filters")?.addEventListener("click", () => { state.stage = "all"; state.status = ""; state.q = ""; $("search").value = ""; state.page = 1; loadQueue(); });
    return;
  }

  const m = list.meta, last = Math.max(1, Math.ceil(m.total / m.pageSize)), from = (m.page - 1) * m.pageSize;
  state.page = m.page;
  box.innerHTML =
    (state.stage === "decide" ? `<div class="legend" style="margin-bottom:var(--s4)">${["fix", "archive", "keep", "replace"].map((k) => `<span><b>${DECISION[k]}:</b> ${esc(DECISION_TIP[k])}</span>`).join("")}</div>` : "") +
    `<ul class="queue">${list.data.map(rowHtml).join("")}</ul>` +
    (last > 1 ? pager(m.page, last, `Showing ${from + 1} to ${from + list.data.length} of ${m.total}`) : "");
  box.querySelectorAll("[data-go-page]").forEach((b) => b.addEventListener("click", () => { state.page = Number(b.dataset.goPage); loadQueue(); window.scrollTo({ top: 0 }); }));

  if (focusId) (box.querySelector(`[data-open="${focusId}"]`) || box.querySelector("[data-open]") || box).focus();
  if (d.waiting && state.view === "queue") queueTimer = setTimeout(() => loadQueue(), 4000);
}

function pager(page, last, count) {
  const set = new Set([1, last, page - 1, page, page + 1]);
  const nums = [...set].filter((n) => n >= 1 && n <= last).sort((a, b) => a - b);
  let html = "", prev = 0;
  for (const n of nums) {
    if (n - prev > 1) html += `<li class="gap" aria-hidden="true">...</li>`;
    html += `<li><button type="button" class="btn quiet small" data-go-page="${n}"${n === page ? ' aria-current="page"' : ""} aria-label="Page ${n}">${n}</button></li>`;
    prev = n;
  }
  return `<nav class="pager" aria-label="Pages"><span class="count">${esc(count)}</span><ul>
    <li><button type="button" class="btn quiet small" data-go-page="${page - 1}"${page <= 1 ? " disabled" : ""}>Previous</button></li>${html}
    <li><button type="button" class="btn quiet small" data-go-page="${page + 1}"${page >= last ? " disabled" : ""}>Next</button></li></ul></nav>`;
}

function reasonOf(d) {
  if (d.status === "fetched" || d.status === "analyzing") return "Waiting to be analyzed.";
  if (d.failure) return d.failure.message;
  return d.nextStep || HINT[d.hint] || "";
}

function rowHtml(d) {
  const stage = d.stage || "decide";
  const owner = d.assignee ? `<span class="badge plain"><i></i>With the ${esc(d.assignee)}</span>` : "";
  const inUse = d.use === "in-use" && stage === "decide" ? `<span class="badge use" title="${esc(d.useReason || "")}"><i></i>Likely still in use</span>` : "";
  const sug = d.suggestion && stage === "decide"
    ? `<div class="suggest"><p><b>The model suggests: ${esc(DECISION[d.suggestion.decision])}.</b> ${esc(d.suggestion.text)}<small>${d.suggestion.confidence === "high" ? "High" : "Low"} confidence. It is a suggestion until you approve it.</small></p>
        <button type="button" class="btn small" data-act="approve" data-id="${esc(d.id)}" data-v="${esc(d.suggestion.decision)}" data-text="${esc(d.suggestion.text)}">Approve ${esc(DECISION[d.suggestion.decision].toLowerCase())}</button></div>` : "";
  return `<li data-stage="${stage}">
    <div class="file"><button type="button" class="linkish name" data-open="${esc(d.id)}">${esc(fileName(d.url))}</button><span class="where">${esc(hostOf(d.url))}</span><p class="reason">${esc(reasonOf(d))}</p></div>
    <div class="status">${badge(stage)}${inUse}${owner}</div>
    <div class="acts">${actionsFor(d)}</div>${sug}</li>`;
}

/* The buttons that move a file along. Which ones show depends only on its stage. */
function actionsFor(d) {
  const id = esc(d.id), stage = d.stage || "decide", name = esc(fileName(d.url));
  const btn = (act, v, text, cls) => `<button type="button" class="btn ${cls || "quiet"} small" data-act="${act}" data-id="${id}"${v ? ` data-v="${v}"` : ""}>${text}</button>`;
  if (stage === "decide") {
    const ready = d.status === "analyzed" || d.status === "analysis_failed";
    return `<span class="label" id="dl-${id}">Decide:</span>` +
      ["fix", "archive", "keep", "replace"].map((k) => `<button type="button" class="btn quiet small" data-act="decide" data-id="${id}" data-v="${k}" title="${esc(DECISION_TIP[k])}" aria-describedby="dl-${id}">${DECISION[k]}</button>`).join("") +
      (ready && !d.suggestion ? btn("suggest", "", "Get a suggestion") : "");
  }
  if (stage === "fix") return `<span class="label">Give it to:</span>${btn("assign", "agency", "Agency")}${btn("assign", "vendor", "Vendor")}${btn("work", "fixed", "Already fixed")}`;
  if (stage === "progress") {
    const sel = `<select data-assign-select="${id}" aria-label="Owner of ${name}"><option value="agency"${d.assignee === "agency" ? " selected" : ""}>Agency</option><option value="vendor"${d.assignee === "vendor" ? " selected" : ""}>Vendor</option></select>`;
    return `<span class="label">Owner:</span>${sel}${btn("work", "fixed", "Mark as fixed", "")}`;
  }
  if (stage === "verify") return `${btn("rescan", "", "Re-scan the file", "")}${btn("work", "verified", "Confirm it is fixed")}${btn("work", "in_progress", "Not fixed yet")}`;
  const verified = d.work === "verified";
  return `<span class="label">${verified ? "Confirmed by a person." : "Closed without repair."}</span>${btn("reopen", verified ? "work" : "decision", verified ? "Reopen" : "Reconsider")}`;
}

/* ---------- Actions (rows and the drawer share them) ---------- */
document.addEventListener("click", async (e) => {
  const open = e.target.closest("[data-open]");
  if (open) { openDoc(open.dataset.open); return; }
  const el = e.target.closest("[data-act]");
  if (!el) return;
  const { act, id, v } = el.dataset;
  const inDrawer = !!el.closest("dialog");
  el.disabled = true; el.setAttribute("aria-busy", "true");
  const patch = (body) => api("/api/documents/" + id, body, "PATCH");
  let res, done;
  if (act === "decide" || act === "approve") {
    const note = act === "approve" ? el.dataset.text : inDrawer ? ($("decision-note") ? $("decision-note").value : undefined) : undefined;
    res = await patch({ decision: v, decisionNote: note });
    done = `Marked as ${DECISION[v].toLowerCase()}.`;
  } else if (act === "assign") {
    res = await patch({ assignee: v });
    done = `Given to the ${v}.`;
  } else if (act === "work") {
    res = await patch({ work: v });
    done = { fixed: "Marked as fixed. Re-scan it once the new file is live.", verified: "Confirmed. It moves to done.", in_progress: "Back in progress." }[v];
  } else if (act === "reopen") {
    res = v === "work" ? await patch({ work: "open" }) : await patch({ decision: "undecided" });
    done = v === "work" ? "Reopened. It is back with the files to fix." : "Back in the decision queue.";
  } else if (act === "suggest") {
    toast("Reading the file and drafting a suggestion.");
    res = await api("/api/documents/" + id + "/suggest", {});
    done = "Suggestion ready. It is not a decision until you approve it.";
  } else if (act === "rescan") {
    toast("Downloading the file again and checking it.");
    res = await api("/api/documents/" + id + "/rescan", {});
    if (res.ok) {
      const r = res.data;
      const last = r.document.history && r.document.history.length ? r.document.history[r.document.history.length - 1].text : "";
      done = r.outcome === "download_failed" ? last + " Try again later."
        : r.outcome === "unchanged" ? "The file on the website is the same as before. Replace it there first, then re-scan."
        : r.reopened ? "The new file still has the problem, so it is back in progress."
        : "Found a new version. Read the result in the history, then confirm it if it is right.";
      if (r.outcome === "download_failed") { toast(done, true); done = null; }
      res = { ok: true, data: r.document };
    }
  }
  if (!res || !res.ok) {
    el.disabled = false; el.removeAttribute("aria-busy");
    toast(res && res.error ? res.error.message : "That did not work.", true);
    return;
  }
  if (done) toast(done);
  if (inDrawer && res.data) renderDrawer(res.data);
  if (state.view === "queue") await loadQueue(inDrawer ? undefined : id);
  else await fetchDash();
});

document.addEventListener("change", async (e) => {
  const sel = e.target.closest("[data-assign-select]");
  if (!sel) return;
  const res = await api("/api/documents/" + sel.dataset.assignSelect, { assignee: sel.value }, "PATCH");
  if (!res.ok) { toast(res.error.message, true); return; }
  toast(`Given to the ${sel.value}.`);
  if (sel.closest("dialog")) renderDrawer(res.data);
  await loadQueue(sel.dataset.assignSelect);
});

$("suggest-all").addEventListener("click", async () => {
  const b = $("suggest-all");
  b.disabled = true;
  toast("Drafting suggestions for undecided files. Each waits for your approval.");
  const res = await api(withSite("/api/documents/suggest"), {});
  b.disabled = false;
  if (!res.ok) { toast(res.error.message, true); return; }
  const n = res.data.suggested, f = res.data.failed;
  toast(`${plural(n, "suggestion")} ready${f ? `, ${f} failed` : ""}. Nothing is decided until you approve.`);
  loadQueue();
});

/* ---------- File drawer ---------- */
async function openDoc(id) {
  const res = await api("/api/documents/" + id);
  if (!res.ok) { toast(res.error.message, true); return; }
  renderDrawer(res.data);
  if (!$("detail").open) $("detail").showModal();
}

function renderDrawer(d) {
  state.openDoc = d;
  const a = d.analysis, s = a && a.structure, stage = d.stage || "decide";
  const decision = d.decision || "undecided";
  const needsWork = decision === "fix" || decision === "replace";
  const order = STAGES.indexOf(stage);
  const steps = STAGES.map((st, i) => {
    const na = !needsWork && decision !== "undecided" && (st === "fix" || st === "progress" || st === "verify");
    const cls = (i < order ? "past " : "") + (na ? "na" : "");
    return `<li class="${cls.trim()}" data-stage="${st}"${i === order ? ' aria-current="step"' : ""}>${esc(STAGE[st].name)}${na ? '<span class="sr"> (not needed)</span>' : ""}</li>`;
  }).join("");
  const row = (k, v) => `<dt>${esc(k)}</dt><dd>${v}</dd>`;
  const history = (d.history || []).slice().reverse();

  $("detail-body").innerHTML =
    `<div class="drawer-head"><div><h2 id="detail-h">${esc(fileName(d.url))}</h2><p class="lede">${esc(hostOf(d.url))}</p></div>
       <button class="btn quiet small" type="button" id="close">Close</button></div>
     <ol class="steps" aria-label="Where this file is">${steps}</ol>
     ${d.suggestion && stage === "decide" ? `<div class="suggest"><p><b>The model suggests: ${esc(DECISION[d.suggestion.decision])}.</b> ${esc(d.suggestion.text)}<small>It is a suggestion until you approve it.</small></p><button type="button" class="btn small" data-act="approve" data-id="${esc(d.id)}" data-v="${esc(d.suggestion.decision)}" data-text="${esc(d.suggestion.text)}">Approve ${esc(DECISION[d.suggestion.decision].toLowerCase())}</button></div>` : ""}
     <section class="field" aria-label="Next step">
       <h3>What to do next</h3>
       <p>${esc(reasonOf(d) || "Waiting for analysis.")}</p>
       ${stage === "decide" ? `<div class="field"><label for="decision-note">Note, optional</label><input id="decision-note" type="text" maxlength="500" value="${esc(d.decisionNote || "")}"><span class="help">Saved with your decision, in the evidence trail.</span></div>` : d.decisionNote ? `<p class="help">Note: ${esc(d.decisionNote)}</p>` : ""}
       <div class="acts">${actionsFor(d)}</div>
     </section>
     <section><h3>What the scan found</h3><dl class="facts-list">
       ${d.useReason ? row("Still in use?", esc(d.useReason)) : ""}
       ${d.hint ? row("Structure", esc(HINT[d.hint])) : ""}
       ${d.pages != null ? row("Pages", d.pages) : ""}
       ${d.bytes != null ? row("Size", (d.bytes / 1024 / 1024).toFixed(2) + " MB") : ""}
       ${d.failure ? row("What went wrong", esc(d.failure.message)) : ""}
       ${a ? row("Title", esc(a.title || "None")) + row("Language", esc(a.lang || "None")) + row("Tagged", a.tagged ? "Yes" : "No") + row("Text", a.hasText ? "Has selectable text" : "No selectable text") +
         row("Headings", s.headings.length ? esc(s.headings.slice(0, 6).join(", ")) : "None") + row("Tables and figures", esc(plural(s.tables, "table") + ", " + plural(s.figures, "figure") + ", " + s.figuresWithAlt + " with alt text")) +
         row("Last changed", esc(a.modified ? dateShort(a.modified) : "Unknown")) : ""}
       ${d.foundOn.length ? row("Linked from", d.foundOn.map((u) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a>`).join("<br>")) : ""}
     </dl></section>
     ${a && a.textSample ? `<section class="field"><h3>Start of the text</h3><div class="sample">${esc(a.textSample)}</div></section>` : ""}
     <section><h3>History</h3>${history.length ? `<ol class="history">${history.map((h) => `<li><time datetime="${esc(h.at)}">${esc(dateTime(h.at))}, ${esc((WHO[h.by] || h.by).toLowerCase())}</time><p>${esc(h.text)}</p></li>`).join("")}</ol>` : `<p class="lede">Nothing recorded yet.</p>`}</section>
     ${d.fileUrl ? `<div class="row"><a class="btn quiet" href="${esc(d.fileUrl)}" target="_blank" rel="noopener">Open the saved file</a></div>` : ""}`;
  $("close").onclick = () => $("detail").close();
}
$("detail").addEventListener("click", (e) => { if (e.target === $("detail")) $("detail").close(); });
$("detail").addEventListener("close", () => { state.openDoc = null; });

/* ---------- Scan ---------- */
function setRunning(on) {
  $("go").hidden = on; $("stop").hidden = !on; $("stop").disabled = false; $("stop").textContent = "Stop and keep results";
  $("url").disabled = on;
  $("progress").hidden = !on;
  clearInterval(tick);
}

function showProgress(scan) {
  const limit = scan.timeLimitMinutes * 60000, started = Date.parse(scan.startedAt);
  const paint = () => {
    const used = Date.now() - started;
    $("progress-text").textContent = `Scanning ${scan.startUrl}. ${plural(scan.progress.pages, "page")} checked, ${plural(scan.progress.pdfsFound, "PDF")} found. ${clock(used)} of ${clock(limit)} used.`;
    $("progress-bar").value = Math.min(100, (used / limit) * 100);
  };
  paint(); clearInterval(tick); tick = setInterval(paint, 1000);
}

async function poll(id) {
  clearTimeout(crawlTimer);
  const res = await api("/api/scans/" + id);
  if (!res.ok) { message("msg-crawl", res.error.message, "bad"); setRunning(false); return; }
  const scan = res.data;
  if (scan.status === "running") {
    setRunning(true); $("stop").dataset.id = id; showProgress(scan);
    crawlTimer = setTimeout(() => poll(id), 2000); return;
  }
  setRunning(false);
  if (scan.status === "failed") { message("msg-crawl", "The scan failed: " + scan.error, "bad"); return; }
  message("msg-crawl", "");
  state.hasSite = true;
  if ($("url").value === "") $("url").value = scan.startUrl;
  renderCrawl(scan.result, scan.shareToken);
  fetchDash();
}

/* Every PDF the crawl found. Only the ones it read know which pages linked to them. */
function crawlPdfsOf(r) {
  const linked = new Map(r.pdfs.map((p) => [p.url, p.linkedFrom || []]));
  return (r.pdfUrls || r.pdfs.map((p) => p.url)).map((url) => ({ url, linkedFrom: linked.get(url) || [] }));
}

function renderCrawl(r, shareToken) {
  const imp = r.findingsByImpact;
  state.crawlPdfs = crawlPdfsOf(r);
  const found = state.crawlPdfs.length;
  const notices = [];
  if (r.stoppedBy === "time") notices.push("The time limit ran out before the scan finished. " + (r.unscanned ? plural(r.unscanned, "page") + " found but not checked. " : "") + "Scan again with a longer limit to cover the rest.");
  if (r.stoppedBy === "user") notices.push("You stopped the scan early. " + (r.unscanned ? plural(r.unscanned, "page") + " found but not checked." : ""));
  if (!r.stoppedBy && r.unscanned) notices.push(plural(r.unscanned, "page") + " found but not checked because of the page limit.");
  if (r.pdfsNotInspected) notices.push(plural(r.pdfsNotInspected, "PDF") + " found but not read. You can still save all " + r.pdfsFound + ".");
  const a = r.pdfActions || { fix: 0, "archive-review": 0, human: 0 };

  $("out").innerHTML =
    `<section class="section" aria-labelledby="res-h"><h3 id="res-h">Results for ${esc(hostOf(r.startUrl) || r.startUrl)}</h3>
      ${notices.map((n) => `<p class="note warn">${esc(n)}</p>`).join("")}
      <div class="facts">
        <div class="fact"><b>${r.pagesScanned}</b><span>pages checked${r.pagesSkipped.length ? ", " + r.pagesSkipped.length + " skipped" : ""}</span></div>
        <div class="fact"><b>${r.findings}</b><span>page problems: ${imp.critical} critical, ${imp.serious} serious, ${imp.moderate} moderate, ${imp.minor} minor</span></div>
        <div class="fact"><b>${r.pdfsFound}</b><span>PDFs found, ${r.pdfsAnalyzed} read</span></div>
        <div class="fact"><b>${esc(r.platform || "Unknown")}</b><span>website platform</span></div>
      </div>
      ${r.pdfsAnalyzed ? `<p>Of the PDFs read, ${a.fix} look like they need repair, ${a["archive-review"]} may be old enough to archive, and ${a.human} need a person to look.</p>` : ""}
      <div class="row"><button class="btn" type="button" data-go="report">Open the accessibility report</button></div>
      ${shareToken ? `<p class="lede">A dated copy of this scan is saved. <a href="/r/${esc(shareToken)}">Open the shareable report</a>.</p>` : `<p class="note warn">This scan is only kept until the server restarts.</p>`}
    </section>
    ${found
      ? `<div class="next"><h3>Save the ${plural(found, "PDF")} and start reviewing</h3>
          <p>A permanent copy of each file is saved in your storage, so the review keeps working if a file changes or goes offline. Saving the same file twice does nothing.</p>
          <button class="btn" type="button" id="save-crawl">Save ${plural(found, "PDF")} and review</button><div id="save-note" aria-live="polite"></div></div>`
      : `<div class="next"><h3>No PDFs were found</h3><p>The scan did not find any PDF links. You can add addresses by hand below.</p></div>`}
    <details class="more"><summary>Details from the scan</summary>
      <div id="t-pdfs"></div><div id="t-fail" style="margin-top:var(--s5)"></div><div id="t-skip" style="margin-top:var(--s5)"></div></details>`;

  pagedTable($("t-pdfs"), "PDFs read during the scan", ["File", "What to do", "Why"], r.pdfs.map((p) => [
    `<b>${esc(fileName(p.url))}</b><span class="sub">${esc(p.url)}</span>`,
    esc({ fix: "Likely fix", "archive-review": "Review for archive", human: "Needs a person" }[p.action] || ""),
    esc(p.nextStep || p.failure || HINT[p.hint] || ""),
  ]));
  pagedTable($("t-fail"), "Files that could not be downloaded or read", ["Reason", "Files", "Examples"], r.failures.map((f) => [esc(f.code), f.count, esc(f.examples.map((x) => x.url).join(", "))]), [1]);
  pagedTable($("t-skip"), "Pages skipped", ["Page", "Why"], r.pagesSkipped.map((x) => [esc(x.url), esc(x.reason)]));
  $("save-crawl")?.addEventListener("click", () => savePdfs(state.crawlPdfs.map((p) => p.url), $("save-crawl"), "save-note", true));
}

function pagedTable(el, title, head, rows, numCols) {
  if (!rows.length) { el.innerHTML = ""; return; }
  numCols = numCols || [];
  let page = 1;
  const last = Math.ceil(rows.length / PER_PAGE);
  const draw = () => {
    const from = (page - 1) * PER_PAGE;
    el.innerHTML = `<h4 style="margin-bottom:var(--s3)">${esc(title)}</h4><div class="scroll"><table><thead><tr>${head.map((h, i) => `<th scope="col"${numCols.includes(i) ? ' class="num"' : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>` +
      rows.slice(from, from + PER_PAGE).map((r) => `<tr>${r.map((c, i) => `<td${numCols.includes(i) ? ' class="num"' : ""}>${c}</td>`).join("")}</tr>`).join("") + `</tbody></table></div>` +
      (last > 1 ? `<div style="margin-top:var(--s3)">${pager(page, last, `Showing ${from + 1} to ${Math.min(from + PER_PAGE, rows.length)} of ${rows.length}`)}</div>` : "");
    el.querySelectorAll("[data-go-page]").forEach((b) => b.addEventListener("click", () => { page = Number(b.dataset.goPage); draw(); el.querySelector("[aria-current]")?.focus(); }));
  };
  draw();
}

$("pages-all").addEventListener("change", () => { $("pages").disabled = $("pages-all").checked; });
$("pdfs-all").addEventListener("change", () => { $("pdfs").disabled = $("pdfs-all").checked; });

$("start").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("out").innerHTML = ""; message("msg-crawl", ""); $("go").disabled = true;
  const body = {
    url: $("url").value,
    maxPages: $("pages-all").checked ? null : Number($("pages").value),
    maxPdfs: $("pdfs-all").checked ? null : Number($("pdfs").value),
    timeLimitMinutes: Number($("minutes").value),
  };
  if ($("population").value.trim()) body.population = Number($("population").value);
  const res = await api("/api/scans", body);
  $("go").disabled = false;
  if (!res.ok) { message("msg-crawl", res.error.message, "bad"); return; }
  poll(res.data.id);
});

$("stop").addEventListener("click", async () => {
  $("stop").disabled = true; $("stop").textContent = "Stopping...";
  const res = await api("/api/scans/" + $("stop").dataset.id + "/stop", {});
  if (!res.ok) message("msg-crawl", res.error.message, "bad");
});

/* Save PDFs to storage, then take the person to the queue. Batches of 200, the server's limit. */
async function savePdfs(urls, button, noteId, thenReview) {
  const foundOn = {};
  for (const p of state.crawlPdfs) if (urls.includes(p.url) && p.linkedFrom.length) foundOn[p.url] = p.linkedFrom;
  const original = button.textContent;
  button.disabled = true; button.setAttribute("aria-busy", "true"); button.textContent = `Saving ${plural(urls.length, "PDF")}...`;
  let queued = 0, unchanged = 0, failed = 0;
  for (let i = 0; i < urls.length; i += 200) {
    const res = await api("/api/documents/batch", { urls: urls.slice(i, i + 200), foundOn });
    if (!res.ok) {
      button.disabled = false; button.removeAttribute("aria-busy"); button.textContent = original;
      const first = res.error.details && res.error.details.invalid ? " For example: " + res.error.details.invalid[0] : "";
      message(noteId, res.error.message + first, "bad");
      return;
    }
    queued += res.data.queued; unchanged += res.data.unchanged; failed += res.data.failed;
  }
  button.disabled = false; button.removeAttribute("aria-busy"); button.textContent = original;
  const text = `${plural(queued, "PDF")} saved for analysis, ${unchanged} already saved, ${failed} could not be downloaded.`;
  if (thenReview) { toast(text, failed > 0 && queued === 0); go("queue", { stage: "decide", focus: true }); }
  else message(noteId, text, failed > 0 && queued === 0 ? "bad" : "");
  fetchDash();
}

$("batch").addEventListener("submit", (e) => {
  e.preventDefault();
  const urls = $("urls").value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!urls.length) { message("msg-store", "Add at least one PDF address.", "bad"); return; }
  message("msg-store", "");
  savePdfs(urls, $("send"), "msg-store", false);
});

/* ---------- Sign in and start up ---------- */
function showGate() { $("gate").hidden = false; $("app").hidden = true; $("code").focus(); }

$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await api("/api/auth", { code: $("code").value });
  if (!res.ok) { message("msg-login", res.error.message, "bad"); return; }
  $("code").value = ""; message("msg-login", "");
  start();
});

async function start() {
  $("gate").hidden = true; $("app").hidden = false;
  // Pick up a scan that is running or finished, so a reload does not lose it.
  const latest = await api("/api/scans/latest");
  if (latest.ok && latest.data) {
    if (latest.data.status === "done") {
      state.hasSite = true;
      state.crawlPdfs = crawlPdfsOf(latest.data.result);
      $("url").value = latest.data.startUrl;
    } else if (latest.data.status === "running") {
      $("url").value = latest.data.startUrl;
    }
  }
  const fromHash = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : null;
  await fetchDash();
  go(fromHash || "scan");
  if (latest.ok && latest.data && latest.data.status !== "failed") poll(latest.data.id);
}

api("/api/session").then((res) => { if (res.ok) start(); else showGate(); });
