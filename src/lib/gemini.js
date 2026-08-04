// src/lib/gemini.js — streaming chat client for Google Gemini (BYO API key).
// One of the interchangeable providers behind lib/ai.js. The dispatcher passes
// the resolved model, the user's key, and a system-preamble string; this module
// never hardcodes or persists a key.
import { PROVIDERS } from "./config.js";
import { parseSSE } from "./stream.js";
import { AIError } from "./ai-error.js";

/**
 * Stream a chat completion from Gemini's `streamGenerateContent` SSE endpoint.
 *
 * @param {object} args
 * @param {{role:"user"|"assistant", content:string}[]} args.messages
 * @param {string} [args.system]  System preamble (page/lead context); "" to omit.
 * @param {string} [args.model]   Overrides PROVIDERS.gemini.defaultModel.
 * @param {string} args.key       The user's own Gemini API key (BYO, from storage).
 * @returns {AsyncGenerator<string>} yields text deltas as they stream in.
 */
export async function* streamChat({ messages, system, model, key }) {
  if (!key) throw new AIError("missing_key");
  const modelId = model || PROVIDERS.gemini.defaultModel;
  const contents = messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
  const systemInstruction = system ? { parts: [{ text: system }] } : undefined;
  const url = `${PROVIDERS.gemini.base}/models/${modelId}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`;
  // Gemini 2.5 Flash turns "thinking" on by default, which can stall the first
  // token by several seconds. For a snappy chat/draft co-pilot we switch it off
  // on flash models (Pro keeps its required minimum thinking budget).
  const body = { contents, systemInstruction };
  if (/flash/i.test(modelId)) body.generationConfig = { thinkingConfig: { thinkingBudget: 0 } };
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body) });
  if (!r.ok) { const e = await r.json().catch(() => ({})); throw new AIError("api_error", e?.error?.message || `HTTP ${r.status}`); }
  for await (const payload of parseSSE(r.body.getReader())) {
    let obj; try { obj = JSON.parse(payload); } catch { continue; }
    const text = obj.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    if (text) yield text;
  }
}
