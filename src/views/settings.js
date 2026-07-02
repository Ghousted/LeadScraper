// ============================================================================
// Apex Sales — Settings view
// Lets the user configure their SalesOS URL + ingest key.
//
// Ported from popup-original.js loadCfg / save handler, elevated to the
// side-panel view contract.
//
// Fields (bound to chrome.storage.local):
//   salesUrl   — base URL, e.g. https://app.mysales.io
//   ingestKey  — x-tarsi-key header value
//
// On save: chrome.storage.local.set → setConn("ok") → toast("Saved").
//
// Test Connection: GET {salesUrl}/api/capture/searches with x-tarsi-key header
//   200   → "Connected · N searches" (chip.live)
//   401/403 → "Invalid key" (chip.danger)
//   network error → "Couldn't reach SalesOS" (chip.warn)
//
// Advanced config: link to chrome.runtime.openOptionsPage() or onboarding.html.
//
// Conforms to view contract: export mount(rootEl) + onShow().
// ============================================================================

import { getCfg, setConn, toast } from "../panel.js";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Cached element refs (populated in mount()). */
let els = null;

// ---------------------------------------------------------------------------
// mount() — build the UI once
// ---------------------------------------------------------------------------

export function mount(rootEl) {
  injectStyles();

  rootEl.innerHTML = `
    <div class="sv">
      <div class="sv-body">

        <div class="sv-section">
          <h2 class="sv-heading">Connection</h2>
          <p class="sv-desc">Connect to your SalesOS tenant to sync leads and run harvests.</p>

          <div class="sv-field">
            <label class="sv-label" for="svSalesUrl">SalesOS URL</label>
            <input
              id="svSalesUrl"
              class="input"
              type="url"
              placeholder="https://app.yoursalesOS.com"
              spellcheck="false"
              autocomplete="off"
            />
          </div>

          <div class="sv-field">
            <label class="sv-label" for="svIngestKey">Ingest key</label>
            <input
              id="svIngestKey"
              class="input sv-key-input"
              type="password"
              placeholder="sk-…"
              spellcheck="false"
              autocomplete="off"
            />
            <button type="button" class="sv-show-key btn btn-ghost" id="svShowKey" aria-label="Toggle key visibility">
              <svg id="svEyeIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="16" height="16"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
            </button>
          </div>

          <div class="sv-actions">
            <button type="button" class="btn btn-accent sv-save" id="svSave">Save</button>
            <button type="button" class="btn btn-ghost sv-test" id="svTest">Test connection</button>
          </div>

          <div class="sv-test-result" id="svTestResult" style="display:none"></div>
        </div>

        <div class="sv-divider"></div>

        <div class="sv-section">
          <h2 class="sv-heading">Advanced</h2>
          <p class="sv-desc">Open the full onboarding page to configure advanced options, manage integrations, or reset your setup.</p>
          <button type="button" class="btn btn-ghost sv-options" id="svOptions">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="15" height="15"><circle cx="12" cy="12" r="3"/><path d="M19.07 4.93l-1.41 1.41M4.93 4.93l1.41 1.41M12 2v2M12 20v2M20 12h2M2 12h2M19.07 19.07l-1.41-1.41M4.93 19.07l1.41-1.41"/></svg>
            Open onboarding &amp; options
          </button>
        </div>

      </div>
    </div>
  `;

  els = {
    urlInput: rootEl.querySelector("#svSalesUrl"),
    keyInput: rootEl.querySelector("#svIngestKey"),
    showKey: rootEl.querySelector("#svShowKey"),
    eyeIcon: rootEl.querySelector("#svEyeIcon"),
    save: rootEl.querySelector("#svSave"),
    test: rootEl.querySelector("#svTest"),
    testResult: rootEl.querySelector("#svTestResult"),
    options: rootEl.querySelector("#svOptions"),
  };

  els.save.addEventListener("click", handleSave);
  els.test.addEventListener("click", handleTest);
  els.options.addEventListener("click", openOptions);

  // Toggle password visibility.
  els.showKey.addEventListener("click", () => {
    const isPass = els.keyInput.type === "password";
    els.keyInput.type = isPass ? "text" : "password";
    els.eyeIcon.innerHTML = isPass
      ? `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/><path d="M6.71 6.71A10 10 0 0 0 1 12s4 8 11 8a10 10 0 0 0 5.29-1.5"/>`
      : `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>`;
  });

  // Allow Enter in either field to trigger save.
  [els.urlInput, els.keyInput].forEach((inp) => {
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") handleSave(); });
  });
}

// ---------------------------------------------------------------------------
// onShow() — load config from storage each time the view is activated
// ---------------------------------------------------------------------------

export function onShow() {
  if (!els) return;
  getCfg().then(({ salesUrl, ingestKey }) => {
    els.urlInput.value = salesUrl || "";
    els.keyInput.value = ingestKey || "";
    hideTestResult();
  });
}

// ---------------------------------------------------------------------------
// Save
// ---------------------------------------------------------------------------

async function handleSave() {
  if (!els) return;

  const salesUrl = els.urlInput.value.trim().replace(/\/$/, "");
  const ingestKey = els.keyInput.value.trim();

  if (!salesUrl) {
    shake(els.urlInput);
    toast("Enter your SalesOS URL first", "warn");
    return;
  }

  await chrome.storage.local.set({ salesUrl, ingestKey });
  setConn("ok");
  toast("Saved", "ok");
  hideTestResult();
}

// ---------------------------------------------------------------------------
// Test connection
// ---------------------------------------------------------------------------

async function handleTest() {
  if (!els) return;

  const salesUrl = els.urlInput.value.trim().replace(/\/$/, "");
  const ingestKey = els.keyInput.value.trim();

  if (!salesUrl || !ingestKey) {
    toast("Fill in both fields before testing", "warn");
    return;
  }

  setBusy(els.test, "Testing…");
  hideTestResult();

  try {
    const res = await fetch(`${salesUrl}/api/capture/searches`, {
      headers: { "x-tarsi-key": ingestKey },
    });

    if (res.status === 401 || res.status === 403) {
      showTestResult("Invalid key", "danger");
      clearBusy(els.test, "Test connection");
      return;
    }

    if (!res.ok) {
      showTestResult(`Server error (${res.status})`, "warn");
      clearBusy(els.test, "Test connection");
      return;
    }

    const data = await res.json().catch(() => ({}));
    const count = (data.searches || []).length;
    showTestResult(`Connected · ${count} search${count === 1 ? "" : "es"}`, "live");
  } catch {
    showTestResult("Couldn't reach SalesOS", "warn");
  } finally {
    clearBusy(els.test, "Test connection");
  }
}

function showTestResult(msg, tone) {
  if (!els) return;
  els.testResult.textContent = msg;
  els.testResult.className = `sv-test-result chip ${tone || ""}`;
  els.testResult.style.display = "";
}

function hideTestResult() {
  if (!els) return;
  els.testResult.style.display = "none";
  els.testResult.textContent = "";
  els.testResult.className = "sv-test-result";
}

// ---------------------------------------------------------------------------
// Options page
// ---------------------------------------------------------------------------

function openOptions() {
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else {
    // Fallback: open onboarding.html directly.
    chrome.tabs.create({ url: chrome.runtime.getURL("src/onboarding.html") });
  }
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

function setBusy(btn, label) {
  if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
  btn.innerHTML = `<span class="sv-spin"></span> ${label}`;
  btn.disabled = true;
}

function clearBusy(btn, label) {
  if (btn.dataset.origHtml) {
    btn.innerHTML = btn.dataset.origHtml;
    delete btn.dataset.origHtml;
  } else if (label) {
    btn.textContent = label;
  }
  btn.disabled = false;
}

function shake(el) {
  el.classList.remove("sv-shake");
  void el.offsetWidth; // force reflow so the animation restarts
  el.classList.add("sv-shake");
  el.addEventListener("animationend", () => el.classList.remove("sv-shake"), { once: true });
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
    /* Settings view shell */
    .sv { display:flex; flex-direction:column; height:100%; min-height:0; overflow-y:auto; }
    .sv-body { padding:16px 14px; display:flex; flex-direction:column; gap:0; }

    .sv-section { display:flex; flex-direction:column; gap:10px; padding:4px 0 16px; }
    .sv-heading { font-size:13px; font-weight:700; color:var(--color-ink); margin:0 0 2px; }
    .sv-desc { margin:0; font-size:12px; color:var(--color-ink-dim); line-height:1.5; }

    .sv-divider { height:1px; background:var(--color-border); margin:0 0 12px; }

    /* Fields */
    .sv-field { display:flex; flex-direction:column; gap:5px; position:relative; }
    .sv-label { font-size:12px; font-weight:650; color:var(--color-ink-dim); }

    /* Key input + eye toggle */
    .sv-key-input { padding-right:36px; }
    .sv-show-key {
      position:absolute; right:0; bottom:0;
      width:36px; min-height:36px; padding:0;
      display:flex; align-items:center; justify-content:center;
      border:0; background:transparent; color:var(--color-ink-faint);
    }
    .sv-show-key:hover { color:var(--color-ink); background:transparent; }

    /* Actions row */
    .sv-actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:2px; }
    .sv-save { min-width:72px; }
    .sv-test { font-size:13px; }

    /* Test result chip */
    .sv-test-result { display:inline-flex; margin-top:4px; }

    /* Options link */
    .sv-options { font-size:13px; gap:6px; }

    /* Busy spinner */
    @keyframes sv-spin { to { transform:rotate(360deg); } }
    .sv-spin {
      display:inline-block; width:14px; height:14px; border-radius:50%;
      border:2px solid currentColor; border-top-color:transparent;
      animation:sv-spin 0.7s linear infinite;
    }

    /* Shake for empty URL */
    @keyframes sv-shake {
      0%,100% { transform:translateX(0); }
      20%      { transform:translateX(-5px); }
      40%      { transform:translateX(5px); }
      60%      { transform:translateX(-3px); }
      80%      { transform:translateX(3px); }
    }
    .sv-shake { animation:sv-shake 0.3s ease-out; }
  `;

  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}
