// src/lib/gemini.js — streaming chat client for Google Gemini (BYO API key).
// Used by the panel's Chat view AI co-pilot. The key is read from
// chrome.storage.local (STORAGE.geminiKey) by the caller and passed in —
// this module never hardcodes or persists a key.

import { GEMINI } from "./config.js";
import { parseSSE } from "./stream.js";

/** Typed error surfaced to the UI so it can route to Settings on `missing_key`. */
export class GeminiError extends Error {
  constructor(kind, detail) {
    super(kind);
    this.kind = kind; // "missing_key" | "api_error"
    this.detail = detail;
  }
}

/** Fold the current page/lead context into a system-instruction preamble. */
function contextPreamble(ctx) {
  if (!ctx) return "";
  return `You are Apex Sales, a sales co-pilot inside a Chrome side panel.\nCurrent page:\n`
    + `- URL: ${ctx.url || "?"}\n- Title/author: ${ctx.author || ctx.title || "?"}\n`
    + `- Headline: ${ctx.headline || "-"}\n- Excerpt: ${(ctx.postText || "").slice(0, 1200)}`;
}

/**
 * Stream a chat completion from Gemini's `streamGenerateContent` SSE endpoint.
 *
 * @param {object} args
 * @param {{role: "user"|"assistant", content: string}[]} args.messages
 * @param {object} [args.context]  Current page/lead context, folded into systemInstruction.
 * @param {string} [args.model]    Overrides GEMINI.defaultModel.
 * @param {string} args.key        The user's own Gemini API key (BYO, from storage).
 * @returns {AsyncGenerator<string>} yields text deltas as they stream in.
 */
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
