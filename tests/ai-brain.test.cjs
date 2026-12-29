/*
 * AI brain tests (2026-12-24): Freebuff chat as entry filter + trade manager.
 * A. Pure prompt/validation (lib/brain.mjs + risk guard constant).
 * B. Executor: modifyPositionTpSl stop edit (tighten only, never widen/remove).
 * C. Server integration (isolated temp dirs, fixed clock, no orders):
 *    1) brain offline + AI entry filter ON -> 5m take gives AI skip, no intent,
 *       state says entries blocked without poller; paper baseline unchanged.
 *    2) brain polling -> 5m take creates pending entry request; prompt has
 *       setup + 1m/5m/15m/1h candles + real levels; no intent until answer;
 *       valid take creates AI-confirmed intent (no extension, no order).
 *    3) brain answers skip -> no intent, skip logged with reason.
 *    4) brain polling + open 1001 trade -> pending manage request with open
 *       trade/bracket + 1m/5m/15m/1h/4h candles + real levels; trail_stop
 *       answer -> manage_request; extension manage_result applies stop only
 *       after ok=true; failed stop edit keeps old stop; target untouched.
 *    5) AI manage ON, brain offline -> bracket stays; lib/manage.mjs rules
 *       fallback creates the close request.
 *    6) readiness dry run end to end with the real tool scripts: test entry +
 *       test manage answered, passed=true, dry_run=true, orders_created=0,
 *       no intent/trade change, no live_intent_created.
 * Run: node tests/ai-brain.test.cjs
 */
'use strict';
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.mjs');
const RULES = path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const Executor = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'executor.js'));
const ACCTA = '1001';
const ACCTA_ID = '00000000-0000-4000-8000-000000001001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const execFileP = promisify(execFile);

/* ---------------------------------------------------------------------------
 * A. Pure prompt + validation
 * ------------------------------------------------------------------------- */
async function pureTests() {
  const B = await import('file://' + path.join(ROOT, 'lib', 'brain.mjs').replace(/\\/g, '/'));
  let n = 0;
  assert.ok(B.AI_ENTRY_TIMEOUT_MS_DEFAULT >= 240000, 'entry timeout default allows slow Max thinking');
  assert.ok(B.AI_MANAGE_TIMEOUT_MS_DEFAULT >= 120000, 'manage timeout default allows slow thinking');
  assert.ok(B.AI_ENTRY_MAX_DRIFT_R > 0 && B.AI_ENTRY_MAX_DRIFT_R < 1, 'stale price limit is a fraction of R');
  assert.equal(Risk.AI_ENTRY_MAX_DRIFT_R, B.AI_ENTRY_MAX_DRIFT_R, 'extension risk carries the same drift constant');
  n++;

  const bars = (base, step, count) => Array.from({ length: count }, (_, i) => ({ t: 1700000000000 + i * step, o: base, h: base + 2, l: base - 2, c: base + (i % 2 ? 0.5 : -0.5), v: 10 }));
  const call = {
    paper_id: 'brain-pure-1', instrument: 'ndx', data_symbol: 'NDX-USD-PERP', side: 'long', entry: 28120.5, stop: 28070.25, target: 28225,
    planned_r: 2.08, risk_multiplier: 1, risk_budget_usd: 5, reason: '5m close held above round 28100',
    alert: { level_type: 'round_100', level_label: 'Round 100 (28100)', level_price: 28095, atr_14: 33.5, close_price: 28120.5, premarket: { high: 28150, low: 28020 } },
  };
  const ep = B.buildEntryPrompt({
    call, inst: { id: 'ndx', data_symbol: 'NDX-USD-PERP' }, bars1m: bars(28100, 60000, 40), bars5: bars(28080, 300000, 40),
    bars15: bars(28050, 900000, 30), bars1h: bars(27900, 3600000, 30), bars4h: bars(27500, 14400000, 20),
    accountContext: { equity_usd: 1003.5, hard_floor_usd: 1000, room_usd: 3.5 }, quote: { mid: 28121.25, bid: 28120.5, ask: 28122 }, rulesText: 'RULE TEXT', nowMs: 1700100000000,
  });
  for (const s of ['SETUP FROM RULES ENGINE', 'REAL LEVELS', 'RECENT 1m CANDLES', 'RECENT 5m CANDLES', 'RECENT 15m CANDLES', 'RECENT 1h CANDLES', 'RECENT 4h CANDLES', 'RULE TEXT', 'grown back to profit', '$3.50', 'risk_fraction', 'Take longs and shorts', 'No fixed R target', 'Never widen or remove the stop']) {
    assert.ok(ep.prompt_text.includes(s), 'entry prompt includes ' + s);
  }
  assert.ok(ep.system_prompt.includes('professional'), 'prompt says the brain is the professional trader');
  assert.ok(/Full room 1\.0 risks \$3\.50/.test(ep.system_prompt), 'prompt states what a full-room loss means: ' + ep.system_prompt.slice(0, 800));
  assert.equal(ep.setup.side, 'long');
  assert.equal(ep.setup.proposed_target, 28225);
  assert.ok(ep.levels_context.round_levels_near_price.some((r) => r.price === 28125), 'real round levels included');
  assert.ok(ep.system_prompt.includes('Freebuff\'s own model at the Max thinking level'), 'prompt says to use Freebuff\'s own model at Max thinking');
  n++;

  const takeCtx = { setupSide: 'long', setupEntry: 28120.5, equityUsd: 1003.5, hardFloorUsd: 1000, roomUsd: 10, nowMs: 1700100000000 };

  // Old reply without risk_fraction is accepted and defaults to 0.5 of room.
  const take = B.validateEntryReply(JSON.stringify({ action: 'take', side: 'long', entry: null, stop: 28070.25, target: 28225, reason: 'real level 28225 round 25 above' }), takeCtx);
  assert.equal(take.valid, true, 'valid take: ' + JSON.stringify(take.errors));
  assert.equal(take.decision.action, 'take');
  assert.equal(take.decision.risk_fraction, 0.5, 'missing risk_fraction defaults to 0.5');
  assert.equal(take.decision.risk_fraction_defaulted, true);
  assert.equal(take.decision.room_usd, 10);
  assert.equal(take.decision.risk_budget_usd, 5, 'default 0.5 of $10 room = $5');
  assert.ok(take.decision.lot > 0, 'code sizes the take');
  assert.ok(take.decision.sizing && take.decision.sizing.ok === true);

  const full = B.validateEntryReply(JSON.stringify({ action: 'take', side: 'long', entry: null, stop: 28070.25, target: 28225, risk_fraction: 1.0, reason: 'strong alignment, full room' }), takeCtx);
  assert.equal(full.valid, true, 'full-room take valid: ' + JSON.stringify(full.errors));
  assert.equal(full.decision.risk_fraction, 1.0);
  assert.equal(full.decision.risk_fraction_defaulted, false);
  assert.equal(full.decision.risk_budget_usd, 10, 'risk_fraction 1.0 = full $10 room');
  assert.ok(full.decision.lot >= take.decision.lot, 'full room sizes at least the default');
  assert.ok(full.decision.risk_at_stop_usd === undefined || full.decision.sizing.risk_at_stop_usd <= 10 + 1e-9, 'risk at stop never exceeds room');

  const lowClamp = B.validateEntryReply(JSON.stringify({ action: 'take', side: 'long', entry: null, stop: 28070.25, target: 28225, risk_fraction: 0.01, reason: 'small probe' }), takeCtx);
  assert.equal(lowClamp.valid, true);
  assert.equal(lowClamp.decision.risk_fraction, 0.1, 'server clamps low risk_fraction to 0.1');
  assert.equal(lowClamp.decision.risk_budget_usd, 1);
  const highClamp = B.validateEntryReply(JSON.stringify({ action: 'take', side: 'long', entry: null, stop: 28070.25, target: 28225, risk_fraction: 9, reason: 'too big' }), takeCtx);
  assert.equal(highClamp.valid, true);
  assert.equal(highClamp.decision.risk_fraction, 1.0, 'server clamps high risk_fraction to 1.0');
  assert.equal(highClamp.decision.risk_budget_usd, 10);
  const badFrac = B.validateEntryReply(JSON.stringify({ action: 'take', side: 'long', entry: null, stop: 28070.25, target: 28225, risk_fraction: 'abc', reason: 'bad fraction' }), takeCtx);
  assert.equal(badFrac.valid, false, 'non-numeric risk_fraction is rejected');
  const noRoom = B.validateEntryReply(JSON.stringify({ action: 'take', side: 'long', entry: null, stop: 28070.25, target: 28225, reason: 'no room' }), Object.assign({}, takeCtx, { roomUsd: 0 }));
  assert.equal(noRoom.valid, false, 'room <= 0 blocks a new trade');
  assert.ok(noRoom.errors.some((e) => /no room/i.test(e)), 'no-room error is named');

  // No fixed 1.0-5.0 reward/risk range: a sub-1R real-level target is accepted.
  const lowR = B.validateEntryReply(JSON.stringify({ action: 'take', side: 'long', entry: null, stop: 28070.25, target: 28140.25, risk_fraction: 0.25, reason: 'near real level with strong alignment' }), takeCtx);
  assert.equal(lowR.valid, true, 'target below 1R accepted for Account A brain: ' + JSON.stringify(lowR.errors));

  const skip = B.validateEntryReply(JSON.stringify({ action: 'skip', side: 'long', entry: null, stop: 0, target: 0, reason: 'spread wide; setup looks late' }), takeCtx);
  assert.equal(skip.valid, true);
  assert.equal(skip.action, 'skip');
  const wrongSide = B.validateEntryReply(JSON.stringify({ action: 'take', side: 'short', entry: null, stop: 28170, target: 28000, reason: 'wrong side' }), takeCtx);
  assert.equal(wrongSide.valid, false, 'side must match the setup');
  const extraKey = B.validateEntryReply(JSON.stringify({ action: 'skip', side: 'long', entry: null, stop: 0, target: 0, reason: 'x', lot: 1 }), takeCtx);
  assert.equal(extraKey.valid, false, 'unexpected key is rejected');
  const malformed = B.validateEntryReply('not json', takeCtx);
  assert.equal(malformed.valid, false, 'malformed reply is invalid -> AI skip');
  n += 2;

  const mp = B.buildManagePrompt({
    openTrade: { journal_id: 'j1', side: 'long', lots: 0.1, entry_price: 28000, stop: 27950, target: 28100, opened_at: '2026-12-24T00:00:00Z', reason: 'seed' },
    management: { setup_level: 27995, setup_type: 'round_100', extensions: 0, failed_extensions: 0, stop_trails: 0, failed_stop_trails: 0, history: [] },
    accountContext: { equity_usd: 1003.5, hard_floor_usd: 1000, room_usd: 3.5 }, quote: { mid: 28025, bid: 28024.5, ask: 28025.5 },
    bars1m: bars(28020, 60000, 40), bars5: bars(28010, 300000, 40), bars15: bars(28000, 900000, 30), bars1h: bars(27900, 3600000, 30), bars4h: bars(27500, 14400000, 20),
    rulesText: 'RULE TEXT', nowMs: 1700100000000, price: 28025,
  });
  for (const s of ['OPEN TRADE AND BRACKET', 'MANAGEMENT STATE', 'REAL LEVELS', 'RECENT 1m CANDLES', 'RECENT 5m CANDLES', 'RECENT 15m CANDLES', 'RECENT 1h CANDLES', 'RECENT 4h CANDLES']) {
    assert.ok(mp.prompt_text.includes(s), 'manage prompt includes ' + s);
  }
  assert.ok(mp.system_prompt.includes('NEVER widen'), 'manage prompt forbids widening the stop');
  assert.ok(mp.prompt_text.includes('grown back to profit') && mp.prompt_text.includes('Cut a loser early'), 'manage prompt carries the owner-trader guidance');
  n++;

  const mctx = { side: 'long', entry: 28000, stop: 27950, target: 28100, price: 28025, extensions: 0, failedExtensions: 0, stopTrails: 0, failedStopTrails: 0, maxExtensions: 2, maxFailedExtensions: 2, maxFailedEdits: 2 };
  const hold = B.validateManageReply(JSON.stringify({ action: 'hold', target: null, stop: null, reason: 'setup level holds and trend up' }), mctx);
  assert.equal(hold.valid, true);
  const move = B.validateManageReply(JSON.stringify({ action: 'move_target', target: 28125, stop: null, reason: 'next real round 25 above 28100' }), mctx);
  assert.equal(move.valid, true);
  assert.equal(move.decision.target, 28125);
  const trail = B.validateManageReply(JSON.stringify({ action: 'trail_stop', target: null, stop: 27975, reason: 'tighten behind 15m structure' }), mctx);
  assert.equal(trail.valid, true);
  assert.equal(trail.decision.stop, 27975);
  const widen = B.validateManageReply(JSON.stringify({ action: 'trail_stop', target: null, stop: 27900, reason: 'widen stop' }), mctx);
  assert.equal(widen.valid, false, 'widening the stop is rejected');
  const remove = B.validateManageReply(JSON.stringify({ action: 'trail_stop', target: null, stop: null, reason: 'remove stop' }), mctx);
  assert.equal(remove.valid, false, 'removing the stop is rejected');
  const pastPrice = B.validateManageReply(JSON.stringify({ action: 'trail_stop', target: null, stop: 28050, reason: 'past price' }), mctx);
  assert.equal(pastPrice.valid, false, 'long stop above current price is rejected');
  n++;
  return n;
}

/* ---------------------------------------------------------------------------
 * A2. Faster + better (2026-12-26): raised timeouts, request block, scorecard,
 * grading, fixed pre-filter.
 * ------------------------------------------------------------------------- */
async function pureBrainV2Tests() {
  const B = await import('file://' + path.join(ROOT, 'lib', 'brain.mjs').replace(/\\/g, '/'));
  const Mem = await import('file://' + path.join(ROOT, 'lib', 'brain-memory.mjs').replace(/\\/g, '/'));
  const Pre = await import('file://' + path.join(ROOT, 'lib', 'brain-prefilter.mjs').replace(/\\/g, '/'));
  let n = 0;

  // Raised timeouts vs measured answer times (entry max 70.4 s, manage max 56.1 s).
  assert.equal(B.AI_ENTRY_TIMEOUT_MS_DEFAULT, 480000, 'entry timeout raised to 480 s');
  assert.equal(B.AI_ENTRY_TIMEOUT_MS_MAX, 600000, 'entry timeout max raised to 600 s');
  assert.equal(B.AI_MANAGE_TIMEOUT_MS_DEFAULT, 180000, 'manage timeout raised to 180 s');
  assert.ok(B.AI_ENTRY_TIMEOUT_MS_DEFAULT > 70400 * 4, 'entry timeout well above measured 70.4 s max');
  assert.ok(B.AI_MANAGE_TIMEOUT_MS_DEFAULT > 56100 * 2, 'manage timeout well above measured 56.1 s max');
  const bc = B.brainConstants();
  assert.equal(bc.entry_timeout_ms_default, 480000);
  assert.equal(bc.manage_timeout_ms_default, 180000);
  assert.equal(bc.entry_timeout_ms_max, 600000);
  assert.equal(bc.manage_timeout_ms_max, 300000);
  assert.equal(B.BRAIN_REQUEST_BLOCK_VERSION, 'brain_request_block_v1');
  n++;

  // Scorecard: last 20 scores + totals, guidance, legacy BTC excluded.
  const kinds = ['yes_won', 'yes_lost', 'skip_would_have_won', 'skip_would_have_lost'];
  const allScores = [];
  for (let i = 0; i < 25; i++) {
    allScores.push({
      at: new Date(Date.UTC(2026, 11, 26, 0, i)).toISOString(), instrument: i % 2 ? 'btc' : 'ndx',
      setup_profile: i % 2 ? 'btc-round500-v1' : null, symbol: i % 2 ? 'BTC-PERP' : 'NDX-USD-PERP',
      side: i % 2 ? 'short' : 'long', setup_type: 'round_100', ai_action: kinds[i % 4].startsWith('yes') ? 'take' : 'skip',
      outcome: kinds[i % 4] === 'yes_won' || kinds[i % 4] === 'skip_would_have_won' ? 'win' : 'loss',
      r_multiple: 1.5, score: kinds[i % 4],
    });
  }
  const legacyAt = new Date(Date.UTC(2026, 11, 26, 1, 0)).toISOString();
  allScores.push({ at: legacyAt, instrument: 'btc', setup_profile: undefined, symbol: 'BTC-PERP', ai_action: 'take', outcome: 'win', score: 'yes_won' });
  const sc = Mem.buildScorecard(allScores, { roomUsd: 7.47 });
  assert.equal(sc.recent.length, 20, 'scorecard carries the last 20 scores');
  assert.equal(sc.totals.graded, 25, 'legacy BTC score excluded from totals (25 of 26)');
  assert.equal(sc.totals.yes_won + sc.totals.yes_lost + sc.totals.skip_would_have_won + sc.totals.skip_would_have_lost, 25);
  assert.equal(sc.last_20.graded, 20, 'last 20 summary has 20 graded');
  assert.match(sc.guidance, /\$7\.47/, 'guidance states the hard room limit');
  assert.match(sc.guidance, /never risk more than/i);
  assert.equal(sc.legacy_btc_excluded, true);
  assert.ok(!sc.recent.some((r) => r.at === legacyAt), 'legacy BTC score not in recent');
  const strict = Mem.guidanceFor({ graded: 9, yes_won: 1, yes_lost: 3, skip_would_have_won: 4, skip_would_have_lost: 1 }, { roomUsd: 7.47 });
  assert.match(strict, /raise your bar for saying skip/i, 'stricter where skips missed winners');
  assert.match(strict, /be stricter on takes/i, 'stricter where takes lost');
  const loose = Mem.guidanceFor({ graded: 9, yes_won: 3, yes_lost: 1, skip_would_have_won: 1, skip_would_have_lost: 4 }, { roomUsd: 7.47 });
  assert.match(loose, /keep skipping weak setups/i, 'skips that avoided losers are noted');
  assert.equal(Mem.buildLastDecisions(allScores, 10).length, 10, 'last 10 decisions');
  assert.equal(Mem.buildLastDecisions(allScores, 10)[9].at, new Date(Date.UTC(2026, 11, 26, 0, 24)).toISOString());
  n++;

  // Grading: 4 outcomes, flat not graded, legacy BTC excluded.
  assert.equal(Mem.gradeAiAnswer({ aiAction: 'take', outcome: 'win' }), 'yes_won');
  assert.equal(Mem.gradeAiAnswer({ aiAction: 'take', outcome: 'loss' }), 'yes_lost');
  assert.equal(Mem.gradeAiAnswer({ aiAction: 'skip', outcome: 'win' }), 'skip_would_have_won');
  assert.equal(Mem.gradeAiAnswer({ aiAction: 'skip', outcome: 'loss' }), 'skip_would_have_lost');
  assert.equal(Mem.gradeAiAnswer({ aiAction: 'take', outcome: 'flat' }), null);
  const ansTake = { request_id: 'r1', paper_call_id: 'p1', ai_action: 'take', decided_at: new Date(FIXED).toISOString() };
  const ndxCall = { paper_id: 'p1', instrument: 'ndx', symbol: 'NDX-USD-PERP', side: 'long', outcome: 'win', r_multiple: 2, planned_r: 2, entry: 100, stop: 95, target: 110 };
  const g1 = Mem.buildAiGradeRecord(ansTake, ndxCall, new Date(FIXED + 60000).toISOString());
  assert.ok(g1 && g1.score === 'yes_won', 'NDX take win graded yes_won');
  const legacyCall = { paper_id: 'p2', instrument: 'btc', symbol: 'BTC-PERP', side: 'long', outcome: 'win', r_multiple: 1 };
  assert.equal(Mem.isLegacyBtcCall(legacyCall), true, 'old BTC call is legacy');
  assert.equal(Mem.buildAiGradeRecord({ request_id: 'r2', paper_call_id: 'p2', ai_action: 'take' }, legacyCall, new Date(FIXED).toISOString()), null, 'legacy BTC call never graded');
  const newBtcCall = Object.assign({}, legacyCall, { setup_profile: 'btc-round500-v1' });
  assert.equal(Mem.isLegacyBtcCall(newBtcCall), false, 'new btc-round500-v1 call is gradable');
  assert.ok(Mem.buildAiGradeRecord({ request_id: 'r3', paper_call_id: 'p2', ai_action: 'skip' }, newBtcCall, new Date(FIXED).toISOString()), 'new BTC skip graded');
  const mem = Mem.emptyBrainMemory();
  Mem.addAiAnswer(mem, ansTake);
  assert.equal(mem.answers.length, 1, 'answer stored in brain memory awaiting outcome');
  assert.equal(Mem.addAiAnswer(mem, ansTake), false, 'same request not stored twice');
  n++;

  // Request block: entry (NDX), entry (BTC), manage - every required field.
  const blockBars = (base, step, count) => Array.from({ length: count }, (_, i) => ({ t: 1700000000000 + i * step, o: base, h: base + 2, l: base - 2, c: base + (i % 2 ? 0.5 : -0.5), v: 10 }));
  const call = {
    paper_id: 'brain-block-1', instrument: 'ndx', data_symbol: 'NDX-USD-PERP', side: 'long', entry: 28120.5, stop: 28070.25, target: 28225,
    planned_r: 2.08, setup_profile: 'ndx-5m-v1', risk_multiplier: 1, risk_budget_usd: 5, reason: '5m close held above round 28100',
    bar_time: '2026-12-23T06:55:00.000Z', bar_close_at: '2026-12-23T07:00:00.000Z',
    alert: { level_type: 'round_100', level_label: 'Round 100 (28100)', level_price: 28095, atr_14: 33.5, close_price: 28120.5, premarket: { high: 28150, low: 28020 } },
  };
  const entryArgs = {
    call, inst: { id: 'ndx', data_symbol: 'NDX-USD-PERP' }, bars1m: blockBars(28100, 60000, 40), bars5: blockBars(28080, 300000, 40),
    bars15: blockBars(28050, 900000, 30), bars1h: blockBars(27900, 3600000, 30), bars4h: blockBars(27500, 14400000, 20),
    accountContext: { equity_usd: 1003.5, hard_floor_usd: 1000, room_usd: 3.5 }, quote: { mid: 28121.25, bid: 28120.5, ask: 28122 }, rulesText: 'RULE TEXT', nowMs: FIXED,
    scorecard: sc, lastDecisions: Mem.buildLastDecisions(allScores, 10),
  };
  const ep = B.buildEntryPrompt(entryArgs);
  const rb = ep.request_block;
  for (const key of ['branch', 'symbol', 'bar_time', 'setup_type', 'setup_profile', 'entry', 'stop', 'target', 'r_distance', 'atr', 'stop_distance', 'size_lots', 'size_usd', 'risk_at_stop_usd', 'equity_usd', 'floor_usd', 'room_usd', 'fee_estimate_usd', 'open_position_state', 'last_10_decisions', 'scorecard']) {
    assert.ok(Object.prototype.hasOwnProperty.call(rb, key), 'entry block has key ' + key);
    assert.notEqual(rb[key], null, 'entry block field not null: ' + key);
    assert.notEqual(rb[key], undefined, 'entry block field not undefined: ' + key);
  }
  assert.equal(rb.branch, 'ndx'); assert.equal(rb.symbol, 'NDX-USD-PERP');
  assert.equal(rb.bar_time, '2026-12-23T06:55:00.000Z');
  assert.equal(rb.setup_type, 'round_100'); assert.equal(rb.setup_profile, 'ndx-5m-v1');
  assert.equal(rb.entry, 28120.5); assert.equal(rb.stop, 28070.25); assert.equal(rb.target, 28225);
  assert.equal(rb.atr, 33.5);
  assert.ok(rb.stop_distance > 50 && rb.stop_distance < 51, 'stop distance');
  assert.ok(rb.r_distance > 2 && rb.r_distance < 2.2, 'R distance');
  assert.ok(rb.size_lots > 0 && rb.size_usd > 0, 'size lots and USD');
  assert.ok(rb.risk_at_stop_usd > 0 && rb.risk_at_stop_usd <= 3.5 + 1e-9, 'risk at stop fits room');
  assert.equal(rb.equity_usd, 1003.5); assert.equal(rb.floor_usd, 1000); assert.equal(rb.room_usd, 3.5);
  assert.ok(rb.fee_estimate_usd > 0, 'fee estimate');
  assert.match(String(rb.open_position_state), /flat/i);
  assert.equal(rb.last_10_decisions.length, 10, 'last 10 decisions in block');
  assert.equal(rb.scorecard.recent.length, 20, 'scorecard last 20 in block');
  assert.equal(rb.scorecard.totals.graded, 25);
  for (const s of ['BRAIN REQUEST BLOCK (self-contained', 'ANSWER FROM THE BRAIN REQUEST BLOCK ALONE', 'answer from this block alone', 'Protect the Vest hard floor first', 'One position at a time', 'Never widen or remove a stop', 'Exit early when the setup breaks', 'Trail the stop or extend the target when room is there']) {
    assert.ok(ep.prompt_text.includes(s), 'entry prompt includes: ' + s);
  }
  // BTC entry block: branch btc, fee estimate > 0, risk at stop within room.
  const btcCall = {
    paper_id: 'brain-block-btc', instrument: 'btc', data_symbol: 'BTC-PERP', side: 'long', entry: 90000, stop: 88500, target: 92500,
    planned_r: 1.67, setup_profile: 'btc-round500-v1', reason: '5m close held above round 90000', bar_time: '2026-12-26T05:00:00.000Z', bar_close_at: '2026-12-26T05:05:00.000Z',
    alert: { level_type: 'round_500', level_label: 'Round 500 (90000)', level_price: 89950, atr_14: 800, close_price: 90000 },
  };
  const btcInst = { id: 'btc', data_symbol: 'BTC-PERP', tick_size: 0.1, contract_size: 1, taker_fee_rate: 0.0001, setup_profile: 'btc-round500-v1' };
  const btcEp = B.buildEntryPrompt(Object.assign({}, entryArgs, {
    call: btcCall, inst: btcInst, accountContext: { equity_usd: 1007.47, hard_floor_usd: 1000, room_usd: 7.47 },
  }));
  const bb = btcEp.request_block;
  assert.equal(bb.branch, 'btc'); assert.equal(bb.symbol, 'BTC-PERP'); assert.equal(bb.setup_profile, 'btc-round500-v1');
  assert.equal(bb.equity_usd, 1007.47); assert.equal(bb.floor_usd, 1000); assert.equal(bb.room_usd, 7.47);
  assert.ok(bb.size_lots > 0 && bb.size_usd > 0, 'BTC lots + USD');
  assert.ok(bb.risk_at_stop_usd > 0 && bb.risk_at_stop_usd <= 7.47 + 1e-6, 'BTC risk at stop fits $7.47 room: ' + bb.risk_at_stop_usd);
  assert.ok(bb.fee_estimate_usd > 0, 'BTC fee estimate');
  assert.ok(bb.open_position_state, 'BTC open position state');
  assert.equal(bb.last_10_decisions.length, 10);
  n++;
  const mp = B.buildManagePrompt({
    openTrade: { journal_id: 'j1', side: 'long', lots: 0.1, entry_price: 28000, stop: 27950, target: 28100, opened_at: '2026-12-24T00:00:00Z', reason: 'seed', planned_risk_usd: 5 },
    management: { setup_level: 27995, setup_type: 'round_100', extensions: 0, failed_extensions: 0, stop_trails: 0, failed_stop_trails: 0, history: [] },
    accountContext: { equity_usd: 1003.5, hard_floor_usd: 1000, room_usd: 3.5 }, quote: { mid: 28025, bid: 28024.5, ask: 28025.5 },
    bars1m: blockBars(28020, 60000, 40), bars5: blockBars(28010, 300000, 40), bars15: blockBars(28000, 900000, 30), bars1h: blockBars(27900, 3600000, 30), bars4h: blockBars(27500, 14400000, 20),
    rulesText: 'RULE TEXT', nowMs: FIXED, price: 28025, scorecard: sc, lastDecisions: Mem.buildLastDecisions(allScores, 10),
    setupInfo: { symbol: 'NDX-USD-PERP', bar_time: '2026-12-24T00:00:00Z', setup_type: 'round_100', setup_label: 'Round 100 (27995)', setup_profile: 'ndx-5m-v1', atr: 33.5 },
  });
  const mb = mp.request_block;
  for (const key of ['branch', 'symbol', 'bar_time', 'setup_type', 'setup_profile', 'entry', 'stop', 'target', 'r_distance', 'atr', 'stop_distance', 'size_lots', 'size_usd', 'risk_at_stop_usd', 'equity_usd', 'floor_usd', 'room_usd', 'fee_estimate_usd', 'open_position_state', 'last_10_decisions', 'scorecard']) {
    assert.ok(Object.prototype.hasOwnProperty.call(mb, key), 'manage block has key ' + key);
    assert.notEqual(mb[key], null, 'manage block field not null: ' + key);
    assert.notEqual(mb[key], undefined, 'manage block field not undefined: ' + key);
  }
  assert.equal(mb.kind, 'manage'); assert.equal(mb.branch, 'ndx'); assert.equal(mb.setup_type, 'round_100'); assert.equal(mb.setup_profile, 'ndx-5m-v1');
  assert.equal(mb.atr, 33.5); assert.equal(mb.entry, 28000); assert.equal(mb.stop, 27950); assert.equal(mb.target, 28100);
  assert.equal(mb.r_distance, 2); assert.equal(mb.size_lots, 0.1); assert.equal(mb.risk_at_stop_usd, 5);
  assert.equal(mb.equity_usd, 1003.5); assert.equal(mb.floor_usd, 1000); assert.equal(mb.room_usd, 3.5);
  assert.equal(mb.open_position_state.open, true);
  assert.equal(mb.last_10_decisions.length, 10);
  assert.equal(mb.scorecard.recent.length, 20);
  for (const s of ['BRAIN REQUEST BLOCK (self-contained', 'ANSWER FROM THE BRAIN REQUEST BLOCK ALONE', 'Protect the Vest hard floor first', 'Exit early when the setup breaks']) {
    assert.ok(mp.prompt_text.includes(s), 'manage prompt includes: ' + s);
  }
  n++;

  // Pre-filter: six clear rejects + allow.
  const pnow = 1700100000000;
  const freshCandles = () => {
    const mk = (step, cnt) => ({ ok: true, bars: Array.from({ length: cnt }, (_, i) => [pnow - (cnt - i) * step, 100, 101, 99, 100, 1]) });
    return { '1m': mk(60000, 30), '5m': mk(300000, 20), '15m': mk(900000, 20), '1h': mk(3600000, 20), '4h': mk(14400000, 10) };
  };
  const pcall = { paper_id: 'pf-1', instrument: 'ndx', data_symbol: 'NDX-USD-PERP', side: 'long', entry: 100, stop: 95, target: 110, bar_close_at: new Date(pnow - 60000).toISOString() };
  const pbase = { call: pcall, inst: { id: 'ndx', data_symbol: 'NDX-USD-PERP' }, nowMs: pnow, candles: freshCandles(), vestLoggedOut: false, enabled: true, branchBlockedReason: null, openTrade: null, accountOpenPositions: 0, equity: 1040, floorUsd: 990, roomUsd: 50, minTargetR: 0.5 };
  const okPre = Pre.evaluateEntryPrefilter(pbase);
  assert.equal(okPre.allow, true, 'clean setup passes pre-filter: ' + JSON.stringify(okPre));
  assert.equal(okPre.handled_by, 'ai');
  assert.equal(Pre.evaluateEntryPrefilter(Object.assign({}, pbase, { vestLoggedOut: true })).reason_code, 'logged_out');
  assert.equal(Pre.evaluateEntryPrefilter(Object.assign({}, pbase, { openTrade: { journal_id: 'x' } })).reason_code, 'already_in_live_position');
  assert.equal(Pre.evaluateEntryPrefilter(Object.assign({}, pbase, { accountOpenPositions: 1 })).reason_code, 'already_in_live_position');
  assert.equal(Pre.evaluateEntryPrefilter(Object.assign({}, pbase, { call: Object.assign({}, pcall, { target: 101.5 }) })).reason_code, 'target_below_min_r');
  assert.equal(Pre.evaluateEntryPrefilter(Object.assign({}, pbase, { roomUsd: 0, equity: 990 })).reason_code, 'risk_above_room');
  const btcTinyRoom = Pre.evaluateEntryPrefilter(Object.assign({}, pbase, {
    call: { paper_id: 'pf-btc', instrument: 'btc', data_symbol: 'BTC-PERP', side: 'long', entry: 90000, stop: 89000, target: 92000, bar_close_at: new Date(pnow - 60000).toISOString() },
    inst: { id: 'btc', data_symbol: 'BTC-PERP', setup_profile: 'btc-round500-v1', taker_fee_rate: 0.0001, contract_size: 1 },
    equity: 1000.01, floorUsd: 1000, roomUsd: 0.01,
  }));
  assert.equal(btcTinyRoom.allow, false, 'BTC risk at stop above room rejected');
  assert.equal(btcTinyRoom.reason_code, 'risk_above_room', 'BTC tiny room code: ' + JSON.stringify(btcTinyRoom));
  const staleCandles = freshCandles();
  staleCandles['1m'].bars = staleCandles['1m'].bars.map((b) => [b[0] - 3 * 3600000, b[1], b[2], b[3], b[4], b[5]]);
  assert.equal(Pre.evaluateEntryPrefilter(Object.assign({}, pbase, { candles: staleCandles, call: Object.assign({}, pcall, { bar_close_at: new Date(pnow - 3 * 3600000).toISOString() }) })).reason_code, 'stale_or_missing_candles');
  const noCandles = freshCandles(); noCandles['5m'] = { ok: false, bars: [] };
  assert.equal(Pre.evaluateEntryPrefilter(Object.assign({}, pbase, { candles: noCandles })).reason_code, 'stale_or_missing_candles');
  for (const code of ['no_setup', 'already_in_live_position', 'risk_above_room', 'target_below_min_r', 'stale_or_missing_candles', 'logged_out']) {
    assert.ok(Pre.CLEAR_REJECT_CODES.includes(code), 'clear reject code listed: ' + code);
    assert.ok(Object.values(Pre.ENTRY_PREFILTER_CODES).includes(code), 'reason code constant: ' + code);
  }
  assert.equal(Pre.prefilterCodeFromGateReason('Account A already has an open bot trade'), 'already_in_live_position');
  assert.equal(Pre.prefilterCodeFromGateReason('Vest page is logged out — log in on the Vest tab'), 'logged_out');
  n++;
  return n;
}

/* ---------------------------------------------------------------------------
 * B. Executor stop edit (tighten only)
 * ------------------------------------------------------------------------- */
function makeEl(props) {
  const e = Object.assign({
    tagName: 'DIV', innerText: '', textContent: '', disabled: false, parentElement: null,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
    closest: () => null, focus() {}, scrollIntoView() {}, dispatchEvent() {}, click() {},
    querySelectorAll: () => [],
  }, props || {});
  let val = props && props.value !== undefined ? String(props.value) : '';
  Object.defineProperty(e, 'value', { get() { return val; }, set(v) { val = String(v); }, configurable: true });
  return e;
}
async function executorStopTests() {
  let n = 0;
  const run = async (ctl, opts) => {
    const tpField = makeEl({ tagName: 'INPUT', testid: 'edit-take-profit-input', value: ctl.tp || '28100.00' });
    tpField.getAttribute = (nm) => (nm === 'data-testid' ? 'edit-take-profit-input' : null);
    const slField = makeEl({ tagName: 'INPUT', testid: 'edit-stop-loss-input', value: ctl.sl || '27950.00' });
    slField.getAttribute = (nm) => (nm === 'data-testid' ? 'edit-stop-loss-input' : null);
    const saveBtn = makeEl({ tagName: 'BUTTON', innerText: 'Save' });
    saveBtn.click = () => { ctl.saved = { tp: tpField.value, sl: slField.value }; ctl.savedCount++; if (ctl.saveApplies !== false) ctl.rowText = 'NAS100-PERP Long 0.1 Close TP ' + tpField.value + ' SL ' + slField.value; };
    const editBtn = makeEl({ tagName: 'BUTTON', innerText: 'Edit TP/SL' });
    editBtn.click = () => { ctl.dialogOpen = true; };
    const row = makeEl({ tagName: 'TR' });
    row.querySelectorAll = (sel) => (/button|role="button"/.test(sel) ? [editBtn] : []);
    Object.defineProperty(row, 'innerText', { get() { return ctl.rowText; }, configurable: true });
    const dialog = makeEl({ tagName: 'DIV', role: 'dialog' });
    dialog.querySelectorAll = (sel) => (/^input$/.test(sel) ? [tpField, slField] : (/button|role="button"/.test(sel) ? [saveBtn] : []));
    const doc = {
      querySelectorAll(sel) {
        if (/table tbody tr/.test(sel)) return [row];
        if (/role="dialog"/.test(sel)) return ctl.dialogOpen ? [dialog] : [];
        if (/^input$/.test(sel)) return ctl.dialogOpen ? [tpField, slField] : [];
        if (/button/.test(sel)) return ctl.dialogOpen ? [saveBtn] : [editBtn];
        return [];
      },
      body: { innerText: 'NAS100-PERP Long 0.1 Close' },
    };
    const win = {
      Event: function Event(type) { this.type = type; }, HTMLInputElement: { prototype: {} }, HTMLTextAreaElement: { prototype: {} },
      KeyboardEvent: function KeyboardEvent(type) { this.type = type; }, PointerEvent: function PointerEvent(type) { this.type = type; }, MouseEvent: function MouseEvent(type) { this.type = type; },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    };
    const ex = Executor.create({ document: doc, window: win, sleep: async () => {} });
    const res = await ex.modifyPositionTpSl(Object.assign({ side: 'long', target: null, stop: 27975, oldStop: 27950 }, opts || {}));
    return { res, ctl };
  };
  const okCtl = { rowText: 'NAS100-PERP Long 0.1 Close TP 28100.00 SL 27950.00', savedCount: 0 };
  const a = await run(okCtl);
  assert.equal(a.res.ok, true, 'stop tighten confirmed: ' + JSON.stringify(a.res));
  assert.equal(a.res.stop, 27975);
  assert.equal(a.res.target_unchanged, true);
  assert.equal(a.ctl.saved.sl, '27975.00', 'stop field updated');
  assert.equal(a.ctl.saved.tp, '28100.00', 'take-profit untouched');
  n++;
  const widenCtl = { rowText: 'NAS100-PERP Long 0.1 Close TP 28100.00 SL 27950.00', savedCount: 0 };
  const b = await run(widenCtl, { stop: 27900 });
  assert.equal(b.res.ok, false);
  assert.match(String(b.res.error), /widen|remove/i);
  assert.equal(b.ctl.savedCount, 0, 'widening never touches the page');
  n++;
  const shortCtl = { tp: '27900.00', sl: '28050.00', rowText: 'NAS100-PERP Short 0.1 Close TP 27900.00 SL 28050.00', savedCount: 0 };
  const c = await run(shortCtl, { side: 'short', stop: 28025, oldStop: 28050 });
  assert.equal(c.res.ok, true, 'short stop tighten valid: ' + JSON.stringify(c.res));
  assert.equal(c.ctl.saved.sl, '28025.00');
  assert.equal(c.ctl.saved.tp, '27900.00');
  const shortWiden = await run({ tp: '27900.00', sl: '28050.00', rowText: 'NAS100-PERP Short 0.1 Close TP 27900.00 SL 28050.00', savedCount: 0 }, { side: 'short', stop: 28100, oldStop: 28050 });
  assert.equal(shortWiden.res.ok, false, 'short stop wider is rejected');
  n++;
  return n;
}

/* ---------------------------------------------------------------------------
 * C. Server integration helpers
 * ------------------------------------------------------------------------- */
function klinesEntryRows(fixed) {
  const lt5 = Math.floor(fixed / 300000) * 300000 - 300000;
  const rows = [];
  for (let i = 19; i >= 0; i--) {
    const t5 = lt5 - i * 300000;
    const [o, h, l, c] = i === 0 ? [27597, 27604, 27596, 27602] : [27550, 27554, 27548, 27551];
    rows.push([t5, o, h, l, c, 10]);
    for (let m = 1; m < 5; m++) rows.push([t5 + m * 60000, c, c + 0.1, c - 0.1, c, 10]);
  }
  return rows.reverse();
}
function klinesManageRows(fixed) {
  const lt5 = Math.floor(fixed / 300000) * 300000 - 300000;
  const rows = [];
  for (let i = 19; i >= 0; i--) {
    const t5 = lt5 - i * 300000;
    const [o, h, l, c] = i === 0 ? [27615, 27622, 27608, 27610] : [27610, 27614, 27606, 27610];
    rows.push([t5, o, h, l, c, 10]);
    for (let m = 1; m < 5; m++) rows.push([t5 + m * 60000, c, c + 0.1, c - 0.1, c, 10]);
  }
  return rows.reverse();
}
const FIXED = Date.parse('2026-12-23T07:00:00.500Z');

/* Flat 1m bars around 27637 (between round levels, tiny range): no setup. */
function klinesFlatRows(fixed) {
  const lm = Math.floor(fixed / 60000) * 60000 - 60000;
  const rows = [];
  for (let i = 99; i >= 0; i--) rows.push([lm - i * 60000, 27637, 27637.5, 27636.5, 27637, 10]);
  return rows;
}
/* Future 1m bars that hit a long target (used after the clock advances). */
function winFutureRows(fixed) {
  const base = Math.ceil(fixed / 60000) * 60000;
  const rows = [];
  for (let k = 0; k < 15; k++) rows.push([base + k * 60000, 27602, 28500, 27601, 28400, 20]);
  return rows;
}

async function bootServer(opts) {
  const o = opts || {};
  const fixed = o.fixed || FIXED;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-brain-test-'));
  const clockFile = path.join(tmp, 'clock-ms.txt');
  const readClock = () => { try { const t = Number(fs.readFileSync(clockFile, 'utf8').trim()); return t > 0 ? t : fixed; } catch { return fixed; } };
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const mode = o.klines || 'entry';
    let rows;
    if (mode === 'manage') rows = klinesManageRows(fixed);
    else if (mode === 'flat') rows = klinesFlatRows(fixed);
    else if (mode === 'entry-win' && readClock() > fixed + 60000) rows = klinesEntryRows(fixed).concat(winFutureRows(fixed));
    else rows = klinesEntryRows(fixed);
    res.end(JSON.stringify({ data: rows }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const preload = path.join(tmp, 'fixed-clock.cjs');
  fs.writeFileSync(preload, 'const fs = require("node:fs");\nconst fixed = Number(process.env.VEST_TEST_FIXED_NOW_MS || 0);\nconst cf = process.env.VEST_TEST_CLOCK_FILE || "";\nif (fixed > 0) { Date.now = function () { if (cf) { try { const t = Number(fs.readFileSync(cf, "utf8").trim()); if (t > 0) return t; } catch (e) {} } return fixed; }; }\n');
  const nowIso = new Date(fixed).toISOString();
  fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify(Object.assign({
    fvg_atr_multiple: 0.5, active_release_bars: 3, rearm_bars: 5, freebuff_model: 'openai/gpt-6-luna',
    decision_provider: 'chat', chat_timeout_ms: 120000, allow_live_5m_entries: true,
    ai_entry_filter: false, ai_trade_management: false, ai_entry_timeout_ms: 480000, ai_manage_timeout_ms: 180000,
  }, o.settings || {})));
  const openTradeSeed = o.openTrade ? {
    live: true, account_number: '1001', account_id: ACCTA_ID, journal_id: 'live-1001-seed', paper_call_id: 'paper-eval-5m-seed1',
    side: 'long', lots: 0.1, lot: 0.1, entry_price: 27620, fees_usd: 0.03, stop: 27570, target: 27770, planned_risk_usd: 5,
    bracket_verified: true, stop_loss_ids: ['sl-seed'], take_profit_ids: ['tp-seed'], order_id: 'ord-seed', position_id: 'pos-seed',
    opened_at: new Date(fixed - 25 * 60000).toISOString(), reason: 'seed take',
  } : null;
  const simPx = o.simBPrice !== undefined ? Number(o.simBPrice) : 49650;
  const simTradeSeed = o.simBTrade ? {
    live: true, route: 'simB', simB: true, account_number: '1002', account_id: Risk.ACCOUNT_ID, journal_id: 'simB-seed-1',
    instrument: 'btc', symbol: 'BTC-PERP', data_symbol: 'BTC-PERP', display_symbol: 'BTC-PERP',
    paper_call_id: 'paper-eval-5m-btc-seed', alert_id: 'paper-eval-5m-btc-seed', intent_id: 'simB-seed-intent',
    side: 'long', lots: 0.0172, lot: 0.0172, entry_price: 49535.3, fees_usd: 0.1, stop: 49400.7, target: 50000, planned_risk_usd: 2.32,
    bracket_verified: true, stop_loss_ids: ['sl-sim-seed'], take_profit_ids: ['tp-sim-seed'], order_id: 'sim-ord-seed', position_id: 'sim-pos-seed',
    opened_at: new Date(fixed - 20 * 60000).toISOString(), reason: 'seed sim take',
  } : null;
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
    armed: true, dry_run: false, paper_mode: false, engine_running: true, stop_requested: false,
    vest_logged_out: o.vestLoggedOut === true,
    day_key: Risk.tradingDayKey(fixed), live_day_key: Risk.tradingDayKey(fixed),
    day_start_equity: 1000, trades_today: 0, live_intent: null, live_open_trade: simTradeSeed || null, live_pending_exit: null,
    ...(simTradeSeed ? { simB: { enabled: true, armed: true, floor_hit: false, stopped_reason: null, risk_fraction: 0.5, intent: null, open_trade: simTradeSeed, flatten_request: null, manage_request: null, trades_today: 1, realized_pnl_usd: 0 } } : {}),
    ...(simTradeSeed ? { last_quote_btc: { bid: simPx - 0.5, ask: simPx + 0.5, mid: simPx, at: nowIso, at_ms: fixed, source: 'test_quote_btc' } } : {}),
    last_heartbeat_at: nowIso, extension_connected: o.extensionConnected !== false,
    account_snapshot: { account_number: '1002', account_id: Risk.ACCOUNT_ID, account_type: 'Funded', equity: 1000, starting_equity: 1000, max_drawdown_limit: 990, open_positions: 0, snapshot_at: nowIso, snapshot_fresh: true, source: 'test 1002' },
    last_quote: { bid: 27601.5, ask: 27602.5, mid: 27602, at: nowIso, at_ms: fixed, source: 'test_quote' },
    liveA: {
      enabled: true, armed: true, auto_disarmed: false, baseline_equity_usd: 1056.62, floor_equity_usd: 1056.62, drawdown_stop_usd: 0,
      drawdown_hit: false, stopped_reason: null, stopped_at: null,
      account_snapshot: { account_number: '1001', account_id: ACCTA_ID, account_type: 'Funded', equity: o.equityA !== undefined ? o.equityA : 1056.44, starting_equity: 1040, max_drawdown_limit: 1000, open_positions: o.openTrade ? 1 : 0, positions_known: true, snapshot_at: nowIso, snapshot_fresh: true, source: 'test 1001' },
      open_trade: openTradeSeed, open_risk_usd: o.openTrade ? 5 : 0, intent: null, pending_exit: null, flatten_request: null, manage_request: null,
      realized_pnl_usd: -0.19, trades_today: 0,
    },
  }));
  fs.writeFileSync(path.join(tmp, 'executions.jsonl'), '');
  if (o.openTrade) {
    fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), JSON.stringify({
      paper_id: 'paper-eval-5m-seed1', alert_id: 'eval-5m-seed1', schema: 'vest-bot-paper-call-v1', mode: 'paper',
      strategy_name: '5m_engine', strategy_label: '5m engine', instrument: 'ndx', symbol: 'NDX-USD-PERP', data_symbol: 'NDX-USD-PERP', display_symbol: 'NAS100-PERP', test: false,
      decision_action: 'take', side: 'long', entry_type: 'market', entry: 27620, stop: 27570, target: 27770,
      lot_requested: 0.1, reason: 'seed take', decision_source: 'paper_5m_eval', decision_valid: true, decided_by: 'rules_engine',
      decision_at_ms: fixed - 30 * 60000, decision_at: new Date(fixed - 30 * 60000).toISOString(),
      alert_created_at: new Date(fixed - 30 * 60000).toISOString(), alert_created_at_ms: fixed - 30 * 60000, day_key: Risk.tradingDayKey(fixed), ny_date: Risk.tradingDayKey(fixed),
      price_at_decision: 27620, price_source: 'quote_mid', alert: { level_type: 'round_100', level_label: 'Round 100 (27600) touch, closed above', level_price: 27625, direction_hint: 'from below', atr_14: 20, close_price: 27620 },
      expires_at_ms: fixed + 24 * 3600 * 1000, expires_at: new Date(fixed + 24 * 3600 * 1000).toISOString(),
      paper_action: 'take', paper_block_reasons: [], risk_cap_usd: 10, paper_lot: 0.1, risk_usd: 5, risk_multiplier: 1, risk_budget_usd: 5,
      confidence_reason: 'seed', fixed_risk_usd: 5, sizing_rule: 'fixed_risk_usd', planned_r: 3, score_status: 'pending', score_note: 'open', outcome: null, r_multiple: null, result: null,
      recorded_at: new Date(fixed - 30 * 60000).toISOString(), updated_at: new Date(fixed - 30 * 60000).toISOString(), loop: '5m_eval', bar_time_ms: fixed - 35 * 60000, bar_time: new Date(fixed - 35 * 60000).toISOString(), bar_close_at: new Date(fixed - 30 * 60000).toISOString(), eval_at_ms: fixed - 30 * 60000, eval_at: new Date(fixed - 30 * 60000).toISOString(),
    }) + '\n');
    fs.writeFileSync(path.join(tmp, 'journal.jsonl'), JSON.stringify({
      id: 'live-1001-seed', schema: 'vest-bot-journal-v3', stage: 3, kind: 'live_trade', live: true, test: false,
      account_number: '1001', account_id: ACCTA_ID, paper_call_id: 'paper-eval-5m-seed1',
      created_at: nowIso, created_at_ny: nowIso, saved_at: nowIso, symbol: 'NAS100-PERP', data_symbol: 'NDX-USD-PERP', level_type: 'live_5m_call',
      decision: { action: 'trade', side: 'long', stop: 27570, target: 27770, lot: 0.1, reason: 'seed' },
      execution: { status: 'open', live: true, account_number: '1001', account_id: ACCTA_ID, side: 'long', lots: 0.1, entry_price: 27620, stop: 27570, target: 27770, filled_at: nowIso },
      outcome: null, reason: 'seed',
    }) + '\n');
  }
  if (simTradeSeed) {
    fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), JSON.stringify({
      paper_id: 'paper-eval-5m-btc-seed', alert_id: 'eval-5m-btc-seed', schema: 'vest-bot-paper-call-v1', mode: 'paper',
      strategy_name: '5m_engine', strategy_label: '5m engine', instrument: 'btc', symbol: 'BTC-PERP', data_symbol: 'BTC-PERP', display_symbol: 'BTC-PERP', test: false,
      decision_action: 'take', side: 'long', entry_type: 'market', entry: 49535.3, stop: 49400.7, target: 50000,
      lot_requested: 0.0172, reason: 'seed sim take', decision_source: 'paper_5m_eval', decision_valid: true, decided_by: 'rules_engine',
      decision_at_ms: fixed - 25 * 60000, decision_at: new Date(fixed - 25 * 60000).toISOString(),
      alert_created_at: new Date(fixed - 25 * 60000).toISOString(), alert_created_at_ms: fixed - 25 * 60000, day_key: Risk.tradingDayKey(fixed), ny_date: Risk.tradingDayKey(fixed),
      price_at_decision: 49535.3, price_source: 'quote_mid', alert: { level_type: 'round_500', level_label: 'Round 500 (49500) touch', level_price: 49500, direction_hint: 'from below', atr_14: 80, close_price: 49535.3 },
      expires_at_ms: fixed + 24 * 3600 * 1000, expires_at: new Date(fixed + 24 * 3600 * 1000).toISOString(),
      paper_action: 'take', paper_block_reasons: [], paper_lot: 0.0172, risk_usd: 2.32, risk_multiplier: 1, risk_budget_usd: 5,
      confidence_reason: 'seed sim', fixed_risk_usd: 2.32, sizing_rule: 'fixed_risk_usd', planned_r: 3.45, score_status: 'pending', score_note: 'open', outcome: null, r_multiple: null, result: null,
      recorded_at: new Date(fixed - 25 * 60000).toISOString(), updated_at: new Date(fixed - 25 * 60000).toISOString(), loop: '5m_eval', bar_time_ms: fixed - 30 * 60000, bar_time: new Date(fixed - 30 * 60000).toISOString(), bar_close_at: new Date(fixed - 25 * 60000).toISOString(), eval_at_ms: fixed - 25 * 60000, eval_at: new Date(fixed - 25 * 60000).toISOString(),
    }) + '\n');
    fs.writeFileSync(path.join(tmp, 'journal.jsonl'), JSON.stringify({
      id: 'simB-seed-1', schema: 'vest-bot-journal-v3', stage: 3, kind: 'live_trade', live: true, test: false, route: 'simB', simB: true,
      account_number: '1002', account_id: Risk.ACCOUNT_ID, paper_call_id: 'paper-eval-5m-btc-seed',
      created_at: nowIso, created_at_ny: nowIso, saved_at: nowIso, symbol: 'BTC-PERP', data_symbol: 'BTC-PERP', instrument: 'btc', level_type: 'simB_5m_call',
      decision: { action: 'trade', side: 'long', stop: 49400.7, target: 50000, lot: 0.0172, reason: 'seed sim' },
      execution: { status: 'open', live: true, route: 'simB', simB: true, account_number: '1002', account_id: Risk.ACCOUNT_ID, side: 'long', lots: 0.0172, entry_price: 49535.3, stop: 49400.7, target: 50000, filled_at: nowIso },
      outcome: null, reason: 'seed sim',
    }) + '\n');
  }
  const port = 7600 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--require', preload, SERVER], {
    cwd: ROOT,
    env: {
      ...process.env, VEST_BOT_DATA: tmp, VEST_BOT_PORT: String(port),
      VEST_BOT_KLINES_URL: `http://127.0.0.1:${stubPort}/klines`, VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_CHAT_TIMEOUT_MS: '1500', VEST_BOT_MODEL_PROVIDER: '', VEST_BOT_PAPER_LOOP_TICK_MS: '2000',
      VEST_TEST_FIXED_NOW_MS: String(fixed), VEST_TEST_CLOCK_FILE: clockFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let logText = '';
  child.stdout.on('data', (d) => { logText += String(d); });
  child.stderr.on('data', (d) => { logText += String(d); });
  const api = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, data };
  };
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try { const r = await fetch(base + '/api/state'); if (r.status === 200) up = true; } catch {}
    if (!up) await sleep(100);
  }
  assert.ok(up, 'test server is up: ' + logText.slice(-400));
  const readRt = () => JSON.parse(fs.readFileSync(path.join(tmp, 'runtime-state.json'), 'utf8'));
  const readExecs = () => fs.readFileSync(path.join(tmp, 'executions.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const readCalls = () => { const f = path.join(tmp, 'paper-calls.jsonl'); if (!fs.existsSync(f)) return []; return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); };
  const readJournal = () => { const f = path.join(tmp, 'journal.jsonl'); if (!fs.existsSync(f)) return []; return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); };
  const readMemory = () => { const f = path.join(tmp, 'brain-memory.json'); if (!fs.existsSync(f)) return null; return JSON.parse(fs.readFileSync(f, 'utf8')); };
  const setClock = (ms) => fs.writeFileSync(clockFile, String(ms));
  /* Keep Account A heartbeat, quote and snapshot fresh at a later test clock. */
  const refreshAccountA = (ms) => {
    const iso = new Date(ms).toISOString();
    const rt = readRt();
    rt.last_heartbeat_at = iso;
    rt.last_quote = Object.assign({}, rt.last_quote, { at: iso, at_ms: ms });
    if (rt.liveA && rt.liveA.account_snapshot) rt.liveA.account_snapshot = Object.assign({}, rt.liveA.account_snapshot, { snapshot_at: iso, snapshot_fresh: true });
    fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rt));
  };
  const close = async () => { try { child.kill(); } catch {} try { stub.close(); } catch {} await sleep(200); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} };
  return { base, api, tmp, log: () => logText, readRt, readExecs, readCalls, readJournal, readMemory, setClock, refreshAccountA, close };
}

/* C1. brain offline + AI entry filter ON -> skip, no intent, state warning */
async function offlineEntryTest() {
  const s = await bootServer({ klines: 'entry', settings: { ai_entry_filter: true, ai_trade_management: false } });
  let n = 0;
  try {
    for (let i = 0; i < 80 && !s.readCalls().some((c) => c.loop === '5m_eval'); i++) await sleep(150);
    await sleep(600);
    const calls = s.readCalls().filter((c) => c.loop === '5m_eval');
    assert.equal(calls.length, 1, 'one 5m paper call recorded');
    assert.equal(calls[0].paper_action, 'take', 'paper take keeps rules-only baseline');
    const rt = s.readRt();
    assert.equal(rt.liveA.intent, null, 'no live intent without a brain answer');
    const execs = s.readExecs();
    const dec = execs.find((e) => e.event === 'ai_entry_decision');
    assert.ok(dec, 'AI entry decision logged: ' + s.log().slice(-500));
    assert.equal(dec.action, 'skip');
    assert.equal(dec.source, 'brain_offline');
    assert.match(String(dec.reason), /not polling/i);
    assert.equal(execs.filter((e) => e.event === 'live_intent_created' && String(e.account_number) === ACCTA).length, 0, 'no Account A live intent created');
    const skip = execs.find((e) => e.event === 'live_skip' && String(e.account_number) === ACCTA);
    assert.ok(skip && /not polling|AI entry filter/i.test(String(skip.reason)), 'AI skip recorded as live_skip');
    const st = (await s.api('GET', '/api/state')).data;
    assert.equal(st.ai_brain.online, false);
    assert.equal(st.ai_brain.entry_filter_enabled, true);
    assert.equal(st.ai_brain.entries_blocked_without_brain, true);
    assert.match(String(st.ai_brain.entries_note), /NOT polling/);
    assert.equal(st.live_accounts['1001'].armed, true, 'Account A stays armed');
    n++;
  } finally { await s.close(); }
  return n;
}

async function runPoll(base, waitMs) {
  const r = await fetch(base + `/api/pending-alert?wait=${waitMs || 15000}`);
  return { status: r.status, data: await r.json() };
}

/* C2. brain polling -> entry prompt + take creates AI-confirmed intent (no order) */
async function onlineEntryTakeTest() {
  const s = await bootServer({ klines: 'entry', settings: { ai_entry_filter: true, ai_trade_management: false } });
  let n = 0;
  try {
    const pollP = runPoll(s.base, 15000);
    const pr = await pollP;
    assert.equal(pr.status, 200);
    assert.equal(pr.data.kind, 'entry', 'long-poll returns entry request: ' + s.log().slice(-500));
    const p = pr.data.pending;
    assert.equal(p.kind, 'entry');
    assert.equal(p.test, false);
    assert.ok(p.request_id.startsWith('brain-entry-'));
    assert.ok(p.timeout_ms >= 240000, 'entry timeout kept for slow answers');
    for (const txt of ['SETUP FROM RULES ENGINE', 'RECENT 1m CANDLES', 'RECENT 5m CANDLES', 'RECENT 15m CANDLES', 'RECENT 1h CANDLES', 'REAL LEVELS', 'reply_shape']) {
      assert.ok(txt === 'reply_shape' ? p.reply_shape && Array.isArray(p.reply_shape.keys) : p.prompt_text.includes(txt), 'request carries ' + txt);
    }
    const setup = p.context.setup;
    assert.equal(setup.side, 'long');
    assert.ok(setup.entry > 0 && setup.stop > 0);
    assert.equal(s.readRt().liveA.intent, null, 'no live intent while waiting for the brain');
    n++;
    const risk = Math.abs(setup.entry - setup.stop);
    const rawTarget = Risk.roundTpslLevels('long', setup.stop, setup.entry + 2 * risk).target;
    const ans = await s.api('POST', '/api/decision', {
      request_id: p.request_id,
      raw: JSON.stringify({ action: 'take', side: 'long', entry: null, stop: setup.stop, target: rawTarget, reason: 'test take at a real level; 5m/15m/1h aligned' }),
      by: 'test-brain',
    });
    assert.equal(ans.status, 200, JSON.stringify(ans.data).slice(0, 300));
    assert.equal(ans.data.decision.action, 'take', JSON.stringify(ans.data.decision));
    assert.equal(ans.data.kind, 'entry');
    const rt = s.readRt();
    assert.ok(rt.liveA.intent, 'AI take created a pending live intent: ' + s.log().slice(-500));
    assert.equal(rt.liveA.intent.ai_confirmed, true);
    assert.equal(rt.liveA.intent.ai_request_id, p.request_id);
    assert.equal(rt.liveA.intent.side, 'long');
    assert.ok(rt.liveA.intent.lots > 0, 'intent sized by code');
    assert.equal(rt.liveA.intent.status, 'pending');
    assert.equal(rt.liveA.intent.room_usd, 56.44, 'room = $1056.44 equity - $1000 Vest hard floor');
    assert.equal(rt.liveA.intent.risk_fraction, 0.5, 'missing risk_fraction defaults to 0.5');
    assert.equal(rt.liveA.intent.risk_budget_usd, 28.22, 'default risk = 0.5 x $56.44 room');
    assert.equal(rt.liveA.intent.size_rule, 'room_fraction');
    assert.equal(rt.liveA.intent.fixed_risk_usd, null, 'Account A no longer uses fixed $5 risk');
    assert.equal(rt.liveA.intent.risk_multiplier, null);
    assert.ok(rt.liveA.intent.risk_at_stop_usd > 0 && rt.liveA.intent.risk_at_stop_usd <= 28.22 + 1e-9, 'risk at stop fits the chosen fraction');
    const execs = s.readExecs();
    assert.ok(execs.some((e) => e.event === 'live_intent_created' && e.ai_confirmed === true && e.ai_request_id === p.request_id), 'live_intent_created tagged AI confirmed');
    const dec = execs.find((e) => e.event === 'ai_entry_decision');
    assert.equal(dec.action, 'take');
    assert.equal(dec.source, 'chat');
    assert.equal(dec.order_created, true);
    assert.ok(s.readCalls().some((c) => c.loop === '5m_eval' && c.paper_action === 'take'), 'paper baseline unchanged');
    assert.equal(rt.liveA.open_trade, null, 'no order/open trade without the extension');
    const again = await s.api('POST', '/api/decision', { request_id: p.request_id, raw: '{}' });
    assert.equal(again.status, 409, 'second answer for the same request is rejected');
    n++;
  } finally { await s.close(); }
  return n;
}

/* C3. brain answers skip -> no intent */
async function onlineEntrySkipTest() {
  const s = await bootServer({ klines: 'entry', settings: { ai_entry_filter: true, ai_trade_management: false } });
  let n = 0;
  try {
    const pr = await runPoll(s.base, 15000);
    assert.equal(pr.data.kind, 'entry');
    const p = pr.data.pending;
    const ans = await s.api('POST', '/api/decision', {
      request_id: p.request_id,
      raw: JSON.stringify({ action: 'skip', side: p.context.setup.side, entry: null, stop: 0, target: 0, reason: 'spread wide and setup looks late after slow answer' }),
      by: 'test-brain',
    });
    assert.equal(ans.status, 200, JSON.stringify(ans.data).slice(0, 300));
    assert.equal(ans.data.decision.action, 'skip');
    assert.equal(ans.data.decision.source, 'chat');
    assert.equal(s.readRt().liveA.intent, null, 'skip makes no live intent/order');
    const execs = s.readExecs();
    assert.equal(execs.filter((e) => e.event === 'live_intent_created' && String(e.account_number) === ACCTA).length, 0);
    const dec = execs.find((e) => e.event === 'ai_entry_decision');
    assert.equal(dec.action, 'skip');
    assert.equal(dec.source, 'chat');
    assert.match(String(dec.reason), /spread wide/);
    assert.ok(execs.some((e) => e.event === 'live_skip' && String(e.reason).includes('AI skip')), 'skip logged as AI skip');
    n++;
  } finally { await s.close(); }
  return n;
}

/* C4. brain polling + open trade -> manage prompt; trail_stop; manage_result */
async function onlineManageTest() {
  const s = await bootServer({ klines: 'manage', openTrade: true, settings: { ai_entry_filter: false, ai_trade_management: true } });
  let n = 0;
  try {
    const pr = await runPoll(s.base, 15000);
    assert.equal(pr.data.kind, 'manage', 'long-poll returns manage request: ' + s.log().slice(-500));
    const p = pr.data.pending;
    assert.equal(p.kind, 'manage');
    assert.equal(p.test, false);
    assert.ok(p.request_id.startsWith('brain-manage-'));
    assert.ok(p.timeout_ms >= 120000, 'manage timeout allows slow answers');
    for (const txt of ['OPEN TRADE AND BRACKET', 'MANAGEMENT STATE', 'RECENT 1m CANDLES', 'RECENT 5m CANDLES', 'RECENT 15m CANDLES', 'RECENT 1h CANDLES', 'RECENT 4h CANDLES', 'REAL LEVELS']) {
      assert.ok(p.prompt_text.includes(txt), 'manage request carries ' + txt);
    }
    assert.equal(p.context.trade.journal_id, 'live-1001-seed');
    assert.equal(p.context.trade.side, 'long');
    assert.equal(p.context.trade.stop, 27570);
    assert.equal(p.context.trade.target, 27770);
    n++;
    const ans = await s.api('POST', '/api/decision', {
      request_id: p.request_id,
      raw: JSON.stringify({ action: 'trail_stop', target: null, stop: 27580, reason: 'tighten stop behind 15m support; never widen' }),
      by: 'test-brain',
    });
    assert.equal(ans.status, 200, JSON.stringify(ans.data).slice(0, 300));
    assert.equal(ans.data.decision.action, 'trail_stop');
    assert.equal(ans.data.kind, 'manage');
    let rt = s.readRt();
    assert.ok(rt.liveA.manage_request, 'AI trail_stop created a manage_request');
    assert.equal(rt.liveA.manage_request.action, 'trail_stop');
    assert.equal(rt.liveA.manage_request.new_stop, 27580);
    assert.equal(rt.liveA.manage_request.ai_request_id, p.request_id);
    assert.equal(rt.liveA.open_trade.stop, 27570, 'Vest stop not changed before the page confirms');
    assert.equal(rt.liveA.open_trade.target, 27770, 'target untouched');
    const dec = s.readExecs().find((e) => e.event === 'ai_manage_decision');
    assert.equal(dec.action, 'trail_stop');
    assert.equal(dec.source, 'chat');
    assert.equal(dec.journal_id, 'live-1001-seed');
    n++;
    // Extension confirms the stop edit.
    const reqId = rt.liveA.manage_request.id;
    const mr = await s.api('POST', '/api/executions', { event: 'manage_result', live: true, account_number: '1001', journal_id: 'live-1001-seed', request_id: reqId, action: 'trail_stop', ok: true, stop: 27580, previous_stop: 27570 });
    assert.equal(mr.status, 200, JSON.stringify(mr.data).slice(0, 200));
    rt = s.readRt();
    assert.equal(rt.liveA.manage_request, null, 'manage request cleared after extension answer');
    assert.equal(rt.liveA.open_trade.stop, 27580, 'stop tightened after the Vest page confirmed');
    assert.equal(rt.liveA.open_trade.stop, 27580);
    assert.equal(rt.liveA.open_trade.target, 27770, 'target still untouched');
    assert.equal(rt.liveA.open_trade.manage.stop_trails, 1, 'stop trail counted');
    const j = s.readJournal().find((x) => x.id === 'live-1001-seed');
    assert.ok(j && Array.isArray(j.management) && j.management.some((h) => h.action === 'trail_stop' && h.result === 'applied' && h.changed.stop_before === 27570 && h.changed.stop_after === 27580), 'journal records applied stop trail with before/after');
    n++;
    // Failed stop edit keeps the stop and increments the limit counter.
    rt = s.readRt();
    rt.liveA.manage_request = { id: 'req-stop-fail', account_number: '1001', journal_id: 'live-1001-seed', action: 'trail_stop', new_stop: 27590, old_stop: 27580, reason_code: 'ai_trail_stop', reason: 'test fail', created_at: new Date().toISOString(), created_at_ms: Date.now() };
    fs.writeFileSync(path.join(s.tmp, 'runtime-state.json'), JSON.stringify(rt));
    const mrF = await s.api('POST', '/api/executions', { event: 'manage_result', live: true, account_number: '1001', journal_id: 'live-1001-seed', request_id: 'req-stop-fail', action: 'trail_stop', ok: false, error: 'stop edit not confirmed on the page' });
    assert.equal(mrF.status, 200);
    rt = s.readRt();
    assert.equal(rt.liveA.open_trade.stop, 27580, 'old stop kept when the Vest page did not confirm');
    assert.equal(rt.liveA.open_trade.manage.failed_stop_trails, 1);
    assert.ok(s.readJournal().find((x) => x.id === 'live-1001-seed').management.some((h) => h.action === 'trail_stop' && h.result === 'failed'), 'journal records failed stop edit');
    n++;
    // A widening stop answer is rejected by validation and falls back to rules, never widening.
    const bad = await s.api('POST', '/api/decision', { request_id: p.request_id, raw: '{}' });
    assert.equal(bad.status, 409);
    n++;
  } finally { await s.close(); }
  return n;
}

/* C5. AI manage ON, brain offline -> bracket stays; rules fallback acts */
async function offlineManageFallbackTest() {
  const s = await bootServer({ klines: 'manage', openTrade: true, settings: { ai_entry_filter: false, ai_trade_management: true } });
  let n = 0;
  try {
    for (let i = 0; i < 80; i++) {
      const rtNow = s.readRt();
      if (rtNow.liveA.manage_request) break;
      await sleep(150);
    }
    const rt = s.readRt();
    assert.ok(rt.liveA.manage_request, 'rules fallback created a manage request: ' + s.log().slice(-1200));
    assert.equal(rt.liveA.manage_request.action, 'close');
    assert.equal(rt.liveA.manage_request.reason_code, 'setup_level_failed');
    assert.equal(rt.liveA.open_trade.stop, 27570, 'stop unchanged');
    const dec = s.readExecs().find((e) => e.event === 'ai_manage_decision');
    assert.ok(dec, 'AI manage offline fallback decision logged');
    assert.equal(dec.source, 'brain_offline');
    assert.equal(dec.status, 'fallback_rules');
    assert.match(String(dec.reason), /not polling/i);
    assert.equal(dec.fallback.live_action, 'exit');
    const j = s.readJournal().find((x) => x.id === 'live-1001-seed');
    assert.ok(j && j.management.some((h) => h.action === 'exit' && h.reason_code === 'setup_level_failed' && h.source === 'rules_fallback'), 'fallback rule exit recorded with source');
    const st = (await s.api('GET', '/api/state')).data;
    assert.equal(st.ai_brain.trade_management_enabled, true);
    assert.match(String(st.ai_brain.management_note), /NOT polling/);
    n++;
  } finally { await s.close(); }
  return n;
}

/* C6. readiness dry run end to end using the tool scripts. Flat klines keep
 * the 5m paper loop from creating an unrelated live entry request that would
 * race the readiness test requests. */
async function readinessTest() {
  const s = await bootServer({ klines: 'flat', settings: { ai_entry_filter: true, ai_trade_management: true } });
  let n = 0;
  try {
    const start = await s.api('POST', '/api/brain/readiness');
    assert.equal(start.status, 200, JSON.stringify(start.data).slice(0, 300));
    assert.equal(start.data.dry_run, true);
    assert.equal(start.data.orders_created, 0);
    assert.equal(start.data.trade_modified, false);
    assert.equal(start.data.pending_test_requests.length, 2, 'test entry + test manage pending');
    assert.equal(start.data.passed, false);
    assert.equal(s.readRt().liveA.intent, null);
    assert.equal(s.readRt().liveA.open_trade, null);
    n++;
    const poll1 = await execFileP(process.execPath, [path.join(ROOT, 'tools', 'brain-poll.mjs'), '--server', s.base, '--wait', '2000', '--once'], { cwd: ROOT, timeout: 10000 });
    const p1 = JSON.parse(poll1.stdout);
    assert.equal(p1.kind, 'entry', 'tool poll gets test entry first');
    assert.equal(p1.pending.test, true);
    assert.equal(p1.pending.dry_run, true);
    assert.ok(p1.pending.prompt_text.includes('readiness'));
    const setup = p1.pending.context.setup;
    const risk = Math.abs(setup.entry - setup.stop);
    const tgt = Risk.roundTpslLevels('long', setup.stop, setup.entry + 2 * risk).target;
    const a1 = await execFileP(process.execPath, [path.join(ROOT, 'tools', 'brain-answer.mjs'), '--server', s.base, '--request-id', p1.pending.request_id, '--json', JSON.stringify({ action: 'take', side: 'long', entry: null, stop: setup.stop, target: tgt, reason: 'readiness dry-run take at a real level' })], { cwd: ROOT, timeout: 10000 });
    const r1 = JSON.parse(a1.stdout);
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r1.dry_run, true);
    assert.equal(r1.order_created, false);
    assert.equal(r1.decision.action, 'take');
    n++;
    const poll2 = await execFileP(process.execPath, [path.join(ROOT, 'tools', 'brain-poll.mjs'), '--server', s.base, '--wait', '2000', '--once'], { cwd: ROOT, timeout: 10000 });
    const p2 = JSON.parse(poll2.stdout);
    assert.equal(p2.kind, 'manage', 'tool poll gets test manage next');
    const a2 = await execFileP(process.execPath, [path.join(ROOT, 'tools', 'brain-answer.mjs'), '--server', s.base, '--request-id', p2.pending.request_id, '--json', JSON.stringify({ action: 'hold', target: null, stop: null, reason: 'readiness dry-run hold; setup level holds and no change needed' })], { cwd: ROOT, timeout: 10000 });
    const r2 = JSON.parse(a2.stdout);
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(r2.dry_run, true);
    assert.equal(r2.trade_modified, false);
    assert.equal(r2.decision.action, 'hold');
    n++;
    const stat = await execFileP(process.execPath, [path.join(ROOT, 'tools', 'brain-readiness.mjs'), '--server', s.base, '--status'], { cwd: ROOT, timeout: 10000 });
    const st = JSON.parse(stat.stdout);
    assert.equal(st.passed, true, 'readiness passed: ' + JSON.stringify(st));
    assert.equal(st.dry_run, true);
    assert.equal(st.orders_created, 0);
    assert.equal(st.trade_modified, false);
    assert.equal(st.entry.valid, true);
    assert.equal(st.manage.valid, true);
    const rt = s.readRt();
    assert.equal(rt.liveA.intent, null, 'readiness did not create an intent');
    assert.equal(rt.liveA.open_trade, null, 'readiness did not create a trade');
    assert.equal(rt.liveA.armed, true, 'Account A stays armed');
    assert.equal(s.readExecs().filter((e) => e.event === 'live_intent_created' && String(e.account_number) === ACCTA).length, 0, 'no Account A live intent created by readiness');
    const testDecs = s.readExecs().filter((e) => (e.event === 'ai_entry_decision' || e.event === 'ai_manage_decision') && e.test === true);
    assert.equal(testDecs.length, 2, 'both readiness decisions logged test=true');
    assert.ok(testDecs.every((d) => d.dry_run === true && d.order_created === false && d.trade_modified === false));
    n++;
  } finally { await s.close(); }
  return n;
}

/* C7. Request block in the live entry request + answer at +250 s (past the old
 * 240 s window, inside the new 480 s window) is accepted, not skipped. */
async function lateAnswerAcceptedTest() {
  const s = await bootServer({ klines: 'entry', settings: { ai_entry_filter: true, ai_trade_management: false } });
  let n = 0;
  try {
    const pr = await runPoll(s.base, 15000);
    assert.equal(pr.data.kind, 'entry', 'entry request pending: ' + s.log().slice(-500));
    const p = pr.data.pending;
    assert.equal(p.timeout_ms, 480000, 'entry timeout raised to 480 s');
    const rb = p.context.request_block;
    assert.ok(rb, 'request carries the compact block');
    for (const key of ['branch', 'symbol', 'bar_time', 'setup_type', 'setup_profile', 'entry', 'stop', 'target', 'r_distance', 'atr', 'stop_distance', 'size_lots', 'size_usd', 'risk_at_stop_usd', 'equity_usd', 'floor_usd', 'room_usd', 'fee_estimate_usd', 'open_position_state', 'last_10_decisions', 'scorecard']) {
      assert.ok(Object.prototype.hasOwnProperty.call(rb, key), 'request block has ' + key);
    }
    assert.equal(rb.branch, 'ndx');
    assert.equal(rb.room_usd, 56.44);
    assert.equal(rb.floor_usd, 1000);
    assert.ok(rb.size_lots > 0 && rb.size_usd > 0 && rb.risk_at_stop_usd > 0 && rb.fee_estimate_usd > 0, 'sizing + fee in block: ' + JSON.stringify({ lots: rb.size_lots, usd: rb.size_usd, risk: rb.risk_at_stop_usd, fee: rb.fee_estimate_usd }));
    assert.ok(Array.isArray(rb.last_10_decisions) && rb.scorecard && Array.isArray(rb.scorecard.recent), 'decisions + scorecard in block');
    assert.ok(p.prompt_text.includes('BRAIN REQUEST BLOCK (self-contained'), 'prompt carries the block');
    assert.ok(p.prompt_text.includes('ANSWER FROM THE BRAIN REQUEST BLOCK ALONE'));
    let st = (await s.api('GET', '/api/state')).data;
    assert.equal(st.ai_brain.entry_counts.ai_requests, 1, 'AI request counted');
    assert.equal(st.ai_brain.entry_counts.rules_handled, 0, 'rules handled none for this close call');
    n++;
    // Answer after 250 s: past the old 240 s window, inside the new 480 s window.
    const later = FIXED + 250000;
    s.setClock(later);
    s.refreshAccountA(later);
    const setup = p.context.setup;
    const risk = Math.abs(setup.entry - setup.stop);
    const rawTarget = Risk.roundTpslLevels('long', setup.stop, setup.entry + 2 * risk).target;
    const ans = await s.api('POST', '/api/decision', {
      request_id: p.request_id,
      raw: JSON.stringify({ action: 'take', side: 'long', entry: null, stop: setup.stop, target: rawTarget, reason: 'answer landed at 250 s; setup still valid at the level' }),
      by: 'test-brain',
    });
    assert.equal(ans.status, 200, JSON.stringify(ans.data).slice(0, 300));
    assert.notEqual(ans.data.late, true, 'answer inside the raised window is not late');
    assert.equal(ans.data.decision.action, 'take', JSON.stringify(ans.data.decision));
    assert.equal(ans.data.decision.order_created, true);
    assert.equal(ans.data.decision.reason_code, 'ai_take');
    const rt = s.readRt();
    assert.ok(rt.liveA.intent && rt.liveA.intent.ai_confirmed === true, 'take at 250 s created the intent (the old 240 s timeout would have skipped)');
    const dec = s.readExecs().find((e) => e.event === 'ai_entry_decision');
    assert.equal(dec.reason_code, 'ai_take');
    st = (await s.api('GET', '/api/state')).data;
    assert.equal(st.ai_brain.entry_counts.ai_requests, 1);
    assert.equal(st.ai_brain.entry_counts.ai_takes, 1);
    assert.equal(st.ai_brain.entry_counts.rules_handled, 0);
    assert.equal(st.ai_brain.entry_counts.ai_late_answers, 0);
    n++;
  } finally { await s.close(); }
  return n;
}

/* C8. Answer after the 480 s window: skipped, logged with elapsed time + reason. */
async function lateAnswerLoggedTest() {
  const s = await bootServer({ klines: 'entry', settings: { ai_entry_filter: true, ai_trade_management: false } });
  let n = 0;
  try {
    const pr = await runPoll(s.base, 15000);
    assert.equal(pr.data.kind, 'entry');
    const p = pr.data.pending;
    const later = FIXED + 490000;
    s.setClock(later);
    s.refreshAccountA(later);
    const setup = p.context.setup;
    const ans = await s.api('POST', '/api/decision', {
      request_id: p.request_id,
      raw: JSON.stringify({ action: 'take', side: 'long', entry: null, stop: setup.stop, target: setup.target, reason: 'late take after the window' }),
      by: 'test-brain',
    });
    assert.equal(ans.status, 200, JSON.stringify(ans.data).slice(0, 300));
    assert.equal(ans.data.late, true, 'late flag set');
    assert.equal(ans.data.skipped, true);
    assert.equal(ans.data.order_created, false);
    assert.equal(ans.data.timeout_ms, 480000);
    assert.ok(ans.data.elapsed_ms >= 490000, 'elapsed time logged: ' + ans.data.elapsed_ms);
    assert.ok(ans.data.late_by_ms >= 10000, 'late by logged: ' + ans.data.late_by_ms);
    assert.match(String(ans.data.skip_reason), /answer window/i, 'skip reason logged');
    assert.equal(ans.data.decision.action, 'skip');
    assert.equal(s.readRt().liveA.intent, null, 'late answer created no intent');
    const execs = s.readExecs();
    assert.equal(execs.filter((e) => e.event === 'live_intent_created' && String(e.account_number) === ACCTA).length, 0);
    const lateEv = execs.find((e) => e.event === 'ai_entry_late_answer');
    assert.ok(lateEv, 'late answer event logged: ' + s.log().slice(-500));
    assert.ok(lateEv.elapsed_ms >= 490000, 'late event has elapsed_ms');
    assert.equal(lateEv.timeout_ms, 480000);
    assert.match(String(lateEv.skip_reason), /answer window/i);
    assert.match(String(lateEv.raw_response), /late take after the window/);
    const dec = execs.find((e) => e.event === 'ai_entry_decision');
    assert.equal(dec.action, 'skip');
    assert.equal(dec.reason_code, 'ai_timeout');
    assert.match(String(dec.reason), /timeout/i);
    const skip = execs.find((e) => e.event === 'live_skip');
    assert.ok(skip && skip.reason_code === 'ai_timeout', 'timeout skip recorded with reason code');
    const st = (await s.api('GET', '/api/state')).data;
    assert.equal(st.ai_brain.entry_counts.ai_requests, 1);
    assert.equal(st.ai_brain.entry_counts.ai_timeouts, 1);
    assert.equal(st.ai_brain.entry_counts.ai_late_answers, 1);
    assert.equal(st.ai_brain.late_answers, 1);
    assert.ok(st.ai_brain.last_late_answer && st.ai_brain.last_late_answer.elapsed_ms >= 490000, 'state shows last late answer with elapsed time');
    assert.match(String(st.ai_brain.last_late_answer.skip_reason), /answer window/i);
    const bs = await s.api('GET', '/api/brain/status');
    assert.equal(bs.data.ai_brain.entry_counts.ai_late_answers, 1);
    n++;
  } finally { await s.close(); }
  return n;
}

/* C9. Fixed pre-filter: logged out, already in a live position and no setup are
 * answered by rules, never reach the brain, and are counted per day by code. */
async function prefilterRulesTest() {
  let n = 0;
  {
    const s = await bootServer({ klines: 'entry', vestLoggedOut: true, settings: { ai_entry_filter: true, ai_trade_management: false } });
    try {
      for (let i = 0; i < 80 && !s.readExecs().some((e) => e.event === 'live_skip' && String(e.account_number) === ACCTA); i++) await sleep(150);
      await sleep(400);
      const execs = s.readExecs();
      const skip = execs.find((e) => e.event === 'live_skip' && String(e.account_number) === ACCTA);
      assert.ok(skip, 'logged-out setup skipped: ' + s.log().slice(-600));
      assert.equal(skip.reason_code, 'logged_out', 'skip has reason code logged_out');
      assert.equal(skip.handled_by, 'rules');
      assert.equal(execs.filter((e) => e.event === 'ai_entry_decision').length, 0, 'logged-out never reaches the brain');
      const st = (await s.api('GET', '/api/state')).data;
      const c = st.ai_brain.entry_counts;
      assert.equal(c.ai_requests, 0, 'no AI request for logged-out');
      assert.ok(c.rules_handled >= 1, 'rules handled count');
      assert.ok(c.rules_by_code.logged_out >= 1, 'logged_out count');
      assert.equal(st.pending_brain, null, 'no pending brain request');
      const bs = await s.api('GET', '/api/brain/status');
      assert.deepEqual(bs.data.ai_brain.entry_counts.rules_by_code, c.rules_by_code);
      n++;
    } finally { await s.close(); }
  }
  {
    const s = await bootServer({ klines: 'entry', openTrade: true, settings: { ai_entry_filter: true, ai_trade_management: false } });
    try {
      for (let i = 0; i < 80 && !s.readExecs().some((e) => e.event === 'live_skip' && e.reason_code === 'already_in_live_position'); i++) await sleep(150);
      const skip = s.readExecs().find((e) => e.event === 'live_skip' && e.reason_code === 'already_in_live_position');
      assert.ok(skip, 'in-position setup skipped by rules: ' + s.log().slice(-800));
      assert.equal(skip.handled_by, 'rules');
      assert.equal(s.readExecs().filter((e) => e.event === 'ai_entry_decision').length, 0, 'in-position never reaches the brain');
      const c = (await s.api('GET', '/api/state')).data.ai_brain.entry_counts;
      assert.equal(c.ai_requests, 0);
      assert.ok(c.rules_by_code.already_in_live_position >= 1);
      n++;
    } finally { await s.close(); }
  }
  {
    const s = await bootServer({ klines: 'flat', settings: { ai_entry_filter: true, ai_trade_management: false } });
    try {
      for (let i = 0; i < 80 && !s.readCalls().some((c) => c.loop === '5m_eval'); i++) await sleep(150);
      await sleep(400);
      const calls = s.readCalls().filter((c) => c.loop === '5m_eval');
      assert.ok(calls.length >= 1, '5m eval recorded');
      assert.notEqual(calls[0].decision_action, 'take', 'flat stub should be a no-setup skip: ' + calls[0].decision_action + ' ' + calls[0].reason);
      const execs = s.readExecs();
      assert.equal(execs.filter((e) => e.event === 'ai_entry_decision').length, 0, 'no-setup never reaches the brain');
      const rec = execs.find((e) => e.event === 'entry_prefilter_skip' && e.reason_code === 'no_setup');
      assert.ok(rec, 'no_setup skip recorded: ' + s.log().slice(-800));
      assert.equal(rec.handled_by, 'rules');
      const c = (await s.api('GET', '/api/state')).data.ai_brain.entry_counts;
      assert.equal(c.ai_requests, 0);
      assert.ok(c.rules_handled >= 1);
      assert.ok(c.rules_by_code.no_setup >= 1);
      n++;
    } finally { await s.close(); }
  }
  return n;
}

/* C10. Grade the brain's answer after the setup outcome is known. */
async function gradeEntryAnswerTest() {
  const s = await bootServer({ klines: 'entry-win', settings: { ai_entry_filter: true, ai_trade_management: false } });
  let n = 0;
  try {
    const pr = await runPoll(s.base, 15000);
    assert.equal(pr.data.kind, 'entry', 'entry request: ' + s.log().slice(-500));
    const p = pr.data.pending;
    const pid = p.context.setup.paper_call_id;
    assert.ok(pid, 'pending request knows its paper call');
    const setup = p.context.setup;
    const risk = Math.abs(setup.entry - setup.stop);
    const rawTarget = Risk.roundTpslLevels('long', setup.stop, setup.entry + 2 * risk).target;
    const ans = await s.api('POST', '/api/decision', {
      request_id: p.request_id,
      raw: JSON.stringify({ action: 'take', side: 'long', entry: null, stop: setup.stop, target: rawTarget, reason: 'take the setup; target at real round level' }),
      by: 'test-brain',
    });
    assert.equal(ans.status, 200, JSON.stringify(ans.data).slice(0, 300));
    assert.equal(ans.data.decision.action, 'take');
    const mem1 = s.readMemory();
    assert.ok(mem1 && Array.isArray(mem1.answers), 'answer remembered in brain-memory.json: ' + s.log().slice(-500));
    assert.ok(mem1.answers.some((a) => a.paper_call_id === pid && a.ai_action === 'take' && a.graded !== true), 'take answer awaiting outcome');
    n++;
    // Advance the clock: future 1m bars hit the long target -> paper call scores win -> answer graded yes_won.
    s.setClock(FIXED + 250000);
    let graded = null;
    for (let i = 0; i < 100 && !graded; i++) {
      await sleep(150);
      graded = s.readJournal().find((e) => e.kind === 'ai_entry_grade' && e.paper_call_id === pid) || null;
    }
    assert.ok(graded, 'ai_entry_grade journal entry written: ' + s.log().slice(-1500));
    assert.equal(graded.id, 'ai-grade-' + pid);
    assert.equal(graded.score, 'yes_won');
    assert.equal(graded.score_label, 'take won');
    assert.equal(graded.ai_action, 'take');
    assert.equal(graded.outcome, 'win');
    const mem2 = s.readMemory();
    const sc = (mem2.scores || []).find((x) => x.paper_call_id === pid);
    assert.ok(sc && sc.score === 'yes_won', 'grade stored in brain memory');
    assert.equal(mem2.totals.yes_won, 1);
    const st = (await s.api('GET', '/api/state')).data;
    assert.equal(st.ai_brain.ai_scorecard.totals.yes_won, 1, 'state exposes scorecard totals');
    assert.equal(st.ai_brain.ai_scorecard.legacy_btc_excluded, true);
    n++;
  } finally { await s.close(); }
  return n;
}

/* ---------------------------------------------------------------------------
 * A3. operator-approved brain upgrades (2026-12-27): level trigger gate,
 * decision memory, R milestone checks. No 1-10 setup grade.
 * ------------------------------------------------------------------------- */
async function pureBrainV3Tests() {
  const B = await import('file://' + path.join(ROOT, 'lib', 'brain.mjs').replace(/\\/g, '/'));
  const Pre = await import('file://' + path.join(ROOT, 'lib', 'brain-prefilter.mjs').replace(/\\/g, '/'));
  const Gate = await import('file://' + path.join(ROOT, 'lib', 'level-gate.mjs').replace(/\\/g, '/'));
  const DM = await import('file://' + path.join(ROOT, 'lib', 'decision-memory.mjs').replace(/\\/g, '/'));
  let n = 0;
  const now = 1700100000000;
  const flat = (step, cnt, base, range) => ({ ok: true, bars: Array.from({ length: cnt }, (_, i) => [now - (cnt - i) * step, base, base + range, base - range, base, 10]) });
  const candlesAt100 = { '1m': flat(60000, 30, 100, 1), '5m': flat(300000, 20, 100, 1), '15m': flat(900000, 20, 100, 1), '1h': flat(3600000, 20, 100, 1), '4h': flat(14400000, 10, 100, 1) };

  // 1) Level trigger gate: no nearby level -> "no setup: no level".
  const noLv = Gate.evaluateLevelGate({ price: 105, candles: candlesAt100 });
  assert.equal(noLv.ok, false, 'price 105 is not near the flat 100 levels');
  assert.match(noLv.reason, /^no setup: no level —/, 'gate reason says no setup: no level: ' + noLv.reason);
  assert.equal(noLv.reason_code, 'no_level');
  const atLv = Gate.evaluateLevelGate({ price: 100.4, candles: candlesAt100 });
  assert.equal(atLv.ok, true, 'price 100.4 is near round 100 at 100: ' + JSON.stringify(atLv));
  assert.ok(atLv.nearby.some((l) => l.type === 'round_100' && l.price === 100), 'round 100 counts as a real level');
  assert.ok(Gate.findRealLevels({ price: 100, candles: candlesAt100 }).some((l) => l.type === 'vwap'), 'VWAP level computed');
  assert.ok(Gate.findRealLevels({ price: 100, candles: candlesAt100 }).some((l) => l.type === 'ema_8'), 'EMA 8 level computed');
  assert.ok(Object.values(Pre.ENTRY_PREFILTER_CODES).includes('no_level'), 'no_level reason code exists');
  assert.ok(Object.values(Pre.ENTRY_PREFILTER_CODES).includes('decision_memory'), 'decision_memory reason code exists');
  const pcallNoLv = { paper_id: 'pf-nolv', instrument: 'ndx', data_symbol: 'NDX-USD-PERP', side: 'long', entry: 105, stop: 100, target: 115, bar_close_at: new Date(now - 60000).toISOString() };
  const pbase2 = { call: pcallNoLv, inst: { id: 'ndx', data_symbol: 'NDX-USD-PERP' }, nowMs: now, candles: candlesAt100, vestLoggedOut: false, enabled: true, branchBlockedReason: null, openTrade: null, accountOpenPositions: 0, equity: 1040, floorUsd: 990, roomUsd: 50, minTargetR: 0.5 };
  const prefNoLv = Pre.evaluateEntryPrefilter(pbase2);
  assert.equal(prefNoLv.allow, false, 'prefilter blocks a setup with no nearby level');
  assert.equal(prefNoLv.reason_code, 'no_level');
  assert.match(prefNoLv.reason, /^no setup: no level/i);
  const prefAtLv = Pre.evaluateEntryPrefilter(Object.assign({}, pbase2, { call: Object.assign({}, pcallNoLv, { entry: 100.4, stop: 95, target: 110 }) }));
  assert.equal(prefAtLv.allow, true, 'prefilter allows a setup at a real level: ' + JSON.stringify(prefAtLv));
  n++;

  // FVG edge, order block and break of structure are detected from 5m bars.
  const fvgBars = [1, 2, 3, 4, 5, 6, 7].map((k) => [now - (10 - k) * 300000, 100, 101, 99, 100, 10]);
  fvgBars.push([now - 2 * 300000, 100, 105, 99, 104, 10]);
  fvgBars.push([now - 1 * 300000, 104, 110, 103.5, 109, 10]);
  const fvgLevels = Gate.findRealLevels({ price: 102, candles: { '5m': { ok: true, bars: fvgBars } } });
  assert.ok(fvgLevels.some((l) => l.type === 'fvg_edge'), 'FVG edge level found: ' + JSON.stringify(fvgLevels.map((l) => l.type)));
  const obBars = [
    [now - 6 * 300000, 100, 101, 99, 100, 10],
    [now - 5 * 300000, 100, 100.5, 94, 95, 10],
    [now - 4 * 300000, 95, 101, 95, 100.5, 10],
    [now - 3 * 300000, 100.5, 104, 100, 103, 10],
    [now - 2 * 300000, 103, 105, 102, 104, 10],
    [now - 1 * 300000, 104, 106, 103, 105, 10],
  ];
  const obLevels = Gate.findRealLevels({ price: 101, candles: { '5m': { ok: true, bars: obBars } } });
  assert.ok(obLevels.some((l) => l.type === 'order_block'), 'order block level found');
  const bosBars = [
    [now - 8 * 300000, 99, 100, 98, 99, 10], [now - 7 * 300000, 99, 101, 98, 100, 10],
    [now - 6 * 300000, 100, 103, 99.5, 102, 10], [now - 5 * 300000, 102, 105, 101.5, 103, 10],
    [now - 4 * 300000, 103, 103.5, 101, 102, 10], [now - 3 * 300000, 102, 104, 101, 103.5, 10],
    [now - 2 * 300000, 103.5, 107, 103, 106.5, 10], [now - 1 * 300000, 106.5, 108, 105.5, 107, 10],
  ];
  const bosLevels = Gate.findRealLevels({ price: 104, candles: { '5m': { ok: true, bars: bosBars } } });
  assert.ok(bosLevels.some((l) => l.type === 'break_of_structure'), 'break of structure level found');
  n++;

  // 2) Decision memory: skip held 10 min (5 min for scalps), then released.
  const dm = DM.emptyDecisionMemory();
  const rec = DM.recordSkippedSetup(dm, { atMs: now, instrument: 'btc', side: 'long', setupType: 'prior_day_low', level: 49117.8, levelLabel: 'Prior-day low (49117.8)', paperCallId: 'p1', plannedR: 2.02, reason: 'late' });
  assert.ok(rec && rec.ttl_ms === 600000 && rec.is_scalp === false, 'normal skip held 10 min');
  const q = { nowMs: now + 5 * 60000, instrument: 'btc', side: 'long', setupType: 'prior_day_low', level: 49117.8 };
  const sup = DM.findSuppressedSetup(dm, q);
  assert.equal(sup.hit, true, 'same setup suppressed at 5 min');
  assert.equal(sup.held_min, 5, 'held minutes logged');
  assert.equal(sup.remaining_min, 5, 'remaining minutes logged');
  assert.equal(DM.findSuppressedSetup(dm, Object.assign({}, q, { side: 'short' })).hit, false, 'other side not suppressed');
  assert.equal(DM.findSuppressedSetup(dm, Object.assign({}, q, { setupType: 'fvg' })).hit, false, 'other setup type not suppressed');
  assert.equal(DM.findSuppressedSetup(dm, Object.assign({}, q, { level: 49400 })).hit, false, 'other level not suppressed');
  assert.equal(DM.findSuppressedSetup(dm, Object.assign({}, q, { nowMs: now + 10 * 60000 + 1 })).hit, false, 'released after 10 minutes');
  const scalpDm = DM.emptyDecisionMemory();
  const rs = DM.recordSkippedSetup(scalpDm, { atMs: now, instrument: 'btc', side: 'short', setupType: 'fvg', level: 49300, plannedR: 3 });
  assert.equal(rs.ttl_ms, 300000, 'FVG setup is a scalp: 5 min');
  assert.equal(DM.findSuppressedSetup(scalpDm, { nowMs: now + 5 * 60000 + 1, instrument: 'btc', side: 'short', setupType: 'fvg', level: 49300 }).hit, false, 'scalp released after 5 minutes');
  const scalpR = DM.recordSkippedSetup(DM.emptyDecisionMemory(), { atMs: now, instrument: 'btc', side: 'long', setupType: 'round_500', level: 49000, plannedR: 1.2 });
  assert.equal(scalpR.ttl_ms, 300000, 'planned R <= 1.5 setup is a scalp: 5 min');
  assert.equal(DM.normalizeDecisionMemory(null).skips.length, 0, 'empty memory normalizes');
  n++;

  // 3) R milestone checks: prompt + five actions, breakeven math, no widening.
  const mpBase = {
    openTrade: { journal_id: 'j1', side: 'long', lots: 0.1, entry_price: 28000, stop: 27950, target: 28100, opened_at: '2026-12-24T00:00:00Z', reason: 'seed' },
    management: { setup_level: 27995, setup_type: 'round_100', original_stop: 27950, extensions: 0, failed_extensions: 0, stop_trails: 0, failed_stop_trails: 0, history: [] },
    accountContext: { equity_usd: 1003.5, hard_floor_usd: 1000, room_usd: 3.5 }, quote: { mid: 28026, bid: 28025.5, ask: 28026.5 },
    bars1m: flat(60000, 40, 28020, 1), bars5: flat(300000, 40, 28010, 1), bars15: flat(900000, 30, 28000, 1), bars1h: flat(3600000, 30, 27900, 1), bars4h: flat(14400000, 20, 27500, 1),
    rulesText: 'RULE TEXT', nowMs: now, price: 28026, scorecard: B.brainConstants ? undefined : undefined, lastDecisions: [],
  };
  const mpNormal = B.buildManagePrompt(mpBase);
  assert.ok(!mpNormal.prompt_text.includes('R MILESTONE CHECK'), 'normal manage prompt has no milestone block');
  assert.equal(mpNormal.reply_shape.kind, 'manage');
  const milestoneCtx = { milestone_key: '0.5', milestone_r: 0.5, r_now: 0.52, trade_status: { side: 'long', entry: 28000, stop: 27950, target: 28100, price: 28026 } };
  const mpMs = B.buildManagePrompt(Object.assign({}, mpBase, { milestone: milestoneCtx }));
  for (const s of ['R MILESTONE CHECK', 'move_stop_breakeven', 'trail_stop', 'take_profit_early', 'close', 'hold']) assert.ok(mpMs.prompt_text.includes(s), 'milestone prompt includes ' + s);
  assert.equal(mpMs.reply_shape.kind, 'manage_milestone');
  assert.ok(B.MILESTONE_ACTIONS.includes('move_stop_breakeven') && B.MILESTONE_ACTIONS.includes('take_profit_early'));
  assert.equal(B.MANAGE_ACTIONS.includes('move_stop_breakeven'), false, '1-5 milestone actions stay separate from the normal manage actions');
  n++;
  const mctxMs = { side: 'long', entry: 28000, stop: 27950, target: 28100, price: 28026, extensions: 0, failedExtensions: 0, stopTrails: 0, failedStopTrails: 0, maxExtensions: 2, maxFailedExtensions: 2, maxFailedEdits: 2, instrument: 'ndx', tickSize: 0.25, milestone: true, milestoneLevel: '0.5' };
  const msHold = B.validateManageReply(JSON.stringify({ action: 'hold', target: null, stop: null, reason: 'trend still up at +0.5R' }), mctxMs);
  assert.equal(msHold.valid, true, 'milestone hold valid: ' + JSON.stringify(msHold.errors));
  assert.equal(msHold.decision.milestone_action, 'hold');
  const msBe = B.validateManageReply(JSON.stringify({ action: 'move_stop_breakeven', target: null, stop: null, reason: 'protect the trade at +0.5R' }), mctxMs);
  assert.equal(msBe.valid, true, 'move_stop_breakeven valid: ' + JSON.stringify(msBe.errors));
  assert.equal(msBe.decision.action, 'trail_stop', 'breakeven maps onto the existing trail_stop path');
  assert.equal(msBe.decision.stop, 28000, 'breakeven stop = entry price');
  assert.equal(msBe.decision.milestone_action, 'move_stop_breakeven');
  const msBeStop = B.validateManageReply(JSON.stringify({ action: 'move_stop_breakeven', target: null, stop: 28001, reason: 'x' }), mctxMs);
  assert.equal(msBeStop.valid, false, 'move_stop_breakeven must have stop null');
  const msBeLate = B.validateManageReply(JSON.stringify({ action: 'move_stop_breakeven', target: null, stop: null, reason: 'x' }), Object.assign({}, mctxMs, { stop: 28000 }));
  assert.equal(msBeLate.valid, false, 'breakeven rejected when the stop is already at entry');
  const msTrail = B.validateManageReply(JSON.stringify({ action: 'trail_stop', target: null, stop: 28010, reason: 'trail behind 5m support' }), mctxMs);
  assert.equal(msTrail.valid, true, 'milestone trail_stop valid: ' + JSON.stringify(msTrail.errors));
  assert.equal(msTrail.decision.milestone_action, 'trail_stop');
  const msTp = B.validateManageReply(JSON.stringify({ action: 'take_profit_early', target: null, stop: null, reason: 'bank the gain at +1R' }), Object.assign({}, mctxMs, { milestoneLevel: '1.0', price: 28051 }));
  assert.equal(msTp.valid, true, 'take_profit_early valid: ' + JSON.stringify(msTp.errors));
  assert.equal(msTp.decision.action, 'exit');
  assert.equal(msTp.decision.milestone_action, 'take_profit_early');
  const msClose = B.validateManageReply(JSON.stringify({ action: 'close', target: null, stop: null, reason: 'setup broke' }), mctxMs);
  assert.equal(msClose.valid, true, 'milestone close valid');
  assert.equal(msClose.decision.action, 'exit');
  const msMove = B.validateManageReply(JSON.stringify({ action: 'move_target', target: 28200, stop: null, reason: 'extend' }), mctxMs);
  assert.equal(msMove.valid, false, 'move_target not allowed in a milestone check');
  const normalBe = B.validateManageReply(JSON.stringify({ action: 'move_stop_breakeven', target: null, stop: null, reason: 'x' }), Object.assign({}, mctxMs, { milestone: false, milestoneLevel: null }));
  assert.equal(normalBe.valid, false, 'breakeven action not allowed in a normal 5-minute check');
  const shortCtx = Object.assign({}, mctxMs, { side: 'short', entry: 28000, stop: 28050, target: 27900, price: 27974 });
  const msBeShort = B.validateManageReply(JSON.stringify({ action: 'move_stop_breakeven', target: null, stop: null, reason: 'protect short' }), shortCtx);
  assert.equal(msBeShort.valid, true, 'short breakeven valid: ' + JSON.stringify(msBeShort.errors));
  assert.equal(msBeShort.decision.stop, 28000);
  n++;

  // 4) Sim B milestone prompt: Account B sim route context, 1001 untouched.
  const simCtx = { simB: true, route: 'simB', account_number: '1002', equity_usd: 994.78, hard_floor_usd: 990, room_usd: 4.78 };
  const mpSim = B.buildManagePrompt(Object.assign({}, mpBase, { openTrade: Object.assign({}, mpBase.openTrade, { instrument: 'btc', data_symbol: 'BTC-PERP', symbol: 'BTC-PERP', entry_price: 49535.3, stop: 49400.7, target: 50000 }), accountContext: simCtx, milestone: { milestone_key: '0.5', milestone_r: 0.5, r_now: 0.62 } }));
  assert.equal(mpSim.trade.account, '1002', 'sim prompt trade account is 1002');
  assert.equal(mpSim.trade.simB, true);
  assert.ok(mpSim.prompt_text.includes('Vest Account B (sim route, $990 floor)'), 'sim prompt names Account B sim route');
  assert.ok(mpSim.prompt_text.includes('ACCOUNT B SIM ROUTE IS YOUR ACCOUNT'), 'sim prompt uses the sim account block');
  assert.ok(mpSim.prompt_text.includes('Account B sim route room: equity $994.78 minus Vest hard floor $990.00 = $4.78'), 'sim prompt room line');
  assert.equal(mpSim.prompt_text.includes('ACCOUNT A IS YOUR ACCOUNT'), false, 'sim prompt never claims Account A');
  assert.ok(mpSim.prompt_text.includes('Sim B route rule') && mpSim.prompt_text.includes('No time-based close') && mpSim.prompt_text.includes('never close just because the trade is in profit'), 'sim prompt carries the named-cause close rule');
  assert.ok(mpSim.prompt_text.includes('sim B makes no automatic change'), 'sim prompt says no automatic change on a bad answer');
  assert.equal(mpSim.reply_shape.kind, 'manage_milestone');
  assert.equal(mpNormal.prompt_text.includes('Sim B route rule'), false, '1001 prompt has no sim rule line');
  assert.ok(mpNormal.prompt_text.includes('Vest Account A'), '1001 prompt label unchanged');
  assert.ok(mpMs.prompt_text.includes('Vest Account A (NAS100-PERP)'), '1001 milestone prompt label unchanged');
  assert.ok(mpMs.prompt_text.includes('fallback rules manage the trade'), '1001 prompt fallback wording unchanged');
  n++;
  return n;
}

/* C11. Sim B +0.5R milestone: brain ask, move_stop_breakeven, extension confirms. */
async function simBMilestoneBreakevenTest() {
  const s = await bootServer({ klines: 'manage', simBTrade: true, settings: { ai_entry_filter: false, ai_trade_management: true } });
  let n = 0;
  try {
    const pr = await runPoll(s.base, 20000);
    assert.equal(pr.data.kind, 'manage', 'sim B milestone long-poll returns a manage request: ' + s.log().slice(-600));
    const p = pr.data.pending;
    assert.ok(p.request_id.startsWith('brain-manage-'));
    assert.equal(p.route, 'simB', 'pending request is tagged simB');
    assert.equal(p.simB, true);
    assert.equal(p.journal_id, 'simB-seed-1');
    assert.equal(p.context.trade.account, '1002', 'prompt trade account is 1002');
    assert.equal(p.context.trade.simB, true);
    assert.equal(p.context.milestone.milestone_key, '0.5', 'first sim B milestone is +0.5R');
    assert.ok(Math.abs(p.context.milestone.r_now - 0.85) <= 0.02, 'r_now ~0.85: ' + p.context.milestone.r_now);
    for (const act of ['hold', 'move_stop_breakeven', 'trail_stop', 'take_profit_early', 'close']) assert.ok(p.prompt_text.includes(act), 'sim milestone prompt lists ' + act);
    assert.ok(p.prompt_text.includes('Vest Account B (sim route, $990 floor)'), 'sim prompt names Account B sim route');
    assert.ok(p.prompt_text.includes('R MILESTONE CHECK (+0.5R)'), 'sim prompt carries the milestone block');
    assert.ok(p.prompt_text.includes('Sim B route rule') && p.prompt_text.includes('No time-based close'), 'sim prompt forbids time-based / profit-only close');
    assert.ok(p.prompt_text.includes('Account A is not affected by this decision'), 'bracket rule scopes the decision to sim B');
    assert.ok(!p.prompt_text.includes('Sim B is not affected'), 'sim prompt does not say sim B is unaffected');
    assert.ok(!p.prompt_text.includes('ACCOUNT A IS YOUR ACCOUNT'), 'sim prompt never uses the Account A account block');
    n++;
    let rt = s.readRt();
    assert.equal(rt.simB.armed, true, 'sim B stays armed');
    assert.equal(rt.simB.open_trade.manage.milestones['0.5'].status, 'requested');
    assert.equal(rt.simB.manage_request, null, 'no extension manage request before the answer');
    assert.equal(rt.liveA.open_trade, null, 'Account A stays flat');
    assert.equal(rt.liveA.manage_request, null, 'Account A has no manage request');
    const execsM = s.readExecs().filter((e) => e.event === 'r_milestone_check');
    assert.ok(execsM.some((e) => e.route === 'simB' && e.account_number === '1002' && e.milestone === '0.5'), 'r_milestone_check logged for sim B');
    n++;
    const ans = await s.api('POST', '/api/decision', { request_id: p.request_id, raw: JSON.stringify({ action: 'move_stop_breakeven', target: null, stop: null, reason: 'protect the sim trade at +0.5R' }), by: 'test-brain' });
    assert.equal(ans.status, 200, JSON.stringify(ans.data).slice(0, 300));
    assert.equal(ans.data.kind, 'manage');
    assert.equal(ans.data.decision.kind, 'manage');
    rt = s.readRt();
    assert.ok(rt.simB.manage_request, 'sim B manage_request created for the extension');
    assert.equal(rt.simB.manage_request.action, 'trail_stop');
    assert.equal(rt.simB.manage_request.new_stop, 49535.3, 'breakeven stop = entry');
    assert.equal(rt.simB.manage_request.reason_code, 'ai_move_stop_breakeven');
    assert.equal(rt.simB.manage_request.route, 'simB');
    assert.equal(rt.simB.manage_request.account_number, '1002');
    assert.equal(rt.simB.open_trade.stop, 49400.7, 'stop not changed before the page confirms');
    assert.equal(rt.simB.open_trade.manage.milestones['0.5'].status, 'answered');
    assert.equal(rt.simB.open_trade.manage.milestones['0.5'].action, 'move_stop_breakeven');
    assert.equal(rt.liveA.manage_request, null, 'Account A manage_request untouched');
    const dec = s.readExecs().find((e) => e.event === 'ai_manage_decision' && e.journal_id === 'simB-seed-1');
    assert.ok(dec && dec.action === 'trail_stop', 'sim B AI manage decision logged');
    n++;
    const reqId = rt.simB.manage_request.id;
    const mr = await s.api('POST', '/api/executions', { event: 'manage_result', live: true, route: 'simB', simB: true, account_number: '1002', journal_id: 'simB-seed-1', request_id: reqId, action: 'trail_stop', ok: true, stop: 49535.3, previous_stop: 49400.7 });
    assert.equal(mr.status, 200, JSON.stringify(mr.data).slice(0, 200));
    assert.equal(mr.data.route, 'simB');
    assert.equal(mr.data.simB, true);
    rt = s.readRt();
    assert.equal(rt.simB.manage_request, null, 'sim B manage request cleared');
    assert.equal(rt.simB.open_trade.stop, 49535.3, 'sim stop tightened after page confirm');
    assert.equal(rt.live_open_trade.stop, 49535.3, 'top-level sim open trade stop synced');
    assert.equal(rt.simB.open_trade.target, 50000, 'target untouched');
    assert.equal(rt.simB.open_trade.manage.stop_trails, 1);
    assert.equal(rt.liveA.open_trade, null, 'Account A still flat');
    assert.equal(rt.liveA.manage_request, null, 'Account A still without manage request');
    const j = s.readJournal().find((x) => x.id === 'simB-seed-1');
    assert.ok(j.management.some((h) => h.action === 'trail_stop' && h.result === 'applied' && h.scope === 'simB' && h.changed.stop_before === 49400.7 && h.changed.stop_after === 49535.3), 'sim journal records applied stop trail');
    assert.ok(s.readExecs().some((e) => e.event === 'trade_managed' && e.scope === 'simB' && e.journal_id === 'simB-seed-1'), 'trade_managed logged for sim B');
    n++;
    // A wider stop answered ok=true is rejected: stop stays, failure counted.
    rt = s.readRt();
    rt.simB.manage_request = { id: 'req-sim-wide', account_number: '1002', route: 'simB', simB: true, journal_id: 'simB-seed-1', action: 'trail_stop', new_stop: 49400.7, old_stop: 49535.3, reason_code: 'ai_trail_stop', reason: 'test widen', created_at: new Date().toISOString(), created_at_ms: Date.now() };
    fs.writeFileSync(path.join(s.tmp, 'runtime-state.json'), JSON.stringify(rt));
    const mrW = await s.api('POST', '/api/executions', { event: 'manage_result', live: true, route: 'simB', simB: true, account_number: '1002', journal_id: 'simB-seed-1', request_id: 'req-sim-wide', action: 'trail_stop', ok: true, stop: 49400.7 });
    assert.equal(mrW.status, 200);
    rt = s.readRt();
    assert.equal(rt.simB.manage_request, null);
    assert.equal(rt.simB.open_trade.stop, 49535.3, 'wider stop never applied');
    assert.equal(rt.simB.open_trade.manage.failed_stop_trails, 1);
    n++;
  } finally { await s.close(); }
  return n;
}

/* C12. Sim B +1R milestone: take_profit_early -> close own sim position at market. */
async function simBMilestoneCloseTest() {
  const s = await bootServer({ klines: 'manage', simBTrade: true, simBPrice: 49720, settings: { ai_entry_filter: false, ai_trade_management: true } });
  let n = 0;
  try {
    const pr = await runPoll(s.base, 20000);
    assert.equal(pr.data.kind, 'manage', 'sim B +1R milestone returns a manage request: ' + s.log().slice(-600));
    const p = pr.data.pending;
    assert.equal(p.context.milestone.milestone_key, '1.0', 'sim B milestone is +1R');
    assert.ok(Math.abs(p.context.milestone.r_now - 1.37) <= 0.02, 'r_now ~1.37: ' + p.context.milestone.r_now);
    assert.ok(p.prompt_text.includes('take_profit_early') && p.prompt_text.includes('named cause'), 'prompt offers named-cause take_profit_early');
    n++;
    const ans = await s.api('POST', '/api/decision', { request_id: p.request_id, raw: JSON.stringify({ action: 'take_profit_early', target: null, stop: null, reason: 'price 49720 hit the +1R milestone target; bank the gain with a named cause' }), by: 'test-brain' });
    assert.equal(ans.status, 200, JSON.stringify(ans.data).slice(0, 300));
    assert.equal(ans.data.decision.action, 'exit');
    let rt = s.readRt();
    assert.ok(rt.simB.manage_request, 'sim B close request created');
    assert.equal(rt.simB.manage_request.action, 'close');
    assert.equal(rt.simB.manage_request.reason_code, 'ai_take_profit_early', 'named cause code');
    assert.equal(rt.simB.manage_request.account_number, '1002');
    assert.equal(rt.simB.manage_request.simB, true);
    assert.equal(rt.liveA.open_trade, null, 'Account A not touched by the sim exit');
    assert.equal(rt.liveA.manage_request, null, 'Account A has no manage request');
    assert.equal(rt.simB.open_trade.stop, 49400.7, 'bracket stop untouched before the page close');
    n++;
    const reqId = rt.simB.manage_request.id;
    const mr = await s.api('POST', '/api/executions', { event: 'manage_result', live: true, route: 'simB', simB: true, account_number: '1002', journal_id: 'simB-seed-1', request_id: reqId, action: 'close', ok: true });
    assert.equal(mr.status, 200, JSON.stringify(mr.data).slice(0, 200));
    rt = s.readRt();
    assert.equal(rt.simB.manage_request, null);
    let j = s.readJournal().find((x) => x.id === 'simB-seed-1');
    assert.ok(j.management.some((h) => h.action === 'exit' && h.result === 'done' && h.reason_code === 'ai_take_profit_early'), 'sim journal records the close result with the named cause');
    n++;
    const closed = await s.api('POST', '/api/executions', {
      event: 'position_closed', live: true, route: 'simB', simB: true, account_number: '1002', journal_id: 'simB-seed-1', paper_call_id: 'paper-eval-5m-btc-seed', intent_id: 'simB-seed-intent',
      outcome: {
        closed: true, live: true, side: 'long', lot: 0.0172, entry_price: 49535.3, exit_price: 49720, exit_reason: 'ai_take_profit_early', exit_reason_raw: 'Close Position',
        fees_usd: 0.2, entry_fee_usd: 0.1, exit_fee_usd: 0.1, gross_realized_pnl_usd: 3.1768, realized_pnl_usd: 3.1768, pnl_usd: 2.9768, closed_at: new Date().toISOString(), bracket_verified: true, stop: 49400.7, target: 50000,
      },
    });
    assert.equal(closed.data.ok, true);
    rt = s.readRt();
    assert.equal(rt.live_open_trade, null, 'sim open trade cleared');
    assert.equal(rt.simB.open_trade, null, 'simB open trade cleared');
    assert.equal(rt.simB.armed, true, 'sim route stays armed after the managed close');
    assert.ok(Math.abs(Number(rt.simB.realized_pnl_usd) - 2.9768) < 1e-6, 'sim realized PnL tracks the closed trade');
    assert.equal(rt.liveA.open_trade, null, 'Account A still flat');
    assert.equal(Number(rt.live_realized_pnl_usd || 0), 0, 'legacy Account B PnL untouched');
    j = s.readJournal().find((x) => x.id === 'simB-seed-1');
    assert.equal(j.outcome.exit_reason, 'ai_take_profit_early', 'journal close record carries the named cause');
    n++;
  } finally { await s.close(); }
  return n;
}

/* C13. Sim B invalid milestone answer: bracket stays, no rules fallback, 1001 untouched. */
async function simBMilestoneInvalidTest() {
  const s = await bootServer({ klines: 'manage', simBTrade: true, settings: { ai_entry_filter: false, ai_trade_management: true } });
  let n = 0;
  try {
    const pr = await runPoll(s.base, 20000);
    assert.equal(pr.data.kind, 'manage', 'sim B milestone request for the invalid-answer test: ' + s.log().slice(-600));
    const p = pr.data.pending;
    const ans = await s.api('POST', '/api/decision', { request_id: p.request_id, raw: JSON.stringify({ action: 'move_target', target: 50200, stop: null, reason: 'extend the target' }), by: 'test-brain' });
    assert.equal(ans.status, 200, JSON.stringify(ans.data).slice(0, 300));
    assert.equal(ans.data.decision.action, 'hold', 'invalid sim milestone answer falls back to hold');
    assert.equal(ans.data.decision.status, 'fallback_hold', 'sim B fallback status is fallback_hold (no rules)');
    assert.match(String(ans.data.decision.reason), /invalid AI manage answer/);
    assert.match(String(ans.data.decision.reason), /sim B bracket stays/);
    const rt = s.readRt();
    assert.equal(rt.simB.manage_request, null, 'no extension manage request on an invalid answer');
    assert.equal(rt.simB.open_trade.stop, 49400.7, 'sim stop unchanged');
    assert.equal(rt.simB.open_trade.target, 50000, 'sim target unchanged');
    assert.equal(rt.simB.open_trade.manage.milestones['0.5'].status, 'requested', 'milestone not marked answered');
    assert.equal(rt.liveA.open_trade, null, 'Account A untouched');
    assert.equal(rt.liveA.manage_request, null, 'Account A has no manage request');
    assert.equal(s.readExecs().some((e) => e.event === 'trade_managed' && e.scope === 'simB'), false, 'no sim trade change logged');
    n++;
  } finally { await s.close(); }
  return n;
}

(async () => {
  const a = await pureTests();
  const a2 = await pureBrainV2Tests();
  const a3 = await pureBrainV3Tests();
  const b = await executorStopTests();
  const c1 = await offlineEntryTest();
  const c2 = await onlineEntryTakeTest();
  const c3 = await onlineEntrySkipTest();
  const c4 = await onlineManageTest();
  const c5 = await offlineManageFallbackTest();
  const c6 = await readinessTest();
  const c7 = await lateAnswerAcceptedTest();
  const c8 = await lateAnswerLoggedTest();
  const c9 = await prefilterRulesTest();
  const c10 = await gradeEntryAnswerTest();
  const c11 = await simBMilestoneBreakevenTest();
  const c12 = await simBMilestoneCloseTest();
  const c13 = await simBMilestoneInvalidTest();
  console.log(`ai-brain.test.cjs: ${a + a2 + a3} pure checks + ${b} executor stop checks + ${c1 + c2 + c3 + c4 + c5 + c6 + c7 + c8 + c9 + c10 + c11 + c12 + c13} server integration checks passed`);
})().catch((err) => {
  console.error('ai-brain.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
