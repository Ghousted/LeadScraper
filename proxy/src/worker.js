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

    let data, status;
    try {
      const r = await fetch(HUBSPOT_TOKEN_URL, { method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
      data = await r.json().catch(() => ({ error: "upstream_parse" }));
      status = r.ok ? 200 : r.status; // 4xx passthrough; never log `data` (tokens)
    } catch {
      return json({ error: "upstream_unreachable" }, 502, cors); // network/DNS fail → CORS'd error, not opaque
    }
    return json(data, status, cors);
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
