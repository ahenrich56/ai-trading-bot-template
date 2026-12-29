/*
 * Vest Opening Bot - Stage 2/3 risk, validation and cap logic (pure, no DOM).
 *
 * Shared by the local server (Node require) and the extension content script
 * (global VestBotRisk). The hard caps live here so no model answer, prompt or
 * UI action can override them.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VestBotRisk = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var ACCOUNT_NUMBER = '1002';
  var ACCOUNT_ID = '00000000-0000-4000-8000-000000001002';
  // Live Account A (same bot, same signals, same lot logic). Auto-disarm on
  // equity/drawdown is OFF (the operator 2026-12-23): baseline and floor are stored
  // at the current equity (zero drawdown), and Account A keeps trading until
  // the operator disarms it by hand. Room guard uses Vest's max_drawdown_limit.
  var ACCOUNT_A_NUMBER = '1001';
  var ACCOUNT_A_ID = '00000000-0000-4000-8000-000000001001';
  var LIVEA_DRAWDOWN_STOP_USD = 0;
  var SYMBOL = 'NDX-USD-PERP';
  var BTC_SYMBOL = 'BTC-PERP';
  var BTC_TAKER_FEE_RATE = 0.0001;
  var BTC_TICK = 0.1;
  var BTC_SIZE_POWER_PERCENT = 25;
  var BTC_LEVERAGE = 50;
  var BTC_CONTRACT_SIZE = 1; // 1 lot = 1 BTC = $1 P&L per $1 price move
  var NDX_HOLIDAYS = {
    '2026-01-01': 1, '2026-01-19': 1, '2026-02-16': 1, '2026-04-03': 1, '2026-05-25': 1,
    '2026-06-19': 1, '2026-07-03': 1, '2026-09-07': 1, '2026-11-26': 1, '2026-12-25': 1,
    '2027-01-01': 1, '2027-01-18': 1, '2027-02-15': 1, '2027-03-26': 1, '2027-05-31': 1,
    '2027-06-18': 1, '2027-07-05': 1, '2027-09-06': 1, '2027-11-25': 1, '2027-12-24': 1, '2027-12-31': 1
  };
  // Live Account B limits: no per-trade risk cap, one live position, and ONE
  // account-level boundary: the $995 drawdown floor ($5 above Vest's $990 max
  // drawdown fail). There is NO day loss stop and NO hard stop. Size rule for
  // both accounts: base order value = 20% of 50x equity (10x equity), then
  // cut lots if the loss at the stop is bigger than the room to the floor.
  var STARTING_EQUITY_USD = 1000;
  var MAX_DRAWDOWN_LIMIT_USD = 990;
  var LIVE_MAX_OPEN_POSITIONS = 1;
  var LIVE_EQUITY_FLOOR_USD = 995;
  // Sim route on Vest Account B (2026-12-26, ): the paper take is
  // copied to a real Vest ticket on Account B only, sized to fit the room
  // above Vest's own max_drawdown_limit ($990). The legacy $995 floor and its
  // paper/auto-rearm path stay unchanged for the old route.
  var SIMB_FLOOR_USD = 990;
  var LIVE_SIZE_POWER_PERCENT = 20;
  var LIVE_SIZE_LEVERAGE = 50;
  var LIVE_SIZE_ORDER_MULTIPLIER = (LIVE_SIZE_POWER_PERCENT / 100) * LIVE_SIZE_LEVERAGE; // 10x equity
  // Fixed-dollar-risk sizing (2026-12-23): $5 risk per trade for paper calls
  // and Account B helpers. Account A (2026-12-24) sizes from its real room to
  // the Vest hard floor instead; FIXED_RISK_USD is no longer its ceiling.
  var FIXED_RISK_USD = 5;
  // Account A room-fraction sizing (2026-12-24): risk_fraction is the share of
  // room (equity - Vest max_drawdown_limit) to risk, from 0.1 to 1.0. Default
  // 0.5 when the brain leaves it out. Never more than the room.
  var RISK_FRACTION_DEFAULT = 0.5;
  var RISK_FRACTION_MIN = 0.1;
  var RISK_FRACTION_MAX = 1.0;
  // Confidence-scaled risk (2026-12-23): base $5, strong 1.5x ($7.50), very
  // strong 2x ($10). Fields come from the bot's own learning/scoring output:
  // setup_weight (learned score, range 0.5-1.5), side_weight (range 0.25-1.5),
  // market_context.trend_5m (up/down/flat/unknown) and planned_r.
  var CONFIDENCE_STRONG_MULTIPLIER = 1.5;
  var CONFIDENCE_VERY_STRONG_MULTIPLIER = 2;
  var CONFIDENCE_STRONG_SETUP_WEIGHT = 1.15;
  var CONFIDENCE_TOP_SETUP_WEIGHT = 1.5;
  var CONFIDENCE_MIN_SIDE_WEIGHT = 1.0; // 2x needs side_weight above this
  var CONFIDENCE_MAX_PLANNED_R = 1.0; // 2x needs target within 1R
  var SLIDER_STEP_PERCENT = 1;
  var SLIDER_MIN_PERCENT = 1;
  // Legacy paper-info constants (paper ledger sizing info stays unchanged).
  var MAX_LOSS_USD = 10;
  var MAX_TRADES_PER_DAY = 2;
  var DAY_STOP_USD = 25;
  var DRAWDOWN_BUFFER_USD = 2;
  var DRAWDOWN_RISK_DIVISOR = 4;
  var LOT_STEP = 0.0001;
  var MIN_LOT = 0.0001;
  var MAX_LOT = 1000;
  var POINT_VALUE_PER_LOT = 1;
  var TAKER_FEE_RATE = 0.000025;
  var MAKER_FEE_RATE = 0;
  var LEVERAGE = '50';
  var SLIPPAGE_BUFFER_POINTS = 2;
  var MAX_DECISION_AGE_MS = 90000;
  // AI-confirmed entries: skip if price is past the stop or farther than this
  // fraction of the stop distance from the entry (stale/chase guard).
  var AI_ENTRY_MAX_DRIFT_R = 0.35;
  var DAY_RESET_MIN = 16 * 60; // 16:00 ET: daily break starts and trading day resets
  var SESSION_REOPEN_MIN = 18 * 60; // 18:00 ET Sunday / after daily break
  var ENTRY_CUTOFF_MIN = 15 * 60 + 58; // no new entries in the last 2 minutes before 16:00 ET
  var CLOSE_MIN = 16 * 60; // flat at 16:00 ET daily break

  var REQUIRED_KEYS = ['action', 'side', 'entry_type', 'entry', 'stop', 'target', 'lot', 'reason'];

  var tzParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  var WD_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function nyParts(ms) {
    var o = {};
    var parts = tzParts.formatToParts(new Date(ms));
    for (var i = 0; i < parts.length; i++) o[parts[i].type] = parts[i].value;
    var H = Number(o.hour) % 24;
    var M = Number(o.minute);
    var S = Number(o.second);
    return {
      y: Number(o.year),
      m: Number(o.month),
      d: Number(o.day),
      weekday: WD_MAP[o.weekday] !== undefined ? WD_MAP[o.weekday] : new Date(ms).getUTCDay(),
      H: H,
      M: M,
      S: S,
      minuteOfDay: H * 60 + M,
      secondsOfDay: H * 3600 + M * 60 + S,
      dateKey: Number(o.year) + '-' + pad2(Number(o.month)) + '-' + pad2(Number(o.day)),
    };
  }

  /* Trading day resets at 16:00 ET (not midnight). The key is the NY date of
   * the upcoming 16:00 close, matching the futures trading day. */
  function tradingDayKey(ms) {
    var p = nyParts(ms);
    var mins = p.minuteOfDay + p.S / 60;
    if (mins < DAY_RESET_MIN - 1e-9) return p.dateKey;
    var d = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }

  /* Market week: Sunday 18:00 ET through Friday 16:00 ET, skipping the daily
   * 16:00-18:00 ET break. Boundary at 16:00 ET is the last close; 18:00 ET is
   * the reopen. */
  function isMarketOpen(ms) {
    var p = nyParts(ms);
    var mins = p.minuteOfDay + p.S / 60;
    if (NDX_HOLIDAYS[p.dateKey] && mins < SESSION_REOPEN_MIN - 1e-9) return false;
    if (p.weekday === 0) return mins >= SESSION_REOPEN_MIN - 1e-9;
    if (p.weekday === 6) return false;
    if (p.weekday === 5) return mins < CLOSE_MIN - 1e-9;
    // Monday-Thursday: open from 18:00 previous evening to 16:00, then reopen 18:00.
    return mins < CLOSE_MIN - 1e-9 || mins >= SESSION_REOPEN_MIN - 1e-9;
  }

  function inEntryWindow(nowMs) {
    if (!isMarketOpen(nowMs)) return false;
    var p = nyParts(nowMs);
    var mins = p.minuteOfDay + p.S / 60;
    if (p.weekday >= 1 && p.weekday <= 5 && mins >= ENTRY_CUTOFF_MIN - 1e-9 && mins <= CLOSE_MIN + 1e-9) return false;
    return true;
  }

  function isPastTimeout(nowMs) {
    var p = nyParts(nowMs);
    var mins = p.minuteOfDay + p.S / 60;
    if (p.weekday === 0) return mins < SESSION_REOPEN_MIN - 1e-9;
    if (p.weekday === 6) return true;
    if (p.weekday === 5) return mins >= CLOSE_MIN - 1e-9;
    // Monday-Thursday: flat during the 16:00-18:00 ET break.
    return mins >= CLOSE_MIN - 1e-9 && mins < SESSION_REOPEN_MIN - 1e-9;
  }

  /*
   * Per-trade risk cap tied to the live Vest max_drawdown_limit:
   *   cap = min($10, max(0, (balance - max_drawdown_limit - $2) / 4))
   * The floor comes from Vest's own account data, never a hardcoded number.
   */
  function computeRiskCap(params) {
    var p = params || {};
    var balance = Number(p.balance !== undefined ? p.balance : p.equity);
    var floor = Number(p.maxDrawdownLimit !== undefined ? p.maxDrawdownLimit : p.drawdownFloor);
    var absoluteMax = Number.isFinite(Number(p.maxLossUsd)) ? Number(p.maxLossUsd) : MAX_LOSS_USD;
    var buffer = Number.isFinite(Number(p.bufferUsd)) ? Number(p.bufferUsd) : DRAWDOWN_BUFFER_USD;
    var divisor = Number.isFinite(Number(p.divisor)) && Number(p.divisor) > 0 ? Number(p.divisor) : DRAWDOWN_RISK_DIVISOR;
    var valid = Number.isFinite(balance) && balance > 0 && Number.isFinite(floor) && floor > 0;
    var rawCap = valid ? Math.max(0, (balance - floor - buffer) / divisor) : 0;
    var capUsd = valid ? Math.min(absoluteMax, rawCap) : 0;
    var reasons = [];
    if (!Number.isFinite(balance) || balance <= 0) reasons.push('account balance is unknown');
    if (!Number.isFinite(floor) || floor <= 0) reasons.push('Vest max_drawdown_limit is unknown');
    return {
      valid: valid,
      balance: Number.isFinite(balance) ? balance : null,
      maxDrawdownLimit: Number.isFinite(floor) ? floor : null,
      maxLossUsd: absoluteMax,
      bufferUsd: buffer,
      divisor: divisor,
      rawCapUsd: Math.round(rawCap * 1e6) / 1e6,
      capUsd: Math.round(capUsd * 1e6) / 1e6,
      reasons: reasons,
    };
  }

  function floorToStep(v, step) {
    step = step || LOT_STEP;
    if (!Number.isFinite(Number(v))) return 0;
    var n = Math.floor(Number(v) / step + 1e-9) * step;
    return Math.round(n * 10000) / 10000;
  }

  function roundLot(v) {
    return floorToStep(v, LOT_STEP);
  }

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function parseStrictJson(raw) {
    if (typeof raw !== 'string') return { ok: false, value: null, errors: ['answer is not text'] };
    var text = raw.trim();
    if (!text) return { ok: false, value: null, errors: ['answer is empty'] };
    if (text.charAt(0) === '`' || text.indexOf('```') >= 0) {
      return { ok: false, value: null, errors: ['markdown or code fence is not allowed'] };
    }
    if (text.charAt(0) !== '{' || text.charAt(text.length - 1) !== '}') {
      return { ok: false, value: null, errors: ['answer must be one JSON object and nothing else'] };
    }
    var value;
    try {
      value = JSON.parse(text);
    } catch (e) {
      return { ok: false, value: null, errors: ['invalid JSON: ' + ((e && e.message) || e)] };
    }
    if (!isPlainObject(value)) return { ok: false, value: null, errors: ['answer is not a JSON object'] };
    return { ok: true, value: value, errors: [] };
  }

  function validateDecision(raw, ctx) {
    ctx = ctx || {};
    var out = { valid: false, errors: [], late: false, decision: null };
    var nowMs = Number.isFinite(Number(ctx.nowMs)) ? Number(ctx.nowMs) : Date.now();
    var alertMs = Number(ctx.alertTimeMs);
    var maxAge = Number.isFinite(Number(ctx.maxAgeMs)) ? Number(ctx.maxAgeMs) : MAX_DECISION_AGE_MS;
    if (ctx.alertTimeMs !== undefined && ctx.alertTimeMs !== null && Number.isFinite(alertMs)) {
      if (nowMs - alertMs > maxAge) {
        out.late = true;
        out.errors.push('late answer (' + Math.round(nowMs - alertMs) + 'ms after alert close; limit ' + maxAge + 'ms)');
      }
    }
    var parsed = parseStrictJson(raw);
    if (!parsed.ok) {
      out.errors = out.errors.concat(parsed.errors);
      return out;
    }
    var v = parsed.value;
    var keys = Object.keys(v);
    for (var k = 0; k < REQUIRED_KEYS.length; k++) {
      if (!Object.prototype.hasOwnProperty.call(v, REQUIRED_KEYS[k])) out.errors.push('missing key: ' + REQUIRED_KEYS[k]);
    }
    for (var x = 0; x < keys.length; x++) {
      if (REQUIRED_KEYS.indexOf(keys[x]) < 0) out.errors.push('unexpected key: ' + keys[x]);
    }
    if (out.errors.length) return out;

    if (v.action !== 'trade' && v.action !== 'skip') out.errors.push('action must be trade or skip');
    if (v.side !== 'long' && v.side !== 'short') out.errors.push('side must be long or short');
    if (v.entry_type !== 'market' && v.entry_type !== 'limit') out.errors.push('entry_type must be market or limit');
    if (typeof v.reason !== 'string' || !v.reason.trim()) out.errors.push('reason must be a non-empty string');
    else if (v.reason.length > 2000) out.errors.push('reason is too long');

    var entry = v.entry;
    if (v.entry_type === 'market') {
      if (entry !== null && !(typeof entry === 'number' && Number.isFinite(entry) && entry > 0)) {
        out.errors.push('market entry must be null or a finite positive number');
      }
    } else if (v.entry_type === 'limit') {
      if (!(typeof entry === 'number' && Number.isFinite(entry) && entry > 0)) {
        out.errors.push('limit entry must be a finite positive number');
      }
    }
    if (!(typeof v.stop === 'number' && Number.isFinite(v.stop))) out.errors.push('stop must be a finite number');
    if (!(typeof v.target === 'number' && Number.isFinite(v.target))) out.errors.push('target must be a finite number');
    if (!(typeof v.lot === 'number' && Number.isFinite(v.lot))) out.errors.push('lot must be a finite number');
    if (out.errors.length) return out;

    if (v.action === 'trade') {
      if (!(v.stop > 0)) out.errors.push('stop must be positive for a trade');
      if (!(v.target > 0)) out.errors.push('target must be positive for a trade');
      if (!(v.lot >= MIN_LOT)) out.errors.push('lot is below the minimum 0.0001');
      if (v.lot > MAX_LOT) out.errors.push('lot is unreasonably large (over ' + MAX_LOT + ')');

      var marketRef = Number(ctx.referencePrice);
      var ref = v.entry_type === 'limit' ? v.entry : marketRef;
      if (v.entry_type === 'limit' && !(Number.isFinite(marketRef) && marketRef > 0)) {
        out.errors.push('reference price is missing for limit validation');
      } else if (v.entry_type === 'limit' && Math.abs(v.entry - marketRef) > marketRef * 0.02) {
        out.errors.push('limit entry is out of range (more than 2% from reference)');
      }
      if (!(Number.isFinite(ref) && ref > 0)) {
        out.errors.push('reference price is missing for validation');
      } else {
        if (v.entry_type === 'market' && entry !== null && Math.abs(entry - ref) > ref * 0.02) {
          out.errors.push('market entry reference is out of range (more than 2% from reference)');
        }
        var stopDist = Math.abs(ref - v.stop);
        var targetDist = Math.abs(v.target - ref);
        if (v.side === 'long') {
          if (!(v.stop < ref - 0.24)) out.errors.push('long stop must be below entry/reference');
          if (!(v.target > ref + 0.24)) out.errors.push('long target must be above entry/reference');
        } else {
          if (!(v.stop > ref + 0.24)) out.errors.push('short stop must be above entry/reference');
          if (!(v.target < ref - 0.24)) out.errors.push('short target must be below entry/reference');
        }
        if (stopDist < 0.25) out.errors.push('stop distance is below one tick ($0.25)');
        if (stopDist > ref * 0.05) out.errors.push('stop distance is over 5% of price (out of range)');
        if (targetDist < 0.25) out.errors.push('target distance is below one tick ($0.25)');
        if (targetDist > ref * 0.10) out.errors.push('target distance is over 10% of price (out of range)');
        if (stopDist > 0 && ctx.noRewardRiskRange !== true) {
          var rr = targetDist / stopDist;
          if (rr < 1.0) out.errors.push('reward/risk is below 1.0 (out of range)');
          if (rr > 5.0) out.errors.push('reward/risk is over 5.0 (out of range)');
        }
      }
    } else {
      if (v.lot < 0 || v.stop < 0 || v.target < 0) out.errors.push('skip numbers cannot be negative');
      if (entry !== null && !(typeof entry === 'number' && Number.isFinite(entry))) out.errors.push('skip entry must be null or a number');
    }

    if (out.errors.length) return out;
    out.valid = true;
    out.decision = {
      action: v.action,
      side: v.side,
      entry_type: v.entry_type,
      entry: entry,
      stop: v.stop,
      target: v.target,
      lot: v.lot,
      reason: v.reason.trim(),
    };
    return out;
  }

  function safeSkipDecision(parsedMaybe, reason, extra) {
    var p = parsedMaybe && typeof parsedMaybe === 'object' ? parsedMaybe : {};
    var side = p.side === 'short' ? 'short' : 'long';
    var et = p.entry_type === 'limit' ? 'limit' : 'market';
    return Object.assign(
      {
        action: 'skip',
        side: side,
        entry_type: et,
        entry: typeof p.entry === 'number' && Number.isFinite(p.entry) ? p.entry : null,
        stop: typeof p.stop === 'number' && Number.isFinite(p.stop) ? p.stop : 0,
        target: typeof p.target === 'number' && Number.isFinite(p.target) ? p.target : 0,
        lot: typeof p.lot === 'number' && Number.isFinite(p.lot) ? p.lot : 0,
        reason: String(reason || 'skip'),
      },
      extra || {}
    );
  }

  /*
   * Max size so the worst planned loss (stop distance + slippage buffer, plus
   * round-trip taker fees) is at most maxLossUsd, rounded DOWN to the ticket's
   * minimum lot step. Value per point: 1.0 lot = $1.00 per index point (0.0001
   * lot = $0.0001 per point, confirmed from the Vest ticket preview).
   */
  function sizeTrade(params) {
    var p = params || {};
    var entry = Number(p.entryPrice);
    var stop = Number(p.stopPrice);
    var maxLoss = Number.isFinite(Number(p.maxLossUsd)) ? Number(p.maxLossUsd) : MAX_LOSS_USD;
    var step = Number.isFinite(Number(p.lotStep)) ? Number(p.lotStep) : LOT_STEP;
    var pointValue = Number.isFinite(Number(p.pointValuePerLot)) ? Number(p.pointValuePerLot) : POINT_VALUE_PER_LOT;
    var feeRate = Number.isFinite(Number(p.takerFeeRate)) ? Number(p.takerFeeRate) : TAKER_FEE_RATE;
    var buffer = Number.isFinite(Number(p.slippageBufferPoints)) ? Number(p.slippageBufferPoints) : SLIPPAGE_BUFFER_POINTS;
    var res = {
      ok: false,
      maxLot: 0,
      requestedLot: 0,
      finalLot: 0,
      capped: false,
      stopDistance: 0,
      riskAtStop: null,
      riskWithBuffer: null,
      lossPerLot: null,
      reasons: [],
      maxLossUsd: maxLoss,
    };
    if (!(entry > 0)) {
      res.reasons.push('entry price must be positive');
      return res;
    }
    if (!(stop > 0)) {
      res.reasons.push('stop price must be positive');
      return res;
    }
    var stopDist = Math.abs(entry - stop);
    if (!(stopDist > 0)) {
      res.reasons.push('stop distance is zero');
      return res;
    }
    var feePerLotRoundTrip = entry * 2 * feeRate;
    var lossPerLot = (stopDist + buffer) * pointValue + feePerLotRoundTrip;
    var usable = maxLoss - 1e-9;
    var maxLot = floorToStep(usable / lossPerLot, step);
    res.stopDistance = stopDist;
    res.lossPerLot = lossPerLot;
    res.maxLot = maxLot;
    res.riskWithBuffer = Math.round(maxLot * lossPerLot * 1e6) / 1e6;
    res.riskAtStop = Math.round((maxLot * stopDist * pointValue + maxLot * feePerLotRoundTrip) * 1e6) / 1e6;
    if (maxLot < step - 1e-12) {
      res.reasons.push('risk cap leaves less than the minimum lot ' + step);
      return res;
    }
    if (res.riskWithBuffer > maxLoss + 1e-9) {
      res.reasons.push('computed risk exceeds max loss');
      return res;
    }
    var requested = Number.isFinite(Number(p.requestedLot)) && Number(p.requestedLot) > 0 ? Number(p.requestedLot) : maxLot;
    var requestedFloor = floorToStep(requested, step);
    var finalLot = floorToStep(Math.min(requestedFloor, maxLot), step);
    if (finalLot < step - 1e-12) {
      res.reasons.push('requested lot rounds below the minimum lot');
      return res;
    }
    res.ok = true;
    res.requestedLot = requestedFloor;
    res.finalLot = finalLot;
    res.capped = requestedFloor > finalLot + 1e-12;
    res.riskAtStop = Math.round((finalLot * stopDist * pointValue + finalLot * feePerLotRoundTrip) * 1e6) / 1e6;
    res.riskWithBuffer = Math.round(finalLot * lossPerLot * 1e6) / 1e6;
    return res;
  }

  function finitePos(v) {
    return Number.isFinite(Number(v)) && Number(v) > 0;
  }

  /*
   * Vest ticket TP/SL price steps are 0.25. Round in the safe direction:
   * long stop/target UP (less risk), short stop/target DOWN (less risk).
   */
  var TPSL_TICK = 0.25;
  function tickStep(v) {
    var t = Number(v);
    return Number.isFinite(t) && t > 0 ? t : TPSL_TICK;
  }
  function roundTickUp(v, tick) {
    var n = Number(v);
    var t = tickStep(tick);
    if (!Number.isFinite(n)) return NaN;
    return Math.round(Math.ceil(n / t - 1e-7) * t * 1e6) / 1e6;
  }
  function roundTickDown(v, tick) {
    var n = Number(v);
    var t = tickStep(tick);
    if (!Number.isFinite(n)) return NaN;
    return Math.round(Math.floor(n / t + 1e-7) * t * 1e6) / 1e6;
  }
  function roundTpslLevels(side, stop, target, tick) {
    var isShort = side === 'short';
    var t = tickStep(tick);
    return {
      stop: isShort ? roundTickDown(stop, t) : roundTickUp(stop, t),
      target: isShort ? roundTickDown(target, t) : roundTickUp(target, t),
    };
  }

  function accountIdFor(number) {
    var n = String(number === undefined || number === null ? '' : number);
    if (n === ACCOUNT_NUMBER) return ACCOUNT_ID;
    if (n === ACCOUNT_A_NUMBER) return ACCOUNT_A_ID;
    return null;
  }

  /*
   * Live order size rule (both accounts, same rule):
   *   base order value = 20% of Vest buying power at 50x = 20% * 50 * equity
   *                    = 10 * equity (USD order value)
   *   base lots = floor(base order value / entry price) to the lot step
   *   loss at stop = lots * |entry - stop| in points (1 lot = $1/point)
   *   room = equity - floor
   *   if loss at stop > room: lots = floor(room / stop distance)
   * Never round up. Never return ok when the loss at the stop exceeds the room.
   */
  function sizeLiveOrder(params) {
    var p = params || {};
    var equity = Number(p.equity);
    var floor = Number(p.floorEquity !== undefined ? p.floorEquity : p.floorEquityUsd);
    var entry = Number(p.entryPrice);
    var stop = Number(p.stopPrice);
    var step = Number.isFinite(Number(p.lotStep)) ? Number(p.lotStep) : LOT_STEP;
    var leverage = Number.isFinite(Number(p.leverage)) && Number(p.leverage) > 0 ? Number(p.leverage) : LIVE_SIZE_LEVERAGE;
    var pct = Number.isFinite(Number(p.powerPercent)) && Number(p.powerPercent) > 0 ? Number(p.powerPercent) : LIVE_SIZE_POWER_PERCENT;
    var res = {
      ok: false,
      reason: null,
      equityUsd: null,
      floorEquityUsd: null,
      roomUsd: null,
      leverage: leverage,
      powerPercent: pct,
      orderMultiplier: Math.round((pct / 100) * leverage * 1e6) / 1e6,
      baseOrderValueUsd: null,
      baseLots: 0,
      lots: 0,
      orderValueUsd: null,
      marginUsd: null,
      stopDistancePoints: null,
      baseRiskAtStopUsd: null,
      riskAtStopUsd: null,
      roomLeftAfterStopUsd: null,
      stopAdjusted: false,
      lotStep: step,
    };
    if (!(entry > 0)) { res.reason = 'entry price must be positive'; return res; }
    if (!(equity > 0)) { res.reason = 'equity must be positive'; return res; }
    if (!(floor > 0)) { res.reason = 'floor equity must be positive'; return res; }
    res.equityUsd = Math.round(equity * 1e6) / 1e6;
    res.floorEquityUsd = Math.round(floor * 1e6) / 1e6;
    var room = equity - floor;
    res.roomUsd = Math.round(room * 1e6) / 1e6;
    if (!(room > 0)) { res.reason = 'equity is at or below the floor (room $0)'; return res; }
    if (!(stop > 0)) { res.reason = 'stop price must be positive'; return res; }
    var stopDist = Math.abs(entry - stop);
    if (!(stopDist > 0)) { res.reason = 'stop distance is zero'; return res; }
    res.stopDistancePoints = Math.round(stopDist * 1e6) / 1e6;
    var baseOrderValue = equity * leverage * (pct / 100);
    res.baseOrderValueUsd = round2(baseOrderValue);
    var baseLots = floorToStep(baseOrderValue / entry, step);
    if (baseLots > MAX_LOT) baseLots = MAX_LOT;
    res.baseLots = baseLots;
    var baseRisk = baseLots * stopDist;
    res.baseRiskAtStopUsd = round2(baseRisk);
    var lots = baseLots;
    if (baseRisk > room + 1e-9) {
      lots = floorToStep(room / stopDist, step);
      res.stopAdjusted = true;
    }
    if (lots > MAX_LOT) lots = MAX_LOT;
    res.lots = lots;
    if (!(lots >= MIN_LOT)) {
      res.reason = 'loss at stop exceeds room: the largest lot that fits the room is below the minimum lot ' + MIN_LOT;
      return res;
    }
    if (lots * stopDist > room + 1e-9) {
      res.reason = 'loss at stop exceeds room';
      return res;
    }
    res.orderValueUsd = round2(lots * entry);
    res.marginUsd = round2((lots * entry) / leverage);
    res.riskAtStopUsd = round2(lots * stopDist);
    res.roomLeftAfterStopUsd = round2(room - lots * stopDist);
    res.ok = true;
    return res;
  }

  /*
   * Fixed-dollar-risk sizing (Account A and new paper calls, 2026-12-23):
   * the dollar loss at the stop is the same on every trade.
   *   lots = fixed risk USD / (|entry - stop| in points x point value per lot)
   * 1 lot = $1 per point on NDX-USD-PERP (POINT_VALUE_PER_LOT = 1).
   * Rounded DOWN to Vest's lot step (0.0001): never round up, so the loss at
   * the stop is at most the fixed amount. If the computed size is below Vest's
   * minimum lot, ok=false (the caller logs it and skips the trade).
   * Conversion to Vest's order ticket the same way as the live path:
   *   order value USD = lots x entry price
   *   margin USD = order value / 50x leverage
   *   size percent slider = order value / (50 x equity) x 100 (1% step, min 1%)
   * Optional roomUsd = equity - floor: if the loss at the stop is bigger than
   * the room to the floor, ok=false (skip, never send more risk than the room).
   */
  /*
   * BTC-PERP sizing (2026-12-25): base rate 25% of 50x equity, then cut to fit
   * the room above the account floor. 1 lot = 1 BTC = $1 per $1 move.
   * Taker fee 0.0001 per side is included in the risk at stop:
   *   risk per lot = stop distance x point value + feeRate x (entry + stop) x contract size
   * Lots are rounded DOWN to 0.0001. ok=false when the risk at stop exceeds the
   * room or the room-fit lot is below the minimum lot. Never sends more risk than room.
   */
  function sizeBtcOrder(params) {
    var p = params || {};
    var equity = Number(p.equity);
    var floor = Number(p.floorEquity !== undefined ? p.floorEquity : p.floorEquityUsd);
    var entry = Number(p.entryPrice !== undefined ? p.entryPrice : p.entry);
    var stop = Number(p.stopPrice !== undefined ? p.stopPrice : p.stop);
    var step = Number.isFinite(Number(p.lotStep)) ? Number(p.lotStep) : LOT_STEP;
    var leverage = Number.isFinite(Number(p.leverage)) && Number(p.leverage) > 0 ? Number(p.leverage) : BTC_LEVERAGE;
    var pct = Number.isFinite(Number(p.powerPercent)) && Number(p.powerPercent) > 0 ? Number(p.powerPercent) : BTC_SIZE_POWER_PERCENT;
    var feeRate = Number.isFinite(Number(p.takerFeeRate)) ? Number(p.takerFeeRate) : BTC_TAKER_FEE_RATE;
    var contractSize = Number.isFinite(Number(p.contractSize)) && Number(p.contractSize) > 0 ? Number(p.contractSize) : BTC_CONTRACT_SIZE;
    var pointValue = Number.isFinite(Number(p.pointValuePerLot)) ? Number(p.pointValuePerLot) : POINT_VALUE_PER_LOT;
    var res = {
      ok: false, reason: null, sizeMethod: 'btc_power_25_room_cut', assetClass: 'crypto', symbol: BTC_SYMBOL,
      equityUsd: null, floorEquityUsd: null, roomUsd: null,
      leverage: leverage, powerPercent: pct, orderMultiplier: Math.round((pct / 100) * leverage * 1e6) / 1e6,
      peakOrderValueUsd: null, peakLots: 0, baseOrderValueUsd: null, baseLots: 0, lots: 0,
      orderValueUsd: null, marginUsd: null, lotValueUsd: null, contractSize: contractSize,
      takerFeeRate: feeRate, feePerSideUsd: null, feesEntryUsd: null, feesExitEstUsd: null, feesRoundTripUsd: null,
      stopDistancePoints: null, riskPerLotUsd: null, baseRiskAtStopUsd: null, riskAtStopUsd: null,
      baseRiskExFeesUsd: null, riskAtStopExFeesUsd: null, roomLeftAfterStopUsd: null, roomLeftAfterStopExFeesUsd: null,
      stopAdjusted: false, lotStep: step,
    };
    if (!(entry > 0)) { res.reason = 'entry price must be positive'; return res; }
    if (!(equity > 0)) { res.reason = 'equity must be positive'; return res; }
    if (!(floor > 0)) { res.reason = 'hard floor must be positive'; return res; }
    res.equityUsd = Math.round(equity * 1e6) / 1e6;
    res.floorEquityUsd = Math.round(floor * 1e6) / 1e6;
    var room = equity - floor;
    res.roomUsd = Math.round(room * 1e6) / 1e6;
    if (!(room > 0)) { res.reason = 'equity is at or below the hard floor (room $0)'; return res; }
    if (!(stop > 0)) { res.reason = 'stop price must be positive'; return res; }
    var stopDist = Math.abs(entry - stop);
    if (!(stopDist > 0)) { res.reason = 'stop distance is zero'; return res; }
    res.stopDistancePoints = Math.round(stopDist * 1e6) / 1e6;
    var peakOrderValue = equity * leverage * (pct / 100);
    res.peakOrderValueUsd = round2(peakOrderValue);
    res.baseOrderValueUsd = round2(peakOrderValue);
    var peakLots = floorToStep(peakOrderValue / (entry * contractSize), step);
    if (peakLots > MAX_LOT) peakLots = MAX_LOT;
    res.peakLots = peakLots;
    res.baseLots = peakLots;
    var feePerLot = feeRate * entry * contractSize + feeRate * stop * contractSize;
    var riskPerLot = stopDist * pointValue + feePerLot;
    res.riskPerLotUsd = Math.round(riskPerLot * 1e6) / 1e6;
    res.baseRiskAtStopUsd = round2(peakLots * riskPerLot);
    res.baseRiskExFeesUsd = round2(peakLots * stopDist * pointValue);
    var lots = peakLots;
    if (peakLots * riskPerLot > room + 1e-9) {
      lots = floorToStep(room / riskPerLot, step);
      res.stopAdjusted = true;
    }
    if (lots > MAX_LOT) lots = MAX_LOT;
    res.lots = lots;
    if (!(lots >= MIN_LOT)) {
      res.reason = 'risk at stop exceeds room: the largest BTC lot that fits the room is below the minimum lot ' + MIN_LOT;
      return res;
    }
    var riskTotal = lots * riskPerLot;
    if (riskTotal > room + 1e-9) { res.reason = 'risk at stop exceeds room'; return res; }
    res.orderValueUsd = round2(lots * entry * contractSize);
    res.marginUsd = round2((lots * entry * contractSize) / leverage);
    res.lotValueUsd = Math.round(entry * contractSize * 1e6) / 1e6;
    res.feesEntryUsd = Math.round(lots * feeRate * entry * contractSize * 1e6) / 1e6;
    res.feesExitEstUsd = Math.round(lots * feeRate * stop * contractSize * 1e6) / 1e6;
    res.feesRoundTripUsd = Math.round((res.feesEntryUsd + res.feesExitEstUsd) * 1e6) / 1e6;
    res.feePerSideUsd = Math.round(lots * feeRate * entry * contractSize * 1e6) / 1e6;
    res.riskAtStopUsd = Math.round(riskTotal * 1e6) / 1e6;
    res.riskAtStopExFeesUsd = Math.round(lots * stopDist * pointValue * 1e6) / 1e6;
    res.roomLeftAfterStopUsd = Math.round((room - riskTotal) * 1e6) / 1e6;
    res.roomLeftAfterStopExFeesUsd = Math.round((room - lots * stopDist * pointValue) * 1e6) / 1e6;
    if (res.riskAtStopUsd > res.roomUsd + 1e-6) { res.reason = 'risk at stop exceeds room (rounding guard)'; return res; }
    res.ok = true;
    return res;
  }

  /*
   * Sim-route sizing on Vest Account B: fit the paper take's risk at the stop
   * (slippage buffer and round-trip taker fees included) inside the room above
   * the floor $990 (Vest max_drawdown_limit):
   *   room = equity - floor
   *   risk budget = room x risk_fraction (0.1-1.0, default 0.5, never > room)
   *   risk per lot = stop distance x point value x contract size
   *                + taker fee x (entry + stop) x contract size
   *                + slippage buffer points x point value x contract size
   *   lots = floor(risk budget / risk per lot) down to the 0.0001 lot step
   * ok=false when room <= 0, the stop distance is zero, or the minimum lot
   * risks more than the budget. Never rounds up and never risks more than room.
   */
  function sizeSimOrder(params) {
    var p = params || {};
    var equity = Number(p.equity);
    var floor = Number(p.floorEquity !== undefined ? p.floorEquity : p.floorEquityUsd);
    var entry = Number(p.entryPrice !== undefined ? p.entryPrice : p.entry);
    var stop = Number(p.stopPrice !== undefined ? p.stopPrice : p.stop);
    var step = Number.isFinite(Number(p.lotStep)) && Number(p.lotStep) > 0 ? Number(p.lotStep) : LOT_STEP;
    var leverage = Number.isFinite(Number(p.leverage)) && Number(p.leverage) > 0 ? Number(p.leverage) : LIVE_SIZE_LEVERAGE;
    var feeRate = Number.isFinite(Number(p.takerFeeRate)) ? Number(p.takerFeeRate) : TAKER_FEE_RATE;
    var contractSize = Number.isFinite(Number(p.contractSize)) && Number(p.contractSize) > 0 ? Number(p.contractSize) : 1;
    var pointValue = Number.isFinite(Number(p.pointValuePerLot)) ? Number(p.pointValuePerLot) : POINT_VALUE_PER_LOT;
    var buffer = Number.isFinite(Number(p.slippageBufferPoints)) ? Number(p.slippageBufferPoints) : SLIPPAGE_BUFFER_POINTS;
    var fraction = clampRiskFraction(p.riskFraction);
    var res = {
      ok: false, reason: null, sizeMethod: 'sim_room_fraction',
      equityUsd: null, floorEquityUsd: null, roomUsd: null, riskFraction: fraction,
      riskBudgetUsd: null, leverage: leverage, lotStep: step, lotValueUsd: null,
      takerFeeRate: feeRate, contractSize: contractSize, pointValuePerLot: pointValue,
      slippageBufferPoints: buffer, stopDistancePoints: null, riskPerLotUsd: null,
      lots: 0, orderValueUsd: null, marginUsd: null,
      riskAtStopUsd: null, riskAtStopExFeesUsd: null, slippageUsd: null,
      feesEntryUsd: null, feesExitEstUsd: null, feesRoundTripUsd: null,
      roomLeftAfterStopUsd: null,
    };
    if (!(entry > 0)) { res.reason = 'entry price must be positive'; return res; }
    if (!(equity > 0)) { res.reason = 'equity must be positive'; return res; }
    if (!(floor > 0)) { res.reason = 'floor equity must be positive'; return res; }
    res.equityUsd = Math.round(equity * 1e6) / 1e6;
    res.floorEquityUsd = Math.round(floor * 1e6) / 1e6;
    var room = equity - floor;
    res.roomUsd = Math.round(room * 1e6) / 1e6;
    if (!(room > 0)) { res.reason = 'equity is at or below the floor (room $0)'; return res; }
    if (!(stop > 0)) { res.reason = 'stop price must be positive'; return res; }
    var stopDist = Math.abs(entry - stop);
    if (!(stopDist > 0)) { res.reason = 'stop distance is zero'; return res; }
    res.stopDistancePoints = Math.round(stopDist * 1e6) / 1e6;
    res.riskBudgetUsd = Math.round(room * fraction * 1e6) / 1e6;
    res.lotValueUsd = Math.round(entry * contractSize * 1e6) / 1e6;
    var feePerLot = feeRate * (entry + stop) * contractSize;
    var slipPerLot = buffer * pointValue * contractSize;
    var riskPerLot = stopDist * pointValue * contractSize + feePerLot + slipPerLot;
    res.riskPerLotUsd = Math.round(riskPerLot * 1e6) / 1e6;
    var lots = floorToStep(res.riskBudgetUsd / riskPerLot, step);
    if (lots > MAX_LOT) lots = MAX_LOT;
    res.lots = lots;
    if (!(lots >= MIN_LOT)) {
      res.reason = 'risk at stop with fees and slippage for the minimum lot ' + MIN_LOT + ' exceeds the risk budget $' + res.riskBudgetUsd.toFixed(2) + ' (room $' + res.roomUsd.toFixed(2) + ', fraction ' + fraction + '); skip';
      return res;
    }
    res.orderValueUsd = round2(lots * entry * contractSize);
    res.marginUsd = round2((lots * entry * contractSize) / leverage);
    res.riskAtStopExFeesUsd = Math.round(lots * stopDist * pointValue * contractSize * 1e6) / 1e6;
    res.feesEntryUsd = Math.round(lots * feeRate * entry * contractSize * 1e6) / 1e6;
    res.feesExitEstUsd = Math.round(lots * feeRate * stop * contractSize * 1e6) / 1e6;
    res.feesRoundTripUsd = Math.round((res.feesEntryUsd + res.feesExitEstUsd) * 1e6) / 1e6;
    res.slippageUsd = Math.round(lots * slipPerLot * 1e6) / 1e6;
    res.riskAtStopUsd = Math.round((res.riskAtStopExFeesUsd + res.feesRoundTripUsd + res.slippageUsd) * 1e6) / 1e6;
    res.roomLeftAfterStopUsd = Math.round((room - res.riskAtStopUsd) * 1e6) / 1e6;
    if (res.riskAtStopUsd > res.riskBudgetUsd + 1e-6) { res.reason = 'risk at stop exceeds the risk budget (rounding guard)'; return res; }
    if (res.riskAtStopUsd > res.roomUsd + 1e-9) { res.reason = 'risk at stop exceeds room'; return res; }
    res.ok = true;
    return res;
  }

  function sizeFixedRisk(params) {
    var p = params || {};
    var riskUsd = Number.isFinite(Number(p.riskUsd)) && Number(p.riskUsd) > 0 ? Number(p.riskUsd) : FIXED_RISK_USD;
    var entry = Number(p.entryPrice !== undefined ? p.entryPrice : p.entry);
    var stop = Number(p.stopPrice !== undefined ? p.stopPrice : p.stop);
    var step = Number.isFinite(Number(p.lotStep)) ? Number(p.lotStep) : LOT_STEP;
    var pointValue = Number.isFinite(Number(p.pointValuePerLot)) ? Number(p.pointValuePerLot) : POINT_VALUE_PER_LOT;
    var leverage = Number.isFinite(Number(p.leverage)) && Number(p.leverage) > 0 ? Number(p.leverage) : LIVE_SIZE_LEVERAGE;
    var equity = Number(p.equity);
    var res = {
      ok: false,
      reason: null,
      sizeMethod: 'fixed_risk',
      fixedRiskUsd: riskUsd,
      stopDistancePoints: null,
      lots: 0,
      riskAtStopUsd: null,
      orderValueUsd: null,
      marginUsd: null,
      leverage: leverage,
      equityUsd: Number.isFinite(equity) && equity > 0 ? Math.round(equity * 1e6) / 1e6 : null,
      sliderPercent: null,
      sliderStepPercent: SLIDER_STEP_PERCENT,
      sliderMinPercent: SLIDER_MIN_PERCENT,
      roomUsd: null,
      roomLeftAfterStopUsd: null,
      baseOrderValueUsd: null,
      baseLots: null,
      powerPercent: null,
      orderMultiplier: null,
      stopAdjusted: false,
      lotStep: step,
    };
    if (!(entry > 0)) { res.reason = 'entry price must be positive'; return res; }
    if (!(stop > 0)) { res.reason = 'stop price must be positive'; return res; }
    var stopDist = Math.abs(entry - stop);
    if (!(stopDist > 0)) { res.reason = 'stop distance is zero'; return res; }
    res.stopDistancePoints = Math.round(stopDist * 1e6) / 1e6;
    var rawLots = riskUsd / (stopDist * pointValue);
    var lots = floorToStep(rawLots, step);
    if (lots > MAX_LOT) lots = MAX_LOT;
    if (!(lots >= MIN_LOT)) {
      res.reason = 'fixed $' + riskUsd + ' risk across ' + res.stopDistancePoints + ' stop points gives ' + (Math.round(rawLots * 1e6) / 1e6) + ' lots, below Vest minimum lot ' + MIN_LOT + ' — trade skipped';
      return res;
    }
    res.lots = lots;
    res.riskAtStopUsd = Math.round(lots * stopDist * pointValue * 1e6) / 1e6;
    res.orderValueUsd = round2(lots * entry);
    res.marginUsd = round2((lots * entry) / leverage);
    if (res.equityUsd > 0) {
      res.sliderPercent = Math.round(((lots * entry) / (leverage * res.equityUsd)) * 100 * 100) / 100;
    }
    if (p.roomUsd !== undefined && p.roomUsd !== null && Number.isFinite(Number(p.roomUsd))) {
      var room = Number(p.roomUsd);
      res.roomUsd = Math.round(room * 1e6) / 1e6;
      res.roomLeftAfterStopUsd = Math.round((room - res.riskAtStopUsd) * 1e6) / 1e6;
      if (!(room > 0)) { res.reason = 'no room to the floor (equity - floor <= 0); trade skipped'; return res; }
      if (res.riskAtStopUsd > room + 1e-9) {
        res.reason = 'risk at stop $' + res.riskAtStopUsd.toFixed(2) + ' exceeds room $' + res.roomUsd.toFixed(2) + ' to the floor; trade skipped';
        return res;
      }
    }
    res.ok = true;
    return res;
  }

  /*
   * Confidence-scaled risk on top of fixed-dollar-risk sizing (paper calls and
   * live Account A, 2026-12-23). Uses only fields the bot already produces:
   *   setup_weight = strategy.setup_weights[setup type] (learned score, 0.5-1.5)
   *   side_weight  = strategy.side_weights[side] (0.25-1.5)
   *   trend_5m     = snapshot.market_context.trend_5m (up/down/flat/unknown)
   *   planned_r    = target distance / stop distance
   * Tiers:
   *   very strong 2x ($10): setup_weight >= 1.5, side_weight > 1.0,
   *                         planned_r <= 1.0 and trend_5m agrees with side
   *   strong 1.5x ($7.50):  setup_weight >= 1.15 and trend_5m agrees with side
   *   base 1x ($5):         normal pass (all other cases)
   * trend_5m agrees = up for long, down for short (flat/unknown = no).
   */
  function confidenceRisk(params) {
    var p = params || {};
    var base = Number.isFinite(Number(p.baseRiskUsd)) && Number(p.baseRiskUsd) > 0 ? Number(p.baseRiskUsd) : FIXED_RISK_USD;
    var setupWeight = Number.isFinite(Number(p.setupWeight)) ? Number(p.setupWeight) : 1;
    var sideWeight = Number.isFinite(Number(p.sideWeight)) ? Number(p.sideWeight) : 1;
    var plannedR = p.plannedR !== undefined && p.plannedR !== null && Number.isFinite(Number(p.plannedR)) ? Number(p.plannedR) : null;
    var side = p.side === 'short' ? 'short' : 'long';
    var trend = typeof p.trend === 'string' && p.trend ? p.trend : 'unknown';
    var agrees = (side === 'long' && trend === 'up') || (side === 'short' && trend === 'down');
    var fieldsTxt = 'setup_weight ' + setupWeight + ', side_weight ' + sideWeight + ', trend_5m ' + trend + ' (' + (agrees ? 'agrees with ' + side : 'does not agree with ' + side) + '), planned_r ' + (plannedR === null ? 'n/a' : plannedR + 'R');
    var veryStrong = setupWeight >= CONFIDENCE_TOP_SETUP_WEIGHT - 1e-9 && sideWeight > CONFIDENCE_MIN_SIDE_WEIGHT + 1e-9 && plannedR !== null && plannedR <= CONFIDENCE_MAX_PLANNED_R + 1e-9 && agrees;
    var strong = setupWeight >= CONFIDENCE_STRONG_SETUP_WEIGHT - 1e-9 && agrees;
    var multiplier = 1;
    var tier = 'base';
    var reason;
    if (veryStrong) {
      multiplier = CONFIDENCE_VERY_STRONG_MULTIPLIER;
      tier = 'very_strong';
      reason = 'very strong ' + multiplier + 'x ($' + (base * multiplier).toFixed(2) + '): setup_weight ' + setupWeight + ' >= ' + CONFIDENCE_TOP_SETUP_WEIGHT + ', side_weight ' + sideWeight + ' > ' + CONFIDENCE_MIN_SIDE_WEIGHT + ', planned_r ' + plannedR + 'R <= ' + CONFIDENCE_MAX_PLANNED_R + 'R, trend_5m ' + trend + ' agrees with ' + side + ' (target has room within 1R)';
    } else if (strong) {
      multiplier = CONFIDENCE_STRONG_MULTIPLIER;
      tier = 'strong';
      reason = 'strong ' + multiplier + 'x ($' + (base * multiplier).toFixed(2) + '): setup_weight ' + setupWeight + ' >= ' + CONFIDENCE_STRONG_SETUP_WEIGHT + ' and trend_5m ' + trend + ' agrees with ' + side;
    } else {
      reason = 'base 1x ($' + base.toFixed(2) + '): normal pass (' + fieldsTxt + '; strong needs setup_weight >= ' + CONFIDENCE_STRONG_SETUP_WEIGHT + ' and trend_5m agrees; very strong needs setup_weight >= ' + CONFIDENCE_TOP_SETUP_WEIGHT + ', side_weight > ' + CONFIDENCE_MIN_SIDE_WEIGHT + ', planned_r <= ' + CONFIDENCE_MAX_PLANNED_R + 'R and trend_5m agrees)';
    }
    return {
      ok: true,
      baseRiskUsd: base,
      riskMultiplier: multiplier,
      riskUsd: Math.round(base * multiplier * 100) / 100,
      tier: tier,
      confidenceReason: reason,
      fields: {
        setup_weight: setupWeight,
        side_weight: sideWeight,
        trend_5m: trend,
        direction_agrees: agrees,
        planned_r: plannedR,
      },
    };
  }

  function round2(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.round(n * 100) / 100;
  }

  /* Clamp an Account A risk_fraction. Missing/invalid -> default 0.5;
   * numeric values below 0.1 clamp up, above 1.0 clamp down. */
  function clampRiskFraction(v) {
    if (v === undefined || v === null || v === '') return RISK_FRACTION_DEFAULT;
    var n = Number(v);
    if (!Number.isFinite(n)) return RISK_FRACTION_DEFAULT;
    if (n < RISK_FRACTION_MIN) return RISK_FRACTION_MIN;
    if (n > RISK_FRACTION_MAX) return RISK_FRACTION_MAX;
    return Math.round(n * 1e6) / 1e6;
  }

  /*
   * Account A live caps. Auto-disarm on equity/drawdown is OFF: the bot never
   * disarms or flattens Account A on equity. Account A keeps trading until
   * the operator disarms it by hand (or a global STOP is sent). Account B's $995
   * floor does not apply to Account A. No per-trade risk cap. One live
   * position on Account A; never flatten a manual phone trade.
   */
  function evaluateCapsA(ctx) {
    var c = ctx || {};
    var reasons = [];
    var tags = [];
    var drawdownStop = false;
    var stopTrading = false;
    var floorHit = false;
    if (!(c.accountId && String(c.accountId) === ACCOUNT_A_ID)) {
      reasons.push('wrong account id for Account A (need ' + ACCOUNT_A_ID + ')');
    }
    if (c.accountType && String(c.accountType) !== 'Funded') reasons.push('account is not the Funded Account A');
    var openPos = Number(c.openPositions || 0);
    if (c.openPosition === true || c.hasOpenPosition === true || openPos > 0) {
      reasons.push('one live trade at a time on Account A (a position is already open)');
      tags.push('position_open');
    }
    var equity = Number(c.equity);
    var equityKnown = Number.isFinite(equity) && equity > 0;
    if (!equityKnown) reasons.push('Account A equity is unknown');
    var baseline = Number(c.baselineEquity);
    var baselineKnown = Number.isFinite(baseline) && baseline > 0;
    if (!baselineKnown) reasons.push('Account A drawdown baseline is not set');
    var stopUsd = Number.isFinite(Number(c.drawdownStopUsd)) && Number(c.drawdownStopUsd) >= 0 ? Number(c.drawdownStopUsd) : LIVEA_DRAWDOWN_STOP_USD;
    var floor = baselineKnown ? Math.round((baseline - stopUsd) * 1e6) / 1e6 : null;
    var drawdownUsd = equityKnown && baselineKnown ? Math.round((baseline - equity) * 1e6) / 1e6 : null;
    // Auto-disarm on equity/drawdown is OFF for Account A. An old drawdown_hit
    // flag or equity below the stored floor does not block or disarm it.
    var roomFloor = Number(c.roomFloorUsd);
    var roomFloorKnown = Number.isFinite(roomFloor) && roomFloor > 0;
    var roomUsd = equityKnown && roomFloorKnown ? Math.max(0, Math.round((equity - roomFloor) * 1e6) / 1e6) : (equityKnown && floor !== null ? Math.max(0, Math.round((equity - floor) * 1e6) / 1e6) : null);
    drawdownStop = false;
    floorHit = false;
    if (c.liveHalted === true) {
      reasons.push('Account A live trading is halted');
      tags.push('live_halted');
      stopTrading = true;
    }
    if (c.test === true) reasons.push('forced test alerts never send live orders');
    if (c.paused === true) reasons.push('Account A live trading is stopped');
    // No session gate on Account A: the NDX perp trades 24/7. Entries are
    // allowed at any hour (after 16:00 ET cash close and Sunday open included).
    // requireWindow/nowMs are ignored for Account A. Account B keeps its gate.
    if (c.modelOk === false) reasons.push('model unavailable or failed (skip)');
    if (c.decisionValid === false) reasons.push('model answer invalid, late or junk (skip)');
    if (c.marketFreshMs !== undefined && Number(c.marketFreshMs) > 15000) reasons.push('market feed is stale (>15s)');
    return {
      accountNumber: ACCOUNT_A_NUMBER,
      allowNewTrade: reasons.length === 0 && !stopTrading,
      reasons: reasons,
      tags: tags,
      hardStop: false,
      dayStop: false,
      drawdownStop: drawdownStop,
      drawdownHit: drawdownStop,
      floorHit: floorHit,
      stopTrading: stopTrading,
      disarm: stopTrading,
      flattenNow: false,
      flattenBotTradeOnly: false,
      flattenAll: false,
      roomUsd: roomUsd,
      equityUsd: equityKnown ? equity : null,
      baselineEquityUsd: baselineKnown ? baseline : null,
      floorUsd: floor,
      drawdownUsd: drawdownUsd,
      drawdownLeftUsd: drawdownUsd !== null ? Math.round((stopUsd - drawdownUsd) * 1e6) / 1e6 : null,
      drawdownStopUsd: stopUsd,
      openPositions: openPos,
    };
  }

  function evaluateCaps(ctx) {
    var c = ctx || {};
    if (String(c.accountNumber === undefined || c.accountNumber === null ? '' : c.accountNumber) === ACCOUNT_A_NUMBER) {
      return evaluateCapsA(c);
    }
    var reasons = [];
    var tags = [];
    var hardStop = false;
    var dayStop = false;
    var stopTrading = false;
    var floorHit = false;

    if (String(c.accountNumber === undefined || c.accountNumber === null ? '' : c.accountNumber) !== ACCOUNT_NUMBER) {
      reasons.push('not Account B or A');
    }
    if (c.accountId && String(c.accountId) !== ACCOUNT_ID) reasons.push('wrong account id (only Account B may trade)');
    if (c.accountType && String(c.accountType) !== 'Funded') reasons.push('account is not the Funded Account B');

    var openPos = Number(c.openPositions || 0);
    if (c.openPosition === true || c.hasOpenPosition === true || openPos > 0) {
      reasons.push('one live trade at a time (a position is already open)');
      tags.push('position_open');
    }
    var openRisk = Number(c.openRiskUsd !== undefined ? c.openRiskUsd : c.totalOpenRiskUsd);
    if (!Number.isFinite(openRisk)) openRisk = 0;

    var equity = Number(c.equity);
    var equityKnown = Number.isFinite(equity) && equity > 0;
    if (!equityKnown) reasons.push('account equity is unknown');

    var startingEquity = Number(c.startingEquity !== undefined ? c.startingEquity : STARTING_EQUITY_USD);
    if (!Number.isFinite(startingEquity) || startingEquity <= 0) startingEquity = STARTING_EQUITY_USD;
    var equityDrop = equityKnown ? Math.round((startingEquity - equity) * 1e6) / 1e6 : null;
    var floor = LIVE_EQUITY_FLOOR_USD;
    var roomUsd = equityKnown ? Math.max(0, Math.round((equity - floor) * 1e6) / 1e6) : null;
    // The only account-level boundary on Account B is the $995 drawdown floor.
    if (c.floorHit === true || (equityKnown && equity <= floor + 1e-9)) {
      reasons.push('drawdown floor: equity $' + (equityKnown ? equity.toFixed(2) : '?') + ' is at/below floor $' + floor.toFixed(2) + ' (Vest max drawdown limit $' + MAX_DRAWDOWN_LIMIT_USD.toFixed(2) + ')');
      tags.push('drawdown_floor');
      tags.push('floor_hit');
      floorHit = true;
      stopTrading = true;
    }
    var realizedLoss = Number(c.realizedLossUsd !== undefined ? c.realizedLossUsd : (Number(c.realizedPnlUsd) <= 0 ? -Number(c.realizedPnlUsd || 0) : 0));
    if (!Number.isFinite(realizedLoss)) realizedLoss = 0;
    var dayRealizedPnl = Number(c.dayRealizedPnlUsd);
    var dayLoss = Number.isFinite(dayRealizedPnl) ? Math.max(0, -dayRealizedPnl) : 0;
    if (c.liveHalted === true) {
      reasons.push('live trading is halted');
      tags.push('live_halted');
      stopTrading = true;
    }

    if (c.test === true) reasons.push('forced test alerts never send live orders');
    if (c.paused === true) reasons.push('live trading is stopped');
    if (c.requireWindow === true && c.nowMs !== undefined && !inEntryWindow(Number(c.nowMs))) {
      reasons.push('outside the market session (Sun 18:00 ET - Fri 16:00 ET; closed daily 16:00-18:00 ET; no new entries in the last 2 minutes before 16:00 ET)');
    }
    if (c.modelOk === false) reasons.push('model unavailable or failed (skip)');
    if (c.decisionValid === false) reasons.push('model answer invalid, late or junk (skip)');
    if (c.marketFreshMs !== undefined && Number(c.marketFreshMs) > 15000) reasons.push('market feed is stale (>15s)');

    return {
      allowNewTrade: reasons.length === 0 && !stopTrading,
      reasons: reasons,
      tags: tags,
      hardStop: hardStop,
      dayStop: dayStop,
      floorHit: floorHit,
      stopTrading: stopTrading,
      disarm: stopTrading,
      flattenNow: false,
      flattenBotTradeOnly: floorHit,
      flattenAll: false,
      equityDropUsd: equityDrop,
      roomUsd: roomUsd,
      realizedLossUsd: realizedLoss,
      dayRealizedPnlUsd: Number.isFinite(dayRealizedPnl) ? dayRealizedPnl : 0,
      dayLossUsd: dayLoss,
      dayStopLossUsd: null,
      hardStopLossUsd: null,
      hardStopEquityDropUsd: null,
      equityFloorUsd: floor,
      openRiskUsd: openRisk,
      startingEquityUsd: startingEquity,
      totalOpenRiskUsd: null,
    };
  }

  /*
   * Informational exit/management check for an open live position on Account
   * 44. The attached Vest stop/target bracket manages the exit. The only
   * account-level boundary is the $995 drawdown floor: when equity is at/below
   * $995 the server disarms and flattens ONLY the bot trade (Close own
   * position, never Flatten All). No day stop, no hard stop.
   */
  function checkExit(ctx) {
    var c = ctx || {};
    var reasons = [];
    var tags = [];
    var floorHit = false;
    var side = c.side === 'short' ? 'short' : 'long';
    var last = Number(c.lastPrice);
    var stop = Number(c.stop);
    var target = Number(c.target);
    var equity = Number(c.equity);
    if (Number.isFinite(equity) && equity > 0 && equity <= LIVE_EQUITY_FLOOR_USD + 1e-9) {
      reasons.push('drawdown floor: equity $' + equity.toFixed(2) + ' is at/below floor $' + LIVE_EQUITY_FLOOR_USD.toFixed(2));
      tags.push('drawdown_floor');
      tags.push('floor_hit');
      floorHit = true;
    }
    if (Number.isFinite(last) && Number.isFinite(stop) && Number.isFinite(target)) {
      if (side === 'long') {
        if (last <= stop) { reasons.push('last price at/below stop (bracket manages the exit)'); tags.push('stop_breached'); }
        if (last >= target) { reasons.push('last price at/above target (bracket manages the exit)'); tags.push('target_breached'); }
      } else {
        if (last >= stop) { reasons.push('last price at/above stop (bracket manages the exit)'); tags.push('stop_breached'); }
        if (last <= target) { reasons.push('last price at/below target (bracket manages the exit)'); tags.push('target_breached'); }
      }
    }
    return { closeNow: false, flattenNow: false, flattenBotTradeOnly: floorHit, hardStop: false, dayStop: false, floorHit: floorHit, stopTrading: floorHit, reasons: reasons, tags: tags, timeout: false, capHit: false };
  }

  function priceString(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return '0';
    var r = Math.round(n * 100) / 100;
    return String(r);
  }

  function lotString(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return '0';
    var s = n.toFixed(4);
    s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s || '0';
  }

  /*
   * Order body shape captured from the signed-in Vest page's own POST
   * /v3/positions/open request during the single test order on 2026-12-17:
   * {orderType, quantity, leverage, timeInForce, symbol, side, takeProfits,
   *  stopLosses}. Account comes from the signed-in page session, not the body.
   * Limit-order payload shape is the same with orderType "limit" and a price;
   * that path is unverified (trading is OFF).
   */
  function buildOrderPayload(decision, lot, opts) {
    var d = decision || {};
    var o = opts || {};
    var side = d.side === 'short' ? 'short' : 'long';
    var isLimit = d.entry_type === 'limit';
    var payload = {
      orderType: isLimit ? 'limit' : 'market',
      quantity: lotString(lot),
      leverage: String(o.leverage || LEVERAGE),
      timeInForce: isLimit ? (o.timeInForce || 'GTC') : (o.timeInForce || 'IOC'),
      symbol: o.symbol || SYMBOL,
      side: side,
    };
    if (isLimit) payload.price = priceString(d.entry);
    payload.takeProfits = [{ executionType: 'market', triggerPrice: priceString(d.target) }];
    payload.stopLosses = [{ executionType: 'market', triggerPrice: priceString(d.stop) }];
    return payload;
  }

  function capsSummaryA() {
    return {
      account_number: ACCOUNT_A_NUMBER,
      account_id: ACCOUNT_A_ID,
      account_type: 'Funded',
      symbol: SYMBOL,
      starting_equity_usd: 1040,
      max_drawdown_limit_usd: 1000,
      drawdown_stop_usd: LIVEA_DRAWDOWN_STOP_USD,
      baseline_equity_usd: null,
      floor_equity_usd: null,
      risk_per_trade_usd: null,
      max_loss_usd: null,
      max_risk_per_trade_usd: null,
      per_trade_risk_cap: null,
      total_open_risk_usd: null,
      max_open_positions: LIVE_MAX_OPEN_POSITIONS,
      hard_stop_loss_usd: null,
      hard_stop_equity_drop_usd: null,
      equity_floor_usd: null,
      day_stop_loss_usd: null,
      total_open_risk_usd: null,
      size_power_percent: null,
      size_leverage: LIVE_SIZE_LEVERAGE,
      size_order_multiplier: null,
      fixed_risk_usd: null,
      risk_fraction_default: RISK_FRACTION_DEFAULT,
      risk_fraction_min: RISK_FRACTION_MIN,
      risk_fraction_max: RISK_FRACTION_MAX,
      risk_fraction: RISK_FRACTION_DEFAULT,
      size_method: 'room_fraction',
      size_formula: 'room = equity - Vest max_drawdown_limit (hard floor); risk_fraction = brain choice clamped 0.1 to 1.0 (default 0.5); risk_usd = risk_fraction x room; never risk more than the room; if room <= 0 no new trade; lots = floor(risk_usd / stop distance in points) to 0.0001 lot (1 lot = $1 per point); order value = lots x entry price; margin = order value / 50x leverage; Vest percent slider = order value / (50 x equity) x 100; never send below the minimum lot 0.0001; skip if risk at stop exceeds room',
      lot_step: LOT_STEP,
      min_lot: MIN_LOT,
      max_lot: MAX_LOT,
      point_value_per_lot: POINT_VALUE_PER_LOT,
      leverage: LEVERAGE,
      one_position: true,
      one_live_trade_at_a_time: true,
      bracket: 'market entry with attached take-profit and stop-loss market triggers on the Vest ticket; no live position without both; if the bracket fails, close the own position at once',
      auto_disarm_on_equity_drawdown: false,
      room_guard_floor_source: 'Vest max_drawdown_limit (hard floor)',
      room_guard_floor_usd: 1000,
      drawdown_stop_action: 'OFF (2026-12-23): no auto-disarm and no auto-flatten on equity/drawdown; Account A keeps trading until the operator disarms it by hand or a global STOP is sent; never flatten a manual phone trade on Account A',
      stop_action: 'STOP/OFF in extension or dashboard disarms live trading at once; NEVER flattens positions',
      auto_flatten_all: false,
      paper_calls_continue: true,
      alert_window_ny: 'any hour (24/7); Account A has no session limit',
      entry_window_ny: 'any hour (24/7); no session limit on Account A — after 16:00 ET cash close and Sunday open included',
      max_decision_age_ms: MAX_DECISION_AGE_MS,
    };
  }

  function capsSummary() {
    return {
      account_number: ACCOUNT_NUMBER,
      account_id: ACCOUNT_ID,
      account_type: 'Funded',
      symbol: SYMBOL,
      starting_equity_usd: STARTING_EQUITY_USD,
      max_drawdown_limit_usd: MAX_DRAWDOWN_LIMIT_USD,
      risk_per_trade_usd: null,
      max_loss_usd: null,
      max_risk_per_trade_usd: null,
      per_trade_risk_cap: null,
      total_open_risk_usd: null,
      max_open_positions: LIVE_MAX_OPEN_POSITIONS,
      hard_stop_loss_usd: null,
      hard_stop_equity_drop_usd: null,
      equity_floor_usd: LIVE_EQUITY_FLOOR_USD,
      day_stop_loss_usd: null,
      size_power_percent: LIVE_SIZE_POWER_PERCENT,
      size_leverage: LIVE_SIZE_LEVERAGE,
      size_order_multiplier: LIVE_SIZE_ORDER_MULTIPLIER,
      size_formula: 'base order value = 20% x 50 x equity (10x equity); lots = floor(base order value / entry price); if lots x stop distance > room (equity - $995 floor), lots = floor(room / stop distance); rounded DOWN to 0.0001 lot; never send if risk at stop exceeds room',
      lot_step: LOT_STEP,
      min_lot: MIN_LOT,
      max_lot: MAX_LOT,
      point_value_per_lot: POINT_VALUE_PER_LOT,
      leverage: LEVERAGE,
      one_position: true,
      one_live_trade_at_a_time: true,
      bracket: 'market entry with attached take-profit and stop-loss market triggers on the Vest ticket; no live position without both; if the bracket fails, close the position at once',
      floor_action: 'at the $995 drawdown floor: disarm Account B and flatten ONLY the trade the bot opened (Close own position, never Flatten All); if flat, stay disarmed and do not auto re-arm',
      stop_action: 'STOP/OFF in extension or dashboard disarms live trading at once; NEVER flattens positions',
      auto_flatten_all: false,
      paper_calls_continue: true,
      alert_window_ny: 'Sun 18:00 ET - Fri 16:00 ET; daily break 16:00-18:00 ET',
      entry_window_ny: 'market open (Sun 18:00 ET - Fri 16:00 ET); no new entries in last 2 minutes before 16:00 ET',
      max_decision_age_ms: MAX_DECISION_AGE_MS,
      paper_risk_cap_info: 'min($10, max(0, (balance - max_drawdown_limit - $2) / 4))',
    };
  }

  return {
    ACCOUNT_NUMBER: ACCOUNT_NUMBER,
    ACCOUNT_ID: ACCOUNT_ID,
    ACCOUNT_A_NUMBER: ACCOUNT_A_NUMBER,
    ACCOUNT_A_ID: ACCOUNT_A_ID,
    LIVEA_DRAWDOWN_STOP_USD: LIVEA_DRAWDOWN_STOP_USD,
    LIVE_ACCOUNT_NUMBERS: [ACCOUNT_NUMBER, ACCOUNT_A_NUMBER],
    SYMBOL: SYMBOL,
    MAX_LOSS_USD: MAX_LOSS_USD,
    MAX_TRADES_PER_DAY: MAX_TRADES_PER_DAY,
    DAY_STOP_USD: DAY_STOP_USD,
    STARTING_EQUITY_USD: STARTING_EQUITY_USD,
    MAX_DRAWDOWN_LIMIT_USD: MAX_DRAWDOWN_LIMIT_USD,
    LIVE_MAX_OPEN_POSITIONS: LIVE_MAX_OPEN_POSITIONS,
    LIVE_EQUITY_FLOOR_USD: LIVE_EQUITY_FLOOR_USD,
    SIMB_FLOOR_USD: SIMB_FLOOR_USD,
    sizeSimOrder: sizeSimOrder,
    LIVE_SIZE_POWER_PERCENT: LIVE_SIZE_POWER_PERCENT,
    LIVE_SIZE_LEVERAGE: LIVE_SIZE_LEVERAGE,
    LIVE_SIZE_ORDER_MULTIPLIER: LIVE_SIZE_ORDER_MULTIPLIER,
    FIXED_RISK_USD: FIXED_RISK_USD,
    RISK_FRACTION_DEFAULT: RISK_FRACTION_DEFAULT,
    RISK_FRACTION_MIN: RISK_FRACTION_MIN,
    RISK_FRACTION_MAX: RISK_FRACTION_MAX,
    clampRiskFraction: clampRiskFraction,
    CONFIDENCE_STRONG_MULTIPLIER: CONFIDENCE_STRONG_MULTIPLIER,
    CONFIDENCE_VERY_STRONG_MULTIPLIER: CONFIDENCE_VERY_STRONG_MULTIPLIER,
    CONFIDENCE_STRONG_SETUP_WEIGHT: CONFIDENCE_STRONG_SETUP_WEIGHT,
    CONFIDENCE_TOP_SETUP_WEIGHT: CONFIDENCE_TOP_SETUP_WEIGHT,
    CONFIDENCE_MIN_SIDE_WEIGHT: CONFIDENCE_MIN_SIDE_WEIGHT,
    CONFIDENCE_MAX_PLANNED_R: CONFIDENCE_MAX_PLANNED_R,
    SLIDER_STEP_PERCENT: SLIDER_STEP_PERCENT,
    SLIDER_MIN_PERCENT: SLIDER_MIN_PERCENT,
    DRAWDOWN_BUFFER_USD: DRAWDOWN_BUFFER_USD,
    DRAWDOWN_RISK_DIVISOR: DRAWDOWN_RISK_DIVISOR,
    DAY_RESET_MIN: DAY_RESET_MIN,
    SESSION_REOPEN_MIN: SESSION_REOPEN_MIN,
    CLOSE_MIN: CLOSE_MIN,
    LOT_STEP: LOT_STEP,
    MIN_LOT: MIN_LOT,
    MAX_LOT: MAX_LOT,
    POINT_VALUE_PER_LOT: POINT_VALUE_PER_LOT,
    TAKER_FEE_RATE: TAKER_FEE_RATE,
    MAKER_FEE_RATE: MAKER_FEE_RATE,
    LEVERAGE: LEVERAGE,
    SLIPPAGE_BUFFER_POINTS: SLIPPAGE_BUFFER_POINTS,
    MAX_DECISION_AGE_MS: MAX_DECISION_AGE_MS,
    AI_ENTRY_MAX_DRIFT_R: AI_ENTRY_MAX_DRIFT_R,
    ENTRY_CUTOFF_MIN: ENTRY_CUTOFF_MIN,
    REQUIRED_KEYS: REQUIRED_KEYS,
    nyParts: nyParts,
    tradingDayKey: tradingDayKey,
    isMarketOpen: isMarketOpen,
    inEntryWindow: inEntryWindow,
    isPastTimeout: isPastTimeout,
    computeRiskCap: computeRiskCap,
    floorToStep: floorToStep,
    roundLot: roundLot,
    parseStrictJson: parseStrictJson,
    validateDecision: validateDecision,
    validateModelAnswer: validateDecision,
    safeSkipDecision: safeSkipDecision,
    sizeTrade: sizeTrade,
    sizeLiveOrder: sizeLiveOrder,
    confidenceRisk: confidenceRisk,
    sizeFixedRisk: sizeFixedRisk,
    BTC_SYMBOL: BTC_SYMBOL,
    BTC_TAKER_FEE_RATE: BTC_TAKER_FEE_RATE,
    BTC_TICK: BTC_TICK,
    BTC_SIZE_POWER_PERCENT: BTC_SIZE_POWER_PERCENT,
    BTC_LEVERAGE: BTC_LEVERAGE,
    BTC_CONTRACT_SIZE: BTC_CONTRACT_SIZE,
    NDX_HOLIDAYS: NDX_HOLIDAYS,
    sizeBtcOrder: sizeBtcOrder,
    TPSL_TICK: TPSL_TICK,
    roundTickUp: roundTickUp,
    roundTickDown: roundTickDown,
    roundTpslLevels: roundTpslLevels,
    accountIdFor: accountIdFor,
    evaluateCaps: evaluateCaps,
    evaluateCapsA: evaluateCapsA,
    checkExit: checkExit,
    buildOrderPayload: buildOrderPayload,
    priceString: priceString,
    lotString: lotString,
    capsSummary: capsSummary,
    capsSummaryA: capsSummaryA,
  };
});
