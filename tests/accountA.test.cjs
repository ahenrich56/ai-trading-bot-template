/*
 * Account A live tests (updated 2026-12-23):
 * 1. Risk caps: Account A allowed with its own id/baseline; auto-disarm on
 *    equity/drawdown is OFF (an old drawdown_hit never blocks); no per-trade
 *    risk cap; one position; 1002 limits do not block Account A.
 * 2. Server: arm Account A from fresh live equity (baseline/floor = current
 *    equity, zero drawdown), manual position blocks arming, baseline reset logs
 *    old and new values, room guard uses Vest max_drawdown_limit (a $5 trade
 *    passes after reset), equity drops never disarm/flatten Account A,
 *    order_filled/position_closed use live-1001- journal ids and separate
 *    realized PnL; Account B state is untouched; manual disarm works.
 * Run: node tests/accountA.test.cjs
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
const ACCTA = '1001';
const ACCTA_ID = '00000000-0000-4000-8000-000000001001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function riskTests() {
  assert.equal(Risk.ACCOUNT_A_NUMBER, '1001');
  assert.equal(Risk.ACCOUNT_A_ID, ACCTA_ID);
  assert.equal(Risk.LIVEA_DRAWDOWN_STOP_USD, 0, 'Account A stored floor = baseline (zero drawdown)');
  const base = {
    accountNumber: ACCTA, accountId: ACCTA_ID, accountType: 'Funded',
    equity: 1040, baselineEquity: 1040, drawdownStopUsd: 0,
    openPositions: 0, openPosition: false, nowMs: Date.parse('2026-12-21T15:05:00.000Z'), requireWindow: true,
  };
  const ok = Risk.evaluateCaps(base);
  assert.equal(ok.allowNewTrade, true, JSON.stringify(ok.reasons));
  assert.equal(ok.sizing, undefined, 'no per-trade risk cap on Account A');
  assert.equal(ok.hardStop, false);
  assert.equal(ok.dayStop, false);
  assert.equal(ok.flattenAll, false);
  // Auto-disarm on equity/drawdown is OFF: equity at/below baseline or an old
  // drawdown_hit flag never blocks or flattens Account A.
  const drop = Risk.evaluateCaps(Object.assign({}, base, { equity: 1000 }));
  assert.equal(drop.allowNewTrade, true, 'equity below baseline does not block Account A (auto-disarm off): ' + JSON.stringify(drop.reasons));
  assert.equal(drop.drawdownStop, false, 'drawdownStop flag never set for Account A');
  assert.equal(drop.floorHit, false, 'floorHit flag never set for Account A');
  assert.equal(drop.flattenBotTradeOnly, false, 'no auto flatten for Account A');
  assert.equal(drop.flattenAll, false, 'never Flatten All');
  const oldHit = Risk.evaluateCaps(Object.assign({}, base, { equity: 1039, drawdownHit: true, floorHit: true }));
  assert.equal(oldHit.allowNewTrade, true, 'old drawdown_hit/floor_hit flags do not block Account A');
  // No session gate on Account A: entries allowed at any hour, day or night.
  for (const [label, iso] of [
    ['16:05 ET after cash close', '2026-12-22T21:05:00.000Z'],
    ['16:00 ET cash close', '2026-12-22T21:00:00.000Z'],
    ['02:00 ET overnight', '2026-12-23T07:00:00.000Z'],
    ['Sunday 18:05 ET open', '2026-12-20T23:05:00.000Z'],
    ['Sunday 02:00 ET', '2026-12-20T07:00:00.000Z'],
    ['Saturday 12:00 ET', '2026-12-19T17:00:00.000Z'],
  ]) {
    const c = Risk.evaluateCaps(Object.assign({}, base, { nowMs: Date.parse(iso), requireWindow: true }));
    assert.equal(c.allowNewTrade, true, 'Account A has no session gate at ' + label + ': ' + JSON.stringify(c.reasons));
    assert.ok(!c.reasons.some((r) => /market session/.test(r)), 'no session reason for Account A at ' + label);
  }
  // The session gate is removed for Account A only: Account B keeps its cap.
  const baseB = {
    accountNumber: Risk.ACCOUNT_NUMBER, accountId: Risk.ACCOUNT_ID, accountType: 'Funded',
    equity: 1000, startingEquity: 1000, openPositions: 0, openPosition: false,
    nowMs: Date.parse('2026-12-22T21:05:00.000Z'), requireWindow: true,
  };
  const capB = Risk.evaluateCaps(baseB);
  assert.equal(capB.allowNewTrade, false, 'Account B still blocked at 16:05 ET (unchanged)');
  assert.ok(capB.reasons.some((r) => /outside the market session/.test(r)), 'Account B keeps its session cap');
  // Account B limits do not apply to Account A.
  const noB = Risk.evaluateCaps(Object.assign({}, base, {
    equity: 1020, dayRealizedPnlUsd: -50, realizedPnlUsd: -50, openRiskUsd: 50,
    maxDrawdownLimit: 995, startingEquity: 1000, hardStopEquityDropUsd: 5,
  }));
  assert.equal(noB.allowNewTrade, true, '1002 day/hard/floor/open-risk limits do not block Account A: ' + JSON.stringify(noB.reasons));
  assert.equal(noB.dayStop, false);
  assert.equal(noB.hardStop, false);
  // One position at a time on 43.
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { openPositions: 1 })).allowNewTrade, false, 'one position blocks Account A');
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { openPosition: true })).allowNewTrade, false, 'openPosition blocks Account A');
  // Wrong account id / non-Funded / missing baseline.
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { accountId: Risk.ACCOUNT_ID })).allowNewTrade, false, '1002 id blocked for Account A');
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { accountType: 'Eval' })).allowNewTrade, false, 'non-Funded blocked');
  assert.equal(Risk.evaluateCaps(Object.assign({}, base, { baselineEquity: null })).allowNewTrade, false, 'missing baseline blocks');
  const sum = Risk.capsSummaryA();
  assert.equal(sum.risk_per_trade_usd, null);
  assert.equal(sum.size_method, 'room_fraction', 'Account A sizes from risk_fraction x room');
  assert.equal(sum.fixed_risk_usd, null, 'fixed $5 cap is no longer the ceiling');
  assert.equal(sum.risk_fraction_default, 0.5, 'default risk_fraction 0.5');
  assert.equal(sum.risk_fraction_min, 0.1, 'minimum risk_fraction 0.1');
  assert.equal(sum.risk_fraction_max, 1.0, 'maximum risk_fraction 1.0 (full room)');
  assert.ok(/Vest max_drawdown_limit/.test(sum.size_formula), 'size formula names the Vest hard floor');
  assert.equal(Risk.clampRiskFraction(undefined), 0.5, 'missing fraction defaults to 0.5');
  assert.equal(Risk.clampRiskFraction(0.01), 0.1, 'low fraction clamps to 0.1');
  assert.equal(Risk.clampRiskFraction(2), 1.0, 'high fraction clamps to 1.0');
  assert.equal(Risk.clampRiskFraction(0.75), 0.75, 'in-range fraction kept');
  assert.equal(sum.drawdown_stop_usd, 0, 'zero-drawdown stored floor');
  assert.equal(sum.auto_disarm_on_equity_drawdown, false, 'auto-disarm on equity/drawdown OFF');
  assert.equal(sum.max_open_positions, 1);
  assert.equal(sum.account_number, ACCTA);
  console.log('PASS Account A risk caps: auto-disarm off, zero-drawdown floor, no per-trade cap, no 1002 limits, one position, no session gate');
}

function freshA(nowIso, equity, openPositions, extra) {
  // Page fields (Value, In Positions, Unr. PnL) are required for the Account A
  // floor check: no locked margin on the page -> the check is skipped.
  return Object.assign({
    accountNumber: ACCTA, accountId: ACCTA_ID, accountType: 'Funded',
    equity, equityBase: equity, equityRaw: equity, equitySource: 'dom_account_value',
    domAccountNumber: ACCTA, lockedMarginUsd: 0, unrealizedPnlUsd: 0,
    startingEquity: 1040, maxDrawdownLimit: 1000,
    snapshotAt: nowIso, openPositions,
    positionsKnown: true, selected: true,
    source: 'test heartbeat (Account A selected)',
  }, extra || {});
}

async function serverTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-acctA-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify([
    { id: 'acc-1001-example', number: '1001', type: 'Funded', balance: 1056.62, startingBalance: 1040, source: 'vest' },
    { id: 'acc-1002-example', number: '1002', type: 'Funded', balance: 1003.13, startingBalance: 1000, source: 'vest' },
  ]));
  fs.writeFileSync(path.join(tmp, 'proofs.json'), JSON.stringify({ tests_passed: true, tests_at: nowIso }));
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), JSON.stringify({
    paper_id: 'paperA-1', alert_id: 'evalA-1', loop: '5m_eval', instrument: 'ndx',
    data_symbol: Risk.SYMBOL, display_symbol: 'NAS100-PERP', side: 'long',
    decision_action: 'take', paper_action: 'take', entry: 28206.5, stop: 28145.5, target: 28297.5,
    paper_lot: 0.0306, risk_usd: 1.9, score_status: 'pending', created_at: nowIso, bar_time: nowIso, decision_at: nowIso,
  }) + '\n');
  fs.writeFileSync(path.join(tmp, 'journal.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
    armed: false, dry_run: true, paper_mode: true, engine_running: false,
    stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
    live_halted: false, live_realized_pnl_usd: 0, live_day_realized_pnl_usd: 0,
    day_key: Risk.tradingDayKey(Date.now()), live_day_key: Risk.tradingDayKey(Date.now()),
    day_start_equity: 1000, trades_today: 0, live_closed_journal_ids: [],
  }));
  const port = 7200 + Math.floor(Math.random() * 200);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env, VEST_BOT_DATA: tmp, VEST_BOT_PORT: String(port),
      VEST_BOT_KLINES_URL: 'http://127.0.0.1:1/klines', VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_MODEL_PROVIDER: '', VEST_BOT_PAPER_LOOP_TICK_MS: '600000',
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
  const readJournal = () => fs.readFileSync(path.join(tmp, 'journal.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const readCalls = () => fs.readFileSync(path.join(tmp, 'paper-calls.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const heartbeatA = async (equity, openPositions, extraA) => {
    const ts = new Date().toISOString();
    const body = {
      at: Date.now(), accountSnapshotAt: ts, equity: 1003.13, startingEquity: 1000, maxDrawdownLimit: 990,
      accountNumber: '1002', accountId: Risk.ACCOUNT_ID, accountType: 'Funded',
      openPositions: 0, hasOpenPosition: false, flatOnPage: true,
      engineRunning: false, powerOn: true, armed: false, dryRun: true, tradesToday: 0,
      lastPrice: 28130, hasOpenTrade: false, source: 'test 1002',
      vestAccounts: { captured_at: ts, selected_account_number: '1002', accounts: [] },
      quote: { bid: 28129.25, ask: 28130.75, at: ts, source: 'vest_page_ws' },
      liveAccounts: {
        '1002': {
          accountNumber: '1002', accountId: Risk.ACCOUNT_ID, accountType: 'Funded',
          equity: 1003.13, startingEquity: 1000, maxDrawdownLimit: 990, snapshotAt: ts,
          openPositions: 0, positionsKnown: true, selected: true, source: 'test 1002',
        },
        '1001': freshA(ts, equity, openPositions, extraA),
      },
    };
    return api('POST', '/api/heartbeat', body);
  };
  const countLog = (re) => (logText.match(re) || []).length;
  try {
    let up = null;
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(base + '/api/state');
        if (r.status === 200) { up = await r.json(); break; }
      } catch {}
      await sleep(150);
    }
    assert.ok(up && up.ok, 'test server is up: ' + logText.slice(-300));

    // 1. Manual position on Account A blocks the arming gate (flat check).
    const hb1 = await heartbeatA(1056.62, 1);
    assert.equal(hb1.status, 200, JSON.stringify(hb1.data).slice(0, 200));
    const armBlocked = await api('POST', '/api/arming', { arm: true, confirm_account: '1001' });
    assert.equal(armBlocked.status, 409, 'arming Account A blocked while a position is open (manual phone trade)');
    assert.match(String(armBlocked.data.error), /no open position/i);

    // 2. Fresh flat Account A snapshot -> arm; baseline/floor set from live equity.
    const hb2 = await heartbeatA(1056.62, 0);
    assert.equal(hb2.status, 200);
    const armA = await api('POST', '/api/arming', { arm: true, confirm_account: '1001' });
    assert.equal(armA.status, 200, 'arm Account A: ' + JSON.stringify(armA.data).slice(0, 300));
    assert.equal(armA.data.armed, true);
    assert.equal(armA.data.auto_disarmed, false, 'arm clears auto_disarmed');
    assert.equal(armA.data.account_number, '1001');
    assert.equal(armA.data.baseline_equity_usd, 1056.62, 'baseline = live equity at arm');
    assert.equal(armA.data.floor_equity_usd, 1056.62, 'floor = baseline - $0 (zero drawdown)');
    let st = await api('GET', '/api/state');
    assert.equal(st.data.live_accounts['1001'].armed, true, 'state shows Account A armed');
    assert.equal(st.data.live_accounts['1001'].auto_disarmed, false, 'state shows auto_disarmed false');
    assert.equal(st.data.live_accounts['1001'].account_number, '1001');
    assert.equal(st.data.live_accounts['1001'].drawdown.baseline_equity_usd, 1056.62);
    assert.equal(st.data.live_accounts['1001'].drawdown.floor_equity_usd, 1056.62);
    assert.equal(st.data.live_accounts['1001'].drawdown.stop_usd, 0);
    assert.equal(st.data.live_accounts['1001'].drawdown.auto_disarm, false, 'state shows drawdown auto-disarm off');
    assert.equal(st.data.live_accounts['1002'].armed, false, 'Account B stays not armed');
    const armedJournal = readJournal().find((j) => j.kind === 'live_account_armed' && j.account_number === '1001');
    assert.ok(armedJournal, 'Account A arm journal entry written with account_number 1001');
    assert.equal(armedJournal.account_id, ACCTA_ID);
    assert.equal(armedJournal.auto_disarm_on_equity_drawdown, false);

    // 3. Equity drop (below the stored floor) keeps 1001 armed and trading: auto-disarm OFF.
    const hb3 = await heartbeatA(1030, 0);
    assert.equal(hb3.data.live_accounts['1001'].armed, true, 'Account A stays armed at $1030 even below the stored floor (auto-disarm off)');
    assert.equal(readRt().liveA.drawdown_hit, false);

    // 4. Equity at/below the stored floor with NO bot trade open: no disarm, no drawdown hit, no flatten.
    const hb4 = await heartbeatA(1016.40, 0);
    assert.equal(hb4.data.live_accounts['1001'].armed, true, 'Account A stays armed at $1016.40 (auto-disarm off)');
    assert.equal(hb4.data.live_accounts['1001'].drawdown_hit, false, 'no drawdown_hit set');
    assert.equal(readRt().liveA.auto_disarmed, false);
    assert.equal(readRt().liveA.flatten_request, null, 'no flatten_request (manual trades untouched)');
    assert.equal(countLog(/ACCOUNT A DRAWDOWN STOP/), 0, 'no drawdown stop log (auto-disarm off)');

    // 5. Baseline reset to current equity $1016.40: floor matches baseline (zero drawdown),
    // old and new values logged; state shows armed true, auto_disarmed false, room above zero ($16.40).
    const armAgain = await api('POST', '/api/arming', { arm: true, confirm_account: '1001', reset_baseline: true });
    assert.equal(armAgain.status, 200, 'arm with reset_baseline: ' + JSON.stringify(armAgain.data).slice(0, 300));
    assert.equal(armAgain.data.baseline_equity_usd, 1016.40, 'new baseline = current equity');
    assert.equal(armAgain.data.floor_equity_usd, 1016.40, 'new floor = new baseline (zero drawdown)');
    assert.equal(armAgain.data.previous_baseline_equity_usd, 1056.62, 'old baseline returned');
    assert.equal(armAgain.data.previous_floor_equity_usd, 1056.62, 'old floor returned');
    assert.equal(armAgain.data.auto_disarmed, false);
    assert.ok(/ACCOUNT A BASELINE RESET: baseline \$1056\.62 -> \$1016\.40 · floor \$1056\.62 -> \$1016\.40/.test(logText), 'baseline reset log names old and new baseline/floor: ' + logText.slice(-500));
    st = await api('GET', '/api/state');
    assert.equal(st.data.live_accounts['1001'].armed, true, 'armed true after reset');
    assert.equal(st.data.live_accounts['1001'].auto_disarmed, false, 'auto_disarmed false after reset');
    assert.equal(st.data.live_accounts['1001'].drawdown.baseline_equity_usd, 1016.40);
    assert.equal(st.data.live_accounts['1001'].drawdown.floor_equity_usd, 1016.40);
    assert.equal(st.data.live_accounts['1001'].drawdown.stop_usd, 0);
    assert.equal(st.data.live_accounts['1001'].drawdown.room_guard_floor_usd, 1000, 'room guard uses Vest max_drawdown_limit $1000, not the stored floor');
    assert.equal(st.data.live_accounts['1001'].drawdown.room_usd, 16.4, 'room above zero: $1016.40 - $1000 = $16.40');
    assert.equal(st.data.live_accounts['1001'].sizing_preview.hard_floor_equity_usd, 1000, 'preview hard floor = Vest max_drawdown_limit');
    assert.equal(st.data.live_accounts['1001'].sizing_preview.room_guard_floor_usd, 1000);
    assert.equal(st.data.live_accounts['1001'].sizing_preview.room_usd, 16.4, 'preview room = $1016.40 - $1000 = $16.40');
    assert.equal(st.data.live_accounts['1001'].sizing_preview.size_rule, 'room_fraction');
    assert.equal(st.data.live_accounts['1001'].sizing_preview.risk_fraction, 0.5, 'preview uses default risk_fraction 0.5');
    assert.equal(st.data.live_accounts['1001'].sizing_preview.risk_budget_usd, 8.2, 'preview default risk = 0.5 x $16.40 = $8.20');
    const rrA = st.data.live_accounts['1001'].risk_room;
    assert.equal(rrA.hard_floor_usd, 1000, 'state exposes Vest hard floor');
    assert.equal(rrA.room_usd, 16.4, 'state exposes room $16.40');
    assert.equal(rrA.risk_fraction_default, 0.5);
    assert.equal(rrA.default_risk_usd, 8.2);
    assert.equal(rrA.full_room_risk_usd, 16.4, 'full room risk = $16.40');
    assert.equal(rrA.risk_budget_usd, 8.2);
    assert.equal(st.data.live_accounts['1001'].floor_hit, false, 'floor_hit false');
    // Open a bot trade on 1001 after the reset.
    const hb5 = await heartbeatA(1016.40, 0);
    assert.equal(hb5.status, 200);
    const fillAt = new Date().toISOString();
    const of = await api('POST', '/api/executions', {
      event: 'order_filled', live: true, account_number: '1001', account_id: ACCTA_ID,
      intent_id: 'liveA-paperA-1-abc', paper_call_id: 'paperA-1', alert_id: 'evalA-1',
      side: 'long', lots: 0.0306, lot: 0.0306, entry_price: 28206.5, stop: 28145.5, target: 28297.5,
      bracket_verified: true, stop_loss_ids: ['slA'], take_profit_ids: ['tpA'],
      order_id: 'ordA', position_id: 'posA', planned_risk_usd: 1.9, filled_at: fillAt,
    });
    assert.equal(of.status, 200, 'order_filled 1001: ' + JSON.stringify(of.data).slice(0, 300));
    assert.equal(of.data.journal_id, 'live-1001-paperA-1', 'Account A journal id uses live-1001- prefix');
    let rt = readRt();
    assert.equal(rt.liveA.open_trade.journal_id, 'live-1001-paperA-1');
    assert.equal(rt.liveA.open_trade.account_number, '1001');
    assert.ok(!rt.live_open_trade, 'Account B open trade untouched');
    assert.equal(rt.armed, false, 'Account B arming untouched');
    const jA = readJournal().find((j) => j.id === 'live-1001-paperA-1');
    assert.ok(jA, 'Account A journal entry exists');
    assert.equal(jA.account_number, '1001');
    assert.equal(jA.account_id, ACCTA_ID);
    const pcA = readCalls().filter((c) => c.paper_id === 'paperA-1').pop();
    assert.ok(pcA.live_accounts && pcA.live_accounts['1001'], 'paper call live block stored under Account A only');
    assert.equal(pcA.live, undefined, 'Account B live block not written for Account A');

    // 5b. Re-arm Account A while its own bot trade is still open (one position rule):
    // allowed, open trade with stop/target preserved, no second trade allowed.
    rt = readRt();
    rt.liveA.armed = false;
    rt.liveA.auto_disarmed = false;
    rt.liveA.drawdown_hit = false;
    rt.liveA.stopped_reason = 'test disarm; own trade still open';
    rt.stop_requested = false;
    fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rt));
    const hbOpen = await heartbeatA(1056.62, 1);
    assert.equal(hbOpen.status, 200);
    const armWithOpen = await api('POST', '/api/arming', { arm: true, confirm_account: '1001' });
    assert.equal(armWithOpen.status, 200, 'arm Account A with its own open trade: ' + JSON.stringify(armWithOpen.data).slice(0, 300));
    const rtOpenArm = readRt();
    assert.equal(rtOpenArm.liveA.armed, true, '1001 armed with existing own trade');
    assert.equal(rtOpenArm.liveA.open_trade.journal_id, 'live-1001-paperA-1', '1001 open trade preserved on re-arm');
    assert.equal(rtOpenArm.liveA.open_trade.stop, 28145.5, '1001 stop preserved');
    assert.equal(rtOpenArm.liveA.open_trade.target, 28297.5, '1001 target preserved');

    // 6. Bot trade open + equity falls below floor -> no auto-disarm, no flatten; trade stays open.
    // Page shows: Value $992.74 + In Positions $17.26 + Unr. PnL $0.00 = equity $970.00.
    const hb6 = await heartbeatA(992.74, 1, { lockedMarginUsd: 17.26, unrealizedPnlUsd: 0 });
    assert.equal(hb6.status, 200);
    rt = readRt();
    assert.equal(rt.liveA.drawdown_hit, false, 'no drawdown_hit on equity drop (auto-disarm off)');
    assert.equal(rt.liveA.armed, true, 'Account A stays armed with a bot trade open on equity drop');
    assert.equal(rt.liveA.auto_disarmed, false, 'no auto_disarmed');
    assert.equal(rt.liveA.flatten_request, null, 'no auto flatten request');
    assert.equal(rt.liveA.open_trade.journal_id, 'live-1001-paperA-1', 'bot trade stays open');
    const stDown = await api('GET', '/api/state');
    assert.equal(stDown.data.live_accounts['1001'].armed, true, 'state still armed');
    assert.equal(stDown.data.live_accounts['1001'].flatten_request, null, 'state has no flatten_request');
    assert.equal(countLog(/ACCOUNT A DRAWDOWN STOP/), 0, 'no drawdown stop log');

    // 7. Close the 1001 trade: separate realized PnL, journal and paper call; 1002 untouched.
    const closed = await api('POST', '/api/executions', {
      event: 'position_closed', live: true, account_number: '1001', journal_id: 'live-1001-paperA-1',
      paper_call_id: 'paperA-1', alert_id: 'evalA-1',
      outcome: {
        closed: true, live: true, side: 'long', lot: 0.0306, entry_price: 28206.5, exit_price: 28150,
        exit_reason: 'drawdown_stop', fees_usd: 0.03, realized_pnl_usd: -1.75, pnl_usd: -1.78,
        closed_at: new Date().toISOString(),
      },
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.data).slice(0, 300));
    assert.equal(closed.data.account_number, '1001');
    rt = readRt();
    assert.equal(rt.liveA.open_trade, null, 'Account A open trade cleared');
    assert.equal(rt.liveA.realized_pnl_usd, -1.78, 'Account A realized PnL separate');
    assert.equal(rt.live_realized_pnl_usd, 0, 'Account B realized PnL untouched');
    assert.equal(rt.live_halted, false, 'no Account B hard stop from Account A result');
    const jClosed = readJournal().find((j) => j.id === 'live-1001-paperA-1');
    assert.equal(jClosed.execution.status, 'closed');
    assert.equal(jClosed.execution.account_number, '1001');
    assert.equal(jClosed.outcome.account_number, '1001');
    const pcClosed = readCalls().filter((c) => c.paper_id === 'paperA-1').pop();
    assert.equal(pcClosed.live_accounts['1001'].status, 'closed');
    assert.equal(pcClosed.live_accounts['1001'].account_number, '1001');

    // 8. Manual disarm still works; manual re-arm works; global stop disarms 43.
    const disarm = await api('POST', '/api/arming', { arm: false, reason: 'test_disarm' });
    assert.equal(disarm.status, 200);
    assert.equal(disarm.data.armed, false);
    rt = readRt();
    assert.equal(rt.liveA.armed, false, 'manual disarm keeps Account A disarmed');
    assert.equal(rt.liveA.auto_disarmed, false, 'manual disarm is operator, not auto');
    let stDisarmed = await api('GET', '/api/state');
    assert.equal(stDisarmed.data.live_accounts['1001'].armed, false, 'state shows manual disarm');
    const hbFlat = await heartbeatA(1016.40, 0);
    assert.equal(hbFlat.status, 200);
    const rearm = await api('POST', '/api/arming', { arm: true, confirm_account: '1001' });
    assert.equal(rearm.status, 200, 'manual re-arm after manual disarm: ' + JSON.stringify(rearm.data).slice(0, 200));
    assert.equal(readRt().liveA.armed, true, 'manual re-arm works');
    const stop = await api('POST', '/api/engine/stop', { reason: 'test_stop' });
    assert.equal(stop.status, 200);
    rt = readRt();
    assert.equal(rt.liveA.armed, false, 'global stop disarms Account A');
    assert.equal(rt.liveA.drawdown_hit, false, 'no drawdown_hit (auto-disarm off)');
    stDisarmed = await api('GET', '/api/state');
    assert.equal(stDisarmed.data.live_accounts['1001'].armed, false, 'state shows armed false after global stop');

    // 9. Short hidden-tab heartbeat gap: Account A stays armed and does not
    //    block a take. A long gap (>45s) auto-disarms; a fresh heartbeat re-arms.
    rt = readRt();
    rt.stop_requested = false; rt.stop_source = null; rt.stopped_reason = null; rt.stopped_at = null;
    if (rt.liveB) { rt.liveB.stop_requested = false; rt.liveB.stop_source = null; rt.liveB.stopped_reason = null; rt.liveB.stopped_at = null; }
    const gapSnapAt = new Date().toISOString();
    rt.liveA.enabled = true;
    rt.liveA.armed = true;
    rt.liveA.auto_disarmed = false;
    rt.liveA.stopped_reason = null;
    rt.liveA.stopped_at = null;
    rt.liveA.armed_at = new Date(Date.now() - 3600000).toISOString();
    rt.liveA.account_snapshot = Object.assign({}, rt.liveA.account_snapshot, {
      account_number: '1001', account_id: ACCTA_ID, account_type: 'Funded',
      equity: 1016.40, equity_readback: 1016.40, equity_source: 'dom_account_value',
      dom_account_number: '1001', locked_margin_usd: 0, unrealized_pnl_usd: 0,
      starting_equity: 1040, max_drawdown_limit: 1000, snapshot_at: gapSnapAt,
      open_positions: 0, positions_known: true, snapshot_fresh: true, source: 'test 1001',
    });
    rt.extension_connected = true;
    rt.last_heartbeat_at = new Date(Date.now() - 15000).toISOString();
    fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rt));
    await sleep(3200);
    rt = readRt();
    assert.equal(rt.extension_connected, false, 'global extension flag still drops at 8s (Account B rule unchanged)');
    assert.equal(rt.liveA.armed, true, 'short 15s heartbeat gap keeps Account A armed');
    assert.equal(rt.liveA.auto_disarmed, false, 'short 15s heartbeat gap does not auto-disarm Account A');
    assert.equal(rt.liveA.stopped_reason, null, 'short gap leaves no stop reason on Account A');
    let stGap = await api('GET', '/api/state');
    assert.equal(stGap.data.live_accounts['1001'].armed, true, 'state shows Account A armed during a short heartbeat gap');
    assert.equal(stGap.data.live_accounts['1001'].auto_disarmed, false);
    // Long gap: page unresponsive -> auto-disarm Account A.
    rt.last_heartbeat_at = new Date(Date.now() - 50000).toISOString();
    rt.extension_connected = true;
    fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rt));
    await sleep(3200);
    rt = readRt();
    assert.equal(rt.liveA.armed, false, 'heartbeat gap over 45s auto-disarms Account A (page unresponsive)');
    assert.equal(rt.liveA.auto_disarmed, true, 'long gap sets auto_disarmed');
    assert.match(String(rt.liveA.stopped_reason || ''), /heartbeat lost/i, 'long gap stop reason names heartbeat lost');
    let stLong = await api('GET', '/api/state');
    assert.equal(stLong.data.live_accounts['1001'].armed, false, 'state shows Account A disarmed after long heartbeat gap');
    // Heartbeat returns -> automatic re-arm.
    const hbBack = await heartbeatA(1016.40, 0);
    assert.equal(hbBack.status, 200);
    rt = readRt();
    assert.equal(rt.liveA.armed, true, 'fresh heartbeat auto re-arms Account A');
    assert.equal(rt.liveA.auto_disarmed, false, 'auto re-arm clears auto_disarmed');
    assert.equal(rt.liveA.stopped_reason, null, 'auto re-arm clears the heartbeat lost reason');
    assert.ok(/AUTO RE-ARMED Account A after extension heartbeat returned/.test(logText), 'auto re-arm logged');
    console.log('PASS Account A server: arm baseline/floor, baseline reset logged, auto-disarm OFF, room guard $16.40, manual position block, separate journal/PnL, manual disarm + re-arm, short-gap keeps armed + long-gap auto-disarm + heartbeat re-arm');
  } finally {
    try { child.kill(); } catch {}
  }
}

/* A 5m paper take outside the old session window (after 16:00 ET cash close or
 * overnight) must still create a live intent for Account A when the account
 * is armed and the other gates pass. The server starts with a frozen Date.now()
 * so the 5m loop tick time is exact: 16:05 ET (Tue 2026-12-22 21:05Z) and 02:00
 * ET (Wed 2026-12-23 07:00Z). Server-only dry run: no extension is attached, so
 * no real order can be placed. Account B keeps its session cap. */
async function runOffSessionCase(tc) {
  const http = require('node:http');
  const fixed = tc.fixed;
  const isBtcCase = tc.branch === 'btc';
  const lastBar5m = () => {
    const lt5 = Math.floor(fixed / 300000) * 300000 - 300000;
    const rows = [];
    for (let i = 19; i >= 0; i--) {
      const t5 = lt5 - i * 300000;
      const [o, h, l, c] = i === 0
        ? (isBtcCase ? [49970, 50010, 49960, 50005] : [27597, 27604, 27596, 27602])
        : (isBtcCase ? [49950, 49954, 49948, 49951] : [27550, 27554, 27548, 27551]);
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-acctA-offsession-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const preload = path.join(tmp, 'fixed-clock.cjs');
  fs.writeFileSync(preload, 'const fixed = Number(process.env.VEST_TEST_FIXED_NOW_MS || 0);\nif (fixed > 0) { Date.now = function () { return fixed; }; }\n');
  const nowIso = new Date(fixed).toISOString();
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
    // Account B armed on its unchanged rules so the 16:05 ET run proves it keeps
    // its session cap while Account A creates its live intent.
    armed: true, dry_run: false, paper_mode: false, engine_running: true,
    stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
    live_halted: false, live_realized_pnl_usd: 0, live_day_realized_pnl_usd: 0,
    day_key: Risk.tradingDayKey(fixed), live_day_key: Risk.tradingDayKey(fixed),
    day_start_equity: 1000, trades_today: 0,
    live_intent: null, live_open_trade: null, live_pending_exit: null,
    last_heartbeat_at: tc.shortGap ? new Date(fixed - 12000).toISOString() : nowIso,
    extension_connected: tc.shortGap ? false : true,
    account_snapshot: {
      account_number: Risk.ACCOUNT_NUMBER, account_id: Risk.ACCOUNT_ID, account_type: 'Funded',
      equity: 1000, starting_equity: 1000, max_drawdown_limit: 990,
      open_positions: 0, snapshot_at: nowIso, snapshot_fresh: true, source: 'test 1002',
    },
    last_quote: { bid: 27602.5, ask: 27603.5, at: nowIso, at_ms: fixed, source: 'vest_page_ws' },
    last_quote_btc: { bid: 50004.5, ask: 50005.5, at: nowIso, at_ms: fixed, source: 'vest_page_ws', symbol: 'BTC-PERP', data_symbol: 'BTC-PERP', instrument: 'btc' },
    page_instrument: tc.branch, page_symbol: isBtcCase ? 'BTC-PERP' : 'NDX-USD-PERP', page_path: isBtcCase ? '/trade/BTC-PERP' : '/trade/NAS100-PERP',
    liveA: {
      enabled: true,
      armed: !tc.shortGap,
      auto_disarmed: tc.shortGap === true,
      armed_at: nowIso,
      baseline_equity_usd: tc.tightRoom ? 1016.40 : 1056.62,
      floor_equity_usd: tc.tightRoom ? 1016.40 : 1056.62,
      drawdown_stop_usd: 0,
      drawdown_hit: false,
      stopped_reason: tc.shortGap ? 'Account A extension heartbeat lost' : null,
      stopped_at: tc.shortGap ? new Date(fixed - 5000).toISOString() : null,
      account_snapshot: {
        account_number: ACCTA, account_id: ACCTA_ID, account_type: 'Funded',
        equity: tc.tightRoom ? 1016.40 : 1056.44, starting_equity: 1040, max_drawdown_limit: 1000,
        open_positions: 0, positions_known: true, snapshot_at: nowIso,
        snapshot_fresh: true, source: 'test 1001',
      },
      open_trade: null, open_risk_usd: 0, intent: null, pending_exit: null, flatten_request: null,
      realized_pnl_usd: -0.19, trades_today: 2,
    },
  }));
  const port = 7600 + Math.floor(Math.random() * 300);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--require', preload, SERVER], {
    cwd: ROOT,
    env: {
      ...process.env, VEST_BOT_DATA: tmp, VEST_BOT_PORT: String(port),
      VEST_BOT_KLINES_URL: `http://127.0.0.1:${stubPort}/klines`, VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_CHAT_TIMEOUT_MS: '1500', VEST_BOT_MODEL_PROVIDER: '', VEST_BOT_PAPER_LOOP_TICK_MS: '2000',
      VEST_TEST_FIXED_NOW_MS: String(fixed),
    },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let logText = '';
  child.stdout.on('data', (d) => { logText += String(d); });
  child.stderr.on('data', (d) => { logText += String(d); });
  let n = 0;
  try {
    let st = null;
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch(base + '/api/state');
        if (r.status === 200) st = await r.json();
        if (st && st.paper && Array.isArray(st.paper.calls) && st.paper.calls.some((c) => c.loop === '5m_eval')) break;
      } catch {}
      await sleep(150);
    }
    assert.ok(st && st.ok, tc.label + ': test server is up: ' + logText.slice(-400)); n++;
    const callsRes = await fetch(base + '/api/paper-calls');
    const calls = (await callsRes.json()).calls.filter((c) => c.loop === '5m_eval');
    assert.equal(calls.length, 1, tc.label + ': one 5m paper call recorded'); n++;
    const call = calls[0];
    assert.equal(call.instrument, tc.branch, tc.label + ': 5m loop evaluates ' + tc.branch + ' per session rule'); n++;
    assert.equal(call.symbol, tc.branch === 'btc' ? 'BTC-PERP' : 'NDX-USD-PERP', tc.label + ': paper call symbol matches branch'); n++;
    if (tc.branch === 'btc') { assert.equal(call.setup_profile, 'btc-round500-v1', tc.label + ': paper call tagged btc-round500-v1'); n++; }
    assert.equal(call.decision_action, 'take', tc.label + ': paper call is a take'); n++;
    assert.equal(call.paper_action, 'take', tc.label + ': paper take stays a take (paper unchanged)'); n++;
    const execFile = path.join(tmp, 'executions.jsonl');
    let execs = [];
    for (let i = 0; i < 40; i++) {
      execs = fs.existsSync(execFile) ? fs.readFileSync(execFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
      if (execs.some((e) => e.event === 'live_intent_created' && String(e.account_number) === ACCTA)) break;
      await sleep(150);
    }
    const created = execs.filter((e) => e.event === 'live_intent_created' && e.paper_call_id === call.paper_id && String(e.account_number) === ACCTA);
    assert.equal(created.length, 1, tc.label + ': 5m take creates one live_intent_created for Account A: ' + logText.slice(-600)); n++;
    for (let i = 0; i < 20 && !/LIVE INTENT created \[Account A\]/.test(logText); i++) await sleep(50);
    assert.ok(/LIVE INTENT created \[Account A\]/.test(logText), tc.label + ': server logs the Account A live intent'); n++;
    const rt = JSON.parse(fs.readFileSync(path.join(tmp, 'runtime-state.json'), 'utf8'));
    if (tc.shortGap) {
      assert.ok(/AUTO RE-ARMED Account A at entry gate: short heartbeat gap/.test(logText), tc.label + ': short heartbeat gap auto re-arms Account A at the entry gate: ' + logText.slice(-600)); n++;
      assert.equal(rt.liveA.armed, true, tc.label + ': Account A armed after short-gap gate re-arm'); n++;
      assert.equal(rt.liveA.auto_disarmed, false, tc.label + ': auto_disarmed cleared at the entry gate'); n++;
      assert.equal(rt.liveA.stopped_reason, null, tc.label + ': heartbeat lost reason cleared at the entry gate'); n++;
    }
    const it = rt.liveA && rt.liveA.intent;
    if (tc.branch === 'btc') {
    assert.ok(it, tc.label + ': pending Account A BTC intent is in runtime'); n++;
    assert.equal(it.status, 'pending'); n++;
    assert.equal(String(it.account_number), ACCTA); n++;
    assert.equal(it.paper_call_id, call.paper_id); n++;
    assert.equal(it.instrument, 'btc'); n++;
    assert.equal(it.symbol, 'BTC-PERP'); n++;
    assert.equal(it.side, call.side); n++;
    assert.equal(it.entry_ref, call.entry); n++;
    assert.equal(it.stop, call.stop); n++;
    assert.equal(it.target, call.target); n++;
    assert.ok(it.lots > 0, tc.label + ': sized BTC lots > 0'); n++;
    const lv = Risk.roundTpslLevels(call.side, call.stop, call.target, 0.1);
    assert.equal(it.rounded_stop, lv.stop); n++;
    assert.equal(it.rounded_target, lv.target); n++;
    const expRoomA = tc.tightRoom ? 16.4 : 56.44;
    const expEquityA = tc.tightRoom ? 1016.40 : 1056.44;
    const btcSize = Risk.sizeBtcOrder({ equity: expEquityA, floorEquity: 1000, entryPrice: call.entry, stopPrice: lv.stop });
    assert.equal(btcSize.ok, true, tc.label + ': sizeBtcOrder computes a BTC order'); n++;
    assert.equal(it.size_rule, 'btc_power_25_percent_room_cut', tc.label + ': BTC uses 25% of 50x equity cut to room'); n++;
    assert.equal(it.fixed_risk_usd, null, tc.label + ': fixed $5 risk is not used on BTC'); n++;
    assert.equal(it.risk_fraction, null, tc.label + ': no room-fraction budget on BTC'); n++;
    assert.equal(it.risk_budget_usd, null, tc.label + ': no risk_budget_usd on BTC'); n++;
    assert.equal(it.taker_fee_rate, 0.0001, tc.label + ': BTC taker fee 0.0001'); n++;
    assert.equal(it.leverage, 50, tc.label + ': BTC leverage 50x'); n++;
    assert.equal(it.lots, btcSize.lots, tc.label + ': BTC lots = sizeBtcOrder lots'); n++;
    assert.equal(it.order_value_usd, btcSize.orderValueUsd, tc.label + ': BTC order value recorded'); n++;
    assert.equal(it.margin_usd, btcSize.marginUsd, tc.label + ': BTC margin recorded'); n++;
    assert.equal(it.risk_at_stop_usd, btcSize.riskAtStopUsd, tc.label + ': BTC risk at stop recorded'); n++;
    assert.ok(it.risk_at_stop_usd > 0 && it.risk_at_stop_usd <= expRoomA + 1e-9, tc.label + ': BTC risk at stop fits the room'); n++;
    assert.equal(it.room_usd, expRoomA, tc.label + ': room = equity - $1000 = $' + expRoomA); n++;
    assert.equal(it.size_leverage, 50, tc.label + ': size_leverage 50'); n++;
    assert.equal(it.size_power_percent, 25, tc.label + ': size_power_percent 25'); n++;
    assert.ok(Math.abs(it.stop_distance_points - Math.abs(call.entry - lv.stop)) < 1e-6, tc.label + ': stop distance recorded'); n++;
    const stRisk = await (await fetch(base + '/api/state')).json();
    assert.equal(stRisk.active_branch, 'btc', tc.label + ': /api/state active_branch btc while NDX is closed'); n++;
    assert.equal(stRisk.branches.btc.active, true, tc.label + ': /api/state BTC branch active'); n++;
    assert.equal(stRisk.branches.ndx.active, false, tc.label + ': /api/state NDX branch inactive'); n++;
    assert.ok(stRisk.btc_branch && stRisk.btc_branch.next_eval_at && stRisk.btc_branch.next_eval_at.endsWith(':00.000Z'), tc.label + ': /api/state shows next BTC eval time'); n++;
    assert.ok(stRisk.live_accounts && stRisk.live_accounts['1001'] && stRisk.live_accounts['1001'].risk_room, tc.label + ': /api/state exposes Account A risk_room'); n++;
    assert.equal(stRisk.live_accounts['1001'].risk_room.hard_floor_usd, 1000, tc.label + ': state hard floor $1000'); n++;
    assert.equal(stRisk.live_accounts['1001'].risk_room.room_usd, Math.round(expRoomA * 100) / 100, tc.label + ': state room = equity - $1000'); n++;
    assert.equal(rt.liveA.armed, true, tc.label + ': Account A stays armed'); n++;
    assert.equal(rt.liveA.auto_disarmed, false, tc.label + ': auto_disarmed false'); n++;
    assert.equal(rt.liveA.baseline_equity_usd, tc.tightRoom ? 1016.40 : 1056.62); n++;
    assert.equal(rt.liveA.floor_equity_usd, tc.tightRoom ? 1016.40 : 1056.62); n++;
    assert.ok(!/room guard/.test(String((execs.find((e) => e.event === 'live_skip' && String(e.account_number) === ACCTA) || {}).reason || '')), tc.label + ': no room guard skip'); n++;
    const skipsA = execs.filter((e) => e.event === 'live_skip' && String(e.account_number) === ACCTA);
    assert.ok(!skipsA.some((s) => /outside the market session/.test(String(s.reason))), tc.label + ': no session-gate skip for BTC Account A'); n++;
    assert.equal(rt.live_intent || null, null, tc.label + ': no Account B intent while NDX is closed'); n++;
    } else {
    assert.ok(it, tc.label + ': pending Account A NDX intent is in runtime'); n++;
    assert.equal(it.status, 'pending'); n++;
    assert.equal(String(it.account_number), ACCTA); n++;
    assert.equal(it.paper_call_id, call.paper_id); n++;
    assert.equal(it.instrument, 'ndx'); n++;
    assert.equal(it.symbol, 'NDX-USD-PERP'); n++;
    assert.equal(it.side, call.side); n++;
    assert.equal(it.entry_ref, call.entry); n++;
    assert.equal(it.stop, call.stop); n++;
    assert.equal(it.target, call.target); n++;
    assert.ok(it.lots > 0, tc.label + ': sized lots > 0'); n++;
    const lv = Risk.roundTpslLevels(call.side, call.stop, call.target);
    assert.equal(it.rounded_stop, lv.stop); n++;
    assert.equal(it.rounded_target, lv.target); n++;
    const stopDistA = Math.abs(call.entry - lv.stop);
    const expRoomA = tc.tightRoom ? 16.4 : 56.44;
    const expRiskBudgetA = Math.round(expRoomA * 0.5 * 1e6) / 1e6;
    const expLotsA = Risk.floorToStep(expRiskBudgetA / stopDistA, Risk.LOT_STEP);
    assert.equal(it.size_rule, 'room_fraction', tc.label + ': Account A NDX uses room-fraction sizing'); n++;
    assert.equal(it.fixed_risk_usd, null, tc.label + ': fixed $5 risk not recorded'); n++;
    assert.equal(it.risk_fraction, 0.5, tc.label + ': missing risk_fraction defaults to 0.5'); n++;
    assert.equal(it.risk_multiplier, null, tc.label + ': no confidence multiplier'); n++;
    assert.equal(it.confidence_reason, null, tc.label + ': no confidence reason'); n++;
    assert.ok(/risk_fraction 0\.5 of room/.test(String(it.risk_fraction_reason || '')), tc.label + ': risk_fraction_reason explains the size'); n++;
    assert.equal(it.risk_budget_usd, expRiskBudgetA, tc.label + ': risk budget = 0.5 x room $' + expRoomA); n++;
    assert.ok(it.risk_usd > 0 && it.risk_usd <= expRiskBudgetA + 1e-9, tc.label + ': risk_usd stored on the intent'); n++;
    assert.equal(it.lots, expLotsA, tc.label + ': lots = floor($' + expRiskBudgetA + ' / ' + stopDistA + ' pts) = ' + expLotsA + ', got ' + it.lots); n++;
    assert.ok(Math.abs(it.stop_distance_points - stopDistA) < 1e-6, tc.label + ': stop distance recorded'); n++;
    assert.ok(it.risk_at_stop_usd <= expRiskBudgetA + 1e-9 && it.risk_at_stop_usd > 0, tc.label + ': risk at stop within the chosen fraction'); n++;
    const stRisk = await (await fetch(base + '/api/state')).json();
    assert.equal(stRisk.active_branch, 'ndx', tc.label + ': /api/state active_branch ndx while NDX is open'); n++;
    assert.ok(stRisk.live_accounts && stRisk.live_accounts['1001'] && stRisk.live_accounts['1001'].risk_room, tc.label + ': /api/state exposes Account A risk_room'); n++;
    assert.equal(stRisk.live_accounts['1001'].risk_room.hard_floor_usd, 1000, tc.label + ': state hard floor $1000'); n++;
    assert.equal(stRisk.live_accounts['1001'].risk_room.room_usd, Math.round(expRoomA * 100) / 100, tc.label + ': state room = equity - $1000'); n++;
    assert.equal(stRisk.live_accounts['1001'].risk_room.default_risk_usd, Math.round(expRoomA * 0.5 * 100) / 100, tc.label + ': state default risk = 0.5 x room'); n++;
    assert.ok(stRisk.live_accounts['1001'].sizing_preview && stRisk.live_accounts['1001'].sizing_preview.size_rule === 'room_fraction', tc.label + ': sizing preview uses room_fraction'); n++;
    assert.equal(rt.liveA.armed, true, tc.label + ': Account A stays armed'); n++;
    assert.equal(rt.liveA.auto_disarmed, false, tc.label + ': auto_disarmed false'); n++;
    assert.equal(rt.liveA.baseline_equity_usd, tc.tightRoom ? 1016.40 : 1056.62); n++;
    assert.equal(rt.liveA.floor_equity_usd, tc.tightRoom ? 1016.40 : 1056.62); n++;
    assert.equal(it.room_usd, expRoomA, tc.label + ': room = equity - $1000 = $' + expRoomA); n++;
    assert.ok(!/room guard/.test(String((execs.find((e) => e.event === 'live_skip' && String(e.account_number) === ACCTA) || {}).reason || '')), tc.label + ': no room guard skip'); n++;
    const skipsA = execs.filter((e) => e.event === 'live_skip' && String(e.account_number) === ACCTA);
    assert.ok(!skipsA.some((s) => /outside the market session/.test(String(s.reason))), tc.label + ': no session-gate skip for Account A'); n++;
    }
    console.log('PASS Account A live intent: ' + tc.label);
    return n;
  } finally {
    try { child.kill(); } catch {}
    try { stub.close(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

async function offSessionLiveIntentTests() {
  const cases = [
    { label: '16:05 ET NDX break -> BTC branch', fixed: Date.parse('2026-12-22T21:05:00.500Z'), branch: 'btc' },
    { label: '02:00 ET overnight NDX open -> NDX branch', fixed: Date.parse('2026-12-23T07:00:00.500Z'), branch: 'ndx' },
    { label: '02:00 ET tight room after baseline reset ($1016.40)', fixed: Date.parse('2026-12-23T07:00:00.500Z'), branch: 'ndx', tightRoom: true },
    { label: '02:00 ET short heartbeat gap (auto-disarmed 5s ago, heartbeat 12s old, Vest signed in)', fixed: Date.parse('2026-12-23T07:00:00.500Z'), branch: 'ndx', shortGap: true },
  ];
  let total = 0;
  for (const tc of cases) total += await runOffSessionCase(tc);
  return total;
}

(async () => {
  riskTests();
  await serverTests();
  const offN = await offSessionLiveIntentTests();
  console.log('accountA.test.cjs: all checks passed (' + offN + ' off-session live intent checks)');
})().catch((err) => {
  console.error('accountA.test.cjs FAILED:', err);
  process.exit(1);
});
