// Pure: turn a search's keywords + target URLs into an ordered list of pages to
// visit. Deterministic — no LLM. LinkedIn keywords become content-search URLs and
// Facebook keywords become post-search URLs; explicit targetUrls (any platform —
// e.g. specific Facebook groups) are visited as-is. No chrome.*/DOM here.

const MAX_TARGETS = 6;

function isHttpUrl(s) {
  try { const u = new URL(s); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; }
}

export function buildTargetUrls({ platform, keywords, targetUrls }) {
  const out = [];
  const seen = new Set();
  const push = (u) => { if (u && !seen.has(u)) { seen.add(u); out.push(u); } };

  for (const raw of targetUrls || []) {
    const u = String(raw || "").trim();
    if (isHttpUrl(u)) push(u);
  }
  if (platform === "linkedin") {
    for (const kw of keywords || []) {
      const q = String(kw || "").trim();
      if (!q) continue;
      push(`https://www.linkedin.com/search/results/content/?keywords=${encodeURIComponent(q)}&datePosted=%22past-week%22&sortBy=%22date_posted%22`);
    }
  }
  if (platform === "facebook") {
    for (const kw of keywords || []) {
      const q = String(kw || "").trim();
      if (!q) continue;
      push(`https://www.facebook.com/search/posts/?q=${encodeURIComponent(q)}`);
    }
  }
  return out.slice(0, MAX_TARGETS);
}
