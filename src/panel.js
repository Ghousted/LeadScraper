// ============================================================================
// Apex Sales — panel.js
// Side-panel shell: view router + shared helpers.
//
// VIEW CONTRACT (Tasks 5/6/7 conform):
//   Each view module (./views/<name>.js) exports:
//     export function mount(rootEl)   // renders its UI into rootEl ONCE
//     export function onShow()        // (optional) called each time the view
//                                     //   becomes active; may be async
//   The router creates one <div class="view"> per view inside #viewRoot,
//   calls mount(viewEl) lazily on first activation, then calls onShow()
//   every time the view is shown (including that first time).
//
// SHARED HELPERS (imported by views from "./panel.js"):
//   refreshConn()           -> Promise<void>  re-derives the header dot from
//                              the two CRM providers (HubSpot / Salesforce).
//   setConn(state, label?) -> void   state: "ok" | "err" | "" (checking)
//   toast(msg, tone?)      -> void   tone: "ok"|"warn"|"danger"|"info"
//   showReconnect(msg?)    -> void   slides in the banner; button → settings
//   hideReconnect()        -> void
//   showView(name)         -> void   programmatically switch views
// ============================================================================

import * as chatView from "./views/chat.js";
import * as harvestView from "./views/harvest.js";
import * as leadsView from "./views/leads.js";
import * as settingsView from "./views/settings.js";
import * as hubspot from "./lib/hubspot.js";
import * as salesforce from "./lib/salesforce.js";
import { STORAGE } from "./lib/config.js";
import { applyTheme } from "./lib/theme.js";

// View registry — keys MUST match the rail buttons' data-view values.
const views = {
  chat: chatView,
  harvest: harvestView,
  leads: leadsView,
  settings: settingsView,
};

const DEFAULT_VIEW = "chat";
const VIEW_KEY = "panelView"; // persisted active view in chrome.storage.local

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Update the header connection dot. state: "ok" | "err" | "" (checking). */
export function setConn(state, label) {
  const el = $("conn");
  if (!el) return;
  el.className = "conn" + (state ? " " + state : "");
  el.textContent =
    label != null
      ? label
      : state === "ok"
        ? "Connected"
        : state === "err"
          ? "Not configured"
          : "Checking…";
}

/** Re-derive the header connection dot from the two CRM providers. Green
 *  pulsing dot ("ok") when EITHER HubSpot or Salesforce is connected. */
export async function refreshConn() {
  const connected = (await hubspot.isConnected()) || (await salesforce.isConnected());
  setConn(connected ? "ok" : "err", connected ? "Connected" : "Not connected");
}

/** Show a transient toast. tone: "ok" | "warn" | "danger" | "info". */
export function toast(msg, tone) {
  const layer = $("toasts");
  if (!layer) return;
  const el = document.createElement("div");
  el.className = "toast" + (tone ? " " + tone : "");
  el.textContent = msg;
  layer.appendChild(el);
  // Force reflow so the .show transition runs.
  void el.offsetWidth;
  el.classList.add("show");
  setTimeout(() => {
    el.classList.remove("show");
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

/** Slide the reconnect banner in. Its button jumps to the Settings view.
 *  msg defaults to session language, e.g. pass "HubSpot session expired —
 *  reconnect" / "Salesforce session expired — reconnect" (Task 17 fires this
 *  from refresh failures). */
export function showReconnect(msg) {
  const banner = $("reconnect");
  if (!banner) return;
  const m = banner.querySelector(".reconnect-msg");
  if (m) m.textContent = msg || "Session expired — reconnect";
  banner.classList.add("show");
}

/** Hide the reconnect banner. */
export function hideReconnect() {
  $("reconnect")?.classList.remove("show");
}

/** Centralized session-expired handler: red dot + reconnect banner (routes to
 *  Settings via #reconnectBtn). provider: "hubspot" | "salesforce". */
export function handleReconnect(provider) {
  const label = provider === "hubspot" ? "HubSpot" : provider === "salesforce" ? "Salesforce" : "CRM";
  setConn("err", "Not connected");            // red, non-pulsing dot
  showReconnect(`${label} session expired — reconnect`);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const mounted = new Set(); // view names whose mount() has run
const viewEls = {}; // name -> <div class="view">
let currentView = null;

function ensureViewEl(name) {
  if (viewEls[name]) return viewEls[name];
  const el = document.createElement("div");
  el.className = "view";
  el.id = "view-" + name;
  el.style.display = "none";
  // Tablist a11y: each router-created view is a tabpanel labelled by its tab.
  el.setAttribute("role", "tabpanel");
  el.setAttribute("aria-labelledby", "tab-" + name);
  $("viewRoot").appendChild(el);
  viewEls[name] = el;
  return el;
}

/** Switch to a view: toggle rail .active, show its .view, mount + onShow. */
export function showView(name) {
  if (!views[name]) name = DEFAULT_VIEW;

  // Rail active state + roving tabindex (active tab is the only tab stop).
  document.querySelectorAll(".rail-item").forEach((btn) => {
    const on = btn.dataset.view === name;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
    btn.tabIndex = on ? 0 : -1;
  });

  // Header current-view suffix, e.g. "Apex Sales · Harvest" (per design).
  const vn = document.getElementById("viewName");
  if (vn) vn.textContent = name.charAt(0).toUpperCase() + name.slice(1);

  // Show the target view, hide the rest.
  const target = ensureViewEl(name);
  for (const [n, el] of Object.entries(viewEls)) {
    el.style.display = n === name ? "flex" : "none";
  }

  // Lazy mount on first activation.
  const mod = views[name];
  if (!mounted.has(name)) {
    mounted.add(name);
    try {
      mod.mount(target);
    } catch (e) {
      console.error(`[panel] mount(${name}) failed`, e);
    }
  }

  // onShow every time.
  try {
    mod.onShow?.();
  } catch (e) {
    console.error(`[panel] onShow(${name}) failed`, e);
  }

  currentView = name;
  chrome.storage.local.set({ [VIEW_KEY]: name });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function init() {
  // Resolve + stamp data-theme before anything else — HTML defaults to
  // light, so this must run early to avoid a flash of the wrong theme.
  applyTheme();

  // Rail wiring: click + full tablist keyboard model (roving tabindex, arrows,
  // Home/End). Each tab gets an id and aria-controls to its tabpanel.
  const railItems = [...document.querySelectorAll(".rail-item")];
  railItems.forEach((btn, i) => {
    const name = btn.dataset.view;
    btn.id = "tab-" + name;
    btn.setAttribute("aria-controls", "view-" + name);
    if (!btn.hasAttribute("tabindex")) btn.tabIndex = -1;

    btn.addEventListener("click", () => showView(name));

    btn.addEventListener("keydown", (e) => {
      let next = -1;
      if (e.key === "ArrowDown" || e.key === "ArrowRight") next = (i + 1) % railItems.length;
      else if (e.key === "ArrowUp" || e.key === "ArrowLeft") next = (i - 1 + railItems.length) % railItems.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = railItems.length - 1;
      else return;
      e.preventDefault();
      const target = railItems[next];
      showView(target.dataset.view);
      target.focus();
    });
  });

  // Reconnect banner button → jump to Settings + hide the banner.
  $("reconnectBtn")?.addEventListener("click", () => {
    hideReconnect();
    showView("settings");
  });

  // Connection dot from the two CRM providers.
  await refreshConn();

  // Restore the last active view (default = chat).
  const stored = await chrome.storage.local.get(VIEW_KEY);
  showView(stored[VIEW_KEY] || DEFAULT_VIEW);
}

// Re-check the connection dot whenever either provider's session changes.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (STORAGE.hubspot in changes || STORAGE.salesforce in changes) {
    refreshConn();
  }
});

init();
