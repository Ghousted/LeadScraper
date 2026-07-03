// src/lib/salesforce.js — Salesforce connector: in-extension PKCE OAuth (public client, no
// secret), refresh-on-401, and Lead query/create.
import { SALESFORCE, STORAGE, redirectUrl } from "./config.js";
import { launchFlow, genVerifier, genChallenge, genState } from "./oauth.js";

const KEY = STORAGE.salesforce;

async function loginHost() {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  return s.sfSandbox ? SALESFORCE.loginHostSandbox : SALESFORCE.loginHostProd;
}
async function read() { return (await chrome.storage.local.get(KEY))[KEY]; }
export async function isConnected() { return !!(await read())?.accessToken; }
export async function disconnect() { await chrome.storage.local.remove(KEY); }

function instanceLabel(u) { try { return new URL(u).host; } catch { return u; } }

export async function connect() {
  const host = await loginHost();
  const verifier = genVerifier(), challenge = await genChallenge(verifier), state = genState();
  const authUrl = `${host}/services/oauth2/authorize?response_type=code`
    + `&client_id=${encodeURIComponent(SALESFORCE.clientId)}&redirect_uri=${encodeURIComponent(redirectUrl())}`
    + `&scope=${encodeURIComponent(SALESFORCE.scopes)}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`;
  const { code } = await launchFlow({ authUrl, expectState: state });
  const form = new URLSearchParams({ grant_type: "authorization_code", code,
    client_id: SALESFORCE.clientId, redirect_uri: redirectUrl(), code_verifier: verifier }); // NO client_secret
  const r = await fetch(`${host}/services/oauth2/token`, { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
  const data = await r.json();
  if (!r.ok || !data.access_token) throw new Error(data.error_description || "Salesforce token exchange failed");
  await chrome.storage.local.set({ [KEY]: { accessToken: data.access_token, refreshToken: data.refresh_token,
    instanceUrl: (data.instance_url || "").replace(/\/$/, ""), issuedAt: Date.now(),
    accountLabel: instanceLabel(data.instance_url) } });
  return read();
}

export async function refresh() {
  const host = await loginHost(); const t = await read();
  if (!t?.refreshToken) throw new Error("not_connected");
  const form = new URLSearchParams({ grant_type: "refresh_token",
    client_id: SALESFORCE.clientId, refresh_token: t.refreshToken }); // NO secret for a public client (OPEN ITEM 3)
  const r = await fetch(`${host}/services/oauth2/token`, { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
  const data = await r.json();
  if (!r.ok || !data.access_token) { await disconnect(); const e = new Error("refresh_failed"); e.reconnect = "salesforce"; throw e; }
  await chrome.storage.local.set({ [KEY]: { ...t, accessToken: data.access_token,
    instanceUrl: (data.instance_url || t.instanceUrl).replace(/\/$/, ""), issuedAt: Date.now() } });
  return read();
}
export async function withToken() {
  const t = await read(); if (!t?.accessToken) throw new Error("not_connected");
  return { token: t.accessToken, instanceUrl: t.instanceUrl };
}
// Refresh-on-401 wrapper used by query/create.
async function apiFetch(path, init) {
  let { token, instanceUrl } = await withToken();
  let r = await fetch(`${instanceUrl}${path}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } });
  if (r.status === 401) { ({ token, instanceUrl } = { token: (await refresh()).accessToken, instanceUrl: (await read()).instanceUrl });
    r = await fetch(`${instanceUrl}${path}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } }); }
  return r;
}
function recordUrl(instanceUrl, id) { return `${instanceUrl}/lightning/r/Lead/${id}/view`; }

const soql = (v) => String(v).replace(/'/g, "\\'");
export async function queryLead({ email, name }) {
  const where = email ? `Email='${soql(email)}'` : `Name LIKE '%${soql(name)}%'`;
  const q = encodeURIComponent(`SELECT Id, Name FROM Lead WHERE ${where} LIMIT 1`);
  const r = await apiFetch(`/services/data/${SALESFORCE.apiVersion}/query?q=${q}`, { headers: {} });
  if (!r.ok) throw new Error(`sf_query_${r.status}`);
  const rec = (await r.json()).records?.[0]; const { instanceUrl } = await withToken();
  return rec ? { id: rec.Id, url: recordUrl(instanceUrl, rec.Id) } : null;
}

export async function createLead(lead) {
  const body = Object.fromEntries(Object.entries({
    LastName: lead.lastName || lead.name || "Unknown", FirstName: lead.firstName || undefined,
    Company: lead.company || "Unknown", Title: lead.title || undefined, Email: lead.email || undefined,
    Website: lead.url || undefined, LeadSource: "Apex Sales" }).filter(([, v]) => v !== undefined));
  const r = await apiFetch(`/services/data/${SALESFORCE.apiVersion}/sobjects/Lead`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error((Array.isArray(data) ? data[0]?.message : data.message) || `sf_create_${r.status}`);
  const { instanceUrl } = await withToken();
  return { id: data.id, url: recordUrl(instanceUrl, data.id) };
}
