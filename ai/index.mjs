/*
 * AI provider registry. Every provider lives in ai/providers/ and follows the
 * same adapter contract. See docs/AI_PROVIDERS.md.
 *
 * Providers: freebuff (default), anthropic-api, claude-cli, mock.
 * Env VEST_BOT_MODEL_PROVIDER forces one provider. Without a forced provider,
 * settings.decision_provider = "mock" selects the keyless mock provider;
 * otherwise Freebuff is used.
 */
import { callFreebuff, callFreebuffApi, freebuffModelsToTry, loadFreebuffKey } from './providers/freebuff.mjs';
import { callAnthropicApi } from './providers/anthropic.mjs';
import { callClaudeCli } from './providers/claude-cli.mjs';
import { callMock, DEFAULT_MOCK_MODEL, DEFAULT_MOCK_REPLY } from './providers/mock.mjs';
import { redactSecrets, sanitizeError } from './sanitize.mjs';

export {
  callFreebuff,
  callFreebuffApi,
  freebuffModelsToTry,
  loadFreebuffKey,
  callAnthropicApi,
  callClaudeCli,
  callMock,
  redactSecrets,
  sanitizeError,
  DEFAULT_MOCK_MODEL,
  DEFAULT_MOCK_REPLY,
};

const DEFAULT_TIMEOUT_MS = 30000;
const FREEBUFF_TIMEOUT_MS = 55000;
const MOCK_TIMEOUT_MS = 5000;

export const PROVIDER_NAMES = ['freebuff', 'anthropic-api', 'claude-cli', 'mock'];

export function getProviderConfig(env = process.env, settings = {}) {
  const forced = String(env.VEST_BOT_MODEL_PROVIDER || '').trim().toLowerCase();
  const envTimeout = Number(env.VEST_BOT_MODEL_TIMEOUT_MS);
  const timeoutFor = (dflt) => Math.max(5000, Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : dflt);
  const settingProvider = settings && typeof settings.decision_provider === 'string' ? settings.decision_provider.trim().toLowerCase() : '';
  if (forced === 'mock' || (!forced && settingProvider === 'mock')) {
    return { name: 'mock', model: env.VEST_BOT_MOCK_MODEL || DEFAULT_MOCK_MODEL, timeoutMs: timeoutFor(MOCK_TIMEOUT_MS) };
  }
  if (forced === 'claude-cli' || forced === 'claude') {
    return { name: 'claude-cli', model: env.VEST_BOT_CLAUDE_MODEL || 'claude-code-session', timeoutMs: timeoutFor(DEFAULT_TIMEOUT_MS) };
  }
  if (forced === 'anthropic' || forced === 'anthropic-api') {
    return { name: 'anthropic-api', model: env.VEST_BOT_MODEL || env.VEST_BOT_ANTHROPIC_MODEL || 'claude-sonnet-4-5', timeoutMs: timeoutFor(DEFAULT_TIMEOUT_MS) };
  }
  const settingModel = settings && typeof settings.freebuff_model === 'string' ? settings.freebuff_model.trim() : '';
  const model = settingModel || env.VEST_BOT_FREEBUFF_MODEL || 'openai/gpt-6-luna';
  return { name: 'freebuff', model, timeoutMs: timeoutFor(FREEBUFF_TIMEOUT_MS) };
}

export async function callModel({ promptLog, provider, env = process.env }) {
  if (provider.name === 'mock') {
    try {
      return await callMock({ promptLog, provider, env });
    } catch (err) {
      return { ok: false, error: sanitizeError(err), raw: null, model: provider.model };
    }
  }
  if (provider.name === 'freebuff') {
    try {
      return await callFreebuff({
        systemPrompt: promptLog.system_prompt,
        userPrompt: promptLog.user_prompt,
        chartPaths: promptLog.chart_paths,
        provider,
        env,
      });
    } catch (err) {
      return { ok: false, error: sanitizeError(err), raw: null, model: provider.model };
    }
  }
  if (provider.name === 'anthropic-api') {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey) return { ok: false, error: 'ANTHROPIC_API_KEY is not set', raw: null, model: provider.model };
    try {
      return await callAnthropicApi({ systemPrompt: promptLog.system_prompt, userPrompt: promptLog.user_prompt, chartPaths: promptLog.chart_paths, provider, apiKey });
    } catch (err) {
      return { ok: false, error: sanitizeError(err), raw: null, model: provider.model };
    }
  }
  if (provider.name === 'claude-cli') {
    return callClaudeCli({ systemPrompt: promptLog.system_prompt, userPrompt: promptLog.user_prompt, chartPaths: promptLog.chart_paths, provider, env });
  }
  return { ok: false, error: 'unknown AI provider: ' + String(provider.name), raw: null, model: provider.model };
}
