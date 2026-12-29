/*
 * Freebuff provider adapter (OpenAI-compatible chat completions with images).
 * Key: env FREEBUFF_API_KEY, or the file named by env FREEBUFF_API_KEY_FILE.
 * Base URL can be overridden with FREEBUFF_API_BASE_URL (used by tests).
 */
import fs from 'node:fs/promises';
import { redactSecrets, sanitizeError } from '../sanitize.mjs';

const FREEBUFF_TIMEOUT_MS = 55000;
const FREEBUFF_BASE_URL = 'https://api.freebuff.page/v1';
const DEFAULT_FREEBUFF_MODEL = 'openai/gpt-6-luna';
const FREEBUFF_FALLBACK_MODELS = ['openai/gpt-6-luna', 'anthropic/claude-haiku-5.5', 'muse/muse-spark-1.3', 'deepseek/deepseek-v4-flash-fast'];

export async function loadFreebuffKey(env = process.env) {
  const envKey = env.FREEBUFF_API_KEY !== undefined && env.FREEBUFF_API_KEY !== null ? String(env.FREEBUFF_API_KEY).trim() : '';
  if (envKey) return { ok: true, key: envKey, source: 'env FREEBUFF_API_KEY' };
  const file = env.FREEBUFF_API_KEY_FILE && String(env.FREEBUFF_API_KEY_FILE).trim();
  if (!file) {
    return { ok: false, key: null, source: null, error: 'FREEBUFF_API_KEY is not set and FREEBUFF_API_KEY_FILE is not set' };
  }
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, key: null, source: file, error: `FREEBUFF_API_KEY is not set and the Freebuff key file is missing: ${file}` };
    }
    return { ok: false, key: null, source: file, error: `cannot read Freebuff key file ${file}: ${sanitizeError(err)}` };
  }
  const key = String(text || '').trim();
  if (!key) return { ok: false, key: null, source: file, error: `Freebuff key file is empty: ${file}` };
  return { ok: true, key, source: file };
}


function freebuffBaseUrl(env = process.env) {
  const raw = (env.FREEBUFF_API_BASE_URL && String(env.FREEBUFF_API_BASE_URL).trim()) || FREEBUFF_BASE_URL;
  return raw.replace(/\/+$/, '');
}

export function freebuffModelsToTry(provider, env = process.env) {
  const first = (provider && provider.model) || DEFAULT_FREEBUFF_MODEL;
  const extra = Array.isArray(JSON.parse(env.VEST_BOT_FREEBUFF_FALLBACKS || 'null')) ? JSON.parse(env.VEST_BOT_FREEBUFF_FALLBACKS) : FREEBUFF_FALLBACK_MODELS;
  const list = [first];
  for (const m of extra) {
    if (typeof m === 'string' && m.trim() && !list.includes(m.trim())) list.push(m.trim());
  }
  return list.slice(0, 4);
}

export async function callFreebuffApi({ systemPrompt, userPrompt, chartPaths, provider, apiKey, env = process.env, onlyModel }) {
  const model = onlyModel || provider.model;
  const content = [{ type: 'text', text: userPrompt }];
  try {
    for (const c of chartPaths || []) {
      const buf = await fs.readFile(c.path);
      content.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + buf.toString('base64') } });
    }
  } catch (err) {
    return { ok: false, status: null, error: 'cannot read chart PNG: ' + sanitizeError(err), imageRejected: false, raw: null, model };
  }
  const url = freebuffBaseUrl(env) + '/chat/completions';
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + apiKey,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content },
        ],
        temperature: 0,
        max_tokens: 900,
        stream: false,
      }),
      signal: AbortSignal.timeout(provider.timeoutMs),
    });
  } catch (err) {
    const name = (err && err.name) || '';
    const isTimeout = name === 'TimeoutError' || name === 'AbortError' || /timed? out|aborted/i.test(String((err && err.message) || ''));
    const msg = isTimeout
      ? `Freebuff call timed out after ${provider.timeoutMs}ms (model ${model})`
      : 'Freebuff request failed: ' + sanitizeError(err);
    return { ok: false, status: null, error: msg, imageRejected: false, raw: null, model };
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok) {
    const apiMsg = (data && data.error && (data.error.message || data.error.type || data.error.code)) || data && data.message || `HTTP ${res.status}`;
    const msg = `Freebuff HTTP ${res.status} for model ${model}: ${sanitizeError(apiMsg)}`;
    const imageRejected = [400, 404, 415, 422].includes(res.status) && /image|vision|multimodal|modality|content|unsupported|not support|invalid.*type/i.test(String(apiMsg));
    return { ok: false, status: res.status, error: msg, imageRejected, raw: text ? redactSecrets(text).slice(0, 4000) : null, model };
  }
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  let reply = choice && choice.message ? choice.message.content : null;
  if (Array.isArray(reply)) {
    reply = reply.map((p) => (typeof p === 'string' ? p : (p && (p.text || p.content)) || '')).join('');
  }
  if (typeof reply !== 'string' || !reply.length) {
    return { ok: false, status: res.status, error: `Freebuff returned an empty reply for model ${model}`, imageRejected: false, raw: text ? redactSecrets(text).slice(0, 4000) : null, model };
  }
  return { ok: true, status: res.status, raw: redactSecrets(reply), model: (data && data.model) || model, imageRejected: false };
}

export async function callFreebuff({ systemPrompt, userPrompt, chartPaths, provider, env = process.env }) {
  const keyInfo = await loadFreebuffKey(env);
  if (!keyInfo.ok) {
    return { ok: false, error: keyInfo.error, raw: null, model: provider.model, models_tried: [] };
  }
  const models = freebuffModelsToTry(provider, env);
  const tried = [];
  let last = null;
  for (const model of models) {
    const r = await callFreebuffApi({ systemPrompt, userPrompt, chartPaths, provider, apiKey: keyInfo.key, env, onlyModel: model });
    tried.push({ model, ok: r.ok === true, status: r.status || null, error: r.ok ? null : r.error || 'failed' });
    last = r;
    if (r.ok) {
      return Object.assign({}, r, { models_tried: tried, key_source: keyInfo.source });
    }
    // Only try another model when this one refused the image input.
    if (!r.imageRejected) break;
  }
  const suffix = tried.length > 1 ? ` (models tried: ${tried.map((t) => t.model).join(', ')})` : '';
  return {
    ok: false,
    error: sanitizeError((last && last.error ? last.error : 'Freebuff call failed') + suffix),
    raw: last && last.raw ? last.raw : null,
    model: (last && last.model) || provider.model,
    models_tried: tried,
  };
}
