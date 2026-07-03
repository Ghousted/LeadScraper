// src/lib/capture-crm.js — capture pipeline: scrape the active tab → build a person,
// upsert to the local lead store (dedups), then sync to each CONNECTED CRM provider
// (dedup against the CRM, else create), and fire UI feedback (toast + first-lead confetti).
//
// Per-provider isolation: one CRM failing (auth, network, API) must never abort the
// other provider or the local save — each provider is wrapped in try/catch and records
// a { state: "failed" } sync status, then the pipeline continues.
//
// Scraping is delegated to the existing CLASSIC content script src/lib/page-context.js
// via chrome.scripting.executeScript (extract.js heuristics stay for Harvest's
// multi-post path); this file never reimplements DOM scraping.

import * as hubspot from "./hubspot.js";
import * as salesforce from "./salesforce.js";
import * as leadstore from "./leadstore.js";
import { burst } from "./confetti.js";
import { STORAGE } from "./config.js";

/**
 * Map a scraper page-context `{author, headline, company, url, email?}` (as returned
 * by page-context.js: `{url, title, author, headline, postText}`) to a person record.
 * Prefers the explicit author; falls back to the page title for the name.
 */
export function personFromContext(ctx) {
  const name = (ctx.author || ctx.title || "").trim();
  const [firstName, ...rest] = name.split(/\s+/);
  return {
    name,
    firstName: firstName || "",
    lastName: rest.join(" "),
    title: ctx.headline || "",
    company: ctx.company || "",
    url: ctx.url || "",
    email: ctx.email || "",
  };
}

/**
 * Scrape one tab into a person by injecting the classic page-context.js content
 * script; its final-expression value is returned via executeScript's result array.
 */
async function scrapePerson(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    files: ["src/lib/page-context.js"], // classic script returns the context object
  });
  return personFromContext(result || {});
}

/**
 * Scrape the given tab and capture the resulting person. Throws "no_person" if the
 * page yielded nothing nameable.
 */
export async function captureFromTab(tabId, opts) {
  const person = await scrapePerson(tabId);
  if (!person?.name) throw new Error("no_person");
  return captureLead(person, opts);
}

/**
 * Sync one lead to one CRM provider. No-op if the provider isn't connected.
 * Dedups against the CRM first (→ "duplicate"); otherwise creates (→ "synced").
 * Any error is isolated here: it records { state: "failed" } and does NOT propagate,
 * so the sibling provider and the local save are unaffected. On a session-expiry
 * error (e.reconnect) it also surfaces a reconnect toast and signals onReconnect
 * so the caller can drive the centralized reconnect banner (see panel.js).
 */
async function syncProvider(name, api, lead, toastFn, onReconnect) {
  if (!(await api.isConnected())) return;
  await leadstore.setSync(lead.id, name, { state: "pending" });
  try {
    const dup =
      name === "hubspot"
        ? await api.searchContact({ email: lead.email, name: lead.name })
        : await api.queryLead({ email: lead.email, name: lead.name });
    if (dup) {
      await leadstore.setSync(lead.id, name, { state: "duplicate", id: dup.id, url: dup.url });
      return;
    }
    const created =
      name === "hubspot" ? await api.createContact(lead) : await api.createLead(lead);
    await leadstore.setSync(lead.id, name, { state: "synced", id: created.id, url: created.url });
  } catch (e) {
    if (e?.reconnect) {
      toastFn?.(`${name} session expired — reconnect`, "warn");
      onReconnect?.(e.reconnect);
    }
    await leadstore.setSync(lead.id, name, { state: "failed", error: String(e.message || e) });
  }
}

/**
 * First-ever captured lead → one-time confetti (guarded by STORAGE.confettiShown);
 * always a "Saved" toast (design-spec §6).
 */
async function firstLeadConfetti(lead, toast) {
  const { [STORAGE.confettiShown]: shown } = await chrome.storage.local.get(STORAGE.confettiShown);
  if (!shown) {
    await chrome.storage.local.set({ [STORAGE.confettiShown]: true });
    burst();
  }
  toast?.(`${lead.name} added to your Leads`, "ok");
}

/**
 * Capture a person: require at least one connected CRM, upsert locally (dedups; after
 * this lead.id is canonical), sync to both providers in parallel (each isolated), then
 * fire feedback. Returns the stored lead (with syncStatus filled in).
 */
export async function captureLead(person, { toast, showView, onReconnect } = {}) {
  const anyConnected = (await hubspot.isConnected()) || (await salesforce.isConnected());
  if (!anyConnected) {
    toast?.("Connect HubSpot or Salesforce first", "warn");
    showView?.("settings");
    throw new Error("not_connected");
  }
  const lead = {
    id: leadstore.newId(),
    ...person,
    capturedAt: Date.now(),
    source: person.source || "capture",
    syncStatus: {},
  };
  await leadstore.upsert(lead); // dedups locally; corrects lead.id in place on a match
  await Promise.all([
    syncProvider("hubspot", hubspot, lead, toast, onReconnect),
    syncProvider("salesforce", salesforce, lead, toast, onReconnect),
  ]);
  await firstLeadConfetti(lead, toast);
  return leadstore.byId(lead.id);
}
