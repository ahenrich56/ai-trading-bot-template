/*
 * Vest Opening Bot - Stage 1 alert engine (pure logic, no DOM, no network).
 *
 * Rules implemented here:
 *  - Alerts only on CLOSED 1-minute candles whose close time is in the market
 *    week: Sunday 18:00 ET through Friday 16:00 ET, skipping the daily
 *    16:00-18:00 ET break.
 *  - Levels: active fair value gaps (3-candle imbalance, minimum gap
 *    fvg_atr_multiple x ATR(14) of the middle candle), the same NY day's
 *    pre-market high/low (built from bar open times 04:00-09:30 NY; the
 *    levels stay available for the whole NY day 04:00-16:00 ET), and round
 *    100-point levels. A touch is candle high/low reaching the zone/level.
 *  - One active alert at a time. After an alert fires the engine stays
 *    "active" until active_release_bars consecutive closed 1m candles do not
 *    touch that alert's level. While active no other alert fires.
 *  - A level + approach direction is locked after firing until rearm_bars
 *    consecutive closed 1m candles do not touch that same level from that
 *    same direction. Any touch resets that counter.
 *  - When several eligible levels are touched on one close, priority is:
 *    pre-market high/low, then round 100, then FVG nearest to the close.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VestBotEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var BAR_MS = 60000;
  var NY_TZ = 'America/New_York';
  var EPS = 1e-9;
  var ATR_PERIOD = 14;
  var ROUND_STEP = 100;

  var DEFAULTS = {
    fvg_atr_multiple: 0.5,
    active_release_bars: 3,
    rearm_bars: 5,
    atr_period: ATR_PERIOD,
    round_step: ROUND_STEP,
    session_reopen_min: 18 * 60,
    session_close_min: 16 * 60,
    premarket_start_min: 4 * 60,
    premarket_build_end_min: 9 * 60 + 30,
    premarket_available_end_min: 16 * 60,
  };
  var WD_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

  var partsFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: NY_TZ,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  var tzFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: NY_TZ,
    timeZoneName: 'short',
  });

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function clamp(v, lo, hi, dflt) {
    var n = Number(v);
    if (!isFinite(n)) return dflt;
    return Math.min(hi, Math.max(lo, n));
  }

  function normalizeSettings(s) {
    s = s || {};
    var mult = clamp(
      s.fvg_atr_multiple !== undefined ? s.fvg_atr_multiple : s.fvgAtrMultiple,
      0.05,
      10,
      0.5
    );
    var release = Math.round(
      clamp(
        s.active_release_bars !== undefined ? s.active_release_bars : s.releaseBars,
        1,
        120,
        3
      )
    );
    var rearm = Math.round(
      clamp(s.rearm_bars !== undefined ? s.rearm_bars : s.rearmBars, 1, 240, 5)
    );
    return {
      fvg_atr_multiple: Math.round(mult * 100) / 100,
      active_release_bars: release,
      rearm_bars: rearm,
      atr_period: ATR_PERIOD,
      round_step: ROUND_STEP,
    };
  }

  function nyParts(ms) {
    var o = {};
    var parts = partsFmt.formatToParts(new Date(ms));
    for (var i = 0; i < parts.length; i++) o[parts[i].type] = parts[i].value;
    var y = Number(o.year);
    var m = Number(o.month);
    var d = Number(o.day);
    var H = Number(o.hour) % 24;
    var M = Number(o.minute);
    var S = Number(o.second);
    return {
      y: y,
      m: m,
      d: d,
      weekday: WD_MAP[o.weekday] !== undefined ? WD_MAP[o.weekday] : new Date(Number(ms)).getUTCDay(),
      H: H,
      M: M,
      S: S,
      minuteOfDay: H * 60 + M,
      secondsOfDay: H * 3600 + M * 60 + S,
      dateKey: y + '-' + pad2(m) + '-' + pad2(d),
      hhmm: pad2(H) + ':' + pad2(M),
    };
  }

  /* Trading day resets at 16:00 ET, matching the futures session close. */
  function tradingDayKey(ms) {
    var p = nyParts(ms);
    var mins = p.minuteOfDay + p.S / 60;
    if (mins < DEFAULTS.session_close_min - EPS) return p.dateKey;
    var d = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }

  /* Market week: Sun 18:00 ET through Fri 16:00 ET; daily 16:00-18:00 ET break. */
  function isMarketOpen(ms) {
    var p = nyParts(ms);
    var mins = p.minuteOfDay + p.S / 60;
    if (p.weekday === 0) return mins >= DEFAULTS.session_reopen_min - EPS;
    if (p.weekday === 6) return false;
    if (p.weekday === 5) return mins <= DEFAULTS.session_close_min + EPS;
    return mins <= DEFAULTS.session_close_min + EPS || mins >= DEFAULTS.session_reopen_min - EPS;
  }

  function nyTzAbbr(ms) {
    var parts = tzFmt.formatToParts(new Date(ms));
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].type === 'timeZoneName') return parts[i].value;
    }
    return 'ET';
  }

  function formatNY(ms, withSeconds) {
    if (ms == null || !isFinite(Number(ms))) return null;
    var p = nyParts(Number(ms));
    return (
      p.dateKey +
      ' ' +
      pad2(p.H) +
      ':' +
      pad2(p.M) +
      (withSeconds !== false ? ':' + pad2(p.S) : '') +
      ' ' +
      nyTzAbbr(Number(ms))
    );
  }

  /* A bar with open time t closes at t + 60000. Window is on the CLOSE time. */
  function inAlertWindow(barOpenTime) {
    return isMarketOpen(Number(barOpenTime) + BAR_MS);
  }

  function inNowWindow(nowMs) {
    return isMarketOpen(Number(nowMs));
  }

  function isPremarketBar(barOpenTime) {
    var p = nyParts(Number(barOpenTime));
    return p.minuteOfDay >= DEFAULTS.premarket_start_min && p.minuteOfDay < DEFAULTS.premarket_build_end_min;
  }

  function trueRangeAt(bars, i) {
    var b = bars[i];
    var p = i > 0 ? bars[i - 1] : null;
    if (!b) return 0;
    if (!p) return b.h - b.l;
    return Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c));
  }

  /* Simple average of the last `period` true ranges ending at `index`. */
  function atrAt(bars, index, period) {
    period = period || ATR_PERIOD;
    if (index == null || index < 0 || index >= bars.length) return null;
    var sum = 0;
    var count = 0;
    for (var i = index; i >= 0 && count < period; i--) {
      sum += trueRangeAt(bars, i);
      count++;
    }
    if (count < period) return null;
    return sum / period;
  }

  function directionHint(prevBar, bar, refPrice) {
    var ref = Number(refPrice);
    if (prevBar && prevBar.c > ref) return 'from above';
    if (prevBar && prevBar.c < ref) return 'from below';
    if (bar.o > ref) return 'from above';
    if (bar.o < ref) return 'from below';
    return bar.c >= ref ? 'from above' : 'from below';
  }

  /*
   * Detect an FVG confirmed by bar c = bars[j], using bars a = bars[j-2],
   * b = bars[j-1], c = bars[j]. The gap is the imbalance between a.high and
   * c.low (bullish) or c.high and a.low (bearish) and must be at least
   * fvg_atr_multiple x ATR(14) measured at the middle candle b.
   */
  function detectFvgAt(bars, j, settings) {
    var s = normalizeSettings(settings);
    if (j < 2 || j >= bars.length) return null;
    var a = bars[j - 2];
    var b = bars[j - 1];
    var c = bars[j];
    var atr = atrAt(bars, j - 1, ATR_PERIOD);
    if (!atr || atr <= 0) return null;
    var minGap = s.fvg_atr_multiple * atr;
    var bull = c.l > a.h && c.l - a.h + EPS >= minGap;
    var bear = !bull && a.l > c.h && a.l - c.h + EPS >= minGap;
    if (!bull && !bear) return null;
    var low = bull ? a.h : c.h;
    var high = bull ? c.l : a.l;
    var closeMs = c.t + BAR_MS;
    return {
      id: 'fvg-' + (bull ? 'bull' : 'bear') + '-' + c.t,
      dir: bull ? 'bullish' : 'bearish',
      low: low,
      high: high,
      mid: (low + high) / 2,
      gap: high - low,
      atr: atr,
      createdBarT: c.t,
      nyDate: tradingDayKey(closeMs),
    };
  }

  /*
   * FVGs that are active at the open of bar j (i.e. confirmed on closes
   * before bar j, and not invalidated by a close before bar j).
   * A bullish FVG is invalidated by a close below its low; a bearish FVG by
   * a close above its high. Only zones confirmed in the same trading day
   * (16:00 ET reset) as the close of bar j are eligible.
   */
  function activeFvgsBefore(bars, j, settings) {
    var s = normalizeSettings(settings);
    if (j == null || j < 1 || j >= bars.length) return [];
    var zones = [];
    for (var i = 2; i < j; i++) {
      var bar = bars[i];
      var kept = [];
      for (var k = 0; k < zones.length; k++) {
        var z = zones[k];
        if (z.dir === 'bullish' && bar.c < z.low - EPS) continue;
        if (z.dir === 'bearish' && bar.c > z.high + EPS) continue;
        kept.push(z);
      }
      zones = kept;
      var f = detectFvgAt(bars, i, s);
      if (f) zones.push(f);
    }
    var dayKey = tradingDayKey(bars[j].t + BAR_MS);
    var out = [];
    for (var m = 0; m < zones.length; m++) {
      var zone = zones[m];
      if (zone.createdBarT < bars[j].t && zone.nyDate === dayKey) out.push(zone);
    }
    return out;
  }

  /*
   * Pre-market high/low for the NY date of bar `alertIndex`: min/max of bars
   * whose open time is 04:00-09:30 NY on that same date. The levels are
   * available for the whole NY day 04:00-16:00 ET and are null outside that
   * range (overnight session / after the 16:00 close). Returns null when no
   * pre-market bars exist (e.g. a forced test before 04:00 NY).
   */
  function computePremarketLevels(bars, alertIndex) {
    if (alertIndex == null) alertIndex = bars.length - 1;
    if (alertIndex < 0 || alertIndex >= bars.length) return null;
    var closeP = nyParts(bars[alertIndex].t + BAR_MS);
    if (closeP.minuteOfDay < DEFAULTS.premarket_start_min - EPS || closeP.minuteOfDay > DEFAULTS.premarket_available_end_min + EPS) {
      return null;
    }
    var dayKey = closeP.dateKey;
    var hi = -Infinity;
    var lo = Infinity;
    var count = 0;
    var firstT = null;
    var lastT = null;
    for (var i = 0; i <= alertIndex; i++) {
      var b = bars[i];
      var p = nyParts(b.t);
      if (p.dateKey !== dayKey) continue;
      if (p.minuteOfDay < DEFAULTS.premarket_start_min || p.minuteOfDay >= DEFAULTS.premarket_build_end_min) continue;
      if (b.h > hi) hi = b.h;
      if (b.l < lo) lo = b.l;
      count++;
      if (firstT === null) firstT = b.t;
      lastT = b.t;
    }
    if (!count) return null;
    return {
      date_ny: dayKey,
      high: hi,
      low: lo,
      bars: count,
      first_bar_open_ny: formatNY(firstT),
      last_bar_open_ny: formatNY(lastT),
    };
  }

  function priorityRank(type) {
    if (type === 'premarket_high' || type === 'premarket_low') return 0;
    if (type === 'round_100') return 1;
    return 2;
  }

  function candidateCmp(a, b) {
    var r = priorityRank(a.level_type) - priorityRank(b.level_type);
    if (r !== 0) return r;
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.level_key < b.level_key ? -1 : a.level_key > b.level_key ? 1 : 0;
  }

  /*
   * All level touches on bar j (last bar of `bars`). Returns candidates
   * sorted by priority; one candidate per level+direction lock key.
   */
  function collectCandidates(bars, j, settings) {
    var s = normalizeSettings(settings);
    var bar = bars[j];
    var prev = j > 0 ? bars[j - 1] : null;
    var premarket = computePremarketLevels(bars, j);
    var fvgs = activeFvgsBefore(bars, j, s);
    var list = [];
    var seen = {};

    function add(c) {
      if (seen[c.lockKey]) return;
      seen[c.lockKey] = true;
      list.push(c);
    }

    function touches(price) {
      return bar.l - EPS <= price && price <= bar.h + EPS;
    }

    function levelCandidate(type, label, key, price, zone) {
      var dir = directionHint(prev, bar, price);
      return {
        level_type: type,
        level_label: label,
        level_key: key,
        level_price: price,
        zone: zone || null,
        direction: dir,
        lockKey: key + '|' + dir,
        distance: Math.abs(bar.c - price),
      };
    }

    if (premarket) {
      if (touches(premarket.high)) {
        add(levelCandidate('premarket_high', 'Pre-market High', 'premarket_high', premarket.high, null));
      }
      if (touches(premarket.low)) {
        add(levelCandidate('premarket_low', 'Pre-market Low', 'premarket_low', premarket.low, null));
      }
    }

    var step = s.round_step;
    var kStart = Math.ceil((bar.l - EPS) / step);
    var kEnd = Math.floor((bar.h + EPS) / step);
    for (var k = kStart; k <= kEnd; k++) {
      var lvl = k * step;
      add(levelCandidate('round_100', 'Round 100 (' + lvl + ')', 'round:' + lvl, lvl, null));
    }

    for (var i = 0; i < fvgs.length; i++) {
      var z = fvgs[i];
      if (bar.h + EPS >= z.low && bar.l - EPS <= z.high) {
        add({
          level_type: 'fvg',
          level_label: 'FVG ' + z.dir,
          level_key: 'fvg:' + z.id,
          level_price: z.mid,
          zone: {
            low: z.low,
            high: z.high,
            direction: z.dir,
            fvg_id: z.id,
            created_bar_time: z.createdBarT,
          },
          direction: directionHint(prev, bar, z.mid),
          lockKey: 'fvg:' + z.id + '|' + directionHint(prev, bar, z.mid),
          distance: Math.abs(bar.c - z.mid),
          fvg: z,
        });
      }
    }

    list.sort(candidateCmp);
    return { candidates: list, premarket: premarket, fvgs: fvgs };
  }

  function analyzeBar(bars, settings) {
    if (!bars || !bars.length) return null;
    var j = bars.length - 1;
    var s = normalizeSettings(settings);
    var collected = collectCandidates(bars, j, s);
    var byLock = {};
    for (var i = 0; i < collected.candidates.length; i++) {
      byLock[collected.candidates[i].lockKey] = collected.candidates[i];
    }
    var bar = bars[j];
    return {
      index: j,
      bar: bar,
      prev: j > 0 ? bars[j - 1] : null,
      premarket: collected.premarket,
      fvgs: collected.fvgs,
      candidates: collected.candidates,
      byLock: byLock,
      inWindow: inAlertWindow(bar.t, s),
      closeNy: formatNY(bar.t + BAR_MS),
      atr: atrAt(bars, j, ATR_PERIOD),
      settings: s,
    };
  }

  function createState() {
    return { activeAlert: null, locks: {} };
  }

  /*
   * Evaluate one newly closed 1m candle. `bars` is ascending and ends with
   * the just-closed candle. Mutates `state` (locks + activeAlert).
   */
  function onBarClose(bars, settings, state) {
    var context = analyzeBar(bars, settings);
    if (!context) return { alert: null, context: null, state: state || createState() };
    var s = context.settings;
    if (!state || typeof state !== 'object') state = createState();
    if (!state.locks) state.locks = {};
    if (state.activeAlert === undefined) state.activeAlert = null;

    var touches = context.byLock;
    var key;

    // 1. Per level+direction locks: reset on any touch, release after rearm_bars untouched closes.
    var lockKeys = Object.keys(state.locks);
    for (var i = 0; i < lockKeys.length; i++) {
      key = lockKeys[i];
      var lock = state.locks[key];
      if (touches[key]) lock.untouched = 0;
      else lock.untouched = (lock.untouched || 0) + 1;
      if (lock.untouched >= s.rearm_bars) delete state.locks[key];
    }

    // 2. Active alert: release after active_release_bars untouched closes.
    if (state.activeAlert) {
      var active = state.activeAlert;
      var stillThere = true;
      if (active.level_type === 'fvg') {
        stillThere = false;
        for (var f = 0; f < context.fvgs.length; f++) {
          if ('fvg:' + context.fvgs[f].id === active.level_key) {
            stillThere = true;
            break;
          }
        }
      } else if (active.level_type === 'premarket_high' || active.level_type === 'premarket_low') {
        stillThere = !!context.premarket;
        if (stillThere) {
          // A level only locks if it was actually touched by the alert bar; premarket exists all window.
          stillThere = true;
        }
      }
      if (!stillThere) {
        state.activeAlert = null;
      } else {
        var touchedActive = false;
        for (var c = 0; c < context.candidates.length; c++) {
          if (context.candidates[c].level_key === active.level_key) {
            touchedActive = true;
            break;
          }
        }
        if (touchedActive) active.untouched = 0;
        else active.untouched = (active.untouched || 0) + 1;
        if (active.untouched >= s.active_release_bars) state.activeAlert = null;
      }
    }

    // 3. Fire at most one alert, only while the market week is open and with none active.
    var alert = null;
    if (context.inWindow && state.activeAlert === null) {
      var chosen = null;
      for (var q = 0; q < context.candidates.length; q++) {
        var cand = context.candidates[q];
        if (!state.locks[cand.lockKey]) {
          chosen = cand;
          break;
        }
      }
      if (chosen) {
        state.locks[chosen.lockKey] = {
          untouched: 0,
          level_key: chosen.level_key,
          level_type: chosen.level_type,
          direction: chosen.direction,
          fired_bar_t: context.bar.t,
        };
        state.activeAlert = {
          level_key: chosen.level_key,
          lockKey: chosen.lockKey,
          level_type: chosen.level_type,
          direction: chosen.direction,
          untouched: 0,
          fired_bar_t: context.bar.t,
        };
        alert = {};
        for (var p in chosen) {
          if (Object.prototype.hasOwnProperty.call(chosen, p)) alert[p] = chosen[p];
        }
        alert.test = false;
        alert.fired_bar_t = context.bar.t;
        alert.fired_at_ny = context.closeNy;
        alert.atr_14 = context.atr;
      }
    }

    return { alert: alert, context: context, state: state };
  }

  /* Forced TEST alert: ignores window/locks, never touches engine state. */
  function makeTestAlert(bars, settings) {
    var context = analyzeBar(bars, settings);
    if (!context) return null;
    var s = context.settings;
    var bar = context.bar;
    var level = Math.round(bar.c / s.round_step) * s.round_step;
    var dir = directionHint(context.prev, bar, level);
    return {
      test: true,
      level_type: 'round_100',
      level_label: 'Round 100 (forced test)',
      level_key: 'round:' + level,
      level_price: level,
      zone: null,
      direction: dir,
      lockKey: 'round:' + level + '|' + dir,
      distance: Math.abs(bar.c - level),
      fired_bar_t: bar.t,
      fired_at_ny: context.closeNy,
      atr_14: context.atr,
    };
  }

  /*
   * Levels to draw on the alert charts: pre-market high/low, round hundreds
   * within the visible 1m range, active FVG zones at the alert bar, and the
   * alert level itself (drawn yellow by the chart module).
   */
  function buildChartLevels(bars, settings, alert) {
    var context = analyzeBar(bars, settings);
    var levels = [];
    if (!context) return { context: null, levels: levels };
    if (context.premarket) {
      levels.push({
        kind: 'premarket_high',
        price: context.premarket.high,
        label: 'PM HIGH',
      });
      levels.push({
        kind: 'premarket_low',
        price: context.premarket.low,
        label: 'PM LOW',
      });
    }
    var lo = Infinity;
    var hi = -Infinity;
    for (var i = 0; i < bars.length; i++) {
      if (bars[i].l < lo) lo = bars[i].l;
      if (bars[i].h > hi) hi = bars[i].h;
    }
    var step = context.settings.round_step;
    var start = Math.ceil((lo - EPS) / step) * step;
    var end = Math.floor((hi + EPS) / step) * step;
    var guard = 0;
    for (var p = start; p <= end + EPS && guard < 200; p += step, guard++) {
      levels.push({ kind: 'round_100', price: p, label: String(p) });
    }
    // Most recent active FVG zones; cap so the chart stays readable.
    var fvgs = context.fvgs.slice(-15);
    for (var f = 0; f < fvgs.length; f++) {
      var z = fvgs[f];
      levels.push({
        kind: 'fvg',
        id: z.id,
        dir: z.dir,
        low: z.low,
        high: z.high,
        price: z.mid,
        created_bar_time: z.createdBarT,
        label: 'FVG',
      });
    }
    if (alert) {
      levels.push({
        kind: 'alert',
        price: alert.level_price,
        zone: alert.zone || null,
        level_type: alert.level_type,
        label: alert.level_label,
        test: !!alert.test,
      });
    }
    return { context: context, levels: levels };
  }

  return {
    BAR_MS: BAR_MS,
    DEFAULTS: DEFAULTS,
    normalizeSettings: normalizeSettings,
    nyParts: nyParts,
    formatNY: formatNY,
    tradingDayKey: tradingDayKey,
    isMarketOpen: isMarketOpen,
    inAlertWindow: inAlertWindow,
    inNowWindow: inNowWindow,
    isPremarketBar: isPremarketBar,
    trueRangeAt: trueRangeAt,
    atrAt: atrAt,
    directionHint: directionHint,
    detectFvgAt: detectFvgAt,
    activeFvgsBefore: activeFvgsBefore,
    computePremarketLevels: computePremarketLevels,
    collectCandidates: collectCandidates,
    analyzeBar: analyzeBar,
    createState: createState,
    onBarClose: onBarClose,
    makeTestAlert: makeTestAlert,
    buildChartLevels: buildChartLevels,
  };
});
