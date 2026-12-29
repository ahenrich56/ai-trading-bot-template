/*
 * Stage 2/3 tests: strict model answer validation, hard caps, sizing, exit
 * management and the exact order payload shape. Zero dependencies.
 * Run: node tests/stage23.test.cjs
 */
'use strict';
const assert = require('node:assert/strict');
const Risk = require('../brokers/vest/extension/lib/risk.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name);
    throw err;
  }
}
function utc(y, mo, d, H, M, S) {
  return Date.UTC(y, mo - 1, d, H - 0, M || 0, S || 0);
}
function nyToUtc(y, mo, d, H, M, S) {
  const want = Date.UTC(y, mo - 1, d, H, M || 0, S || 0);
  let ts = want;
  for (let i = 0; i < 4; i++) {
    const p = Risk.nyParts(ts);
    const got = Date.UTC(p.y, p.m - 1, p.d, p.H, p.M, p.S);
    ts += want - got;
  }
  return ts;
}
const DAY = [2026, 12, 17];
function tNY(H, M, S) { return nyToUtc(DAY[0], DAY[1], DAY[2], H, M, S || 0); }
function tAt(y, mo, d, H, M, S) { return nyToUtc(y, mo, d, H, M, S || 0); }
const REF = 26870;
function goodTrade(over) {
  return Object.assign(
    { action: 'trade', side: 'short', entry_type: 'market', entry: null, stop: 26910, target: 26810, lot: 0.2, reason: 'rejected 26,885 overnight high; 1m bearish close, stop above zone' },
    over || {}
  );
}
function raw(obj) { return JSON.stringify(obj); }
const CTRX = { referencePrice: REF, alertTimeMs: tNY(9, 33), nowMs: tNY(9, 33, 20) };

test('valid trade JSON is accepted (short market)', () => {
  const r = Risk.validateDecision(raw(goodTrade()), CTRX);
  assert.equal(r.valid, true, JSON.stringify(r.errors));
  assert.equal(r.decision.action, 'trade');
  assert.equal(r.decision.side, 'short');
});

test('valid skip JSON is accepted with zero numbers', () => {
  const r = Risk.validateDecision(raw({ action: 'skip', side: 'long', entry_type: 'market', entry: null, stop: 0, target: 0, lot: 0, reason: 'unclear, price mid-range' }), CTRX);
  assert.equal(r.valid, true, JSON.stringify(r.errors));
  assert.equal(r.decision.action, 'skip');
});

test('markdown fences, extra text, non-object and junk JSON are rejected as skip', () => {
  for (const txt of [
    '```json\n' + raw(goodTrade()) + '\n```',
    'Here is my answer: ' + raw(goodTrade()),
    raw(goodTrade()) + ' done',
    'skip',
    '',
    '{bad json',
    '[1,2,3]',
    'null',
  ]) {
    const r = Risk.validateDecision(txt, CTRX);
    assert.equal(r.valid, false, 'should reject: ' + txt);
    const skip = Risk.safeSkipDecision(null, 'invalid answer');
    assert.equal(skip.action, 'skip');
  }
});

test('missing key, extra key, wrong types and non-finite values are rejected', () => {
  const ok = goodTrade();
  const missing = Object.assign({}, ok); delete missing.stop;
  assert.equal(Risk.validateDecision(raw(missing), CTRX).valid, false);
  const extra = Object.assign({}, ok, { confidence: 0.9 });
  assert.equal(Risk.validateDecision(raw(extra), CTRX).valid, false);
  assert.equal(Risk.validateDecision(raw(goodTrade({ action: 'buy' })), CTRX).valid, false);
  assert.equal(Risk.validateDecision(raw(goodTrade({ side: 'flat' })), CTRX).valid, false);
  assert.equal(Risk.validateDecision(raw(goodTrade({ entry_type: 'stop' })), CTRX).valid, false);
  assert.equal(Risk.validateDecision(raw(goodTrade({ lot: '0.2' })), CTRX).valid, false);
  assert.equal(Risk.validateDecision(raw(goodTrade({ target: null })), CTRX).valid, false);
  assert.equal(Risk.validateDecision(raw(goodTrade({ reason: '   ' })), CTRX).valid, false);
  assert.equal(Risk.validateDecision(raw(goodTrade({ lot: 0 })), CTRX).valid, false);
  assert.equal(Risk.validateDecision(raw(goodTrade({ lot: 0.00001 })), CTRX).valid, false);
  assert.equal(Risk.validateDecision(raw(goodTrade({ lot: 5000 })), CTRX).valid, false);
});

test('out-of-range prices, wrong stop/target sides and bad reward/risk are rejected', () => {
  assert.equal(Risk.validateDecision(raw(goodTrade({ stop: 26880, target: 26810 })), CTRX).valid, false, 'short stop below ref');
  assert.equal(Risk.validateDecision(raw(goodTrade({ stop: 26910, target: 26880 })), CTRX).valid, false, 'short target above ref');
  assert.equal(Risk.validateDecision(raw(goodTrade({ stop: 26910, target: 26950 })), CTRX).valid, false, 'short target wrong side');
  assert.equal(Risk.validateDecision(raw(goodTrade({ stop: 26910, target: 26870 })), CTRX).valid, false, 'target below ref');
  assert.equal(Risk.validateDecision(raw(goodTrade({ stop: 28500, target: 25000 })), CTRX).valid, false, 'stop over 5%');
  assert.equal(Risk.validateDecision(raw(goodTrade({ stop: 26910, target: 26850 })), CTRX).valid, false, 'R:R below 1');
  assert.equal(Risk.validateDecision(raw(goodTrade({ stop: 26900, target: 26600 })), CTRX).valid, false, 'R:R over 5');
  assert.equal(Risk.validateDecision(raw(goodTrade({ side: 'long', stop: 26830, target: 26950 })), CTRX).valid, true, 'long valid');
  assert.equal(Risk.validateDecision(raw(goodTrade({ side: 'long', stop: 26890, target: 26950 })), CTRX).valid, false, 'long stop above ref');
  // Limit order validation
  const lim = goodTrade({ entry_type: 'limit', entry: 26900, stop: 26920, target: 26860 });
  assert.equal(Risk.validateDecision(raw(lim), CTRX).valid, true);
  const badLim = goodTrade({ entry_type: 'limit', entry: 26900, stop: 26600, target: 26800 });
  assert.equal(Risk.validateDecision(raw(badLim), CTRX).valid, false);
  const farLim = goodTrade({ entry_type: 'limit', entry: 27500, stop: 27600, target: 27200 });
  assert.equal(Risk.validateDecision(raw(farLim), CTRX).valid, false, 'limit too far from ref');
});

test('late answer is rejected (late flag) even when JSON is valid', () => {
  const r = Risk.validateDecision(raw(goodTrade()), { referencePrice: REF, alertTimeMs: tNY(9, 33), nowMs: tNY(9, 33) + 120000 });
  assert.equal(r.valid, false);
  assert.equal(r.late, true);
  assert.ok(r.errors.some((e) => /late/.test(e)));
});

test('sizing caps max loss at $10, rounds DOWN to 0.0001 lot and includes fees + buffer', () => {
  const s = Risk.sizeTrade({ entryPrice: 26900, stopPrice: 26890 });
  assert.equal(s.ok, true);
  assert.ok(s.finalLot >= 0.0001);
  assert.equal(Math.round(s.finalLot * 10000) / 10000, s.finalLot, 'lot on 0.0001 step');
  const stopDist = 10;
  const fee = 26900 * 2 * Risk.TAKER_FEE_RATE; // round trip per 1.0 lot
  const padded = s.finalLot * (stopDist + Risk.SLIPPAGE_BUFFER_POINTS) + s.finalLot * fee;
  assert.ok(padded <= 10 + 1e-9, 'padded loss <= $10, got ' + padded);
  const nextLot = s.finalLot + 0.0001;
  const nextPadded = nextLot * (stopDist + Risk.SLIPPAGE_BUFFER_POINTS) + nextLot * fee;
  assert.ok(nextPadded > 10 || s.finalLot === Risk.MAX_LOT, 'rounding down is maximal');
  assert.ok(s.riskAtStop <= 10);
  // Small stop distance leaves room for more size.
  const s2 = Risk.sizeTrade({ entryPrice: 26900, stopPrice: 26900.25 });
  assert.ok(s2.maxLot > s.maxLot);
  assert.ok(s2.riskWithBuffer <= 10 + 1e-9);
  // Requested lot above max is capped down; below max is kept.
  const capped = Risk.sizeTrade({ entryPrice: 26900, stopPrice: 26890, requestedLot: 500 });
  assert.equal(capped.finalLot, capped.maxLot);
  assert.equal(capped.capped, true);
  const small = Risk.sizeTrade({ entryPrice: 26900, stopPrice: 26890, requestedLot: 0.10005 });
  assert.equal(small.finalLot, 0.1, 'rounds requested lot down to 0.0001 step');
  const tiny = Risk.sizeTrade({ entryPrice: 26900, stopPrice: 26890, requestedLot: 0.00005 });
  assert.equal(tiny.ok, false, 'below minimum lot cannot trade');
  // Huge stop distance: max risk under $10 is below 0.0001 lot -> blocked.
  const huge = Risk.sizeTrade({ entryPrice: 100000, stopPrice: 1 });
  assert.equal(huge.ok, false, 'stop distance too wide for even one minimum lot under $10');
});

test('risk cap: min($10, max(0, (balance - max_drawdown_limit - $2) / 4)) and lot rounded DOWN', () => {
  // Example balance $1007.89 with example max_drawdown_limit $1000.
  const cur = Risk.computeRiskCap({ balance: 1007.888455, maxDrawdownLimit: 1000 });
  assert.equal(cur.valid, true);
  assert.equal(cur.maxDrawdownLimit, 1000);
  assert.ok(Math.abs(cur.capUsd - (1007.888455 - 1000 - 2) / 4) < 1e-6);
  assert.ok(cur.capUsd > 1.47 && cur.capUsd < 1.48, 'at $1007.89 cap is about $1.47, got ' + cur.capUsd);
  assert.equal(cur.capUsd, 1.472114, 'cap rounded to 6dp');

  const k = Risk.computeRiskCap({ balance: 1040, maxDrawdownLimit: 1000 });
  assert.equal(k.capUsd, 9.5, 'at $1,000 the cap is $9.50');
  const above = Risk.computeRiskCap({ balance: 1045, maxDrawdownLimit: 1000 });
  assert.equal(above.capUsd, 10, 'capped at $10 when the formula gives more');
  assert.equal(Risk.computeRiskCap({ balance: 962, maxDrawdownLimit: 1000 }).capUsd, 0, 'buffer leaves $0 at floor+$2');
  assert.equal(Risk.computeRiskCap({ balance: 1001.99, maxDrawdownLimit: 1000 }).capUsd, 0, 'below floor+$2 is $0');
  assert.equal(Risk.computeRiskCap({ balance: 1007.89 }).valid, false, 'missing live floor is invalid, never hardcoded');
  assert.equal(Risk.computeRiskCap({ balance: 1007.89 }).capUsd, 0);

  // Sizing uses the cap, not fixed $10, and rounds lot DOWN to 0.0001.
  const sCur = Risk.sizeTrade({ entryPrice: 26900, stopPrice: 26860, requestedLot: 0.2, maxLossUsd: cur.capUsd });
  assert.equal(sCur.ok, true);
  assert.equal(Math.round(sCur.finalLot * 10000) / 10000, sCur.finalLot);
  assert.ok(sCur.riskWithBuffer <= cur.capUsd + 1e-9, 'risk ' + sCur.riskWithBuffer + ' <= cap ' + cur.capUsd);
  const nextUp = sCur.finalLot + 0.0001;
  const lossPerLot = Math.abs(26900 - 26860) + Risk.SLIPPAGE_BUFFER_POINTS + 26900 * 2 * Risk.TAKER_FEE_RATE;
  assert.ok(nextUp * lossPerLot > cur.capUsd, 'next lot step exceeds the cap -> rounded DOWN');
  const s1000 = Risk.sizeTrade({ entryPrice: 26900, stopPrice: 26860, requestedLot: 0.2, maxLossUsd: k.capUsd });
  assert.equal(s1000.ok, true);
  assert.ok(s1000.finalLot > sCur.finalLot, 'more room at $1,000 than at $1007.89');
  assert.ok(s1000.riskWithBuffer <= 9.5 + 1e-9);
  assert.ok(s1000.finalLot <= 0.2, 'requested lot cap still applies');
  const sZero = Risk.sizeTrade({ entryPrice: 26900, stopPrice: 26860, requestedLot: 0.2, maxLossUsd: 0 });
  assert.equal(sZero.ok, false, 'zero cap skips');
  const sTiny = Risk.sizeTrade({ entryPrice: 26900, stopPrice: 26860, requestedLot: 0.2, maxLossUsd: 0.004 });
  assert.equal(sTiny.ok, false, 'cap below minimum lot skips');
});

test('trading day resets at 16:00 ET, not midnight', () => {
  assert.equal(Risk.tradingDayKey(tNY(0, 0, 0)), '2026-12-17');
  assert.equal(Risk.tradingDayKey(tNY(15, 59, 59)), '2026-12-17');
  assert.equal(Risk.tradingDayKey(tNY(16, 0, 0)), '2026-12-18');
  assert.equal(Risk.tradingDayKey(tNY(23, 59, 59)), '2026-12-18');
});

test('no per-trade risk cap; 20% power size rule; no day/hard stop constants; floor $995 only', () => {
  assert.equal(Risk.ACCOUNT_NUMBER, '1002');
  assert.equal(Risk.ACCOUNT_ID, '00000000-0000-4000-8000-000000001002');
  assert.equal(Risk.LIVE_RISK_PER_TRADE_USD, undefined, '$2 per-trade risk constant removed');
  assert.equal(Risk.LIVE_MAX_RISK_USD, undefined, '$2 hard cap constant removed');
  assert.equal(typeof Risk.sizeLiveTrade, 'undefined', 'capped live sizing removed');
  assert.equal(typeof Risk.sizeLiveTradeRounded, 'undefined', 'rounded capped live sizing removed');
  assert.equal(Risk.LIVE_TOTAL_OPEN_RISK_USD, undefined, 'max open risk guard removed');
  assert.equal(Risk.LIVE_MAX_OPEN_POSITIONS, 1, 'one live position kept');
  assert.equal(Risk.LIVE_DAY_STOP_LOSS_USD, undefined, 'daily loss stop removed');
  assert.equal(Risk.LIVE_EQUITY_FLOOR_USD, 995, 'equity floor $995.00 kept');
  assert.equal(Risk.LIVE_HARD_STOP_EQUITY_DROP_USD, undefined, 'hard-stop equity drop removed');
  assert.equal(Risk.LIVE_HARD_STOP_LOSS_USD, undefined, '$7 hard stop removed');
  assert.equal(Risk.LIVE_SIZE_POWER_PERCENT, 20, '20% of buying power');
  assert.equal(Risk.LIVE_SIZE_LEVERAGE, 50, '50x leverage');
  assert.equal(Risk.LIVE_SIZE_ORDER_MULTIPLIER, 10, '20% x 50 = 10x equity');
  assert.equal(Risk.MAX_DRAWDOWN_LIMIT_USD, 990, '$10 max drawdown limit kept');
  const sum = Risk.capsSummary();
  assert.equal(sum.risk_per_trade_usd, null, 'no risk/trade in caps summary');
  assert.equal(sum.max_loss_usd, null, 'no max-loss cap in caps summary');
  assert.equal(sum.per_trade_risk_cap, null, 'per-trade risk cap is null');
  assert.equal(sum.total_open_risk_usd, null, 'no max open risk guard in caps summary');
  assert.equal(sum.hard_stop_loss_usd, null, 'no hard stop in caps summary');
  assert.equal(sum.hard_stop_equity_drop_usd, null, 'no hard-stop equity drop in caps summary');
  assert.equal(sum.day_stop_loss_usd, null, 'no daily loss stop in caps summary');
  assert.equal(sum.equity_floor_usd, 995, 'floor $995 in caps summary');
  assert.equal(sum.size_power_percent, 20);
  assert.equal(sum.size_leverage, 50);
  assert.equal(sum.size_order_multiplier, 10);
  assert.match(sum.size_formula, /20% x 50 x equity/i, 'size formula states the 20% power rule');
  // Account B: equity $1000, floor $995 -> room $5; entry 28206.5, stop 28145.5 (61 pts).
  // Base = 20% x (50 x 1000) = $10,000 = 0.3545 lots. Loss at stop 0.3545 x 61 = $21.62 > $5 room,
  // so lots are cut to the largest size whose loss at stop fits $5: floor(5 / 61) = 0.0819. Rounded DOWN.
  const szB = Risk.sizeLiveOrder({ equity: 1000, floorEquity: 995, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(szB.ok, true, JSON.stringify(szB));
  assert.equal(szB.baseOrderValueUsd, 10000);
  assert.equal(szB.baseLots, 0.3545);
  assert.equal(szB.lots, 0.0819, 'stop-cut lots rounded down');
  assert.equal(szB.stopAdjusted, true);
  assert.equal(szB.riskAtStopUsd, 5, 'loss at stop fits exactly the $5 room: 0.0819 x 61');
  assert.equal(szB.roomUsd, 5);
  assert.equal(szB.roomLeftAfterStopUsd, 0);
  assert.equal(szB.orderValueUsd, 2310.11);
  assert.equal(szB.marginUsd, 46.2);
  assert.equal(szB.leverage, 50);
  assert.equal(szB.stopDistancePoints, 61);
  assert.ok(szB.riskAtStopUsd <= szB.roomUsd + 1e-9, 'never exceed the room');
  // Account A: equity $1,056.62, floor $1016.62 -> room $40; same entry/stop (61 pts).
  // Base = $10,566.20 = 0.3746 lots; loss at stop 0.3746 x 61 = $22.85 <= $40, so 20% base stays.
  const szA = Risk.sizeLiveOrder({ equity: 1056.62, floorEquity: 1016.62, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(szA.ok, true, JSON.stringify(szA));
  assert.equal(szA.baseLots, 0.3746);
  assert.equal(szA.lots, 0.3746);
  assert.equal(szA.stopAdjusted, false);
  assert.equal(szA.riskAtStopUsd, 22.85);
  assert.equal(szA.roomUsd, 40);
  assert.equal(szA.orderValueUsd, 10566.15);
  assert.equal(szA.marginUsd, 211.32);
  // Quick stop: loss at stop is inside the room, so the full 20% base stays.
  const quick = Risk.sizeLiveOrder({ equity: 1000, floorEquity: 995, entryPrice: 28206.5, stopPrice: 28195.5 });
  assert.equal(quick.ok, true);
  assert.equal(quick.lots, 0.3545);
  assert.equal(quick.stopAdjusted, false);
  assert.ok(quick.riskAtStopUsd < 5);
  // Very wide stop: lots are cut and rounded DOWN, loss at stop still fits the room.
  const wideStop = Risk.sizeLiveOrder({ equity: 1000, floorEquity: 995, entryPrice: 28206.5, stopPrice: 25000 });
  assert.equal(wideStop.ok, true, JSON.stringify(wideStop));
  assert.equal(wideStop.lots, 0.0015, 'floor(5 / 3206.5) = 0.0015 lots');
  assert.equal(wideStop.stopAdjusted, true);
  assert.ok(wideStop.riskAtStopUsd <= 5 + 1e-9, 'risk ' + wideStop.riskAtStopUsd + ' fits room');
  // Room too small for the smallest lot: never send.
  const noRoom = Risk.sizeLiveOrder({ equity: 995.01, floorEquity: 995, entryPrice: 28206.5, stopPrice: 1000 });
  assert.equal(noRoom.ok, false, 'stop loss at min lot exceeds tiny room -> do not send');
  assert.match(noRoom.reason, /room|smallest lot/i);
  // Equity at/below floor: never send.
  const atFloor = Risk.sizeLiveOrder({ equity: 995, floorEquity: 995, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(atFloor.ok, false, 'no new order at/below the floor');
  // A setup whose stop is very wide (used to be rejected for smallest lot > $2) is not rejected on risk.
  const wide = Risk.evaluateCaps({
    accountNumber: Risk.ACCOUNT_NUMBER, accountId: Risk.ACCOUNT_ID, accountType: 'Funded',
    equity: 1000, startingEquity: 1000, maxDrawdownLimit: 990, realizedPnlUsd: 0,
    openPositions: 0, openRiskUsd: 0, nowMs: tNY(9, 40), requireWindow: true,
    entryPrice: 100000, stopPrice: 1,
  });
  assert.equal(wide.allowNewTrade, true, 'no risk-based rejection: ' + JSON.stringify(wide.reasons));
  assert.equal(wide.sizing, undefined, 'evaluateCaps no longer sizes or caps the order');
  // A signal lot with risk above the old $2 cap is allowed (risk is information only).
  const stop = 28197.5;
  const signalLot = 0.25;
  const lv = Risk.roundTpslLevels('long', 28197.433036, 28315.725446);
  assert.equal(lv.stop, 28197.5, 'long stop still rounds UP to 0.25 step');
  assert.equal(lv.target, 28315.75, 'long target still rounds UP to 0.25 step');
  const sv = Risk.roundTpslLevels('short', 28197.433036, 28197.1);
  assert.equal(sv.stop, 28197.25, 'short stop rounds DOWN');
  assert.equal(sv.target, 28197.0, 'short target rounds DOWN');
  const orderRisk = signalLot * ((28240.875 - stop + Risk.SLIPPAGE_BUFFER_POINTS) * Risk.POINT_VALUE_PER_LOT + 28240.875 * 2 * Risk.TAKER_FEE_RATE);
  assert.ok(orderRisk > 2, 'signal lot risk $' + orderRisk.toFixed(2) + ' is above the old $2 cap and allowed');
  const caps = Risk.evaluateCaps({
    accountNumber: Risk.ACCOUNT_NUMBER, accountId: Risk.ACCOUNT_ID, accountType: 'Funded',
    equity: 1000, startingEquity: 1000, maxDrawdownLimit: 990, realizedPnlUsd: 0,
    openPositions: 0, openRiskUsd: 0, nowMs: tNY(9, 40), requireWindow: true,
    entryPrice: 28240.875, stopPrice: lv.stop,
  });
  assert.equal(caps.allowNewTrade, true, JSON.stringify(caps.reasons));
  assert.equal(caps.sizing, undefined, 'no sizing cap returned');
});

test('caps: Account B live limits (20% size rule, no per-trade risk cap, one trade, $995 floor only, no day/hard stop, no auto-flatten-all)', () => {
  const base = {
    accountNumber: Risk.ACCOUNT_NUMBER, accountId: Risk.ACCOUNT_ID, accountType: 'Funded',
    equity: 1000, startingEquity: 1000, maxDrawdownLimit: 990, realizedPnlUsd: 0,
    openPositions: 0, openRiskUsd: 0, nowMs: tNY(9, 40), requireWindow: true,
    modelOk: true, decisionValid: true, entryPrice: 26870, stopPrice: 26830, marketFreshMs: 1000,
  };
  const ok = Risk.evaluateCaps(base);
  assert.equal(ok.allowNewTrade, true, JSON.stringify(ok.reasons));
  assert.equal(ok.totalOpenRiskUsd, null);
  assert.equal(ok.hardStop, false);
  assert.equal(ok.dayStop, false);
  assert.equal(ok.floorHit, false);
  assert.equal(ok.stopTrading, false);
  assert.equal(ok.flattenNow, false);
  assert.equal(ok.flattenAll, false);
  assert.equal(ok.sizing, undefined, 'no per-trade risk sizing cap');
  const capsSum = Risk.capsSummary();
  assert.equal(capsSum.risk_per_trade_usd, null, 'caps summary has no risk per trade cap');
  assert.equal(capsSum.max_loss_usd, null, 'caps summary has no max per trade cap');
  assert.equal(capsSum.total_open_risk_usd, null, 'caps summary has no max open risk guard');
  assert.equal(capsSum.hard_stop_loss_usd, null, 'caps summary has no hard stop');
  assert.equal(capsSum.hard_stop_equity_drop_usd, null, 'caps summary has no equity-drop stop');
  assert.equal(capsSum.day_stop_loss_usd, null, 'caps summary has no daily loss stop');
  assert.equal(capsSum.equity_floor_usd, 995, 'caps summary $995 equity floor');
  assert.equal(capsSum.max_open_positions, 1, 'one live position');
  assert.equal(capsSum.size_power_percent, 20);
  assert.equal(capsSum.size_leverage, 50);
  assert.equal(capsSum.size_order_multiplier, 10);
  assert.match(capsSum.size_formula, /20% x 50 x equity/i, 'size formula states the 20% power rule');
  // Account A has its own caps entry (see accountA.test.cjs); the 1002 id on
  // account number 1001 is still blocked, and any other account number is blocked.
  const wrongAcct = Risk.evaluateCaps(Object.assign({}, base, { accountNumber: '1001' }));
  assert.equal(wrongAcct.allowNewTrade, false, 'Account A with the Account B id is blocked');
  const unknownAcct = Risk.evaluateCaps(Object.assign({}, base, { accountNumber: '45' }));
  assert.equal(unknownAcct.allowNewTrade, false, 'unknown account number blocked');
  const wrongId = Risk.evaluateCaps(Object.assign({}, base, { accountId: '00000000-0000-4000-8000-000000001001' }));
  assert.equal(wrongId.allowNewTrade, false, 'wrong account id blocked');
  const open = Risk.evaluateCaps(Object.assign({}, base, { openPositions: 1 }));
  assert.equal(open.allowNewTrade, false, 'one live trade at a time');
  const openPos = Risk.evaluateCaps(Object.assign({}, base, { openPosition: true }));
  assert.equal(openPos.allowNewTrade, false, 'open position flag blocks');
  const openRisk = Risk.evaluateCaps(Object.assign({}, base, { openRiskUsd: 4 }));
  assert.equal(openRisk.allowNewTrade, true, 'no max open risk guard: ' + JSON.stringify(openRisk.reasons));
  const wide = Risk.evaluateCaps(Object.assign({}, base, { entryPrice: 100000, stopPrice: 1 }));
  assert.equal(wide.allowNewTrade, true, 'wide stop is not rejected by a per-trade risk cap: ' + JSON.stringify(wide.reasons));
  const eqFloor = Risk.evaluateCaps(Object.assign({}, base, { equity: 995, openPosition: true }));
  assert.equal(eqFloor.allowNewTrade, false);
  assert.equal(eqFloor.floorHit, true, 'equity at $995 floor = floor hit');
  assert.equal(eqFloor.hardStop, false, 'no hard stop flag');
  assert.equal(eqFloor.dayStop, false, 'no day stop flag');
  assert.equal(eqFloor.stopTrading, true);
  assert.equal(eqFloor.disarm, true);
  assert.equal(eqFloor.flattenBotTradeOnly, true, 'floor flattens only the bot-opened trade');
  assert.equal(eqFloor.flattenNow, false, 'no legacy flatten flag');
  assert.equal(eqFloor.flattenAll, false);
  assert.ok(eqFloor.tags.includes('drawdown_floor'));
  assert.ok(eqFloor.tags.includes('floor_hit'));
  const justAbove = Risk.evaluateCaps(Object.assign({}, base, { equity: 995.01 }));
  assert.equal(justAbove.floorHit, false);
  assert.equal(justAbove.allowNewTrade, true, JSON.stringify(justAbove.reasons));
  const realized = Risk.evaluateCaps(Object.assign({}, base, { realizedPnlUsd: -7, openPosition: true }));
  assert.equal(realized.hardStop, false, 'realized live loss $7 no longer hard-stops');
  assert.equal(realized.allowNewTrade, false, 'position already open still blocks a second trade');
  assert.equal(realized.allowNewTrade, false);
  const realizedFlat = Risk.evaluateCaps(Object.assign({}, base, { realizedPnlUsd: -7 }));
  assert.equal(realizedFlat.allowNewTrade, true, 'realized loss $7 does not block a new trade');
  // No daily loss stop: day realized loss -$5.00 or worse does NOT block.
  const dayBelow = Risk.evaluateCaps(Object.assign({}, base, { dayRealizedPnlUsd: -4.99 }));
  assert.equal(dayBelow.allowNewTrade, true, JSON.stringify(dayBelow.reasons));
  assert.equal(dayBelow.dayStop, false);
  const dayHit = Risk.evaluateCaps(Object.assign({}, base, { dayRealizedPnlUsd: -5 }));
  assert.equal(dayHit.allowNewTrade, true, 'day loss -$5.00 does not stop Account B');
  assert.equal(dayHit.dayStop, false, 'no day stop flag');
  assert.equal(dayHit.stopTrading, false);
  assert.equal(dayHit.dayStopLossUsd, null);
  assert.equal(dayHit.equityFloorUsd, 995);
  const halted = Risk.evaluateCaps(Object.assign({}, base, { liveHalted: true }));
  assert.equal(halted.allowNewTrade, false);
  assert.equal(halted.stopTrading, true);
  assert.equal(halted.flattenNow, false);
});

test('caps: $995 drawdown floor is the only account boundary; no hard stop, no day stop', () => {
  const base = {
    accountNumber: Risk.ACCOUNT_NUMBER, accountId: Risk.ACCOUNT_ID, accountType: 'Funded',
    equity: 996, startingEquity: 1000, realizedPnlUsd: 0, openPositions: 0, openRiskUsd: 0,
    nowMs: tNY(9, 40), requireWindow: true, modelOk: true, decisionValid: true, entryPrice: 26870, stopPrice: 26830,
  };
  const below = Risk.evaluateCaps(base);
  assert.equal(below.hardStop, false, 'down $4 is not a hard stop');
  assert.equal(below.floorHit, false);
  assert.equal(below.allowNewTrade, true, JSON.stringify(below.reasons));
  const atStop = Risk.evaluateCaps(Object.assign({}, base, { equity: 995 }));
  assert.equal(atStop.allowNewTrade, false);
  assert.equal(atStop.floorHit, true, '$995 floor hit');
  assert.equal(atStop.hardStop, false, 'floor is not named hard stop');
  assert.equal(atStop.dayStop, false);
  assert.equal(atStop.stopTrading, true);
  assert.equal(atStop.disarm, true);
  assert.equal(atStop.flattenBotTradeOnly, true);
  assert.equal(atStop.flattenNow, false);
  assert.equal(atStop.flattenAll, false);
  assert.ok(atStop.reasons.some((r) => /drawdown floor/i.test(r)), JSON.stringify(atStop.reasons));
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { equity: 995.01 })).floorHit, false);
  const realized = Risk.evaluateCaps(Object.assign({}, base, { equity: 1000, realizedPnlUsd: -3 }));
  assert.equal(realized.hardStop, false);
  assert.equal(realized.allowNewTrade, true);
  const realizedHit = Risk.evaluateCaps(Object.assign({}, base, { equity: 996.5, realizedPnlUsd: -7, openPosition: true }));
  assert.equal(realizedHit.hardStop, false, 'no $7 hard stop');
  assert.equal(realizedHit.allowNewTrade, false, 'open position blocks anyway');
  const realizedHitFlat = Risk.evaluateCaps(Object.assign({}, base, { equity: 996.5, realizedPnlUsd: -7 }));
  assert.equal(realizedHitFlat.allowNewTrade, true, 'no $7 hard stop block while flat');
  // Floor while flat still blocks and sets floorHit (server disarms, no auto re-arm).
  const flatFloor = Risk.evaluateCaps(Object.assign({}, base, { equity: 994.9, openPositions: 0 }));
  assert.equal(flatFloor.allowNewTrade, false);
  assert.equal(flatFloor.floorHit, true, 'floor triggers while flat');
  assert.equal(flatFloor.stopTrading, true);
  assert.equal(flatFloor.flattenBotTradeOnly, true, 'server flattens only a bot trade if one exists');
});

test('caps: model failure/invalid, test alert, stale feed, session window/break and pause block', () => {
  const base = {
    accountNumber: Risk.ACCOUNT_NUMBER, accountId: Risk.ACCOUNT_ID, equity: 1045, maxDrawdownLimit: 1000, dayStartEquity: 1040,
    tradesToday: 0, openPositions: 0, nowMs: tNY(9, 40), requireWindow: true,
    modelOk: true, decisionValid: true, entryPrice: 26870, stopPrice: 26910,
  };
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { modelOk: false })).allowNewTrade, false);
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { decisionValid: false })).allowNewTrade, false);
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { test: true })).allowNewTrade, false);
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { paused: true })).allowNewTrade, false);
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { marketFreshMs: 20000 })).allowNewTrade, false);
  // Whole market week: Thu 15:57:59 allowed, last 2 minutes before 16:00 blocked, 16:00-18:00 break blocked, 18:00 reopen allowed.
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tNY(15, 57, 59) })).allowNewTrade, true);
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tNY(15, 58, 0) })).allowNewTrade, false, 'no new entries in last 2 minutes before 16:00 ET');
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tNY(16, 0, 0) })).allowNewTrade, false);
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tNY(16, 30, 0) })).allowNewTrade, false, 'daily 16:00-18:00 ET break');
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tNY(18, 0, 0) })).allowNewTrade, true, '18:00 ET reopen');
  // Sunday 18:00 open edge / Friday 16:00 close edge.
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tAt(2026, 12, 13, 17, 59, 59) })).allowNewTrade, false);
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tAt(2026, 12, 13, 18, 0, 0) })).allowNewTrade, true, 'Sunday 18:00 ET open');
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tAt(2026, 12, 18, 15, 57, 59) })).allowNewTrade, true, 'Friday before entry cutoff');
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tAt(2026, 12, 18, 15, 58, 0) })).allowNewTrade, false, 'Friday entry cutoff');
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tAt(2026, 12, 18, 16, 0, 0) })).allowNewTrade, false, 'Friday 16:00 close');
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { nowMs: tAt(2026, 12, 19, 12, 0, 0) })).allowNewTrade, false, 'Saturday closed');
});

test('exit check: informational only; bracket manages exit; floor flags disarm + bot-trade-only flatten, never Flatten All', () => {
  const base = { side: 'long', stop: 26830, target: 26950, lastPrice: 26890, equity: 1000, startingEquity: 1000, realizedPnlUsd: 0 };
  const plain = Risk.checkExit(base);
  assert.equal(plain.closeNow, false);
  assert.equal(plain.flattenNow, false);
  assert.equal(plain.hardStop, false);
  assert.equal(plain.dayStop, false);
  assert.equal(plain.floorHit, false);
  const stopHit = Risk.checkExit(Object.assign({}, base, { lastPrice: 26830 }));
  assert.ok(stopHit.tags.includes('stop_breached'));
  assert.equal(stopHit.closeNow, false, 'no auto-flatten on stop breach; bracket handles it');
  const targetHit = Risk.checkExit(Object.assign({}, base, { lastPrice: 26950 }));
  assert.ok(targetHit.tags.includes('target_breached'));
  assert.equal(targetHit.closeNow, false);
  const shortBase = Object.assign({}, base, { side: 'short', stop: 26910, target: 26790, lastPrice: 26850 });
  assert.equal(Risk.checkExit(shortBase).closeNow, false);
  assert.ok(Risk.checkExit(Object.assign({}, shortBase, { lastPrice: 26910 })).tags.includes('stop_breached'));
  assert.ok(Risk.checkExit(Object.assign({}, shortBase, { lastPrice: 26790 })).tags.includes('target_breached'));
  // STOP/offline/power off never cause an auto-flatten in checkExit.
  const off = Risk.checkExit(Object.assign({}, base, { stopRequested: true, serverOnline: false, powerOn: false, flattenOnReconnect: true }));
  assert.equal(off.closeNow, false);
  assert.equal(off.flattenNow, false);
  const eqHit = Risk.checkExit(Object.assign({}, base, { equity: 995 }));
  assert.equal(eqHit.floorHit, true, 'equity at the $995 floor');
  assert.equal(eqHit.hardStop, false, 'never a hard stop');
  assert.equal(eqHit.dayStop, false);
  assert.equal(eqHit.stopTrading, true);
  assert.equal(eqHit.flattenBotTradeOnly, true, 'only the bot trade is flattened');
  assert.ok(eqHit.tags.includes('drawdown_floor'));
  assert.ok(eqHit.tags.includes('floor_hit'));
  assert.equal(eqHit.closeNow, false);
  assert.equal(eqHit.flattenNow, false);
  assert.equal(Risk.checkExit(Object.assign({}, base, { equity: 995.01 })).floorHit, false);
  const rHit = Risk.checkExit(Object.assign({}, base, { realizedPnlUsd: -7 }));
  assert.equal(rHit.hardStop, false, 'realized loss $7 is not a stop');
  assert.equal(rHit.floorHit, false);
  assert.equal(rHit.flattenNow, false);
  const dHit = Risk.checkExit(Object.assign({}, base, { dayRealizedPnlUsd: -50 }));
  assert.equal(dHit.dayStop, false, 'no day stop');
  assert.equal(dHit.flattenNow, false);
});

test('order payload matches the captured Vest POST /v3/positions/open body shape', () => {
  const d = { side: 'long', entry_type: 'market', entry: null, stop: 26600, target: 27000 };
  const p = Risk.buildOrderPayload(d, 0.0001);
  assert.deepEqual(p, {
    orderType: 'market',
    quantity: '0.0001',
    leverage: '50',
    timeInForce: 'IOC',
    symbol: 'NDX-USD-PERP',
    side: 'long',
    takeProfits: [{ executionType: 'market', triggerPrice: '27000' }],
    stopLosses: [{ executionType: 'market', triggerPrice: '26600' }],
  });
  assert.deepEqual(Object.keys(p), ['orderType', 'quantity', 'leverage', 'timeInForce', 'symbol', 'side', 'takeProfits', 'stopLosses']);
  const s = Risk.buildOrderPayload({ side: 'short', entry_type: 'market', entry: null, stop: 26910.25, target: 26800.5 }, 0.1234);
  assert.equal(s.side, 'short');
  assert.equal(s.quantity, '0.1234');
  assert.equal(s.stopLosses[0].triggerPrice, '26910.25');
  assert.equal(s.takeProfits[0].triggerPrice, '26800.5');
  const lim = Risk.buildOrderPayload({ side: 'long', entry_type: 'limit', entry: 26850, stop: 26820, target: 26900 }, 0.01);
  assert.equal(lim.orderType, 'limit');
  assert.equal(lim.price, '26850');
  assert.equal(lim.timeInForce, 'GTC');
});

console.log(`\n${passed} Stage 2/3 tests passed.`);
