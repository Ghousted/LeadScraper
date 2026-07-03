# Apex Sales — Setup & Go-Live Guide

The extension is fully built and statically verified. To make it work **live**, you
supply 5 pieces of real configuration ("OPEN ITEMs"), deploy the tiny token proxy,
and run the verification checklist. Nothing below requires a build step.

---

## The 5 OPEN ITEMs (what you provide)

| # | What | Where it goes |
|---|------|---------------|
| 1 | Deployed proxy origin | `src/lib/config.js:2` `PROXY_ORIGIN` (or Settings → Advanced → Proxy origin) |
| 2 | HubSpot public **client id** | `src/lib/config.js:5` `HUBSPOT.clientId` |
| 3 | Salesforce connected-app **consumer key** | `src/lib/config.js:12` `SALESFORCE.clientId` |
| 4 | Extension ID → OAuth **redirect URIs** | HubSpot app + Salesforce app + proxy `ALLOWED_ORIGIN` (see step 5) |
| 5 | Gemini **model id** | `src/lib/config.js:20` `GEMINI.defaultModel` — default `gemini-2.0-flash` is fine as-is |

Your **Gemini API key** is *not* a config edit — you paste it into Onboarding (or
Settings → Gemini) at runtime; it's stored locally and only sent to Google.

---

## Step 1 — Load unpacked to learn the extension ID

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select the
   repo root (the folder with `manifest.json`).
2. Note the **extension ID** shown on the card. Your OAuth **redirect URI** is:
   ```
   https://<extension-id>.chromiumapp.org/
   ```
   and the **extension origin** (for the proxy) is:
   ```
   chrome-extension://<extension-id>
   ```
   The ID stays stable for the same unpacked folder across reloads. (For a permanently
   fixed ID, add a `"key"` to `manifest.json` — optional for dev.)

## Step 2 — Deploy the proxy (Cloudflare Worker)

The proxy exists only because HubSpot requires a client secret (Salesforce uses PKCE
in-extension and needs no proxy). It holds the secret and does `code→token` + `refresh`.

```bash
cd proxy
npx wrangler login
npx wrangler secret put HUBSPOT_CLIENT_ID       # paste your HubSpot app client id
npx wrangler secret put HUBSPOT_CLIENT_SECRET    # paste your HubSpot app client secret
# set the allowed extension origin (from Step 1) in wrangler.toml [vars] ALLOWED_ORIGIN,
# e.g. ALLOWED_ORIGIN = "chrome-extension://<extension-id>"
npx wrangler deploy
```
Copy the deployed `https://<name>.<subdomain>.workers.dev` origin → **OPEN ITEM 1**.
See `proxy/README.md` for the post-deploy smoke test (token 4xx passthrough + CORS).

## Step 3 — Create the HubSpot app (OPEN ITEM 2 + 4)

1. HubSpot developer account → **Create app** (private/public dev app).
2. **Auth** tab: set the redirect URL to `https://<extension-id>.chromiumapp.org/`.
3. Scopes: `crm.objects.contacts.read`, `crm.objects.contacts.write`, `oauth`
   (must match `HUBSPOT.scopes` in `config.js:7`).
4. Copy the **Client ID** → `config.js:5`. Copy the **Client secret** → the proxy secret (Step 2).

## Step 4 — Create the Salesforce Connected App (OPEN ITEM 3 + 4)

1. Setup → **App Manager** → **New Connected App** → enable OAuth.
2. Callback URL: `https://<extension-id>.chromiumapp.org/`.
3. Enable **PKCE**, and **"Require Proof Key for Code Exchange"**; it's a public client —
   do NOT require a client secret. Scopes: `api`, `refresh_token` (match `SALESFORCE.scopes`).
4. Copy the **Consumer Key** → `config.js:12`. (No secret is stored anywhere.)
5. Sandbox testing? Toggle Settings → Advanced → "Use Salesforce sandbox" (uses `test.salesforce.com`).

## Step 5 — Fill config + reload

Edit `src/lib/config.js`: line 2 (proxy origin), line 5 (HubSpot client id), line 12
(Salesforce consumer key). Then reload the extension at `chrome://extensions`.

---

## Live verification checklist (Task 17, Step 6)

- [ ] Fresh install opens **Onboarding** → **Connect HubSpot** and **Connect Salesforce**
      each complete a real OAuth round-trip; cards show connected state. Cancel/deny returns
      to idle (no stuck spinner).
- [ ] Paste your **Gemini key**; the Test step shows all three green.
- [ ] Open a LinkedIn/profile page → **Capture** → verify a real **HubSpot Contact** and
      **Salesforce Lead** were created; the Leads view shows per-CRM **synced** badges +
      **Open in CRM** links.
- [ ] Re-capture the same person → **dedup**: badges show **"In CRM"** (duplicate), no
      second record created.
- [ ] **Chat** streams a real Gemini answer grounded in the page context; `/add-lead` works.
- [ ] **Disconnect** a provider (instant, no confirm). Reconnect works.
- [ ] Corrupt/expire a stored token → next CRM call transparently refreshes on success; on
      refresh failure → **red dot + "session expired — reconnect"** banner → Settings.
- [ ] Toggle Settings → Appearance **Auto / Light / Dark**; verify light + dark render and
      `prefers-reduced-motion` is honored.

---

## What's already guaranteed (no action needed)

- Every extension `.js` passes `node --check`; `manifest.json` validates; the cross-file
  ESM import graph fully resolves.
- The SalesOS data layer is completely removed; scrapers, panel shell, and the design
  system are reused. `manifest.json` is at `0.3.0`.
- The proxy is the only place a secret lives, and it never logs tokens.
