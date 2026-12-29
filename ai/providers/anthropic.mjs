/*
 * Anthropic Messages API provider adapter. Key: env ANTHROPIC_API_KEY.
 * Model: env VEST_BOT_MODEL or VEST_BOT_ANTHROPIC_MODEL.
 */
import fs from 'node:fs/promises';
import { sanitizeError } from '../sanitize.mjs';

export async function callAnthropicApi({ systemPrompt, userPrompt, chartPaths, provider, apiKey }) {
  const content = [{ type: 'text', text: userPrompt }];
  for (const c of chartPaths) {
    const buf = await fs.readFile(c.path);
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: buf.toString('base64') } });
  }
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: provider.model,
      max_tokens: 900,
      temperature: 0,
      system: systemPrompt,
      messages: [{ role: 'user', content }],
    }),
    signal: AbortSignal.timeout(provider.timeoutMs),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok) {
    const msg = (data && data.error && (data.error.message || data.error.type)) || `HTTP ${res.status}`;
    return { ok: false, error: sanitizeError(msg), raw: null, model: provider.model };
  }
  const parts = Array.isArray(data && data.content) ? data.content.filter((b) => b && b.type === 'text').map((b) => b.text) : [];
  return { ok: true, raw: parts.join(''), model: (data && data.model) || provider.model };
}
