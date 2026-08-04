// ============================================================================
// Apex Sales — Settings view: HubSpot + Salesforce connect cards, the Gemini
// API key, and Advanced options.
//
// Leads are written straight to HubSpot/Salesforce via OAuth, and Gemini
// powers chat/summaries/scoring directly. See src/lib/config.js OPEN ITEMs
// (proxy Worker origin, HubSpot client id, Salesforce consumer key).
//
// Connect-card state machine (idle -> connecting -> connected -> error),
// one per provider (src/lib/hubspot.js, src/lib/salesforce.js):
//   idle       -> user clicks Connect            -> connecting
//   connecting -> api.connect() resolves          -> connected
//   connecting -> api.connect() rejects, OAuthError.kind:
//                   "cancelled"                   -> idle (not an error)
//                   "denied" | "timeout" | "failed" -> error
//   connected  -> user clicks Disconnect          -> idle
// onChange() fires on every connect/disconnect and recomputes the header
// connection dot from hubspot.isConnected() || salesforce.isConnected().
//
// AI provider: pick Gemini / OpenAI / Anthropic. The active provider + per-
// provider model live under STORAGE.settings ({ aiProvider, aiModels }); each
// provider's key lives under its own storage key (geminiKey/openaiKey/
// anthropicKey) and is only ever sent to that provider (src/lib/ai.js).
//
// Advanced settings live under STORAGE.settings as { sfSandbox, proxyOrigin }
// (saves merge rather than clobber the AI keys). Toggling the Salesforce sandbox only takes effect on
// the *next* OAuth connect — an inline hint prompts reconnecting.
//
// Conforms to the view contract (see panel.js): export mount(rootEl) +
// onShow(); scoped styles injected once, guarded by stylesInjected.
// ============================================================================

import { toast, setConn, showView, confirmAction } from "../panel.js";
import * as hubspot from "../lib/hubspot.js";
import * as salesforce from "../lib/salesforce.js";
import { STORAGE, proxyOrigin, PROVIDERS, aiKey, aiModel } from "../lib/config.js";
import { getThemePref, setThemePref } from "../lib/theme.js";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Cached element refs (populated in mount()). */
let els = null;

/** Controllers returned by the connectCards — used to re-sync each card's state
 *  on every onShow(), and by the sandbox toggle's inline "Reconnect" hint. */
let hsCardCtrl = null;
let sfCardCtrl = null;

// ---------------------------------------------------------------------------
// Icons (inline SVG — MV3 CSP blocks remote assets)
// ---------------------------------------------------------------------------

const EYE_OPEN =
  `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>`;
const EYE_OFF =
  `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/><path d="M6.71 6.71A10 10 0 0 0 1 12s4 8 11 8a10 10 0 0 0 5.29-1.5"/>`;

// HubSpot brand chip — white-stroke "sprocket" (3 nodes + connecting lines).
const HUBSPOT_ICON = `
  <svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" aria-hidden="true" width="18" height="18">
    <circle cx="12" cy="5.5" r="2.3"/><circle cx="5.5" cy="17.5" r="2.3"/><circle cx="18.5" cy="17.5" r="2.3"/>
    <line x1="12" y1="7.8" x2="6.9" y2="15.4"/><line x1="12" y1="7.8" x2="17.1" y2="15.4"/><line x1="7.8" y1="17.5" x2="16.2" y2="17.5"/>
  </svg>`;

// Salesforce brand chip — white filled cloud glyph.
const SALESFORCE_ICON = `
  <svg viewBox="0 0 24 24" fill="#fff" aria-hidden="true" width="18" height="18">
    <path d="M9.9 7.2a3.9 3.9 0 0 1 3.05 1.47 2.65 2.65 0 0 1 1.1-.24 2.7 2.7 0 0 1 2.7 2.63 3.1 3.1 0 0 1-.4 6.17H8.1a3.55 3.55 0 0 1-.6-7.05A3.9 3.9 0 0 1 9.9 7.2z"/>
  </svg>`;

// Unlink / disconnect icon — 26x26 compact ghost circle control.
const UNLINK_ICON = `
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="14" height="14">
    <path d="M9 7 7.5 5.5a3.5 3.5 0 0 0-5 5L4 12"/><path d="M15 17l1.5 1.5a3.5 3.5 0 0 0 5-5L20 12"/><line x1="8.5" y1="15.5" x2="15.5" y2="8.5"/>
  </svg>`;

// ---------------------------------------------------------------------------
// mount() — build the UI once
// ---------------------------------------------------------------------------

export function mount(rootEl) {
  injectStyles();

  rootEl.innerHTML = `
    <div class="sv">
      <div class="sv-body">

        <div class="sv-section">
          <p class="sv-caption">Integrations</p>

          <div class="cc card" id="ccHub">
            <div class="cc-icon" style="background:#FF7A59">${HUBSPOT_ICON}</div>
            <div class="cc-body">
              <p class="cc-title">HubSpot</p>
              <p class="cc-sub">Syncs to Contacts</p>
            </div>
            <div class="cc-control"></div>
          </div>

          <div class="cc card" id="ccSf">
            <div class="cc-icon" style="background:#00A1E0">${SALESFORCE_ICON}</div>
            <div class="cc-body">
              <p class="cc-title">Salesforce</p>
              <p class="cc-sub">Creates Leads</p>
            </div>
            <div class="cc-control"></div>
          </div>
        </div>

        <div class="sv-divider"></div>

        <details class="sv-advanced" id="svAiProvider">
          <summary class="sv-advanced-summary">AI provider</summary>
          <div class="sv-advanced-body">
            <p class="sv-desc">Powers Apex's chat, summaries and lead scoring. Pick a provider and bring your own key — it's stored locally and only sent to that provider.</p>

            <div class="sv-field">
              <label class="sv-label" for="svProvider">Provider</label>
              <select id="svProvider" class="input">
                <option value="gemini">Google Gemini</option>
                <option value="openai">OpenAI</option>
                <option value="anthropic">Anthropic (Claude)</option>
              </select>
            </div>

            <div class="sv-field">
              <label class="sv-label" for="svAiKey" id="svKeyLabel">API key</label>
              <input
                id="svAiKey"
                class="input sv-key-input"
                type="password"
                placeholder=""
                spellcheck="false"
                autocomplete="off"
              />
              <button type="button" class="sv-show-key btn btn-ghost" id="svShowKey" aria-label="Toggle key visibility">
                <svg id="svEyeIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="16" height="16">${EYE_OPEN}</svg>
              </button>
            </div>
            <p class="sv-desc sv-desc-tight">Get a key from <a id="svKeyLink" href="#" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline">the provider console</a>.</p>

            <div class="sv-field">
              <label class="sv-label" for="svModel">Model</label>
              <input
                id="svModel"
                class="input sv-mono"
                type="text"
                list="svModelList"
                spellcheck="false"
                autocomplete="off"
              />
              <datalist id="svModelList"></datalist>
            </div>

            <div class="sv-actions">
              <button type="button" class="btn btn-accent" id="svAiSave">Save</button>
              <button type="button" class="btn btn-ghost" id="svOpenChat">Open Chat →</button>
            </div>
          </div>
        </details>

        <div class="sv-divider"></div>

        <div class="sv-section">
          <h2 class="sv-heading">Appearance</h2>
          <p class="sv-desc">Choose how Apex looks. Auto follows your system setting.</p>

          <div class="sv-theme-group" role="radiogroup" aria-label="Theme">
            <label class="sv-theme-opt">
              <input type="radio" name="svTheme" value="auto" />
              <span class="sv-theme-btn">Auto</span>
            </label>
            <label class="sv-theme-opt">
              <input type="radio" name="svTheme" value="light" />
              <span class="sv-theme-btn">Light</span>
            </label>
            <label class="sv-theme-opt">
              <input type="radio" name="svTheme" value="dark" />
              <span class="sv-theme-btn">Dark</span>
            </label>
          </div>
        </div>

        <div class="sv-divider"></div>

        <details class="sv-advanced" id="svAdvanced">
          <summary class="sv-advanced-summary">Advanced</summary>
          <div class="sv-advanced-body">

            <div class="sv-toggle-row">
              <div class="sv-toggle-copy">
                <p class="sv-toggle-title">Use Salesforce sandbox</p>
                <p class="sv-toggle-sub">Authenticate against test.salesforce.com instead of production.</p>
              </div>
              <label class="sv-toggle">
                <input type="checkbox" id="svSfSandbox" />
                <span class="sv-toggle-track"><span class="sv-toggle-thumb"></span></span>
              </label>
            </div>
            <p class="sv-hint" id="svSandboxHint" style="display:none"></p>

            <div class="sv-field">
              <label class="sv-label" for="svProxy">Proxy origin</label>
              <input
                id="svProxy"
                class="input sv-mono"
                type="text"
                placeholder=""
                spellcheck="false"
                autocomplete="off"
              />
              <p class="sv-desc sv-desc-tight">Overrides the default Apex proxy used for HubSpot's OAuth token exchange. Leave blank to use the default. <span class="sv-open-item">OPEN ITEM</span></p>
            </div>

          </div>
        </details>

      </div>
    </div>
  `;

  els = {
    ccHub: rootEl.querySelector("#ccHub"),
    ccSf: rootEl.querySelector("#ccSf"),
    provider: rootEl.querySelector("#svProvider"),
    aiKeyInput: rootEl.querySelector("#svAiKey"),
    keyLabel: rootEl.querySelector("#svKeyLabel"),
    showKey: rootEl.querySelector("#svShowKey"),
    eyeIcon: rootEl.querySelector("#svEyeIcon"),
    keyLink: rootEl.querySelector("#svKeyLink"),
    model: rootEl.querySelector("#svModel"),
    modelList: rootEl.querySelector("#svModelList"),
    aiSave: rootEl.querySelector("#svAiSave"),
    openChat: rootEl.querySelector("#svOpenChat"),
    sandbox: rootEl.querySelector("#svSfSandbox"),
    sandboxHint: rootEl.querySelector("#svSandboxHint"),
    proxy: rootEl.querySelector("#svProxy"),
    themeRadios: [...rootEl.querySelectorAll('input[name="svTheme"]')],
  };

  // --- Connect cards ---------------------------------------------------
  hsCardCtrl = connectCard({
    el: els.ccHub,
    api: hubspot,
    name: "HubSpot",
    copy: { idle: "Syncs to Contacts", connected: "Syncs to Contacts" },
    onChange: refreshConn,
  });
  sfCardCtrl = connectCard({
    el: els.ccSf,
    api: salesforce,
    name: "Salesforce",
    copy: { idle: "Creates Leads", connected: "Creates Leads" },
    onChange: refreshConn,
  });
  refreshConn();

  // --- AI provider -------------------------------------------------------
  els.provider.addEventListener("change", syncProviderFields);
  els.aiSave.addEventListener("click", handleAiSave);
  els.aiKeyInput.addEventListener("keydown", (e) => { if (e.key === "Enter") handleAiSave(); });
  els.model.addEventListener("keydown", (e) => { if (e.key === "Enter") handleAiSave(); });
  els.showKey.addEventListener("click", () => {
    const isPass = els.aiKeyInput.type === "password";
    els.aiKeyInput.type = isPass ? "text" : "password";
    els.eyeIcon.innerHTML = isPass ? EYE_OFF : EYE_OPEN;
  });
  els.openChat.addEventListener("click", () => showView("chat"));

  // --- Appearance ----------------------------------------------------------
  els.themeRadios.forEach((r) => {
    r.addEventListener("change", () => { if (r.checked) setThemePref(r.value); });
  });

  // --- Advanced ------------------------------------------------------------
  els.sandbox.addEventListener("change", handleSandboxChange);
  els.proxy.addEventListener("change", handleProxyChange);
}

// ---------------------------------------------------------------------------
// onShow() — repopulate from storage + re-sync connect cards each activation
// ---------------------------------------------------------------------------

export async function onShow() {
  if (!els) return;

  const [settingsRow, effectiveProxy, themePref] = await Promise.all([
    chrome.storage.local.get(STORAGE.settings),
    proxyOrigin(),
    getThemePref(),
  ]);

  const settings = settingsRow[STORAGE.settings] || {};
  els.provider.value = settings.aiProvider && PROVIDERS[settings.aiProvider] ? settings.aiProvider : "gemini";
  await syncProviderFields();
  els.sandbox.checked = !!settings.sfSandbox;
  els.proxy.value = settings.proxyOrigin || "";
  els.proxy.placeholder = effectiveProxy;
  hideSandboxHint();

  els.themeRadios.forEach((r) => { r.checked = r.value === themePref; });

  hsCardCtrl?.sync();
  sfCardCtrl?.sync();
  refreshConn();
}

// ---------------------------------------------------------------------------
// Connect-card state machine — idle -> connecting -> connected -> error.
// One factory drives both HubSpot and Salesforce cards.
// ---------------------------------------------------------------------------

function connectCard({ el, api, name, copy, onChange }) {
  const sub = el.querySelector(".cc-sub");
  const ctrl = el.querySelector(".cc-control");

  function render(state) {
    sub.classList.remove("cc-err");
    if (state === "idle") {
      sub.textContent = copy.idle;
      ctrl.innerHTML = `<button type="button" class="btn btn-ghost cc-connect">Connect</button>`;
    } else if (state === "connecting") {
      sub.textContent = "Authorizing…";
      ctrl.innerHTML = `<span class="cc-spin" aria-hidden="true"></span><span class="cc-dim">Connecting…</span>`;
    } else if (state === "connected") {
      sub.textContent = copy.connected;
      ctrl.innerHTML =
        `<span class="chip live">Connected</span>` +
        `<button type="button" class="btn-icon compact cc-disconnect" aria-label="Disconnect ${name}">${UNLINK_ICON}</button>`;
    } else if (state === "error") {
      sub.textContent = "Couldn't connect — try again";
      sub.classList.add("cc-err");
      ctrl.innerHTML = `<button type="button" class="btn btn-ghost cc-connect">Retry</button>`;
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
      // Reconnecting means a full OAuth round-trip, so this is not the one-click
      // undo the icon implies.
      const ok = await confirmAction({
        title: `Disconnect ${name}?`,
        body: `Captured leads stay where they are. You'll need to sign in to ${name} again to sync anything new.`,
        confirmLabel: "Disconnect",
      });
      if (!ok) return;
      await api.disconnect();
      render("idle");
      onChange?.();
      toast(`${name} disconnected`, "info");
    });
  }

  function sync() { return api.isConnected().then((c) => render(c ? "connected" : "idle")); }
  sync();

  return { forceIdle: () => render("idle"), sync };
}

// ---------------------------------------------------------------------------
// Header connection dot
// ---------------------------------------------------------------------------

async function refreshConn() {
  const [h, s] = await Promise.all([hubspot.isConnected(), salesforce.isConnected()]);
  setConn(h || s ? "ok" : "err");
}

// ---------------------------------------------------------------------------
// Gemini key save
// ---------------------------------------------------------------------------

// Repopulate the key + model fields (label, link, placeholder, suggestions) for
// whichever provider is selected in the dropdown. Does NOT change the active
// provider — that only commits on Save.
async function syncProviderFields() {
  if (!els) return;
  const p = els.provider.value;
  const meta = PROVIDERS[p];
  els.keyLabel.textContent = `${meta.label} API key`;
  els.aiKeyInput.placeholder = p === "gemini" ? "AIza…" : p === "openai" ? "sk-…" : "sk-ant-…";
  els.keyLink.href = meta.keyUrl;
  els.keyLink.textContent = meta.keyUrl.replace(/^https?:\/\//, "");
  els.modelList.innerHTML = meta.models.map((m) => `<option value="${m}"></option>`).join("");
  els.model.placeholder = meta.defaultModel;
  const [key, model] = await Promise.all([aiKey(p), aiModel(p)]);
  els.aiKeyInput.value = key;
  els.model.value = model;
}

// Save the selected provider's key + model AND make it the active provider.
async function handleAiSave() {
  if (!els) return;
  const p = els.provider.value;
  const meta = PROVIDERS[p];
  const key = els.aiKeyInput.value.trim();

  // Saving an EMPTY field over a stored key deletes it, which doesn't read like a
  // "Save" at all — that one needs asking. A normal save doesn't.
  if (!key && await aiKey(p)) {
    const ok = await confirmAction({
      title: `Remove your ${meta.label} key?`,
      body: "Saving with the field empty deletes the stored key. Chat and group ranking stop working until you add it again.",
      confirmLabel: "Remove key",
    });
    if (!ok) {
      els.aiKeyInput.value = await aiKey(p); // put the key back in the field
      return;
    }
  }

  const model = els.model.value.trim() || meta.defaultModel;
  const settings = await readSettings();
  const aiModels = { ...(settings.aiModels || {}), [p]: model };
  await chrome.storage.local.set({
    [meta.keyStorage]: key,
    [STORAGE.settings]: { ...settings, aiProvider: p, aiModels },
  });
  toast(key ? `${meta.label} key saved` : `${meta.label} key cleared`, "ok");
}

// ---------------------------------------------------------------------------
// Advanced: Salesforce sandbox toggle + proxy origin override
// ---------------------------------------------------------------------------

async function readSettings() {
  return (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
}

async function handleSandboxChange() {
  if (!els) return;
  const sfSandbox = els.sandbox.checked;
  const settings = await readSettings();
  await chrome.storage.local.set({ [STORAGE.settings]: { ...settings, sfSandbox } });

  const connected = await salesforce.isConnected();
  els.sandboxHint.innerHTML = connected
    ? `Disconnect and reconnect Salesforce to switch environments. <button type="button" class="btn btn-ghost sv-hint-btn" id="svSandboxReconnect">Reconnect Salesforce</button>`
    : `This takes effect the next time you connect Salesforce.`;
  els.sandboxHint.style.display = "";
  els.sandboxHint.querySelector("#svSandboxReconnect")?.addEventListener("click", handleSandboxReconnect);
}

async function handleSandboxReconnect() {
  if (!els) return;
  await salesforce.disconnect();
  sfCardCtrl?.forceIdle();
  refreshConn();
  hideSandboxHint();
  toast("Salesforce disconnected — click Connect to sign in again.", "info");
}

function hideSandboxHint() {
  if (!els) return;
  els.sandboxHint.style.display = "none";
  els.sandboxHint.innerHTML = "";
}

async function handleProxyChange() {
  if (!els) return;
  const value = els.proxy.value.trim().replace(/\/$/, "");
  const settings = await readSettings();
  const next = { ...settings };
  if (value) next.proxyOrigin = value;
  else delete next.proxyOrigin;
  await chrome.storage.local.set({ [STORAGE.settings]: next });
  els.proxy.placeholder = await proxyOrigin();
  toast("Proxy origin saved", "ok");
}

// ---------------------------------------------------------------------------
// Scoped styles
// ---------------------------------------------------------------------------

let stylesInjected = false;
function injectStyles() {
  if (stylesInjected) return;
  stylesInjected = true;

  const css = `
    /* Settings view shell */
    .sv { display:flex; flex-direction:column; height:100%; min-height:0; overflow-y:auto; }
    .sv-body { padding:16px 14px; display:flex; flex-direction:column; gap:0; }

    .sv-section { display:flex; flex-direction:column; gap:10px; padding:4px 0 16px; }
    .sv-heading { font-size:13px; font-weight:700; color:var(--color-ink); margin:0 0 2px; }
    .sv-desc { margin:0; font-size:12px; color:var(--color-ink-dim); line-height:1.5; }
    .sv-desc-tight { margin-top:6px; font-size:11px; }

    .sv-caption {
      margin:0 0 2px; font-size:10.5px; font-weight:700; letter-spacing:.06em;
      text-transform:uppercase; color:var(--color-ink-faint);
    }

    .sv-divider { height:1px; background:var(--color-border); margin:0 0 16px; }

    /* Connect cards (Integrations) */
    .cc { display:flex; align-items:center; gap:11px; padding:11px 12px; }
    .cc + .cc { margin-top:8px; }
    .cc-icon {
      width:34px; height:34px; border-radius:10px; flex-shrink:0;
      display:flex; align-items:center; justify-content:center;
    }
    .cc-body { flex:1; min-width:0; display:flex; flex-direction:column; gap:2px; }
    .cc-title { margin:0; font-size:13px; font-weight:600; color:var(--color-ink); }
    .cc-sub { margin:0; font-size:11px; color:var(--color-ink-dim); }
    .cc-sub.cc-err { color:var(--color-red); }
    .cc-control { display:flex; align-items:center; gap:8px; flex-shrink:0; }
    .cc-control .btn { height:32px; min-height:32px; padding:0 14px; }
    .cc-dim { font-size:11.5px; font-weight:600; color:var(--color-ink-dim); white-space:nowrap; }

    /* apexSpin keyframe already defined globally in shared.css. */
    .cc-spin {
      display:inline-block; width:14px; height:14px; border-radius:50%;
      border:2px solid var(--color-border-bright); border-top-color:var(--color-indigo);
      animation:apexSpin .7s linear infinite; flex-shrink:0;
    }

    /* Fields (Gemini key, proxy) */
    .sv-field { display:flex; flex-direction:column; gap:5px; position:relative; }
    .sv-label { font-size:12px; font-weight:650; color:var(--color-ink-dim); }
    .sv-mono { font-family:var(--font-mono); font-size:12.5px; }

    .sv-key-input { padding-right:36px; }
    .sv-show-key {
      position:absolute; right:0; bottom:0;
      width:36px; min-height:36px; padding:0;
      display:flex; align-items:center; justify-content:center;
      border:0; background:transparent; color:var(--color-ink-faint);
    }
    .sv-show-key:hover { color:var(--color-ink); background:transparent; }

    .sv-actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:2px; }

    .sv-open-item {
      display:inline-block; font-family:var(--font-mono); font-size:9.5px; font-weight:600;
      letter-spacing:.03em; color:var(--color-ink-faint); background:var(--color-surface-2);
      border:1px solid var(--color-border); border-radius:4px; padding:1px 5px; vertical-align:1px;
    }

    /* Appearance segmented control (Auto/Light/Dark) */
    .sv-theme-group {
      display:flex; gap:3px; padding:3px; border-radius:10px;
      background:var(--color-surface-2); border:1px solid var(--color-border);
    }
    .sv-theme-opt { flex:1; position:relative; display:flex; }
    .sv-theme-opt input {
      position:absolute; inset:0; margin:0; opacity:0; cursor:pointer;
    }
    .sv-theme-btn {
      flex:1; display:flex; align-items:center; justify-content:center; height:28px;
      border-radius:7px; font-size:11.5px; font-weight:650; color:var(--color-ink-dim);
      cursor:pointer; transition:background var(--motion-fast), color var(--motion-fast);
    }
    .sv-theme-opt input:checked + .sv-theme-btn {
      background:var(--color-surface); color:var(--color-ink); box-shadow:var(--shadow);
    }
    .sv-theme-opt input:focus-visible + .sv-theme-btn {
      outline:2px solid var(--color-indigo); outline-offset:2px;
    }

    /* Advanced <details> */
    .sv-advanced { padding:4px 0 8px; }
    .sv-advanced-summary {
      cursor:pointer; list-style:none; font-size:13px; font-weight:700; color:var(--color-ink);
      display:flex; align-items:center; gap:6px; padding:4px 0;
    }
    .sv-advanced-summary::-webkit-details-marker { display:none; }
    .sv-advanced-summary::before {
      content:""; width:0; height:0; flex-shrink:0;
      border-left:4px solid var(--color-ink-faint); border-top:4px solid transparent; border-bottom:4px solid transparent;
      transition:transform var(--motion-fast);
    }
    .sv-advanced[open] .sv-advanced-summary::before { transform:rotate(90deg); }
    .sv-advanced-body { display:flex; flex-direction:column; gap:14px; padding-top:10px; }

    /* Toggle switch (sandbox) */
    .sv-toggle-row { display:flex; align-items:center; gap:12px; }
    .sv-toggle-copy { flex:1; min-width:0; }
    .sv-toggle-title { margin:0; font-size:12.5px; font-weight:600; color:var(--color-ink); }
    .sv-toggle-sub { margin:2px 0 0; font-size:11px; color:var(--color-ink-dim); line-height:1.4; }
    .sv-toggle { position:relative; display:inline-flex; flex-shrink:0; cursor:pointer; }
    .sv-toggle input {
      position:absolute; inset:0; margin:0; opacity:0; cursor:pointer;
    }
    .sv-toggle-track {
      width:40px; height:24px; border-radius:9999px; background:var(--color-surface-3);
      border:1px solid var(--color-border-bright); position:relative; transition:background var(--motion-fast);
    }
    .sv-toggle-thumb {
      position:absolute; top:2px; left:2px; width:18px; height:18px; border-radius:50%;
      background:var(--color-surface); box-shadow:var(--shadow); transition:transform var(--motion-fast);
    }
    .sv-toggle input:checked + .sv-toggle-track { background:var(--color-accent); border-color:transparent; }
    .sv-toggle input:checked + .sv-toggle-track .sv-toggle-thumb { transform:translateX(16px); }
    .sv-toggle input:focus-visible + .sv-toggle-track { outline:2px solid var(--color-indigo); outline-offset:2px; }

    /* Inline hint (sandbox reconnect prompt) */
    .sv-hint {
      margin:0; padding:8px 10px; font-size:11px; line-height:1.5; color:var(--color-ink-dim);
      background:var(--tint-amber); border-radius:8px; display:flex; align-items:center; gap:8px; flex-wrap:wrap;
    }
    .sv-hint-btn { height:24px; min-height:24px; padding:0 10px; font-size:11px; }
  `;

  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}
