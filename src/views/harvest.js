// ============================================================================
// Apex Sales — Harvest view
// Port of popup-original.js logic into the side-panel view contract.
//
// PORTED VERBATIM (behaviour-preserving):
//   loadSearches, createSearch, resolveSearch, setType, getTargetUrls,
//   addTargetRow, saveDraft/restoreDraft, harvest handler (HARVEST message),
//   run handler (RUN_AUTONOMOUS message), stop handler, startPoller/applyRunStatus.
//
// NEW / ELEVATED DOM:
//   - Search cards list instead of <select> (GET /api/capture/searches)
//   - Platform segmented control with real brand SVGs (from popup-original.html)
//   - Roomier goal/keywords inputs using shared.css .input
//   - Structured progress bar derived from runStatus.text "Target X/Y" parsing
//   - Rolling status-line history (in-view, no navigator changes)
//   - toast("N leads captured") on done, review link
//   - Auth 401/403 → showReconnect()
//
// Conforms to view contract: export mount(rootEl) + onShow().
// Uses helpers from panel.js: getCfg, toast, showReconnect, showView.
// Sends the same messages as popup-original: RUN_AUTONOMOUS, SEND_CAPTURE, HARVEST.
// ============================================================================

import { getCfg, toast, showReconnect, showView } from "../panel.js";
import { burst } from "../lib/confetti.js";

// ---------------------------------------------------------------------------
// Module-level state
// ---------------------------------------------------------------------------

/** The currently selected search id, or "__new__", or "". */
let selectedSearchId = "";

/** The current channel: "search" (public/server) | "extension" (behind-login). */
let currentChannel = "extension";

/** The current platform for extension searches: "linkedin" | "facebook". */
let currentPlatform = "linkedin";

/** Interval id for the progress poller. */
let pollId = null;

/** Buffer of live status strings seen during a run. */
let statusHistory = [];

/** Whether a run is currently in progress in the UI. */
let runActive = false;

/** Cached element refs — populated in mount(). */
let els = null;

// ---------------------------------------------------------------------------
// mount() — build the UI once
// ---------------------------------------------------------------------------

export function mount(rootEl) {
  injectStyles();

  rootEl.innerHTML = `
    <div class="hv">

      <!-- Scrollable content area -->
      <div class="hv-body" id="hvBody">

        <!-- Search card picker -->
        <section class="hv-section">
          <div class="hv-section-label">Search</div>
          <div class="hv-search-cards" id="hvSearchCards">
            <div class="hv-card hv-card-loading" id="hvCardsLoading">
              <span class="hv-spin"></span> Loading searches…
            </div>
          </div>
        </section>

        <!-- New-search form (shown when "__new__" card is selected) -->
        <div class="hv-new-form" id="hvNewForm" style="display:none">

          <!-- Goal -->
          <div class="hv-field">
            <label class="hv-label" for="hvGoal">Who you're looking for</label>
            <textarea
              id="hvGoal"
              class="input hv-goal-input"
              rows="2"
              placeholder="e.g. people looking for a condo in Austin"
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
              placeholder="looking for a condo, need a realtor"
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

        <!-- Actions -->
        <div class="hv-actions">
          <button id="hvRun" class="btn btn-accent hv-run-btn" type="button">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
            Run auto-harvest
          </button>
          <div class="hv-actions-row">
            <button id="hvStop" class="btn hv-stop-btn" type="button" style="display:none">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
              Stop
            </button>
            <button id="hvHarvest" class="btn" type="button">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>
              Harvest this page
            </button>
          </div>
        </div>

        <!-- Status / errors -->
        <div id="hvStatus" class="hv-status" role="status" aria-live="polite" style="display:none"></div>

        <!-- Review link (shown after run completes with stored > 0) -->
        <a id="hvReviewLink" class="hv-review-link" href="#" target="_blank" rel="noreferrer" style="display:none"></a>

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
        </div>
        <div class="hv-status-history" id="hvStatusHistory"></div>
      </div>

    </div><!-- /.hv -->
  `;

  els = {
    body: rootEl.querySelector("#hvBody"),
    searchCards: rootEl.querySelector("#hvSearchCards"),
    cardsLoading: rootEl.querySelector("#hvCardsLoading"),
    newForm: rootEl.querySelector("#hvNewForm"),
    goal: rootEl.querySelector("#hvGoal"),
    keywords: rootEl.querySelector("#hvKeywords"),
    targetsRow: rootEl.querySelector("#hvTargetsRow"),
    targetList: rootEl.querySelector("#hvTargetList"),
    addTarget: rootEl.querySelector("#hvAddTarget"),
    run: rootEl.querySelector("#hvRun"),
    stop: rootEl.querySelector("#hvStop"),
    harvest: rootEl.querySelector("#hvHarvest"),
    statusEl: rootEl.querySelector("#hvStatus"),
    reviewLink: rootEl.querySelector("#hvReviewLink"),
    progressShell: rootEl.querySelector("#hvProgressShell"),
    progressBar: rootEl.querySelector("#hvProgressBar"),
    runDot: rootEl.querySelector("#hvRunDot"),
    runText: rootEl.querySelector("#hvRunText"),
    runCount: rootEl.querySelector("#hvRunCount"),
    statusHistory: rootEl.querySelector("#hvStatusHistory"),
  };

  // Wire segmented control
  rootEl.querySelectorAll(".hv-seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => setType(btn.dataset.type));
  });

  // Facebook URL list: start with one empty row
  addTargetRow();
  els.addTarget.addEventListener("click", () => addTargetRow().focus());

  // Draft persistence: bubble input events up from the new-form
  els.newForm.addEventListener("input", saveDraft);

  // Enter from goal/keywords fires run
  [els.goal, els.keywords].forEach((el) => {
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); els.run.click(); }
    });
  });

  // Action buttons
  els.run.addEventListener("click", onRun);
  els.harvest.addEventListener("click", onHarvest);
  els.stop.addEventListener("click", onStop);
}

// ---------------------------------------------------------------------------
// onShow() — called every time the view is activated
// ---------------------------------------------------------------------------

export async function onShow() {
  await loadSearches();
  await restoreDraft();

  // If a run is in progress (view reopened mid-run), reflect busy state + poll.
  const { runStatus } = await chrome.storage.local.get("runStatus");
  if (runStatus && !runStatus.done && runStatus.text) {
    setRunActive(true);
    startPoller();
  } else if (runStatus?.done && runStatus.stored > 0) {
    const { salesUrl } = await getCfg();
    showReview(salesUrl, runStatus.stored);
  }
  applyRunStatus(runStatus);
}

// ---------------------------------------------------------------------------
// loadSearches — fetch searches list and render cards
// (Ported from popup-original.js loadSearches, adapted for card UI)
// ---------------------------------------------------------------------------

async function loadSearches() {
  const { salesUrl, ingestKey } = await getCfg();

  // Show loading state
  if (els.searchCards) {
    els.searchCards.innerHTML = `<div class="hv-card hv-card-loading"><span class="hv-spin"></span> Loading…</div>`;
  }

  if (!salesUrl || !ingestKey) {
    renderSearchCards([], { error: "Configure settings first." });
    showReconnect("Connect to SalesOS to start harvesting");
    showView("settings");
    return;
  }

  try {
    const res = await fetch(`${salesUrl}/api/capture/searches`, {
      headers: { "x-tarsi-key": ingestKey },
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        showReconnect("Re-connect to load your searches");
      }
      renderSearchCards([], { error: data?.error || `Auth failed (${res.status})` });
      return;
    }

    const items = data?.searches || [];
    renderSearchCards(items);

    // Auto-select "__new__" if no searches yet
    if (!items.length) {
      selectSearch("__new__");
    }
  } catch {
    renderSearchCards([], { error: "Could not reach SalesOS." });
    showReconnect();
  }
}

// ---------------------------------------------------------------------------
// renderSearchCards — builds card list from fetched searches
// ---------------------------------------------------------------------------

function renderSearchCards(searches, opts = {}) {
  if (!els) return;
  els.searchCards.innerHTML = "";

  if (opts.error) {
    const msg = document.createElement("div");
    msg.className = "hv-card hv-card-error";
    msg.textContent = opts.error;
    els.searchCards.appendChild(msg);
    // Still show the "new search" card so user can create one
  }

  // "＋ New search" card — always present
  const newCard = makeSearchCard("__new__", "＋ New search", "", "");
  els.searchCards.appendChild(newCard);

  for (const s of searches) {
    const card = makeSearchCard(
      s.id,
      s.goal,
      s.platform || "",
      s.channel || "extension",
    );
    els.searchCards.appendChild(card);
  }

  // Re-apply selection (persist whichever was previously selected if still present)
  const cards = els.searchCards.querySelectorAll(".hv-search-card");
  let reselected = false;
  cards.forEach((c) => {
    if (c.dataset.id === selectedSearchId) {
      c.classList.add("hv-search-card--active");
      reselected = true;
    }
  });
  if (!reselected) {
    // Default: first card ("__new__" or the first search)
    selectSearch(cards[0]?.dataset.id || "__new__");
  }
}

function makeSearchCard(id, label, platform, channel) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "hv-search-card";
  card.dataset.id = id;
  card.dataset.platform = platform;
  card.dataset.channel = channel;

  if (id === "__new__") {
    card.innerHTML = `<span class="hv-card-new-icon">＋</span><span class="hv-card-label">New search</span>`;
  } else {
    const icon = platformIcon(platform);
    card.innerHTML = `${icon}<span class="hv-card-label"></span>`;
    card.querySelector(".hv-card-label").textContent = label;
  }

  card.addEventListener("click", () => selectSearch(id));
  return card;
}

function platformIcon(platform) {
  if (platform === "linkedin") {
    return `<svg class="hv-card-icon" width="14" height="14" viewBox="0 0 24 24" fill="#0A66C2" aria-hidden="true"><path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 01-2.063-2.065 2.064 2.064 0 112.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>`;
  }
  if (platform === "facebook") {
    return `<svg class="hv-card-icon" width="14" height="14" viewBox="0 0 24 24" fill="#0866FF" aria-hidden="true"><path d="M9.101 23.691v-7.98H6.627v-3.667h2.474v-1.58c0-4.085 1.848-5.978 5.858-5.978.401 0 .955.042 1.468.103a8.68 8.68 0 0 1 1.141.195v3.325a8.623 8.623 0 0 0-.653-.036 26.805 26.805 0 0 0-.733-.009c-.707 0-1.259.096-1.675.309a1.686 1.686 0 0 0-.679.622c-.258.42-.374.995-.374 1.752v1.297h3.919l-.386 2.103-.287 1.564h-3.246v8.245C19.396 23.238 24 18.179 24 12.044c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.628 3.874 10.35 9.101 11.647Z"/></svg>`;
  }
  // public / globe
  return `<svg class="hv-card-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>`;
}

function selectSearch(id) {
  selectedSearchId = id;

  // Persist top-level so Leads view can read it (only real search ids, not "__new__")
  if (id && id !== "__new__") {
    chrome.storage.local.set({ selectedSearchId: id });
  }

  // Update card active state
  if (els) {
    els.searchCards.querySelectorAll(".hv-search-card").forEach((c) => {
      c.classList.toggle("hv-search-card--active", c.dataset.id === id);
    });

    // Show/hide new-search form
    const showNew = id === "__new__";
    els.newForm.style.display = showNew ? "" : "none";

    // Update run button label based on channel
    updateRunLabel();
    saveDraft();
  }
}

// ---------------------------------------------------------------------------
// setType — 3-way platform picker: "public" | "linkedin" | "facebook"
// (Ported verbatim from popup-original.js setType)
// ---------------------------------------------------------------------------

function setType(value) {
  if (!els) return;

  // Update segmented control visual state
  els.newForm.querySelectorAll(".hv-seg-btn").forEach((btn) => {
    const on = btn.dataset.type === value;
    btn.classList.toggle("hv-seg-active", on);
    btn.setAttribute("aria-pressed", String(on));
  });

  if (value === "public") {
    currentChannel = "search";
    els.targetsRow.style.display = "none";
  } else {
    currentChannel = "extension";
    currentPlatform = value; // "linkedin" | "facebook"
    els.targetsRow.style.display = value === "facebook" ? "" : "none";
  }

  updateRunLabel();
  saveDraft();
}

// Update the run button label and harvest button visibility
function updateRunLabel() {
  if (!els) return;
  if (els.run.disabled && runActive) return; // don't clobber busy spinner

  // Determine channel for the selected search
  let isPublic = false;
  if (selectedSearchId === "__new__") {
    isPublic = currentChannel === "search";
  } else {
    const activeCard = els.searchCards?.querySelector(".hv-search-card--active");
    isPublic = activeCard?.dataset.channel === "search";
  }

  const svgPlay = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>`;
  els.run.innerHTML = `${svgPlay} ${isPublic ? "Create &amp; run" : "Run auto-harvest"}`;
  els.harvest.style.display = isPublic ? "none" : "";
}

// ---------------------------------------------------------------------------
// Facebook target URL list
// (Ported verbatim from popup-original.js addTargetRow / getTargetUrls)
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
// Draft persistence
// (Ported verbatim from popup-original.js saveDraft / restoreDraft)
// ---------------------------------------------------------------------------

function selectedType() {
  if (!els) return "linkedin";
  const active = els.newForm?.querySelector(".hv-seg-btn.hv-seg-active");
  return active?.dataset.type || "linkedin";
}

function saveDraft() {
  try {
    chrome.storage.local.set({
      draft: {
        searchId: selectedSearchId,
        type: selectedType(),
        goal: els?.goal?.value || "",
        keywords: els?.keywords?.value || "",
        targetUrls: getTargetUrls(),
      },
    });
  } catch { /* ignore */ }
}

async function restoreDraft() {
  try {
    const { draft } = await chrome.storage.local.get("draft");
    if (!draft) return;
    if (draft.type) setType(draft.type);
    if (draft.goal && els?.goal) els.goal.value = draft.goal;
    if (draft.keywords && els?.keywords) els.keywords.value = draft.keywords;
    if (Array.isArray(draft.targetUrls) && draft.targetUrls.length) {
      if (els?.targetList) els.targetList.innerHTML = "";
      draft.targetUrls.forEach((u) => addTargetRow(u));
    }
    // Restore search card selection if the card still exists
    if (draft.searchId) {
      const match = els?.searchCards?.querySelector(`[data-id="${CSS.escape(draft.searchId)}"]`);
      if (match) selectSearch(draft.searchId);
    }
    updateRunLabel();
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// createSearch — POST to /api/capture/searches
// (Ported verbatim from popup-original.js createSearch)
// ---------------------------------------------------------------------------

function splitComma(s) {
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}

async function createSearch() {
  const goal = els?.goal?.value?.trim() || "";
  if (!goal) {
    showStatus("Add a goal — describe who you're looking for.");
    shake(els.goal);
    return null;
  }
  const { salesUrl, ingestKey } = await getCfg();
  if (!salesUrl || !ingestKey) {
    showStatus("Add your SalesOS URL + ingest key in Settings first.");
    showReconnect();
    showView("settings");
    return null;
  }
  try {
    const channel = currentChannel; // "search" | "extension"
    const body = {
      goal,
      channel,
      keywords: splitComma(els.keywords?.value || ""),
      targetUrls: getTargetUrls(),
    };
    if (channel === "extension") {
      body.platform = currentPlatform;
    } else {
      body.sources = ["web"];
    }
    const res = await fetch(`${salesUrl}/api/capture/searches`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tarsi-key": ingestKey },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showStatus(data?.error || `Could not create search (${res.status})`);
      return null;
    }
    await chrome.storage.local.remove("draft");
    return data; // { id, goal, channel, platform?, keywords, targetUrls, ... }
  } catch {
    showStatus("Could not reach SalesOS.");
    return null;
  }
}

// ---------------------------------------------------------------------------
// resolveSearch — get the search object for the selected search or create a new one
// (Ported verbatim from popup-original.js resolveSearch)
// ---------------------------------------------------------------------------

async function resolveSearch() {
  if (selectedSearchId === "__new__") return await createSearch();
  if (!selectedSearchId) {
    showStatus('Pick a search, or choose “+ New search”.');
    return null;
  }
  const { salesUrl, ingestKey } = await getCfg();
  try {
    const res = await fetch(`${salesUrl}/api/capture/searches`, {
      headers: { "x-tarsi-key": ingestKey },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showStatus(data?.error || `Could not load search (${res.status})`);
      return null;
    }
    const found = (data.searches || []).find((s) => s.id === selectedSearchId);
    if (!found) { showStatus("Could not load that search."); return null; }
    return found;
  } catch {
    showStatus("Could not reach SalesOS.");
    return null;
  }
}

// ---------------------------------------------------------------------------
// onHarvest — HARVEST the current tab's page content
// (Ported verbatim from popup-original.js $("harvest").click handler)
// ---------------------------------------------------------------------------

async function onHarvest() {
  hideReview();
  const search = await resolveSearch();
  if (!search) return;
  if (search.channel === "search") {
    showStatus("This is a public (server-run) search — no page to harvest.");
    return;
  }
  const missionId = search.id;
  // Persist real search id top-level so the Leads view can read it
  chrome.storage.local.set({ selectedSearchId: search.id });
  const { salesUrl } = await getCfg();

  setBusy(els.harvest, "Harvesting…");
  els.run.disabled = true;

  const finish = () => {
    clearBusy(els.harvest);
    els.run.disabled = false;
  };

  showStatus("Harvesting… scroll happens on the page.");

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["src/content.js"] });
  } catch { /* already injected */ }

  chrome.tabs.sendMessage(tab.id, { type: "HARVEST", opts: { maxPosts: 40, maxScrolls: 12 } }, (harvest) => {
    if (chrome.runtime.lastError || !harvest) {
      showStatus("Open a LinkedIn/Facebook page and try again.");
      finish();
      return;
    }
    if (harvest.error) {
      showStatus(harvest.error);
      finish();
      return;
    }
    const platform = harvest.platform || search.platform;
    showStatus(`Found ${harvest.posts.length} posts — sending…`);
    chrome.runtime.sendMessage(
      { type: "SEND_CAPTURE", missionId, platform, context: harvest.context, posts: harvest.posts },
      (res) => {
        finish();
        if (!res || res.error) { showStatus(res?.error || "Send failed."); return; }
        showStatus(`Done: ${res.stored} stored, ${res.skipped} skipped.`);
        if (res.stored > 0) {
          maybeFirstLeadConfetti();
          showReview(salesUrl, res.stored);
        }
      },
    );
  });
}

// ---------------------------------------------------------------------------
// onRun — RUN_AUTONOMOUS the extension search
// (Ported verbatim from popup-original.js $("run").click handler)
// ---------------------------------------------------------------------------

async function onRun() {
  hideReview();
  const search = await resolveSearch();
  if (!search) return;

  // Persist real search id top-level so the Leads view can read it
  chrome.storage.local.set({ selectedSearchId: search.id });

  if (search.channel === "search") {
    // Public search: server-run — creation already triggered the run.
    showStatus("Search running on SalesOS — leads will appear shortly.");
    return;
  }

  statusHistory = [];
  renderStatusHistory();

  await chrome.storage.local.set({ runStatus: { text: "Starting autonomous run…", done: false }, runCancel: false });
  setRunActive(true);
  startPoller();

  chrome.runtime.sendMessage({ type: "RUN_AUTONOMOUS", search }, (ack) => {
    void chrome.runtime.lastError;
    if (!ack || ack.error) {
      setRunText(ack?.error || "Could not start.");
      setRunActive(false);
    }
  });
}

// ---------------------------------------------------------------------------
// onStop — cancel the autonomous run
// (Ported verbatim from popup-original.js $("stop").click handler)
// ---------------------------------------------------------------------------

async function onStop() {
  await chrome.storage.local.set({ runCancel: true });
  if (els?.stop) els.stop.disabled = true;
  setRunText("Stopping after this page…");
}

// ---------------------------------------------------------------------------
// Progress bar + status poller
// (Ported from popup-original.js startPoller/applyRunStatus; elevated with bar)
// ---------------------------------------------------------------------------

/**
 * Parse "Target X/Y" from the runStatus text to derive a progress percentage.
 * Returns a number 0–100 or null if not parseable.
 */
function parseProgress(text) {
  if (!text) return null;
  const m = text.match(/Target\s+(\d+)\s*\/\s*(\d+)/i);
  if (!m) return null;
  const x = parseInt(m[1], 10);
  const y = parseInt(m[2], 10);
  if (!y) return null;
  return Math.min(100, Math.round((x / y) * 100));
}

function applyRunStatus(rs) {
  if (!els) return;
  if (!rs?.text) {
    setRunText("");
    setProgress(null);
    return;
  }

  setRunText(rs.text, rs.done ? (rs.error || rs.stopped ? "err" : "done") : "");

  // Progress bar
  if (!rs.done) {
    const pct = parseProgress(rs.text);
    setProgress(pct);
  }

  // Stored count badge
  if (els.runCount) {
    els.runCount.textContent = rs.stored > 0 ? `${rs.stored} stored` : "";
  }

  // Append to status history if not already the last entry
  if (rs.text && !rs.done) {
    const last = statusHistory[statusHistory.length - 1];
    if (last !== rs.text) {
      statusHistory.push(rs.text);
      if (statusHistory.length > 20) statusHistory.shift();
      renderStatusHistory();
    }
  }
}

function setRunText(text, modifier = "") {
  if (!els) return;
  if (els.runText) els.runText.textContent = text || "";
  if (els.runDot) {
    els.runDot.className = "hv-run-dot" + (modifier === "err" ? " err" : modifier === "done" ? " done" : "");
  }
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

function renderStatusHistory() {
  if (!els?.statusHistory) return;
  els.statusHistory.innerHTML = "";
  // Show last 5 entries (oldest at top, most recent at bottom)
  const recent = statusHistory.slice(-5);
  for (const t of recent) {
    const row = document.createElement("div");
    row.className = "hv-history-row";
    row.textContent = t;
    els.statusHistory.appendChild(row);
  }
}

function startPoller() {
  if (pollId) clearInterval(pollId);
  pollId = setInterval(async () => {
    const { runStatus } = await chrome.storage.local.get("runStatus");
    applyRunStatus(runStatus);
    if (runStatus?.done) {
      clearInterval(pollId);
      pollId = null;
      setRunActive(false);
      if (runStatus.stopped || runStatus.error) {
        setProgress(null);
      } else {
        setProgress(100);
      }
      if (runStatus.stored > 0) {
        const { salesUrl } = await getCfg();
        await maybeFirstLeadConfetti();
        toast(`${runStatus.stored} lead${runStatus.stored === 1 ? "" : "s"} captured`, "ok");
        showReview(salesUrl, runStatus.stored);
      }
    }
  }, 1000);
}

// ---------------------------------------------------------------------------
// Run busy state helpers
// ---------------------------------------------------------------------------

function setRunActive(active) {
  runActive = active;
  if (!els) return;
  if (active) {
    setBusy(els.run, "Running…");
    // Neutralize the disabled Run button so the accent is carried only by the
    // rail border + progress bar during a run (no triple-yellow surfaces).
    els.run.classList.remove("btn-accent");
    els.harvest.disabled = true;
    els.stop.style.display = "";
    els.stop.disabled = false;
    els.progressShell.style.display = "";
    setProgress(null); // indeterminate until first "Target X/Y"
    els.progressBar.style.opacity = "0.4";
  } else {
    clearBusy(els.run);
    els.run.classList.add("btn-accent");
    els.harvest.disabled = false;
    els.stop.style.display = "none";
    els.stop.disabled = false;
    updateRunLabel();
  }
}

// ---------------------------------------------------------------------------
// Status / review helpers
// ---------------------------------------------------------------------------

function showStatus(msg) {
  if (!els?.statusEl) return;
  els.statusEl.textContent = msg;
  els.statusEl.style.display = msg ? "" : "none";
}

function showReview(salesUrl, count) {
  if (!salesUrl || !count || !els?.reviewLink) return;
  els.reviewLink.href = `${salesUrl}/missions`;
  els.reviewLink.textContent = `Review ${count} new ${count === 1 ? "lead" : "leads"} in SalesOS →`;
  els.reviewLink.style.display = "";
}

function hideReview() {
  if (els?.reviewLink) els.reviewLink.style.display = "none";
}

/**
 * Fire first-lead confetti + toast exactly once (guarded by chrome.storage flag).
 * Checks the `confettiShown` flag; if not set, fires burst() + "🎉 First lead captured!"
 * toast and sets the flag so it never repeats.
 */
async function maybeFirstLeadConfetti() {
  const { confettiShown } = await chrome.storage.local.get("confettiShown");
  if (confettiShown) return;
  await chrome.storage.local.set({ confettiShown: true });
  burst();
  toast("🎉 First lead captured!", "ok");
}

// ---------------------------------------------------------------------------
// Busy / shake helpers (ported from popup-original.js)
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
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }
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
    .hv-section {}
    .hv-section-label {
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--color-ink-faint);
      margin-bottom: 8px;
    }

    /* ---- Search cards ---- */
    .hv-search-cards {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .hv-search-card {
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
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      text-align: left;
      transition: background var(--motion-fast), border-color var(--motion-fast), box-shadow var(--motion-fast);
    }
    .hv-search-card:hover {
      background: var(--color-surface-2);
      border-color: var(--color-border-bright);
    }
    .hv-search-card--active {
      border-color: var(--color-ink);
      background: var(--color-surface-2);
      box-shadow: 0 0 0 2px rgba(19, 14, 48, 0.08);
    }
    .hv-card-label {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .hv-card-icon { flex-shrink: 0; }
    .hv-card-new-icon {
      font-size: 16px;
      font-weight: 400;
      color: var(--color-ink-faint);
      flex-shrink: 0;
      line-height: 1;
    }
    .hv-card-loading, .hv-card-error {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 12px;
      border-radius: var(--radius-input);
      font-size: 13px;
      color: var(--color-ink-faint);
      background: var(--color-surface-2);
      border: 1px dashed var(--color-border);
    }
    .hv-card-error { color: var(--color-danger); }

    /* ---- New-search form ---- */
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
      font-size: 12.5px;
      font-weight: 600;
      color: var(--color-info);
      text-decoration: none;
    }
    .hv-review-link:hover { text-decoration: underline; }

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
      background: var(--color-live);
      flex-shrink: 0;
      animation: hv-pulse 1.4s ease-in-out infinite;
    }
    .hv-run-dot.done { background: var(--color-live); animation: none; }
    .hv-run-dot.err { background: var(--color-danger); animation: none; }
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
    .hv-run-count {
      font-size: 11px;
      font-weight: 600;
      color: var(--color-live);
      flex-shrink: 0;
    }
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
