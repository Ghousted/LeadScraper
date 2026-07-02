// ESM module — imported by the panel's chat view (panel.js or a chat view module).
// Parses the framed-stream wire format used by POST /api/capture/chat:
//   <JSON meta object> + FRAME_DELIM + <streamed prose>

/** The record-separator delimiter (U+241E between newlines). */
export const FRAME_DELIM = "\n␞\n";

/**
 * Consume a ReadableStream reader, split on FRAME_DELIM, and surface the two halves.
 *
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader  res.body.getReader()
 * @param {{ onMeta: (meta: object|null) => void, onToken: (text: string) => void }} callbacks
 *   onMeta  — called exactly once with the parsed JSON meta frame (or null on parse error).
 *   onToken — called for each prose chunk after the delimiter.
 */
export async function parseFramed(reader, { onMeta, onToken }) {
  const decoder = new TextDecoder();
  let buffer = "";
  let metaDone = false;

  while (true) {
    const { value, done } = await reader.read();

    if (!metaDone) {
      // Keep buffering until we find the delimiter (it may arrive split across chunks).
      if (value) buffer += decoder.decode(value, { stream: true });

      const idx = buffer.indexOf(FRAME_DELIM);
      if (idx !== -1) {
        // Found the delimiter — everything before it is the meta JSON.
        const metaStr = buffer.slice(0, idx);
        try { onMeta(JSON.parse(metaStr)); } catch { onMeta(null); }

        // Everything after the delimiter in this same buffer is the first prose chunk.
        const proseStart = buffer.slice(idx + FRAME_DELIM.length);
        metaDone = true;
        buffer = ""; // free memory
        if (proseStart) onToken(proseStart);
      }

      if (done && !metaDone) {
        // Stream ended before we saw the delimiter — surface what we have.
        try { onMeta(JSON.parse(buffer)); } catch { onMeta(null); }
        return;
      }
    } else {
      // Meta has been emitted; stream all remaining chunks directly as prose.
      if (value) {
        const text = decoder.decode(value, { stream: !done });
        if (text) onToken(text);
      }
    }

    if (done) break;
  }
}
