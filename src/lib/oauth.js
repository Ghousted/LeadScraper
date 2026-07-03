// src/lib/oauth.js — PKCE helpers + chrome.identity.launchWebAuthFlow wrapper.

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function genVerifier() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function genChallenge(verifier) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(d));
}

export function genState() {
  return b64url(crypto.getRandomValues(new Uint8Array(16)));
}

export class OAuthError extends Error {
  constructor(kind, detail) {
    super(kind);
    this.kind = kind;
    this.detail = detail;
  }
}

export async function launchFlow({ authUrl, expectState, timeoutMs = 120000 }) {
  const flow = chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true });
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new OAuthError("timeout")), timeoutMs); });
  let redirect;
  try {
    redirect = await Promise.race([flow, timeout]);
  } catch (e) {
    if (e instanceof OAuthError) throw e;
    const m = e?.message || "";
    throw new OAuthError(/cancel|closed|did not (approve|complete)/i.test(m) ? "cancelled" : "failed", m);
  } finally {
    clearTimeout(timer);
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
