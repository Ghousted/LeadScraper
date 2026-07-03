// src/lib/config.js — central constants + storage keys. OPEN ITEMs marked inline.
export const PROXY_ORIGIN = "https://apex-proxy.example.workers.dev"; // OPEN ITEM 1 — deployed Worker origin

export const HUBSPOT = {
  clientId: "OPEN_ITEM_2_HUBSPOT_CLIENT_ID",           // OPEN ITEM 2 — public client_id
  authUrl: "https://app.hubspot.com/oauth/authorize",
  scopes: "crm.objects.contacts.read crm.objects.contacts.write oauth",
  apiBase: "https://api.hubapi.com",
};

export const SALESFORCE = {
  clientId: "OPEN_ITEM_3_SF_CONSUMER_KEY",             // OPEN ITEM 3 — connected-app consumer key
  loginHostProd: "https://login.salesforce.com",
  loginHostSandbox: "https://test.salesforce.com",
  scopes: "api refresh_token",
  apiVersion: "v60.0",
};

export const GEMINI = {
  defaultModel: "gemini-2.0-flash",                    // OPEN ITEM 5 — model id
  base: "https://generativelanguage.googleapis.com/v1beta",
};

export const STORAGE = {
  hubspot: "hubspot", salesforce: "salesforce", geminiKey: "geminiKey",
  capturedLeads: "capturedLeads", settings: "settings",
  panelView: "panelView", chatThread: "chatThread",
  dismissedLeads: "dismissedLeads", confettiShown: "confettiShown", draft: "draft",
};

export function redirectUrl() { return chrome.identity.getRedirectURL(); } // https://<ext-id>.chromiumapp.org/

export async function proxyOrigin() {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  return (s.proxyOrigin || PROXY_ORIGIN).replace(/\/$/, "");
}

export async function geminiModel() {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  return s.geminiModel || GEMINI.defaultModel;
}
