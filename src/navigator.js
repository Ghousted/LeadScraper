import { buildTargetUrls } from "./lib/targets.js";
import { buildCapturePayload } from "./lib/capture.js";

const rand = (min, max) => min + Math.floor(Math.random() * (max - min));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setStatus(text, done = false, extra = {}) {
  await chrome.storage.local.set({ runStatus: { text, done, at: Date.now(), ...extra } });
}

// Navigate a tab to url and resolve once it finishes loading (or times out).
function navigateAndWait(tabId, url, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; chrome.tabs.onUpdated.removeListener(listener); resolve(); } };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") done(); };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(tabId, { url }).catch(() => done());
    setTimeout(done, timeoutMs);
  });
}

async function harvestTab(tabId) {
  try { await chrome.scripting.executeScript({ target: { tabId }, files: ["src/content.js"] }); } catch { /* may already be present */ }
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: "HARVEST", opts: { maxPosts: 40, maxScrolls: 12 } }, (res) => {
      if (chrome.runtime.lastError || !res || res.error) return resolve({ posts: [], platform: null });
      resolve(res);
    });
  });
}

async function postCapture(salesUrl, ingestKey, missionId, platform, context, posts) {
  const payload = buildCapturePayload(missionId, platform, context, posts);
  if (!payload.posts.length) return { stored: 0, skipped: 0 };
  const res = await fetch(`${salesUrl}/api/capture`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tarsi-key": ingestKey },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return res.ok ? data : { error: data?.error || res.status, stored: 0, skipped: 0 };
}

// Run one search end-to-end: visit every target, harvest, post. Caps total posts.
export async function runAutonomous({ salesUrl, ingestKey, search }) {
  const urls = buildTargetUrls({ platform: search.platform, keywords: search.keywords, targetUrls: search.targetUrls });
  if (!urls.length) { await setStatus("No targets — add keywords or group/search URLs to this search.", true); return; }

  await chrome.storage.local.set({ runCancel: false });
  let totalStored = 0, totalPosts = 0, firstError = null, stopped = false;
  const tab = await chrome.tabs.create({ url: "about:blank", active: false });
  const keepAlive = setInterval(() => { try { chrome.runtime.getPlatformInfo(() => {}); } catch { /* noop */ } }, 20000);
  try {
    for (let i = 0; i < urls.length; i++) {
      const { runCancel } = await chrome.storage.local.get("runCancel");
      if (runCancel) { stopped = true; break; }
      if (totalPosts >= 120) { await setStatus(`Reached post cap; stored ${totalStored}.`, false, { stored: totalStored }); break; }
      await setStatus(`Target ${i + 1}/${urls.length}… (stored ${totalStored})`, false, { stored: totalStored });
      await navigateAndWait(tab.id, urls[i]);
      await sleep(rand(2500, 5000)); // let the feed settle before scraping
      const harvest = await harvestTab(tab.id);
      const platform = harvest.platform || search.platform;
      totalPosts += harvest.posts.length;
      const r = await postCapture(salesUrl, ingestKey, search.id, platform, { url: urls[i] }, harvest.posts);
      totalStored += r.stored || 0;
      if (r.error && !firstError) firstError = r.error;
      if (i < urls.length - 1) await sleep(rand(8000, 20000)); // human-paced gap between pages
    }
    const text = stopped ? `Stopped — ${totalStored} stored.`
      : firstError ? `Finished with errors (${firstError}). Stored ${totalStored}.`
      : `Done — ${totalStored} stored across ${urls.length} targets.`;
    await setStatus(text, true, { stored: totalStored, stopped, error: firstError || null });
  } catch (err) {
    // Never leave the popup stuck: always mark done so the poller ends the run UI.
    await setStatus(`Run failed — ${err?.message || "unexpected error"}.`, true, { stored: totalStored, error: String(err?.message || err) });
  } finally {
    clearInterval(keepAlive);
    try { await chrome.tabs.remove(tab.id); } catch { /* tab may be gone */ }
  }
}
