/*
 * AI brain (Freebuff chat) protocol helpers for the Vest 5m bot on Account A.
 *
 * Two request kinds travel over the existing chat long-poll / POST /api/decision
 * protocol:
 *   - entry:  the rules engine found a 5m setup; the brain answers yes/no
 *             ("take" or "skip") with side, entry, stop, target and reason.
 *   - manage: a bot trade is open on Account A; the brain answers how to
 *             manage it (hold, exit, move_target, trail_stop) with a reason.
 *
 * This module is pure prompt building + strict validation. It never places an
 * order and never edits runtime state. Account A sizing reuses
 * brokers/vest/extension/lib/risk.js: risk_fraction (0.1-1.0, default 0.5) of the room from
 * equity down to the Vest hard floor ($1000 on Account A), lot floor, room guard.
 */
import { createRequire } from 'node:module';
import { buildScorecard, buildLastDecisions } from './brain-memory.mjs';

const require = createRequire(import.meta.url);
const Risk = require('../brokers/vest/extension/lib/risk.js');

export const BRAIN_VERSION = 'ai_brain_v1';
export const BRAIN_ONLINE_WINDOW_MS = 120000;
// 2026-12-26 (the operator: faster and better): real Freebuff chat (Max thinking)
// entry answers measured 17.7-70.4 s (median ~1001 s) and manage answers
// 9.5-56.1 s; one 05:10 UTC setup expired at the old 240 s entry window.
// Raised so a normal answer never expires into a skip, including the poll gap:
// entry 480 s (max 600 s), manage 180 s (max 300 s).
export const AI_ENTRY_TIMEOUT_MS_DEFAULT = 480000;
export const AI_MANAGE_TIMEOUT_MS_DEFAULT = 180000;
export const AI_ENTRY_TIMEOUT_MS_MIN = 30000;
export const AI_ENTRY_TIMEOUT_MS_MAX = 600000;
export const AI_MANAGE_TIMEOUT_MS_MIN = 15000;
export const AI_MANAGE_TIMEOUT_MS_MAX = 300000;
export const BRAIN_REQUEST_BLOCK_VERSION = 'brain_request_block_v1';
export const BRAIN_SCORECARD_RECENT = 20;
export const BRAIN_LAST_DECISIONS = 10;
export const MIN_TARGET_R = 0.5;
// Extension stale-price guard for AI-confirmed entries: skip if price is past
// the stop OR farther than this fraction of the stop distance from entry.
export const AI_ENTRY_MAX_DRIFT_R = 0.35;

export const ENTRY_REPLY_KEYS = ['action', 'side', 'entry', 'stop', 'target', 'reason'];
export const ENTRY_OPTIONAL_KEYS = ['risk_fraction'];
export const ENTRY_REPLY_ALL_KEYS = ENTRY_REPLY_KEYS.concat(ENTRY_OPTIONAL_KEYS);
export const MANAGE_REPLY_KEYS = ['action', 'target', 'stop', 'reason'];
export const ENTRY_ACTIONS = ['take', 'skip'];
export const MANAGE_ACTIONS = ['hold', 'exit', 'move_target', 'trail_stop'];
// R milestone checks (the operator approved 2026-12-27): at +0.50R and +1R the brain
// is asked for one of these five actions. Server maps them onto the existing
// manage paths (move_stop_breakeven -> trail_stop to entry, take_profit_early
// and close -> exit, trail_stop -> trail_stop).
export const MILESTONE_ACTIONS = ['hold', 'move_stop_breakeven', 'trail_stop', 'take_profit_early', 'close'];
export const MILESTONE_ACTION_ALIASES = Object.freeze({ trail: 'trail_stop', move_stop_to_breakeven: 'move_stop_breakeven' });
export const MILESTONE_LEVELS = Object.freeze(['0.5', '1.0']);

export const ENTRY_REPLY_SHAPE = {
  kind: 'entry',
  keys: ENTRY_REPLY_ALL_KEYS,
  required_keys: ENTRY_REPLY_KEYS,
  optional_keys: ENTRY_OPTIONAL_KEYS,
  example_take: {
    action: 'take',
    side: 'long',
    entry: 28120.5,
    stop: 28070.25,
    target: 28225,
    risk_fraction: 0.5,
    reason: '5m close held above round 28100 with 15m/1h trend up; next real level is round 28225; risk 50.25 pts; strong alignment, using half the room.',
  },
  example_skip: {
    action: 'skip',
    side: 'long',
    entry: null,
    stop: 0,
    target: 0,
    reason: '1m rejection wick through the level and spread is wide vs recent bars; setup is stale after the slow answer.',
  },
  notes: [
    'action must be "take" or "skip".',
    'side must match the setup side from the prompt (long or short).',
    'entry may be null (use the setup entry) or a current price within 2% of the setup entry.',
    'stop and target are prices; for a take: long stop < entry < target, short stop > entry > target. No fixed R target: the target is the real level most likely to hit.',
    'target must be a real level (round 25/50/100, day/prior-day high/low, swing/structure level) you believe price can hit.',
    'risk_fraction is optional: a number from 0.1 to 1.0 = share of room (equity minus Vest hard floor) this trade risks. Missing = 0.5; server clamps to 0.1-1.0. Old replies without it still work.',
    'Code computes lot size from risk_fraction x room and rejects a take that fails room, minimum lot or the live gate.',
  ],
};

export const MANAGE_REPLY_SHAPE = {
  kind: 'manage',
  keys: MANAGE_REPLY_KEYS,
  example_hold: { action: 'hold', target: null, stop: null, reason: 'Price is mid-range under round 28200; setup level 28100 still holds and 5m trend is still up.' },
  example_exit: { action: 'exit', target: null, stop: null, reason: '15m closed back through the setup level 28100 and 5m trend flipped down; the idea is invalid.' },
  example_move_target: { action: 'move_target', target: 28250, stop: null, reason: 'Price is near 28225 with 1h trend up; next real round-25/50 level is 28250.' },
  example_trail_stop: { action: 'trail_stop', target: null, stop: 28135.75, reason: 'Trade is +1.2R and the last 3 closed 5m bars formed support at 28130; tighten the Vest stop behind structure.' },
  notes: [
    'action must be hold, exit, move_target or trail_stop.',
    'target and stop not used by the action must be null.',
    'move_target: target is the new take-profit price, on the profit side of the current price; max target moves 2, max failed edits 2.',
    'trail_stop: stop is the new Vest stop price, strictly tighter than the current stop (long: higher, short: lower) and on the protective side of current price. Never widen or remove the Vest stop. Max failed stop edits 2.',
    'exit closes only this bot trade at market (never Flatten All).',
    'If the brain does not answer in time or the reply is malformed, the bracket stays unchanged and the rules in lib/manage.mjs act as fallback.',
  ],
};

export const MILESTONE_REPLY_SHAPE = {
  kind: 'manage_milestone',
  keys: MANAGE_REPLY_KEYS,
  actions: MILESTONE_ACTIONS,
  example_hold: { action: 'hold', target: null, stop: null, reason: 'At +0.50R price is under round 28125 and the 5m trend is still up; let the bracket work toward the target.' },
  example_move_stop_breakeven: { action: 'move_stop_breakeven', target: null, stop: null, reason: 'At +0.50R the push stalled at round 28125; protect the trade with the stop at the entry price 28120.5.' },
  example_trail_stop: { action: 'trail_stop', target: null, stop: 28135.75, reason: 'At +1R the last 3 closed 5m bars formed support at 28130; trail the stop behind that structure.' },
  example_take_profit_early: { action: 'take_profit_early', target: null, stop: null, reason: 'At +1R price stalled under resistance 28200 while 5m trend flipped down; bank the gain now.' },
  example_close: { action: 'close', target: null, stop: null, reason: 'At +0.50R the 15m candle closed back through the setup level; the idea is invalid.' },
  notes: [
    'action must be hold, move_stop_breakeven, trail_stop, take_profit_early or close.',
    'target and stop not used by the action must be null.',
    'move_stop_breakeven: the Vest stop moves to the entry price; stop and target are null. Only valid when breakeven is tighter than the current stop and on the protective side of price.',
    'trail_stop: stop is the new Vest stop price, strictly tighter than the current stop (long: higher, short: lower) and on the protective side of current price. Never widen or remove the Vest stop.',
    'take_profit_early and close: close only this bot trade at market now (never Flatten All); stop and target are null.',
    'The entry bracket (stop-loss and take-profit) stays in place until TP, SL or a manage close. Sim B is not touched by these checks.',
  ],
};

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function posNum(v) {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
}
function round6(n) {
  return Math.round(Number(n) * 1e6) / 1e6;
}
function fmtUsd(n) {
  const v = num(n);
  return v === null ? 'unknown' : '$' + v.toFixed(2);
}
function accountRiskView(accountContext) {
  const ac = accountContext && typeof accountContext === 'object' ? accountContext : {};
  const equity = posNum(ac.equity_usd !== undefined ? ac.equity_usd : (ac.equity !== undefined ? ac.equity : ac.balance));
  const roomRaw = num(ac.room_usd !== undefined ? ac.room_usd : ac.roomUsd);
  const floorRaw = posNum(ac.hard_floor_usd !== undefined ? ac.hard_floor_usd : (ac.vest_hard_floor_usd !== undefined ? ac.vest_hard_floor_usd : (ac.max_drawdown_limit !== undefined ? ac.max_drawdown_limit : ac.hardFloorUsd)));
  const floor = floorRaw !== null ? floorRaw : (equity !== null && roomRaw !== null ? round6(equity - roomRaw) : null);
  const room = roomRaw !== null ? roomRaw : (equity !== null && floor !== null ? round6(equity - floor) : null);
  const frac = Risk.RISK_FRACTION_DEFAULT;
  const defaultRisk = room !== null && room > 0 ? round6(room * frac) : 0;
  return { equity, floor, room, frac, defaultRisk, min: Risk.RISK_FRACTION_MIN, max: Risk.RISK_FRACTION_MAX };
}
function traderAccountLines(accountContext) {
  const rv = accountRiskView(accountContext);
  const isSim = !!(accountContext && (accountContext.simB === true || accountContext.route === 'simB'));
  const acctUpper = isSim ? 'ACCOUNT B SIM ROUTE' : 'ACCOUNT A';
  const acctWord = isSim ? 'Account B sim route' : 'Account A';
  const lines = [];
  lines.push(rv.equity !== null
    ? `${acctUpper} IS YOUR ACCOUNT: you are the trader running it as if it were your own money, a professional. The account is at ${fmtUsd(rv.equity)} and must be grown back to profit.`
    : `${acctUpper} IS YOUR ACCOUNT: you are the trader running it as if it were your own money, a professional. The account must be grown back to profit.`);
  if (rv.room !== null) {
    lines.push(`${acctWord} room: equity ${fmtUsd(rv.equity)} minus Vest hard floor ${fmtUsd(rv.floor)} = ${fmtUsd(rv.room)}.`);
    lines.push(`Risk fraction is the share of room to risk: 0.1 to 1.0, default ${rv.frac} when missing (server clamps). Default ${rv.frac} risks ${fmtUsd(rv.defaultRisk)}. Full room 1.0 risks ${fmtUsd(rv.room)}; a full-room loss would take equity to ${fmtUsd(rv.floor)}. Never risk more than the room. If room is 0 or less, take no new trade.`);
  } else {
    lines.push(`Risk fraction is the share of room to risk: 0.1 to 1.0, default ${rv.frac} when missing (server clamps). Never risk more than the room. If room is 0 or less, take no new trade.`);
  }
  lines.push('Trade like the owner: use the full drawdown room when a setup deserves it (strong higher-timeframe alignment, target at a real level with real room to run), use less of it when the setup is weaker, and skip weak setups. Take longs and shorts. Cut a loser early when the idea is invalid. Let a winner reach a real level. Never widen or remove the stop. No fixed R target; the target is the level most likely to hit.');
  return lines;
}
function iso(ms) {
  return new Date(ms).toISOString();
}
function cleanBars(bars) {
  return (Array.isArray(bars) ? bars : [])
    .map((b) => ({
      t: Number(b && (b.t !== undefined ? b.t : b[0])),
      o: Number(b && (b.o !== undefined ? b.o : b[1])),
      h: Number(b && (b.h !== undefined ? b.h : b[2])),
      l: Number(b && (b.l !== undefined ? b.l : b[3])),
      c: Number(b && (b.c !== undefined ? b.c : b[4])),
      v: b && b.v !== undefined ? Number(b.v) : 0,
    }))
    .filter((b) => Number.isFinite(b.t) && [b.o, b.h, b.l, b.c].every(Number.isFinite))
    .sort((a, b) => a.t - b.t);
}

function candleLines(bars, label, limit) {
  const list = cleanBars(bars);
  const use = Number.isFinite(Number(limit)) && limit > 0 ? list.slice(-limit) : list;
  if (!use.length) return `${label}: (none)`;
  const lines = [`${label} (${use.length} closed bars, oldest first; time UTC, O H L C V):`];
  for (const b of use) {
    lines.push(`${iso(b.t)} ${round6(b.o)} ${round6(b.h)} ${round6(b.l)} ${round6(b.c)} ${Number.isFinite(b.v) ? b.v.toFixed(2) : '0'}`);
  }
  return lines.join('\n');
}

function pivotPoints(bars, side, lookback) {
  const list = cleanBars(bars);
  const w = 2;
  const out = [];
  for (let i = w; i < list.length - w; i++) {
    const cur = list[i];
    const left = list.slice(i - w, i);
    const right = list.slice(i + 1, i + 1 + w);
    const all = left.concat(right);
    if (!all.length) continue;
    if (side === 'high' && all.every((b) => cur.h >= b.h - 1e-9) && cur.h > Math.max(...all.map((b) => b.h)) - 1e-9) out.push({ t: cur.t, price: round6(cur.h) });
    if (side === 'low' && all.every((b) => cur.l <= b.l + 1e-9) && cur.l < Math.min(...all.map((b) => b.l)) + 1e-9) out.push({ t: cur.t, price: round6(cur.l) });
  }
  const seen = new Set();
  const uniq = [];
  for (let i = out.length - 1; i >= 0 && uniq.length < (lookback || 5); i--) {
    const p = out[i].price;
    if (seen.has(p)) continue;
    seen.add(p);
    uniq.push(out[i]);
  }
  return uniq.reverse();
}

function roundLevelsNear(price, steps) {
  const p = posNum(price);
  if (p === null) return [];
  const out = [];
  for (const step of steps || [25, 50, 100]) {
    const below = Math.floor(p / step - 1e-9) * step;
    const above = Math.ceil(p / step + 1e-9) * step;
    for (let k = 1; k <= 3; k++) {
      out.push({ step, side: 'below', price: round6(below - (k - 1) * step) });
      out.push({ step, side: 'above', price: round6(above + (k - 1) * step) });
    }
  }
  const map = new Map();
  for (const r of out) {
    if (!(r.price > 0)) continue;
    const key = r.price.toFixed(2);
    if (!map.has(key)) map.set(key, r);
  }
  return Array.from(map.values()).sort((a, b) => b.price - a.price);
}

function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayRangesFrom1h(bars1h) {
  const list = cleanBars(bars1h);
  const days = new Map();
  for (const b of list) {
    const k = utcDayKey(b.t);
    let g = days.get(k);
    if (!g) { g = { day_utc: k, high: b.h, low: b.l, bars: 0 }; days.set(k, g); }
    g.high = Math.max(g.high, b.h);
    g.low = Math.min(g.low, b.l);
    g.bars++;
  }
  const keys = Array.from(days.keys()).sort();
  const today = keys.length ? keys[keys.length - 1] : null;
  const prior = keys.length > 1 ? keys[keys.length - 2] : null;
  return {
    today: today ? Object.assign({}, days.get(today), { high: round6(days.get(today).high), low: round6(days.get(today).low) }) : null,
    prior: prior ? Object.assign({}, days.get(prior), { high: round6(days.get(prior).high), low: round6(days.get(prior).low) }) : null,
  };
}

/* Real price levels the brain can use to pick targets/stops. */
export function realLevelsContext({ price, bars15, bars1h, bars4h, setup, instrument, roundSteps }) {
  const p = posNum(price);
  const s = setup && typeof setup === 'object' ? setup : null;
  const isBtc = String(instrument || '').toLowerCase() === 'btc';
  const steps = Array.isArray(roundSteps) && roundSteps.length ? roundSteps : (isBtc ? [500, 1000] : [25, 50, 100]);
  const ranges = dayRangesFrom1h(bars1h);
  const b4 = cleanBars(bars4h);
  const last6 = b4.slice(-6);
  const last24 = b4.slice(-24);
  const high = (arr) => (arr.length ? round6(Math.max(...arr.map((b) => b.h))) : null);
  const low = (arr) => (arr.length ? round6(Math.min(...arr.map((b) => b.l))) : null);
  const levels = {
    current_price_reference: p,
    instrument: isBtc ? 'btc' : 'ndx',
    round_levels_near_price: roundLevelsNear(p, steps),
    day_high_low_utc: ranges.today,
    prior_day_high_low_utc: ranges.prior,
    recent_4h_high_low: b4.length ? { high: high(last6), low: low(last6), bars: last6.length } : null,
    recent_24h_high_low_from_4h: b4.length ? { high: high(last24), low: low(last24), bars: last24.length } : null,
    swing_highs_15m: pivotPoints(bars15, 'high', 5),
    swing_lows_15m: pivotPoints(bars15, 'low', 5),
    swing_highs_1h: pivotPoints(bars1h, 'high', 5),
    swing_lows_1h: pivotPoints(bars1h, 'low', 5),
    setup: s ? {
      side: s.side || null,
      level_type: s.level_type || null,
      level_label: s.level_label || null,
      level_price: s.level_price !== undefined ? s.level_price : null,
      premarket_high: s.premarket && s.premarket.high !== undefined ? s.premarket.high : null,
      premarket_low: s.premarket && s.premarket.low !== undefined ? s.premarket.low : null,
      close_price: s.close_price !== undefined ? s.close_price : null,
    } : null,
  };
  return levels;
}

function setupSummaryFromCall(call, inst) {
  const c = call || {};
  const a = c.alert || {};
  const st = c.strategy || {};
  const snap = c.snapshot || {};
  const isBtc = !!inst && inst.id === 'btc';
  return {
    paper_call_id: c.paper_id || null,
    account: '1001',
    instrument: (inst && inst.id) || c.instrument || 'ndx',
    symbol: (inst && inst.data_symbol) || c.data_symbol || Risk.SYMBOL,
    setup_profile: (inst && inst.setup_profile) || c.setup_profile || null,
    round_levels: (inst && inst.round_steps) || (isBtc ? [500, 1000] : [25, 50, 100]),
    tpsl_tick: (inst && inst.tick_size) || (isBtc ? 0.1 : Risk.TPSL_TICK),
    taker_fee_rate: (inst && inst.taker_fee_rate) || (isBtc ? 0.0001 : Risk.TAKER_FEE_RATE),
    leverage: Risk.LEVERAGE,
    bar_time: c.bar_time || null,
    bar_close_at: c.bar_close_at || null,
    loop: c.loop || null,
    decision_source: c.decision_source || null,
    decided_by: c.decided_by || null,
    side: c.side === 'short' ? 'short' : 'long',
    level_type: a.level_type || c.setup_type || null,
    level_label: a.level_label || c.setup_label || null,
    level_price: a.level_price !== undefined ? a.level_price : (c.setup_level !== undefined ? c.setup_level : null),
    entry: posNum(c.entry !== null && c.entry !== undefined ? c.entry : c.price),
    stop: posNum(c.stop),
    proposed_target: posNum(c.target),
    target_rule: st.target_rule_label || st.target_rule || c.target_rule || (isBtc ? 'nearest round 500/1000 level beyond entry, snapped to 0.1 tick, at least 0.5R away' : 'nearest round 25 beyond entry, snapped to 0.25, at least 0.5R away'),
    stop_rule: '1.5x ATR14 beyond the setup level',
    planned_r: num(c.planned_r),
    atr_14: posNum(a.atr_14 !== undefined ? a.atr_14 : (snap.atr_14 !== undefined ? snap.atr_14 : c.atr_14)),
    setup_weight: posNum(st.setup_weight),
    side_weight: posNum(st.side_weight),
    risk_multiplier: null,
    risk_budget_usd: null,
    paper_rules_risk_usd_at_stop_planned: num(c.risk_usd),
    rules_engine_reason: c.reason || null,
    premarket: a.premarket || null,
    session: a.session || snap.session || null,
    market_context: snap.market_context || null,
  };
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}
function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}
function scorecardOrEmpty(sc) {
  return sc && typeof sc === 'object' && Array.isArray(sc.recent) ? sc : buildScorecard([]);
}
function decisionsOrEmpty(list) {
  return Array.isArray(list) ? list : [];
}

/* Compact, self-contained request block for an ENTRY request. The brain can
 * answer from this block alone; the candles and rules in the prompt are extra
 * context. All money values are USD. */
export function buildEntryRequestBlock({ setup, levels, accountContext, quote, scorecard, lastDecisions, nowMs, isBtc, inst }) {
  const s = setup || {};
  const rv = accountRiskView(accountContext);
  const equity = rv.equity;
  const floor = rv.floor;
  const room = rv.room;
  const entry = posNum(s.entry);
  const stop = posNum(s.stop);
  const target = posNum(s.proposed_target);
  const riskDist = entry !== null && stop !== null ? round4(Math.abs(entry - stop)) : null;
  let rDist = null;
  if (entry !== null && stop !== null && target !== null && riskDist > 0) rDist = round2(Math.abs(target - entry) / riskDist);
  else if (num(s.planned_r) !== null) rDist = round2(num(s.planned_r));
  const feeRate = isBtc ? ((inst && inst.taker_fee_rate) || Risk.BTC_TAKER_FEE_RATE) : Risk.TAKER_FEE_RATE;
  let sizing = null;
  try {
    if (entry !== null && stop !== null && equity !== null && floor !== null) {
      if (isBtc) {
        sizing = Risk.sizeBtcOrder({
          equity, floorEquity: floor, entryPrice: entry, stopPrice: stop,
          takerFeeRate: feeRate,
          contractSize: (inst && Number(inst.contract_size) > 0) ? Number(inst.contract_size) : Risk.BTC_CONTRACT_SIZE,
        });
      } else if (room !== null && room > 0) {
        sizing = Risk.sizeFixedRisk({ riskUsd: round2(room * Risk.RISK_FRACTION_DEFAULT), entryPrice: entry, stopPrice: stop, equity, roomUsd: room });
      }
    }
  } catch {
    sizing = null;
  }
  const sizingOk = !!(sizing && sizing.ok === true);
  const lots = sizingOk ? sizing.lots : null;
  const sizeUsd = sizingOk ? sizing.orderValueUsd : null;
  const marginUsd = sizingOk ? sizing.marginUsd : null;
  const riskAtStop = sizingOk ? sizing.riskAtStopUsd : null;
  let feeEstimate = null;
  if (sizingOk) {
    if (isBtc) feeEstimate = round4(sizing.feesRoundTripUsd);
    else if (lots !== null && entry !== null && feeRate > 0) feeEstimate = round4(lots * entry * feeRate * 2);
  }
  return {
    version: BRAIN_REQUEST_BLOCK_VERSION,
    kind: 'entry',
    branch: isBtc ? 'btc' : 'ndx',
    symbol: s.symbol || (isBtc ? 'BTC-PERP' : 'NDX-USD-PERP'),
    bar_time: s.bar_time || s.bar_close_at || null,
    setup_type: s.level_type || null,
    setup_label: s.level_label || null,
    setup_profile: s.setup_profile || null,
    side: s.side,
    setup_level: s.level_price !== undefined ? s.level_price : null,
    entry,
    stop,
    target,
    stop_distance: riskDist,
    r_distance: rDist,
    atr: s.atr_14 !== undefined ? s.atr_14 : null,
    size_lots: lots,
    size_usd: sizeUsd,
    margin_usd: marginUsd,
    risk_at_stop_usd: riskAtStop,
    equity_usd: equity,
    floor_usd: floor,
    room_usd: room,
    fee_estimate_usd: feeEstimate,
    fee_rate_per_side: feeRate,
    sizing_ok: sizingOk,
    sizing_note: sizingOk ? null : ((sizing && sizing.reason) || 'sizing unavailable (missing equity, floor, entry or stop)'),
    open_position_state: 'flat — no open position on Account A',
    current_price: (quote && posNum(quote.mid)) || (levels && posNum(levels.current_price_reference)) || entry,
    last_10_decisions: decisionsOrEmpty(lastDecisions).slice(-BRAIN_LAST_DECISIONS),
    scorecard: scorecardOrEmpty(scorecard),
    answer_from_this_block_alone: true,
    note: 'Self-contained: branch, symbol, bar time, setup type and profile, entry, stop, target, R distance, ATR, stop distance, size in lots and USD, risk at stop, equity, floor, room, fee estimate, open position state, last 10 decisions with outcomes and the AI scorecard are all here. Candles and rules below are extra context.',
  };
}

/* Compact, self-contained request block for a MANAGE request. */
export function buildManageRequestBlock({ trade, management, accountContext, setupInfo, scorecard, lastDecisions, nowMs, isBtc, inst }) {
  const t = trade && typeof trade === 'object' ? trade : {};
  const mg = management && typeof management === 'object' ? management : {};
  const si = setupInfo && typeof setupInfo === 'object' ? setupInfo : {};
  const now = num(nowMs) !== null ? Number(nowMs) : Date.now();
  const rv = accountRiskView(accountContext);
  const equity = rv.equity;
  const floor = rv.floor;
  const room = rv.room;
  const entry = posNum(t.entry_price);
  const stop = posNum(t.stop);
  const target = posNum(t.target);
  const lots = num(t.lots);
  const riskDist = entry !== null && stop !== null ? round4(Math.abs(entry - stop)) : null;
  const rDist = entry !== null && stop !== null && target !== null && riskDist > 0 ? round2(Math.abs(target - entry) / riskDist) : null;
  const feeRate = isBtc ? ((inst && inst.taker_fee_rate) || Risk.BTC_TAKER_FEE_RATE) : Risk.TAKER_FEE_RATE;
  const contractSize = isBtc ? ((inst && Number(inst.contract_size) > 0) ? Number(inst.contract_size) : Risk.BTC_CONTRACT_SIZE) : Risk.POINT_VALUE_PER_LOT;
  let sizeUsd = null;
  let marginUsd = null;
  let feeEstimate = null;
  let riskAtStop = num(t.planned_risk_usd);
  if (lots !== null && entry !== null) {
    sizeUsd = round2(lots * entry * contractSize);
    marginUsd = round2(sizeUsd / (Risk.LIVE_SIZE_LEVERAGE > 0 ? Risk.LIVE_SIZE_LEVERAGE : 50));
    if (feeRate > 0) feeEstimate = round4(lots * feeRate * ((entry + (stop !== null ? stop : entry)) * contractSize));
  }
  if (riskAtStop === null && lots !== null && riskDist !== null) riskAtStop = round2(lots * riskDist * contractSize);
  return {
    version: BRAIN_REQUEST_BLOCK_VERSION,
    kind: 'manage',
    branch: isBtc ? 'btc' : 'ndx',
    symbol: si.symbol || t.symbol || (isBtc ? 'BTC-PERP' : 'NDX-USD-PERP'),
    bar_time: si.bar_time || iso(now),
    setup_type: si.setup_type || mg.setup_type || null,
    setup_label: si.setup_label || null,
    setup_profile: si.setup_profile || null,
    side: t.side,
    setup_level: mg.setup_level !== undefined ? mg.setup_level : null,
    entry,
    stop,
    target,
    stop_distance: riskDist,
    r_distance: rDist,
    atr: si.atr !== undefined && si.atr !== null ? si.atr : null,
    size_lots: lots,
    size_usd: sizeUsd,
    margin_usd: marginUsd,
    risk_at_stop_usd: riskAtStop,
    equity_usd: equity,
    floor_usd: floor,
    room_usd: room,
    fee_estimate_usd: feeEstimate,
    fee_rate_per_side: feeRate,
    open_position_state: {
      open: true,
      side: t.side,
      lots,
      entry_price: entry,
      stop,
      target,
      current_price: t.current_price !== undefined ? t.current_price : null,
      profit_points: t.profit_points !== undefined ? t.profit_points : null,
      profit_r: t.profit_r !== undefined ? t.profit_r : null,
      opened_at: t.opened_at || null,
    },
    last_10_decisions: decisionsOrEmpty(lastDecisions).slice(-BRAIN_LAST_DECISIONS),
    scorecard: scorecardOrEmpty(scorecard),
    answer_from_this_block_alone: true,
    note: 'Self-contained: branch, symbol, bar time, setup type and profile, entry, stop, target, R distance, ATR, stop distance, size in lots and USD, risk at stop, equity, floor, room, fee estimate, open position state, last 10 decisions with outcomes and the AI scorecard are all here. Candles and rules below are extra context.',
  };
}

export function buildEntryPrompt({ call, inst, bars1m, bars5, bars15, bars1h, bars4h, accountContext, quote, rulesText, nowMs, scorecard, lastDecisions }) {
  const now = num(nowMs) !== null ? Number(nowMs) : Date.now();
  const setup = setupSummaryFromCall(call, inst);
  const isBtc = !!inst && inst.id === 'btc';
  const instLabel = isBtc ? 'BTC-PERP' : 'NAS100-PERP';
  const tick = isBtc ? 0.1 : 0.25;
  const roundTxt = isBtc ? 'round 500/1000, session high/low (prior UTC day), swing/structure level' : 'round 25/50/100, day or prior-day high/low, swing/structure level';
  const priceRef = setup.entry || (quote && posNum(quote.mid)) || (cleanBars(bars1m).slice(-1)[0] || {}).c || null;
  const levels = realLevelsContext({ price: priceRef, bars15, bars1h, bars4h, instrument: setup.instrument, roundSteps: setup.round_levels, setup: {
    side: setup.side, level_type: setup.level_type, level_label: setup.level_label,
    level_price: setup.level_price, premarket: setup.premarket, close_price: setup.entry,
  } });
  const sizingLine = isBtc
    ? 'Sizing for BTC-PERP is fixed in code: base order value = 25% of 50x equity, then lots cut to fit the room above the Vest hard floor; taker fee 0.0001 per side is included in the risk at stop; 1 lot = 1 BTC. risk_fraction is ignored for BTC-PERP; code computes lot size.'
    : 'risk_fraction is optional: a number from 0.1 to 1.0 (default 0.5 when missing, clamped by server) = the share of room to the Vest hard floor this trade should risk. Old replies without risk_fraction are accepted and use 0.5.';
  const request_block = buildEntryRequestBlock({ setup, levels, accountContext, quote, scorecard, lastDecisions, nowMs: now, isBtc, inst });
  const systemLines = [
    `You are the AI trade brain for the Vest ${instLabel} 5m bot on Account A${isBtc ? ' (BTC branch: NDX market is closed)' : ''}.`,
    ...traderAccountLines(accountContext),
    'You are a professional trader running Account A for the operator. Protect the Vest hard floor first: never risk more than the room to the floor; if room is 0 or less, do not trade. One position at a time. Never widen or remove a stop. Exit early when the setup breaks. Trail the stop or extend the target when room is there.',
    'ANSWER FROM THE BRAIN REQUEST BLOCK ALONE. That block is self-contained: branch, symbol, bar time, setup type and profile, entry, stop, target, R distance, ATR, stop distance, size in lots and USD, risk at stop, equity, floor, room, fee estimate, open position state, the last 10 decisions with outcomes and the AI scorecard. Read that block first and decide from it. Do not read repo files, do not run commands or tools, and do not wait for more data before answering: a request that waits too long expires into a skip.',
    'Use the AI scorecard in the block to set your strictness: when your recent skips missed more winners than losers, raise your bar for saying skip; when your recent takes lost more than won, raise your bar for saying take. The room to the Vest hard floor is the hard limit in every case.',
    'The brain is a Freebuff chat in this project. Answer using Freebuff\'s own model at the Max thinking level, set by the operator in the app. Do not switch model, do not lower the thinking level, do not call another API, and do not use web tools. Decide only from the data in this prompt.',
    'The rules engine is the setup scanner. It found one 5m setup and asks you a yes/no filter: may this live trade be taken? You never place orders; code validates your answer, sizes the trade and executes at most one bracket through the Vest page.',
    '',
    'STRICT OUTPUT: return ONLY one JSON object. No markdown, no code fences, no prose outside JSON. Exact keys:',
    '{"action":"take"|"skip","side":"long"|"short","entry":number|null,"stop":number,"target":number,"reason":string,"risk_fraction":number(optional)}',
    'risk_fraction is optional: a number from 0.1 to 1.0 (default 0.5 when missing, clamped by server) = the share of room to the Vest hard floor this trade should risk. Old replies without risk_fraction are accepted and use 0.5.',
    'For skip use stop 0 and target 0 (or valid numbers) and a clear reason. For take: side must match the setup side; entry may be null (use the setup entry) or a current price within 2% of the setup entry; long stop < entry < target, short stop > entry > target. No fixed R target: choose the target at the level most likely to hit.',
    `Pick the target at a real level from the real levels / candles in this prompt (${roundTxt}) that you believe price can hit. Do not invent a level not visible in the data.${isBtc ? ' Target tick step is 0.1.' : ''}`,
    `Rules you must respect: one live trade at a time on Account A; no trade limit; ${isBtc ? 'sizing is 25% of 50x equity cut to the room above the Vest hard floor, never more than the room;' : 'risk per trade is risk_fraction of the room to the Vest hard floor and never more than the room;'} code computes lot size, do not send lot; take longs and shorts; cut a loser early if the idea becomes invalid; let a winner reach a real level; never widen or remove the stop after entry.`,
    sizingLine,
    'If the picture is unclear, the spread is wide relative to recent candle range, the setup looks late/stale, or the setup is weak: answer action "skip" with the reason. A skip means no order.',
  ];
  const userLines = [
    `ENTRY FILTER REQUEST — answer now with one JSON object. Current UTC: ${iso(now)}.`,
    '',
    '===== BRAIN REQUEST BLOCK (self-contained — answer from this block alone) =====',
    JSON.stringify(request_block, null, 2),
    '',
    '===== SETUP FROM RULES ENGINE =====',
    JSON.stringify(setup, null, 2),
    '',
    '===== REAL LEVELS / HIGHER TIMEFRAME CONTEXT =====',
    JSON.stringify(levels, null, 2),
    '',
    '===== ACCOUNT / RISK CONTEXT =====',
    JSON.stringify(accountContext || {}, null, 2),
    '',
    '===== LIVE QUOTE =====',
    JSON.stringify(quote || { available: false, reason: 'no fresh quote captured' }, null, 2),
    '',
    candleLines(bars1m, 'RECENT 1m CANDLES', 30),
    '',
    candleLines(bars5, 'RECENT 5m CANDLES', 30),
    '',
    candleLines(bars15, 'RECENT 15m CANDLES', 24),
    '',
    candleLines(bars1h, 'RECENT 1h CANDLES', 24),
    '',
    candleLines(bars4h, 'RECENT 4h CANDLES', 12),
    '',
    '===== TRADING RULES (data/rules.md) =====',
    String(rulesText || '').slice(0, 12000),
    '',
    'REMINDER: you can answer from the BRAIN REQUEST BLOCK alone. Exact keys action, side, entry, stop, target, reason, plus optional risk_fraction (0.1-1.0; default 0.5). Return ONLY the JSON object now.',
  ];
  const system_prompt = systemLines.join('\n');
  const user_prompt = userLines.join('\n');
  return {
    version: BRAIN_VERSION,
    kind: 'entry',
    setup,
    levels_context: levels,
    request_block,
    reply_shape: ENTRY_REPLY_SHAPE,
    system_prompt,
    user_prompt,
    prompt_text: system_prompt + '\n\n===== USER MESSAGE =====\n' + user_prompt,
  };
}

/* Allowed actions + strict output block for a manage prompt. A milestone
 * prompt (R milestone check at +0.50R / +1R) lists the five milestone actions;
 * a normal 5-minute check keeps the four original manage actions. */
function manageActionLines({ isBtc, milestone, roundTxt }) {
  const ms = milestone && typeof milestone === 'object' && milestone.milestone_key ? milestone : null;
  const strict = [
    'STRICT OUTPUT: return ONLY one JSON object. No markdown, no code fences, no prose outside JSON. Exact keys:',
    ms
      ? '{"action":"hold"|"move_stop_breakeven"|"trail_stop"|"take_profit_early"|"close","target":number|null,"stop":number|null,"reason":string}'
      : '{"action":"hold"|"exit"|"move_target"|"trail_stop","target":number|null,"stop":number|null,"reason":string}',
    'Unused price fields must be null.',
  ];
  if (ms) {
    return strict.concat([
      'R MILESTONE CHECK: the trade reached +' + ms.milestone_key + 'R. In addition to the 5-minute check, answer now with ONE of: hold, move_stop_breakeven (move stop to breakeven), trail_stop (trail), take_profit_early, close.',
      'hold: keep the bracket unchanged.',
      'move_stop_breakeven: move the Vest stop to the entry price (breakeven). stop and target must be null. Only valid when breakeven is tighter than the current stop and on the protective side of price.',
      'trail_stop: stop = new Vest stop price, strictly tighter than the current stop (long: higher, short: lower) and on the protective side of the current price. NEVER widen and NEVER remove the Vest stop. target must be null. Failed stop edits are limited to 2.',
      'take_profit_early: close ONLY this bot trade at market now to bank the gain; stop and target must be null.',
      'close: close ONLY this bot trade at market; stop and target must be null.',
    ]);
  }
  return strict.concat([
    'hold: keep the bracket unchanged.',
    'exit: close ONLY this bot trade at market when the idea is invalid or the risk/reward is gone. Cut a loser early when the idea is invalid.',
    'move_target: target = new take-profit price at a real level (' + roundTxt + ') on the profit side of the current price; target moves are limited to 2 and failed edits to 2. No fixed R target; the target is the level most likely to hit. Let a winner reach a real level.' + (isBtc ? ' Snap targets/stops to the 0.1 tick.' : ''),
    'trail_stop: stop = new Vest stop price, strictly tighter than the current stop (long: higher, short: lower) and on the protective side of the current price. NEVER widen and NEVER remove the Vest stop. Failed stop edits are limited to 2.',
  ]);
}

export function buildManagePrompt({ openTrade, management, accountContext, quote, bars1m, bars5, bars15, bars1h, bars4h, rulesText, nowMs, price, inst, scorecard, lastDecisions, setupInfo, milestone }) {
  const now = num(nowMs) !== null ? Number(nowMs) : Date.now();
  const ot = openTrade && typeof openTrade === 'object' ? openTrade : {};
  const ms = milestone && typeof milestone === 'object' && milestone.milestone_key ? milestone : null;
  const otInstrument = String((inst && inst.id) || ot.instrument || '').toLowerCase();
  const isBtc = otInstrument === 'btc' || String(ot.data_symbol || '').toUpperCase().includes('BTC');
  const instLabel = isBtc ? 'BTC-PERP' : 'NAS100-PERP';
  const tick = isBtc ? 0.1 : 0.25;
  const roundTxt = isBtc ? 'round 500/1000, session high/low (prior UTC day), swing/structure' : 'round 25/50/100, day or prior-day high/low, swing/structure';
  const mg = management && typeof management === 'object' ? management : {};
  const isSimB = !!(accountContext && typeof accountContext === 'object' && (accountContext.simB === true || accountContext.route === 'simB'));
  const acctWord = isSimB ? 'Account B sim route' : 'Account A';
  const side = ot.side === 'short' ? 'short' : 'long';
  const entry = posNum(ot.entry_price !== undefined ? ot.entry_price : ot.entry);
  const stop = posNum(ot.stop);
  const target = posNum(ot.target);
  const priceNow = posNum(price) || (quote && posNum(quote.mid)) || (cleanBars(bars1m).slice(-1)[0] || {}).c || null;
  const riskDist = entry !== null && stop !== null ? Math.abs(entry - stop) : null;
  const profitPts = entry !== null && priceNow !== null ? (side === 'long' ? priceNow - entry : entry - priceNow) : null;
  const profitR = profitPts !== null && riskDist > 0 ? Math.round((profitPts / riskDist) * 100) / 100 : null;
  const trade = {
    journal_id: ot.journal_id || null,
    paper_call_id: ot.paper_call_id || null,
    account: isSimB ? '1002' : '1001',
    ...(isSimB ? { route: 'simB', simB: true, account_label: 'Vest Account B (sim route, $990 floor)' } : {}),
    instrument: isBtc ? 'btc' : 'ndx',
    symbol: ot.data_symbol || ot.symbol || instLabel,
    side,
    lots: num(ot.lots !== undefined ? ot.lots : ot.lot),
    entry_price: entry,
    entry_price_source: ot.entry_price_source || null,
    stop,
    target,
    bracket: 'stop-loss and take-profit are attached on the Vest ticket',
    planned_risk_usd: num(ot.planned_risk_usd),
    opened_at: ot.opened_at || null,
    reason: ot.reason || null,
    current_price: priceNow,
    profit_points: profitPts !== null ? round6(profitPts) : null,
    profit_r: profitR,
    risk_distance_points: riskDist !== null ? round6(riskDist) : null,
  };
  const management_ctx = {
    version: mg.version || null,
    setup_level: mg.setup_level !== undefined ? mg.setup_level : null,
    setup_type: mg.setup_type || null,
    original_stop: mg.original_stop !== undefined ? mg.original_stop : stop,
    original_target: mg.original_target !== undefined ? mg.original_target : target,
    target_source: mg.target_source || null,
    trail_exit_level: mg.trail_exit_level !== undefined ? mg.trail_exit_level : null,
    extensions: Number(mg.extensions) || 0,
    failed_extensions: Number(mg.failed_extensions) || 0,
    stop_trails: Number(mg.stop_trails) || 0,
    failed_stop_trails: Number(mg.failed_stop_trails) || 0,
    rules: {
      max_target_extensions: 2,
      max_failed_extensions: 2,
      max_failed_stop_trails: 2,
    },
    recent_history: (Array.isArray(mg.history) ? mg.history : []).slice(-5),
  };
  const levels = realLevelsContext({ price: priceNow, bars15, bars1h, bars4h, instrument: isBtc ? 'btc' : 'ndx', roundSteps: isBtc ? [500, 1000] : [25, 50, 100], setup: {
    side,
    level_type: mg.setup_type || null,
    level_price: mg.setup_level !== undefined ? mg.setup_level : null,
    close_price: entry,
  } });
  const request_block = buildManageRequestBlock({ trade, management: management_ctx, accountContext, setupInfo, scorecard, lastDecisions, nowMs: now, isBtc, inst });
  const systemLines = [
    `You are the AI trade brain managing ONE open bot trade on Vest Account ${isSimB ? 'B (sim route, $990 floor)' : 'A'} (${instLabel}).`,
    `Instrument: ${instLabel}${isBtc ? ' (BTC branch, NDX market closed)' : ''}. Price tick for TP/SL edits: ${tick}.`,
    ...traderAccountLines(accountContext),
    `You are a professional trader running ${acctWord} for the operator. Protect the Vest hard floor first: never risk more than the room to the floor. One position at a time. Never widen or remove a stop. Exit early when the setup breaks. Trail the stop or extend the target when room is there.`,
    ...(isSimB ? ['Sim B route rule: this is a sim trade on Account B only; Account A is not touched. Close or take_profit_early only with a named cause (the setup idea broke, a key level failed, or the milestone target is reached). No time-based close and never close just because the trade is in profit.'] : []),
    'ANSWER FROM THE BRAIN REQUEST BLOCK ALONE. That block is self-contained: branch, symbol, bar time, setup type and profile, entry, stop, target, R distance, ATR, stop distance, size in lots and USD, risk at stop, equity, floor, room, fee estimate, open position state, the last 10 decisions with outcomes and the AI scorecard. Read that block first and decide from it. Do not read repo files, do not run commands or tools, and do not wait for more data before answering: a request that waits too long expires and the bracket stays with the rules fallback.',
    'Use the AI scorecard in the block to set your strictness: when your recent skips missed more winners than losers, raise your bar for saying skip; when your recent takes lost more than won, raise your bar for saying take. The room to the Vest hard floor is the hard limit in every case.',
    'The brain is a Freebuff chat in this project. Answer using Freebuff\'s own model at the Max thinking level, set by the operator in the app. Do not switch model, do not lower the thinking level, do not call another API, and do not use web tools. Decide only from the data in this prompt.',
    'You never place orders; code validates your answer and uses the existing Vest page paths (close own position at market, move take-profit, or tighten stop-loss).',
    '',
    ...manageActionLines({ isBtc, milestone: ms, roundTxt }),
    `Rules you must respect: one trade at a time on ${acctWord}; entry sizing is already set and stays unchanged; never widen or remove the stop; exit early if the setup idea is invalid; let a winner reach a real level.`,
    'Your reason must state what you see in the candles/levels and why you chose the action.',
    isSimB
      ? 'If you are not sure: action "hold" with the reason. If the reply is late or malformed, the bracket stays unchanged; sim B makes no automatic change.'
      : 'If you are not sure: action "hold" with the reason. If the reply is late or malformed, the bracket stays unchanged and the bot\'s fallback rules manage the trade.',
  ];
  const userLines = [
    `TRADE MANAGEMENT REQUEST — answer now with one JSON object. Current UTC: ${iso(now)}.`,
    '',
    ...(ms ? ['===== R MILESTONE CHECK (+' + ms.milestone_key + 'R) =====', JSON.stringify(ms, null, 2), ''] : []),
    '===== BRAIN REQUEST BLOCK (self-contained — answer from this block alone) =====',
    JSON.stringify(request_block, null, 2),
    '',
    '===== OPEN TRADE AND BRACKET =====',
    JSON.stringify(trade, null, 2),
    '',
    '===== MANAGEMENT STATE =====',
    JSON.stringify(management_ctx, null, 2),
    '',
    '===== REAL LEVELS / HIGHER TIMEFRAME CONTEXT =====',
    JSON.stringify(levels, null, 2),
    '',
    '===== ACCOUNT / RISK CONTEXT =====',
    JSON.stringify(accountContext || {}, null, 2),
    '',
    '===== LIVE QUOTE =====',
    JSON.stringify(quote || { available: false, reason: 'no fresh quote captured' }, null, 2),
    '',
    candleLines(bars1m, 'RECENT 1m CANDLES', 30),
    '',
    candleLines(bars5, 'RECENT 5m CANDLES', 24),
    '',
    candleLines(bars15, 'RECENT 15m CANDLES', 16),
    '',
    candleLines(bars1h, 'RECENT 1h CANDLES', 24),
    '',
    candleLines(bars4h, 'RECENT 4h CANDLES', 12),
    '',
    '===== TRADING RULES (data/rules.md) =====',
    String(rulesText || '').slice(0, 12000),
    '',
    'REMINDER: you can answer from the BRAIN REQUEST BLOCK alone. Exact keys action, target, stop, reason. Return ONLY the JSON object now.',
  ];
  const system_prompt = systemLines.join('\n');
  const user_prompt = userLines.join('\n');
  return {
    version: BRAIN_VERSION,
    kind: 'manage',
    trade,
    management: management_ctx,
    levels_context: levels,
    request_block,
    milestone: ms,
    reply_shape: ms ? MILESTONE_REPLY_SHAPE : MANAGE_REPLY_SHAPE,
    system_prompt,
    user_prompt,
    prompt_text: system_prompt + '\n\n===== USER MESSAGE =====\n' + user_prompt,
  };
}

function parseStrictKeys(raw, requiredKeys, optionalKeys) {
  const parsed = Risk.parseStrictJson(raw);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  const v = parsed.value;
  const keys = Object.keys(v);
  const allowed = requiredKeys.concat(Array.isArray(optionalKeys) ? optionalKeys : []);
  const errors = [];
  for (const k of requiredKeys) if (!Object.prototype.hasOwnProperty.call(v, k)) errors.push('missing key: ' + k);
  for (const k of keys) if (!allowed.includes(k)) errors.push('unexpected key: ' + k);
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: v, errors: [] };
}

function validReason(v, errors) {
  if (typeof v.reason !== 'string' || !v.reason.trim()) errors.push('reason must be a non-empty string');
  else if (v.reason.length > 2000) errors.push('reason is too long');
}

export function validateEntryReply(raw, ctx) {
  const c = ctx || {};
  const out = { valid: false, errors: [], action: 'skip', decision: null };
  const parsed = parseStrictKeys(raw, ENTRY_REPLY_KEYS, ENTRY_OPTIONAL_KEYS);
  if (!parsed.ok) { out.errors = parsed.errors; return out; }
  const v = parsed.value;
  const errors = [];
  if (!ENTRY_ACTIONS.includes(v.action)) errors.push('action must be take or skip');
  if (v.side !== 'long' && v.side !== 'short') errors.push('side must be long or short');
  if (v.entry !== null && !(typeof v.entry === 'number' && Number.isFinite(v.entry) && v.entry > 0)) errors.push('entry must be null or a positive number');
  if (!(typeof v.stop === 'number' && Number.isFinite(v.stop))) errors.push('stop must be a finite number');
  if (!(typeof v.target === 'number' && Number.isFinite(v.target))) errors.push('target must be a finite number');
  validReason(v, errors);
  let riskFraction = Risk.RISK_FRACTION_DEFAULT;
  const hasRiskFraction = Object.prototype.hasOwnProperty.call(v, 'risk_fraction') && v.risk_fraction !== null && v.risk_fraction !== undefined;
  if (hasRiskFraction) {
    const rfRaw = v.risk_fraction;
    const rfNum = Number(rfRaw);
    if ((typeof rfRaw !== 'number' && typeof rfRaw !== 'string') || !Number.isFinite(rfNum)) {
      errors.push('risk_fraction must be a number from 0.1 to 1.0');
    } else {
      riskFraction = Risk.clampRiskFraction(rfNum);
    }
  }
  if (errors.length) { out.errors = errors; return out; }
  if (v.action === 'skip') {
    if (v.stop < 0 || v.target < 0) { out.errors = ['skip stop/target cannot be negative']; return out; }
    out.valid = true;
    out.action = 'skip';
    out.decision = {
      action: 'skip', side: v.side, entry: v.entry, stop: v.stop, target: v.target, lot: 0,
      risk_fraction: riskFraction, risk_fraction_defaulted: !hasRiskFraction,
      reason: v.reason.trim(), validation_valid: true,
    };
    return out;
  }
  // take
  const setupSide = c.setupSide === 'short' ? 'short' : 'long';
  if (v.side !== setupSide) errors.push('side must match the setup side (' + setupSide + ')');
  const setupEntry = posNum(c.setupEntry);
  if (setupEntry === null) errors.push('setup entry is missing');
  const entryUsed = v.entry !== null ? Number(v.entry) : setupEntry;
  if (!(entryUsed > 0)) errors.push('entry is invalid');
  else if (setupEntry !== null && Math.abs(entryUsed - setupEntry) > setupEntry * 0.02 + 1e-9) {
    errors.push('entry is too far from the setup entry (limit 2%)');
  }
  if (!(v.stop > 0)) errors.push('stop must be positive for a take');
  if (!(v.target > 0)) errors.push('target must be positive for a take');
  const roomUsd = num(c.roomUsd);
  if (roomUsd !== null && !(roomUsd > 0)) errors.push('no room to the Vest hard floor (equity - floor <= 0); no new trade');
  if (errors.length) { out.errors = errors; return out; }
  if (roomUsd === null) { out.errors = ['room to the Vest hard floor is missing']; return out; }
  const isBtc = String(c.instrument || '').toLowerCase() === 'btc';
  const tick = posNum(c.tickSize) !== null ? Number(c.tickSize) : (isBtc ? 0.1 : Risk.TPSL_TICK);
  const riskBudgetUsd = round6(roomUsd * riskFraction);
  const rounded = Risk.roundTpslLevels(v.side, v.stop, v.target, tick);
  const hardFloorUsd = posNum(c.hardFloorUsd) !== null ? Number(c.hardFloorUsd) : (posNum(c.equityUsd) !== null ? Number(c.equityUsd) - roomUsd : null);
  const sizing = isBtc
    ? (hardFloorUsd !== null && hardFloorUsd > 0
      ? Risk.sizeBtcOrder({ equity: c.equityUsd, floorEquity: hardFloorUsd, entryPrice: entryUsed, stopPrice: rounded.stop })
      : { ok: false, reason: 'BTC sizing needs equity and hard floor' })
    : Risk.sizeFixedRisk({
      riskUsd: riskBudgetUsd,
      entryPrice: entryUsed,
      stopPrice: rounded.stop,
      equity: c.equityUsd,
      roomUsd,
    });
  if (!sizing.ok) errors.push('sizing rejected: ' + (sizing.reason || 'cannot size trade'));
  const lot = sizing.ok ? sizing.lots : 0;
  if (sizing.ok) {
    const strict = JSON.stringify({
      action: 'trade', side: v.side, entry_type: 'market', entry: null,
      stop: rounded.stop, target: rounded.target, lot, reason: v.reason.trim(),
    });
    const vd = Risk.validateDecision(strict, { referencePrice: entryUsed, nowMs: c.nowMs !== undefined ? c.nowMs : Date.now(), noRewardRiskRange: true });
    if (!vd.valid) errors.push(...(vd.errors || ['invalid levels']));
  }
  if (errors.length) { out.errors = errors; return out; }
  const riskDist = Math.abs(entryUsed - rounded.stop);
  const rewardDist = Math.abs(rounded.target - entryUsed);
  out.valid = true;
  out.action = 'take';
  out.decision = {
    action: 'take',
    side: v.side,
    entry: round6(entryUsed),
    entry_was_null: v.entry === null,
    stop: rounded.stop,
    target: rounded.target,
    raw_stop: v.stop,
    raw_target: v.target,
    lot,
    planned_r: riskDist > 0 ? Math.round((rewardDist / riskDist) * 100) / 100 : null,
    risk_fraction: riskFraction,
    risk_fraction_defaulted: !hasRiskFraction,
    risk_budget_usd: riskBudgetUsd,
    room_usd: roomUsd,
    hard_floor_usd: num(c.hardFloorUsd),
    sizing: {
      ok: true, lots: sizing.lots, risk_at_stop_usd: sizing.riskAtStopUsd, order_value_usd: sizing.orderValueUsd,
      margin_usd: sizing.marginUsd, stop_distance_points: sizing.stopDistancePoints, room_usd: sizing.roomUsd,
      room_left_usd: sizing.roomLeftAfterStopUsd, slider_percent: sizing.sliderPercent || null,
      risk_fraction: isBtc ? null : riskFraction, risk_budget_usd: isBtc ? null : riskBudgetUsd,
      size_rule: isBtc ? 'btc_power_25_percent_room_cut' : 'room_fraction',
      taker_fee_rate: isBtc ? Risk.BTC_TAKER_FEE_RATE : null,
      fees_round_trip_usd: isBtc && sizing.feesRoundTripUsd !== undefined ? sizing.feesRoundTripUsd : null,
      lot_value_usd: isBtc && sizing.lotValueUsd !== undefined ? sizing.lotValueUsd : null,
    },
    reason: v.reason.trim(),
    validation_valid: true,
  };
  return out;
}

export function validateManageReply(raw, ctx) {
  const c = ctx || {};
  const milestoneMode = c.milestone === true || (c.milestoneLevel !== undefined && c.milestoneLevel !== null && c.milestoneLevel !== false);
  const milestoneKey = milestoneMode && c.milestoneLevel !== undefined && c.milestoneLevel !== null ? String(c.milestoneLevel) : null;
  const out = { valid: false, errors: [], action: 'hold', decision: null };
  const parsed = parseStrictKeys(raw, MANAGE_REPLY_KEYS, []);
  if (!parsed.ok) { out.errors = parsed.errors; return out; }
  const v = parsed.value;
  const errors = [];
  let actionIn = v.action;
  if (milestoneMode && Object.prototype.hasOwnProperty.call(MILESTONE_ACTION_ALIASES, actionIn)) actionIn = MILESTONE_ACTION_ALIASES[actionIn];
  const allowedActions = milestoneMode ? MILESTONE_ACTIONS : MANAGE_ACTIONS;
  if (!allowedActions.includes(actionIn)) errors.push('action must be ' + (milestoneMode ? 'hold, move_stop_breakeven, trail_stop, take_profit_early or close' : 'hold, exit, move_target or trail_stop'));
  if (v.target !== null && !(typeof v.target === 'number' && Number.isFinite(v.target) && v.target > 0)) errors.push('target must be null or a positive number');
  if (v.stop !== null && !(typeof v.stop === 'number' && Number.isFinite(v.stop) && v.stop > 0)) errors.push('stop must be null or a positive number');
  validReason(v, errors);
  if (errors.length) { out.errors = errors; return out; }
  const side = c.side === 'short' ? 'short' : 'long';
  const tick = posNum(c.tickSize) !== null ? Number(c.tickSize) : (String(c.instrument || '').toLowerCase() === 'btc' ? 0.1 : Risk.TPSL_TICK);
  const price = posNum(c.price);
  const curStop = posNum(c.stop);
  const curTarget = posNum(c.target);
  const isMilestoneExit = milestoneMode && (actionIn === 'take_profit_early' || actionIn === 'close');
  if (actionIn === 'hold' || actionIn === 'exit' || isMilestoneExit) {
    if (v.target !== null || v.stop !== null) { out.errors = [actionIn + ' must have target null and stop null']; return out; }
    const mapped = actionIn === 'hold' ? 'hold' : 'exit';
    out.valid = true;
    out.action = mapped;
    out.decision = { action: mapped, target: null, stop: null, reason: v.reason.trim(), validation_valid: true };
    if (milestoneMode) {
      out.decision.milestone_action = actionIn;
      out.decision.milestone = milestoneKey;
    }
    return out;
  }
  if (milestoneMode && actionIn === 'move_stop_breakeven') {
    if (v.target !== null) errors.push('move_stop_breakeven must have target null');
    if (v.stop !== null) errors.push('move_stop_breakeven must have stop null (the stop moves to the entry price)');
    const entry = posNum(c.entry);
    if (entry === null) errors.push('entry price missing');
    if (curStop === null) errors.push('current stop missing');
    if (price === null) errors.push('current price missing');
    if (errors.length) { out.errors = errors; return out; }
    const be = round6(Math.round(entry / tick) * tick);
    if (side === 'long') {
      if (!(be > curStop + 1e-9)) errors.push('breakeven stop ' + be + ' is not tighter than the current stop ' + curStop + ' (the stop is already at or beyond entry)');
      if (!(be < price - 1e-9)) errors.push('breakeven stop ' + be + ' must stay below the current price ' + price);
    } else {
      if (!(be < curStop - 1e-9)) errors.push('breakeven stop ' + be + ' is not tighter than the current stop ' + curStop + ' (the stop is already at or beyond entry)');
      if (!(be > price + 1e-9)) errors.push('breakeven stop ' + be + ' must stay above the current price ' + price);
    }
    if (errors.length) { out.errors = errors; return out; }
    out.valid = true;
    out.action = 'trail_stop';
    out.decision = { action: 'trail_stop', target: null, stop: be, previous_stop: curStop, breakeven: true, milestone_action: 'move_stop_breakeven', milestone: milestoneKey, reason: v.reason.trim(), validation_valid: true };
    return out;
  }
  if (actionIn === 'move_target') {
    if (v.stop !== null) errors.push('move_target must have stop null (never change the stop on a target move)');
    if (!(v.target > 0)) errors.push('move_target requires a positive target price');
    if (price === null) errors.push('current price missing');
    if (curTarget === null) errors.push('current target missing');
    if (Number(c.extensions) >= Number(c.maxExtensions !== undefined ? c.maxExtensions : 2)) errors.push('target extension limit reached (max ' + (c.maxExtensions !== undefined ? c.maxExtensions : 2) + ')');
    if (Number(c.failedExtensions) >= Number(c.maxFailedExtensions !== undefined ? c.maxFailedExtensions : 2)) errors.push('failed target edit limit reached (max ' + (c.maxFailedExtensions !== undefined ? c.maxFailedExtensions : 2) + ')');
    if (errors.length) { out.errors = errors; return out; }
    const rounded = Risk.roundTpslLevels(side, curStop || v.target, v.target, tick).target;
    if (side === 'long' && !(rounded > price + tick * 0.96)) errors.push('long target must be above current price ' + price + ' by more than one tick');
    if (side === 'short' && !(rounded < price - tick * 0.96)) errors.push('short target must be below current price ' + price + ' by more than one tick');
    if (curTarget !== null && Math.abs(rounded - curTarget) < 1e-9) errors.push('new target equals current target');
    const dist = price !== null ? Math.abs(rounded - price) : null;
    if (dist !== null && price !== null && dist > price * 0.10 + 1e-9) errors.push('target is over 10% from current price (out of range)');
    if (errors.length) { out.errors = errors; return out; }
    out.valid = true;
    out.action = 'move_target';
    out.decision = { action: 'move_target', target: rounded, stop: null, previous_target: curTarget, reason: v.reason.trim(), validation_valid: true };
    return out;
  }
  // trail_stop
  if (v.target !== null) errors.push('trail_stop must have target null');
  if (!(v.stop > 0)) errors.push('trail_stop requires a positive stop price (never remove the stop)');
  if (curStop === null) errors.push('current stop missing');
  if (price === null) errors.push('current price missing');
  if (Number(c.failedStopTrails) >= Number(c.maxFailedEdits !== undefined ? c.maxFailedEdits : 2)) errors.push('failed stop edit limit reached (max ' + (c.maxFailedEdits !== undefined ? c.maxFailedEdits : 2) + ')');
  if (errors.length) { out.errors = errors; return out; }
  const rounded = Risk.roundTpslLevels(side, v.stop, curTarget || curStop, tick).stop;
  if (side === 'long') {
    if (!(rounded > curStop + 1e-9)) errors.push('long trail_stop must be strictly tighter than the current stop ' + curStop + ' (never widen the stop)');
    if (!(rounded < price - 1e-9)) errors.push('long trail_stop must stay below the current price ' + price);
  } else {
    if (!(rounded < curStop - 1e-9)) errors.push('short trail_stop must be strictly tighter than the current stop ' + curStop + ' (never widen the stop)');
    if (!(rounded > price + 1e-9)) errors.push('short trail_stop must stay above the current price ' + price);
  }
  if (errors.length) { out.errors = errors; return out; }
  out.valid = true;
  out.action = 'trail_stop';
      out.decision = { action: 'trail_stop', target: null, stop: rounded, previous_stop: curStop, reason: v.reason.trim(), validation_valid: true };
  if (milestoneMode) {
    out.decision.milestone_action = actionIn;
    out.decision.milestone = milestoneKey;
  }
  return out;
}

export function brainConstants() {
  return {
    version: BRAIN_VERSION,
    online_window_ms: BRAIN_ONLINE_WINDOW_MS,
    entry_timeout_ms_default: AI_ENTRY_TIMEOUT_MS_DEFAULT,
    manage_timeout_ms_default: AI_MANAGE_TIMEOUT_MS_DEFAULT,
    entry_timeout_ms_min: AI_ENTRY_TIMEOUT_MS_MIN,
    entry_timeout_ms_max: AI_ENTRY_TIMEOUT_MS_MAX,
    manage_timeout_ms_min: AI_MANAGE_TIMEOUT_MS_MIN,
    manage_timeout_ms_max: AI_MANAGE_TIMEOUT_MS_MAX,
    request_block_version: BRAIN_REQUEST_BLOCK_VERSION,
    scorecard_recent: BRAIN_SCORECARD_RECENT,
    last_decisions: BRAIN_LAST_DECISIONS,
    min_target_r: MIN_TARGET_R,
    ai_entry_max_drift_r: AI_ENTRY_MAX_DRIFT_R,
    entry_reply_shape: ENTRY_REPLY_SHAPE,
    manage_reply_shape: MANAGE_REPLY_SHAPE,
    milestone_actions: MILESTONE_ACTIONS,
    milestone_levels: MILESTONE_LEVELS,
    milestone_reply_shape: MILESTONE_REPLY_SHAPE,
  };
}
