#!/usr/bin/env node
/* R1 sweep paper wiring tests: exact P59 rule, skip logging, overnight range,
 * room-based sizing assumption, cash-close scoring, and strategy separation in
 * scoreboard / memory graph / learning. No live order path is exercised. */
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const Risk = require(path.join(__dirname, '..', 'brokers', 'vest', 'extension', 'lib', 'risk.js'));

function approx(a, b, msg, eps = 1e-6) {
  assert.ok(Math.abs(Number(a) - Number(b)) <= eps, `${msg}: got ${a}, expected ${b}`);
}
function et(y, m, d, H, M) {
  return Paper.etWallToMs(y, m, d, H, M);
}
let Paper, Graph, Learning;

function makeOvernightBars({ high = 100, low = 90, startAt1800 = true, skipOne = false } = {}) {
  const bars = [];
  const start = et(2026, 12, 21, 18, 0);
  const end = et(2026, 12, 22, 9, 30);
  const highT = et(2026, 12, 21, 22, 0);
  const lowT = et(2026, 12, 21, 20, 0);
  for (let t = start; t < end; t += 300000) {
    if (!startAt1800 && t === start) continue;
    if (skipOne && t === et(2026, 12, 21, 23, 0)) continue;
    const h = t === highT ? high : Math.min(high, 95.5);
    const l = t === lowT ? low : Math.max(low, 94.5);
    bars.push({ t, o: 95, h, l, c: 95 });
  }
  // Post-cash prior-day bar: must NOT be in the causal 18:00-09:29 ET range.
  const afterCashT = et(2026, 12, 21, 16, 5);
  bars.push({ t: afterCashT, o: 90, h: 999, l: 50, c: 90 });
  return bars;
}

function makeCashBars(specs) {
  const open = et(2026, 12, 22, 9, 30);
  return specs.map((s, i) => ({ t: open + i * 300000, o: s[0], h: s[1], l: s[2], c: s[3] }));
}

function neutralSpecs() {
  return [
    [95, 96, 94, 95],
    [95, 96, 94, 95],
    [95, 96, 94, 95],
    [95, 96, 94, 95],
    [95, 96, 94, 95],
    [95, 96, 94, 95],
  ];
}

function runtimeB(equity = 1000) {
  return { account_snapshot: { account_number: '1002', equity, max_drawdown_limit: 995 } };
}

function evaluate(bars5, opts = {}) {
  const nowMs = opts.nowMs !== undefined ? opts.nowMs : et(2026, 12, 22, 10, 0) + 5000;
  return Paper.evaluateR1Call({
    bars5,
    nowMs,
    runtime: opts.runtime || runtimeB(1000),
    quote: null,
    existingCalls: opts.existingCalls || [],
  });
}

function oneMinBars(startMs, endMs, fn) {
  const list = [];
  for (let t = startMs; t < endMs; t += 60000) {
    const q = fn(t);
    list.push({ t, o: q.o, h: q.h, l: q.l, c: q.c });
  }
  return list;
}

(async () => {
  Paper = await import('../lib/paper.mjs');
  Graph = await import('../lib/graph.mjs');
  Learning = await import('../lib/learning.mjs');
  let n = 0;
  const ok = (cond, msg) => { assert.ok(cond, msg); n++; };
  const eq = (a, b, msg) => { assert.equal(a, b, msg); n++; };

  // 1) Overnight-high sweep take: exact rule, causal overnight range, room sizing, entry bar price.
  {
    const specs = neutralSpecs();
    specs[0] = [95, 101, 94.8, 99.5]; // 09:30 sweeps overnight high 100, closes back below
    specs[1] = [99, 99.5, 98, 98.5];  // 09:35 entry bar open = 99
    const bars5 = makeOvernightBars({ high: 100, low: 90 }).concat(makeCashBars(specs));
    const nowMs = et(2026, 12, 22, 10, 0) + 5000;
    const ev = evaluate(bars5, { nowMs, runtime: runtimeB(1000) });
    ok(ev.call && !ev.duplicate, 'R1 take returns a call');
    const c = ev.call;
    eq(c.strategy_name, 'r1_sweep', 'R1 call has separate strategy_name');
    eq(c.strategy_label, 'R1 sweep (P59)', 'R1 call has separate strategy label');
    eq(c.loop, 'r1_paper', 'R1 call has its own loop');
    eq(c.alert_id, 'eval-r1-2026-12-22', 'R1 alert id per session');
    eq(c.decision_action, 'take', 'R1 take action');
    eq(c.paper_action, 'take', 'R1 paper action take');
    eq(c.side, 'short', 'overnight-high sweep is short');
    approx(c.entry, 99, 'entry = 09:35 5m bar open');
    approx(c.stop, 101.25, 'stop = wick 101 + 0.25');
    approx(c.target, 95.625, 'target = entry - 1.5R (2.25 * 1.5 = 3.375)');
    approx(c.r1.risk_points, 2.25, 'risk = 2.25 points');
    approx(c.planned_r, 1.5, 'planned target R = 1.5');
    eq(c.entry_bar_price, 99, 'entry_bar_price recorded = 5m entry bar open');
    eq(c.entry_bar_et, '2026-12-22 09:35 ET', 'entry bar ET time recorded');
    eq(c.entry_bar_time, '2026-12-22T14:35:00.000Z', 'entry bar UTC time recorded (EST)');
    eq(c.decision_at, '2026-12-22T14:35:00.000Z', 'scoring decision time = entry bar open');
    eq(c.expires_at, '2026-12-22T21:00:00.000Z', 'expires at 16:00 ET cash close');
    eq(c.r1.overnight_range.from_et, '18:00', 'overnight range starts 18:00 ET');
    eq(c.r1.overnight_range.to_et, '09:29', 'overnight range ends 09:29 ET');
    eq(c.r1.overnight_range.bars_used, 186, 'overnight range uses 186 5m bars (18:00-09:25 inclusive)');
    eq(c.r1.overnight_range.first_bar_et, '2026-12-21 18:00 ET', 'first overnight bar is 18:00 ET');
    eq(c.r1.overnight_range.last_bar_et, '2026-12-22 09:25 ET', 'last overnight bar starts 09:25 ET');
    ok(/09:25 to 09:29:59 ET/.test(c.r1.overnight_range.last_bar_covers_et), 'last overnight bar covers 09:25-09:29:59 ET');
    eq(c.r1.overnight_range.complete, true, 'overnight range complete');
    approx(c.r1.overnight_range.high, 100, 'overnight high excludes post-cash 999 and 09:30 high 101');
    approx(c.r1.overnight_range.low, 90, 'overnight low excludes post-cash 50 and 09:30 low 94.8');
    const expectedSize = Risk.sizeLiveOrder({ equity: 1000, floorEquity: 995, entryPrice: 99, stopPrice: 101.25 });
    ok(expectedSize.ok, 'room-based sizing test setup works');
    eq(c.r1.sizing.assumed_account, '1002', 'sizing assumption account B');
    approx(c.r1.sizing.assumed_equity_usd, 1000, 'sizing assumption equity stored');
    approx(c.r1.sizing.assumed_floor_equity_usd, 995, 'sizing assumption floor stored');
    approx(c.r1.sizing.assumed_room_usd, 5, 'sizing assumption room stored');
    eq(c.paper_lot, expectedSize.lots, 'paper lot = live room-based sizeLiveOrder lots');
    approx(c.risk_usd, expectedSize.riskAtStopUsd, 'risk_usd = live room-based risk at stop');
    ok(/room-based sizing assumption/i.test(c.r1.sizing_assumption), 'sizing assumption noted in r1 log');
    ok(/room-based sizing assumption/i.test(c.reason), 'sizing assumption noted in reason');
    ok(/room-based sizing assumption/i.test(c.risk_cap_note), 'sizing assumption noted in risk_cap_note');
    ok(/live order path: NO|no live order path/i.test(c.r1.live_rule_note) || c.r1.live_order_path === false, 'R1 logs no live order path');
    eq(c.r1.live_order_path, false, 'R1 call explicitly flags no live order path');
    eq(c.r1.fill_check.entry_bar_price, 99, 'fill_check records entry bar price');
    eq(c.r1.fill_check.entry_bar_time, '2026-12-22T14:35:00.000Z', 'fill_check records entry bar time');
    eq(c.score_status, 'pending', 'R1 take starts pending at 10:00');

    // Duplicate guard per session.
    const dup = evaluate(bars5, { nowMs: nowMs + 1000, existingCalls: [c] });
    eq(dup.duplicate, true, 'second evaluation in same session is a duplicate');
  }

  // 2) No sweep -> skip call with reason, same ledger shape.
  {
    const bars5 = makeOvernightBars().concat(makeCashBars(neutralSpecs()));
    const ev = evaluate(bars5);
    const c = ev.call;
    ok(c, 'R1 no-sweep skip is logged as a call');
    eq(c.strategy_name, 'r1_sweep', 'skip has R1 strategy_name');
    eq(c.decision_action, 'skip', 'skip decision');
    eq(c.paper_action, 'skip', 'skip paper_action');
    eq(c.score_status, 'unscored', 'skip is unscored');
    ok(/^no setup: R1 — /.test(c.reason), 'skip reason starts no setup: R1 —');
    ok(/no one-sided sweep/i.test(c.reason), 'skip reason says no one-sided sweep');
    eq(c.entry_bar_price, null, 'skip has no entry bar price');
    eq(c.r1.overnight_range.bars_used, 186, 'skip still records overnight bars used');
    eq(c.review && c.review.failure_tag, 'no_setup', 'skip gets no_setup auto-review');
  }

  // 3) First one-sided sweep on 09:55 would enter 10:00: drop session, do not wait.
  {
    const specs = neutralSpecs();
    specs[5] = [95, 101, 94.8, 99.5]; // 09:55 signal -> 10:00 entry outside band
    const bars5 = makeOvernightBars().concat(makeCashBars(specs));
    const ev = evaluate(bars5);
    const c = ev.call;
    eq(c.decision_action, 'skip', 'outside-band first sweep is a skip');
    ok(/outside the 09:35-09:55 ET entry band/i.test(c.r1.skip_reason), 'skip reason names the entry band');
    ok(/does not wait for a later sweep/i.test(c.r1.skip_reason), 'skip reason says no later sweep');
    eq(c.r1.signal && c.r1.signal.side, 'short', 'outside-band skip records the first sweep side');
    eq(c.entry_bar_price, null, 'outside-band skip has no entry bar price');
  }

  // 4) Both-sided sweep bar is skipped; later one-sided sweep inside the band trades.
  {
    const specs = neutralSpecs();
    specs[0] = [95, 101, 89, 95]; // sweeps overnight high 100 and low 90 on the same bar
    specs[1] = [95, 101, 94.8, 99.5]; // 09:35 one-sided high sweep -> entry 09:40
    specs[2] = [98.5, 99, 98, 98.2]; // 09:40 entry bar open 98.5
    const bars5 = makeOvernightBars().concat(makeCashBars(specs));
    const ev = evaluate(bars5);
    const c = ev.call;
    eq(c.decision_action, 'take', 'one-sided sweep after a both-sided bar trades');
    eq(c.side, 'short', 'later high sweep is short');
    eq(c.r1.signal_bar_et, '2026-12-22 09:35 ET', 'signal bar is 09:35 (both-sided 09:30 skipped)');
    eq(c.r1.entry_bar_et, '2026-12-22 09:40 ET', 'entry bar is 09:40');
    eq(c.entry_bar_price, 98.5, 'entry bar open recorded');
    approx(c.stop, 101.25, 'stop beyond wick 101 by 0.25');
    approx(c.target, 94.375, 'target 1.5R below entry 98.5');
  }

  // 4b) Account B at/below floor: paper sizing falls back to starting-equity room and notes it.
  {
    const specs = neutralSpecs();
    specs[0] = [95, 101, 94.8, 99.5];
    specs[1] = [99, 99.5, 98, 98.5];
    const bars5 = makeOvernightBars().concat(makeCashBars(specs));
    const ev = evaluate(bars5, { runtime: { account_snapshot: { account_number: '1002', equity: 994.78, starting_equity: 1000, max_drawdown_limit: 995 } } });
    const c = ev.call;
    eq(c.decision_action, 'take', 'R1 paper still records the take when live equity is at/below floor');
    approx(c.r1.sizing.assumed_equity_usd, 1000, 'paper sizing falls back to Account B starting equity 1000');
    approx(c.r1.sizing.assumed_room_usd, 5, 'paper sizing uses assumed starting-equity room $5');
    ok(/starting_equity .* fallback/i.test(c.r1.sizing_assumption), 'fallback sizing assumption noted in log');
    ok(/at\/below floor/i.test(c.r1.sizing_assumption), 'fallback log says live snapshot was at/below floor');
  }

  // 5) Risk below 1.0 point floor -> skip.
  {
    const specs = neutralSpecs();
    specs[0] = [95, 99.5, 94.8, 99.0]; // overnight high 99, wick 99.5
    specs[1] = [99.0, 99.2, 98.8, 99.0]; // gap-up entry at 99 -> stop 99.75, risk 0.75
    const bars5 = makeOvernightBars({ high: 99, low: 90 }).concat(makeCashBars(specs));
    const ev = evaluate(bars5);
    const c = ev.call;
    eq(c.decision_action, 'skip', 'risk below 1.0 point is a skip');
    ok(/below the 1\.0 point floor/i.test(c.r1.skip_reason), 'skip reason states 1.0 point floor');
    approx(c.r1.signal && c.r1.signal.ohlc.high, 99.5, 'signal wick recorded on risk-floor skip');
  }

  // 6) Incomplete overnight range -> skip, with bars actually used reported.
  {
    const bars5 = makeOvernightBars({ startAt1800: false }).concat(makeCashBars(neutralSpecs()));
    const ev = evaluate(bars5);
    const c = ev.call;
    eq(c.decision_action, 'skip', 'incomplete overnight range is a skip');
    ok(/overnight range incomplete/i.test(c.r1.skip_reason), 'skip reason names incomplete overnight range');
    eq(c.r1.overnight_range.bars_used, 185, 'reports actual bars used (185)');
    eq(c.r1.overnight_range.complete, false, 'overnight range marked incomplete');
    eq(c.r1.overnight_range.first_bar_et, '2026-12-21 18:05 ET', 'reports actual first bar');
  }

  // 7) Outside evaluation window -> no call at 09:59 or 10:05.
  {
    const bars5 = makeOvernightBars().concat(makeCashBars(neutralSpecs()));
    const early = evaluate(bars5, { nowMs: et(2026, 12, 22, 9, 59) });
    eq(early.call, null, 'no R1 call before 10:00 ET');
    ok(early.waiting === true, 'R1 returns waiting before 10:00 ET');
    const late = evaluate(bars5, { nowMs: et(2026, 12, 22, 10, 5) + 1000 });
    eq(late.call, null, 'no backfill after 10:05 ET window');
  }

  // 8) Scoring: target, stop and cash-close exits (cash close uses real R and $).
  let r1Take;
  let r1ScoredCash;
  {
    const specs = neutralSpecs();
    specs[0] = [95, 101, 94.8, 99.5];
    specs[1] = [99, 99.5, 98, 98.5];
    const bars5 = makeOvernightBars().concat(makeCashBars(specs));
    r1Take = evaluate(bars5).call;
    const start = r1Take.decision_at_ms;
    const expires = r1Take.expires_at_ms;
    const flatFn = () => ({ o: 98, h: 98.2, l: 97.8, c: 97.5 });
    const flatBars = oneMinBars(start, expires, flatFn);
    // Set the final 15:59 bar close to 97.5 explicitly.
    flatBars[flatBars.length - 1].c = 97.5;
    const scored = Paper.scoreCall(r1Take, flatBars, expires + 1000);
    eq(scored.score_status, 'scored', 'R1 cash-close call is scored at 16:00 ET');
    eq(scored.result.exit_reason, 'cash_close', 'R1 unscored stop/target exits at cash_close');
    eq(scored.result.expired_1600, true, 'R1 cash close flags expired_1600');
    eq(scored.outcome, 'win', 'positive cash-close R counts as win');
    approx(scored.r_multiple, 0.67, 'cash-close R = (99 - 97.5) / 2.25 = 0.67');
    approx(scored.result.gross_points, 1.5, 'short cash-close gross points = 1.5');
    approx(scored.result.pnl_usd, Math.round(1.5 * r1Take.paper_lot * 1e6) / 1e6, 'cash-close dollar P&L = gross points * room-based lot');
    eq(scored.review && scored.review.failure_tag, 'r1_cash_close_win', 'cash-close auto-review tag');
    r1ScoredCash = scored;

    // Target hit first.
    const targetBars = oneMinBars(start, start + 5 * 60000, () => ({ o: 99, h: 99.5, l: 95.5, c: 96 }));
    const win = Paper.scoreCall(r1Take, targetBars, start + 5 * 60000 + 1000);
    eq(win.outcome, 'win', 'R1 target hit is a win');
    eq(win.result.exit_reason, 'target', 'R1 target exit reason');
    approx(win.r_multiple, 1.5, 'R1 target +1.5R');
    approx(win.result.pnl_usd, Math.round(1.5 * r1Take.risk_usd * 1e6) / 1e6, 'R1 target dollar P&L = 1.5 * risk_usd');

    // Stop hit first.
    const stopBars = oneMinBars(start, start + 5 * 60000, () => ({ o: 99, h: 101.5, l: 98.5, c: 101 }));
    const loss = Paper.scoreCall(r1Take, stopBars, start + 5 * 60000 + 1000);
    eq(loss.outcome, 'loss', 'R1 stop hit is a loss');
    eq(loss.result.exit_reason, 'stop', 'R1 stop exit reason');
    approx(loss.r_multiple, -1, 'R1 stop -1R');
    approx(loss.result.pnl_usd, Math.round(-1 * r1Take.risk_usd * 1e6) / 1e6, 'R1 stop dollar P&L = -1 * risk_usd');

    // Still open at 10:00 -> pending, not scored.
    const pending = Paper.scoreCall(r1Take, flatBars.slice(0, 20), start + 20 * 60000);
    eq(pending.score_status, 'pending', 'R1 trade stays pending before 16:00 ET');
  }

  // 9) Scoreboard, graph and learning keep R1 separate from the 5m engine.
  {
    const call5m = {
      paper_id: 'paper-eval-5m-1', alert_id: 'eval-5m-1', strategy_name: '5m_engine', loop: '5m_eval',
      instrument: 'ndx', symbol: 'NDX-USD-PERP', data_symbol: 'NDX-USD-PERP', paper_action: 'take', decision_action: 'take',
      side: 'long', entry: 100, stop: 99, target: 101.5, paper_lot: 0.1, risk_usd: 0.1, planned_r: 1.5,
      score_status: 'scored', outcome: 'win', r_multiple: 1.5, decision_at: '2026-12-22T15:00:00.000Z', decision_at_ms: et(2026, 12, 22, 10, 0),
      day_key: '2026-12-22', result: { pnl_usd: 0.15, exit_reason: 'target', exit_price: 101.5, closed_at_ms: et(2026, 12, 22, 10, 5) },
      snapshot: { setup: { type: 'round_100', label: 'Round 100 touch' }, market_context: { trend_5m: 'up', volatility: 'normal', session_ny: 'regular' } },
      alert: { level_type: 'round_100', level_label: 'Round 100', level_price: 100 },
      review: { failure_tag: 'clean_follow_through', failure_label: 'Clean follow-through', summary: '5m target hit' },
    };
    const all = [call5m, r1ScoredCash];
    const sb5 = Paper.computeScoreboard(all, Date.now());
    const sbR1 = Paper.computeScoreboard(all, Date.now(), { strategy: 'r1_sweep' });
    eq(sb5.calls, 1, '5m scoreboard excludes R1 calls');
    eq(sb5.wins, 1, '5m scoreboard wins only 5m');
    approx(sb5.net_r, 1.5, '5m scoreboard net R only 5m');
    eq(sbR1.calls, 1, 'R1 scoreboard only R1 calls');
    eq(sbR1.wins, 1, 'R1 scoreboard wins only R1');
    approx(sbR1.net_r, 0.67, 'R1 scoreboard net R is cash-close 0.67R');
    ok(sbR1.net_usd > 0, 'R1 scoreboard reports dollar P&L from room-based lot');

    const g = Graph.buildMemoryGraph(all, Date.now(), []);
    eq(g.stats.trades, 1, 'graph top-level trades line excludes R1');
    eq(g.stats.wins, 1, 'graph top-level wins exclude R1');
    eq(g.stats.r1_trades, 1, 'graph exposes R1 trade count separately');
    eq(g.stats.strategies['5m_engine'].wins, 1, 'graph 5m strategy line wins');
    eq(g.stats.strategies['r1_sweep'].wins, 1, 'graph R1 strategy line wins');
    approx(g.stats.strategies['r1_sweep'].net_r, 0.67, 'graph R1 strategy line net R');
    ok(g.nodes.find((x) => x.id === 'setup:r1_sweep:ndx:r1_sweep'), 'graph has separate R1 setup node');
    ok(g.nodes.find((x) => x.id === 'setup:ndx:round_100'), 'graph retains 5m setup node');
    ok(g.nodes.find((x) => x.id === 'instrument:r1_sweep:ndx'), 'graph has separate R1 instrument node');
    ok(g.nodes.find((x) => x.id === 'subcategory:trades:r1_sweep:ndx:trades'), 'graph has separate R1 trades sub-category');
    ok(g.edges.some((e) => e.from === 'trade:' + r1ScoredCash.paper_id && e.to === 'instrument:r1_sweep:ndx'), 'R1 trade links to R1 instrument node, not 5m node');
    const r1Node = g.nodes.find((x) => x.id === 'trade:' + r1ScoredCash.paper_id);
    ok(r1Node && r1Node.entry_bar_price === 99, 'graph R1 node records entry bar price');
    ok(r1Node && r1Node.overnight_range && r1Node.overnight_range.bars_used === 186, 'graph R1 node records overnight bars used');
    eq(Learning.computeInstrumentStats(all, 'ndx').closed, 1, '5m learning excludes R1 closed trade');
    eq(Learning.computeInstrumentStats(all, 'ndx').net_r, 1.5, '5m learning net R excludes R1');
  }

  console.log(`r1-paper.test.cjs: ${n} assertions OK`);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
