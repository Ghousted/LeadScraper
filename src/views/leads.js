// ============================================================================
// Apex Sales — Leads view
// Displays leads for the currently-selected harvest search.
//
// Data source: GET {salesUrl}/api/capture/leads?missionId=…
//   headers: x-tarsi-key
//   response: { leads: [{ id, name, source, fitScore, status, url, snippet, reasoning }] }
//
// Session grouping: the current load is treated as "This run"; any leads
// already in storage when the view was last loaded are "Earlier".
//
// Score rings (conic-gradient from shared.css .score-ring):
//   fitScore >= 80  → .hot  (green,  --color-live)
//   fitScore 60-79  → warm  (accent-dim, --color-accent-dim)
//   fitScore < 60   → cold  (ink-faint,  --color-ink-faint via .score-ring default)
//
// Per-lead actions:
//   [Open in SalesOS]  — chrome.tabs.create to lead.url or {salesUrl}/leads
//   [Ask AI]           — write chatPrefill to storage, showView("chat")
//   [Dismiss]          — add lead id to dismissedLeads set in storage
//
// Hover flyout: 400ms delay shows snippet/reasoning in a small popup.
//
// Loading: load-once on onShow() + Refresh button + skeleton cards.
// Auth 401/403 → showReconnect().
//
// Conforms to view contract: export mount(rootEl) + onShow().
// ============================================================================

import { getCfg, toast, showReconnect, showView } from "../panel.js";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** The search id whose leads are currently shown. */
let activeMissionId = null;

/** Whether a load is in progress. */
let loading = false;

/** Set of dismissed lead ids (persisted in storage). */
let dismissedIds = new Set();

/** ids of leads loaded in the current "this run" batch. */
let thisRunIds = new Set();

/** Timer for the hover flyout. */
let flyoutTimer = null;
let flyoutEl = null;

/** Cached element refs (populated in mount()). */
let els = null;

// ---------------------------------------------------------------------------
// mount() — build the UI once
// ---------------------------------------------------------------------------

export function mount(rootEl) {
  injectStyles();

  rootEl.innerHTML = `
    <div class="lv">
      <div class="lv-header">
        <span class="lv-title" id="lvTitle">Leads</span>
        <button class="btn btn-ghost lv-refresh" id="lvRefresh" title="Refresh leads" aria-label="Refresh leads" style="display:none">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="15" height="15"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10"/><path d="M20.49 15a9 9 0 0 1-14.85 3.36L1 14"/></svg>
          Refresh
        </button>
      </div>
      <div class="lv-body" id="lvBody"></div>
    </div>
  `;

  els = {
    title: rootEl.querySelector("#lvTitle"),
    refresh: rootEl.querySelector("#lvRefresh"),
    body: rootEl.querySelector("#lvBody"),
  };

  els.refresh.addEventListener("click", () => loadLeads(true));

  // Dismiss flyout on click-outside.
  document.addEventListener("click", dismissFlyout, true);
}

// ---------------------------------------------------------------------------
// onShow() — called each time the leads view is activated
// ---------------------------------------------------------------------------

export function onShow() {
  // Read the selected search id (harvest view persists it under "selectedSearchId").
  chrome.storage.local.get(["selectedSearchId", "dismissedLeads"]).then(({ selectedSearchId, dismissedLeads }) => {
    dismissedIds = new Set(Array.isArray(dismissedLeads) ? dismissedLeads : []);
    const newId = selectedSearchId || null;
    if (newId !== activeMissionId || !newId) {
      activeMissionId = newId;
      thisRunIds = new Set(); // new search — reset grouping
    }
    if (!activeMissionId) {
      renderEmpty();
      return;
    }
    loadLeads(false);
  });
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

async function loadLeads(isRefresh) {
  if (loading) return;
  if (!activeMissionId) { renderEmpty(); return; }

  loading = true;
  if (els) {
    els.refresh.style.display = "none";
    renderSkeletons();
  }

  const { salesUrl, ingestKey } = await getCfg();
  if (!salesUrl || !ingestKey) {
    loading = false;
    renderEmpty("Configure your SalesOS URL and key in Settings.");
    return;
  }

  // Re-check the active id hasn't changed while we were awaiting config.
  const missionId = activeMissionId;

  try {
    const res = await fetch(
      `${salesUrl}/api/capture/leads?missionId=${encodeURIComponent(missionId)}`,
      { headers: { "x-tarsi-key": ingestKey } },
    );

    if (res.status === 401 || res.status === 403) {
      loading = false;
      showReconnect("Reconnect to view leads");
      renderEmpty("Auth failed — reconnect to SalesOS.");
      return;
    }
    if (!res.ok) {
      loading = false;
      renderError(`Could not load leads (${res.status}).`);
      return;
    }

    const data = await res.json().catch(() => ({}));

    // Guard: don't render if the user switched away while fetching.
    if (missionId !== activeMissionId) { loading = false; return; }

    const leads = (data.leads || []).filter((l) => !dismissedIds.has(l.id));

    // Update "this run" tracking: mark all currently-loaded ids as new
    // only on first load (not refresh), so that re-fetches keep the grouping stable.
    if (!isRefresh) {
      thisRunIds = new Set(leads.map((l) => l.id));
    } else {
      // On refresh, any id we haven't seen before is "this run".
      leads.forEach((l) => { if (!thisRunIds.has(l.id)) thisRunIds.add(l.id); });
    }

    renderLeads(leads, salesUrl);
  } catch {
    if (missionId === activeMissionId) renderError("Couldn't reach SalesOS.");
  } finally {
    loading = false;
    if (els) els.refresh.style.display = "";
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderEmpty(msg) {
  if (!els) return;
  els.title.textContent = "Leads";
  els.refresh.style.display = "none";
  els.body.innerHTML = `<div class="lv-empty">${msg || "Run a harvest to see leads here"}</div>`;
}

function renderError(msg) {
  if (!els) return;
  els.title.textContent = "Leads";
  els.refresh.style.display = "";
  els.body.innerHTML = `<div class="lv-empty lv-error">${msg}</div>`;
}

function renderSkeletons() {
  if (!els) return;
  els.body.innerHTML = `
    <div class="lv-skeletons">
      ${[1, 2, 3].map(() => `
        <div class="lv-skel card">
          <div class="lv-skel-ring skel-pulse"></div>
          <div class="lv-skel-lines">
            <div class="lv-skel-name skel-pulse"></div>
            <div class="lv-skel-sub skel-pulse"></div>
          </div>
        </div>
      `).join("")}
    </div>
  `;
}

function renderLeads(leads, salesUrl) {
  if (!els) return;
  els.title.textContent = `Leads · ${leads.length}`;
  els.refresh.style.display = "";

  if (!leads.length) {
    els.body.innerHTML = `<div class="lv-empty">No leads yet — run a harvest to populate this search.</div>`;
    return;
  }

  // Split into "this run" vs "earlier".
  const thisRun = leads.filter((l) => thisRunIds.has(l.id));
  const earlier = leads.filter((l) => !thisRunIds.has(l.id));

  const frag = document.createDocumentFragment();

  if (thisRun.length) {
    frag.appendChild(buildGroup(`This run · ${thisRun.length}`, thisRun, salesUrl, true));
  }

  if (earlier.length) {
    const divider = document.createElement("div");
    divider.className = "lv-divider";
    divider.textContent = "Earlier";
    frag.appendChild(divider);
    frag.appendChild(buildGroup(null, earlier, salesUrl, false));
  }

  els.body.innerHTML = "";
  els.body.appendChild(frag);
}

// Build a collapsible group (label=null → no toggle header, just plain list).
function buildGroup(label, leads, salesUrl, expanded) {
  const wrap = document.createElement("div");
  wrap.className = "lv-group";

  if (label) {
    const hdr = document.createElement("button");
    hdr.type = "button";
    hdr.className = "lv-group-hdr";
    hdr.setAttribute("aria-expanded", String(expanded));

    const chevron = document.createElement("span");
    chevron.className = "lv-chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.textContent = expanded ? "▾" : "▸";

    const lbl = document.createElement("span");
    lbl.textContent = label;

    hdr.append(chevron, lbl);

    const body = document.createElement("div");
    body.className = "lv-group-body";
    if (!expanded) body.style.display = "none";

    hdr.addEventListener("click", () => {
      const open = hdr.getAttribute("aria-expanded") === "true";
      hdr.setAttribute("aria-expanded", String(!open));
      chevron.textContent = !open ? "▾" : "▸";
      body.style.display = !open ? "" : "none";
    });

    leads.forEach((lead) => body.appendChild(buildLeadCard(lead, salesUrl)));
    wrap.append(hdr, body);
  } else {
    leads.forEach((lead) => wrap.appendChild(buildLeadCard(lead, salesUrl)));
  }

  return wrap;
}

function ringClass(score) {
  if (score >= 80) return "hot";
  if (score >= 60) return "warm";
  return ""; // default (ink-faint via .score-ring base)
}

/** True when `url` is on the same origin as `base` (both must parse). */
function sameOrigin(url, base) {
  try {
    return new URL(url).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

/** Hostname (sans www.) for a url, or "" if it doesn't parse. */
function urlHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function buildLeadCard(lead, salesUrl) {
  const card = document.createElement("div");
  card.className = "lv-card card";
  card.dataset.leadId = lead.id;

  // Score ring (reuses .score-ring from shared.css).
  const initial = (lead.name || "?")[0].toUpperCase();
  const score = lead.fitScore ?? 0;
  const rc = ringClass(score);

  const ring = document.createElement("div");
  ring.className = `score-ring${rc ? " " + rc : ""}`;
  ring.style.setProperty("--score", String(score));
  ring.setAttribute("aria-label", `Fit score ${score}`);

  const val = document.createElement("span");
  val.className = "score-val";
  val.textContent = initial;
  ring.appendChild(val);

  // Main content column.
  const col = document.createElement("div");
  col.className = "lv-col";

  const row1 = document.createElement("div");
  row1.className = "lv-row1";

  const name = document.createElement("span");
  name.className = "lv-name";
  name.textContent = lead.name || "Unknown";
  row1.appendChild(name);

  if (lead.source) {
    const src = document.createElement("span");
    src.className = "chip lv-source";
    src.textContent = lead.source;
    row1.appendChild(src);
  }

  // Score badge.
  const scoreBadge = document.createElement("span");
  scoreBadge.className = `chip lv-score-badge ${rc === "hot" ? "live" : rc === "warm" ? "warn" : ""}`;
  scoreBadge.textContent = `${score}`;
  scoreBadge.title = `Fit score: ${score}/100`;
  row1.appendChild(scoreBadge);

  col.appendChild(row1);

  if (lead.snippet) {
    const snip = document.createElement("p");
    snip.className = "lv-snippet";
    snip.textContent = lead.snippet.length > 100
      ? lead.snippet.slice(0, 100) + "…"
      : lead.snippet;
    col.appendChild(snip);
  }

  // Actions row.
  const actions = document.createElement("div");
  actions.className = "lv-actions";

  // [Open …] — opens the lead's source post (external) when it's off-origin,
  // otherwise falls back to the SalesOS leads page. Label is made honest so we
  // never claim "Open in SalesOS" while sending the user to a scraped URL.
  const hasExternalUrl = lead.url && /^https?:\/\//i.test(lead.url);
  const isSameOrigin = hasExternalUrl && sameOrigin(lead.url, salesUrl);
  const openBtn = document.createElement("button");
  openBtn.type = "button";
  openBtn.className = "btn btn-ghost lv-action";
  const openSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="13" height="13"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;
  if (hasExternalUrl && !isSameOrigin) {
    const host = urlHost(lead.url);
    openBtn.innerHTML = `${openSvg} Open source ↗`;
    openBtn.title = host ? `Open the original post on ${host}` : "Open the original post";
  } else {
    openBtn.innerHTML = `${openSvg} Open in SalesOS`;
  }
  openBtn.addEventListener("click", () => {
    const dest = hasExternalUrl ? lead.url : `${salesUrl}/leads`;
    chrome.tabs.create({ url: dest });
  });
  actions.appendChild(openBtn);

  // [Ask AI]
  const askBtn = document.createElement("button");
  askBtn.type = "button";
  askBtn.className = "btn btn-ghost lv-action";
  askBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="13" height="13"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg> Ask AI`;
  askBtn.addEventListener("click", () => {
    const prefill = `Why is ${lead.name || "this lead"} scored ${score}? ${lead.reasoning || lead.snippet || ""}`.trim();
    chrome.storage.local.set({ chatPrefill: prefill }).then(() => {
      showView("chat");
    });
  });
  actions.appendChild(askBtn);

  // [Dismiss]
  const dismissBtn = document.createElement("button");
  dismissBtn.type = "button";
  dismissBtn.className = "btn btn-ghost lv-action lv-dismiss";
  dismissBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="13" height="13"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg> Dismiss`;
  dismissBtn.addEventListener("click", () => {
    dismissLead(lead.id, card);
  });
  actions.appendChild(dismissBtn);

  col.appendChild(actions);
  card.append(ring, col);

  // Hover / focus flyout (400ms delay). Making the card focusable + wiring
  // focusin/focusout lets keyboard users reach the reasoning too.
  const flyoutContent = lead.reasoning || lead.snippet;
  if (flyoutContent) {
    card.tabIndex = 0;
    card.addEventListener("mouseenter", (e) => scheduleFlyout(e, card, flyoutContent));
    card.addEventListener("mouseleave", () => cancelFlyout());
    card.addEventListener("focusin", (e) => scheduleFlyout(e, card, flyoutContent));
    card.addEventListener("focusout", (e) => {
      // Ignore focus moving between children of the same card.
      if (card.contains(e.relatedTarget)) return;
      cancelFlyout();
      dismissFlyout();
    });
  }

  return card;
}

// ---------------------------------------------------------------------------
// Dismiss
// ---------------------------------------------------------------------------

async function dismissLead(id, cardEl) {
  dismissedIds.add(id);
  thisRunIds.delete(id);
  await chrome.storage.local.set({ dismissedLeads: [...dismissedIds] });
  cardEl.style.transition = "opacity 0.18s, transform 0.18s";
  cardEl.style.opacity = "0";
  cardEl.style.transform = "translateX(8px)";
  setTimeout(() => {
    cardEl.remove();
    // If a group body is now empty, remove the group too.
    const body = cardEl.closest(".lv-group-body");
    if (body && !body.children.length) {
      body.closest(".lv-group")?.remove();
    }
    // Update the title count.
    if (els) {
      const remaining = els.body.querySelectorAll(".lv-card").length;
      els.title.textContent = `Leads · ${remaining}`;
    }
  }, 200);
}

// ---------------------------------------------------------------------------
// Hover flyout
// ---------------------------------------------------------------------------

function scheduleFlyout(e, anchorEl, text) {
  cancelFlyout();
  flyoutTimer = setTimeout(() => {
    showFlyout(anchorEl, text);
  }, 400);
}

function cancelFlyout() {
  if (flyoutTimer) { clearTimeout(flyoutTimer); flyoutTimer = null; }
}

function showFlyout(anchorEl, text) {
  dismissFlyout();
  const f = document.createElement("div");
  f.className = "lv-flyout";
  f.textContent = text;
  document.body.appendChild(f);
  flyoutEl = f;

  // Position below the anchor card.
  const rect = anchorEl.getBoundingClientRect();
  const fw = 260;
  let left = rect.left;
  if (left + fw > window.innerWidth - 8) left = window.innerWidth - fw - 8;
  f.style.left = `${Math.max(8, left)}px`;
  f.style.top = `${rect.bottom + 4}px`;
  f.style.width = `${fw}px`;

  // Dismiss on hover-off.
  f.addEventListener("mouseleave", dismissFlyout);
}

function dismissFlyout() {
  if (flyoutEl) { flyoutEl.remove(); flyoutEl = null; }
}

// ---------------------------------------------------------------------------
// Scoped styles
// ---------------------------------------------------------------------------

let stylesInjected = false;
function injectStyles() {
  if (stylesInjected) return;
  stylesInjected = true;

  const css = `
    /* Leads view shell */
    .lv { display:flex; flex-direction:column; height:100%; min-height:0; }

    .lv-header {
      display:flex; align-items:center; justify-content:space-between;
      padding:12px 14px 8px;
      border-bottom:1px solid var(--color-border);
      flex-shrink:0;
    }
    .lv-title { font-weight:700; font-size:14px; }
    .lv-refresh { font-size:12px; padding:5px 10px; min-height:28px; gap:5px; }
    .lv-refresh svg { width:13px; height:13px; }

    .lv-body {
      flex:1; min-height:0; overflow-y:auto;
      padding:10px 10px 14px;
      display:flex; flex-direction:column; gap:6px;
    }

    /* Empty / error */
    .lv-empty {
      margin:auto; padding:24px 16px; text-align:center;
      color:var(--color-ink-faint); font-size:13px;
    }
    .lv-error { color:var(--color-danger); }

    /* Skeleton */
    .lv-skeletons { display:flex; flex-direction:column; gap:6px; }
    .lv-skel { display:flex; align-items:center; gap:10px; padding:12px; }
    .lv-skel-ring { width:40px; height:40px; border-radius:50%; flex-shrink:0; }
    .lv-skel-lines { flex:1; display:flex; flex-direction:column; gap:7px; }
    .lv-skel-name { height:13px; border-radius:6px; width:55%; }
    .lv-skel-sub  { height:11px; border-radius:6px; width:80%; }
    @keyframes skel-shimmer {
      0%   { background-position: -200px 0; }
      100% { background-position: calc(200px + 100%) 0; }
    }
    .skel-pulse {
      background:linear-gradient(90deg, var(--color-surface-2) 25%, var(--color-surface-3) 50%, var(--color-surface-2) 75%);
      background-size:400px 100%;
      animation:skel-shimmer 1.4s ease-in-out infinite;
    }

    /* Group */
    .lv-group { display:flex; flex-direction:column; gap:4px; }
    .lv-group-hdr {
      cursor:pointer; font-family:inherit; font-size:11px; font-weight:700;
      text-transform:uppercase; letter-spacing:0.06em;
      color:var(--color-ink-faint); background:transparent;
      border:0; padding:4px 2px; display:flex; align-items:center; gap:5px;
      text-align:left;
    }
    .lv-group-hdr:hover { color:var(--color-ink-dim); }
    .lv-chevron { font-size:10px; }
    .lv-group-body { display:flex; flex-direction:column; gap:4px; }

    .lv-divider {
      font-size:11px; font-weight:700; text-transform:uppercase;
      letter-spacing:0.06em; color:var(--color-ink-faint);
      padding:8px 2px 4px; border-top:1px solid var(--color-border);
      margin-top:4px;
    }

    /* Lead card */
    .lv-card {
      display:flex; align-items:flex-start; gap:10px;
      padding:10px 12px;
    }
    .lv-col { flex:1; min-width:0; display:flex; flex-direction:column; gap:4px; }
    .lv-row1 { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
    .lv-name { font-weight:650; font-size:13px; color:var(--color-ink); flex-shrink:0; }
    .lv-source { font-size:11px; }
    .lv-score-badge { font-size:11px; margin-left:auto; flex-shrink:0; }

    /* Snippet */
    .lv-snippet {
      margin:0; font-size:12px; color:var(--color-ink-dim);
      line-height:1.45; white-space:pre-wrap; word-break:break-word;
    }

    /* Actions */
    .lv-actions { display:flex; gap:4px; flex-wrap:wrap; margin-top:2px; }
    .lv-action {
      font-size:11px; padding:4px 8px; min-height:24px; gap:4px; border-radius:8px;
      color:var(--color-ink-faint);
    }
    .lv-action:hover { color:var(--color-ink); background:var(--color-surface-2); }
    .lv-dismiss:hover { color:var(--color-danger); }

    /* Hover flyout */
    .lv-flyout {
      position:fixed; z-index:9999;
      background:var(--color-surface); color:var(--color-ink);
      border:1px solid var(--color-border-bright);
      border-radius:var(--radius-card);
      box-shadow:var(--shadow-hover);
      padding:10px 12px; font-size:12px; line-height:1.5;
      white-space:pre-wrap; word-break:break-word;
      pointer-events:auto;
    }
  `;

  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}
