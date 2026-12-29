/*
 * Paper trading ledger + scoring for the Vest bot (Account A, paper mode).
 *
 * - Every alert decision (take / skip) gets ONE paper call in
 *   data/paper-calls.jsonl (append-only; latest line per paper_id wins).
 * - Paper rules: no trade limits (unlimited trades, concurrent trades, 24/7);
 *   every new paper take is sized at the same fixed $5 risk per trade
 *   (lots = $5 / stop distance in points, rounded down to Vest's 0.0001 lot
 *   step; below minimum lot = skip). The old risk cap is kept as information only.
 * - Nothing in this module places an order. Trades are simulated from real 1m
 *   candles (Vest public klines endpoint) for the paper-loop instrument:
 *   NDX-USD-PERP by default, or another Vest perp via lib/instrument.mjs
 *   (e.g. BTC-PERP while the stock index market is closed).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { INSTRUMENTS, loadInstrument, resolveInstrument, instrumentForSymbol } from './instrument.mjs';
import { learnedFilterFor, learnedSideNoteFor, TARGET_RULE, TARGET_RULE_LABEL, TARGET_RULE_TEXT } from './learning.mjs';
import { ledgerKey, listArchiveFiles, scanLedgerFile, sortCalls, stableStringify } from './ledger-io.mjs';
import { getBroker } from '../brokers/index.mjs';

const require = createRequire(import.meta.url);
const Risk = require('../brokers/vest/extension/lib/risk.js');

const KLINES_URL = process.env.VEST_BOT_KLINES_URL || getBroker().klines.baseUrl;
const BAR_MS = 60000;
const DEFAULT_QUOTE_MAX_AGE_MS = 15000;
const PAPER_TIME_LIMIT_MS = 24 * 60 * 60 * 1000;
const FALLBACK_SIZING_CAP_USD = 10;
const PAPER_LIMITS_NOTE = 'paper mode: no trade limits — unlimited paper trades per day, concurrent paper trades allowed, 24/7 evaluation and entries, no $25 day stop, no session window and no 16:00 ET flat; time limit 24h; real orders disabled';

function round6(n) {
  return Math.round(Number(n) * 1e6) / 1e6;
}
function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}
function iso(ms) {
  return new Date(ms).toISOString();
}
function finitePos(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* Paper strategy names. The 5-minute engine is the original paper path; R1 is
 * a separate paper-only strategy so their results never mix. ema-02 forward is
 * a third, separate paper-only strategy (BTC 4h EMA20/50, its own runner).
 * The passed BTC trend rules (R1, R3-R10) each have their own line too, so the
 * paper ledger, memory graph, vault and scoreboards never mix one rule with
 * another or with the 5m engine / R1 sweep / ema-02. */
export const PAPER_STRATEGY_FIVE_MIN = '5m_engine';
export const PAPER_STRATEGY_R1 = 'r1_sweep';
export const R1_STRATEGY = PAPER_STRATEGY_R1;
export const R1_LOOP = 'r1_paper';
export const R1_LABEL = 'R1 sweep (P59)';
export const R1_SYMBOL = 'NDX-USD-PERP';
export const PAPER_STRATEGY_EMA02 = 'ema-02';
export const EMA02_STRATEGY = PAPER_STRATEGY_EMA02;
export const EMA02_LOOP = 'ema-02_forward';
export const EMA02_LABEL = 'ema-02 forward (BTC 4h)';
export const BTC_TREND_STRATEGIES = [
  'btc-trend-r1',
  'btc-trend-r3',
  'btc-trend-r4',
  'btc-trend-r5',
  'btc-trend-r6',
  'btc-trend-r7',
  'btc-trend-r8',
  'btc-trend-r9',
  'btc-trend-r10',
];
export const BTC_TREND_LABELS = {
  'btc-trend-r1': 'R1 · 4h EMA 50/200 regime (BTC, long/cash)',
  'btc-trend-r3': 'R3 · 1h EMA 50/200 regime (BTC, long/cash)',
  'btc-trend-r4': 'R4 · 1h SMA 50/200 regime (BTC, long/cash)',
  'btc-trend-r5': 'R5 · daily close > SMA20 (BTC, long/cash)',
  'btc-trend-r6': 'R6 · daily close > SMA28, 4-week (BTC, long/cash)',
  'btc-trend-r7': 'R7 · 4h close > SMA120, 20-day (BTC, long/cash)',
  'btc-trend-r8': 'R8 · 4h close > SMA168, 4-week (BTC, long/cash)',
  'btc-trend-r9': 'R9 · 4h EMA 50/200 cross (BTC, long/short, always in market)',
  'btc-trend-r10': 'R10 · 1h EMA 50/200 cross (BTC, long/short, always in market)',
};
export function isBtcTrendStrategy(name) {
  return BTC_TREND_STRATEGIES.includes(String(name || ''));
}
export const PAPER_STRATEGY_LABELS = {
  [PAPER_STRATEGY_FIVE_MIN]: '5m engine',
  [PAPER_STRATEGY_R1]: R1_LABEL,
  [PAPER_STRATEGY_EMA02]: EMA02_LABEL,
  ...BTC_TREND_LABELS,
};
export function strategyLabelFor(name) {
  return PAPER_STRATEGY_LABELS[name] || PAPER_STRATEGY_LABELS[PAPER_STRATEGY_FIVE_MIN];
}
export function strategyNameOfCall(c) {
  if (!c) return PAPER_STRATEGY_FIVE_MIN;
  if (c.strategy_name === R1_STRATEGY || c.loop === R1_LOOP) return R1_STRATEGY;
  if (c.strategy_name === EMA02_STRATEGY || c.loop === EMA02_LOOP || c.tag === EMA02_STRATEGY) return EMA02_STRATEGY;
  const sName = String(c.strategy_name || '');
  if (BTC_TREND_STRATEGIES.includes(sName)) return sName;
  const sTag = String(c.tag || '');
  if (BTC_TREND_STRATEGIES.includes(sTag)) return sTag;
  const loopBase = String(c.loop || '').replace(/_forward$/, '');
  if (c.loop && BTC_TREND_STRATEGIES.includes(loopBase)) return loopBase;
  return PAPER_STRATEGY_FIVE_MIN;
}
export function strategyLabelOfCall(c) {
  const name = strategyNameOfCall(c);
  return (c && c.strategy_label) || strategyLabelFor(name);
}

/* Default instrument for pure helpers that are not given one: NDX (the original
 * NAS100 setup). The server passes the active instrument from loadInstrument(). */
function defaultInstrument(instrument) {
  if (instrument && typeof instrument === 'object' && instrument.data_symbol) return instrument;
  if (typeof instrument === 'string' && instrument.trim()) {
    const r = resolveInstrument(instrument);
    if (r) return r;
  }
  return { ...INSTRUMENTS.ndx };
}

function instrumentIdOfCall(c) {
  if (!c) return 'ndx';
  if (c.instrument && INSTRUMENTS[c.instrument]) return c.instrument;
  const s = String(c.data_symbol || c.symbol || '').toUpperCase();
  if (s.includes('BTC')) return 'btc';
  return 'ndx';
}

/* Instrument for an alert-driven paper call: use the alert's own symbol when it
 * is known (NAS100 alert -> ndx), else fall back to the active paper instrument. */
function instrumentForAlert(alert) {
  const a = alert || {};
  if (a.instrument && INSTRUMENTS[a.instrument]) return { ...INSTRUMENTS[a.instrument] };
  const fromSym = instrumentForSymbol(a.data_symbol || a.symbol || '');
  if (fromSym) return fromSym;
  return loadInstrument();
}

/* The Vest page quote is the NAS100 page stream. Only use it for NDX; for other
 * instruments accept a quote only when it carries that instrument's symbol. */
function quoteForInstrument(quote, inst) {
  const q = quote && typeof quote === 'object' ? quote : null;
  if (!q) return null;
  if (!inst || inst.id === 'ndx') return q;
  const sym = String(q.data_symbol || q.symbol || '').trim().toUpperCase();
  return sym && sym === String(inst.data_symbol).toUpperCase() ? q : null;
}

/* ET wall-clock time -> UTC ms (handles EDT/EST by re-reading the offset). */
export function etWallToMs(y, m, d, H, M) {
  const guess = Date.UTC(y, m - 1, d, H, M, 0);
  const p = Risk.nyParts(guess);
  const asIfUtc = Date.UTC(p.y, p.m - 1, p.d, p.H, p.M, p.S);
  const offset = asIfUtc - guess;
  return Date.UTC(y, m - 1, d, H, M, 0) - offset;
}

/* Next 16:00 ET close at or after ms (the rule's time limit / flat time). */
export function nextCloseMs(ms) {
  const p = Risk.nyParts(ms);
  const mins = p.minuteOfDay + p.S / 60;
  if (p.weekday >= 1 && p.weekday <= 5 && mins < 16 * 60) {
    return etWallToMs(p.y, p.m, p.d, 16, 0);
  }
  const d = new Date(Date.UTC(p.y, p.m - 1, p.d));
  for (let i = 0; i < 10; i++) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd >= 1 && wd <= 5) return etWallToMs(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 16, 0);
  }
  return ms + 24 * 3600 * 1000;
}

function levelsValid(side, entry, stop, target) {
  if (!(finitePos(entry) && finitePos(stop) && finitePos(target))) return false;
  if (side === 'long') return stop < entry && entry < target;
  if (side === 'short') return target < entry && entry < stop;
  return false;
}

function plannedR(side, entry, stop, target) {
  const risk = Math.abs(entry - stop);
  const reward = Math.abs(target - entry);
  if (!(risk > 0) || !(reward > 0)) return null;
  return round2(reward / risk);
}

/* 5m target rule (deployed 2026-12-23): the nearest round-25 level beyond
 * entry (above for a long, below for a short), snapped to 0.25, at least 0.5R
 * away. If the nearest round 25 is closer than 0.5R, the next round 25 out is
 * used until the distance is at least 0.5R. No 1.5R cap. */
/* Real-level target for BTC and other scaled instruments: nearest round level
 * beyond entry (below for short, above for long), snapped to the instrument
 * tick, at least 0.5R away. Step 500 covers both 500 and 1000 levels. */
export function roundLevelTarget({ side, entry, stop, step = 500, tick = 0.1 }) {
  const e = Number(entry);
  const s = Number(stop);
  const stp = Number(step) > 0 ? Number(step) : 500;
  const tk = Number(tick) > 0 ? Number(tick) : 0.1;
  if (!(e > 0) || !(s > 0) || e === s) return null;
  const isShort = side === 'short';
  const risk = Math.abs(e - s);
  const minDist = 0.5 * risk;
  let raw = isShort
    ? (Math.ceil(e / stp - 1e-12) - 1) * stp
    : (Math.floor(e / stp + 1e-12) + 1) * stp;
  const snap = (v) => (isShort ? Math.floor(v / tk + 1e-9) * tk : Math.ceil(v / tk - 1e-9) * tk);
  let level = snap(raw);
  while (Math.abs(e - level) < minDist - 1e-9) {
    raw += isShort ? -stp : stp;
    level = snap(raw);
  }
  return round6(level);
}

/* Account A room for BTC paper sizing: equity - Vest max_drawdown_limit. */
function btcPaperAccount(runtime) {
  const rt = runtime || {};
  const l = rt.liveA && typeof rt.liveA === 'object' ? rt.liveA : {};
  const snapL = l.account_snapshot && typeof l.account_snapshot === 'object' ? l.account_snapshot : {};
  const snap = rt.account_snapshot && typeof rt.account_snapshot === 'object' ? rt.account_snapshot : {};
  const equity = finitePos(snapL.equity) || finitePos(snap.equity);
  const hardFloor = finitePos(snapL.max_drawdown_limit) || finitePos(snap.max_drawdown_limit);
  const source = finitePos(snapL.equity) && finitePos(snapL.max_drawdown_limit)
    ? 'runtime.liveA.account_snapshot'
    : (finitePos(snap.equity) && finitePos(snap.max_drawdown_limit) ? 'runtime.account_snapshot' : null);
  return { equity, hardFloor, room: equity !== null && hardFloor !== null ? round6(Math.max(0, equity - hardFloor)) : null, source };
}

export function round25Target({ side, entry, stop }) {
  const e = Number(entry);
  const s = Number(stop);
  if (!(e > 0) || !(s > 0) || e === s) return null;
  const isShort = side === 'short';
  const step = 25;
  const risk = Math.abs(e - s);
  const minDist = 0.5 * risk;
  let raw = isShort
    ? (Math.ceil(e / step - 1e-12) - 1) * step
    : (Math.floor(e / step + 1e-12) + 1) * step;
  // Snap away from entry to a 0.25 step.
  let level = isShort ? Math.floor(raw * 4 + 1e-9) / 4 : Math.ceil(raw * 4 - 1e-9) / 4;
  while (Math.abs(e - level) < minDist - 1e-9) {
    raw += isShort ? -step : step;
    level = isShort ? Math.floor(raw * 4 + 1e-9) / 4 : Math.ceil(raw * 4 - 1e-9) / 4;
  }
  return round6(level);
}

function quoteMid(quote, nowMs, maxAgeMs = DEFAULT_QUOTE_MAX_AGE_MS) {
  const q = quote && typeof quote === 'object' ? quote : null;
  if (!q) return null;
  const bid = Number(q.bid);
  const ask = Number(q.ask);
  if (!(bid > 0 && ask > 0 && ask >= bid)) return null;
  const atMs = q.at_ms !== undefined && Number.isFinite(Number(q.at_ms)) ? Number(q.at_ms) : q.at ? Date.parse(q.at) : NaN;
  if (!Number.isFinite(atMs) || nowMs - atMs > maxAgeMs || atMs - nowMs > 5000) return null;
  return { mid: round6((bid + ask) / 2), bid: round6(bid), ask: round6(ask), at: iso(atMs), at_ms: atMs, source: q.source || 'vest_page' };
}

function closedAtMsOf(call) {
  if (!call) return null;
  if (call.result) {
    if (Number.isFinite(Number(call.result.closed_at_ms))) return Number(call.result.closed_at_ms);
    if (call.result.hit_bar_t !== undefined && call.result.hit_bar_t !== null) return Number(call.result.hit_bar_t) + BAR_MS;
  }
  if (call.score_status === 'scored' && call.expires_at_ms) return Number(call.expires_at_ms);
  return Number(call.expires_at_ms) || null;
}

function paperPositionOpenAt(existing, decisionMs) {
  for (const c of existing || []) {
    if (c.paper_action !== 'take') continue;
    const entered = Number(c.decision_at_ms) || 0;
    if (!(entered <= decisionMs)) continue;
    const closed = closedAtMsOf(c);
    if (closed === null || closed > decisionMs) return c;
  }
  return null;
}

/*
 * Build one paper call from a journal alert + its decision. Pure function:
 * the caller supplies runtime + existing calls (oldest first).
 */
export function makePaperCall({ entry, decision, runtime, existingCalls, nowMs, quote }) {
  const alert = entry || {};
  const dec = decision || {};
  const rt = runtime || {};
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const decidedMsRaw = Number(dec.decided_at_ms);
  const decidedMs = Number.isFinite(decidedMsRaw) && decidedMsRaw > 0 ? decidedMsRaw : (Date.parse(dec.at || '') || Number(Date.parse(alert.created_at || '')) || now);
  const alertCreatedMs = Date.parse(alert.created_at || alert.saved_at || '') || decidedMs;
  const inst = instrumentForAlert(alert);
  const actionNormalized = dec.action === 'trade' ? 'take' : 'skip';
  const side = dec.side === 'short' ? 'short' : 'long';
  const q = quoteMid(quoteForInstrument(quote, inst), decidedMs);
  const alertClose = finitePos(alert.close_price !== undefined ? alert.close_price : alert.price);
  const priceAtDecision = q ? q.mid : alertClose;
  const priceSource = q ? 'quote_mid' : alertClose ? 'alert_close' : null;
  const isLimit = dec.entry_type === 'limit' && dec.entry !== null && dec.entry !== undefined;
  const rawEntry = actionNormalized === 'take'
    ? (isLimit ? finitePos(dec.entry) : priceAtDecision)
    : (isLimit ? finitePos(dec.entry) : priceAtDecision);
  const stop = finitePos(dec.stop);
  const target = finitePos(dec.target);
  const expiresMs = decidedMs + PAPER_TIME_LIMIT_MS;
  const dayKey = Risk.tradingDayKey(decidedMs);

  const strategyName = alert.strategy_name === R1_STRATEGY || alert.paper_loop === R1_LOOP ? R1_STRATEGY : PAPER_STRATEGY_FIVE_MIN;
  const base = {
    paper_id: 'paper-' + alert.id,
    alert_id: alert.id,
    schema: 'vest-bot-paper-call-v1',
    mode: 'paper',
    strategy_name: strategyName,
    strategy_label: alert.strategy_label || strategyLabelFor(strategyName),
    instrument: inst.id,
    setup_profile: inst.setup_profile || null,
    symbol: inst.data_symbol,
    data_symbol: inst.data_symbol,
    display_symbol: alert.symbol || inst.display_symbol,
    test: false,
    decision_action: actionNormalized,
    side,
    entry_type: dec.entry_type === 'limit' ? 'limit' : 'market',
    entry: rawEntry,
    stop,
    target,
    lot_requested: Number.isFinite(Number(dec.lot)) ? Number(dec.lot) : null,
    reason: String(dec.reason || '').slice(0, 1000),
    decision_source: dec.source || null,
    decision_valid: !!(dec.validation && dec.validation.valid === true),
    decided_by: dec.decided_by || (dec.model && dec.model.provider) || null,
    decision_at_ms: decidedMs,
    decision_at: iso(decidedMs),
    alert_created_at: alert.created_at || null,
    alert_created_at_ms: alertCreatedMs,
    day_key: dayKey,
    ny_date: (alert.session && alert.session.ny_date) || dayKey,
    price_at_decision: priceAtDecision,
    price_source: priceSource,
    quote: q ? { bid: q.bid, ask: q.ask, mid: q.mid, at: q.at, source: q.source } : null,
    alert: {
      level_type: alert.level_type || null,
      level_label: alert.level_label || null,
      level_price: alert.level_price !== undefined ? alert.level_price : (alert.level !== undefined ? alert.level : null),
      direction_hint: alert.direction_hint || null,
      atr_14: alert.atr_14 !== undefined ? alert.atr_14 : null,
      close_price: alert.close_price !== undefined ? alert.close_price : null,
    },
    expires_at_ms: expiresMs,
    expires_at: iso(expiresMs),
    expires_note: 'paper time limit = 24h from entry (no 16:00 ET flat in paper mode)',
    paper_limits: PAPER_LIMITS_NOTE,
    paper_action: actionNormalized,
    paper_block_reasons: [],
    risk_cap_usd: null,
    paper_lot: null,
    risk_usd: null,
    risk_multiplier: 1,
    risk_budget_usd: null,
    confidence_reason: null,
    planned_r: null,
    score_status: 'unscored',
    score_note: null,
    outcome: null,
    r_multiple: null,
    result: null,
    recorded_at: iso(now),
    updated_at: iso(now),
    loop: alert.paper_loop || null,
    bar_time_ms: alert.bar_time_ms !== undefined ? alert.bar_time_ms : null,
    bar_time: alert.bar_time || null,
    bar_close_at: alert.bar_close_at || null,
    eval_at_ms: now,
    eval_at: alert.eval_at || iso(now),
    snapshot: null,
    review: null,
    chat_review: null,
  };

  if (actionNormalized === 'skip') {
    // Hypothetical: would the skipped setup have won or lost with the model's levels?
    if (dec.validation && dec.validation.valid === true && levelsValid(side, rawEntry, stop, target)) {
      base.planned_r = plannedR(side, rawEntry, stop, target);
      base.score_status = 'pending';
      base.score_note = 'skipped — scored from the would-have levels';
    } else {
      base.score_status = 'unscored';
      base.score_note = 'no valid stop/target levels (invalid answer or safety skip / timeout)';
      base.entry = null;
      base.stop = stop;
      base.target = target;
    }
    base.risk_multiplier = 1;
    base.confidence_reason = 'base 1x (no trade sized): decision was skip';
    // Every paper call gets an auto-review entry, including skips (tag = no_setup,
    // learned_filter, skipped_setup or invalid_decision).
    base.review = buildSkipReview(base);
    return base;
  }

  // Decision = take. PAPER MODE HAS NO TRADE LIMITS: collect data on every valid
  // setup (no max trades/day, concurrent trades allowed, 24/7, no day stop, no
  // session window). The risk cap is kept as information (lot sizing); live-mode
  // limits stay in Risk/content.js for real trading only.
  const blocks = [];
  if (!(dec.validation && dec.validation.valid === true)) blocks.push('decision answer was not valid');
  if (!levelsValid(side, rawEntry, stop, target)) blocks.push('entry/stop/target are not a valid ' + side + ' setup');
  const snap = rt.account_snapshot || {};
  const equity = finitePos(snap.equity);
  const mdl = finitePos(snap.max_drawdown_limit);
  const cap = Risk.computeRiskCap({ balance: equity, maxDrawdownLimit: mdl });
  const liveCapOk = cap.valid && cap.capUsd > 0;
  // Fixed-dollar-risk sizing for every new paper take: $5 base risk per trade
  // scaled by the bot's own confidence (base 1x $5, strong 1.5x $7.50, very
  // strong 2x $10). Inputs come from the alert's risk_confidence (set by the
  // 5m evaluator from real learning/scoring fields: setup_weight, side_weight,
  // trend_5m, planned_r). lots = risk$ / stop distance in points, rounded DOWN
  // to Vest's 0.0001 lot step. Below the minimum lot = skip and log.
  const rc = alert.risk_confidence && typeof alert.risk_confidence === 'object' ? alert.risk_confidence : {};
  const planRForConf = levelsValid(side, rawEntry, stop, target) ? plannedR(side, rawEntry, stop, target) : null;
  const riskConf = Risk.confidenceRisk({
    baseRiskUsd: Risk.FIXED_RISK_USD,
    setupWeight: rc.setup_weight,
    sideWeight: rc.side_weight,
    trend: rc.trend_5m || (alert.market_context && alert.market_context.trend_5m),
    side,
    plannedR: planRForConf,
  });
  let paperLot = null;
  let riskUsd = null;
  let sizing = null;
  const isBtcPaper = inst.id === 'btc';
  const btcAcct = isBtcPaper ? btcPaperAccount(rt) : null;
  if (!blocks.length) {
    if (isBtcPaper) {
      sizing = btcAcct.equity !== null && btcAcct.hardFloor !== null
        ? Risk.sizeBtcOrder({ equity: btcAcct.equity, floorEquity: btcAcct.hardFloor, entryPrice: rawEntry, stopPrice: stop })
        : { ok: false, reason: 'Account A equity or Vest hard floor unavailable for BTC sizing' };
      if (!sizing.ok) blocks.push('BTC sizing (25% of 50x equity cut to room, fees 0.0001/side): ' + (sizing.reason || 'cannot size trade') + ' — trade skipped');
      else {
        paperLot = sizing.lots;
        riskUsd = sizing.riskAtStopUsd;
      }
    } else {
      sizing = Risk.sizeFixedRisk({
        riskUsd: riskConf.riskUsd,
        entryPrice: rawEntry,
        stopPrice: stop,
        equity,
      });
      if (!sizing.ok) blocks.push('fixed-risk sizing (' + riskConf.riskMultiplier + 'x, $' + riskConf.riskUsd + '): ' + (sizing.reason || 'cannot size trade') + ' — trade skipped');
      else {
        paperLot = sizing.lots;
        riskUsd = sizing.riskAtStopUsd;
      }
    }
  }
  base.risk_cap_usd = liveCapOk ? cap.capUsd : null;
  base.paper_lot = paperLot;
  base.risk_usd = riskUsd;
  base.risk_multiplier = isBtcPaper ? 1 : riskConf.riskMultiplier;
  base.risk_budget_usd = isBtcPaper ? (btcAcct && btcAcct.room != null ? round6(btcAcct.room) : null) : riskConf.riskUsd;
  base.confidence_reason = isBtcPaper
    ? 'BTC rule: base order value = 25% of 50x equity, cut to fit room above Account A hard floor; fees 0.0001 per side included in risk at stop'
    : riskConf.confidenceReason;
  base.planned_r = planRForConf;
  base.sizing_rule = isBtcPaper ? 'btc_power_25_percent_room_cut' : 'fixed_risk_usd';
  base.fixed_risk_usd = isBtcPaper ? null : Risk.FIXED_RISK_USD;
  base.stop_distance_points = levelsValid(side, rawEntry, stop, target) ? round6(Math.abs(rawEntry - stop)) : null;
  base.slider_percent = sizing && sizing.ok ? sizing.sliderPercent : null;
  base.order_value_usd = sizing && sizing.ok ? sizing.orderValueUsd : null;
  base.margin_usd = sizing && sizing.ok ? sizing.marginUsd : null;
  base.size_leverage = isBtcPaper ? Risk.BTC_LEVERAGE : Risk.LIVE_SIZE_LEVERAGE;
  base.size_power_percent = isBtcPaper ? Risk.BTC_SIZE_POWER_PERCENT : null;
  if (isBtcPaper) {
    base.taker_fee_rate = Risk.BTC_TAKER_FEE_RATE;
    base.leverage = Risk.BTC_LEVERAGE;
    base.contract_size = sizing && sizing.contractSize != null ? sizing.contractSize : Risk.BTC_CONTRACT_SIZE;
    base.lot_value_usd = sizing && sizing.lotValueUsd != null ? sizing.lotValueUsd : null;
    base.lot_value_note = '1 lot = 1 BTC = 1 USDC per 1 USD price move (point value 1); order value = lots x price';
    base.equity_at_sizing_usd = btcAcct && btcAcct.equity != null ? round6(btcAcct.equity) : null;
    base.hard_floor_equity_usd = btcAcct && btcAcct.hardFloor != null ? round6(btcAcct.hardFloor) : null;
    base.room_usd = btcAcct && btcAcct.room != null ? round6(btcAcct.room) : null;
    base.room_left_usd = sizing && sizing.ok ? sizing.roomLeftAfterStopUsd : null;
    base.base_order_value_usd = sizing && sizing.baseOrderValueUsd != null ? sizing.baseOrderValueUsd : null;
    base.base_lots = sizing && sizing.baseLots != null ? sizing.baseLots : null;
    base.stop_adjusted = sizing ? sizing.stopAdjusted === true : null;
    base.fees_entry_usd = sizing && sizing.ok ? sizing.feesEntryUsd : null;
    base.fees_exit_est_usd = sizing && sizing.ok ? sizing.feesExitEstUsd : null;
    base.fees_round_trip_usd = sizing && sizing.ok ? sizing.feesRoundTripUsd : null;
    base.risk_at_stop_ex_fees_usd = sizing && sizing.ok ? sizing.riskAtStopExFeesUsd : null;
    base.target_rule = inst.target_rule || 'round_500_min_0_5r_tick_0_1';
    base.target_rule_label = inst.target_rule_label || 'round 500/1000 level (min 0.5R, tick 0.1)';
    base.risk_cap_note = 'BTC sizing: base order value = 25% x 50 x equity, lots cut to fit room = equity - Vest max_drawdown_limit; 1 lot = 1 BTC; taker fee 0.0001 per side; never send if risk at stop > room. Paper mode: no trade limits.';
  } else {
    base.risk_cap_note = 'lot sized from fixed $' + Risk.FIXED_RISK_USD + ' risk per trade (stop distance x lot = risk at stop); ' + (liveCapOk ? 'live risk cap $' + cap.capUsd + ' kept as information only' : 'live risk cap unavailable (placeholder $' + FALLBACK_SIZING_CAP_USD + ' kept as information only)');
  }
  if (blocks.length) {
    base.paper_action = 'skip';
    base.paper_block_reasons = blocks;
    base.reason = String(base.reason || '') + '; blocked: ' + blocks.join('; ');
    if (levelsValid(side, rawEntry, stop, target)) {
      base.score_status = 'pending';
      base.score_note = 'invalid decision — recorded with levels: ' + blocks.join('; ');
    } else {
      base.score_status = 'unscored';
      base.score_note = 'invalid levels: ' + blocks.join('; ');
      base.entry = null;
    }
    return base;
  }
  base.score_status = base.planned_r ? 'pending' : 'unscored';
  base.score_note = base.planned_r ? 'paper trade open — waiting for target/stop/24h time limit' : 'planned R invalid';
  base.snapshot = buildTradeSnapshot(base, alert, q);
  return base;
}

/* Structured review for a paper call that was not taken (no setup, learned
 * filter, invalid answer). Keeps every ledger call reviewable. */
function buildSkipReview(call) {
  const c = call || {};
  const reason = String(c.reason || '');
  const noSetup = /^no setup/i.test(reason);
  const learned = /^learned filter/i.test(reason);
  const setupType = ((c.snapshot && c.snapshot.setup && c.snapshot.setup.type) || (c.alert && c.alert.level_type) || 'no_setup');
  const isR1 = strategyNameOfCall(c) === R1_STRATEGY;
  const tag = learned ? 'learned_filter' : noSetup ? 'no_setup' : (c.score_status === 'pending' ? 'skipped_setup' : 'invalid_decision');
  const label = learned ? 'Learned filter skip' : noSetup ? (isR1 ? 'R1 sweep skip' : 'No setup on the closed 5m bar') : (c.score_status === 'pending' ? 'Skipped setup (hypothetical levels)' : 'Skipped (invalid answer / safety skip)');
  const ctx = (c.alert && c.alert.market_context) || {};
  return {
    generated_at: iso(Number(c.decision_at_ms) || Date.now()),
    source: 'rules_engine',
    paper_id: c.paper_id || null,
    instrument: c.instrument || instrumentIdOfCall(c),
    symbol: c.data_symbol || c.symbol || null,
    outcome: null,
    exit_reason: null,
    r_multiple: null,
    worked: false,
    summary: String(c.score_note || c.reason || label).slice(0, 600),
    failure_tag: tag,
    failure_label: label,
    what_to_do_better: learned ? ['The learned strategy for this instrument skipped this setup. Watch the would-have-result to confirm the filter.'] : [],
    tags: [tag, setupType, 'trend_' + (ctx.trend_5m || 'unknown'), 'vol_' + (ctx.volatility || 'unknown')].filter(Boolean),
    factors: { setup_type: setupType, side: c.side || null, trend_5m: ctx.trend_5m || 'unknown', volatility: ctx.volatility || 'unknown' },
  };
}

/* Market context for the trade snapshot: 5m trend, momentum, ATR/volatility,
 * session and spread. Pure function from closed 5m bars + quote. */
export function marketContext({ bars5, bars1m, quote, nowMs, instrument }) {
  const list = Array.isArray(bars5) ? bars5 : [];
  const last = list.length ? list[list.length - 1] : null;
  const atr = atr14(list);
  const p = Risk.nyParts(nowMs);
  const inst = defaultInstrument(instrument);
  const sess = inst.asset === 'crypto' ? 'crypto_24_7'
    : p.minuteOfDay >= 4 * 60 && p.minuteOfDay < 9 * 60 + 30 ? 'premarket'
    : p.minuteOfDay >= 9 * 60 + 30 && p.minuteOfDay < 16 * 60 ? 'regular'
    : p.minuteOfDay >= 16 * 60 && p.minuteOfDay < 18 * 60 ? 'post_close' : 'overnight';
  let trend = 'unknown';
  if (last && list.length >= 13) {
    const ref = list[list.length - 13].c;
    const diff = last.c - ref;
    const threshold = Math.max(0.5, (atr || 0) * 0.25);
    trend = diff > threshold ? 'up' : diff < -threshold ? 'down' : 'flat';
  }
  const ranges = list.slice(-20, -1).map((b) => b.h - b.l).sort((a, b) => a - b);
  const medianRange = ranges.length ? ranges[Math.floor(ranges.length / 2)] : null;
  const vol = !atr || !medianRange ? 'unknown' : atr > medianRange * 1.25 ? 'high' : atr < medianRange * 0.75 ? 'low' : 'normal';
  const q = quoteMid(quote, nowMs);
  return {
    trend_5m: trend,
    momentum_5m_points: list.length >= 2 ? round2(last.c - list[list.length - 2].c) : null,
    atr_14: atr,
    volatility: vol,
    median_range_5m: medianRange !== null ? round2(medianRange) : null,
    range_15m_points: list.length >= 4 ? round2(Math.max(...list.slice(-4).map((b) => b.h)) - Math.min(...list.slice(-4).map((b) => b.l))) : null,
    recent_closes_5m: list.slice(-6).map((b) => b.c),
    session_ny: sess,
    ny_date: p.dateKey,
    ny_minute_of_day: p.minuteOfDay,
    quote_spread: q ? round2(q.ask - q.bid) : null,
    computed_at: iso(nowMs),
  };
}

/* Full trade snapshot stored on every paper take. */
function buildTradeSnapshot(base, alert, q) {
  const a = alert || {};
  const mctx = a.market_context || { trend_5m: 'unknown', volatility: 'unknown', note: 'no candle context (alert-driven call)' };
  const cond = Array.isArray(a.rule_conditions) && a.rule_conditions.length ? a.rule_conditions.slice() : [
    'Setup from alert: ' + (a.level_label || a.level_type || 'level') + (a.level_price !== undefined && a.level_price !== null ? ' at level ' + a.level_price : ''),
    'Alert close ' + (a.close_price !== undefined ? a.close_price : '—') + ', direction hint ' + (a.direction_hint || '—'),
  ];
  if (base.entry !== null && base.stop !== null && base.target !== null) {
    const dist = Math.abs(base.entry - base.stop);
    cond.push('Entry ' + base.entry + ' (' + (base.price_source || '—') + ')');
    cond.push('Stop ' + base.stop + ' (' + round2(dist) + ' points from entry)');
    cond.push('Target ' + base.target + ' (planned ' + base.planned_r + 'R = target distance / stop distance)');
    cond.push('Lot ' + base.paper_lot + ' sized from $' + (base.risk_budget_usd != null ? base.risk_budget_usd : (base.fixed_risk_usd != null ? base.fixed_risk_usd : Risk.FIXED_RISK_USD)) + ' risk (' + (base.risk_multiplier != null ? base.risk_multiplier : 1) + 'x fixed $' + (base.fixed_risk_usd != null ? base.fixed_risk_usd : Risk.FIXED_RISK_USD) + '; ' + (base.confidence_reason || '') + '; stop distance ' + (base.stop_distance_points != null ? base.stop_distance_points : round2(Math.abs(base.entry - base.stop))) + ' points, risk at stop $' + base.risk_usd + ')' + (base.risk_cap_usd != null ? '; live risk cap $' + base.risk_cap_usd + ' kept as information only' : '; live risk cap unavailable (placeholder $' + FALLBACK_SIZING_CAP_USD + ' kept as information only)'));
  }
  cond.push(PAPER_LIMITS_NOTE);
  return {
    captured_at: iso(Number(base.decision_at_ms) || Date.now()),
    source: a.paper_loop === '5m_eval' ? '5m_loop' : 'alert',
    instrument: base.instrument || instrumentIdOfCall(base),
    symbol: base.symbol,
    setup: {
      type: a.level_type || null,
      label: a.level_label || null,
      direction_hint: a.direction_hint || null,
      level_price: a.level_price !== undefined ? a.level_price : null,
      atr_14: a.atr_14 !== undefined ? a.atr_14 : null,
      detail: a.setup_detail || null,
      zone: a.zone || null,
      rule_conditions: cond,
    },
    why_taken: base.reason,
    time: {
      bar_time: base.bar_time,
      bar_close_at: base.bar_close_at,
      eval_at: base.eval_at,
      decision_at: base.decision_at,
      alert_created_at: base.alert_created_at,
      ny_date: base.ny_date,
      session_ny: mctx.session_ny || null,
    },
    levels: {
      entry: base.entry, entry_type: base.entry_type, stop: base.stop, target: base.target,
      stop_distance_points: base.entry != null && base.stop != null ? round6(Math.abs(base.entry - base.stop)) : null,
      target_distance_points: base.entry != null && base.target != null ? round6(Math.abs(base.target - base.entry)) : null,
      planned_r: base.planned_r,
    },
    quote: q ? { bid: q.bid, ask: q.ask, mid: q.mid, at: q.at, source: q.source } : null,
    price_at_decision: base.price_at_decision,
    price_source: base.price_source,
    risk: {
      sizing_rule: base.sizing_rule || 'fixed_risk_usd',
      fixed_risk_usd: base.fixed_risk_usd != null ? base.fixed_risk_usd : Risk.FIXED_RISK_USD,
      stop_distance_points: base.stop_distance_points != null ? base.stop_distance_points : null,
      risk_cap_usd: base.risk_cap_usd,
      paper_lot: base.paper_lot,
      risk_usd: base.risk_usd,
      risk_multiplier: base.risk_multiplier != null ? base.risk_multiplier : 1,
      risk_budget_usd: base.risk_budget_usd != null ? base.risk_budget_usd : null,
      confidence_reason: base.confidence_reason || null,
      lot_requested: base.lot_requested,
      sizing_cap_usd: base.risk_cap_usd != null ? base.risk_cap_usd : FALLBACK_SIZING_CAP_USD,
      risk_cap_note: base.risk_cap_note || null,
      order_value_usd: base.order_value_usd != null ? base.order_value_usd : null,
      margin_usd: base.margin_usd != null ? base.margin_usd : null,
      size_leverage: Risk.LIVE_SIZE_LEVERAGE,
      slider_percent: base.slider_percent != null ? base.slider_percent : null,
    },
    market_context: mctx,
    paper_limits: PAPER_LIMITS_NOTE,
  };
}

/* Rebuild a snapshot for older ledger calls that were recorded before snapshots. */
export function buildSnapshotFromCall(call) {
  const c = call || {};
  const a = c.alert || {};
  const mctx = a.market_context || { trend_5m: 'unknown', volatility: 'unknown', note: 'snapshot reconstructed from ledger (no stored candle context)' };
  const cond = [
    'Setup: ' + (a.level_label || a.level_type || 'alert level') + (a.level_price != null ? ' at ' + a.level_price : ''),
    'Entry ' + c.entry + ' (' + (c.price_source || '—') + ')',
    'Stop ' + c.stop + ' (' + (c.entry != null && c.stop != null ? round2(Math.abs(c.entry - c.stop)) : '—') + ' points)',
    'Target ' + c.target + ' (planned ' + (c.planned_r != null ? c.planned_r : '—') + 'R)',
    'Lot ' + c.paper_lot + ' sized from fixed $' + (c.fixed_risk_usd != null ? c.fixed_risk_usd : Risk.FIXED_RISK_USD) + ' risk per trade' + (c.risk_cap_usd != null ? ' (live risk cap $' + c.risk_cap_usd + ' kept as information only)' : ''),
    PAPER_LIMITS_NOTE,
  ];
  return {
    captured_at: c.decision_at || iso(Number(c.decision_at_ms) || Date.now()),
    source: c.loop === '5m_eval' ? '5m_loop' : (c.loop || 'alert'),
    symbol: c.data_symbol || c.symbol || Risk.SYMBOL,
    setup: { type: a.level_type || null, label: a.level_label || null, direction_hint: a.direction_hint || null, level_price: a.level_price != null ? a.level_price : null, atr_14: a.atr_14 != null ? a.atr_14 : null, detail: null, rule_conditions: cond, reconstructed: true },
    why_taken: c.reason || null,
    time: { bar_time: c.bar_time || null, bar_close_at: c.bar_close_at || null, eval_at: c.eval_at || null, decision_at: c.decision_at || null, alert_created_at: c.alert_created_at || null, ny_date: c.ny_date || null, session_ny: mctx.session_ny || null },
    levels: { entry: c.entry, entry_type: c.entry_type, stop: c.stop, target: c.target, stop_distance_points: c.entry != null && c.stop != null ? round6(Math.abs(c.entry - c.stop)) : null, target_distance_points: c.entry != null && c.target != null ? round6(Math.abs(c.target - c.entry)) : null, planned_r: c.planned_r != null ? c.planned_r : null },
    quote: c.quote || null,
    price_at_decision: c.price_at_decision != null ? c.price_at_decision : null,
    price_source: c.price_source || null,
    risk: { sizing_rule: c.sizing_rule || 'fixed_risk_usd', fixed_risk_usd: c.fixed_risk_usd != null ? c.fixed_risk_usd : Risk.FIXED_RISK_USD, risk_cap_usd: c.risk_cap_usd != null ? c.risk_cap_usd : null, paper_lot: c.paper_lot != null ? c.paper_lot : null, risk_usd: c.risk_usd != null ? c.risk_usd : null, risk_multiplier: c.risk_multiplier != null ? c.risk_multiplier : 1, confidence_reason: c.confidence_reason || null, lot_requested: c.lot_requested != null ? c.lot_requested : null, sizing_cap_usd: c.risk_cap_usd != null ? c.risk_cap_usd : FALLBACK_SIZING_CAP_USD, risk_cap_note: c.risk_cap_note || 'lot sized from fixed $' + Risk.FIXED_RISK_USD + ' risk per trade' },
    market_context: mctx,
    paper_limits: PAPER_LIMITS_NOTE,
    reconstructed: true,
  };
}

/* Structured auto-review for a closed paper trade (no chat turn needed). */
export function buildAutoReview(call) {
  const c = call || {};
  const r = c.result || {};
  const ctx = (c.snapshot && c.snapshot.market_context) || (c.alert && c.alert.market_context) || {};
  const setupType = (c.snapshot && c.snapshot.setup && c.snapshot.setup.type) || (c.alert && c.alert.level_type) || 'unknown';
  const setupLabel = (c.snapshot && c.snapshot.setup && c.snapshot.setup.label) || (c.alert && c.alert.level_label) || setupType;
  const outcome = c.outcome || r.outcome || null;
  const exitReason = r.exit_reason || null;
  const rr = Number(c.planned_r) || null;
  const mfeR = r.mfe_r !== undefined && r.mfe_r !== null ? Number(r.mfe_r) : null;
  const maeR = r.mae_r !== undefined && r.mae_r !== null ? Number(r.mae_r) : null;
  const trend = ctx.trend_5m || 'unknown';
  const vol = ctx.volatility || 'unknown';
  const side = c.side || 'long';
  const againstTrend = (side === 'long' && trend === 'down') || (side === 'short' && trend === 'up');
  const better = [];
  let failureTag = null;
  let failureLabel = null;
  let summary = '';
  const mfeTxt = mfeR === null ? 'unknown' : '+' + Number(mfeR).toFixed(2) + 'R';
  const maeTxt = maeR === null ? 'unknown' : Number(maeR).toFixed(2) + 'R';
  const rTxt = c.r_multiple !== null && c.r_multiple !== undefined ? (Number(c.r_multiple) >= 0 ? '+' : '') + Number(c.r_multiple).toFixed(2) + 'R' : '—';
  if (exitReason === 'cash_close') {
    failureTag = outcome === 'win' ? 'r1_cash_close_win' : outcome === 'loss' ? 'r1_cash_close_loss' : 'r1_cash_close_flat';
    failureLabel = outcome === 'win' ? 'R1 cash-close win' : outcome === 'loss' ? 'R1 cash-close loss' : 'R1 cash-close flat';
    summary = 'R1 exited at the 16:00 ET cash close for ' + rTxt + ' (' + setupLabel + ', ' + side + '); neither stop nor target hit. MFE ' + mfeTxt + ', MAE ' + maeTxt + '.';
    better.push('R1 exits flat at the 16:00 ET cash close when neither stop nor target is hit; keep the rule fixed and review R1 on its own line.');
  } else if (outcome === 'win') {
    if (maeR !== null && maeR >= 0.75) {
      failureTag = 'win_after_adverse';
      failureLabel = 'Win after deep adverse move';
      summary = 'Target hit for ' + rTxt + ' (' + setupLabel + ', ' + side + '), but price first moved ' + maeTxt + ' against entry. The entry was early or the stop tight.';
      better.push('Entry was early: heat reached ' + maeTxt + ' before target. A closer entry or waiting for the retest to confirm would improve R:R.');
      better.push('Keep the setup: it reached target despite the heat.');
    } else {
      failureTag = 'clean_follow_through';
      failureLabel = 'Clean follow-through';
      summary = 'Target hit first for ' + rTxt + ' (' + setupLabel + ', ' + side + '). MFE ' + mfeTxt + ', MAE ' + maeTxt + ', 5m trend ' + trend + ', volatility ' + vol + '.';
      better.push('This setup/regime combination worked: keep taking ' + setupType + ' setups when the 5m trend is ' + trend + ' and volatility is ' + vol + '.');
      better.push('Log the entry trigger and repeat it: target was reached with ' + maeTxt + ' adverse move.');
    }
  } else if (outcome === 'loss') {
    if (mfeR !== null && mfeR >= 0.75) {
      failureTag = 'stop_too_tight';
      failureLabel = 'Stop too tight / gave back profit';
      summary = 'Stopped for -1R (' + setupLabel + ', ' + side + ') after going ' + mfeTxt + ' in favour. Stop sat inside normal noise.';
      better.push('Stop too tight: the trade reached ' + mfeTxt + ' before stopping. Give more room (wider ATR multiple) or move to break-even only after +1R.');
      better.push('Consider a partial exit or trailing stop once MFE passes +0.75R.');
    } else if (againstTrend) {
      failureTag = 'wrong_regime';
      failureLabel = 'Wrong regime (counter-trend)';
      summary = 'Stopped for -1R (' + setupLabel + ', ' + side + ') while the 5m trend was ' + trend + '. MFE ' + mfeTxt + ', MAE ' + maeTxt + '.';
      better.push('Wrong regime: the trade was against the 5m trend (' + trend + '). Require the level reaction to agree with trend, or wait for a trend break.');
      better.push('Add a regime filter for ' + setupType + ': skip ' + side + ' setups when 5m trend is ' + trend + '.');
    } else if (mfeR !== null && mfeR <= 0.15) {
      failureTag = 'entry_late_wrong_direction';
      failureLabel = 'Entry late / adverse from the start';
      summary = 'Stopped for -1R (' + setupLabel + ', ' + side + '); price barely moved in favour after entry (MFE ' + mfeTxt + ', MAE ' + maeTxt + '). Entry was late or direction wrong.';
      better.push('Entry late: MFE was only ' + mfeTxt + '. Wait for a clearer 1m/5m trigger closer to the level and avoid chasing.');
      better.push('Check the spread/quote and whether the level had already been broken before entering.');
    } else {
      failureTag = 'level_weak';
      failureLabel = 'Weak level / no follow-through';
      summary = 'Stopped for -1R (' + setupLabel + ', ' + side + ') after small favourable progress (MFE ' + mfeTxt + ', MAE ' + maeTxt + ').';
      better.push('Level was weak: look for confluence (round-100 + FVG or premarket level) and a clean hold/rejection before taking ' + setupType + '.');
      better.push('Regime was 5m ' + trend + ', volatility ' + vol + '; require momentum agreement before entry.');
    }
  } else if (outcome === 'flat') {
    if (mfeR !== null && mfeR < 0.5 && maeR !== null && maeR < 0.5) {
      failureTag = 'time_limit_chop';
      failureLabel = 'Chop / no follow-through (time exit)';
      summary = 'Time exit at 0R (' + setupLabel + ', ' + side + '): price chopped between stop and target (MFE ' + mfeTxt + ', MAE ' + maeTxt + ').';
      better.push('Choppy market: require momentum confirmation or a tighter target before taking ' + setupType + ' in ' + vol + ' volatility.');
      better.push('Time exit returned 0R; a nearer target could convert small moves into wins, or skip low-momentum setups.');
    } else {
      failureTag = 'time_limit_no_followthrough';
      failureLabel = 'Time limit exit / no target hit';
      summary = 'Time exit at 0R (' + setupLabel + ', ' + side + '); MFE ' + mfeTxt + ', MAE ' + maeTxt + ' but target was not reached.';
      better.push('Target was too far for the move seen (MFE ' + mfeTxt + ' vs planned ' + (rr || 1.5) + 'R). Consider taking partial profit or scaling the target to volatility (' + vol + ').');
      better.push('Review ' + setupType + ' target size when 5m trend is ' + trend + '.');
    }
  } else {
    failureTag = 'pending';
    failureLabel = 'Trade still open';
    summary = 'Trade is still open.';
    better.push('Wait for the outcome.');
  }
  const tags = [failureTag, setupType, 'trend_' + trend, 'vol_' + vol].filter(Boolean);
  return {
    generated_at: iso(Date.now()),
    source: 'auto_review',
    paper_id: c.paper_id || null,
    instrument: instrumentIdOfCall(c),
    symbol: c.data_symbol || c.symbol || null,
    outcome,
    exit_reason: exitReason,
    r_multiple: c.r_multiple !== null && c.r_multiple !== undefined ? c.r_multiple : null,
    worked: outcome === 'win',
    summary,
    failure_tag: failureTag,
    failure_label: failureLabel,
    what_to_do_better: better,
    tags,
    factors: { mfe_r: mfeR, mae_r: maeR, trend_5m: trend, volatility: vol, session_ny: ctx.session_ny || null, setup_type: setupType, side, planned_r: rr },
  };
}

/* Upgrade older ledger calls: add snapshot + auto-review (no chat turn). */
export function enrichPaperCallMemory(call) {
  const c = call || {};
  if (c.paper_action !== 'take') {
    // Paper calls that were skipped still get an auto-review entry once.
    if (c.paper_action === 'skip' && !c.review) {
      const out = { ...c, review: buildSkipReview(c), updated_at: iso(Date.now()) };
      return { call: out, changed: true };
    }
    return { call: c, changed: false };
  }
  let changed = false;
  const out = { ...c };
  if (out.paper_limits === undefined) { out.paper_limits = PAPER_LIMITS_NOTE; changed = true; }
  if (!out.snapshot) { out.snapshot = buildSnapshotFromCall(out); changed = true; }
  if (out.score_status === 'scored' && !out.review) { out.review = buildAutoReview(out); changed = true; }
  if (changed) out.updated_at = iso(Date.now());
  return { call: out, changed };
}

/*
 * Score one paper call from real 1m bars (ascending open time). Pure function.
 * Outcome: win = target hit first, loss = stop hit first (a bar that touches
 * both is counted as a loss, conservative), flat = neither before the call's
 * time limit (24h for paper-mode calls; 16:00 ET for earlier calls).
 * R: +planned_r on a win, -1 on a loss, 0 on flat. MFE/MAE are recorded in
 * points and R. Closed paper takes get a structured auto-review.
 */
export function scoreCall(call, bars, nowMs) {
  const c = { ...call };
  if (c.score_status === 'scored' || c.score_status === 'unscored') return c;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const side = c.side === 'short' ? 'short' : 'long';
  const entry = finitePos(c.entry);
  const stop = finitePos(c.stop);
  const target = finitePos(c.target);
  if (!levelsValid(side, entry, stop, target)) {
    c.score_status = 'unscored';
    c.score_note = 'invalid levels';
    c.updated_at = iso(now);
    return c;
  }
  const pr = plannedR(side, entry, stop, target);
  if (!pr) {
    c.score_status = 'unscored';
    c.score_note = 'planned R invalid';
    c.updated_at = iso(now);
    return c;
  }
  c.planned_r = pr;
  const startMs = Math.ceil(Number(c.decision_at_ms) / BAR_MS) * BAR_MS;
  const expiresMs = Number(c.expires_at_ms) || (Number(c.decision_at_ms) + PAPER_TIME_LIMIT_MS);
  const list = (Array.isArray(bars) ? bars : [])
    .map((b) => ({ t: Number(b.t), o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c) }))
    .filter((b) => Number.isFinite(b.t) && [b.o, b.h, b.l, b.c].every(Number.isFinite))
    .sort((a, b) => a.t - b.t);
  const isLimit = c.entry_type === 'limit';
  const riskDist = Math.abs(entry - stop);
  let entered = !isLimit;
  let barsUsed = 0;
  let lastBarT = null;
  let lastClose = null;
  let mfePoints = 0;
  let maePoints = 0;

  const finish = (outcome, exitPrice, barT, note, ambiguous, exitReason, exitAtMs, rOverride, cashClose) => {
    const closedAt = exitAtMs !== undefined ? exitAtMs : (barT !== null ? barT + BAR_MS : expiresMs);
    c.score_status = 'scored';
    c.outcome = outcome;
    c.r_multiple = rOverride !== undefined ? round2(rOverride) : (outcome === 'win' ? pr : outcome === 'loss' ? -1 : 0);
    c.score_note = note;
    const mfeR = riskDist > 0 ? round2(mfePoints / riskDist) : null;
    const maeR = riskDist > 0 ? round2(maePoints / riskDist) : null;
    const riskUsdVal = finitePos(c.risk_usd);
    const lotVal = finitePos(c.paper_lot);
    const grossPoints = side === 'long' ? exitPrice - entry : entry - exitPrice;
    const pnlUsd = rOverride !== undefined
      ? (lotVal ? round6(grossPoints * lotVal) : (riskUsdVal ? round6(c.r_multiple * riskUsdVal) : null))
      : (riskUsdVal ? round6(c.r_multiple * riskUsdVal) : (lotVal ? round6(grossPoints * lotVal) : null));
    c.result = {
      outcome,
      r_multiple: c.r_multiple,
      exit_price: exitPrice,
      exit_at: iso(closedAt),
      exit_reason: exitReason,
      entry_price: entry,
      hit_bar_t: barT,
      hit_at: barT !== null ? iso(barT) : null,
      closed_at_ms: closedAt,
      bars_used: barsUsed,
      mfe_points: round6(mfePoints),
      mae_points: round6(maePoints),
      mfe_r: mfeR,
      mae_r: maeR,
      gross_points: round6(grossPoints),
      risk_usd: riskUsdVal,
      pnl_usd: pnlUsd,
      ambiguous_bar_loss: ambiguous === true,
      expired_1600: cashClose === true,
      note,
    };
    c.scored_at = iso(now);
    c.updated_at = iso(now);
    if (c.paper_action === 'take' || c.paper_action === 'skip') c.review = buildAutoReview(c);
    return c;
  };

  for (const b of list) {
    if (b.t < startMs) continue;
    if (b.t >= expiresMs) break;
    barsUsed++;
    lastBarT = b.t;
    lastClose = b.c;
    if (!entered) {
      const touched = side === 'long' ? b.l <= entry : b.h >= entry;
      if (!touched) continue;
      entered = true;
      const fav = side === 'long' ? b.h - entry : entry - b.l;
      const adv = side === 'long' ? entry - b.l : b.h - entry;
      if (fav > mfePoints) mfePoints = fav;
      if (adv > maePoints) maePoints = adv;
      // Filled at the limit inside this bar. If stop is also inside the bar,
      // assume the stop came first (conservative).
      const stopInBar = side === 'long' ? b.l <= stop : b.h >= stop;
      const targetInBar = side === 'long' ? b.h >= target : b.l <= target;
      if (stopInBar) return finish('loss', stop, b.t, 'limit filled then stop hit in the same bar (conservative)', targetInBar, 'stop');
      if (targetInBar) return finish('win', target, b.t, 'limit filled then target hit in the same bar', false, 'target');
      continue;
    }
    const fav = side === 'long' ? b.h - entry : entry - b.l;
    const adv = side === 'long' ? entry - b.l : b.h - entry;
    if (fav > mfePoints) mfePoints = fav;
    if (adv > maePoints) maePoints = adv;
    const stopHit = side === 'long' ? b.l <= stop : b.h >= stop;
    const targetHit = side === 'long' ? b.h >= target : b.l <= target;
    if (stopHit && targetHit) {
      return finish('loss', stop, b.t, 'bar touched both stop and target — counted as loss (conservative)', true, 'stop');
    }
    if (stopHit) return finish('loss', stop, b.t, 'stop hit first', false, 'stop');
    if (targetHit) return finish('win', target, b.t, 'target hit first', false, 'target');
  }

  // Neither stop nor target yet.
  if (now >= expiresMs) {
    const exitPx = lastClose !== null ? round6(lastClose) : entry;
    if (strategyNameOfCall(c) === R1_STRATEGY) {
      // R1 exits flat at the 16:00 ET cash close; the exit is at the last
      // traded price and carries its real R and dollar P&L (not a 0R timeout).
      const gross = (exitPx - entry) * (side === 'long' ? 1 : -1);
      const rRaw = riskDist > 0 ? gross / riskDist : 0;
      const outcome = rRaw > 0.0001 ? 'win' : rRaw < -0.0001 ? 'loss' : 'flat';
      const note = 'R1 cash close 16:00 ET — neither stop nor target hit; exit ' + exitPx + ' for ' + (rRaw >= 0 ? '+' : '') + round2(rRaw).toFixed(2) + 'R';
      return finish(outcome, exitPx, null, note, false, 'cash_close', expiresMs, rRaw, true);
    }
    return finish('flat', exitPx, null, 'flat at the time limit — neither stop nor target hit', false, 'time_limit', expiresMs);
  }
  c.score_status = 'pending';
  c.score_note = entered
    ? 'open — waiting for target/stop/time limit (bars seen: ' + barsUsed + (lastBarT ? ', last ' + iso(lastBarT) : '') + ')'
    : 'limit not touched yet — waiting for price to reach ' + entry;
  c.updated_at = iso(now);
  return c;
}

export function isFinalCall(c) {
  return c && (c.score_status === 'scored' || c.score_status === 'unscored');
}

export function computeScoreboard(calls, nowMs, opts) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const strategy = opts && opts.strategy ? String(opts.strategy) : PAPER_STRATEGY_FIVE_MIN;
  const list = (Array.isArray(calls) ? calls : []).filter((c) => c && c.test !== true && (strategy === 'all' || strategyNameOfCall(c) === strategy));
  const latest = new Map();
  for (const c of list) latest.set(c.paper_id || c.alert_id, c);
  const all = Array.from(latest.values());
  const mk = (subset) => {
    const scored = subset.filter((c) => c.score_status === 'scored');
    const wins = scored.filter((c) => c.outcome === 'win').length;
    const losses = scored.filter((c) => c.outcome === 'loss').length;
    const flats = scored.filter((c) => c.outcome === 'flat').length;
    const decided = wins + losses;
    const netR = round2(scored.reduce((s, c) => s + (Number(c.r_multiple) || 0), 0));
    const usdRows = scored.filter((c) => Number.isFinite(Number(c.result && c.result.pnl_usd)));
    const netUsd = round6(usdRows.reduce((s, c) => s + Number(c.result.pnl_usd), 0));
    return {
      calls: subset.length,
      takes: subset.filter((c) => c.paper_action === 'take').length,
      skips: subset.filter((c) => c.paper_action === 'skip').length,
      scored: scored.length,
      pending: subset.filter((c) => c.score_status === 'pending').length,
      unscored: subset.filter((c) => c.score_status === 'unscored').length,
      wins,
      losses,
      flats,
      win_rate: decided > 0 ? round2((wins / decided) * 100) / 100 : null,
      net_r: netR,
      avg_r: scored.length ? round2(netR / scored.length) : null,
      net_usd: netUsd,
      avg_usd: usdRows.length ? round6(netUsd / usdRows.length) : null,
      avg_mfe_r: scored.length ? round2(scored.reduce((s, c) => s + (Number(c.result && c.result.mfe_r) || 0), 0) / scored.length) : null,
      avg_mae_r: scored.length ? round2(scored.reduce((s, c) => s + (Number(c.result && c.result.mae_r) || 0), 0) / scored.length) : null,
      open_takes: subset.filter((c) => c.paper_action === 'take' && c.score_status === 'pending').length,
    };
  };
  const overall = mk(all);
  const takes = mk(all.filter((c) => c.paper_action === 'take'));
  const skips = mk(all.filter((c) => c.paper_action === 'skip'));
  const dayKeys = Array.from(new Set(all.map((c) => c.day_key).filter(Boolean))).sort();
  return {
    mode: 'paper',
    strategy,
    strategy_label: strategy === 'all' ? 'All strategies' : strategyLabelFor(strategy),
    generated_at: iso(now),
    calls: overall.calls,
    count: overall.calls,
    scored: overall.scored,
    pending: overall.pending,
    unscored: overall.unscored,
    takes: overall.takes,
    skips: overall.skips,
    wins: overall.wins,
    losses: overall.losses,
    flats: overall.flats,
    win_rate: overall.win_rate,
    net_r: overall.net_r,
    avg_r: overall.avg_r,
    net_usd: overall.net_usd,
    avg_usd: overall.avg_usd,
    open_takes: overall.open_takes,
    take: takes,
    skip: skips,
    days: dayKeys.length,
    last_call_at: all.length ? all.map((c) => c.decision_at).sort().slice(-1)[0] : null,
    note: 'wins/losses/win_rate/net_r count every scored call: taken paper trades at their result, skipped calls at the would-have result. flat = neither stop nor target before 16:00 ET.',
  };
}

export function paperCallsFile(dataRoot) {
  return path.join(dataRoot, 'paper-calls.jsonl');
}

/* Cache of the parsed ledger (latest line per paper_id across monthly archives
 * + live file, oldest call first). Files are streamed line by line and never
 * held as one string or split line array (that caused the 2026-12-21 heap
 * out-of-memory crash). The cache is reused until a file size or mtime changes. */
const LEDGER_CACHE = { file: null, liveSize: -1, liveMtimeMs: -1, archiveSig: '', byId: new Map(), calls: [] };

export function clearPaperCallsCache() {
  LEDGER_CACHE.file = null;
  LEDGER_CACHE.liveSize = -1;
  LEDGER_CACHE.liveMtimeMs = -1;
  LEDGER_CACHE.archiveSig = '';
  LEDGER_CACHE.byId = new Map();
  LEDGER_CACHE.calls = [];
}

async function archiveSignature(archives) {
  const parts = [];
  for (const a of archives) {
    try {
      const st = await fs.stat(a.file);
      parts.push(a.name + ':' + st.size + ':' + st.mtimeMs);
    } catch {
      parts.push(a.name + ':missing');
    }
  }
  return parts.join('|');
}

/* Read the ledger history: monthly archives first, then the live file (latest
 * line per paper_id wins). Oldest call first. */
export async function readPaperCalls(dataRoot) {
  const file = paperCallsFile(dataRoot);
  const archives = await listArchiveFiles(dataRoot);
  let st = null;
  try {
    st = await fs.stat(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') st = null;
    else throw err;
  }
  if (!st && !archives.length) return [];
  const archiveSig = await archiveSignature(archives);
  const liveSize = st ? st.size : -1;
  const liveMtimeMs = st ? st.mtimeMs : -1;
  if (LEDGER_CACHE.file === file && LEDGER_CACHE.liveSize === liveSize && LEDGER_CACHE.liveMtimeMs === liveMtimeMs && LEDGER_CACHE.archiveSig === archiveSig) {
    return LEDGER_CACHE.calls.slice();
  }
  const latest = new Map();
  for (const a of archives) {
    const sc = await scanLedgerFile(a.file, { gzip: true });
    for (const [k, rec] of sc.byId) latest.set(k, rec);
  }
  if (st) {
    const live = await scanLedgerFile(file);
    for (const [k, rec] of live.byId) latest.set(k, rec);
  }
  const calls = sortCalls(Array.from(latest.values()));
  LEDGER_CACHE.file = file;
  LEDGER_CACHE.liveSize = liveSize;
  LEDGER_CACHE.liveMtimeMs = liveMtimeMs;
  LEDGER_CACHE.archiveSig = archiveSig;
  LEDGER_CACHE.byId = latest;
  LEDGER_CACHE.calls = calls;
  return calls.slice();
}

/* Append one record. Skipped when the current record for that paper_id is
 * already identical, so a pending call is never re-written on a tick with no
 * change. A trade therefore writes at most twice: open, then closed. */
export async function appendPaperCall(dataRoot, call) {
  await fs.mkdir(dataRoot, { recursive: true });
  const file = paperCallsFile(dataRoot);
  const key = ledgerKey(call);
  let rec = call;
  if (key && LEDGER_CACHE.file === file && LEDGER_CACHE.byId) {
    const prev = LEDGER_CACHE.byId.get(key);
    // A scoring/enrichment pass can write a copy of a call that was read
    // before a live fill/exit update. Never let an older live status (or a
    // missing live block) overwrite a newer one.
    if (prev && prev.live && typeof prev.live === 'object') {
      const rank = (s) => (s === 'closed' ? 3 : s === 'filled' ? 2 : s === 'skipped' ? 1 : 0);
      const curRank = rank(prev.live.status);
      const newRank = rec.live && typeof rec.live === 'object' ? rank(rec.live.status) : -1;
      if (newRank < curRank) rec = { ...rec, live: prev.live };
    }
    if (prev && stableStringify(prev) === stableStringify(rec)) return rec;
  }
  const line = JSON.stringify(rec) + '\n';
  await fs.appendFile(file, line, 'utf8');
  if (key && LEDGER_CACHE.file === file && LEDGER_CACHE.byId) {
    LEDGER_CACHE.byId.set(key, JSON.parse(line));
    LEDGER_CACHE.calls = sortCalls(Array.from(LEDGER_CACHE.byId.values()));
    try {
      const st = await fs.stat(file);
      LEDGER_CACHE.liveSize = st.size;
      LEDGER_CACHE.liveMtimeMs = st.mtimeMs;
    } catch {}
  }
  return rec;
}

/*
 * Record the paper call for one alert decision. Returns {call, created} or
 * null when the alert already has a paper call / is a test alert.
 */
export async function recordPaperCall({ dataRoot, entry, decision, runtime, nowMs, quote }) {
  if (!entry || !entry.id || entry.test === true || !decision) return null;
  if (entry.kind === 'test_trade_proof' || entry.decision && entry.decision.source === 'manual_order_path_proof') return null;
  if (!decision.action) return null;
  const existing = await readPaperCalls(dataRoot);
  const pid = 'paper-' + entry.id;
  if (existing.some((c) => c.paper_id === pid)) return { call: existing.find((c) => c.paper_id === pid), created: false };
  const call = makePaperCall({ entry, decision, runtime, existingCalls: existing, nowMs, quote });
  await appendPaperCall(dataRoot, call);
  return { call, created: true };
}

/* Backfill paper calls for journal alerts that have a decision but no ledger line. */
export async function backfillPaperLedger({ dataRoot, entries, runtime, nowMs }) {
  const ledger = await readPaperCalls(dataRoot);
  const seen = new Set(ledger.map((c) => c.alert_id));
  const existing = ledger.slice();
  const added = [];
  const sorted = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && e.id && e.decision && e.decision.action && e.test !== true && e.kind !== 'test_trade_proof')
    .slice()
    .sort((a, b) => (Date.parse(a.created_at || a.saved_at || 0) || 0) - (Date.parse(b.created_at || b.saved_at || 0) || 0));
  for (const e of sorted) {
    if (seen.has(e.id)) continue;
    const decidedMs = Number(e.decision.decided_at_ms) || Date.parse(e.decision.at || '') || Date.parse(e.created_at || '') || nowMs;
    const call = makePaperCall({ entry: e, decision: e.decision, runtime, existingCalls: existing, nowMs: Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now(), quote: e.quote || null });
    // Historical calls keep their original decision time.
    call.decision_at_ms = decidedMs;
    call.decision_at = iso(decidedMs);
    call.day_key = Risk.tradingDayKey(decidedMs);
    call.expires_at_ms = nextCloseMs(decidedMs);
    call.expires_at = iso(call.expires_at_ms);
    call.backfilled = true;
    await appendPaperCall(dataRoot, call);
    existing.push(call);
    seen.add(e.id);
    added.push(call);
  }
  return { added, calls: existing };
}

/* --------------------------------------------------------------------------
 * Automatic 5-minute paper evaluation loop (server side, no chat turn needed)
 * -------------------------------------------------------------------------- */

const FIVE_MIN_MS = 5 * 60000;

export function closed5mFrom1m(bars1m, nowMs) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const buckets = new Map();
  for (const b of bars1m || []) {
    const t = Number(b && b.t);
    if (!Number.isFinite(t)) continue;
    // Only fully closed 1m bars (open + 60s <= now) are used.
    if (t + BAR_MS > now) continue;
    const t5 = Math.floor(t / FIVE_MIN_MS) * FIVE_MIN_MS;
    if (t5 + FIVE_MIN_MS > now) continue;
    let g = buckets.get(t5);
    if (!g) { g = { t: t5, o: null, h: -Infinity, l: Infinity, c: null, v: 0, count: 0 }; buckets.set(t5, g); }
    const bb = { t, o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c), v: Number(b.v) || 0 };
    if (![bb.o, bb.h, bb.l, bb.c].every(Number.isFinite)) continue;
    if (g.count === 0 || t < g.firstT) { g.o = bb.o; g.firstT = t; }
    if (t > (g.lastT === undefined ? -Infinity : g.lastT)) { g.c = bb.c; g.lastT = t; }
    if (bb.h > g.h) g.h = bb.h;
    if (bb.l < g.l) g.l = bb.l;
    g.v += bb.v;
    g.count++;
  }
  return Array.from(buckets.values())
    .filter((g) => g.count > 0 && g.o !== null && g.c !== null && Number.isFinite(g.h) && Number.isFinite(g.l))
    .sort((a, b) => a.t - b.t);
}

export function atr14(bars) {
  const list = (bars || []).slice();
  if (list.length < 2) return null;
  const trs = [];
  for (let i = 1; i < list.length; i++) {
    const b = list[i];
    const pc = list[i - 1].c;
    trs.push(Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc)));
  }
  const last = trs.slice(-14);
  if (!last.length) return null;
  const v = last.reduce((a, x) => a + x, 0) / last.length;
  return v > 0 ? round6(v) : null;
}

function nyDateKeyOf(ms) {
  const p = Risk.nyParts(ms);
  return p.dateKey;
}

function premarketLevelsFrom1m(bars1m, nowMs) {
  const p = Risk.nyParts(nowMs);
  // Premarket high/low only exists on the same NY day and is used 04:00-16:00 ET.
  if (!(p.minuteOfDay >= 4 * 60 && p.minuteOfDay <= 16 * 60)) return null;
  const dayKey = nyDateKeyOf(nowMs);
  let high = -Infinity;
  let low = Infinity;
  let count = 0;
  for (const b of bars1m || []) {
    const t = Number(b && b.t);
    if (!Number.isFinite(t)) continue;
    const bt = Risk.nyParts(t);
    if (bt.dateKey !== dayKey) continue;
    if (!(bt.minuteOfDay >= 4 * 60 && bt.minuteOfDay < 9 * 60 + 30)) continue;
    if (Number(b.h) > high) high = Number(b.h);
    if (Number(b.l) < low) low = Number(b.l);
    count++;
  }
  if (count < 5) return null;
  return { high: round6(high), low: round6(low), bars: count, dateKey: dayKey };
}

/* Prior UTC day high/low from closed 5m bars (used when the instrument has no
 * premarket, e.g. crypto 24/7 perps). Needs most of the prior UTC day: 288 5m
 * bars per day, require at least 100 so a partial history does not count. */
function priorDayLevelsFrom5m(bars5, nowMs) {
  const nowDayStart = Math.floor(nowMs / 86400000) * 86400000;
  const prevStart = nowDayStart - 86400000;
  let high = -Infinity;
  let low = Infinity;
  let count = 0;
  for (const b of bars5 || []) {
    const t = Number(b && b.t);
    if (!Number.isFinite(t)) continue;
    if (t < prevStart || t >= nowDayStart) continue;
    const h = Number(b.h);
    const l = Number(b.l);
    if (!(Number.isFinite(h) && Number.isFinite(l))) continue;
    if (h > high) high = h;
    if (l < low) low = l;
    count++;
  }
  if (count < 100) return null;
  const d = new Date(prevStart).toISOString().slice(0, 10);
  return { high: round6(high), low: round6(low), bars: count, dateKey: d };
}

/* Deterministic 5-minute setup check using rules.md: round-100 touch, FVG
 * retest (gap >= 0.5 x ATR14) or the session level: premarket high/low for
 * index instruments (NDX), prior UTC day high/low for crypto (no premarket). */
export function detect5mSetup({ bars5, bars1m, bars5History, nowMs, settings, instrument }) {
  const st = settings || {};
  const inst = defaultInstrument(instrument);
  const roundStep = Number(inst.round_step) > 0 ? Number(inst.round_step) : 100;
  const fvgMult = Number.isFinite(Number(st.fvg_atr_multiple)) ? Number(st.fvg_atr_multiple) : 0.5;
  const list = Array.isArray(bars5) ? bars5 : [];
  if (list.length < 16) return { setup: false, reason: 'not enough closed 5m bars for ATR14 (' + list.length + ')' };
  const atr = atr14(list);
  if (!(atr > 0)) return { setup: false, reason: 'ATR14 unavailable' };
  const bar = list[list.length - 1];
  const prev = list[list.length - 2];
  const barNy = Risk.nyParts(bar.t + FIVE_MIN_MS);
  const barTxt = 'bar ' + iso(bar.t).slice(11, 16) + 'Z (close ' + iso(bar.t + FIVE_MIN_MS).slice(11, 16) + 'Z)';

  // 1) Round-level touch on the closed 5m bar. NDX: round 100. BTC: round
  //    500 and 1000 (both steps are real levels; nearest touch wins).
  const roundSteps = Array.isArray(inst.round_steps) && inst.round_steps.length ? inst.round_steps.map(Number).filter((x) => x > 0) : [roundStep];
  const candidateMap = new Map();
  for (const step of roundSteps) {
    const base = Math.round(bar.c / step) * step;
    for (const mult of [-1, 0, 1]) {
      const lvl = base + mult * step;
      if (!(lvl > 0) || lvl < bar.l || lvl > bar.h) continue;
      const key = lvl.toFixed(6);
      const existing = candidateMap.get(key);
      if (!existing || step > existing.step) candidateMap.set(key, { level: lvl, step });
    }
  }
  const candidates = Array.from(candidateMap.values()).sort((a, b) => Math.abs(a.level - bar.c) - Math.abs(b.level - bar.c));
  if (candidates.length) {
    const cand = candidates[0];
    const level = cand.level;
    const lstep = cand.step;
    if (bar.c > level) {
      return { setup: true, side: 'long', level_type: 'round_' + lstep, level_label: 'Round ' + lstep + ' (' + level + ') touch, closed above', level_price: level, direction_hint: prev && prev.c < level ? 'from below' : 'above', atr, rule_conditions: ['Round ' + lstep + ' level ' + level + ' is inside the closed 5m bar range [' + bar.l + ', ' + bar.h + ']', 'Closed 5m candle ' + barTxt + ' closed above ' + level + ' (C ' + bar.c + ') → long bias', 'Direction hint: ' + (prev && prev.c < level ? 'touched from below' : 'held above'), 'ATR14 (5m) = ' + round2(atr) + '; stop and target computed from ATR and level'], detail: 'round-' + lstep + ' ' + level + ' touched, ' + barTxt + ' O ' + bar.o + ' H ' + bar.h + ' L ' + bar.l + ' C ' + bar.c + ' closed above the level' };
    }
    if (bar.c < level) {
      return { setup: true, side: 'short', level_type: 'round_' + lstep, level_label: 'Round ' + lstep + ' (' + level + ') touch, closed below', level_price: level, direction_hint: prev && prev.c > level ? 'from above' : 'below', atr, rule_conditions: ['Round ' + lstep + ' level ' + level + ' is inside the closed 5m bar range [' + bar.l + ', ' + bar.h + ']', 'Closed 5m candle ' + barTxt + ' closed below ' + level + ' (C ' + bar.c + ') → short bias', 'Direction hint: ' + (prev && prev.c > level ? 'touched from above' : 'held below'), 'ATR14 (5m) = ' + round2(atr) + '; stop and target computed from ATR and level'], detail: 'round-' + lstep + ' ' + level + ' touched, ' + barTxt + ' O ' + bar.o + ' H ' + bar.h + ' L ' + bar.l + ' C ' + bar.c + ' closed below the level' };
    }
  }

  // 2) FVG retest: gap formed in the last 6 closed bars, retested by the latest bar.
  for (let i = list.length - 1; i >= Math.max(2, list.length - 6); i--) {
    const a = list[i - 2], c = list[i];
    if (!a || !c) continue;
    if (a.h < c.l) {
      const gap = c.l - a.h;
      if (gap >= fvgMult * atr) {
        const zLow = a.h, zHigh = c.l;
        if (bar.l <= zHigh && bar.c > zLow && bar.c >= zHigh * 0.999) {
          return { setup: true, side: 'long', level_type: 'fvg', level_label: 'Bullish FVG retest (' + zLow + '-' + zHigh + ')', level_price: zLow, direction_hint: 'from above', atr, zone: { low: zLow, high: zHigh, gap, created_bar_t: c.t }, rule_conditions: ['Bullish 5m FVG zone ' + zLow + '-' + zHigh + ' (gap ' + round2(gap) + ' >= ' + fvgMult + ' × ATR14 ' + round2(atr) + ') formed in the last 6 closed bars', 'Latest closed 5m bar ' + barTxt + ' low ' + bar.l + ' <= zone high ' + zHigh + ' (retest)', 'Latest close ' + bar.c + ' held above zone low ' + zLow + ' → long bias', 'ATR14 (5m) = ' + round2(atr) + '; stop 1.5 × ATR below the zone low'], detail: 'bullish 5m FVG ' + zLow + '-' + zHigh + ' (gap ' + round2(gap) + ' >= ' + fvgMult + 'xATR ' + round2(atr) + ') retested and held, ' + barTxt + ' C ' + bar.c };
        }
      }
    }
    if (a.l > c.h) {
      const gap = a.l - c.h;
      if (gap >= fvgMult * atr) {
        const zLow = c.h, zHigh = a.l;
        if (bar.h >= zLow && bar.c < zHigh && bar.c <= zLow * 1.001) {
          return { setup: true, side: 'short', level_type: 'fvg', level_label: 'Bearish FVG retest (' + zLow + '-' + zHigh + ')', level_price: zHigh, direction_hint: 'from below', atr, zone: { low: zLow, high: zHigh, gap, created_bar_t: c.t }, rule_conditions: ['Bearish 5m FVG zone ' + zLow + '-' + zHigh + ' (gap ' + round2(gap) + ' >= ' + fvgMult + ' × ATR14 ' + round2(atr) + ') formed in the last 6 closed bars', 'Latest closed 5m bar ' + barTxt + ' high ' + bar.h + ' >= zone low ' + zLow + ' (retest)', 'Latest close ' + bar.c + ' rejected below zone high ' + zHigh + ' → short bias', 'ATR14 (5m) = ' + round2(atr) + '; stop 1.5 × ATR above the zone high'], detail: 'bearish 5m FVG ' + zLow + '-' + zHigh + ' (gap ' + round2(gap) + ' >= ' + fvgMult + 'xATR ' + round2(atr) + ') retested and rejected, ' + barTxt + ' C ' + bar.c };
        }
      }
    }
  }

  // 3) Session level touch.
  if (inst.session_levels === 'prior_day') {
    // Crypto has no premarket: use the prior UTC day high/low.
    const pd = priorDayLevelsFrom5m(bars5History, nowMs);
    if (pd) {
      if (bar.h >= pd.high && bar.c < pd.high) {
        return { setup: true, side: 'short', level_type: 'prior_day_high', level_label: 'Prior-day high (' + pd.high + ') rejection', level_price: pd.high, direction_hint: 'from below', atr, rule_conditions: ['Prior-day high ' + pd.high + ' (high of UTC day ' + pd.dateKey + ', ' + pd.bars + ' closed 5m bars) is inside the closed 5m bar range [' + bar.l + ', ' + bar.h + ']', 'Latest closed 5m bar ' + barTxt + ' touched ' + pd.high + ' and closed below it (C ' + bar.c + ') → short bias', 'ATR14 (5m) = ' + round2(atr) + '; stop 1.5 × ATR above the level'], detail: 'prior-day high ' + pd.high + ' touched and rejected, ' + barTxt + ' C ' + bar.c };
      }
      if (bar.l <= pd.low && bar.c > pd.low) {
        return { setup: true, side: 'long', level_type: 'prior_day_low', level_label: 'Prior-day low (' + pd.low + ') hold', level_price: pd.low, direction_hint: 'from above', atr, rule_conditions: ['Prior-day low ' + pd.low + ' (low of UTC day ' + pd.dateKey + ', ' + pd.bars + ' closed 5m bars) is inside the closed 5m bar range [' + bar.l + ', ' + bar.h + ']', 'Latest closed 5m bar ' + barTxt + ' touched ' + pd.low + ' and closed above it (C ' + bar.c + ') → long bias', 'ATR14 (5m) = ' + round2(atr) + '; stop 1.5 × ATR below the level'], detail: 'prior-day low ' + pd.low + ' touched and held, ' + barTxt + ' C ' + bar.c };
      }
    }
  } else {
    // Premarket high/low touch (same NY day 04:00-16:00 ET).
    const pm = premarketLevelsFrom1m(bars1m, nowMs);
    if (pm) {
      if (bar.h >= pm.high && bar.c < pm.high) {
        return { setup: true, side: 'short', level_type: 'premarket_high', level_label: 'Premarket high (' + pm.high + ') rejection', level_price: pm.high, direction_hint: 'from below', atr, rule_conditions: ['Premarket high ' + pm.high + ' (built from same NY day 04:00–09:30 ET bars) is inside the closed 5m bar range [' + bar.l + ', ' + bar.h + ']', 'Latest closed 5m bar ' + barTxt + ' touched ' + pm.high + ' and closed below it (C ' + bar.c + ') → short bias', 'ATR14 (5m) = ' + round2(atr) + '; stop 1.5 × ATR above the level'], detail: 'premarket high ' + pm.high + ' touched and rejected, ' + barTxt + ' C ' + bar.c };
      }
      if (bar.l <= pm.low && bar.c > pm.low) {
        return { setup: true, side: 'long', level_type: 'premarket_low', level_label: 'Premarket low (' + pm.low + ') hold', level_price: pm.low, direction_hint: 'from above', atr, rule_conditions: ['Premarket low ' + pm.low + ' (built from same NY day 04:00–09:30 ET bars) is inside the closed 5m bar range [' + bar.l + ', ' + bar.h + ']', 'Latest closed 5m bar ' + barTxt + ' touched ' + pm.low + ' and closed above it (C ' + bar.c + ') → long bias', 'ATR14 (5m) = ' + round2(atr) + '; stop 1.5 × ATR below the level'], detail: 'premarket low ' + pm.low + ' touched and held, ' + barTxt + ' C ' + bar.c };
      }
    }
  }

  const sessionTxt = inst.session_levels === 'prior_day' ? 'prior-day level' : 'premarket level';
  return { setup: false, reason: 'no setup on closed 5m ' + barTxt + ': O ' + bar.o + ' H ' + bar.h + ' L ' + bar.l + ' C ' + bar.c + ' (no round-' + roundSteps.join('/') + ' touch, FVG retest or ' + sessionTxt + '; ATR14 ' + round2(atr) + ')' };
}

export function loopBarKey(barT, instrument) {
  const inst = defaultInstrument(instrument);
  return 'eval-5m-' + (inst.id_prefix || '') + Number(barT);
}

/* Build ONE paper call for the latest closed 5-minute bar. Returns
 * {call} or {duplicate:true} or {call:null, reason} when no bar is available. */
export function evaluate5mCall({ bars1m, bars5History, nowMs, runtime, quote, existingCalls, settings: settingsIn, instrument, strategy: strategyIn }) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const inst = defaultInstrument(instrument);
  // Instrument-scoped learned strategy (derived from that instrument's closed
  // paper takes). Defaults = current NDX settings (1.5x ATR stop, round 25
  // target min 0.5R, no setup/side filter).
  const strategy = strategyIn && typeof strategyIn === 'object' ? strategyIn : {};
  const stopMult = Number.isFinite(Number(strategy.stop_atr_multiple)) && Number(strategy.stop_atr_multiple) > 0 ? Number(strategy.stop_atr_multiple) : 1.5;
  const bars5 = closed5mFrom1m(bars1m, now);
  if (!bars5.length) return { call: null, reason: 'no closed 5-minute candle yet' };
  const bar = bars5[bars5.length - 1];
  const barCloseMs = bar.t + FIVE_MIN_MS;
  const alertId = loopBarKey(bar.t, inst);
  if ((existingCalls || []).some((c) => c && (c.alert_id === alertId || (c.loop === '5m_eval' && Number(c.bar_time_ms) === bar.t && instrumentIdOfCall(c) === inst.id)))) {
    return { duplicate: true, bar_t: bar.t, alert_id: alertId };
  }
  const rt = runtime || {};
  const settings = settingsIn || {};
  const setup = detect5mSetup({ bars5, bars1m, bars5History, nowMs: now, settings, instrument: inst });
  const evalMs = now;
  const openBtcPosition = inst.id === 'btc' ? (existingCalls || []).find((c) => c && c.paper_action === 'take' && c.loop === '5m_eval' && instrumentIdOfCall(c) === 'btc' && (closedAtMsOf(c) === null || closedAtMsOf(c) > evalMs)) : null;
  const alert = {
    id: alertId,
    paper_loop: '5m_eval',
    instrument: inst.id,
    data_symbol: inst.data_symbol,
    bar_time_ms: bar.t,
    bar_time: iso(bar.t),
    bar_close_at: iso(barCloseMs),
    eval_at: iso(evalMs),
    created_at: iso(barCloseMs),
    created_at_ny: (Risk.nyParts(barCloseMs).dateKey || '') + ' ' + String(Risk.nyParts(barCloseMs).H).padStart(2, '0') + ':' + String(Risk.nyParts(barCloseMs).M).padStart(2, '0'),
    symbol: inst.display_symbol,
    session: { ny_date: Risk.nyParts(barCloseMs).dateKey },
    level_type: setup.setup ? setup.level_type : 'no_setup',
    level_label: setup.setup ? setup.level_label : '5-minute check (no setup)',
    level_price: setup.setup ? setup.level_price : bar.c,
    direction_hint: setup.setup ? setup.direction_hint : 'both',
    atr_14: setup.setup ? setup.atr : atr14(bars5),
    close_price: bar.c,
    price: bar.c,
    candle: { open: bar.o, high: bar.h, low: bar.l, close: bar.c, open_time: bar.t, close_time: barCloseMs },
  };
  const baseDecision = {
    entry_type: 'market', entry: null, source: 'paper_5m_eval', decided_by: 'rules_engine',
    validation: { valid: true, errors: [], late: false },
    at: iso(evalMs), decided_at_ms: evalMs,
  };
  const quoteUse = quoteForInstrument(quote, inst);
  if (!setup.setup) {
    const decision = { ...baseDecision, action: 'skip', side: 'long', stop: 0, target: 0, lot: 0, reason: 'no setup: ' + setup.reason };
    const call = makePaperCall({ entry: alert, decision, runtime: rt, existingCalls, nowMs: evalMs, quote: quoteUse });
    call.loop = '5m_eval';
    call.target_rule = TARGET_RULE;
    call.target_rule_label = TARGET_RULE_LABEL;
    return { call, bar_t: bar.t, setup: false };
  }
  const atr = setup.atr;
  const q = quoteMid(quoteUse, evalMs);
  const side = setup.side;
  const entry = q ? q.mid : bar.c;
  const stop = side === 'long'
    ? round6(Math.min(setup.level_price, entry) - stopMult * atr)
    : round6(Math.max(setup.level_price, entry) + stopMult * atr);
  const isBtcEval = inst.id === 'btc';
  const target = isBtcEval
    ? roundLevelTarget({ side, entry, stop, step: Number(inst.round_step) || 500, tick: Number(inst.tick_size) || 0.1 })
    : round25Target({ side, entry, stop });
  const targetRuleKey = isBtcEval ? (inst.target_rule || 'round_500_min_0_5r_tick_0_1') : TARGET_RULE;
  const targetRuleLbl = isBtcEval ? (inst.target_rule_label || 'round 500/1000 level (min 0.5R, tick 0.1)') : TARGET_RULE_LABEL;
  const targetRuleTxt = isBtcEval ? 'nearest round 500/1000 level beyond entry (below for short, above for long), snapped to 0.1 tick, at least 0.5R away (next round level out if closer)' : TARGET_RULE_TEXT;
  const plannedRTxt = plannedR(side, entry, stop, target);
  const snap = rt.account_snapshot || {};
  const setupWeight = Number.isFinite(Number((strategy.setup_weights || {})[setup.level_type])) ? Number((strategy.setup_weights || {})[setup.level_type]) : 1;
  const sideWeight = Number.isFinite(Number((strategy.side_weights || {})[side])) ? Number((strategy.side_weights || {})[side]) : 1;
  const mctx = marketContext({ bars5, bars1m, quote: quoteUse, nowMs: evalMs, instrument: inst });
  // NDX: confidence-scaled fixed-dollar-risk sizing ($5 base). BTC: 25% of
  // 50x equity cut to fit Account A room above the Vest hard floor, with
  // taker fee 0.0001 per side in the risk at stop, rounded DOWN to 0.0001 lot.
  const riskConf = Risk.confidenceRisk({
    baseRiskUsd: Risk.FIXED_RISK_USD,
    setupWeight,
    sideWeight,
    trend: mctx.trend_5m,
    side,
    plannedR: plannedRTxt,
  });
  const btcAcctEval = isBtcEval ? btcPaperAccount(rt) : null;
  const sizing = isBtcEval
    ? (btcAcctEval.equity !== null && btcAcctEval.hardFloor !== null
      ? Risk.sizeBtcOrder({ equity: btcAcctEval.equity, floorEquity: btcAcctEval.hardFloor, entryPrice: entry, stopPrice: stop })
      : { ok: false, reason: 'Account A equity or Vest hard floor unavailable for BTC sizing' })
    : Risk.sizeFixedRisk({
      riskUsd: riskConf.riskUsd,
      entryPrice: entry,
      stopPrice: stop,
      equity: finitePos(snap.equity),
    });
  const reqLot = sizing.ok ? sizing.lots : 0;
  const quoteNote = q ? 'quote ' + q.bid + '/' + q.ask : 'no fresh quote — entry uses closed 5m bar close ' + bar.c;
  const spreadNote = q && q.ask - q.bid > Math.max(2, 0.5 * atr) ? '; spread ' + round2(q.ask - q.bid) + ' wide vs ATR ' + round2(atr) + ' (recorded only; paper mode takes anyway)' : '';
  const strategyNote = 'Learned strategy (' + inst.id + ' only): stop ' + stopMult + 'x ATR (' + (strategy.stop_source || 'default') + '), target ' + targetRuleLbl + ' (fixed), setup weight ' + setupWeight + ', side weight ' + sideWeight;
  const targetRuleLine = 'Target ' + target + ' = ' + targetRuleLbl + ': ' + targetRuleTxt + ' (planned ' + plannedRTxt + 'R)';
  const setupProfileExtra = inst.setup_profile ? { setup_profile: inst.setup_profile } : {};
  const filter = learnedFilterFor({ strategy, setupType: setup.level_type, side, instrument: inst.id });
  // Side note only: the short-side block is removed, so avoid_sides and any
  // side weight never skip the trade. The note is stored and logged.
  const sideNote = learnedSideNoteFor({ strategy, side, instrument: inst.id });
  alert.setup_detail = setup.detail;
  alert.zone = setup.zone || null;
  alert.market_context = mctx;
  alert.risk_confidence = {
    setup_weight: setupWeight,
    side_weight: sideWeight,
    trend_5m: mctx.trend_5m,
    side,
    planned_r: plannedRTxt,
  };
  if (filter) {
    // Learned per-instrument filter (e.g. BTC shorts with win rate < 30% and net R <= -10R).
    // Recorded as a paper skip with valid hypothetical levels so it is scored later.
    alert.rule_conditions = (setup.rule_conditions || []).concat([
      'Entry ref ' + entry + ' (' + (q ? 'fresh quote mid' : '5m bar close fallback') + ')',
      'Stop ' + stop + ' = level ' + (side === 'long' ? '- ' : '+ ') + stopMult + ' × ATR14(' + round2(atr) + ')',
      targetRuleLine,
      strategyNote,
      ...(sideNote ? ['SIDE NOTED (not skipped): ' + sideNote.reason] : []),
      'FILTERED OUT: ' + filter.reason,
      PAPER_LIMITS_NOTE,
    ]);
    const decision = {
      ...baseDecision, action: 'skip', side, stop, target, lot: 0,
      reason: filter.reason + '; ' + setup.level_label + ': ' + setup.detail + '; entry ref ' + entry + ' (' + quoteNote + spreadNote + '); stop ' + stop + '; target ' + target + '; ' + strategyNote + (sideNote ? '; ' + sideNote.reason : '') + '; paper mode: no trade limits.',
    };
    const call = makePaperCall({ entry: alert, decision, runtime: rt, existingCalls, nowMs: evalMs, quote: quoteUse });
    call.loop = '5m_eval';
    Object.assign(call, setupProfileExtra);
    call.learned_filter = { tag: filter.tag, reason: filter.reason };
    if (sideNote) call.learned_side_note = sideNote;
    call.target_rule = targetRuleKey;
    call.target_rule_label = targetRuleLbl;
    call.strategy = { instrument: inst.id, stop_atr_multiple: stopMult, target_rule: targetRuleKey, target_rule_label: targetRuleLbl, target_rule_source: 'fixed', setup_weight: setupWeight, side_weight: sideWeight, stop_source: strategy.stop_source || 'default' };
    return { call, bar_t: bar.t, setup: true, filtered: true };
  }
  const conditions = (setup.rule_conditions || []).concat([
    'Entry ' + entry + ' (' + (q ? 'fresh quote mid' : '5m bar close fallback') + ')',
    'Stop ' + stop + ' = level ' + (side === 'long' ? '- ' : '+ ') + stopMult + ' × ATR14(' + round2(atr) + ')',
    targetRuleLine,
    strategyNote,
    ...(sideNote ? ['SIDE NOTED (not skipped): ' + sideNote.reason] : []),
    sizing.ok
      ? (isBtcEval
        ? 'BTC lot ' + reqLot + ' sized from 25% of 50x equity cut to room $' + (btcAcctEval.room != null ? btcAcctEval.room : 'n/a') + ' (stop distance ' + round2(Math.abs(entry - stop)) + ' points, risk at stop incl fees $' + sizing.riskAtStopUsd + ', order value $' + sizing.orderValueUsd + ', margin $' + sizing.marginUsd + ', fees $' + sizing.feesRoundTripUsd + ')'
        : 'Lot ' + reqLot + ' sized from $' + riskConf.riskUsd + ' risk (' + riskConf.riskMultiplier + 'x fixed $' + Risk.FIXED_RISK_USD + '; ' + riskConf.confidenceReason + '; stop distance ' + round2(Math.abs(entry - stop)) + ' points, risk at stop $' + sizing.riskAtStopUsd + ')')
      : 'SIZING FAILED (trade skipped): ' + (isBtcEval ? '25% of 50x equity cut to room' : riskConf.riskMultiplier + 'x $' + riskConf.riskUsd) + ' — ' + sizing.reason,
    PAPER_LIMITS_NOTE,
  ]);
  alert.rule_conditions = conditions;
  const sizingReason = isBtcEval
    ? (sizing.ok ? 'BTC sizing 25% of 50x equity cut to room: lot ' + reqLot + ' (stop distance ' + round2(Math.abs(entry - stop)) + ' pts, risk at stop incl 0.0001/side fees $' + sizing.riskAtStopUsd + ', order value $' + sizing.orderValueUsd + ', margin $' + sizing.marginUsd + ')' : 'BTC SIZING FAILED (trade skipped): ' + sizing.reason)
    : (sizing.ok ? 'risk $' + riskConf.riskUsd + ' (' + riskConf.riskMultiplier + 'x fixed $' + Risk.FIXED_RISK_USD + '; ' + riskConf.confidenceReason + '): lot ' + reqLot + ' (stop distance ' + round2(Math.abs(entry - stop)) + ' pts, risk at stop $' + sizing.riskAtStopUsd + ')' : 'SIZING FAILED (trade skipped): ' + riskConf.riskMultiplier + 'x $' + riskConf.riskUsd + ' — ' + sizing.reason);
  const decision = {
    ...baseDecision, action: openBtcPosition ? 'skip' : 'trade', side, stop, target, lot: openBtcPosition ? 0 : reqLot,
    reason: (openBtcPosition ? 'one BTC position at a time: open BTC paper take ' + (openBtcPosition.paper_id || '') + '; ' : '') + setup.level_label + ': ' + setup.detail + '; entry ref ' + entry + ' (' + quoteNote + spreadNote + '); stop ' + stop + ' = level ' + (side === 'long' ? '- ' : '+ ') + stopMult + 'xATR(' + round2(atr) + '); target ' + target + ' = ' + targetRuleLbl + ' (' + targetRuleTxt + '); ' + strategyNote + (sideNote ? '; ' + sideNote.reason : '') + '; ' + sizingReason + '; paper mode: no trade limits.',
  };
  const call = makePaperCall({ entry: alert, decision, runtime: rt, existingCalls, nowMs: evalMs, quote: quoteUse });
  call.loop = '5m_eval';
  Object.assign(call, setupProfileExtra);
  if (openBtcPosition) {
    call.paper_action = 'skip';
    call.paper_block_reasons = (Array.isArray(call.paper_block_reasons) ? call.paper_block_reasons : []).concat(['one_btc_position_at_a_time']);
    call.one_position_note = 'open BTC paper take ' + (openBtcPosition.paper_id || '') + ' blocks a second BTC position';
    call.score_status = 'unscored';
    call.score_note = 'skipped — one BTC position at a time';
  }
  if (sideNote) call.learned_side_note = sideNote;
  call.target_rule = targetRuleKey;
  call.target_rule_label = targetRuleLbl;
  call.strategy = { instrument: inst.id, stop_atr_multiple: stopMult, target_rule: targetRuleKey, target_rule_label: targetRuleLbl, target_rule_source: 'fixed', setup_weight: setupWeight, side_weight: sideWeight, stop_source: strategy.stop_source || 'default' };
  return { call, bar_t: bar.t, setup: true };
}

/* ==========================================================================
 * R1 sweep-continuation paper strategy (P59 rules; paper only, no live path)
 * ========================================================================== */
const R1_BAR_MS = 5 * 60000;
const R1_CASH_OPEN = 9 * 60 + 30;
const R1_CASH_CLOSE = 16 * 60;
const R1_ENTRY_FROM = 9 * 60 + 35;
const R1_ENTRY_TO = 9 * 60 + 55;
const R1_SIGNAL_FROM = 9 * 60 + 30;
const R1_SIGNAL_TO = 9 * 60 + 50;
const R1_EVAL_FROM = 10 * 60;
const R1_EVAL_TO = 10 * 60 + 5;
const R1_EQUAL_TOLERANCE = 0.50;
const R1_STOP_BEYOND_POINTS = 0.25;
const R1_TARGET_R = 1.5;
const R1_MIN_RISK_POINTS = 1.0;
const R1_BARS_EXPECTED_OVERNIGHT = 186; // 18:00 ET to 09:25 ET inclusive, 5m bars
export const R1_RULE_SUMMARY = '5-minute NDX bars, cash session 09:30-16:00 ET; overnight range 18:00-09:29 ET; 2-bar pivots each side; equal-high/low tolerance 0.50; wick through level and close back at/inside; first one-sided sweep of the session only; entry band 09:35-09:55 ET; one trade per session; stop beyond wick by 0.25; target 1.5R; exit at 16:00 ET cash close.';
export const R1_PAPER_NOTE = 'R1 sweep paper only (separate strategy_name=r1_sweep): one trade per session, entry band 09:35-09:55 ET, exit flat 16:00 ET cash close; live Accounts 1001 and 1002 keep their current rules (short-side block removed); no live order path.';
export const R1_SIZING_RULE_TEXT = 'room-based live sizing: base order value = 20% of 50x equity (10x equity), base lots = floor(base order value / entry), cut to fit room = equity - floor, rounded down to lot step, never risk more than room; 1 lot = $1/point';
function pad2(n) { return String(n).padStart(2, '0'); }
function hhmm(minute) {
  const m = ((Math.round(Number(minute)) % 1440) + 1440) % 1440;
  return pad2(Math.floor(m / 60)) + ':' + pad2(m % 60);
}
function etStamp(ms) {
  if (!Number.isFinite(Number(ms))) return null;
  const p = Risk.nyParts(Number(ms));
  return p.dateKey + ' ' + pad2(p.H) + ':' + pad2(p.M) + ' ET';
}
function parseDateKey(key) {
  const p = String(key || '').split('-').map(Number);
  return { y: p[0], m: p[1], d: p[2] };
}
function previousDateKey(key) {
  const p = parseDateKey(key);
  const d = new Date(Date.UTC(p.y, p.m - 1, p.d) - 86400000);
  return d.toISOString().slice(0, 10);
}
function nextWeekdayEvalMs(now) {
  const p = Risk.nyParts(now);
  const mins = p.minuteOfDay + p.S / 60;
  if (p.weekday >= 1 && p.weekday <= 5 && mins < R1_EVAL_FROM) return etWallToMs(p.y, p.m, p.d, 10, 0);
  const d = new Date(Date.UTC(p.y, p.m - 1, p.d));
  for (let i = 0; i < 10; i++) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd >= 1 && wd <= 5) return etWallToMs(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 10, 0);
  }
  return now + 24 * 3600 * 1000;
}

/* Room-based sizing assumption for the R1 paper record. It uses the same live
 * sizeLiveOrder rule as Accounts 1002/1001 and assumes the Account B room from
 * the runtime snapshot (equity - $995 floor). The assumption is written to the
 * call and to the server log so paper R and dollars are comparable. */
function r1RoomSizing(runtime, entry, stop) {
  const rt = runtime || {};
  const snap = rt.account_snapshot || {};
  const acct = snap.account_number ? String(snap.account_number) : String(Risk.ACCOUNT_NUMBER || '1002');
  const floor = finitePos(Risk.LIVE_EQUITY_FLOOR_USD) || 995;
  let equity = finitePos(snap.equity);
  let equitySource = 'runtime.account_snapshot.equity';
  if (!equity || equity <= floor) {
    // When the live account is at/below its floor (room <= $0), the live size
    // rule cannot size an order. For the paper record only, assume the account's
    // starting equity room so R1 can still log comparable R and dollars; this
    // fallback is written explicitly in the call. No live order is sent.
    const snapped = finitePos(snap.equity);
    const startEq = finitePos(snap.starting_equity) || finitePos(rt.starting_equity);
    if (startEq && startEq > floor) {
      equity = startEq;
      equitySource = 'starting_equity $' + startEq.toFixed(2) + ' fallback (runtime account_snapshot equity ' + (snapped ? '$' + snapped.toFixed(2) : 'unavailable') + ' is at/below floor $' + floor.toFixed(2) + '; paper sizing only)';
    } else {
      equity = floor + 5;
      equitySource = 'fallback assumed room $5 (equity/starting_equity unavailable or at/below floor $' + floor.toFixed(2) + '; paper sizing only)';
    }
  }
  const room = round6(equity - floor);
  const sz = Risk.sizeLiveOrder({ equity, floorEquity: floor, entryPrice: entry, stopPrice: stop });
  const note = 'room-based sizing assumption: ' + R1_SIZING_RULE_TEXT + '; assumed Account ' + acct + ' room = equity $' + equity.toFixed(2) + ' - floor $' + floor.toFixed(2) + ' = $' + room.toFixed(2) + ' (equity source: ' + equitySource + '); paper record only, no live order sent';
  const record = {
    ok: sz.ok === true,
    reason: sz.reason || null,
    rule: R1_SIZING_RULE_TEXT,
    assumed_account: acct,
    assumed_equity_usd: round6(equity),
    assumed_floor_equity_usd: round6(floor),
    assumed_room_usd: room,
    equity_source: equitySource,
    lots: sz.lots,
    order_value_usd: sz.orderValueUsd,
    margin_usd: sz.marginUsd,
    risk_at_stop_usd: sz.riskAtStopUsd,
    room_usd: sz.roomUsd,
    room_left_after_stop_usd: sz.roomLeftAfterStopUsd,
    base_order_value_usd: sz.baseOrderValueUsd,
    base_lots: sz.baseLots,
    stop_distance_points: sz.stopDistancePoints,
    stop_adjusted: sz.stopAdjusted === true,
    size_power_percent: sz.powerPercent,
    size_leverage: sz.leverage,
    order_multiplier: sz.orderMultiplier,
    lot_step: sz.lotStep,
    sizing_assumption: note,
  };
  return { ok: sz.ok === true, reason: sz.reason || null, sizing: sz, equity, floor, room, account: acct, equitySource, note, record };
}

/* Build the causal overnight range: 5m bars with open timestamps 18:00 ET on the
 * prior calendar day through 09:25 ET on the session day. The 09:25 bar covers
 * 09:25-09:29:59 ET and closes at 09:30; 16:00-16:59 ET post-cash bars are excluded. */
function r1OvernightRange(bars, prevKey, sessionKey) {
  const prev = parseDateKey(prevKey);
  const curr = parseDateKey(sessionKey);
  const startMs = etWallToMs(prev.y, prev.m, prev.d, 18, 0);
  const endMs = etWallToMs(curr.y, curr.m, curr.d, 9, 30);
  const expectedLastStart = endMs - R1_BAR_MS;
  const list = bars.filter((b) => b.t >= startMs && b.t < endMs);
  let high = -Infinity;
  let low = Infinity;
  for (const b of list) {
    if (b.h > high) high = b.h;
    if (b.l < low) low = b.l;
  }
  const count = list.length;
  const first = count ? list[0] : null;
  const last = count ? list[count - 1] : null;
  const complete = count > 0 && first.t === startMs && last.t === expectedLastStart && count === R1_BARS_EXPECTED_OVERNIGHT;
  const out = {
    from_et: '18:00',
    to_et: '09:29',
    window_start_et: etStamp(startMs),
    window_end_et: etStamp(endMs),
    window_start_ms: startMs,
    window_end_ms: endMs,
    bars_used: count,
    bars_expected: R1_BARS_EXPECTED_OVERNIGHT,
    first_bar_time: first ? iso(first.t) : null,
    first_bar_et: first ? etStamp(first.t) : null,
    last_bar_time: last ? iso(last.t) : null,
    last_bar_et: last ? etStamp(last.t) : null,
    last_bar_covers_et: last ? hhmm(Risk.nyParts(last.t).minuteOfDay) + ' to 09:29:59 ET (bar closes ' + etStamp(last.t + R1_BAR_MS) + ')' : null,
    high: count ? round6(high) : null,
    low: count ? round6(low) : null,
    complete,
    note: 'Causal overnight range: 5m NDX-USD-PERP bars with open timestamps 18:00 ET (prior day) through 09:25 ET (session day). The 09:25 bar covers 09:25-09:29:59 ET and closes at 09:30 ET. Post-cash bars 16:00-16:59 ET are excluded.',
  };
  return out;
}

/* P59/P42 sweep detectors on closed cash-session 5m bars. */
function r1AnnotateBars(cashBars, overnightHigh, overnightLow) {
  const bars = cashBars.map((b) => {
    const p = Risk.nyParts(b.t);
    return { ...b, minute: p.minuteOfDay + p.S / 60 };
  });
  const n = bars.length;
  const pivotHigh = new Array(n).fill(false);
  const pivotLow = new Array(n).fill(false);
  for (let j = 2; j < n - 2; j++) {
    if (bars[j].h > bars[j - 1].h && bars[j].h > bars[j - 2].h && bars[j].h > bars[j + 1].h && bars[j].h > bars[j + 2].h) pivotHigh[j] = true;
    if (bars[j].l < bars[j - 1].l && bars[j].l < bars[j - 2].l && bars[j].l < bars[j + 1].l && bars[j].l < bars[j + 2].l) pivotLow[j] = true;
  }
  let lastHigh = null, prevHigh = null, lastLow = null, prevLow = null;
  for (let i = 0; i < n; i++) {
    const confirmed = i - 2;
    if (confirmed >= 0 && pivotHigh[confirmed]) {
      prevHigh = lastHigh;
      lastHigh = bars[confirmed].h;
    }
    if (confirmed >= 0 && pivotLow[confirmed]) {
      prevLow = lastLow;
      lastLow = bars[confirmed].l;
    }
    const b = bars[i];
    b.swingHigh = lastHigh;
    b.swingLow = lastLow;
    b.prevSwingHigh = prevHigh;
    b.prevSwingLow = prevLow;
    b.sweepSwingHigh = lastHigh !== null && b.h > lastHigh && b.c <= lastHigh;
    b.sweepSwingLow = lastLow !== null && b.l < lastLow && b.c >= lastLow;
    b.sweepEqualHigh = false;
    b.sweepEqualLow = false;
    if (lastHigh !== null && prevHigh !== null && Math.abs(prevHigh - lastHigh) <= R1_EQUAL_TOLERANCE) {
      const level = Math.max(prevHigh, lastHigh);
      b.sweepEqualHigh = b.h > level && b.c <= level;
      b.equalHighLevel = level;
    }
    if (lastLow !== null && prevLow !== null && Math.abs(prevLow - lastLow) <= R1_EQUAL_TOLERANCE) {
      const level = Math.min(prevLow, lastLow);
      b.sweepEqualLow = b.l < level && b.c >= level;
      b.equalLowLevel = level;
    }
    b.sweepOvernightHigh = overnightHigh !== null && b.h > overnightHigh && b.c <= overnightHigh;
    b.sweepOvernightLow = overnightLow !== null && b.l < overnightLow && b.c >= overnightLow;
    b.sweepHigh = b.sweepSwingHigh || b.sweepEqualHigh || b.sweepOvernightHigh;
    b.sweepLow = b.sweepSwingLow || b.sweepEqualLow || b.sweepOvernightLow;
  }
  return bars;
}

function r1SignalInfo(bar, side) {
  const types = [];
  const low = side === 'long';
  if (low) {
    if (bar.sweepOvernightLow) types.push('overnight_low');
    if (bar.sweepSwingLow) types.push('swing_low');
    if (bar.sweepEqualLow) types.push('equal_low');
  } else {
    if (bar.sweepOvernightHigh) types.push('overnight_high');
    if (bar.sweepSwingHigh) types.push('swing_high');
    if (bar.sweepEqualHigh) types.push('equal_high');
  }
  return {
    time: iso(bar.t),
    et: etStamp(bar.t),
    minute_et: hhmm(Risk.nyParts(bar.t).minuteOfDay),
    ohlc: { open: round6(bar.o), high: round6(bar.h), low: round6(bar.l), close: round6(bar.c) },
    side,
    sweep_types: types,
    detected_high: bar.sweepHigh === true,
    detected_low: bar.sweepLow === true,
    swing_high_level: bar.swingHigh !== null && bar.swingHigh !== undefined ? round6(bar.swingHigh) : null,
    swing_low_level: bar.swingLow !== null && bar.swingLow !== undefined ? round6(bar.swingLow) : null,
    prev_swing_high_level: bar.prevSwingHigh !== null && bar.prevSwingHigh !== undefined ? round6(bar.prevSwingHigh) : null,
    prev_swing_low_level: bar.prevSwingLow !== null && bar.prevSwingLow !== undefined ? round6(bar.prevSwingLow) : null,
    equal_high_level: bar.equalHighLevel !== undefined ? round6(bar.equalHighLevel) : null,
    equal_low_level: bar.equalLowLevel !== undefined ? round6(bar.equalLowLevel) : null,
    overnight_high: null,
    overnight_low: null,
  };
}

function r1BarForRecord(b) {
  return {
    time: iso(b.t),
    et: etStamp(b.t),
    minute_et: hhmm(Risk.nyParts(b.t).minuteOfDay),
    open: round6(b.o), high: round6(b.h), low: round6(b.l), close: round6(b.c),
    close_time: iso(b.t + R1_BAR_MS),
  };
}

function r1Common({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1 }) {
  const nowNy = Risk.nyParts(now);
  const curr = parseDateKey(sessionDate);
  const cashCloseMs = etWallToMs(curr.y, curr.m, curr.d, 16, 0);
  const lastBar = cashAll.length ? cashAll[cashAll.length - 1] : null;
  const baseR1 = {
    rule_version: 'P59/R1 paper v1',
    rule: R1_RULE_SUMMARY,
    session_date: sessionDate,
    entry_band_et: '09:35-09:55',
    signal_band_et: '09:30-09:50',
    one_trade_per_session: true,
    target_r: R1_TARGET_R,
    stop_beyond_wick_points: R1_STOP_BEYOND_POINTS,
    min_risk_points: R1_MIN_RISK_POINTS,
    exit: 'flat at 16:00 ET cash close',
    cash_close_at: iso(cashCloseMs),
    overnight_range: overnight,
    paper_only: true,
    live_order_path: false,
    live_rule_note: 'Live Accounts 1001 and 1002 keep their current rules (short-side block removed); this R1 paper call never creates a live intent.',
  };
  return { baseR1: Object.assign(baseR1, extraR1 || {}), cashCloseMs, lastBar, nowNy };
}

function buildR1SkipCall({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1, skipReason, signalInfo, side }) {
  const common = r1Common({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1 });
  const { baseR1, cashCloseMs, lastBar, nowNy } = common;
  const alertClose = lastBar ? round6(lastBar.c) : null;
  const call = {
    paper_id: 'paper-' + alertId,
    alert_id: alertId,
    schema: 'vest-bot-paper-call-v1',
    mode: 'paper',
    strategy_name: R1_STRATEGY,
    strategy_label: R1_LABEL,
    instrument: 'ndx',
    symbol: R1_SYMBOL,
    data_symbol: R1_SYMBOL,
    display_symbol: INSTRUMENTS.ndx ? INSTRUMENTS.ndx.display_symbol : 'NAS100-PERP',
    test: false,
    decision_action: 'skip',
    side: side || null,
    entry_type: 'market',
    entry: null,
    stop: null,
    target: null,
    lot_requested: 0,
    reason: 'no setup: R1 — ' + skipReason,
    decision_source: 'paper_r1_eval',
    decision_valid: true,
    decided_by: 'rules_engine',
    decision_at_ms: now,
    decision_at: iso(now),
    alert_created_at: lastBar ? iso(lastBar.t + R1_BAR_MS) : iso(now),
    alert_created_at_ms: lastBar ? lastBar.t + R1_BAR_MS : now,
    day_key: Risk.tradingDayKey(now),
    ny_date: sessionDate,
    price_at_decision: alertClose,
    price_source: alertClose !== null ? '5m_bar_close' : null,
    quote: null,
    alert: {
      level_type: 'r1_sweep',
      level_label: 'R1 sweep (no trade)',
      level_price: null,
      direction_hint: side || 'both',
      atr_14: null,
      close_price: alertClose,
      market_context: { trend_5m: 'unknown', volatility: 'unknown', session_ny: 'regular', ny_date: sessionDate, note: 'R1 sweep paper skip' },
    },
    expires_at_ms: cashCloseMs,
    expires_at: iso(cashCloseMs),
    expires_note: 'R1: flat at 16:00 ET cash close; skipped calls are not scored',
    paper_limits: R1_PAPER_NOTE,
    paper_action: 'skip',
    paper_block_reasons: [],
    risk_cap_usd: null,
    paper_lot: null,
    risk_usd: null,
    planned_r: null,
    score_status: 'unscored',
    score_note: 'skipped — ' + skipReason,
    outcome: null,
    r_multiple: null,
    result: null,
    recorded_at: iso(now),
    updated_at: iso(now),
    loop: R1_LOOP,
    session_date: sessionDate,
    bar_time_ms: lastBar ? lastBar.t : null,
    bar_time: lastBar ? iso(lastBar.t) : null,
    bar_close_at: lastBar ? iso(lastBar.t + R1_BAR_MS) : null,
    eval_at_ms: now,
    eval_at: iso(now),
    entry_bar_time: null,
    entry_bar_price: null,
    entry_bar_et: null,
    entry_bar_source: null,
    entry_bar: null,
    snapshot: null,
    review: null,
    chat_review: null,
    r1: Object.assign({}, baseR1, {
      skip_reason: skipReason,
      signal: signalInfo || null,
      entry_bar: null,
      entry_bar_price: null,
      entry_bar_et: null,
      entry: null,
      stop: null,
      target: null,
      risk_points: null,
      sizing_assumption: null,
      sizing: null,
      fill_check: { entry_bar_time: null, entry_bar_price: null, note: 'no entry bar for this skipped R1 call' },
    }),
  };
  call.review = buildSkipReview(call);
  return call;
}

function buildR1TakeCall({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1, signalBar, signalInfo, entryBar, side, entry, stop, target, riskPoints, sizing }) {
  const common = r1Common({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1 });
  const { baseR1, cashCloseMs } = common;
  const entryMs = entryBar.t;
  const entryCloseMs = entryMs + R1_BAR_MS;
  const entryEt = etStamp(entryMs);
  const signalEt = etStamp(signalBar.t);
  const lot = sizing.record.lots;
  const riskUsd = sizing.record.risk_at_stop_usd;
  const reason = 'R1 sweep ' + side + ' (first one-sided sweep; ' + (signalInfo.sweep_types.join('+') || 'sweep') + ') on signal bar ' + signalEt + '; entry bar ' + entryEt + ' open ' + entry + '; stop ' + stop + ' = ' + (side === 'long' ? 'min(wick, entry)' : 'max(wick, entry)') + ' ± 0.25; risk ' + riskPoints + ' pts (>=1.0 floor); target ' + target + ' = 1.5R; one trade/session; exit 16:00 ET cash close; ' + sizing.note;
  const ruleConditions = [
    'R1 sweep: first one-sided sweep of the cash session on ' + signalEt + ' signal bar; side ' + side + '; detectors ' + (signalInfo.sweep_types.join(', ') || 'sweep'),
    'Overnight range 18:00-09:29 ET: ' + overnight.bars_used + ' 5m bars, first ' + (overnight.first_bar_et || '—') + ', last ' + (overnight.last_bar_et || '—') + ' (last bar covers ' + (overnight.last_bar_covers_et || '—') + '), high ' + overnight.high + ', low ' + overnight.low + '; ' + (overnight.complete ? 'complete' : 'INCOMPLETE'),
    'Pivots 2 bars each side; equal-high/low tolerance 0.50; wick through level and close back at/inside; first one-sided sweep only (both-sided sweep bars skipped)',
    'Entry bar ' + entryEt + ' (entry band 09:35-09:55 ET): open ' + entryBar.o + ' (paper fill = 5m entry bar open; O ' + entryBar.o + ' H ' + entryBar.h + ' L ' + entryBar.l + ' C ' + entryBar.c + ')',
    'Stop ' + stop + ' = ' + (side === 'long' ? 'min(signal low ' + signalBar.l + ', entry ' + entry + ')' : 'max(signal high ' + signalBar.h + ', entry ' + entry + ')') + ' ± 0.25; risk ' + riskPoints + ' points >= 1.0 point floor',
    'Target ' + target + ' = entry ' + (side === 'long' ? '+' : '-') + ' 1.5 × risk (' + round6(R1_TARGET_R * riskPoints) + ' points; 1.5R)',
    'Exit flat at 16:00 ET cash close (' + iso(cashCloseMs) + '); one trade per session',
    sizing.note,
    R1_PAPER_NOTE,
  ];
  const fillCheck = {
    entry_bar_time: iso(entryMs),
    entry_bar_et: entryEt,
    entry_bar_price: round6(entryBar.o),
    source: 'NDX-USD-PERP 5m klines (Vest public feed)',
    note: 'Paper fill is the open of the 5m entry bar (the bar after the signal bar). Compare entry_bar_price with the real feed later.',
  };
  const r1 = Object.assign({}, baseR1, {
    signal_bar_time: iso(signalBar.t),
    signal_bar_et: signalEt,
    signal: signalInfo,
    entry_bar_time: iso(entryMs),
    entry_bar_et: entryEt,
    entry_bar_close_at: iso(entryCloseMs),
    entry_bar: r1BarForRecord(entryBar),
    entry_bar_price: round6(entryBar.o),
    entry_band_et: '09:35-09:55',
    entry_band_ok: true,
    entry,
    stop,
    target,
    risk_points: riskPoints,
    risk_floor_points: R1_MIN_RISK_POINTS,
    reward_points: round6(Math.abs(target - entry)),
    target_r: R1_TARGET_R,
    sizing_assumption: sizing.note,
    sizing: sizing.record,
    fill_check: fillCheck,
    paper_only: true,
    live_order_path: false,
  });
  const alert = {
    id: alertId,
    paper_loop: R1_LOOP,
    strategy_name: R1_STRATEGY,
    strategy_label: R1_LABEL,
    instrument: 'ndx',
    data_symbol: R1_SYMBOL,
    symbol: INSTRUMENTS.ndx ? INSTRUMENTS.ndx.display_symbol : 'NAS100-PERP',
    bar_time_ms: signalBar.t,
    bar_time: iso(signalBar.t),
    bar_close_at: iso(entryBar.t),
    eval_at: iso(now),
    created_at: iso(entryBar.t),
    session: { ny_date: sessionDate },
    level_type: 'r1_sweep',
    level_label: 'R1 sweep ' + side + ' (' + signalInfo.sweep_types.join('+') + ') on ' + signalEt,
    level_price: signalInfo.overnight_high !== null && signalInfo.sweep_types.includes('overnight_high') ? overnight.high : (signalInfo.sweep_types.includes('overnight_low') ? overnight.low : (side === 'long' ? signalInfo.swing_low_level : signalInfo.swing_high_level)),
    direction_hint: side === 'long' ? 'from below' : 'from above',
    atr_14: null,
    close_price: round6(entryBar.o),
    price: round6(entryBar.o),
    market_context: { trend_5m: 'unknown', volatility: 'unknown', session_ny: 'regular', ny_date: sessionDate, note: 'R1 sweep paper rule context (no regime filter)' },
    setup_detail: 'R1 first one-sided sweep on ' + signalEt + '; entry at next 5m bar open ' + entryEt + ' = ' + entry,
    rule_conditions: ruleConditions,
  };
  const call = {
    paper_id: 'paper-' + alertId,
    alert_id: alertId,
    schema: 'vest-bot-paper-call-v1',
    mode: 'paper',
    strategy_name: R1_STRATEGY,
    strategy_label: R1_LABEL,
    instrument: 'ndx',
    symbol: R1_SYMBOL,
    data_symbol: R1_SYMBOL,
    display_symbol: INSTRUMENTS.ndx ? INSTRUMENTS.ndx.display_symbol : 'NAS100-PERP',
    test: false,
    decision_action: 'take',
    side,
    entry_type: 'market',
    entry,
    stop,
    target,
    lot_requested: lot,
    reason,
    decision_source: 'paper_r1_eval',
    decision_valid: true,
    decided_by: 'rules_engine',
    decision_at_ms: entryMs,
    decision_at: iso(entryMs),
    alert_created_at: iso(entryBar.t),
    alert_created_at_ms: entryBar.t,
    day_key: Risk.tradingDayKey(entryMs),
    ny_date: sessionDate,
    price_at_decision: round6(entryBar.o),
    price_source: 'entry_bar_open',
    quote: null,
    alert: {
      level_type: alert.level_type,
      level_label: alert.level_label,
      level_price: alert.level_price,
      direction_hint: alert.direction_hint,
      atr_14: null,
      close_price: alert.close_price,
    },
    expires_at_ms: cashCloseMs,
    expires_at: iso(cashCloseMs),
    expires_note: 'R1 exit at 16:00 ET cash close (cash_close)',
    paper_limits: R1_PAPER_NOTE,
    paper_action: 'take',
    paper_block_reasons: [],
    risk_cap_usd: null,
    paper_lot: lot,
    risk_usd: riskUsd,
    risk_cap_note: sizing.note,
    planned_r: R1_TARGET_R,
    score_status: 'pending',
    score_note: 'R1 paper trade open — waiting for stop, target or 16:00 ET cash close',
    outcome: null,
    r_multiple: null,
    result: null,
    recorded_at: iso(now),
    updated_at: iso(now),
    loop: R1_LOOP,
    session_date: sessionDate,
    bar_time_ms: signalBar.t,
    bar_time: iso(signalBar.t),
    bar_close_at: iso(entryBar.t),
    eval_at_ms: now,
    eval_at: iso(now),
    entry_bar_time: iso(entryMs),
    entry_bar_et: entryEt,
    entry_bar_price: round6(entryBar.o),
    entry_bar_source: 'vest_5m_klines',
    entry_bar: r1BarForRecord(entryBar),
    snapshot: null,
    review: null,
    chat_review: null,
    r1,
  };
  call.snapshot = {
    captured_at: iso(now),
    source: 'r1_paper',
    instrument: 'ndx',
    symbol: R1_SYMBOL,
    setup: {
      type: 'r1_sweep',
      label: 'R1 sweep continuation (P59)',
      direction_hint: side === 'long' ? 'swept low, long' : 'swept high, short',
      level_price: alert.level_price,
      atr_14: null,
      detail: alert.setup_detail,
      zone: null,
      rule_conditions: ruleConditions,
    },
    why_taken: reason,
    time: {
      bar_time: iso(signalBar.t),
      bar_close_at: iso(entryBar.t),
      eval_at: iso(now),
      decision_at: iso(entryMs),
      alert_created_at: iso(entryBar.t),
      ny_date: sessionDate,
      session_ny: 'regular',
    },
    levels: {
      entry, entry_type: 'market', stop, target,
      stop_distance_points: riskPoints,
      target_distance_points: round6(Math.abs(target - entry)),
      planned_r: R1_TARGET_R,
    },
    quote: null,
    price_at_decision: round6(entryBar.o),
    price_source: 'entry_bar_open',
    risk: {
      risk_cap_usd: null,
      paper_lot: lot,
      risk_usd: riskUsd,
      lot_requested: lot,
      sizing_cap_usd: null,
      risk_cap_note: sizing.note,
      room_sizing: sizing.record,
    },
    market_context: alert.market_context,
    paper_limits: R1_PAPER_NOTE,
  };
  return call;
}

/* Evaluate R1 once per cash session, on the tick window 10:00-10:05 ET after
 * the last entry bar (09:55) has closed. Returns {call} for take or skip,
 * {duplicate:true}, or {call:null, waiting:true}. Pure function. */
export function evaluateR1Call({ bars5, nowMs, runtime, quote, existingCalls } = {}) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const nowNy = Risk.nyParts(now);
  const nowMin = nowNy.minuteOfDay + nowNy.S / 60;
  if (nowNy.weekday < 1 || nowNy.weekday > 5) return { call: null, waiting: true, reason: 'weekend — R1 does not evaluate' };
  if (!(nowMin >= R1_EVAL_FROM && nowMin < R1_EVAL_TO)) return { call: null, waiting: true, reason: 'outside R1 evaluation window 10:00-10:05 ET' };
  const sessionDate = nowNy.dateKey;
  const alertId = 'eval-r1-' + sessionDate;
  const existingList = Array.isArray(existingCalls) ? existingCalls : [];
  if (existingList.some((c) => c && strategyNameOfCall(c) === R1_STRATEGY && (c.alert_id === alertId || c.session_date === sessionDate))) {
    return { duplicate: true, alert_id: alertId, session_date: sessionDate };
  }
  const byT = new Map();
  for (const raw of (Array.isArray(bars5) ? bars5 : [])) {
    const b = { t: Number(raw && raw.t), o: Number(raw && raw.o), h: Number(raw && raw.h), l: Number(raw && raw.l), c: Number(raw && raw.c) };
    if (!Number.isFinite(b.t)) continue;
    if (![b.o, b.h, b.l, b.c].every(Number.isFinite)) continue;
    byT.set(b.t, b);
  }
  const bars = Array.from(byT.values()).sort((a, b) => a.t - b.t);
  if (!bars.length) return { call: null, waiting: true, reason: 'no 5m NDX bars available' };
  const cashAll = bars.filter((b) => {
    const p = Risk.nyParts(b.t);
    return p.dateKey === sessionDate && p.minuteOfDay >= R1_CASH_OPEN && p.minuteOfDay < R1_CASH_CLOSE && b.t + R1_BAR_MS <= now;
  });
  if (!cashAll.length) return { call: null, waiting: true, reason: 'no closed cash-session 5m bars for ' + sessionDate };
  const prevKey = previousDateKey(sessionDate);
  const overnight = r1OvernightRange(bars, prevKey, sessionDate);
  const extraBaseR1 = { signal_window_closed_bars: cashAll.length };
  if (cashAll.length < 6) {
    const reason = 'cash session 5m bars incomplete: ' + cashAll.length + '/6 closed by 10:00 ET (need 09:30-09:55 ET)';
    const call = buildR1SkipCall({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1: extraBaseR1, skipReason: reason, signalInfo: null, side: null });
    return { call, session_date: sessionDate, alert_id: alertId, skipped: true, skip_reason: reason };
  }
  if (!overnight.complete) {
    const reason = 'overnight range incomplete: ' + overnight.bars_used + '/' + overnight.bars_expected + ' 5m bars used (' + (overnight.first_bar_et || 'none') + ' → ' + (overnight.last_bar_et || 'none') + '); need 18:00-09:29 ET (first bar 18:00, last 09:25)';
    const call = buildR1SkipCall({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1: extraBaseR1, skipReason: reason, signalInfo: null, side: null });
    return { call, session_date: sessionDate, alert_id: alertId, skipped: true, skip_reason: reason };
  }
  const annotated = r1AnnotateBars(cashAll, overnight.high, overnight.low);
  let signal = null;
  let firstBoth = null;
  for (const b of annotated) {
    if (b.sweepHigh && b.sweepLow) {
      if (!firstBoth) firstBoth = b;
      continue; // both-sided bar is skipped; keep looking for the first one-sided sweep
    }
    if (b.sweepHigh || b.sweepLow) {
      const side = b.sweepHigh ? 'short' : 'long';
      signal = { bar: b, side, info: r1SignalInfo(b, side) };
      signal.info.overnight_high = overnight.high;
      signal.info.overnight_low = overnight.low;
      break;
    }
  }
  if (!signal) {
    const reason = firstBoth
      ? 'both-sided sweep on ' + etStamp(firstBoth.t) + ' skipped (study skips a bar that sweeps both high and low), and no one-sided sweep followed in the closed cash bars by 10:00 ET'
      : 'no one-sided sweep in the cash session bars closed by 10:00 ET (first sweep only; later sweeps are not traded)';
    const call = buildR1SkipCall({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1: extraBaseR1, skipReason: reason, signalInfo: null, side: null });
    return { call, session_date: sessionDate, alert_id: alertId, skipped: true, skip_reason: reason };
  }
  const signalBar = signal.bar;
  const signalMinute = Risk.nyParts(signalBar.t).minuteOfDay;
  const entryMinute = signalMinute + 5;
  if (entryMinute < R1_ENTRY_FROM || entryMinute > R1_ENTRY_TO) {
    const reason = 'first one-sided sweep on the ' + hhmm(signalMinute) + ' ET signal bar would enter at ' + hhmm(entryMinute) + ' ET, outside the 09:35-09:55 ET entry band; session dropped (does not wait for a later sweep)';
    const call = buildR1SkipCall({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1: extraBaseR1, skipReason: reason, signalInfo: signal.info, side: signal.side });
    return { call, session_date: sessionDate, alert_id: alertId, skipped: true, skip_reason: reason };
  }
  const entryT = signalBar.t + R1_BAR_MS;
  const entryBar = cashAll.find((b) => b.t === entryT);
  if (!entryBar) {
    const reason = 'entry bar ' + hhmm(entryMinute) + ' ET was not available/closed';
    const call = buildR1SkipCall({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1: extraBaseR1, skipReason: reason, signalInfo: signal.info, side: signal.side });
    return { call, session_date: sessionDate, alert_id: alertId, skipped: true, skip_reason: reason };
  }
  const side = signal.side;
  const entry = round6(entryBar.o);
  const stop = side === 'long'
    ? round6(Math.min(signalBar.l, entry) - R1_STOP_BEYOND_POINTS)
    : round6(Math.max(signalBar.h, entry) + R1_STOP_BEYOND_POINTS);
  const riskPoints = round6(Math.abs(entry - stop));
  const target = round6(side === 'long' ? entry + R1_TARGET_R * riskPoints : entry - R1_TARGET_R * riskPoints);
  if (!(riskPoints >= R1_MIN_RISK_POINTS)) {
    const reason = 'risk ' + riskPoints + ' points below the ' + R1_MIN_RISK_POINTS.toFixed(1) + ' point floor (stop ' + stop + ', entry ' + entry + ')';
    const call = buildR1SkipCall({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1: extraBaseR1, skipReason: reason, signalInfo: signal.info, side });
    return { call, session_date: sessionDate, alert_id: alertId, skipped: true, skip_reason: reason };
  }
  const sizing = r1RoomSizing(runtime, entry, stop);
  if (!sizing.ok) {
    const reason = 'room-based sizing failed: ' + (sizing.reason || 'cannot size trade') + ' (' + sizing.note + ')';
    const call = buildR1SkipCall({ alertId, sessionDate, now, runtime, cashAll, overnight, extraR1: extraBaseR1, skipReason: reason, signalInfo: signal.info, side });
    return { call, session_date: sessionDate, alert_id: alertId, skipped: true, skip_reason: reason };
  }
  const call = buildR1TakeCall({
    alertId, sessionDate, now, runtime, cashAll, overnight, extraR1: extraBaseR1,
    signalBar, signalInfo: signal.info, entryBar, side, entry, stop, target, riskPoints, sizing,
  });
  return { call, session_date: sessionDate, alert_id: alertId, skipped: false, entry_bar_price: call.entry_bar_price, entry_bar_time: call.entry_bar_time };
}

export function computeR1LoopState(calls, runtime, nowMs) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const latest = new Map();
  for (const c of calls || []) {
    if (c && strategyNameOfCall(c) === R1_STRATEGY && (c.paper_id || c.alert_id)) latest.set(c.paper_id || c.alert_id, c);
  }
  const list = Array.from(latest.values()).sort((a, b) => (Number(a.decision_at_ms) || 0) - (Number(b.decision_at_ms) || 0));
  const last = list.length ? list[list.length - 1] : null;
  const rtLoop = runtime && runtime.r1_paper ? runtime.r1_paper : null;
  const dayKey = Risk.tradingDayKey(now);
  const lastRange = (last && last.r1 && last.r1.overnight_range) ? last.r1.overnight_range : (rtLoop && rtLoop.last_overnight_range) || null;
  const nextMs = nextWeekdayEvalMs(now);
  return {
    enabled: true,
    mode: 'paper_only',
    strategy_name: R1_STRATEGY,
    strategy_label: R1_LABEL,
    loop: R1_LOOP,
    interval: 'session (one evaluation per cash session 10:00-10:05 ET)',
    eval_window_et: '10:00-10:05 ET',
    symbol: R1_SYMBOL,
    feed: 'NDX-USD-PERP 5m klines (Vest public klines endpoint)',
    last_eval_at: last ? last.eval_at || last.recorded_at || null : (rtLoop && rtLoop.last_eval_at) || null,
    last_session_date: last ? last.session_date || last.ny_date || null : (rtLoop && rtLoop.last_session_date) || null,
    last_call_id: last ? last.paper_id : (rtLoop && rtLoop.last_call_id) || null,
    last_decision: last ? last.decision_action : (rtLoop && rtLoop.last_decision) || null,
    last_paper_action: last ? last.paper_action : (rtLoop && rtLoop.last_paper_action) || null,
    last_reason: last ? String(last.reason || '').slice(0, 300) : (rtLoop && rtLoop.last_reason) || null,
    last_skip_reason: last && last.r1 ? last.r1.skip_reason || null : (rtLoop && rtLoop.last_skip_reason) || null,
    last_entry_bar_time: last ? last.entry_bar_time || null : (rtLoop && rtLoop.last_entry_bar_time) || null,
    last_entry_bar_price: last && last.entry_bar_price !== undefined ? last.entry_bar_price : (rtLoop && rtLoop.last_entry_bar_price !== undefined ? rtLoop.last_entry_bar_price : null),
    last_overnight_range: lastRange,
    sizing_assumption: last && last.r1 && last.r1.sizing_assumption ? last.r1.sizing_assumption : (rtLoop && rtLoop.sizing_assumption) || ('R1 paper record uses the live room-based sizing rule; ' + R1_SIZING_RULE_TEXT + '; assumed Account B room from runtime.account_snapshot (equity - $995 floor); if the live equity is at/below floor, the paper record assumes the account starting-equity room and notes that fallback on the call'),
    overnight_range_rule: '5m bars with open timestamps 18:00 ET (prior day) through 09:25 ET; the 09:25 bar covers 09:25-09:29:59 ET and closes at 09:30 ET; 16:00-16:59 ET excluded',
    rule: R1_RULE_SUMMARY,
    next_eval_at: iso(nextMs),
    next_eval_ms: nextMs,
    evals_today: list.filter((c) => (c.session_date || c.ny_date) === dayKey).length,
    total_evals: list.length,
    takes: list.filter((c) => c.paper_action === 'take').length,
    skips: list.filter((c) => c.paper_action === 'skip').length,
    live_order_path: false,
    note: 'R1 sweep runs as a separate paper-only strategy beside the 5m paper engine; never creates a live intent, and Live Accounts 1001/1002 keep their current rules (short-side block removed).',
  };
}

export function computeLoopState(calls, runtime, nowMs, instrument) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const inst = defaultInstrument(instrument);
  const latest = new Map();
  for (const c of calls || []) if (c && (c.paper_id || c.alert_id)) latest.set(c.paper_id || c.alert_id, c);
  const list = Array.from(latest.values());
  const loopCalls = list.filter((c) => c.loop === '5m_eval' && instrumentIdOfCall(c) === inst.id);
  const dayKey = Risk.tradingDayKey(now);
  const evalsToday = loopCalls.filter((c) => c.day_key === dayKey).length;
  const sorted = loopCalls.slice().sort((a, b) => (Number(a.eval_at_ms) || 0) - (Number(b.eval_at_ms) || 0));
  const last = sorted.length ? sorted[sorted.length - 1] : null;
  const rtLoop = runtime && runtime.paper_loop ? runtime.paper_loop : null;
  const nextMs = Math.floor(now / FIVE_MIN_MS) * FIVE_MIN_MS + FIVE_MIN_MS;
  const ruleSymbol = inst.id === 'ndx' ? 'NDX-USD-PERP' : inst.data_symbol;
  return {
    enabled: true,
    interval: '5m',
    interval_ms: FIVE_MIN_MS,
    instrument: inst.id,
    symbol: inst.data_symbol,
    data_symbol: inst.data_symbol,
    display_symbol: inst.display_symbol,
    asset: inst.asset,
    hours: inst.hours,
    round_step: inst.round_step,
    session_levels: inst.session_levels,
    last_eval_at: last ? last.eval_at || last.recorded_at || null : (rtLoop && rtLoop.last_eval_at) || null,
    last_bar_time: last ? last.bar_time || null : (rtLoop && rtLoop.last_bar_time) || null,
    last_bar_close_at: last ? last.bar_close_at || null : (rtLoop && rtLoop.last_bar_close_at) || null,
    last_call_id: last ? last.paper_id : (rtLoop && rtLoop.last_call_id) || null,
    last_decision: last ? last.decision_action : null,
    last_paper_action: last ? last.paper_action : null,
    last_reason: last ? String(last.reason || '').slice(0, 240) : null,
    next_eval_at: iso(nextMs),
    next_eval_ms: nextMs,
    evals_today: evalsToday,
    total_evals: loopCalls.length,
    day_key: dayKey,
    rule: 'one call per closed 5-minute ' + ruleSymbol + ' candle; wrote to data/paper-calls.jsonl',
  };
}

/* Fetch bars from the Vest public klines endpoint (same one the chart uses).
 * symbol defaults to NDX-USD-PERP; the server passes the active instrument. */
export async function fetchKlines({ interval = '1m', limit = 1000, symbol, url } = {}) {
  const base = url || KLINES_URL;
  const sym = symbol || Risk.SYMBOL;
  const iv = interval || '1m';
  const full = `${base}?symbol=${encodeURIComponent(sym)}&interval=${encodeURIComponent(iv)}&limit=${Math.min(1000, Math.max(1, Number(limit) || 1000))}`;
  const res = await fetch(full, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
  if (!res.ok) return { ok: false, error: 'HTTP ' + res.status, bars: [], symbol: sym, interval: iv };
  const data = await res.json();
  const raw = Array.isArray(data && data.data) ? data.data : Array.isArray(data) ? data : [];
  const bars = raw
    .map((r) => ({ t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[5]) }))
    .filter((b) => Number.isFinite(b.t) && [b.o, b.h, b.l, b.c].every(Number.isFinite))
    .sort((a, b) => a.t - b.t);
  return { ok: true, bars, symbol: sym, interval: iv };
}

export async function fetchKlines1m({ limit = 1000, url, symbol } = {}) {
  return fetchKlines({ interval: '1m', limit, url, symbol });
}

/* Score all pending calls with the given 1m bars. Returns updated calls + count. */
export function scorePendingCalls(calls, bars, nowMs) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const updated = [];
  const result = [];
  for (const c of calls || []) {
    if (c && c.score_status === 'pending') {
      const next = scoreCall(c, bars, now);
      result.push(next);
      // Only persist a call when its state actually changed (e.g. pending -> scored).
      // Pending note/bar counters change every 15s and used to bloat the ledger.
      const wasFinal = c.score_status === 'scored' || c.score_status === 'unscored';
      const isFinal = next.score_status === 'scored' || next.score_status === 'unscored';
      if (next.score_status !== c.score_status || (!wasFinal && isFinal) || next.outcome !== c.outcome || next.r_multiple !== c.r_multiple) updated.push(next);
    } else if (c) {
      result.push(c);
    }
  }
  return { calls: result, updated };
}

export function summaryMarkdown(calls, scoreboard, opts) {
  const o = opts || {};
  const sb = scoreboard || computeScoreboard(calls);
  const lines = [];
  lines.push('# Vest bot — paper calls (Account ' + Risk.ACCOUNT_NUMBER + ')');
  lines.push('');
  lines.push('**Paper mode only. No real orders. No order is ever sent from this ledger.**');
  lines.push('');
  lines.push('- Updated: ' + (sb.generated_at || iso(Date.now())));
  lines.push('- Ledger: `' + (o.ledgerRel || 'data/paper-calls.jsonl') + '`');
  lines.push('- Paper mode (data collection): NO trade limits — unlimited paper trades per day, concurrent paper trades allowed, evaluated and entered 24/7, no $25 day stop, no session window and no 16:00 ET flat. Risk cap / lot sizing is stored as information. Live-mode caps stay in the code for real trading only; real orders are locked off.');
  const scoreSymbol = (o.loop && o.loop.symbol) || 'NDX-USD-PERP';
  lines.push('- Scoring: real 1m ' + scoreSymbol + ' candles from the Vest public klines endpoint. Win = target hit first (+planned R), Loss = stop hit first (-1R), Flat = neither before the call time limit (24h for paper-mode calls; 16:00 ET for earlier calls; 0R). A bar that touches both stop and target is counted as a loss (conservative). Every closed paper trade gets MFE/MAE and a structured auto-review.');
  if (o.loop) {
    lines.push('- Automatic 5-minute loop: enabled, interval 5m, last eval ' + (o.loop.last_eval_at || '—') + ', last bar ' + (o.loop.last_bar_time || '—') + ', next eval ' + (o.loop.next_eval_at || '—') + ', evals today ' + (o.loop.evals_today || 0) + '. One call per closed 5-minute ' + scoreSymbol + ' candle; paper only, no orders. Target rule: ' + TARGET_RULE_LABEL + ' (' + TARGET_RULE_TEXT + '); stop 1.5x ATR unchanged.');
  }
  if (o.r1Loop) {
    lines.push('- R1 sweep paper (separate strategy `r1_sweep`, paper only, no live order path): enabled, one evaluation per cash session 10:00-10:05 ET, last eval ' + (o.r1Loop.last_eval_at || '—') + ', next eval ' + (o.r1Loop.next_eval_at || '—') + ', evals ' + (o.r1Loop.total_evals || 0) + '. Rule: ' + R1_RULE_SUMMARY + ' Overnight range uses 5m bars with open timestamps 18:00-09:25 ET (last bar covers 09:25-09:29:59 ET, closes 09:30 ET; 16:00-16:59 ET excluded).');
  }
  lines.push('');
  lines.push('## Scoreboard');
  lines.push('');
  lines.push('| Metric | All calls | Taken (paper trades) | Skipped (would-have) |');
  lines.push('|---|---:|---:|---:|');
  lines.push('| Calls | ' + sb.calls + ' | ' + sb.take.calls + ' | ' + sb.skip.calls + ' |');
  lines.push('| Scored | ' + sb.scored + ' | ' + sb.take.scored + ' | ' + sb.skip.scored + ' |');
  lines.push('| Pending | ' + sb.pending + ' | ' + sb.take.pending + ' | ' + sb.skip.pending + ' |');
  lines.push('| Unscored | ' + sb.unscored + ' | ' + sb.take.unscored + ' | ' + sb.skip.unscored + ' |');
  lines.push('| Wins | ' + sb.wins + ' | ' + sb.take.wins + ' | ' + sb.skip.wins + ' |');
  lines.push('| Losses | ' + sb.losses + ' | ' + sb.take.losses + ' | ' + sb.skip.losses + ' |');
  lines.push('| Flat | ' + sb.flats + ' | ' + sb.take.flats + ' | ' + sb.skip.flats + ' |');
  lines.push('| Win rate | ' + (sb.win_rate === null ? '—' : (sb.win_rate * 100).toFixed(1) + '%') + ' | ' + (sb.take.win_rate === null ? '—' : (sb.take.win_rate * 100).toFixed(1) + '%') + ' | ' + (sb.skip.win_rate === null ? '—' : (sb.skip.win_rate * 100).toFixed(1) + '%') + ' |');
  lines.push('| Net R | ' + (sb.net_r >= 0 ? '+' : '') + sb.net_r.toFixed(2) + ' | ' + (sb.take.net_r >= 0 ? '+' : '') + sb.take.net_r.toFixed(2) + ' | ' + (sb.skip.net_r >= 0 ? '+' : '') + sb.skip.net_r.toFixed(2) + ' |');
  lines.push('');
  lines.push('Open paper takes: ' + sb.open_takes + ' · paper trades today: counted per trading day (resets 16:00 ET).');
  lines.push('');
  if (o.r1Scoreboard) {
    const rb = o.r1Scoreboard;
    lines.push('## R1 sweep paper — separate line (paper only, not mixed with the 5m engine)');
    lines.push('');
    lines.push('- Strategy: `r1_sweep` · loop `r1_paper` · ledger records are the same file filtered by `strategy_name=r1_sweep`.');
    lines.push('- Calls: ' + rb.calls + ' · takes: ' + rb.takes + ' · skips: ' + rb.skips + ' · scored: ' + rb.scored + ' · pending: ' + rb.pending + ' · unscored: ' + rb.unscored);
    lines.push('- Wins / losses / flat: ' + rb.wins + ' / ' + rb.losses + ' / ' + rb.flats + ' · win rate: ' + (rb.win_rate === null ? '—' : (rb.win_rate * 100).toFixed(1) + '%') + ' · net R: ' + (rb.net_r >= 0 ? '+' : '') + Number(rb.net_r || 0).toFixed(2) + ' · net $: ' + (rb.net_usd >= 0 ? '+' : '') + '$' + Number(rb.net_usd || 0).toFixed(2));
    lines.push('- Sizing: room-based live sizing assumption noted on each R1 call (`r1.sizing_assumption` and `risk_cap_note`); exit flat 16:00 ET cash close; live Accounts 1001/1002 unchanged.');
    lines.push('');
  }
  lines.push('## Calls');
  lines.push('');
  if (!calls || !calls.length) {
    lines.push('No paper calls yet.');
  } else {
    lines.push('| Time (UTC) | Alert | Level | Decision | Side | Entry | Stop | Target | Lot | Plan R | Result | R | Note |');
    lines.push('|---|---|---|---|---|---:|---:|---:|---:|---:|---|---:|---|');
    const sorted = calls.slice().sort((a, b) => (Number(b.decision_at_ms) || 0) - (Number(a.decision_at_ms) || 0));
    for (const c of sorted) {
      const res = c.score_status === 'scored' ? (c.outcome || '—') : c.score_status === 'pending' ? 'pending' : 'unscored';
      const r = c.score_status === 'scored' ? (c.r_multiple >= 0 ? '+' : '') + Number(c.r_multiple).toFixed(2) : '—';
      const dec = c.decision_action + (c.paper_action !== c.decision_action ? ' → paper ' + c.paper_action + ' (' + (c.paper_block_reasons || []).join('; ') + ')' : '');
      const note = ((c.review && c.review.summary) || (c.score_status === 'scored' || c.score_status === 'unscored' ? c.score_note || '' : c.score_note || c.reason || '')).replace(/\|/g, '/').replace(/\s+/g, ' ').slice(0, 180);
      lines.push('| ' + (c.decision_at || '') + ' | `' + c.alert_id + '` | ' + ((c.alert && (c.alert.level_label || c.alert.level_type)) || '—') + ' | ' + dec + ' | ' + (c.side || '—') + ' | ' + (c.entry != null ? c.entry : '—') + ' | ' + (c.stop != null ? c.stop : '—') + ' | ' + (c.target != null ? c.target : '—') + ' | ' + (c.paper_lot != null ? c.paper_lot : '—') + ' | ' + (c.planned_r != null ? c.planned_r : '—') + ' | ' + res + ' | ' + r + ' | ' + note + ' |');
    }
  }
  // Latest auto-reviews and what to do better (newest closed trades first).
  const reviewed = (calls || []).filter((c) => c && c.review).sort((a, b) => (Number((b.result && b.result.closed_at_ms) || 0)) - (Number((a.result && a.result.closed_at_ms) || 0))).slice(0, 15);
  if (reviewed.length) {
    lines.push('');
    lines.push('## Auto-reviews (latest closed paper trades)');
    lines.push('');
    for (const c of reviewed) {
      const rv = c.review;
      const res = c.result || {};
      lines.push('- **' + (c.paper_id || c.alert_id) + '** · ' + String(c.side || '').toUpperCase() + ' · ' + (c.outcome || '—') + ' ' + (c.r_multiple !== null && c.r_multiple !== undefined ? (c.r_multiple >= 0 ? '+' : '') + c.r_multiple + 'R' : '—') + ' · exit ' + (res.exit_reason || '—') + ' @ ' + (res.exit_price != null ? res.exit_price : '—') + ' · MFE ' + (res.mfe_r != null ? res.mfe_r + 'R' : '—') + ' / MAE ' + (res.mae_r != null ? res.mae_r + 'R' : '—'));
      lines.push('  - Why: ' + rv.summary);
      lines.push('  - Better: ' + (rv.what_to_do_better || []).join(' '));
      if (c.chat_review && c.chat_review.note) lines.push('  - Chat review: ' + String(c.chat_review.note).replace(/\s+/g, ' ').slice(0, 400));
    }
  }
  lines.push('');
  return lines.join('\n');
}

export async function writeSummaryFile(summaryFile, calls, scoreboard, opts) {
  await fs.mkdir(path.dirname(summaryFile), { recursive: true });
  await fs.writeFile(summaryFile, summaryMarkdown(calls, scoreboard, opts), 'utf8');
  return summaryFile;
}
