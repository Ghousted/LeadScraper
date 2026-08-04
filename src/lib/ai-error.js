// src/lib/ai-error.js — typed error shared by every AI provider client
// (gemini/openai/anthropic) so the Chat UI can route `missing_key` to Settings
// and surface `api_error` detail inline. Standalone module → no import cycles.
export class AIError extends Error {
  constructor(kind, detail) {
    super(kind);
    this.kind = kind; // "missing_key" | "api_error"
    this.detail = detail;
  }
}
