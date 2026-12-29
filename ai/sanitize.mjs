/*
 * Shared secret redaction + error cleanup for every AI provider and the
 * decision layer. API keys are never logged, stored or returned.
 */

export function redactSecrets(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/fb-free-[A-Za-z0-9._-]+/g, '[redacted-key]')
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted-key]');
}

export function sanitizeError(err) {
  let text = String((err && err.message) || err || 'unknown error');
  text = redactSecrets(text);
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]');
  text = text.replace(/\b[A-Za-z0-9_-]{32,}\b/g, (m) => (/^[0-9a-f]{32,}$/i.test(m) ? m : '[redacted]'));
  return text.replace(/\s+/g, ' ').trim().slice(0, 600);
}
