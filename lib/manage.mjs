/*
 * Trade management for open 5m-engine trades (paper calls + live Account A).
 *
 * the operator 2026-12-23: the bot can manage the trade once it is in it. On every
 * 5-minute decision cycle (and only while a bot trade is open) the open trade
 * is re-checked against the closed 5-minute bars and the fresh quote:
 *
 *   1. exit          - the setup that opened the trade is no longer valid:
 *                      the last closed 5m bar closed through the setup level
 *                      against the trade, OR the 5m bias turned against the
 *                      trade and the last closed 5m bar closed in loss.
 *                      Close at market (own position only, never Flatten All).
 *   2. move_target   - price is near the current target and the market still
 *                      supports more (5m trend agrees + last closed bar closed
 *                      in favor): move the take-profit farther to the next real
 *                      round level, only when that level is realistic (within
 *                      2x the original target distance from entry and within
 *                      3x ATR of the current price). Never move to a level
 *                      without that support.
 *   3. trail_target  - trailing protection (profit lock): only after the trade
 *                      reached +1R in price AND the 5m trend still agrees with
 *                      the side. The exit level sits behind real structure
 *                      (low/high of the last 3 closed 5m bars +/- 0.1x ATR),
 *                      locks at least 0.25x ATR beyond entry, stays on the
 *                      protective side of price, and only ratchets in the
 *                      trade's favor. The Vest stop is never removed; trailing
 *                      is a bot exit level (market close) while the Vest stop
 *                      stays attached at all times.
 *
 * All rules are conditional (not blanket trailing): earlier MNQ research
 * (analysis/geometry-repair-report.md) showed that blanket break-even and
 * blanket trailing at +1R lowered profit, so trailing is gated on +1R AND
 * trend agreement, and target extension is gated on trend + structure + a
 * realistic next level.
 *
 * Every decision carries what it saw (saw), what it changed (changed) and why
 * (reason / reason_code). The server writes these to the journal / paper
 * ledger and executions.jsonl the same way other decisions are logged.
 *
 * Pure functions only: no I/O, no orders, no Vest calls.
 */
import { createRequire } from 'node:module';
import { closed5mFrom1m, atr14, buildAutoReview } from './paper.mjs';

const require = createRequire(import.meta.url);
const Risk = require('../brokers/vest/extension/lib/risk.js');

export const MANAGE_VERSION = 'trade_manage_v1';
export const MANAGE_RULES = Object.freeze({
  round_step: 100,                   // next "real" level = next round-100 in the trade direction
  target_near_atr: 0.25,             // price within 0.25 x ATR of the target = near the target
  extend_max_target_multiple: 2.0,   // new target distance from entry <= 2x original target distance
  extend_max_atr_from_price: 3.0,    // next level within 3 x ATR of the current price
  max_target_extensions: 2,          // at most 2 target moves per trade
  max_failed_extensions: 2,          // stop asking after 2 failed target moves
  trail_arm_r: 1.0,                  // trailing only after the trade reached +1R in price
  trail_structure_bars: 3,           // last 3 closed 5m bars define the structure level
  trail_buffer_atr: 0.1,             // trail sits 0.1 x ATR behind structure
  min_profit_lock_atr: 0.25,         // trail must lock at least 0.25 x ATR beyond entry
  min_trail_step_ticks: 1,           // a trail move must improve at least one 0.25 tick
  manage_request_ttl_ms: 60000,      // pending live manage request drops after 60s without an answer
});

const BAR_MS_5 = 5 * 60000;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function pos(v) {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
}
function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}
function round6(n) {
  return Math.round(Number(n) * 1e6) / 1e6;
}
function iso(ms) {
  return new Date(ms).toISOString();
}
function tickUp(v, tick) {
  return Math.round(Risk.roundTickUp(v, tick) * 1e6) / 1e6;
}
function tickDown(v, tick) {
  return Math.round(Risk.roundTickDown(v, tick) * 1e6) / 1e6;
}

/* Next round-step level strictly beyond the current target in the trade
 * direction (long: above, short: below). */
export function nextRoundLevel(side, target, step) {
  const t = pos(target);
  const s = pos(step) || MANAGE_RULES.round_step;
  if (t === null) return null;
  if (side === 'short') return Math.round((Math.ceil(t / s - 1e-9) * s - s) * 1e6) / 1e6;
  return Math.round((Math.floor(t / s + 1e-9) * s + s) * 1e6) / 1e6;
}

/* 5m trend from closed 5m bars (same formula as paper.mjs marketContext). */
export function trendFromBars5(bars5) {
  const list = Array.isArray(bars5) ? bars5 : [];
  if (list.length < 13) return 'unknown';
  const last = list[list.length - 1];
  const atr = atr14(list);
  const ref = list[list.length - 13].c;
  const diff = last.c - ref;
  const threshold = Math.max(0.5, (atr || 0) * 0.25);
  return diff > threshold ? 'up' : diff < -threshold ? 'down' : 'flat';
}

/*
 * Evaluate the management rules for one open trade. Pure function.
 *
 * input: {
 *   side: 'long' | 'short', entry, stop, target,
 *   originalTarget?, setupLevel?, setupType?, atr?,
 *   bars5? (closed 5m bars ascending) | bars1m? (1m bars, converted),
 *   price? (fresh quote mid; falls back to the last closed 5m close),
 *   trend5m? (override), openedAtMs?, nowMs?,
 *   extensions?, failedExtensions?, trailExitLevel?
 * }
 * returns: {
 *   version, at_ms, at, side, action: 'hold'|'exit'|'move_target'|'trail_target',
 *   reason_code, reason, saw, changes: [ ... ]
 * }
 * Each change: { action, reason_code, reason, saw, ... (exit_price | new_target | new_exit_level) }
 * An exit change is the only change when the setup is invalid. Otherwise a
 * move_target and a trail_target change can both apply in the same cycle.
 */
export function evaluateTradeManagement(input) {
  const o = input || {};
  const nowMs = num(o.nowMs) !== null ? Number(o.nowMs) : Date.now();
  const side = o.side === 'short' ? 'short' : 'long';
  const entry = pos(o.entry);
  const stop = pos(o.stop);
  const target = pos(o.target);
  const origTarget = pos(o.originalTarget) !== null ? pos(o.originalTarget) : target;
  const setupLevel = pos(o.setupLevel);
  const openedAtMs = num(o.openedAtMs) !== null ? Number(o.openedAtMs) : 0;
  const extensions = num(o.extensions) !== null ? Number(o.extensions) : 0;
  const failedExtensions = num(o.failedExtensions) !== null ? Number(o.failedExtensions) : 0;
  const trailExitLevel = pos(o.trailExitLevel);
  const roundStep = pos(o.roundStep) !== null ? Number(o.roundStep) : MANAGE_RULES.round_step;
  const tickSize = pos(o.tickSize) !== null ? Number(o.tickSize) : Risk.TPSL_TICK;
  const bars5 = Array.isArray(o.bars5) && o.bars5.length
    ? o.bars5.map((b) => ({ t: Number(b.t), o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c) }))
      .filter((b) => Number.isFinite(b.t) && [b.o, b.h, b.l, b.c].every(Number.isFinite))
      .sort((a, b) => a.t - b.t)
    : (Array.isArray(o.bars1m) ? closed5mFrom1m(o.bars1m, nowMs) : []);
  const last = bars5.length ? bars5[bars5.length - 1] : null;
  const atr = pos(o.atr) !== null ? pos(o.atr) : (bars5.length >= 2 ? atr14(bars5) : null);
  const price = pos(o.price) !== null ? pos(o.price) : (last ? pos(last.c) : null);

  const result = {
    version: MANAGE_VERSION,
    at_ms: nowMs,
    at: iso(nowMs),
    side,
    action: 'hold',
    reason_code: 'no_change',
    reason: '',
    saw: null,
    changes: [],
  };
  if (entry === null || stop === null || target === null || !last || atr === null || price === null) {
    result.reason = 'not enough data to manage the trade (entry, stop, target, closed 5m bars with ATR and a price are needed)';
    return result;
  }
  const riskDist = Math.abs(entry - stop);
  if (!(riskDist > 0)) {
    result.reason = 'stop distance is zero';
    return result;
  }
  let trend = typeof o.trend5m === 'string' && o.trend5m ? o.trend5m : trendFromBars5(bars5);
  const agrees = (side === 'long' && trend === 'up') || (side === 'short' && trend === 'down');
  const against = (side === 'long' && trend === 'down') || (side === 'short' && trend === 'up');
  const profitPts = side === 'long' ? price - entry : entry - price;
  const profitR = round2(profitPts / riskDist);
  const reward = Math.abs(origTarget - entry);
  const barClosedAfterEntry = last.t + BAR_MS_5 > openedAtMs;
  const lastBarTxt = iso(last.t).slice(11, 16) + 'Z (close ' + iso(last.t + BAR_MS_5).slice(11, 16) + 'Z)';

  const saw = {
    price: round6(price),
    last_closed_bar_time: iso(last.t),
    last_closed_bar: { o: round6(last.o), h: round6(last.h), l: round6(last.l), c: round6(last.c) },
    setup_level: setupLevel,
    setup_type: o.setupType || null,
    trend_5m: trend,
    atr: round6(atr),
    entry,
    stop,
    target,
    original_target: origTarget,
    trail_exit_level: trailExitLevel,
    profit_points: round6(profitPts),
    profit_r: profitR,
    risk_distance_points: round6(riskDist),
    extensions,
    failed_extensions: failedExtensions,
    bar_closed_after_entry: barClosedAfterEntry,
  };
  result.saw = saw;

  const changes = [];
  const notes = [];

  // 1) Invalid setup -> exit at market. A management exit always has a cause.
  if (barClosedAfterEntry) {
    const levelFailed = setupLevel !== null && barClosedAfterEntry
      && ((side === 'long' && last.c < setupLevel) || (side === 'short' && last.c > setupLevel));
    const biasFailed = against && ((side === 'long' && last.c < entry) || (side === 'short' && last.c > entry));
    if (levelFailed) {
      changes.push({
        action: 'exit',
        reason_code: 'setup_level_failed',
        reason: 'setup level failed: last closed 5m bar ' + lastBarTxt + ' closed at ' + round6(last.c) + ', ' + (side === 'long' ? 'below' : 'above') + ' the setup level ' + setupLevel + ' that opened the ' + side + ' trade (entry ' + entry + ', stop ' + stop + ', ' + profitR + 'R at ' + round6(price) + ')',
        exit_price: round6(price),
        saw,
      });
    } else if (biasFailed) {
      changes.push({
        action: 'exit',
        reason_code: 'bias_turned_against',
        reason: 'bias turned against the ' + side + ': 5m trend is ' + trend + ' and last closed 5m bar ' + lastBarTxt + ' closed at ' + round6(last.c) + ' beyond the entry ' + entry + ' (trade in loss, ' + profitR + 'R at ' + round6(price) + ')',
        exit_price: round6(price),
        saw,
      });
    }
  }
  if (changes.length) {
    result.action = 'exit';
    result.reason_code = changes[0].reason_code;
    result.reason = changes[0].reason;
    result.changes = changes;
    return result;
  }

  // 2) Move the target farther: near the current target and the market still
  // supports more. Only to the next real round level, only when realistic.
  const nearDist = Math.max(tickSize, MANAGE_RULES.target_near_atr * atr);
  const nearTarget = side === 'long'
    ? (price < target && target - price <= nearDist)
    : (price > target && price - target <= nearDist);
  const barInFavor = side === 'long' ? last.c > last.o : last.c < last.o;
  if (nearTarget && agrees && barInFavor) {
    if (extensions >= MANAGE_RULES.max_target_extensions) {
      notes.push('target extension blocked: already moved ' + extensions + ' time(s) (max ' + MANAGE_RULES.max_target_extensions + ')');
    } else if (failedExtensions >= MANAGE_RULES.max_failed_extensions) {
      notes.push('target extension blocked: ' + failedExtensions + ' failed attempts (max ' + MANAGE_RULES.max_failed_extensions + ')');
    } else {
      const nextLevel = nextRoundLevel(side, target, roundStep);
      const distFromEntry = nextLevel !== null ? Math.abs(nextLevel - entry) : null;
      const distFromPrice = nextLevel !== null ? Math.abs(nextLevel - price) : null;
      const maxEntryDist = MANAGE_RULES.extend_max_target_multiple * reward;
      const maxAtrDist = MANAGE_RULES.extend_max_atr_from_price * atr;
      const realistic = nextLevel !== null && reward > 0
        && distFromEntry <= maxEntryDist + 1e-9
        && distFromPrice <= maxAtrDist + 1e-9;
      if (realistic) {
        changes.push({
          action: 'move_target',
          reason_code: 'target_next_level',
          reason: 'price ' + round6(price) + ' is ' + round2(Math.abs(target - price)) + ' pts from target ' + target + ' (within ' + round2(nearDist) + ' = ' + MANAGE_RULES.target_near_atr + 'x ATR ' + round2(atr) + '); 5m trend ' + trend + ' agrees with ' + side + ' and last closed 5m bar ' + lastBarTxt + ' closed in favor (' + round6(last.o) + ' -> ' + round6(last.c) + '); next real round-' + roundStep + ' level is ' + nextLevel + ' (' + round2(distFromEntry) + ' pts from entry <= ' + round2(maxEntryDist) + ' = ' + MANAGE_RULES.extend_max_target_multiple + 'x original target distance; ' + round2(distFromPrice) + ' pts from price <= ' + round2(maxAtrDist) + ' = ' + MANAGE_RULES.extend_max_atr_from_price + 'x ATR); stop stays ' + stop,
          new_target: nextLevel,
          previous_target: target,
          saw,
        });
      } else {
        notes.push('target not moved farther: next round-' + roundStep + ' level ' + nextLevel + ' is not realistic (' + (distFromEntry !== null ? round2(distFromEntry) : '?') + ' pts from entry vs max ' + round2(maxEntryDist) + ', ' + (distFromPrice !== null ? round2(distFromPrice) : '?') + ' pts from price vs max ' + round2(maxAtrDist) + ')');
      }
    }
  } else if (nearTarget && !agrees) {
    notes.push('target not moved farther: 5m trend ' + trend + ' does not agree with ' + side);
  } else if (nearTarget && !barInFavor) {
    notes.push('target not moved farther: last closed 5m bar did not close in favor');
  }

  // 3) Trailing take-profit (profit lock) behind real structure. Conditional:
  // only after +1R in price AND 5m trend agrees with the side. Ratchets only.
  if (profitR >= MANAGE_RULES.trail_arm_r && agrees) {
    const n = Math.min(MANAGE_RULES.trail_structure_bars, bars5.length);
    const recent = bars5.slice(-n);
    const buffer = MANAGE_RULES.trail_buffer_atr * atr;
    const raw = side === 'long'
      ? Math.min(...recent.map((b) => b.l)) - buffer
      : Math.max(...recent.map((b) => b.h)) + buffer;
    const rounded = side === 'long' ? tickDown(raw, tickSize) : tickUp(raw, tickSize);
    const lockOk = side === 'long'
      ? rounded >= entry + MANAGE_RULES.min_profit_lock_atr * atr - 1e-9
      : rounded <= entry - MANAGE_RULES.min_profit_lock_atr * atr + 1e-9;
    const sideOk = side === 'long' ? rounded < price : rounded > price;
    const prev = trailExitLevel !== null ? trailExitLevel : entry;
    const step = MANAGE_RULES.min_trail_step_ticks * tickSize;
    const ratchet = side === 'long' ? rounded >= prev + step - 1e-9 : rounded <= prev - step + 1e-9;
    if (lockOk && sideOk && ratchet) {
      changes.push({
        action: 'trail_target',
        reason_code: 'trail_profit_lock',
        reason: 'price ' + round6(price) + ' is ' + profitR + 'R in favor (>= ' + MANAGE_RULES.trail_arm_r + 'R) and 5m trend ' + trend + ' agrees with ' + side + '; structure = ' + (side === 'long' ? 'low' : 'high') + ' of the last ' + n + ' closed 5m bars ' + round6(side === 'long' ? Math.min(...recent.map((b) => b.l)) : Math.max(...recent.map((b) => b.h))) + ' ' + (side === 'long' ? 'minus' : 'plus') + ' ' + round2(buffer) + ' (' + MANAGE_RULES.trail_buffer_atr + 'x ATR); trailing exit level ' + rounded + ' locks ' + round2(Math.abs(rounded - entry)) + ' pts beyond entry (' + (trailExitLevel !== null ? 'previous ' + trailExitLevel : 'first trail') + '); Vest stop ' + stop + ' stays in place',
        new_exit_level: rounded,
        previous_exit_level: trailExitLevel,
        saw,
      });
    } else if (!lockOk) {
      notes.push('trail not moved: structure level ' + rounded + ' would not lock at least ' + round2(MANAGE_RULES.min_profit_lock_atr * atr) + ' pts beyond entry');
    } else if (!sideOk) {
      notes.push('trail not moved: structure level ' + rounded + ' is not on the protective side of price ' + round6(price));
    } else if (!ratchet) {
      notes.push('trail not moved: structure level ' + rounded + ' is not better than current trail ' + (trailExitLevel !== null ? trailExitLevel : 'entry ' + entry));
    }
  } else if (profitR >= MANAGE_RULES.trail_arm_r && !agrees) {
    notes.push('trail not moved: 5m trend ' + trend + ' does not agree with ' + side);
  }

  if (changes.length) {
    result.changes = changes;
    result.action = changes[0].action;
    result.reason_code = changes[0].reason_code;
    result.reason = changes[0].reason;
    return result;
  }
  result.reason_code = 'no_change';
  result.reason = 'no management action: ' + (notes.length ? notes.join('; ') + '; ' : '')
    + 'last close ' + round6(last.c) + (setupLevel !== null ? ' vs setup level ' + setupLevel + ' (held)' : '') + ', ' + profitR + 'R at ' + round6(price) + ', ' + round2(Math.abs(target - price)) + ' pts from target ' + target + ', 5m trend ' + trend;
  return result;
}

/* Create the paper-call management block (idempotent). */
function ensurePaperManage(call, nowMs) {
  const setup = call.alert || {};
  const block = call.manage && typeof call.manage === 'object' ? call.manage : null;
  if (block && block.version === MANAGE_VERSION) {
    if (!Array.isArray(block.history)) block.history = [];
    return { manage: block, created: false };
  }
  const fresh = {
    version: MANAGE_VERSION,
    started_at: iso(nowMs),
    original_stop: pos(call.stop),
    original_target: pos(call.target),
    setup_level: pos(setup.level_price),
    setup_type: setup.level_type || null,
    target: pos(call.target),
    target_source: 'initial',
    trail_exit_level: null,
    extensions: 0,
    failed_extensions: 0,
    checks: 0,
    last_check: null,
    history: [],
  };
  return { manage: fresh, created: true };
}

/*
 * Apply one management decision to a paper call (pure). Returns
 * { call: updated, changed: bool, write: bool, logs: [change records] }.
 * A managed exit closes the paper trade: score_status='scored', outcome and
 * r_multiple from the exit price, result.exit_reason='manage_<reason_code>',
 * result.managed=true, managed_exit={...} and a review entry.
 */
export function applyManagementToPaperCall(call, decision, nowMs) {
  const now = num(nowMs) !== null ? Number(nowMs) : Date.now();
  if (!call || typeof call !== 'object' || !decision || typeof decision !== 'object') {
    return { call, changed: false, write: false, logs: [] };
  }
  const c = { ...call };
  const en = ensurePaperManage(c, now);
  const m = { ...en.manage, history: Array.isArray(en.manage.history) ? en.manage.history.slice() : [] };
  c.manage = m;
  const prevCheck = m.last_check && typeof m.last_check === 'object' ? m.last_check : null;
  m.checks = (Number(m.checks) || 0) + 1;
  const changes = Array.isArray(decision.changes) ? decision.changes : [];
  const logs = [];
  let changed = false;
  let primary = null;
  const at = iso(now);

  const exitChange = changes.find((x) => x && x.action === 'exit');
  if (exitChange) {
    const side = c.side === 'short' ? 'short' : 'long';
    const entry = pos(c.entry);
    const stop = pos(c.stop);
    const riskDist = entry !== null && stop !== null ? Math.abs(entry - stop) : null;
    const exitPrice = pos(exitChange.exit_price) !== null ? pos(exitChange.exit_price)
      : (pos(decision.saw && decision.saw.price) !== null ? pos(decision.saw.price) : entry);
    const gross = entry !== null && exitPrice !== null ? (side === 'long' ? exitPrice - entry : entry - exitPrice) : null;
    const rRaw = gross !== null && riskDist > 0 ? gross / riskDist : null;
    const r = rRaw === null ? null : round2(rRaw);
    const outcome = r === null ? 'flat' : r > 0.001 ? 'win' : r < -0.001 ? 'loss' : 'flat';
    const lotV = pos(c.paper_lot);
    const riskUsdV = pos(c.risk_usd);
    const pnlUsd = gross !== null
      ? (lotV ? round6(gross * lotV) : (riskUsdV && rRaw !== null ? round6(rRaw * riskUsdV) : null))
      : null;
    const note = 'managed exit (' + exitChange.reason_code + '): ' + exitChange.reason;
    const historyEntry = {
      at, at_ms: now, scope: 'paper', action: 'exit', result: 'closed',
      reason_code: exitChange.reason_code, reason: exitChange.reason,
      saw: exitChange.saw || decision.saw || null,
      changed: {
        exit_price: exitPrice, r_multiple: r, outcome, entry, stop, target: c.target,
        trail_exit_level: m.trail_exit_level, planned_risk_usd: riskUsdV, pnl_usd: pnlUsd,
      },
    };
    m.history.push(historyEntry);
    c.score_status = 'scored';
    c.outcome = outcome;
    c.r_multiple = r;
    c.score_note = note;
    c.result = {
      outcome,
      r_multiple: r,
      exit_price: exitPrice,
      exit_at: at,
      exit_reason: 'manage_' + exitChange.reason_code,
      exit_reason_code: exitChange.reason_code,
      entry_price: entry,
      hit_bar_t: decision.saw && decision.saw.last_closed_bar_time ? Date.parse(decision.saw.last_closed_bar_time) : null,
      hit_at: decision.saw && decision.saw.last_closed_bar_time ? decision.saw.last_closed_bar_time : null,
      closed_at_ms: now,
      gross_points: gross !== null ? round6(gross) : null,
      risk_usd: riskUsdV,
      pnl_usd: pnlUsd,
      managed: true,
      note,
    };
    c.managed_exit = {
      version: MANAGE_VERSION, at, at_ms: now,
      reason_code: exitChange.reason_code, reason: exitChange.reason,
      exit_price: exitPrice, saw: exitChange.saw || decision.saw || null,
    };
    c.scored_at = at;
    c.review = buildAutoReview(c);
    logs.push(historyEntry);
    primary = historyEntry;
    changed = true;
  } else {
    for (const ch of changes) {
      if (!ch || typeof ch !== 'object') continue;
      if (ch.action === 'move_target') {
        const before = pos(c.target);
        const next = pos(ch.new_target);
        if (next === null || (before !== null && Math.abs(next - before) < 1e-9)) continue;
        c.target = next;
        m.target = next;
        m.target_source = 'managed_extend';
        m.extensions = (Number(m.extensions) || 0) + 1;
        const h = {
          at, at_ms: now, scope: 'paper', action: 'move_target', result: 'applied',
          reason_code: ch.reason_code, reason: ch.reason, saw: ch.saw || decision.saw || null,
          changed: { target_before: before, target_after: next, stop_unchanged: c.stop },
        };
        m.history.push(h);
        logs.push(h);
        if (!primary) primary = h;
        changed = true;
      } else if (ch.action === 'trail_target') {
        const before = pos(m.trail_exit_level);
        const next = pos(ch.new_exit_level);
        if (next === null || (before !== null && Math.abs(next - before) < 1e-9)) continue;
        m.trail_exit_level = next;
        const h = {
          at, at_ms: now, scope: 'paper', action: 'trail_target', result: 'applied',
          reason_code: ch.reason_code, reason: ch.reason, saw: ch.saw || decision.saw || null,
          changed: {
            trail_exit_level_before: before, trail_exit_level_after: next,
            stop_unchanged: c.stop, target_unchanged: c.target,
          },
        };
        m.history.push(h);
        logs.push(h);
        if (!primary) primary = h;
        changed = true;
      }
    }
  }

  m.last_check = {
    at, at_ms: now,
    action: primary ? primary.action : 'hold',
    reason_code: primary ? primary.reason_code : (decision.reason_code || 'no_change'),
    reason: primary ? primary.reason : (decision.reason || ''),
    saw: decision.saw || null,
  };
  const prevCode = prevCheck ? String(prevCheck.action || '') + '|' + String(prevCheck.reason_code || '') + '|' + String(prevCheck.reason || '') : '';
  const nextCode = String(m.last_check.action || '') + '|' + String(m.last_check.reason_code || '') + '|' + String(m.last_check.reason || '');
  const write = changed || en.created || prevCode !== nextCode;
  if (write) c.updated_at = at;
  return { call: c, changed, write, logs };
}

/*
 * Evidence summary over paper calls: per management rule counts and R sums,
 * plus baseline (unmanaged) closed trades. Used by tests and reports.
 */
export function managementEvidence(calls) {
  const list = Array.isArray(calls) ? calls : [];
  const out = {
    managed_exits: {}, baseline_closed: { calls: 0, net_r: 0, wins: 0, losses: 0, flats: 0 },
    target_moves_applied: 0, trail_moves_applied: 0, managed_trades: 0,
  };
  for (const c of list) {
    if (!c || typeof c !== 'object' || c.loop !== '5m_eval' || c.paper_action !== 'take') continue;
    const h = (c.manage && Array.isArray(c.manage.history)) ? c.manage.history : [];
    if (h.length) out.managed_trades++;
    for (const x of h) {
      if (x.action === 'move_target' && x.result === 'applied') out.target_moves_applied++;
      if (x.action === 'trail_target' && x.result === 'applied') out.trail_moves_applied++;
    }
    if (c.managed_exit && c.managed_exit.reason_code) {
      const k = c.managed_exit.reason_code;
      const g = out.managed_exits[k] || (out.managed_exits[k] = { calls: 0, net_r: 0, wins: 0, losses: 0, flats: 0 });
      g.calls++;
      if (c.outcome === 'win') g.wins++;
      else if (c.outcome === 'loss') g.losses++;
      else g.flats++;
      if (Number.isFinite(Number(c.r_multiple))) g.net_r = round2(g.net_r + Number(c.r_multiple));
    } else if (c.score_status === 'scored') {
      out.baseline_closed.calls++;
      if (c.outcome === 'win') out.baseline_closed.wins++;
      else if (c.outcome === 'loss') out.baseline_closed.losses++;
      else out.baseline_closed.flats++;
      if (Number.isFinite(Number(c.r_multiple))) out.baseline_closed.net_r = round2(out.baseline_closed.net_r + Number(c.r_multiple));
    }
  }
  return out;
}
