// Pure mapping from raw DOM-read group rows to clean group objects (no chrome.*/DOM
// here). Mirrors the extract.js pattern: content.js reads raw rows from the Facebook
// group-search results, this cleans/parses/dedups them. Unit-testable in Node.

/**
 * Parse a Facebook "members" label into an integer count.
 * Handles "12K members", "1.2M members", "3,456 members". Returns null when there's
 * no usable number.
 * @param {unknown} label
 * @returns {number|null}
 */
export function parseMemberCount(label) {
  if (label == null) return null;
  // The K/M unit must be attached to the number ("12K", "1.2M") — no gap — else the
  // "m" in "members" would be mistaken for a millions unit.
  const m = String(label).match(/([\d][\d.,]*)([KM])?/i);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ""));
  if (!isFinite(n)) return null;
  const unit = (m[2] || "").toUpperCase();
  if (unit === "K") return Math.round(n * 1e3);
  if (unit === "M") return Math.round(n * 1e6);
  return Math.round(n);
}

// A result card holds several links to the same group, and only one of them carries
// the plain name. The photo link's accessible name is "Profile photo of <name>", and
// it usually comes first in the DOM — so without this the group is called
// "Profile photo of 2026-2027 PUPCET ADMISSION INQUIRIES GROUP".
//
// Deliberately NOT stripped: "Join", "Visit", "See all". Those prefix action buttons
// rather than decorating a name, and the reader drops those rows entirely — stripping
// them here would resurrect buttons as groups. It would also corrupt a real group
// named "Join the Movement".
const NAME_DECORATION = /^(?:profile\s+photo\s+of|cover\s+photo\s+of|profile\s+picture\s+of|thumbnail\s+of|photo\s+of|image\s+of|link\s+to|go\s+to)\s+/i;

/**
 * Clean one raw group name: drop the accessible-label decoration, the privacy tail
 * some layouts fold onto the same line, and invisible characters.
 * @param {unknown} raw
 * @returns {string}
 */
export function cleanGroupName(raw) {
  let s = String(raw ?? "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "") // zero-width joiners Facebook sprinkles in
    .replace(/\s+/g, " ")
    .trim();

  // Loop: some layouts stack decorations ("Link to profile photo of X").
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

/**
 * @param {{ id?: unknown, name?: unknown, url?: unknown, membersLabel?: unknown, privacy?: unknown, activityLabel?: unknown, snippet?: unknown }[]} rawNodes
 * @returns {{ id: string, name: string, url: string, members: number|null, membersLabel: string, privacy: "public"|"private"|"", activityLabel: string, snippet: string }[]}
 */
export function groupsFromRawNodes(rawNodes) {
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
    // activityLabel ("20 posts a day") and snippet (the card's description line) are
    // what the relevance pass judges on — a group name alone is too thin a signal.
    const activityLabel = String(n.activityLabel ?? "").trim();
    const snippet = String(n.snippet ?? "").trim().slice(0, 240);
    out.push({ id, name, url, members: parseMemberCount(membersLabel), membersLabel, privacy, activityLabel, snippet });
  }
  return out;
}

// --- Relevance + threshold filtering ---------------------------------------
// The view never deletes groups; it filters what it renders. Everything here is a
// pure function over the collected list so a bad threshold is always one edit away
// from showing the full set again.

/** Sort weight for a fit verdict. Unscored ranks above "off" so a failed/partial
 *  scoring pass never buries groups the user has not actually rejected. */
export function fitRank(fit) {
  if (fit === "good") return 0;
  if (fit === "maybe") return 1;
  if (fit === "off") return 3;
  return 2; // unscored
}

/**
 * The list the user is actually looking at: name search, member threshold, and the
 * best-fit toggle, then sorted best-fit first (member count breaks the tie).
 *
 * A group whose member count could not be parsed (`members === null`) always passes
 * `minMembers` — hiding a group because we failed to read its size would be the
 * filter lying about why it dropped something.
 *
 * @param {object[]} groups
 * @param {{ nameQuery?: string, minMembers?: number, fitOnly?: boolean, sortDesc?: boolean }} [opts]
 */
export function applyGroupFilters(groups, opts = {}) {
  const { nameQuery = "", minMembers = 0, fitOnly = false, sortDesc = true } = opts;
  const q = String(nameQuery || "").trim().toLowerCase();
  const min = Number(minMembers) > 0 ? Number(minMembers) : 0;

  const list = (groups || []).filter((g) => {
    if (q && !String(g.name || "").toLowerCase().includes(q)) return false;
    if (min && g.members != null && g.members < min) return false;
    if (fitOnly && g.fit === "off") return false;
    return true;
  });

  return list.sort((a, b) => {
    const r = fitRank(a.fit) - fitRank(b.fit);
    if (r !== 0) return r;
    const am = a.members || 0, bm = b.members || 0;
    return sortDesc ? bm - am : am - bm;
  });
}
