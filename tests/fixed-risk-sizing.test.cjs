/*
 * Fixed-dollar-risk sizing tests (2026-12-23):
 * 1. $5 risk per trade: lots = $5 / stop distance in points (1 lot = $1/point).
 * 2. Same $5 gives a smaller size on a wider stop and a bigger size on a
 *    narrower stop.
 * 3. Dollar risk at the stop is equal across two different stop distances.
 * 4. Rounding DOWN to Vest's 0.0001 lot step is respected; never over $5.
 * 5. Size below Vest's minimum lot is skipped (ok=false, clear reason).
 * 6. Room to the floor guard: skip if risk at stop > room.
 * 7. Paper calls use the same fixed $5 risk rule; below minimum = paper skip.
 * 8. Slider conversion: order value, margin at 50x, percent slider.
 * Run: node tests/fixed-risk-sizing.test.cjs
 */
'use strict';
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));

function unitTests() {
  let n = 0;
  const near = (a, b, eps = 1e-9) => Math.abs(Number(a) - Number(b)) <= eps;
  const eq = (a, b, m) => { assert.deepEqual(a, b, m); n++; };
  const ok = (c, m) => { assert.ok(c, m); n++; };

  eq(Risk.FIXED_RISK_USD, 5, 'fixed risk amount is $5 per trade');

  // Wider stop = smaller lot; narrower stop = bigger lot (same $5).
  const narrow = Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 28000, stopPrice: 27975 }); // 25 pts
  const mid = Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 28000, stopPrice: 27950 });    // 50 pts
  const wide = Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 28000, stopPrice: 27900 });    // 100 pts
  const wider = Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 28000, stopPrice: 27800 });   // 200 pts
  for (const [label, s] of [['narrow', narrow], ['mid', mid], ['wide', wide], ['wider', wider]]) {
    eq(s.ok, true, label + ' sizes: ' + JSON.stringify(s));
  }
  eq(narrow.lots, 0.2, '25-point stop: $5 / 25 = 0.2 lots');
  eq(mid.lots, 0.1, '50-point stop: $5 / 50 = 0.1 lots');
  eq(wide.lots, 0.05, '100-point stop: $5 / 100 = 0.05 lots');
  eq(wider.lots, 0.025, '200-point stop: $5 / 200 = 0.025 lots');
  ok(narrow.lots > mid.lots && mid.lots > wide.lots && wide.lots > wider.lots, 'bigger size on a narrower stop, smaller size on a wider stop');

  // Dollar risk at the stop is equal across different stop distances.
  for (const [label, s] of [['25 pts', narrow], ['50 pts', mid], ['100 pts', wide], ['200 pts', wider]]) {
    eq(s.riskAtStopUsd, 5, 'dollar risk at stop = $5 for ' + label);
  }
  ok(near(narrow.riskAtStopUsd, mid.riskAtStopUsd) && near(mid.riskAtStopUsd, wide.riskAtStopUsd), 'same dollar risk across different stop distances');

  // Rounding DOWN to Vest's 0.0001 lot step; 61-point stop.
  const r61 = Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 28206.5, stopPrice: 28145.5, equity: 1056.62 });
  eq(r61.ok, true, '61-point stop sizes');
  eq(r61.stopDistancePoints, 61, 'stop distance 61 points');
  eq(r61.lots, 0.0819, 'raw 5 / 61 = 0.081967 -> rounded DOWN to 0.0819');
  ok(Math.abs(r61.lots * 10000 - Math.round(r61.lots * 10000)) < 1e-6, 'lots sit on the 0.0001 step grid');
  ok(r61.riskAtStopUsd <= 5 + 1e-9 && near(r61.riskAtStopUsd, 0.0819 * 61), 'risk at stop is 0.0819 x 61 = $4.9959 (never over $5)');
  eq(r61.orderValueUsd, 2310.11, 'order value = 0.0819 x 28206.5 = $2310.11');
  eq(r61.marginUsd, 46.2, 'margin at 50x = order value / 50');
  eq(r61.leverage, 50, 'lever 50x is used for the Vest ticket conversion');
  eq(r61.sliderPercent, 4.37, 'percent slider = 2310.11 / (50 x 1056.62) x 100 = 4.37%');

  // Below Vest's minimum lot: skipped with a clear reason.
  const tooWide = Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 100000, stopPrice: 40000 }); // 60,000 pts
  eq(tooWide.ok, false, '60,000-point stop makes the size below the minimum lot: skip');
  eq(tooWide.lots, 0, 'no lot returned when skipped');
  ok(/minimum lot/i.test(tooWide.reason) && /skip/i.test(tooWide.reason), 'skip reason names the minimum lot and skip: ' + tooWide.reason);
  const minOk = Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 100000, stopPrice: 50000 }); // 50,000 pts = exactly 0.0001 lot
  eq(minOk.ok, true, '50,000-point stop gives exactly the minimum lot 0.0001');
  eq(minOk.lots, 0.0001, 'minimum lot 0.0001 is allowed');
  const justBelow = Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 100000, stopPrice: 49999.75 }); // 50,000.25 pts
  eq(justBelow.ok, false, 'just past the minimum lot = skip');

  // Room to the floor guard: fixed $5 risk cannot exceed the room.
  const roomSmall = Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 28000, stopPrice: 27950, roomUsd: 4.99 });
  eq(roomSmall.ok, false, 'risk at stop $5 > room $4.99 = skip');
  ok(/room/i.test(roomSmall.reason) && /skip/i.test(roomSmall.reason), 'room skip reason: ' + roomSmall.reason);
  const roomOk = Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 28000, stopPrice: 27950, roomUsd: 40 });
  eq(roomOk.ok, true, '$5 risk inside a $40 room is allowed');
  eq(roomOk.roomLeftAfterStopUsd, 35, 'room left after stop = $35');

  // Invalid inputs.
  eq(Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 0, stopPrice: 100 }).ok, false, 'entry must be positive');
  eq(Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 100, stopPrice: 0 }).ok, false, 'stop must be positive');
  eq(Risk.sizeFixedRisk({ riskUsd: 5, entryPrice: 100, stopPrice: 100 }).ok, false, 'zero stop distance = skip');

  // Account B's 20% power sizing helper is unchanged.
  const sB = Risk.sizeLiveOrder({ equity: 1000, floorEquity: 995, entryPrice: 28206.5, stopPrice: 28145.5 });
  eq(sB.ok, true, 'Account B sizeLiveOrder still works');
  eq(sB.baseLots, 0.3545, 'Account B 20% power base lots unchanged');
  eq(sB.lots, 0.0819, 'Account B room-cut lots unchanged');

  // ---- Confidence-scaled risk (2026-12-23) ----
  // Real fields: setup_weight (learned score), side_weight, trend_5m, planned_r.
  const baseConf = Risk.confidenceRisk({ baseRiskUsd: 5, setupWeight: 1.0, sideWeight: 1.0, trend: 'up', side: 'long', plannedR: 0.8 });
  eq(baseConf.riskMultiplier, 1, 'normal pass: base multiplier 1x');
  eq(baseConf.riskUsd, 5, 'normal pass: base risk $5');
  eq(baseConf.tier, 'base', 'normal pass: base tier');
  ok(/^base 1x/.test(baseConf.confidenceReason) && /setup_weight/.test(baseConf.confidenceReason), 'base reason names the fields: ' + baseConf.confidenceReason);

  const strongConf = Risk.confidenceRisk({ baseRiskUsd: 5, setupWeight: 1.18, sideWeight: 1.2, trend: 'up', side: 'long', plannedR: 0.61 });
  eq(strongConf.riskMultiplier, 1.5, 'strong: setup_weight 1.18 >= 1.15 and trend up agrees with long = 1.5x');
  eq(strongConf.riskUsd, 7.5, 'strong: risk $7.50');
  eq(strongConf.tier, 'strong', 'strong tier');
  ok(/^strong 1\.5x/.test(strongConf.confidenceReason) && /1\.18/.test(strongConf.confidenceReason) && /trend_5m up/.test(strongConf.confidenceReason), 'strong reason names the fields and threshold: ' + strongConf.confidenceReason);

  const veryStrongConf = Risk.confidenceRisk({ baseRiskUsd: 5, setupWeight: 1.5, sideWeight: 1.2, trend: 'up', side: 'long', plannedR: 0.61 });
  eq(veryStrongConf.riskMultiplier, 2, 'very strong: setup_weight 1.5 (top), side_weight 1.2 > 1.0, planned_r 0.61R <= 1R, trend agrees = 2x');
  eq(veryStrongConf.riskUsd, 10, 'very strong: risk $10');
  eq(veryStrongConf.tier, 'very_strong', 'very strong tier');
  ok(/^very strong 2x/.test(veryStrongConf.confidenceReason) && /<= 1R/.test(veryStrongConf.confidenceReason), 'very strong reason names fields and 1R room: ' + veryStrongConf.confidenceReason);

  // Exact thresholds and guards.
  eq(Risk.confidenceRisk({ setupWeight: 1.15, sideWeight: 1.0, trend: 'up', side: 'long', plannedR: 1.5 }).riskMultiplier, 1.5, 'strong boundary: setup_weight exactly 1.15 = 1.5x');
  eq(Risk.confidenceRisk({ setupWeight: 1.14, sideWeight: 1.2, trend: 'up', side: 'long', plannedR: 0.6 }).riskMultiplier, 1, 'below strong: setup_weight 1.14 = base 1x');
  eq(Risk.confidenceRisk({ setupWeight: 1.5, sideWeight: 1.0, trend: 'up', side: 'long', plannedR: 0.6 }).riskMultiplier, 1.5, '2x needs side_weight above 1.0 (1.0 is only 1.5x)');
  eq(Risk.confidenceRisk({ setupWeight: 1.5, sideWeight: 1.2, trend: 'up', side: 'long', plannedR: 1.01 }).riskMultiplier, 1.5, '2x needs target within 1R (1.01R is only 1.5x)');
  eq(Risk.confidenceRisk({ setupWeight: 1.5, sideWeight: 1.2, trend: 'up', side: 'long', plannedR: 1.0 }).riskMultiplier, 2, '2x: planned_r exactly 1.0R is allowed');
  eq(Risk.confidenceRisk({ setupWeight: 1.18, sideWeight: 1.2, trend: 'down', side: 'long', plannedR: 0.6 }).riskMultiplier, 1, 'strong needs trend_5m to agree with the side (long with trend down = base)');
  eq(Risk.confidenceRisk({ setupWeight: 1.18, sideWeight: 1.2, trend: 'flat', side: 'long', plannedR: 0.6 }).riskMultiplier, 1, 'flat trend does not agree = base');
  eq(Risk.confidenceRisk({ setupWeight: 1.18, sideWeight: 0.92, trend: 'down', side: 'short', plannedR: 0.6 }).riskMultiplier, 1.5, 'short with trend down and setup_weight 1.18 = 1.5x (side weight not needed for 1.5x)');
  eq(Risk.confidenceRisk({ setupWeight: 1.5, sideWeight: 1.2, trend: 'down', side: 'short', plannedR: 0.8 }).riskMultiplier, 2, 'short with trend down, top score, side weight > 1.0, target within 1R = 2x');
  eq(Risk.confidenceRisk({ setupWeight: 1.5, sideWeight: 1.2, trend: 'down', side: 'long', plannedR: 0.6 }).riskMultiplier, 1, '2x also needs trend_5m to agree with the side');

  // Same multiplier, different stop distances: equal dollar risk at the stop.
  const strongNarrow = Risk.sizeFixedRisk({ riskUsd: strongConf.riskUsd, entryPrice: 28000, stopPrice: 27975 }); // 25 pts
  const strongWide = Risk.sizeFixedRisk({ riskUsd: strongConf.riskUsd, entryPrice: 28000, stopPrice: 27925 });   // 75 pts
  eq(strongNarrow.lots, 0.3, '1.5x at 25 pts = 7.5 / 25 = 0.3 lots');
  eq(strongWide.lots, 0.1, '1.5x at 75 pts = 7.5 / 75 = 0.1 lots');
  eq(strongNarrow.riskAtStopUsd, 7.5, '1.5x dollar risk at stop = $7.50 (25 pts)');
  eq(strongWide.riskAtStopUsd, 7.5, '1.5x dollar risk at stop = $7.50 (75 pts)');
  ok(near(strongNarrow.riskAtStopUsd, strongWide.riskAtStopUsd) && strongNarrow.lots > strongWide.lots, 'same multiplier: equal dollar risk, smaller size on wider stop');
  const veryNarrow = Risk.sizeFixedRisk({ riskUsd: veryStrongConf.riskUsd, entryPrice: 28000, stopPrice: 27975 }); // 25 pts
  const veryWide = Risk.sizeFixedRisk({ riskUsd: veryStrongConf.riskUsd, entryPrice: 28000, stopPrice: 27900 });     // 100 pts
  eq(veryNarrow.lots, 0.4, '2x at 25 pts = 10 / 25 = 0.4 lots');
  eq(veryWide.lots, 0.1, '2x at 100 pts = 10 / 100 = 0.1 lots');
  eq(veryNarrow.riskAtStopUsd, 10, '2x dollar risk at stop = $10 (25 pts)');
  eq(veryWide.riskAtStopUsd, 10, '2x dollar risk at stop = $10 (100 pts)');

  // Room guard with a multiplied risk: skip (never cut down), with reason.
  const roomStrongSkip = Risk.sizeFixedRisk({ riskUsd: 7.5, entryPrice: 28000, stopPrice: 27975, roomUsd: 7.49 });
  eq(roomStrongSkip.ok, false, '1.5x risk $7.50 > room $7.49 = skip');
  ok(/room/i.test(roomStrongSkip.reason) && /skip/i.test(roomStrongSkip.reason), 'room guard skip is logged in the reason: ' + roomStrongSkip.reason);
  const roomVeryOk = Risk.sizeFixedRisk({ riskUsd: 10, entryPrice: 28000, stopPrice: 27975, roomUsd: 10 });
  eq(roomVeryOk.ok, true, '2x risk $10 fits exactly in a $10 room');
  const roomZero = Risk.sizeFixedRisk({ riskUsd: 7.5, entryPrice: 28000, stopPrice: 27975, roomUsd: 0 });
  eq(roomZero.ok, false, 'room $0 with 1.5x risk = skip');
  ok(/no room/i.test(roomZero.reason) && /skip/i.test(roomZero.reason), 'zero room skip reason: ' + roomZero.reason);

  // Minimum-size skip still works with a multiplier (2x = $10).
  const twoXTooWide = Risk.sizeFixedRisk({ riskUsd: 10, entryPrice: 200000, stopPrice: 89999 }); // 110,001 pts
  eq(twoXTooWide.ok, false, '2x risk with 110,001-point stop is below the minimum lot = skip');
  ok(/minimum lot/i.test(twoXTooWide.reason) && /skip/i.test(twoXTooWide.reason), '2x min-lot skip reason: ' + twoXTooWide.reason);
  const twoXMin = Risk.sizeFixedRisk({ riskUsd: 10, entryPrice: 200000, stopPrice: 100000 }); // exactly 100,000 pts
  eq(twoXMin.ok, true, '2x risk at 100,000 pts gives exactly 0.0001 lot');
  eq(twoXMin.lots, 0.0001, '2x minimum lot 0.0001');

  console.log(`fixed-risk-sizing.test.cjs: ${n} unit checks passed`);
  return n;
}

async function paperTests() {
  const Paper = await import('../lib/paper.mjs');
  let n = 0;
  const eq = (a, b, m) => { assert.deepEqual(a, b, m); n++; };
  const ok = (c, m) => { assert.ok(c, m); n++; };
  const at = Date.parse('2026-12-23T08:00:10Z');
  const alert = (id) => ({
    id, created_at: '2026-12-23T08:00:00.000Z', symbol: 'NAS100-PERP', level_type: 'fvg', level_label: 'FVG test',
    level_price: 27975, close_price: 28000, direction_hint: 'from above', atr_14: 12, session: { ny_date: '2026-12-23' },
  });
  const quote = { bid: 27999.5, ask: 28000.5, at: '2026-12-23T08:00:10.000Z' };
  const decision = (stop, target = 28050) => ({
    action: 'trade', side: 'long', entry_type: 'market', entry: null, stop, target, lot: 0.005,
    reason: 'test', source: 'chat', decided_by: 'chat', validation: { valid: true, errors: [], late: false },
    at: '2026-12-23T08:00:10.000Z', decided_at_ms: at,
  });
  const runtime = { account_snapshot: { equity: 1040, max_drawdown_limit: 990 } };

  // Narrow 25-point stop = 0.2 lots; wide 100-point stop = 0.05 lots; both $5 risk.
  const narrowCall = Paper.makePaperCall({ entry: alert('p-fixed-narrow'), decision: decision(27975), runtime, existingCalls: [], nowMs: at, quote });
  const wideCall = Paper.makePaperCall({ entry: alert('p-fixed-wide'), decision: decision(27900), runtime, existingCalls: [], nowMs: at, quote });
  eq(narrowCall.paper_action, 'take', 'paper take with a narrow stop is sized');
  eq(wideCall.paper_action, 'take', 'paper take with a wide stop is sized');
  eq(narrowCall.sizing_rule, 'fixed_risk_usd', 'paper call records fixed-risk sizing rule');
  eq(narrowCall.fixed_risk_usd, 5, 'paper call records $5 fixed risk');
  eq(narrowCall.stop_distance_points, 25, 'narrow paper stop distance 25 pts');
  eq(wideCall.stop_distance_points, 100, 'wide paper stop distance 100 pts');
  eq(narrowCall.paper_lot, 0.2, 'narrow paper lot = $5 / 25 = 0.2');
  eq(wideCall.paper_lot, 0.05, 'wide paper lot = $5 / 100 = 0.05');
  ok(narrowCall.paper_lot > wideCall.paper_lot, 'narrower stop gets the bigger paper size');
  eq(narrowCall.risk_usd, 5, 'narrow paper risk at stop $5');
  eq(wideCall.risk_usd, 5, 'wide paper risk at stop $5');
  eq(narrowCall.snapshot.risk.fixed_risk_usd, 5, 'paper snapshot stores fixed $5 risk');

  // ---- Confidence-scaled paper calls (real fields carried on risk_confidence) ----
  const confAlert = (id, rc) => Object.assign(alert(id), { risk_confidence: rc });
  // Base 1x ($5): setup_weight 1.0, side_weight 1.0, trend agrees, target within 1R.
  const confBase = Paper.makePaperCall({ entry: confAlert('p-conf-base', { setup_weight: 1.0, side_weight: 1.0, trend_5m: 'up', side: 'long', planned_r: 0.8 }), decision: decision(27975, 28025), runtime, existingCalls: [], nowMs: at, quote });
  eq(confBase.paper_action, 'take', 'base confidence paper take');
  eq(confBase.risk_multiplier, 1, 'base paper call multiplier = 1');
  eq(confBase.risk_usd, 5, 'base paper call risk = $5');
  eq(confBase.paper_lot, 0.2, 'base paper lot = $5 / 25 = 0.2');
  ok(/^base 1x/.test(confBase.confidence_reason), 'base paper call confidence_reason: ' + confBase.confidence_reason);
  // Strong 1.5x ($7.50): setup_weight 1.18 >= 1.15 and trend up agrees with long.
  const confStrong = Paper.makePaperCall({ entry: confAlert('p-conf-strong', { setup_weight: 1.18, side_weight: 1.2, trend_5m: 'up', side: 'long', planned_r: 1.0 }), decision: decision(27975, 28025), runtime, existingCalls: [], nowMs: at, quote });
  eq(confStrong.paper_action, 'take', 'strong confidence paper take');
  eq(confStrong.risk_multiplier, 1.5, 'strong paper call multiplier = 1.5');
  eq(confStrong.risk_usd, 7.5, 'strong paper call risk at stop = $7.50 (25 pts)');
  eq(confStrong.paper_lot, 0.3, 'strong paper lot = $7.50 / 25 = 0.3');
  eq(confStrong.snapshot.risk.risk_multiplier, 1.5, 'snapshot stores the risk multiplier');
  eq(confStrong.snapshot.risk.risk_budget_usd, 7.5, 'snapshot stores the risk budget');
  ok(/^strong 1\.5x/.test(confStrong.confidence_reason), 'strong paper call confidence_reason: ' + confStrong.confidence_reason);
  // Very strong 2x ($10): setup_weight 1.5 (top), side_weight 1.2 > 1.0, planned_r 1.0R <= 1R, trend agrees.
  const confVery = Paper.makePaperCall({ entry: confAlert('p-conf-very', { setup_weight: 1.5, side_weight: 1.2, trend_5m: 'up', side: 'long', planned_r: 1.0 }), decision: decision(27975, 28025), runtime, existingCalls: [], nowMs: at, quote });
  eq(confVery.paper_action, 'take', 'very strong confidence paper take');
  eq(confVery.risk_multiplier, 2, 'very strong paper call multiplier = 2');
  eq(confVery.risk_usd, 10, 'very strong paper call risk at stop = $10 (25 pts)');
  eq(confVery.paper_lot, 0.4, 'very strong paper lot = $10 / 25 = 0.4');
  eq(confVery.confidence_reason, confVery.snapshot.risk.confidence_reason, 'confidence_reason stored on call and snapshot');
  ok(/^very strong 2x/.test(confVery.confidence_reason), 'very strong paper call confidence_reason: ' + confVery.confidence_reason);
  // Same multiplier, different stop distances: equal dollar risk at stop.
  const confStrongWide = Paper.makePaperCall({ entry: confAlert('p-conf-strong-wide', { setup_weight: 1.18, side_weight: 1.2, trend_5m: 'up', side: 'long', planned_r: 1.0 }), decision: decision(27925, 28025), runtime, existingCalls: [], nowMs: at, quote });
  eq(confStrongWide.risk_multiplier, 1.5, 'wide strong call keeps 1.5x');
  eq(confStrongWide.paper_lot, 0.1, 'wide strong paper lot = $7.50 / 75 = 0.1');
  eq(confStrongWide.risk_usd, 7.5, 'wide strong paper risk at stop = $7.50 (75 pts)');
  eq(confStrongWide.risk_usd, confStrong.risk_usd, 'same multiplier, different stops: equal dollar risk at stop');
  ok(confStrong.paper_lot > confStrongWide.paper_lot, 'same multiplier: wider stop gets smaller paper size');
  // Below minimum lot with 2x ($10): 110,001-point stop -> skip and log.
  const skipAlert2 = Object.assign(alert('p-conf-skip'), { close_price: 200000, level_price: 199950, risk_confidence: { setup_weight: 1.5, side_weight: 1.2, trend_5m: 'up', side: 'long', planned_r: 0.8 } });
  const skipQuote2 = { bid: 199999.5, ask: 200000.5, at: '2026-12-23T08:00:10.000Z' };
  const skipDec2 = Object.assign(decision(89999, 200100), { stop: 89999, target: 200100 });
  const skipCall2 = Paper.makePaperCall({ entry: skipAlert2, decision: skipDec2, runtime, existingCalls: [], nowMs: at, quote: skipQuote2 });
  eq(skipCall2.paper_action, 'skip', '2x paper trade skipped below the minimum lot');
  eq(skipCall2.risk_multiplier, 2, 'skipped 2x call still records multiplier 2');
  ok(Array.isArray(skipCall2.paper_block_reasons) && skipCall2.paper_block_reasons.some((r) => /2x/.test(r) && /minimum lot/i.test(r) && /skip/i.test(r)), '2x paper skip reason names multiplier and minimum lot: ' + JSON.stringify(skipCall2.paper_block_reasons));

  // Below minimum lot: paper trade skipped and the reason is on the call.
  // Entry 100000, stop 40000 -> 60,000-point stop -> 5 / 60,000 < 0.0001 lot.
  const skipAlert = Object.assign(alert('p-fixed-skip'), { close_price: 100000, level_price: 99950 });
  const skipQuote = { bid: 99999.5, ask: 100000.5, at: '2026-12-23T08:00:10.000Z' };
  const skipDec = Object.assign(decision(40000), { target: 100100 });
  const skipCall = Paper.makePaperCall({ entry: skipAlert, decision: skipDec, runtime, existingCalls: [], nowMs: at, quote: skipQuote });
  eq(skipCall.decision_action, 'take', 'decision was a take before sizing');
  eq(skipCall.paper_action, 'skip', 'paper trade skipped when size is below the minimum lot');
  eq(skipCall.paper_lot, null, 'no paper lot on a skipped trade');
  ok(Array.isArray(skipCall.paper_block_reasons) && skipCall.paper_block_reasons.some((r) => /fixed-risk sizing/.test(r) && /minimum lot/i.test(r)), 'paper block reason names the minimum lot: ' + JSON.stringify(skipCall.paper_block_reasons));
  ok(/blocked:/.test(skipCall.reason) && /minimum lot/i.test(skipCall.reason), 'paper call reason records the skip: ' + skipCall.reason);

  // ---- Real 5m evaluator wiring: strategy weights + trend_5m + planned_r ----
  const endT5 = Date.parse('2026-12-17T18:45:00.000Z');
  const evalNow = endT5 + 300000 + 3000;
  const oneMinFrom5m = (t5, O, H, L, C) => [
    [t5, O, H, L, C], [t5 + 60000, C, C + 0.1, C - 0.1, C], [t5 + 120000, C, C + 0.1, C - 0.1, C],
    [t5 + 180000, C, C + 0.1, C - 0.1, C], [t5 + 240000, C, C + 0.1, C - 0.1, C],
  ];
  const mk1m = (lastOhlc, baseOhlc) => {
    const out = [];
    for (let i = 19; i >= 0; i--) {
      const t5 = endT5 - i * 300000;
      const [O, H, L, C] = i === 0 ? lastOhlc : baseOhlc;
      for (const row of oneMinFrom5m(t5, O, H, L, C)) out.push({ t: row[0], o: row[1], h: row[2], l: row[3], c: row[4], v: 10 });
    }
    return out;
  };
  const evQuote = { bid: 27602.5, ask: 27603.5, at: new Date(evalNow).toISOString(), at_ms: evalNow, source: 'vest_page_ws' };
  const evRuntime = { account_snapshot: { equity: 1051.79, max_drawdown_limit: 1000, snapshot_at: new Date(evalNow).toISOString() } };
  const strongBars = mk1m([27597, 27604, 27596, 27602], [27550, 27554, 27548, 27551]);
  const strongEv = await Paper.evaluate5mCall({
    bars1m: strongBars, nowMs: evalNow, runtime: evRuntime, quote: evQuote, existingCalls: [], settings: {},
    strategy: { min_setup_weight: 0.75, setup_weights: { round_100: 1.18 }, side_weights: { long: 1.2 }, avoid_sides: [], stop_atr_multiple: 1.5 },
  });
  eq(strongEv.call.snapshot.market_context.trend_5m, 'up', '5m evaluator detects trend_5m up on the rising bar sequence');
  eq(strongEv.call.decision_action, 'take', '5m evaluator takes the round-100 setup for the strong case');
  eq(strongEv.call.strategy.setup_weight, 1.18, 'strong case reads setup_weight 1.18 from strategy.setup_weights');
  eq(strongEv.call.risk_multiplier, 1.5, '5m evaluator uses 1.5x when setup_weight 1.18 and trend_5m up agrees with long');
  eq(strongEv.call.risk_budget_usd, 7.5, '5m evaluator strong risk budget = $7.50');
  const sdStrongEv = Math.abs(strongEv.call.entry - strongEv.call.stop);
  eq(strongEv.call.paper_lot, Risk.floorToStep(7.5 / sdStrongEv, Risk.LOT_STEP), '5m strong paper lot = floor($7.50 / stop distance) to 0.0001');
  ok(strongEv.call.risk_usd <= 7.5 + 1e-9 && strongEv.call.risk_usd > 5, '5m strong risk at stop is above $5 and at most $7.50');
  ok(/^strong 1\.5x/.test(strongEv.call.confidence_reason), '5m strong confidence_reason names the fields: ' + strongEv.call.confidence_reason);
  // Very strong: setup_weight 1.5, side_weight 1.2, target within 1R, trend up.
  const wideHistBars = mk1m([27597, 27604, 27596, 27602], [27500, 27550, 27450, 27500]);
  const veryEv = await Paper.evaluate5mCall({
    bars1m: wideHistBars, nowMs: evalNow, runtime: evRuntime, quote: evQuote, existingCalls: [], settings: {},
    strategy: { min_setup_weight: 0.75, setup_weights: { round_100: 1.5 }, side_weights: { long: 1.2 }, avoid_sides: [], stop_atr_multiple: 1.5 },
  });
  eq(veryEv.call.snapshot.market_context.trend_5m, 'up', 'very strong case still has trend_5m up');
  ok(veryEv.call.planned_r !== null && veryEv.call.planned_r <= 1.0 && veryEv.call.planned_r >= 0.5, 'very strong case target sits within 1R (planned_r ' + veryEv.call.planned_r + ')');
  eq(veryEv.call.risk_multiplier, 2, '5m evaluator uses 2x when setup_weight 1.5, side_weight 1.2 > 1.0, planned_r <= 1.0R and trend agrees');
  eq(veryEv.call.risk_budget_usd, 10, '5m evaluator very strong risk budget = $10');
  const sdVeryEv = Math.abs(veryEv.call.entry - veryEv.call.stop);
  eq(veryEv.call.paper_lot, Risk.floorToStep(10 / sdVeryEv, Risk.LOT_STEP), '5m very strong paper lot = floor($10 / stop distance) to 0.0001');
  ok(veryEv.call.risk_usd <= 10 + 1e-9 && veryEv.call.risk_usd > 7.5, '5m very strong risk at stop is above $7.50 and at most $10');
  ok(/^very strong 2x/.test(veryEv.call.confidence_reason), '5m very strong confidence_reason names the fields: ' + veryEv.call.confidence_reason);

  console.log(`fixed-risk-sizing.test.cjs: ${n} paper checks passed`);
  return n;
}

(async () => {
  const u = unitTests();
  const p = await paperTests();
  console.log(`fixed-risk-sizing.test.cjs: ${u} unit + ${p} paper checks passed`);
})().catch((err) => {
  console.error('fixed-risk-sizing.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
