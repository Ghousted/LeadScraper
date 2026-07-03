// popup.js — slim launcher: two provider dots (HubSpot + Salesforce) + Open button.
// The toolbar icon normally opens the side panel directly; this popup is the
// fallback surface for browsers without side-panel support.

import * as hubspot from "./lib/hubspot.js";
import * as salesforce from "./lib/salesforce.js";
import { applyTheme } from "./lib/theme.js";

const $ = (id) => document.getElementById(id);

applyTheme();

// --- Two connection dots: green when the provider's OAuth token is present ---
function paint(el, ok, name) {
  el.className = ok ? "conn ok" : "conn";
  el.textContent = `${name} · ${ok ? "Connected" : "Not connected"}`;
}

async function refreshDots() {
  const [h, s] = await Promise.all([hubspot.isConnected(), salesforce.isConnected()]);
  paint($("connHub"), h, "HubSpot");
  paint($("connSf"), s, "Salesforce");
}
refreshDots();

// --- "Open Apex Sales" → side panel (fallback: options page) ---
$("openBtn").addEventListener("click", async () => {
  if (chrome.sidePanel?.open) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id != null) await chrome.sidePanel.open({ tabId: tab.id });
    window.close();
  } else if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
    window.close();
  } else {
    chrome.tabs.create({ url: chrome.runtime.getURL("src/onboarding.html") });
    window.close();
  }
});
