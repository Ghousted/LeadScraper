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
// Author's headline (professional tagline) for a harvested lead. LinkedIn dropped its
// stable class, so pick the richest near-leaf block that reads like a tagline — not the
// name, body, or feed chrome. Returns "" rather than risk a wrong value.
// (Mirrors pickHeadline in lib/page-context.js — both are classic scripts, no shared import.)
function pickHeadline(container, author, body, anchor) {
  if (!container) return "";
  const anchorY = anchor ? anchor.getBoundingClientRect().top : null;
  let best = "";
  for (const n of container.querySelectorAll("span, p, div")) {
    if (n.childElementCount > 1) continue;
    const s = (n.innerText || "").trim();
    if (!s || s.length < 8 || s.length > 220) continue;
    if (author && (s === author || s.indexOf(author) !== -1)) continue;
    if (body && (s === body || body.indexOf(s) !== -1)) continue;
    if (/recommended for you|promoted|follow|connect|see more|load more/i.test(s)) continue;
    if (!/\||@| at |\b(specialist|manager|engineer|developer|founder|ceo|cto|coo|consultant|designer|writer|analyst|director|owner|coach|expert|strategist|assistant|professional|student|marketer|recruiter|freelanc|architect|scientist|advisor|lead)\b/i.test(s)) continue;
    // The author's own headline sits just below THIS post's menu. Reject blocks above
    // the menu or far below it — those bleed in from the adjacent post's header.
    if (anchorY !== null) { const d = n.getBoundingClientRect().top - anchorY; if (d < 0 || d > 170) continue; }
    if (s.length > best.length) best = s; // richest tagline wins
  }
  return best;
}

// Pick the author's OWN profile URL. LinkedIn double-links the author (avatar + name)
// at the top of the card, but promoted/odd posts can over-span into feed widgets whose
// stray /in/ links (incl. the viewer's own) would mis-attribute the lead. So: match the
// author's name, else the nearest /in/ link inside THIS post's header window (just below
// its menu). Returns "" when nothing qualifies — better to drop the post than emit a
// wrong profile (an empty url makes postsFromRawNodes skip the row).
function pickAuthorProfile(container, author, menu) {
  const links = [...container.querySelectorAll('a[href*="/in/"]')];
  if (!links.length) return "";
  const menuY = menu ? menu.getBoundingClientRect().top : null;
  const scored = links.map((a) => {
    let url = ""; try { const u = new URL(a.href); url = u.origin + u.pathname; } catch { /* bad href */ }
    const name = (a.getAttribute("aria-label") || a.innerText || "").trim();
    const dist = menuY !== null ? Math.round(a.getBoundingClientRect().top - menuY) : 0;
    return { url, name, dist };
  }).filter((l) => l.url);
  if (!scored.length) return "";
  // The author's avatar/name sit at/just below the menu; anything above (negative) or far
  // below is a neighbour post or a feed widget.
  const inHeader = (l) => menuY === null || (l.dist >= -30 && l.dist <= 160);
  if (author) {
    const al = author.toLowerCase();
    const byName = scored.filter((l) => l.name && l.name.toLowerCase().includes(al) && inHeader(l));
    if (byName.length) { byName.sort((a, b) => Math.abs(a.dist) - Math.abs(b.dist)); return byName[0].url; }
  }
  const near = scored.filter(inHeader).sort((a, b) => Math.abs(a.dist) - Math.abs(b.dist));
  return near.length ? near[0].url : "";
}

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

    // The author's own profile URL (their identity + contact handle for lead-gen).
    const url = pickAuthorProfile(el, author, menu);

    // Post body = the longest LTR/paragraph text block in this container.
    let text = "";
    for (const t of el.querySelectorAll('span[dir="ltr"], div[dir="ltr"], p')) {
      const s = (t.innerText || "").trim();
      if (s.length > text.length) text = s;
    }

    const headline = pickHeadline(el, author, text, menu);
    rows.push({ id: url, url, author, headline, text });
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

// --- Facebook GROUP discovery (Find Groups view) ---------------------------
// Reads the /search/groups/ results list — NOT posts. Returns groups the user can
// go join and post in. Mirrors the pure lib/group-extract.js (parseMemberCount +
// groupsFromRawNodes) — inlined because a content script can't use ESM imports.

// Normalize a Facebook group href → https://www.facebook.com/groups/<idOrSlug> (no
// query/hash). Rejects non-group routes that also live under /groups/.
function cleanFbGroupUrl(href) {
  try {
    const u = new URL(href, location.origin);
    const m = u.pathname.match(/^\/groups\/([^/]+)/);
    if (!m) return "";
    const seg = m[1];
    if (/^(search|feed|joins|discover|category|find|create|browse)$/i.test(seg)) return "";
    return `${u.origin}/groups/${seg}`;
  } catch { return ""; }
}

// Mirror of lib/group-extract.js parseMemberCount.
function parseMemberCount(label) {
  if (label == null) return null;
  const m = String(label).match(/([\d][\d.,]*)([KM])?/i);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ""));
  if (!isFinite(n)) return null;
  const unit = (m[2] || "").toUpperCase();
  if (unit === "K") return Math.round(n * 1e3);
  if (unit === "M") return Math.round(n * 1e6);
  return Math.round(n);
}

// Mirror of lib/group-extract.js cleanGroupName. Strips the accessible-label
// decoration a card's photo link carries ("Profile photo of <name>"). "Join"/"Visit"
// are intentionally absent — those mark action buttons the reader drops outright.
const NAME_DECORATION = /^(?:profile\s+photo\s+of|cover\s+photo\s+of|profile\s+picture\s+of|thumbnail\s+of|photo\s+of|image\s+of|link\s+to|go\s+to)\s+/i;

function cleanGroupName(raw) {
  let s = String(raw ?? "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  for (let i = 0; i < 3; i++) {
    const next = s.replace(NAME_DECORATION, "").trim();
    if (next === s) break;
    s = next;
  }
  return s
    .replace(/\s*[,·|]\s*(?:public|private)\s+group\s*$/i, "")
    .replace(/^[·|,\s-]+|[·|,\s]+$/g, "")
    .trim();
}

// Mirror of lib/group-extract.js groupsFromRawNodes.
function groupsFromRawNodes(rawNodes) {
  const out = [];
  const seen = new Set();
  for (const n of rawNodes || []) {
    const url = String(n.url ?? "").trim();
    const name = cleanGroupName(n.name);
    if (!url || !name) continue;
    const id = (String(n.id ?? "").trim()) || url;
    if (seen.has(id)) continue;
    seen.add(id);
    const membersLabel = String(n.membersLabel ?? "").trim();
    const p = String(n.privacy ?? "").trim().toLowerCase();
    const privacy = p === "public" || p === "private" ? p : "";
    const activityLabel = String(n.activityLabel ?? "").trim();
    const snippet = String(n.snippet ?? "").trim().slice(0, 240);
    out.push({ id, name, url, members: parseMemberCount(membersLabel), membersLabel, privacy, activityLabel, snippet });
  }
  return out;
}

function readFacebookGroups() {
  // Keyed by group URL. A card contains several links to the same group — the photo,
  // the title, sometimes a Join button — and only some of them know the plain name,
  // so collect every candidate and keep the best rather than the first one seen.
  const byUrl = new Map();

  // Each result card links to /groups/<id>. Anchor on those links, climb to the card,
  // and read the name + the "Public/Private · N members" meta line.
  for (const a of document.querySelectorAll('a[href*="/groups/"]')) {
    const url = cleanFbGroupUrl(a.href);
    if (!url) continue;

    // Prefer the link's VISIBLE text. The photo link has no text but carries an
    // aria-label of "Profile photo of <name>", and it comes first in the DOM — reading
    // the label first is what produced group names like "Profile photo of ...".
    const text = (a.innerText || "").trim();
    const label = (a.getAttribute("aria-label") || "").trim();
    const fromText = !!text;
    const raw = text || label;
    // Take the first non-empty line (the link can also wrap the meta text).
    const name = cleanGroupName(raw.split("\n").map((s) => s.trim()).find(Boolean) || "");
    if (!name) continue;
    if (/^(join|visit|see all|invite|share)\b/i.test(name)) continue; // action buttons, not the group

    // Climb to the card: nearest ancestor whose text carries the members meta line.
    let metaText = "";
    let el = a;
    for (let i = 0; i < 8 && el; i++) {
      const t = el.innerText || "";
      if (/\bmembers?\b/i.test(t) && /\b(public|private)\b/i.test(t)) { metaText = t; break; }
      el = el.parentElement;
    }

    let membersLabel = "";
    const mm = metaText.match(/([\d][\d.,]*[KM]?\s*members?)/i);
    if (mm) membersLabel = mm[1].trim();
    let privacy = "";
    const pm = metaText.match(/\b(public|private)\b/i);
    if (pm) privacy = pm[1];

    // No meta line at all → this is a nav/sidebar link (e.g. a group you're already
    // in), not a search-result card. Skip it without recording the url, so a real
    // result card for the same group can still be picked up later.
    if (!membersLabel && !privacy) continue;

    // Posting cadence ("20 posts a day") — the card's best signal for whether a group
    // is alive. A large member count on a silent group is a trap.
    let activityLabel = "";
    const am = metaText.match(/([\d][\d.,]*[KM]?\s*posts?\s*(?:a|per|\/)\s*(?:day|week|month|year))/i);
    if (am) activityLabel = am[1].trim();

    // Description snippet: whatever is left of the card once the name, the meta line,
    // and the action buttons are removed. Usually the group's own blurb, which is what
    // says "buy/sell only, no promo" — the single most useful line for judging fit.
    const snippet = metaText
      .split("\n")
      .map((s) => s.trim())
      .filter((s) =>
        s
        && s !== name
        && !/\bmembers?\b/i.test(s)
        && !/^(join|visit|see all|invite|share|public|private)\b/i.test(s)
        && s.length > 24)
      .sort((a, b) => b.length - a.length)[0] || "";

    const cand = { id: url, name, url, membersLabel, privacy, activityLabel, snippet: snippet.slice(0, 240), fromText };
    const prev = byUrl.get(url);
    if (!prev || nameScore(cand) > nameScore(prev)) byUrl.set(url, cand);
  }
  return Array.from(byUrl.values());
}

// Rank two candidate readings of the same group. A name taken from visible text always
// beats one recovered from an aria-label; length breaks the tie, since Facebook
// truncates some labels.
function nameScore(row) {
  return (row.fromText ? 1000 : 0) + Math.min(row.name.length, 80);
}

async function findGroups({ maxGroups = 60, maxScrolls = 12 } = {}) {
  if (detectPlatform() !== "facebook") return { error: "Open a Facebook group-search page first." };
  // Group search renders a skeleton for a few seconds — wait for the first card.
  for (let waited = 0; waited < 12000 && readFacebookGroups().length === 0; waited += 600) await delay(600);
  const byId = new Map();
  for (let i = 0; i < maxScrolls; i++) {
    for (const row of readFacebookGroups()) {
      const key = row.id || row.url;
      if (key && !byId.has(key)) byId.set(key, row);
    }
    if (byId.size >= maxGroups) break;
    window.scrollBy(0, window.innerHeight * 0.9);
    await delay(jitter(700));
  }
  const groups = groupsFromRawNodes(Array.from(byId.values())).slice(0, maxGroups);
  return { platform: "facebook", context: { url: location.href }, groups };
}

// Best-effort "possible contact" for a group, read from its About page: an email
// if one is visible, else the first external (non-Facebook) website linked in the
// description. Facebook wraps outbound links via l.facebook.com/l.php?u=<encoded>,
// so unwrap those. Returns "" when nothing usable is found (the common case).
function readGroupContact() {
  const text = document.body ? (document.body.innerText || "") : "";
  const email = (text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) || [])[0] || "";
  if (email) return { contact: email };

  for (const a of document.querySelectorAll('a[href^="http"]')) {
    const href = a.href || "";
    // Unwrap Facebook's outbound link shim.
    if (/l\.facebook\.com\/l\.php/i.test(href)) {
      try { const real = new URL(href).searchParams.get("u"); if (real) return { contact: real.split("?")[0] }; } catch { /* bad href */ }
      continue;
    }
    let host = "";
    try { host = new URL(href).hostname; } catch { continue; }
    if (/(^|\.)(facebook\.com|fbcdn\.net|fb\.com|messenger\.com)$/i.test(host)) continue;
    return { contact: href.split("?")[0].split("#")[0] };
  }
  return { contact: "" };
}

async function findGroupContact({ maxWaitMs = 3000 } = {}) {
  if (detectPlatform() !== "facebook") return { contact: "" };
  // Give the About section a moment to render, but bail as soon as we find something.
  for (let waited = 0; waited < maxWaitMs; waited += 500) {
    const c = readGroupContact();
    if (c.contact) return c;
    await delay(500);
  }
  return readGroupContact();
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
    if (msg?.type === "FIND_GROUPS") { findGroups(msg.opts || {}).then(sendResponse); return true; }
    if (msg?.type === "GROUP_ABOUT") { findGroupContact(msg.opts || {}).then(sendResponse); return true; }
  });
}
