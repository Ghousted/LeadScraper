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
//   getCfg()               -> Promise<{ salesUrl, ingestKey }>
//                             salesUrl has any trailing slash trimmed.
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

/** Read backend config from storage. salesUrl has any trailing slash trimmed. */
export async function getCfg() {
  const { salesUrl, ingestKey } = await chrome.storage.local.get([
    "salesUrl",
    "ingestKey",
  ]);
  return {
    salesUrl: (salesUrl || "").replace(/\/$/, ""),
    ingestKey: ingestKey || "",
  };
}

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

/** Slide the reconnect banner in. Its button jumps to the Settings view. */
export function showReconnect(msg) {
  const banner = $("reconnect");
  if (!banner) return;
  if (msg) {
    const m = banner.querySelector(".reconnect-msg");
    if (m) m.textContent = msg;
  }
  banner.classList.add("show");
}

/** Hide the reconnect banner. */
export function hideReconnect() {
  $("reconnect")?.classList.remove("show");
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

  // Connection dot from config.
  const cfg = await getCfg();
  setConn(cfg.salesUrl && cfg.ingestKey ? "ok" : "err");

  // Restore the last active view (default = chat).
  const stored = await chrome.storage.local.get(VIEW_KEY);
  showView(stored[VIEW_KEY] || DEFAULT_VIEW);
}

// Re-check the connection dot whenever config changes in storage.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if ("salesUrl" in changes || "ingestKey" in changes) {
    getCfg().then((cfg) =>
      setConn(cfg.salesUrl && cfg.ingestKey ? "ok" : "err"),
    );
  }
});

init();
