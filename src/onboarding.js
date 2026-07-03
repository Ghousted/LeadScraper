/**
 * onboarding.js — Apex Sales 4-step setup wizard (options page).
 *
 * Steps: 1 Welcome → 2 Connect (HubSpot + Salesforce OAuth + Gemini key) →
 *        3 Test (reachability checklist) → 4 Pin the extension.
 *
 * This page is an extension page, so chrome.identity / OAuth works here — the
 * connect buttons call hubspot.connect() / salesforce.connect() directly.
 *
 * Storage keys used:
 *   STORAGE.hubspot / STORAGE.salesforce  — OAuth tokens (written by the lib connectors)
 *   STORAGE.geminiKey                     — user's BYO Gemini API key (local only)
 *   STORAGE.panelView                     — set to "chat" on Finish so the panel opens on Chat
 */

import * as hubspot from "./lib/hubspot.js";
import * as salesforce from "./lib/salesforce.js";
import { streamChat } from "./lib/gemini.js";
import { STORAGE } from "./lib/config.js";
import { applyTheme } from "./lib/theme.js";

const TOTAL = 4;

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------
const EYE_OPEN = `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>`;
const EYE_OFF = `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/><path d="M6.71 6.71A10 10 0 0 0 1 12s4 8 11 8a10 10 0 0 0 5.29-1.5"/>`;

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------
const panels = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(".panel-step"));
const railSteps = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(".rail-step"));
const progressFill = document.getElementById("progressFill");
const stepNum = document.getElementById("stepNum");
const pane = document.getElementById("pane");

const geminiKeyEl = /** @type {HTMLInputElement} */ (document.getElementById("geminiKey"));
const showKeyBtn = document.getElementById("showKey");
const eyeIcon = document.getElementById("eyeIcon");
const saveKeyBtn = /** @type {HTMLButtonElement} */ (document.getElementById("saveKey"));

const chkHub = document.getElementById("chkHub");
const chkSf = document.getElementById("chkSf");
const chkGem = document.getElementById("chkGem");
const recheckBtn = document.getElementById("recheck");
const finishBtn = document.getElementById("finish");

// ---------------------------------------------------------------------------
// Step router
// ---------------------------------------------------------------------------
let currentStep = 0;

function goToStep(n) {
  currentStep = Math.max(0, Math.min(n, TOTAL - 1));
  panels.forEach((p, i) => p.classList.toggle("active", i === currentStep));
  railSteps.forEach((el, i) => {
    el.classList.toggle("active", i === currentStep);
    el.classList.toggle("done", i < currentStep);
  });
  progressFill.style.width = `${((currentStep + 1) / TOTAL) * 100}%`;
  stepNum.textContent = String(currentStep + 1);
  if (pane) pane.scrollTop = 0;
  if (currentStep === 2) refreshChecklist();
}

railSteps.forEach((btn) => {
  btn.addEventListener("click", () => goToStep(Number(btn.dataset.goto)));
});
document.querySelectorAll("[data-next]").forEach((b) =>
  b.addEventListener("click", () => goToStep(currentStep + 1)));
document.querySelectorAll("[data-back]").forEach((b) =>
  b.addEventListener("click", () => goToStep(currentStep - 1)));

// ---------------------------------------------------------------------------
// Step 2 — Connect cards (idle → connecting → connected → error)
// ---------------------------------------------------------------------------
function connectCard({ el, api, name, copy, onChange }) {
  const sub = el.querySelector(".cc-sub");
  const ctrl = el.querySelector(".cc-control");

  function render(state) {
    sub.classList.remove("cc-err");
    if (state === "idle") {
      sub.textContent = copy.idle;
      ctrl.innerHTML = `<button type="button" class="btn cc-connect">Connect ${name}</button>`;
    } else if (state === "connecting") {
      sub.textContent = "Authorizing…";
      ctrl.innerHTML = `<span class="cc-spin" aria-hidden="true"></span><span class="cc-dim">Connecting…</span>`;
    } else if (state === "connected") {
      sub.textContent = copy.connected;
      ctrl.innerHTML =
        `<span class="chip live">Connected</span>` +
        `<button type="button" class="btn btn-ghost cc-disconnect">Disconnect</button>`;
    } else {
      sub.textContent = "Couldn't connect — try again";
      sub.classList.add("cc-err");
      ctrl.innerHTML = `<button type="button" class="btn cc-connect">Retry</button>`;
    }
    wire();
  }

  function wire() {
    ctrl.querySelector(".cc-connect")?.addEventListener("click", async () => {
      render("connecting");
      try {
        await api.connect();
        render("connected");
        onChange?.();
      } catch (e) {
        // A user-cancelled OAuth consent returns to idle, not an error state.
        render(e?.kind === "cancelled" ? "idle" : "error");
      }
    });
    ctrl.querySelector(".cc-disconnect")?.addEventListener("click", async () => {
      await api.disconnect();
      render("idle");
      onChange?.();
    });
  }

  function sync() { return api.isConnected().then((c) => render(c ? "connected" : "idle")); }
  sync();
  return { sync };
}

const onCardChange = () => { if (currentStep === 2) refreshChecklist(); };

connectCard({
  el: document.getElementById("ccHub"),
  api: hubspot,
  name: "HubSpot",
  copy: { idle: "Push new leads to Contacts", connected: "New leads sync to Contacts" },
  onChange: onCardChange,
});
connectCard({
  el: document.getElementById("ccSf"),
  api: salesforce,
  name: "Salesforce",
  copy: { idle: "Create leads in your org", connected: "New leads become Leads" },
  onChange: onCardChange,
});

// ---------------------------------------------------------------------------
// Step 2 — Gemini API key (stored locally under STORAGE.geminiKey)
// ---------------------------------------------------------------------------
async function loadGeminiKey() {
  const row = await chrome.storage.local.get(STORAGE.geminiKey);
  geminiKeyEl.value = row[STORAGE.geminiKey] || "";
}

showKeyBtn.addEventListener("click", () => {
  const isPass = geminiKeyEl.type === "password";
  geminiKeyEl.type = isPass ? "text" : "password";
  if (eyeIcon) eyeIcon.innerHTML = isPass ? EYE_OFF : EYE_OPEN;
});

saveKeyBtn.addEventListener("click", async () => {
  const key = geminiKeyEl.value.trim();
  await chrome.storage.local.set({ [STORAGE.geminiKey]: key });
  const prev = "Save key";
  saveKeyBtn.textContent = key ? "Saved ✓" : "Cleared";
  saveKeyBtn.disabled = true;
  setTimeout(() => { saveKeyBtn.textContent = prev; saveKeyBtn.disabled = false; }, 1400);
  if (currentStep === 2) refreshChecklist();
});
geminiKeyEl.addEventListener("keydown", (e) => { if (e.key === "Enter") saveKeyBtn.click(); });

// ---------------------------------------------------------------------------
// Step 3 — Test: real checklist of connection/key state + per-provider probe
// ---------------------------------------------------------------------------
async function refreshChecklist() {
  const [h, s, keyRow] = await Promise.all([
    hubspot.isConnected(),
    salesforce.isConnected(),
    chrome.storage.local.get(STORAGE.geminiKey),
  ]);
  const hasKey = !!(keyRow[STORAGE.geminiKey] || "").trim();

  setCheckRow(
    chkHub, h,
    h ? "Connected — new leads sync to Contacts" : "Not connected — go back to Connect CRMs",
    h ? () => hubspot.searchContact({ name: "test" }) : null,
  );
  setCheckRow(
    chkSf, s,
    s ? "Connected — new leads become Leads" : "Not connected — go back to Connect CRMs",
    s ? () => salesforce.queryLead({ name: "test" }) : null,
  );
  setCheckRow(
    chkGem, hasKey,
    hasKey ? "Key saved — the AI co-pilot is ready" : "No key yet — add it in the Connect step",
    hasKey ? geminiProbe : null,
  );
}

/** A 1-token Gemini probe: the first delta (or a thrown GeminiError) proves the key. */
async function geminiProbe() {
  const keyRow = await chrome.storage.local.get(STORAGE.geminiKey);
  const key = (keyRow[STORAGE.geminiKey] || "").trim();
  const gen = streamChat({ messages: [{ role: "user", content: "ping" }], key });
  try {
    await gen.next(); // throws on missing_key / api_error; resolves once the stream opens
  } finally {
    await gen.return?.(); // stop the stream early — we only needed one delta
  }
}

function setCheckRow(row, ok, subText, testFn) {
  row.classList.toggle("ok", ok);
  row.querySelector(".check-sub").textContent = subText;
  const action = row.querySelector(".check-action");
  action.innerHTML = "";
  if (!testFn) return;

  const result = document.createElement("span");
  result.className = "result-chip";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn";
  btn.textContent = "Test";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "Testing…";
    result.className = "result-chip";
    result.textContent = "";
    try {
      await testFn();
      result.className = "result-chip ok";
      result.textContent = "✓ Reachable";
    } catch (e) {
      result.className = "result-chip err";
      result.textContent = "✕ " + (e?.message || "Failed");
    } finally {
      btn.disabled = false;
      btn.textContent = "Test";
    }
  });
  action.append(result, btn);
}

recheckBtn.addEventListener("click", refreshChecklist);

// ---------------------------------------------------------------------------
// Step 4 — Finish: open the panel on Chat, then close this tab
// ---------------------------------------------------------------------------
finishBtn.addEventListener("click", async () => {
  await chrome.storage.local.set({ [STORAGE.panelView]: "chat" });
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (chrome.sidePanel?.open && tab?.id != null) {
      await chrome.sidePanel.open({ tabId: tab.id });
    }
  } catch {
    // Side panel may be unavailable (older Chrome) — closing the tab is enough.
  }
  window.close();
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
applyTheme();
loadGeminiKey();
goToStep(0);
