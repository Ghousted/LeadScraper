// ============================================================================
// Apex Sales — Find Groups view
// Discovery tool: describe a target audience → find Facebook GROUPS to post in.
// No CRM, no lead capture. It runs Facebook's group-search surface in a background
// tab, reads the result cards, and lists them (name, size, public/private) with an
// Open button so the user can go join and post in them manually.
//
// Flow: describe → AI expands to group-search phrases (editable) → run searches in a
// background tab → results list (sort by size, filter by name).
//
// Conforms to the view contract: export mount(rootEl) + onShow().
// ============================================================================

import { toast, showView, confirmAction } from "../panel.js";
import { buildGroupSearchUrls } from "../lib/targets.js";
import { generateGroupQueries, scoreGroups, AIError } from "../lib/ai.js";
import { applyGroupFilters, fitRank } from "../lib/group-extract.js";
import { runGroupSearch, CONTACT_LIMIT } from "../lib/group-run.js";
import { toCsv } from "../lib/csv.js";
import { STORAGE } from "../lib/config.js";

// ---------------------------------------------------------------------------
// Module-level state
// ---------------------------------------------------------------------------

let els = null;
let restored = false;
let runActive = false;
let runCancel = false;

let plannedQueries = [];
/** Discovered groups: [{ id, name, url, members, membersLabel, privacy, activityLabel,
 *  snippet, fit?: "good"|"maybe"|"off", why?: string }]. */
let results = [];
let filterText = "";
let sortDesc = true;   // member count within a fit bucket, biggest first
let minMembers = 0;    // 0 = no threshold
let fitOnly = true;    // hide the groups the relevance pass called off-target

// ---------------------------------------------------------------------------
// mount()
// ---------------------------------------------------------------------------

export function mount(rootEl) {
  injectStyles();

  rootEl.innerHTML = `
    <div class="gv">
      <div class="gv-body apx-texture">

        <div class="gv-intro">
          <h2 class="gv-title">Find Facebook groups</h2>
          <p class="gv-sub">Describe the kind of groups you want to post in. Apex finds matching Facebook groups you can join and post in yourself — no scraping, nothing sent to your CRM.</p>
        </div>

        <!-- Composer -->
        <div class="gv-form" id="gvForm">
          <div class="gv-field">
            <label class="gv-label" for="gvGoal">What kind of groups?</label>
            <textarea id="gvGoal" class="input gv-goal" rows="2" placeholder="e.g. Facebook groups with student organizations"></textarea>
          </div>
          <div class="gv-field">
            <label class="gv-label" for="gvKeywords">Keywords <span class="gv-hint-inline">(optional, comma-separated)</span></label>
            <input id="gvKeywords" class="input" type="text" placeholder="college, university, campus club" />
          </div>
          <div class="gv-field">
            <label class="gv-label" for="gvMinMembers">Minimum members <span class="gv-hint-inline">(optional)</span></label>
            <input id="gvMinMembers" class="input gv-min" type="number" min="0" step="100" placeholder="e.g. 500" />
          </div>
          <button id="gvFind" class="btn btn-accent gv-find" type="button">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.5" y2="16.5"/></svg>
            Find groups
          </button>
        </div>

        <!-- Editable search plan -->
        <div class="gv-plan" id="gvPlan" style="display:none">
          <p class="gv-plan-intro">Here's what I'll search on Facebook — edit, remove, or add any:</p>
          <div class="gv-plan-list" id="gvPlanList"></div>
          <div class="gv-plan-actions">
            <button id="gvBack" class="btn" type="button">Back</button>
            <button id="gvSearch" class="btn btn-accent" type="button">Search groups</button>
          </div>
        </div>

        <!-- Status / errors -->
        <div id="gvStatus" class="gv-status" role="status" aria-live="polite" style="display:none"></div>

        <!-- Results -->
        <section class="gv-results-section" id="gvResultsSection" style="display:none">
          <div class="gv-results-toolbar">
            <div class="gv-results-topline">
              <div class="gv-results-count" id="gvResultsCount"></div>
              <div class="gv-results-actions">
                <button id="gvExport" class="btn gv-export" type="button" title="Download as a CSV (opens in Excel)">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  Export CSV
                </button>
                <button id="gvClear" class="btn gv-clear-btn" type="button" title="Clear these results">Clear</button>
              </div>
            </div>
            <div class="gv-results-controls">
              <input id="gvFilter" class="input gv-filter" type="text" placeholder="Filter by name…" />
              <button id="gvSort" class="btn gv-sort" type="button" title="Sort by members within a fit bucket">Size ↓</button>
            </div>
            <div class="gv-fit-row" id="gvFitRow" style="display:none">
              <button id="gvFitBest" class="gv-seg gv-seg-on" type="button" title="Hide the groups judged off-target">Best fit</button>
              <button id="gvFitAll" class="gv-seg" type="button" title="Show every group found">All</button>
            </div>
          </div>
          <div class="gv-hidden-note" id="gvHiddenNote" style="display:none"></div>
          <div class="gv-results" id="gvResults"></div>
        </section>

      </div><!-- /.gv-body -->

      <!-- Progress strip (pinned bottom, only while running) -->
      <div class="gv-progress-shell" id="gvProgressShell" style="display:none">
        <div class="gv-run-row" role="status" aria-live="polite">
          <span class="gv-run-dot" id="gvRunDot"></span>
          <span class="gv-run-text" id="gvRunText"></span>
          <span class="gv-run-count" id="gvRunCount"></span>
          <button id="gvStop" class="btn gv-stop" type="button">Stop</button>
        </div>
      </div>
    </div>
  `;

  els = {
    body: rootEl.querySelector(".gv-body"),
    form: rootEl.querySelector("#gvForm"),
    goal: rootEl.querySelector("#gvGoal"),
    keywords: rootEl.querySelector("#gvKeywords"),
    minMembers: rootEl.querySelector("#gvMinMembers"),
    find: rootEl.querySelector("#gvFind"),
    plan: rootEl.querySelector("#gvPlan"),
    planList: rootEl.querySelector("#gvPlanList"),
    back: rootEl.querySelector("#gvBack"),
    search: rootEl.querySelector("#gvSearch"),
    statusEl: rootEl.querySelector("#gvStatus"),
    resultsSection: rootEl.querySelector("#gvResultsSection"),
    resultsCount: rootEl.querySelector("#gvResultsCount"),
    export: rootEl.querySelector("#gvExport"),
    clear: rootEl.querySelector("#gvClear"),
    filter: rootEl.querySelector("#gvFilter"),
    sort: rootEl.querySelector("#gvSort"),
    fitRow: rootEl.querySelector("#gvFitRow"),
    fitBest: rootEl.querySelector("#gvFitBest"),
    fitAll: rootEl.querySelector("#gvFitAll"),
    hiddenNote: rootEl.querySelector("#gvHiddenNote"),
    results: rootEl.querySelector("#gvResults"),
    progressShell: rootEl.querySelector("#gvProgressShell"),
    runDot: rootEl.querySelector("#gvRunDot"),
    runText: rootEl.querySelector("#gvRunText"),
    runCount: rootEl.querySelector("#gvRunCount"),
    stop: rootEl.querySelector("#gvStop"),
  };

  els.form.addEventListener("input", saveDraft);
  els.find.addEventListener("click", onFind);
  els.back.addEventListener("click", () => setStep("form"));
  els.search.addEventListener("click", onSearch);
  els.stop.addEventListener("click", onStop);
  els.filter.addEventListener("input", () => { filterText = els.filter.value.trim(); renderResults(); });
  els.sort.addEventListener("click", () => { sortDesc = !sortDesc; updateSortLabel(); renderResults(); });
  // The threshold re-filters the list you already have — it never costs another run.
  els.minMembers.addEventListener("input", () => {
    minMembers = Math.max(0, parseInt(els.minMembers.value, 10) || 0);
    renderResults();
  });
  els.fitBest.addEventListener("click", () => setFitOnly(true));
  els.fitAll.addEventListener("click", () => setFitOnly(false));
  els.export.addEventListener("click", exportCsv);
  els.clear.addEventListener("click", clearResults);

  els.keywords.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); els.find.click(); }
  });
}

// ---------------------------------------------------------------------------
// onShow()
// ---------------------------------------------------------------------------

export async function onShow() {
  if (!restored) {
    restored = true;
    await restoreDraft();
    await restoreResults();
    renderResults();
  }
}

// ---------------------------------------------------------------------------
// Step toggle (composer ↔ plan)
// ---------------------------------------------------------------------------

function setStep(step) {
  if (!els) return;
  const onPlan = step === "plan";
  els.form.style.display = onPlan ? "none" : "";
  els.plan.style.display = onPlan ? "" : "none";
  showStatus("");
}

// ---------------------------------------------------------------------------
// Step 1 — describe → AI expands to group-search phrases (editable)
// ---------------------------------------------------------------------------

function splitComma(s) {
  return String(s || "").split(",").map((x) => x.trim()).filter(Boolean);
}

async function onFind() {
  if (runActive) return;
  showStatus("");
  const goal = (els.goal?.value || "").trim();
  const keywords = splitComma(els.keywords?.value || "");

  if (!goal && !keywords.length) {
    showStatus("Describe the kind of groups you're after, or add a few keywords.");
    shake(els.goal);
    return;
  }

  let queries = [];
  let genErr = null;
  setBusy(els.find, "Thinking…");
  try {
    queries = await generateGroupQueries({ goal, keywords });
  } catch (e) {
    genErr = e;
  } finally {
    clearBusy(els.find);
  }

  // Generation failed. Surface WHY instead of silently searching the raw keyword —
  // that silent fallback is what made a rejected AI key look like "it just searches
  // the keyword itself".
  if (genErr) {
    console.warn("[groups] generateGroupQueries failed:", genErr?.kind || "", genErr?.detail || genErr?.message || genErr);
    if (genErr instanceof AIError && genErr.kind === "missing_key") {
      showStatus("Add an AI provider key in Settings to turn your description into group searches.");
    } else {
      const reason = genErr instanceof AIError ? (genErr.detail || "the AI request failed.") : (genErr?.message || "unexpected error.");
      showStatus(`Couldn't generate searches — ${reason} Check your AI key in Settings, then try again.`);
    }
    return;
  }

  // Generation succeeded but produced nothing usable.
  if (!queries.length) {
    showStatus("The AI didn't return any searches — try rephrasing your description, or add a keyword.");
    return;
  }

  plannedQueries = queries;
  renderPlan();
  setStep("plan");
}

function renderPlan() {
  if (!els?.planList) return;
  els.planList.innerHTML = "";

  plannedQueries.forEach((q, i) => {
    const row = document.createElement("div");
    row.className = "gv-plan-row";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "input gv-plan-input";
    input.value = q;
    input.placeholder = "group search phrase";
    input.addEventListener("input", () => { plannedQueries[i] = input.value; syncSearch(); });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addPlanRow(); } });
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "gv-plan-rm";
    rm.setAttribute("aria-label", "Remove search phrase");
    rm.textContent = "×";
    rm.addEventListener("click", () => { plannedQueries.splice(i, 1); renderPlan(); });
    row.append(input, rm);
    els.planList.appendChild(row);
  });

  const add = document.createElement("button");
  add.type = "button";
  add.className = "gv-plan-add";
  add.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> Add search phrase';
  add.addEventListener("click", addPlanRow);
  els.planList.appendChild(add);

  syncSearch();
}

function addPlanRow() {
  plannedQueries.push("");
  renderPlan();
  const inputs = els.planList.querySelectorAll(".gv-plan-input");
  inputs[inputs.length - 1]?.focus();
}

function syncSearch() {
  if (!els?.search) return;
  els.search.disabled = !plannedQueries.some((q) => q.trim());
}

// ---------------------------------------------------------------------------
// Step 2 — run the searches in a background tab
// ---------------------------------------------------------------------------

async function onSearch() {
  if (runActive) return;
  const queries = plannedQueries.map((q) => q.trim()).filter(Boolean);
  const urls = buildGroupSearchUrls({ queries });
  if (!urls.length) {
    showStatus("Keep at least one search phrase to run.");
    return;
  }
  setStep("form"); // hide the plan; the progress strip takes over
  await runSearches(urls);
}

async function runSearches(urls) {
  runCancel = false;
  setRunActive(true);
  setRunText(`Searching ${urls.length} phrase${urls.length === 1 ? "" : "s"}…`);

  // A fresh run replaces the list (predictable "here are the results for this search").
  // Persistence still restores the last run when the panel reopens.
  try {
    const out = await runGroupSearch({
      urls,
      // The view applies its threshold to the rendered list rather than the run, so
      // the number stays adjustable after the fact. The /groups chat flow, which asks
      // up front, passes it here and filters during collection instead.
      minMembers: 0,
      onProgress: ({ phase, text, found }) => {
        setRunText(text);
        if (phase === "search") setRunCount(found);
      },
      shouldCancel: () => runCancel,
      afterCollect: async (groups) => {
        results = groups;
        saveResults();
        renderResults();
        setRunText(`Ranking ${groups.length} group${groups.length === 1 ? "" : "s"}…`);
        await scoreResults();
        renderResults();
      },
      contactOrder: (a, b) => (fitRank(a.fit) - fitRank(b.fit)) || ((b.members || 0) - (a.members || 0)),
    });

    results = out.groups;
    saveResults();
    renderResults();

    const n = results.length;
    const capped = n > CONTACT_LIMIT ? ` (contacts checked for the best-fit ${CONTACT_LIMIT})` : "";
    setRunText(
      out.cancelled ? `Stopped — ${n} group${n === 1 ? "" : "s"} found.`
        : `Done — ${n} group${n === 1 ? "" : "s"} found${capped}.`,
      out.cancelled ? "err" : "done",
    );
    if (!out.cancelled && n > 0) toast(`${n} group${n === 1 ? "" : "s"} found`, "ok");
    if (n === 0) showStatus("No groups found. Try broader phrases, or check that you're logged into Facebook.");
  } catch (err) {
    setRunText(`Search failed — ${err?.message || "unexpected error"}.`, "err");
  } finally {
    setRunActive(false);
  }
}

function onStop() {
  runCancel = true;
  if (els?.stop) els.stop.disabled = true;
  setRunText("Stopping after this search…");
}

// ---------------------------------------------------------------------------
// Relevance ranking
// ---------------------------------------------------------------------------

// Rank the collected groups against the description the user typed. Failure here is
// non-fatal by design: unscored groups stay in the list and the Best-fit toggle never
// hides them, so a missing or broken AI key degrades to "you get everything", not
// "you get nothing".
async function scoreResults() {
  const goal = (els?.goal?.value || "").trim();
  const keywords = splitComma(els?.keywords?.value || "");
  try {
    const verdicts = await scoreGroups({ goal, keywords, groups: results });
    verdicts.forEach((v, i) => {
      if (!v || !results[i]) return;
      results[i].fit = v.fit;
      results[i].why = v.why;
    });
    saveResults();
  } catch (e) {
    console.warn("[groups] scoreGroups failed:", e?.kind || "", e?.detail || e?.message || e);
    showStatus(e instanceof AIError && e.kind === "missing_key"
      ? "Showing every group found — add an AI provider key in Settings to rank them by fit."
      : "Couldn't rank these by fit, so all of them are shown. Check your AI key in Settings.");
  }
}

// ---------------------------------------------------------------------------
// Results list
// ---------------------------------------------------------------------------

function renderResults() {
  if (!els?.results) return;
  if (!results.length) {
    els.resultsSection.style.display = "none";
    return;
  }
  els.resultsSection.style.display = "";

  // The Best-fit toggle only means anything once something has actually been ranked.
  const scored = results.some((g) => g.fit);
  els.fitRow.style.display = scored ? "" : "none";

  const list = visibleResults();
  const hidden = results.length - list.length;
  els.resultsCount.textContent = hidden > 0
    ? `${list.length} of ${results.length} groups`
    : `${list.length} group${list.length === 1 ? "" : "s"}`;
  renderHiddenNote(hidden);

  els.results.innerHTML = "";
  for (const g of list) els.results.appendChild(buildResultRow(g));
}

// Filtered is not deleted: always say how many groups the filters are holding back,
// and keep the way back to the full list one click away.
function renderHiddenNote(hidden) {
  const note = els?.hiddenNote;
  if (!note) return;
  if (hidden <= 0) { note.style.display = "none"; note.textContent = ""; return; }
  note.style.display = "";
  note.textContent = `${hidden} hidden by your filters — `;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "gv-show-all";
  btn.textContent = "show all";
  btn.addEventListener("click", clearFilters);
  note.appendChild(btn);
}

function clearFilters() {
  filterText = "";
  minMembers = 0;
  fitOnly = false;
  if (els?.filter) els.filter.value = "";
  if (els?.minMembers) els.minMembers.value = "";
  updateFitButtons();
  saveDraft();
  renderResults();
}

function setFitOnly(on) {
  fitOnly = on;
  updateFitButtons();
  saveDraft();
  renderResults();
}

function updateFitButtons() {
  if (!els?.fitBest || !els?.fitAll) return;
  els.fitBest.className = "gv-seg" + (fitOnly ? " gv-seg-on" : "");
  els.fitAll.className = "gv-seg" + (fitOnly ? "" : " gv-seg-on");
}

function buildResultRow(g) {
  const row = document.createElement("div");
  row.className = "gv-result";

  const main = document.createElement("div");
  main.className = "gv-result-main";

  const name = document.createElement("div");
  name.className = "gv-result-name";
  name.textContent = g.name;

  const meta = document.createElement("div");
  meta.className = "gv-result-meta";
  if (g.fit) {
    const fit = document.createElement("span");
    fit.className = "gv-badge gv-fit-" + g.fit;
    fit.textContent = g.fit === "good" ? "Good fit" : g.fit === "maybe" ? "Maybe" : "Off-target";
    meta.append(fit);
  }
  const badge = document.createElement("span");
  badge.className = "gv-badge " + (g.privacy === "public" ? "gv-badge-public" : g.privacy === "private" ? "gv-badge-private" : "gv-badge-unknown");
  badge.textContent = g.privacy ? g.privacy[0].toUpperCase() + g.privacy.slice(1) : "Unknown";
  const size = document.createElement("span");
  size.className = "gv-result-size";
  size.textContent = g.membersLabel || (g.members != null ? `${g.members.toLocaleString()} members` : "— members");
  meta.append(badge, size);
  if (g.activityLabel) {
    const act = document.createElement("span");
    act.className = "gv-result-size";
    act.textContent = g.activityLabel;
    meta.append(act);
  }

  main.append(name, meta);

  // Why the ranker put it in that bucket — the line that lets the user disagree with
  // the filter instead of just wondering what it swallowed.
  if (g.why) {
    const why = document.createElement("div");
    why.className = "gv-result-why";
    why.textContent = g.why;
    main.append(why);
  }

  // Possible contact (from the group's About page), if we found one.
  if (g.contact) {
    const contact = document.createElement("div");
    contact.className = "gv-result-contact";
    if (/^https?:\/\//i.test(g.contact)) {
      const link = document.createElement("a");
      link.href = g.contact;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = g.contact.replace(/^https?:\/\//, "");
      contact.append("↗ ", link);
    } else {
      contact.textContent = `✉ ${g.contact}`;
    }
    main.append(contact);
  }

  const open = document.createElement("button");
  open.type = "button";
  open.className = "btn gv-open";
  open.textContent = "Open";
  open.title = "Open this group in a new tab";
  open.addEventListener("click", () => { try { chrome.tabs.create({ url: g.url }); } catch { /* ignore */ } });

  row.append(main, open);
  return row;
}

function updateSortLabel() {
  if (els?.sort) els.sort.textContent = sortDesc ? "Size ↓" : "Size ↑";
}

// Export the current results as a CSV (Excel opens it directly). Respects the active
// filter + sort so what you export matches what you see. Downloaded via a blob anchor
// (no "downloads" permission needed from an extension page).
function exportCsv() {
  const list = visibleResults();
  if (!list.length) { toast("Nothing to export yet.", "info"); return; }

  const headers = ["Group name", "Fit", "Why", "Members", "Privacy", "Activity", "Possible contact", "Page link"];
  const rows = list.map((g) => [
    g.name || "",
    g.fit || "",
    g.why || "",
    g.members != null ? g.members : "",
    g.privacy || "",
    g.activityLabel || "",
    g.contact || "",
    g.url || "",
  ]);
  // Prepend a BOM so Excel reads UTF-8 (accents, emoji in group names) correctly.
  const blob = new Blob(["\uFEFF" + toCsv(headers, rows)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `facebook-groups-${dateStamp()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(`Exported ${list.length} group${list.length === 1 ? "" : "s"}`, "ok");
}

async function clearResults() {
  if (!results.length) return;
  // Worth a prompt beyond the usual: re-running costs a throttled Facebook session,
  // so this is minutes of work to get back, not one click.
  const ok = await confirmAction({
    title: "Clear these results?",
    body: `${results.length} group${results.length === 1 ? "" : "s"} will be discarded. Searching again means another throttled run.`,
    confirmLabel: "Clear results",
  });
  if (!ok) return;
  results = [];
  filterText = "";
  if (els?.filter) els.filter.value = "";
  saveResults();      // persist the empty list so it stays cleared after reopen
  renderResults();    // hides the results section
  showStatus("");
  toast("Results cleared", "info");
}

// Results after the active filters + sort — the list the user is actually looking at.
function visibleResults() {
  return applyGroupFilters(results, { nameQuery: filterText, minMembers, fitOnly, sortDesc });
}

// YYYY-MM-DD for the export filename.
function dateStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ---------------------------------------------------------------------------
// Progress strip helpers
// ---------------------------------------------------------------------------

function setRunActive(active) {
  runActive = active;
  if (!els) return;
  if (active) {
    setBusy(els.find, "Searching…");
    els.progressShell.style.display = "";
    els.stop.style.display = "";
    els.stop.disabled = false;
    els.runDot.className = "gv-run-dot";
    setRunCount(0);
  } else {
    clearBusy(els.find);
    els.stop.disabled = true;
  }
}

function setRunText(text, modifier = "") {
  if (!els) return;
  if (els.runText) els.runText.textContent = text || "";
  if (els.runDot) els.runDot.className = "gv-run-dot" + (modifier === "err" ? " err" : modifier === "done" ? " done" : "");
  if (modifier === "done" || modifier === "err") { if (els.stop) els.stop.style.display = "none"; }
}

function setRunCount(n) {
  if (els?.runCount) els.runCount.textContent = n > 0 ? `${n} found` : "";
}

// ---------------------------------------------------------------------------
// Draft + results persistence
// ---------------------------------------------------------------------------

function saveDraft() {
  try {
    chrome.storage.local.set({
      [STORAGE.groupsDraft]: {
        goal: els?.goal?.value || "",
        keywords: els?.keywords?.value || "",
        minMembers,
        fitOnly,
      },
    });
  } catch { /* ignore */ }
}

async function restoreDraft() {
  try {
    const { [STORAGE.groupsDraft]: d } = await chrome.storage.local.get(STORAGE.groupsDraft);
    if (!d) return;
    if (d.goal && els?.goal) els.goal.value = d.goal;
    if (d.keywords && els?.keywords) els.keywords.value = d.keywords;
    minMembers = Math.max(0, parseInt(d.minMembers, 10) || 0);
    if (minMembers && els?.minMembers) els.minMembers.value = String(minMembers);
    if (typeof d.fitOnly === "boolean") fitOnly = d.fitOnly;
  } catch { /* ignore */ }
}

function saveResults() {
  try { chrome.storage.local.set({ [STORAGE.groupsResults]: results }); } catch { /* ignore */ }
}

async function restoreResults() {
  try {
    const { [STORAGE.groupsResults]: r } = await chrome.storage.local.get(STORAGE.groupsResults);
    if (Array.isArray(r)) results = r;
  } catch { /* ignore */ }
  updateSortLabel();
  updateFitButtons();
}

// ---------------------------------------------------------------------------
// Status / busy / shake helpers
// ---------------------------------------------------------------------------

function showStatus(msg) {
  if (!els?.statusEl) return;
  els.statusEl.textContent = msg;
  els.statusEl.style.display = msg ? "" : "none";
}

function setBusy(btn, label) {
  if (!btn) return;
  if (!btn.dataset.html) btn.dataset.html = btn.innerHTML;
  btn.innerHTML = `<span class="gv-spin"></span> ${label}`;
  btn.disabled = true;
}

function clearBusy(btn) {
  if (!btn) return;
  if (btn.dataset.html) { btn.innerHTML = btn.dataset.html; delete btn.dataset.html; }
  btn.disabled = false;
}

function shake(el) {
  if (!el) return;
  el.classList.remove("gv-shake");
  void el.offsetWidth;
  el.classList.add("gv-shake");
  el.addEventListener("animationend", () => el.classList.remove("gv-shake"), { once: true });
  el.focus();
}

// ---------------------------------------------------------------------------
// Scoped styles
// ---------------------------------------------------------------------------

let stylesInjected = false;
function injectStyles() {
  if (stylesInjected) return;
  stylesInjected = true;

  const css = `
    .gv { position: relative; display: flex; flex-direction: column; height: 100%; min-height: 0; }
    .gv-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 12px; display: flex; flex-direction: column; gap: 14px; }

    .gv-intro { display: flex; flex-direction: column; gap: 4px; }
    .gv-title { font-size: 15px; font-weight: 700; color: var(--color-ink); margin: 0; }
    .gv-sub { font-size: 12px; color: var(--color-ink-faint); line-height: 1.45; margin: 0; }

    /* Composer */
    .gv-form { display: flex; flex-direction: column; gap: 12px; padding: 12px; background: var(--color-surface-2); border-radius: var(--radius-card); border: 1px solid var(--color-border); }
    .gv-field { display: flex; flex-direction: column; gap: 5px; }
    .gv-label { font-size: 10.5px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: var(--color-ink-faint); }
    .gv-hint-inline { font-size: 10px; font-weight: 400; text-transform: none; letter-spacing: 0; color: var(--color-ink-faint); }
    .gv-goal { min-height: 56px; }
    .gv-find { width: 100%; padding: 12px; font-size: 14px; display: inline-flex; align-items: center; justify-content: center; gap: 7px; }

    /* Plan */
    .gv-plan { display: flex; flex-direction: column; gap: 8px; }
    .gv-plan-intro { font-size: 13px; font-weight: 600; color: var(--color-ink); margin: 0; line-height: 1.4; }
    .gv-plan-list { display: flex; flex-direction: column; gap: 7px; margin: 2px 0; }
    .gv-plan-row { display: flex; align-items: center; gap: 7px; }
    .gv-plan-input { flex: 1; min-width: 0; }
    .gv-plan-rm { flex-shrink: 0; width: 30px; height: 30px; padding: 0; display: inline-flex; align-items: center; justify-content: center; border: 1px solid transparent; border-radius: var(--radius-input); background: transparent; color: var(--color-ink-faint); font-size: 18px; line-height: 1; cursor: pointer; transition: color var(--motion-fast), background var(--motion-fast); }
    .gv-plan-rm:hover { color: var(--color-danger); background: var(--color-surface-3); }
    .gv-plan-add { align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; margin-top: 2px; padding: 7px 11px; border: 1px dashed var(--color-border); border-radius: var(--radius-input); background: transparent; color: var(--color-ink-dim); font-size: 12px; font-weight: 600; cursor: pointer; transition: color var(--motion-fast), border-color var(--motion-fast), background var(--motion-fast); }
    .gv-plan-add:hover { color: var(--color-ink); border-color: var(--color-ink-faint); background: var(--color-surface-2); }
    .gv-plan-actions { display: flex; gap: 8px; margin-top: 4px; }
    .gv-plan-actions .btn { flex: 1; padding: 11px; display: inline-flex; align-items: center; justify-content: center; }

    /* Status */
    .gv-status { font-size: 12.5px; color: var(--color-ink-dim); line-height: 1.4; padding: 9px 12px; border-radius: var(--radius-input); background: var(--color-surface); border: 1px solid var(--color-border); }

    /* Results */
    .gv-results-section { display: flex; flex-direction: column; gap: 8px; }
    .gv-results-toolbar { display: flex; flex-direction: column; gap: 8px; }
    .gv-results-topline { display: flex; align-items: center; gap: 8px; }
    .gv-results-count { font-size: 10.5px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: var(--color-ink-faint); white-space: nowrap; }
    .gv-results-actions { display: flex; gap: 6px; margin-left: auto; }
    .gv-export { display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px; font-size: 12px; font-weight: 600; white-space: nowrap; }
    .gv-clear-btn { padding: 6px 11px; font-size: 12px; color: var(--color-danger); border-color: rgba(214, 69, 63, 0.35); }
    .gv-clear-btn:hover { background: rgba(214, 69, 63, 0.08); }
    .gv-results-controls { display: flex; gap: 6px; align-items: stretch; }
    .gv-filter { flex: 1; padding: 6px 10px; font-size: 12px; min-width: 0; }
    .gv-sort { padding: 6px 10px; font-size: 12px; white-space: nowrap; }

    /* Best-fit / All segmented toggle */
    .gv-fit-row { display: inline-flex; align-self: flex-start; padding: 2px; gap: 2px; border: 1px solid var(--color-border); border-radius: var(--radius-pill); background: var(--color-surface-2); }
    .gv-seg { padding: 4px 12px; border: 0; border-radius: var(--radius-pill); background: transparent; color: var(--color-ink-faint); font-size: 11.5px; font-weight: 600; cursor: pointer; transition: color var(--motion-fast), background var(--motion-fast); }
    .gv-seg:hover { color: var(--color-ink); }
    .gv-seg-on { background: var(--color-surface); color: var(--color-ink); box-shadow: 0 1px 2px rgba(0,0,0,.06); }

    /* "N hidden by your filters — show all" */
    .gv-hidden-note { font-size: 11.5px; color: var(--color-ink-faint); }
    .gv-show-all { padding: 0; border: 0; background: none; color: var(--color-indigo); font-size: 11.5px; font-weight: 600; cursor: pointer; text-decoration: underline; }
    .gv-result-contact { font-size: 11px; color: var(--color-ink-dim); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .gv-result-contact a { color: var(--color-info, var(--color-indigo)); text-decoration: none; }
    .gv-result-contact a:hover { text-decoration: underline; }
    .gv-results { display: flex; flex-direction: column; gap: 6px; }
    .gv-result { display: flex; align-items: center; gap: 9px; padding: 10px 12px; border-radius: var(--radius-input); border: 1px solid var(--color-border); background: var(--color-surface); }
    .gv-result-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
    .gv-result-name { font-size: 13px; font-weight: 600; color: var(--color-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .gv-result-meta { display: flex; align-items: center; gap: 8px; }
    .gv-badge { font-size: 10px; font-weight: 700; letter-spacing: 0.03em; text-transform: uppercase; padding: 2px 7px; border-radius: var(--radius-pill); }
    .gv-badge-public { color: var(--color-green, #34b357); background: var(--tint-green, rgba(52,179,87,.14)); }
    .gv-badge-private { color: var(--color-ink-dim); background: var(--color-surface-3); }
    .gv-badge-unknown { color: var(--color-ink-faint); background: var(--color-surface-2); }
    .gv-fit-good { color: var(--color-green, #34b357); background: var(--tint-green, rgba(52,179,87,.14)); }
    .gv-fit-maybe { color: var(--color-ink-dim); background: var(--color-surface-3); }
    .gv-fit-off { color: var(--color-ink-faint); background: var(--color-surface-2); }
    .gv-result-size { font-size: 11px; color: var(--color-ink-faint); }
    .gv-result-why { font-size: 11px; color: var(--color-ink-dim); line-height: 1.35; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .gv-open { flex-shrink: 0; padding: 7px 14px; font-size: 12px; font-weight: 600; }

    /* Progress strip */
    .gv-progress-shell { flex-shrink: 0; border-top: 1px solid var(--color-border); background: var(--color-surface-2); padding: 10px 12px; }
    .gv-run-row { display: flex; align-items: center; gap: 7px; }
    .gv-run-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--color-live, var(--color-green)); flex-shrink: 0; animation: gv-pulse 1.4s ease-in-out infinite; }
    .gv-run-dot.done { animation: none; }
    .gv-run-dot.err { background: var(--color-danger, var(--color-red)); animation: none; }
    @keyframes gv-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
    .gv-run-text { flex: 1; min-width: 0; font-size: 12px; font-weight: 500; color: var(--color-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .gv-run-count { font-size: 11px; font-weight: 600; color: var(--color-live, var(--color-green)); flex-shrink: 0; }
    .gv-stop { flex-shrink: 0; padding: 5px 12px; font-size: 12px; color: var(--color-danger); border-color: rgba(214, 69, 63, 0.35); }
    .gv-stop:not(:disabled):hover { background: rgba(214, 69, 63, 0.08); }

    /* Spinner + shake (shared with harvest's local copies) */
    .gv-spin { display: inline-block; width: 12px; height: 12px; border: 2px solid currentColor; border-top-color: transparent; border-radius: 50%; animation: gv-spin 0.7s linear infinite; flex-shrink: 0; }
    @keyframes gv-spin { to { transform: rotate(360deg); } }
    @keyframes gv-shake { 10%, 90% { transform: translateX(-1px); } 20%, 80% { transform: translateX(2px); } 30%, 50%, 70% { transform: translateX(-4px); } 40%, 60% { transform: translateX(4px); } }
    .gv-shake { animation: gv-shake 0.4s cubic-bezier(0.36, 0.07, 0.19, 0.97); border-color: var(--color-danger) !important; box-shadow: 0 0 0 3px rgba(214, 69, 63, 0.22) !important; }
  `;

  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}
