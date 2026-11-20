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
  decide: { name: "To decide", hint: "Choose fix, archive, keep or replace." },
  fix: { name: "To fix", hint: "Give each file an owner." },
  progress: { name: "In progress", hint: "Someone is working on it." },
  verify: { name: "To verify", hint: "Re-scan it, then confirm." },
  done: { name: "Done", hint: "Verified, archived or kept." },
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
  view: "dashboard",
  hasSite: false,
  dash: null,
  stage: "decide",
  status: "",
  q: "",
  page: 1,
  share: null,
  crawlPdfs: [],
  todo: [],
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
const VIEWS = ["dashboard", "queue", "scan"];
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
  if (location.hash !== "#" + view) history.replaceState(null, "", "#" + view);
  clearTimeout(queueTimer);
  if (view === "dashboard") loadDashboard();
  if (view === "queue") loadQueue();
  if (opts.focus) $("main").focus();
}

VIEWS.forEach((v, i) => {
  $("tab-" + v).addEventListener("click", () => go(v));
  $("tab-" + v).addEventListener("keydown", (e) => {
    const to = { ArrowRight: (i + 1) % 3, ArrowLeft: (i + 2) % 3, Home: 0, End: 2 }[e.key];
    if (to !== undefined) { e.preventDefault(); go(VIEWS[to]); $("tab-" + VIEWS[to]).focus(); }
  });
});

/* One request feeds the dashboard, the tab count and the queue's stage chips. */
async function fetchDash() {
  const res = await api(withSite("/api/documents/dashboard"));
  if (res.ok) { state.dash = res.data; paintChrome(res.data); }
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
    scope.innerHTML = `Reviewing PDFs from <b>${esc(hostOf(d.site.startUrl))}</b>.`;
  } else {
    scope.hidden = true;
  }
}

/* ---------- Dashboard ---------- */
async function loadDashboard() {
  const box = $("dash");
  const res = await fetchDash();
  if (!res.ok) { box.innerHTML = errorBlock(res.error, "retry-dash"); $("retry-dash")?.addEventListener("click", loadDashboard); return; }
  const d = res.data;

  if (d.total === 0) {
    const found = state.crawlPdfs.length;
    box.innerHTML = d.site
      ? `<div class="hero"><h2>The site is scanned. No PDFs are saved yet.</h2>
          <p>${found ? `The scan found ${plural(found, "PDF")}. Save them to start reviewing.` : "Save the PDFs a scan finds, and each one becomes a file to review."}</p></div>
         <div class="row"><button class="btn" type="button" data-go="scan">${found ? "Save PDFs from the scan" : "Open the scan"}</button></div>`
      : `<div class="hero"><h2>Start by scanning your website.</h2>
          <p>The scan checks your pages, finds the PDFs they link to, and sets up a review queue. Each PDF moves from decision to fix to verified, and every step is dated.</p></div>
         <div class="row"><button class="btn" type="button" data-go="scan">Scan a website</button></div>`;
    return;
  }

  const s = d.byStage;
  const open = d.total - s.done;
  const site = d.site;
  const when = site ? dateLong(site.complianceDate) : "";
  let headline;
  if (open === 0) headline = `All ${plural(d.total, "file")} ${d.total === 1 ? "is" : "are"} done.`;
  else if (site && site.daysLeft < 0) headline = `${plural(open, "file")} still ${open === 1 ? "needs" : "need"} work. The date was ${when}.`;
  else if (site) headline = `${plural(open, "file")} to finish before ${when}.`;
  else headline = `${plural(open, "file")} still ${open === 1 ? "needs" : "need"} work.`;

  const days = site && site.daysLeft >= 0 && open > 0 ? ` ${plural(site.daysLeft, "day")} remain.` : "";
  const sub = `${s.done} of ${d.total} are done.${days} The date comes from the population entered when you scanned. This tool does not decide which exceptions apply to you, so ask counsel.`;

  const thread = STAGES.map((st) =>
    `<li><button type="button" class="station" data-stage="${st}" data-empty="${s[st] === 0}" data-open-stage="${st}">
      <span class="station-count">${s[st]}</span><span class="station-name">${esc(STAGE[st].name)}</span><span class="station-hint">${esc(STAGE[st].hint)}</span>
    </button></li>`).join("");

  box.innerHTML =
    `<div class="hero"><h2>${esc(headline)}</h2><p>${esc(sub)}</p>${site ? `<p class="meta">Scanned ${esc(hostOf(site.startUrl))} on ${esc(dateShort(site.scannedAt))}. ${plural(site.pagesScanned, "page")} checked, ${plural(site.findings, "page problem")} found.</p>` : ""}</div>
     <ol class="thread" aria-label="Where the files are">${thread}</ol>
     <div class="split">
       <section class="section" aria-labelledby="attn-h"><h3 id="attn-h">What needs you next</h3>${attention(d)}</section>
       <div class="section">
         <section class="section" aria-labelledby="act-h"><div class="section-head"><h3 id="act-h">Recent activity</h3></div>${activity(d)}</section>
         <section class="section" aria-labelledby="evi-h"><h3 id="evi-h">Evidence trail</h3>
           <p>Every decision, assignment and re-scan is saved with its date. Download it for a regulator or a lawyer.</p>
           <div class="row"><a class="btn quiet" href="${withSite("/api/documents/evidence.csv")}">Download the trail (CSV)</a>${state.share ? `<a class="btn quiet" href="/r/${esc(state.share)}">Open the shareable report</a>` : ""}</div>
         </section>
       </div>
     </div>`;
}

function attention(d) {
  const s = d.byStage;
  const items = [];
  const add = (text, why, label, view, opts) => items.push({ text, why, label, view, opts });
  if (d.inUseUndecided > 0) add(`${plural(d.inUseUndecided, "undecided file")} look${d.inUseUndecided === 1 ? "s" : ""} still in use.`, "People may need these to reach a service, so decide on them first.", "Decide now", "queue", { stage: "decide" });
  else if (s.decide > 0) add(`${plural(s.decide, "file")} ${s.decide === 1 ? "needs" : "need"} a decision.`, d.suggestions > 0 ? `${plural(d.suggestions, "file")} already ${d.suggestions === 1 ? "has" : "have"} a model suggestion for you to approve or change.` : "", "Start deciding", "queue", { stage: "decide" });
  if (d.inUseUndecided > 0 && s.decide > d.inUseUndecided) add(`${plural(s.decide - d.inUseUndecided, "other file")} still ${s.decide - d.inUseUndecided === 1 ? "needs" : "need"} a decision.`, "", "Review them", "queue", { stage: "decide" });
  if (s.verify > 0) add(`${plural(s.verify, "fixed file")} ${s.verify === 1 ? "is" : "are"} ready to check.`, "Re-scan each one, check it by hand, then confirm it.", "Verify", "queue", { stage: "verify" });
  if (s.fix > 0) add(`${plural(s.fix, "file")} marked fix ${s.fix === 1 ? "has" : "have"} no owner.`, "Assign each to the vendor or the agency so someone is responsible.", "Assign owners", "queue", { stage: "fix" });
  if (s.progress > 0) add(`${plural(s.progress, "file")} ${s.progress === 1 ? "is" : "are"} being worked on.`, `With the vendor: ${d.byAssignee.vendor}. With the agency: ${d.byAssignee.agency}.`, "See progress", "queue", { stage: "progress" });
  if (d.waiting > 0) add(`${plural(d.waiting, "file")} ${d.waiting === 1 ? "is" : "are"} waiting to be analyzed.`, "If this number does not go down, the worker is not running. Start it in a terminal with npm run worker.", "Open the queue", "queue", { stage: "all" });
  if (d.failed > 0) add(`${plural(d.failed, "file")} could not be read.`, "Open each one to see why. Some need to be checked by hand.", "See which", "queue", { stage: "all", status: "failed" });
  if (!items.length) return `<div class="calm"><p>Nothing needs you right now. Download the evidence trail if you need a record.</p></div>`;
  state.todo = items;
  return `<ul class="todo">${items.map((i, n) => `<li><p>${esc(i.text)}${i.why ? `<span class="why">${esc(i.why)}</span>` : ""}</p>
    <button class="btn ${n === 0 ? "" : "quiet"} small" type="button" data-todo="${n}">${esc(i.label)}</button></li>`).join("")}</ul>`;
}

function activity(d) {
  if (!d.activity.length) return `<p class="lede">Nothing yet. Each decision and re-scan will appear here with its date.</p>`;
  return `<ul class="trail">${d.activity.map((a) =>
    `<li><time datetime="${esc(a.at)}">${esc(dateTime(a.at))}</time><p class="what"><span class="who">${esc(WHO[a.by] || a.by)}:</span> ${esc(a.text)}</p>
      <button type="button" class="linkish" data-open="${esc(a.id)}">${esc(fileName(a.url))}</button></li>`).join("")}</ul>`;
}

document.addEventListener("click", (e) => {
  const todo = e.target.closest("[data-todo]");
  if (todo) {
    const item = state.todo[Number(todo.dataset.todo)];
    go(item.view, Object.assign({ focus: true }, item.opts));
    return;
  }
  const st = e.target.closest("[data-open-stage]");
  if (st) { go("queue", { stage: st.dataset.openStage, focus: true }); return; }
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
    else if (state.stage === "decide" && !state.q && !state.status) empty = `<div class="empty"><h3>Nothing is waiting for a decision</h3><p>Every file has a decision. See what is next on the dashboard.</p><button class="btn" type="button" data-go="dashboard">Open the dashboard</button></div>`;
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
  else if (state.view === "dashboard") await loadDashboard();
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
  state.share = scan.shareToken || null;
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
      ${shareToken ? `<p class="lede">A dated copy of this scan is saved. <a href="/r/${esc(shareToken)}">Open the shareable report</a>.</p>` : `<p class="note warn">This scan is only kept until the server restarts.</p>`}
    </section>
    ${found
      ? `<div class="next"><h3>Save the ${plural(found, "PDF")} and start reviewing</h3>
          <p>A permanent copy of each file is saved in your storage, so the review keeps working if a file changes or goes offline. Saving the same file twice does nothing.</p>
          <button class="btn" type="button" id="save-crawl">Save ${plural(found, "PDF")} and review</button><div id="save-note" aria-live="polite"></div></div>`
      : `<div class="next"><h3>No PDFs were found</h3><p>The scan did not find any PDF links. You can add addresses by hand below, or see the dashboard.</p><button class="btn quiet" type="button" data-go="dashboard">Open the dashboard</button></div>`}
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
      state.hasSite = true; state.share = latest.data.shareToken || null;
      state.crawlPdfs = crawlPdfsOf(latest.data.result);
      $("url").value = latest.data.startUrl;
    } else if (latest.data.status === "running") {
      $("url").value = latest.data.startUrl;
    }
  }
  const fromHash = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : null;
  const dash = await fetchDash();
  const empty = dash.ok && dash.data.total === 0 && !state.hasSite;
  go(fromHash || (empty ? "scan" : "dashboard"));
  if (latest.ok && latest.data && latest.data.status !== "failed") poll(latest.data.id);
}

api("/api/session").then((res) => { if (res.ok) start(); else showGate(); });
