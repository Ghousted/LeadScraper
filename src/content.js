// Mirrors the unit-tested extract.js. Inlined because a content script injected via
// chrome.scripting.executeScript runs as a classic script and can't use ESM imports.
function postsFromRawNodes(rawNodes) {
  const out = [];
  for (const n of rawNodes) {
    const externalId = String(n.id ?? "").trim();
    const url = String(n.url ?? "").trim();
    const text = String(n.text ?? "").trim();
    if ((!externalId && !url) || !text) continue;
    const post = { externalId: externalId || url, url: url || externalId, author: String(n.author ?? "").trim(), text };
    const headline = String(n.headline ?? "").trim();
    if (headline) post.authorHeadline = headline;
    out.push(post);
  }
  return out;
}

// Throttled, randomized scrolling so we don't hammer the page (anti-detection +
// gives lazy-loaded posts time to render).
function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }
function jitter(base) { return base + Math.floor(Math.random() * base); }

// Platform-specific selectors. These WILL drift as LinkedIn/Facebook change their
// markup — they're intentionally isolated here so fixes are one place. Each reader
// returns raw rows {id,url,author,headline,text}; the pure mapper cleans them.
function readLinkedIn() {
  const rows = [];
  // LinkedIn's search/feed markup is heavily obfuscated now: hashed class names, no
  // data-urn, and no post permalink in the static DOM (the post link only loads behind
  // the "⋯" menu). The one stable per-post anchor is the control-menu button, whose
  // aria-label names the author. For lead-gen the AUTHOR is the lead — their profile URL
  // is the identity + contact handle, and the post body is the intent evidence.
  for (const menu of document.querySelectorAll('[aria-label*="control menu for post"]')) {
    // Climb to the post container: nearest ancestor that has real body text AND an author link.
    let el = menu;
    for (let i = 0; i < 16 && el; i++) {
      if ((el.innerText || "").length > 120 && el.querySelector('a[href*="/in/"]')) break;
      el = el.parentElement;
    }
    if (!el) continue;

    const author = (menu.getAttribute("aria-label") || "").replace(/^Open control menu for post by\s*/i, "").trim();

    const profile = el.querySelector('a[href*="/in/"]');
    let url = "";
    if (profile) { try { const u = new URL(profile.href); url = u.origin + u.pathname; } catch { /* ignore bad href */ } }

    // Post body = the longest LTR/paragraph text block in this container.
    let text = "";
    for (const t of el.querySelectorAll('span[dir="ltr"], div[dir="ltr"], p')) {
      const s = (t.innerText || "").trim();
      if (s.length > text.length) text = s;
    }

    rows.push({ id: url, url, author: author || (profile ? profile.innerText.trim() : ""), headline: "", text });
  }

  // Fallback for older LinkedIn surfaces (and a safety net if the anchor above drifts again).
  if (rows.length === 0) {
    const nodes = document.querySelectorAll('[data-urn*="activity"], div.feed-shared-update-v2, [data-id*="urn:li:activity"]');
    for (const el of nodes) {
      const id = el.getAttribute("data-urn") || el.getAttribute("data-id") || "";
      const textEl = el.querySelector(".update-components-text, .feed-shared-update-v2__description, span.break-words");
      const authorEl = el.querySelector(".update-components-actor__title, .feed-shared-actor__name, span.update-components-actor__name");
      const linkEl = el.querySelector('a[href*="/feed/update/"], a[href*="/posts/"]');
      rows.push({
        id,
        url: linkEl ? linkEl.href : (id ? `https://www.linkedin.com/feed/update/${encodeURIComponent(id)}` : ""),
        author: authorEl ? authorEl.innerText : "",
        headline: "",
        text: textEl ? textEl.innerText : "",
      });
    }
  }
  return rows;
}

// Normalize a Facebook profile href to a stable identity (drop tracking params; keep
// the numeric id for /profile.php style profiles).
function cleanFbUrl(href) {
  try {
    const u = new URL(href);
    if (u.pathname === "/profile.php") { const id = u.searchParams.get("id"); return id ? `${u.origin}/profile.php?id=${id}` : ""; }
    return u.origin + u.pathname;
  } catch { return ""; }
}
// Longest dir=auto text block inside an element (the post body, vs. short UI labels).
function fbLongestBody(el) {
  return [...el.querySelectorAll('div[dir="auto"]')].map((d) => (d.innerText || "").trim()).filter(Boolean).sort((a, b) => b.length - a.length)[0] || "";
}

function readFacebook() {
  const rows = [];
  const seen = new Set();
  const containers = [];

  // (1) Primary anchor: the per-post "Actions for this post by <Author>" menu. This is the
  // only stable per-post marker on the search-results feed, where organic posts are NOT
  // wrapped in role="article" (only ads are). It also exists on the home feed and group
  // pages, so it's the unified entry point. Comments use "Actions for this comment", so
  // anchoring on "post" naturally skips them.
  for (const menu of document.querySelectorAll('[aria-label^="Actions for this post"]')) {
    const author = (menu.getAttribute("aria-label") || "").replace(/^Actions for this post by\s*/i, "").replace(/^Actions for this post$/i, "").trim();
    // Climb to the post card: the nearest ancestor that contains the body text AND (the
    // author's name link OR is a role="article"). Stopping only at "has name link" lands on
    // the header (no body), so we require a real body block.
    let el = menu;
    for (let i = 0; i < 20 && el; i++) {
      const hasBody = fbLongestBody(el).length > 40;
      const hasName = author && [...el.querySelectorAll('a[role="link"]')].some((a) => (a.getAttribute("aria-label") || a.innerText || "").trim() === author);
      if (hasBody && (hasName || el.getAttribute("role") === "article")) break;
      el = el.parentElement;
    }
    if (el && !containers.some((c) => c.el === el)) containers.push({ el, author });
  }

  // (2) Fallback: top-level role="article" (ads, and older surfaces) not already covered.
  for (const el of document.querySelectorAll('div[role="article"]')) {
    if (el.parentElement && el.parentElement.closest('div[role="article"]')) continue; // skip comment articles
    if (!containers.some((c) => c.el === el || c.el.contains(el) || el.contains(c.el))) containers.push({ el, author: "" });
  }

  for (const { el, author } of containers) {
    // Prefer a real post permalink (present on feed/group pages); on search results the
    // timestamp link is obfuscated to /search/…, so fall back to the author profile URL —
    // for lead-gen the author IS the lead and their profile is the contact handle.
    let url = "";
    const perma = [...el.querySelectorAll("a[href]")].map((a) => a.href).find((h) => /\/posts\/|\/permalink\/|story_fbid/.test(h) && !/\/search\//.test(h));
    if (perma) url = perma.split("?")[0].split("#")[0];
    if (!url && author) {
      const nameLink = [...el.querySelectorAll('a[role="link"]')].find((a) => (a.getAttribute("aria-label") || a.innerText || "").trim() === author);
      if (nameLink) url = cleanFbUrl(nameLink.href);
    }

    let name = author;
    if (!name) {
      const h = el.querySelector("h2,h3,h4");
      name = h ? h.innerText.trim() : "";
      if (/^(yesterday|today)\b/i.test(name) || /^\d/.test(name) || /\b\d{1,2}:\d{2}\b/.test(name)) name = ""; // timestamp, not a name
    }

    const text = fbLongestBody(el);
    if (!url || !text) continue; // need an identity + evidence (this also drops ads we can't attribute)
    if (seen.has(url)) continue;
    seen.add(url);
    rows.push({ id: url, url, author: name, headline: "", text });
  }
  return rows;
}

function detectPlatform() {
  const h = location.hostname;
  if (h.includes("linkedin.com")) return "linkedin";
  if (h.includes("facebook.com")) return "facebook";
  return null;
}

// Find the tallest scrollable element on the page. LinkedIn renders its feed inside an
// inner overflow:auto container (often <main>), so window.scrollBy never loads more posts
// there — we have to scroll that container instead. Facebook scrolls the window.
function findScroller() {
  let best = null, bestH = 0;
  for (const e of document.querySelectorAll("main, section, div")) {
    const oy = getComputedStyle(e).overflowY;
    if ((oy === "auto" || oy === "scroll") && e.scrollHeight - e.clientHeight > 100 && e.scrollHeight > bestH) {
      bestH = e.scrollHeight; best = e;
    }
  }
  return best;
}

async function harvest({ maxPosts = 40, maxScrolls = 12 } = {}) {
  const platform = detectPlatform();
  if (!platform) return { error: "Open a LinkedIn or Facebook page first." };
  const read = platform === "linkedin" ? readLinkedIn : readFacebook;
  // SPA search results (especially Facebook) render a loading skeleton for several seconds
  // after the page reports "complete" — wait for the first post so we don't harvest nothing.
  for (let waited = 0; waited < 12000 && read().length === 0; waited += 600) await delay(600);
  const byId = new Map();
  let scroller = null; // cached: scanning the DOM for it every iteration is expensive
  for (let i = 0; i < maxScrolls; i++) {
    for (const row of read()) {
      const key = row.id || row.url;
      if (key && !byId.has(key)) byId.set(key, row);
    }
    if (byId.size >= maxPosts) break;
    // Scroll the inner container (LinkedIn) AND the window (Facebook) — whichever moves.
    if (!scroller) scroller = findScroller();
    if (scroller) scroller.scrollBy(0, scroller.clientHeight * 0.9);
    window.scrollBy(0, window.innerHeight * 0.9);
    await delay(jitter(700)); // ~0.7–1.4s between scrolls
  }
  const posts = postsFromRawNodes(Array.from(byId.values())).slice(0, maxPosts);
  return { platform, context: { url: location.href }, posts };
}

// Respond to the popup's harvest request.
// Guard against duplicate listeners when the script is re-injected on each Harvest click.
if (!window.__salesHarvesterInit) {
  window.__salesHarvesterInit = true;
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "HARVEST") { harvest(msg.opts || {}).then(sendResponse); return true; }
  });
}
