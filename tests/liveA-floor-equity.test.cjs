/*
 * Account A floor equity tests (2026-12-22):
 * The Vest page "Value" field drops by about the locked margin while a
 * position is open. Total equity for the floor check is always computed the
 * same way, from page "Value" or from the API balance:
 *   cash/balance + locked margin ("In Positions") + unrealized P&L ("Unr. PnL")
 * 1. Extension: page fields are read from the header; total equity is correct;
 *    missing locked margin sets floorCheckSkipped.
 * 2. Server: page "Value" drops by the locked margin with an open bot trade ->
 *    NO drawdown stop (page Value source and API balance source).
 * 3. Server: real equity at/below the floor -> drawdown stop + bot-only flatten.
 * 4. Server: locked margin missing (or $0.00 while the bot trade is open) ->
 *    floor check skipped and logged, no stop, trade stays open.
 * Run: node tests/liveA-floor-equity.test.cjs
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
const ACCTA = '1001';
const ACCTA_ID = '00000000-0000-4000-8000-000000001001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extensionTests() {
  const contentSrc = fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'content.js'), 'utf8');
  let selected = ACCTA;
  const dom = { value: '$860.13', pnl: '+$3.67', inPos: '$195.79', acct: '1001 Account 1001', hasPnl: true, hasInPos: true };
  function Element() {}
  function makeEl(text, sib) {
    const el = new Element();
    el.innerText = text;
    el.textContent = text;
    el.nextElementSibling = sib || null;
    el.parentElement = null;
    el.getBoundingClientRect = () => ({ top: 10, bottom: 30, left: 0, right: 100, width: 100, height: 20 });
    return el;
  }
  const els = {};
  function rebuild() {
    els.valueVal = makeEl(dom.value);
    els.valueLabel = makeEl('Value', els.valueVal);
    els.pnlVal = makeEl(dom.pnl);
    els.pnlLabel = makeEl('Unr. PnL', els.pnlVal);
    els.inPosVal = makeEl(dom.inPos);
    els.inPosLabel = makeEl('In Positions', els.inPosVal);
    els.acctEl = makeEl(dom.acct);
  }
  rebuild();
  function allEls() {
    const out = [els.valueLabel, els.valueVal];
    if (dom.hasPnl) out.push(els.pnlLabel, els.pnlVal);
    if (dom.hasInPos) out.push(els.inPosLabel, els.inPosVal);
    return out;
  }
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => 0,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    Element,
    location: { pathname: '/trade/NAS100-PERP' },
    document: {
      readyState: 'complete',
      body: null,
      addEventListener() {},
      querySelectorAll(sel) {
        const s = String(sel || '');
        if (s.indexOf('header') >= 0 || s.indexOf('button') >= 0) return [els.acctEl];
        return allEls();
      },
      querySelector: () => null,
      getElementById: () => null,
    },
    chrome: {
      runtime: {
        lastError: null,
        getURL: (p) => p,
        sendMessage(msg, cb) { setTimeout(() => cb({ ok: true, data: { ok: true } }), 0); },
      },
    },
    VestBotEngine: Engine,
    VestBotChart: {},
    VestBotRisk: Risk,
    VestBotNavGuard: require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'navguard.js')),
    VestBotExecutor: {
      create() {
        return {
          getPositionIndicators: () => ({ hasOpenPosition: true, flattenEnabled: true, inPositionsUsd: 195.79 }),
          flattenAll: async () => { throw new Error('Flatten All must never be clicked'); },
          getAccountText: () => selected + ' Account ' + selected,
          getSelectedAccountNumber: () => selected,
          isTargetAccountSelected: () => true,
          readTradeHistoryDom: () => [],
          readOpenOrdersDom: () => [],
          resetTicket() {},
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
  assert.ok(hook && hook.liveAccountInfo, 'content.js test hook exposes liveAccountInfo');
  const now = Date.now();
  hook.state.accounts = [{ number: ACCTA, type: 'Funded', balance: 1052.25, startingBalance: 1040 }];
  hook.state.apiSnapshots = {
    '/v3/accounts': {
      data: { accounts: [{ account_id: ACCTA_ID, amount: 855.64, account_type: 'Funded', active: true }] },
      at: now,
    },
  };
  hook.state.openTrades = { '1001': { lots: 0.3508, entry_price: 27906.75, margin_usd: 195.79 } };

  // 1. Page Value dropped by the locked margin while the bot trade is open:
  //    Value $860.13 + In Positions $195.79 -> equity $1,055.92 (Unr. PnL +$3.67 separate).
  let info = hook.liveAccountInfo('1001');
  assert.equal(info.lockedMarginUsd, 195.79, 'page In Positions read as locked margin');
  assert.equal(info.unrealizedPnlUsd, 3.67, 'page Unr. PnL read');
  assert.equal(info.floorCheckSkipped, null, 'readable page fields: floor check not skipped');
  assert.ok(Math.abs(info.equity - 1055.92) < 1e-6, 'total equity = Value + locked margin: ' + info.equity);
  assert.equal(info.equitySource, 'dom_account_value_plus_locked_margin_plus_unrealized_pnl');
  assert.equal(info.marginAdjusted, true);
  assert.equal(info.equityBase, 860.13, 'raw page Value kept as equityBase');

  // 2. Page Value that already includes the locked margin is not double-counted.
  dom.value = '$1,055.92';
  rebuild();
  info = hook.liveAccountInfo('1001');
  assert.ok(Math.abs(info.equity - 1055.92) < 1e-6, 'fully loaded Value used as-is: ' + info.equity);
  assert.equal(info.marginAdjusted, false);

  // 3. Locked margin missing -> floor check skipped, no guessed margin from the trade record.
  dom.value = '$860.13';
  dom.hasInPos = false;
  rebuild();
  info = hook.liveAccountInfo('1001');
  assert.match(String(info.floorCheckSkipped || ''), /locked margin \("In Positions"\) not readable on page/);
  assert.equal(info.lockedMarginUsd, null);
  assert.ok(Math.abs(info.equity - 860.13) < 1e-6, 'unreadable locked margin: equity not guessed');
  assert.equal(info.marginAdjusted, false);

  // 4. Page shows In Positions $0.00 while the bot trade is open -> skipped.
  dom.hasInPos = true;
  dom.inPos = '$0.00';
  rebuild();
  info = hook.liveAccountInfo('1001');
  assert.match(String(info.floorCheckSkipped || ''), /shows \$0\.00 locked margin \("In Positions"\) while the bot trade is open/);
  assert.equal(info.lockedMarginUsd, 0);

  // 5. Page Value shown for the other account (header says 1002) -> API balance base, skipped
  //    (locked margin not readable for Account A).
  dom.acct = '1002 Account 1002';
  rebuild();
  info = hook.liveAccountInfo('1001');
  assert.equal(info.equitySource, 'api_amount');
  assert.ok(Math.abs(info.equity - 855.64) < 1e-6, 'API balance base used when header is not Account A');
  assert.match(String(info.floorCheckSkipped || ''), /locked margin \("In Positions"\) not readable on page/);

  // 6. Flat Account A: page shows $0.00 locked margin and $0.00 uPnL -> equity = page Value, no skip.
  hook.state.openTrades = {};
  dom.acct = '1001 Account 1001';
  dom.value = '$1,052.25';
  dom.pnl = '$0.00';
  dom.inPos = '$0.00';
  rebuild();
  info = hook.liveAccountInfo('1001');
  assert.equal(info.floorCheckSkipped, null, 'flat readable reading is checked');
  assert.ok(Math.abs(info.equity - 1052.25) < 1e-6, 'flat equity = page Value: ' + info.equity);
  assert.equal(info.equitySource, 'dom_account_value');
  console.log('PASS extension floor equity: page Value + locked margin + Unr. PnL, missing locked margin skipped');
}

async function serverTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-acctA-equity-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify([
    { id: 'acc-1001-example', number: '1001', type: 'Funded', balance: 1052.25, startingBalance: 1040, source: 'vest' },
    { id: 'acc-1002-example', number: '1002', type: 'Funded', balance: 1003.13, startingBalance: 1000, source: 'vest' },
  ]));
  fs.writeFileSync(path.join(tmp, 'proofs.json'), JSON.stringify({ tests_passed: true, tests_at: nowIso }));
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'journal.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'executions.jsonl'), '');
  const openTrade = {
    journal_id: 'live-1001-test-1', live: true, account_number: ACCTA, account_id: ACCTA_ID,
    lots: 0.3508, lot: 0.3508, entry_price: 27906.75, stop: 27878.25, target: 27947,
    margin_usd: 195.79, status: 'open',
  };
  const seed = (over) => ({
    armed: false, dry_run: true, paper_mode: true, engine_running: false,
    stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
    live_halted: false, live_realized_pnl_usd: 0, live_day_realized_pnl_usd: 0,
    day_key: Risk.tradingDayKey(Date.now()), live_day_key: Risk.tradingDayKey(Date.now()),
    day_start_equity: 1000, trades_today: 0, live_closed_journal_ids: [],
    liveA: Object.assign({
      enabled: true, armed: true, auto_disarmed: false,
      baseline_equity_usd: 1056.62, floor_equity_usd: 1056.62, drawdown_stop_usd: 0,
      drawdown_hit: false, stopped_reason: null, stopped_at: null,
      account_snapshot: {
        account_number: ACCTA, account_id: ACCTA_ID, account_type: 'Funded',
        equity: 1052.25, starting_equity: 1040, max_drawdown_limit: 1000,
        open_positions: 1, positions_known: true, snapshot_at: nowIso,
        snapshot_fresh: true, source: 'test 1001',
      },
      open_trade: Object.assign({}, openTrade), open_risk_usd: 10,
      intent: null, pending_exit: null, flatten_request: null,
      realized_pnl_usd: 0, trades_today: 0,
    }, over || {}),
  });
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(seed()));
  const port = 7300 + Math.floor(Math.random() * 200);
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
  const writeRt = (rt) => fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rt));
  const resetA = () => {
    const r = readRt();
    r.liveA.armed = true;
    r.liveA.drawdown_hit = false;
    r.liveA.stopped_reason = null;
    r.liveA.stopped_at = null;
    r.liveA.flatten_request = null;
    r.liveA.floor_check_skipped = null;
    r.liveA.last_floor_skip_log = null;
    writeRt(r);
  };
  const countLog = (re) => (logText.match(re) || []).length;
  const heartbeatA = async (over) => {
    const ts = new Date().toISOString();
    const liveA = Object.assign({
      accountNumber: ACCTA, accountId: ACCTA_ID, accountType: 'Funded',
      equity: 1052.25, equityRaw: 1052.25, equityBase: 1052.25, equitySource: 'dom_account_value',
      domAccountNumber: ACCTA, startingEquity: 1040, maxDrawdownLimit: 1000,
      snapshotAt: ts, openPositions: 1, positionsKnown: true, selected: true,
      lockedMarginUsd: 0, unrealizedPnlUsd: 0, apiBalanceUsd: null,
      source: 'test heartbeat (Account A selected)',
    }, over || {});
    const body = {
      at: Date.now(), accountSnapshotAt: ts, equity: 1000, startingEquity: 1000, maxDrawdownLimit: 990,
      accountNumber: '1002', accountId: Risk.ACCOUNT_ID, accountType: 'Funded',
      openPositions: 0, hasOpenPosition: false, flatOnPage: true,
      engineRunning: false, powerOn: true, armed: false, dryRun: true, tradesToday: 0,
      lastPrice: 28130, hasOpenTrade: false, source: 'test 1002',
      vestAccounts: { captured_at: ts, selected_account_number: '1002', accounts: [] },
      quote: { bid: 28129.25, ask: 28130.75, at: ts, source: 'vest_page_ws' },
      liveAccounts: {
        '1002': {
          accountNumber: '1002', accountId: Risk.ACCOUNT_ID, accountType: 'Funded',
          equity: 1000, startingEquity: 1000, maxDrawdownLimit: 990, snapshotAt: ts,
          openPositions: 0, positionsKnown: true, selected: true, source: 'test 1002',
        },
        '1001': liveA,
      },
    };
    return api('POST', '/api/heartbeat', body);
  };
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

    // (a) Page Value drops by about the locked margin while the bot trade is open.
    // Page: Value $860.13, In Positions $195.79, Unr. PnL +$3.67 -> equity $1,055.92 above the stored floor.
    let hb = await heartbeatA({
      equityBase: 860.13, equityRaw: 860.13, equitySource: 'dom_account_value',
      lockedMarginUsd: 195.79, unrealizedPnlUsd: 3.67, apiBalanceUsd: 855.64, openPositions: 1,
    });
    assert.equal(hb.status, 200, JSON.stringify(hb.data).slice(0, 300));
    let rt = readRt();
    let snap = rt.liveA.account_snapshot;
    assert.equal(rt.liveA.armed, true, 'page Value drop by locked margin must not disarm Account A');
    assert.equal(rt.liveA.drawdown_hit, false, 'no drawdown hit from the page Value drop');
    assert.equal(rt.liveA.stopped_reason, null, 'no stop reason from the page Value drop');
    assert.equal(rt.liveA.flatten_request, null, 'no flatten request from the page Value drop');
    assert.ok(Math.abs(snap.equity - 1055.92) < 1e-6, 'floor equity = Value + locked margin: ' + snap.equity);
    assert.equal(snap.equity_readback, 860.13, 'raw page Value stored as readback');
    assert.ok(Math.abs(snap.locked_margin_added_usd - 195.79) < 1e-6, 'locked margin added recorded: ' + snap.locked_margin_added_usd);
    assert.equal(snap.equity_source, 'dom_account_value_plus_locked_margin_plus_unrealized_pnl');
    assert.equal(snap.margin_adjusted, true);
    assert.equal(snap.floor_check_skipped, null);
    assert.ok(Math.abs(snap.locked_margin_usd - 195.79) < 1e-6, 'page locked margin stored');
    assert.ok(Math.abs(snap.unrealized_pnl_usd - 3.67) < 1e-6, 'page unrealized P&L stored');
    assert.equal(countLog(/ACCOUNT A DRAWDOWN STOP/), 0, 'no drawdown stop log for the page Value drop');

    // (a2) Same formula from the API balance source: balance $855.64 + margin $195.79 + uPnL $3.67 = $1,015.10.
    hb = await heartbeatA({
      equityBase: 855.64, equityRaw: 855.64, equitySource: 'api_amount',
      lockedMarginUsd: 195.79, unrealizedPnlUsd: 3.67, openPositions: 1,
    });
    assert.equal(hb.status, 200);
    rt = readRt();
    snap = rt.liveA.account_snapshot;
    assert.equal(rt.liveA.armed, true, 'API balance source: still armed');
    assert.equal(rt.liveA.drawdown_hit, false, 'API balance source: no drawdown hit');
    assert.ok(Math.abs(snap.equity - 1055.10) < 1e-6, 'API balance + locked margin + uPnL: ' + snap.equity);
    assert.equal(snap.equity_source, 'api_amount_plus_locked_margin_plus_unrealized_pnl');
    assert.equal(snap.margin_adjusted, true);

    // (b1) Real equity at/below the floor (page Value source): auto-disarm OFF -> no stop, no flatten.
    resetA();
    hb = await heartbeatA({
      equityBase: 820.00, equityRaw: 820.00, equitySource: 'dom_account_value',
      lockedMarginUsd: 195.79, unrealizedPnlUsd: -10.00, apiBalanceUsd: 855.64, openPositions: 1,
    });
    assert.equal(hb.status, 200);
    rt = readRt();
    snap = rt.liveA.account_snapshot;
    assert.equal(rt.liveA.drawdown_hit, false, 'equity below floor does not set drawdown_hit (auto-disarm off)');
    assert.equal(rt.liveA.armed, true, 'equity below floor does not disarm Account A (auto-disarm off)');
    assert.equal(rt.liveA.auto_disarmed, false, 'no auto_disarmed flag');
    assert.ok(Math.abs(snap.equity - 1015.79) < 1e-6, 'floor equity = 820.00 + 195.79 = 1015.79: ' + snap.equity);
    assert.equal(rt.liveA.stopped_reason, null, 'no stop reason on equity drop');
    assert.equal(rt.liveA.flatten_request, null, 'no auto flatten request');
    assert.ok(rt.liveA.open_trade && rt.liveA.open_trade.journal_id === 'live-1001-test-1', 'bot trade stays open');
    assert.equal(countLog(/ACCOUNT A DRAWDOWN STOP/), 0, 'no drawdown stop logged (auto-disarm off)');

    // (b2) Real equity at/below the floor (API balance source): auto-disarm OFF -> no stop, no flatten.
    resetA();
    hb = await heartbeatA({
      equityBase: 840.83, equityRaw: 840.83, equitySource: 'api_amount',
      lockedMarginUsd: 195.79, unrealizedPnlUsd: -20.00, openPositions: 1,
    });
    assert.equal(hb.status, 200);
    rt = readRt();
    assert.equal(rt.liveA.drawdown_hit, false, 'equity below floor (API source) does not set drawdown_hit');
    assert.equal(rt.liveA.armed, true, 'equity below floor (API source) keeps Account A armed');
    assert.ok(Math.abs(rt.liveA.account_snapshot.equity - 1016.62) < 1e-6, 'floor equity = 840.83 + 195.79 - 20.00 = 1016.62: ' + rt.liveA.account_snapshot.equity);
    assert.equal(rt.liveA.stopped_reason, null, 'no stop reason (API source)');
    assert.equal(rt.liveA.flatten_request, null, 'no flatten request (API source)');
    assert.ok(rt.liveA.open_trade && rt.liveA.open_trade.journal_id === 'live-1001-test-1', 'bot trade stays open (API source)');

    // (c1) Locked margin missing -> floor check skipped and logged; no stop, trade stays open.
    resetA();
    hb = await heartbeatA({
      equityBase: 860.13, equityRaw: 860.13, equitySource: 'dom_account_value',
      lockedMarginUsd: undefined, unrealizedPnlUsd: 3.67, openPositions: 1, // no locked margin on purpose
    });
    assert.equal(hb.status, 200);
    rt = readRt();
    snap = rt.liveA.account_snapshot;
    assert.equal(rt.liveA.armed, true, 'missing locked margin: Account A stays armed');
    assert.equal(rt.liveA.drawdown_hit, false, 'missing locked margin: no drawdown hit');
    assert.equal(rt.liveA.flatten_request, null, 'missing locked margin: no flatten request');
    assert.ok(rt.liveA.open_trade && rt.liveA.open_trade.journal_id === 'live-1001-test-1', 'bot trade stays open');
    assert.match(String(snap.floor_check_skipped || ''), /locked margin \("In Positions"\) not readable on page/, 'snapshot marks the floor check skipped');
    assert.ok(Math.abs(snap.equity - 860.13) < 1e-6, 'no guessed locked margin added: ' + snap.equity);
    assert.equal(rt.liveA.floor_check_skipped, 'locked margin ("In Positions") not readable on page');
    const skipLogs1 = countLog(/ACCOUNT A FLOOR CHECK SKIPPED: locked margin \("In Positions"\) not readable on page/);
    assert.equal(skipLogs1, 1, 'floor check skip logged once');
    assert.ok(!/ACCOUNT A DRAWDOWN STOP/.test(logText.split('locked margin ("In Positions") not readable')[1] || ''), 'no stop after the skipped reading');
    const stC = await api('GET', '/api/state');
    assert.equal(stC.data.live_accounts['1001'].armed, true, 'state: Account A armed after skipped reading');
    assert.equal(stC.data.live_accounts['1001'].floor_check_skipped, 'locked margin ("In Positions") not readable on page', 'state exposes the skip');
    // A second identical reading shortly after does not spam the log.
    hb = await heartbeatA({
      equityBase: 860.13, equityRaw: 860.13, equitySource: 'dom_account_value',
      lockedMarginUsd: undefined, unrealizedPnlUsd: 3.67, openPositions: 1,
    });
    assert.equal(hb.status, 200);
    assert.equal(countLog(/ACCOUNT A FLOOR CHECK SKIPPED: locked margin \("In Positions"\) not readable on page/), 1, 'skip log throttled for the same reason');

    // (c2) Page shows $0.00 locked margin while the bot trade is open -> skipped + logged.
    hb = await heartbeatA({
      equityBase: 860.13, equityRaw: 860.13, equitySource: 'dom_account_value',
      lockedMarginUsd: 0, unrealizedPnlUsd: 0, openPositions: 1,
    });
    assert.equal(hb.status, 200);
    rt = readRt();
    assert.equal(rt.liveA.armed, true, 'zero page margin with open bot trade: still armed');
    assert.equal(rt.liveA.drawdown_hit, false, 'zero page margin with open bot trade: no drawdown hit');
    assert.match(String(rt.liveA.account_snapshot.floor_check_skipped || ''), /page shows \$0\.00 locked margin \("In Positions"\) while the bot trade is open/);
    assert.ok(countLog(/ACCOUNT A FLOOR CHECK SKIPPED: page shows \$0\.00 locked margin \("In Positions"\) while the bot trade is open/) === 1, 'zero-margin skip logged');

    // (c3) A readable reading after a skip clears the skip flag and checks normally.
    hb = await heartbeatA({
      equityBase: 860.13, equityRaw: 860.13, equitySource: 'dom_account_value',
      lockedMarginUsd: 195.79, unrealizedPnlUsd: 3.67, apiBalanceUsd: 855.64, openPositions: 1,
    });
    assert.equal(hb.status, 200);
    rt = readRt();
    assert.equal(rt.liveA.account_snapshot.floor_check_skipped, null, 'skip flag cleared by readable reading');
    assert.equal(rt.liveA.floor_check_skipped, null, 'live skip flag cleared by readable reading');
    assert.equal(rt.liveA.armed, true);
    assert.equal(rt.liveA.drawdown_hit, false);

    // No real order can be placed by these tests: liveA is still armed but the
    // server has no extension and no intent flow triggered here. Account B stays untouched.
    const st = (await api('GET', '/api/state')).data;
    assert.equal(st.live_accounts['1002'].armed, false, 'Account B untouched');
    assert.equal(st.live_accounts['1002'].floor_hit, false, 'Account B floor not hit');
    console.log('PASS server floor equity: page Value drop no stop, equity below floor no auto-disarm/flatten, missing locked margin skipped + logged');
  } finally {
    try { child.kill(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

(async () => {
  extensionTests();
  await serverTests();
  console.log('liveA-floor-equity.test.cjs: all checks passed');
})().catch((err) => {
  console.error('liveA-floor-equity.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
