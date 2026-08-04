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
//   confirmAction(opts)    -> Promise<boolean>  themed "are you sure?" dialog
//   showReconnect(msg?)    -> void   slides in the banner; button → settings
//   hideReconnect()        -> void
//   showView(name)         -> void   programmatically switch views
// ============================================================================

import * as chatView from "./views/chat.js";
import * as harvestView from "./views/harvest.js";
import * as groupsView from "./views/groups.js";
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
  groups: groupsView,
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

// Tone glyphs. Inline SVG so a toast reads at a glance without colour alone
// carrying the meaning.
const TOAST_ICON = {
  ok: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  warn: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="8" x2="12" y2="13"/><line x1="12" y1="17" x2="12" y2="17"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>`,
  danger: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  info: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16"/><line x1="12" y1="8" x2="12" y2="8"/></svg>`,
};

const TOAST_MAX = 3;      // older ones retire rather than stacking down the panel
const TOAST_MS = 2600;

/** Show a transient toast. tone: "ok" | "warn" | "danger" | "info". Click to dismiss. */
export function toast(msg, tone) {
  const layer = $("toasts");
  if (!layer) return;

  // Cap the stack — in a 380px-wide panel a fourth toast covers the whole view.
  while (layer.children.length >= TOAST_MAX) layer.firstElementChild?.remove();

  const el = document.createElement("div");
  el.className = "toast" + (tone ? " " + tone : "");
  el.setAttribute("role", "status");

  const icon = document.createElement("span");
  icon.className = "toast-icon";
  icon.innerHTML = TOAST_ICON[tone] || TOAST_ICON.info; // static markup
  const text = document.createElement("span");
  text.className = "toast-text";
  text.textContent = msg;
  el.append(icon, text);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    el.classList.remove("show");
    setTimeout(() => el.remove(), 200);
  };
  el.addEventListener("click", close);

  layer.appendChild(el);
  void el.offsetWidth; // force reflow so the .show transition runs
  el.classList.add("show");
  setTimeout(close, TOAST_MS);
}

/**
 * Ask before doing something the user can't undo. Resolves true if they confirm.
 *
 * Deliberately NOT window.confirm(): that renders an OS chrome dialog with the
 * extension's origin in the title, ignores the panel's theme, and blocks the whole
 * page while it's open.
 *
 * Cancel takes focus, not the destructive button — a stray Enter should not be what
 * wipes a chat thread. Escape and a click on the scrim both cancel.
 *
 * @param {{title:string, body?:string, confirmLabel?:string, cancelLabel?:string, tone?:"danger"|"default"}} opts
 * @returns {Promise<boolean>}
 */
export function confirmAction(opts = {}) {
  const {
    title = "Are you sure?",
    body = "",
    confirmLabel = "Confirm",
    cancelLabel = "Cancel",
    tone = "danger",
  } = opts;

  return new Promise((resolve) => {
    const prevFocus = document.activeElement;

    const scrim = document.createElement("div");
    scrim.className = "apx-scrim";

    const dialog = document.createElement("div");
    dialog.className = "apx-dialog";
    dialog.setAttribute("role", "alertdialog");
    dialog.setAttribute("aria-modal", "true");

    const h = document.createElement("h2");
    h.className = "apx-dialog-title";
    h.id = "apxDialogTitle";
    h.textContent = title;
    dialog.setAttribute("aria-labelledby", h.id);
    dialog.appendChild(h);

    if (body) {
      const p = document.createElement("p");
      p.className = "apx-dialog-body";
      p.id = "apxDialogBody";
      p.textContent = body;
      dialog.setAttribute("aria-describedby", p.id);
      dialog.appendChild(p);
    }

    const actions = document.createElement("div");
    actions.className = "apx-dialog-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn";
    cancelBtn.textContent = cancelLabel;
    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = "btn " + (tone === "danger" ? "btn-danger" : "btn-accent");
    okBtn.textContent = confirmLabel;
    actions.append(cancelBtn, okBtn);
    dialog.appendChild(actions);

    scrim.appendChild(dialog);
    document.body.appendChild(scrim);

    const finish = (result) => {
      document.removeEventListener("keydown", onKey, true);
      scrim.classList.remove("show");
      setTimeout(() => scrim.remove(), 160);
      // Put focus back where it was so keyboard users don't land at the top.
      if (prevFocus && typeof prevFocus.focus === "function") prevFocus.focus();
      resolve(result);
    };

    // Keep Tab inside the dialog — only two stops, so wrapping is exhaustive.
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); finish(false); return; }
      if (e.key !== "Tab") return;
      e.preventDefault();
      (document.activeElement === okBtn ? cancelBtn : okBtn).focus();
    };

    cancelBtn.addEventListener("click", () => finish(false));
    okBtn.addEventListener("click", () => finish(true));
    scrim.addEventListener("mousedown", (e) => { if (e.target === scrim) finish(false); });
    document.addEventListener("keydown", onKey, true);

    void scrim.offsetWidth;
    scrim.classList.add("show");
    cancelBtn.focus();
  });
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

  // Header title = the current view name, e.g. "Harvest" (the app name already
  // shows in Chrome's side-panel title bar, so we don't repeat it here).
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
