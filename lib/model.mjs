/*
 * Decision layer: builds the exact prompt (rules + memory files + recent
 * candles + saved chart PNG paths), calls the configured AI provider from ai/,
 * and strictly validates the JSON answer. Any failure, timeout, junk or
 * lateness becomes a safe skip.
 *
 * This module never guesses a trade decision in code. Only a validated model
 * answer can say "trade". Provider adapters live in ai/providers/.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadRules, loadMemory } from './memory.mjs';
import { getBroker } from '../brokers/index.mjs';
import {
  getProviderConfig,
  callModel,
  loadFreebuffKey,
  freebuffModelsToTry,
  callFreebuff,
  callFreebuffApi,
  redactSecrets,
  sanitizeError,
} from '../ai/index.mjs';

export {
  getProviderConfig,
  callModel,
  loadFreebuffKey,
  freebuffModelsToTry,
  callFreebuff,
  callFreebuffApi,
};

const require = createRequire(import.meta.url);
const Risk = require('../brokers/vest/extension/lib/risk.js');

const KLINES_URL = process.env.VEST_BOT_KLINES_URL || getBroker().klines.baseUrl;

async function fetchRecentBars(timeframe, limit) {
  try {
    const url = `${KLINES_URL}?symbol=${Risk.SYMBOL}&interval=${timeframe}&limit=${limit}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, bars: [] };
    const data = await res.json();
    const raw = Array.isArray(data && data.data) ? data.data : Array.isArray(data) ? data : [];
    const bars = raw
      .map((r) => ({ t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[5]) }))
      .filter((b) => Number.isFinite(b.t) && Number.isFinite(b.c))
      .sort((a, b) => a.t - b.t);
    return { ok: true, bars };
  } catch (err) {
    return { ok: false, error: sanitizeError(err), bars: [] };
  }
}

function candleLogLines(bars, label) {
  if (!bars || !bars.length) return `${label}: (none)`;
  const lines = [`${label} (${bars.length} bars, oldest first; open_time UTC, O H L C V):`];
  for (const b of bars) {
    lines.push(
      `${new Date(b.t).toISOString()} ${b.o} ${b.h} ${b.l} ${b.c} ${Number.isFinite(Number(b.v)) ? Number(b.v).toFixed(2) : '0'}`
    );
  }
  return lines.join('\n');
}

function normalizeQuoteContext(quote, alertQuote) {
  const tryOne = (q) => {
    if (!q || typeof q !== 'object') return null;
    const bid = Number(q.bid);
    const ask = Number(q.ask);
    if (!(Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0 && ask >= bid)) return null;
    return {
      available: true,
      bid,
      ask,
      spread: Math.round((ask - bid) * 1e6) / 1e6,
      mid: Math.round(((ask + bid) / 2) * 1e6) / 1e6,
      at: q.at || q.quote_at || null,
      source: q.source || 'vest_page',
    };
  };
  const fresh = tryOne(quote);
  if (fresh) return fresh;
  const fromAlert = tryOne(alertQuote);
  if (fromAlert) return fromAlert;
  return {
    available: false,
    reason: 'the extension has not captured a fresh bid/ask/quote from the Vest page for this alert',
  };
}

export async function buildPrompt({ alert, rulesText, memory, dataRoot, chartPaths, accountContext, quote }) {
  const [bars5, bars15] = await Promise.all([fetchRecentBars('5m', 30), fetchRecentBars('15m', 24)]);
  const acct = accountContext && typeof accountContext === 'object' ? accountContext : (alert.account_context || {});
  const quoteCtx = normalizeQuoteContext(quote, alert.quote);
  const riskCapNum = Number(acct.per_trade_risk_cap_usd);
  const riskCapValid = acct.risk_cap_valid === true && Number.isFinite(riskCapNum);
  const riskCapLine = riskCapValid ? `$${riskCapNum.toFixed(2)}` : 'UNAVAILABLE (code will skip; treat as skip unless cap is shown)';
  const recent1m = Array.isArray(alert.recent_1m_bars) && alert.recent_1m_bars.length
    ? alert.recent_1m_bars.slice(-45).map((b) => ({
        t: b.t !== undefined ? b.t : Date.parse(b.open_time_iso || b.open_time_ny || ''),
        o: b.o,
        h: b.h,
        l: b.l,
        c: b.c,
        v: b.v,
      }))
    : [];
  const alertSummary = {
    id: alert.id,
    test: alert.test === true,
    test_note: alert.test_note || null,
    created_at_ny: alert.created_at_ny || null,
    symbol: alert.symbol || 'NAS100-PERP',
    data_symbol: alert.data_symbol || Risk.SYMBOL,
    session: alert.session || null,
    level_type: alert.level_type,
    level_label: alert.level_label,
    level_price: alert.level_price !== undefined ? alert.level_price : alert.level,
    zone: alert.zone || null,
    direction_hint: alert.direction_hint || null,
    close_price: alert.close_price !== undefined ? alert.close_price : alert.price,
    candle_close_ny: alert.candle_close_ny || null,
    atr_14: alert.atr_14 !== undefined ? alert.atr_14 : null,
    candle: alert.candle || null,
    premarket: alert.premarket || null,
    active_fvgs: (alert.active_fvgs || []).slice(-10),
    alert_window_ny: 'Sun 18:00 ET - Fri 16:00 ET; daily break 16:00-18:00 ET',
    per_trade_risk_cap_usd: riskCapValid ? riskCapNum : null,
    quote_available: quoteCtx.available === true,
    quote: quoteCtx.available ? quoteCtx : null,
  };
  const chartsBlock = chartPaths
    .map((c) => `- ${c.timeframe}: ${c.path}${c.exists ? '' : ' (MISSING FILE)'}`)
    .join('\n');

  const systemPrompt = [
    'You are the single decision layer of a rules-based NAS100 futures all-session bot on Vest Markets (symbol NDX-USD-PERP).',
    'You decide ONLY from the trading rules below, the live account/risk/quote context below, the memory below, the recent candle log and the three saved chart images. You never place orders yourself; code enforces every cap and executes at most one bracket order.',
    '',
    'STRICT OUTPUT: Return ONLY one JSON object. No markdown, no code fences, no prose outside JSON. Exact keys:',
    '{"action":"trade"|"skip","side":"long"|"short","entry_type":"market"|"limit","entry":number|null,"stop":number,"target":number,"lot":number,"reason":string}',
    'For a market order entry must be null. Stop and target are prices. Reward/risk must be at least 1.0 (rules target 1.5x stop distance). If the picture is unclear, the spread wide, charts missing/unreadable, or you are not sure: return action "skip" with valid numbers and a short reason.',
    '',
    '===== ALERT WINDOW =====',
    'Market week only: Sunday 18:00 ET through Friday 16:00 ET, skipping the daily 16:00-18:00 ET break. Closed 1m candles only. Trading is allowed in ANY session (overnight, pre-market, regular, post-market) while the market week is open: judge the chart on its own merits instead of rejecting a setup only because of the clock. The trading day resets at 16:00 ET; positions are flattened at the 16:00 ET close.',
    '',
    '===== ACCOUNT & CURRENT PER-TRADE RISK CAP (enforced in code) =====',
    JSON.stringify(acct, null, 2),
    'Per-trade risk cap formula: min($10, max(0, (balance - max_drawdown_limit - $2) / 4)). max_drawdown_limit comes live from Vest Account ' + Risk.ACCOUNT_NUMBER + ' data. Current per-trade risk cap for this alert: ' + riskCapLine + '. Code rounds the lot DOWN to the 0.0001 step from your stop distance; a zero/below-minimum lot or a $0 cap is skipped. Do not propose risk above this cap.',
    '',
    '===== CURRENT BID/ASK/SPREAD FROM VEST PAGE =====',
    quoteCtx.available
      ? JSON.stringify(quoteCtx, null, 2) + '\nUse this live bid/ask/spread and compare it with the recent 1m/5m candle ranges and ATR. If the spread is wide relative to recent candle range, or price is thin/choppy around the level, return skip.'
      : 'NOT AVAILABLE: ' + quoteCtx.reason + '. You cannot see the current bid/ask or spread. Judge liquidity/spread only from the recent candle ranges and chart; if the spread appears wide relative to recent candle range or price is thin/choppy around the level, return skip.',
    '',
    '===== TRADING RULES (data/rules.md, verbatim) =====',
    rulesText,
    '',
    '===== MEMORY: DAILY SUMMARY (data/memory/daily-summary.json) =====',
    JSON.stringify(memory.daily_summary, null, 2),
    '',
    '===== MEMORY: SUPER SUMMARY (data/memory/super-summary.json) =====',
    JSON.stringify(memory.super_summary, null, 2),
    '',
    "===== MEMORY: LAST DAY'S TRADES (data/memory/last-day-trades.json) =====",
    JSON.stringify(memory.last_day_trades, null, 2),
    '',
    '===== CHART IMAGES =====',
    chartsBlock,
    'You MUST view all three PNG chart images (Read tool) before deciding. If you cannot read them, answer skip. Do not invent what is not visible.',
  ].join('\n');

  const userPrompt = [
    `ALERT (New York time): alert window = Sun 18:00 ET - Fri 16:00 ET; daily break 16:00-18:00 ET; per-trade risk cap = ${riskCapLine}; quote available = ${quoteCtx.available ? 'YES' : 'NO (not captured from Vest page)'}`,
    JSON.stringify(alertSummary, null, 2),
    '',
    candleLogLines(recent1m, 'RECENT 1m CANDLES (last 45 closed bars)'),
    '',
    bars5.ok ? candleLogLines(bars5.bars.slice(-30), 'RECENT 5m CANDLES') : `RECENT 5m CANDLES: unavailable (${bars5.error})`,
    '',
    bars15.ok ? candleLogLines(bars15.bars.slice(-24), 'RECENT 15m CANDLES') : `RECENT 15m CANDLES: unavailable (${bars15.error})`,
    '',
    'CHART PNG PATHS (view with Read):',
    chartsBlock,
    '',
    `Current UTC time: ${new Date().toISOString()}. Return ONLY the JSON object now.`,
  ].join('\n');

  return { system_prompt: systemPrompt, user_prompt: userPrompt, chart_paths: chartPaths, klines_notes: { bars5: bars5.ok ? bars5.bars.length : bars5.error, bars15: bars15.ok ? bars15.bars.length : bars15.error } };
}

export async function buildDecisionPrompt({ alert, dataRoot, nowMs, accountContext, quote }) {
  const rules = await loadRules(dataRoot);
  const memory = await loadMemory(dataRoot);
  const charts = [];
  for (const tf of ['15m', '5m', '1m']) {
    const rel = alert && alert.charts && alert.charts[tf];
    const abs = rel ? path.resolve(dataRoot, '..', '..', rel) : path.resolve(dataRoot, 'charts', `${alert.id}-${tf}.png`);
    const inside = rel ? path.resolve(dataRoot, rel) : abs;
    let exists = false;
    try { await fs.access(inside); exists = true; } catch {}
    charts.push({ timeframe: tf, path: inside, exists });
  }
  const promptLog = await buildPrompt({
    alert,
    rulesText: rules.text || '',
    memory,
    dataRoot,
    chartPaths: charts,
    accountContext,
    quote,
  });
  const quoteContext = normalizeQuoteContext(quote, alert && alert.quote);
  return { rules, memory, charts, promptLog, quoteContext };
}


function extractJsonCandidate(raw) {
  // Strictly use the model's returned text. No repair/guessing: just pass it to validation.
  return typeof raw === 'string' ? raw.trim() : '';
}

export async function runModelDecision({ alert, dataRoot, nowMs, env = process.env, timeoutMs, accountContext, quote, settings }) {
  const started = Date.now();
  const now = nowMs === undefined ? Date.now() : nowMs;
  const provider = getProviderConfig(env, settings);
  if (timeoutMs) provider.timeoutMs = timeoutMs;
  const rules = await loadRules(dataRoot);
  const memory = await loadMemory(dataRoot);
  const charts = [];
  for (const tf of ['15m', '5m', '1m']) {
    const rel = alert && alert.charts && alert.charts[tf];
    const abs = rel ? path.resolve(dataRoot, '..', '..', rel) : path.resolve(dataRoot, 'charts', `${alert.id}-${tf}.png`);
    // charts paths in journal are relative to data root (charts/<file>); resolve safely inside DATA_ROOT
    const inside = rel ? path.resolve(dataRoot, rel) : abs;
    let exists = false;
    try { await fs.access(inside); exists = true; } catch {}
    charts.push({ timeframe: tf, path: inside, exists });
  }
  const promptLog = await buildPrompt({
    alert,
    rulesText: rules.text || '',
    memory,
    dataRoot,
    chartPaths: charts,
    accountContext,
    quote,
  });
  const quoteContext = normalizeQuoteContext(quote, alert && alert.quote);
  const log = {
    provider: provider.name,
    model: provider.model,
    freebuff_models_fallback: provider.name === 'freebuff' ? freebuffModelsToTry(provider, env).slice(1) : [],
    timeout_ms: provider.timeoutMs,
    built_at: new Date(now).toISOString(),
    rules_sha256: rules.sha256,
    rules_error: rules.ok ? null : rules.error,
    system_prompt: promptLog.system_prompt,
    user_prompt: promptLog.user_prompt,
    chart_paths: promptLog.chart_paths,
    image_paths: charts.map((c) => ({ timeframe: c.timeframe, path: c.path, exists: c.exists })),
    memory_snapshot: memory,
    account_context: accountContext && typeof accountContext === 'object' ? accountContext : null,
    quote_context: quoteContext,
    klines_notes: promptLog.klines_notes,
  };

  const skip = (reason, extra) => {
    const decision = Object.assign(
      {
        status: 'skip',
        action: 'skip',
        side: 'long',
        entry_type: 'market',
        entry: null,
        stop: 0,
        target: 0,
        lot: 0,
        reason,
        source: 'safety_skip',
        model: { provider: provider.name, model: provider.model, provider_ok: false, ok: false, error: reason },
        raw_response: null,
        parsed: null,
        validation: { valid: false, errors: [reason], late: false },
        at: new Date().toISOString(),
        decided_at_ms: Date.now(),
        duration_ms: Date.now() - started,
        timeout_ms: provider.timeoutMs,
        prompt_log: log,
      },
      extra || {}
    );
    return {
      decision,
      model_status: {
        ok: false,
        provider_ok: false,
        provider: provider.name,
        model: provider.model,
        models_tried: null,
        checked_at: new Date().toISOString(),
        error: reason,
        detail: reason,
        duration_ms: decision.duration_ms,
        raw_preview: null,
      },
    };
  };

  if (!rules.ok) {
    return skip('model call skipped: ' + rules.error);
  }
  const missing = charts.filter((c) => !c.exists);
  if (missing.length) {
    return skip('model call skipped: missing chart PNG(s): ' + missing.map((c) => c.timeframe).join(', '));
  }
  if (provider.name === 'anthropic-api' && !(env.ANTHROPIC_API_KEY && String(env.ANTHROPIC_API_KEY).trim())) {
    return skip('model call failed: ANTHROPIC_API_KEY is not set');
  }
  if (provider.name === 'freebuff') {
    const keyInfo = await loadFreebuffKey(env);
    if (!keyInfo.ok) return skip('model call failed: ' + keyInfo.error);
  }

  let result;
  try {
    result = await callModel({ promptLog: log, provider, env });
  } catch (err) {
    result = { ok: false, error: sanitizeError(err), raw: null, model: provider.model };
  }
  const duration = Date.now() - started;
  if (!result || !result.ok) {
    const err = sanitizeError((result && result.error) || 'model call failed');
    const tried = result && Array.isArray(result.models_tried) ? result.models_tried : null;
    const out = skip(`model error: ${err}`, {
      raw_response: result && result.raw ? redactSecrets(String(result.raw)).slice(0, 8000) : null,
      model: { provider: provider.name, model: (result && result.model) || provider.model, provider_ok: false, ok: false, error: err, models_tried: tried },
      decided_at_ms: Date.now(),
      duration_ms: duration,
    });
    // Preserve prompt log on provider failure (it is the exact prompt sent).
    out.decision.duration_ms = duration;
    out.model_status.duration_ms = duration;
    return out;
  }

  const raw = redactSecrets(result.raw === undefined || result.raw === null ? '' : String(result.raw));
  const modelsTried = Array.isArray(result.models_tried) ? result.models_tried : null;
  const candidate = extractJsonCandidate(raw);
  const alertTimeMs =
    (alert.candle && alert.candle.close_time) ||
    (alert.candle && alert.candle.close_time_iso ? Date.parse(alert.candle.close_time_iso) : null) ||
    (alert.candle_close_ny ? Date.parse(alert.candle_close_ny) : null) ||
    (alert.created_at ? Date.parse(alert.created_at) : null) ||
    now;
  const referencePrice = Number(
    alert.close_price !== undefined ? alert.close_price : alert.price !== undefined ? alert.price : alert.level_price
  );
  const validation = Risk.validateDecision(candidate, {
    referencePrice,
    alertTimeMs,
    nowMs: Date.now(),
    maxAgeMs: Risk.MAX_DECISION_AGE_MS,
  });
  const parsed = validation.valid ? validation.decision : null;
  const modelUsed = result.model || provider.model;

  if (!validation.valid) {
    const errors = validation.errors || ['invalid answer'];
    const decision = {
      status: 'skip',
      action: 'skip',
      side: parsed ? parsed.side : 'long',
      entry_type: 'market',
      entry: null,
      stop: 0,
      target: 0,
      lot: 0,
      reason: (validation.late ? 'late model answer: ' : 'invalid model answer: ') + errors.join('; '),
      source: 'safety_skip',
      model: { provider: provider.name, model: modelUsed, provider_ok: true, ok: false, error: errors.join('; '), models_tried: modelsTried },
      raw_response: raw.slice(0, 8000),
      parsed: null,
      validation: { valid: false, errors, late: validation.late === true },
      at: new Date().toISOString(),
      decided_at_ms: Date.now(),
      duration_ms: duration,
      timeout_ms: provider.timeoutMs,
      prompt_log: log,
    };
    return {
      decision,
      model_status: {
        ok: false,
        provider_ok: true,
        provider: provider.name,
        model: modelUsed,
        checked_at: new Date().toISOString(),
        error: errors.join('; '),
        detail: validation.late ? 'Model answered late; treated as skip.' : 'Model answered but JSON failed validation; treated as skip.',
        duration_ms: duration,
        raw_preview: raw.slice(0, 1000),
      },
    };
  }

  const decision = {
    status: parsed.action,
    action: parsed.action,
    side: parsed.side,
    entry_type: parsed.entry_type,
    entry: parsed.entry,
    stop: parsed.stop,
    target: parsed.target,
    lot: parsed.lot,
    reason: parsed.reason,
    source: 'model',
    model: { provider: provider.name, model: modelUsed, provider_ok: true, ok: true, error: null, models_tried: modelsTried },
    raw_response: raw.slice(0, 8000),
    parsed,
    validation: { valid: true, errors: [], late: false },
    at: new Date().toISOString(),
    decided_at_ms: Date.now(),
    duration_ms: duration,
    timeout_ms: provider.timeoutMs,
    prompt_log: log,
  };
  return {
    decision,
    model_status: {
      ok: true,
      provider_ok: true,
      provider: provider.name,
      model: modelUsed,
      checked_at: new Date().toISOString(),
      error: null,
      detail: 'Valid strict JSON answer returned; decision=' + parsed.action + '.',
      duration_ms: duration,
      raw_preview: raw.slice(0, 1000),
    },
  };
}

