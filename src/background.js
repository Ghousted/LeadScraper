// Open the side panel when the toolbar icon is clicked (Chrome 114+).
chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Open onboarding on first install.
chrome.runtime.onInstalled.addListener((d) => {
  if (d.reason === "install") chrome.tabs.create({ url: chrome.runtime.getURL("src/onboarding.html") });
});

// Keyboard shortcut: open the side panel in the active tab.
chrome.commands.onCommand.addListener((cmd, tab) => {
  if (cmd === "open-panel" && chrome.sidePanel) chrome.sidePanel.open({ tabId: tab.id });
});
