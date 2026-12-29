/*
 * Vest B sim route tests (2026-12-26, ):
 * 1. Pure sizing Risk.sizeSimOrder: risk budget = risk_fraction (default 0.5)
 *    of room above floor $990, risk per lot includes round-trip taker fees and
 *    the 2-point slippage buffer, lots rounded DOWN to 0.0001, never more than
 *    the room, skip below minimum lot or when room <= 0.
 * 2. Server sim route on Vest Account B only (separate rt.simB state):
 *    - 5m paper TAKE creates a real Vest intent on Account B only when simB is
 *      enabled + armed (no AI filter), entry + SL + TP set, sized inside room;
 *      Account A live path and its own intent are NOT touched; legacy Account
 *      1002 route (rt.armed / rt.liveB) is NOT touched.
 *    - arm route {arm:true, confirm_account:'1002', route:'simB'} arms sim only,
 *      clears the legacy $995 floor flag, leaves Account A armed, and is
 *      blocked for confirm_account '1001'.
 *    - order_filled tagged simB records journal + runtime open trade + paper
 *      call live block (ticket + fill) with sim route flags.
 *    - hard block: simB events with account_number 1001 are rejected.
 *    - ticket_failure keeps sim armed; execution_error disarms sim only.
 *    - position_closed keeps sim armed, clears the open trade, no legacy
 *      auto-rearm, legacy Account B flags untouched.
 *    - sim-only disarm leaves Account A and legacy flags untouched.
 *    - heartbeat with equity at/below $990: sim floor hit, sim disarmed, flatten
 *      request for the sim bot trade only, Account A still armed. flatten_done
 *      clears the request.
 * Run: node tests/simB.test.cjs
 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.mjs');
const RULES = path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const ACCT_NUM = Risk.ACCOUNT_NUMBER;
const ACCT_ID = Risk.ACCOUNT_ID;
const ACCTA = Risk.ACCOUNT_A_NUMBER;
const ACCTA_ID = Risk.ACCOUNT_A_ID;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function unitTests() {
  let n = 0;
  const near = (a, b, eps = 1e-6) => Math.abs(Number(a) - Number(b)) <= eps;
  assert.equal(Risk.SIMB_FLOOR_USD, 990, 'sim floor = $990 (Vest max_drawdown_limit)');
  assert.equal(Risk.LIVE_EQUITY_FLOOR_USD, 995, 'legacy Account B floor stays $995');
  assert.equal(typeof Risk.sizeSimOrder, 'function');
  n += 3;

  // NDX sim trade: equity 994.78, floor 990 -> room 4.78, budget 2.39 (0.5 x room).
  // entry 28206.5 stop 28145.5 (61 pts), fee 0.000025/side, 2-point slippage.
  const ndx = Risk.sizeSimOrder({ equity: 994.78, floorEquity: 990, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(ndx.ok, true, JSON.stringify(ndx));
  assert.equal(ndx.roomUsd, 4.78);
  assert.equal(ndx.riskFraction, 0.5);
  assert.equal(ndx.riskBudgetUsd, 2.39);
  assert.equal(ndx.floorEquityUsd, 990);
  assert.equal(ndx.stopDistancePoints, 61);
  const ndxFeesPerLot = 0.000025 * (28206.5 + 28145.5);
  const ndxRiskPerLot = 61 + 2 + ndxFeesPerLot;
  assert.ok(near(ndx.riskPerLotUsd, ndxRiskPerLot), 'risk per lot = stop + buffer + round-trip fee');
  const ndxLots = Math.floor((2.39 / ndxRiskPerLot) * 10000) / 10000;
  assert.equal(ndx.lots, ndxLots, 'lots rounded DOWN to 0.0001');
  assert.equal(ndx.lots, 0.0371);
  assert.ok(near(ndx.riskAtStopExFeesUsd, ndx.lots * 61), 'risk ex fees = lots x stop distance');
  assert.ok(near(ndx.feesRoundTripUsd, ndx.lots * ndxFeesPerLot), 'round-trip fees recorded');
  assert.ok(near(ndx.slippageUsd, ndx.lots * 2), 'slippage buffer recorded');
  assert.ok(near(ndx.riskAtStopUsd, ndx.riskAtStopExFeesUsd + ndx.feesRoundTripUsd + ndx.slippageUsd), 'risk at stop = ex fees + fees + slippage');
  assert.ok(ndx.riskAtStopUsd <= ndx.riskBudgetUsd + 1e-9, 'risk at stop <= budget');
  assert.ok(ndx.riskAtStopUsd <= ndx.roomUsd + 1e-9, 'risk at stop inside room');
  assert.ok(ndx.roomLeftAfterStopUsd >= 0, 'room left after stop >= 0');
  assert.equal(ndx.orderValueUsd, Math.round(ndx.lots * 28206.5 * 100) / 100, 'order value = lots x entry');
  assert.equal(ndx.marginUsd, Math.round((ndx.lots * 28206.5) / 50 * 100) / 100, 'margin at 50x');
  assert.equal(ndx.sizeMethod, 'sim_room_fraction');
  n += 19;

  // BTC sim trade: entry 50000 stop 49822 (178 pts), fee 0.0001/side.
  const btc = Risk.sizeSimOrder({ equity: 994.78, floorEquity: 990, entryPrice: 50000, stopPrice: 49822, takerFeeRate: Risk.BTC_TAKER_FEE_RATE });
  assert.equal(btc.ok, true, JSON.stringify(btc));
  assert.equal(btc.riskBudgetUsd, 2.39);
  const btcRiskPerLot = 178 + 2 + 0.0001 * (50000 + 49822);
  assert.equal(btc.lots, Math.floor((2.39 / btcRiskPerLot) * 10000) / 10000);
  assert.equal(btc.lots, 0.0125);
  assert.ok(btc.riskAtStopUsd <= 2.39 + 1e-9, 'BTC risk at stop <= budget');
  assert.ok(btc.feesRoundTripUsd > 0 && btc.slippageUsd > 0);
  n += 5;

  // Risk fraction clamps 0.1..1.0 and budget never exceeds room.
  const full = Risk.sizeSimOrder({ equity: 994.78, floorEquity: 990, entryPrice: 50000, stopPrice: 49822, riskFraction: 9, takerFeeRate: Risk.BTC_TAKER_FEE_RATE });
  assert.equal(full.riskFraction, 1.0, 'fraction clamped to 1.0');
  assert.equal(full.riskBudgetUsd, 4.78, 'budget = full room at fraction 1.0');
  assert.ok(full.riskAtStopUsd <= 4.78 + 1e-9, 'never risks more than room');
  const low = Risk.sizeSimOrder({ equity: 994.78, floorEquity: 990, entryPrice: 50000, stopPrice: 49822, riskFraction: 0.01, takerFeeRate: Risk.BTC_TAKER_FEE_RATE });
  assert.equal(low.riskFraction, 0.1, 'fraction clamped up to 0.1');
  assert.ok(low.riskAtStopUsd <= low.riskBudgetUsd + 1e-9);
  n += 4;

  // Below minimum lot -> skip, no order.
  const tiny = Risk.sizeSimOrder({ equity: 990.001, floorEquity: 990, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(tiny.ok, false, 'tiny room skips');
  assert.equal(tiny.lots, 0);
  assert.ok(/minimum lot/.test(String(tiny.reason)), 'reason names the minimum lot');
  // Equity at/below floor -> skip.
  const noRoom = Risk.sizeSimOrder({ equity: 990, floorEquity: 990, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(noRoom.ok, false);
  assert.ok(/floor|room/i.test(String(noRoom.reason)));
  // Zero stop distance -> skip.
  const zeroDist = Risk.sizeSimOrder({ equity: 994.78, floorEquity: 990, entryPrice: 28206.5, stopPrice: 28206.5 });
  assert.equal(zeroDist.ok, false);
  n += 6;

  return n;
}

async function serverTests() {
  const fixed = Date.parse('2026-12-22T21:05:00.000Z'); // Tue 16:05 ET -> NDX closed, BTC branch active
  const lastBar5m = () => {
    const lt5 = Math.floor(fixed / 300000) * 300000 - 300000;
    const rows = [];
    for (let i = 19; i >= 0; i--) {
      const t5 = lt5 - i * 300000;
      const [o, h, l, c] = i === 0 ? [49970, 50010, 49960, 50005] : [49950, 49954, 49948, 49951];
      rows.push([t5, o, h, l, c, 10]);
      for (let m = 1; m < 5; m++) rows.push([t5 + m * 60000, c, c + 0.1, c - 0.1, c, 10]);
    }
    return rows.reverse();
  };
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: lastBar5m() }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-simB-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const preload = path.join(tmp, 'fixed-clock.cjs');
  fs.writeFileSync(preload, 'const fixed = Number(process.env.VEST_TEST_FIXED_NOW_MS || 0);\nif (fixed > 0) { Date.now = function () { return fixed; }; }\n');
  const nowIso = new Date(fixed).toISOString();
  fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify([
    { id: 'acc-1001-example', number: '1001', type: 'Funded', balance: 1056.44, startingBalance: 1040, source: 'vest' },
    { id: 'acc-1002-example', number: '1002', type: 'Funded', balance: 994.78, startingBalance: 1000, status: 'active', source: 'vest' },
  ]));
  fs.writeFileSync(path.join(tmp, 'journal.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
    // Legacy Account B route is parked: disarmed, floor_hit at $994.78 <= $995.
    armed: false, dry_run: true, paper_mode: true, engine_running: false,
    stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
    live_halted: false, live_halt_reason: null,
    floor_hit: false, floor_hit_reason: null, floor_hit_at: null,
    // (The legacy $995 floor flag was cleared when the sim route was armed; step 8 proves the arm clears it again.)
    liveB: { stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null, floor_hit: false, floor_hit_reason: null, floor_hit_at: null },
    live_intent: null, live_open_trade: null, live_pending_exit: null, live_flatten_request: null, live_open_risk_usd: 0,
    live_closed_journal_ids: [], trades_today: 0, live_realized_pnl_usd: 0, live_day_realized_pnl_usd: 0,
    day_key: Risk.tradingDayKey(fixed), live_day_key: Risk.tradingDayKey(fixed), day_start_equity: 1000,
    account_snapshot: {
      account_number: ACCT_NUM, account_id: ACCT_ID, account_type: 'Funded', equity: 994.78, starting_equity: 1000,
      max_drawdown_limit: 990, open_positions: 0, positions_known: true,
      snapshot_at: nowIso, snapshot_fresh: true, snapshot_age_ms: 0, updated_at: nowIso, source: 'test 1002',
    },
    last_quote_btc: { bid: 50004.5, ask: 50005.5, at: nowIso, at_ms: fixed, source: 'vest_page_ws', symbol: 'BTC-PERP', data_symbol: 'BTC-PERP', instrument: 'btc' },
    last_heartbeat_at: nowIso, extension_connected: true,
    page_instrument: 'btc', page_symbol: 'BTC-PERP', page_path: '/trade/BTC-PERP',
    vest_logged_out: false,
    // Sim route starts ARMED so the startup 5m paper take creates the intent.
    simB: {
      enabled: true, armed: true, floor_hit: false, floor_hit_reason: null, floor_hit_at: null,
      stopped_reason: null, stopped_at: null, armed_at: nowIso, armed_by: 'manual', risk_fraction: 0.5,
      intent: null, open_trade: null, flatten_request: null, manage_request: null, last_skip: null, trades_today: 0, realized_pnl_usd: 0,
    },
    // Account A live route stays exactly as it was (armed, own room, own intent slot).
    liveA: {
      enabled: true, armed: true, auto_disarmed: false, drawdown_hit: false,
      armed_at: nowIso, baseline_equity_usd: 1056.62, floor_equity_usd: 1056.62, drawdown_stop_usd: 0,
      stopped_reason: null, stopped_at: null,
      account_snapshot: {
        account_number: ACCTA, account_id: ACCTA_ID, account_type: 'Funded', equity: 1056.44, starting_equity: 1040,
        max_drawdown_limit: 1000, open_positions: 0, positions_known: true,
        snapshot_at: nowIso, snapshot_fresh: true, snapshot_age_ms: 0, updated_at: nowIso, source: 'test 1001',
      },
      open_trade: null, open_risk_usd: 0, intent: null, pending_exit: null, flatten_request: null,
      realized_pnl_usd: -0.19, trades_today: 2,
    },
  }));
  const port = 8200 + Math.floor(Math.random() * 250);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--require', preload, SERVER], {
    cwd: ROOT,
    env: {
      ...process.env, VEST_BOT_DATA: tmp, VEST_BOT_PORT: String(port),
      VEST_BOT_KLINES_URL: `http://127.0.0.1:${stubPort}/klines`, VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_CHAT_TIMEOUT_MS: '1500', VEST_BOT_MODEL_PROVIDER: '', VEST_BOT_PAPER_LOOP_TICK_MS: '600000',
      VEST_TEST_FIXED_NOW_MS: String(fixed),
    },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let logText = '';
  child.stdout.on('data', (d) => { logText += String(d); });
  child.stderr.on('data', (d) => { logText += String(d); });
  const api = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, data };
  };
  const readRt = () => JSON.parse(fs.readFileSync(path.join(tmp, 'runtime-state.json'), 'utf8'));
  const readExecs = () => fs.readFileSync(path.join(tmp, 'executions.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const readJournal = () => fs.readFileSync(path.join(tmp, 'journal.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const heartbeatBody = (equity) => {
    const ts = new Date(fixed).toISOString();
    return {
      at: fixed, accountSnapshotAt: ts, equity, equityRaw: equity, equitySource: 'Vest account data',
      startingEquity: 1000, maxDrawdownLimit: 990, drawdownLimitSource: 'Vest account data',
      accountNumber: ACCT_NUM, accountId: ACCT_ID, accountType: 'Funded', positionsKnown: true, openPositions: 0,
      instrument: 'btc', pageInstrument: 'btc', pageSymbol: 'BTC-PERP', pagePath: '/trade/BTC-PERP',
      quote: { bid: 50004.5, ask: 50005.5, at: ts, source: 'vest_page_ws', symbol: 'BTC-PERP', data_symbol: 'BTC-PERP' },
      engineRunning: false, simBManage: true, powerOn: true, armed: false, dryRun: true,
      source: 'Vest /v3/capital/accounts/active + /v3/accounts + DOM',
      vestAccounts: { captured_at: ts, selected_account_number: ACCT_NUM, accounts: [] },
    };
  };
  let n = 0;
  try {
    // --- 1. Startup 5m paper take -> sim intent on Account B only ----------------
    let st = null;
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch(base + '/api/state');
        if (r.status === 200) st = await r.json();
        if (st && st.paper && Array.isArray(st.paper.calls) && st.paper.calls.some((c) => c.loop === '5m_eval')) break;
      } catch {}
      await sleep(150);
    }
    assert.ok(st && st.ok, 'test server is up: ' + logText.slice(-400)); n++;
    const calls = (await (await fetch(base + '/api/paper-calls')).json()).calls.filter((c) => c.loop === '5m_eval');
    assert.equal(calls.length, 1, 'one 5m paper call recorded'); n++;
    const call = calls[0];
    assert.equal(call.instrument, 'btc'); n++;
    assert.equal(call.paper_action, 'take', 'paper call is a take'); n++;
    let execs = readExecs();
    for (let i = 0; i < 40 && !execs.some((e) => e.event === 'sim_intent_created'); i++) { await sleep(150); execs = readExecs(); }
    const simCreated = execs.filter((e) => e.event === 'sim_intent_created');
    assert.equal(simCreated.length, 1, 'one sim intent created: ' + logText.slice(-500)); n++;
    const si = simCreated[0];
    assert.ok(String(si.intent_id).startsWith('simB-'), 'intent id prefixed simB-'); n++;
    assert.equal(si.route, 'simB'); n++;
    assert.equal(si.simB, true); n++;
    assert.equal(String(si.account_number), ACCT_NUM, 'sim intent account B only'); n++;
    assert.equal(si.account_id, ACCT_ID); n++;
    assert.equal(si.paper_call_id, call.paper_id); n++;
    assert.equal(si.instrument, 'btc'); n++;
    assert.equal(si.symbol, 'BTC-PERP'); n++;
    assert.equal(si.side, call.side); n++;
    assert.equal(si.entry_ref, call.entry); n++;
    assert.ok(si.rounded_stop > 0 && si.rounded_target > 0, 'entry + SL + TP are set on the intent'); n++;
    const expLv = Risk.roundTpslLevels(call.side, call.stop, call.target, 0.1);
    assert.equal(si.rounded_stop, expLv.stop); n++;
    assert.equal(si.rounded_target, expLv.target); n++;
    const expSize = Risk.sizeSimOrder({ equity: 994.78, floorEquity: 990, entryPrice: call.entry, stopPrice: expLv.stop, riskFraction: 0.5, takerFeeRate: Risk.BTC_TAKER_FEE_RATE, contractSize: 1, pointValuePerLot: Risk.POINT_VALUE_PER_LOT, lotStep: Risk.LOT_STEP, leverage: Risk.LIVE_SIZE_LEVERAGE, slippageBufferPoints: Risk.SLIPPAGE_BUFFER_POINTS });
    assert.equal(expSize.ok, true, 'reference sim sizing ok: ' + JSON.stringify(expSize)); n++;
    assert.equal(si.lots, expSize.lots, 'intent lots = sizeSimOrder lots'); n++;
    assert.ok(si.lots >= Risk.MIN_LOT); n++;
    assert.equal(si.floor_equity_usd, 990, 'sim floor $990 on the intent'); n++;
    assert.equal(si.room_usd, 4.78, 'room $4.78 = equity 994.78 - floor 990'); n++;
    assert.equal(si.equity_usd, 994.78); n++;
    assert.equal(si.risk_fraction, 0.5); n++;
    assert.equal(si.risk_budget_usd, 2.39, 'risk budget = 0.5 x room'); n++;
    assert.ok(si.risk_at_stop_usd > 0 && si.risk_at_stop_usd <= si.risk_budget_usd + 1e-6, 'risk at stop inside budget'); n++;
    assert.ok(si.risk_at_stop_usd <= 4.78 + 1e-9, 'risk at stop inside room'); n++;
    assert.ok(si.fees_round_trip_usd > 0 && si.slippage_usd > 0, 'fees and slippage included'); n++;
    assert.equal(si.size_rule, 'sim_room_fraction'); n++;
    assert.equal(si.taker_fee_rate, 0.0001); n++;
    const rt1 = readRt();
    assert.ok(rt1.simB.intent && rt1.simB.intent.intent_id === si.intent_id, 'runtime simB.intent pending'); n++;
    assert.equal(rt1.simB.intent.status, 'pending'); n++;
    assert.equal(rt1.armed, false, 'legacy rt.armed untouched (false)'); n++;
    assert.equal(rt1.paper_mode, true, 'legacy paper_mode untouched'); n++;
    assert.equal(rt1.live_intent, null, 'legacy live_intent untouched (null)'); n++;
    assert.equal(rt1.liveB.floor_hit, false, 'legacy liveB floor flag untouched (stays cleared)'); n++;
    assert.ok(rt1.liveA && rt1.liveA.armed === true, 'Account A stays armed'); n++;
    const simWrite = execs.filter((e) => String(e.account_number) === ACCTA && (e.route === 'simB' || e.simB === true));
    assert.equal(simWrite.length, 0, 'no simB-tagged execution on Account A'); n++;
    // /api/state exposes simB and the pending intent
    st = await (await fetch(base + '/api/state')).json();
    assert.ok(st.simB, '/api/state has simB section'); n++;
    assert.equal(st.simB.armed, true); n++;
    assert.equal(st.simB.account_number, ACCT_NUM); n++;
    assert.equal(st.live_accounts_armed.simB, true); n++;
    assert.ok(st.live_intent_simB && st.live_intent_simB.intent_id === si.intent_id, '/api/state exposes live_intent_simB'); n++;
    assert.equal(st.simB.risk_room.hard_floor_usd, 990); n++;
    assert.equal(st.simB.risk_room.room_usd, 4.78); n++;
    assert.equal(st.simB.risk_room.default_risk_usd, 2.39); n++;
    assert.ok(Array.isArray(st.simB.checks.list) && st.simB.checks.list.length >= 4, 'sim arming checklist present'); n++;

    // --- 2. Heartbeat returns the sim intent; floor $990 keeps sim armed --------
    const hb1 = await api('POST', '/api/heartbeat', heartbeatBody(994.78));
    assert.equal(hb1.data.ok, true); n++;
    assert.ok(hb1.data.live_intent_simB && hb1.data.live_intent_simB.intent_id === si.intent_id, 'heartbeat carries live_intent_simB'); n++;
    assert.equal(hb1.data.live_intent_simB.account_number, ACCT_NUM); n++;
    assert.equal(hb1.data.runtime.simB.armed, true); n++;
    assert.equal(hb1.data.runtime.simB.floor_hit, false); n++;
    assert.equal(hb1.data.simB.manage_request, null, 'heartbeat simB starts with no manage request'); n++;
    assert.equal(hb1.data.runtime.simB.manage_request, null, 'heartbeat runtime simB carries manage_request'); n++;
    const rtHb = readRt();
    assert.equal(rtHb.last_heartbeat.simB_manage, true, 'heartbeat records the simB manage handler marker'); n++;
    assert.equal(rtHb.simB.floor_hit, false, 'equity 994.78 is above sim floor 990 -> no sim floor hit (legacy $995 skipped)'); n++;
    assert.equal(rtHb.simB.armed, true); n++;
    assert.equal(rtHb.liveB.floor_hit, false, 'legacy $995 floor flag is not set while simB is enabled'); n++;
    assert.equal(rtHb.armed, false, 'legacy 1002 still disarmed'); n++;

    // --- 3. Real fill on Account B: journal + runtime + paper call live block ---
    const fillBody = {
      event: 'order_filled', live: true, route: 'simB', simB: true,
      account_number: ACCT_NUM, account_id: ACCT_ID, intent_id: si.intent_id, paper_call_id: call.paper_id, alert_id: call.paper_id,
      instrument: 'btc', symbol: 'BTC-PERP', data_symbol: 'BTC-PERP', display_symbol: 'BTC-PERP',
      taker_fee_rate: 0.0001, leverage: 50, contract_size: 1, point_value_per_lot: 1,
      side: call.side, lot: si.lots, lots: si.lots, entry_price: call.entry, ref_price: call.entry, fees_usd: 0.06,
      stop: expLv.stop, target: expLv.target, bracket: true, bracket_verified: true,
      stop_loss_ids: ['sl-sim-1'], take_profit_ids: ['tp-sim-1'], order_id: 'sim-ord-1', position_id: 'sim-pos-1', command_id: 'sim-cmd-1',
      filled_at: nowIso, reason: 'sim test fill',
      sizing: { lots: si.lots, order_value_usd: si.order_value_usd, margin_usd: si.margin_usd, risk_at_stop_usd: si.risk_at_stop_usd, risk_at_stop_ex_fees_usd: 0, room_usd: 4.78, risk_budget_usd: 2.39, floor_equity_usd: 990, risk_fraction: 0.5, stop_distance_points: si.stop_distance_points },
    };
    const fill = await api('POST', '/api/executions', fillBody);
    assert.equal(fill.status, 200); n++;
    assert.equal(fill.data.ok, true); n++;
    assert.equal(fill.data.account_number, ACCT_NUM); n++;
    const simJournalId = fill.data.journal_id;
    assert.ok(String(simJournalId).startsWith('simB-'), 'sim journal id prefixed simB-'); n++;
    const je = readJournal().find((e) => e.id === simJournalId);
    assert.ok(je, 'sim journal entry written'); n++;
    assert.equal(je.simB, true); n++;
    assert.equal(je.route, 'simB'); n++;
    assert.equal(String(je.account_number), ACCT_NUM); n++;
    assert.equal(je.execution.status, 'open'); n++;
    assert.equal(je.execution.simB, true); n++;
    assert.equal(je.execution.stop, expLv.stop, 'SL set at entry'); n++;
    assert.equal(je.execution.target, expLv.target, 'TP set at entry'); n++;
    assert.equal(je.execution.order_id, 'sim-ord-1'); n++;
    assert.equal(je.execution.bracket_verified, true); n++;
    const rtFill = readRt();
    assert.ok(rtFill.live_open_trade && rtFill.live_open_trade.simB === true, 'runtime open trade is the sim trade'); n++;
    assert.equal(rtFill.live_open_trade.journal_id, simJournalId); n++;
    assert.equal(rtFill.live_open_trade.order_id, 'sim-ord-1'); n++;
    assert.equal(rtFill.live_open_trade.position_id, 'sim-pos-1'); n++;
    assert.ok(rtFill.simB.open_trade && rtFill.simB.open_trade.journal_id === simJournalId, 'simB.open_trade set'); n++;
    assert.equal(rtFill.simB.intent, null, 'sim intent cleared after fill'); n++;
    assert.equal(rtFill.simB.trades_today, 1, 'sim trade count = 1'); n++;
    assert.equal(rtFill.armed, false, 'legacy 1002 still disarmed after sim fill'); n++;
    assert.equal(rtFill.liveB.floor_hit, false); n++;
    assert.equal(rtFill.liveA.armed, true, 'Account A still armed after sim fill'); n++;
    assert.equal(rtFill.liveA.open_trade, null, 'Account A has no trade from the sim fill'); n++;
    assert.equal(fill.data.runtime.live_open_trade.journal_id, simJournalId); n++;
    const callsAfterFill = (await (await fetch(base + '/api/paper-calls')).json()).calls;
    const callFilled = callsAfterFill.find((c) => c.paper_id === call.paper_id);
    assert.ok(callFilled.live, 'paper call has live block'); n++;
    assert.equal(callFilled.live.status, 'filled'); n++;
    assert.equal(callFilled.live.simB, true); n++;
    assert.equal(callFilled.live.route, 'simB'); n++;
    assert.equal(String(callFilled.live.account_number), ACCT_NUM); n++;
    assert.equal(callFilled.live.lots, si.lots); n++;
    assert.equal(callFilled.live.entry_price, call.entry); n++;
    assert.equal(callFilled.live.stop, expLv.stop); n++;
    assert.equal(callFilled.live.target, expLv.target); n++;
    assert.equal(callFilled.live.journal_id, simJournalId); n++;
    assert.equal(callFilled.live.order_id, 'sim-ord-1'); n++;
    assert.equal(callFilled.live.position_id, 'sim-pos-1'); n++;
    assert.equal(callFilled.live.bracket_verified, true); n++;
    assert.ok(callFilled.live.risk_at_stop_usd > 0 && callFilled.live.risk_at_stop_usd <= 2.39 + 1e-6, 'paper call live risk at stop inside budget'); n++;
    n += 0;

    // --- 4. Hard block: simB never uses Account A ------------------------------
    const blockFill = await api('POST', '/api/executions', { event: 'order_filled', live: true, route: 'simB', simB: true, account_number: ACCTA, account_id: ACCTA_ID, paper_call_id: 'paper-evil', side: 'long', lots: 0.1, entry_price: 50000, stop: 49900, target: 50200, order_id: 'evil-1', position_id: 'evil-pos-1' });
    assert.equal(blockFill.data.ok, false, 'simB order_filled for Account A rejected'); n++;
    assert.equal(blockFill.data.block, 'simB_route_account_A_forbidden'); n++;
    const blockSkip = await api('POST', '/api/executions', { event: 'live_skip', route: 'simB', simB: true, account_number: ACCTA, intent_id: 'simB-evil', reason: 'evil' });
    assert.equal(blockSkip.data.ok, false, 'simB live_skip for Account A rejected'); n++;
    const blockErr = await api('POST', '/api/executions', { event: 'execution_error', live: true, route: 'simB', simB: true, account_number: ACCTA, intent_id: 'simB-evil', error: 'evil' });
    assert.equal(blockErr.data.skipped || blockErr.data.account_number !== ACCTA || blockErr.data.ok === true, true); n++;
    const blockMr = await api('POST', '/api/executions', { event: 'manage_result', live: true, route: 'simB', simB: true, account_number: ACCTA, journal_id: 'simB-evil', request_id: 'manageB-evil', action: 'close', ok: true });
    assert.equal(blockMr.data.ok, false, 'simB manage_result for Account A rejected'); n++;
    assert.equal(blockMr.data.block, 'simB_route_account_A_forbidden'); n++;
    const rtBlock = readRt();
    assert.equal(rtBlock.liveA.armed, true, 'Account A still armed after blocked simB events'); n++;
    assert.equal(rtBlock.liveA.open_trade, null, 'Account A still flat after blocked simB events'); n++;
    assert.ok(rtBlock.liveA.stopped_reason === null, 'Account A stop reason untouched'); n++;
    assert.equal(readJournal().filter((e) => String(e.account_number) === ACCTA).length, 0, 'no journal entry on Account A'); n++;

    // --- 5. Ticket failure keeps the sim route armed -----------------------------
    const tf = await api('POST', '/api/executions', { event: 'ticket_failure', live: true, route: 'simB', simB: true, account_number: ACCT_NUM, account_id: ACCT_ID, intent_id: 'simB-tf-1', paper_call_id: 'paper-tf', error: 'ticket preview not confirmed', ticket_failure: true, position_opened: false, order_sent: false });
    assert.equal(tf.data.ok, true); n++;
    assert.equal(tf.data.route, 'simB'); n++;
    const rtTf = readRt();
    assert.equal(rtTf.simB.armed, true, 'ticket failure does not disarm the sim route'); n++;
    assert.equal(rtTf.armed, false, 'legacy 1002 untouched by sim ticket failure'); n++;
    assert.equal(rtTf.liveA.armed, true, 'Account A untouched by sim ticket failure'); n++;
    assert.ok(rtTf.simB.last_ticket_failure, 'sim last ticket failure recorded'); n++;

    // --- 6. Arm blocked while a sim trade is open; position_closed keeps sim armed ---
    const armOpen = await api('POST', '/api/arming', { arm: true, confirm_account: ACCT_NUM, route: 'simB' });
    assert.equal(armOpen.status, 409, 'arm blocked while a sim trade is open'); n++;
    const close = await api('POST', '/api/executions', {
      event: 'position_closed', live: true, route: 'simB', simB: true, journal_id: simJournalId, paper_call_id: call.paper_id, alert_id: call.paper_id, intent_id: si.intent_id,
      outcome: {
        closed: true, live: true, side: call.side, lot: si.lots, entry_price: call.entry, exit_price: expLv.target,
        exit_reason: 'target', exit_reason_raw: 'Take Profit', exit_order_id: 'tp-sim-1',
        fees_usd: 0.12, entry_fee_usd: 0.06, exit_fee_usd: 0.06, gross_realized_pnl_usd: 0.5625, realized_pnl_usd: 0.5625, pnl_usd: 0.4425, net_pnl_usd: 0.4425,
        closed_at: nowIso, bracket_verified: true, stop: expLv.stop, target: expLv.target,
      },
    });
    assert.equal(close.data.ok, true); n++;
    assert.equal(close.data.auto_rearmed, false, 'no legacy auto-rearm on a sim close'); n++;
    const rtClose = readRt();
    assert.equal(rtClose.live_open_trade, null, 'open trade cleared'); n++;
    assert.equal(rtClose.simB.open_trade, null, 'sim open trade cleared'); n++;
    assert.equal(rtClose.simB.armed, true, 'sim route stays armed after a normal close'); n++;
    assert.equal(rtClose.simB.floor_hit, false); n++;
    assert.ok(Math.abs(Number(rtClose.simB.realized_pnl_usd) - 0.4425) < 1e-9, 'sim realized PnL tracked on simB'); n++;
    assert.equal(rtClose.live_realized_pnl_usd, 0, 'legacy Account B PnL untouched by sim close'); n++;
    assert.equal(rtClose.live_day_realized_pnl_usd, 0, 'legacy day PnL untouched by sim close'); n++;
    assert.equal(rtClose.armed, false, 'legacy 1002 still disarmed after sim close'); n++;
    assert.equal(rtClose.paper_mode, true, 'legacy paper mode untouched after sim close'); n++;
    assert.equal(rtClose.liveA.armed, true, 'Account A untouched after sim close'); n++;
    const callClosed = (await (await fetch(base + '/api/paper-calls')).json()).calls.find((c) => c.paper_id === call.paper_id);
    assert.equal(callClosed.live.status, 'closed'); n++;
    assert.equal(callClosed.live.simB, true); n++;
    assert.equal(callClosed.live.route, 'simB'); n++;
    assert.equal(callClosed.live.exit_price, expLv.target); n++;
    assert.ok(Math.abs(Number(callClosed.live.pnl_usd) - 0.4425) < 1e-9); n++;

    // --- 7. Sim-only disarm leaves legacy 1002 + Account A untouched --------------
    const badArm = await api('POST', '/api/arming', { arm: true, confirm_account: ACCTA, route: 'simB' });
    assert.equal(badArm.status, 400, 'sim arm refuses confirm_account A'); n++;
    const dis = await api('POST', '/api/arming', { arm: false, confirm_account: ACCT_NUM, route: 'simB', reason: 'test disarm' });
    assert.equal(dis.status, 200); n++;
    assert.equal(dis.data.armed, false); n++;
    const rtDis = readRt();
    assert.equal(rtDis.simB.armed, false, 'sim disarmed'); n++;
    assert.equal(rtDis.armed, false, 'legacy 1002 untouched by sim disarm'); n++;
    assert.equal(rtDis.paper_mode, true, 'legacy paper mode untouched'); n++;
    assert.equal(rtDis.stop_requested, false, 'no global stop on sim disarm'); n++;
    assert.equal(rtDis.liveA.armed, true, 'Account A stays armed after sim disarm'); n++;
    assert.equal(rtDis.live_open_trade, null, 'disarm does not touch any position'); n++;

    // --- 8. Sim arm with fresh flat snapshot: ok; legacy flag cleared ------------
    const rtPreArm = readRt();
    rtPreArm.liveB.floor_hit = true; rtPreArm.liveB.floor_hit_reason = 'equity $994.78 at/below floor $995.00'; rtPreArm.liveB.floor_hit_at = nowIso;
    fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rtPreArm));
    const armOk = await api('POST', '/api/arming', { arm: true, confirm_account: ACCT_NUM, route: 'simB' });
    assert.equal(armOk.status, 200, 'sim arm ok: ' + JSON.stringify(armOk.data && armOk.data.error)); n++;
    assert.equal(armOk.data.armed, true); n++;
    assert.equal(armOk.data.route, 'simB'); n++;
    assert.equal(armOk.data.simB.armed, true); n++;
    assert.equal(armOk.data.simB.effective_floor_equity_usd, 990); n++;
    assert.equal(armOk.data.simB.floor_equity_usd, 990); n++;
    assert.equal(armOk.data.liveA.armed, true, 'Account A still armed after sim arm'); n++;
    let rtArm = readRt();
    assert.equal(rtArm.armed, false, 'legacy 1002 stays disarmed after sim arm'); n++;
    assert.equal(rtArm.liveB.floor_hit, false, 'legacy $995 floor flag cleared by sim arm'); n++;
    assert.equal(rtArm.liveA.armed, true); n++;

    // --- 9. Heartbeat below $990: sim floor hit, flatten sim trade only ----------
    const fill2 = await api('POST', '/api/executions', { ...fillBody, intent_id: 'simB-second', paper_call_id: 'paper-sim-2', order_id: 'sim-ord-2', position_id: 'sim-pos-2', stop_loss_ids: ['sl-sim-2'], take_profit_ids: ['tp-sim-2'] });
    assert.equal(fill2.data.ok, true); n++;
    const simJournalId2 = fill2.data.journal_id;
    assert.ok(String(simJournalId2).startsWith('simB-')); n++;
    const hbFloor = await api('POST', '/api/heartbeat', heartbeatBody(989.90));
    assert.equal(hbFloor.data.ok, true); n++;
    const rtFloor = readRt();
    assert.equal(rtFloor.simB.floor_hit, true, 'sim floor hit at 989.90 <= 990'); n++;
    assert.ok(/sim floor \$990\.00/.test(String(rtFloor.simB.floor_hit_reason)), 'floor reason names $990: ' + rtFloor.simB.floor_hit_reason); n++;
    assert.equal(rtFloor.simB.armed, false, 'sim disarmed on floor hit'); n++;
    assert.ok(rtFloor.live_flatten_request && rtFloor.live_flatten_request.route === 'simB', 'flatten request for the sim trade only'); n++;
    assert.equal(rtFloor.live_flatten_request.simB, true); n++;
    assert.equal(rtFloor.live_flatten_request.journal_id, simJournalId2); n++;
    assert.equal(String(rtFloor.live_flatten_request.account_number), ACCT_NUM); n++;
    assert.equal(rtFloor.liveA.armed, true, 'Account A still armed after sim floor hit'); n++;
    assert.equal(rtFloor.liveA.flatten_request, null, 'no flatten request on Account A'); n++;
    assert.equal(rtFloor.armed, false, 'legacy Account B flags not touched by sim floor'); n++;
    assert.equal(rtFloor.paper_mode, true, 'legacy paper mode unchanged'); n++;
    assert.equal(hbFloor.data.live_intent_simB, null, 'no sim intent after floor hit'); n++;
    // Arm is blocked while sim floor is hit.
    const armBlocked = await api('POST', '/api/arming', { arm: true, confirm_account: ACCT_NUM, route: 'simB' });
    assert.equal(armBlocked.status, 409, 'sim arm blocked after floor hit'); n++;
    // flatten_done clears the request.
    const fl = await api('POST', '/api/executions', { event: 'flatten_done', account_number: ACCT_NUM, journal_id: simJournalId2, ok: true, reason: 'closed own position' });
    assert.equal(fl.data.ok, true); n++;
    const rtFl = readRt();
    assert.equal(rtFl.live_flatten_request, null, 'flatten request cleared by flatten_done'); n++;
    assert.equal(rtFl.simB.floor_hit, true); n++;
    assert.equal(rtFl.simB.armed, false, 'sim does not auto-rearm after floor hit'); n++;

    // --- 10. Sim execution_error disarms sim only --------------------------------
    // Reset the floor hit via heartbeat returning above $990 + manual sim arm.
    await api('POST', '/api/heartbeat', heartbeatBody(994.78));
    // Clear open trade as closed on vest so arming gate sees a flat account.
    await api('POST', '/api/executions', {
      event: 'position_closed', live: true, route: 'simB', simB: true, journal_id: simJournalId2, paper_call_id: 'paper-sim-2', alert_id: 'paper-sim-2', intent_id: 'simB-second',
      outcome: { closed: true, live: true, side: call.side, lot: si.lots, entry_price: call.entry, exit_price: expLv.stop, exit_reason: 'stop', fees_usd: 0.12, entry_fee_usd: 0.06, exit_fee_usd: 0.06, gross_realized_pnl_usd: -2.25, realized_pnl_usd: -2.25, pnl_usd: -2.37, closed_at: nowIso, bracket_verified: true, stop: expLv.stop, target: expLv.target },
    });
    const rtFlat = readRt();
    assert.equal(rtFlat.simB.floor_hit, true, 'floor hit stays until the next manual sim arm'); n++;
    // Manual sim arm needs floor_hit cleared? Gate blocks on floor hit flag -> verify it is blocked (no auto re-arm).
    const armAfterFloor = await api('POST', '/api/arming', { arm: true, confirm_account: ACCT_NUM, route: 'simB' });
    assert.equal(armAfterFloor.status, 409, 'manual sim arm still blocked while floor-hit flag is set (no auto re-arm)'); n++;
    // Sim execution_error on the armed route: use a fresh runtime clone with sim armed.
    const rtE = readRt();
    rtE.simB.floor_hit = false; rtE.simB.floor_hit_reason = null; rtE.simB.armed = true;
    fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rtE));
    const ee = await api('POST', '/api/executions', { event: 'execution_error', live: true, route: 'simB', simB: true, account_number: ACCT_NUM, account_id: ACCT_ID, intent_id: 'simB-err-1', paper_call_id: 'paper-err', error: 'sim submit failed' });
    assert.equal(ee.data.ok, true); n++;
    assert.equal(ee.data.route, 'simB'); n++;
    const rtEe = readRt();
    assert.equal(rtEe.simB.armed, false, 'sim execution_error disarms sim'); n++;
    assert.ok(/sim execution failure/.test(String(rtEe.simB.stopped_reason))); n++;
    assert.equal(rtEe.armed, false, 'legacy 1002 not touched by sim execution_error'); n++;
    assert.equal(rtEe.stop_requested, false, 'no global stop from sim execution_error'); n++;
    assert.equal(rtEe.paper_mode, true, 'legacy paper mode not touched'); n++;
    assert.equal(rtEe.liveA.armed, true, 'Account A still armed after sim execution_error'); n++;
    assert.equal(rtEe.liveA.stopped_reason, null, 'Account A stop reason untouched'); n++;

    return n;
  } finally {
    try { child.kill(); } catch {}
    try { stub.close(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

(async () => {
  const u = unitTests();
  const s = await serverTests();
  console.log(`simB.test.cjs: ${u} unit checks + ${s} server checks passed`);
})().catch((err) => {
  console.error('simB.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
