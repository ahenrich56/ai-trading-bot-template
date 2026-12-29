/*
 * Session branch for the Vest bot: NDX (NAS100-PERP) while the NDX market is
 * open, BTC-PERP while NDX is closed (daily 16:00-18:00 ET break, weekends,
 * exchange holidays). The 5m loop evaluates exactly one branch at a time.
 *
 * NDX market week: Sunday 18:00 ET through Friday 16:00 ET, with the daily
 * 16:00-18:00 ET break. Holidays are closed from 00:00 ET to 18:00 ET; a
 * weekday holiday reopens at 18:00 ET for the next session (a Friday holiday
 * reopens Sunday 18:00 ET with the normal weekend rule). No early-close days.
 */
import { createRequire } from 'node:module';
import { resolveInstrument } from './instrument.mjs';

const require = createRequire(import.meta.url);
const Risk = require('../brokers/vest/extension/lib/risk.js');

// NYSE / Nasdaq full-day holidays (US equity market). Keep 2026-2028.
export const NDX_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
  '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  '2027-12-31', '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29',
  '2028-06-19', '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25',
]);

export function isNdxHoliday(nowMs) {
  const p = Risk.nyParts(nowMs);
  return NDX_HOLIDAYS.has(p.dateKey);
}

/* NDX open/closed only (no next-open lookup, so nextNdxOpenMs can call it). */
function ndxOpenAt(ms) {
  const p = Risk.nyParts(ms);
  const mins = p.minuteOfDay + p.S / 60;
  const holiday = NDX_HOLIDAYS.has(p.dateKey);
  let open = false;
  let reason = 'open';
  if (holiday && mins < 18 * 60) {
    open = false;
    reason = 'holiday';
  } else if (p.weekday === 6) {
    open = false;
    reason = 'weekend';
  } else if (p.weekday === 0) {
    open = mins >= 18 * 60;
    if (!open) reason = 'weekend';
  } else if (p.weekday === 5) {
    open = mins < 16 * 60;
    if (!open) reason = 'weekend';
  } else {
    open = mins < 16 * 60 || mins >= 18 * 60;
    if (!open) reason = 'daily_break';
  }
  return { p, mins, holiday, open, reason };
}

/* NDX exchange state at nowMs. */
export function ndxMarketState(nowMs) {
  const ms = Number(nowMs);
  const { p, mins, holiday, open, reason } = ndxOpenAt(ms);
  const nextOpen = open ? ms : nextNdxOpenMs(ms);
  const pOpen = Risk.nyParts(nextOpen);
  return {
    open,
    reason,
    holiday,
    ny_date: p.dateKey,
    ny_time: String(p.H).padStart(2, '0') + ':' + String(p.M).padStart(2, '0') + ' ET',
    weekday: p.weekday,
    minutes_et: Math.round(mins * 100) / 100,
    next_open_at: new Date(nextOpen).toISOString(),
    next_open_at_ms: nextOpen,
    next_open_ny: pOpen.dateKey + ' ' + String(pOpen.H).padStart(2, '0') + ':' + String(pOpen.M).padStart(2, '0') + ' ET',
    holidays: Array.from(NDX_HOLIDAYS),
  };
}

export function nextNdxOpenMs(nowMs) {
  let t = Math.ceil((Number(nowMs) + 1) / 60000) * 60000;
  const limit = Number(nowMs) + 12 * 24 * 3600 * 1000;
  while (t <= limit) {
    if (ndxOpenAt(t).open) return t;
    t += 60000;
  }
  return t;
}

/* Next 5-minute bar close strictly after nowMs (UTC boundary). */
export function next5mCloseMs(nowMs) {
  const step = 5 * 60000;
  return Math.floor(Number(nowMs) / step) * step + step;
}

/* Active branch at nowMs: NDX when open, BTC-PERP when NDX closed. */
export function activeBranchFor(nowMs) {
  const ms = Number(nowMs);
  const st = ndxMarketState(ms);
  const inst = st.open ? resolveInstrument('ndx') : resolveInstrument('btc');
  const next5m = next5mCloseMs(ms);
  const nextEval = st.open
    ? next5m
    : (inst && inst.id === 'ndx' ? Math.max(next5m, st.next_open_at_ms) : next5m);
  return {
    now_ms: ms,
    now: new Date(ms).toISOString(),
    active_instrument: inst ? inst.id : 'ndx',
    active_symbol: inst ? inst.data_symbol : 'NDX-USD-PERP',
    display_symbol: inst ? inst.display_symbol : 'NAS100-PERP',
    label: st.open ? 'NDX branch (market open)' : 'BTC branch (NDX market closed: ' + st.reason + ')',
    branch: st.open ? 'ndx' : 'btc',
    ndx_open: st.open,
    ndx_reason: st.reason,
    ndx_market: st,
    next_ndx_open_at: st.next_open_at,
    next_ndx_open_at_ms: st.next_open_at_ms,
    next_eval_at: new Date(nextEval).toISOString(),
    next_eval_at_ms: nextEval,
    page_path: inst && inst.id === 'btc' ? '/trade/BTC-PERP' : '/trade/NAS100-PERP',
    page_url: 'https://next.vestmarkets.com' + (inst && inst.id === 'btc' ? '/trade/BTC-PERP' : '/trade/NAS100-PERP'),
    instrument: inst,
  };
}
