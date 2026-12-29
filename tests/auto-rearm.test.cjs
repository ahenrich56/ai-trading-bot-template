/*
 * Auto re-arm, stale stop-incident cleanup and panel truth tests (2026-12-21):
 * 1. Server: a live heartbeat clears a stale automatic "extension heartbeat lost"
 *    stop reason once; repeated engine/stop calls and repeated paper_stop_incident
 *    events do not write repeat lines; one incident line per real transition.
 * 2. Server: after a clean live close on Account B the bot re-arms by itself with
 *    the same limits (20% power size rule, no per-trade risk cap, one live trade,
 *    $995 drawdown floor only — no day stop, no hard stop).
 * 3. Server: no auto re-arm after an operator stop (power off / disarm / stop button).
 * 4. Server: no auto re-arm at or below the $995 floor (equity <= $995); arms above it.
 * 4b. Server: no day stop and no hard stop — day realized loss -$5.00 or
 *    realized loss -$7.00 does NOT disarm and does NOT block auto re-arm.
 * 5. Extension: performStop writes one stop + one incident only on a real transition.
 * 6. Extension panel: stage/mode comes from the server runtime; an old model status
 *    (Dec 18) is not shown as FAILED.
 * Run: node tests/auto-rearm.test.cjs
 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.mjs');
const RULES = path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const Engine = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'engine.js'));
const Executor = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'executor.js'));
const ACCT_NUM = Risk.ACCOUNT_NUMBER;
const ACCT_ID = Risk.ACCOUNT_ID;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freshSnapshot(nowIso, equity, openPositions) {
  return {
    account_number: ACCT_NUM, account_id: ACCT_ID, account_type: 'Funded',
    equity, starting_equity: 1000, max_drawdown_limit: 990, drawdown_limit_source: 'Vest account data',
    open_positions: openPositions, snapshot_at: nowIso, snapshot_fresh: true, snapshot_age_ms: 0,
    updated_at: nowIso, source: 'test',
  };
}

function openTrade(journalId, paperId) {
  return {
    live: true, account_number: ACCT_NUM, account_id: ACCT_ID,
    journal_id: journalId, paper_call_id: paperId, intent_id: 'intent-' + paperId,
    alert_id: paperId, side: 'long', lots: 0.0075, lot: 0.0075,
    entry_price: 28022.5, entry_price_source: 'Vest Trade History readback', fees_usd: 0.0053,
    stop: 27900.75, target: 28205.25, planned_risk_usd: 0.9724, bracket_verified: true,
    stop_loss_ids: ['sl-1'], take_profit_ids: ['tp-1'], order_id: 'ord-1', position_id: 'pos-1',
    command_id: 'cmd-1', opened_at: '2026-12-21T15:05:07.531Z', reason: 'test open trade',
  };
}

function journalEntry(journalId, paperId, nowIso) {
  return {
    id: journalId, schema: 'vest-bot-journal-v3', stage: 3, kind: 'live_trade', live: true, test: false,
    account_number: ACCT_NUM, account_id: ACCT_ID, paper_call_id: paperId, intent_id: 'intent-' + paperId,
    created_at: nowIso, created_at_ny: nowIso, saved_at: nowIso, symbol: 'NAS100-PERP', data_symbol: Risk.SYMBOL,
    level_type: 'live_5m_call', level_label: 'Live 5m call (Account B)', direction_hint: 'long',
    price: 28022.5, close_price: 28022.5,
    decision: { status: 'trade', action: 'trade', side: 'long', entry_type: 'market', stop: 27900.75, target: 28205.25, lot: 0.0075, lots: 0.0075, reason: 'test', source: 'live_5m_loop', validation: { valid: true, errors: [], late: false }, at: nowIso },
    execution: {
      status: 'open', live: true, account_number: ACCT_NUM, account_id: ACCT_ID, paper_call_id: paperId,
      intent_id: 'intent-' + paperId, lots: 0.0075, lot: 0.0075, entry_price: 28022.5,
      entry_price_source: 'Vest Trade History readback', fees_usd: 0.0053, stop: 27900.75, target: 28205.25,
      bracket_verified: true, risk_at_stop_usd: 0.9724, filled_at: nowIso, reason: 'test',
    },
    outcome: null, reason: 'test',
  };
}

function closeBody(journalId, paperId, pnl, realized, equityAfter) {
  return {
    event: 'position_closed', live: true, journal_id: journalId, paper_call_id: paperId,
    alert_id: paperId, intent_id: 'intent-' + paperId,
    outcome: {
      closed: true, live: true, side: 'long', lot: 0.0075,
      entry_price: 28022.5, entry_price_source: 'Vest Trade History readback',
      exit_price: 28205.25, exit_price_source: 'Vest Trade History readback',
      exit_reason: 'target', exit_reason_raw: 'Take Profit', exit_order_id: 'tp-1',
      fees_usd: 0.03, entry_fee_usd: 0.01, exit_fee_usd: 0.02,
      gross_realized_pnl_usd: realized, realized_pnl_usd: realized, pnl_usd: pnl, net_pnl_usd: pnl,
      r_multiple: 1.37, balance_before: 511, balance_after: equityAfter,
      closed_at: new Date().toISOString(), bracket_verified: true, stop: 27900.75, target: 28205.25,
    },
  };
}

async function serverTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-auto-rearm-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify([
    { id: 'acc-1001-example', number: '1001', type: 'Funded', balance: 1040.48, startingBalance: 1040, source: 'vest' },
    { id: 'acc-1002-example', number: '1002', type: 'Funded', balance: 1000, startingBalance: 1000, status: 'active', source: 'vest' },
  ]));
  fs.writeFileSync(path.join(tmp, 'proofs.json'), JSON.stringify({
    tests_passed: true, tests_at: nowIso,
    dry_run_payload_at: nowIso,
    dry_run_payload: { stopLosses: [{ executionType: 'market', triggerPrice: '28248' }], takeProfits: [{ executionType: 'market', triggerPrice: '28298.75' }] },
    dry_run_ticket_plan: { accountText: '1002 Account 1002', side: 'long', payload: { stopLosses: [{}], takeProfits: [{}] } },
  }));
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), JSON.stringify({
    paper_id: 'paper-rearm-1', alert_id: 'eval-rearm-1', loop: '5m_eval', instrument: 'ndx',
    data_symbol: Risk.SYMBOL, display_symbol: 'NAS100-PERP', side: 'long', decision_action: 'take', paper_action: 'take',
    entry: 28022.5, stop: 27900.75, target: 28205.25, paper_lot: 0.0184, risk_usd: 0.9, risk_cap_usd: 10,
    score_status: 'scored', created_at: nowIso, bar_time: nowIso, decision_at: nowIso,
  }) + '\n');
  fs.writeFileSync(path.join(tmp, 'journal.jsonl'), JSON.stringify(journalEntry('live-paper-rearm-1', 'paper-rearm-1', nowIso)) + '\n');
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
    armed: false, dry_run: true, paper_mode: true, engine_running: false,
    stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
    day_key: Risk.tradingDayKey(now), day_start_equity: 1000, trades_today: 3,
    live_realized_pnl_usd: 1.26, live_closed_journal_ids: ['live-paper-eval-5m-1797854700000', 'live-paper-eval-5m-1797856500000'],
    account_snapshot: freshSnapshot(nowIso, 1002, 0),
  }));
  const port = 7000 + Math.floor(Math.random() * 200);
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
  const readCalls = () => {
    const lines = fs.readFileSync(path.join(tmp, 'paper-calls.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const byId = new Map();
    for (const c of lines) byId.set(c.paper_id, c);
    return [...byId.values()];
  };
  const readExec = () => {
    const f = path.join(tmp, 'executions.jsonl');
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  };
  const countLog = (re) => (logText.match(re) || []).length;
  const heartbeatBody = (opts) => {
    const eq = opts.equity;
    const ts = new Date().toISOString();
    return {
      at: Date.now(),
      accountSnapshotAt: ts,
      equity: eq,
      startingEquity: 1000,
      maxDrawdownLimit: 990,
      drawdownLimitSource: 'Vest account data',
      accountNumber: ACCT_NUM,
      accountId: ACCT_ID,
      accountType: 'Funded',
      openPositions: opts.openPositions,
      hasOpenPosition: opts.openPositions > 0,
      flatOnPage: opts.openPositions === 0,
      engineRunning: false,
      powerOn: true,
      armed: false,
      dryRun: true,
      tradesToday: 3,
      lastPrice: 28130,
      hasOpenTrade: opts.openPositions > 0,
      source: 'Vest /v3/capital/accounts/active + /v3/accounts + DOM',
      vestAccounts: { captured_at: ts, selected_account_number: ACCT_NUM, accounts: [] },
      quote: { bid: 28129.25, ask: 28130.75, at: ts, source: 'vest_page_ws' },
    };
  };
  const resetBase = (over) => {
    const t = new Date().toISOString();
    return Object.assign({
      armed: false, dry_run: true, paper_mode: true, engine_running: false,
      stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
      live_halted: false, live_halt_reason: null, floor_hit: false, floor_hit_reason: null, floor_hit_at: null, live_flatten_request: null,
      day_key: Risk.tradingDayKey(Date.now()), live_day_key: Risk.tradingDayKey(Date.now()), day_start_equity: 1000, trades_today: 3,
      live_realized_pnl_usd: 1.26, live_day_realized_pnl_usd: 0, live_open_risk_usd: 0.9724,
      live_closed_journal_ids: ['live-paper-eval-5m-1797854700000', 'live-paper-eval-5m-1797856500000'],
      live_open_trade: openTrade('live-paper-rearm-1', 'paper-rearm-1'),
      account_snapshot: freshSnapshot(t, 1001.2, 1),
    }, over || {});
  };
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
    // H (prepared first): retry after stale quote/heartbeat at close.
    // Run last, defined below before return.
    // ------------------------------------------------------------------

    // ------------------------------------------------------------------
    // A. Stale automatic stop clears once; repeats write nothing.
    // ------------------------------------------------------------------
    writeRt(resetBase({
      stop_requested: true, stop_source: 'auto', stopped_reason: 'extension heartbeat lost',
      stopped_at: new Date(Date.now() - 600000).toISOString(),
    }));
    const hbA1 = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1001.2, openPositions: 1 }));
    assert.equal(hbA1.status, 200);
    assert.equal(hbA1.data.runtime.stop_requested, false, 'fresh heartbeat clears the stale automatic stop reason');
    assert.equal(hbA1.data.runtime.armed, false, 'clearing the stale reason does not arm');
    assert.equal(readRt().stop_source, null, 'stale stop source cleared');
    assert.equal(countLog(/cleared stale automatic stop reason: extension heartbeat lost/g), 1, 'stale stop reason cleared exactly once');
    const hbA2 = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1001.2, openPositions: 1 }));
    assert.equal(hbA2.data.runtime.stop_requested, false);
    assert.equal(countLog(/cleared stale automatic stop reason/g), 1, 'no repeat clear line on the next heartbeat');
    const stopBefore = countLog(/engine STOP: reason=extension heartbeat lost/g);
    const s1 = await api('POST', '/api/engine/stop', { reason: 'extension heartbeat lost' });
    assert.equal(s1.data.duplicate, false, 'first stop after a clear is a real transition');
    const s2 = await api('POST', '/api/engine/stop', { reason: 'extension heartbeat lost' });
    const s3 = await api('POST', '/api/engine/stop', { reason: 'extension heartbeat lost' });
    assert.equal(s2.data.duplicate, true, 'repeat stop is a duplicate');
    assert.equal(s3.data.duplicate, true);
    assert.equal(countLog(/engine STOP: reason=extension heartbeat lost/g), stopBefore + 1, 'engine STOP line written once, never repeated');
    const incidentsBefore = readExec().filter((e) => e.event === 'paper_stop_incident').length;
    const incident = { event: 'paper_stop_incident', alert_id: null, reason: 'extension heartbeat lost', paper_mode: true, flatten_skipped: true, account: ACCT_NUM, position_seen: true, at: new Date().toISOString() };
    const i1 = await api('POST', '/api/executions', incident);
    const i2 = await api('POST', '/api/executions', incident);
    const i3 = await api('POST', '/api/executions', incident);
    assert.equal(i1.status, 200);
    assert.equal(i2.data.duplicate, true, 'repeat paper_stop_incident is not written again');
    assert.equal(i3.data.duplicate, true);
    assert.equal(readExec().filter((e) => e.event === 'paper_stop_incident').length, incidentsBefore + 1, 'one incident line per real transition');
    // Next fresh heartbeat clears the stale auto reason once more (new real stop above).
    const hbA3 = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1001.2, openPositions: 1 }));
    assert.equal(hbA3.data.runtime.stop_requested, false);
    assert.equal(countLog(/cleared stale automatic stop reason/g), 2, 'one clear line for the second real transition');
    n++;

    // ------------------------------------------------------------------
    // B. Clean live close -> auto re-arm with the same limits.
    // ------------------------------------------------------------------
    writeRt(resetBase({
      stop_requested: true, stop_source: 'auto', stopped_reason: 'extension heartbeat lost',
      stopped_at: new Date().toISOString(),
      account_snapshot: freshSnapshot(new Date().toISOString(), 1001.2, 1),
    }));
    const hbB = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1001.2, openPositions: 1 }));
    assert.equal(hbB.data.runtime.stop_requested, false);
    const clB = await api('POST', '/api/executions', closeBody('live-paper-rearm-1', 'paper-rearm-1', 1.34, 1.37, 1002.60));
    assert.equal(clB.status, 200, 'close accepted: ' + JSON.stringify(clB.data));
    assert.equal(clB.data.auto_rearmed, true, 'auto re-arm after clean close: ' + JSON.stringify(clB.data.auto_rearm_blocked));
    const rtB = readRt();
    assert.equal(rtB.armed, true, 'runtime armed after clean close');
    assert.equal(rtB.dry_run, false, 'dry run off after auto re-arm');
    assert.equal(rtB.paper_mode, false, 'paper mode off after auto re-arm');
    assert.equal(rtB.stop_requested, false, 'no stop requested after auto re-arm');
    assert.equal(rtB.live_halted, false);
    assert.equal(rtB.live_open_trade, null, 'open trade cleared');
    assert.equal(rtB.live_open_risk_usd, 0);
    assert.equal(rtB.account_snapshot.open_positions, 0);
    assert.equal(rtB.armed_by, 'auto_rearm_after_close');
    assert.equal(rtB.armed_after_journal, 'live-paper-rearm-1');
    assert.ok(Math.abs(rtB.live_realized_pnl_usd - 2.6) < 1e-9, 'realized P&L rolled forward: 1.26 + 1.34 = 2.60, got ' + rtB.live_realized_pnl_usd);
    assert.equal(countLog(/AUTO RE-ARMED live for Account B after close of live-paper-rearm-1/g), 1, 'one AUTO RE-ARMED log line');
    assert.match(logText, /AUTO RE-ARMED live for Account B after close of live-paper-rearm-1 — no per-trade risk cap, 20% power size rule, floor \$995\.00 only, bracket orders/);
    const stateB = (await api('GET', '/api/state')).data;
    assert.equal(stateB.live.armed, true, '/api/state shows armed');
    assert.equal(stateB.live.limits.risk_per_trade_usd, null, 'no per-trade risk cap');
    assert.equal(stateB.live.limits.max_loss_usd, null, 'no max-loss cap');
    assert.equal(stateB.live.limits.max_open_positions, 1, 'one live position kept');
    assert.equal(stateB.live.limits.hard_stop_loss_usd, null, 'no hard stop');
    assert.equal(stateB.live.limits.hard_stop_equity_drop_usd, null, 'no equity-drop hard stop');
    assert.equal(stateB.live.limits.total_open_risk_usd, null, 'no max open risk guard');
    assert.equal(stateB.live.limits.equity_floor_usd, 995, '$995 equity floor kept');
    assert.equal(stateB.live.limits.day_stop_loss_usd, null, 'no day loss stop');
    assert.equal(stateB.live.limits.size_power_percent, 20, '20% power size rule');
    assert.equal(stateB.live.limits.size_leverage, 50, '50x leverage');
    assert.equal(stateB.live.limits.size_order_multiplier, 10, '10x equity order value');
    assert.equal(stateB.live.day_stop_loss_usd, null, '/api/state live shows no day loss stop');
    assert.equal(stateB.live.hard_stop_loss_usd, null, '/api/state live shows no hard stop');
    assert.equal(stateB.live.equity_floor_usd, 995, '/api/state live shows the $995 floor');
    assert.equal(stateB.live.floor_hit, false, '/api/state live shows floor_hit false');
    assert.match(stateB.live.limits.bracket, /take-profit and stop-loss/i, 'stop and target on every order kept');
    const jeB = readJournal().find((e) => e.id === 'live-paper-rearm-1');
    assert.equal(jeB.execution.status, 'closed');
    assert.equal(jeB.execution.exit_price, 28205.25, 'journal exit price from platform');
    assert.equal(jeB.execution.exit_reason, 'target');
    assert.equal(jeB.outcome.pnl_usd, 1.34);
    const callB = readCalls().find((c) => c.paper_id === 'paper-rearm-1');
    assert.equal(callB.live.status, 'closed');
    assert.equal(callB.live.exit_price, 28205.25);
    // Next heartbeat: stays armed, no second re-arm line.
    const hbB2 = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1002.6, openPositions: 0 }));
    assert.equal(hbB2.data.runtime.armed, true, 'stays armed on next heartbeat');
    assert.equal(countLog(/AUTO RE-ARMED live/g), 1, 'no duplicate AUTO RE-ARMED line'); n++;

    // ------------------------------------------------------------------
    // C. Operator stop -> never auto re-arms.
    // ------------------------------------------------------------------
    writeRt(resetBase({
      stop_requested: true, stop_source: 'operator', stopped_reason: 'power_off',
      stopped_at: new Date().toISOString(),
      live_open_trade: openTrade('live-paper-op-1', 'paper-rearm-1'),
    }));
    const hbC = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1001.2, openPositions: 1 }));
    assert.equal(hbC.data.runtime.stop_requested, true, 'operator stop is NOT cleared by a fresh heartbeat');
    assert.equal(readRt().stop_source, 'operator', 'operator stop source kept');
    const rearmLinesBefore = countLog(/AUTO RE-ARMED live/g);
    const clC = await api('POST', '/api/executions', closeBody('live-paper-op-1', 'paper-rearm-1', 1.34, 1.37, 1002.6));
    assert.equal(clC.data.auto_rearmed, false, 'no auto re-arm after an operator stop');
    const rtC = readRt();
    assert.equal(rtC.armed, false, 'stays disarmed after operator stop');
    assert.equal(rtC.stop_requested, true, 'operator stop stays requested');
    assert.equal(rtC.dry_run, true);
    assert.equal(rtC.paper_mode, true);
    assert.equal(countLog(/AUTO RE-ARMED live/g), rearmLinesBefore, 'no AUTO RE-ARMED line after operator stop');
    const blockedC = (logText.match(/AUTO RE-ARM blocked after close of live-paper-op-1: [^\n]+/g) || []).pop() || '';
    assert.match(blockedC, /operator stop requested \(power_off\)/, 'blocked log names the operator stop: ' + blockedC);
    // Disarm via API also counts as operator stop.
    const dis = await api('POST', '/api/arming', { arm: false, reason: 'manual disarm' });
    assert.equal(dis.status, 200);
    assert.equal(readRt().stop_source, 'operator', 'manual disarm is recorded as operator stop');
    // Dashboard stop button reason is operator, not auto.
    writeRt(resetBase({ live_open_trade: openTrade('live-paper-op-2', 'paper-rearm-1') }));
    const dashStop = await api('POST', '/api/engine/stop', { reason: 'dashboard_stop_button' });
    assert.equal(dashStop.data.duplicate, false);
    assert.equal(readRt().stop_source, 'operator', 'dashboard stop button is an operator stop');
    const clC2 = await api('POST', '/api/executions', closeBody('live-paper-op-2', 'paper-rearm-1', 1.34, 1.37, 1002.6));
    assert.equal(clC2.data.auto_rearmed, false, 'no auto re-arm after dashboard stop button');
    assert.equal(readRt().armed, false); n++;

    // ------------------------------------------------------------------
    // D. At or below the $995 floor -> no auto re-arm, exact reason logged.
    // ------------------------------------------------------------------
    for (const [eq, jid] of [[994.5, 'live-paper-floor-1'], [995.0, 'live-paper-floor-2']]) {
      writeRt(resetBase({
        stop_requested: false, stop_source: null, stopped_reason: null,
        live_open_trade: openTrade(jid, 'paper-rearm-1'),
        account_snapshot: freshSnapshot(new Date().toISOString(), eq, 1),
      }));
      const hbD = await api('POST', '/api/heartbeat', heartbeatBody({ equity: eq, openPositions: 1 }));
      assert.equal(hbD.status, 200);
      const clD = await api('POST', '/api/executions', closeBody(jid, 'paper-rearm-1', 0, 0, eq));
      assert.equal(clD.data.auto_rearmed, false, 'no auto re-arm at equity $' + eq);
      const rtD = readRt();
      assert.equal(rtD.armed, false, 'stays disarmed inside the $995 floor (equity $' + eq + ')');
      assert.equal(rtD.dry_run, true);
      assert.equal(rtD.paper_mode, true);
      const blockedD = (logText.match(new RegExp('AUTO RE-ARM blocked after close of ' + jid + ': [^\\n]+', 'g')) || []).pop() || '';
      assert.match(blockedD, /drawdown floor hit: no auto re-arm|not above the \$995\.00 floor/, 'blocked log names the floor hit: ' + blockedD);
      assert.equal(rtD.liveB && rtD.liveB.floor_hit, true, 'floor_hit set in liveB scope at/below $995 (equity $' + eq + ')');
      assert.equal(rtD.floor_hit, undefined, 'no legacy top-level floor_hit written by Account B floor stop (equity $' + eq + ')');
      assert.notEqual(rtD.stop_requested, true, 'no legacy top-level stop_requested written by Account B floor stop (equity $' + eq + ')');
    }
    n++;

    // ------------------------------------------------------------------
    // E. Just above the floor -> auto re-arm works.
    // ------------------------------------------------------------------
    writeRt(resetBase({
      stop_requested: false, stop_source: null, stopped_reason: null,
      live_open_trade: openTrade('live-paper-floor-3', 'paper-rearm-1'),
      account_snapshot: freshSnapshot(new Date().toISOString(), 995.25, 1),
    }));
    await api('POST', '/api/heartbeat', heartbeatBody({ equity: 995.25, openPositions: 1 }));
    const clE = await api('POST', '/api/executions', closeBody('live-paper-floor-3', 'paper-rearm-1', 0, 0, 995.25));
    assert.equal(clE.data.auto_rearmed, true, 'auto re-arm above the $995 floor: ' + JSON.stringify(clE.data.auto_rearm_blocked));
    assert.equal(readRt().armed, true);
    n++;

    // ------------------------------------------------------------------
    // F. No day stop and no hard stop: day realized loss -$5.00 (and realized
    // loss over the old $7 hard stop) does NOT disarm and does NOT block
    // auto re-arm. Only the $995 floor stops Account B.
    // ------------------------------------------------------------------
    writeRt(resetBase({
      stop_requested: false, stop_source: null, stopped_reason: null,
      live_day_realized_pnl_usd: -3.01,
      live_open_trade: openTrade('live-paper-day-1', 'paper-rearm-1'),
      account_snapshot: freshSnapshot(new Date().toISOString(), 1002, 1),
    }));
    await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1002, openPositions: 1 }));
    assert.equal(readRt().stopped_for_day, false, 'heartbeat does not set a day stop on -$5 day loss');
    assert.equal(readRt().floor_hit, false, 'heartbeat does not set a floor hit above $995');
    const clF = await api('POST', '/api/executions', closeBody('live-paper-day-1', 'paper-rearm-1', -1.99, -8.5, 1000));
    assert.equal(clF.status, 200, 'close accepted: ' + JSON.stringify(clF.data));
    assert.equal(clF.data.auto_rearmed, true, 'auto re-arm stays allowed after -$5 day loss / -$7 realized loss');
    const rtF = readRt();
    assert.ok(Math.abs(rtF.live_day_realized_pnl_usd + 5) < 1e-9, 'day realized P&L -$5.00, got ' + rtF.live_day_realized_pnl_usd);
    assert.equal(rtF.stopped_for_day, false, 'no day stop state');
    assert.equal(rtF.armed, true, 'stays armed');
    assert.equal(rtF.dry_run, false);
    assert.equal(rtF.paper_mode, false);
    assert.equal(rtF.stop_requested, false);
    assert.equal(rtF.floor_hit, false, 'no floor hit above $995');
    assert.equal(countLog(/DAY STOP: live disarmed for the rest of the day/g), 0, 'no DAY STOP log line');
    const hbF = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1000, openPositions: 0 }));
    assert.equal(hbF.data.runtime.armed, true, 'heartbeat keeps Account B armed on day loss');
    const stateF = (await api('GET', '/api/state')).data;
    assert.equal(stateF.live.stopped_for_day, false, '/api/state shows no day stop');
    assert.equal(stateF.live.day_stop_loss_usd, null, '/api/state shows no $5 day stop');
    assert.equal(stateF.live.hard_stop_loss_usd, null, '/api/state shows no hard stop');
    assert.equal(stateF.live.equity_floor_usd, 995, '/api/state shows the $995 floor');
    assert.ok(stateF.live.day_realized_pnl_usd <= -5, '/api/state shows the day realized loss');
    n++;

    // ------------------------------------------------------------------
    // G. Day realized loss just under -$5.00 also does not trigger anything.
    // ------------------------------------------------------------------
    writeRt(resetBase({
      stop_requested: false, stop_source: null, stopped_reason: null,
      live_day_realized_pnl_usd: -3.01,
      live_open_trade: openTrade('live-paper-day-2', 'paper-rearm-1'),
      account_snapshot: freshSnapshot(new Date().toISOString(), 1002, 1),
    }));
    await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1002, openPositions: 1 }));
    const clG = await api('POST', '/api/executions', closeBody('live-paper-day-2', 'paper-rearm-1', -1.98, -1.98, 1000.02));
    assert.equal(clG.data.auto_rearmed, true, 'auto re-arm below the old day loss limit: ' + JSON.stringify(clG.data.auto_rearm_blocked));
    const rtG = readRt();
    assert.ok(Math.abs(rtG.live_day_realized_pnl_usd + 4.99) < 1e-9, 'day realized -$4.99, got ' + rtG.live_day_realized_pnl_usd);
    assert.equal(rtG.stopped_for_day, false);
    assert.equal(rtG.armed, true);
    n++;

    // ------------------------------------------------------------------
    // H. Stale quote/heartbeat at close -> auto re-arm retries with backoff;
    //    never arms while a position is open; arms once freshness returns.
    // ------------------------------------------------------------------
    writeRt(resetBase({
      armed: false, dry_run: true, paper_mode: true, stop_requested: true, stop_source: 'auto',
      stopped_reason: 'extension heartbeat lost', stopped_at: new Date().toISOString(),
      extension_connected: true,
      last_heartbeat_at: new Date(Date.now() - 30000).toISOString(),
      last_quote: { bid: 28129.25, ask: 28130.75, at: new Date(Date.now() - 30000).toISOString(), source: 'vest_page_ws' },
      live_open_trade: openTrade('live-paper-retry-1', 'paper-rearm-1'),
      account_snapshot: freshSnapshot(new Date().toISOString(), 1001.2, 1),
    }));
    const clH = await api('POST', '/api/executions', closeBody('live-paper-retry-1', 'paper-rearm-1', 1.34, 1.37, 1002.60));
    assert.equal(clH.status, 200, 'close accepted: ' + JSON.stringify(clH.data));
    assert.equal(clH.data.auto_rearmed, false, 'no immediate re-arm while quote/heartbeat are stale');
    assert.equal(readRt().armed, false, 'stays disarmed until retry succeeds');
    assert.match(logText, /AUTO RE-ARM retry 1\/3 scheduled for live-paper-retry-1/, 'first retry scheduled and logged');
    // A position is still open: the retry must block and keep retrying.
    const hbHOpen = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1002.60, openPositions: 1 }));
    assert.equal(hbHOpen.status, 200);
    await sleep(320);
    assert.equal(readRt().armed, false, 'retry does not arm with an open position');
    assert.match(logText, /AUTO RE-ARM retry 1\/3 for live-paper-retry-1 blocked: [^\n]*No open position before arming/, 'blocked retry logged with the open-position guard');
    // Position now flat and quote/heartbeat fresh: second retry arms once.
    const hbHFlat = await api('POST', '/api/heartbeat', heartbeatBody({ equity: 1002.60, openPositions: 0 }));
    assert.equal(hbHFlat.status, 200);
    await sleep(600);
    const rtH = readRt();
    assert.equal(rtH.armed, true, 'auto re-arm retry armed after freshness returned');
    assert.equal(rtH.dry_run, false);
    assert.equal(rtH.paper_mode, false);
    assert.equal(rtH.armed_by, 'auto_rearm_after_close');
    assert.equal(rtH.armed_after_journal, 'live-paper-retry-1');
    assert.match(logText, /AUTO RE-ARMED live for Account B after close of live-paper-retry-1 — no per-trade risk cap, 20% power size rule, floor \$995\.00 only, bracket orders \(retry 2\)/, 'retry success logged');
    assert.equal(countLog(/AUTO RE-ARMED live for Account B after close of live-paper-retry-1/g), 1, 'retry arms once, never double-arms');
    await sleep(500);
    assert.equal(countLog(/AUTO RE-ARMED live for Account B after close of live-paper-retry-1/g), 1, 'no duplicate arm after the retry timer ends');
    assert.equal(readRt().armed_after_journal, 'live-paper-retry-1', 'no second arm for another journal');
    n++;

    return n;
  } finally {
    try { child.kill(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/* ---------------------------------------------------------------------------
 * Extension content script: stop transition dedupe + panel truth
 * ------------------------------------------------------------------------- */
async function contentScriptTests() {
  const contentSrc = fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'content.js'), 'utf8');
  const messages = [];
  const ctl = { flat: false, equity: 1002, historyRows: [], openOrderRows: [] };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => 0,
    location: { pathname: '/trade/NAS100-PERP' },
    document: {
      readyState: 'complete',
      body: null,
      addEventListener() {},
      querySelectorAll: () => [],
    },
    chrome: {
      runtime: {
        lastError: null,
        getURL: (p) => p,
        sendMessage(msg, cb) {
          messages.push(msg);
          setTimeout(() => cb({ ok: true, data: { ok: true } }), 0);
        },
      },
    },
    VestBotEngine: Engine,
    VestBotChart: {},
    VestBotRisk: Risk,
    VestBotNavGuard: require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'navguard.js')),
    VestBotExecutor: {
      create() {
        return {
          getPositionIndicators: () => ({ hasOpenPosition: ctl.flat, flattenEnabled: ctl.flat, inPositionsUsd: 0 }),
          flattenAll: async () => { throw new Error('Flatten All must never be clicked'); },
          getAccountText: () => 'Account ' + ACCT_NUM,
          isAccount42Selected: () => true,
          isTargetAccountSelected: () => true,
          getAccountEquityFromDom: () => ctl.equity,
          readTradeHistoryDom: () => ctl.historyRows,
          readOpenOrdersDom: () => ctl.openOrderRows,
          resetTicket() {},
          clickAccountTab: async () => true,
          tpslLevels: (side, stop, target) => Executor.ticketTpslLevels(side, stop, target),
          prepareTicket: async () => ({ ok: false }),
          submitPrepared: async () => ({ ok: false }),
          closeOwnPosition: async () => ({ ok: true, clicked: true, flatNow: true }),
        };
      },
    },
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
    __VEST_BOT_TEST__: true,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(contentSrc, sandbox, { filename: 'content.js' });
  const hook = sandbox.__VEST_BOT_TEST_HOOK__;
  assert.ok(hook && hook.performStop && hook.renderHeader && hook.panelStageFromServer && hook.modelStatusIsCurrent, 'test hook exposes performStop/renderHeader/panelStageFromServer/modelStatusIsCurrent');
  let n = 0;

  // --- performStop: same reason never repeats the stop or the incident ---
  Object.assign(hook.state, {
    mounted: false, shadow: null, host: null, power: true, running: false, armed: false,
    dryRun: true, paperMode: true, openTrade: null, stopBusy: false, execBusy: false, intentBusy: false,
    lastStopReason: null, lastStopAt: 0, lastServerStopSig: null,
    runtime: { armed: false, dry_run: true, paper_mode: true, engine_running: false, stop_requested: false, stopped_reason: null, stopped_at: null },
    accounts: [{ number: ACCT_NUM, type: 'Funded', balance: 1002, startingBalance: 1000 }],
    apiSnapshots: {}, netLog: [], processedIntentIds: {}, processedDecisionKeys: {}, executedAlertIds: {}, logAlerts: [],
    lastPrice: 28130, quote: { bid: 28129.25, ask: 28130.75, mid: 28130, at: Date.now() },
    serverOnline: true, serverFailSince: 0, heartbeatBusy: false,
  });
  messages.length = 0;
  await hook.performStop('extension heartbeat lost', { silent: true });
  await hook.performStop('extension heartbeat lost', { silent: true });
  const dup = await hook.performStop('extension heartbeat lost', { silent: true });
  assert.equal(dup, false, 'repeat same-reason stop is ignored');
  assert.equal(messages.filter((m) => m.type === 'server' && m.path === '/api/engine/stop').length, 1, 'one engine/stop post per real stop');
  assert.equal(messages.filter((m) => m.body && m.body.event === 'paper_stop_incident').length, 1, 'one paper_stop_incident per real stop');
  // Re-arm resets the transition record: a new stop writes one new incident.
  hook.applyRuntime({ armed: true, dry_run: false, paper_mode: false, engine_running: false, stop_requested: false, stopped_reason: null, stopped_at: null, live_halted: false, trades_today: 3, live_realized_pnl_usd: 0, account_snapshot: { account_number: ACCT_NUM, account_id: ACCT_ID, account_type: 'Funded', equity: 1002, starting_equity: 1000, max_drawdown_limit: 990, open_positions: 0 } });
  assert.equal(hook.state.armed, true, 'applyRuntime arms from server runtime');
  assert.equal(hook.state.lastStopReason, null, 're-arm resets lastStopReason');
  hook.state.armed = false; hook.state.paperMode = true; hook.state.dryRun = true;
  hook.state.runtime.paper_mode = true; hook.state.runtime.dry_run = true; hook.state.runtime.armed = false;
  messages.length = 0;
  await hook.performStop('extension heartbeat lost', { silent: true });
  assert.equal(messages.filter((m) => m.body && m.body.event === 'paper_stop_incident').length, 1, 'a real new stop writes one new incident'); n++;

  // --- panel: stage/mode from server runtime; old model status hidden ---
  const els = {};
  for (const id of ['vb-power', 'vb-start', 'vb-price', 'vb-acct', 'vb-logcount', 'vb-stage', 'vb-model']) {
    els[id] = { id, textContent: '', className: '', title: '', disabled: false, setAttribute() {} };
  }
  hook.state.mounted = true;
  hook.state.shadow = { getElementById: (id) => els[id] || null, querySelectorAll: () => [], querySelector: () => null };
  hook.state.accounts = [{ number: ACCT_NUM, type: 'Funded', balance: 1002, startingBalance: 1000 }];
  hook.state.modelStatus = { ok: false, provider_ok: false, provider: 'chat', model: 'freebuff-chat', checked_at: '2026-12-18T16:39:25.755Z', error: 'chat decision timeout', detail: 'chat decision timeout' };
  hook.state.serverOnline = true;
  assert.equal(hook.modelStatusIsCurrent(hook.state.modelStatus), false, 'Dec 18 model status is not current');
  hook.state.runtime = { armed: true, paper_mode: false, dry_run: false, live_halted: false };
  hook.renderHeader();
  assert.equal(els['vb-stage'].textContent, 'STAGE 3 · ARMED · ACCT 1002', 'panel stage shows server armed state');
  assert.equal(els['vb-stage'].className, 'vb-stage armed');
  assert.equal(els['vb-model'].textContent, 'no current call', 'old model status is not shown as FAILED');
  assert.ok(!/FAILED/.test(els['vb-model'].textContent), 'no stale FAILED text');
  hook.state.runtime = { armed: false, paper_mode: true, dry_run: true, live_halted: false };
  hook.renderHeader();
  assert.equal(els['vb-stage'].textContent, 'STAGE 3 · PAPER MODE · NOT ARMED', 'panel stage shows server paper mode');
  hook.state.serverOnline = false;
  hook.renderHeader();
  assert.equal(els['vb-stage'].textContent, 'STAGE 3 · SERVER OFFLINE', 'panel does not show a stale mode when the server is offline');
  hook.state.serverOnline = true;
  hook.state.modelStatus = { ok: false, provider: 'chat', model: 'freebuff-chat', checked_at: new Date().toISOString(), error: 'chat timeout', detail: 'timeout' };
  assert.equal(hook.modelStatusIsCurrent(hook.state.modelStatus), true, 'a fresh model status is current');
  hook.renderHeader();
  assert.equal(els['vb-model'].textContent, 'chat · FAILED', 'a current failed model call is shown');
  hook.state.modelStatus = { ok: true, provider: 'chat', model: 'freebuff-chat', checked_at: new Date().toISOString(), detail: 'ok' };
  hook.renderHeader();
  assert.equal(els['vb-model'].textContent, 'chat · OK', 'a current OK model call is shown'); n++;

  return n;
}

(async () => {
  const c = await contentScriptTests();
  const s = await serverTests();
  console.log(`auto-rearm.test.cjs: ${c} extension checks + ${s} server checks passed`);
})().catch((err) => {
  console.error('auto-rearm.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
