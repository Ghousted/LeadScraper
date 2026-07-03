// ============================================================================
// Apex Sales — Leads view
// Displays the leads captured during scraping (the local lead store), each
// with its per-CRM (HubSpot / Salesforce) sync status.
//
// Data source: src/lib/leadstore.js — a thin chrome.storage.local wrapper.
//   all()               -> Promise<Lead[]>            newest captures first
//   byId(id)             -> Promise<Lead|null>
//   setSync(id, provider, status) -> void              used by Retry below
//   remove(id)           -> void                        used by Dismiss
//
// Lead shape (written by src/lib/capture-crm.js):
//   { id, email, firstName, lastName, name, company, title, url,
//     capturedAt, syncStatus }
//   syncStatus = { hubspot?: {state, id, url}, salesforce?: {state, id, url} }
//   state ∈ "pending" | "synced" | "duplicate" | "failed"
//   A provider key is ABSENT from syncStatus when that CRM was never attempted
//   (e.g. it wasn't connected at capture time).
//
// Session grouping: the current view-open is treated as "This run"; leads
// captured before this panel session started are "Earlier".
//
// Per-lead actions:
//   [Open in HubSpot / Open in Salesforce]  — chrome.tabs.create to
//                                              syncStatus.{provider}.url
//   [Ask AI]     — write chatPrefill to storage, showView("chat")
//   [Retry]      — shown on a failed provider badge; re-runs the dedup-then-
//                  create sync for just that provider (mirrors the private
//                  syncProvider() step inside capture-crm.js's captureLead(),
//                  which isn't exported — this task only touches leads.js)
//   [Dismiss]    — leadstore.remove(id): permanently removes the lead
//
// Loading: load-once on onShow() + Refresh button (1.3s skeleton state,
// design-spec §5) + skeleton cards.
//
// Conforms to view contract: export mount(rootEl) + onShow().
// ============================================================================

import { toast, showReconnect, showView } from "../panel.js";
import * as leadstore from "../lib/leadstore.js";
import * as hubspot from "../lib/hubspot.js";
import * as salesforce from "../lib/salesforce.js";

const PROVIDERS = ["hubspot", "salesforce"];
const PROVIDER_LABEL = { hubspot: "HubSpot", salesforce: "Salesforce" };
const PROVIDER_API = { hubspot, salesforce };

// syncStatus.state -> .chip tone (shared.css §"Chip / pill").
const STATE_TONE = {
  synced: "replied", // green ✓
  duplicate: "contacted", // amber ▲
  failed: "failed", // red ✕
  pending: "cold", // neutral dot
};
const STATE_LABEL = {
  synced: "Synced",
  duplicate: "In CRM",
  failed: "Failed",
  pending: "Pending",
};

const OPEN_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="13" height="13"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;
const ASK_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="13" height="13"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
const DISMISS_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="13" height="13"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
const REFRESH_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="15" height="15"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10"/><path d="M20.49 15a9 9 0 0 1-14.85 3.36L1 14"/></svg>`;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Whether a load is in progress. */
let loading = false;

/** Timestamp the view was mounted this panel session; splits This run / Earlier. */
let sessionStartedAt = null;

/** True once we've rendered at least one lead this session (empty-state copy). */
let everHadLeads = false;

/** Cached element refs (populated in mount()). */
let els = null;

// ---------------------------------------------------------------------------
// mount() — build the UI once
// ---------------------------------------------------------------------------

export function mount(rootEl) {
  injectStyles();
  sessionStartedAt = Date.now();

  rootEl.innerHTML = `
    <div class="lv">
      <div class="lv-header">
        <span class="lv-title" id="lvTitle">Leads</span>
        <button class="btn btn-ghost lv-refresh" id="lvRefresh" title="Refresh leads" aria-label="Refresh leads" style="display:none">
          ${REFRESH_SVG}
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
}

// ---------------------------------------------------------------------------
// onShow() — called each time the leads view is activated
// ---------------------------------------------------------------------------

export function onShow() {
  loadLeads(false);
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadLeads(isRefresh) {
  if (loading) return;
  loading = true;
  if (els) {
    els.refresh.style.display = "none";
    renderSkeletons();
  }

  try {
    // A manual Refresh gets a deliberate 1.3s skeleton beat (design-spec §5);
    // the passive onShow() reload (switching back to this view) stays snappy.
    const [leads] = await Promise.all([leadstore.all(), isRefresh ? sleep(1300) : Promise.resolve()]);
    renderLeads(leads);
  } catch {
    renderError("Couldn't load your leads.");
  } finally {
    loading = false;
    if (els) els.refresh.style.display = "";
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderEmpty(afterDismissAll) {
  if (!els) return;
  els.title.textContent = "Leads";
  els.refresh.style.display = "";
  const msg = afterDismissAll
    ? "All caught up — no leads left in this view."
    : "No leads yet — capture one from any profile page and it'll show up here.";
  els.body.innerHTML = `<div class="lv-empty">${msg}</div>`;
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

function renderLeads(leads) {
  if (!els) return;
  const sorted = [...leads].sort((a, b) => (b.capturedAt || 0) - (a.capturedAt || 0));

  if (!sorted.length) {
    renderEmpty(everHadLeads);
    return;
  }
  everHadLeads = true;

  els.title.textContent = `Leads · ${sorted.length}`;
  els.refresh.style.display = "";

  const thisRun = sorted.filter((l) => sessionStartedAt != null && (l.capturedAt || 0) >= sessionStartedAt);
  const earlier = sorted.filter((l) => !(sessionStartedAt != null && (l.capturedAt || 0) >= sessionStartedAt));

  const frag = document.createDocumentFragment();

  if (thisRun.length) {
    frag.appendChild(buildGroup(`This run · ${thisRun.length}`, thisRun, true));
  }

  if (earlier.length) {
    const divider = document.createElement("div");
    divider.className = "lv-divider";
    divider.textContent = "Earlier";
    frag.appendChild(divider);
    frag.appendChild(buildGroup(null, earlier, true));
  }

  els.body.innerHTML = "";
  els.body.appendChild(frag);
}

// Build a collapsible group (label=null → no toggle header, just plain list).
function buildGroup(label, leads, expanded) {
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

    leads.forEach((lead) => body.appendChild(buildLeadCard(lead)));
    wrap.append(hdr, body);
  } else {
    leads.forEach((lead) => wrap.appendChild(buildLeadCard(lead)));
  }

  return wrap;
}

/** Initials from a full name, e.g. "Jane Doe" -> "JD", "" -> "?". */
function initialsOf(name) {
  return (
    (name || "?")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((s) => s[0].toUpperCase())
      .join("") || "?"
  );
}

/** Compact relative time, e.g. "now" / "12m" / "3h" / "2d". */
function relTime(ts) {
  if (!ts) return "";
  const diffMin = Math.floor((Date.now() - ts) / 60000);
  if (diffMin < 1) return "now";
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

function askAiPrefill(lead) {
  const who = lead.name || `${lead.firstName || ""} ${lead.lastName || ""}`.trim() || "this lead";
  const role = [lead.title, lead.company].filter(Boolean).join(" at ");
  return `Tell me more about ${who}${role ? ` (${role})` : ""} and suggest a good way to reach out.`;
}

/** One tonal sync badge for a provider, plus a Retry affordance when failed. Null if never attempted. */
function buildSyncBadge(lead, provider) {
  const status = lead.syncStatus?.[provider];
  if (!status?.state) return null;

  const wrap = document.createElement("span");
  wrap.className = "lv-badge-wrap";

  const tone = STATE_TONE[status.state] || "cold";
  const label = STATE_LABEL[status.state] || status.state;

  const chip = document.createElement("span");
  chip.className = `chip ${tone}`;
  chip.textContent = `${PROVIDER_LABEL[provider]} · ${label}`;
  chip.title =
    status.state === "failed" && status.error
      ? `${PROVIDER_LABEL[provider]}: ${label} — ${status.error}`
      : `${PROVIDER_LABEL[provider]}: ${label}`;
  wrap.appendChild(chip);

  if (status.state === "failed") {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "lv-retry";
    retry.textContent = "Retry";
    retry.addEventListener("click", () => retrySync(lead, provider));
    wrap.appendChild(retry);
  }

  return wrap;
}

function buildLeadCard(lead) {
  const card = document.createElement("div");
  card.className = "lv-card card";
  card.dataset.leadId = lead.id;

  // Avatar ring — the local lead store carries no fit score, so this is a
  // plain neutral initials avatar (reuses .score-ring's circular layout only).
  const ring = document.createElement("div");
  ring.className = "score-ring lv-ring";
  ring.style.setProperty("--score", "100");
  ring.setAttribute("aria-hidden", "true");
  const val = document.createElement("span");
  val.className = "score-val";
  val.textContent = initialsOf(lead.name || `${lead.firstName || ""} ${lead.lastName || ""}`.trim());
  ring.appendChild(val);

  const col = document.createElement("div");
  col.className = "lv-col";

  const row1 = document.createElement("div");
  row1.className = "lv-row1";
  const name = document.createElement("span");
  name.className = "lv-name";
  name.textContent = lead.name || "Unknown";
  row1.appendChild(name);
  if (lead.capturedAt) {
    const time = document.createElement("span");
    time.className = "lv-time";
    time.textContent = relTime(lead.capturedAt);
    time.title = new Date(lead.capturedAt).toLocaleString();
    row1.appendChild(time);
  }
  col.appendChild(row1);

  const subline = [lead.title, lead.company].filter(Boolean).join(" · ");
  if (subline) {
    const sub = document.createElement("div");
    sub.className = "lv-sub";
    sub.textContent = subline;
    col.appendChild(sub);
  }

  const badges = PROVIDERS.map((p) => buildSyncBadge(lead, p)).filter(Boolean);
  if (badges.length) {
    const badgeRow = document.createElement("div");
    badgeRow.className = "lv-badges";
    badges.forEach((b) => badgeRow.appendChild(b));
    col.appendChild(badgeRow);
  }

  // Actions row.
  const actions = document.createElement("div");
  actions.className = "lv-actions";

  PROVIDERS.forEach((p) => {
    const url = lead.syncStatus?.[p]?.url;
    if (!url) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-ghost lv-action";
    btn.innerHTML = `${OPEN_SVG} Open in ${PROVIDER_LABEL[p]}`;
    btn.addEventListener("click", () => chrome.tabs.create({ url }));
    actions.appendChild(btn);
  });

  const askBtn = document.createElement("button");
  askBtn.type = "button";
  askBtn.className = "btn btn-ghost lv-action";
  askBtn.innerHTML = `${ASK_SVG} Ask AI`;
  askBtn.addEventListener("click", async () => {
    await chrome.storage.local.set({ chatPrefill: askAiPrefill(lead) });
    showView("chat");
  });
  actions.appendChild(askBtn);

  const dismissBtn = document.createElement("button");
  dismissBtn.type = "button";
  dismissBtn.className = "btn btn-ghost lv-action lv-dismiss";
  dismissBtn.innerHTML = `${DISMISS_SVG} Dismiss`;
  dismissBtn.addEventListener("click", () => dismissLead(lead.id, card));
  actions.appendChild(dismissBtn);

  col.appendChild(actions);
  card.append(ring, col);
  return card;
}

// ---------------------------------------------------------------------------
// Dismiss
// ---------------------------------------------------------------------------

async function dismissLead(id, cardEl) {
  try {
    await leadstore.remove(id);
  } catch {
    toast("Couldn't remove that lead — try again", "danger");
    return;
  }

  cardEl.style.transition = "opacity 0.18s, transform 0.18s";
  cardEl.style.opacity = "0";
  cardEl.style.transform = "translateX(8px)";
  setTimeout(() => {
    // Capture the group wrapper before detaching cardEl (remove() clears parentNode).
    const groupBody = cardEl.closest(".lv-group-body");
    cardEl.remove();
    if (groupBody && !groupBody.children.length) {
      groupBody.closest(".lv-group")?.remove();
    }
    if (!els) return;
    const remaining = els.body.querySelectorAll(".lv-card").length;
    if (remaining === 0) {
      renderEmpty(true);
    } else {
      els.title.textContent = `Leads · ${remaining}`;
    }
  }, 200);
}

// ---------------------------------------------------------------------------
// Retry — re-run a failed CRM sync for one provider
// ---------------------------------------------------------------------------

async function retrySync(lead, provider) {
  const api = PROVIDER_API[provider];
  const label = PROVIDER_LABEL[provider];

  if (!(await api.isConnected())) {
    toast(`${label} isn't connected — connect it in Settings`, "warn");
    return;
  }

  await leadstore.setSync(lead.id, provider, { state: "pending" });
  await refreshCard(lead.id);

  try {
    const dup =
      provider === "hubspot"
        ? await api.searchContact({ email: lead.email, name: lead.name })
        : await api.queryLead({ email: lead.email, name: lead.name });
    if (dup) {
      await leadstore.setSync(lead.id, provider, { state: "duplicate", id: dup.id, url: dup.url });
    } else {
      const created = provider === "hubspot" ? await api.createContact(lead) : await api.createLead(lead);
      await leadstore.setSync(lead.id, provider, { state: "synced", id: created.id, url: created.url });
      toast(`Synced to ${label}`, "ok");
    }
  } catch (e) {
    if (e.reconnect) showReconnect(`${label} session expired — reconnect`);
    await leadstore.setSync(lead.id, provider, { state: "failed", error: String(e.message || e) });
    toast(`${label} sync failed again`, "danger");
  } finally {
    await refreshCard(lead.id);
  }
}

/** Re-render one lead's card in place from the current store state. */
async function refreshCard(id) {
  if (!els) return;
  const old = els.body.querySelector(`.lv-card[data-lead-id="${CSS.escape(id)}"]`);
  if (!old) return;
  const fresh = await leadstore.byId(id);
  if (!fresh) {
    old.remove();
    return;
  }
  old.replaceWith(buildLeadCard(fresh));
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
    .skel-pulse {
      background:linear-gradient(90deg, var(--color-surface-2) 25%, var(--color-surface-3) 50%, var(--color-surface-2) 75%);
      background-size:400px 100%;
      animation:apexShimmer 1.4s ease-in-out infinite;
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
    .lv-ring { width:42px; height:42px; }
    .lv-col { flex:1; min-width:0; display:flex; flex-direction:column; gap:4px; }
    .lv-row1 { display:flex; align-items:baseline; gap:6px; flex-wrap:wrap; }
    .lv-name { font-weight:650; font-size:13px; color:var(--color-ink); }
    .lv-time { font-size:11px; color:var(--color-ink-faint); margin-left:auto; flex-shrink:0; }

    /* Title · company */
    .lv-sub {
      margin:0; font-size:12px; color:var(--color-ink-dim);
      line-height:1.4; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
    }

    /* Per-CRM sync badges */
    .lv-badges { display:flex; flex-wrap:wrap; gap:6px; margin-top:2px; }
    .lv-badge-wrap { display:inline-flex; align-items:center; gap:4px; }
    .lv-retry {
      font-family:inherit; font-size:11px; font-weight:600;
      color:var(--color-ink-faint); background:transparent; border:0;
      cursor:pointer; padding:2px 2px; text-decoration:underline;
    }
    .lv-retry:hover { color:var(--color-danger); }

    /* Actions */
    .lv-actions { display:flex; gap:4px; flex-wrap:wrap; margin-top:2px; }
    .lv-action {
      font-size:11px; padding:4px 8px; min-height:24px; gap:4px; border-radius:8px;
      color:var(--color-ink-faint);
    }
    .lv-action:hover { color:var(--color-ink); background:var(--color-surface-2); }
    .lv-dismiss:hover { color:var(--color-danger); }
  `;

  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}
