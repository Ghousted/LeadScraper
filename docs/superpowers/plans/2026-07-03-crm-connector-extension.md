# Apex Sales — CRM-Direct Extension (HubSpot + Salesforce + Gemini) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the Apex Sales Chrome extension so every Extension-Design feature works with **no SalesOS** — connecting directly to the user's HubSpot (OAuth via a tiny secret-holding proxy), Salesforce (in-extension PKCE), and Gemini (user key) to capture scraped people straight into CRM Contacts/Leads and chat with a Gemini co-pilot.

**Architecture:** Salesforce authenticates in-extension via **PKCE** (public client, no secret) over `chrome.identity.launchWebAuthFlow`; HubSpot's OAuth `code→token`/`refresh` routes through a ~70-line **Cloudflare Worker proxy** that alone holds the HubSpot client secret; Gemini uses the user's own key. Capture scrapes the page (reusing the existing scrapers), dedups against both CRMs, and creates records **directly** via `host_permissions` + bearer. We **repurpose this repo** — reusing the scrapers, panel shell, and design system, and **stripping the SalesOS data layer**.

**Tech Stack:** Chrome MV3 (plain JS, no build) · HubSpot & Salesforce REST + OAuth 2.0 · PKCE · Google Gemini API · Cloudflare Worker (proxy).

## Global Constraints
- **MV3, no build step / no bundler.** Popup/panel/views/onboarding are ESM; content scripts injected via `chrome.scripting` are **classic** (no import/export). Verify: ESM → `node --check --input-type=module < file` (Node 24, stdin); classic → `node --check file`; confirm per file with `grep -E "^\s*(import |export )"`.
- **No secrets in the extension bundle.** HubSpot's client **secret** lives only in the proxy. Salesforce uses **PKCE (public client, no secret)**. The Gemini key is the **user's own**, pasted in Settings and stored in `chrome.storage.local` (BYO) — never shipped.
- **The proxy is the only backend.** A ~60–80-line serverless function (Cloudflare Worker recommended). It does exactly two things: HubSpot `code→token` and `refresh_token`. Nothing else routes through it in v1.
- **Direct CRM/LLM calls otherwise.** Once tokens exist, the extension calls HubSpot, Salesforce, and Gemini REST APIs **directly** via `host_permissions` + bearer/key (extensions bypass CORS with host_permissions).
- **Design fidelity — "Refined-Warm."** Port the tokens/components from design-spec §1; **two-spot accent rule** (yellow only on active-rail border + primary/send button; status tonal + icon, never color alone; text on yellow = ink `#130e30`). Bundle Instrument Sans + IBM Plex Mono locally (MV3 CSP blocks CDN fonts). Dark mode via `prefers-color-scheme` + manual override; honor `prefers-reduced-motion`.
- **Reuse, don't rewrite, the scrapers.** `content.js`, `page-context.js`, `extract.js`, `targets.js`, `navigator.js`, `capture.js` (the page-extraction machinery) are reused for capture; only their SalesOS *posting* is replaced with CRM writes.
- **Bump `manifest.json` version** to `0.3.0`.

### Open items (flagged config placeholders — carry through the code as marked, not blockers)
1. **`OPEN ITEM 1` — Proxy host + URL** (Cloudflare Worker recommended) → `PROXY_ORIGIN` constant in `src/lib/config.js` (also `settings.proxyOrigin` override).
2. **`OPEN ITEM 2` — HubSpot app**: `client_id` (public, in `config.js`) + `client_secret` (proxy env/secret only) + scopes `crm.objects.contacts.read crm.objects.contacts.write oauth` + redirect `https://<ext-id>.chromiumapp.org/`.
3. **`OPEN ITEM 3` — Salesforce connected/external app**: `client_id` (consumer key), public / **PKCE-required, no secret**, callback `https://<ext-id>.chromiumapp.org/`, scopes `api refresh_token`, login host prod `login.salesforce.com` vs sandbox `test.salesforce.com` (Advanced toggle). *If the org forces a secret even for public clients, route SF token exchange through the proxy too (the proxy is written to be extensible to it).*
4. **`OPEN ITEM 4` — Extension ID(s)** (prod + unpacked-dev) for both apps' redirect allowlists and the proxy CORS `ALLOWED_ORIGIN` (`chrome.identity.getRedirectURL()`).
5. **`OPEN ITEM 5` — Gemini model** id (e.g. `gemini-2.0-flash`) in `config.js` / `settings.geminiModel`; whether to offer the proxy route for the key if ever published.

---

## File Structure

**Create — extension libs (all ESM):**
- `src/lib/config.js` — `PROXY_ORIGIN`, HubSpot/Salesforce/Gemini endpoints + scopes + client_ids (OPEN-ITEM placeholders), storage-key consts, `redirectUrl()`.
- `src/lib/oauth.js` — PKCE S256 (`genVerifier`/`genChallenge`), `genState`, `launchFlow({authUrl})` over `chrome.identity.launchWebAuthFlow`, cancel/deny/timeout `OAuthError`.
- `src/lib/hubspot.js` — `connect`/`refresh`/`withToken`/`isConnected`/`disconnect`, `searchContact`, `createContact` (OAuth via proxy).
- `src/lib/salesforce.js` — `connect` (PKCE, no secret)/`refresh`/`withToken`/`isConnected`/`disconnect`, `queryLead` (SOQL), `createLead` (LastName+Company required, fallback "Unknown"), sandbox toggle.
- `src/lib/gemini.js` — `streamChat({messages,context,model,key})` over `:streamGenerateContent` SSE, `GeminiError`.
- `src/lib/leadstore.js` — CRUD over `capturedLeads` incl. per-CRM `syncStatus`.
- `src/lib/capture-crm.js` — scrape → dedup → create on connected providers → `leadstore` upsert + toast + first-lead confetti.

**Create — proxy (same repo):**
- `proxy/src/worker.js` — Cloudflare Worker: `POST /hubspot/token` + `/hubspot/refresh`, CORS to ext origin, no token logging.
- `proxy/wrangler.toml` — Worker config + env var declarations (secret flagged).
- `proxy/README.md` — deploy + `wrangler secret put` steps + smoke test.

**Modify — extension:**
- `manifest.json` — add `identity`; rework `host_permissions` (HubSpot/Salesforce/Gemini/`PROXY_ORIGIN`/LinkedIn/Facebook); **remove** the `https://*/*` SalesOS wildcard; drop `alarms`/`notifications`; `version` → `0.3.0`.
- `src/shared.css` + `src/fonts/` — port Refined-Warm tokens (design-spec §1), 9 keyframes, components; local `@font-face` Instrument Sans + IBM Plex Mono.
- `src/panel.js` — two-provider connection state → header dot + reconnect; drop SalesOS `getCfg()`.
- `src/views/settings.js` — HubSpot + Salesforce connect cards (idle→connecting→connected→error) + Gemini key field + Advanced (sandbox/proxy).
- `src/views/chat.js` — Gemini streaming, slash-commands (`/add-lead` → capture, others → Gemini), page-context chip, action cards.
- `src/views/harvest.js` — scrape/run targets → `capture-crm`; run progress; segmented control; reuse scrapers/navigator; drop SalesOS mission.
- `src/views/leads.js` — `leadstore` list, per-CRM sync badges, Open-in-CRM ↗, dedup state, Ask-AI→Chat, Dismiss, grouping, skeletons.
- `src/onboarding.html` + `src/onboarding.js` — 4-step wizard (Welcome → Connect HubSpot/Salesforce + Gemini → Test → Pin).
- `src/popup.html` + `src/popup.js` — slim launcher with two provider dots.
- `src/background.js` — drop the SalesOS `SEND_CAPTURE`/alarm/`RUN_AUTONOMOUS` SalesOS-posting; keep side-panel behavior + onInstalled→onboarding + command→open-panel.

**Strip (SalesOS data layer):** all `/api/capture*` fetches (`searches`/`capture`/`chat`/`leads`), `salesUrl`/`ingestKey`, mission/`selectedSearchId`, the SalesOS test-connection, the SalesOS chat wire-format, and the daily-scheduler (v1).

**Reuse unchanged:** `src/content.js`, `src/lib/page-context.js`, `src/lib/extract.js`, `src/lib/targets.js`, `src/navigator.js`, `src/lib/capture.js` (extraction only), `src/lib/confetti.js`, `src/lib/stream.js` (extended with an SSE parser).

---

## PHASE A — Foundation

### Task 1: `src/lib/config.js` — constants, storage keys, redirect URL
**Files:** Create `src/lib/config.js`.

**Interfaces:**
- Exports `PROXY_ORIGIN` (string), `HUBSPOT`, `SALESFORCE`, `GEMINI` (config objects), `STORAGE` (storage-key map per spec §5), `redirectUrl(): string`, `proxyOrigin(): Promise<string>` (settings override → falls back to `PROXY_ORIGIN`).

- [ ] **Step 1: Write the module.** Carry every OPEN ITEM as a marked placeholder so a human can fill them without hunting:
```js
// src/lib/config.js — central constants + storage keys. OPEN ITEMs marked inline.
export const PROXY_ORIGIN = "https://apex-proxy.example.workers.dev"; // OPEN ITEM 1 — deployed Worker origin

export const HUBSPOT = {
  clientId: "OPEN_ITEM_2_HUBSPOT_CLIENT_ID",           // OPEN ITEM 2 — public client_id
  authUrl: "https://app.hubspot.com/oauth/authorize",
  scopes: "crm.objects.contacts.read crm.objects.contacts.write oauth",
  apiBase: "https://api.hubapi.com",
};

export const SALESFORCE = {
  clientId: "OPEN_ITEM_3_SF_CONSUMER_KEY",             // OPEN ITEM 3 — connected-app consumer key
  loginHostProd: "https://login.salesforce.com",
  loginHostSandbox: "https://test.salesforce.com",
  scopes: "api refresh_token",
  apiVersion: "v60.0",
};

export const GEMINI = {
  defaultModel: "gemini-2.0-flash",                    // OPEN ITEM 5 — model id
  base: "https://generativelanguage.googleapis.com/v1beta",
};

export const STORAGE = {
  hubspot: "hubspot", salesforce: "salesforce", geminiKey: "geminiKey",
  capturedLeads: "capturedLeads", settings: "settings",
  panelView: "panelView", chatThread: "chatThread",
  dismissedLeads: "dismissedLeads", confettiShown: "confettiShown", draft: "draft",
};

export function redirectUrl() { return chrome.identity.getRedirectURL(); } // https://<ext-id>.chromiumapp.org/

export async function proxyOrigin() {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  return (s.proxyOrigin || PROXY_ORIGIN).replace(/\/$/, "");
}

export async function geminiModel() {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  return s.geminiModel || GEMINI.defaultModel;
}
```
- [ ] **Step 2: Verify** — `grep -E "^\s*(import |export )" src/lib/config.js` (expect only `export`, no `import`) → `node --check --input-type=module < src/lib/config.js`.
- [ ] **Step 3: Commit** — `feat(config): central config + storage keys + redirect URL for CRM-direct extension`.

### Task 2: `src/lib/oauth.js` — PKCE + launchWebAuthFlow wrapper
**Files:** Create `src/lib/oauth.js`.

**Interfaces:**
- `genVerifier(): string` (base64url 32-byte), `genChallenge(verifier): Promise<string>` (S256 base64url), `genState(): string`.
- `launchFlow({authUrl, expectState?, timeoutMs?}): Promise<{code:string}>` — opens consent, parses the redirect, throws `OAuthError`.
- `class OAuthError extends Error` with `.kind` ∈ `"cancelled"|"denied"|"timeout"|"failed"`.

- [ ] **Step 1: Write PKCE + state helpers.** Base64url over `crypto.getRandomValues` / `crypto.subtle.digest`:
```js
// src/lib/oauth.js
function b64url(bytes) { let s = ""; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
export function genVerifier() { return b64url(crypto.getRandomValues(new Uint8Array(32))); }
export async function genChallenge(verifier) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(d)); }
export function genState() { return b64url(crypto.getRandomValues(new Uint8Array(16))); }
export class OAuthError extends Error { constructor(kind, detail) { super(kind); this.kind = kind; this.detail = detail; } }
```
- [ ] **Step 2: Write `launchFlow`** — race the flow against a timeout, parse `code`/`error`/`state` from query **or** hash, and normalize cancel/deny:
```js
export async function launchFlow({ authUrl, expectState, timeoutMs = 120000 }) {
  const flow = chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true });
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new OAuthError("timeout")), timeoutMs));
  let redirect;
  try { redirect = await Promise.race([flow, timeout]); }
  catch (e) {
    if (e instanceof OAuthError) throw e;
    const m = e?.message || "";
    throw new OAuthError(/cancel|closed|did not (approve|complete)/i.test(m) ? "cancelled" : "failed", m);
  }
  if (!redirect) throw new OAuthError("cancelled");
  const u = new URL(redirect);
  const p = u.searchParams.has("code") || u.searchParams.has("error") ? u.searchParams : new URLSearchParams(u.hash.slice(1));
  const err = p.get("error");
  if (err) throw new OAuthError(err === "access_denied" ? "denied" : "failed", p.get("error_description"));
  if (expectState && p.get("state") !== expectState) throw new OAuthError("failed", "state mismatch");
  const code = p.get("code");
  if (!code) throw new OAuthError("failed", "no code in redirect");
  return { code };
}
```
- [ ] **Step 3: Verify** — `grep -E "^\s*(import |export )" src/lib/oauth.js` (export-only) → `node --check --input-type=module < src/lib/oauth.js`.
- [ ] **Step 4: Commit** — `feat(oauth): PKCE S256 + launchWebAuthFlow wrapper with cancel/deny/timeout`.

### Task 3: `manifest.json` + `src/background.js` — identity, host_permissions, strip SalesOS/scheduler, v0.3.0
**Files:** Modify `manifest.json`, `src/background.js`.

- [ ] **Step 1: Permissions.** Set `"permissions": ["storage","scripting","activeTab","tabs","sidePanel","identity"]` — **add** `identity`, **drop** `alarms` and `notifications` (v1 has no scheduler).
- [ ] **Step 2: host_permissions.** Replace the current list (which includes the `https://*/*` SalesOS wildcard) with the explicit set:
```json
"host_permissions": [
  "https://api.hubapi.com/*",
  "https://app.hubspot.com/*",
  "https://login.salesforce.com/*",
  "https://test.salesforce.com/*",
  "https://*.salesforce.com/*",
  "https://*.force.com/*",
  "https://generativelanguage.googleapis.com/*",
  "https://apex-proxy.example.workers.dev/*",
  "https://www.linkedin.com/*",
  "https://www.facebook.com/*"
]
```
Note the proxy entry mirrors `PROXY_ORIGIN` (OPEN ITEM 1) — keep the two in sync. **Remove** `https://*/*` and `http://localhost/*`.
- [ ] **Step 3: Version + keep shell.** Bump `"version"` to `"0.3.0"`. Keep `background.service_worker`, `action.default_popup`, `side_panel.default_path`, `options_page`, `commands.open-panel`, `icons`.
- [ ] **Step 4: Strip `src/background.js` SalesOS + scheduler code.** Remove: `reconcileAlarm()`, the `chrome.alarms.onAlarm` daily-harvest handler, and the `chrome.storage.onChanged`→alarm reconcile (the `alarms`/`notifications` perms are now gone); the `SEND_CAPTURE` and `RUN_AUTONOMOUS` message handlers (both POST to SalesOS `/api/capture*`); the local `cfg()` SalesOS-config helper; and the `buildCapturePayload`/`runAutonomous` imports if now unused. **Keep**: `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })`, `chrome.runtime.onInstalled`→open `src/onboarding.html` on install, and `chrome.commands.onCommand`→`chrome.sidePanel.open`. The service worker becomes shell-only — capture runs in the panel context via `capture-crm.js` (Task 10), so no capture message handlers are needed here.
- [ ] **Step 5: Verify** — `node -e "JSON.parse(require('fs').readFileSync('manifest.json','utf8'))"` (no throw); `grep -q '"identity"' manifest.json`; no `*/*` wildcard remains (`grep '"https://\*/\*"' manifest.json` → nothing); `node --check --input-type=module < src/background.js` passes; `grep -nE "api/capture|alarms|SEND_CAPTURE|RUN_AUTONOMOUS" src/background.js` returns nothing.
- [ ] **Step 6: Commit** — `chore(manifest,background): identity + scoped host_permissions, drop SalesOS wildcard + scheduler, v0.3.0`.

### Task 4: `src/shared.css` + `src/fonts/` — Refined-Warm design system + local fonts
**Files:** Modify `src/shared.css`; create `src/fonts/` (font files + `@font-face`).

**Interfaces:** consumed globally by every view via the existing `<link rel="stylesheet" href="shared.css">`; keeps the existing component-class names (`.btn`, `.card`, `.input`, `.chip`, `.rail`, `.toast`, `.reconnect`, `.conn`, `.msg`, `.score-ring`) so views keep working, but re-tokenizes them.

- [ ] **Step 1: Theme tokens.** Replace the `:root` + dark-media block with the **exact** `.apex[data-theme="light"]` and `.apex[data-theme="dark"]` token blocks from design-spec §1 (surfaces, borders, ink, accent w/ `var(--accent, #ffe228)` fallback, greens/ambers/reds/indigos, tints, shadows, ring, focus-glow). Wrap the panel/onboarding roots in `class="apex" data-theme="…"`. Also emit a `@media (prefers-color-scheme: dark)` block that sets `.apex:not([data-theme])` → dark tokens so the manual `data-theme` override wins in both directions (Task 17 wires the toggle).
- [ ] **Step 2: Shared non-theme tokens.** Add the `.apex{ --font-body/--font-head (Instrument Sans), --font-mono (IBM Plex Mono), --radius-card:14px, --radius-input:11px, --radius-pill:9999px, --motion, --motion-fast, --pad/--gap/--row-gap density tokens }` block verbatim from design-spec §1.
- [ ] **Step 3: Keyframes (copy verbatim).** Add all 9 from design-spec §1: `apexPulse, apexType, apexShimmer, apexSlideDown, apexToastIn` (use the authoritative `translateY(10px)` variant), `apexConfetti, apexScan, apexSpin, apexBubble`, plus the `@media (prefers-reduced-motion: reduce){ .apex *{animation:none!important;transition:none!important} }` block.
- [ ] **Step 4: Components + polish.** Re-tokenize `.btn/.btn-accent/.btn-ghost/.btn-icon` (primary pill spec from design-spec §1 "Buttons"), `.card` (`.apx-card:hover` lift), `.input` (focus/invalid/disabled states), `.chip` + status variants (**tonal tint + always an icon/shape**, never color alone), `.rail`/`.rail-item.active` (3×20px accent bar `left:-8px` — accent-spot #1), `.toast`, `.reconnect`, `.conn` (pulsing dot). Add the interaction-polish classes from design-spec §1: `.apx-btn` transitions, `.apx-composer:focus-within`, `.apx-view` mount-in, the 11px custom scrollbar, `.apx-ambient` background wash, `.apx-dotgrid`/`.apx-texture`.
- [ ] **Step 5: Local fonts.** Download Instrument Sans (400;500;600;700) + IBM Plex Mono (400;500;600) woff2 into `src/fonts/`; add `@font-face` rules at the top of `shared.css` pointing at `chrome.runtime.getURL`-resolvable relative paths (MV3 CSP blocks CDN fonts — must be bundled). Do **not** ship Space Grotesk (design-spec §1 note: canvas-chrome only).
- [ ] **Step 6: Verify** — open the current panel unpacked; confirm tokens resolve (no missing-var fallbacks), fonts load locally (DevTools Network shows `fonts/*.woff2`, no CDN request), light/dark both render, `prefers-reduced-motion` stops animations. (CSS has no `node --check`; this is a visual controller check.)
- [ ] **Step 7: Commit** — `feat(design): port Refined-Warm tokens, keyframes, components + bundle local fonts`.

---

## PHASE B — Connectors + proxy

### Task 5: `proxy/` — Cloudflare Worker (HubSpot token exchange)
**Files:** Create `proxy/src/worker.js`, `proxy/wrangler.toml`, `proxy/README.md`.

**Interfaces:**
- `POST /hubspot/token {code, redirect_uri}` → `{access_token, refresh_token, expires_in}` (or HubSpot 4xx passthrough).
- `POST /hubspot/refresh {refresh_token}` → new tokens.
- CORS preflight (`OPTIONS`) returns the extension origin; env holds `HUBSPOT_CLIENT_ID` (var) + `HUBSPOT_CLIENT_SECRET` (secret); no token logging.

- [ ] **Step 1: Worker.** Write `proxy/src/worker.js` (~70 lines):
```js
// proxy/src/worker.js — HubSpot token-exchange proxy (holds the client secret; nothing else).
const HUBSPOT_TOKEN_URL = "https://api.hubapi.com/oauth/v1/token";

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const cors = corsHeaders(origin, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405, cors);

    const { pathname } = new URL(req.url);
    let body; try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400, cors); }

    let form;
    if (pathname === "/hubspot/token") {
      if (!body.code || !body.redirect_uri) return json({ error: "missing_params" }, 400, cors);
      form = new URLSearchParams({ grant_type: "authorization_code",
        client_id: env.HUBSPOT_CLIENT_ID, client_secret: env.HUBSPOT_CLIENT_SECRET,
        redirect_uri: body.redirect_uri, code: body.code });
    } else if (pathname === "/hubspot/refresh") {
      if (!body.refresh_token) return json({ error: "missing_params" }, 400, cors);
      form = new URLSearchParams({ grant_type: "refresh_token",
        client_id: env.HUBSPOT_CLIENT_ID, client_secret: env.HUBSPOT_CLIENT_SECRET,
        refresh_token: body.refresh_token });
    } else return json({ error: "not_found" }, 404, cors);

    const r = await fetch(HUBSPOT_TOKEN_URL, { method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
    const data = await r.json().catch(() => ({ error: "upstream_parse" }));
    return json(data, r.ok ? 200 : r.status, cors); // 4xx passthrough; never log `data` (tokens)
  },
};

function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGIN || "").split(",").map(s => s.trim());
  const ok = allowed.includes(origin);
  return { "Access-Control-Allow-Origin": ok ? origin : (allowed[0] || ""),
    "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Max-Age": "86400", "Vary": "Origin" };
}
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...cors } });
}
```
- [ ] **Step 2: wrangler.toml.** Declare the Worker + non-secret vars; the secret is set out-of-band (never in the file):
```toml
name = "apex-proxy"
main = "src/worker.js"
compatibility_date = "2024-11-01"

[vars]
ALLOWED_ORIGIN = "chrome-extension://OPEN_ITEM_4_EXT_ID" # OPEN ITEM 4 — prod+dev ext ids, comma-separated
HUBSPOT_CLIENT_ID = "OPEN_ITEM_2_HUBSPOT_CLIENT_ID"      # OPEN ITEM 2 (public)
# HUBSPOT_CLIENT_SECRET is a FLAGGED SECRET — set via: wrangler secret put HUBSPOT_CLIENT_SECRET (OPEN ITEM 2)
```
- [ ] **Step 3: README.** Write `proxy/README.md`: prerequisites (`npm i -g wrangler`), `wrangler secret put HUBSPOT_CLIENT_SECRET`, set `ALLOWED_ORIGIN`/`HUBSPOT_CLIENT_ID`, `wrangler deploy`, copy the deployed origin into `config.js` `PROXY_ORIGIN` **and** `manifest.json` host_permissions. Document the extensibility note: an optional `/salesforce/token` mirror if OPEN ITEM 3 forces a secret. State the security invariants (CORS locked to ext origin, no token logging, secret only in Worker env).
- [ ] **Step 4: Verify (syntax).** `node --check proxy/src/worker.js` (classic Worker module — no Node deps; `export default` is fine for `--check`).
- [ ] **Step 5: Controller live pass (wrangler dev smoke).** Run `cd proxy && wrangler dev` (with a throwaway `HUBSPOT_CLIENT_SECRET` in `.dev.vars`). Then: (a) `curl -s -X POST localhost:8787/hubspot/token -H 'content-type: application/json' -d '{"code":"dummy","redirect_uri":"https://x.chromiumapp.org/"}'` → expect a **HubSpot 4xx passthrough** JSON body (proves upstream wiring); (b) `curl -si -X OPTIONS localhost:8787/hubspot/token -H 'Origin: chrome-extension://<dev-ext-id>'` → `204` with `Access-Control-Allow-Origin` echoing the ext origin. Confirm no token/secret appears in `wrangler dev` logs.
- [ ] **Step 6: Commit** — `feat(proxy): Cloudflare Worker for HubSpot token/refresh with CORS-locked ext origin`.

### Task 6: `src/lib/hubspot.js` — OAuth (via proxy) + Contacts search/create
**Files:** Create `src/lib/hubspot.js`.

**Interfaces:**
- `connect(): Promise<state>`, `refresh(): Promise<string>`, `withToken(): Promise<string>`, `isConnected(): Promise<boolean>`, `disconnect(): Promise<void>`.
- `searchContact({email?, name?}): Promise<{id, url}|null>`, `createContact(lead): Promise<{id, url}>`.

- [ ] **Step 1: Auth block.** Import from `./config.js` + `./oauth.js`; build the authorize URL, exchange via proxy, store `{accessToken, refreshToken, expiresAt, portalId?, accountLabel?}` under `STORAGE.hubspot`:
```js
import { HUBSPOT, STORAGE, redirectUrl, proxyOrigin } from "./config.js";
import { launchFlow, genState } from "./oauth.js";
const KEY = STORAGE.hubspot, EARLY_MS = 60000;

export async function connect() {
  const state = genState();
  const authUrl = `${HUBSPOT.authUrl}?client_id=${encodeURIComponent(HUBSPOT.clientId)}`
    + `&redirect_uri=${encodeURIComponent(redirectUrl())}&scope=${encodeURIComponent(HUBSPOT.scopes)}&state=${state}`;
  const { code } = await launchFlow({ authUrl, expectState: state });
  const r = await fetch(`${await proxyOrigin()}/hubspot/token`, { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, redirect_uri: redirectUrl() }) });
  const data = await r.json();
  if (!r.ok || !data.access_token) throw new Error(data.message || data.error || "HubSpot token exchange failed");
  await store(data);
  await fetchAccount().catch(() => {}); // best-effort portalId/label for Open-in-CRM
  return read();
}

async function store(data) {
  const prev = await read();
  await chrome.storage.local.set({ [KEY]: {
    accessToken: data.access_token, refreshToken: data.refresh_token || prev?.refreshToken,
    expiresAt: Date.now() + (data.expires_in || 1800) * 1000,
    portalId: prev?.portalId, accountLabel: prev?.accountLabel } });
}
async function read() { return (await chrome.storage.local.get(KEY))[KEY]; }
export async function isConnected() { return !!(await read())?.accessToken; }
export async function disconnect() { await chrome.storage.local.remove(KEY); }

export async function refresh() {
  const t = await read(); if (!t?.refreshToken) throw new Error("not_connected");
  const r = await fetch(`${await proxyOrigin()}/hubspot/refresh`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: t.refreshToken }) });
  const data = await r.json();
  if (!r.ok || !data.access_token) { await disconnect(); const e = new Error("refresh_failed"); e.reconnect = "hubspot"; throw e; }
  await store({ ...data, refresh_token: data.refresh_token || t.refreshToken });
  return (await read()).accessToken;
}
export async function withToken() {
  const t = await read(); if (!t?.accessToken) throw new Error("not_connected");
  return Date.now() > t.expiresAt - EARLY_MS ? refresh() : t.accessToken;
}
async function fetchAccount() {
  const token = await withToken();
  const r = await fetch(`${HUBSPOT.apiBase}/account-info/v3/details`, { headers: { authorization: `Bearer ${token}` } });
  if (!r.ok) return; const a = await r.json(); const t = await read();
  await chrome.storage.local.set({ [KEY]: { ...t, portalId: a.portalId, accountLabel: a.companyName || String(a.portalId) } });
}
function contactUrl(id, portalId) {
  return portalId ? `https://app.hubspot.com/contacts/${portalId}/record/0-1/${id}`
                  : `https://app.hubspot.com/contacts/contact/${id}`;
}
```
- [ ] **Step 2: `searchContact`** — dedup read via the CRM search API (email exact, else firstname token):
```js
export async function searchContact({ email, name }) {
  const token = await withToken(); const t = await read();
  const filters = email ? [{ propertyName: "email", operator: "EQ", value: email }]
                        : [{ propertyName: "firstname", operator: "CONTAINS_TOKEN", value: (name || "").split(" ")[0] }];
  const r = await fetch(`${HUBSPOT.apiBase}/crm/v3/objects/contacts/search`, { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ filterGroups: [{ filters }], properties: ["email","firstname","lastname"], limit: 1 }) });
  if (!r.ok) throw new Error(`hubspot_search_${r.status}`);
  const hit = (await r.json()).results?.[0];
  return hit ? { id: hit.id, url: contactUrl(hit.id, t?.portalId) } : null;
}
```
- [ ] **Step 3: `createContact`** — map lead → contact properties (drop undefineds):
```js
export async function createContact(lead) {
  const token = await withToken(); const t = await read();
  const properties = Object.fromEntries(Object.entries({
    email: lead.email, firstname: lead.firstName, lastname: lead.lastName,
    jobtitle: lead.title, company: lead.company, website: lead.url }).filter(([, v]) => v));
  const r = await fetch(`${HUBSPOT.apiBase}/crm/v3/objects/contacts`, { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ properties }) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.message || `hubspot_create_${r.status}`);
  return { id: data.id, url: contactUrl(data.id, t?.portalId) };
}
```
- [ ] **Step 4: Verify** — `grep -E "^\s*(import |export )" src/lib/hubspot.js` (has both) → `node --check --input-type=module < src/lib/hubspot.js`.
- [ ] **Step 5: Commit** — `feat(hubspot): OAuth via proxy + withToken refresh + searchContact/createContact`.

### Task 7: `src/lib/salesforce.js` — PKCE OAuth + Lead query/create
**Files:** Create `src/lib/salesforce.js`.

**Interfaces:**
- `connect()`, `refresh()`, `withToken(): Promise<{token, instanceUrl}>`, `isConnected()`, `disconnect()`.
- `queryLead({email?, name?}): Promise<{id, url}|null>`, `createLead(lead): Promise<{id, url}>`.

- [ ] **Step 1: PKCE connect (no secret).** Sandbox toggle reads `settings.sfSandbox`; store `{accessToken, refreshToken, instanceUrl, issuedAt, accountLabel?}`:
```js
import { SALESFORCE, STORAGE, redirectUrl } from "./config.js";
import { launchFlow, genVerifier, genChallenge, genState } from "./oauth.js";
const KEY = STORAGE.salesforce;

async function loginHost() {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  return s.sfSandbox ? SALESFORCE.loginHostSandbox : SALESFORCE.loginHostProd;
}
async function read() { return (await chrome.storage.local.get(KEY))[KEY]; }
export async function isConnected() { return !!(await read())?.accessToken; }
export async function disconnect() { await chrome.storage.local.remove(KEY); }

export async function connect() {
  const host = await loginHost();
  const verifier = genVerifier(), challenge = await genChallenge(verifier), state = genState();
  const authUrl = `${host}/services/oauth2/authorize?response_type=code`
    + `&client_id=${encodeURIComponent(SALESFORCE.clientId)}&redirect_uri=${encodeURIComponent(redirectUrl())}`
    + `&scope=${encodeURIComponent(SALESFORCE.scopes)}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`;
  const { code } = await launchFlow({ authUrl, expectState: state });
  const form = new URLSearchParams({ grant_type: "authorization_code", code,
    client_id: SALESFORCE.clientId, redirect_uri: redirectUrl(), code_verifier: verifier }); // NO client_secret
  const r = await fetch(`${host}/services/oauth2/token`, { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
  const data = await r.json();
  if (!r.ok || !data.access_token) throw new Error(data.error_description || "Salesforce token exchange failed");
  await chrome.storage.local.set({ [KEY]: { accessToken: data.access_token, refreshToken: data.refresh_token,
    instanceUrl: (data.instance_url || "").replace(/\/$/, ""), issuedAt: Date.now(),
    accountLabel: instanceLabel(data.instance_url) } });
  return read();
}
function instanceLabel(u) { try { return new URL(u).host; } catch { return u; } }
```
- [ ] **Step 2: refresh + withToken.** SF has no fixed expiry field; refresh reactively on a 401 (see `apiFetch`) and proactively is optional. Public-client refresh sends no secret:
```js
export async function refresh() {
  const host = await loginHost(); const t = await read();
  if (!t?.refreshToken) throw new Error("not_connected");
  const form = new URLSearchParams({ grant_type: "refresh_token",
    client_id: SALESFORCE.clientId, refresh_token: t.refreshToken }); // NO secret for a public client (OPEN ITEM 3)
  const r = await fetch(`${host}/services/oauth2/token`, { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
  const data = await r.json();
  if (!r.ok || !data.access_token) { await disconnect(); const e = new Error("refresh_failed"); e.reconnect = "salesforce"; throw e; }
  await chrome.storage.local.set({ [KEY]: { ...t, accessToken: data.access_token,
    instanceUrl: (data.instance_url || t.instanceUrl).replace(/\/$/, ""), issuedAt: Date.now() } });
  return read();
}
export async function withToken() {
  const t = await read(); if (!t?.accessToken) throw new Error("not_connected");
  return { token: t.accessToken, instanceUrl: t.instanceUrl };
}
// Refresh-on-401 wrapper used by query/create.
async function apiFetch(path, init) {
  let { token, instanceUrl } = await withToken();
  let r = await fetch(`${instanceUrl}${path}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } });
  if (r.status === 401) { ({ token, instanceUrl } = { token: (await refresh()).accessToken, instanceUrl: (await read()).instanceUrl });
    r = await fetch(`${instanceUrl}${path}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } }); }
  return r;
}
function recordUrl(instanceUrl, id) { return `${instanceUrl}/lightning/r/Lead/${id}/view`; }
```
- [ ] **Step 3: `queryLead` (SOQL dedup).** Escape single quotes; email exact else Name LIKE:
```js
const soql = (v) => String(v).replace(/'/g, "\\'");
export async function queryLead({ email, name }) {
  const where = email ? `Email='${soql(email)}'` : `Name LIKE '%${soql(name)}%'`;
  const q = encodeURIComponent(`SELECT Id, Name FROM Lead WHERE ${where} LIMIT 1`);
  const r = await apiFetch(`/services/data/${SALESFORCE.apiVersion}/query?q=${q}`, { headers: {} });
  if (!r.ok) throw new Error(`sf_query_${r.status}`);
  const rec = (await r.json()).records?.[0]; const { instanceUrl } = await withToken();
  return rec ? { id: rec.Id, url: recordUrl(instanceUrl, rec.Id) } : null;
}
```
- [ ] **Step 4: `createLead`.** Required `LastName` + `Company`, fallback `"Unknown"`:
```js
export async function createLead(lead) {
  const body = Object.fromEntries(Object.entries({
    LastName: lead.lastName || lead.name || "Unknown", FirstName: lead.firstName || undefined,
    Company: lead.company || "Unknown", Title: lead.title || undefined, Email: lead.email || undefined,
    Website: lead.url || undefined, LeadSource: "Apex Sales" }).filter(([, v]) => v !== undefined));
  const r = await apiFetch(`/services/data/${SALESFORCE.apiVersion}/sobjects/Lead`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error((Array.isArray(data) ? data[0]?.message : data.message) || `sf_create_${r.status}`);
  const { instanceUrl } = await withToken();
  return { id: data.id, url: recordUrl(instanceUrl, data.id) };
}
```
- [ ] **Step 5: Verify** — `grep -E "^\s*(import |export )" src/lib/salesforce.js` → `node --check --input-type=module < src/lib/salesforce.js`.
- [ ] **Step 6: Commit** — `feat(salesforce): in-extension PKCE OAuth + refresh-on-401 + queryLead/createLead`.

### Task 8: `src/lib/gemini.js` — streaming chat over SSE
**Files:** Create `src/lib/gemini.js`; extend `src/lib/stream.js` with `parseSSE`.

**Interfaces:**
- `stream.js` adds `export async function* parseSSE(reader)` — yields raw `data:` payload strings from a `ReadableStream` reader (keeps the existing `parseFramed`/`FRAME_DELIM` exports intact).
- `gemini.js`: `streamChat({messages, context, model, key}): AsyncGenerator<string>` (yields text deltas), `class GeminiError extends Error` with `.kind` ∈ `"missing_key"|"api_error"`.

- [ ] **Step 1: `parseSSE` in stream.js.** Append (do not touch `parseFramed`):
```js
export async function* parseSSE(reader) {
  const dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf("\n\n")) >= 0) {
      const event = buf.slice(0, i); buf = buf.slice(i + 2);
      for (const line of event.split("\n")) if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        if (payload && payload !== "[DONE]") yield payload;
      }
    }
  }
}
```
- [ ] **Step 2: `gemini.js`.** Map roles (`assistant`→`model`), fold page-context into `systemInstruction`, stream `:streamGenerateContent?alt=sse`:
```js
import { GEMINI } from "./config.js";
import { parseSSE } from "./stream.js";
export class GeminiError extends Error { constructor(kind, detail) { super(kind); this.kind = kind; this.detail = detail; } }

function contextPreamble(ctx) {
  if (!ctx) return "";
  return `You are Apex Sales, a sales co-pilot inside a Chrome side panel.\nCurrent page:\n`
    + `- URL: ${ctx.url || "?"}\n- Title/author: ${ctx.author || ctx.title || "?"}\n`
    + `- Headline: ${ctx.headline || "-"}\n- Excerpt: ${(ctx.postText || "").slice(0, 1200)}`;
}

export async function* streamChat({ messages, context, model, key }) {
  if (!key) throw new GeminiError("missing_key");
  const modelId = model || GEMINI.defaultModel;
  const contents = messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
  const systemInstruction = context ? { parts: [{ text: contextPreamble(context) }] } : undefined;
  const url = `${GEMINI.base}/models/${modelId}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`;
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents, systemInstruction }) });
  if (!r.ok) { const e = await r.json().catch(() => ({})); throw new GeminiError("api_error", e?.error?.message || `HTTP ${r.status}`); }
  for await (const payload of parseSSE(r.body.getReader())) {
    let obj; try { obj = JSON.parse(payload); } catch { continue; }
    const text = obj.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    if (text) yield text;
  }
}
```
- [ ] **Step 3: Verify** — `grep -E "^\s*(import |export )" src/lib/gemini.js src/lib/stream.js` → `node --check --input-type=module < src/lib/gemini.js` and `< src/lib/stream.js`.
- [ ] **Step 4: Commit** — `feat(gemini): streamGenerateContent SSE streaming + shared parseSSE helper`.

---

## PHASE C — Capture

### Task 9: `src/lib/leadstore.js` — captured-leads CRUD + per-CRM sync status
**Files:** Create `src/lib/leadstore.js`.

**Interfaces:**
- `all()`, `byId(id)`, `upsert(lead)`, `setSync(id, provider, status)`, `remove(id)`, `newId()`.
- Lead shape per spec §5: `{id, name, firstName, lastName, title, company, url, email?, capturedAt, source, syncStatus:{hubspot:{state,id?,error?,url?}, salesforce:{…}}}`.

- [ ] **Step 1: Write the module** over `STORAGE.capturedLeads`:
```js
import { STORAGE } from "./config.js";
const KEY = STORAGE.capturedLeads;
export async function all() { return (await chrome.storage.local.get(KEY))[KEY] || []; }
export async function byId(id) { return (await all()).find((l) => l.id === id) || null; }
export async function upsert(lead) {
  const list = await all(); const i = list.findIndex((l) => l.id === lead.id);
  if (i >= 0) list[i] = { ...list[i], ...lead }; else list.unshift(lead);
  await chrome.storage.local.set({ [KEY]: list }); return lead;
}
export async function setSync(id, provider, status) {
  const list = await all(); const l = list.find((x) => x.id === id); if (!l) return;
  l.syncStatus = { ...(l.syncStatus || {}), [provider]: status };
  await chrome.storage.local.set({ [KEY]: list });
}
export async function remove(id) {
  await chrome.storage.local.set({ [KEY]: (await all()).filter((l) => l.id !== id) });
}
export function newId() { return `lead_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`; }
```
- [ ] **Step 2: Verify** — `node --check --input-type=module < src/lib/leadstore.js`.
- [ ] **Step 3: Commit** — `feat(leadstore): captured-leads CRUD with per-CRM syncStatus`.

### Task 10: `src/lib/capture-crm.js` — scrape → dedup → create pipeline
**Files:** Create `src/lib/capture-crm.js`.

**Interfaces:**
- `captureFromTab(tabId): Promise<lead>` — scrape the active tab into a person, then `captureLead`.
- `captureLead(person): Promise<lead>` — upsert to `leadstore`, sync to each connected provider (dedup then create), toast + first-lead confetti.
- `personFromContext(ctx): person` — maps scraper `{author, headline, company, url, email?}` → `{name, firstName, lastName, title, company, url, email}`.

- [ ] **Step 1: Scrape via existing content scripts.** Inject `src/lib/page-context.js` (classic) via `chrome.scripting.executeScript` to read `{url, title, author, headline, postText}`; map to a person (`extract.js` heuristics stay for Harvest's multi-post path):
```js
import * as hubspot from "./hubspot.js";
import * as salesforce from "./salesforce.js";
import * as leadstore from "./leadstore.js";
import { burst } from "./confetti.js";
import { STORAGE } from "./config.js";

export function personFromContext(ctx) {
  const name = (ctx.author || ctx.title || "").trim();
  const [firstName, ...rest] = name.split(/\s+/);
  return { name, firstName: firstName || "", lastName: rest.join(" "),
    title: ctx.headline || "", company: ctx.company || "", url: ctx.url || "", email: ctx.email || "" };
}
async function scrapePerson(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId },
    files: ["src/lib/page-context.js"] }); // classic script returns the context object
  return personFromContext(result || {});
}
export async function captureFromTab(tabId) {
  const person = await scrapePerson(tabId);
  if (!person?.name) throw new Error("no_person");
  return captureLead(person);
}
```
- [ ] **Step 2: `captureLead` + per-provider sync.** Non-blocking across providers; dedup → duplicate state, else create → synced/failed:
```js
async function syncProvider(name, api, lead, toastFn) {
  if (!(await api.isConnected())) return;
  await leadstore.setSync(lead.id, name, { state: "pending" });
  try {
    const dup = name === "hubspot" ? await api.searchContact({ email: lead.email, name: lead.name })
                                   : await api.queryLead({ email: lead.email, name: lead.name });
    if (dup) { await leadstore.setSync(lead.id, name, { state: "duplicate", id: dup.id, url: dup.url }); return; }
    const created = name === "hubspot" ? await api.createContact(lead) : await api.createLead(lead);
    await leadstore.setSync(lead.id, name, { state: "synced", id: created.id, url: created.url });
  } catch (e) {
    if (e.reconnect) toastFn?.(`${name} session expired — reconnect`, "warn");
    await leadstore.setSync(lead.id, name, { state: "failed", error: String(e.message || e) });
  }
}
export async function captureLead(person, { toast, showView } = {}) {
  const anyConnected = (await hubspot.isConnected()) || (await salesforce.isConnected());
  if (!anyConnected) { toast?.("Connect HubSpot or Salesforce first", "warn"); showView?.("settings"); throw new Error("not_connected"); }
  const lead = { id: leadstore.newId(), ...person, capturedAt: Date.now(), source: person.source || "capture", syncStatus: {} };
  await leadstore.upsert(lead);
  await Promise.all([ syncProvider("hubspot", hubspot, lead, toast), syncProvider("salesforce", salesforce, lead, toast) ]);
  await firstLeadConfetti(lead, toast);
  return leadstore.byId(lead.id);
}
```
- [ ] **Step 3: First-lead confetti + toast.** One-time per `STORAGE.confettiShown` guard, reusing `confetti.burst`; otherwise a "Saved" toast (design-spec §6):
```js
async function firstLeadConfetti(lead, toast) {
  const { [STORAGE.confettiShown]: shown } = await chrome.storage.local.get(STORAGE.confettiShown);
  if (!shown) { await chrome.storage.local.set({ [STORAGE.confettiShown]: true }); burst(); }
  toast?.(`${lead.name} added to your Leads`, "ok");
}
```
- [ ] **Step 4: Verify** — `grep -E "^\s*(import |export )" src/lib/capture-crm.js` → `node --check --input-type=module < src/lib/capture-crm.js`. Confirm `page-context.js` stays classic (`grep -E "^\s*(import |export )" src/lib/page-context.js` → empty; check with `node --check src/lib/page-context.js`).
- [ ] **Step 5: Commit** — `feat(capture): scrape→dedup→create pipeline writing to HubSpot + Salesforce with confetti`.

---

## PHASE D — Views

### Task 11: `src/views/settings.js` — connect cards + Gemini key + Advanced
**Files:** Modify `src/views/settings.js` (replace the SalesOS URL/key form).

**Interfaces:** keeps the view contract `mount(rootEl)` + `onShow()` + `injectStyles()` (guarded by `stylesInjected`) + `els` cache. Imports `{ toast, setConn, showView }` from `../panel.js`, `* as hubspot`, `* as salesforce` from `../lib/*`, `STORAGE` from `../lib/config.js`.

- [ ] **Step 1: DOM.** Rebuild `mount()`'s `innerHTML` to: an **Integrations** section with a HubSpot card (`#ccHub`) and a Salesforce card (`#ccSf`) — each `.cc` with `.cc-icon` (brand chip: HubSpot `#FF7A59` sprocket, Salesforce `#00A1E0` cloud), `.cc-title`, `.cc-sub`, and a right-side `.cc-control` slot; a **Gemini** section with `#svGeminiKey` (`.input`, `type="password"`, placeholder `AIza…`) + eye toggle + Save; an **Advanced** `<details>` with a sandbox toggle (`#svSfSandbox`) and a proxy-origin override (`#svProxy`, mono `.input`). Copy verbatim from design-spec §2.3 / §4.2 (idle sub "Syncs to Contacts" / "Creates Leads"; connected sub unchanged; `aria-label="Disconnect HubSpot"` etc.).
- [ ] **Step 2: `connectCard` state machine (idle→connecting→connected→error).** One factory drives both cards; on success `onChange()` refreshes the header dot; error state is a real design-spec §8 state (design only drew happy path):
```js
function connectCard({ el, api, name, copy, onChange }) {
  const sub = el.querySelector(".cc-sub"), ctrl = el.querySelector(".cc-control");
  function render(state, detail) {
    if (state === "idle")       { sub.textContent = copy.idle; ctrl.innerHTML = `<button class="btn btn-ghost cc-connect">Connect</button>`; }
    if (state === "connecting") { sub.textContent = "Authorizing…"; ctrl.innerHTML = `<span class="cc-spin"></span><span class="cc-dim">Connecting…</span>`; }
    if (state === "connected")  { sub.textContent = copy.connected; ctrl.innerHTML =
        `<span class="chip live">✓ Connected</span><button class="btn-icon cc-disconnect" aria-label="Disconnect ${name}">⛓</button>`; }
    if (state === "error")      { sub.textContent = "Couldn't connect — try again"; sub.classList.add("cc-err");
        ctrl.innerHTML = `<button class="btn btn-ghost cc-connect">Retry</button>`; }
    wire();
  }
  function wire() {
    ctrl.querySelector(".cc-connect")?.addEventListener("click", async () => {
      render("connecting");
      try { await api.connect(); render("connected"); onChange?.(); }
      catch (e) { render(e.kind === "cancelled" ? "idle" : "error", e); } // deny/timeout/failed → error; cancel → idle
    });
    ctrl.querySelector(".cc-disconnect")?.addEventListener("click", async () => { await api.disconnect(); render("idle"); onChange?.(); });
  }
  api.isConnected().then((c) => render(c ? "connected" : "idle"));
}
```
- [ ] **Step 3: Gemini key + Advanced persistence.** Save `geminiKey` to `STORAGE.geminiKey`; eye toggle mirrors the old `#svShowKey` pattern; sandbox/proxy write into `STORAGE.settings` (`{sfSandbox, proxyOrigin, geminiModel}`); reconnect Salesforce is required after toggling sandbox — show an inline hint.
- [ ] **Step 4: Wire in `mount`/`onShow`.** In `mount`: instantiate both `connectCard`s with the copy table + `onChange: () => refreshConn()` (recomputes header dot from `hubspot.isConnected()||salesforce.isConnected()`); wire the Gemini save + Advanced. In `onShow`: repopulate the Gemini key field + Advanced values from storage.
- [ ] **Step 5: Styles.** Extend the scoped `.sv-*` block (keep the `stylesInjected` guard) with `.cc`, `.cc-icon`, `.cc-control`, `.cc-spin` (indigo-top spinner, `apexSpin`), `.cc-err` (red), matching design-spec §1 densities.
- [ ] **Step 6: Verify** — `node --check --input-type=module < src/views/settings.js`.
- [ ] **Step 7: Controller live pass.** Load unpacked, open Settings: click **Connect** on HubSpot → real `launchWebAuthFlow` consent → **✓ Connected**; cancel the consent → returns to **idle** (not stuck); connect Salesforce; paste a Gemini key + Save; toggle sandbox and confirm SF reconnect hint.
- [ ] **Step 8: Commit** — `feat(settings): HubSpot/Salesforce connect cards + Gemini key + Advanced (sandbox/proxy)`.

### Task 12: `src/panel.js` — two-provider connection state, drop SalesOS getCfg
**Files:** Modify `src/panel.js`.

**Interfaces:** keeps exporting `toast`, `setConn`, `showReconnect`, `hideReconnect`, `showView`; **removes** `getCfg`. Adds `refreshConn()` (exported) that derives the header dot from the two providers.

- [ ] **Step 1: Remove SalesOS config.** Delete `getCfg()` and the `salesUrl`/`ingestKey`-based dot derivation. Update the `chrome.storage.onChanged` listener to re-derive the dot when `STORAGE.hubspot`/`STORAGE.salesforce` change.
- [ ] **Step 2: `refreshConn()`.** `const connected = (await hubspot.isConnected()) || (await salesforce.isConnected()); setConn(connected ? "ok" : "err", connected ? "Connected" : "Not connected");` — the green pulsing dot when either provider is live (design-spec §6). Call it in `init()` and export it for Settings' `onChange`.
- [ ] **Step 3: Reconnect banner routing.** Keep `#reconnectBtn` → `hideReconnect()` + `showView("settings")`. Update the banner copy to session language (design-spec §4.3 ambiguity 5): `"{HubSpot|Salesforce} session expired — reconnect"` (Task 17 fires it from refresh failures).
- [ ] **Step 4: Verify** — `node --check --input-type=module < src/panel.js`; `grep -n "getCfg" src/**/*.js` returns nothing left un-migrated (views migrated in their own tasks).
- [ ] **Step 5: Commit** — `refactor(panel): two-provider connection dot + reconnect routing, drop SalesOS getCfg`.

### Task 13: `src/views/chat.js` — Gemini streaming, slash-commands, context chip, action cards
**Files:** Modify `src/views/chat.js` (replace `/api/capture/chat` wiring).

**Interfaces:** view contract preserved. Imports `streamChat`, `GeminiError` from `../lib/gemini.js`, `captureLead`/`personFromContext` from `../lib/capture-crm.js`, `{ toast, showView }` from `../panel.js`, `STORAGE`/`geminiModel` from `../lib/config.js`.

- [ ] **Step 1: Empty states.** If no `geminiKey` in storage → render the "add your Gemini key in Settings" empty state with a button → `showView("settings")` (spec §8). Else render the design-spec §5 Chat empty state ("Good afternoon, {name}" + 3 suggestion cards + persistent context chip).
- [ ] **Step 2: Page-context chip.** On `onShow()` and tab change, inject `page-context.js` (as in Task 10) to fill the chip (`linkedin.com · Sarah Chen · post`) and stash the context object for the request. Chip is dismissable (clears context).
- [ ] **Step 3: Send + stream.** On send: append a `me` bubble, open an `ai` bubble with the `apexType` typing indicator, then consume `streamChat({messages: thread, context, model: await geminiModel(), key})` — appending each yielded delta into the bubble. `GeminiError.kind === "missing_key"` → route to the empty state; `"api_error"` → an error bubble with `.detail`. Persist the thread to `STORAGE.chatThread` (retain the existing cap-to-40 pattern).
- [ ] **Step 4: Slash-command palette.** `/` at input start opens the design-spec §5 palette (5 rows). Routing: `/add-lead` → `captureLead(personFromContext(context), { toast, showView })` then render a **lead action card** (View in Leads / Copy); `/summarize`, `/outreach`, `/find` → templated Gemini prompts injected into the thread. Render slash "me" bubbles as the dark mono pill (design-spec §5).
- [ ] **Step 5: Action cards.** Inline lead/draft cards per design-spec §5: lead card → **"View in Leads"** (`showView("leads")`) / **"Copy message"**; draft card → **"Open in email"** (`mailto:`) / **"Copy"**.
- [ ] **Step 6: Verify** — `node --check --input-type=module < src/views/chat.js`.
- [ ] **Step 7: Controller live pass.** With a real Gemini key: type a question → tokens stream into the bubble; open the slash palette; run `/summarize` on a LinkedIn post (context chip reflects the page); run `/add-lead` → lead appears in Leads.
- [ ] **Step 8: Commit** — `feat(chat): Gemini streaming co-pilot with slash-commands, page context, action cards`.

### Task 14: `src/views/harvest.js` — scrape/run → capture-crm, progress, segmented control
**Files:** Modify `src/views/harvest.js` (replace SalesOS mission/search creation).

**Interfaces:** view contract preserved. Reuses `src/navigator.js` (`runAutonomous`) + `src/lib/targets.js` for multi-target runs, but each captured post routes through `captureLead` (not `/api/capture`). Drops `selectedSearchId`/mission concepts.

- [ ] **Step 1: Capture-this-page.** Primary action **"Capture this page"** → `captureFromTab(activeTabId)` (Task 10) → progress toast + push into Leads. Non-connected → prompt to connect (spec §8).
- [ ] **Step 2: Segmented platform control + targets.** Keep the design-spec §5 segmented **Public / LinkedIn / Facebook** control and GOAL/KEYWORDS fields; keep draft persistence under `STORAGE.draft`. Build target URLs via `targets.buildTargetUrls` (unchanged).
- [ ] **Step 3: Run targets → capture.** Replace `createSearch`/`RUN_AUTONOMOUS`-to-SalesOS with a local run loop: for each target, navigate + scrape (reuse `navigator.js`/`content.js`), map posts→people, and `captureLead` each. Surface run progress from a local `runStatus`-shaped object (green fill + `apexScan` light-scan, "Target N/M matched", "N stored", CRM sync footnote picking the connected provider(s)) per design-spec §5 Harvest. Pause/Resume retained.
- [ ] **Step 4: Recent list.** Render recent captured batches grouped by run (from `leadstore.all()` grouped by `source`/day), matching design-spec §5 "Recent".
- [ ] **Step 5: Verify** — `node --check --input-type=module < src/views/harvest.js`. Confirm no `/api/capture` fetch remains (`grep -n "api/capture" src/views/harvest.js` empty).
- [ ] **Step 6: Controller live pass.** On a LinkedIn feed: **Capture this page** creates a lead + CRM records; run a small target set and watch structured progress; confirm records land in HubSpot + Salesforce.
- [ ] **Step 7: Commit** — `feat(harvest): CRM-direct capture + target runs with segmented control and run progress`.

### Task 15: `src/views/leads.js` — leadstore list, per-CRM badges, Open-in-CRM, actions
**Files:** Modify `src/views/leads.js` (replace `/api/capture/leads` fetch with `leadstore`).

**Interfaces:** view contract preserved. Imports `* as leadstore`, `{ showView, toast }`, `STORAGE`.

- [ ] **Step 1: Load from leadstore.** Replace `loadLeads()`'s `GET /api/capture/leads` with `leadstore.all()`, filtered by `STORAGE.dismissedLeads`. Keep the **Refresh** button → 1.3s skeleton state (design-spec §5) + `apexShimmer` rows.
- [ ] **Step 2: Row + per-CRM sync badges.** Each row: score ring + name + status chip + title·company + relative time. Add **per-CRM sync badges** driven by `lead.syncStatus`: HubSpot/Salesforce tonal chips — `synced` (green ✓), `duplicate` ("In CRM"), `pending` (spinner), `failed` (red ✗ + retry). Never color alone (icon+shape per design-spec §1).
- [ ] **Step 3: Row actions (hover flyout).** Per design-spec §5: **Open in CRM ↗** (opens `syncStatus.{provider}.url` in a new tab), **Ask AI** (stash `chatPrefill` + `showView("chat")`), **Dismiss ×** (local `dismissedLeads`), plus **Retry** on failed providers (re-run `captureLead` sync for that provider). Empty state after all dismissed: "All caught up — no leads left in this view."
- [ ] **Step 4: Grouping.** "This run" over "Earlier" section dividers (design-spec §5), grouped by `capturedAt` recency.
- [ ] **Step 5: Verify** — `node --check --input-type=module < src/views/leads.js`. Confirm no SalesOS fetch remains.
- [ ] **Step 6: Controller live pass.** Capture two leads; confirm rings/grouping/badges render; **Open in CRM** deep-links to the real HubSpot Contact + Salesforce Lead; **Ask AI** hands off to Chat; **Dismiss** hides locally.
- [ ] **Step 7: Commit** — `feat(leads): leadstore list with per-CRM sync badges, Open-in-CRM, Ask-AI, dismiss, grouping`.

### Task 16: `src/onboarding.{html,js}` + `src/popup.{html,js}` — 4-step wizard + slim launcher
**Files:** Modify `src/onboarding.html`, `src/onboarding.js`, `src/popup.html`, `src/popup.js`.

**Interfaces:** onboarding is the standalone options page (no view contract). Imports `* as hubspot`, `* as salesforce` from `../lib/*`, `STORAGE`.

- [ ] **Step 1: 4-step wizard scaffold.** Rebuild the left-rail + right-content two-pane layout (design-spec §3): steps **1 Welcome → 2 Connect (HubSpot / Salesforce + Gemini) → 3 Test → 4 Pin**, progress bar `step/4`, `max-width:820px` collapse. Reuse the design-spec §3 copy (retarget the left rail headline from "SalesOS" to "your CRMs"; drop the "keys stored locally" footnote's SalesOS framing — Gemini key IS stored locally, so keep a corrected "Your Gemini key stays in this browser, never on our servers").
- [ ] **Step 2: Step 2 — connect.** Reuse the Task 11 `connectCard` pattern for HubSpot + Salesforce (idle→connecting→connected→error) at onboarding density (larger buttons, "Disconnect" text button); add the Gemini key field + Save. Copy from design-spec §4.2 onboarding column (idle "Push new leads to Contacts" / "Create leads in your org"; connected "New leads sync to Contacts" / "New leads become Leads").
- [ ] **Step 3: Step 3 — test.** A **"Test"** action per connected provider: HubSpot → `searchContact({name:"test"})` returns without throwing (proves token works) → "✓ Reachable"; Salesforce → `queryLead({name:"test"})` likewise. Gemini → a 1-token `streamChat` probe. Show green result chips; re-test button.
- [ ] **Step 4: Step 4 — pin.** Keep the design-spec §3 pin mock; **Finish** routes to the panel Chat view (open the side panel / close the tab).
- [ ] **Step 5: Slim popup.** Update `popup.html`/`popup.js` to the launcher with **two provider dots** (HubSpot + Salesforce, green when `isConnected()`), the logo, and **"Open Apex Sales"** → `chrome.sidePanel.open({tabId})` (fallback → options page). Drop the SalesOS URL/stats.
- [ ] **Step 6: Verify** — `node --check --input-type=module < src/onboarding.js` and `< src/popup.js`; JSON is untouched; confirm no `salesUrl`/`ingestKey` references remain (`grep -rn "salesUrl\|ingestKey" src/`).
- [ ] **Step 7: Controller live pass.** Fresh install opens onboarding; walk all 4 steps (connect at least one CRM + Gemini, test passes, finish → panel Chat); popup shows two dots reflecting real connection state.
- [ ] **Step 8: Commit** — `feat(onboarding): 4-step CRM+Gemini wizard + slim two-dot launcher popup`.

---

## PHASE E — Polish

### Task 17: Error/reconnect states, dark-mode pass, delight + full live pass
**Files:** Modify `src/panel.js`, all `src/views/*.js`, `src/shared.css`, `src/lib/hubspot.js` / `salesforce.js` (already throw `.reconnect`).

- [ ] **Step 1: Reconnect on refresh failure.** Add a shared `handleReconnect(provider)` in `panel.js`: when any `withToken`/`refresh` rejects with `.reconnect` (thrown by Task 6/7), clear that provider's tokens, set the header dot red (static, non-pulsing), and `showReconnect("{Provider} session expired — reconnect")` → routes to Settings (spec §8, design-spec §6 banner). Wrap CRM calls in views/capture so the error surfaces here rather than as a silent failure.
- [ ] **Step 2: Per-provider capture failure + dedup states.** Confirm the Leads badges (Task 15) render `failed` (retry) and `duplicate` ("already in CRM" + link) states, and that one provider failing never blocks the other (Task 10 uses `Promise.all` of independent `syncProvider`s). Missing-key Chat + Gemini API error bubbles (Task 13) and not-connected capture prompt (Task 10/14) are the remaining spec §8 states — verify each renders.
- [ ] **Step 3: Dark-mode pass.** Add a theme toggle that stamps `data-theme` on the `.apex` root (default follows `prefers-color-scheme`); walk every view in dark and fix any hardcoded colors to tokens. Verify brand chips (HubSpot `#FF7A59`, Salesforce `#00A1E0`) and accent yellow stay fixed across themes (design-spec §7).
- [ ] **Step 4: Delight.** Confirm first-lead confetti (Task 10) fires once per `confettiShown`; connection-success toasts (design-spec §4.2 copy: "{Provider} connected"); keyboard hints on action rows; honor `prefers-reduced-motion` (Task 4 media block). Confirm the two-spot accent rule holds per view (active-rail bar + primary button only).
- [ ] **Step 5: Verify (syntax).** `node --check --input-type=module` on every changed `.js`; `node -e "JSON.parse(require('fs').readFileSync('manifest.json','utf8'))"`.
- [ ] **Step 6: Full controller live pass (spec §10).** Load unpacked → connect **both** HubSpot + Salesforce (including cancel/deny → idle, not stuck); paste Gemini key. Capture a page → **verify a real HubSpot Contact + Salesforce Lead** were created; re-capture the same person → **dedup** shows "already in CRM" (no duplicate). Chat streams from Gemini with page context + a working `/add-lead`. Disconnect a provider (instant, no confirm). Force a token refresh (or corrupt the stored token) → transparent refresh on success; on refresh failure → red dot + reconnect banner → Settings. Toggle light/dark and `prefers-reduced-motion`.
- [ ] **Step 7: Commit** — `feat(polish): reconnect/error states, dark-mode pass, delight + full live-verify`.

---

## Definition of Done
- Fresh install → onboarding → **Connect HubSpot** and **Connect Salesforce** each complete a real OAuth round-trip; cards reflect true state; disconnect works; tokens auto-refresh; cancel/deny/timeout give real error states, never stuck spinners.
- Capture on any page extracts a person and creates a HubSpot **Contact** + Salesforce **Lead**; dedup prevents duplicates; Leads lists per-CRM sync status + Open-in-CRM.
- Chat streams real Gemini answers with the user's key; slash-commands + page-context work; missing-key/API-error states render.
- The proxy holds the only secret, passes its `wrangler dev` smoke test (HubSpot 4xx passthrough + CORS preflight to the ext origin), and never logs tokens.
- Every extension `.js` passes `node --check`; manifest JSON-validates; controller live-verifies OAuth + capture + chat + refresh/reconnect; light/dark + reduced-motion honored.
- SalesOS data layer fully stripped; scrapers + panel shell + design system reused; `manifest.json` at `0.3.0`.
