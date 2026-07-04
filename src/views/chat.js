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

import { toast, showView, handleReconnect } from "../panel.js";
import { streamChat, GeminiError } from "../lib/gemini.js";
import { captureFromTab } from "../lib/capture-crm.js";
import { STORAGE, geminiModel } from "../lib/config.js";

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
/** True once the context chip has been dismissed for this session. */
let chipDismissed = false;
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
    desc: "Start a new lead harvest",
    tone: "amber",
    icon: SVG_MAG,
    kind: "route",
    run: () => showView("harvest"),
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
    desc: "Draft a message in your voice",
    tone: "amber",
    icon: SVG_PLANE,
    kind: "prompt",
    draft: true,
    fill: (ctx) =>
      ctx?.author
        ? `Draft a short, warm outreach message to ${ctx.author}${ctx.headline ? ` (${ctx.headline})` : ""} about their post. Keep it under 60 words, in my voice, no fluff.`
        : "Draft a short, warm outreach message in my voice — under 60 words, no fluff.",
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
        <div class="chat-kb-hint">Enter ↵ to send · Shift+Enter for a new line</div>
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
  };

  // Auto-grow the textarea and refresh send-button state / palette on input.
  els.input.addEventListener("input", () => {
    autoGrow();
    refreshSendState();
    refreshPalette();
  });

  els.input.addEventListener("keydown", onInputKeydown);
  els.send.addEventListener("click", () => send());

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

// Re-read page context when the user switches tabs while the panel is open.
if (typeof chrome !== "undefined" && chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(() => refreshPageContext());
  chrome.tabs.onUpdated?.addListener((_id, info) => {
    if (info.status === "complete") refreshPageContext();
  });
}

// Keep the empty state's key affordance in sync with Settings.
if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[STORAGE.geminiKey]) refreshKeyState();
  });
}

// ---------------------------------------------------------------------------
// Gemini key + context helpers
// ---------------------------------------------------------------------------

async function getGeminiKey() {
  try {
    const s = await chrome.storage.local.get(STORAGE.geminiKey);
    return s[STORAGE.geminiKey] || "";
  } catch {
    return "";
  }
}

/** Refresh cached key presence; re-render the empty state if it's showing. */
async function refreshKeyState() {
  const present = !!(await getGeminiKey());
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

async function refreshPageContext() {
  if (chipDismissed) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !/^https?:/i.test(tab.url || "")) {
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
  if (c.kind === "capture") {
    clearInput();
    runAddLead(c);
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
  if (!messages.length) {
    els.thread.appendChild(keyPresent ? emptyState() : keyEmptyState());
    return;
  }
  for (const m of messages) els.thread.appendChild(bubbleFor(m));
  scrollToBottom();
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
  title.textContent = "Add your Gemini key";
  wrap.appendChild(title);

  const sub = document.createElement("div");
  sub.className = "chat-empty-sub";
  sub.textContent =
    "Apex chats with your own Google Gemini key — nothing is stored on our servers. Add it in Settings to get started.";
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

  const el = document.createElement("div");
  el.className = "msg " + (m.role === "user" ? "me" : "ai");
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = m.content || "";
  el.appendChild(body);
  if (m.card?.kind === "draft") el.appendChild(draftActions(m.card.body, m.card.to));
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
  runTurn({ role: "user", content: text });
}

/**
 * Append a user turn, then stream Gemini's reply into a live bubble.
 * @param {{role:string,content:string,slash?:boolean,label?:string}} userMessage
 * @param {{draft?:boolean,draftTo?:string}} [opts]
 */
async function runTurn(userMessage, opts = {}) {
  if (streaming) return;

  const key = await getGeminiKey();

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
  aiBody.className = "msg-body";
  const typing = typingIndicator();
  aiEl.appendChild(typing);
  els.thread.appendChild(aiEl);
  scrollToBottom();

  const assistantMsg = { role: "assistant", content: "", card: null };
  let acc = "";
  let started = false;

  try {
    const context = activeContext();
    const model = await geminiModel();
    // Exclude slash-command pills and card-only turns (empty content): Gemini 400s
    // on empty-text parts, which would otherwise brick the thread after /add-lead.
    const thread = messages
      .filter((m) => !m.slash && m.content && m.content.trim())
      .map((m) => ({ role: m.role, content: m.content }));

    for await (const delta of streamChat({ messages: thread, context, model, key })) {
      if (!started) {
        started = true;
        typing.remove();
        aiEl.appendChild(aiBody);
      }
      acc += delta;
      aiBody.textContent = acc;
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
    messages.push(assistantMsg);
    saveThread();
  } catch (e) {
    typing.remove();
    if (e instanceof GeminiError && e.kind === "missing_key") {
      // Key vanished mid-flight — swap the live bubble for the key affordance.
      aiEl.remove();
      keyPresent = false;
      appendKeyPrompt();
    } else {
      aiEl.appendChild(aiBody);
      const detail =
        e instanceof GeminiError && e.detail
          ? e.detail
          : "Something went wrong. Please try again.";
      aiBody.textContent = detail;
      aiEl.classList.add("msg-error");
      toast(
        e instanceof GeminiError ? `Gemini: ${detail}` : "Chat request failed",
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
  body.textContent = "Add your Gemini API key in Settings to start chatting.";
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

  // Show the slash pill turn immediately.
  const userMsg = { role: "user", content: c.cmd, slash: true, label: c.cmd };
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
    const stored = await chrome.storage.local.get(STORAGE.chatThread);
    const arr = stored[STORAGE.chatThread];
    if (Array.isArray(arr)) messages = arr;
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
      font-size:11px;
      color:var(--color-ink-faint);
      text-align:right;
      font-family:var(--font-body);
      user-select:none;
    }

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
