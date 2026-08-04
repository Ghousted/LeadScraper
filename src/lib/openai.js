// src/lib/openai.js — streaming chat client for OpenAI (Chat Completions, BYO key).
// One of the interchangeable providers behind lib/ai.js. The dispatcher passes
// the resolved model, the user's key, and a system-preamble string; this module
// never hardcodes or persists a key. Works from the side-panel origin because
// api.openai.com is in the manifest host_permissions.
import { PROVIDERS } from "./config.js";
import { parseSSE } from "./stream.js";
import { AIError } from "./ai-error.js";

/**
 * @param {object} args
 * @param {{role:"user"|"assistant", content:string}[]} args.messages
 * @param {string} [args.system]  System preamble (page/lead context); "" to omit.
 * @param {string} [args.model]   Overrides PROVIDERS.openai.defaultModel.
 * @param {string} args.key       The user's own OpenAI API key.
 * @returns {AsyncGenerator<string>} text deltas as they stream in.
 */
export async function* streamChat({ messages, system, model, key }) {
  if (!key) throw new AIError("missing_key");
  const modelId = model || PROVIDERS.openai.defaultModel;
  const msgs = system ? [{ role: "system", content: system }, ...messages] : messages;
  const r = await fetch(`${PROVIDERS.openai.base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: modelId, messages: msgs, stream: true }),
  });
  if (!r.ok) { const e = await r.json().catch(() => ({})); throw new AIError("api_error", e?.error?.message || `HTTP ${r.status}`); }
  for await (const payload of parseSSE(r.body.getReader())) { // parseSSE already skips the trailing [DONE]
    let obj; try { obj = JSON.parse(payload); } catch { continue; }
    const text = obj.choices?.[0]?.delta?.content || "";
    if (text) yield text;
  }
}
