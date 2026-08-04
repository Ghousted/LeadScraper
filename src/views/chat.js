// ============================================================================
// Apex Sales — Chat view
// The side panel's front door: a streaming AI co-pilot powered by the user's
// own Google Gemini key (BYO), grounded in the page/lead they're viewing and
// wired into the local capture pipeline via slash-commands.
//
// Conforms to the view contract (see panel.js):
//   export function mount(rootEl)  — builds the UI once
//   export function onShow()       — re-injects page context each activation
//
// Data path (no backend of our own):
//   streamChat({messages, context, model, key})  — async generator of text
//     deltas from Gemini's streamGenerateContent SSE endpoint (lib/gemini.js).
//   captureFromTab(tabId, {toast, showView})      — scrape → local lead store →
//     CRM sync, for the `/add-lead` slash-command (lib/capture-crm.js).
//   Thread history persists to chrome.storage.local[STORAGE.chatThread].
// ============================================================================

import { toast, showView, handleReconnect, confirmAction } from "../panel.js";
import { streamChat, AIError, planGroupSearch, generateGroupQueries, scoreGroups } from "../lib/ai.js";
import { renderMarkdown } from "../lib/markdown.js";
import { captureFromTab } from "../lib/capture-crm.js";
import * as leadstore from "../lib/leadstore.js";
import { buildGroupSearchUrls } from "../lib/targets.js";
import { runGroupSearch } from "../lib/group-run.js";
import { applyGroupFilters, fitRank } from "../lib/group-extract.js";
import { toCsv } from "../lib/csv.js";
import { STORAGE, aiProvider, aiKey } from "../lib/config.js";

// ---------------------------------------------------------------------------
// Inline icon SVGs (static markup — never interpolated with untrusted data).
// ---------------------------------------------------------------------------

const SVG_LINES = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="17" x2="14" y2="17"/></svg>`;
const SVG_MAG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.5" y2="16.5"/></svg>`;
const SVG_PLANE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`;
const SVG_PERSON_PLUS = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="22" y1="11" x2="16" y2="11"/></svg>`;
const SVG_GLOBE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18z"/></svg>`;
const SVG_MAIL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><polyline points="3 7 12 13 21 7"/></svg>`;
const SVG_KEY = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><line x1="10.85" y1="12.15" x2="19" y2="4"/><line x1="18" y1="5" x2="21" y2="8"/><line x1="15" y1="8" x2="18" y2="11"/></svg>`;
const SVG_SPARK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.2 5.6L20 11l-5.8 2.4L12 19l-2.2-5.6L4 11l5.8-2.4z"/></svg>`;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/**
 * @type {{role:"user"|"assistant", content:string, slash?:boolean, label?:string, card?:object|null}[]}
 * Persisted message history in chrome.storage.local[STORAGE.chatThread].
 * `content` is always the text sent to / received from Gemini. Slash turns
 * carry a `label` (e.g. "/summarize") shown as a dark pill while `content`
 * holds the expanded prompt Gemini actually sees.
 */
let messages = [];
/** Latest page context read from the active tab, or null. */
let pageContext = null;
/** True while a response is streaming (send is disabled). */
let streaming = false;
/** True once the context chip has been dismissed — reset when the page changes. */
let chipDismissed = false;
/** URL the current pageContext was read from; a change re-enables the chip. */
let lastContextUrl = "";
/** Debounce handle so bursty tab/nav events collapse into one refresh. */
let ctxTimer = null;
/** Whether a Gemini key is currently stored (drives the empty state variant). */
let keyPresent = false;

// Cached element refs (populated in mount()).
let els = null;

// ---------------------------------------------------------------------------
// Slash commands (design-spec §5) — typed at the start of the input.
//   kind "route"   → jump to another view
//   kind "capture" → run the local capture pipeline, render a lead card
//   kind "prompt"  → inject a templated prompt into the thread and stream
//   kind "prefill" → drop a prompt stem into the composer for the user to finish
// ---------------------------------------------------------------------------

const SLASH_COMMANDS = [
  {
    cmd: "/search",
    desc: "Find leads to capture, or groups to post in",
    tone: "amber",
    icon: SVG_MAG,
    kind: "search-chooser", // asks leads-vs-groups, then routes (startSearchChooser)
  },
  {
    cmd: "/groups",
    desc: "Find Facebook groups to post in",
    tone: "green",
    icon: SVG_GLOBE,
    kind: "groups", // runs the whole interview → search → results flow inline (startGroupFlow)
  },
  {
    cmd: "/add-lead",
    desc: "Save the current profile as a lead",
    tone: "green",
    icon: SVG_PERSON_PLUS,
    kind: "capture",
  },
  {
    cmd: "/summarize",
    desc: "TL;DR of the page or thread",
    tone: "info",
    icon: SVG_LINES,
    kind: "prompt",
    fill: (ctx) =>
      ctx?.author
        ? `Give me a concise TL;DR of ${ctx.author}'s post, then note who is likely engaging and why it matters for outreach.`
        : ctx?.title
          ? `Give me a concise TL;DR of this page: ${ctx.title}`
          : "Summarize the current page in a few bullet points.",
  },
  {
    cmd: "/outreach",
    desc: "Draft a message to a saved lead",
    tone: "amber",
    icon: SVG_PLANE,
    kind: "outreach", // opens a lead picker first (startOutreach), then drafts with that lead's context
  },
  {
    cmd: "/find",
    desc: "Find leads matching your ICP",
    tone: "info",
    icon: SVG_MAG,
    kind: "prefill",
    fill: () => "Find leads matching my ICP: ",
  },
];

// Empty-state suggestion cards (design-spec §5).
const SUGGESTIONS = [
  { tone: "info", icon: SVG_LINES, label: "Summarize this post & who's engaging" },
  { tone: "green", icon: SVG_MAG, label: "Find warm leads in the comments" },
  { tone: "amber", icon: SVG_PLANE, label: "Draft outreach in my voice" },
];

// ---------------------------------------------------------------------------
// mount() — build the UI once
// ---------------------------------------------------------------------------

export function mount(rootEl) {
  rootEl.innerHTML = `
    <div class="chat">
      <div class="chat-thread apx-texture" id="chatThread" aria-live="polite"></div>
      <div class="chat-compose apx-composer">
        <div class="chat-palette" id="chatPalette" role="listbox" aria-label="Slash commands"></div>
        <div class="chat-chip-row" id="chatChipRow"></div>
        <div class="chat-inputbar">
          <textarea id="chatInput" class="chat-textarea" rows="1"
            placeholder="Ask Apex, or type / for commands"
            aria-label="Message"
            role="combobox" aria-autocomplete="list"
            aria-controls="chatPalette" aria-expanded="false"></textarea>
          <button id="chatSend" class="btn-icon chat-send" type="button" title="Send" aria-label="Send" disabled>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
          </button>
        </div>
        <div class="chat-kb-hint">
          <button id="chatClear" class="chat-clear" type="button" title="Clear chat" aria-label="Clear chat" hidden>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
            Clear
          </button>
          <span class="chat-kb-tip">Enter ↵ to send · Shift+Enter for a new line</span>
        </div>
      </div>
    </div>
  `;

  injectStyles();

  els = {
    thread: rootEl.querySelector("#chatThread"),
    palette: rootEl.querySelector("#chatPalette"),
    chipRow: rootEl.querySelector("#chatChipRow"),
    input: rootEl.querySelector("#chatInput"),
    send: rootEl.querySelector("#chatSend"),
    clear: rootEl.querySelector("#chatClear"),
  };

  // Auto-grow the textarea and refresh send-button state / palette on input.
  els.input.addEventListener("input", () => {
    autoGrow();
    refreshSendState();
    refreshPalette();
  });

  els.input.addEventListener("keydown", onInputKeydown);
  els.send.addEventListener("click", () => send());
  els.clear.addEventListener("click", clearChat);

  // Restore a persisted thread + key presence, then render.
  restoreThread().then(async () => {
    await refreshKeyState();
    render();
    autoGrow();
    refreshSendState();
  });
}

// ---------------------------------------------------------------------------
// onShow() — re-inject page context each time the view is activated
// ---------------------------------------------------------------------------

export function onShow() {
  refreshKeyState();
  refreshPageContext();
  // Ask-AI handoff from the Leads view: if a prefill prompt was written to
  // storage, populate the input and focus it so the user can review + send.
  chrome.storage.local.get("chatPrefill").then(({ chatPrefill }) => {
    if (!chatPrefill || !els) return;
    els.input.value = chatPrefill;
    autoGrow();
    refreshSendState();
    els.input.focus();
    const len = els.input.value.length;
    els.input.setSelectionRange(len, len);
    chrome.storage.local.remove("chatPrefill");
  });
}

// Keep the page context live as the user browses: tab switches, full page
// loads, in-page SPA navigations (LinkedIn/X/Facebook fire onUpdated with a
// changed `url` but no "complete"), and window focus changes all re-read it.
if (typeof chrome !== "undefined" && chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(scheduleContextRefresh);
  chrome.tabs.onUpdated?.addListener((_id, info) => {
    if (info.status === "complete" || info.url) scheduleContextRefresh();
  });
  chrome.windows?.onFocusChanged?.addListener((winId) => {
    if (winId !== chrome.windows.WINDOW_ID_NONE) scheduleContextRefresh();
  });
}

// Live page context: the content script pushes fresh reads here as the user
// scrolls a feed (posts change without a URL change). Trust only messages from
// the tab they're actively viewing.
if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg?.type !== "apex-page-context") return;
    chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      if (!tab || sender.tab?.id !== tab.id) return;
      const ctx = msg.context;
      pageContext = ctx && (ctx.url || ctx.title) ? ctx : null;
      lastContextUrl = ctx?.url || lastContextUrl;
      renderChip();
      if (els && !messages.length) render();
    });
  });
}

// Keep the empty state's key affordance in sync with Settings (active provider
// switch or any provider key change).
if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes[STORAGE.settings] || changes[STORAGE.geminiKey]
      || changes[STORAGE.openaiKey] || changes[STORAGE.anthropicKey]) refreshKeyState();
  });
}

// ---------------------------------------------------------------------------
// AI key + context helpers
// ---------------------------------------------------------------------------

/** The stored key for the currently-active AI provider (Gemini/OpenAI/Claude). */
async function getActiveKey() {
  try {
    return await aiKey(await aiProvider());
  } catch {
    return "";
  }
}

/** Refresh cached key presence; re-render the empty state if it's showing. */
async function refreshKeyState() {
  const present = !!(await getActiveKey());
  if (present === keyPresent) return;
  keyPresent = present;
  if (els && !messages.length) render();
}

/** The context we fold into streamChat — null once the chip is dismissed. */
function activeContext() {
  return pageContext && !chipDismissed ? pageContext : undefined;
}

// ---------------------------------------------------------------------------
// Page context — inject the classic content script + summarize into a chip
// ---------------------------------------------------------------------------

/** Debounced refresh: collapses bursty nav/focus events and gives SPA content
 *  a moment to render before we re-read it. */
function scheduleContextRefresh() {
  clearTimeout(ctxTimer);
  ctxTimer = setTimeout(refreshPageContext, 250);
}

async function refreshPageContext() {
  clearTimeout(ctxTimer);
  ctxTimer = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab?.url || "";
    // A real navigation (including SPA history changes) re-enables the chip +
    // context that a previous dismissal turned off.
    if (url !== lastContextUrl) {
      lastContextUrl = url;
      chipDismissed = false;
    }
    if (!tab?.id || !/^https?:/i.test(url)) {
      pageContext = null;
    } else {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["src/lib/page-context.js"],
      });
      const ctx = results?.[0]?.result || null;
      pageContext = ctx && (ctx.url || ctx.title) ? ctx : null;
    }
  } catch {
    // Restricted page (chrome://, store, etc.) or no permission — no chip.
    pageContext = null;
  }
  renderChip();
  // Refresh the empty-state subtitle (context-aware) when no thread yet.
  if (els && !messages.length) render();
}

/** Parts of the compact context summary: "linkedin.com · Sarah Chen · post". */
function chipParts(ctx) {
  let host = "";
  try {
    host = new URL(ctx.url).hostname.replace(/^www\./, "");
  } catch {
    host = "";
  }
  const kind = ctx.postText ? "post" : ctx.author ? "profile" : "page";
  return { host, author: ctx.author || "", kind };
}

function renderChip() {
  if (!els) return;
  els.chipRow.innerHTML = "";
  if (chipDismissed || !pageContext) return;

  const { host, author, kind } = chipParts(pageContext);

  const chip = document.createElement("div");
  chip.className = "chip chat-chip";
  chip.title = pageContext.title || pageContext.url || "";

  const globe = document.createElement("span");
  globe.className = "chat-chip-globe";
  globe.innerHTML = SVG_GLOBE; // static markup

  const label = document.createElement("span");
  label.className = "chat-chip-label";
  const hostEl = document.createElement("strong");
  hostEl.textContent = host || "this page";
  label.appendChild(hostEl);
  const rest = [author, kind].filter(Boolean);
  if (rest.length) label.append(document.createTextNode(" · " + rest.join(" · ")));

  const x = document.createElement("button");
  x.className = "chat-chip-x";
  x.type = "button";
  x.setAttribute("aria-label", "Dismiss page context");
  x.textContent = "×";
  x.addEventListener("click", () => {
    chipDismissed = true;
    renderChip();
  });

  chip.append(globe, label, x);
  els.chipRow.appendChild(chip);
}

// ---------------------------------------------------------------------------
// Input behavior — auto-grow, send-state, keyboard
// ---------------------------------------------------------------------------

function autoGrow() {
  const ta = els.input;
  ta.style.height = "auto";
  const line = 20; // ~ line-height in px
  const max = line * 5 + 20; // 5 rows + vertical padding
  ta.style.height = Math.min(ta.scrollHeight, max) + "px";
  ta.style.overflowY = ta.scrollHeight > max ? "auto" : "hidden";
}

function refreshSendState() {
  const hasText = els.input.value.trim().length > 0;
  els.send.disabled = !hasText || streaming;
  els.send.classList.toggle("btn-accent", hasText && !streaming);
}

function clearInput() {
  els.input.value = "";
  autoGrow();
  refreshSendState();
}

function onInputKeydown(e) {
  // Palette navigation takes precedence when it's open.
  if (paletteOpen()) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      movePalette(1);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      movePalette(-1);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      chooseHighlighted();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closePalette();
      return;
    }
  }

  // Enter sends; Shift+Enter inserts a newline.
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send();
  }
}

// ---------------------------------------------------------------------------
// Slash-command palette
// ---------------------------------------------------------------------------

let paletteItems = []; // filtered SLASH_COMMANDS currently shown
let paletteIdx = 0;

function paletteOpen() {
  return els && els.palette.classList.contains("open");
}

function refreshPalette() {
  const val = els.input.value;
  if (!val.startsWith("/")) return closePalette();

  const q = val.slice(1).toLowerCase();
  paletteItems = SLASH_COMMANDS.filter((c) =>
    c.cmd.slice(1).toLowerCase().startsWith(q),
  );
  if (!paletteItems.length) return closePalette();

  paletteIdx = 0;
  els.palette.innerHTML = "";

  const header = document.createElement("div");
  header.className = "chat-palette-head";
  header.textContent = "Commands";
  els.palette.appendChild(header);

  paletteItems.forEach((c, i) => {
    const row = document.createElement("div");
    row.className = "chat-palette-item" + (i === 0 ? " active" : "");
    row.setAttribute("role", "option");
    row.id = `chat-palette-opt-${i}`;
    row.setAttribute("aria-selected", i === 0 ? "true" : "false");

    const icon = document.createElement("span");
    icon.className = "chat-palette-icon " + (c.tone || "info");
    icon.innerHTML = c.icon; // static SVG

    const cmd = document.createElement("span");
    cmd.className = "chat-palette-cmd";
    cmd.textContent = c.cmd;
    const desc = document.createElement("span");
    desc.className = "chat-palette-desc";
    desc.textContent = c.desc;
    const txt = document.createElement("span");
    txt.className = "chat-palette-txt";
    txt.append(cmd, desc);

    row.append(icon, txt);
    row.addEventListener("mouseenter", () => {
      paletteIdx = i;
      paintPalette();
    });
    row.addEventListener("mousedown", (e) => {
      e.preventDefault(); // keep focus in the textarea
      paletteIdx = i;
      chooseHighlighted();
    });
    els.palette.appendChild(row);
  });

  els.palette.classList.add("open");
  els.input.setAttribute("aria-expanded", "true");
  paintPalette();
}

function paintPalette() {
  const rows = [...els.palette.querySelectorAll(".chat-palette-item")];
  rows.forEach((row, i) => {
    const on = i === paletteIdx;
    row.classList.toggle("active", on);
    row.setAttribute("aria-selected", on ? "true" : "false");
  });
  const active = rows[paletteIdx];
  if (active) els.input.setAttribute("aria-activedescendant", active.id);
  else els.input.removeAttribute("aria-activedescendant");
}

function movePalette(delta) {
  paletteIdx = (paletteIdx + delta + paletteItems.length) % paletteItems.length;
  paintPalette();
}

function chooseHighlighted() {
  const c = paletteItems[paletteIdx];
  if (!c) return;
  closePalette();
  runSlash(c);
}

function runSlash(c) {
  if (c.kind === "route") {
    clearInput();
    c.run?.();
    return;
  }
  if (c.kind === "search-chooser") {
    clearInput();
    startSearchChooser();
    return;
  }
  if (c.kind === "groups") {
    clearInput();
    startGroupFlow();
    return;
  }
  if (c.kind === "capture") {
    clearInput();
    runAddLead(c);
    return;
  }
  if (c.kind === "outreach") {
    clearInput();
    startOutreach();
    return;
  }
  if (c.kind === "prompt") {
    clearInput();
    const prompt = c.fill(pageContext);
    runTurn(
      { role: "user", content: prompt, slash: true, label: c.cmd },
      c.draft ? { draft: true, draftTo: pageContext?.author || "" } : {},
    );
    return;
  }
  // prefill — drop a stem into the composer for the user to complete.
  els.input.value = c.fill(pageContext);
  els.input.focus();
  autoGrow();
  refreshSendState();
  const len = els.input.value.length;
  els.input.setSelectionRange(len, len);
}

// ---------------------------------------------------------------------------
// /search — ask leads-vs-groups, then route to the matching view
// ---------------------------------------------------------------------------

function startSearchChooser() {
  // /search pill (uiOnly — the routing choice drives the action, not the AI).
  const pill = { role: "user", content: "/search", slash: true, label: "/search", uiOnly: true };
  const chooser = {
    role: "assistant",
    uiOnly: true, // kept out of the AI thread; its buttons route directly
    content: "What do you want to find?",
    card: {
      kind: "route-choices",
      choices: [
        { label: "Leads to capture", view: "harvest" },
        // Groups run inline in the thread now — no tab switch. An action key (not a
        // function) so the choice still works after the thread is restored from storage.
        { label: "Groups to post in", action: "groups" },
      ],
    },
  };
  const wasEmpty = messages.length === 0;
  messages.push(pill, chooser);
  if (wasEmpty) render();
  else { els.thread.appendChild(bubbleFor(pill)); els.thread.appendChild(bubbleFor(chooser)); }
  scrollToBottom();
  saveThread();
}

// ---------------------------------------------------------------------------
// /groups — the whole discovery flow, inline in the thread.
// interview (AI picks the questions) → search phrases → throttled run → results
//
// The interview exists so the filters are set BEFORE anything is scraped: a run
// collects ~60 groups max, and a minimum-member threshold applied afterwards has
// already let the wrong groups eat that budget.
//
// Interview bubbles are appended straight to the thread (the pattern
// renderOutreachPicker already uses) rather than stored as messages — a
// half-finished interview should not come back when the panel reopens. The /groups
// pill and the results card ARE stored, so the outcome survives.
// ---------------------------------------------------------------------------

/** Live flow state, or null when no /groups run is in progress. */
let groupFlow = null;
/** Last result set, mirrored to STORAGE.groupsResults so the Groups view agrees. */
let groupResults = [];

// Asked whether or not the model thinks to. The threshold is the whole point of
// filtering up front, and a location narrows the phrases more than anything else.
const CORE_QUESTIONS = [
  { id: "minMembers", ask: "How small is too small? Pick a minimum member count.", kind: "number", options: ["Any size", "500+", "1,000+", "5,000+", "10,000+"] },
  { id: "location", ask: "Anywhere in particular — a city, school, or country?", kind: "text", options: ["Anywhere", "United States"] },
];

function startGroupFlow() {
  groupFlow = {
    awaiting: "goal",
    brief: { goal: "", keywords: [], minMembers: 0, location: "", extra: {} },
    questions: [], qi: 0, queries: [],
    chipRow: null, cancel: false, running: false,
  };
  const pill = { role: "user", content: "/groups", slash: true, label: "/groups", uiOnly: true };
  const wasEmpty = messages.length === 0;
  messages.push(pill);
  if (wasEmpty) render(); else els.thread.appendChild(bubbleFor(pill));
  saveThread();
  flowAsk("Who are you trying to reach? Describe the people whose groups you want to post in.");
}

/** True while the composer's next message belongs to the flow, not the AI. */
function flowAwaitingText() {
  return !!groupFlow && !!groupFlow.awaiting && !groupFlow.running;
}

// --- interview rendering ---------------------------------------------------

function flowAsk(text, options) {
  const el = document.createElement("div");
  el.className = "msg ai";
  const body = document.createElement("div");
  body.className = "msg-body md";
  body.innerHTML = renderMarkdown(text); // safe: escaped + fixed tag set
  el.appendChild(body);

  if (options && options.length) {
    const row = document.createElement("div");
    row.className = "chat-choices";
    options.forEach((opt) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chat-choice";
      b.textContent = opt;
      b.addEventListener("click", () => {
        if (!groupFlow || !groupFlow.awaiting) return;
        flowEcho(opt);
        answerFlow(opt);
      });
      row.appendChild(b);
    });
    el.appendChild(row);
    if (groupFlow) groupFlow.chipRow = row;
  }

  els.thread.appendChild(el);
  scrollToBottom();
}

function flowSay(text) {
  flowAsk(text, null);
}

/** Echo the user's answer as their own bubble so the thread reads as a conversation. */
function flowEcho(text) {
  const el = document.createElement("div");
  el.className = "msg me";
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = text;
  el.appendChild(body);
  els.thread.appendChild(el);
  scrollToBottom();
}

/** Typing indicator that the caller removes when its await resolves. */
function flowThinking() {
  const el = document.createElement("div");
  el.className = "msg ai";
  el.appendChild(typingIndicator());
  els.thread.appendChild(el);
  scrollToBottom();
  return el;
}

// --- interview state machine -----------------------------------------------

async function answerFlow(text) {
  if (!groupFlow || !groupFlow.awaiting) return;
  const step = groupFlow.awaiting;
  groupFlow.awaiting = null;
  if (groupFlow.chipRow) { groupFlow.chipRow.remove(); groupFlow.chipRow = null; }

  if (step === "goal") {
    groupFlow.brief.goal = text;
    await runInterview();
    return;
  }
  if (step === "question") {
    recordAnswer(groupFlow.questions[groupFlow.qi], text);
    groupFlow.qi += 1;
    nextQuestion();
  }
}

async function runInterview() {
  const thinking = flowThinking();
  let qs = [];
  try {
    qs = await planGroupSearch({ goal: groupFlow.brief.goal, keywords: groupFlow.brief.keywords });
  } catch (e) {
    thinking.remove();
    if (e instanceof AIError && e.kind === "missing_key") {
      flowSay("Add an AI provider key in **Settings**, then run **/groups** again.");
      groupFlow = null;
      return;
    }
    // The model is optional here — the two questions that matter are hard-coded.
    console.warn("[chat] planGroupSearch failed:", e?.detail || e?.message || e);
    qs = [];
  }
  if (thinking.isConnected) thinking.remove();
  if (!groupFlow) return;

  groupFlow.questions = ensureCoreQuestions(qs);
  groupFlow.qi = 0;
  nextQuestion();
}

/** Guarantee the threshold and location slots exist, with the threshold first. */
function ensureCoreQuestions(qs) {
  const out = (qs || []).slice(0, 4);
  for (const core of CORE_QUESTIONS) {
    if (!out.some((q) => q.id === core.id)) out.push({ ...core });
  }
  const min = out.filter((q) => q.id === "minMembers");
  const rest = out.filter((q) => q.id !== "minMembers");
  return [...min, ...rest].slice(0, 5);
}

function nextQuestion() {
  if (!groupFlow) return;
  const q = groupFlow.questions[groupFlow.qi];
  if (!q) { buildGroupPlan(); return; }
  groupFlow.awaiting = "question";
  flowAsk(q.ask, q.options);
}

function recordAnswer(q, text) {
  if (!q || !groupFlow) return;
  if (q.id === "minMembers") { groupFlow.brief.minMembers = parseMinMembers(text); return; }
  if (q.id === "location") {
    groupFlow.brief.location = /^(any|anywhere|none|no\b|worldwide|global|skip)/i.test(text.trim()) ? "" : text.trim();
    return;
  }
  groupFlow.brief.extra[q.id] = text.trim();
}

/** "1,000+" → 1000 · "5k" → 5000 · "any size" → 0 */
function parseMinMembers(text) {
  const s = String(text || "").trim().toLowerCase();
  if (!s || /^(any|no|none|doesn'?t matter|skip|whatever)/.test(s)) return 0;
  const m = s.replace(/,/g, "").match(/(\d+(?:\.\d+)?)\s*([km])?/);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (m[2] === "k") n *= 1e3;
  if (m[2] === "m") n *= 1e6;
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

// --- search phrases --------------------------------------------------------

async function buildGroupPlan() {
  if (!groupFlow) return;
  const thinking = flowThinking();
  let queries = [];
  try {
    queries = await generateGroupQueries({
      goal: groupFlow.brief.goal,
      keywords: groupFlow.brief.keywords,
      brief: groupFlow.brief,
    });
  } catch (e) {
    thinking.remove();
    const reason = e instanceof AIError ? (e.detail || "the AI request failed") : (e?.message || "unexpected error");
    flowSay(`I couldn't write the searches — ${reason}. Check your AI key in **Settings**, then run **/groups** again.`);
    groupFlow = null;
    return;
  }
  if (thinking.isConnected) thinking.remove();
  if (!groupFlow) return;

  if (!queries.length) {
    flowSay("That didn't give me anything to search for. Run **/groups** again with a bit more detail about the people you want to reach.");
    groupFlow = null;
    return;
  }

  groupFlow.queries = queries;
  renderGroupPlanCard();
}

function renderGroupPlanCard() {
  const el = document.createElement("div");
  el.className = "msg ai";

  const body = document.createElement("div");
  body.className = "msg-body md";
  const filters = describeFilters(groupFlow.brief);
  body.innerHTML = renderMarkdown(
    `Here's what I'll search on Facebook — edit any of them, then run it.${filters ? `\n\n${filters}` : ""}`,
  );
  el.appendChild(body);

  const list = document.createElement("div");
  list.className = "chat-gplan";

  const paint = () => {
    list.innerHTML = "";
    groupFlow.queries.forEach((q, i) => {
      const row = document.createElement("div");
      row.className = "chat-gplan-row";
      const input = document.createElement("input");
      input.type = "text";
      input.className = "input chat-gplan-input";
      input.value = q;
      input.addEventListener("input", () => { groupFlow.queries[i] = input.value; });
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "chat-gplan-rm";
      rm.setAttribute("aria-label", "Remove search phrase");
      rm.textContent = "×";
      rm.addEventListener("click", () => { groupFlow.queries.splice(i, 1); paint(); });
      row.append(input, rm);
      list.appendChild(row);
    });
  };
  paint();
  el.appendChild(list);

  const actions = document.createElement("div");
  actions.className = "chat-gplan-actions";
  const go = document.createElement("button");
  go.type = "button";
  go.className = "btn btn-accent";
  go.textContent = "Search groups";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", () => { actions.remove(); groupFlow = null; flowSay("Cancelled."); });
  go.addEventListener("click", () => {
    actions.remove();
    list.querySelectorAll("input").forEach((i) => { i.disabled = true; });
    runFlowSearch();
  });
  actions.append(go, cancel);
  el.appendChild(actions);

  els.thread.appendChild(el);
  scrollToBottom();
}

/** One-line summary of the filters the interview set, shown before the run. */
function describeFilters(brief) {
  const bits = [];
  if (brief.minMembers) bits.push(`**${brief.minMembers.toLocaleString()}+ members**`);
  if (brief.location) bits.push(`focused on **${brief.location}**`);
  for (const v of Object.values(brief.extra || {})) if (v) bits.push(`**${v}**`);
  return bits.length ? `Filtering for: ${bits.join(" · ")}.` : "";
}

// --- the run ---------------------------------------------------------------

async function runFlowSearch() {
  if (!groupFlow) return;
  const queries = groupFlow.queries.map((q) => String(q || "").trim()).filter(Boolean);
  const urls = buildGroupSearchUrls({ queries });
  if (!urls.length) { flowSay("Keep at least one search phrase to run."); return; }

  groupFlow.running = true;
  groupFlow.cancel = false;
  const prog = flowProgress(() => { if (groupFlow) groupFlow.cancel = true; });

  const brief = groupFlow.brief;
  let out = null;
  try {
    out = await runGroupSearch({
      urls,
      minMembers: brief.minMembers,
      onProgress: ({ text, found }) => prog.set(text, found),
      shouldCancel: () => !groupFlow || groupFlow.cancel,
      afterCollect: async (groups) => {
        prog.set(`Ranking ${groups.length} group${groups.length === 1 ? "" : "s"}…`, groups.length);
        await rankFlowGroups(groups, brief);
      },
      contactOrder: (a, b) => (fitRank(a.fit) - fitRank(b.fit)) || ((b.members || 0) - (a.members || 0)),
    });
  } catch (e) {
    prog.done(`Search failed — ${e?.message || "unexpected error"}.`, true);
    if (groupFlow) groupFlow.running = false;
    groupFlow = null;
    return;
  }

  const { groups, skippedSmall, cancelled } = out;
  groupResults = groups;
  try { await chrome.storage.local.set({ [STORAGE.groupsResults]: groups }); } catch { /* quota */ }

  prog.done(cancelled
    ? `Stopped — ${groups.length} group${groups.length === 1 ? "" : "s"} found.`
    : `Done — ${groups.length} group${groups.length === 1 ? "" : "s"} found.`);

  if (!groups.length) {
    flowSay(brief.minMembers
      ? `Nothing came back above ${brief.minMembers.toLocaleString()} members. Try **/groups** again with a lower minimum, or broader wording.`
      : "No groups came back. Check that you're logged into Facebook, then try **/groups** again with broader wording.");
    groupFlow = null;
    return;
  }

  const card = { role: "assistant", uiOnly: true, card: { kind: "group-results", minMembers: brief.minMembers, skippedSmall } };
  messages.push(card);
  els.thread.appendChild(bubbleFor(card));
  scrollToBottom();
  saveThread();

  const good = groups.filter((g) => g.fit === "good").length;
  if (good) toast(`${good} good-fit group${good === 1 ? "" : "s"}`, "ok");
  groupFlow = null;
}

async function rankFlowGroups(groups, brief) {
  try {
    const verdicts = await scoreGroups({
      goal: [brief.goal, brief.location ? `Location: ${brief.location}` : ""].filter(Boolean).join(" "),
      keywords: brief.keywords,
      groups,
    });
    verdicts.forEach((v, i) => {
      if (!v || !groups[i]) return;
      groups[i].fit = v.fit;
      groups[i].why = v.why;
    });
  } catch (e) {
    // Unscored groups are still shown — a ranking failure must not empty the list.
    console.warn("[chat] scoreGroups failed:", e?.detail || e?.message || e);
  }
}

/** Live progress line with a Stop button; resolves into a static done line. */
function flowProgress(onStop) {
  const el = document.createElement("div");
  el.className = "msg ai chat-grun";
  const dot = document.createElement("span");
  dot.className = "chat-grun-dot";
  const text = document.createElement("span");
  text.className = "chat-grun-text";
  text.textContent = "Starting…";
  const count = document.createElement("span");
  count.className = "chat-grun-count";
  const stop = document.createElement("button");
  stop.type = "button";
  stop.className = "chat-grun-stop";
  stop.textContent = "Stop";
  stop.addEventListener("click", () => { stop.disabled = true; text.textContent = "Stopping…"; onStop?.(); });
  el.append(dot, text, count, stop);
  els.thread.appendChild(el);
  scrollToBottom();

  return {
    set(t, found) {
      text.textContent = t;
      count.textContent = found > 0 ? `${found} found` : "";
      scrollToBottom();
    },
    done(t, err) {
      text.textContent = t;
      dot.className = "chat-grun-dot " + (err ? "err" : "done");
      stop.remove();
    },
  };
}

// --- results card ----------------------------------------------------------

function groupResultsCard(meta) {
  const wrap = document.createElement("div");
  wrap.className = "chat-cardwrap";
  const card = document.createElement("div");
  card.className = "card chat-gres";

  const shown = applyGroupFilters(groupResults, { fitOnly: true });
  const list = shown.length ? shown : groupResults;

  const head = document.createElement("div");
  head.className = "chat-gres-head";
  const title = document.createElement("div");
  title.className = "chat-gres-title";
  title.textContent = `${list.length} group${list.length === 1 ? "" : "s"} worth posting in`;
  head.appendChild(title);
  const sub = document.createElement("div");
  sub.className = "chat-gres-sub";
  const bits = [`${groupResults.length} found`];
  if (meta?.minMembers) bits.push(`${meta.minMembers.toLocaleString()}+ members only`);
  if (meta?.skippedSmall) bits.push(`${meta.skippedSmall} too small, skipped`);
  const off = groupResults.length - list.length;
  if (off > 0) bits.push(`${off} off-target, hidden`);
  sub.textContent = bits.join(" · ");
  head.appendChild(sub);
  card.appendChild(head);

  const rows = document.createElement("div");
  rows.className = "chat-gres-rows";
  const CAP = 15;
  const paint = (all) => {
    rows.innerHTML = "";
    (all ? list : list.slice(0, CAP)).forEach((g) => rows.appendChild(groupRow(g)));
    if (!all && list.length > CAP) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "chat-gres-more";
      more.textContent = `Show ${list.length - CAP} more`;
      more.addEventListener("click", () => paint(true));
      rows.appendChild(more);
    }
  };
  paint(false);
  card.appendChild(rows);

  const foot = document.createElement("div");
  foot.className = "chat-gres-foot";
  const csv = document.createElement("button");
  csv.type = "button";
  csv.className = "btn chat-gres-btn";
  csv.textContent = "Export CSV";
  csv.addEventListener("click", () => exportGroupsCsv(list));
  foot.appendChild(csv);
  if (off > 0) {
    const showAll = document.createElement("button");
    showAll.type = "button";
    showAll.className = "chat-gres-link";
    showAll.textContent = `Show all ${groupResults.length}`;
    showAll.addEventListener("click", () => {
      showAll.remove();
      rows.innerHTML = "";
      applyGroupFilters(groupResults, { fitOnly: false }).forEach((g) => rows.appendChild(groupRow(g)));
    });
    foot.appendChild(showAll);
  }
  card.appendChild(foot);

  wrap.appendChild(card);
  return wrap;
}

function groupRow(g) {
  const row = document.createElement("div");
  row.className = "chat-gres-row";

  const main = document.createElement("div");
  main.className = "chat-gres-main";
  const name = document.createElement("div");
  name.className = "chat-gres-name";
  name.textContent = g.name;
  main.appendChild(name);

  const meta = document.createElement("div");
  meta.className = "chat-gres-meta";
  if (g.fit) {
    const badge = document.createElement("span");
    badge.className = "chat-gres-badge fit-" + g.fit;
    badge.textContent = g.fit === "good" ? "Good fit" : g.fit === "maybe" ? "Maybe" : "Off-target";
    meta.appendChild(badge);
  }
  const size = document.createElement("span");
  size.textContent = g.membersLabel || (g.members != null ? `${g.members.toLocaleString()} members` : "— members");
  meta.appendChild(size);
  if (g.privacy) {
    const p = document.createElement("span");
    p.textContent = g.privacy === "public" ? "Public" : "Private";
    meta.appendChild(p);
  }
  main.appendChild(meta);

  if (g.why) {
    const why = document.createElement("div");
    why.className = "chat-gres-why";
    why.textContent = g.why;
    main.appendChild(why);
  }

  const open = document.createElement("button");
  open.type = "button";
  open.className = "btn chat-gres-open";
  open.textContent = "Open";
  open.addEventListener("click", () => { try { chrome.tabs.create({ url: g.url }); } catch { /* ignore */ } });

  row.append(main, open);
  return row;
}

function exportGroupsCsv(list) {
  if (!list.length) { toast("Nothing to export yet.", "info"); return; }
  const headers = ["Group name", "Fit", "Why", "Members", "Privacy", "Activity", "Possible contact", "Page link"];
  const rows = list.map((g) => [
    g.name || "", g.fit || "", g.why || "",
    g.members != null ? g.members : "", g.privacy || "", g.activityLabel || "",
    g.contact || "", g.url || "",
  ]);
  const blob = new Blob(["﻿" + toCsv(headers, rows)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  a.download = `facebook-groups-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(`Exported ${list.length} group${list.length === 1 ? "" : "s"}`, "ok");
}

// ---------------------------------------------------------------------------
// /outreach — pick a saved lead first, then draft with that lead's context
// ---------------------------------------------------------------------------

async function startOutreach() {
  // Show the /outreach pill (uiOnly — the lead the user picks drives the draft, not this).
  const pill = { role: "user", content: "/outreach", slash: true, label: "/outreach", uiOnly: true };
  const wasEmpty = messages.length === 0;
  messages.push(pill);
  if (wasEmpty) render(); else els.thread.appendChild(bubbleFor(pill));
  scrollToBottom();
  saveThread();

  let leads = [];
  try { leads = await leadstore.all(); } catch { /* storage read failed — treat as none */ }

  const options = [];
  // Offer the person on the current page first, if any.
  if (pageContext?.author) {
    options.push({ name: pageContext.author, title: pageContext.headline || "", company: "", url: pageContext.url || "", onPage: true });
  }
  for (const l of leads) {
    const name = (l.name || `${l.firstName || ""} ${l.lastName || ""}`).trim();
    if (!name) continue;
    if (options.some((o) => o.name.toLowerCase() === name.toLowerCase())) continue; // dedup vs the page person
    options.push({ name, title: l.title || "", company: l.company || "", url: l.url || "" });
    if (options.length >= 8) break;
  }

  if (!options.length) { appendOutreachEmpty(); return; }
  renderOutreachPicker(options);
}

// Assistant-style prompt with tappable lead choices. Picking one drafts for that lead.
function renderOutreachPicker(options) {
  const aiEl = document.createElement("div");
  aiEl.className = "msg ai";
  const body = document.createElement("div");
  body.className = "msg-body md";
  body.innerHTML = renderMarkdown("Who would you like me to draft outreach for?");
  aiEl.appendChild(body);

  const pick = document.createElement("div");
  pick.className = "chat-leadpick";
  options.forEach((o) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chat-leadpick-item";
    const nm = document.createElement("span");
    nm.className = "chat-leadpick-name";
    nm.textContent = o.onPage ? `${o.name} · on this page` : o.name;
    b.appendChild(nm);
    const sub = [o.title, o.company].filter(Boolean).join(" · ");
    if (sub) {
      const t = document.createElement("span");
      t.className = "chat-leadpick-sub";
      t.textContent = sub;
      b.appendChild(t);
    }
    b.addEventListener("click", () => {
      if (streaming) return;
      pick.remove(); // collapse the picker once a lead is chosen
      draftForLead(o);
    });
    pick.appendChild(b);
  });
  aiEl.appendChild(pick);
  els.thread.appendChild(aiEl);
  scrollToBottom();
}

function appendOutreachEmpty() {
  const aiEl = document.createElement("div");
  aiEl.className = "msg ai";
  const body = document.createElement("div");
  body.className = "msg-body md";
  body.innerHTML = renderMarkdown("You don't have any saved leads yet. Capture someone with **/add-lead**, or open their profile and run **/outreach** there.");
  aiEl.appendChild(body);
  els.thread.appendChild(aiEl);
  scrollToBottom();
}

// Draft outreach for the chosen lead, folding what we know about them into the prompt.
function draftForLead(o) {
  if (streaming) return;
  const facts = [
    o.title ? `Title/headline: ${o.title}` : "",
    o.company ? `Company: ${o.company}` : "",
    o.url ? `Profile: ${o.url}` : "",
  ].filter(Boolean).join("\n");
  const prompt =
    `Draft a short, warm outreach message to ${o.name}, in my voice — under 60 words, no fluff, with a clear reason to connect.`
    + (facts ? `\n\nWhat I know about them:\n${facts}` : "");
  runTurn(
    { role: "user", content: prompt, slash: true, label: `/outreach · ${o.name}` },
    { draft: true, draftTo: o.name },
  );
}

function closePalette() {
  if (!els) return;
  els.palette.classList.remove("open");
  els.palette.innerHTML = "";
  paletteItems = [];
  els.input.setAttribute("aria-expanded", "false");
  els.input.removeAttribute("aria-activedescendant");
}

// ---------------------------------------------------------------------------
// Thread rendering
// ---------------------------------------------------------------------------

function render() {
  els.thread.innerHTML = "";
  syncClearBtn();
  if (!messages.length) {
    els.thread.appendChild(keyPresent ? emptyState() : keyEmptyState());
    return;
  }
  for (const m of messages) els.thread.appendChild(bubbleFor(m));
  scrollToBottom();
}

/** The Clear button only makes sense when there's a conversation to clear. */
function syncClearBtn() {
  if (els?.clear) els.clear.hidden = messages.length === 0;
}

/** Wipe the conversation: reset in-memory state, drop persisted history, and
 *  re-render the empty state. Local-only and user-initiated. */
async function clearChat() {
  if (streaming || !messages.length) return;
  const ok = await confirmAction({
    title: "Clear this chat?",
    body: `${messages.length} message${messages.length === 1 ? "" : "s"} will be deleted. This can't be undone.`,
    confirmLabel: "Clear chat",
  });
  if (!ok) return;
  messages = [];
  try {
    chrome.storage.local.remove(STORAGE.chatThread);
  } catch {
    /* ignore storage errors */
  }
  render();
  els?.input?.focus();
  toast("Chat cleared", "ok");
}

function greeting() {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

/** Design-spec §5 empty state: greeting + context line + 3 suggestion cards. */
function emptyState() {
  const wrap = document.createElement("div");
  wrap.className = "chat-empty";

  const logo = document.createElement("div");
  logo.className = "chat-empty-logo";
  logo.innerHTML = SVG_SPARK; // static markup
  wrap.appendChild(logo);

  const title = document.createElement("div");
  title.className = "chat-greet";
  title.textContent = greeting();
  wrap.appendChild(title);

  const sub = document.createElement("div");
  sub.className = "chat-empty-sub";
  if (pageContext && !chipDismissed) {
    const { author, kind } = chipParts(pageContext);
    sub.textContent = author
      ? `I'm watching ${author}'s ${kind}. Ask me anything, or try one of these.`
      : "I'm watching this page. Ask me anything, or try one of these.";
  } else {
    sub.textContent = "Ask about your pipeline, or act on the page you're viewing.";
  }
  wrap.appendChild(sub);

  const list = document.createElement("div");
  list.className = "chat-suggests";
  for (const s of SUGGESTIONS) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "card chat-suggest";

    const icon = document.createElement("span");
    icon.className = "chat-sug-icon " + s.tone;
    icon.innerHTML = s.icon; // static markup

    const label = document.createElement("span");
    label.className = "chat-sug-label";
    label.textContent = s.label;

    const arrow = document.createElement("span");
    arrow.className = "chat-sug-arrow";
    arrow.textContent = "→";

    card.append(icon, label, arrow);
    card.addEventListener("click", () => sendText(s.label));
    list.appendChild(card);
  }
  wrap.appendChild(list);
  return wrap;
}

/** Empty state when no Gemini key is stored (design-spec §8 affordance). */
function keyEmptyState() {
  const wrap = document.createElement("div");
  wrap.className = "chat-empty";

  const logo = document.createElement("div");
  logo.className = "chat-empty-logo";
  logo.innerHTML = SVG_KEY; // static markup
  wrap.appendChild(logo);

  const title = document.createElement("div");
  title.className = "chat-greet";
  title.textContent = "Add an AI key";
  wrap.appendChild(title);

  const sub = document.createElement("div");
  sub.className = "chat-empty-sub";
  sub.textContent =
    "Apex chats with your own AI key — Gemini, OpenAI, or Claude. Nothing is stored on our servers. Add it in Settings to get started.";
  wrap.appendChild(sub);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn-accent chat-empty-cta";
  btn.textContent = "Open Settings";
  btn.addEventListener("click", () => showView("settings"));
  wrap.appendChild(btn);
  return wrap;
}

/** Build a rendered element for a stored message. */
function bubbleFor(m) {
  if (m.role === "user" && m.slash) return slashBubble(m.label || m.content);
  if (m.role === "assistant" && m.card?.kind === "lead" && !m.content) {
    return leadCardWrap(m.card.lead);
  }
  if (m.role === "assistant" && m.card?.kind === "route-choices") {
    return routeChoicesBubble(m.content, m.card.choices);
  }
  if (m.role === "assistant" && m.card?.kind === "group-results") {
    // The groups themselves live in STORAGE.groupsResults, not in the thread — 60 of
    // them in every saved message would blow the chat storage budget.
    return groupResults.length
      ? groupResultsCard(m.card)
      : plainBubble("Those group results were cleared. Run **/groups** to search again.");
  }

  const el = document.createElement("div");
  el.className = "msg " + (m.role === "user" ? "me" : "ai");
  const body = document.createElement("div");
  let options = [];
  if (m.role === "assistant") {
    body.className = "msg-body md";
    const parsed = parseChoices(m.content || "");
    options = parsed.options;
    body.innerHTML = renderMarkdown(parsed.text); // safe: escaped + fixed tag set
  } else {
    body.className = "msg-body";
    body.textContent = m.content || "";
  }
  el.appendChild(body);
  if (options.length) el.appendChild(choicesRow(options));
  if (m.card?.kind === "draft") el.appendChild(draftActions(m.card.body, m.card.to));
  return el;
}

/** Split a trailing "::choices:: A | B | C" line off an assistant message.
 *  @returns {{text:string, options:string[]}} */
function parseChoices(content) {
  const m = (content || "").match(/^[ \t]*::choices::[ \t]*(.+)$/im);
  if (!m) return { text: content || "", options: [] };
  const options = m[1].split("|").map((s) => s.trim()).filter(Boolean).slice(0, 6);
  const text = (content || "").replace(m[0], "").replace(/\n{3,}/g, "\n\n").trim();
  return { text, options };
}

/** Tappable answer chips under an assistant question. Clicking one sends it as
 *  the user's reply; the input bar still handles custom answers. */
function choicesRow(options) {
  const row = document.createElement("div");
  row.className = "chat-choices";
  options.forEach((opt) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chat-choice";
    b.textContent = opt;
    b.addEventListener("click", () => {
      if (streaming) return;
      row.remove(); // answered — collapse the chips
      runTurn({ role: "user", content: opt });
    });
    row.appendChild(b);
  });
  return row;
}

/** Assistant bubble whose choices ROUTE to a view (used by /search's leads-vs-groups
 *  prompt) rather than sending a reply to the AI. */
function routeChoicesBubble(text, choices) {
  const el = document.createElement("div");
  el.className = "msg ai";
  const body = document.createElement("div");
  body.className = "msg-body md";
  body.innerHTML = renderMarkdown(text || ""); // safe: escaped + fixed tag set
  el.appendChild(body);
  el.appendChild(routeChoicesRow(choices));
  return el;
}

/** Tappable chips that jump to a view on click (reuses the .chat-choices styling). */
function routeChoicesRow(choices) {
  const row = document.createElement("div");
  row.className = "chat-choices";
  (choices || []).forEach((ch) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chat-choice";
    b.textContent = ch.label;
    b.addEventListener("click", () => {
      if (ch.action === "groups") { row.remove(); startGroupFlow(); return; }
      if (ch.view) showView(ch.view);
    });
    row.appendChild(b);
  });
  return row;
}

/** Assistant bubble with Markdown text and nothing else. */
function plainBubble(text) {
  const el = document.createElement("div");
  el.className = "msg ai";
  const body = document.createElement("div");
  body.className = "msg-body md";
  body.innerHTML = renderMarkdown(text || ""); // safe: escaped + fixed tag set
  el.appendChild(body);
  return el;
}

/** Dark mono pill for a slash-command turn, e.g. "❯ /summarize". */
function slashBubble(label) {
  const el = document.createElement("div");
  el.className = "msg me chat-slash";
  const chev = document.createElement("span");
  chev.className = "chat-slash-chev";
  chev.textContent = "❯"; // ❯
  const txt = document.createElement("span");
  txt.textContent = label;
  el.append(chev, txt);
  return el;
}

/** Three-dot typing indicator inside an AI-styled bubble (apexType). */
function typingIndicator() {
  const t = document.createElement("div");
  t.className = "chat-typing";
  t.innerHTML = "<span></span><span></span><span></span>"; // static markup
  return t;
}

function scrollToBottom() {
  els.thread.scrollTop = els.thread.scrollHeight;
}

// ---------------------------------------------------------------------------
// Action cards (design-spec §5)
// ---------------------------------------------------------------------------

function leadCardWrap(lead) {
  const wrap = document.createElement("div");
  wrap.className = "chat-cardwrap";
  wrap.appendChild(leadCard(lead));
  return wrap;
}

/** Lead card rendered after a successful /add-lead capture. */
function leadCard(lead) {
  const card = document.createElement("div");
  card.className = "card chat-lead-card";

  const head = document.createElement("div");
  head.className = "chat-lead-head";

  const avatar = document.createElement("div");
  avatar.className = "chat-lead-avatar";
  avatar.setAttribute("aria-hidden", "true");
  const ini = document.createElement("span");
  ini.className = "chat-lead-ini";
  ini.textContent = initialsOf(lead.name);
  avatar.appendChild(ini);

  const meta = document.createElement("div");
  meta.className = "chat-lead-meta";
  const name = document.createElement("div");
  name.className = "chat-lead-name";
  name.textContent = lead.name || "New lead";
  const subline = document.createElement("div");
  subline.className = "chat-lead-sub";
  subline.textContent =
    [lead.title, lead.company].filter(Boolean).join(" · ") || lead.url || "";
  meta.append(name, subline);

  const chip = document.createElement("span");
  chip.className = "chip replied chat-lead-chip";
  chip.textContent = "Saved";

  head.append(avatar, meta, chip);
  card.appendChild(head);

  const foot = document.createElement("div");
  foot.className = "chat-card-foot";
  const view = document.createElement("button");
  view.type = "button";
  view.className = "btn btn-accent chat-cardbtn";
  view.textContent = "View in Leads";
  view.addEventListener("click", () => showView("leads"));
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "btn chat-cardbtn";
  copy.textContent = "Copy message";
  copy.addEventListener("click", () => copyText(outreachTemplate(lead), "Message copied"));
  foot.append(view, copy);
  card.appendChild(foot);
  return card;
}

/** Footer actions attached to an /outreach draft (design-spec §5 draft card). */
function draftActions(body, to) {
  const row = document.createElement("div");
  row.className = "chat-draft-actions";

  const head = document.createElement("div");
  head.className = "chat-draft-head";
  const mail = document.createElement("span");
  mail.className = "chat-draft-mail";
  mail.innerHTML = SVG_MAIL; // static markup
  const toLabel = document.createElement("span");
  toLabel.textContent = "To: " + (to || "your recipient");
  head.append(mail, toLabel);

  const foot = document.createElement("div");
  foot.className = "chat-card-foot";
  const open = document.createElement("a");
  open.className = "btn btn-accent chat-cardbtn";
  open.textContent = "Open in email";
  const recipient = to && to.includes("@") ? to : "";
  open.href = `mailto:${encodeURIComponent(recipient)}?subject=${encodeURIComponent("Quick note")}&body=${encodeURIComponent(body || "")}`;
  open.target = "_blank";
  open.rel = "noopener";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "btn chat-cardbtn";
  copy.textContent = "Copy";
  copy.addEventListener("click", () => copyText(body || "", "Draft copied"));
  foot.append(open, copy);

  row.append(head, foot);
  return row;
}

function initialsOf(name) {
  return (name || "?")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0].toUpperCase())
    .join("") || "?";
}

function outreachTemplate(lead) {
  const first = lead.firstName || (lead.name || "there").split(/\s+/)[0];
  const role = lead.title ? ` ${lead.title.toLowerCase()}` : "";
  const at = lead.company ? ` at ${lead.company}` : "";
  return `Hi ${first}, I came across your${role} work${at} and would love to connect — think there's a strong fit worth a quick chat.`;
}

function copyText(text, okMsg) {
  try {
    navigator.clipboard.writeText(text).then(
      () => toast(okMsg || "Copied", "ok"),
      () => toast("Couldn't copy to clipboard", "warn"),
    );
  } catch {
    toast("Couldn't copy to clipboard", "warn");
  }
}

// ---------------------------------------------------------------------------
// Send + stream (Gemini)
// ---------------------------------------------------------------------------

/** Send free-text (composer or a suggestion card) as a normal user turn. */
function sendText(text) {
  const t = (text || "").trim();
  if (!t || streaming) return;
  runTurn({ role: "user", content: t });
}

function send() {
  if (streaming) return;
  const text = els.input.value.trim();
  if (!text) return;
  closePalette();
  clearInput();
  // A /groups interview owns the composer until it has its answer, so a typed reply
  // ("Austin", "2000") lands in the brief instead of being sent to the AI as chat.
  if (flowAwaitingText()) { flowEcho(text); answerFlow(text); return; }
  runTurn({ role: "user", content: text });
}

/**
 * Append a user turn, then stream Gemini's reply into a live bubble.
 * @param {{role:string,content:string,slash?:boolean,label?:string}} userMessage
 * @param {{draft?:boolean,draftTo?:string}} [opts]
 */
async function runTurn(userMessage, opts = {}) {
  if (streaming) return;

  const key = await getActiveKey();

  // Append the user turn so their input is never lost.
  const wasEmpty = messages.length === 0;
  messages.push(userMessage);
  if (wasEmpty) render();
  else els.thread.appendChild(bubbleFor(userMessage));
  scrollToBottom();

  // No key → inline "add your key" affordance instead of calling the API.
  if (!key) {
    appendKeyPrompt();
    return;
  }

  streaming = true;
  refreshSendState();

  // Live AI bubble: typing indicator first, tokens replace it on arrival.
  const aiEl = document.createElement("div");
  aiEl.className = "msg ai";
  const aiBody = document.createElement("div");
  aiBody.className = "msg-body md";
  const typing = typingIndicator();
  aiEl.appendChild(typing);
  els.thread.appendChild(aiEl);
  scrollToBottom();

  const assistantMsg = { role: "assistant", content: "", card: null };
  let acc = "";
  let started = false;

  try {
    // Re-read the page right before answering so we ground on exactly what
    // you're viewing now — including comments that lazy-loaded since the last read.
    await refreshPageContext();
    const context = activeContext();
    // Exclude UI-only turns (the /add-lead pill + its card slot) and any empty
    // turn — providers 400 on empty contents. IMPORTANT: prompt slash-commands
    // like /outreach and /summarize are NOT ui-only — their pill carries the real
    // expanded instruction, so they must stay in the thread or the model gets no
    // contents ("GenerateContentRequest.contents: contents is not specified").
    const thread = messages
      .filter((m) => !m.uiOnly && m.content && m.content.trim())
      .map((m) => ({ role: m.role, content: m.content }));

    // Active provider + model + key are resolved inside the ai.js dispatcher.
    for await (const delta of streamChat({ messages: thread, context })) {
      if (!started) {
        started = true;
        typing.remove();
        aiEl.appendChild(aiBody);
      }
      acc += delta;
      // Render the growing reply as Markdown, minus any (possibly partial)
      // "::choices::" line — those become buttons once the turn completes.
      aiBody.innerHTML = renderMarkdown(parseChoices(acc).text);
      scrollToBottom();
    }

    if (!started) {
      // Empty response — still show the (blank) bubble slot as a no-op.
      typing.remove();
      aiEl.appendChild(aiBody);
    }

    assistantMsg.content = acc;
    if (opts.draft && acc) {
      assistantMsg.card = { kind: "draft", to: opts.draftTo || "", body: acc };
      aiEl.appendChild(draftActions(acc, opts.draftTo || ""));
    }
    // Turn a trailing "::choices::" line into tappable answer chips.
    const parsedChoices = parseChoices(acc);
    if (parsedChoices.options.length) aiEl.appendChild(choicesRow(parsedChoices.options));
    messages.push(assistantMsg);
    saveThread();
  } catch (e) {
    typing.remove();
    if (e instanceof AIError && e.kind === "missing_key") {
      // Key vanished mid-flight — swap the live bubble for the key affordance.
      aiEl.remove();
      keyPresent = false;
      appendKeyPrompt();
    } else {
      aiEl.appendChild(aiBody);
      const detail =
        e instanceof AIError && e.detail
          ? e.detail
          : "Something went wrong. Please try again.";
      aiBody.className = "msg-body"; // plain text for the error line, not Markdown
      aiBody.textContent = detail;
      aiEl.classList.add("msg-error");
      toast(
        e instanceof AIError ? `AI: ${detail}` : "Chat request failed",
        "danger",
      );
    }
  } finally {
    streaming = false;
    refreshSendState();
    els.input.focus();
  }
}

/** Inline "add your Gemini key" bubble with a jump-to-Settings button. */
function appendKeyPrompt() {
  const el = document.createElement("div");
  el.className = "msg ai chat-needkey";
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = "Add an AI provider key in Settings to start chatting.";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn-accent chat-cardbtn chat-needkey-btn";
  btn.textContent = "Open Settings";
  btn.addEventListener("click", () => showView("settings"));
  el.append(body, btn);
  els.thread.appendChild(el);
  scrollToBottom();
  els.input.focus();
}

// ---------------------------------------------------------------------------
// /add-lead — capture the active tab via the local pipeline
// ---------------------------------------------------------------------------

async function runAddLead(c) {
  if (streaming) return;

  // Show the slash pill turn immediately. uiOnly → keep it out of the AI thread
  // (it's a capture action, not a message the model should answer).
  const userMsg = { role: "user", content: c.cmd, slash: true, label: c.cmd, uiOnly: true };
  const wasEmpty = messages.length === 0;
  messages.push(userMsg);
  if (wasEmpty) render();
  else els.thread.appendChild(bubbleFor(userMsg));
  scrollToBottom();
  saveThread();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !/^https?:/i.test(tab.url || "")) {
      toast("Open a profile or post to capture a lead", "warn");
      return;
    }
    const lead = await captureFromTab(tab.id, { toast, showView, onReconnect: handleReconnect });
    const cardMsg = { role: "assistant", content: "", card: { kind: "lead", lead } };
    messages.push(cardMsg);
    els.thread.appendChild(bubbleFor(cardMsg));
    scrollToBottom();
    saveThread();
  } catch (e) {
    const msg = String(e?.message || e);
    if (msg === "no_person") {
      toast("Couldn't find a person on this page", "warn");
    } else if (msg === "not_connected") {
      // captureLead already toasted + routed the user to Settings.
    } else {
      toast("Couldn't save that lead", "danger");
    }
  }
}

// ---------------------------------------------------------------------------
// Thread persistence
// ---------------------------------------------------------------------------

function saveThread() {
  try {
    // Cap what we persist so storage stays small.
    const trimmed = messages.slice(-40);
    chrome.storage.local.set({ [STORAGE.chatThread]: trimmed });
  } catch {
    /* ignore quota / serialization errors */
  }
}

async function restoreThread() {
  try {
    const stored = await chrome.storage.local.get([STORAGE.chatThread, STORAGE.groupsResults]);
    const arr = stored[STORAGE.chatThread];
    if (Array.isArray(arr)) messages = arr;
    // Rehydrate the group list a persisted results card renders from.
    const g = stored[STORAGE.groupsResults];
    if (Array.isArray(g)) groupResults = g;
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Scoped styles — layout + chat-specific bits not covered by shared.css.
// Injected once. Uses shared.css tokens; accent is confined to the send button
// and primary card actions (the "two-spot accent rule" is respected per view).
// ---------------------------------------------------------------------------

let stylesInjected = false;
function injectStyles() {
  if (stylesInjected) return;
  stylesInjected = true;
  const css = `
    .chat { display:flex; flex-direction:column; height:100%; min-height:0; }

    .chat-thread {
      flex:1; min-height:0; overflow-y:auto;
      display:flex; flex-direction:column; gap:10px;
      padding:14px 12px;
    }
    .chat-thread .msg { max-width:88%; }
    .msg-body { white-space:pre-wrap; }
    .msg.msg-error { color:var(--color-red); background:var(--tint-red); }

    /* Rendered Markdown in AI bubbles */
    .msg-body.md { white-space:normal; }
    .msg-body.md > :first-child { margin-top:0; }
    .msg-body.md > :last-child { margin-bottom:0; }
    .msg-body.md p { margin:0 0 8px; }
    .msg-body.md h1, .msg-body.md h2, .msg-body.md h3,
    .msg-body.md h4, .msg-body.md h5, .msg-body.md h6 {
      margin:12px 0 6px; font-weight:700; line-height:1.3; color:var(--color-ink);
    }
    .msg-body.md h1 { font-size:16px; }
    .msg-body.md h2 { font-size:14.5px; }
    .msg-body.md h3, .msg-body.md h4, .msg-body.md h5, .msg-body.md h6 { font-size:13px; }
    .msg-body.md ul, .msg-body.md ol { margin:0 0 8px; padding-left:20px; }
    .msg-body.md li { margin:2px 0; }
    .msg-body.md li::marker { color:var(--color-ink-faint); }
    .msg-body.md a { color:var(--color-indigo); text-decoration:underline; }
    .msg-body.md strong { font-weight:700; color:var(--color-ink); }
    .msg-body.md code {
      font-family:var(--font-mono); font-size:12px;
      background:var(--color-surface-2); padding:1px 5px; border-radius:5px;
    }
    .msg-body.md pre {
      margin:0 0 8px; padding:9px 11px; overflow-x:auto;
      background:var(--color-surface-2); border:1px solid var(--color-border);
      border-radius:var(--radius-input);
    }
    .msg-body.md pre code { background:none; padding:0; font-size:11.5px; line-height:1.5; }
    .msg-body.md blockquote {
      margin:0 0 8px; padding:2px 0 2px 10px;
      border-left:2px solid var(--color-border-bright); color:var(--color-ink-dim);
    }
    .msg-body.md hr { border:0; border-top:1px solid var(--color-border); margin:10px 0; }

    /* --- /groups flow: editable search plan --- */
    .chat-gplan { display:flex; flex-direction:column; gap:6px; margin-top:10px; }
    .chat-gplan-row { display:flex; align-items:center; gap:6px; }
    .chat-gplan-input { flex:1; min-width:0; padding:6px 10px; font-size:12.5px; }
    .chat-gplan-rm {
      flex-shrink:0; width:26px; height:26px; padding:0; border:1px solid transparent;
      border-radius:var(--radius-input); background:transparent; color:var(--color-ink-faint);
      font-size:16px; line-height:1; cursor:pointer;
      transition:color var(--motion-fast), background var(--motion-fast);
    }
    .chat-gplan-rm:hover { color:var(--color-danger); background:var(--color-surface-3); }
    .chat-gplan-actions { display:flex; gap:7px; margin-top:10px; }
    .chat-gplan-actions .btn { flex:1; padding:9px; font-size:12.5px; display:inline-flex; align-items:center; justify-content:center; }

    /* --- /groups flow: live run line --- */
    .chat-grun { display:flex; align-items:center; gap:7px; }
    .chat-grun-dot {
      width:7px; height:7px; border-radius:50%; flex-shrink:0;
      background:var(--color-live, var(--color-green)); animation:chat-gpulse 1.4s ease-in-out infinite;
    }
    .chat-grun-dot.done { animation:none; }
    .chat-grun-dot.err { background:var(--color-danger); animation:none; }
    @keyframes chat-gpulse { 0%,100% { opacity:1; } 50% { opacity:.3; } }
    .chat-grun-text { flex:1; min-width:0; font-size:12.5px; color:var(--color-ink); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .chat-grun-count { font-size:11px; font-weight:600; color:var(--color-live, var(--color-green)); flex-shrink:0; }
    .chat-grun-stop {
      flex-shrink:0; padding:4px 10px; border-radius:var(--radius-input);
      border:1px solid rgba(214,69,63,.35); background:transparent;
      color:var(--color-danger); font-size:11.5px; font-weight:600; cursor:pointer;
    }
    .chat-grun-stop:disabled { opacity:.5; cursor:default; }

    /* --- /groups flow: results card --- */
    .chat-gres { padding:12px; display:flex; flex-direction:column; gap:10px; }
    .chat-gres-head { display:flex; flex-direction:column; gap:2px; }
    .chat-gres-title { font-size:13px; font-weight:700; color:var(--color-ink); }
    .chat-gres-sub { font-size:11px; color:var(--color-ink-faint); }
    .chat-gres-rows { display:flex; flex-direction:column; gap:6px; max-height:420px; overflow-y:auto; }
    .chat-gres-row {
      display:flex; align-items:center; gap:8px; padding:8px 10px;
      border:1px solid var(--color-border); border-radius:var(--radius-input);
      background:var(--color-surface-2);
    }
    .chat-gres-main { flex:1; min-width:0; display:flex; flex-direction:column; gap:3px; }
    .chat-gres-name { font-size:12.5px; font-weight:600; color:var(--color-ink); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .chat-gres-meta { display:flex; align-items:center; gap:7px; flex-wrap:wrap; font-size:10.5px; color:var(--color-ink-faint); }
    .chat-gres-badge { font-size:9.5px; font-weight:700; letter-spacing:.03em; text-transform:uppercase; padding:2px 6px; border-radius:var(--radius-pill); }
    .chat-gres-badge.fit-good { color:var(--color-green, #34b357); background:var(--tint-green, rgba(52,179,87,.14)); }
    .chat-gres-badge.fit-maybe { color:var(--color-ink-dim); background:var(--color-surface-3); }
    .chat-gres-badge.fit-off { color:var(--color-ink-faint); background:var(--color-surface); }
    .chat-gres-why { font-size:10.5px; color:var(--color-ink-dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .chat-gres-open { flex-shrink:0; padding:5px 11px; font-size:11.5px; font-weight:600; }
    .chat-gres-more {
      padding:7px; border:1px dashed var(--color-border); border-radius:var(--radius-input);
      background:transparent; color:var(--color-ink-dim); font-size:11.5px; font-weight:600; cursor:pointer;
    }
    .chat-gres-more:hover { color:var(--color-ink); border-color:var(--color-ink-faint); }
    .chat-gres-foot { display:flex; align-items:center; gap:10px; }
    .chat-gres-btn { padding:6px 11px; font-size:11.5px; font-weight:600; }
    .chat-gres-link {
      padding:0; border:0; background:none; color:var(--color-indigo);
      font-size:11.5px; font-weight:600; cursor:pointer; text-decoration:underline;
    }

    /* Tappable answer chips under an assistant question */
    .chat-choices { display:flex; flex-wrap:wrap; gap:7px; margin-top:10px; }
    .chat-choice {
      padding:7px 12px; border-radius:999px;
      border:1px solid var(--color-border-bright);
      background:var(--color-surface); color:var(--color-ink);
      font-size:12.5px; font-weight:600; cursor:pointer;
      transition:border-color var(--motion-fast), background var(--motion-fast), color var(--motion-fast);
    }
    .chat-choice:hover { border-color:var(--color-indigo); color:var(--color-indigo); background:var(--tint-indigo); }
    .chat-choice:active { transform:translateY(1px); }

    /* /outreach lead picker — tappable lead rows (name + title/company) */
    .chat-leadpick { display:flex; flex-direction:column; gap:6px; margin-top:10px; }
    .chat-leadpick-item {
      display:flex; flex-direction:column; gap:2px; text-align:left; width:100%;
      padding:9px 12px; border-radius:12px;
      border:1px solid var(--color-border-bright);
      background:var(--color-surface); cursor:pointer;
      transition:border-color var(--motion-fast), background var(--motion-fast);
    }
    .chat-leadpick-item:hover { border-color:var(--color-indigo); background:var(--tint-indigo); }
    .chat-leadpick-item:active { transform:translateY(1px); }
    .chat-leadpick-name { font-size:13px; font-weight:650; color:var(--color-ink); }
    .chat-leadpick-sub {
      font-size:11.5px; color:var(--color-ink-dim);
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:100%;
    }

    /* Slash-command "me" bubble — dark mono pill */
    .msg.chat-slash {
      display:inline-flex; align-items:center; gap:7px;
      background:var(--color-ink); color:var(--color-bg);
      font-family:var(--font-mono); font-size:12.5px; font-weight:600;
      border:0; align-self:flex-end;
    }
    .chat-slash-chev { opacity:.7; }

    /* Typing indicator (apexType) */
    .chat-typing { display:inline-flex; gap:4px; align-items:center; padding:2px 0; }
    .chat-typing span {
      width:6px; height:6px; border-radius:50%;
      background:var(--color-ink-faint);
      animation:apexType 1.2s ease-in-out infinite;
    }
    .chat-typing span:nth-child(2) { animation-delay:.18s; }
    .chat-typing span:nth-child(3) { animation-delay:.36s; }

    /* Empty state */
    .chat-empty {
      margin:auto; text-align:center; padding:22px 10px; max-width:300px;
      display:flex; flex-direction:column; align-items:center; gap:9px;
    }
    .chat-empty-logo {
      position:relative; width:56px; height:56px; border-radius:50%;
      display:flex; align-items:center; justify-content:center;
      color:var(--color-ink);
      background:var(--color-surface-2);
      box-shadow:0 0 0 0 rgba(255,226,40,.5);
      animation:apexPulse 4s ease-in-out infinite;
    }
    .chat-empty-logo svg { width:26px; height:26px; }
    .chat-greet { font-size:19px; font-weight:600; letter-spacing:-0.02em; }
    .chat-empty-sub { font-size:12.5px; color:var(--color-ink-dim); line-height:1.45; }
    .chat-empty-cta { margin-top:6px; }

    .chat-suggests { display:flex; flex-direction:column; gap:8px; width:100%; margin-top:6px; }
    .chat-suggest {
      cursor:pointer; font-family:inherit; text-align:left;
      display:flex; align-items:center; gap:10px;
      padding:10px 12px;
    }
    .chat-sug-icon, .chat-palette-icon {
      display:inline-flex; align-items:center; justify-content:center;
      width:26px; height:26px; border-radius:8px; flex-shrink:0;
    }
    .chat-sug-icon svg, .chat-palette-icon svg { width:15px; height:15px; }
    .chat-sug-icon.info, .chat-palette-icon.info { color:var(--color-indigo); background:var(--tint-indigo); }
    .chat-sug-icon.green, .chat-palette-icon.green { color:var(--color-green); background:var(--tint-green); }
    .chat-sug-icon.amber, .chat-palette-icon.amber { color:var(--color-amber); background:var(--tint-amber); }
    .chat-sug-label { flex:1; font-size:13px; font-weight:500; color:var(--color-ink); }
    .chat-sug-arrow { color:var(--color-ink-faint); opacity:0; transition:opacity var(--motion-fast); }
    .chat-suggest:hover .chat-sug-arrow { opacity:1; }

    /* Need-key inline bubble */
    .chat-needkey { display:flex; flex-direction:column; align-items:flex-start; gap:9px; }

    /* Inline cards */
    .chat-cardwrap { align-self:flex-start; max-width:92%; }
    .chat-lead-card, .chat-draft-actions { padding:11px 12px; }
    .chat-lead-head { display:flex; align-items:center; gap:10px; }
    .chat-lead-avatar {
      width:40px; height:40px; border-radius:50%; flex-shrink:0;
      display:flex; align-items:center; justify-content:center;
      font-family:var(--font-mono); font-size:13px; font-weight:600;
      color:var(--color-ink);
      background:conic-gradient(from 210deg, var(--color-indigo), var(--color-green), var(--color-accent), var(--color-indigo));
    }
    .chat-lead-avatar { position:relative; }
    .chat-lead-avatar::after {
      content:""; position:absolute; inset:3px; border-radius:50%;
      background:var(--color-surface); z-index:0;
    }
    .chat-lead-ini { position:relative; z-index:1; }
    .chat-lead-meta { flex:1; min-width:0; }
    .chat-lead-name { font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .chat-lead-sub { font-size:11.5px; color:var(--color-ink-dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .chat-lead-chip { flex-shrink:0; }

    .chat-draft-actions { display:flex; flex-direction:column; gap:8px; margin-top:8px;
      border:1px solid var(--color-border); border-radius:var(--radius-card);
      background:var(--color-surface); box-shadow:var(--shadow); }
    .chat-draft-head { display:flex; align-items:center; gap:7px; font-size:12px; font-weight:600; color:var(--color-ink-dim); }
    .chat-draft-mail { display:inline-flex; color:var(--color-indigo); }
    .chat-draft-mail svg { width:15px; height:15px; }

    .chat-card-foot { display:flex; gap:8px; margin-top:10px; }
    .chat-cardbtn { height:30px; min-height:30px; padding:0 12px; font-size:12px; }

    /* Compose region */
    .chat-compose {
      position:relative; flex-shrink:0;
      border-top:1px solid var(--color-border);
      background:var(--color-surface);
      padding:8px 10px 10px;
    }
    .chat-chip-row { display:flex; min-height:0; margin-bottom:6px; }
    .chat-chip-row:empty { display:none; }
    .chat-chip { max-width:100%; overflow:hidden; gap:6px; }
    .chat-chip::before { content:none; }
    .chat-chip-globe { display:inline-flex; color:var(--color-indigo); flex-shrink:0; }
    .chat-chip-globe svg { width:13px; height:13px; }
    .chat-chip-label { overflow:hidden; text-overflow:ellipsis; font-weight:500; }
    .chat-chip-label strong { font-weight:700; color:var(--color-ink); }
    .chat-chip-x {
      cursor:pointer; border:0; background:transparent; padding:0;
      margin-left:2px; font-size:15px; line-height:1;
      color:var(--color-ink-faint);
    }
    .chat-chip-x:hover { color:var(--color-ink); }

    .chat-inputbar { display:flex; align-items:flex-end; gap:8px; }
    .chat-textarea {
      flex:1; min-width:0; resize:none; overflow-y:hidden;
      font-family:inherit; font-size:14px; line-height:1.5;
      color:var(--color-ink); background:var(--color-surface);
      border:1px solid var(--color-border-bright);
      border-radius:var(--radius-input);
      padding:9px 12px; max-height:120px;
      transition:border-color var(--motion-fast), box-shadow var(--motion-fast);
    }
    .chat-textarea::placeholder { color:var(--color-ink-faint); }
    .chat-textarea:focus {
      outline:none; border-color:var(--color-indigo);
      box-shadow:var(--focus-glow);
    }
    .chat-send { flex-shrink:0; align-self:flex-end; }
    .chat-send:disabled { opacity:0.55; }
    .chat-send.btn-accent { color:var(--color-on-accent); }

    /* Keyboard shortcut hint */
    .chat-kb-hint {
      margin-top:5px;
      display:flex;
      align-items:center;
      gap:10px;
      font-size:11px;
      color:var(--color-ink-faint);
      font-family:var(--font-body);
      user-select:none;
    }
    .chat-kb-tip { margin-left:auto; }
    .chat-clear {
      display:inline-flex; align-items:center; gap:4px;
      padding:2px 7px; border:0; border-radius:6px;
      background:transparent; color:var(--color-ink-faint);
      font-size:11px; font-family:var(--font-body); cursor:pointer;
      transition:color var(--motion-fast), background var(--motion-fast);
    }
    .chat-clear:hover { color:var(--color-red); background:var(--tint-red); }
    .chat-clear svg { width:13px; height:13px; }
    .chat-clear[hidden] { display:none; }

    /* Slash-command palette */
    .chat-palette {
      display:none; position:absolute; left:10px; right:10px; bottom:100%;
      margin-bottom:6px; z-index:20;
      background:var(--color-surface);
      border:1px solid var(--color-border-bright);
      border-radius:var(--radius-card);
      box-shadow:var(--shadow-pop);
      overflow:hidden;
    }
    .chat-palette.open { display:block; }
    .chat-palette-head {
      font-size:10.5px; font-weight:700; letter-spacing:.04em; text-transform:uppercase;
      color:var(--color-ink-faint); padding:9px 12px 5px;
    }
    .chat-palette-item {
      display:flex; align-items:center; gap:10px;
      padding:8px 12px; cursor:pointer;
    }
    .chat-palette-item.active { background:var(--color-surface-2); }
    .chat-palette-txt { display:flex; flex-direction:column; gap:1px; min-width:0; }
    .chat-palette-cmd { font-family:var(--font-mono); font-weight:600; font-size:12.5px; color:var(--color-ink); }
    .chat-palette-desc { font-size:11.5px; color:var(--color-ink-dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  `;
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}
