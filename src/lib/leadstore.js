// src/lib/leadstore.js — local store for leads captured during scraping, with
// per-CRM sync status. Thin persistence layer over chrome.storage.local under
// STORAGE.capturedLeads: no CRM API calls here (see hubspot.js / salesforce.js) —
// the capture pipeline orchestrates those and calls setSync() with the result.

import { STORAGE } from "./config.js";

const KEY = STORAGE.capturedLeads;

/** Generate a fresh unique lead id. */
export function newId() {
  return `lead_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Stable identity key for dedup: prefer email (case-insensitive), else
 * name+company (case/space-insensitive), so the same person captured twice —
 * e.g. from two different pages, with different ids — is still recognized as
 * the same lead.
 */
function dedupeKey(lead) {
  const email = String(lead.email || "").trim().toLowerCase();
  if (email) return `email:${email}`;
  const name = String(lead.name || `${lead.firstName || ""} ${lead.lastName || ""}`)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const company = String(lead.company || "").trim().toLowerCase();
  return `name+company:${name}|${company}`;
}

/** All captured leads (most-recently-added/updated leads are unshifted to the front). */
export async function all() {
  return (await chrome.storage.local.get(KEY))[KEY] || [];
}

/** A single captured lead by id, or null if not found. */
export async function byId(id) {
  return (await all()).find((l) => l.id === id) || null;
}

/**
 * Insert or update a captured lead. Dedups first by `id` (exact match), then —
 * if no id match — by a stable identity key (email, or name+company), so
 * capturing the same person twice UPDATES the existing record instead of
 * creating a duplicate. Returns the stored (merged) lead, which keeps the
 * existing record's id on a dedup-key match.
 */
export async function upsert(lead) {
  const list = await all();
  let i = list.findIndex((l) => l.id === lead.id);
  if (i < 0) {
    const key = dedupeKey(lead);
    i = list.findIndex((l) => dedupeKey(l) === key);
  }
  if (i >= 0) {
    lead.id = list[i].id; // correct the caller's reference to the canonical id (dedup-key match)
    const merged = { ...list[i], ...lead, id: list[i].id };
    list[i] = merged;
    await chrome.storage.local.set({ [KEY]: list });
    return merged;
  }
  const created = { ...lead, id: lead.id || newId() };
  list.unshift(created);
  await chrome.storage.local.set({ [KEY]: list });
  return created;
}

/**
 * Set (merge) the sync status for one CRM provider on a lead, e.g.
 * setSync(id, "hubspot", { state: "synced", id: "123", url: "https://..." }).
 * No-op if the lead isn't found.
 */
export async function setSync(id, provider, status) {
  const list = await all();
  const l = list.find((x) => x.id === id);
  if (!l) return;
  l.syncStatus = { ...(l.syncStatus || {}), [provider]: status };
  await chrome.storage.local.set({ [KEY]: list });
}

/** Remove (dismiss) a captured lead by id. */
export async function remove(id) {
  await chrome.storage.local.set({ [KEY]: (await all()).filter((l) => l.id !== id) });
}
