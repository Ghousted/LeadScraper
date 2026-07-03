// src/lib/hubspot.js — HubSpot connector: OAuth (via proxy), token refresh, Contacts search/create.
import { HUBSPOT, STORAGE, redirectUrl, proxyOrigin } from "./config.js";
import { launchFlow, genState } from "./oauth.js";

const KEY = STORAGE.hubspot, EARLY_MS = 60000;

export async function connect() {
  const state = genState();
  const authUrl = `${HUBSPOT.authUrl}?client_id=${encodeURIComponent(HUBSPOT.clientId)}`
    + `&redirect_uri=${encodeURIComponent(redirectUrl())}&scope=${encodeURIComponent(HUBSPOT.scopes)}&state=${state}`;
  const { code } = await launchFlow({ authUrl, expectState: state });
  const r = await fetch(`${await proxyOrigin()}/hubspot/token`, { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, redirect_uri: redirectUrl() }) });
  const data = await r.json();
  if (!r.ok || !data.access_token) throw new Error(data.message || data.error || "HubSpot token exchange failed");
  await store(data);
  await fetchAccount().catch(() => {}); // best-effort portalId/label for Open-in-CRM
  return read();
}

async function store(data) {
  const prev = await read();
  await chrome.storage.local.set({ [KEY]: {
    accessToken: data.access_token, refreshToken: data.refresh_token || prev?.refreshToken,
    expiresAt: Date.now() + (data.expires_in || 1800) * 1000,
    portalId: prev?.portalId, accountLabel: prev?.accountLabel } });
}
async function read() { return (await chrome.storage.local.get(KEY))[KEY]; }
export async function isConnected() { return !!(await read())?.accessToken; }
export async function disconnect() { await chrome.storage.local.remove(KEY); }

export async function refresh() {
  const t = await read(); if (!t?.refreshToken) throw new Error("not_connected");
  const r = await fetch(`${await proxyOrigin()}/hubspot/refresh`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: t.refreshToken }) });
  const data = await r.json();
  if (!r.ok || !data.access_token) { await disconnect(); const e = new Error("refresh_failed"); e.reconnect = "hubspot"; throw e; }
  await store({ ...data, refresh_token: data.refresh_token || t.refreshToken });
  return (await read()).accessToken;
}
export async function withToken() {
  const t = await read(); if (!t?.accessToken) throw new Error("not_connected");
  return Date.now() > t.expiresAt - EARLY_MS ? refresh() : t.accessToken;
}
async function fetchAccount() {
  const token = await withToken();
  const r = await fetch(`${HUBSPOT.apiBase}/account-info/v3/details`, { headers: { authorization: `Bearer ${token}` } });
  if (!r.ok) return; const a = await r.json(); const t = await read();
  await chrome.storage.local.set({ [KEY]: { ...t, portalId: a.portalId, accountLabel: a.companyName || String(a.portalId) } });
}
function contactUrl(id, portalId) {
  return portalId ? `https://app.hubspot.com/contacts/${portalId}/record/0-1/${id}`
                  : `https://app.hubspot.com/contacts/contact/${id}`;
}

function authError(status, message) {
  const e = new Error(message);
  if (status === 401) e.reconnect = "hubspot"; // revoked-before-expiry → UI reconnect flow catches it
  return e;
}

export async function searchContact({ email, name }) {
  const token = await withToken(); const t = await read();
  const filters = email ? [{ propertyName: "email", operator: "EQ", value: email }]
                        : [{ propertyName: "firstname", operator: "CONTAINS_TOKEN", value: (name || "").split(" ")[0] }];
  const r = await fetch(`${HUBSPOT.apiBase}/crm/v3/objects/contacts/search`, { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ filterGroups: [{ filters }], properties: ["email","firstname","lastname"], limit: 1 }) });
  if (!r.ok) throw authError(r.status, `hubspot_search_${r.status}`);
  const hit = (await r.json()).results?.[0];
  return hit ? { id: hit.id, url: contactUrl(hit.id, t?.portalId) } : null;
}

export async function createContact(lead) {
  const token = await withToken(); const t = await read();
  const properties = Object.fromEntries(Object.entries({
    email: lead.email, firstname: lead.firstName, lastname: lead.lastName,
    jobtitle: lead.title, company: lead.company, website: lead.url }).filter(([, v]) => v));
  const r = await fetch(`${HUBSPOT.apiBase}/crm/v3/objects/contacts`, { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ properties }) });
  const data = await r.json();
  if (!r.ok) throw authError(r.status, data.message || `hubspot_create_${r.status}`);
  return { id: data.id, url: contactUrl(data.id, t?.portalId) };
}
