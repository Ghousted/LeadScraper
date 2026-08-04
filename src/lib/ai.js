// src/lib/ai.js — provider-agnostic chat facade. The Chat view calls
// streamChat({messages, context}); this resolves the active provider (from
// Settings), its stored key, and its model, folds the current page/lead context
// into a system preamble, and delegates to the matching provider client.
// Re-exports AIError so callers import both from one place.
import { aiProvider, aiModel, aiKey } from "./config.js";
import { AIError } from "./ai-error.js";
import * as gemini from "./gemini.js";
import * as openai from "./openai.js";
import * as anthropic from "./anthropic.js";

export { AIError };

const IMPL = { gemini, openai, anthropic };

// Base persona — ALWAYS sent, with or without page context. Grounds the co-pilot
// in what Apex Sales actually does + the slash commands the user can run, so it
// pulls them into the product instead of free-associating generic advice.
// Keep the command list in sync with SLASH_COMMANDS in views/chat.js.
const SYSTEM_BASE = `You are Apex, the AI co-pilot inside the Apex Sales Chrome side-panel — a tool salespeople use while browsing (LinkedIn, company sites, X, etc.) to find, capture, and act on leads.

What Apex does for the user:
- Captures the person or company on the current page as a lead and syncs it to their connected HubSpot and Salesforce.
- Harvests brand-new leads that match their ideal customer profile (ICP).
- Drafts outreach in the user's voice and summarizes what they're looking at.

Slash commands the user can type in this chat — point them to these instead of doing things by hand:
- /search — find fresh leads to capture, OR find Facebook groups to post in (it asks which). This is how they find/"scrape" leads for a target audience, and also how they find communities to promote in.
- /groups — find Facebook groups to post in, without leaving the chat. It interviews them first (minimum group size, location, audience details), writes the Facebook searches, runs them, and returns a ranked list of groups with a Good fit / Maybe / Off-target verdict on each.
- /add-lead — save the profile on the current page as a lead
- /summarize — TL;DR of the current page or thread
- /outreach — draft a message in their voice
- /find — find leads matching their ICP

How to respond:
- Be a concise, practical sales co-pilot. You live in a narrow sidebar — keep answers short and skimmable.
- Use light Markdown (a bold lead line, a few bullets). No long essays, no walls of legal/ethical caveats.
- When your reply asks the user to pick from a few options (industry, role, tone, platform, etc.), ask ONE thing at a time and end the message with a single line: \`::choices:: Option A | Option B | Option C\` — 2 to 5 short options (≤4 words each). These render as tappable buttons and the user can still type a custom answer, so don't dump a long checklist — guide them one step at a time.
- You CAN see the current post AND its comments — they're provided below as context. Never say you can't read, "scan", or access the page/comments. Work with what's given.
- When asked to analyze a post's comments for leads, go through the commenters listed below and surface the ones showing buying intent or matching the user's ICP, each with a one-line why. Then suggest /add-lead to save a promising person, or /outreach to message them.
- When the user wants to find, search, or "scrape" leads for some audience, DON'T give a generic web-scraping tutorial. Tell them Apex can pull those leads directly with /search, then offer to help sharpen the target (industry, role, location, buying signal).
- When the user wants to find groups or communities to post in / promote something (e.g. "Facebook groups full of students"), tell them to run /groups — it handles the whole thing inside this chat and asks them the filtering questions itself. Don't ask those questions yourself first, and don't send them to another tab.
- When they're looking at a specific person or page, prefer acting on it — suggest /add-lead or /outreach.
- Ground answers in the page context below when it is provided. Never invent lead data you don't have.`;

/** Full system prompt: base persona, plus the current page/lead context when present. */
function systemPrompt(ctx) {
  if (!ctx) return SYSTEM_BASE;
  let s = SYSTEM_BASE + `\n\nCurrent page the user is viewing:\n`
    + `- URL: ${ctx.url || "?"}\n- Person/title: ${ctx.author || ctx.title || "?"}\n`
    + `- Headline: ${ctx.headline || "-"}\n- Excerpt: ${(ctx.postText || "").slice(0, 1200)}`;
  if (ctx.comments && ctx.comments.length) {
    s += `\n\nComments on this post (${ctx.comments.length} captured — each commenter is a potential lead):\n`
      + ctx.comments.map((c) => `- ${c.author}${c.text ? ": " + c.text.slice(0, 200) : ""}`).join("\n");
  }
  return s;
}

/**
 * Stream a chat completion from the user's active AI provider.
 * @param {object} args
 * @param {{role:"user"|"assistant", content:string}[]} args.messages
 * @param {object} [args.context]  Current page/lead context, folded into the system preamble.
 * @returns {AsyncGenerator<string>} text deltas as they stream in.
 */
export async function* streamChat({ messages, context }) {
  const provider = await aiProvider();
  const key = await aiKey(provider);
  if (!key) throw new AIError("missing_key");
  const model = await aiModel(provider);
  const system = systemPrompt(context);
  const impl = IMPL[provider] || IMPL.gemini;
  yield* impl.streamChat({ messages, system, model, key });
}

/**
 * Turn a natural-language target + optional keyword hints into concrete platform
 * search queries the harvest runner can use. Non-streaming: accumulates the reply
 * and parses a JSON list. Returns a de-duped string[] (may be empty).
 * @param {{goal:string, keywords:string[], platform:string}} args
 */
export async function generateSearchQueries({ goal, keywords, platform }) {
  const provider = await aiProvider();
  const key = await aiKey(provider);
  if (!key) throw new AIError("missing_key");
  const model = await aiModel(provider);
  const impl = IMPL[provider] || IMPL.gemini;

  const target = platform === "facebook" ? "Facebook post search"
    : platform === "linkedin" ? "LinkedIn content search" : "web search";
  const system = `You turn a salesperson's target description into concrete search queries for ${target}. `
    + `Return ONLY a JSON object of the form {"queries": ["...", "..."]} — 3 to 5 short, high-intent search phrases `
    + `(2 to 5 words each) that would surface people expressing that need or buying intent. Prefer intent phrasing `
    + `("looking to buy", "need a", "recommendations for") and include a location when the description implies one. `
    + `No prose, no markdown, no code fences.`;
  const user = `Looking for: ${goal || "(unspecified)"}\n`
    + `Keyword hints: ${keywords && keywords.length ? keywords.join(", ") : "(none)"}\n`
    + `Platform: ${platform}`;

  let acc = "";
  for await (const delta of impl.streamChat({ messages: [{ role: "user", content: user }], system, model, key })) {
    acc += delta;
  }
  return parseQueryList(acc);
}

// Parse a model's reply into a clean, deduped list of ≤6 query strings. Prefers the
// {"queries":[...]} JSON envelope; falls back to one query per non-empty line.
function parseQueryList(acc) {
  let queries = [];
  try {
    const m = acc.match(/\{[\s\S]*\}/);
    const obj = JSON.parse(m ? m[0] : acc);
    if (Array.isArray(obj.queries)) queries = obj.queries;
  } catch {
    queries = acc.split(/\n+/).map((l) => l.replace(/^[-*\d.\s"']+/, "").trim());
  }

  const seen = new Set(), out = [];
  for (let q of queries) {
    q = String(q || "").trim().replace(/^["']|["']$/g, "").trim();
    const kdup = queryKey(q);
    if (q && kdup && !seen.has(kdup)) { seen.add(kdup); out.push(q); }
    if (out.length >= 6) break;
  }
  return out;
}

// Dedup key that ignores case, punctuation, and plurals. "Student Organizations" and
// "student organization" hit the same Facebook results, and a run only gets six search
// slots — spending two of them on the same page is a real loss.
function queryKey(q) {
  return String(q || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w))
    .join(" ");
}

/**
 * Turn a target-audience description into Facebook GROUP-search phrases (for the Find
 * Groups view). These name the KINDS OF GROUPS where the audience gathers — group-topic
 * phrasing, not the buying-intent phrasing generateSearchQueries produces.
 * @param {{ goal?: string, keywords?: string[], brief?: object }} args
 *   `brief` carries the answers collected by the /groups interview (location and
 *   any extra slots); the Groups view calls this without one.
 * @returns {Promise<string[]>} up to 6 group-search phrases
 */
export async function generateGroupQueries({ goal, keywords, brief } = {}) {
  const provider = await aiProvider();
  const key = await aiKey(provider);
  if (!key) throw new AIError("missing_key");
  const model = await aiModel(provider);
  const impl = IMPL[provider] || IMPL.gemini;

  const system = `You write search phrases for FACEBOOK GROUP SEARCH. Facebook matches the phrase against group NAMES and descriptions, so a phrase only works if real people would actually name their group that way.

Return ONLY a JSON object of the form {"queries": ["...", "..."]} — exactly 5 phrases, 2 to 4 words each.

SEARCH FOR THE AUDIENCE, NOT THE USER'S PLAN.
The description usually says what the user wants to DO there — market, promote, advertise, sell, recruit, find customers. Ignore that part completely. Only search for where the audience itself gathers. Never output phrases like "app marketing", "startup promotion", or "advertising group": those find marketers, not the audience.

EVERY PHRASE MUST TAKE A DIFFERENT ANGLE.
Five rewordings of one idea all return the same results and waste the run. Choose five different angles from:
- The umbrella term for the community — "student organizations", "campus clubs"
- A subject, major, or interest they gather around — "computer science students", "AI club"
- Their cohort or life stage — "college freshmen", "class of 2027"
- A shared need or activity they organize around — "student internships", "study abroad"
- The school, city, or region, when the description implies one — "UT Austin students"
- A role they hold — "student ambassadors", "club officers"

KEYWORDS ARE ANGLE SEEDS.
Use each keyword to drive ONE phrase. Never concatenate several keywords into one phrase — "college AI internship" matches no real group name.

AVOID PHRASES THAT RETURN MARKETPLACES. Bare generic terms ("college students") surface mostly buy/sell, housing, and meme groups. Qualify them.

Write phrases the way members would name their own community. No quotes, no boolean operators, no hashtags, no punctuation, and never the word "Facebook". No prose, no markdown, no code fences.`;
  const extra = briefLines(brief);
  const user = `Audience description: ${goal || "(unspecified)"}\n`
    + `Keyword hints: ${keywords && keywords.length ? keywords.join(", ") : "(none)"}`
    + (extra ? `\n${extra}` : "");

  let acc = "";
  for await (const delta of impl.streamChat({ messages: [{ role: "user", content: user }], system, model, key })) {
    acc += delta;
  }
  return parseQueryList(acc);
}

// Render the answers collected by the /groups interview into prompt lines. Location
// is the one that must reach the phrases themselves — Facebook group search has no
// location facet, so "Austin" only narrows results if it's IN the query text.
function briefLines(brief) {
  if (!brief) return "";
  const out = [];
  if (brief.location) out.push(`Location: ${brief.location} — put this place name inside at least 3 of the phrases.`);
  if (brief.posting) out.push(`What the user plans to post: ${brief.posting} (context only — never search for this)`);
  for (const [k, v] of Object.entries(brief.extra || {})) {
    if (v) out.push(`${k}: ${v}`);
  }
  return out.join("\n");
}

/**
 * Ask the model what it still needs to know before searching. Returns a short,
 * ordered interview — the /groups chat flow asks these one at a time and folds the
 * answers into the search brief.
 *
 * The questions are generated rather than hard-coded so an already-answered slot is
 * never asked again ("students in Austin" should not be asked for a location), but
 * the SHAPE is fixed so the caller can always parse and terminate the interview.
 *
 * @param {{ goal?: string, keywords?: string[] }} args
 * @returns {Promise<{id:string, ask:string, kind:"choice"|"number"|"text", options:string[]}[]>}
 */
export async function planGroupSearch({ goal, keywords }) {
  const provider = await aiProvider();
  const key = await aiKey(provider);
  if (!key) throw new AIError("missing_key");
  const model = await aiModel(provider);
  const impl = IMPL[provider] || IMPL.gemini;

  const system = `You are about to search Facebook GROUPS for someone. Before searching, ask what you still need to know.

Return ONLY {"questions":[{"id":"...","ask":"...","kind":"choice|number|text","options":["...","..."]}]} — at most 4 questions, ordered most useful first.

ALWAYS include these two unless the description already answers them:
- id "minMembers", kind "number" — how small a group is too small. Options must be plain sizes, e.g. ["Any size","500+","1,000+","5,000+","10,000+"].
- id "location", kind "text" — the city, school, region, or country to focus on. Include an option for no location, e.g. ["Anywhere","United States"].

Then add at most 2 more that would genuinely change WHICH GROUPS to search for — a specific school or company, the audience's role or major, their life stage, the language they post in. Ask about the audience, never about the user's marketing plan or their product's features.

Do NOT ask anything you can already answer from the description. Do NOT ask about budget, tone, schedule, or what to write in the post.

Each "ask" is one short question, at most 12 words, phrased conversationally.
Every question needs 2 to 5 short options; the user can also type a free answer.
No prose, no markdown, no code fences.`;

  const user = `Audience description: ${goal || "(unspecified)"}\n`
    + `Keyword hints: ${keywords && keywords.length ? keywords.join(", ") : "(none)"}`;

  let acc = "";
  for await (const delta of impl.streamChat({ messages: [{ role: "user", content: user }], system, model, key })) {
    acc += delta;
  }
  return parseQuestionList(acc);
}

// Parse the interview plan. Anything malformed is dropped rather than shown — a
// broken question would stall the flow with no way for the user to answer it.
function parseQuestionList(acc) {
  let arr = [];
  try {
    const m = acc.match(/\{[\s\S]*\}/);
    const obj = JSON.parse(m ? m[0] : acc);
    if (Array.isArray(obj.questions)) arr = obj.questions;
  } catch { /* fall through to an empty interview */ }

  const seen = new Set(), out = [];
  for (const q of arr) {
    const id = String(q?.id ?? "").trim().slice(0, 40);
    const ask = String(q?.ask ?? "").trim().slice(0, 160);
    if (!id || !ask || seen.has(id)) continue;
    seen.add(id);
    const kind = ["choice", "number", "text"].includes(q?.kind) ? q.kind : "text";
    const options = (Array.isArray(q?.options) ? q.options : [])
      .map((o) => String(o ?? "").trim())
      .filter(Boolean)
      .slice(0, 5);
    out.push({ id, ask, kind, options });
    if (out.length >= 4) break;
  }
  return out;
}

// How many groups go in one scoring request. Small enough that the reply can't be
// truncated mid-list, and a failed batch loses 25 verdicts rather than all 60.
const SCORE_BATCH = 25;

/**
 * Judge each discovered group against the audience the user described. This is the
 * only part of the filter that understands MEANING — "student organizations" and
 * "student sublets" look near-identical to a keyword match.
 *
 * Returns three buckets rather than a 0-100 score: an LLM's numbers drift between
 * runs and imply a precision that isn't there, which makes a threshold slider over
 * them meaningless.
 *
 * @param {{ goal?: string, keywords?: string[], groups: object[] }} args
 * @returns {Promise<({fit:"good"|"maybe"|"off", why:string}|null)[]>} aligned with
 *   `groups` by index; null where the model returned no usable verdict.
 */
export async function scoreGroups({ goal, keywords, groups }) {
  const provider = await aiProvider();
  const key = await aiKey(provider);
  if (!key) throw new AIError("missing_key");
  const model = await aiModel(provider);
  const impl = IMPL[provider] || IMPL.gemini;

  const all = Array.isArray(groups) ? groups : [];
  if (!all.length) return [];

  const system = `You judge whether each Facebook group is a good place for someone to POST and reach a target audience.

Return ONLY a JSON object of the form {"scores":[{"i":0,"fit":"good","why":"..."}]} — one entry for EVERY index you are given.

- "good": the members ARE the target audience, and the group's topic suggests a relevant post belongs there.
- "maybe": plausibly the right audience, but the topic, rules, or activity level are unclear.
- "off": wrong audience, OR a buy/sell/marketplace/housing/jobs/spam group where a post would not reach the audience even if the members match.

Judge on the name, description, size, and posting activity. Be strict — most search results are "off".
"why" is a reason fragment of at most 8 words. No full sentence, no trailing period.
No prose, no markdown, no code fences.`;

  const audience = `Target audience: ${goal || "(unspecified)"}\n`
    + `Keyword hints: ${keywords && keywords.length ? keywords.join(", ") : "(none)"}`;

  const out = new Array(all.length).fill(null);

  for (let start = 0; start < all.length; start += SCORE_BATCH) {
    const batch = all.slice(start, start + SCORE_BATCH);
    const lines = batch.map((g, i) => {
      const bits = [
        g.membersLabel || (g.members != null ? `${g.members} members` : "size unknown"),
        g.privacy || "privacy unknown",
        g.activityLabel || "",
      ].filter(Boolean).join(" · ");
      return `${i}. ${g.name}\n   ${bits}${g.snippet ? `\n   ${g.snippet}` : ""}`;
    }).join("\n");

    let acc = "";
    try {
      for await (const delta of impl.streamChat({
        messages: [{ role: "user", content: `${audience}\n\nGroups:\n${lines}` }],
        system, model, key,
      })) {
        acc += delta;
      }
    } catch (e) {
      // One bad batch must not sink the rest. Those groups stay unscored — and an
      // unscored group is always shown, never hidden.
      console.warn("[ai] scoreGroups batch failed:", e?.detail || e?.message || e);
      continue;
    }

    const verdicts = parseScoreList(acc, batch.length);
    for (let i = 0; i < batch.length; i++) out[start + i] = verdicts[i];
  }

  return out;
}

// Parse a scoring reply into a fixed-length verdict array, indexed by the `i` the
// model echoes back. Anything unrecognized stays null (= unscored = still shown).
function parseScoreList(acc, size) {
  let arr = [];
  try {
    const m = acc.match(/\{[\s\S]*\}/);
    const obj = JSON.parse(m ? m[0] : acc);
    if (Array.isArray(obj.scores)) arr = obj.scores;
  } catch { /* leave empty — the whole batch reads as unscored */ }

  const out = new Array(size).fill(null);
  for (const s of arr) {
    const i = Number(s?.i);
    if (!Number.isInteger(i) || i < 0 || i >= size) continue;
    const fit = String(s?.fit ?? "").trim().toLowerCase();
    if (fit !== "good" && fit !== "maybe" && fit !== "off") continue;
    out[i] = { fit, why: String(s?.why ?? "").trim().replace(/\.$/, "").slice(0, 80) };
  }
  return out;
}
