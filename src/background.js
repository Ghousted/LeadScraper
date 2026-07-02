import { buildCapturePayload } from "./lib/capture.js";
import { runAutonomous } from "./navigator.js";

// Open the side panel when the toolbar icon is clicked (Chrome 114+).
chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ---------------------------------------------------------------------------
// Daily auto-harvest scheduler
// ---------------------------------------------------------------------------

/**
 * Reconcile the "daily-harvest" alarm with the `autoHarvestEnabled` flag.
 * Creates the alarm if enabled, clears it if disabled.
 * Safe to call multiple times — chrome.alarms.create is idempotent when the
 * alarm already exists with the same name.
 */
async function reconcileAlarm() {
  const { autoHarvestEnabled } = await chrome.storage.local.get("autoHarvestEnabled");
  if (autoHarvestEnabled) {
    // periodInMinutes: 1440 = 24 hours. Chrome won't fire sooner than 1 min
    // in unpacked mode; in production the first fire happens after 1440 min.
    chrome.alarms.create("daily-harvest", { periodInMinutes: 1440 });
  } else {
    chrome.alarms.clear("daily-harvest");
  }
}

/**
 * Listen for alarm fires. When "daily-harvest" fires:
 *  1. Load config + selected search id.
 *  2. Fetch the search list and find the chosen search.
 *  3. Run the autonomous navigator (same code path as RUN_AUTONOMOUS message).
 *  4. Notify the user with the number of leads stored.
 *
 * Known limitation (v1): chrome.alarms only fire while Chrome is running, and
 * the MV3 service worker can be suspended mid-run. navigator.js's keep-alive
 * heartbeat mitigates this but cannot fully prevent suspension for very long
 * runs. This is best-effort for v1; a persistent offscreen document or native
 * messaging relay would be needed for a fully reliable nightly runner.
 */
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "daily-harvest") return;

  const iconUrl = chrome.runtime.getURL("icons/icon-128.png");

  try {
    const { salesUrl: rawUrl, ingestKey, selectedSearchId } = await chrome.storage.local.get([
      "salesUrl",
      "ingestKey",
      "selectedSearchId",
    ]);

    const salesUrl = (rawUrl || "").replace(/\/$/, "");

    if (!salesUrl || !ingestKey || !selectedSearchId) {
      chrome.notifications.create("harvest-config-missing", {
        type: "basic",
        iconUrl,
        title: "Apex Sales — Scheduled Harvest",
        message: "Auto-harvest skipped: open Apex Sales and pick a search to enable overnight runs.",
      });
      return;
    }

    // Fetch available searches from the backend.
    const res = await fetch(`${salesUrl}/api/capture/searches`, {
      headers: { "x-tarsi-key": ingestKey },
    });
    if (!res.ok) throw new Error(`Searches fetch failed (${res.status})`);
    const { searches = [] } = await res.json().catch(() => ({}));

    const search = searches.find((s) => s.id === selectedSearchId);
    if (!search) throw new Error(`Selected search "${selectedSearchId}" not found in search list`);

    // Run the autonomous harvest — same function used by RUN_AUTONOMOUS handler.
    await runAutonomous({ salesUrl, ingestKey, search });

    // Read stored count from runStatus (navigator.js writes this).
    const { runStatus } = await chrome.storage.local.get("runStatus");
    const stored = runStatus?.stored ?? 0;

    chrome.notifications.create("harvest-complete", {
      type: "basic",
      iconUrl,
      title: "Apex Sales — Overnight Run",
      message: `${stored} new lead${stored === 1 ? "" : "s"} captured.`,
    });
  } catch (e) {
    chrome.notifications.create("harvest-error", {
      type: "basic",
      iconUrl,
      title: "Apex Sales — Scheduled Harvest Failed",
      message: String(e?.message || e),
    });
  }
});

// Reconcile alarm state on install/update and on browser startup.
chrome.runtime.onInstalled.addListener((d) => {
  if (d.reason === "install") chrome.tabs.create({ url: chrome.runtime.getURL("src/onboarding.html") });
  reconcileAlarm();
});

chrome.runtime.onStartup.addListener(() => {
  reconcileAlarm();
});

// Re-reconcile whenever autoHarvestEnabled is toggled in storage.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "autoHarvestEnabled" in changes) reconcileAlarm();
});

// Keyboard shortcut: open the side panel in the active tab.
chrome.commands.onCommand.addListener((cmd, tab) => {
  if (cmd === "open-panel" && chrome.sidePanel) chrome.sidePanel.open({ tabId: tab.id });
});

async function cfg() {
  const { salesUrl, ingestKey } = await chrome.storage.local.get(["salesUrl", "ingestKey"]);
  return { salesUrl: (salesUrl || "").replace(/\/$/, ""), ingestKey: ingestKey || "" };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "SEND_CAPTURE") {
    (async () => {
      const { salesUrl, ingestKey } = await cfg();
      if (!salesUrl || !ingestKey) return sendResponse({ error: "Configure SalesOS URL + ingest key first." });
      const payload = buildCapturePayload(msg.missionId, msg.platform, msg.context, msg.posts);
      if (!payload.posts.length) return sendResponse({ error: "No posts found on this page to harvest." });
      try {
        const res = await fetch(`${salesUrl}/api/capture`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-tarsi-key": ingestKey },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return sendResponse({ error: data?.error || `Capture failed (${res.status})` });
        sendResponse({ ok: true, ...data });
      } catch (e) {
        sendResponse({ error: String(e?.message || e) });
      }
    })();
    return true; // async
  }
  if (msg?.type === "RUN_AUTONOMOUS") {
    (async () => {
      const { salesUrl, ingestKey } = await cfg();
      if (!salesUrl || !ingestKey) return sendResponse({ error: "Configure SalesOS URL + ingest key first." });
      sendResponse({ ok: true }); // ack immediately; progress goes through chrome.storage
      runAutonomous({ salesUrl, ingestKey, search: msg.search }).catch((e) =>
        chrome.storage.local.set({ runStatus: { text: "Run failed: " + (e?.message || e), done: true, at: Date.now() } }),
      );
    })();
    return true;
  }
});
