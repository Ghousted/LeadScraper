// ============================================================================
// Apex Sales — Facebook group discovery runner
// The background-tab loop shared by the Groups view and the /groups chat flow:
// open one throttled tab, walk the group-search URLs, read the result cards,
// then look up a possible contact for the best of them.
//
// Read-only by construction: it scrolls and reads. It never clicks, joins, or
// posts. Extracted from views/groups.js so the two entry points cannot drift
// apart on throttling, caps, or script injection.
// ============================================================================

// How many groups we open an About page for. Each is a page load, so this bounds
// the run's wall-clock; the rest come back with a blank contact.
export const CONTACT_LIMIT = 25;

const rand = (min, max) => min + Math.floor(Math.random() * (max - min));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Navigate a background tab to url; resolve when it finishes loading (or times out). */
export function navigateAndWait(tabId, url, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") finish(); };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(tabId, { url }).catch(() => finish());
    setTimeout(finish, timeoutMs);
  });
}

// Inject the classic scraper and ask it to read the group-search results.
async function findGroupsInTab(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["src/content.js"] });
  } catch { /* may already be injected */ }
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: "FIND_GROUPS", opts: { maxGroups: 60, maxScrolls: 12 } }, (res) => {
      if (chrome.runtime.lastError || !res || res.error) return resolve({ groups: [] });
      resolve(res);
    });
  });
}

// Inject the scraper on a group's About page and read its possible contact.
async function findGroupContactInTab(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["src/content.js"] });
  } catch { /* may already be injected */ }
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: "GROUP_ABOUT", opts: { maxWaitMs: 3000 } }, (res) => {
      if (chrome.runtime.lastError || !res) return resolve({ contact: "" });
      resolve(res);
    });
  });
}

/**
 * Run the group searches in one throttled background tab.
 *
 * `minMembers` is applied AS CARDS ARE READ, not afterwards. A run collects at
 * most ~60 groups, so letting groups that can never qualify consume that budget
 * is the most expensive mistake available here.
 *
 * @param {object} args
 * @param {string[]} args.urls              Facebook group-search URLs to visit.
 * @param {number}   [args.minMembers]      Threshold applied during collection. A group
 *                                          whose size could not be read always passes.
 * @param {boolean}  [args.enrichContacts]  Open About pages for the best groups.
 * @param {(p:{phase:string,text:string,found:number})=>void} [args.onProgress]
 * @param {()=>boolean} [args.shouldCancel] Polled between every step.
 * @param {(groups:object[])=>Promise<void>} [args.afterCollect]
 *        Runs after collection, before the contact lookup — the caller uses this
 *        to rank the groups so the lookup spends its page loads on the best ones.
 * @param {(a:object,b:object)=>number} [args.contactOrder] Sort for the contact pass.
 * @returns {Promise<{groups:object[], skippedSmall:number, cancelled:boolean}>}
 */
export async function runGroupSearch({
  urls,
  minMembers = 0,
  enrichContacts = true,
  onProgress = () => {},
  shouldCancel = () => false,
  afterCollect = null,
  contactOrder = null,
}) {
  const byId = new Map();
  let skippedSmall = 0;
  let tab = null;

  try {
    tab = await chrome.tabs.create({ url: "about:blank", active: false });

    for (let i = 0; i < urls.length; i++) {
      if (shouldCancel()) break;
      onProgress({ phase: "search", text: `Search ${i + 1}/${urls.length}…`, found: byId.size });

      await navigateAndWait(tab.id, urls[i]);
      await sleep(rand(2500, 5000)); // let the results settle
      if (shouldCancel()) break;

      const res = await findGroupsInTab(tab.id);
      for (const g of res.groups || []) {
        // Pre-filter. A null member count means we failed to READ the size, which
        // is not the same as being too small — those pass through.
        if (minMembers && g.members != null && g.members < minMembers) { skippedSmall++; continue; }
        if (!byId.has(g.id)) byId.set(g.id, g);
      }
      onProgress({ phase: "search", text: `Search ${i + 1}/${urls.length}…`, found: byId.size });

      if (i < urls.length - 1 && !shouldCancel()) await sleep(rand(3000, 7000)); // human-paced gap
    }

    const groups = [...byId.values()];

    if (afterCollect && !shouldCancel() && groups.length) {
      await afterCollect(groups);
    }

    if (enrichContacts && !shouldCancel() && groups.length) {
      const targets = contactOrder ? [...groups].sort(contactOrder) : [...groups];
      const slice = targets.slice(0, CONTACT_LIMIT);
      for (let i = 0; i < slice.length; i++) {
        if (shouldCancel()) break;
        onProgress({ phase: "contacts", text: `Looking up contacts ${i + 1}/${slice.length}…`, found: groups.length });
        await navigateAndWait(tab.id, `${slice[i].url}/about`);
        await sleep(rand(1200, 2600));
        if (shouldCancel()) break;
        const c = await findGroupContactInTab(tab.id);
        slice[i].contact = c.contact || "";
        if (i < slice.length - 1 && !shouldCancel()) await sleep(rand(1200, 2800));
      }
    }

    return { groups, skippedSmall, cancelled: shouldCancel() };
  } finally {
    if (tab?.id != null) { try { await chrome.tabs.remove(tab.id); } catch { /* tab may be gone */ } }
  }
}
