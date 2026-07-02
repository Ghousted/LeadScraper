// ============================================================================
// Apex Sales — Chat view
// The side panel's front door: a streaming AI co-pilot that answers over the
// tenant's CRM data and reasons about the page the user is currently viewing.
//
// Conforms to the view contract (see panel.js):
//   export function mount(rootEl)  — builds the UI once
//   export function onShow()       — re-injects page context each activation
//
// Wire format (POST {salesUrl}/api/capture/chat, header x-tarsi-key):
//   request  { messages:[{role,content}], context?:{url,title,author,headline,postText} }
//   response  <JSON meta frame> + FRAME_DELIM + <streamed prose>   (parseFramed)
//   meta.action — an AssistantAction; v1 only ever sends { kind:"navigate", path, label }.
// ============================================================================

import { getCfg, toast, showReconnect, showView } from "../panel.js";
import { parseFramed } from "../lib/stream.js";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const THREAD_KEY = "chatThread"; // persisted message history in chrome.storage.local

/** @type {{role:"user"|"assistant", content:string, action?:object|null}[]} */
let messages = [];
/** Latest page context read from the active tab, or null. */
let pageContext = null;
/** True while a response is streaming (send is disabled). */
let streaming = false;
/** True once the context chip has been dismissed for this session. */
let chipDismissed = false;

// Cached element refs (populated in mount()).
let els = null;

// ---------------------------------------------------------------------------
// Slash commands — typed at the start of the input to fill a templated prompt.
// Each `fill(ctx)` returns the prompt text, made context-aware from pageContext.
// ---------------------------------------------------------------------------

const SLASH_COMMANDS = [
  {
    cmd: "/add-lead",
    desc: "Add the person on this page as a lead",
    fill: (ctx) =>
      ctx?.author
        ? `Add ${ctx.author} as a lead${ctx.headline ? ` (${ctx.headline})` : ""}.`
        : "Add the person on this page as a lead.",
  },
  {
    cmd: "/summarize",
    desc: "Summarize the current page",
    fill: (ctx) =>
      ctx?.title ? `Summarize this page: ${ctx.title}` : "Summarize the current page.",
  },
  {
    cmd: "/outreach",
    desc: "Draft an outreach message",
    fill: (ctx) =>
      ctx?.author
        ? `Draft a short outreach message to ${ctx.author} about this post.`
        : "Draft a short outreach message for this person.",
  },
  {
    cmd: "/find",
    desc: "Find a contact, company or deal",
    fill: () => "Find ",
  },
];

// Example prompts shown in the empty state.
const EXAMPLE_PROMPTS = [
  "What should I focus on today?",
  "Summarize this page",
  "Who are my hottest leads?",
];

// ---------------------------------------------------------------------------
// mount() — build the UI once
// ---------------------------------------------------------------------------

export function mount(rootEl) {
  rootEl.innerHTML = `
    <div class="chat">
      <div class="chat-thread" id="chatThread" aria-live="polite"></div>
      <div class="chat-compose">
        <div class="chat-palette" id="chatPalette" role="listbox" aria-label="Slash commands"></div>
        <div class="chat-chip-row" id="chatChipRow"></div>
        <div class="chat-inputbar">
          <textarea id="chatInput" class="chat-textarea" rows="1"
            placeholder="Ask anything, or type / for commands…"
            aria-label="Message"
            role="combobox" aria-autocomplete="list"
            aria-controls="chatPalette" aria-expanded="false"></textarea>
          <button id="chatSend" class="btn-icon chat-send" type="button" title="Send" aria-label="Send" disabled>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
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

  // Auto-grow the textarea (1 → 5 rows) and refresh send-button state / palette.
  els.input.addEventListener("input", () => {
    autoGrow();
    refreshSendState();
    refreshPalette();
  });

  els.input.addEventListener("keydown", onInputKeydown);
  els.send.addEventListener("click", () => send());

  // Restore a persisted thread, then render.
  restoreThread().then(() => {
    render();
    autoGrow();
    refreshSendState();
  });
}

// ---------------------------------------------------------------------------
// onShow() — re-inject page context each time the view is activated
// ---------------------------------------------------------------------------

export function onShow() {
  refreshPageContext();
  // Ask-AI handoff from the Leads view: if a prefill prompt was written to
  // storage, populate the input and focus it so the user can review + send.
  chrome.storage.local.get("chatPrefill").then(({ chatPrefill }) => {
    if (!chatPrefill || !els) return;
    els.input.value = chatPrefill;
    autoGrow();
    refreshSendState();
    els.input.focus();
    // Place caret at end.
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

// ---------------------------------------------------------------------------
// Page context — inject the classic content script + summarize into a chip
// ---------------------------------------------------------------------------

async function refreshPageContext() {
  if (chipDismissed) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !/^https?:/i.test(tab.url || "")) {
      pageContext = null;
      renderChip();
      return;
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["src/lib/page-context.js"],
    });
    // The classic script's final expression is returned as `result`.
    const ctx = results?.[0]?.result || null;
    pageContext = ctx && (ctx.url || ctx.title) ? ctx : null;
  } catch {
    // Restricted page (chrome://, store, etc.) or no permission — no chip.
    pageContext = null;
  }
  renderChip();
}

/** Compact one-line summary: "linkedin.com · Sarah Chen · post". */
function chipSummary(ctx) {
  const host = (() => {
    try {
      return new URL(ctx.url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  })();
  const kind = ctx.postText ? "post" : ctx.author ? "profile" : "page";
  return [host, ctx.author, kind].filter(Boolean).join(" · ");
}

function renderChip() {
  if (!els) return;
  els.chipRow.innerHTML = "";
  if (chipDismissed || !pageContext) return;

  const chip = document.createElement("div");
  chip.className = "chip chat-chip";
  chip.title = pageContext.title || pageContext.url || "";

  const label = document.createElement("span");
  label.className = "chat-chip-label";
  label.textContent = chipSummary(pageContext);

  const x = document.createElement("button");
  x.className = "chat-chip-x";
  x.type = "button";
  x.setAttribute("aria-label", "Dismiss page context");
  x.textContent = "×";
  x.addEventListener("click", () => {
    chipDismissed = true;
    renderChip();
  });

  chip.append(label, x);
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
  paletteItems.forEach((c, i) => {
    const row = document.createElement("div");
    row.className = "chat-palette-item" + (i === 0 ? " active" : "");
    row.setAttribute("role", "option");
    row.id = `chat-palette-opt-${i}`;
    row.setAttribute("aria-selected", i === 0 ? "true" : "false");
    row.innerHTML = `<span class="chat-palette-cmd"></span><span class="chat-palette-desc"></span>`;
    row.querySelector(".chat-palette-cmd").textContent = c.cmd;
    row.querySelector(".chat-palette-desc").textContent = c.desc;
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
  [...els.palette.children].forEach((row, i) => {
    const on = i === paletteIdx;
    row.classList.toggle("active", on);
    row.setAttribute("aria-selected", on ? "true" : "false");
  });
  // Point the textarea at the highlighted option for screen readers.
  const active = els.palette.children[paletteIdx];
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
  els.input.value = c.fill(pageContext);
  closePalette();
  els.input.focus();
  autoGrow();
  refreshSendState();
  // Place caret at the end.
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
    els.thread.appendChild(emptyState());
    return;
  }
  for (const m of messages) {
    els.thread.appendChild(bubbleFor(m));
  }
  scrollToBottom();
}

function emptyState() {
  const wrap = document.createElement("div");
  wrap.className = "chat-empty";
  wrap.innerHTML = `
    <div class="chat-empty-title">How can I help?</div>
    <div class="chat-empty-sub">Ask about your pipeline, or act on the page you're viewing.</div>
    <div class="chat-empty-chips"></div>
  `;
  const chips = wrap.querySelector(".chat-empty-chips");
  for (const p of EXAMPLE_PROMPTS) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip chat-example";
    chip.textContent = p;
    chip.addEventListener("click", () => {
      els.input.value = p;
      autoGrow();
      refreshSendState();
      send();
    });
    chips.appendChild(chip);
  }
  return wrap;
}

/** Build a bubble element for a stored message (includes any action card). */
function bubbleFor(m) {
  const el = document.createElement("div");
  el.className = "msg " + (m.role === "user" ? "me" : "ai");
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = m.content;
  el.appendChild(body);
  if (m.action) el.appendChild(actionCard(m.action));
  return el;
}

/** Inline action card. v1 backend only ever sends kind:"navigate". */
function actionCard(action) {
  if (!action || action.kind !== "navigate") return document.createDocumentFragment();

  const card = document.createElement("button");
  card.type = "button";
  card.className = "chat-action";
  card.innerHTML = `
    <span class="chat-action-icon">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
    </span>
    <span class="chat-action-label"></span>
  `;
  card.querySelector(".chat-action-label").textContent =
    action.label || "Open in SalesOS";
  card.addEventListener("click", async () => {
    const { salesUrl } = await getCfg();
    // Treat action.path strictly as a relative route joined onto the trusted
    // salesUrl. Reject anything that could escape the origin (an absolute URL
    // or a scheme-relative "//host") — the LLM output is influenced by scraped
    // page content, so never open an arbitrary external site under our label.
    const path = String(action.path || "");
    if (!path.startsWith("/") || path.includes("://") || path.startsWith("//")) {
      chrome.tabs.create({ url: salesUrl });
      return;
    }
    chrome.tabs.create({ url: salesUrl + path });
  });
  return card;
}

function scrollToBottom() {
  els.thread.scrollTop = els.thread.scrollHeight;
}

// ---------------------------------------------------------------------------
// Send + stream
// ---------------------------------------------------------------------------

async function send() {
  if (streaming) return;
  const text = els.input.value.trim();
  if (!text) return;

  const { salesUrl, ingestKey } = await getCfg();
  if (!salesUrl || !ingestKey) {
    showReconnect("Connect to SalesOS to start chatting");
    showView("settings");
    return;
  }

  closePalette();

  // Append the user message; clear + reset the input.
  messages.push({ role: "user", content: text });
  els.input.value = "";
  autoGrow();
  streaming = true;
  refreshSendState();

  // If we were showing the empty state, re-render into a real thread.
  if (messages.length === 1) render();
  else els.thread.appendChild(bubbleFor(messages[messages.length - 1]));
  scrollToBottom();

  // Live AI bubble we stream tokens into.
  const aiEl = document.createElement("div");
  aiEl.className = "msg ai";
  const aiBody = document.createElement("div");
  aiBody.className = "msg-body";
  aiEl.appendChild(aiBody);
  els.thread.appendChild(aiEl);
  scrollToBottom();

  const assistantMsg = { role: "assistant", content: "", action: null };
  let acc = "";
  let action = null;

  try {
    const res = await fetch(`${salesUrl}/api/capture/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tarsi-key": ingestKey },
      body: JSON.stringify({
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
        context: pageContext && !chipDismissed ? pageContext : undefined,
      }),
    });

    if (res.status === 401 || res.status === 403) {
      // Auth failed: drop the empty AI bubble but keep the user's turn on screen
      // and in history so a reconnect + resend preserves their question.
      aiEl.remove();
      showReconnect("Reconnect to keep chatting");
      return;
    }
    if (!res.ok || !res.body) {
      // Turn the live AI bubble into a transient error bubble (DOM-only; not
      // persisted, so a full re-render clears it). The user turn stays intact.
      aiBody.textContent = "Couldn't reach SalesOS. Try again in a moment.";
      aiEl.classList.add("msg-error");
      return;
    }

    const reader = res.body.getReader();
    await parseFramed(reader, {
      onMeta: (meta) => {
        action = meta && meta.action ? meta.action : null;
      },
      onToken: (tok) => {
        acc += tok;
        aiBody.textContent = acc;
        scrollToBottom();
      },
    });

    // Finalize the bubble: attach any action card, persist to history.
    if (action) aiEl.appendChild(actionCard(action));
    assistantMsg.content = acc;
    assistantMsg.action = action;
    messages.push(assistantMsg);
    saveThread();
  } catch {
    // Network/abort error: same as a non-ok response — keep the user turn,
    // show a transient error bubble.
    aiBody.textContent = "Couldn't reach SalesOS. Try again in a moment.";
    aiEl.classList.add("msg-error");
    toast("Chat request failed", "danger");
  } finally {
    streaming = false;
    refreshSendState();
    els.input.focus();
  }
}

// ---------------------------------------------------------------------------
// Thread persistence (nice-to-have)
// ---------------------------------------------------------------------------

function saveThread() {
  try {
    // Cap what we persist so storage stays small.
    const trimmed = messages.slice(-40);
    chrome.storage.local.set({ [THREAD_KEY]: trimmed });
  } catch {
    /* ignore quota / serialization errors */
  }
}

async function restoreThread() {
  try {
    const stored = await chrome.storage.local.get(THREAD_KEY);
    const arr = stored[THREAD_KEY];
    if (Array.isArray(arr)) messages = arr;
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Scoped styles — layout + chat-specific bits not covered by shared.css.
// Injected once. Uses shared.css tokens; accent is confined to the send button.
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
    .msg.msg-error { color:var(--color-danger); background:rgba(214,69,63,0.10); }

    /* Empty state */
    .chat-empty {
      margin:auto; text-align:center; padding:20px 8px; max-width:280px;
      display:flex; flex-direction:column; align-items:center; gap:8px;
    }
    .chat-empty-title { font-size:17px; font-weight:650; }
    .chat-empty-sub { font-size:13px; color:var(--color-ink-dim); }
    .chat-empty-chips { display:flex; flex-wrap:wrap; justify-content:center; gap:7px; margin-top:8px; }
    .chat-example { cursor:pointer; font-family:inherit; }
    .chat-example:hover { background:var(--color-surface-3); color:var(--color-ink); }

    /* Inline action card */
    .chat-action {
      cursor:pointer; font-family:inherit; font-size:13px; font-weight:600;
      display:inline-flex; align-items:center; gap:8px;
      margin-top:8px; padding:8px 12px;
      border-radius:var(--radius-input);
      border:1px solid var(--color-border-bright);
      background:var(--color-surface); color:var(--color-ink);
      transition:background var(--motion-fast), box-shadow var(--motion-fast);
    }
    .chat-action:hover { background:var(--color-surface-2); box-shadow:var(--shadow); }
    .chat-action-icon { display:inline-flex; color:var(--color-info); }
    .chat-action-icon svg { width:16px; height:16px; }

    /* Compose region */
    .chat-compose {
      position:relative; flex-shrink:0;
      border-top:1px solid var(--color-border);
      background:var(--color-surface);
      padding:8px 10px 10px;
    }
    .chat-chip-row { display:flex; min-height:0; margin-bottom:6px; }
    .chat-chip-row:empty { display:none; }
    .chat-chip { max-width:100%; overflow:hidden; }
    .chat-chip-label { overflow:hidden; text-overflow:ellipsis; }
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
      outline:none; border-color:var(--color-info);
      box-shadow:0 0 0 3px rgba(79,91,213,0.14);
    }
    .chat-send { flex-shrink:0; align-self:flex-end; }
    .chat-send:disabled { opacity:0.55; }
    .chat-send.btn-accent { color:var(--color-ink); }

    /* Keyboard shortcut hint */
    .chat-kb-hint {
      margin-top:5px;
      font-size:11px;
      color:var(--color-ink-faint);
      text-align:right;
      font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      user-select:none;
    }

    /* Slash-command palette */
    .chat-palette {
      display:none; position:absolute; left:10px; right:10px; bottom:100%;
      margin-bottom:6px; z-index:20;
      background:var(--color-surface);
      border:1px solid var(--color-border-bright);
      border-radius:var(--radius-card);
      box-shadow:var(--shadow-hover);
      overflow:hidden;
    }
    .chat-palette.open { display:block; }
    .chat-palette-item {
      display:flex; align-items:baseline; gap:8px;
      padding:9px 12px; cursor:pointer;
    }
    .chat-palette-item.active { background:var(--color-surface-2); }
    .chat-palette-cmd { font-weight:650; font-size:13px; color:var(--color-ink); }
    .chat-palette-desc { font-size:12px; color:var(--color-ink-dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  `;
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}
