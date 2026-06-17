// Client-side output sanitization (Vector 1 — LLM-based XSS via SSE).
//
// Agent/web-sourced content is streamed over SSE and rendered into the DOM via
// dangerouslySetInnerHTML (chat bubbles, plan text) and via interpolated HTML
// strings (Leaflet pin tooltips). DOMPurify neutralizes any markup the LLM or a
// poisoned web result injects (e.g. <script>, <img onerror=...>, javascript: URIs)
// BEFORE it reaches the DOM. This is the client backstop; the FastAPI backend's
// output_sanitizer / CyberAgent scrubbing is the complementary server-side ring.
import DOMPurify from 'dompurify';

// renderMarkdown() only ever produces this exact tag set + a `class` attribute.
// Anything beyond it (tags, attributes, event handlers, inline styles) is stripped.
const MARKDOWN_POLICY = {
  ALLOWED_TAGS: ['h1', 'h2', 'h3', 'strong', 'em', 'ul', 'li', 'p', 'br'],
  ALLOWED_ATTR: ['class'],
  FORBID_TAGS: ['style', 'script', 'iframe', 'img', 'svg', 'a', 'form', 'input'],
  FORBID_ATTR: ['style', 'onerror', 'onload', 'onclick'],
  ALLOW_DATA_ATTR: false,
};

/**
 * Sanitize HTML destined for dangerouslySetInnerHTML (rendered markdown).
 * @param {string} dirtyHtml
 * @returns {string} sanitized HTML safe to inject
 */
export function sanitizeHtml(dirtyHtml) {
  return DOMPurify.sanitize(dirtyHtml ?? '', MARKDOWN_POLICY);
}

/**
 * Sanitize a value that gets interpolated into an HTML string in a text slot
 * (e.g. Leaflet tooltip pin name/sub). Strips ALL markup → plain text only.
 * @param {*} value
 * @returns {string} text with all markup removed
 */
export function sanitizeText(value) {
  return DOMPurify.sanitize(String(value ?? ''), { ALLOWED_TAGS: [], ALLOWED_ATTR: [] });
}
