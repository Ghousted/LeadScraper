// src/lib/config.js — central constants + storage keys. OPEN ITEMs marked inline.
export const PROXY_ORIGIN = "https://apex-proxy.apexhuman.workers.dev"; // deployed Cloudflare Worker origin

export const HUBSPOT = {
  clientId: "7a856f2f-b5b0-4324-941d-c628cef85b02",     // public client_id (secret lives in the proxy)
  authUrl: "https://app.hubspot.com/oauth/authorize",
  scopes: "crm.objects.contacts.read crm.objects.contacts.write oauth",
  apiBase: "https://api.hubapi.com",
};

export const SALESFORCE = {
  clientId: "3MVG9GCMQoQ6rpzQga96yT4.JfaYKxniMRjOIVWzIOJb.x867Apb6RA6ji9DtrUtIqAEz4B6.y4PCPaisQJ6T", // consumer key (PKCE public client, no secret)
  loginHostProd: "https://login.salesforce.com",
  loginHostSandbox: "https://test.salesforce.com",
  scopes: "api refresh_token",
  apiVersion: "v60.0",
};

// Interchangeable AI providers for the Chat co-pilot (BYO key each). The active
// provider + per-provider model live in STORAGE.settings; keys live under each
// provider's keyStorage. `models` are datalist suggestions — any id is allowed.
export const PROVIDERS = {
  gemini: {
    label: "Google Gemini",
    keyStorage: "geminiKey",
    keyUrl: "https://aistudio.google.com/apikey",
    base: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite"],
  },
  openai: {
    label: "OpenAI",
    keyStorage: "openaiKey",
    keyUrl: "https://platform.openai.com/api-keys",
    base: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    models: ["gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini"],
  },
  anthropic: {
    label: "Anthropic (Claude)",
    keyStorage: "anthropicKey",
    keyUrl: "https://console.anthropic.com/settings/keys",
    base: "https://api.anthropic.com/v1",
    defaultModel: "claude-3-5-haiku-latest",
    models: ["claude-sonnet-4-5", "claude-3-5-sonnet-latest", "claude-3-5-haiku-latest"],
  },
};

export const STORAGE = {
  hubspot: "hubspot", salesforce: "salesforce",
  geminiKey: "geminiKey", openaiKey: "openaiKey", anthropicKey: "anthropicKey",
  capturedLeads: "capturedLeads", settings: "settings",
  panelView: "panelView", chatThread: "chatThread",
  dismissedLeads: "dismissedLeads", confettiShown: "confettiShown", draft: "draft",
  groupsDraft: "groupsDraft", groupsResults: "groupsResults",
};

export function redirectUrl() { return chrome.identity.getRedirectURL(); } // https://<ext-id>.chromiumapp.org/

export async function proxyOrigin() {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  return (s.proxyOrigin || PROXY_ORIGIN).replace(/\/$/, "");
}

// --- Active AI provider resolution (falls back to Gemini) ------------------
export async function aiProvider() {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  return s.aiProvider && PROVIDERS[s.aiProvider] ? s.aiProvider : "gemini";
}

export async function aiModel(provider) {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  return (s.aiModels && s.aiModels[provider]) || PROVIDERS[provider].defaultModel;
}

export async function aiKey(provider) {
  const k = PROVIDERS[provider].keyStorage;
  return (await chrome.storage.local.get(k))[k] || "";
}
