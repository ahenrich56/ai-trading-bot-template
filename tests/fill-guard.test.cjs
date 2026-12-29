/*
 * 05:50 UTC live fault tests (2026-12-22):
 * A. Intent vs fill recorded: order_filled stores actual fill lots, order value,
 *    margin, risk at stop and room left (from fill quantity + entry) in journal,
 *    runtime and /api/state, keeps intent values separately, and logs an
 *    INTENT vs FILL line. A small fill must never be recorded as full size.
 * B. One account's ticket failure leaves the other armed: Account B
 *    execution_error ('submit button is disabled after filling ticket') disarms
 *    Account B only, does not set stop_requested, and leaves Account A armed
 *    with its open trade (stop/target) and pending intent untouched.
 * Run: node tests/fill-guard.test.cjs
 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.mjs');
const RULES = path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const ACCT_NUM = Risk.ACCOUNT_NUMBER;
const ACCT_ID = Risk.ACCOUNT_ID;
const ACCTA = Risk.ACCOUNT_A_NUMBER;
const ACCTA_ID = Risk.ACCOUNT_A_ID;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-fill-guard-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify([
    { id: ACCTA_ID, number: ACCTA, type: 'Funded', balance: 1056.71, startingBalance: 1040, source: 'vest' },
    { id: ACCT_ID, number: ACCT_NUM, type: 'Funded', balance: 1001.25, startingBalance: 1000, status: 'active', source: 'vest' },
  ]));
  fs.writeFileSync(path.join(tmp, 'proofs.json'), JSON.stringify({
    tests_passed: true, tests_at: nowIso,
    dry_run_payload_at: nowIso,
    dry_run_payload: { stopLosses: [{ executionType: 'market', triggerPrice: '27966.25' }], takeProfits: [{ executionType: 'market', triggerPrice: '28073.5' }] },
    dry_run_ticket_plan: { accountText: '1002 Account 1002', side: 'long', payload: { stopLosses: [{}], takeProfits: [{}] } },
  }));
  fs.writeFileSync(path.join(tmp, 'journal.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'executions.jsonl'), '');

  const snapB = () => ({
    account_number: ACCT_NUM, account_id: ACCT_ID, account_type: 'Funded',
    equity: 1001.25, starting_equity: 1000, max_drawdown_limit: 990, drawdown_limit_source: 'Vest account data',
    open_positions: 0, snapshot_at: nowIso, snapshot_fresh: true, snapshot_age_ms: 0,
    updated_at: nowIso, source: 'test',
  });
  const snapA = () => ({
    account_number: ACCTA, account_id: ACCTA_ID, account_type: 'Funded',
    equity: 1056.71, starting_equity: 1040, max_drawdown_limit: 1000, open_positions: 1, positions_known: true,
    snapshot_at: nowIso, snapshot_fresh: true, snapshot_age_ms: 0, updated_at: nowIso, source: 'test',
  });
  const openTradeA = () => ({
    live: true, account_number: ACCTA, account_id: ACCTA_ID,
    journal_id: 'live-1001-paper-eval-5m-old', paper_call_id: 'paper-old', intent_id: 'intent-old',
    alert_id: 'paper-old', side: 'long', lots: 0.0443, lot: 0.0443,
    entry_price: 28008, entry_price_source: 'Vest Trade History readback', fees_usd: 0.03,
    stop: 27966.25, target: 28073.5, planned_risk_usd: 1.85,
    order_value_usd: 1240.84, margin_usd: 24.82, risk_at_stop_usd: 1.85, room_usd: 40, room_left_usd: 38.15,
    bracket_verified: true, stop_loss_ids: ['sl-1001'], take_profit_ids: ['tp-1001'],
    order_id: 'ord-1001', position_id: 'pos-1001', command_id: 'cmd-1001',
    opened_at: nowIso, reason: 'existing 1001 position must stay untouched',
  });
  const baseRuntime = (over) => Object.assign({
    armed: true, dry_run: false, paper_mode: false, engine_running: true,
    stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
    live_halted: false, live_halt_reason: null,
    floor_hit: false, floor_hit_reason: null, floor_hit_at: null, live_flatten_request: null,
    day_key: Risk.tradingDayKey(now), live_day_key: Risk.tradingDayKey(now), day_start_equity: 1000,
    trades_today: 0, live_realized_pnl_usd: 0, live_day_realized_pnl_usd: 0, live_open_risk_usd: 0,
    live_closed_journal_ids: [],
    account_snapshot: snapB(),
    last_quote: { bid: 28007.5, ask: 28008.5, at: nowIso, at_ms: now, source: 'vest_page_ws' },
    last_heartbeat_at: nowIso, extension_connected: true,
    liveA: {
      enabled: true, armed: true, auto_disarmed: false, drawdown_hit: false,
      stopped_reason: null, stopped_at: null,
      baseline_equity_usd: 1056.62, floor_equity_usd: 1016.62,
      account_snapshot: snapA(),
      open_trade: openTradeA(),
      open_risk_usd: 1.85,
      intent: {
        intent_id: 'intent-1001-live', paper_call_id: 'paper-1001-live', alert_id: 'paper-1001-live',
        status: 'pending', account_number: ACCTA, side: 'long', entry_type: 'market',
        entry_ref: 28008, stop: 27966.25, target: 28073.5, lots: 0.4536,
        created_at: nowIso, expires_at: new Date(now + 120000).toISOString(), expires_at_ms: now + 120000,
      },
      pending_exit: null, flatten_request: null, realized_pnl_usd: 0,
    },
  }, over || {});
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(baseRuntime()));

  const port = 7600 + Math.floor(Math.random() * 400);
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
    // A. Intent vs fill recorded: old-style buggy payload with actual fill
    //    quantity 0.0443 in lot/lots/request, but intent sizing in body.sizing
    //    (lots 0.4536, order value 12705.22, risk 19.40). Server must store the
    //    actual fill values and keep intent values separately.
    // ------------------------------------------------------------------
    writeRt(baseRuntime({ armed: false, dry_run: true, paper_mode: true, live_open_trade: null }));
    const filled = await api('POST', '/api/executions', {
      event: 'order_filled', live: true, account_number: ACCTA, account_id: ACCTA_ID,
      intent_id: 'intent-1001-fill', paper_call_id: 'paper-1001-fill', alert_id: 'paper-1001-fill',
      side: 'long', lot: 0.0443, lots: 0.0443,
      entry_price: 28008, entry_price_source: 'Vest Trade History readback', ref_price: 28009.75,
      fees_usd: 0.03, stop: 27966.25, target: 28073.5,
      bracket: true, bracket_verified: true, stop_loss_ids: ['sl-1001-fill'], take_profit_ids: ['tp-1001-fill'],
      order_id: 'ord-1001-fill', position_id: 'pos-1001-fill', command_id: 'cmd-1001-fill',
      planned_risk_usd: 19.40, risk_at_stop_usd: 19.40,
      order_value_usd: 12705.22, margin_usd: 254.15, room_usd: 40, room_left_usd: 20.27,
      base_order_value_usd: 12707.68, base_lots: 0.4537, stop_distance_points: 43.5, stop_adjusted: false,
      drawdown_floor_usd: 1016.62, equity_at_sizing_usd: 1056.71,
      size_power_percent: 25, size_leverage: 50, order_multiplier: 12.5,
      // Intent sizing snapshot (as old extension sent): must not override fill.
      sizing: {
        lots: 0.4536, order_value_usd: 12705.22, margin_usd: 254.1, risk_at_stop_usd: 19.73,
        room_usd: 40, room_left_usd: 20.27, base_order_value_usd: 12707.68, base_lots: 0.4537,
        stop_distance_points: 43.5, stop_adjusted: false, drawdown_floor_usd: 1016.62,
        equity_at_sizing_usd: 1056.71, size_power_percent: 25, size_leverage: 50, order_multiplier: 12.5,
      },
      request: { quantity: '0.0443', leverage: '50', side: 'long', symbol: Risk.SYMBOL },
      response: { positionId: 'pos-1001-fill' }, filled_at: nowIso,
    });
    assert.equal(filled.status, 200, JSON.stringify(filled.data));
    const jid = filled.data.journal_id;
    assert.ok(jid && String(jid).startsWith('live-1001-'));
    const j = readJournal().find((e) => e.id === jid);
    assert.ok(j && j.execution, 'journal entry exists');
    const checkFill = (obj, label) => {
      assert.ok(Math.abs(Number(obj.lots) - 0.0443) < 1e-9, label + ' actual lots 0.0443: ' + obj.lots);
      assert.ok(Math.abs(Number(obj.order_value_usd) - 1240.75) < 0.01, label + ' actual order value $1,240.75: ' + obj.order_value_usd);
      assert.ok(Math.abs(Number(obj.margin_usd) - 24.82) < 0.01, label + ' margin $24.82: ' + obj.margin_usd);
      assert.ok(Math.abs(Number(obj.risk_at_stop_usd) - 1.85) < 0.01, label + ' risk $1.85: ' + obj.risk_at_stop_usd);
      assert.ok(Math.abs(Number(obj.room_left_usd) - 38.15) < 0.01, label + ' room left $38.15: ' + obj.room_left_usd);
      assert.ok(Math.abs(Number(obj.stop_distance_points) - 41.75) < 0.01, label + ' stop distance 41.75: ' + obj.stop_distance_points);
      assert.equal(Number(obj.intent_lots), 0.4536, label + ' intent lots kept separately');
      assert.ok(Math.abs(Number(obj.intent_order_value_usd) - 12705.22) < 0.01, label + ' intent order value kept separately');
      assert.equal(obj.intent_vs_fill && obj.intent_vs_fill.short_fill, true, label + ' short_fill flag true');
      assert.equal(obj.intent_vs_fill && obj.intent_vs_fill.differs, true, label + ' differs flag true');
      assert.equal(obj.sizing && obj.sizing.lots, 0.0443, label + ' sizing.lots actual');
    };
    checkFill(j.execution, 'journal');
    const rtA = readRt();
    checkFill(rtA.liveA.open_trade, 'runtime open_trade');
    const stA = (await api('GET', '/api/state')).data;
    checkFill(stA.live_accounts['1001'].open_trade, 'state open_trade');
    assert.ok(/INTENT vs FILL \[Account A\]/.test(logText), 'intent vs fill log line written: ' + logText.slice(-1000)); n += 20;

    // ------------------------------------------------------------------
    // B. Account B ticket failure ('submit button is disabled after filling
    //    ticket') must disarm 1002 only: 1001 stays armed, open trade with stop and
    //    target stays untouched, pending 1001 intent stays public, no global stop.
    // ------------------------------------------------------------------
    writeRt(baseRuntime({
      armed: true, dry_run: false, paper_mode: false, engine_running: true, stop_requested: false,
      live_intent: {
        intent_id: 'intent-1002-fail', paper_call_id: 'paper-1002-fail', alert_id: 'paper-1002-fail',
        account_number: ACCT_NUM, side: 'long', entry_ref: 28008, stop: 27966.25, target: 28073.5,
        lots: 0.1461, created_at: nowIso, expires_at: new Date(now + 120000).toISOString(), expires_at_ms: now + 120000,
      },
    }));
    const failB = await api('POST', '/api/executions', {
      event: 'execution_error', live: true, account_number: ACCT_NUM, account_id: ACCT_ID,
      alert_id: 'paper-1002-fail', paper_call_id: 'paper-1002-fail', intent_id: 'intent-1002-fail',
      error: 'ticket prepare failed: submit button is disabled after filling ticket',
      close_attempt: null, at: nowIso,
    });
    assert.equal(failB.status, 200, JSON.stringify(failB.data));
    const rtB = readRt();
    assert.equal(rtB.armed, false, 'Account B disarmed');
    assert.equal(rtB.stop_requested, false, 'no global stop_requested set by Account B failure');
    assert.equal(rtB.live_intent, null, 'Account B intent cleared');
    assert.equal(rtB.liveA.armed, true, 'Account A remains armed after Account B failure');
    assert.equal(rtB.liveA.intent && rtB.liveA.intent.intent_id, 'intent-1001-live', 'Account A pending intent is untouched');
    assert.ok(rtB.liveA.open_trade, 'Account A open trade still present');
    assert.equal(rtB.liveA.open_trade.lots, 0.0443, '1001 open lots unchanged');
    assert.equal(rtB.liveA.open_trade.stop, 27966.25, '1001 stop unchanged');
    assert.equal(rtB.liveA.open_trade.target, 28073.5, '1001 target unchanged');
    assert.equal(rtB.liveA.open_trade.bracket_verified, true, '1001 bracket still verified');
    const stB = (await api('GET', '/api/state')).data;
    assert.equal(stB.live_accounts['1001'].armed, true, 'state shows 1001 armed');
    assert.equal(stB.live_accounts['1001'].open_trade.stop, 27966.25, 'state 1001 stop attached');
    assert.equal(stB.live_accounts['1001'].open_trade.target, 28073.5, 'state 1001 target attached');
    assert.equal(stB.live.armed, false, 'state shows 1002 disarmed');
    assert.equal(stB.live_accounts['1001'].intent && stB.live_accounts['1001'].intent.intent_id, 'intent-1001-live', 'public 1001 intent still delivered');
    assert.ok(/Account B disarmed only/.test(logText) && /Account A untouched/.test(logText), 'isolation log line written');
    n += 15;

    // ------------------------------------------------------------------
    // C. Reverse isolation: Account A failure disarms 1001 only and leaves
    //    Account B armed.
    // ------------------------------------------------------------------
    writeRt(baseRuntime({ armed: true, dry_run: false, paper_mode: false, engine_running: true, stop_requested: false }));
    const failA = await api('POST', '/api/executions', {
      event: 'execution_error', live: true, account_number: ACCTA, account_id: ACCTA_ID,
      alert_id: 'paper-1001-fail', paper_call_id: 'paper-1001-fail', intent_id: 'intent-1001-live',
      error: 'short preview refused: preview qty 0.0443 lots is 90.2% below intended 0.4536 lots; no order sent',
      close_attempt: null, at: nowIso,
    });
    assert.equal(failA.status, 200, JSON.stringify(failA.data));
    const rtC = readRt();
    assert.equal(rtC.armed, true, 'Account B stays armed after Account A failure');
    assert.equal(rtC.stop_requested, false, 'no global stop from Account A failure');
    assert.equal(rtC.liveA.armed, false, 'Account A disarmed by its own failure');
    assert.equal(rtC.liveA.open_trade && rtC.liveA.open_trade.stop, 27966.25, 'existing 1001 trade/stop untouched');
    assert.equal(rtC.liveA.open_trade && rtC.liveA.open_trade.target, 28073.5, 'existing 1001 trade/target untouched');
    assert.equal(rtC.liveA.open_trade && rtC.liveA.open_trade.lots, 0.0443, 'existing 1001 lots untouched');
    n += 7;

    // ------------------------------------------------------------------
    // D. Slider sizing record: order_filled stores size_method, slider_percent,
    //    preview_lots and fill_lots in journal, runtime and /api/state, and the
    //    fill log line names the method and percent. A dry-run probe on Account
    //    1001 must not replace the Account B arming proof.
    // ------------------------------------------------------------------
    writeRt(baseRuntime({ armed: false, dry_run: true, paper_mode: true, live_open_trade: null }));
    const filledSlider = await api('POST', '/api/executions', {
      event: 'order_filled', live: true, account_number: ACCT_NUM, account_id: ACCT_ID,
      intent_id: 'intent-1002-slider', paper_call_id: 'paper-1002-slider', alert_id: 'paper-1002-slider',
      side: 'long', lot: 0.2241, lots: 0.2241,
      entry_price: 28000, entry_price_source: 'Vest Trade History readback', ref_price: 28000,
      fees_usd: 0.03, stop: 27957.75, target: 28080,
      bracket: true, bracket_verified: true, stop_loss_ids: ['sl-1002-slider'], take_profit_ids: ['tp-1002-slider'],
      order_id: 'ord-1002-slider', position_id: 'pos-1002-slider', command_id: 'cmd-1002-slider',
      size_method: 'slider', slider_percent: 25, slider_method: 'percent_input',
      slider_min_percent: 1, slider_step_percent: 1, slider_fallback_reason: null,
      target_lots: 0.2241, preview_lots: 0.2241, fill_lots: 0.2241,
      order_value_usd: 6265.63, margin_usd: 125.31, room_usd: 6.25, room_left_usd: -3.22,
      base_order_value_usd: 6265.63, base_lots: 0.2241, stop_distance_points: 42.25,
      drawdown_floor_usd: 995, equity_at_sizing_usd: 1001.25,
      size_power_percent: 25, size_leverage: 50, order_multiplier: 12.5,
      sizing: { lots: 0.2241, order_value_usd: 6265.63, margin_usd: 125.31, risk_at_stop_usd: 9.47, room_usd: 6.25 },
      request: { quantity: '0.2241', leverage: '50', side: 'long', symbol: Risk.SYMBOL },
      response: { positionId: 'pos-1002-slider' }, filled_at: nowIso,
    });
    assert.equal(filledSlider.status, 200, JSON.stringify(filledSlider.data));
    const jidS = filledSlider.data.journal_id;
    const jS = readJournal().find((e) => e.id === jidS);
    const checkSlider = (obj, label) => {
      assert.equal(obj.size_method, 'slider', label + ' size_method slider: ' + obj.size_method);
      assert.equal(obj.slider_percent, 25, label + ' slider percent 25: ' + obj.slider_percent);
      assert.equal(obj.preview_lots, 0.2241, label + ' preview lots 0.2241: ' + obj.preview_lots);
      assert.equal(obj.fill_lots, 0.2241, label + ' fill lots 0.2241: ' + obj.fill_lots);
      assert.equal(obj.target_lots, 0.2241, label + ' target lots 0.2241: ' + obj.target_lots);
      assert.equal(obj.slider_step_percent, 1, label + ' slider step 1%');
      assert.equal(obj.slider_min_percent, 1, label + ' slider min 1%');
      assert.equal(obj.sizing && obj.sizing.size_method, 'slider', label + ' sizing.size_method');
      assert.equal(obj.sizing && obj.sizing.slider_percent, 25, label + ' sizing.slider_percent');
      assert.equal(obj.sizing && obj.sizing.preview_lots, 0.2241, label + ' sizing.preview_lots');
      assert.equal(obj.sizing && obj.sizing.fill_lots, 0.2241, label + ' sizing.fill_lots');
    };
    checkSlider(jS.execution, 'journal');
    const rtS = readRt();
    checkSlider(rtS.live_open_trade, 'runtime open_trade');
    const stS = (await api('GET', '/api/state')).data;
    checkSlider(stS.live.open_trade, 'state open_trade');
    assert.match(logText, /LIVE order filled \[Account B\][^\n]*size_method=slider slider_pct=25 preview_lots=0\.2241 target_lots=0\.2241 fill_lots=0\.2241/, 'fill log line records method/percent/preview/fill');
    n += 20;

    const proofsBefore = JSON.parse(fs.readFileSync(path.join(tmp, 'proofs.json'), 'utf8'));
    const dryA = await api('POST', '/api/executions', {
      event: 'dry_run', alert_id: 'dry-run-probe-1001', test: true, probe: true, sent: false, dry_run: true,
      live_account_number: ACCTA, account_number: ACCTA, side: 'long', lot: 0.4537, target_lots: 0.4537,
      preview_lots: 0.4537, fill_lots: null, size_method: 'slider', slider_percent: 25,
      slider_min_percent: 1, slider_step_percent: 1, slider_fallback_reason: null,
      ref_price: 28000, payload: { stopLosses: [{}], takeProfits: [{}], quantity: '0.4537' },
      ticket_plan: { accountText: '1001 Account 1001', size_method: 'slider', slider_percent: 25, preview_lots: 0.4537, target_lots: 0.4537, payload: { stopLosses: [{}], takeProfits: [{}] } },
      ticket_prepare_error: null, at: nowIso,
    });
    assert.equal(dryA.status, 200, JSON.stringify(dryA.data));
    const proofsAfterA = JSON.parse(fs.readFileSync(path.join(tmp, 'proofs.json'), 'utf8'));
    assert.equal(proofsAfterA.dry_run_payload_at, proofsBefore.dry_run_payload_at, 'Account A probe does not replace the 1002 arming proof timestamp');
    assert.equal(proofsAfterA.dry_run_alert_id, proofsBefore.dry_run_alert_id, 'Account A probe does not replace the 1002 proof alert id');
    const dryRows = fs.readFileSync(path.join(tmp, 'dry-runs.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const dryRec = dryRows[dryRows.length - 1];
    assert.equal(dryRec.live_account_number, ACCTA);
    assert.equal(dryRec.size_method, 'slider');
    assert.equal(dryRec.slider_percent, 25);
    assert.equal(dryRec.preview_lots, 0.4537);
    assert.equal(dryRec.target_lots, 0.4537);
    assert.equal(dryRec.fill_lots, null);
    assert.match(logText, /dry run logged: account=1001 alert=dry-run-probe-1001[^\n]*method=slider slider_pct=25 preview_lots=0\.4537 target_lots=0\.4537 fill_lots=none/, 'dry-run log line records percent, preview and target lots');
    n += 12;

    // ------------------------------------------------------------------
    // E. Ticket failure guard (2026-12-26 fault): a live Account A ticket-stage
    //    failure with no order sent must not disarm Account A. It is logged as a
    //    ticket failure, the reason is kept, and the pending intent is cleared.
    // ------------------------------------------------------------------
    const rtE = baseRuntime({ armed: false, dry_run: true, paper_mode: true, live_open_trade: null });
    rtE.liveA.open_trade = null;
    rtE.liveA.open_risk_usd = 0;
    writeRt(rtE);
    const tfErr = 'ticket prepare failed: size unit control not found on the Vest ticket: expected data-testid "size-unit-select" or "size-unit-toggle" (neither control is in the ticket DOM)';
    const tfRes = await api('POST', '/api/executions', {
      event: 'ticket_failure', live: true, account_number: ACCTA, account_id: ACCTA_ID,
      alert_id: 'paper-1001-ticket-fail', paper_call_id: 'paper-1001-ticket-fail', intent_id: 'intent-1001-live',
      error: tfErr, ticket_failure: true, position_opened: false, order_sent: false,
      short_preview: false, ticket_context: { size_method: null }, at: nowIso,
    });
    assert.equal(tfRes.status, 200, JSON.stringify(tfRes.data));
    assert.equal(tfRes.data.ticket_failure && tfRes.data.ticket_failure.error, tfErr, 'response keeps the ticket failure reason');
    const rtE2 = readRt();
    assert.equal(rtE2.liveA.armed, true, 'Account A stays ARMED after a ticket failure (no disarm)');
    assert.equal(rtE2.liveA.last_ticket_failure && rtE2.liveA.last_ticket_failure.error, tfErr, 'last_ticket_failure keeps the reason in runtime');
    assert.equal(rtE2.liveA.last_ticket_failure.position_opened, false, 'no position opened');
    assert.equal(rtE2.liveA.intent, null, 'pending Account A intent cleared');
    assert.equal(rtE2.armed, false, 'Account B untouched (still disarmed)');
    const stE = (await api('GET', '/api/state')).data;
    assert.equal(stE.live_accounts['1001'].armed, true, 'state shows Account A armed after ticket failure');
    assert.equal(stE.live_accounts['1001'].last_ticket_failure && stE.live_accounts['1001'].last_ticket_failure.error, tfErr, 'state exposes last_ticket_failure reason');
    assert.match(logText, /TICKET FAILURE recorded \[Account A\]; no order sent; Account A stays ARMED \(ticket failure does not disarm\)/, 'ticket failure log line written');
    const jE = readJournal().find((e) => e.live === true && e.account_number === ACCTA && e.paper_call_id === 'paper-1001-ticket-fail' && e.ticket_failure === true);
    assert.ok(jE && jE.execution && jE.execution.ticket_failure === true, 'journal entry marks a ticket failure');
    const tfPaper = await api('POST', '/api/executions', { event: 'ticket_failure', alert_id: 'alert-paper-tf', error: 'ticket prepare failed: size-input missing' });
    assert.equal(tfPaper.status, 200, JSON.stringify(tfPaper.data));
    assert.equal(readRt().liveA.armed, true, 'non-live ticket failure leaves Account A armed');
    n += 13;

    console.log(`fill-guard.test.cjs: ${n} server checks passed`);
  } finally {
    try { child.kill(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('fill-guard.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
