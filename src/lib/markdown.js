// src/lib/markdown.js — tiny, dependency-free Markdown → safe HTML renderer for
// chat bubbles. No build step + a strict extension CSP means no external libs, so
// this covers the subset LLMs actually emit: headings, bold/italic/strikethrough,
// inline code, fenced code blocks, ordered/unordered lists, blockquotes, links,
// paragraphs. Input is HTML-escaped FIRST; only a fixed set of tags is emitted and
// links are limited to http(s)/mailto — so model output can never inject markup.

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ESC[c]);
}

// Placeholders for extracted inline-code spans use private-use chars that can't
// appear in normal text, so restoring them never collides with real digits.
const CODE_OPEN = "";
const CODE_CLOSE = "";
const CODE_RE = new RegExp(`${CODE_OPEN}(\\d+)${CODE_CLOSE}`, "g");

// Inline spans on an ALREADY-escaped line: code first (so its content isn't
// re-formatted), then links, bold, italic, strikethrough.
function inline(s) {
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => `${CODE_OPEN}${codes.push(c) - 1}${CODE_CLOSE}`);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, url) =>
    /^(https?:|mailto:)/i.test(url) ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>` : m);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  s = s.replace(/(^|[^_\w])_([^_\n]+)_/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  s = s.replace(CODE_RE, (_, i) => `<code>${codes[+i]}</code>`);
  return s;
}

const SPECIAL = /^\s*(```|#{1,6}\s|[-*+]\s+|\d+[.)]\s+|>\s?)/;

/** Render a Markdown string to a safe HTML string for insertion via innerHTML. */
export function renderMarkdown(src) {
  const lines = escapeHtml(String(src ?? "")).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  let listType = null; // "ul" | "ol"
  const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };

  while (i < lines.length) {
    const line = lines[i];

    const fence = line.match(/^\s*```(\w+)?\s*$/);
    if (fence) {
      closeList();
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++; // skip closing fence
      out.push(`<pre><code>${buf.join("\n")}</code></pre>`);
      continue;
    }

    if (/^\s*$/.test(line)) { closeList(); i++; continue; }

    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (h) { closeList(); const lvl = h[1].length; out.push(`<h${lvl}>${inline(h[2].trim())}</h${lvl}>`); i++; continue; }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { closeList(); out.push("<hr>"); i++; continue; }

    const bq = line.match(/^\s*>\s?(.*)$/);
    if (bq) { closeList(); out.push(`<blockquote>${inline(bq[1])}</blockquote>`); i++; continue; }

    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    if (ul) { if (listType !== "ul") { closeList(); out.push("<ul>"); listType = "ul"; } out.push(`<li>${inline(ul[1])}</li>`); i++; continue; }

    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ol) { if (listType !== "ol") { closeList(); out.push("<ol>"); listType = "ol"; } out.push(`<li>${inline(ol[1])}</li>`); i++; continue; }

    closeList();
    const para = [line];
    i++;
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !SPECIAL.test(lines[i])) { para.push(lines[i]); i++; }
    out.push(`<p>${inline(para.join("\n")).replace(/\n/g, "<br>")}</p>`);
  }
  closeList();
  return out.join("\n");
}
