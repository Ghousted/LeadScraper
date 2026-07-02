const $ = (id) => document.getElementById(id);

// --- Connection dot: green if salesUrl + ingestKey are set ---
async function checkConn() {
  const { salesUrl, ingestKey } = await chrome.storage.local.get(["salesUrl", "ingestKey"]);
  const conn = $("conn");
  if (salesUrl && ingestKey) {
    conn.className = "conn ok";
    conn.textContent = "Connected";
  } else {
    conn.className = "conn err";
    conn.textContent = "Not configured";
  }
}
checkConn();

// --- "Open Apex Sales" button ---
$("openBtn").addEventListener("click", async () => {
  if (chrome.sidePanel) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id != null) {
      await chrome.sidePanel.open({ tabId: tab.id });
    }
    window.close();
  } else {
    // Fallback for Chrome < 114: open onboarding page in a new tab.
    chrome.tabs.create({ url: chrome.runtime.getURL("src/onboarding.html") });
    window.close();
  }
});
