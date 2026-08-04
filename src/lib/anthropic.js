// src/lib/anthropic.js — streaming chat client for Anthropic Claude (Messages API,
// BYO key). One of the interchangeable providers behind lib/ai.js. The
// `anthropic-dangerous-direct-browser-access` header opts into direct calls from
// the extension's side-panel origin (api.anthropic.com is in host_permissions).
import { PROVIDERS } from "./config.js";
import { parseSSE } from "./stream.js";
import { AIError } from "./ai-error.js";

/**
 * @param {object} args
 * @param {{role:"user"|"assistant", content:string}[]} args.messages  Must start with a user turn.
 * @param {string} [args.system]  System preamble (page/lead context); "" to omit.
 * @param {string} [args.model]   Overrides PROVIDERS.anthropic.defaultModel.
 * @param {string} args.key       The user's own Anthropic API key.
 * @returns {AsyncGenerator<string>} text deltas as they stream in.
 */
export async function* streamChat({ messages, system, model, key }) {
  if (!key) throw new AIError("missing_key");
  const modelId = model || PROVIDERS.anthropic.defaultModel;
  const r = await fetch(`${PROVIDERS.anthropic.base}/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model: modelId,
      max_tokens: 2048,
      stream: true,
      system: system || undefined,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
    }),
  });
  if (!r.ok) { const e = await r.json().catch(() => ({})); throw new AIError("api_error", e?.error?.message || `HTTP ${r.status}`); }
  for await (const payload of parseSSE(r.body.getReader())) {
    let obj; try { obj = JSON.parse(payload); } catch { continue; }
    if (obj.type === "content_block_delta") {
      const text = obj.delta?.text || "";
      if (text) yield text;
    } else if (obj.type === "error") {
      throw new AIError("api_error", obj.error?.message || "stream error");
    }
  }
}
