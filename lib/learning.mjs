/*
 * Per-instrument learning for the Vest paper bot (Account A, paper mode).
 *
 * Everything here is derived from the paper ledger only:
 * - stats (closed takes, wins/losses, net R, tag/setup/condition/side stats)
 *   are computed separately for each instrument (BTC-PERP vs NAS100-PERP).
 * - learned settings (stop ATR multiple, target R, setup weights, side weights
 *   and sides to avoid) follow fixed rules driven by that instrument's own
 *   closed paper trades. Side stats also count scored shadow calls that were
 *   skipped only by the removed side gate (no USD P&L; no other stat uses
 *   them). When a rule has no evidence, the instrument keeps the default value
 *   and says so (`*_source: 'default'`).
 *
 * Paper only: this module never sends an order and never touches rules.md or
 * the NDX instrument profile.
 */
import { INSTRUMENTS } from './instrument.mjs';

export const MIN_STOP_SAMPLE = 10;
export const MIN_SETUP_SAMPLE = 5;
export const MIN_SIDE_SAMPLE = 10;
export const MIN_SETUP_WEIGHT = 0.75;
// BTC only (the operator, 2026-12-27): lower the setup weight threshold to 0.67 so
// BTC FVG retests that score 0.67 pass. NDX keeps MIN_SETUP_WEIGHT 0.75.
export const BTC_MIN_SETUP_WEIGHT = 0.67;
export const STOP_TIGHT_SHARE_STEP1 = 0.40;
export const STOP_TIGHT_SHARE_STEP2 = 0.60;
export const AVOID_SIDE_WIN_RATE = 0.30;
export const AVOID_SIDE_NET_R = -10;
// Side weights at or below this value are noted on the call (never skipped):
// the side gate is removed, so long and short trades are always taken.
export const SIDE_NOTE_WEIGHT = MIN_SETUP_WEIGHT;

// Fixed 5m target rule (deployed 2026-12-23, replaces round 100 min 1R): the
// nearest round 25 beyond entry (below for a short, above for a long), snapped
// to 0.25 and at least 0.5R away. If the nearest round 25 is closer than 0.5R,
// the next round 25 out is used. Flat trades do not move the target.
export const TARGET_RULE = 'round_25_min_0_5r';
export const TARGET_RULE_LABEL = 'round 25 (min 0.5R)';
export const TARGET_RULE_TEXT = 'nearest round 25 beyond entry (below for short, above for long), snapped to 0.25, at least 0.5R away (next round 25 out if closer)';
export const BTC_TARGET_RULE = 'round_500_min_0_5r_tick_0_1';
export const BTC_TARGET_RULE_LABEL = 'round 500/1000 level (min 0.5R, tick 0.1)';
export const BTC_TARGET_RULE_TEXT = 'nearest real round 500/1000 level beyond entry (below for short, above for long), tick 0.1, at least 0.5R away (next level out if closer)';

export const DEFAULT_STRATEGY_VALUES = {
  stop_atr_multiple: 1.5,
  target_rule: TARGET_RULE,
  target_rule_label: TARGET_RULE_LABEL,
  target_rule_source: 'fixed',
  target_rule_reason: TARGET_RULE_TEXT,
  min_setup_weight: MIN_SETUP_WEIGHT,
  setup_weight: 1.0,
  side_weight: 1.0,
};

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}
function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}
function iso(ms) {
  return new Date(ms).toISOString();
}
function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function instrumentIdOfCall(c) {
  if (!c) return 'ndx';
  if (c.instrument && INSTRUMENTS[c.instrument]) return String(c.instrument);
  const s = String(c.data_symbol || c.symbol || '').toUpperCase();
  if (s.includes('BTC')) return 'btc';
  return 'ndx';
}

export function instrumentMeta(id) {
  const inst = INSTRUMENTS[id] || INSTRUMENTS.ndx;
  return { id: inst.id, label: inst.display_symbol, data_symbol: inst.data_symbol, asset: inst.asset, hours: inst.hours };
}

/* Latest line per paper_id, test calls excluded, oldest first. */
export function latestCalls(calls) {
  const map = new Map();
  for (const c of Array.isArray(calls) ? calls : []) {
    if (!c || c.test === true) continue;
    const key = c.paper_id || (c.alert_id ? 'paper-' + c.alert_id : null);
    if (!key) continue;
    map.set(key, c);
  }
  return Array.from(map.values()).sort((a, b) => (Number(a.decision_at_ms) || 0) - (Number(b.decision_at_ms) || 0));
}

export function setupTypeOfCall(c) {
  const snap = (c && c.snapshot) || {};
  const s = snap.setup || {};
  return String(s.type || (c && c.alert && c.alert.level_type) || 'unknown');
}

export function setupLabelOfCall(c) {
  const snap = (c && c.snapshot) || {};
  const s = snap.setup || {};
  return String(s.label || (c && c.alert && c.alert.level_label) || setupTypeOfCall(c));
}

export function marketContextOfCall(c) {
  const snap = (c && c.snapshot) || {};
  return snap.market_context || (c && c.alert && c.alert.market_context) || { trend_5m: 'unknown', volatility: 'unknown' };
}

function emptyBucket() {
  return { closed: 0, wins: 0, losses: 0, flats: 0, net_r: 0, win_rate: null };
}
function addClosed(bucket, c) {
  bucket.closed++;
  if (c.outcome === 'win') bucket.wins++;
  else if (c.outcome === 'loss') bucket.losses++;
  else if (c.outcome === 'flat') bucket.flats++;
  bucket.net_r = round2(bucket.net_r + (Number(c.r_multiple) || 0));
}
function finishBucket(b) {
  const decided = b.wins + b.losses;
  b.win_rate = decided > 0 ? round4(b.wins / decided) : null;
  return b;
}

/* R1 sweep is a separate paper-only strategy; its calls are excluded from the
 * 5m engine's per-instrument learning so R1 wins/losses never change 5m rules. */
function isR1StrategyCall(c) {
  return !!c && (c.strategy_name === 'r1_sweep' || c.loop === 'r1_paper');
}

/* Per-instrument stats from latest paper calls (takes and skips separated).
 * Side stats count closed takes plus scored shadow calls that were skipped
 * only by the removed side gate (learned_filter.tag = 'learned_side_filter').
 * Those shadow results have no USD P&L (paper cash is unchanged). Setup,
 * stop, target and every other bucket still use closed takes only. */
export function computeInstrumentStats(calls, instrumentId) {
  const want = String(instrumentId || 'ndx').toLowerCase();
  const all = latestCalls(calls).filter((c) => !isR1StrategyCall(c) && instrumentIdOfCall(c) === want);
  const takes = all.filter((c) => c.paper_action === 'take');
  const skips = all.filter((c) => c.paper_action !== 'take');
  const closed = takes.filter((c) => c.score_status === 'scored');
  const sideShadows = skips.filter((c) => c.score_status === 'scored' && c.learned_filter && c.learned_filter.tag === 'learned_side_filter');
  const pending = takes.filter((c) => c.score_status === 'pending');
  const unscored = takes.filter((c) => c.score_status === 'unscored');
  const wins = closed.filter((c) => c.outcome === 'win').length;
  const losses = closed.filter((c) => c.outcome === 'loss').length;
  const flats = closed.filter((c) => c.outcome === 'flat').length;
  const decided = wins + losses;
  const netR = round2(closed.reduce((s, c) => s + (Number(c.r_multiple) || 0), 0));
  const tags = {};
  const setups = {};
  const regimes = {};
  const sides = {};
  const trends = {};
  const exits = {};
  for (const c of closed) {
    const tag = (c.review && c.review.failure_tag) || 'unknown';
    if (!tags[tag]) tags[tag] = emptyBucket();
    addClosed(tags[tag], c);
    const st = setupTypeOfCall(c);
    if (!setups[st]) setups[st] = emptyBucket();
    addClosed(setups[st], c);
    const ctx = marketContextOfCall(c);
    const rk = (ctx.trend_5m || 'unknown') + '|' + (ctx.volatility || 'unknown');
    if (!regimes[rk]) regimes[rk] = { trend_5m: ctx.trend_5m || 'unknown', volatility: ctx.volatility || 'unknown', ...emptyBucket() };
    addClosed(regimes[rk], c);
    const sd = c.side === 'short' ? 'short' : 'long';
    if (!sides[sd]) sides[sd] = emptyBucket();
    addClosed(sides[sd], c);
    const tr = ctx.trend_5m || 'unknown';
    if (!trends[tr]) trends[tr] = emptyBucket();
    addClosed(trends[tr], c);
    const ex = (c.result && c.result.exit_reason) || 'unknown';
    exits[ex] = (exits[ex] || 0) + 1;
  }
  // Scored shadow calls skipped only by the removed side gate count on their
  // side (short side only in practice). No USD P&L; setup/other stats untouched.
  for (const c of sideShadows) {
    const sd = c.side === 'short' ? 'short' : 'long';
    if (!sides[sd]) sides[sd] = emptyBucket();
    addClosed(sides[sd], c);
    sides[sd].shadow_closed = (sides[sd].shadow_closed || 0) + 1;
    if (c.outcome === 'win') sides[sd].shadow_wins = (sides[sd].shadow_wins || 0) + 1;
    else if (c.outcome === 'loss') sides[sd].shadow_losses = (sides[sd].shadow_losses || 0) + 1;
    sides[sd].shadow_net_r = round2((sides[sd].shadow_net_r || 0) + (Number(c.r_multiple) || 0));
  }
  for (const b of Object.values(tags)) finishBucket(b);
  for (const b of Object.values(setups)) finishBucket(b);
  for (const b of Object.values(regimes)) finishBucket(b);
  for (const b of Object.values(sides)) finishBucket(b);
  for (const b of Object.values(trends)) finishBucket(b);
  return {
    instrument: want,
    calls: all.length,
    takes: takes.length,
    skips: skips.length,
    closed: closed.length,
    pending: pending.length,
    unscored: unscored.length,
    wins,
    losses,
    flats,
    net_r: netR,
    avg_r: closed.length ? round4(netR / closed.length) : null,
    win_rate: decided > 0 ? round4(wins / decided) : null,
    exit_reasons: exits,
    tags,
    setups,
    regimes,
    sides,
    trends,
  };
}

/*
 * Derive the instrument's own paper-loop strategy from its own closed paper
 * takes. Every change is rule-based and carries the counts that caused it.
 */
// BTC switched to the round-500/1000 profile on 2026-12-25. Legacy BTC paper
// calls from the old round-100 profile must not filter or tune the new rules.
export const BTC_SETUP_PROFILE = 'btc-round500-v1';

function callsForLearning(calls, instrumentId) {
  const want = String(instrumentId || 'ndx').toLowerCase();
  const base = Array.isArray(calls) ? calls : [];
  if (want !== 'btc') return base;
  return base.filter((c) => !c || instrumentIdOfCall(c) !== 'btc' || c.setup_profile === BTC_SETUP_PROFILE);
}

export function deriveInstrumentLearning(calls, instrumentId, nowMs) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const meta = instrumentMeta(instrumentId);
  const stats = computeInstrumentStats(callsForLearning(calls, meta.id), meta.id);
  const closed = stats.closed;
  const losses = stats.losses;
  const defaults = meta.id === 'btc'
    ? { ...DEFAULT_STRATEGY_VALUES, target_rule: BTC_TARGET_RULE, target_rule_label: BTC_TARGET_RULE_LABEL, target_rule_reason: BTC_TARGET_RULE_TEXT, min_setup_weight: BTC_MIN_SETUP_WEIGHT }
    : { ...DEFAULT_STRATEGY_VALUES };

  // 1) Stop ATR multiple: widen one step (+0.25) per 20% over the tight-stop
  //    share, starting at 40% of losses tagged stop_too_tight (max 2.5).
  let stop = defaults.stop_atr_multiple;
  let stopSource = 'default';
  let stopReason = 'default 1.5x ATR (not enough closed trades: ' + closed + '/' + MIN_STOP_SAMPLE + ')';
  if (closed >= MIN_STOP_SAMPLE) {
    const tight = stats.tags.stop_too_tight ? stats.tags.stop_too_tight.closed : 0;
    const share = losses > 0 ? tight / losses : 0;
    const shareTxt = (share * 100).toFixed(1) + '%';
    stopReason = 'default 1.5x ATR: stop_too_tight in ' + tight + '/' + losses + ' losses (' + shareTxt + ') is below the ' + (STOP_TIGHT_SHARE_STEP1 * 100) + '% widening rule';
    if (tight >= 2 && share >= STOP_TIGHT_SHARE_STEP1) {
      let steps = 1;
      if (share >= STOP_TIGHT_SHARE_STEP2) steps = 2;
      stop = clamp(round2(defaults.stop_atr_multiple + 0.25 * steps), defaults.stop_atr_multiple, 2.5);
      stopSource = 'derived';
      stopReason = 'widened ' + defaults.stop_atr_multiple + 'x → ' + stop + 'x ATR: stop_too_tight in ' + tight + '/' + losses + ' losses (' + shareTxt + ') ≥ ' + (STOP_TIGHT_SHARE_STEP1 * 100) + '% (step rule +0.25/step, max 2.5)';
    }
  }

  // 2) Target rule: fixed round 25 (min 0.5R), as tested on real NDX data and
  //    deployed 2026-12-23. Not derived from results and not changed by flats.

  // 3) Setup weights: weight = clamp(0.5, 1.5, 1 + net_r / closed) for setups
  //    with at least 5 closed trades. Setups below min_setup_weight are skipped.
  const setupWeights = {};
  const setupDetails = {};
  const preferred = [];
  for (const [type, b] of Object.entries(stats.setups)) {
    if (b.closed >= MIN_SETUP_SAMPLE) {
      const w = clamp(round2(1 + b.net_r / b.closed), 0.5, 1.5);
      setupWeights[type] = w;
      setupDetails[type] = {
        weight: w,
        source: 'derived',
        closed: b.closed,
        wins: b.wins,
        losses: b.losses,
        net_r: b.net_r,
        win_rate: b.win_rate,
        formula: 'clamp(0.5, 1.5, 1 + net_r / closed)',
      };
      if (w >= 1.0) preferred.push({ setup: type, weight: w });
    } else {
      setupWeights[type] = defaults.setup_weight;
      setupDetails[type] = {
        weight: defaults.setup_weight,
        source: 'default',
        closed: b.closed,
        wins: b.wins,
        losses: b.losses,
        net_r: b.net_r,
        win_rate: b.win_rate,
        formula: 'default 1.0 (sample ' + b.closed + '/' + MIN_SETUP_SAMPLE + ')',
      };
    }
  }
  preferred.sort((a, b) => b.weight - a.weight || a.setup.localeCompare(b.setup));

  // 4) Side weights and sides to note: weight = clamp(0.25, 1.5, 1 + net_r / closed)
  //    with at least 10 closed trades. A side with win rate < 30% and net R <= -10
  //    is put in avoid_sides for information only: the side gate is removed, so
  //    a side in avoid_sides (or with any side weight) never skips a trade.
  const sideWeights = {};
  const sideDetails = {};
  const avoidSides = [];
  for (const side of ['long', 'short']) {
    const b = stats.sides[side];
    if (!b || b.closed < MIN_SIDE_SAMPLE) {
      sideWeights[side] = defaults.side_weight;
      sideDetails[side] = { weight: defaults.side_weight, source: 'default', closed: b ? b.closed : 0, wins: b ? b.wins : 0, losses: b ? b.losses : 0, net_r: b ? b.net_r : 0, win_rate: b ? b.win_rate : null, shadow_closed: b ? b.shadow_closed || 0 : 0, shadow_wins: b ? b.shadow_wins || 0 : 0, shadow_losses: b ? b.shadow_losses || 0 : 0, shadow_net_r: b ? b.shadow_net_r || 0 : 0, formula: 'default 1.0 (sample ' + (b ? b.closed : 0) + '/' + MIN_SIDE_SAMPLE + ')' };
      continue;
    }
    const w = clamp(round2(1 + b.net_r / b.closed), 0.25, 1.5);
    sideWeights[side] = w;
    const wr = b.win_rate === null ? 0 : b.win_rate;
    const avoid = wr < AVOID_SIDE_WIN_RATE && b.net_r <= AVOID_SIDE_NET_R;
    if (avoid) avoidSides.push(side);
    const shClosed = b.shadow_closed || 0;
    const shadowTxt = shClosed ? '; includes ' + shClosed + ' scored shadow calls skipped only by the removed side gate (' + (b.shadow_wins || 0) + 'W/' + (b.shadow_losses || 0) + 'L, ' + ((b.shadow_net_r || 0) >= 0 ? '+' : '') + (b.shadow_net_r || 0) + 'R, no USD P&L)' : '';
    sideDetails[side] = {
      weight: w,
      source: 'derived',
      closed: b.closed,
      wins: b.wins,
      losses: b.losses,
      net_r: b.net_r,
      win_rate: b.win_rate,
      avoid,
      shadow_closed: shClosed,
      shadow_wins: b.shadow_wins || 0,
      shadow_losses: b.shadow_losses || 0,
      shadow_net_r: b.shadow_net_r || 0,
      formula: 'clamp(0.25, 1.5, 1 + net_r / closed)' + shadowTxt + (avoid ? '; win_rate < 30% and net_r <= -10R → noted only (side gate removed, trade still taken)' : ''),
    };
  }

  const settings = {
    stop_atr_multiple: stop,
    stop_atr_multiple_source: stopSource,
    stop_atr_multiple_reason: stopReason,
    target_rule: defaults.target_rule,
    target_rule_label: defaults.target_rule_label,
    target_rule_source: defaults.target_rule_source,
    target_rule_reason: defaults.target_rule_reason,
    min_setup_weight: defaults.min_setup_weight,
    setup_weights: setupWeights,
    setup_weight_details: setupDetails,
    preferred_setups: preferred,
    side_weights: sideWeights,
    side_weight_details: sideDetails,
    avoid_sides: avoidSides,
    defaults,
  };
  return {
    instrument: meta.id,
    label: meta.label,
    data_symbol: meta.data_symbol,
    generated_at: iso(now),
    sample: { closed: stats.closed, wins: stats.wins, losses: stats.losses, flats: stats.flats, net_r: stats.net_r },
    stats,
    settings,
  };
}

/* Compact strategy object passed to the paper loop (evaluate5mCall). */
export function strategyForLoop(learning) {
  const s = (learning && learning.settings) || {};
  return {
    instrument: learning ? learning.instrument : 'ndx',
    stop_atr_multiple: Number.isFinite(Number(s.stop_atr_multiple)) ? Number(s.stop_atr_multiple) : DEFAULT_STRATEGY_VALUES.stop_atr_multiple,
    target_rule: s.target_rule || DEFAULT_STRATEGY_VALUES.target_rule,
    target_rule_label: s.target_rule_label || DEFAULT_STRATEGY_VALUES.target_rule_label,
    target_rule_source: s.target_rule_source || DEFAULT_STRATEGY_VALUES.target_rule_source,
    target_rule_reason: s.target_rule_reason || DEFAULT_STRATEGY_VALUES.target_rule_reason,
    min_setup_weight: Number.isFinite(Number(s.min_setup_weight)) ? Number(s.min_setup_weight) : DEFAULT_STRATEGY_VALUES.min_setup_weight,
    setup_weights: s.setup_weights && typeof s.setup_weights === 'object' ? { ...s.setup_weights } : {},
    side_weights: s.side_weights && typeof s.side_weights === 'object' ? { ...s.side_weights } : {},
    avoid_sides: Array.isArray(s.avoid_sides) ? s.avoid_sides.slice() : [],
    stop_source: s.stop_atr_multiple_source || 'default',
    stop_reason: s.stop_atr_multiple_reason || null,
  };
}

/* Learning for every known instrument (NDX + BTC). */
export function deriveAllInstruments(calls, nowMs) {
  const out = {};
  for (const id of Object.keys(INSTRUMENTS)) {
    out[id] = deriveInstrumentLearning(calls, id, nowMs);
  }
  return out;
}

/*
 * Decide if the instrument's learned settings filter a setup out of the paper
 * loop. Returns null (take) or { reason, tag } when the setup should be skipped.
 */
export function learnedFilterFor({ strategy, setupType, side, instrument }) {
  const st = strategy || {};
  const inst = instrument || st.instrument || 'ndx';
  const weights = st.setup_weights || {};
  const w = Number.isFinite(Number(weights[setupType])) ? Number(weights[setupType]) : DEFAULT_STRATEGY_VALUES.setup_weight;
  const minW = Number.isFinite(Number(st.min_setup_weight)) ? Number(st.min_setup_weight) : MIN_SETUP_WEIGHT;
  if (w < minW) {
    return { tag: 'learned_setup_filter', reason: 'learned filter (' + inst + '): setup ' + setupType + ' weight ' + w + ' is below ' + minW + ' (only ' + inst + ' closed results used)' };
  }
  // The short-side block is removed: avoid_sides and the side weight never skip
  // a trade. Only the setup weight filter above can skip a setup.
  return null;
}

/*
 * Side note for a paper call (never a skip). Returns null when the side has a
 * normal weight and is not in avoid_sides. When the side is in avoid_sides or
 * its learned weight is <= 0.75, returns a note that is stored on the call and
 * logged by the server; the trade is still taken.
 */
export function learnedSideNoteFor({ strategy, side, instrument }) {
  const st = strategy || {};
  const inst = instrument || st.instrument || 'ndx';
  const s = side === 'short' ? 'short' : 'long';
  const weights = st.side_weights || {};
  const w = Number.isFinite(Number(weights[s])) ? Number(weights[s]) : DEFAULT_STRATEGY_VALUES.side_weight;
  const avoided = Array.isArray(st.avoid_sides) && st.avoid_sides.includes(s);
  const low = w <= SIDE_NOTE_WEIGHT;
  if (!avoided && !low) return null;
  const parts = [];
  if (avoided) parts.push('side ' + s + ' is in avoid_sides (win rate < ' + (AVOID_SIDE_WIN_RATE * 100) + '% and net R <= ' + AVOID_SIDE_NET_R + ' on ' + inst + ' closed results)');
  if (low) parts.push('side weight ' + w + ' is <= ' + SIDE_NOTE_WEIGHT);
  return {
    tag: 'learned_side_note',
    side: s,
    avoided,
    side_weight: w,
    reason: 'learned side note (' + inst + '): ' + parts.join('; ') + ' — side block removed; no skip, ' + s + ' trade still taken',
  };
}
