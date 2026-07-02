/**
 * onboarding.js — Apex Sales full-tab setup wizard.
 *
 * Storage keys written:
 *   salesUrl            (string)  — trimmed workspace URL (no trailing slash)
 *   ingestKey           (string)  — API ingest key
 *   autoHarvestEnabled  (boolean) — daily auto-harvest toggle; read by Task 10 scheduler
 */

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------
const stepCards = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(".step-card"));
const stepDots  = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(".step-dot"));
const stepLines = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(".step-line"));

const salesUrlEl    = /** @type {HTMLInputElement} */ (document.getElementById("salesUrl"));
const ingestKeyEl   = /** @type {HTMLInputElement} */ (document.getElementById("ingestKey"));
const toggleVisBtn  = /** @type {HTMLButtonElement} */ (document.getElementById("toggleVis"));
const eyeIcon       = document.getElementById("eyeIcon");
const keyLink       = /** @type {HTMLAnchorElement} */ (document.getElementById("keyLink"));
const testResultEl  = document.getElementById("testResult");
const connectTestBtn = /** @type {HTMLButtonElement} */ (document.getElementById("connect-test"));
const connectNextBtn = /** @type {HTMLButtonElement} */ (document.getElementById("connect-next"));

const autoHarvestCb   = /** @type {HTMLInputElement} */ (document.getElementById("autoHarvestEnabled"));

const advancedToggle = /** @type {HTMLButtonElement} */ (document.getElementById("advanced-toggle"));
const advancedBody   = document.getElementById("advanced-body");

// ---------------------------------------------------------------------------
// Step router
// ---------------------------------------------------------------------------
let currentStep = 0;

function goToStep(n) {
  stepCards.forEach((el, i) => {
    el.classList.toggle("active", i === n);
  });
  stepDots.forEach((el, i) => {
    el.classList.remove("active", "done");
    if (i === n) el.classList.add("active");
    else if (i < n) {
      el.classList.add("done");
      // Replace number text with checkmark via CSS ::after, but clear inner text
      const dot = el.querySelector(".dot");
      if (dot) dot.textContent = "";
    }
  });
  stepLines.forEach((el, i) => {
    el.classList.toggle("done", i < n);
  });
  currentStep = n;
}

// ---------------------------------------------------------------------------
// Persist + load config
// ---------------------------------------------------------------------------
async function loadConfig() {
  const stored = await chrome.storage.local.get([
    "salesUrl", "ingestKey", "autoHarvestEnabled",
  ]);
  if (stored.salesUrl)    salesUrlEl.value   = stored.salesUrl;
  if (stored.ingestKey)   ingestKeyEl.value  = stored.ingestKey;
  if (typeof stored.autoHarvestEnabled === "boolean") {
    autoHarvestCb.checked = stored.autoHarvestEnabled;
  }
  updateKeyLink();
}

async function saveConfig() {
  const url = salesUrlEl.value.trim().replace(/\/$/, "");
  const key = ingestKeyEl.value.trim();
  if (url) salesUrlEl.value = url;  // reflect trimmed value
  await chrome.storage.local.set({ salesUrl: url, ingestKey: key });
}

async function saveAdvanced() {
  await chrome.storage.local.set({
    autoHarvestEnabled: autoHarvestCb.checked,
  });
}

// ---------------------------------------------------------------------------
// "Where's my ingest key?" link
// ---------------------------------------------------------------------------
function updateKeyLink() {
  const url = salesUrlEl.value.trim().replace(/\/$/, "");
  if (url) {
    keyLink.href = `${url}/settings`;
    keyLink.textContent = "Where's my ingest key? (opens Settings)";
  } else {
    keyLink.href = "#";
    keyLink.textContent = "Where's my ingest key? (enter your SalesOS URL first)";
  }
}

salesUrlEl.addEventListener("input", updateKeyLink);

keyLink.addEventListener("click", (e) => {
  const url = salesUrlEl.value.trim().replace(/\/$/, "");
  if (!url) {
    e.preventDefault();
    salesUrlEl.focus();
  }
});

// ---------------------------------------------------------------------------
// Password visibility toggle
// ---------------------------------------------------------------------------
const eyeOpenSvg = `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>`;
const eyeOffSvg  = `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/>`;

toggleVisBtn.addEventListener("click", () => {
  const isText = ingestKeyEl.type === "text";
  ingestKeyEl.type = isText ? "password" : "text";
  if (eyeIcon) eyeIcon.innerHTML = isText ? eyeOpenSvg : eyeOffSvg;
  toggleVisBtn.setAttribute("aria-label", isText ? "Show ingest key" : "Hide ingest key");
});

// ---------------------------------------------------------------------------
// Test connection
// ---------------------------------------------------------------------------
function showTestResult(cls, msg) {
  testResultEl.className = `test-result show ${cls}`;
  testResultEl.textContent = msg;
}

connectTestBtn.addEventListener("click", async () => {
  const url = salesUrlEl.value.trim().replace(/\/$/, "");
  const key = ingestKeyEl.value.trim();

  if (!url || !key) {
    showTestResult("err", "Enter both a SalesOS URL and ingest key first.");
    return;
  }

  connectTestBtn.disabled = true;
  connectTestBtn.textContent = "Testing…";
  testResultEl.className = "test-result";
  testResultEl.textContent = "";

  try {
    const res = await fetch(`${url}/api/capture/searches`, {
      method: "GET",
      headers: { "x-tarsi-key": key },
    });

    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const count = Array.isArray(data?.searches) ? data.searches.length : 0;
      showTestResult("ok", `Connected · ${count} search${count !== 1 ? "es" : ""} found`);
      await saveConfig();
      connectNextBtn.disabled = false;
    } else if (res.status === 401 || res.status === 403) {
      showTestResult("err", "Invalid key — check your ingest key and try again.");
    } else {
      showTestResult("err", `Unexpected response (${res.status}) — check your SalesOS URL.`);
    }
  } catch {
    showTestResult("err", "Couldn't reach SalesOS — check the URL and your internet connection.");
  } finally {
    connectTestBtn.disabled = false;
    connectTestBtn.textContent = "Test connection";
  }
});

// Also save whenever fields change (so "skip" still persists partial config)
salesUrlEl.addEventListener("change", saveConfig);
ingestKeyEl.addEventListener("change", saveConfig);

// ---------------------------------------------------------------------------
// Navigation buttons
// ---------------------------------------------------------------------------
document.getElementById("welcome-next").addEventListener("click", () => goToStep(1));

document.getElementById("connect-skip").addEventListener("click", async () => {
  await saveConfig();
  goToStep(2);
});

connectNextBtn.addEventListener("click", async () => {
  await saveConfig();
  goToStep(2);
});

document.getElementById("done-btn").addEventListener("click", () => window.close());

// ---------------------------------------------------------------------------
// Advanced collapsible
// ---------------------------------------------------------------------------
advancedToggle.addEventListener("click", () => {
  const open = advancedBody.classList.toggle("open");
  advancedToggle.classList.toggle("open", open);
  advancedToggle.setAttribute("aria-expanded", String(open));
});

autoHarvestCb.addEventListener("change", saveAdvanced);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
loadConfig();
