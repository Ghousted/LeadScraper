// Pure CSV serialization (RFC-4180-ish). No DOM/chrome here — unit-testable.
// A cell is quoted only when it contains a quote, comma, CR, or LF; embedded
// quotes are doubled. Rows are joined with CRLF (what Excel expects).

/** @param {unknown} v @returns {string} */
export function csvCell(v) {
  const s = v == null ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * @param {string[]} headers
 * @param {Array<Array<unknown>>} rows
 * @returns {string} CRLF-joined CSV text (no trailing newline, no BOM)
 */
export function toCsv(headers, rows) {
  return [headers, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
}
