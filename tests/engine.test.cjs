/*
 * Stage 1 alert engine tests. Zero dependencies.
 * Run: node tests/engine.test.cjs
 */
'use strict';
const assert = require('node:assert/strict');
const Engine = require('../brokers/vest/extension/lib/engine.js');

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

function nyToUtc(y, mo, d, H, M, S) {
  const want = Date.UTC(y, mo - 1, d, H, M || 0, S || 0);
  let ts = want;
  for (let i = 0; i < 4; i++) {
    const p = Engine.nyParts(ts);
    const got = Date.UTC(p.y, p.m - 1, p.d, p.H, p.M, p.S);
    ts += want - got;
  }
  return ts;
}

const NY_DAY = [2026, 12, 17];
function tNY(H, M) {
  return nyToUtc(NY_DAY[0], NY_DAY[1], NY_DAY[2], H, M);
}
function bar(H, M, o, h, l, c, v) {
  return { t: tNY(H, M), o, h, l, c, v: v == null ? 10 : v };
}
function flat(t, price, wiggle) {
  const w = wiggle == null ? 0 : wiggle;
  return { t, o: price, h: price + w, l: price - w, c: price, v: 10 };
}
// Alert window is measured on the 1m close time; a bar opening at close-1m closes at the given NY time.
function windowAtClose(y, mo, d, H, M) {
  return Engine.inAlertWindow(nyToUtc(y, mo, d, H, M) - 60000);
}

// Pre-market 04:00-09:29 flat around center with a given high/low, no round touch.
function quietPremarket(center, halfRange) {
  const bars = [];
  for (let m = 4 * 60; m < 9 * 60 + 30; m++) {
    const H = Math.floor(m / 60);
    const M = m % 60;
    bars.push(bar(H, M, center, center + halfRange, center - halfRange, center));
  }
  return bars;
}

test('market week: Sun 18:00 ET to Fri 16:00 ET, skipping daily 16:00-18:00 ET break', () => {
  // Sunday 2026-12-13 open edge
  assert.equal(windowAtClose(2026, 12, 13, 17, 59), false, 'Sun 17:59 close -> closed');
  assert.equal(windowAtClose(2026, 12, 13, 18, 0), true, 'Sun 18:00 close -> open');
  // Overnight weekday is open (Mon 03:00 ET)
  assert.equal(windowAtClose(2026, 12, 14, 3, 0), true, 'Mon 03:00 close -> open');
  // Thursday daily close: 16:00 close included, 16:01 closed, 16:00-18:00 break, reopen at 18:00
  assert.equal(windowAtClose(2026, 12, 17, 15, 59), true, 'Thu 15:59 close -> open');
  assert.equal(windowAtClose(2026, 12, 17, 16, 0), true, 'Thu 16:00 close -> open edge');
  assert.equal(windowAtClose(2026, 12, 17, 16, 1), false, 'Thu 16:01 close -> break');
  assert.equal(windowAtClose(2026, 12, 17, 17, 59), false, 'Thu 17:59 close -> break');
  assert.equal(windowAtClose(2026, 12, 17, 18, 0), true, 'Thu 18:00 close -> reopen edge');
  // Friday week close
  assert.equal(windowAtClose(2026, 12, 18, 15, 59), true, 'Fri 15:59 close -> open');
  assert.equal(windowAtClose(2026, 12, 18, 16, 0), true, 'Fri 16:00 close -> week-close edge');
  assert.equal(windowAtClose(2026, 12, 18, 16, 1), false, 'Fri 16:01 close -> closed');
  // Saturday closed
  assert.equal(windowAtClose(2026, 12, 19, 12, 0), false, 'Sat 12:00 close -> closed');
  // Summer time (EDT) checks: 2026-07-15 09:31 NY is 13:31 UTC, in session.
  const summerOpen = Date.UTC(2026, 6, 15, 13, 31);
  assert.equal(Engine.nyParts(summerOpen).hhmm, '09:31');
  assert.equal(Engine.inAlertWindow(summerOpen), true);
  assert.equal(windowAtClose(2026, 7, 12, 17, 59), false, 'summer Sun 17:59 close -> closed');
  assert.equal(windowAtClose(2026, 7, 12, 18, 0), true, 'summer Sun 18:00 close -> open');
  const p = Engine.nyParts(tNY(9, 31) + 60000);
  assert.equal(p.dateKey, '2026-12-17');
  assert.equal(p.hhmm, '09:32');
  // inNowWindow follows the same session rule.
  assert.equal(Engine.inNowWindow(nyToUtc(2026, 12, 13, 17, 59)), false);
  assert.equal(Engine.inNowWindow(nyToUtc(2026, 12, 13, 18, 0)), true);
  assert.equal(Engine.inNowWindow(tNY(16, 30)), false, 'daily break');
  assert.equal(Engine.inNowWindow(tNY(18, 0)), true, 'reopen');
  // Trading day resets at 16:00 ET.
  assert.equal(Engine.tradingDayKey(tNY(15, 59)), '2026-12-17');
  assert.equal(Engine.tradingDayKey(tNY(16, 0)), '2026-12-18');
  assert.equal(Engine.tradingDayKey(tNY(23, 59)), '2026-12-18');
});

test('outside the session a round-level touch does not alert', () => {
  const pre = quietPremarket(26830, 4); // PM high 26834, low 26826
  const early = [bar(9, 30, 26850, 26895, 26850, 26890)];
  const bars = pre.concat(early);
  const res = Engine.onBarClose(bars, {}, Engine.createState());
  // 09:30 now closes inside the all-session window; quiet premarket keeps it alert-free.
  assert.equal(res.context.inWindow, true);
  assert.equal(res.alert, null, 'no alert when no level is touched');

  // 16:30 bar closes 16:31 during the daily 16:00-18:00 ET break -> outside session.
  const latePre = quietPremarket(26830, 4);
  const tail = [
    flat(tNY(15, 59), 26850, 1),
    { t: tNY(16, 30), o: 26870, h: 26905, l: 26870, c: 26895, v: 10 },
  ];
  const late = latePre.concat(tail);
  const res2 = Engine.onBarClose(late, {}, Engine.createState());
  assert.equal(res2.context.inWindow, false);
  assert.ok(res2.context.candidates.some((c) => c.level_type === 'round_100' && c.level_price === 26900), 'round 26900 touched');
  assert.equal(res2.alert, null);
});

test('round 100 touch inside the session alerts once with direction from below', () => {
  const pre = quietPremarket(26830, 90); // PM high 26920 / low 26740 enclose the test bars, so only round 26900 is touched
  const seq = [
    bar(9, 30, 26830, 26855, 26830, 26850), // closes 09:31, in session, touches nothing
    bar(9, 31, 26850, 26855, 26848, 26852), // closes 09:32, touches nothing
    bar(9, 32, 26852, 26905, 26848, 26895), // closes 09:33, touches round 26900 from below
  ];
  let bars = pre.slice();
  const state = Engine.createState();
  let res = Engine.onBarClose(bars.concat([seq[0]]), {}, state);
  assert.equal(res.alert, null);
  bars.push(seq[0]);
  res = Engine.onBarClose(bars.concat([seq[1]]), {}, res.state);
  assert.equal(res.alert, null);
  bars.push(seq[1]);
  bars.push(seq[2]);
  const final = Engine.onBarClose(bars, {}, res.state);
  assert.ok(final.alert, 'expected an alert');
  assert.equal(final.alert.level_type, 'round_100');
  assert.equal(final.alert.level_price, 26900);
  assert.equal(final.alert.direction, 'from below');
  assert.equal(final.alert.test, false);
  assert.equal(final.alert.fired_at_ny, '2026-12-17 09:33:00 EST');
});

test('pre-market high/low uses only same-day 04:00-09:30 bars, and touch gives direction from above', () => {
  const pre = quietPremarket(26830, 4);
  // Override 08:00 and 08:05 to set PM high 26950 and PM low 26750.
  pre[4 * 60] = bar(8, 0, 26830, 26950, 26820, 26830);
  pre[4 * 60 + 5] = bar(8, 5, 26830, 26840, 26750, 26830);
  // Drop the quiet 09:28/09:29 bars and replace them with controlled pre-market bars below 26950.
  pre.splice(9 * 60 + 28 - 4 * 60, 2);
  // Previous day's bar and 09:28-09:31 bars must not move the pre-market high above 26950.
  const prior = flat(nyToUtc(2026, 12, 16, 20, 0), 28000, 5);
  const post = [
    bar(9, 28, 26940, 26948, 26935, 26945), // still pre-market, below 26950
    bar(9, 29, 26945, 26948, 26938, 26940), // still pre-market, below 26950
    bar(9, 30, 26940, 26970, 26935, 26960), // not pre-market (09:30), high 26970 ignored
    bar(9, 31, 26960, 26965, 26955, 26960), // not pre-market (09:31), closes 09:32 in session, touches nothing
    bar(9, 32, 26952, 26960, 26940, 26945), // closes 09:33, touches PM high 26950 from above
  ];
  const bars = [prior].concat(pre, post);
  const pm = Engine.computePremarketLevels(bars, bars.length - 1);
  assert.equal(pm.high, 26950);
  assert.equal(pm.low, 26750);
  const ctx = Engine.analyzeBar(bars, {});
  assert.ok(ctx.inWindow);
  const pmTouch = ctx.candidates.find((c) => c.level_type === 'premarket_high');
  assert.ok(pmTouch, 'PM high touched');
  assert.equal(pmTouch.level_price, 26950);
  assert.equal(pmTouch.direction, 'from above');
});

test('pre-market high/low stays available whole NY day 04:00-16:00 ET, not overnight or after 16:00', () => {
  const pre = quietPremarket(26830, 4); // PM high 26834, low 26826
  const afternoon = [
    bar(15, 0, 26850, 26855, 26830, 26834), // closes 15:01, still 04:00-16:00, touches PM high
  ];
  const bars = pre.concat(afternoon);
  const ctx = Engine.analyzeBar(bars, {});
  assert.equal(ctx.inWindow, true);
  assert.ok(ctx.premarket, 'premarket levels present at 15:00 NY');
  assert.equal(ctx.premarket.high, 26834);
  const touch = ctx.candidates.find((c) => c.level_type === 'premarket_high');
  assert.ok(touch, 'PM high touch alert candidate at 15:00 NY');
  assert.equal(touch.level_price, 26834);

  // At 16:00 NY close (16:00-16:01 bar) market week closes -> no premarket levels and no alert.
  const closeBar = bar(16, 0, 26850, 26855, 26830, 26834);
  const closedBars = bars.concat([closeBar]);
  assert.equal(Engine.computePremarketLevels(closedBars, closedBars.length - 1), null);
  assert.equal(Engine.analyzeBar(closedBars, {}).inWindow, false);

  // During the overnight session (e.g. 20:00 NY same date, if market open on a weekday) PM levels are not used.
  const evening = bars.concat([bar(18, 0, 26850, 26855, 26830, 26834)]);
  assert.equal(Engine.computePremarketLevels(evening, evening.length - 1), null, 'no premarket levels after 16:00');
  assert.equal(Engine.analyzeBar(evening, {}).inWindow, true, '18:00 reopen is in session');
});

test('FVG detection uses 3-candle imbalance and respects the configurable ATR multiplier', () => {
  const pre = quietPremarket(26830, 4);
  const bars = pre.concat([
    bar(9, 28, 26830, 26840, 26830, 26840),
    bar(9, 29, 26840, 26845, 26840, 26840),
    bar(9, 30, 26850, 26922, 26850, 26920), // big range
    bar(9, 31, 26920, 26925, 26920, 26924),
    bar(9, 32, 26924, 26927, 26922, 26925),
    bar(9, 33, 26936, 26950, 26936, 26948), // bullish gap 26925-26936 = 11 points
  ]);
  const j = bars.length - 1;
  const fvg = Engine.detectFvgAt(bars, j, { fvg_atr_multiple: 0.5 });
  assert.ok(fvg, 'bullish FVG expected at 0.5 x ATR');
  assert.equal(fvg.dir, 'bullish');
  assert.equal(fvg.low, 26925);
  assert.equal(fvg.high, 26936);
  assert.equal(fvg.createdBarT, bars[j].t);
  assert.ok(fvg.gap >= 0.5 * fvg.atr);
  assert.equal(fvg.gap, 11);
  assert.ok(fvg.atr > 11, 'ATR(14) is above the 11-point gap, so 1.0 x ATR filters it');
  assert.equal(Engine.detectFvgAt(bars, j, { fvg_atr_multiple: 1.0 }), null, '1.0 x ATR must filter an 11-point gap');
  assert.equal(Engine.detectFvgAt(bars, j, { fvg_atr_multiple: 5 }), null, '5 x ATR must filter an 11-point gap');
  // Not eligible on the bar that confirms it; eligible from the next bar.
  assert.equal(Engine.activeFvgsBefore(bars, j, { fvg_atr_multiple: 0.5 }).some((z) => z.id === fvg.id), false);
  const next = bars.concat([bar(9, 34, 26942, 26944, 26930, 26933)]);
  assert.equal(Engine.activeFvgsBefore(next, next.length - 1, { fvg_atr_multiple: 0.5 }).some((z) => z.id === fvg.id), true);
});

test('FVG touch on a later candle alerts with zone, mid level and direction from above', () => {
  const pre = quietPremarket(26830, 4); // PM high 26834, far below the test bars
  const seq = [
    bar(9, 31, 26855, 26878, 26850, 26875),
    bar(9, 32, 26875, 26882, 26870, 26880),
    bar(9, 33, 26880, 26884, 26878, 26880),
    bar(9, 34, 26892, 26899, 26892, 26896), // bullish FVG gap 26882-26892 (10 points)
    bar(9, 35, 26896, 26897, 26886, 26888), // touches FVG zone, prev close above mid
  ];
  let bars = pre.slice();
  const state = Engine.createState();
  let last = null;
  for (let i = 0; i < seq.length; i++) {
    bars.push(seq[i]);
    last = Engine.onBarClose(bars, { fvg_atr_multiple: 0.5 }, state);
    if (i < seq.length - 1) assert.equal(last.alert, null, 'no alert before the FVG touch bar');
  }
  assert.ok(last.alert, 'expected FVG alert');
  assert.equal(last.alert.level_type, 'fvg');
  assert.equal(last.alert.zone.low, 26882);
  assert.equal(last.alert.zone.high, 26892);
  assert.equal(last.alert.zone.direction, 'bullish');
  assert.equal(last.alert.level_price, 26887);
  assert.equal(last.alert.direction, 'from above');
});

test('one active alert + per-level re-arm: repeated touches stay quiet, then re-arm after 5 untouched closes', () => {
  const pre = quietPremarket(26830, 90); // PM high 26920 / low 26740 enclose the test bars, so only round 26900 is touched
  const seq = [
    bar(9, 30, 26830, 26860, 26830, 26855), // closes 09:31, in session, touches nothing
    bar(9, 31, 26855, 26905, 26855, 26895), // alert 1: round 26900 from below (close 09:32)
    bar(9, 32, 26895, 26902, 26890, 26899), // touch 26900 -> active + lock reset
    bar(9, 33, 26899, 26901, 26894, 26896), // touch 26900 -> still locked
    bar(9, 34, 26895, 26898, 26893, 26895), // untouched 1
    bar(9, 35, 26895, 26898, 26892, 26894), // untouched 2
    bar(9, 36, 26894, 26897, 26891, 26893), // untouched 3 -> active clears, lock still has 2 to go
    bar(9, 37, 26893, 26897, 26891, 26892), // untouched 4
    bar(9, 38, 26892, 26897, 26891, 26893), // untouched 5 -> lock cleared (re-armed)
    bar(9, 39, 26893, 26904, 26892, 26897), // fresh touch 26900 -> alert 2
  ];
  let bars = pre.slice();
  const state = Engine.createState();
  const alerts = [];
  let afterRelease = null;
  for (let i = 0; i < seq.length; i++) {
    bars.push(seq[i]);
    const res = Engine.onBarClose(bars, { active_release_bars: 3, rearm_bars: 5 }, state);
    if (res.alert) alerts.push({ hour: i, alert: res.alert, stateJSON: JSON.parse(JSON.stringify(res.state)) });
    if (i === 6) afterRelease = JSON.parse(JSON.stringify(res.state));
  }
  assert.equal(alerts.length, 2, 'exactly two alerts expected');
  assert.equal(alerts[0].alert.level_price, 26900);
  assert.equal(alerts[0].alert.fired_at_ny, '2026-12-17 09:32:00 EST');
  assert.equal(alerts[1].alert.level_price, 26900);
  assert.equal(alerts[1].alert.fired_at_ny, '2026-12-17 09:40:00 EST');
  // After the 3rd untouched close the active alert is released, while the per-level lock is still present.
  assert.equal(afterRelease.activeAlert, null);
  assert.ok(afterRelease.locks['round:26900|from below'], 'level lock still present before re-arm count');
});

test('active alert blocks another level while its own level is still being touched', () => {
  const pre = quietPremarket(26850, 40); // PM high 26890, PM low 26810
  // Bar at 09:31 touches PM high 26890 and round 26900; priority gives PM high.
  const b1 = bar(9, 31, 26870, 26905, 26870, 26895);
  // Next bar keeps touching PM high 26890 (low 26880) and also round 26900 -> must be suppressed.
  const b2 = bar(9, 32, 26895, 26902, 26880, 26899);
  let bars = pre.concat([flat(tNY(9, 30), 26860, 0), b1]);
  const state = Engine.createState();
  let res = Engine.onBarClose(bars, {}, state);
  assert.ok(res.alert, 'first alert expected');
  assert.equal(res.alert.level_type, 'premarket_high');
  assert.equal(res.alert.level_price, 26890);
  bars.push(b2);
  res = Engine.onBarClose(bars, {}, res.state);
  assert.ok(res.context.candidates.some((c) => c.level_type === 'round_100' && c.level_price === 26900), 'round 26900 touched on second bar');
  assert.equal(res.alert, null, 'active alert must block round 26900 while PM high is still touched');
  assert.ok(res.state.activeAlert, 'active alert still active');
});

test('forced test alert is flagged test, uses nearest round 100 and gives chart levels', () => {
  const pre = quietPremarket(26830, 4);
  const seq = [
    bar(9, 30, 26850, 26922, 26850, 26920),
    bar(9, 31, 26920, 26925, 26920, 26924),
    bar(9, 32, 26924, 26927, 26922, 26925),
    bar(9, 33, 26936, 26950, 26936, 26948),
  ];
  const bars = pre.concat(seq);
  const testAlert = Engine.makeTestAlert(bars, { fvg_atr_multiple: 0.5 });
  assert.ok(testAlert);
  assert.equal(testAlert.test, true);
  assert.equal(testAlert.level_type, 'round_100');
  assert.equal(testAlert.level_price, 26900);
  const built = Engine.buildChartLevels(bars, { fvg_atr_multiple: 0.5 }, testAlert);
  assert.ok(built.context.premarket, 'premarket context present');
  const kinds = new Set(built.levels.map((l) => l.kind));
  assert.ok(kinds.has('alert'));
  assert.ok(kinds.has('fvg'));
  assert.ok(kinds.has('premarket_high'));
  assert.ok(kinds.has('premarket_low'));
  assert.ok(kinds.has('round_100'));
  const alertLvl = built.levels.find((l) => l.kind === 'alert');
  assert.equal(alertLvl.price, 26900);
  assert.equal(alertLvl.test, true);
});

console.log(`\n${passed} engine tests passed.`);
