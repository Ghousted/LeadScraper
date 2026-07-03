// ESM module — SSE (`text/event-stream`) parsing for the Gemini chat client (src/lib/gemini.js).

/**
 * Consume a ReadableStream reader of an SSE (`text/event-stream`) response and
 * yield each event's raw `data:` payload string, buffering partial lines/events
 * across chunk boundaries.
 *
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader  res.body.getReader()
 * @returns {AsyncGenerator<string>} raw payload strings (skips blank/`[DONE]` payloads)
 */
export async function* parseSSE(reader) {
  const dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf("\n\n")) >= 0) {
      const event = buf.slice(0, i); buf = buf.slice(i + 2);
      yield* emitData(event);
    }
    if (done) {
      buf += dec.decode(); // flush any pending multibyte bytes
      if (buf.trim()) yield* emitData(buf); // final event that lacked a trailing blank line
      break;
    }
  }
}

function* emitData(event) {
  for (const line of event.split("\n")) if (line.startsWith("data:")) {
    const payload = line.slice(5).trim();
    if (payload && payload !== "[DONE]") yield payload;
  }
}
