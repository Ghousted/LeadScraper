// Pure mapping from raw DOM-read rows to clean post objects (no chrome.*/DOM here).
/**
 * @param {{ id?: unknown, url?: unknown, author?: unknown, headline?: unknown, text?: unknown }[]} rawNodes
 * @returns {{ externalId: string, url: string, author: string, text: string, authorHeadline?: string }[]}
 */
export function postsFromRawNodes(rawNodes) {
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
