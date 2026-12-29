/*
 * Fixed pre-filter for Account A live entries, before the AI brain is asked.
 *
 * Clear rejects are answered by rules and never reach the brain:
 *   - no setup (handled by the caller: the 5m call was a skip)
 *   - already in a live position (bot trade or any position on the page)
 *   - risk at stop above the room to the Vest hard floor
 *   - target below the minimum R (0.5R) or on the wrong side of entry
 *   - stale or missing candle data
 *   - logged out
 *   - level trigger gate: price is not at or near a real level
 *     ("no setup: no level", handled by lib/level-gate.mjs)
 *   - decision memory: the same setup was skipped by the brain recently
 *     (handled in server.mjs before the request is sent)
 * The AI decides only the close calls. Every skip is recorded with its reason
 * code; the server keeps the per-day counts (requests to the AI vs rules).
 *
 * Pure functions only: no orders, no state changes, no network.
 */
import { createRequire } from 'node:module';
import { evaluateLevelGate } from './level-gate.mjs';

const require = createRequire(import.meta.url);
const Risk = require('../brokers/vest/extension/lib/risk.js');

export const ENTRY_PREFILTER_CODES = Object.freeze({
  NO_SETUP: 'no_setup',
  ALREADY_IN_LIVE_POSITION: 'already_in_live_position',
  RISK_ABOVE_ROOM: 'risk_above_room',
  TARGET_BELOW_MIN_R: 'target_below_min_r',
  STALE_OR_MISSING_CANDLES: 'stale_or_missing_candles',
  LOGGED_OUT: 'logged_out',
  NO_LEVEL: 'no_level',
  DECISION_MEMORY: 'decision_memory',
  NOT_ARMED: 'not_armed',
  PENDING_INTENT: 'pending_intent',
  PENDING_REQUEST: 'pending_request',
  SAFETY_SKIP: 'safety_skip',
  HEARTBEAT_STALE: 'heartbeat_stale',
  QUOTE_MISSING: 'quote_missing',
  SNAPSHOT_STALE: 'snapshot_stale',
  POSITIONS_UNKNOWN: 'positions_unknown',
  BRANCH_MISMATCH: 'branch_mismatch',
  MISSING_LEVELS: 'missing_levels',
  SIZING_REJECTED: 'sizing_rejected',
  PAPER_SKIP: 'paper_skip',
  BRAIN_OFFLINE: 'brain_offline',
  GATE_BLOCKED: 'gate_blocked',
  DISABLED: 'disabled',
});

/* The six clear rejects the operator named. */
export const CLEAR_REJECT_CODES = Object.freeze([
  ENTRY_PREFILTER_CODES.NO_SETUP,
  ENTRY_PREFILTER_CODES.ALREADY_IN_LIVE_POSITION,
  ENTRY_PREFILTER_CODES.RISK_ABOVE_ROOM,
  ENTRY_PREFILTER_CODES.TARGET_BELOW_MIN_R,
  ENTRY_PREFILTER_CODES.STALE_OR_MISSING_CANDLES,
  ENTRY_PREFILTER_CODES.LOGGED_OUT,
]);

export const MIN_TARGET_R = 0.5;
/* Max age of the last closed candle for each timeframe before data is stale. */
export const CANDLE_MAX_AGE_MS = Object.freeze({
  '1m': 20 * 60 * 1000,
  '5m': 30 * 60 * 1000,
  '15m': 90 * 60 * 1000,
  '1h': 4 * 3600 * 1000,
});
export const CANDLE_INTERVAL_MS = Object.freeze({ '1m': 60000, '5m': 300000, '15m': 900000, '1h': 3600000 });
export const SETUP_BAR_MAX_AGE_MS = 20 * 60 * 1000;

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}
function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

/* Planned reward/risk from entry, stop and target. Null when the target is on
 * the wrong side of entry or a level is invalid. */
export function plannedRFromLevels({ side, entry, stop, target }) {
  const e = Number(entry);
  const s = Number(stop);
  const t = Number(target);
  if (!(e > 0) || !(s > 0) || !(t > 0)) return null;
  const sideN = side === 'short' ? 'short' : 'long';
  const risk = Math.abs(e - s);
  const reward = sideN === 'long' ? t - e : e - t;
  if (!(risk > 0) || !(reward > 0)) return null;
  return round2(reward / risk);
}

/* Missing or stale candle data check. candles: { '1m': {ok,bars}, '5m': ..., '15m': ..., '1h': ... }.
 * A timeframe is stale when its newest bar closed longer ago than
 * CANDLE_MAX_AGE_MS[timeframe]. The setup bar close time is also checked
 * (older than SETUP_BAR_MAX_AGE_MS = 20 min is stale). */
export function staleOrMissingCandles({ candles, nowMs, barCloseAt }) {
  const c = candles && typeof candles === 'object' ? candles : {};
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const missing = [];
  for (const tf of ['1m', '5m', '15m', '1h']) {
    const r = c[tf];
    if (!r || r.ok !== true || !Array.isArray(r.bars) || !r.bars.length) missing.push(tf);
  }
  if (missing.length) return { stale: true, reason_code: ENTRY_PREFILTER_CODES.STALE_OR_MISSING_CANDLES, reason: 'missing candle data: ' + missing.join(', ') };
  for (const tf of ['1m', '5m', '15m', '1h']) {
    const bars = c[tf].bars;
    let newest = 0;
    for (const b of bars) {
      const t = Number(b && (b.t !== undefined ? b.t : b[0]));
      if (Number.isFinite(t) && t > newest) newest = t;
    }
    const lastClose = newest + CANDLE_INTERVAL_MS[tf];
    const age = now - lastClose;
    if (!(newest > 0) || age > CANDLE_MAX_AGE_MS[tf]) {
      return {
        stale: true,
        reason_code: ENTRY_PREFILTER_CODES.STALE_OR_MISSING_CANDLES,
        reason: tf + ' candles stale (last bar ' + (newest > 0 ? new Date(newest).toISOString() : 'none') + (age > 0 ? ', ' + Math.round(age / 60000) + ' min old' : '') + ')',
      };
    }
  }
  const bc = barCloseAt ? Date.parse(barCloseAt) : NaN;
  if (Number.isFinite(bc) && now - bc > SETUP_BAR_MAX_AGE_MS) {
    return {
      stale: true,
      reason_code: ENTRY_PREFILTER_CODES.STALE_OR_MISSING_CANDLES,
      reason: 'setup bar closed at ' + barCloseAt + ' (' + Math.round((now - bc) / 60000) + ' min old, max 20)',
    };
  }
  return { stale: false, reason_code: null, reason: null };
}

function reject(code, reason) {
  return { allow: false, handled_by: 'rules', reason_code: code, reason: String(reason || code) };
}

/*
 * Clear-reject pre-filter for one 5m take setup on Account A.
 * Input:
 *   { call, inst, nowMs, candles, vestLoggedOut, enabled, branchBlockedReason,
 *     openTrade, accountOpenPositions, equity, floorUsd, roomUsd, minTargetR }
 * Output:
 *   { allow: true, planned_r, risk_at_stop_usd, room_usd, equity_usd, floor_usd, sizing, entry, stop, target, side }
 *   or { allow: false, handled_by: 'rules', reason_code, reason }
 */
export function evaluateEntryPrefilter(input) {
  const i = input && typeof input === 'object' ? input : {};
  const call = i.call && typeof i.call === 'object' ? i.call : {};
  const inst = i.inst && typeof i.inst === 'object' ? i.inst : {};
  const nowMs = Number.isFinite(Number(i.nowMs)) ? Number(i.nowMs) : Date.now();
  const C = ENTRY_PREFILTER_CODES;

  if (i.enabled === false) return reject(C.DISABLED, 'Account A live is not enabled');
  if (i.vestLoggedOut === true) return reject(C.LOGGED_OUT, 'Vest page is logged out — log in on the Vest tab');
  if (i.branchBlockedReason) return reject(C.BRANCH_MISMATCH, i.branchBlockedReason);
  if (i.openTrade) return reject(C.ALREADY_IN_LIVE_POSITION, 'Account A already has an open bot trade');
  const acctOpen = Math.max(0, Math.trunc(Number(i.accountOpenPositions) || 0));
  if (acctOpen > 0) return reject(C.ALREADY_IN_LIVE_POSITION, 'Account A has ' + acctOpen + ' open position(s) on the page; one position at a time');

  const side = call.side === 'short' ? 'short' : 'long';
  const entry = Number(call.entry !== null && call.entry !== undefined ? call.entry : call.price);
  const stop = Number(call.stop);
  const target = Number(call.target);
  if (!(entry > 0) || !(stop > 0) || !(target > 0)) return reject(C.MISSING_LEVELS, 'paper call levels missing entry/stop/target');

  const minR = Number.isFinite(Number(i.minTargetR)) && Number(i.minTargetR) > 0 ? Number(i.minTargetR) : MIN_TARGET_R;
  const plannedR = plannedRFromLevels({ side, entry, stop, target });
  if (plannedR === null) return reject(C.TARGET_BELOW_MIN_R, 'target is not on the profit side of entry (invalid target)');
  if (plannedR < minR - 1e-9) return reject(C.TARGET_BELOW_MIN_R, 'target is ' + plannedR + 'R from entry, below the minimum ' + minR + 'R');

  const cs = i.skipCandleCheck === true ? { stale: false } : staleOrMissingCandles({ candles: i.candles, nowMs, barCloseAt: i.barCloseAt !== undefined ? i.barCloseAt : call.bar_close_at });
  if (cs.stale) return reject(cs.reason_code || C.STALE_OR_MISSING_CANDLES, cs.reason);

  // Level trigger gate: only call the brain when price is at or near a real level.
  // No nearby level -> "no setup: no level", rules handle it, the model is not called.
  const gatePrice = Number(i.price) > 0 ? Number(i.price) : entry;
  const alert = call.alert && typeof call.alert === 'object' ? call.alert : {};
  const levelGate = i.skipLevelGate === true
    ? { ok: true, skipped: true, nearby: [], nearest: null, tolerance: null }
    : evaluateLevelGate({
      price: gatePrice,
      candles: i.candles,
      instrument: inst.id || call.instrument || null,
      setup: {
        level_type: alert.level_type || call.setup_type || null,
        level_price: alert.level_price !== undefined ? alert.level_price : (call.level_price !== undefined ? call.level_price : null),
        level_label: alert.level_label || null,
      },
    });
  if (levelGate.ok !== true) return Object.assign(reject(C.NO_LEVEL, levelGate.reason || 'no setup: no level'), { level_gate: levelGate });

  const equity = i.equity !== undefined && i.equity !== null ? Number(i.equity) : NaN;
  const floorUsd = i.floorUsd !== undefined && i.floorUsd !== null ? Number(i.floorUsd) : NaN;
  const roomUsd = i.roomUsd !== undefined && i.roomUsd !== null ? Number(i.roomUsd) : NaN;
  if (!(roomUsd > 0)) {
    return reject(C.RISK_ABOVE_ROOM, 'no room to the Vest hard floor (equity ' + (Number.isFinite(equity) ? '$' + equity.toFixed(2) : 'unknown') + ', floor ' + (Number.isFinite(floorUsd) ? '$' + floorUsd.toFixed(2) : 'unknown') + ') — risk at stop cannot fit');
  }
  const isBtc = String(inst.id || call.instrument || '').toLowerCase() === 'btc';
  let sizing = null;
  try {
    if (isBtc) {
      sizing = Risk.sizeBtcOrder({
        equity, floorEquity: floorUsd, entryPrice: entry, stopPrice: stop,
        takerFeeRate: Number.isFinite(Number(inst.taker_fee_rate)) ? Number(inst.taker_fee_rate) : Risk.BTC_TAKER_FEE_RATE,
        contractSize: Number.isFinite(Number(inst.contract_size)) && Number(inst.contract_size) > 0 ? Number(inst.contract_size) : Risk.BTC_CONTRACT_SIZE,
      });
    } else {
      const riskFraction = Number.isFinite(Number(i.riskFraction)) && Number(i.riskFraction) > 0 ? Number(i.riskFraction) : Risk.RISK_FRACTION_DEFAULT;
      const riskUsd = round2(roomUsd * riskFraction);
      sizing = Risk.sizeFixedRisk({ riskUsd, entryPrice: entry, stopPrice: stop, equity: Number.isFinite(equity) ? equity : undefined, roomUsd });
    }
  } catch (err) {
    sizing = { ok: false, reason: 'sizing error: ' + String((err && err.message) || err) };
  }
  if (!sizing || sizing.ok !== true) {
    const why = String((sizing && sizing.reason) || 'cannot size trade');
    const code = /room/i.test(why) ? C.RISK_ABOVE_ROOM : C.SIZING_REJECTED;
    return reject(code, 'risk at stop does not fit the room: ' + why);
  }
  const riskAtStopUsd = Number(sizing.riskAtStopUsd);
  if (Number.isFinite(riskAtStopUsd) && riskAtStopUsd > roomUsd + 1e-9) {
    return reject(C.RISK_ABOVE_ROOM, 'risk at stop $' + riskAtStopUsd.toFixed(2) + ' is above room $' + roomUsd.toFixed(2));
  }
  return {
    allow: true,
    handled_by: 'ai',
    reason_code: null,
    reason: null,
    level_gate: levelGate,
    side,
    entry: round4(entry),
    stop: round4(stop),
    target: round4(target),
    planned_r: plannedR,
    risk_at_stop_usd: riskAtStopUsd,
    room_usd: round4(roomUsd),
    equity_usd: Number.isFinite(equity) ? round2(equity) : null,
    floor_usd: Number.isFinite(floorUsd) ? round2(floorUsd) : null,
    sizing,
  };
}

/* Map a liveATakeGate rejection text to a pre-filter reason code. */
export function prefilterCodeFromGateReason(reason) {
  const C = ENTRY_PREFILTER_CODES;
  const r = String(reason || '');
  if (/logged out/i.test(r)) return C.LOGGED_OUT;
  if (/already has an open|position is already open|one live trade at a time/i.test(r)) return C.ALREADY_IN_LIVE_POSITION;
  if (/order request already pending/i.test(r)) return C.PENDING_INTENT;
  if (/not armed/i.test(r)) return C.NOT_ARMED;
  if (/heartbeat/i.test(r)) return C.HEARTBEAT_STALE;
  if (/quote/i.test(r)) return C.QUOTE_MISSING;
  if (/snapshot/i.test(r)) return C.SNAPSHOT_STALE;
  if (/position state/i.test(r)) return C.POSITIONS_UNKNOWN;
  if (/no room|room/i.test(r)) return C.RISK_ABOVE_ROOM;
  if (/levels missing/i.test(r)) return C.MISSING_LEVELS;
  if (/branch|NDX market/i.test(r)) return C.BRANCH_MISMATCH;
  if (/live stop requested/i.test(r)) return C.GATE_BLOCKED;
  return C.GATE_BLOCKED;
}
