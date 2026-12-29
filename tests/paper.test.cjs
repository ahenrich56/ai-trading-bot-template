/* Paper ledger + scoring tests: pure scoring rules and the live server endpoints. */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.mjs');
const RULES = path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const ACCT_NUM = Risk.ACCOUNT_NUMBER;
const ACCT_ID = Risk.ACCOUNT_ID;
const MDL = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function unitTests() {
  const Paper = await import('../lib/paper.mjs');
  let n = 0;
  const ok = (c, m) => { assert.ok(c, m); n++; };
  const eq = (a, b, m) => { assert.deepEqual(a, b, m); n++; };

  // 16:00 ET time limit (EST in December = UTC-5).
  eq(new Date(Paper.nextCloseMs(Date.parse('2026-12-17T18:32:00Z'))).toISOString(), '2026-12-17T21:00:00.000Z', 'daytime close = today 16:00 ET');
  eq(new Date(Paper.nextCloseMs(Date.parse('2026-12-17T21:30:00Z'))).toISOString(), '2026-12-18T21:00:00.000Z', 'after close = next day 16:00 ET');
  eq(new Date(Paper.nextCloseMs(Date.parse('2026-12-18T22:00:00Z'))).toISOString(), '2026-12-21T21:00:00.000Z', 'Friday after close = Monday 16:00 ET');
  eq(new Date(Paper.nextCloseMs(Date.parse('2026-12-20T15:00:00Z'))).toISOString(), '2026-12-21T21:00:00.000Z', 'Sunday = Monday 16:00 ET');

  const runtime = { account_snapshot: { equity: 1051.79, max_drawdown_limit: MDL }, day_start_equity: 1040 };
  const decidedMs = Date.parse('2026-12-17T18:32:10Z');
  const mkAlert = (id, close) => ({
    id, created_at: '2026-12-17T18:32:00.000Z', symbol: 'NAS100-PERP', level_type: 'fvg', level_label: 'FVG bearish',
    level_price: 27589, close_price: close, direction_hint: 'from below', atr_14: 12, session: { ny_date: '2026-12-17' },
  });
  const mkDecision = (o) => {
    const d = Object.assign({
      action: 'trade', side: 'long', entry_type: 'market', entry: null, stop: 26850, target: 26950, lot: 0.001,
      reason: 'test', source: 'chat', decided_by: 'chat', validation: { valid: true, errors: [], late: false }, at: '2026-12-17T18:32:10.000Z',
    }, o);
    if (!Number.isFinite(Number(d.decided_at_ms))) d.decided_at_ms = Date.parse(d.at);
    return d;
  };

  // Skip with valid levels = hypothetical, scored later.
  const skip = Paper.makePaperCall({
    entry: mkAlert('a-skip', 26900), decision: mkDecision({ action: 'skip', reason: 'unclear', stop: 26850, target: 26950 }),
    runtime, existingCalls: [], nowMs: decidedMs, quote: { bid: 26899.5, ask: 26900.5, at: new Date(decidedMs).toISOString() },
  });
  eq(skip.decision_action, 'skip', 'skip recorded');
  eq(skip.paper_action, 'skip', 'skip stays skip');
  eq(skip.price_at_decision, 26900, 'price at decision from quote mid');
  eq(skip.score_status, 'pending', 'skip with valid levels is scored');
  eq(skip.planned_r, 1, 'planned R = 100/50 = 2? no: 50/50 = 1');

  // Skip with dummy levels (safety skip) = unscored.
  const badSkip = Paper.makePaperCall({ entry: mkAlert('a-bad', 26900), decision: mkDecision({ action: 'skip', stop: 0, target: 0, lot: 0, source: 'safety_skip', validation: { valid: false, errors: ['timeout'], late: false } }), runtime, existingCalls: [], nowMs: decidedMs });
  eq(badSkip.score_status, 'unscored', 'safety skip has no levels to score');
  ok(/no valid stop\/target/.test(badSkip.score_note), 'unscored note explains why');

  // Take: sized with the live risk cap, max 2 trades/day, one position at a time, entry window.
  const take = Paper.makePaperCall({ entry: mkAlert('a-take', 26900), decision: mkDecision({}), runtime, existingCalls: [], nowMs: decidedMs });
  eq(take.decision_action, 'take', 'take recorded');
  eq(take.paper_action, 'take', 'take allowed by paper rules');
  ok(take.paper_lot > 0, 'paper lot sized above zero');
  ok(take.risk_usd <= take.risk_cap_usd + 1e-9, 'paper risk within the cap');
  eq(take.sizing_rule, 'fixed_risk_usd', 'paper take uses the fixed $5 risk rule');
  eq(take.fixed_risk_usd, 5, 'paper fixed risk is $5');
  eq(take.stop_distance_points, 50, 'paper take records its 50-point stop distance');
  eq(take.paper_lot, 0.1, 'paper lot = $5 / 50 points = 0.1 lot, rounded down');
  eq(take.risk_usd, 5, 'paper dollar risk at the stop = $5');
  eq(take.planned_r, 1, 'planned R = 50/50 = 1');
  eq(take.entry, 26900, 'market entry = price at decision');
  eq(take.expires_at, '2026-12-18T18:32:10.000Z', 'time limit = 24h from entry (no 16:00 ET flat in paper mode)');
  eq(take.loop, null, 'alert take is not a loop call');
  eq(take.snapshot.setup.type, 'fvg', 'take stores the setup type in its snapshot');
  ok(Array.isArray(take.snapshot.setup.rule_conditions) && take.snapshot.setup.rule_conditions.length >= 4, 'snapshot stores the rule conditions');
  ok(take.snapshot.why_taken && take.snapshot.time.decision_at && take.snapshot.levels.planned_r === 1 && take.snapshot.risk.paper_lot === take.paper_lot, 'snapshot stores why/time/levels/risk');
  ok(/no trade limits/i.test(take.snapshot.paper_limits), 'snapshot notes paper mode has no trade limits');
  // NO TRADE LIMITS: concurrent paper trades allowed, unlimited per day.
  const mk2 = Paper.makePaperCall({ entry: mkAlert('a-take2', 26900), decision: mkDecision({ at: new Date(decidedMs + 60000).toISOString() }), runtime, existingCalls: [take], nowMs: decidedMs + 60000 });
  eq(mk2.paper_action, 'take', 'concurrent paper take allowed while another trade is open');
  ok(mk2.paper_lot > 0 && mk2.risk_usd <= mk2.risk_cap_usd + 1e-9, 'concurrent take sized from the risk cap');
  ok(mk2.snapshot && mk2.snapshot.setup, 'concurrent take has its own snapshot');
  const take3b = Paper.makePaperCall({ entry: mkAlert('a-take3b', 26900), decision: mkDecision({ at: new Date(decidedMs + 120000).toISOString() }), runtime, existingCalls: [take, mk2], nowMs: decidedMs + 120000 });
  eq(take3b.paper_action, 'take', 'third paper trade in the same day is allowed (no daily limit)');
  eq(take3b.risk_cap_usd, 10, 'risk cap kept on every trade as information');
  const lateTake = Paper.makePaperCall({ entry: mkAlert('a-late', 26900), decision: mkDecision({ at: '2026-12-17T20:59:00.000Z' }), runtime, existingCalls: [], nowMs: Date.parse('2026-12-17T20:59:00Z') });
  eq(lateTake.paper_action, 'take', 'last-2-minute window does not block paper trades');
  const overnight = Paper.makePaperCall({ entry: mkAlert('a-night', 26900), decision: mkDecision({ at: '2026-12-17T07:30:00.000Z' }), runtime, existingCalls: [], nowMs: Date.parse('2026-12-17T07:30:00Z') });
  eq(overnight.paper_action, 'take', 'overnight paper trade allowed (no session window, no 16:00 ET flat)');
  const noCap = Paper.makePaperCall({ entry: mkAlert('a-nocap', 26900), decision: mkDecision({}), runtime: { account_snapshot: {}, day_start_equity: 1040 }, existingCalls: [], nowMs: decidedMs });
  eq(noCap.paper_action, 'take', 'missing live risk cap does not block a paper trade');
  ok(noCap.paper_lot > 0, 'placeholder lot sized when cap unavailable');
  eq(noCap.risk_cap_usd, null, 'unavailable risk cap stored as null');
  ok(/placeholder/.test(noCap.snapshot.risk.risk_cap_note), 'snapshot notes the placeholder lot sizing');

  // Scoring from real candles.
  const bar = (t, h, l, c) => ({ t, o: c, h, l, c });
  const t0 = Math.ceil(decidedMs / 60000) * 60000;
  const win = Object.assign({}, Paper.scoreCall(take, [bar(t0, 26960, 26890, 26950), bar(t0 + 60000, 27000, 26900, 26990)], decidedMs + 180000), { paper_id: 'paper-win' });
  eq(win.score_status, 'scored', 'win scored');
  eq(win.outcome, 'win', 'target before stop = win');
  eq(win.r_multiple, 1, 'win R = +planned R');
  eq(win.result.exit_price, 26950, 'win exit price = target');
  eq(win.result.exit_reason, 'target', 'win exit reason = target');
  eq(win.result.exit_at, new Date(t0 + 60000).toISOString(), 'win exit time = hit bar close');
  eq(win.result.mfe_points, 60, 'MFE points recorded');
  eq(win.result.mae_points, 10, 'MAE points recorded');
  eq(win.result.mfe_r, 1.2, 'MFE in R recorded');
  eq(win.result.mae_r, 0.2, 'MAE in R recorded');
  eq(win.review.source, 'auto_review', 'win gets a structured auto-review');
  eq(win.review.worked, true, 'win review worked=true');
  eq(win.review.failure_tag, 'clean_follow_through', 'clean win tag');
  ok(win.review.summary && win.review.what_to_do_better.length >= 1, 'win review has why + better');
  const loss = Object.assign({}, Paper.scoreCall(take, [bar(t0, 26910, 26840, 26860)], decidedMs + 180000), { paper_id: 'paper-loss' });
  eq(loss.outcome, 'loss', 'stop first = loss');
  eq(loss.r_multiple, -1, 'loss R = -1');
  eq(loss.result.exit_price, 26850, 'loss exit price = stop');
  eq(loss.result.exit_reason, 'stop', 'loss exit reason = stop');
  ok(loss.result.exit_at === new Date(t0 + 60000).toISOString(), 'loss exit time recorded');
  eq(loss.result.mfe_r, 0.2, 'loss MFE recorded');
  eq(loss.result.mae_r, 1.2, 'loss MAE recorded (bar went 10 pts past stop)');
  eq(loss.review.source, 'auto_review', 'loss gets an auto-review');
  eq(loss.review.worked, false, 'loss review worked=false');
  ok(loss.review.summary && loss.review.what_to_do_better.length >= 1, 'loss review has why + what to do better');
  const tight = Object.assign({}, Paper.scoreCall(take, [bar(t0, 26945, 26890, 26900), bar(t0 + 60000, 26900, 26840, 26860)], decidedMs + 180000), { paper_id: 'paper-tight' });
  eq(tight.outcome, 'loss', 'stop after favourable move = loss');
  eq(tight.review.failure_tag, 'stop_too_tight', 'auto-review detects stop too tight');
  ok(tight.review.what_to_do_better.some((b) => /Stop too tight/.test(b)), 'review suggests wider stop');
  const both = Object.assign({}, Paper.scoreCall(take, [bar(t0, 26990, 26800, 26900)], decidedMs + 180000), { paper_id: 'paper-both' });
  eq(both.outcome, 'loss', 'bar touching both stop and target counts as loss');
  eq(both.result.ambiguous_bar_loss, true, 'ambiguous bar flagged');
  const earlyCall = Object.assign({}, take, { expires_at_ms: Date.parse('2026-12-17T21:00:00Z') });
  const flat = Object.assign({}, Paper.scoreCall(earlyCall, [bar(t0, 26920, 26880, 26900)], Date.parse('2026-12-17T21:00:05Z')), { paper_id: 'paper-flat' });
  eq(flat.outcome, 'flat', 'neither hit before the call time limit = flat');
  eq(flat.r_multiple, 0, 'flat R = 0');
  eq(flat.result.exit_reason, 'time_limit', 'flat exit reason = time_limit');
  eq(flat.review.failure_tag, 'time_limit_chop', 'flat review detects chop');
  const flat24 = Object.assign({}, Paper.scoreCall(take, [bar(t0, 26920, 26880, 26900), bar(t0 + 60000, 26930, 26870, 26895)], Date.parse('2026-12-18T18:32:15Z')), { paper_id: 'paper-flat24' });
  eq(flat24.outcome, 'flat', 'flat at the 24h paper time limit');
  eq(flat24.result.exit_price, 26895, 'time exit price = last close');
  eq(flat24.result.exit_at, '2026-12-18T18:32:10.000Z', 'time exit time = 24h limit');
  ok(flat24.review && flat24.review.what_to_do_better.length >= 1, 'flat gets an auto-review');
  const pending = Paper.scoreCall(take, [bar(t0, 26920, 26880, 26900)], decidedMs + 120000);
  eq(pending.score_status, 'pending', 'still pending before time limit');
  // Older ledger calls are upgraded with a snapshot + auto-review.
  const oldTake = Object.assign({}, loss, { snapshot: undefined, review: undefined, paper_limits: undefined });
  const enr = Paper.enrichPaperCallMemory(oldTake);
  ok(enr.changed && enr.call.snapshot && enr.call.review, 'old call gets reconstructed snapshot + review');
  eq(Paper.enrichPaperCallMemory(enr.call).changed, false, 'enrichment is idempotent');
  const skipWin = Object.assign({}, Paper.scoreCall(skip, [bar(t0, 26960, 26890, 26950)], decidedMs + 180000), { paper_id: 'paper-skipwin' });
  eq(skipWin.outcome, 'win', 'skip scored on would-have levels');
  eq(skipWin.r_multiple, 1, 'skip would-have R');

  // Short setup: target below, stop above.
  const shortAt = '2026-12-17T18:23:39.000Z';
  const shortTake = Paper.makePaperCall({ entry: mkAlert('a-short', 27594), decision: mkDecision({ side: 'short', stop: 27612, target: 27550, lot: 0.01, at: shortAt }), runtime: { account_snapshot: { equity: 1051.79, max_drawdown_limit: MDL }, day_start_equity: 1040 }, existingCalls: [], nowMs: Date.parse(shortAt) });
  eq(shortTake.paper_action, 'take', 'short take allowed');
  const shortWin = Paper.scoreCall(shortTake, [bar(Math.ceil(Date.parse('2026-12-17T18:23:39Z') / 60000) * 60000, 27590, 27545, 27550)], Date.parse('2026-12-17T18:30:00Z'));
  eq(shortWin.outcome, 'win', 'short target hit = win');

  // Scoreboard totals.
  const sb = Paper.computeScoreboard([win, loss, both, flat, skipWin, badSkip], Date.parse('2026-12-17T21:01:00Z'));
  eq(sb.calls, 6, 'scoreboard counts all calls');
  eq(sb.scored, 5, 'scoreboard counts scored calls');
  eq(sb.unscored, 1, 'scoreboard counts unscored calls');
  eq(sb.wins, 2, 'wins = take win + skip would-win');
  eq(sb.losses, 2, 'losses = loss + ambiguous loss');
  eq(sb.flats, 1, 'flats counted');
  eq(sb.win_rate, 0.5, 'win rate = wins / (wins + losses)');
  eq(sb.net_r, 1 - 1 - 1 + 0 + 1, 'net R sums the R of scored calls');
  eq(sb.take.calls, 4, 'take breakdown counts takes (including blocked)');
  eq(sb.skip.calls, 2, 'skip breakdown counts skips');
  const md = Paper.summaryMarkdown([win, loss, flat, skipWin, badSkip], sb, { loop: Paper.computeLoopState([], runtime, decidedMs) });
  ok(/Scoreboard/.test(md) && /a-take/.test(md) && /No real orders/.test(md), 'summary markdown has scoreboard + calls + paper-only warning');
  ok(/Automatic 5-minute loop/.test(md), 'summary markdown mentions the 5-minute loop');

  // ---- Automatic 5-minute paper loop (unit checks) ----
  const endT5 = Date.parse('2026-12-17T18:45:00.000Z');
  const evalNow = endT5 + 300000 + 3000; // 18:50:03Z, 3 s after the 5m bar closes
  const oneMinFrom5m = (t5, O, H, L, C) => [
    [t5, O, H, L, C], [t5 + 60000, C, C + 0.1, C - 0.1, C], [t5 + 120000, C, C + 0.1, C - 0.1, C],
    [t5 + 180000, C, C + 0.1, C - 0.1, C], [t5 + 240000, C, C + 0.1, C - 0.1, C],
  ];
  const mk1m = (lastOhlc, baseOhlc = [27550, 27554, 27548, 27551]) => {
    const out = [];
    for (let i = 19; i >= 0; i--) {
      const t5 = endT5 - i * 300000;
      const [O, H, L, C] = i === 0 ? lastOhlc : baseOhlc;
      for (const row of oneMinFrom5m(t5, O, H, L, C)) out.push({ t: row[0], o: row[1], h: row[2], l: row[3], c: row[4], v: 10 });
    }
    return out;
  };
  const loopBars = mk1m([27597, 27604, 27596, 27602]);
  const bars5 = Paper.closed5mFrom1m(loopBars, evalNow);
  eq(bars5.length, 20, '1m bars aggregate to 20 closed 5m bars');
  eq(bars5[bars5.length - 1].h, 27604, '5m aggregation keeps the high');
  eq(bars5[bars5.length - 1].l, 27596, '5m aggregation keeps the low');
  eq(Paper.closed5mFrom1m(mk1m([27597, 27604, 27596, 27602]).concat([{ t: endT5 + 240000 + 60000, o: 27602, h: 27610, l: 27600, c: 27605 }]), evalNow).length, 20, 'future/unclosed 1m bars are ignored');
  const setup = Paper.detect5mSetup({ bars5, bars1m: loopBars, nowMs: evalNow, settings: {} });
  eq(setup.setup, true, 'round-100 touch is a setup');
  eq(setup.side, 'long', 'close above round-100 = long');
  eq(setup.level_type, 'round_100', 'round-100 setup type');
  eq(setup.level_price, 27600, 'round-100 level = 27600');
  ok(setup.atr > 0, 'ATR14 computed from closed 5m bars');
  const loopRuntime = { account_snapshot: { equity: 1051.79, max_drawdown_limit: MDL, snapshot_at: new Date(evalNow).toISOString() }, day_start_equity: 1040, paper_mode: true };
  const loopQuote = { bid: 27602.5, ask: 27603.5, at: new Date(evalNow).toISOString(), at_ms: evalNow, source: 'vest_page_ws' };
  // ---- 5m target rule: round 25 (min 0.5R), 0.25 snap, no 1.5R cap ----
  // Short 27678.25 with stop 27765: R = 86.75, 0.5R = 43.375.
  // 27675 is 3.25 away and 27650 is 28.25 away (both < 0.5R), so 27625 is used.
  const short27625 = Paper.round25Target({ side: 'short', entry: 27678.25, stop: 27765 });
  eq(short27625, 27625, 'short 27678.25 stop 27765: nearest round 25 below with at least 0.5R = 27625');
  ok(Math.abs(27678.25 - short27625) === 53.25 && Math.abs(27678.25 - short27625) >= 0.5 * 86.75, 'short target distance 53.25 = 0.61R is at least 0.5R = 43.375');
  ok(short27625 < 27678.25, 'short target is below entry');
  eq(Paper.round25Target({ side: 'long', entry: 27678.25, stop: 27660 }), 27700, 'long gets the nearest round 25 above entry (27700) when it is at least 0.5R away');
  eq(Paper.round25Target({ side: 'short', entry: 27678.25, stop: 27720 }), 27650, 'short 27675 is closer than 0.5R, so the next round 25 out (27650) is used');
  eq(Paper.round25Target({ side: 'long', entry: 27678.25, stop: 27600 }), 27725, 'long 27700 is closer than 0.5R, so the next round 25 out (27725) is used');
  eq(Paper.round25Target({ side: 'long', entry: 27699, stop: 27690 }), 27725, 'long 27700 (1 point away) is closer than 0.5R, so 27725 is used');
  eq(Paper.round25Target({ side: 'long', entry: 27670, stop: 27660 }), 27675, 'round 25 exactly 0.5R away is kept (long)');
  eq(Paper.round25Target({ side: 'short', entry: 27700, stop: 27750 }), 27675, 'round 25 exactly 0.5R away is kept (short)');
  eq(Paper.round25Target({ side: 'long', entry: 27678.13, stop: 27600 }), 27725, 'non-quarter entry still gives an exact round 25 level');
  eq(Paper.round25Target({ side: 'long', entry: 27678.13, stop: 27600 }) % 0.25, 0, 'long target snaps to 0.25');
  eq(Paper.round25Target({ side: 'short', entry: 27678.13, stop: 27765 }) % 0.25, 0, 'short target snaps to 0.25');
  eq(Paper.round25Target({ side: 'short', entry: 27678.13, stop: 27765 }), 27625, 'short target stays on the round 25 grid');
  eq(Paper.round25Target({ side: 'long', entry: 0, stop: 1 }), null, 'invalid entry returns null');
  eq(Paper.round25Target({ side: 'short', entry: 100, stop: 100 }), null, 'zero risk returns null');
  const ev1 = Paper.evaluate5mCall({ bars1m: loopBars, nowMs: evalNow, runtime: loopRuntime, quote: loopQuote, existingCalls: [], settings: {} });
  ok(ev1.call, '5m evaluation returns a call');
  eq(ev1.call.alert_id, 'eval-5m-' + endT5, 'bar id = eval-5m-<bar open ms>');
  eq(ev1.call.paper_id, 'paper-eval-5m-' + endT5, 'paper id = paper-eval-5m-<bar open ms>');
  eq(ev1.call.loop, '5m_eval', 'call marked as 5m loop');
  eq(ev1.call.bar_time_ms, endT5, 'bar open time stored');
  eq(ev1.call.bar_time, '2026-12-17T18:45:00.000Z', 'bar time ISO stored');
  eq(ev1.call.bar_close_at, '2026-12-17T18:50:00.000Z', 'bar close time stored');
  eq(ev1.call.eval_at, new Date(evalNow).toISOString(), 'evaluation time stored');
  eq(ev1.call.eval_at_ms, evalNow, 'evaluation time ms stored');
  eq(ev1.call.decision_action, 'take', 'valid setup = take decision');
  eq(ev1.call.paper_action, 'take', 'take allowed by paper rules');
  eq(ev1.call.side, 'long', 'take direction long');
  eq(ev1.call.entry, 27603, 'entry = fresh quote mid');
  ok(ev1.call.stop < ev1.call.entry && ev1.call.target > ev1.call.entry, 'long stop below entry, target above');
  ok(ev1.call.paper_lot > 0, 'paper lot sized');
  ok(ev1.call.risk_usd <= ev1.call.risk_cap_usd + 1e-9 && ev1.call.risk_cap_usd === 10, 'risk within the live cap');
  eq(ev1.call.sizing_rule, 'fixed_risk_usd', '5m paper take uses fixed $5 risk sizing');
  eq(ev1.call.fixed_risk_usd, 5, '5m paper fixed risk is $5');
  const sdEv1 = Math.abs(ev1.call.entry - ev1.call.stop);
  eq(ev1.call.stop_distance_points, Math.round(sdEv1 * 1e6) / 1e6, 'stop distance recorded');
  eq(ev1.call.paper_lot, Risk.floorToStep(5 / sdEv1, Risk.LOT_STEP), 'paper lot = floor($5 / stop distance) to 0.0001');
  ok(ev1.call.risk_usd <= 5 + 1e-9 && ev1.call.risk_usd > 0, 'dollar risk at stop is at most $5');
  eq(ev1.call.target, Paper.round25Target({ side: ev1.call.side, entry: ev1.call.entry, stop: ev1.call.stop }), 'long target = round 25 target above entry');
  eq(ev1.call.planned_r, Math.round(Math.abs(ev1.call.target - ev1.call.entry) / Math.abs(ev1.call.entry - ev1.call.stop) * 100) / 100, 'planned R = target distance / stop distance');
  ok(ev1.call.planned_r >= 0.5, 'round-25 target is at least 0.5R from entry');
  eq(ev1.call.target % 0.25, 0, 'take target snapped to 0.25');
  eq(ev1.call.target_rule, 'round_25_min_0_5r', 'call records the round 25 (min 0.5R) target rule');
  eq(ev1.call.strategy && ev1.call.strategy.target_rule_label, 'round 25 (min 0.5R)', 'call strategy records the target rule');
  ok(/round 25 \(min 0\.5R\)/.test(ev1.call.reason), 'take reason names the round 25 (min 0.5R) target rule');
  ok(/Round 100/.test(ev1.call.reason) && /stop/.test(ev1.call.reason) && /target/.test(ev1.call.reason), 'take reason explains setup and levels');
  eq(ev1.call.expires_at, '2026-12-18T18:50:03.000Z', 'time limit = 24h from entry (no 16:00 ET flat)');
  // Snapshot stored on the 5m paper take.
  ok(ev1.call.snapshot && ev1.call.snapshot.setup.type === 'round_100', '5m take stores setup snapshot');
  ok(ev1.call.snapshot.setup.rule_conditions.length >= 5 && ev1.call.snapshot.setup.rule_conditions.some((c) => /Round 100 level 27600/.test(c)), 'snapshot stores exact rule conditions');
  ok(ev1.call.snapshot.why_taken && ev1.call.snapshot.levels.entry === 27603 && ev1.call.snapshot.levels.stop === ev1.call.stop && ev1.call.snapshot.levels.target === ev1.call.target, 'snapshot stores why + levels');
  ok(ev1.call.snapshot.quote && ev1.call.snapshot.quote.bid === 27602.5 && ev1.call.snapshot.quote.ask === 27603.5, 'snapshot stores quote');
  ok(ev1.call.snapshot.risk.paper_lot === ev1.call.paper_lot && ev1.call.snapshot.risk.risk_cap_usd === 10, 'snapshot stores risk/lot info');
  eq(ev1.call.snapshot.risk.fixed_risk_usd, 5, 'snapshot stores the fixed $5 risk rule');
  eq(ev1.call.snapshot.risk.sizing_rule, 'fixed_risk_usd', 'snapshot records the sizing rule');
  ok(ev1.call.snapshot.market_context && ev1.call.snapshot.market_context.trend_5m && ev1.call.snapshot.market_context.atr_14 > 0 && ev1.call.snapshot.market_context.session_ny, 'snapshot stores trend/regime context');
  ok(ev1.call.snapshot.time.bar_time === '2026-12-17T18:45:00.000Z' && ev1.call.snapshot.time.eval_at === new Date(evalNow).toISOString(), 'snapshot stores bar/eval time');

  // No duplicate call for the same 5m bar.
  const dup = Paper.evaluate5mCall({ bars1m: loopBars, nowMs: evalNow + 1000, runtime: loopRuntime, quote: loopQuote, existingCalls: [ev1.call], settings: {} });
  eq(dup.duplicate, true, 'same 5m bar is not evaluated twice');
  eq(dup.call, undefined, 'duplicate evaluation returns no call');

  // NO LIMITS: next 5m bar with a setup opens its own concurrent paper trade.
  const nextT5 = endT5 + 300000;
  const barsNext = mk1m([27597, 27604, 27596, 27602]).map((b) => ({ ...b, t: b.t + 300000 }));
  const evalNext = nextT5 + 300000 + 3000;
  const ev2 = Paper.evaluate5mCall({ bars1m: barsNext, nowMs: evalNext, runtime: loopRuntime, quote: { ...loopQuote, at: new Date(evalNext).toISOString(), at_ms: evalNext }, existingCalls: [ev1.call], settings: {} });
  eq(ev2.call.alert_id, 'eval-5m-' + nextT5, 'next bar gets its own id');
  eq(ev2.call.decision_action, 'take', 'setup found on next bar');
  eq(ev2.call.paper_action, 'take', 'concurrent paper take allowed while another trade is open');
  eq(ev2.call.paper_block_reasons.length, 0, 'no paper block reasons');
  ok(ev2.call.paper_lot > 0 && ev2.call.snapshot && ev2.call.snapshot.setup.type === 'round_100', 'concurrent take has lot + snapshot');
  eq(ev2.call.score_status, 'pending', 'concurrent take is tracked and scored separately');

  // Overnight 5m bar (03:00Z = 22:00 ET) still opens a paper trade (24/7, no session window).
  const nightT5 = Date.parse('2026-12-18T02:55:00.000Z');
  const nightShift = nightT5 - endT5;
  const nightBars = loopBars.map((b) => ({ ...b, t: b.t + nightShift }));
  const nightNow = nightT5 + 300000 + 3000;
  const evNight = Paper.evaluate5mCall({ bars1m: nightBars, nowMs: nightNow, runtime: loopRuntime, quote: { ...loopQuote, at: new Date(nightNow).toISOString(), at_ms: nightNow }, existingCalls: [], settings: {} });
  eq(evNight.call.decision_action, 'take', 'overnight setup = take decision');
  eq(evNight.call.paper_action, 'take', 'overnight paper trade allowed (no session window / no 16:00 ET flat)');
  eq(evNight.call.bar_time, '2026-12-18T02:55:00.000Z', 'overnight bar time stored');

  // No-setup bars still record ONE skip call with reason (unscored, no levels).
  const flatBars = mk1m([27580, 27584, 27579, 27581], [27579, 27583, 27577, 27580]);
  const ev3 = Paper.evaluate5mCall({ bars1m: flatBars, nowMs: evalNow, runtime: loopRuntime, quote: loopQuote, existingCalls: [], settings: {} });
  eq(ev3.setup, false, 'quiet bar has no setup');
  eq(ev3.call.decision_action, 'skip', 'no-setup bar recorded as skip');
  eq(ev3.call.paper_action, 'skip', 'no-setup skip stays skip');
  ok(/^no setup:/.test(ev3.call.reason) && /round-100/.test(ev3.call.reason), 'no-setup reason explains the check');
  eq(ev3.call.score_status, 'unscored', 'no-setup call has no levels to score');
  eq(ev3.call.bar_time_ms, endT5, 'no-setup call keeps bar time');
  ok(ev3.call.review && ev3.call.review.failure_tag === 'no_setup', 'no-setup skip call gets an auto-review entry');

  // No fresh quote: paper mode still takes, using the closed 5m bar close as entry.
  const ev4 = Paper.evaluate5mCall({ bars1m: loopBars, nowMs: evalNow, runtime: loopRuntime, quote: null, existingCalls: [], settings: {} });
  eq(ev4.call.decision_action, 'take', 'missing quote does not block a paper trade');
  eq(ev4.call.paper_action, 'take', 'paper take with bar-close entry');
  eq(ev4.call.entry, 27602, 'entry falls back to closed 5m bar close');
  eq(ev4.call.price_source, 'alert_close', 'price source recorded as bar close');
  eq(ev4.call.snapshot.quote, null, 'snapshot records no quote');
  ok(/no fresh quote/.test(ev4.call.reason), 'reason notes the missing quote');

  // Wide spread is recorded but does not block a paper trade.
  const evWide = Paper.evaluate5mCall({ bars1m: loopBars, nowMs: evalNow, runtime: loopRuntime, quote: { bid: 27590, ask: 27620, at: new Date(evalNow).toISOString(), at_ms: evalNow }, existingCalls: [], settings: {} });
  eq(evWide.call.paper_action, 'take', 'wide spread does not block paper trade');
  ok(/spread .* wide/.test(evWide.call.reason), 'wide spread recorded in reason');

  // Missing live risk cap does not block; placeholder lot sizing is stored as information.
  const ev5 = Paper.evaluate5mCall({ bars1m: loopBars, nowMs: evalNow, runtime: { account_snapshot: {}, day_start_equity: 1040 }, quote: loopQuote, existingCalls: [], settings: {} });
  eq(ev5.call.paper_action, 'take', 'missing live risk cap does not block a paper trade');
  ok(ev5.call.paper_lot > 0, 'placeholder lot sized');
  eq(ev5.call.risk_cap_usd, null, 'risk cap null when unavailable');
  eq(ev5.call.snapshot.risk.sizing_cap_usd, 10, 'snapshot stores placeholder sizing cap');
  ok(/placeholder/.test(ev5.call.snapshot.risk.risk_cap_note), 'snapshot notes placeholder sizing');

  // Loop state for /api/state.
  const lp = Paper.computeLoopState([ev1.call], loopRuntime, evalNow + 1000);
  eq(lp.enabled, true, 'loop enabled');
  eq(lp.interval, '5m', 'loop interval 5m');
  eq(lp.last_eval_at, new Date(evalNow).toISOString(), 'last_eval_at');
  eq(lp.last_bar_time, '2026-12-17T18:45:00.000Z', 'last_bar_time');
  eq(lp.next_eval_at, '2026-12-17T18:55:00.000Z', 'next_eval_at = next 5m boundary');
  eq(lp.evals_today, 1, 'evals_today counts today\'s loop calls');
  eq(lp.total_evals, 1, 'total_evals counts loop calls');

  // ---- Instrument switch: BTC-PERP (crypto perp) paper loop ----
  const Inst = await import('../lib/instrument.mjs');
  const btc = Inst.resolveInstrument('btc');
  ok(btc && btc.data_symbol === 'BTC-PERP' && btc.asset === 'crypto' && btc.session_levels === 'prior_day', 'btc instrument profile: BTC-PERP, crypto, prior-day levels');
  ok(Inst.resolveInstrument('NDX-USD-PERP').id === 'ndx', 'symbol alias resolves back to ndx');
  const btcNow = Date.parse('2026-12-19T04:00:30Z');
  const btcT5 = Math.floor(btcNow / 300000) * 300000 - 300000;
  const mkBtc1m = (last) => {
    const out = [];
    for (let i = 20; i >= 1; i--) { const t = btcT5 - i * 300000; for (let m = 0; m < 5; m++) out.push({ t: t + m * 60000, o: 46930, h: 46965, l: 46910, c: 46920, v: 1 }); }
    for (let m = 0; m < 5; m++) { const b = last; out.push({ t: btcT5 + m * 60000, o: b[0], h: b[1], l: b[2], c: b[3], v: 1 }); }
    return out;
  };
  const btcRt = { account_snapshot: { equity: 1007.89, max_drawdown_limit: MDL } };
  const ndxQuote = { bid: 28123, ask: 28125, at: new Date(btcNow).toISOString(), at_ms: btcNow, source: 'vest_page_ws' };
  const btcEv = Paper.evaluate5mCall({ bars1m: mkBtc1m([46920, 47020, 46890, 47010]), nowMs: btcNow, runtime: btcRt, quote: ndxQuote, existingCalls: [], settings: {}, instrument: btc });
  eq(btcEv.call.paper_id, 'paper-eval-5m-btc-' + btcT5, 'btc paper id uses btc prefix (no clash with NDX ids)');
  eq(btcEv.call.symbol, 'BTC-PERP', 'btc call symbol');
  eq(btcEv.call.setup_profile, 'btc-round500-v1', 'btc call tagged new round-500 profile');
  eq(btcEv.call.decision_action, 'take', 'btc round-500/1000 setup taken in paper mode');
  eq(btcEv.call.paper_action, 'take', 'btc take not blocked');
  eq(btcEv.call.entry, 47010, 'btc loop ignores the NDX page quote and uses the closed 5m bar close');
  ok(btcEv.call.stop < 47000 && btcEv.call.entry < btcEv.call.target, 'btc stop is 1.5xATR below the round level, target above');
  const btcRoom = btcRt.account_snapshot.equity - btcRt.account_snapshot.max_drawdown_limit;
  ok(btcEv.call.paper_lot > 0 && btcEv.call.risk_usd > 0 && btcEv.call.risk_usd <= btcRoom + 0.01, 'btc lot sized to fit the Account A room');
  ok(btcEv.call.sizing_rule === 'btc_power_25_percent_room_cut' && btcEv.call.fixed_risk_usd === null, 'btc paper take uses 25% of 50x equity cut to room');
  ok(btcEv.call.taker_fee_rate === 0.0001 && btcEv.call.leverage === 50, 'btc paper take records 0.0001 fee and 50x');
  ok(btcEv.call.target > 47000 && btcEv.call.planned_r >= 0.5, 'btc round-500 target is at least 0.5R above entry');
  eq(btcEv.call.target_rule, 'round_500_min_0_5r_tick_0_1', 'btc call records the round 500/1000 target rule');
  eq(btcEv.call.target % 500, 0, 'btc target at a real round 500/1000 level');
  eq(Paper.evaluate5mCall({ bars1m: mkBtc1m([46920, 47020, 46890, 47010]), nowMs: btcNow + 1000, runtime: btcRt, quote: null, existingCalls: [btcEv.call], settings: {}, instrument: btc }).duplicate, true, 'btc bar deduped per instrument');
  const hist = [];
  const d18 = Date.parse('2026-12-18T00:00:00Z');
  for (let i = 0; i < 288; i++) hist.push({ t: d18 + i * 300000, o: 47130, h: i === 100 ? 47160 : 47150, l: 47110, c: 47130, v: 1 });
  const pdBars = [];
  for (let i = 20; i >= 1; i--) { const t = btcT5 - i * 300000; for (let m = 0; m < 5; m++) pdBars.push({ t: t + m * 60000, o: 47130, h: 47140, l: 47110, c: 47130, v: 1 }); }
  for (let m = 0; m < 5; m++) pdBars.push({ t: btcT5 + m * 60000, o: 47130, h: 47170, l: 47120, c: 47130, v: 1 });
  const pdEv = Paper.evaluate5mCall({ bars1m: pdBars, bars5History: hist, nowMs: btcNow, runtime: btcRt, quote: null, existingCalls: [], settings: {}, instrument: btc });
  eq(pdEv.call.alert.level_type, 'prior_day_high', 'btc uses prior UTC day high (no premarket)');
  eq(pdEv.call.side, 'short', 'prior-day high rejection is a short');
  const lpBtc = Paper.computeLoopState([ev1.call, btcEv.call], loopRuntime, btcNow, btc);
  eq(lpBtc.instrument, 'btc', 'loop state shows active instrument');
  eq(lpBtc.total_evals, 1, 'loop state counts only the active instrument\'s evals');

  // ---- Per-instrument learned strategy in the 5m loop ----
  const evStrat = Paper.evaluate5mCall({ bars1m: loopBars, nowMs: evalNow, runtime: loopRuntime, quote: loopQuote, existingCalls: [], settings: {}, strategy: { stop_atr_multiple: 2.0, target_r: 1.0, setup_weights: { round_100: 1.2 }, side_weights: { long: 1.5 }, avoid_sides: [], stop_source: 'derived', target_source: 'default' } });
  eq(evStrat.call.decision_action, 'take', 'strategy without filter still takes the setup');
  ok(Math.abs(evStrat.call.entry - evStrat.call.stop) > Math.abs(ev1.call.entry - ev1.call.stop), 'wider learned stop multiple makes the stop farther from entry');
  eq(evStrat.call.target, Paper.round25Target({ side: evStrat.call.side, entry: evStrat.call.entry, stop: evStrat.call.stop }), 'target rule ignores the old learned target R: round 25 target is used');
  eq(evStrat.call.planned_r, Math.round(Math.abs(evStrat.call.target - evStrat.call.entry) / Math.abs(evStrat.call.entry - evStrat.call.stop) * 100) / 100, 'planned R follows the round 25 target, not target_r');
  ok(evStrat.call.strategy && evStrat.call.strategy.stop_atr_multiple === 2 && evStrat.call.strategy.target_rule === 'round_25_min_0_5r', 'call stores the learned strategy and fixed target rule used');
  ok(evStrat.call.snapshot.setup.rule_conditions.some((c) => /Learned strategy \(ndx only\)/.test(c)), 'snapshot records the instrument-scoped learned strategy');
  // Short-side block removed: a short setup that passes every other filter is
  // taken even with a low side weight and avoid_sides=['short'].
  const shortBars = mk1m([27603, 27604, 27596, 27599]);
  const evShortLow = Paper.evaluate5mCall({ bars1m: shortBars, nowMs: evalNow, runtime: loopRuntime, quote: loopQuote, existingCalls: [], settings: {}, strategy: { min_setup_weight: 0.75, setup_weights: { round_100: 1.0 }, side_weights: { short: 0.25, long: 1.2 }, avoid_sides: ['short'], stop_atr_multiple: 1.5, target_r: 1.5 } });
  eq(evShortLow.call.side, 'short', 'short setup detected on the closed 5m bar');
  eq(evShortLow.call.decision_action, 'take', 'short taken with side weight 0.25 and avoid_sides short');
  eq(evShortLow.call.paper_action, 'take', 'short is not skipped by the side');
  eq(evShortLow.call.learned_filter, undefined, 'no learned filter applied to the short setup');
  ok(evShortLow.call.learned_side_note && evShortLow.call.learned_side_note.tag === 'learned_side_note', 'side note stored on the taken short');
  ok(/side block removed/.test(evShortLow.call.learned_side_note.reason), 'side note says the side block is removed');
  ok(evShortLow.call.snapshot.setup.rule_conditions.some((c) => /SIDE NOTED \(not skipped\)/.test(c)), 'side note recorded in rule conditions');
  ok(evShortLow.call.stop > evShortLow.call.entry && evShortLow.call.target < evShortLow.call.entry, 'short stop above entry, target below');
  ok(evShortLow.call.target < evShortLow.call.entry && evShortLow.call.planned_r >= 0.5, 'short target is never closer than 0.5R (round 25 moves to the next level out if closer)');
  eq(evShortLow.call.target % 0.25, 0, 'short target snapped to 0.25');
  eq(evShortLow.call.target_rule, 'round_25_min_0_5r', 'short call records the round 25 (min 0.5R) target rule');
  // Setup weight filter still skips below min_setup_weight 0.75.
  const evFilter = Paper.evaluate5mCall({ bars1m: loopBars, nowMs: evalNow, runtime: loopRuntime, quote: loopQuote, existingCalls: [], settings: {}, strategy: { min_setup_weight: 0.75, setup_weights: { round_100: 0.5 }, avoid_sides: [] } });
  eq(evFilter.call.decision_action, 'skip', 'learned setup weight filter still turns the setup into a paper skip');
  eq(evFilter.call.paper_action, 'skip', 'filtered setup is not a paper take');
  eq(evFilter.call.learned_filter && evFilter.call.learned_filter.tag, 'learned_setup_filter', 'learned setup filter tag stored');
  eq(evFilter.call.review && evFilter.call.review.failure_tag, 'learned_filter', 'filtered skip gets an auto-review entry');
  eq(evFilter.call.score_status, 'pending', 'filtered setup keeps hypothetical levels for later scoring');
  eq(evFilter.call.target, ev1.call.target, 'filtered setup keeps the same round 25 target for hypothetical scoring');
  ok(evFilter.call.planned_r >= 0.5, 'filtered setup keeps hypothetical planned R');
  eq(evFilter.call.target_rule, 'round_25_min_0_5r', 'filtered setup records the round 25 (min 0.5R) target rule');

  // ---- Scoring fix: pending calls are not re-written every 15s ----
  const neutralStart = Math.ceil(btcEv.call.decision_at_ms / 60000) * 60000;
  const neutralBars = [{ t: neutralStart, o: btcEv.call.entry, h: btcEv.call.entry + 1, l: btcEv.call.entry - 1, c: btcEv.call.entry }];
  const stillPending = Paper.scorePendingCalls([btcEv.call], neutralBars, neutralStart + 60000);
  eq(stillPending.calls[0].score_status, 'pending', 'call stays pending while neither level is hit');
  eq(stillPending.updated.length, 0, 'pending-only note change is not returned for ledger append');
  const hitBars = [{ t: neutralStart, o: btcEv.call.entry, h: btcEv.call.target + 10, l: btcEv.call.entry - 1, c: btcEv.call.target }];
  const scoredBtc = Paper.scorePendingCalls([btcEv.call], hitBars, neutralStart + 121000);
  eq(scoredBtc.updated.length, 1, 'pending -> scored is returned for ledger append');
  eq(scoredBtc.calls[0].score_status, 'scored', 'call scored after target hit');
  eq(scoredBtc.calls[0].outcome, 'win', 'target hit = win');
  ok(scoredBtc.calls[0].review && scoredBtc.calls[0].review.failure_tag, 'scored call has an auto-review');
  return n;
}

function makeAlert(id, closeMs) {
  const iso = new Date(closeMs).toISOString();
  return {
    id, test: false, level_type: 'fvg', level_label: 'FVG test', level_price: 26900, close_price: 26900, price: 26900,
    direction_hint: 'both', atr_14: 20, created_at: iso, created_at_ny: iso, candle_close_ny: iso,
    candle: { open: 26890, high: 26910, low: 26880, close: 26900, volume: 100, close_time: closeMs, close_time_iso: iso },
    session: { ny_date: '2026-12-17' }, recent_1m_bars: [],
  };
}

async function integrationTests() {
  // Stub Vest klines: one bar right after now that touches the long target (26950) but not the stop (26850).
  const stub = http.createServer((req, res) => {
    const t = Math.ceil(Date.now() / 60000) * 60000;
    const bars = [
      [t + 60000, 26900, 26970, 26890, 26960, 100],
      [t, 26900, 26970, 26890, 26960, 100],
    ];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: bars }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;

  const PORT = 5800 + Math.floor(Math.random() * 300);
  const BASE = `http://127.0.0.1:${PORT}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-paper-test-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  let serverLog = '';
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      VEST_BOT_DATA: tmp,
      VEST_BOT_PORT: String(PORT),
      VEST_BOT_KLINES_URL: `http://127.0.0.1:${stubPort}/klines`,
      VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_CHAT_TIMEOUT_MS: '1500',
      VEST_BOT_MODEL_PROVIDER: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', (d) => { serverLog += String(d); });
  child.stderr.on('data', (d) => { serverLog += String(d); });

  const api = async (method, p, body) => {
    const res = await fetch(BASE + p, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, data };
  };
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 1)]);
  const IMAGES = ['15m', '5m', '1m'].map((timeframe) => ({ timeframe, dataUrl: 'data:image/png;base64,' + PNG.toString('base64') }));

  let n = 0;
  try {
    for (let i = 0; i < 80; i++) {
      try { const r = await api('GET', '/api/health'); if (r.status === 200) break; } catch {}
      await sleep(150);
    }
    // Disarm endpoint enters paper mode: armed false, dry run true, no stop request, engine keeps alerting.
    const dis = await api('POST', '/api/arming', { arm: false });
    assert.equal(dis.status, 200, JSON.stringify(dis.data)); n++;
    assert.equal(dis.data.armed, false); n++;
    assert.equal(dis.data.runtime.paper_mode, true); n++;
    assert.equal(dis.data.runtime.dry_run, true); n++;
    assert.equal(dis.data.runtime.stop_requested, false, 'disarm in paper mode must not request a stop'); n++;
    // Real arming is blocked until every Account B proof passes.
    const blocked = await api('POST', '/api/arming', { arm: true, confirm_account: ACCT_NUM });
    assert.equal(blocked.status, 409, 'arm=true must be rejected until the gate passes'); n++;
    assert.match(blocked.data.error, /Arming blocked/i); n++;
    assert.match(blocked.data.error, /Dry-run ticket probe on Account B/i); n++;

    // Fresh Vest snapshot + quote so paper takes can pass the risk cap.
    const hb = await api('POST', '/api/heartbeat', {
      at: Date.now(), accountSnapshotAt: new Date().toISOString(), equity: 1051.79, maxDrawdownLimit: MDL, accountNumber: ACCT_NUM, accountId: ACCT_ID, accountType: 'Funded',
      openPositions: 0, engineRunning: true, powerOn: true, armed: false, dryRun: true, source: 'Vest /v3/capital/accounts/active + /v3/accounts + DOM',
      quote: { bid: 26899.5, ask: 26900.5, at: new Date().toISOString(), source: 'vest_page_ws' },
      vestAccounts: { received_at: new Date().toISOString(), captured_at: new Date().toISOString(), selected_account_number: ACCT_NUM, accounts: [{ id: ACCT_ID, number: ACCT_NUM, type: 'Funded', status: 'active', balance: 1051.79, starting_balance: 1040, max_drawdown_limit: MDL, active: true, snapshot_at: new Date().toISOString() }] },
    });
    assert.equal(hb.status, 200); n++;

    // Live alert -> chat decision trade -> paper call recorded (never an order).
    const id = 'paper-int-' + Date.now();
    const alert = makeAlert(id, Date.now());
    const saved = await api('POST', '/api/alerts', { alert, images: IMAGES });
    assert.equal(saved.status, 200, JSON.stringify(saved.data)); n++;
    const pend = await api('GET', '/api/pending-alert?wait=5000');
    assert.ok(pend.data.pending, 'pending alert present'); n++;
    const raw = JSON.stringify({ action: 'trade', side: 'long', entry_type: 'market', entry: null, stop: 26850, target: 26950, lot: 0.001, reason: 'paper integration take' });
    const dec = await api('POST', '/api/decision', { alert_id: id, raw });
    assert.equal(dec.status, 200, JSON.stringify(dec.data)); n++;
    for (let i = 0; i < 40; i++) {
      const st = await api('GET', '/api/state');
      if (st.data && st.data.paper && st.data.paper.scoreboard.calls >= 1) break;
      await sleep(150);
    }
    const ledgerFile = path.join(tmp, 'paper-calls.jsonl');
    assert.ok(fs.existsSync(ledgerFile), 'paper-calls.jsonl exists'); n++;
    const ledger = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const myLines = ledger.filter((l) => l.alert_id === id);
    assert.equal(myLines.length, 1, 'one ledger line per alert call'); n++;
    assert.equal(myLines[0].alert_id, id); n++;
    assert.equal(myLines[0].decision_action, 'take'); n++;
    assert.equal(myLines[0].reason, 'paper integration take'); n++;
    assert.ok(myLines[0].stop === 26850 && myLines[0].target === 26950, 'take levels recorded'); n++;
    assert.ok(typeof myLines[0].price_at_decision === 'number', 'price at decision recorded'); n++;
    const st1 = await api('GET', '/api/state');
    assert.equal(st1.data.trading_armed, false, 'trading_armed stays false'); n++;
    assert.ok(st1.data.paper_scoreboard.calls >= 1 && st1.data.paper.calls.some((c) => c.alert_id === id)); n++;
    assert.ok(st1.data.paper && st1.data.paper.scoreboard && st1.data.paper.summary_file === 'review/vest-bot-paper-calls.md'); n++;
    assert.ok(st1.data.paper.loop && st1.data.paper.loop.interval === '5m' && st1.data.paper.loop.enabled === true, '5m loop exposed in state'); n++;
    const executions = fs.readFileSync(path.join(tmp, 'executions.jsonl'), 'utf8');
    assert.ok(!/positions\/open/.test(executions), 'no order path in executions'); n++;

    // Score now from the stub candles: the target is hit first -> win.
    const scored = await api('POST', '/api/paper/score');
    assert.equal(scored.status, 200, JSON.stringify(scored.data)); n++;
    const sb = scored.data.scoreboard;
    const scoredMine = scored.data.calls.find((c) => c.alert_id === id);
    assert.equal(scoredMine.score_status, 'scored', 'alert call scored'); n++;
    assert.equal(sb.wins, 1, 'long target hit = win'); n++;
    assert.equal(sb.losses, 0); n++;
    assert.ok(sb.net_r > 0, 'net R positive for the win'); n++;
    const st2 = await api('GET', '/api/state');
    assert.equal(st2.data.paper.scoreboard.wins, 1, '/api/state exposes the paper scoreboard'); n++;
    assert.equal(st2.data.paper.calls.find((c) => c.alert_id === id).outcome, 'win'); n++;
    const callsApi = await api('GET', '/api/paper-calls');
    assert.equal(callsApi.status, 200); n++;
    assert.equal(callsApi.data.calls.find((c) => c.alert_id === id).outcome, 'win'); n++;
    assert.ok(fs.existsSync(path.join(tmp, 'vest-bot-paper-calls.md')), 'summary markdown written'); n++;

    // Arm stays false after all of this.
    const st3 = await api('GET', '/api/state');
    assert.equal(st3.data.trading_armed, false); n++;
    assert.equal(st3.data.paper_mode, true); n++;
    return n;
  } finally {
    try { child.kill(); } catch {}
    try { stub.close(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/* Integration test for the automatic 5-minute loop: stub Vest 1m klines, a
 * closed 5m bar that touches round 100, fresh quote/snapshot in runtime-state,
 * then check one call per bar, no duplicate on restart and paper rules. */
async function loopIntegrationTests() {
  // Fixed clock: Thu 2026-12-17 13:32 ET, NDX market open -> NDX branch.
  const FIXED_NOW = Date.parse('2026-12-17T18:32:10Z');
  const lastBar5m = (O, H, L, C) => {
    const lt5 = Math.floor(FIXED_NOW / 300000) * 300000 - 300000;
    const rows = [];
    for (let i = 19; i >= 0; i--) {
      const t5 = lt5 - i * 300000;
      const [o, h, l, c] = i === 0 ? [O, H, L, C] : [27550, 27554, 27548, 27551];
      rows.push([t5, o, h, l, c, 10]);
      for (let m = 1; m < 5; m++) rows.push([t5 + m * 60000, c, c + 0.1, c - 0.1, c, 10]);
    }
    return rows.reverse(); // newest first, like the Vest klines endpoint
  };
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: lastBar5m(27597, 27604, 27596, 27602) }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-paper-loop-test-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const preload = path.join(tmp, 'fixed-clock.cjs');
  fs.writeFileSync(preload, 'const fixed = ' + FIXED_NOW + '; Date.now = function () { return fixed; };\n');
  const writeRuntime = () => {
    const now = FIXED_NOW;
    fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
      armed: false, dry_run: true, paper_mode: true, engine_running: true, stop_requested: false,
      day_key: Risk.tradingDayKey(now), day_start_equity: 1040, trades_today: 0,
      account_snapshot: { account_number: ACCT_NUM, account_id: ACCT_ID, equity: 1051.79, max_drawdown_limit: MDL, open_positions: 0, snapshot_at: new Date(now).toISOString() },
      last_quote: { bid: 27602.5, ask: 27603.5, at: new Date(now).toISOString(), at_ms: now, source: 'vest_page_ws' },
    }));
  };
  const startServer = async (port) => {
    const child = spawn(process.execPath, ['--require', preload, SERVER], {
      cwd: ROOT,
      env: {
        ...process.env, VEST_BOT_DATA: tmp, VEST_BOT_PORT: String(port),
        VEST_BOT_KLINES_URL: `http://127.0.0.1:${stubPort}/klines`, VEST_BOT_REVIEW_DIR: tmp,
        VEST_BOT_CHAT_TIMEOUT_MS: '1500', VEST_BOT_MODEL_PROVIDER: '', VEST_BOT_PAPER_LOOP_TICK_MS: '2000',
      },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let logText = '';
    child.stdout.on('data', (d) => { logText += String(d); });
    child.stderr.on('data', (d) => { logText += String(d); });
    const base = `http://127.0.0.1:${port}`;
    const getState = async () => {
      try {
        const r = await fetch(base + '/api/state');
        if (r.status === 200) return await r.json();
      } catch {}
      return null;
    };
    let state = null;
    for (let i = 0; i < 80; i++) {
      state = await getState();
      if (state && state.paper && Array.isArray(state.paper.calls) && state.paper.calls.some((c) => c.loop === '5m_eval')) break;
      await sleep(150);
    }
    return { child, getState, getLog: () => logText, state };
  };
  const readLedger = () => {
    const file = path.join(tmp, 'paper-calls.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const run = async (port) => {
    let n = 0;
    let srv = await startServer(port);
    try {
      const st0 = srv.state || await srv.getState();
      assert.ok(st0, 'server up: ' + srv.getLog().slice(-300));
      await sleep(700);
      const st = await srv.getState();
      const callsApiRes = await fetch(`http://127.0.0.1:${port}/api/paper-calls`);
      const callsApi = await callsApiRes.json();
      const loopCalls = callsApi.calls.filter((c) => c.loop === '5m_eval');
      assert.equal(loopCalls.length, 1, 'one 5-minute call recorded at startup'); n++;
      const call = loopCalls[0];
      assert.equal(call.alert_id, 'eval-5m-' + call.bar_time_ms, 'bar id matches bar time'); n++;
      assert.equal(call.bar_time_ms % 300000, 0, 'bar open on a 5-minute boundary'); n++;
      assert.ok(call.bar_time && call.bar_close_at && call.eval_at && call.eval_at_ms >= call.bar_time_ms + 300000, 'bar time and eval time stored'); n++;
      assert.equal(call.loop, '5m_eval'); n++;
      assert.equal(call.decision_valid, true, 'rules engine answer valid'); n++;
      assert.ok(call.alert && call.alert.level_type === 'round_100' && call.alert.level_price === 27600, 'round-100 setup detected'); n++;
      assert.equal(call.decision_action, 'take', 'setup = take decision (24/7, no session window)'); n++;
      assert.equal(call.paper_action, 'take', 'take allowed by no-limit paper mode'); n++;
      assert.equal(call.paper_block_reasons.length, 0, 'no paper blocks'); n++;
      assert.equal(call.side, 'long'); n++;
      assert.ok(call.entry === 27603 && call.stop < call.entry && call.target > call.entry, 'entry/stop/target recorded'); n++;
      assert.ok(call.paper_lot > 0 && call.risk_usd > 0 && call.risk_usd <= Risk.FIXED_RISK_USD + 1e-9, 'paper lot sized at fixed $5 risk'); n++;
      assert.equal(call.sizing_rule, 'fixed_risk_usd', '5m paper call records the fixed-risk rule'); n++;
      assert.equal(call.target, 27625, 'target = round 25 above entry (next one out if closer than 0.5R)'); n++;
      assert.equal(call.target_rule, 'round_25_min_0_5r', 'state call records the round 25 (min 0.5R) target rule'); n++;
      assert.ok(call.planned_r >= 0.5 && call.planned_r === Math.round(Math.abs(call.target - call.entry) / Math.abs(call.entry - call.stop) * 100) / 100, 'planned R from the round 25 target'); n++;
      assert.ok(/Round 100/.test(call.reason), 'take reason present'); n++;
      assert.ok(call.snapshot && call.snapshot.setup.type === 'round_100' && call.snapshot.setup.rule_conditions.length >= 5, 'snapshot with rule conditions stored'); n++;
      assert.ok(call.snapshot.market_context && call.snapshot.market_context.trend_5m && call.snapshot.risk.risk_cap_usd === 10, 'snapshot market context + risk info stored'); n++;
      assert.ok(call.expires_at_ms === call.decision_at_ms + 24 * 3600 * 1000, 'time limit = 24h (no 16:00 ET flat)'); n++;
      assert.equal(st.trading_armed, false, 'trading_armed false'); n++;
      assert.equal(st.dry_run, true, 'dry_run true'); n++;
      assert.equal(st.paper_mode, true, 'paper_mode true'); n++;
      assert.ok(st.paper.limits && st.paper.limits.no_trade_limit === true && st.paper.limits.concurrent_trades === true && st.paper.limits.hours === '24/7', 'state exposes no-limit paper mode'); n++;
      assert.equal(st.paper.memory_page, '/memory', 'state exposes /memory page'); n++;
      assert.ok(st.paper.memory_graph && st.paper.memory_graph.nodes >= 2 && st.paper.memory_graph.edges >= 1, 'state exposes memory graph stats'); n++;
      assert.ok(fs.existsSync(path.join(tmp, 'memory-graph.json')), 'memory-graph.json written'); n++;
      const lp = st.paper.loop || {};
      assert.equal(lp.enabled, true, 'loop enabled in state'); n++;
      assert.equal(lp.interval, '5m', 'loop interval 5m in state'); n++;
      assert.equal(lp.last_eval_at, call.eval_at, 'last_eval_at in state'); n++;
      assert.equal(lp.last_bar_time, call.bar_time, 'last_bar_time in state'); n++;
      assert.ok(lp.next_eval_at && Date.parse(lp.next_eval_at) > Date.parse(lp.last_eval_at) && lp.next_eval_at.endsWith(':00.000Z'), 'next_eval_at is the next 5m boundary'); n++;
      assert.ok(lp.evals_today >= 1 && lp.total_evals >= 1, 'evals_today / total_evals in state'); n++;
      assert.ok(st.paper.scoreboard.calls >= 1, 'scoreboard includes the 5m call'); n++;
      const loopFiles = fs.readdirSync(tmp);
      assert.ok(loopFiles.includes('vest-bot-paper-calls.md'), 'summary written in review dir'); n++;
      const md = fs.readFileSync(path.join(tmp, 'vest-bot-paper-calls.md'), 'utf8');
      assert.ok(/Automatic 5-minute loop/.test(md) && /eval-5m-/.test(md), 'summary shows loop info and call'); n++;
      const execFile = path.join(tmp, 'executions.jsonl');
      assert.ok(!fs.existsSync(execFile) || !/positions\/open/.test(fs.readFileSync(execFile, 'utf8')), 'no order path in executions'); n++;
      const barT = call.bar_time_ms;
      // Restart: same bar must not be written again.
      try { srv.child.kill(); } catch {}
      await sleep(350);
      writeRuntime();
      srv = await startServer(port + 1);
      await sleep(2600);
      const ledger = readLedger();
      const sameBar = ledger.filter((l) => l.loop === '5m_eval' && l.bar_time_ms === barT);
      assert.equal(new Set(sameBar.map((l) => l.paper_id)).size, 1, 'one paper id for the bar across restarts'); n++;
      assert.equal(new Set(sameBar.map((l) => l.eval_at_ms)).size, 1, 'restart did not re-evaluate the same 5-minute bar'); n++;
      const loopLines = ledger.filter((l) => l.loop === '5m_eval');
      assert.equal(new Set(loopLines.map((l) => l.paper_id)).size, new Set(loopLines.map((l) => l.bar_time_ms)).size, 'one call id per 5-minute bar in ledger'); n++;
      const st2 = await srv.getState();
      assert.equal(st2.trading_armed, false, 'trading_armed stays false after restart'); n++;
      assert.equal(st2.paper_mode, true, 'paper_mode stays true after restart'); n++;
      return n;
    } finally {
      try { srv.child.kill(); } catch {}
    }
  };
  const port = 6100 + Math.floor(Math.random() * 300);
  try {
    writeRuntime();
    return await run(port);
  } finally {
    try { stub.close(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/* Integration test for the live order path from a 5m paper take: a 'take'
 * paper call (decision_action 'take', as makePaperCall writes it) must reach
 * maybeCreateLiveIntent and create one pending live_intent for Account B with
 * the same side/entry/stop/target and sized lots. Server-only dry run: no
 * extension is attached, so no real order can be placed. */
async function liveIntentIntegrationTests() {
  // Fixed clock: Thu 2026-12-17 13:32 ET, NDX market open and in the entry window -> NDX branch.
  const FIXED_NOW = Date.parse('2026-12-17T18:32:10Z');
  const lastBar5m = (O, H, L, C) => {
    const lt5 = Math.floor(FIXED_NOW / 300000) * 300000 - 300000;
    const rows = [];
    for (let i = 19; i >= 0; i--) {
      const t5 = lt5 - i * 300000;
      const [o, h, l, c] = i === 0 ? [O, H, L, C] : [27550, 27554, 27548, 27551];
      rows.push([t5, o, h, l, c, 10]);
      for (let m = 1; m < 5; m++) rows.push([t5 + m * 60000, c, c + 0.1, c - 0.1, c, 10]);
    }
    return rows.reverse();
  };
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: lastBar5m(27597, 27604, 27596, 27602) }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-live-intent-test-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const preload = path.join(tmp, 'fixed-clock.cjs');
  fs.writeFileSync(preload, 'const fixed = ' + FIXED_NOW + '; Date.now = function () { return fixed; };\n');
  const inWindow = Risk.inEntryWindow(FIXED_NOW);
  const now = FIXED_NOW;
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
    armed: true, dry_run: false, paper_mode: false, engine_running: true, stop_requested: false,
    armed_at: new Date(now).toISOString(),
    day_key: Risk.tradingDayKey(now), day_start_equity: 1000, trades_today: 0,
    account_snapshot: { account_number: ACCT_NUM, account_id: ACCT_ID, account_type: 'Funded', equity: 1000, starting_equity: 1000, max_drawdown_limit: 990, open_positions: 0, snapshot_at: new Date(now).toISOString(), snapshot_fresh: true },
    last_quote: { bid: 27602.5, ask: 27603.5, at: new Date(now).toISOString(), at_ms: now, source: 'vest_page_ws' },
  }));
  const port = 6400 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, ['--require', preload, SERVER], {
    cwd: ROOT,
    env: {
      ...process.env, VEST_BOT_DATA: tmp, VEST_BOT_PORT: String(port),
      VEST_BOT_KLINES_URL: `http://127.0.0.1:${stubPort}/klines`, VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_CHAT_TIMEOUT_MS: '1500', VEST_BOT_MODEL_PROVIDER: '', VEST_BOT_PAPER_LOOP_TICK_MS: '2000',
    },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let logText = '';
  child.stdout.on('data', (d) => { logText += String(d); });
  child.stderr.on('data', (d) => { logText += String(d); });
  const base = `http://127.0.0.1:${port}`;
  const getState = async () => { try { const r = await fetch(base + '/api/state'); if (r.status === 200) return await r.json(); } catch {} return null; };
  let n = 0;
  try {
    let st = null;
    for (let i = 0; i < 80; i++) {
      st = await getState();
      if (st && st.paper && Array.isArray(st.paper.calls) && st.paper.calls.some((c) => c.loop === '5m_eval')) break;
      await sleep(150);
    }
    for (let i = 0; i < 30 && inWindow && !(st && st.live && st.live.intent); i++) {
      await sleep(200);
      st = await getState();
    }
    assert.ok(st, 'server up: ' + logText.slice(-300)); n++;
    const callsRes = await fetch(base + '/api/paper-calls');
    const calls = (await callsRes.json()).calls.filter((c) => c.loop === '5m_eval');
    assert.equal(calls.length, 1, 'one 5m paper call recorded'); n++;
    const call = calls[0];
    assert.equal(call.decision_action, 'take', 'paper call stores decision_action take'); n++;
    assert.equal(call.paper_action, 'take', 'paper call is a take'); n++;
    assert.ok(call.side === 'long' && call.entry === 27603 && call.stop < call.entry && call.target > call.entry, 'paper take has entry/stop/target'); n++;
    assert.equal(call.target, 27625, 'paper call target = round 25 above entry (next one out if closer than 0.5R)'); n++;
    assert.ok(call.paper_lot > 0 && call.risk_usd > 0 && call.risk_usd <= Risk.FIXED_RISK_USD + 1e-9, 'paper call sized at fixed $5 risk'); n++;
    const execFile = path.join(tmp, 'executions.jsonl');
    const execs = fs.existsSync(execFile) ? fs.readFileSync(execFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    if (inWindow) {
      const created = execs.filter((e) => e.event === 'live_intent_created' && e.paper_call_id === call.paper_id);
      assert.equal(created.length, 1, 'take creates one live_intent_created record: ' + logText.slice(-400)); n++;
      const it = st.live && st.live.intent;
      assert.ok(it, '/api/state exposes the pending live intent'); n++;
      // Account B keeps its 1.5R target (unchanged); the paper call carries the round 25 target.
      const legacyTargetB = call.side === 'short'
        ? Math.round((call.entry - 1.5 * Math.abs(call.entry - call.stop)) * 1e6) / 1e6
        : Math.round((call.entry + 1.5 * Math.abs(call.entry - call.stop)) * 1e6) / 1e6;
      const lv = Risk.roundTpslLevels(call.side, call.stop, legacyTargetB);
      assert.equal(it.account_number, ACCT_NUM, 'intent targets Account B'); n++;
      assert.equal(it.account_id, ACCT_ID); n++;
      assert.equal(it.symbol, 'NDX-USD-PERP'); n++;
      assert.equal(it.side, call.side, 'intent side = paper side'); n++;
      assert.equal(it.entry_ref, call.entry, 'intent entry = paper entry'); n++;
      assert.equal(it.stop, call.stop, 'intent stop = paper stop'); n++;
      assert.equal(it.target, legacyTargetB, 'Account B intent keeps its 1.5R target, not the paper round 25 target'); n++;
      assert.equal(it.rounded_stop, lv.stop, 'intent carries the rounded 0.25 stop used for sizing: ' + it.rounded_stop); n++;
      assert.equal(it.rounded_target, lv.target, 'intent carries the rounded 0.25 target: ' + it.rounded_target); n++;
      const expectedSize = Risk.sizeLiveOrder({ equity: 1000, floorEquity: Risk.LIVE_EQUITY_FLOOR_USD, entryPrice: call.entry, stopPrice: lv.stop });
      assert.equal(expectedSize.ok, true, 'size rule computes an order: ' + JSON.stringify(expectedSize)); n++;
      assert.equal(it.lots, expectedSize.lots, 'intent lots = 25% power size rule cut to fit room, got ' + it.lots); n++;
      assert.equal(it.size_power_percent, 20, 'Account B intent keeps the unchanged 20% power size rule'); n++;
      assert.equal(it.order_value_usd, expectedSize.orderValueUsd, 'intent records order value USD'); n++;
      assert.equal(it.margin_usd, expectedSize.marginUsd, 'intent records margin at 50x'); n++;
      assert.equal(it.risk_at_stop_usd, expectedSize.riskAtStopUsd, 'intent records risk at stop USD'); n++;
      assert.equal(it.room_usd, expectedSize.roomUsd, 'intent records room to floor'); n++;
      assert.equal(it.room_left_usd, expectedSize.roomLeftAfterStopUsd, 'intent records room left after stop'); n++;
      assert.equal(it.base_lots, expectedSize.baseLots, 'intent records base 25% lots'); n++;
      assert.equal(it.stop_adjusted, expectedSize.stopAdjusted, 'intent records stop cut flag'); n++;
      assert.ok(it.sizing && typeof it.sizing === 'object', 'intent exposes sizing object'); n++;
      assert.ok(it.planned_risk_usd > 0, 'planned risk is recorded as information, got ' + it.planned_risk_usd); n++;
      assert.match(logText, /LIVE INTENT created/, 'server logs the live intent'); n++;
      assert.ok(!/positions\/open/.test(logText), 'no real order path in the server-only test'); n++;
    } else {
      // Outside the market session the take is blocked, but it must be logged, never silent.
      const skips = execs.filter((e) => e.event === 'live_skip' && e.paper_call_id === call.paper_id);
      assert.equal(skips.length, 1, 'outside-window take logs a live_skip'); n++;
      assert.match(skips[0].reason, /outside the market session/); n++;
      assert.equal(st.live.intent, null, 'no live intent outside the window'); n++;
    }
    return n;
  } finally {
    try { child.kill(); } catch {}
    try { stub.close(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

(async () => {
  const u = await unitTests();
  const i = await integrationTests();
  const l = await loopIntegrationTests();
  const li = await liveIntentIntegrationTests();
  console.log(`paper.test.cjs: ${u} unit checks + ${i} alert server/ledger checks + ${l} 5-minute loop checks + ${li} live intent checks passed`);
})().catch((err) => {
  console.error('paper.test.cjs FAILED:', err && err.stack ? err.stack : err);
  if (err && err.cause) console.error('CAUSE:', err.cause && (err.cause.stack || err.cause.message || err.cause));
  process.exitCode = 1;
});
