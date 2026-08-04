// ============================================================================
// Apex Sales — Harvest view
// Local capture pipeline (no backend). Two flows, both run IN THIS PANEL context:
//
//   1. "Capture this page" — scrape the active tab and route the person through
//      capture-crm.js (captureFromTab), which upserts the local lead store and
//      syncs to every CONNECTED CRM. First-lead confetti + "saved" toast fire
//      inside capture-crm; this view adds a status line + review affordance.
//
//   2. "Start harvest" — a panel-side target run. buildTargetUrls() turns the
//      GOAL/keywords/target-group inputs into an ordered page list; for each we
//      open a background tab, inject the classic content-script scraper, HARVEST
//      its posts, map each post → person, and captureLead() it. Progress is a
//      local runStatus-shaped object surfaced in the pinned progress strip.
//
// The removed background autonomous-run / send-capture handlers are NOT used —
// the HARVEST message here targets the content script inside the run tab
// (content.js), exactly as a page scraper should.
//
// Conforms to the view contract: export mount(rootEl) + onShow().
// Imports only { toast, showReconnect, showView } from panel.js — no
// backend-config helper.
// ============================================================================

import { toast, showReconnect, showView, handleReconnect } from "../panel.js";
import { captureFromTab, captureLead, personFromContext } from "../lib/capture-crm.js";
import { buildTargetUrls } from "../lib/targets.js";
import { generateSearchQueries, AIError } from "../lib/ai.js";
import * as hubspot from "../lib/hubspot.js";
import * as salesforce from "../lib/salesforce.js";
import * as leadstore from "../lib/leadstore.js";
import { STORAGE } from "../lib/config.js";

// ---------------------------------------------------------------------------
// Module-level state
// ---------------------------------------------------------------------------

/** Current platform: "public" | "linkedin" | "facebook". */
let currentPlatform = "linkedin";

/** Rolling buffer of status strings seen during a run. */
let statusHistory = [];

/** Whether a target run is currently in progress. */
let runActive = false;

/** Cooperative-cancel + pause flags for the run loop. */
let runCancel = false;
let paused = false;

/** Draft is restored once per panel session, not on every tab switch. */
let restored = false;

/** AI-generated search plan awaiting the user's approval (see onRun → onApprove). */
let plannedQueries = [];
let plannedTargetUrls = [];

/** Cached element refs — populated in mount(). */
let els = null;

// Timing helpers for the human-paced run loop.
const rand = (min, max) => min + Math.floor(Math.random() * (max - min));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// mount() — build the UI once
// ---------------------------------------------------------------------------

export function mount(rootEl) {
  injectStyles();

  rootEl.innerHTML = `
    <div class="hv">

      <!-- Scrollable content area -->
      <div class="hv-body apx-texture" id="hvBody">

        <!-- New search launcher -->
        <button id="hvNewSearch" class="btn btn-accent hv-new-search" type="button">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          New search
        </button>
        <p class="hv-launch-hint">Harvest fresh leads from LinkedIn or Facebook, or capture the page you're on.</p>

        <!-- Review affordance (shown after a capture/run stores > 0) -->
        <button id="hvReviewLink" class="hv-review-link" type="button" style="display:none"></button>

        <!-- Recent captured batches -->
        <section class="hv-section" id="hvRecentSection" style="display:none">
          <div class="hv-section-label">Recent</div>
          <div class="hv-recent" id="hvRecent"></div>
        </section>

      </div><!-- /.hv-body -->

      <!-- Progress bar + run status strip (pinned to bottom) -->
      <div class="hv-progress-shell" id="hvProgressShell" style="display:none">
        <div class="hv-progress-track">
          <div class="hv-progress-bar" id="hvProgressBar" style="width:0%"></div>
        </div>
        <div class="hv-run-status-row" role="status" aria-live="polite">
          <span class="hv-run-dot" id="hvRunDot"></span>
          <span class="hv-run-text" id="hvRunText"></span>
          <span class="hv-run-count" id="hvRunCount"></span>
          <div class="hv-run-controls">
            <button id="hvPause" class="btn" type="button" style="display:none">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>
              Pause
            </button>
            <button id="hvStop" class="btn hv-stop-btn" type="button" style="display:none">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
              Stop
            </button>
            <button id="hvDismiss" class="btn hv-dismiss-btn" type="button" style="display:none" aria-label="Dismiss run summary">Clear</button>
          </div>
        </div>
        <div class="hv-crm-sync" id="hvCrmSync" style="display:none"></div>
        <div class="hv-status-history" id="hvStatusHistory"></div>
      </div>

      <!-- New search modal (bottom sheet) -->
      <div class="hv-modal-overlay" id="hvModal" hidden>
        <div class="hv-modal" role="dialog" aria-modal="true" aria-label="New search">
          <div class="hv-modal-head">
            <h2 class="hv-modal-title">New search</h2>
            <button class="hv-modal-close" id="hvModalClose" type="button" aria-label="Close">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>

          <div class="hv-modal-body">
            <!-- New search composer -->
            <div class="hv-new-form" id="hvNewForm">

              <!-- Goal -->
              <div class="hv-field">
                <label class="hv-label" for="hvGoal">Who you're looking for</label>
                <textarea
                  id="hvGoal"
                  class="input hv-goal-input"
                  rows="2"
                  placeholder="e.g. VP / Head of Marketing at Series C+ SaaS"
                ></textarea>
              </div>

              <!-- Platform segmented control -->
              <div class="hv-field">
                <div class="hv-label">Platform</div>
                <div class="hv-seg" role="group" aria-label="Platform">
                  <button type="button" class="hv-seg-btn" data-type="public" aria-pressed="false">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
                    Public
                  </button>
                  <button type="button" class="hv-seg-btn hv-seg-active" data-type="linkedin" aria-pressed="true">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="#0A66C2" aria-hidden="true"><path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 01-2.063-2.065 2.064 2.064 0 112.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>
                    LinkedIn
                  </button>
                  <button type="button" class="hv-seg-btn" data-type="facebook" aria-pressed="false">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="#0866FF" aria-hidden="true"><path d="M9.101 23.691v-7.98H6.627v-3.667h2.474v-1.58c0-4.085 1.848-5.978 5.858-5.978.401 0 .955.042 1.468.103a8.68 8.68 0 0 1 1.141.195v3.325a8.623 8.623 0 0 0-.653-.036 26.805 26.805 0 0 0-.733-.009c-.707 0-1.259.096-1.675.309a1.686 1.686 0 0 0-.679.622c-.258.42-.374.995-.374 1.752v1.297h3.919l-.386 2.103-.287 1.564h-3.246v8.245C19.396 23.238 24 18.179 24 12.044c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.628 3.874 10.35 9.101 11.647Z"/></svg>
                    Facebook
                  </button>
                </div>
              </div>

              <!-- Keywords -->
              <div class="hv-field">
                <label class="hv-label" for="hvKeywords">Keywords <span class="hv-hint-inline">(comma-separated)</span></label>
                <input
                  id="hvKeywords"
                  class="input"
                  type="text"
                  placeholder="attribution, RevOps, pipeline"
                />
              </div>

              <!-- Facebook target group URLs (revealed only when facebook selected) -->
              <div class="hv-field" id="hvTargetsRow" style="display:none">
                <div class="hv-label">Target groups <span class="hv-hint-inline">(optional)</span></div>
                <p class="hv-hint">Keywords above search all of Facebook. Add group or search URLs to focus on specific communities.</p>
                <div id="hvTargetList"></div>
                <button type="button" id="hvAddTarget" class="btn hv-add-url-btn">＋ Add group URL</button>
              </div>
            </div>

            <!-- Search plan (AI-generated) awaiting approval -->
            <div id="hvPlan" class="hv-plan" style="display:none">
              <p class="hv-plan-intro">Here's what I'll search — edit, remove, or add any:</p>
              <div id="hvPlanList" class="hv-plan-list"></div>
              <p class="hv-hint">Not quite right? Go back and tweak your description or keywords.</p>
            </div>

            <!-- Status / errors -->
            <div id="hvStatus" class="hv-status" role="status" aria-live="polite" style="display:none"></div>
          </div>

          <div class="hv-modal-actions">
            <button id="hvRun" class="btn btn-accent" type="button">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.5" y2="16.5"/></svg>
              Review search
            </button>
            <button id="hvCapture" class="btn" type="button">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>
              Capture this page
            </button>
            <button id="hvApprove" class="btn btn-accent" type="button" style="display:none">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
              Start harvest
            </button>
            <button id="hvBack" class="btn" type="button" style="display:none">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
              Back
            </button>
          </div>
        </div>
      </div>

    </div><!-- /.hv -->
  `;

  els = {
    body: rootEl.querySelector("#hvBody"),
    newSearch: rootEl.querySelector("#hvNewSearch"),
    modal: rootEl.querySelector("#hvModal"),
    modalClose: rootEl.querySelector("#hvModalClose"),
    newForm: rootEl.querySelector("#hvNewForm"),
    plan: rootEl.querySelector("#hvPlan"),
    planList: rootEl.querySelector("#hvPlanList"),
    approve: rootEl.querySelector("#hvApprove"),
    back: rootEl.querySelector("#hvBack"),
    goal: rootEl.querySelector("#hvGoal"),
    keywords: rootEl.querySelector("#hvKeywords"),
    targetsRow: rootEl.querySelector("#hvTargetsRow"),
    targetList: rootEl.querySelector("#hvTargetList"),
    addTarget: rootEl.querySelector("#hvAddTarget"),
    capture: rootEl.querySelector("#hvCapture"),
    run: rootEl.querySelector("#hvRun"),
    pause: rootEl.querySelector("#hvPause"),
    stop: rootEl.querySelector("#hvStop"),
    dismiss: rootEl.querySelector("#hvDismiss"),
    statusEl: rootEl.querySelector("#hvStatus"),
    reviewLink: rootEl.querySelector("#hvReviewLink"),
    recentSection: rootEl.querySelector("#hvRecentSection"),
    recent: rootEl.querySelector("#hvRecent"),
    progressShell: rootEl.querySelector("#hvProgressShell"),
    progressBar: rootEl.querySelector("#hvProgressBar"),
    runDot: rootEl.querySelector("#hvRunDot"),
    runText: rootEl.querySelector("#hvRunText"),
    runCount: rootEl.querySelector("#hvRunCount"),
    crmSync: rootEl.querySelector("#hvCrmSync"),
    statusHistory: rootEl.querySelector("#hvStatusHistory"),
  };

  // Segmented control
  rootEl.querySelectorAll(".hv-seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => setType(btn.dataset.type));
  });

  // Facebook URL list: start with one empty row
  addTargetRow();
  els.addTarget.addEventListener("click", () => addTargetRow().focus());

  // Draft persistence: bubble input events up from the composer
  els.newForm.addEventListener("input", saveDraft);

  // Enter in keywords starts a harvest run
  els.keywords.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); els.run.click(); }
  });

  // New-search modal open/close
  els.newSearch.addEventListener("click", openModal);
  els.modalClose.addEventListener("click", closeModal);
  els.modal.addEventListener("click", (e) => { if (e.target === els.modal) closeModal(); });

  // Action buttons
  els.capture.addEventListener("click", onCapture);
  els.run.addEventListener("click", onRun);
  els.approve.addEventListener("click", onApprove);
  els.back.addEventListener("click", () => setModalStep("form"));
  els.pause.addEventListener("click", onPause);
  els.stop.addEventListener("click", onStop);
  els.dismiss.addEventListener("click", hideProgressShell);
  els.reviewLink.addEventListener("click", () => showView("leads"));

  updateRunLabel();
}

// ---------------------------------------------------------------------------
// New-search modal
// ---------------------------------------------------------------------------

function openModal() {
  if (!els?.modal || runActive) return;
  setModalStep("form"); // always start on the composer
  els.modal.hidden = false;
  document.addEventListener("keydown", onModalKeydown);
  setTimeout(() => els.goal?.focus(), 0);
}

/** Swap the modal between the composer ("form") and the AI search plan ("plan"). */
function setModalStep(step) {
  if (!els) return;
  const onPlan = step === "plan";
  els.newForm.style.display = onPlan ? "none" : "";
  if (els.plan) els.plan.style.display = onPlan ? "" : "none";
  els.run.style.display = onPlan ? "none" : "";
  els.capture.style.display = onPlan ? "none" : "";
  if (els.approve) els.approve.style.display = onPlan ? "" : "none";
  if (els.back) els.back.style.display = onPlan ? "" : "none";
  showStatus("");
}

function closeModal() {
  if (!els?.modal) return;
  els.modal.hidden = true;
  document.removeEventListener("keydown", onModalKeydown);
}

function onModalKeydown(e) {
  if (e.key === "Escape") closeModal();
}

// ---------------------------------------------------------------------------
// onShow() — called every time the view is activated
// ---------------------------------------------------------------------------

export async function onShow() {
  if (!restored) {
    restored = true;
    await restoreDraft();
  }
  await renderRecent();
}

// ---------------------------------------------------------------------------
// Segmented platform picker: "public" | "linkedin" | "facebook"
// ---------------------------------------------------------------------------

function setType(value) {
  if (!els) return;
  currentPlatform = value;

  els.newForm.querySelectorAll(".hv-seg-btn").forEach((btn) => {
    const on = btn.dataset.type === value;
    btn.classList.toggle("hv-seg-active", on);
    btn.setAttribute("aria-pressed", String(on));
  });

  els.targetsRow.style.display = value === "facebook" ? "" : "none";
  updateRunLabel();
  saveDraft();
}

// Public search runs server-side and has no local target list — disable the run.
function updateRunLabel() {
  if (!els || runActive) return;
  const isPublic = currentPlatform === "public";
  els.run.disabled = isPublic;
  els.run.title = isPublic
    ? "Public search runs server-side — pick LinkedIn or Facebook to harvest locally"
    : "";
}

// ---------------------------------------------------------------------------
// Facebook target URL list
// ---------------------------------------------------------------------------

function addTargetRow(value = "") {
  if (!els) return;
  const row = document.createElement("div");
  row.className = "hv-url-row";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "input";
  input.placeholder = "https://www.facebook.com/groups/…";
  input.value = value;
  input.addEventListener("input", saveDraft);
  const rm = document.createElement("button");
  rm.type = "button";
  rm.className = "hv-url-rm";
  rm.textContent = "×";
  rm.setAttribute("aria-label", "Remove URL");
  rm.addEventListener("click", () => {
    row.remove();
    if (!els.targetList.children.length) addTargetRow();
    saveDraft();
  });
  row.append(input, rm);
  els.targetList.appendChild(row);
  return input;
}

function getTargetUrls() {
  if (!els) return [];
  return [...els.targetList.querySelectorAll("input")]
    .map((i) => i.value.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Draft persistence (under STORAGE.draft)
// ---------------------------------------------------------------------------

function splitComma(s) {
  return String(s || "").split(",").map((x) => x.trim()).filter(Boolean);
}

function saveDraft() {
  try {
    chrome.storage.local.set({
      [STORAGE.draft]: {
        type: currentPlatform,
        goal: els?.goal?.value || "",
        keywords: els?.keywords?.value || "",
        targetUrls: getTargetUrls(),
      },
    });
  } catch { /* ignore */ }
}

async function restoreDraft() {
  try {
    const { [STORAGE.draft]: draft } = await chrome.storage.local.get(STORAGE.draft);
    if (!draft) return;
    if (draft.type) setType(draft.type);
    if (draft.goal && els?.goal) els.goal.value = draft.goal;
    if (draft.keywords && els?.keywords) els.keywords.value = draft.keywords;
    if (Array.isArray(draft.targetUrls) && draft.targetUrls.length) {
      if (els?.targetList) els.targetList.innerHTML = "";
      draft.targetUrls.forEach((u) => addTargetRow(u));
    }
    updateRunLabel();
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Flow 1 — Capture the current page → capture-crm.js
// ---------------------------------------------------------------------------

async function onCapture() {
  hideReview();
  showStatus("");
  setBusy(els.capture, "Capturing…");
  els.run.disabled = true;
  pushStatus("Reading this page…");

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("no_tab");

    // captureFromTab scrapes the tab, upserts locally, syncs to connected CRMs,
    // and fires the first-lead confetti + "saved" toast (via the passed helpers).
    const lead = await captureFromTab(tab.id, { toast, showView, onReconnect: handleReconnect });

    const name = lead?.name || "lead";
    showStatus(`Captured ${name} — synced to your connected CRM.`);
    pushStatus(`Captured ${name}.`);
    showReview(1);
    await renderRecent();
    closeModal(); // success — reveal the review link + Recent in the main view
  } catch (e) {
    const msg =
      e?.message === "no_person"
        ? "No lead found on this page — open a LinkedIn/Facebook profile or post, then try again."
        : e?.message === "not_connected"
          ? "Connect HubSpot or Salesforce in Settings first to capture leads."
          : e?.message === "no_tab"
            ? "No active tab to capture."
            : "Couldn't capture this page — reload it and try again.";
    showStatus(msg);
    pushStatus(msg);
  } finally {
    clearBusy(els.capture);
    if (!runActive) updateRunLabel();
  }
}

// ---------------------------------------------------------------------------
// Flow 2 — Target run: navigate + scrape each target, captureLead every post
// ---------------------------------------------------------------------------

// Step 1 of "Start harvest": read the composer, ask the AI to turn the goal +
// keyword hints into concrete search queries, and show them for approval. The
// user still explicitly starts the run on the plan screen (onApprove).
async function onRun() {
  if (runActive) return;
  hideReview();
  showStatus("");

  if (currentPlatform === "public") {
    showStatus("Public search runs server-side — pick LinkedIn or Facebook to harvest locally.");
    return;
  }

  const goal = (els.goal?.value || "").trim();
  const keywords = splitComma(els.keywords?.value || "");
  const targetUrls = getTargetUrls();

  if (!goal && !keywords.length && !targetUrls.length) {
    showStatus("Describe who you're looking for, or add keywords.");
    shake(els.goal);
    return;
  }

  // Ask the AI for refined queries (skip when the user only gave explicit URLs).
  let queries = [];
  if (goal || keywords.length) {
    setBusy(els.run, "Thinking…");
    try {
      queries = await generateSearchQueries({ goal, keywords, platform: currentPlatform });
    } catch (e) {
      // Only block if we can't fall back — otherwise use the raw keywords.
      if (e instanceof AIError && e.kind === "missing_key" && !keywords.length) {
        showStatus("Add an AI provider key in Settings, or add keywords to search directly.");
        return; // finally still clears the busy state
      }
      queries = keywords; // fall back to the raw keywords on any AI failure
    } finally {
      clearBusy(els.run);
    }
  }
  if (!queries.length) queries = keywords;

  if (!queries.length && !targetUrls.length) {
    showStatus("Couldn't build a search from that — add a few keywords.");
    return;
  }

  plannedQueries = queries;
  plannedTargetUrls = targetUrls;
  renderPlan();
  setModalStep("plan");
}

/** Render the approvable search plan as editable rows (edit inline / remove / add). */
function renderPlan() {
  if (!els?.planList) return;
  els.planList.innerHTML = "";

  plannedQueries.forEach((q, i) => {
    const row = document.createElement("div");
    row.className = "hv-plan-row";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "input hv-plan-input";
    input.value = q;
    input.placeholder = "search term";
    input.addEventListener("input", () => { plannedQueries[i] = input.value; syncApprove(); });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addPlanRow(); } });
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "hv-plan-rm";
    rm.setAttribute("aria-label", "Remove search term");
    rm.textContent = "×";
    rm.addEventListener("click", () => { plannedQueries.splice(i, 1); renderPlan(); });
    row.append(input, rm);
    els.planList.appendChild(row);
  });

  // Explicit target URLs (e.g. Facebook groups) — shown read-only.
  plannedTargetUrls.forEach((u) => {
    const row = document.createElement("div");
    row.className = "hv-plan-row hv-plan-row-url";
    const span = document.createElement("span");
    span.className = "hv-plan-url";
    span.textContent = u;
    row.appendChild(span);
    els.planList.appendChild(row);
  });

  const add = document.createElement("button");
  add.type = "button";
  add.className = "hv-plan-add";
  add.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> Add search term';
  add.addEventListener("click", addPlanRow);
  els.planList.appendChild(add);

  syncApprove();
}

function addPlanRow() {
  plannedQueries.push("");
  renderPlan();
  const inputs = els.planList.querySelectorAll(".hv-plan-input");
  inputs[inputs.length - 1]?.focus();
}

/** Enable "Start harvest" only when at least one non-empty term/URL remains. */
function syncApprove() {
  if (!els?.approve) return;
  const has = plannedQueries.some((q) => q.trim()) || plannedTargetUrls.length > 0;
  els.approve.disabled = !has;
}

// Step 2: the user approved the plan — build the target URLs and run.
async function onApprove() {
  if (runActive) return;
  const queries = plannedQueries.map((q) => q.trim()).filter(Boolean);
  const urls = buildTargetUrls({ platform: currentPlatform, keywords: queries, targetUrls: plannedTargetUrls });
  if (!urls.length) {
    showStatus("Keep at least one search term to run.");
    return;
  }

  const connected = await connectedProviders();
  if (!connected.length) {
    showStatus("Connect HubSpot or Salesforce in Settings first to store captured leads.");
    closeModal();
    showReconnect("Connect a CRM to store captured leads");
    showView("settings");
    return;
  }

  closeModal(); // run starts — progress + Pause/Stop take over the main view
  await runTargets(urls, currentPlatform, connected);
}

async function connectedProviders() {
  const out = [];
  if (await hubspot.isConnected()) out.push("HubSpot");
  if (await salesforce.isConnected()) out.push("Salesforce");
  return out;
}

// Map one harvested post → a person record (reuses capture-crm's mapper), tagging
// the local source so the Recent list can group captures by run.
function personFromPost(post, platform) {
  return {
    ...personFromContext({ author: post.author, headline: post.authorHeadline, url: post.url }),
    source: `harvest:${platform}`,
  };
}

async function runTargets(urls, platform, connected) {
  runCancel = false;
  paused = false;
  statusHistory = [];
  renderStatusHistory();
  setRunActive(true);
  setCrmSync(connected);
  pushStatus(`Starting harvest across ${urls.length} target${urls.length === 1 ? "" : "s"}…`);

  let stored = 0;
  const total = urls.length;
  let tab = null;

  try {
    tab = await chrome.tabs.create({ url: "about:blank", active: false });

    for (let i = 0; i < total; i++) {
      if (runCancel) break;
      while (paused && !runCancel) await sleep(400);
      if (runCancel) break;

      setProgress(Math.round((i / total) * 100));
      setRunText(`Target ${i + 1}/${total}…`);
      pushStatus(`Target ${i + 1}/${total}: opening page…`);

      await navigateAndWait(tab.id, urls[i]);
      await sleep(rand(2500, 5000)); // let the feed settle before scraping
      if (runCancel) break;

      const harvest = await harvestTab(tab.id);
      const posts = harvest.posts || [];
      const plat = harvest.platform || platform;
      pushStatus(`Target ${i + 1}/${total}: found ${posts.length} post${posts.length === 1 ? "" : "s"}.`);

      for (const post of posts) {
        if (runCancel) break;
        while (paused && !runCancel) await sleep(400);
        if (runCancel) break;
        const person = personFromPost(post, plat);
        if (!person.name) continue;
        try {
          await captureLead(person, { showView, onReconnect: handleReconnect }); // no toast → suppress per-lead toasts
          stored++;
          setRunCount(stored);
          setRunText(`Target ${i + 1}/${total} matched · ${stored} stored`);
        } catch { /* per-provider errors are isolated inside captureLead; skip on hard fail */ }
      }

      setProgress(Math.round(((i + 1) / total) * 100));
      if (i < total - 1 && !runCancel) await sleep(rand(4000, 9000)); // human-paced gap
    }

    const doneText = runCancel
      ? `Stopped — ${stored} lead${stored === 1 ? "" : "s"} stored.`
      : `Done — ${stored} lead${stored === 1 ? "" : "s"} stored across ${total} target${total === 1 ? "" : "s"}.`;
    // Clean finish: drop the verbose per-target log so only the summary remains
    // (the summary lives in the status row, not duplicated in the history).
    statusHistory = [];
    renderStatusHistory();
    setRunText(doneText, runCancel ? "err" : "done");
    setProgress(runCancel ? null : 100);
  } catch (err) {
    // Keep the log on failure — the last few lines give context for the error.
    setRunText(`Run failed — ${err?.message || "unexpected error"}.`, "err");
    setProgress(null);
  } finally {
    if (tab?.id != null) { try { await chrome.tabs.remove(tab.id); } catch { /* tab may be gone */ } }
    setRunActive(false);
    setRunCount(stored);
    setCrmSync(connected, true); // switch "Syncing…" → "Synced" now the run is over
    showRunDismiss();            // let the user clear the finished summary
    if (stored > 0) {
      toast(`${stored} lead${stored === 1 ? "" : "s"} captured`, "ok");
      showReview(stored);
    }
    await renderRecent();
  }
}

// Navigate a background tab to url; resolve when it finishes loading (or times out).
function navigateAndWait(tabId, url, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") finish(); };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(tabId, { url }).catch(() => finish());
    setTimeout(finish, timeoutMs);
  });
}

// Inject the classic scraper and ask it to HARVEST posts from the tab's page.
// This HARVEST message goes to content.js (the page's content script), NOT to the
// removed background handler.
async function harvestTab(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["src/content.js"] });
  } catch { /* may already be injected */ }
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: "HARVEST", opts: { maxPosts: 40, maxScrolls: 12 } }, (res) => {
      if (chrome.runtime.lastError || !res || res.error) return resolve({ posts: [], platform: null });
      resolve(res);
    });
  });
}

// ---------------------------------------------------------------------------
// Run control (Pause/Resume/Stop)
// ---------------------------------------------------------------------------

function onPause() {
  if (!runActive) return;
  paused = !paused;
  setPauseLabel(paused);
  setRunText(paused ? "Paused" : "Resuming…");
}

function onStop() {
  runCancel = true;
  paused = false;
  if (els?.stop) els.stop.disabled = true;
  if (els?.pause) els.pause.disabled = true;
  setRunText("Stopping after this target…");
}

function setRunActive(active) {
  runActive = active;
  if (!els) return;
  if (active) {
    setBusy(els.run, "Harvesting…");
    // Neutralize the run button's accent so the accent is carried only by the
    // progress bar during a run (two-spot accent rule).
    els.run.classList.remove("btn-accent");
    els.capture.disabled = true;
    if (els.newSearch) els.newSearch.disabled = true; // can't open a new search mid-run
    els.pause.style.display = "";
    els.pause.disabled = false;
    setPauseLabel(false);
    els.stop.style.display = "";
    els.stop.disabled = false;
    if (els.dismiss) els.dismiss.style.display = "none"; // no dismiss while running
    els.progressShell.classList.remove("hv-final"); // clear any prior run's summary state
    els.progressShell.style.display = "";
    setProgress(null); // indeterminate until first target
    els.progressBar.style.opacity = "0.4";
  } else {
    clearBusy(els.run);
    els.run.classList.add("btn-accent"); // restore the primary accent for next time
    els.capture.disabled = false;
    if (els.newSearch) els.newSearch.disabled = false;
    els.pause.style.display = "none";
    els.stop.style.display = "none";
    paused = false;
    updateRunLabel();
  }
}

function setPauseLabel(isPaused) {
  if (!els?.pause) return;
  const pauseSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>`;
  const playSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>`;
  els.pause.innerHTML = isPaused ? `${playSvg} Resume` : `${pauseSvg} Pause`;
}

// ---------------------------------------------------------------------------
// Progress strip helpers
// ---------------------------------------------------------------------------

function setRunText(text, modifier = "") {
  if (!els) return;
  if (els.runText) els.runText.textContent = text || "";
  if (els.runDot) {
    els.runDot.className = "hv-run-dot" + (modifier === "err" ? " err" : modifier === "done" ? " done" : "");
  }
  // Final summary can wrap to its full text; live per-target lines stay 1-line.
  if (els.progressShell) els.progressShell.classList.toggle("hv-final", modifier === "done" || modifier === "err");
}

function setProgress(pct) {
  if (!els?.progressBar) return;
  if (pct === null || pct === undefined) {
    els.progressBar.style.width = "0%";
    els.progressBar.style.opacity = "0";
  } else {
    els.progressBar.style.opacity = "1";
    els.progressBar.style.width = pct + "%";
  }
}

function setRunCount(stored) {
  if (els?.runCount) els.runCount.textContent = stored > 0 ? `${stored} stored` : "";
}

function setCrmSync(connected, done = false) {
  if (!els?.crmSync) return;
  if (!connected?.length) { els.crmSync.style.display = "none"; return; }
  // Brand dot: prefer HubSpot when both are connected (matches the leads badge rule).
  const dot = connected.includes("HubSpot") ? "#FF7A59" : "#00A1E0";
  els.crmSync.innerHTML = "";
  const d = document.createElement("span");
  d.className = "hv-crm-dot" + (done ? " done" : ""); // steady when done, pulsing while live
  d.style.background = dot;
  const t = document.createElement("span");
  t.textContent = done
    ? `Synced to ${connected.join(" + ")}`
    : `Syncing to ${connected.join(" + ")} in real time`;
  els.crmSync.append(d, t);
  els.crmSync.style.display = "";
}

/** Reveal the "Clear" affordance once a run is finished. */
function showRunDismiss() {
  if (els?.dismiss) els.dismiss.style.display = "";
}

/** Tear down the finished progress strip → back to the clean launcher. */
function hideProgressShell() {
  if (!els) return;
  if (els.progressShell) els.progressShell.style.display = "none";
  if (els.dismiss) els.dismiss.style.display = "none";
  if (els.crmSync) els.crmSync.style.display = "none";
  statusHistory = [];
  renderStatusHistory();
  setRunText("");
  setRunCount(0);
  setProgress(null);
}

function pushStatus(text) {
  if (!text) return;
  const last = statusHistory[statusHistory.length - 1];
  if (last === text) return;
  statusHistory.push(text);
  if (statusHistory.length > 20) statusHistory.shift();
  renderStatusHistory();
}

function renderStatusHistory() {
  if (!els?.statusHistory) return;
  els.statusHistory.innerHTML = "";
  // Show last 5 entries (oldest at top, most recent at bottom).
  for (const t of statusHistory.slice(-5)) {
    const row = document.createElement("div");
    row.className = "hv-history-row";
    row.textContent = t;
    els.statusHistory.appendChild(row);
  }
}

// ---------------------------------------------------------------------------
// Recent captured batches (from the local lead store)
// ---------------------------------------------------------------------------

async function renderRecent() {
  if (!els?.recent) return;
  const leads = await leadstore.all();
  if (!leads.length) {
    els.recentSection.style.display = "none";
    return;
  }
  els.recentSection.style.display = "";

  // Group by source + capture day.
  const groups = new Map();
  for (const l of leads) {
    const src = l.source || "capture";
    const key = `${src}|${dayKey(l.capturedAt)}`;
    let g = groups.get(key);
    if (!g) { g = { src, count: 0, latest: 0 }; groups.set(key, g); }
    g.count++;
    if ((l.capturedAt || 0) > g.latest) g.latest = l.capturedAt || 0;
  }

  const ordered = [...groups.values()].sort((a, b) => b.latest - a.latest).slice(0, 6);
  els.recent.innerHTML = "";
  for (const g of ordered) els.recent.appendChild(buildRecentRow(g));
}

function buildRecentRow(g) {
  const platform = sourcePlatform(g.src);
  const row = document.createElement("button");
  row.type = "button";
  row.className = "hv-recent-row";
  row.innerHTML = `
    ${platformIcon(platform)}
    <span class="hv-recent-main">
      <span class="hv-recent-name"></span>
      <span class="hv-recent-meta"></span>
    </span>
    <span class="hv-recent-done">Done</span>
  `;
  row.querySelector(".hv-recent-name").textContent = sourceLabel(g.src);
  row.querySelector(".hv-recent-meta").textContent =
    `${g.count} lead${g.count === 1 ? "" : "s"} · ${relativeDay(g.latest)}`;
  row.addEventListener("click", () => showView("leads"));
  return row;
}

function sourcePlatform(src) {
  if (/linkedin/i.test(src)) return "linkedin";
  if (/facebook/i.test(src)) return "facebook";
  return "public";
}

function sourceLabel(src) {
  if (/linkedin/i.test(src)) return "LinkedIn harvest";
  if (/facebook/i.test(src)) return "Facebook harvest";
  if (src === "capture") return "Page captures";
  return "Harvest";
}

function dayKey(ts) {
  const d = new Date(ts || Date.now());
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function relativeDay(ts) {
  if (!ts) return "recently";
  const startOfDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOfDay(new Date()) - startOfDay(new Date(ts))) / 86400000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return `${days}d ago`;
}

function platformIcon(platform) {
  if (platform === "linkedin") {
    return `<svg class="hv-card-icon" width="14" height="14" viewBox="0 0 24 24" fill="#0A66C2" aria-hidden="true"><path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 01-2.063-2.065 2.064 2.064 0 112.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>`;
  }
  if (platform === "facebook") {
    return `<svg class="hv-card-icon" width="14" height="14" viewBox="0 0 24 24" fill="#0866FF" aria-hidden="true"><path d="M9.101 23.691v-7.98H6.627v-3.667h2.474v-1.58c0-4.085 1.848-5.978 5.858-5.978.401 0 .955.042 1.468.103a8.68 8.68 0 0 1 1.141.195v3.325a8.623 8.623 0 0 0-.653-.036 26.805 26.805 0 0 0-.733-.009c-.707 0-1.259.096-1.675.309a1.686 1.686 0 0 0-.679.622c-.258.42-.374.995-.374 1.752v1.297h3.919l-.386 2.103-.287 1.564h-3.246v8.245C19.396 23.238 24 18.179 24 12.044c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.628 3.874 10.35 9.101 11.647Z"/></svg>`;
  }
  return `<svg class="hv-card-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>`;
}

// ---------------------------------------------------------------------------
// Status / review helpers
// ---------------------------------------------------------------------------

function showStatus(msg) {
  if (!els?.statusEl) return;
  els.statusEl.textContent = msg;
  els.statusEl.style.display = msg ? "" : "none";
}

function showReview(count) {
  if (!els?.reviewLink || !count) return;
  els.reviewLink.textContent = `Review ${count} new ${count === 1 ? "lead" : "leads"} in Leads →`;
  els.reviewLink.style.display = "";
}

function hideReview() {
  if (els?.reviewLink) els.reviewLink.style.display = "none";
}

// ---------------------------------------------------------------------------
// Busy / shake helpers
// ---------------------------------------------------------------------------

function setBusy(btn, label) {
  if (!btn) return;
  if (!btn.dataset.html) btn.dataset.html = btn.innerHTML;
  btn.innerHTML = `<span class="hv-spin"></span> ${label}`;
  btn.disabled = true;
}

function clearBusy(btn) {
  if (!btn) return;
  if (btn.dataset.html) { btn.innerHTML = btn.dataset.html; delete btn.dataset.html; }
  btn.disabled = false;
}

function shake(el) {
  if (!el) return;
  el.classList.remove("hv-shake");
  void el.offsetWidth;
  el.classList.add("hv-shake");
  el.addEventListener("animationend", () => el.classList.remove("hv-shake"), { once: true });
  el.focus();
}

// ---------------------------------------------------------------------------
// Scoped styles — injected once into document.head
// ---------------------------------------------------------------------------

let stylesInjected = false;
function injectStyles() {
  if (stylesInjected) return;
  stylesInjected = true;

  const css = `
    /* ---- Harvest view layout ---- */
    .hv {
      position: relative;
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }

    /* ---- New-search launcher ---- */
    .hv-new-search {
      width: 100%;
      padding: 13px;
      font-size: 14px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
    }
    .hv-launch-hint {
      margin: -8px 2px 0;
      font-size: 12px;
      color: var(--color-ink-faint);
      line-height: 1.45;
    }

    /* ---- Run controls (in the progress strip) ---- */
    .hv-run-controls { display: flex; gap: 6px; margin-left: auto; flex-shrink: 0; }
    .hv-run-controls .btn { padding: 5px 10px; font-size: 12px; }

    /* ---- New-search modal (bottom sheet) ---- */
    .hv-modal-overlay {
      position: absolute;
      inset: 0;
      z-index: 40;
      display: flex;
      align-items: flex-end;
      justify-content: center;
      background: rgba(18, 20, 28, 0.42);
      animation: hvFade var(--motion-fast) ease-out;
    }
    .hv-modal-overlay[hidden] { display: none; }
    .hv-modal {
      width: 100%;
      /* Fixed height (sized for the tallest form) so switching platform doesn't
         resize the sheet — the body just scrolls when content overflows. */
      height: min(560px, 92%);
      display: flex;
      flex-direction: column;
      background: var(--color-surface);
      border: 1px solid var(--color-border);
      border-bottom: 0;
      border-top-left-radius: 18px;
      border-top-right-radius: 18px;
      box-shadow: var(--shadow-pop);
      animation: hvSheetUp 0.24s cubic-bezier(0.2, 0.8, 0.2, 1);
    }
    .hv-modal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 14px 11px;
      border-bottom: 1px solid var(--color-border);
      flex-shrink: 0;
    }
    .hv-modal-title { font-size: 15px; font-weight: 700; color: var(--color-ink); }
    .hv-modal-close {
      display: inline-flex;
      padding: 5px;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--color-ink-faint);
      cursor: pointer;
      transition: color var(--motion-fast), background var(--motion-fast);
    }
    .hv-modal-close:hover { color: var(--color-ink); background: var(--color-surface-2); }
    .hv-modal-body {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .hv-modal-actions {
      flex-shrink: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px 14px 14px;
      border-top: 1px solid var(--color-border);
    }
    .hv-modal-actions .btn {
      width: 100%;
      padding: 11px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
    }
    @keyframes hvFade { from { opacity: 0; } to { opacity: 1; } }
    @keyframes hvSheetUp { from { transform: translateY(18px); } to { transform: translateY(0); } }
    /* Inside the modal the sheet IS the card, so flatten the form's own card. */
    .hv-modal .hv-new-form { padding: 0; background: transparent; border: 0; gap: 14px; }

    /* ---- Search plan (approval step) ---- */
    .hv-plan { display: flex; flex-direction: column; gap: 8px; }
    .hv-plan-intro { font-size: 13px; font-weight: 600; color: var(--color-ink); margin: 0; line-height: 1.4; }
    .hv-plan-list { display: flex; flex-direction: column; gap: 7px; margin: 2px 0; }
    .hv-plan-row { display: flex; align-items: center; gap: 7px; }
    .hv-plan-input { flex: 1; min-width: 0; }
    .hv-plan-url {
      flex: 1; min-width: 0;
      padding: 8px 11px;
      background: var(--color-surface-2);
      border: 1px solid var(--color-border);
      border-radius: var(--radius-input);
      font-family: var(--font-mono); font-size: 11.5px; word-break: break-all; color: var(--color-ink-dim);
    }
    .hv-plan-rm {
      flex-shrink: 0; width: 30px; height: 30px; padding: 0;
      display: inline-flex; align-items: center; justify-content: center;
      border: 1px solid transparent; border-radius: var(--radius-input); background: transparent;
      color: var(--color-ink-faint); font-size: 18px; line-height: 1; cursor: pointer;
      transition: color var(--motion-fast), background var(--motion-fast);
    }
    .hv-plan-rm:hover { color: var(--color-danger); background: var(--color-surface-3); }
    .hv-plan-add {
      align-self: flex-start;
      display: inline-flex; align-items: center; gap: 6px;
      margin-top: 2px; padding: 7px 11px;
      border: 1px dashed var(--color-border); border-radius: var(--radius-input);
      background: transparent; color: var(--color-ink-dim);
      font-size: 12px; font-weight: 600; cursor: pointer;
      transition: color var(--motion-fast), border-color var(--motion-fast), background var(--motion-fast);
    }
    .hv-plan-add:hover { color: var(--color-ink); border-color: var(--color-ink-faint); background: var(--color-surface-2); }
    .hv-body {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 14px 12px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    /* ---- Section labels ---- */
    .hv-section-label {
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--color-ink-faint);
      margin-bottom: 8px;
    }

    /* ---- New-search composer ---- */
    .hv-new-form {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 12px;
      background: var(--color-surface-2);
      border-radius: var(--radius-card);
      border: 1px solid var(--color-border);
    }
    .hv-field { display: flex; flex-direction: column; gap: 5px; }
    .hv-label {
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--color-ink-faint);
    }
    .hv-hint-inline {
      font-size: 10px;
      font-weight: 400;
      text-transform: none;
      letter-spacing: 0;
      color: var(--color-ink-faint);
    }
    .hv-hint {
      font-size: 11.5px;
      color: var(--color-ink-faint);
      margin: 0 0 4px;
      line-height: 1.4;
    }
    .hv-goal-input { min-height: 56px; }

    /* ---- Segmented control ---- */
    .hv-seg {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 0;
      border: 1px solid var(--color-border-bright);
      border-radius: var(--radius-input);
      overflow: hidden;
      background: var(--color-surface);
    }
    .hv-seg-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 8px 6px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      color: var(--color-ink-dim);
      background: transparent;
      border: 0;
      border-right: 1px solid var(--color-border);
      cursor: pointer;
      transition: background var(--motion-fast), color var(--motion-fast);
    }
    .hv-seg-btn:last-child { border-right: 0; }
    .hv-seg-btn:hover { background: var(--color-surface-2); color: var(--color-ink); }
    .hv-seg-btn.hv-seg-active {
      background: var(--color-surface-3);
      color: var(--color-ink);
      font-weight: 600;
      box-shadow: inset 0 0 0 1.5px var(--color-border-bright);
    }

    /* ---- URL list ---- */
    .hv-url-row {
      display: flex;
      gap: 6px;
      align-items: stretch;
      margin-bottom: 6px;
    }
    .hv-url-row .input { flex: 1; }
    .hv-url-rm {
      flex-shrink: 0;
      padding: 0 10px;
      border-radius: var(--radius-input);
      font-size: 16px;
      line-height: 1;
      color: var(--color-ink-faint);
      background: var(--color-surface);
      border: 1px solid var(--color-border-bright);
      cursor: pointer;
      transition: color var(--motion-fast), background var(--motion-fast);
    }
    .hv-url-rm:hover { color: var(--color-danger); background: var(--color-surface-2); }
    .hv-add-url-btn {
      margin-top: 2px;
      font-size: 12px;
      padding: 7px 12px;
      align-self: flex-start;
    }

    /* ---- Actions ---- */
    .hv-actions { display: flex; flex-direction: column; gap: 7px; }
    .hv-run-btn {
      width: 100%;
      padding: 12px;
      font-size: 14px;
    }
    .hv-actions-row {
      display: flex;
      gap: 7px;
    }
    .hv-actions-row .btn { flex: 1; }
    .hv-stop-btn {
      color: var(--color-danger);
      border-color: rgba(214, 69, 63, 0.35);
    }
    .hv-stop-btn:not(:disabled):hover {
      background: rgba(214, 69, 63, 0.08);
    }

    /* ---- Status / review ---- */
    .hv-status {
      font-size: 12.5px;
      color: var(--color-ink-dim);
      line-height: 1.4;
      padding: 9px 12px;
      border-radius: var(--radius-input);
      background: var(--color-surface);
      border: 1px solid var(--color-border);
    }
    .hv-review-link {
      display: block;
      width: 100%;
      text-align: left;
      background: transparent;
      border: 0;
      padding: 0;
      cursor: pointer;
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 600;
      color: var(--color-info, var(--color-indigo));
    }
    .hv-review-link:hover { text-decoration: underline; }

    /* ---- Recent list ---- */
    .hv-recent { display: flex; flex-direction: column; gap: 6px; }
    .hv-recent-row {
      display: flex;
      align-items: center;
      gap: 9px;
      width: 100%;
      padding: 10px 12px;
      border-radius: var(--radius-input);
      border: 1px solid var(--color-border);
      background: var(--color-surface);
      color: var(--color-ink);
      font-family: inherit;
      cursor: pointer;
      text-align: left;
      transition: background var(--motion-fast), border-color var(--motion-fast);
    }
    .hv-recent-row:hover {
      background: var(--color-surface-2);
      border-color: var(--color-border-bright);
    }
    .hv-card-icon { flex-shrink: 0; }
    .hv-recent-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .hv-recent-name {
      font-size: 13px;
      font-weight: 600;
      color: var(--color-ink);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .hv-recent-meta { font-size: 11px; color: var(--color-ink-faint); }
    .hv-recent-done {
      flex-shrink: 0;
      font-size: 11px;
      font-weight: 600;
      color: var(--color-live, var(--color-green));
      background: var(--tint-green, rgba(52,179,87,.14));
      padding: 3px 9px;
      border-radius: var(--radius-pill);
    }

    /* ---- Progress strip (pinned bottom) ---- */
    .hv-progress-shell {
      flex-shrink: 0;
      border-top: 1px solid var(--color-border);
      background: var(--color-surface-2);
      padding: 10px 12px;
    }
    .hv-progress-track {
      height: 3px;
      border-radius: 99px;
      background: var(--color-border-bright);
      overflow: hidden;
      margin-bottom: 8px;
    }
    .hv-progress-bar {
      height: 100%;
      border-radius: 99px;
      background: var(--color-accent);
      transition: width 0.4s ease, opacity 0.2s;
    }
    .hv-run-status-row {
      display: flex;
      align-items: center;
      gap: 7px;
    }
    .hv-run-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--color-live, var(--color-green));
      flex-shrink: 0;
      animation: hv-pulse 1.4s ease-in-out infinite;
    }
    .hv-run-dot.done { background: var(--color-live, var(--color-green)); animation: none; }
    .hv-run-dot.err { background: var(--color-danger, var(--color-red)); animation: none; }
    @keyframes hv-pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.3; }
    }
    .hv-run-text {
      flex: 1;
      min-width: 0;
      font-size: 12px;
      font-weight: 500;
      color: var(--color-ink);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    /* On a finished run the summary is the point — let it wrap in full. */
    .hv-progress-shell.hv-final .hv-run-text { white-space: normal; overflow: visible; }
    .hv-progress-shell.hv-final .hv-run-status-row { align-items: flex-start; }
    .hv-run-count {
      font-size: 11px;
      font-weight: 600;
      color: var(--color-live, var(--color-green));
      flex-shrink: 0;
    }
    .hv-crm-sync {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 6px;
      font-size: 11px;
      color: var(--color-ink-dim);
    }
    .hv-crm-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
      animation: hv-pulse 1.4s ease-in-out infinite;
    }
    .hv-crm-dot.done { animation: none; } /* steady once the run is over */
    .hv-dismiss-btn {
      border-color: transparent;
      background: transparent;
      color: var(--color-ink-dim);
    }
    .hv-dismiss-btn:hover { color: var(--color-ink); background: var(--color-surface-2); }
    .hv-status-history {
      margin-top: 6px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .hv-history-row {
      font-size: 11px;
      color: var(--color-ink-faint);
      padding: 1px 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .hv-history-row:last-child {
      color: var(--color-ink-dim);
      font-weight: 500;
    }

    /* ---- Spinner ---- */
    .hv-spin {
      display: inline-block;
      width: 12px; height: 12px;
      border: 2px solid currentColor;
      border-top-color: transparent;
      border-radius: 50%;
      animation: hv-spin 0.7s linear infinite;
      flex-shrink: 0;
    }
    @keyframes hv-spin { to { transform: rotate(360deg); } }

    /* ---- Shake animation for invalid inputs ---- */
    @keyframes hv-shake {
      10%, 90% { transform: translateX(-1px); }
      20%, 80% { transform: translateX(2px); }
      30%, 50%, 70% { transform: translateX(-4px); }
      40%, 60% { transform: translateX(4px); }
    }
    .hv-shake {
      animation: hv-shake 0.4s cubic-bezier(0.36, 0.07, 0.19, 0.97);
      border-color: var(--color-danger) !important;
      box-shadow: 0 0 0 3px rgba(214, 69, 63, 0.22) !important;
    }
  `;

  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}
