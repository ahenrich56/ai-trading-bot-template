/*
 * Live floor-only stop + new 20% power size rule tests (2026-12-22):
 * 1. Pure sizing: base = 20% of (50 x equity) = 10x equity as order value,
 *    cut lots if loss at stop > room (equity - floor), rounded DOWN to lot step,
 *    never send when risk at stop exceeds room, margin at 50x, room left.
 * 2. Server Account B floor hit while flat: disarmed (dry run + paper mode),
 *    floor_hit recorded, no flatten request, no auto re-arm, heartbeat does not
 *    re-arm, manual arming blocked until equity is above $995, manual arming
 *    above the floor clears floor_hit.
 * 3. Server Account B floor hit with a bot trade open: disarm + flatten
 *    request for ONLY that bot journal; flatten_done clears the request; no
 *    position_closed auto re-arm after a floor hit.
 * 4. No day loss stop and no hard stop: realized loss -$7 and day loss -$5 do
 *    not disarm, do not block new intents, and do not block auto re-arm.
 * 5. order_filled for Account B and Account A stores lots, order value USD,
 *    margin at 50x, risk at stop USD, room left in journal, runtime open trade
 *    and /api/state, and the pending intent exposes the sizing fields.
 * Run: node tests/live-floor-sizing.test.cjs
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
  const near = (a, b, eps = 1e-9) => Math.abs(Number(a) - Number(b)) <= eps;
  assert.equal(Risk.LIVE_EQUITY_FLOOR_USD, 995);
  assert.equal(Risk.LIVEA_DRAWDOWN_STOP_USD, 0, 'Account A stored floor = baseline (zero drawdown, auto-disarm off)');
  assert.equal(Risk.LIVE_SIZE_POWER_PERCENT, 20);
  assert.equal(Risk.LIVE_SIZE_LEVERAGE, 50);
  assert.equal(Risk.LIVE_SIZE_ORDER_MULTIPLIER, 10);
  assert.equal(Risk.LIVE_DAY_STOP_LOSS_USD, undefined, 'no day stop constant');
  assert.equal(Risk.LIVE_HARD_STOP_LOSS_USD, undefined, 'no hard stop constant');
  assert.equal(Risk.LIVE_HARD_STOP_EQUITY_DROP_USD, undefined, 'no hard stop equity drop constant');
  assert.equal(Risk.LIVE_TOTAL_OPEN_RISK_USD, undefined, 'no max open risk constant');
  n += 7;

  // Account B, equity 1000, floor 995 -> room 5. entry 28206.5 stop 28145.5 (61 pts).
  const sB = Risk.sizeLiveOrder({ equity: 1000, floorEquity: 995, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(sB.ok, true, JSON.stringify(sB));
  assert.equal(sB.baseOrderValueUsd, 10000, '20% of 50 x 1000');
  assert.equal(sB.baseLots, 0.3545, 'floor(10000 / 28206.5) to 0.0001');
  assert.equal(sB.baseRiskAtStopUsd, 21.62, '0.3545 x 61 = 21.62 > room 5');
  assert.equal(sB.lots, 0.0819, 'cut to floor(5 / 61) = 0.0819 lots, rounded down');
  assert.equal(sB.stopAdjusted, true);
  assert.equal(sB.orderValueUsd, 2310.11);
  assert.equal(sB.marginUsd, 46.2, 'order value / 50');
  assert.equal(sB.riskAtStopUsd, 5);
  assert.equal(sB.roomUsd, 5);
  assert.equal(sB.roomLeftAfterStopUsd, 0);
  assert.ok(sB.riskAtStopUsd <= sB.roomUsd + 1e-9);
  n += 12;

  // Account A, equity 1056.62, floor 1016.62 -> room 40. Same entry/stop.
  const sA = Risk.sizeLiveOrder({ equity: 1056.62, floorEquity: 1016.62, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(sA.ok, true, JSON.stringify(sA));
  assert.equal(sA.baseLots, 0.3746);
  assert.equal(sA.lots, 0.3746, 'loss at stop 22.85 fits the 40 room, keep 20% base');
  assert.equal(sA.stopAdjusted, false);
  assert.equal(sA.orderValueUsd, 10566.15);
  assert.equal(sA.marginUsd, 211.32);
  assert.equal(sA.riskAtStopUsd, 22.85);
  assert.equal(sA.roomUsd, 40);
  assert.equal(sA.roomLeftAfterStopUsd, 17.15);
  n += 9;

  // Narrow stop: base stays.
  const narrow = Risk.sizeLiveOrder({ equity: 1000, floorEquity: 995, entryPrice: 28206.5, stopPrice: 28195.5 });
  assert.equal(narrow.ok, true);
  assert.equal(narrow.lots, 0.3545);
  assert.equal(narrow.stopAdjusted, false);
  assert.ok(narrow.riskAtStopUsd <= narrow.roomUsd + 1e-9);
  n += 3;

  // Wide stop: cut and rounded DOWN, never above room.
  const wide = Risk.sizeLiveOrder({ equity: 1000, floorEquity: 995, entryPrice: 28206.5, stopPrice: 25000 });
  assert.equal(wide.ok, true, JSON.stringify(wide));
  assert.equal(wide.lots, 0.0015);
  assert.equal(wide.stopAdjusted, true);
  assert.ok(wide.riskAtStopUsd <= wide.roomUsd + 1e-9);
  n += 3;

  // Thin account / tiny room: never send if risk at stop > room.
  const tiny = Risk.sizeLiveOrder({ equity: 995.01, floorEquity: 995, entryPrice: 28206.5, stopPrice: 1000 });
  assert.equal(tiny.ok, false, JSON.stringify(tiny));
  assert.ok(/room|smallest/i.test(tiny.reason || ''));
  const atFloor = Risk.sizeLiveOrder({ equity: 995, floorEquity: 995, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(atFloor.ok, false, 'no new order at/below the floor');
  const belowFloor = Risk.sizeLiveOrder({ equity: 990, floorEquity: 995, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(belowFloor.ok, false, 'no new order below the floor');
  const noEquity = Risk.sizeLiveOrder({ equity: null, floorEquity: 995, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(noEquity.ok, false, 'equity required');
  n += 5;

  // Rounding is always DOWN to Vest lot step 0.0001.
  const odd = Risk.sizeLiveOrder({ equity: 1003.37, floorEquity: 995, entryPrice: 27777.77, stopPrice: 20000 });
  assert.equal(odd.ok, true, JSON.stringify(odd));
  const expectMax = Risk.floorToStep(8.37 / (27777.77 - 20000), Risk.LOT_STEP);
  assert.equal(odd.lots, expectMax, 'cut lots rounded DOWN to lot step');
  assert.equal(odd.stopAdjusted, true);
  assert.ok(odd.lots * odd.stopDistancePoints <= odd.roomUsd + 1e-9, 'risk at stop fits room');
  assert.ok(near(odd.lots * 10000, Math.floor(odd.lots * 10000), 1e-6), 'lots on 0.0001 grid');
  n += 4;

  // Room comes from actual equity - floor, not from $1000 - $995 when equity differs.
  const high = Risk.sizeLiveOrder({ equity: 1006, floorEquity: 995, entryPrice: 28206.5, stopPrice: 28145.5 });
  assert.equal(high.ok, true);
  assert.equal(high.roomUsd, 11);
  assert.equal(high.baseLots, 0.3566, 'floor(10060 / 28206.5) = 0.3566');
  assert.equal(high.lots, 0.1803, 'loss at stop exceeds the 11 room, cut to floor(11 / 61) = 0.1803');
  assert.equal(high.riskAtStopUsd, 11);
  assert.equal(high.roomLeftAfterStopUsd, 0);
  n += 6;

  console.log(`live-floor-sizing.test.cjs: ${n} sizing unit checks passed`);
  return n;
}

function freshSnapshot(nowIso, equity, openPositions) {
  return {
    account_number: ACCT_NUM, account_id: ACCT_ID, account_type: 'Funded',
    equity, starting_equity: 1000, max_drawdown_limit: 990, drawdown_limit_source: 'Vest account data',
    open_positions: openPositions, snapshot_at: nowIso, snapshot_fresh: true, snapshot_age_ms: 0,
    updated_at: nowIso, source: 'test',
  };
}

function openTradeB(journalId, paperId) {
  return {
    live: true, account_number: ACCT_NUM, account_id: ACCT_ID,
    journal_id: journalId, paper_call_id: paperId, intent_id: 'intent-' + paperId,
    alert_id: paperId, side: 'long', lots: 0.0819, lot: 0.0819,
    entry_price: 28206.5, entry_price_source: 'Vest Trade History readback', fees_usd: 0.01,
    stop: 28145.5, target: 28300, planned_risk_usd: 5,
    order_value_usd: 2310.11, margin_usd: 46.2, risk_at_stop_usd: 5, room_usd: 5, room_left_usd: 0,
    base_order_value_usd: 5000, base_lots: 0.1772, stop_distance_points: 61, stop_adjusted: true,
    drawdown_floor_usd: 995, equity_at_sizing_usd: 1000, size_power_percent: 20, size_leverage: 50, order_multiplier: 10,
    bracket_verified: true, stop_loss_ids: ['sl-1'], take_profit_ids: ['tp-1'],
    order_id: 'ord-1', position_id: 'pos-1', command_id: 'cmd-1',
    opened_at: new Date().toISOString(), reason: 'test open trade',
  };
}

async function serverTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-floor-sizing-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify([
    { id: 'acc-1001-example', number: '1001', type: 'Funded', balance: 1056.62, startingBalance: 1040, source: 'vest' },
    { id: 'acc-1002-example', number: '1002', type: 'Funded', balance: 1000, startingBalance: 1000, status: 'active', source: 'vest' },
  ]));
  fs.writeFileSync(path.join(tmp, 'proofs.json'), JSON.stringify({
    tests_passed: true, tests_at: nowIso,
    dry_run_payload_at: nowIso,
    dry_run_payload: { stopLosses: [{ executionType: 'market', triggerPrice: '28145.5' }], takeProfits: [{ executionType: 'market', triggerPrice: '28300' }] },
    dry_run_ticket_plan: { accountText: '1002 Account 1002', side: 'long', payload: { stopLosses: [{}], takeProfits: [{}] } },
  }));
  // A 5m paper take near current price; server creates a live intent only when armed and flat.
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), JSON.stringify({
    paper_id: 'paper-size-1', alert_id: 'eval-size-1', loop: '5m_eval', instrument: 'ndx',
    data_symbol: Risk.SYMBOL, display_symbol: 'NAS100-PERP', side: 'long', decision_action: 'take', paper_action: 'take',
    entry: 28206.5, stop: 28145.5, target: 28300, paper_lot: 0.0184, risk_usd: 1.2, risk_cap_usd: 10,
    score_status: 'scored', created_at: nowIso, bar_time: nowIso, decision_at: nowIso,
  }) + '\n');
  fs.writeFileSync(path.join(tmp, 'journal.jsonl'), '');
  const baseRuntime = (over) => Object.assign({
    armed: true, dry_run: false, paper_mode: false, engine_running: true,
    stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
    live_halted: false, live_halt_reason: null,
    floor_hit: false, floor_hit_reason: null, floor_hit_at: null, live_flatten_request: null,
    day_key: Risk.tradingDayKey(now), live_day_key: Risk.tradingDayKey(now), day_start_equity: 1000, trades_today: 0,
    live_realized_pnl_usd: 0, live_day_realized_pnl_usd: 0, live_open_risk_usd: 0,
    live_closed_journal_ids: [],
    account_snapshot: freshSnapshot(nowIso, 1000, 0),
    last_quote: { bid: 28205.5, ask: 28206.5, at: nowIso, at_ms: now, source: 'vest_page_ws' },
    last_heartbeat_at: nowIso,
    extension_connected: true,
    liveA: {
      enabled: true, armed: true, drawdown_hit: false, stopped_reason: null, stopped_at: null,
      baseline_equity_usd: 1056.62, floor_equity_usd: 1016.62,
      account_snapshot: {
        account_number: ACCTA, account_id: ACCTA_ID, account_type: 'Funded', equity: 1056.62, starting_equity: 1040,
        max_drawdown_limit: 1000, open_positions: 0, positions_known: true,
        snapshot_at: nowIso, snapshot_fresh: true, snapshot_age_ms: 0, updated_at: nowIso, source: 'test',
      },
      open_trade: null, intent: null, pending_exit: null, flatten_request: null, realized_pnl_usd: 0,
    },
  }, over || {});
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(baseRuntime()));

  const port = 7300 + Math.floor(Math.random() * 200);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env, VEST_BOT_DATA: tmp, VEST_BOT_PORT: String(port),
      VEST_BOT_KLINES_URL: 'http://127.0.0.1:1/klines', VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_MODEL_PROVIDER: '', VEST_BOT_PAPER_LOOP_TICK_MS: '600000',
      VEST_BOT_AUTO_REARM_RETRY_MS: '200,400,800',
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
  const writeRt = (rt) => fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rt));
  const readJournal = () => fs.readFileSync(path.join(tmp, 'journal.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const heartbeatBody = (opts) => {
    const eq = opts.equity;
    const ts = new Date().toISOString();
    return {
      at: Date.now(), accountSnapshotAt: ts, equity: eq, equityRaw: opts.equityRaw, equitySource: opts.equitySource,
      marginAdjusted: opts.marginAdjusted, startingEquity: 1000, maxDrawdownLimit: 990,
      drawdownLimitSource: 'Vest account data', accountNumber: ACCT_NUM, accountId: ACCT_ID, accountType: 'Funded',
      openPositions: opts.openPositions || 0, engineRunning: false, powerOn: true, armed: false, dryRun: true,
      source: 'Vest /v3/capital/accounts/active + /v3/accounts + DOM',
      vestAccounts: { captured_at: ts, selected_account_number: ACCT_NUM, accounts: [] },
      quote: { bid: 28205.5, ask: 28206.5, at: ts, source: 'vest_page_ws' },
    };
  };
  const closeBody = (journalId, paperId, pnl, realized) => ({
    event: 'position_closed', live: true, journal_id: journalId, paper_call_id: paperId,
    alert_id: paperId, intent_id: 'intent-' + paperId,
    outcome: {
      closed: true, live: true, side: 'long', lot: 0.0819,
      entry_price: 28206.5, entry_price_source: 'Vest Trade History readback',
      exit_price: 28300, exit_price_source: 'Vest Trade History readback',
      exit_reason: 'target', exit_reason_raw: 'Take Profit', exit_order_id: 'tp-1',
      fees_usd: 0.03, entry_fee_usd: 0.01, exit_fee_usd: 0.02,
      gross_realized_pnl_usd: realized, realized_pnl_usd: realized, pnl_usd: pnl, net_pnl_usd: pnl,
      r_multiple: 1.5, balance_before: 511, balance_after: 505,
      closed_at: new Date().toISOString(), bracket_verified: true, stop: 28145.5, target: 28300,
    },
  });
  let n = 0;
  try {
    let st = null;
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(base + '/api/state');
        if (r.status === 200) { st = await r.json(); break; }
      } catch {}
      await sleep(150);
    }
    assert.ok(st && st.ok, 'test server is up: ' + logText.slice(-300)); n++;

    // ------------------------------------------------------------------
    // A. Floor hit while FLAT: disarm, floor_hit, no flatten request, no
    //    auto re-arm, heartbeat does not clear/re-arm, manual arming blocked
    //    at/below $995 and manual arming above $995 clears floor_hit.
    // ------------------------------------------------------------------
    writeRt(baseRuntime({
      armed: false, dry_run: true, paper_mode: true, engine_running: false,
      stop_requested: true, stop_source: 'auto', stopped_reason: 'extension heartbeat lost',
      stopped_at: nowIso, live_open_trade: null,
      account_snapshot: freshSnapshot(new Date().toISOString(), 994.9, 0),
    }));
    const hbA = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 994.9, openPositions: 0 }));
    assert.equal(hbA.status, 200);
    const rtA = readRt();
    assert.equal(rtA.armed, false, 'disarmed at floor while flat');
    assert.equal(rtA.dry_run, true);
    assert.equal(rtA.paper_mode, true);
    assert.equal(rtA.liveB && rtA.liveB.floor_hit, true, 'floor_hit set while flat (Account B scope)');
    assert.equal(rtA.floor_hit, undefined, 'legacy top-level floor_hit not written by Account B floor stop');
    assert.equal(rtA.liveB && rtA.liveB.stop_requested, true, 'Account B stop requested in liveB scope');
    assert.notEqual(rtA.stop_requested, true, 'legacy top-level stop_requested not written by Account B floor stop');
    assert.match((rtA.liveB && rtA.liveB.floor_hit_reason) || '', /\$994\.90|floor/i, 'floor hit reason recorded');
    assert.equal(rtA.liveB && rtA.liveB.stop_source, 'floor', 'stop source floor');
    assert.equal(rtA.live_flatten_request || null, null, 'no flatten request when no bot trade is open');
    assert.equal(rtA.live_open_trade || null, null);
    assert.match(logText, /DRAWDOWN FLOOR: .*no bot trade open; flat, disarmed, no auto re-arm/, 'log says flat, disarmed, no auto re-arm');
    const stateA = (await api('GET', '/api/state')).data;
    assert.equal(stateA.live.floor_hit, true);
    assert.equal(stateA.live.limits.hard_stop_loss_usd, null);
    assert.equal(stateA.live.limits.day_stop_loss_usd, null);
    assert.equal(stateA.live.limits.total_open_risk_usd, null);
    assert.equal(stateA.live.armed, false);
    assert.ok(stateA.arming_requirements.missing.some((m) => /floor/i.test(m)), 'arming blocked at floor');
    // Heartbeat keeps it disarmed (no auto re-arm).
    const hbA2 = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 995.5, openPositions: 0 }));
    assert.equal(hbA2.status, 200);
    assert.equal(readRt().armed, false, 'heartbeat does not auto re-arm after floor hit');
    assert.equal(readRt().liveB && readRt().liveB.floor_hit, true, 'floor_hit stays until manual re-arm');
    // Manual arming above the floor is allowed and clears floor_hit.
    const armA = await api('POST', '/api/arming', { arm: true, confirm_account: ACCT_NUM });
    assert.equal(armA.status, 200, JSON.stringify(armA.data));
    assert.equal(armA.data.armed, true);
    const rtA2 = readRt();
    assert.equal(rtA2.armed, true, 'manual re-arm above the floor works');
    assert.equal(rtA2.liveB && rtA2.liveB.floor_hit, false, 'manual re-arm clears floor_hit (liveB scope)');
    assert.equal(rtA2.floor_hit, undefined, 'no legacy top-level floor_hit after manual re-arm');
    assert.equal(rtA2.live_flatten_request || null, null);
    n += 15;

    // ------------------------------------------------------------------
    // B. Floor hit WITH a bot trade open: disarm + flatten request for ONLY
    //    that bot journal; flatten_done clears the request; position close
    //    after a floor hit does NOT auto re-arm.
    // ------------------------------------------------------------------
    writeRt(baseRuntime({
      live_open_trade: openTradeB('live-paper-floor-1', 'paper-rearm-1'),
      account_snapshot: freshSnapshot(new Date().toISOString(), 996, 1),
    }));
    await api('POST', '/api/heartbeat', heartbeatBody({ equity: 996, openPositions: 1 }));
    assert.equal(readRt().floor_hit, false, 'not hit above floor');
    const hbB = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 994.75, openPositions: 1 }));
    assert.equal(hbB.status, 200);
    const rtB = readRt();
    assert.equal(rtB.armed, false, 'disarmed at floor with bot trade open');
    assert.equal(rtB.liveB && rtB.liveB.floor_hit, true);
    assert.equal(rtB.liveB && rtB.liveB.stop_source, 'floor');
    assert.equal(rtB.floor_hit, undefined, 'no legacy top-level floor_hit written');
    assert.ok(rtB.live_flatten_request, 'flatten request created for the bot trade');
    assert.equal(rtB.live_flatten_request.journal_id, 'live-paper-floor-1', 'flatten request targets ONLY the bot journal');
    assert.equal(rtB.live_flatten_request.flatten_scope, 'bot_trade_only_close_own_position');
    assert.equal(rtB.live_flatten_request.reason, 'drawdown_floor');
    assert.equal(rtB.live_flatten_request.account_number, ACCT_NUM);
    const stateB = (await api('GET', '/api/state')).data;
    assert.equal(stateB.live.flatten_request && stateB.live.flatten_request.journal_id, 'live-paper-floor-1');
    // Duplicate heartbeat does not create another request or duplicate the floor event.
    await api('POST', '/api/heartbeat', heartbeatBody({ equity: 994.5, openPositions: 1 }));
    assert.equal(readRt().live_flatten_request.journal_id, 'live-paper-floor-1');
    assert.ok(!/AUTO RE-ARMED live/.test(logText), 'no auto re-arm log after floor hit');
    // Extension reports flatten done (own position only) -> request cleared.
    const fd = await api('POST', '/api/executions', { event: 'flatten_done', account_number: ACCT_NUM, journal_id: 'live-paper-floor-1', ok: true, reason: 'bot trade closed (own position only)' });
    assert.equal(fd.status, 200, JSON.stringify(fd.data));
    const rtB2 = readRt();
    assert.equal(rtB2.live_flatten_request, null, 'flatten request cleared on flatten_done');
    assert.equal(rtB2.live_flatten_done_ok, true);
    assert.equal(rtB2.liveB && rtB2.liveB.floor_hit, true, 'floor_hit stays set after flatten');
    // Position closed event after the floor: no auto re-arm.
    const clB = await api('POST', '/api/executions', closeBody('live-paper-floor-1', 'paper-rearm-1', -1, -1));
    assert.equal(clB.status, 200, JSON.stringify(clB.data));
    assert.equal(clB.data.auto_rearmed, false, 'no auto re-arm after floor hit');
    assert.equal(readRt().armed, false, 'stays disarmed after close');
    assert.equal(readRt().liveB && readRt().liveB.floor_hit, true, 'floor_hit kept');
    const blockedB = (logText.match(/AUTO RE-ARM blocked after close of live-paper-floor-1: [^\n]+/g) || []).pop() || '';
    assert.match(blockedB, /drawdown floor hit: no auto re-arm/, 'blocked log names floor hit: ' + blockedB);
    n += 17;

    // ------------------------------------------------------------------
    // C. No day stop, no hard stop: realized loss -$7 and day loss -$5 do
    //    not disarm, do not block, and auto re-arm still works.
    // ------------------------------------------------------------------
    writeRt(baseRuntime({
      armed: false, dry_run: true, paper_mode: true,
      live_realized_pnl_usd: 0.5, live_day_realized_pnl_usd: -3.01,
      live_open_trade: openTradeB('live-paper-nostop-1', 'paper-rearm-1'),
      account_snapshot: freshSnapshot(new Date().toISOString(), 1001, 1),
    }));
    await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1001, openPositions: 1 }));
    const rtC0 = readRt();
    assert.equal(rtC0.floor_hit, false, 'no floor hit above $995');
    assert.equal(rtC0.stopped_for_day, false, 'no day stop on heartbeat');
    assert.equal(rtC0.live_halted, false, 'no hard stop on heartbeat');
    const clC = await api('POST', '/api/executions', closeBody('live-paper-nostop-1', 'paper-rearm-1', -6, -7.5));
    assert.equal(clC.status, 200, JSON.stringify(clC.data));
    const rtC = readRt();
    assert.equal(rtC.stopped_for_day, false, 'no day stop flag');
    assert.equal(rtC.floor_hit, false, 'no floor hit');
    assert.equal(rtC.live_halted, false, 'no hard stop flag');
    assert.equal(clC.data.auto_rearmed, true, 'auto re-arm works with realized loss > $7 and day loss > $5: ' + JSON.stringify(clC.data.auto_rearm_blocked));
    assert.equal(rtC.armed, true);
    assert.ok(!/DAY STOP/.test(logText), 'no day stop log line');
    assert.ok(!/live disarmed for the rest of the day/.test(logText), 'no day disarm log line');
    n += 8;

    // ------------------------------------------------------------------
    // D. Sizing recorded on order_filled for Account B: journal, runtime
    //    open trade and /api/state all carry lots, order value, margin,
    //    risk at stop and room left.
    // ------------------------------------------------------------------
    writeRt(baseRuntime({ armed: false, dry_run: true, paper_mode: true, live_open_trade: null }));
    const filledB = await api('POST', '/api/executions', {
      event: 'order_filled', live: true, account_number: ACCT_NUM, account_id: ACCT_ID,
      intent_id: 'intent-1002-size', paper_call_id: 'paper-1002-size', alert_id: 'paper-1002-size',
      side: 'long', lot: 0.0819, lots: 0.0819, entry_price: 28206.5, entry_price_source: 'Vest Trade History readback',
      ref_price: 28206.5, fees_usd: 0.01, stop: 28145.5, target: 28300,
      bracket: true, bracket_verified: true, stop_loss_ids: ['sl-1002'], take_profit_ids: ['tp-1002'],
      order_id: 'ord-1002', position_id: 'pos-1002', command_id: 'cmd-1002',
      planned_risk_usd: 5, risk_at_stop_usd: 5,
      order_value_usd: 2310.11, margin_usd: 46.2, room_usd: 5, room_left_usd: 0,
      base_order_value_usd: 5000, base_lots: 0.1772, stop_distance_points: 61, stop_adjusted: true,
      drawdown_floor_usd: 995, equity_at_sizing_usd: 1000,
      size_power_percent: 20, size_leverage: 50, order_multiplier: 10,
      request: { any: 1 }, response: { positionId: 'pos-1002' }, filled_at: nowIso,
    });
    assert.equal(filledB.status, 200, JSON.stringify(filledB.data));
    const jidB = filledB.data.journal_id;
    assert.ok(jidB, 'journal id returned');
    const jB = readJournal().find((e) => e.id === jidB);
    assert.ok(jB && jB.execution, 'journal entry exists');
    const checkSizing = (obj, label, exp) => {
      assert.ok(Math.abs(Number(obj.lots) - exp.lots) < 1e-9, label + ' lots');
      assert.ok(Math.abs(Number(obj.order_value_usd) - exp.orderValueUsd) < 0.01, label + ' order value USD: ' + obj.order_value_usd);
      assert.ok(Math.abs(Number(obj.margin_usd) - exp.marginUsd) < 0.01, label + ' margin at 50x: ' + obj.margin_usd);
      assert.ok(Math.abs(Number(obj.risk_at_stop_usd) - exp.riskAtStopUsd) < 0.01, label + ' risk at stop USD: ' + obj.risk_at_stop_usd);
      assert.ok(Math.abs(Number(obj.room_left_usd) - exp.roomLeftAfterStopUsd) < 0.01, label + ' room left USD: ' + obj.room_left_usd);
      assert.ok(Math.abs(Number(obj.room_usd) - exp.roomUsd) < 0.01, label + ' room USD');
      assert.equal(Number(obj.base_lots), exp.baseLots, label + ' base lots');
      assert.equal(obj.stop_adjusted, exp.stopAdjusted, label + ' stop_adjusted');
      assert.equal(Number(obj.size_power_percent), 20, label + ' power percent');
      assert.equal(Number(obj.size_leverage), 50, label + ' leverage');
      assert.equal(Number(obj.order_multiplier), 10, label + ' multiplier');
      assert.equal(Number(obj.drawdown_floor_usd), exp.floorUsd !== undefined ? exp.floorUsd : 995, label + ' floor');
      assert.ok(obj.sizing && typeof obj.sizing === 'object', label + ' sizing object');
    };
    const expB = { lots: 0.0819, orderValueUsd: 2310.11, marginUsd: 46.2, riskAtStopUsd: 5, roomUsd: 5, roomLeftAfterStopUsd: 0, baseLots: 0.1772, stopAdjusted: true };
    checkSizing(jB.execution, 'journal 1002 execution', expB);
    const rtD = readRt();
    checkSizing(rtD.live_open_trade, 'runtime 1002 open_trade', expB);
    const stD = (await api('GET', '/api/state')).data;
    assert.equal(stD.live.open_trade.journal_id, jidB);
    checkSizing(stD.live.open_trade, 'state 1002 open_trade', expB);
    n += 16;

    // ------------------------------------------------------------------
    // E. Sizing recorded on order_filled for Account A.
    // ------------------------------------------------------------------
    writeRt(baseRuntime({ armed: false, dry_run: true, paper_mode: true, live_open_trade: null }));
    const filledA = await api('POST', '/api/executions', {
      event: 'order_filled', live: true, account_number: ACCTA, account_id: ACCTA_ID,
      intent_id: 'intent-1001-size', paper_call_id: 'paper-1001-size', alert_id: 'paper-1001-size',
      side: 'long', lot: 0.3604, lots: 0.3604, entry_price: 28206.5, entry_price_source: 'Vest Trade History readback',
      ref_price: 28206.5, fees_usd: 0.03, stop: 28145.5, target: 28300,
      bracket: true, bracket_verified: true, stop_loss_ids: ['sl-1001'], take_profit_ids: ['tp-1001'],
      order_id: 'ord-1001', position_id: 'pos-1001', command_id: 'cmd-1001',
      planned_risk_usd: 21.98, risk_at_stop_usd: 21.98,
      order_value_usd: 10165.62, margin_usd: 203.31, room_usd: 40, room_left_usd: 18.02,
      base_order_value_usd: 10166.20, base_lots: 0.3604, stop_distance_points: 61, stop_adjusted: false,
      drawdown_floor_usd: 1016.62, equity_at_sizing_usd: 1056.62,
      size_power_percent: 20, size_leverage: 50, order_multiplier: 10,
      request: { any: 1 }, response: { positionId: 'pos-1001' }, filled_at: nowIso,
    });
    assert.equal(filledA.status, 200, JSON.stringify(filledA.data));
    const jidA = filledA.data.journal_id;
    assert.ok(String(jidA).startsWith('live-1001-'), 'Account A journal id uses live-1001- prefix: ' + jidA);
    const jA = readJournal().find((e) => e.id === jidA);
    assert.ok(jA && jA.execution, 'Account A journal entry exists');
    assert.equal(jA.account_number, ACCTA);
    const expA = { lots: 0.3604, orderValueUsd: 10165.62, marginUsd: 203.31, riskAtStopUsd: 21.98, roomUsd: 40, roomLeftAfterStopUsd: 18.02, baseLots: 0.3604, stopAdjusted: false, floorUsd: 1016.62 };
    checkSizing(jA.execution, 'journal 1001 execution', expA);
    const rtE = readRt();
    checkSizing(rtE.liveA.open_trade, 'runtime 1001 open_trade', expA);
    const stE = (await api('GET', '/api/state')).data;
    assert.equal(stE.live_accounts['1001'].open_trade.journal_id, jidA);
    checkSizing(stE.live_accounts['1001'].open_trade, 'state 1001 open_trade', expA);
    // State includes sizing previews for both accounts with the current quote.
    assert.ok(stE.live.sizing_preview && stE.live.sizing_preview.base_order_value_usd > 0, 'Account B sizing preview present');
    const prevA = stE.live_accounts['1001'].sizing_preview;
    assert.ok(prevA && prevA.size_rule === 'room_fraction' && prevA.fixed_risk_usd === null, 'Account A room-fraction sizing preview present');
    assert.equal(prevA.risk_fraction, 0.5, 'preview shows default risk_fraction 0.5');
    assert.equal(prevA.hard_floor_equity_usd, 1000, 'preview hard floor is Vest $1000');
    assert.equal(prevA.room_usd, 56.62, 'preview room = $1056.62 - $1000 = $56.62');
    assert.equal(prevA.risk_budget_usd, 28.31, 'preview default risk = 0.5 x $56.62 = $28.31');
    assert.ok(prevA.lots > 0 && Math.abs(prevA.lots * prevA.stop_distance_points - prevA.risk_budget_usd) <= 0.01, 'Account A preview lots sized for the chosen fraction of room at stop');
    n += 11;

    // ------------------------------------------------------------------
    // F. Regression: /v3/accounts amount is available margin while the bot
    //    trade is open. Locked margin ($46.20) must NOT trip the $995 floor;
    //    an open trade at a real floor-level loss MUST trip it and flatten
    //    only the bot trade.
    // ------------------------------------------------------------------
    writeRt(baseRuntime({
      live_open_trade: openTradeB('live-paper-margin-1', 'paper-margin-1'),
      account_snapshot: freshSnapshot(new Date().toISOString(), 1002.59, 1),
    }));
    // Reported /v3/accounts amount $956.39 = true equity $1002.59 - locked margin $46.20.
    const hbF1 = await api('POST', '/api/heartbeat', heartbeatBody({
      equity: 956.39, equityRaw: 956.39, equitySource: 'api_amount', marginAdjusted: false, openPositions: 1,
    }));
    assert.equal(hbF1.status, 200, JSON.stringify(hbF1.data));
    const rtF1 = readRt();
    assert.equal(rtF1.floor_hit, false, 'locked margin does not trip the $995 floor');
    assert.equal(rtF1.armed, true, 'Account B stays armed with locked margin below the raw floor');
    assert.equal(rtF1.stop_requested, false, 'no stop requested on locked margin');
    assert.equal(rtF1.live_flatten_request || null, null, 'no flatten request on locked margin');
    assert.ok(Math.abs(Number(rtF1.account_snapshot.equity) - 1002.59) < 1e-6, 'floor equity adds back own locked margin: ' + rtF1.account_snapshot.equity);
    assert.ok(Math.abs(Number(rtF1.account_snapshot.equity_readback) - 956.39) < 1e-6, 'raw readback stored');
    assert.equal(rtF1.account_snapshot.margin_adjusted, true, 'snapshot marks margin-adjusted readback');
    assert.ok(Math.abs(Number(rtF1.account_snapshot.locked_margin_added_usd) - 46.2) < 1e-6, 'locked margin added recorded: ' + rtF1.account_snapshot.locked_margin_added_usd);
    assert.equal(rtF1.account_snapshot.equity_source, 'api_amount');
    // An extension payload that already added back own locked margin is not double-counted.
    const hbF2 = await api('POST', '/api/heartbeat', heartbeatBody({
      equity: 1002.59, equityRaw: 956.39, equitySource: 'api_amount_plus_own_locked_margin', marginAdjusted: true, openPositions: 1,
    }));
    assert.equal(hbF2.status, 200, JSON.stringify(hbF2.data));
    const rtF2 = readRt();
    assert.equal(rtF2.floor_hit, false, 'normalized heartbeat stays above floor');
    assert.ok(Math.abs(Number(rtF2.account_snapshot.equity) - 1002.59) < 1e-6, 'normalized equity is not double-counted: ' + rtF2.account_snapshot.equity);
    // Real floor-level loss: available margin $947.80 + own locked margin $46.20 = $994.00 <= $995.
    const hbF3 = await api('POST', '/api/heartbeat', heartbeatBody({
      equity: 947.80, equityRaw: 947.80, equitySource: 'api_amount', marginAdjusted: false, openPositions: 1,
    }));
    assert.equal(hbF3.status, 200, JSON.stringify(hbF3.data));
    const rtF3 = readRt();
    assert.equal(rtF3.liveB && rtF3.liveB.floor_hit, true, 'real floor-level loss trips the floor (liveB scope)');
    assert.equal(rtF3.floor_hit, undefined, 'no legacy top-level floor_hit written');
    assert.notEqual(rtF3.stop_requested, true, 'no legacy top-level stop_requested written');
    assert.equal(rtF3.armed, false, 'Account B disarmed at real floor loss');
    assert.equal(rtF3.liveB && rtF3.liveB.stop_source, 'floor', 'stop source floor on real floor loss');
    assert.ok(Math.abs(Number(rtF3.account_snapshot.equity) - 994) < 1e-6, 'real floor equity recorded: ' + rtF3.account_snapshot.equity);
    assert.match((rtF3.liveB && rtF3.liveB.floor_hit_reason) || '', /\$994\.00 at\/below floor \$995\.00/, 'floor reason uses true equity: ' + (rtF3.liveB && rtF3.liveB.floor_hit_reason));
    assert.ok(rtF3.live_flatten_request && rtF3.live_flatten_request.journal_id === 'live-paper-margin-1', 'real floor loss requests flatten of ONLY the bot trade');
    assert.equal(rtF3.live_flatten_request.flatten_scope, 'bot_trade_only_close_own_position');
    assert.match(logText, /ACCOUNT B DRAWDOWN FLOOR: equity \$994\.00 at\/below floor \$995\.00/, 'floor log uses true equity');
    n += 17;

    return n;
  } finally {
    try { child.kill(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

(async () => {
  const u = unitTests();
  const s = await serverTests();
  console.log(`live-floor-sizing.test.cjs: ${u} unit checks + ${s} server checks passed`);
})().catch((err) => {
  console.error('live-floor-sizing.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
