/*
 * Mock AI provider: no API key, no network, no cost.
 *
 * Default reply is a strict JSON SKIP, so a fresh copy is fail-closed and
 * never invents a trade. To test a TAKE path, set VEST_BOT_MOCK_REPLY to one
 * JSON object string, or set VEST_BOT_MOCK_REPLY_FILE to a file that holds the
 * exact JSON reply the model would return.
 *
 * Adapter contract (every provider returns this shape):
 *   { ok: true,  raw: "<strict JSON reply string>", model: "<model id>" }
 *   { ok: false, error: "<safe message>", raw: null | "<raw text>", model: "<model id>" }
 */
import fs from 'node:fs/promises';

export const DEFAULT_MOCK_MODEL = 'mock-1';
export const DEFAULT_MOCK_REPLY = JSON.stringify({
  action: 'skip',
  side: 'long',
  entry_type: 'market',
  entry: null,
  stop: 0,
  target: 0,
  lot: 0,
  reason: 'mock provider: no external model call',
});

export async function callMock({ promptLog, provider, env = process.env } = {}) {
  const model = (provider && provider.model) || env.VEST_BOT_MOCK_MODEL || DEFAULT_MOCK_MODEL;
  let raw = env.VEST_BOT_MOCK_REPLY;
  if (env.VEST_BOT_MOCK_REPLY_FILE) {
    try {
      raw = await fs.readFile(String(env.VEST_BOT_MOCK_REPLY_FILE), 'utf8');
    } catch (err) {
      return { ok: false, error: 'mock reply file could not be read: ' + String((err && err.message) || err), raw: null, model };
    }
  }
  if (raw === undefined || raw === null || String(raw).trim() === '') raw = DEFAULT_MOCK_REPLY;
  return { ok: true, raw: String(raw).trim(), model, mock: true };
}
