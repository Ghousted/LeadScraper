// Pure helpers shared by the content script + popup. No chrome.* APIs here, so
// this module is unit-testable under tsx.

export function dedupeKeyFor(platform, post) {
  return `${platform}:${post.externalId || post.url}`;
}

export function normalizePost(raw) {
  const out = {
    externalId: String(raw.externalId ?? "").trim(),
    url: String(raw.url ?? "").trim(),
    author: String(raw.author ?? "").trim(),
    text: String(raw.text ?? "").trim(),
  };
  const headline = String(raw.authorHeadline ?? "").trim();
  const company = String(raw.company ?? "").trim();
  const postedAt = String(raw.postedAt ?? "").trim();
  if (headline) out.authorHeadline = headline;
  if (company) out.company = company;
  if (postedAt) out.postedAt = postedAt;
  return out;
}

const MAX_POSTS = 50; // matches /api/capture's server-side cap

export function buildCapturePayload(missionId, platform, context, rawPosts) {
  const seen = new Set();
  const posts = [];
  for (const raw of rawPosts) {
    const p = normalizePost(raw);
    if (!p.externalId || !p.url) continue;           // skip unless both present (server requires both)
    if (!p.text) continue;                          // nothing to score
    const key = dedupeKeyFor(platform, p);
    if (seen.has(key)) continue;
    seen.add(key);
    posts.push(p);
    if (posts.length >= MAX_POSTS) break;
  }
  return { missionId, platform, context, posts };
}
