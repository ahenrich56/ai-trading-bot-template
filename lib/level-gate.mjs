/*
 * Level trigger gate for Account A entries (the operator approved 2026-12-27).
 *
 * The 5-minute close stays the tick. Before the brain is asked for an entry,
 * price must be at or near a real level:
 *   round 100, VWAP, prior-day high or low, an order block, a break of
 *   structure, EMA 200 or EMA 8 (5m; EMA 200 can fall back to 1h), a fair
 *   value gap edge, or the rules setup level itself when the rules engine
 *   named one.
 * If no level is inside the tolerance, the eval is marked
 * "no setup: no level", rules handle it and the model is NOT called. The
 * server counts these saved calls per UTC day under
 * entry_counts.rules_by_code.no_level.
 *
 * Pure functions only: no orders, no state changes, no network.
 */
export const LEVEL_GATE_VERSION = 'level_gate_v1';
export const LEVEL_GATE_MIN_TOLERANCE_FRAC = 0.0005;
export const LEVEL_GATE_MAX_TOLERANCE_FRAC = 0.004;
export const LEVEL_GATE_ATR_FRAC = 0.25;

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}
function round6(n) {
  return Math.round(Number(n) * 1e6) / 1e6;
}
function posNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* Accepts kline bars as objects {t,o,h,l,c,v} or arrays [t,o,h,l,c,v]. */
export function cleanBars(bars) {
  return (Array.isArray(bars) ? bars : [])
    .map((b) => ({
      t: Number(b && (b.t !== undefined ? b.t : b[0])),
      o: Number(b && (b.o !== undefined ? b.o : b[1])),
      h: Number(b && (b.h !== undefined ? b.h : b[2])),
      l: Number(b && (b.l !== undefined ? b.l : b[3])),
      c: Number(b && (b.c !== undefined ? b.c : b[4])),
      v: b && b.v !== undefined && b.v !== null ? Number(b.v) : (b && b[5] !== undefined && b[5] !== null ? Number(b[5]) : 0),
    }))
    .filter((b) => Number.isFinite(b.t) && [b.o, b.h, b.l, b.c].every(Number.isFinite))
    .sort((a, b) => a.t - b.t);
}

export function ema(values, period) {
  const list = (Array.isArray(values) ? values : []).map(Number).filter(Number.isFinite);
  const p = Math.trunc(Number(period));
  if (!(p > 0) || list.length < p) return null;
  const k = 2 / (p + 1);
  let e = list.slice(0, p).reduce((s, x) => s + x, 0) / p;
  for (let i = p; i < list.length; i++) e = list[i] * k + e * (1 - k);
  return e;
}

/* Average true range over the last 14 bars of the list. */
export function atr14(bars) {
  const list = cleanBars(bars);
  if (list.length < 2) return null;
  const trs = [];
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1];
    const b = list[i];
    trs.push(Math.max(b.h - b.l, Math.abs(b.h - prev.c), Math.abs(b.l - prev.c)));
  }
  const use = trs.slice(-14);
  const sum = use.reduce((s, x) => s + x, 0);
  return use.length ? sum / use.length : null;
}

/* Volume-weighted average price over the bars given (1m preferred). */
export function vwapFromBars(bars) {
  const list = cleanBars(bars);
  let pv = 0;
  let vol = 0;
  for (const b of list) {
    const v = Number.isFinite(b.v) && b.v > 0 ? b.v : 0;
    if (!(v > 0)) continue;
    pv += ((b.h + b.l + b.c) / 3) * v;
    vol += v;
  }
  return vol > 0 ? pv / vol : null;
}

/* Prior UTC day high/low from 1h (or 4h) bars: the last completed day before
 * the newest day present in the data. */
export function priorDayRange(bars) {
  const list = cleanBars(bars);
  const days = new Map();
  for (const b of list) {
    const k = new Date(b.t).toISOString().slice(0, 10);
    let g = days.get(k);
    if (!g) { g = { day: k, high: b.h, low: b.l, bars: 0 }; days.set(k, g); }
    g.high = Math.max(g.high, b.h);
    g.low = Math.min(g.low, b.l);
    g.bars++;
  }
  const keys = Array.from(days.keys()).sort();
  if (keys.length < 2) return null;
  const prior = days.get(keys[keys.length - 2]);
  const today = days.get(keys[keys.length - 1]);
  if (!prior || !(prior.high > 0) || !(prior.low > 0)) return null;
  return { day: prior.day, high: round6(prior.high), low: round6(prior.low), today: today ? today.day : null };
}

/* Order block: the newest opposite-colour 5m candle before a 2-3 bar impulse
 * that closes beyond its high (bullish) or low (bearish). Zone edges count. */
export function orderBlockLevels(bars5) {
  const list = cleanBars(bars5);
  const n = list.length;
  const out = [];
  if (n < 5) return out;
  const start = Math.max(1, n - 14);
  for (let i = n - 3; i >= start; i--) {
    const b = list[i];
    const next = list.slice(i + 1, Math.min(n, i + 4));
    if (next.length < 2) continue;
    if (b.c < b.o && next.some((x) => x.c > b.h)) {
      out.push({ type: 'order_block', price: round6(b.h), label: 'Bullish order block high (5m)' });
      out.push({ type: 'order_block', price: round6(b.l), label: 'Bullish order block low (5m)' });
      break;
    }
    if (b.c > b.o && next.some((x) => x.c < b.l)) {
      out.push({ type: 'order_block', price: round6(b.l), label: 'Bearish order block low (5m)' });
      out.push({ type: 'order_block', price: round6(b.h), label: 'Bearish order block high (5m)' });
      break;
    }
  }
  return out.slice(0, 2);
}

/* Break of structure: a 5m swing high/low (2 bars each side) later closed
 * through. Returns up to the last 4 broken swing levels. */
export function breakOfStructureLevels(bars5) {
  const list = cleanBars(bars5);
  const n = list.length;
  const out = [];
  if (n < 8) return out;
  const from = Math.max(2, n - 48);
  for (let i = from; i < n - 3; i++) {
    const b = list[i];
    const left = list.slice(i - 2, i);
    const right = list.slice(i + 1, i + 3);
    const isHigh = left.every((x) => b.h >= x.h) && right.every((x) => b.h >= x.h);
    const isLow = left.every((x) => b.l <= x.l) && right.every((x) => b.l <= x.l);
    const later = list.slice(i + 3);
    if (isHigh && later.some((x) => x.c > b.h)) out.push({ type: 'break_of_structure', price: round6(b.h), label: 'Swing high broken (BOS up)' });
    if (isLow && later.some((x) => x.c < b.l)) out.push({ type: 'break_of_structure', price: round6(b.l), label: 'Swing low broken (BOS down)' });
  }
  return out.slice(-4);
}

/* Fair value gap edges from the last closed 5m bars (three-bar imbalance). */
export function fvgEdgeLevels(bars5) {
  const list = cleanBars(bars5);
  const n = list.length;
  const out = [];
  if (n < 3) return out;
  const from = Math.max(1, n - 14);
  for (let i = n - 2; i >= from; i--) {
    const a = list[i - 1];
    const c = list[i + 1];
    if (!a || !c) continue;
    if (a.h < c.l) {
      out.push({ type: 'fvg_edge', price: round6(a.h), label: 'Bullish FVG lower edge (5m)' });
      out.push({ type: 'fvg_edge', price: round6(c.l), label: 'Bullish FVG upper edge (5m)' });
    } else if (a.l > c.h) {
      out.push({ type: 'fvg_edge', price: round6(c.h), label: 'Bearish FVG lower edge (5m)' });
      out.push({ type: 'fvg_edge', price: round6(a.l), label: 'Bearish FVG upper edge (5m)' });
    }
    if (out.length >= 6) break;
  }
  return out.slice(0, 6);
}

/* All real levels near price: rules setup level, round 100, VWAP, prior-day
 * high/low, EMA 8 / EMA 200, order block, BOS and FVG edges. */
export function findRealLevels({ price, candles, setup } = {}) {
  const c = candles && typeof candles === 'object' ? candles : {};
  const p = posNum(price);
  const out = [];
  const add = (type, value, label) => {
    const v = posNum(value);
    if (v === null) return;
    out.push({ type: type || 'level', price: round6(v), label: label || type || 'level' });
  };
  const s = setup && typeof setup === 'object' ? setup : {};
  if (posNum(s.level_price) !== null) add(s.level_type || 'setup_level', s.level_price, s.level_label || (String(s.level_type || 'setup') + ' setup level'));
  if (p !== null) {
    const below = Math.floor(p / 100) * 100;
    const above = Math.ceil(p / 100) * 100;
    if (below > 0) add('round_100', below, 'Round 100 (' + below + ')');
    if (above > 0 && above !== below) add('round_100', above, 'Round 100 (' + above + ')');
  }
  const bars1m = c['1m'] && c['1m'].bars;
  const bars5 = c['5m'] && c['5m'].bars;
  const bars1h = c['1h'] && c['1h'].bars;
  const vwap = vwapFromBars(bars1m && bars1m.length ? bars1m : bars5);
  if (vwap !== null) add('vwap', vwap, 'VWAP');
  const pd = priorDayRange(bars1h);
  if (pd) {
    add('prior_day_high', pd.high, 'Prior-day high (' + pd.high + ')');
    add('prior_day_low', pd.low, 'Prior-day low (' + pd.low + ')');
  }
  const closes5 = cleanBars(bars5).map((b) => b.c);
  const e8 = ema(closes5, 8);
  if (e8 !== null) add('ema_8', e8, 'EMA 8 (5m)');
  const e2005 = ema(closes5, 200);
  if (e2005 !== null) add('ema_200', e2005, 'EMA 200 (5m)');
  else {
    const e200h = ema(cleanBars(bars1h).map((b) => b.c), 200);
    if (e200h !== null) add('ema_200', e200h, 'EMA 200 (1h)');
  }
  for (const lv of orderBlockLevels(bars5)) add(lv.type, lv.price, lv.label);
  for (const lv of breakOfStructureLevels(bars5)) add(lv.type, lv.price, lv.label);
  for (const lv of fvgEdgeLevels(bars5)) add(lv.type, lv.price, lv.label);
  return out;
}

/* How near counts as "at or near a level": 0.25 x 5m ATR, floored at 0.05%
 * and capped at 0.4% of price so a huge candle never makes every price pass. */
export function levelGateTolerance({ price, candles } = {}) {
  const p = posNum(price);
  if (p === null) return 1;
  const c = candles && typeof candles === 'object' ? candles : {};
  const a = atr14(c['5m'] && c['5m'].bars);
  const floor = p * LEVEL_GATE_MIN_TOLERANCE_FRAC;
  const cap = p * LEVEL_GATE_MAX_TOLERANCE_FRAC;
  let tol = a !== null && a > 0 ? Math.max(a * LEVEL_GATE_ATR_FRAC, floor) : floor;
  if (!(tol > 0)) tol = 1;
  tol = Math.min(tol, cap);
  return round2(tol);
}

/* Gate decision for one entry eval. Returns ok:true when at least one real
 * level is inside the tolerance, else ok:false with the "no setup: no level"
 * reason. */
export function evaluateLevelGate({ price, candles, setup, instrument } = {}) {
  const p = posNum(price);
  if (p === null) {
    return {
      ok: false, version: LEVEL_GATE_VERSION, instrument: instrument || null, price: null, tolerance: null,
      nearest: null, nearby: [], levels: [], reason_code: 'no_level',
      reason: 'no setup: no level — price is missing',
    };
  }
  const tolerance = levelGateTolerance({ price: p, candles });
  const levels = findRealLevels({ price: p, candles, setup });
  const scored = levels
    .map((lv) => ({ type: lv.type, price: lv.price, label: lv.label, distance: round2(Math.abs(lv.price - p)) }))
    .sort((a, b) => a.distance - b.distance);
  const nearest = scored.length ? scored[0] : null;
  const nearby = scored.filter((l) => l.distance <= tolerance + 1e-9);
  const ok = nearby.length > 0;
  const nearTxt = ok
    ? nearest.type + ' ' + nearest.price + ' is ' + nearest.distance + ' away'
    : (nearest ? 'nearest real level ' + nearest.type + ' ' + nearest.price + ' is ' + nearest.distance + ' away' : 'no real level found');
  return {
    ok,
    version: LEVEL_GATE_VERSION,
    instrument: instrument || null,
    price: round6(p),
    tolerance,
    nearest,
    nearby: nearby.slice(0, 6),
    levels: scored.slice(0, 12),
    reason_code: ok ? null : 'no_level',
    reason: ok
      ? 'price ' + round6(p) + ' is near a real level: ' + nearTxt + ' (tolerance ' + tolerance + ')'
      : 'no setup: no level — price ' + round6(p) + ' is not near a real level: ' + nearTxt + ' (tolerance ' + tolerance + ')',
  };
}
