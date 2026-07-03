# apex-proxy — HubSpot token-exchange Worker

Tiny Cloudflare Worker that holds the HubSpot **client secret** and does exactly two things:

- `POST /hubspot/token` — exchange an OAuth `code` for tokens (`grant_type=authorization_code`).
- `POST /hubspot/refresh` — refresh an access token (`grant_type=refresh_token`).

Nothing else lives here. The extension never sees `HUBSPOT_CLIENT_SECRET`; it only talks to this
Worker, which forwards to `https://api.hubapi.com/oauth/v1/token` and passes the response straight
back (including HubSpot's 4xx error bodies, unmodified).

## Prerequisites

```sh
npm i -g wrangler
wrangler login
```

## Configure

1. **Secret** (never committed, never put in `wrangler.toml`):

   ```sh
   cd proxy
   wrangler secret put HUBSPOT_CLIENT_SECRET
   ```

   Paste the HubSpot app's client secret when prompted. This is stored encrypted in Cloudflare, not
   in the repo.

2. **Non-secret vars** — edit `wrangler.toml` → `[vars]`:
   - `HUBSPOT_CLIENT_ID` — the HubSpot app's public client id (OPEN ITEM 2).
   - `ALLOWED_ORIGIN` — comma-separated `chrome-extension://<id>` origin(s) allowed to call this
     Worker. Include both the dev (unpacked, unstable id unless you pin a `key` in `manifest.json`)
     and the published (Web Store) extension ids (OPEN ITEM 4). Example:
     `ALLOWED_ORIGIN = "chrome-extension://devidhere,chrome-extension://storeidhere"`

## Deploy

```sh
cd proxy
wrangler deploy
```

Wrangler prints the deployed Worker origin, e.g. `https://apex-proxy.<subdomain>.workers.dev`.
Copy that origin into:

- `src/lib/config.js` → `PROXY_ORIGIN` (replaces the `OPEN ITEM 1` placeholder).
- `manifest.json` → `host_permissions` (replace the placeholder
  `https://apex-proxy.example.workers.dev/*` entry with the real deployed origin, keeping the
  `/*` suffix).

## Extensibility — Salesforce mirror (conditional)

Salesforce connected apps *can* be configured as public clients (PKCE, no secret) — see OPEN ITEM 3
in the extension's config. **If** that investigation concludes Salesforce also requires a
confidential client secret, mirror this Worker's shape with a `/salesforce/token` (and
`/salesforce/refresh`) route: same request/response contract, same CORS gate, secret held in
`SALESFORCE_CLIENT_SECRET` (a new Worker secret), forwarding to Salesforce's token endpoint
(`https://login.salesforce.com/services/oauth2/token` or the sandbox host) instead of HubSpot's.
Do not add this route speculatively — only if OPEN ITEM 3 forces it.

## Security invariants

- `HUBSPOT_CLIENT_ID` and `HUBSPOT_CLIENT_SECRET` come from Worker env/secret bindings only. The
  secret is never hardcoded in `worker.js` or `wrangler.toml`, and is set out-of-band via
  `wrangler secret put`.
- CORS is locked to `ALLOWED_ORIGIN` (the extension's `chrome-extension://<id>` origin(s)) — no
  wildcard `*`. Every response (including error responses) carries the same CORS headers so the
  extension can read error bodies too.
- `OPTIONS` preflight is answered directly (`204`, no body) with the same CORS headers.
- The Worker never logs the incoming `code`, `refresh_token`, or the upstream HubSpot response
  (which contains `access_token`/`refresh_token`). There is no `console.log` anywhere in
  `worker.js`.
- Only `POST /hubspot/token` and `POST /hubspot/refresh` are handled; every other method/path
  returns a JSON error (`405`/`404`) with no upstream call made.

## Verify (syntax, local)

```sh
node --check --input-type=module < proxy/src/worker.js
```

(Classic ESM Worker module — no Node-specific APIs, `--check` only parses, it doesn't execute.)

## Verify after deploy (deferred — needs `wrangler dev`/deploy + a real HubSpot app)

This is a **live pass**, not run as part of this task — it needs a real HubSpot app's client
id/secret and either a local `wrangler dev` session or an actual deploy. Steps for whoever runs it:

1. Create `proxy/.dev.vars` (gitignored) with a throwaway/dev HubSpot app's credentials:

   ```
   HUBSPOT_CLIENT_ID=<dev client id>
   HUBSPOT_CLIENT_SECRET=<dev client secret>
   ```

2. Start the Worker locally:

   ```sh
   cd proxy
   wrangler dev
   ```

3. Token exchange passthrough — expect a HubSpot **4xx** JSON body (proves the Worker correctly
   forwards to HubSpot's token endpoint; a dummy `code` will always be rejected upstream):

   ```sh
   curl -s -X POST localhost:8787/hubspot/token \
     -H 'content-type: application/json' \
     -d '{"code":"dummy","redirect_uri":"https://x.chromiumapp.org/"}'
   ```

4. CORS preflight — expect `204` with `Access-Control-Allow-Origin` echoing the extension origin:

   ```sh
   curl -si -X OPTIONS localhost:8787/hubspot/token \
     -H 'Origin: chrome-extension://<dev-ext-id>'
   ```

5. Confirm no token, code, or secret value appears anywhere in the `wrangler dev` terminal output.

Repeat steps 3–5 against the deployed URL after `wrangler deploy` to confirm production behaves the
same way.
