/*
 * BTC branch tests (2026-12-25): session routing (NDX open -> NDX, NDX closed
 * -> BTC-PERP), BTC setup shape (round 500/1000, prior UTC day high/low, 5m FVG
 * retest), real-level target on tick 0.1, 25% of 50x equity cut to room with
 * 0.0001/side fee, one BTC position at a time, learning excludes legacy BTC
 * calls, and executor TP/SL tick handling for BTC.
 * Run: node tests/btc-branch.test.cjs
 */
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');

const Executor = require(path.join(__dirname, '..', 'brokers', 'vest', 'extension', 'lib', 'executor.js'));
const Risk = require(path.join(__dirname, '..', 'brokers', 'vest', 'extension', 'lib', 'risk.js'));

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name);
    throw err;
  }
}
const eq = (a, b, m) => assert.deepEqual(a, b, m);
const ok = (c, m) => assert.ok(c, m);

function mkBars5(closes, opts) {
  const o = opts || {};
  const n = closes.length;
  const lastT = Math.floor(Date.now() / 300000) * 300000 - 300000;
  return closes.map((c, i) => {
    const t = lastT - (n - 1 - i) * 300000;
    const open = o.opens ? o.opens[i] : (i ? closes[i - 1] : c);
    return {
      t,
      o: open,
      h: o.highs ? o.highs[i] : Math.max(open, c) + 5,
      l: o.lows ? o.lows[i] : Math.min(open, c) - 5,
      c,
      v: 10,
    };
  });
}

(async () => {
  const Session = await import('../lib/session.mjs');
  const Instrument = await import('../lib/instrument.mjs');
  const Paper = await import('../lib/paper.mjs');
  const Learning = await import('../lib/learning.mjs');

  await test('session: NDX closed on holiday -> BTC branch; NDX open weekday -> NDX branch', () => {
    // Fri 2026-12-25 is a holiday. 15:00Z = 10:00 ET -> NDX closed, BTC active.
    const hol = Session.activeBranchFor(Date.parse('2026-12-25T15:00:00Z'));
    eq(hol.active_instrument, 'btc', 'holiday 10:00 ET routes to BTC');
    eq(hol.ndx_open, false, 'NDX closed on holiday');
    eq(hol.ndx_reason, 'holiday', 'reason is holiday');
    eq(hol.active_symbol, 'BTC-PERP', 'active symbol is BTC-PERP');
    eq(hol.page_path, '/trade/BTC-PERP', 'page path is BTC-PERP');
    // Thu 2026-12-24 10:00 ET = 15:00Z -> NDX open, BTC skipped.
    const open = Session.activeBranchFor(Date.parse('2026-12-24T15:00:00Z'));
    eq(open.active_instrument, 'ndx', 'NDX open routes to NDX');
    eq(open.ndx_open, true, 'NDX open flag');
    eq(open.page_path, '/trade/NAS100-PERP', 'page path is NAS100-PERP');
  });

  await test('session: daily 16:00-18:00 ET break, weekend, Sunday open and next eval', () => {
    // Thu 2026-12-24 21:30Z = 16:30 ET -> daily break -> BTC.
    const brk = Session.activeBranchFor(Date.parse('2026-12-24T21:30:00Z'));
    eq(brk.active_instrument, 'btc', 'daily break routes to BTC');
    eq(brk.ndx_reason, 'daily_break', 'daily break reason');
    eq(new Date(brk.next_ndx_open_at).toISOString(), '2026-12-24T23:00:00.000Z', 'daily break reopens 18:00 ET');
    // Sat 2026-12-26 17:00Z = 12:00 ET -> weekend -> BTC.
    const sat = Session.activeBranchFor(Date.parse('2026-12-26T17:00:00Z'));
    eq(sat.active_instrument, 'btc', 'Saturday routes to BTC');
    eq(sat.ndx_reason, 'weekend', 'weekend reason');
    // Sun 2026-12-27 22:30Z = 17:30 ET -> still weekend -> BTC; 23:00Z = 18:00 ET -> NDX.
    eq(Session.activeBranchFor(Date.parse('2026-12-27T22:30:00Z')).active_instrument, 'btc', 'Sunday before 18:00 ET is BTC');
    const sunOpen = Session.activeBranchFor(Date.parse('2026-12-27T23:00:00Z'));
    eq(sunOpen.active_instrument, 'ndx', 'Sunday 18:00 ET opens NDX');
    // BTC next eval is the next 5m boundary after now.
    const t = Date.parse('2026-12-25T23:46:12Z');
    const b = Session.activeBranchFor(t);
    eq(b.next_eval_at_ms, Session.next5mCloseMs(t), 'next BTC eval is next 5m close');
    ok(b.next_eval_at_ms > t, 'next eval is in the future');
    // Fri 18:46 ET holiday/weekend -> NDX next open Sun 18:00 ET = 23:00Z.
    const fri = Session.activeBranchFor(Date.parse('2026-12-25T23:46:00Z'));
    eq(fri.active_instrument, 'btc', 'Friday 18:46 ET (holiday) -> BTC');
    eq(new Date(fri.next_ndx_open_at).toISOString(), '2026-12-27T23:00:00.000Z', 'next NDX open is Sunday 18:00 ET');
  });

  await test('BTC instrument: exact symbol, 50x, 0.0001 fee, round 500/1000, tick 0.1, profile', () => {
    const btc = Instrument.resolveInstrument('btc');
    eq(btc.data_symbol, 'BTC-PERP', 'Vest BTC symbol');
    eq(btc.display_symbol, 'BTC-PERP', 'Vest display symbol');
    eq(btc.leverage, 50, '50x leverage');
    eq(btc.taker_fee_rate, 0.0001, 'taker fee 0.0001');
    eq(btc.tick_size, 0.1, 'price tick 0.1');
    eq(btc.round_step, 500, 'round step 500');
    eq(btc.round_steps, [500, 1000], 'round levels 500 and 1000');
    eq(btc.lot_step, 0.0001, 'lot step 0.0001');
    eq(btc.contract_size, 1, '1 lot = 1 BTC');
    eq(btc.setup_profile, 'btc-round500-v1', 'new BTC setup profile tag');
    eq(btc.sizing_rule, 'power_25_percent_room_cut', 'sizing rule');
    const ndx = Instrument.resolveInstrument('ndx');
    eq(ndx.data_symbol, 'NDX-USD-PERP', 'NDX symbol unchanged');
    eq(ndx.round_step, 100, 'NDX round step unchanged');
    eq(ndx.taker_fee_rate, 0.000025, 'NDX fee unchanged');
  });

  await test('BTC target: real round 500/1000 level, min 0.5R, 0.1 tick', () => {
    eq(Paper.roundLevelTarget({ side: 'long', entry: 49860, stop: 49700, step: 500, tick: 0.1 }), 50000, 'long target nearest 500 above');
    eq(Paper.roundLevelTarget({ side: 'short', entry: 50140, stop: 50300, step: 500, tick: 0.1 }), 50000, 'short target nearest 500 below');
    eq(Paper.roundLevelTarget({ side: 'long', entry: 49980, stop: 49700, step: 500, tick: 0.1 }), 50500, 'target at least 0.5R away (skips 50000)');
    eq(Paper.roundLevelTarget({ side: 'short', entry: 50020, stop: 50300, step: 500, tick: 0.1 }), 49500, 'short target at least 0.5R away');
    const t = Paper.roundLevelTarget({ side: 'long', entry: 49851.3, stop: 49700, step: 500, tick: 0.1 });
    eq(Math.round(t * 10), t * 10, 'target snapped to 0.1 tick');
  });

  await test('BTC setups: round 500, round 1000, prior UTC day high/low, 5m FVG retest', async () => {
    const btc = Instrument.resolveInstrument('btc');
    // Round 1000 level inside the last bar range, closed below -> short.
    const barsA = mkBars5(Array.from({ length: 20 }, () => 50000));
    barsA[19] = { ...barsA[19], o: 50040, h: 50060, l: 49880, c: 49900 };
    const sa = Paper.detect5mSetup({ bars5: barsA, bars1m: [], bars5History: [], nowMs: Date.now(), settings: { fvg_atr_multiple: 0.5 }, instrument: btc });
    ok(sa.setup === true, 'round setup found');
    eq(sa.side, 'short', 'closed below round level -> short');
    eq(sa.level_type, 'round_1000', '50000 is a round 1000 level');
    eq(sa.level_price, 50000, 'round level price');
    // Round 500 level away from a 1000 multiple.
    const barsB = mkBars5(Array.from({ length: 20 }, () => 49500));
    barsB[19] = { ...barsB[19], o: 49530, h: 49560, l: 49430, c: 49550 };
    const sb = Paper.detect5mSetup({ bars5: barsB, bars1m: [], bars5History: [], nowMs: Date.now(), settings: { fvg_atr_multiple: 0.5 }, instrument: btc });
    ok(sb.setup === true, 'round 500 setup found');
    eq(sb.side, 'long', 'closed above round level -> long');
    eq(sb.level_type, 'round_500', '49500 is a round 500 level');
    eq(sb.level_price, 49500, 'round 500 price');
    // Prior UTC day high rejection.
    const nowMs = Date.parse('2026-12-26T02:00:00Z');
    const lastT = Math.floor(nowMs / 300000) * 300000 - 300000;
    const barsC = Array.from({ length: 20 }, (_, i) => ({ t: lastT - (19 - i) * 300000, o: 50130, h: 50200, l: 50120, c: 50150, v: 10 }));
    barsC[19] = { ...barsC[19], o: 50150, h: 50250, l: 50120, c: 50180 };
    const histT = Date.parse('2026-12-25T00:00:00Z');
    const history = Array.from({ length: 120 }, (_, i) => ({ t: histT + i * 300000, o: 49500, h: i === 3 ? 50237 : 49600, l: i === 4 ? 49000 : 49400, c: 49500, v: 1 }));
    const sc = Paper.detect5mSetup({ bars5: barsC, bars1m: [], bars5History: history, nowMs, settings: { fvg_atr_multiple: 0.5 }, instrument: btc });
    ok(sc.setup === true, 'prior day setup found');
    eq(sc.level_type, 'prior_day_high', 'prior UTC day high rejection');
    eq(sc.side, 'short', 'rejection is short');
    eq(sc.level_price, 50237, 'prior day high price');
    // 5m bullish FVG retest.
    const base = Array.from({ length: 20 }, (_, i) => ({ t: lastT - (19 - i) * 300000, o: 51090, h: 51100, l: 51080, c: 51095, v: 10 }));
    base[15] = { t: base[15].t, o: 51040, h: 51050, l: 51020, c: 51040, v: 10 }; // i-2 high 51050
    base[17] = { t: base[17].t, o: 51070, h: 51130, l: 51100, c: 51120, v: 10 }; // c low 51100 -> gap 50
    base[19] = { t: base[19].t, o: 51120, h: 51190, l: 51090, c: 51160, v: 10 }; // retest zone 51050-51100, close above
    const sf = Paper.detect5mSetup({ bars5: base, bars1m: [], bars5History: [], nowMs, settings: { fvg_atr_multiple: 0.5 }, instrument: btc });
    ok(sf.setup === true, 'FVG setup found');
    eq(sf.level_type, 'fvg', '5m FVG retest type');
    eq(sf.side, 'long', 'bullish FVG retest is long');
  });

  await test('BTC sizing: 25% of 50x equity cut to room $7.47 with 0.0001 fee and room guard', () => {
    const s = Risk.sizeBtcOrder({ equity: 1007.47, floorEquity: 1000, entryPrice: 49850, stopPrice: 49350 });
    ok(s.ok === true, 'fits room: ' + s.reason);
    eq(s.powerPercent, 25, '25% power');
    eq(s.leverage, 50, '50x leverage');
    eq(s.roomUsd, 7.47, 'room = 1007.47 - 1000');
    ok(s.lots >= 0.0001, 'at least minimum lot');
    ok(s.riskAtStopUsd <= s.roomUsd + 1e-6, 'risk at stop incl fees <= room');
    ok(s.baseLots > s.lots, 'peak 25% order is cut down to room');
    ok(s.stopAdjusted === true, 'cut flagged');
    ok(Math.abs(s.feesRoundTripUsd - (s.lots * 0.0001 * (49850 + 49350))) < 1e-5, 'fee 0.0001 per side on entry+stop');
    ok(s.orderValueUsd > 0 && s.marginUsd > 0, 'order value and margin recorded');
    eq(Math.round(s.orderValueUsd * 100), Math.round(s.lots * 49850 * 100), 'order value = lots x price');
    eq(Math.round(s.marginUsd * 100), Math.round((s.orderValueUsd / 50) * 100), 'margin = order value / 50');
    // Tiny room: cannot fit even the minimum lot with the fee -> reject, never send.
    const bad = Risk.sizeBtcOrder({ equity: 1000.01, floorEquity: 1000, entryPrice: 49850, stopPrice: 49350 });
    ok(bad.ok === false, 'risk at stop > room rejected');
    ok(/room/i.test(String(bad.reason)), 'reject reason names room');
    // Room <= 0 -> reject.
    const none = Risk.sizeBtcOrder({ equity: 1000, floorEquity: 1000, entryPrice: 49850, stopPrice: 49350 });
    ok(none.ok === false && /room/i.test(String(none.reason)), 'no room rejected');
  });

  await test('BTC paper: new profile tag, room sizing, one BTC position at a time', async () => {
    const btc = Instrument.resolveInstrument('btc');
    const nowMs = Date.parse('2026-12-26T02:00:00Z');
    const lastClose = Math.floor(nowMs / 300000) * 300000;
    // Build 1m bars for 20 closed 5m candles; last 5m bar touches round 50000.
    const bars1m = [];
    for (let b = 20; b >= 1; b--) {
      const t5 = lastClose - b * 300000;
      for (let m = 0; m < 5; m++) {
        let o = 50000, h = 50010, l = 49990, c = 50000;
        if (b === 1) {
          if (m === 0) { o = 50040; h = 50060; l = 49980; c = 50030; }
          if (m === 1) { o = 50030; h = 50040; l = 49920; c = 49940; }
          if (m === 2) { o = 49940; h = 49950; l = 49900; c = 49910; }
          if (m >= 3) { o = 49910; h = 49920; l = 49890; c = 49900; }
        }
        bars1m.push({ t: t5 + m * 60000, o, h, l, c, v: 10 });
      }
    }
    const runtime = {
      liveA: { account_snapshot: { equity: 1007.47, max_drawdown_limit: 1000 } },
      account_snapshot: { equity: 1007.47, max_drawdown_limit: 1000 },
    };
    const ev = Paper.evaluate5mCall({ bars1m, bars5History: [], nowMs: lastClose + 1000, runtime, quote: null, existingCalls: [], settings: { fvg_atr_multiple: 0.5 }, instrument: btc });
    ok(ev && ev.call, 'paper call created');
    eq(ev.call.instrument, 'btc', 'call tagged btc');
    eq(ev.call.data_symbol, 'BTC-PERP', 'call data symbol BTC-PERP');
    eq(ev.call.setup_profile, 'btc-round500-v1', 'call tagged new BTC profile');
    eq(ev.call.side, 'short', 'round 1000 touch closed below -> short');
    ok(ev.call.paper_action === 'take', 'take sized: ' + ev.call.paper_action + ' ' + (ev.call.paper_block_reasons || []).join(','));
    ok(ev.call.paper_lot >= 0.0001, 'paper lot at least 0.0001');
    ok(ev.call.risk_usd <= 7.47 + 0.01, 'paper risk at stop <= room');
    ok(ev.call.target < ev.call.entry && ev.call.target % 500 === 0, 'short target at a real round level');
    // Second BTC call while first BTC take is open -> skip one BTC position at a time.
    const later = lastClose + 300000 + 1000;
    const bars2 = bars1m.concat(bars1m.slice(-5).map((x) => ({ ...x, t: x.t + 300000 })));
    const ev2 = Paper.evaluate5mCall({ bars1m: bars2, bars5History: [], nowMs: later, runtime, quote: null, existingCalls: [ev.call], settings: { fvg_atr_multiple: 0.5 }, instrument: btc });
    ok(ev2 && ev2.call, 'second call created');
    ok(ev2.call.paper_action === 'skip', 'second BTC take skipped while one is open');
    ok((ev2.call.paper_block_reasons || []).includes('one_btc_position_at_a_time'), 'one position block reason recorded');
  });

  await test('BTC learning: legacy round-100 BTC calls excluded from new strategy', () => {
    const legacy = [
      { paper_id: 'legacy-1', instrument: 'btc', loop: '5m_eval', strategy_name: '5m_engine', setup_profile: 'btc-round100-v1', paper_action: 'take', score_status: 'scored', outcome: 'loss', r_multiple: -1, side: 'short', alert: { level_type: 'round_100' } },
      { paper_id: 'legacy-2', instrument: 'btc', loop: '5m_eval', strategy_name: '5m_engine', setup_profile: 'btc-round100-v1', paper_action: 'take', score_status: 'scored', outcome: 'loss', r_multiple: -1, side: 'short', alert: { level_type: 'round_100' } },
    ];
    const l0 = Learning.deriveInstrumentLearning(legacy, 'btc', Date.now());
    eq(l0.stats.closed, 0, 'legacy BTC calls excluded (closed=0)');
    eq(l0.settings.stop_atr_multiple, 1.5, 'legacy calls do not tune the new BTC strategy');
    const fresh = legacy.map((c) => ({ ...c, setup_profile: 'btc-round500-v1', alert: { level_type: 'round_500' } }));
    const l1 = Learning.deriveInstrumentLearning(fresh, 'btc', Date.now());
    eq(l1.stats.closed, 2, 'new-profile BTC calls count');
    const ndx = [{ paper_id: 'ndx-1', instrument: 'ndx', loop: '5m_eval', strategy_name: '5m_engine', paper_action: 'take', score_status: 'scored', outcome: 'win', r_multiple: 1, side: 'long', alert: { level_type: 'fvg' } }];
    eq(Learning.deriveInstrumentLearning(ndx, 'ndx', Date.now()).stats.closed, 1, 'NDX learning unchanged');
  });

  await test('executor: BTC TP/SL rounds to 0.1 tick and formats 1 decimal; NDX keeps 0.25', () => {
    const tp = Executor.ticketTpslLevels('long', 49350.03, 50000.04, 0.1);
    eq(Math.round(tp.stop * 10) / 10, 49350.1, 'long stop rounds up to 0.1');
    eq(Math.round(tp.target * 10) / 10, 50000.1, 'long target rounds up to 0.1');
    const ts = Executor.ticketTpslLevels('short', 50300.09, 49700.01, 0.1);
    eq(Math.round(ts.stop * 10) / 10, 50300, 'short stop rounds down to 0.1');
    eq(Math.round(ts.target * 10) / 10, 49700, 'short target rounds down to 0.1');
    const ndx = Executor.ticketTpslLevels('long', 27601.1, 27650.1);
    eq(ndx.stop, 27601.25, 'NDX default 0.25 tick unchanged');
    eq(ndx.target, 27650.25, 'NDX default target 0.25 unchanged');
    const r = Risk.roundTpslLevels('long', 49350.03, 50000.04, 0.1);
    eq(Math.round(r.stop * 10) / 10, 49350.1, 'Risk.roundTpslLevels BTC tick');
    eq(Math.round(r.target * 10) / 10, 50000.1, 'Risk.roundTpslLevels BTC target');
    ok(Risk.BTC_SYMBOL === 'BTC-PERP' && Risk.BTC_TAKER_FEE_RATE === 0.0001, 'risk exports BTC constants');
  });

  console.log(`btc-branch.test.cjs: ${passed} checks passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
