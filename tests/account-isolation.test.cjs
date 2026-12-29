/*
 * Account isolation tests (2026-12-22):
 * 1. Extension: Account A must not read an Account B DOM header value when
 *    the header account number is missing or is 44.
 * 2. Server: Account B's $995 floor stop must not set drawdown_hit, floor_hit,
 *    disarmed state or a stop reason on Account A.
 * 3. Server: an old/global stop call carrying Account B's floor reason must
 *    not touch Account A.
 * 4. Server: a forged/stale Account A DOM snapshot from Account B is rejected
 *    and Account A keeps its own equity and floor.
 * 5. Server: Account A's own floor stop names Account A's own equity/floor
 *    and leaves Account B untouched.
 * 6. Server: Account A can be re-armed on its existing $1016.62 floor while
 *    Account B stays below its $995 floor and disarmed. Account B's floor
 *    stop is scoped to runtime.liveB and never writes the legacy top-level
 *    stop_requested/floor_hit flags.
 * 7. Extension regression (2026-12-22 08:03 PT): Account B floor-stopped with
 *    the legacy top-level stop_requested/floor_hit flags AND scoped liveB
 *    flags set, Account A armed and flat -> a live entry signal for Account A
 *    must pass the extension check and be sent. Account A's own drawdown_hit
 *    must still block it.
 * 8. Server (2026-12-22 09:03 PT): the Vest login watchdog. A heartbeat that
 *    reports the Vest page logged out (Sign Up / Log In) sets vest_logged_out
 *    in the runtime and /api/state, writes one vest_logged_out journal entry,
 *    and a later signed-in heartbeat clears the flag with one vest_logged_in
 *    entry.
 * Run: node tests/account-isolation.test.cjs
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
const ACCTB = Risk.ACCOUNT_NUMBER;
const ACCTB_ID = Risk.ACCOUNT_ID;
const ACCTA = Risk.ACCOUNT_A_NUMBER;
const ACCTA_ID = Risk.ACCOUNT_A_ID;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extensionDomIsolationTests() {
  const contentSrc = fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'content.js'), 'utf8');
  let selected = ACCTA;
  const dom = { valueText: '$994.78', accountText: '1002 Account 1002' };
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
  const valueEl = makeEl('$994.78');
  const labelEl = makeEl('Account Value', valueEl);
  const acctEl = makeEl('1002 Account 1002');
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
        if (s.indexOf('header') >= 0 || s.indexOf('button') >= 0) return [acctEl];
        return [labelEl, valueEl];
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
          getPositionIndicators: () => ({ hasOpenPosition: false, flattenEnabled: false, inPositionsUsd: 0 }),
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
  hook.state.accounts = [{ number: ACCTA, type: 'Funded', balance: 1056.44, startingBalance: 1040 }];
  hook.state.apiSnapshots = {
    '/v3/accounts': {
      data: { accounts: [{ account_id: ACCTA_ID, amount: 1056.44, account_type: 'Funded', active: true }] },
      at: now,
    },
  };

  // Stale Account B header while selector says 1001 -> DOM value must be rejected.
  dom.valueText = '$994.78';
  valueEl.innerText = dom.valueText;
  valueEl.textContent = dom.valueText;
  acctEl.innerText = '1002 Account 1002';
  acctEl.textContent = acctEl.innerText;
  let info = hook.liveAccountInfo('1001');
  assert.equal(info.equity, 1056.44, 'stale 1002 DOM value cannot enter Account A snapshot');
  assert.equal(info.equitySource, 'api_amount', 'Account A falls back to its own API balance');
  assert.equal(info.domAccountNumber, '1002', 'DOM account number recorded as 1002');

  // Missing DOM account number -> DOM value must also be rejected.
  acctEl.innerText = '';
  acctEl.textContent = '';
  info = hook.liveAccountInfo('1001');
  assert.equal(info.equity, 1056.44, 'DOM value with no header account number is rejected for Account A');
  assert.equal(info.equitySource, 'api_amount');
  assert.equal(info.domAccountNumber, null);

  // Header says 1001 -> its own DOM value is accepted.
  valueEl.innerText = '$1,056.44';
  valueEl.textContent = valueEl.innerText;
  acctEl.innerText = '1001 Account 1001';
  acctEl.textContent = acctEl.innerText;
  info = hook.liveAccountInfo('1001');
  assert.equal(info.equity, 1056.44, 'own DOM value accepted when header says 1001');
  assert.equal(info.equitySource, 'dom_account_value');
  assert.equal(info.domAccountNumber, '1001');
  console.log('PASS extension DOM isolation: stale/missing 1002 header cannot enter Account A snapshot');
}

async function extensionAIgnoresBStopFlagsTest() {
  const contentSrc = fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'content.js'), 'utf8');
  const messages = [];
  const metrics = { prepared: 0, submitted: 0 };
  let flatNow = false;
  let lastPrepared = null;
  // Market-open timestamp for the caps/session check so this test does not
  // depend on the real wall-clock session (same as incident-fix.test.cjs).
  const RiskTest = Object.assign({}, Risk, {
    evaluateCaps: (input) => Risk.evaluateCaps(Object.assign({}, input, { nowMs: Date.parse('2026-12-21T15:05:00.000Z') })),
  });
  let hook = null;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => 0,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    location: { pathname: '/trade/NAS100-PERP' },
    document: { readyState: 'complete', body: null, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, getElementById: () => null },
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
    VestBotRisk: RiskTest,
    VestBotNavGuard: require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'navguard.js')),
    VestBotExecutor: {
      create() {
        return {
          getPositionIndicators: () => ({ hasOpenPosition: flatNow, flattenEnabled: flatNow, inPositionsUsd: 0 }),
          flattenAll: async () => { throw new Error('Flatten All must never be clicked'); },
          getAccountText: () => ACCTA + ' Account ' + ACCTA,
          getSelectedAccountNumber: () => ACCTA,
          isTargetAccountSelected: () => true,
          readTradeHistoryDom: () => [],
          readOpenOrdersDom: () => [],
          resetTicket() {},
          getAccountEquityFromDom: () => 1056.44,
          clickAccountTab: async () => false,
          tpslLevels: (side, stop, target) => Executor.ticketTpslLevels(side, stop, target),
          prepareTicket: async (o) => {
            metrics.prepared++;
            const lv = Executor.ticketTpslLevels(o.side, o.stop, o.target);
            lastPrepared = { o, lv };
            const plan = {
              side: o.side, lot: o.lot, modelLot: o.modelLot, amountUsd: Math.floor(o.lot * o.refPrice * 100) / 100,
              expectedQuantity: o.lot, previewQuantity: o.lot, refPrice: o.refPrice, stop: o.stop, target: o.target,
              sl_price: lv.stop, tp_price: lv.target,
              payload: {
                orderType: 'market', quantity: String(o.lot), leverage: '50', timeInForce: 'IOC', symbol: Risk.SYMBOL, side: o.side,
                takeProfits: [{ executionType: 'market', triggerPrice: lv.target.toFixed(2) }],
                stopLosses: [{ executionType: 'market', triggerPrice: lv.stop.toFixed(2) }],
              },
            };
            return { ok: true, plan };
          },
          submitPrepared: async (side) => {
            metrics.submitted++;
            const clickedAt = Date.now() - 200;
            hook.state.netLog.push({
              method: 'POST', path: '/v3/positions/open', at: clickedAt, status: 200,
              requestBody: JSON.stringify({
                orderType: 'market', quantity: String(lastPrepared.o.lot), leverage: '50', timeInForce: 'IOC', symbol: Risk.SYMBOL, side,
                takeProfits: [{ executionType: 'market', triggerPrice: lastPrepared.lv.target.toFixed(2) }],
                stopLosses: [{ executionType: 'market', triggerPrice: lastPrepared.lv.stop.toFixed(2) }],
              }),
              response: { positionId: 'pos-1001-1', orderId: 'ord-1001-1', commandId: 'cmd-1001-1', stopLossIds: ['sl-1001'], takeProfitIds: ['tp-1001'] },
            });
            flatNow = true;
            return { ok: true, clickedAt };
          },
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
  hook = sandbox.__VEST_BOT_TEST_HOOK__;
  assert.ok(hook && hook.handleLiveIntent, 'content.js test hook exposes handleLiveIntent');
  const stopReasonB = 'drawdown floor: equity $994.78 at/below floor $995.00';
  // Account B's 10:31Z floor stop: legacy top-level flags AND scoped liveB flags.
  const runtimeBStopped = () => ({
    armed: false, dry_run: true, paper_mode: true, engine_running: false,
    stop_requested: true, stop_source: 'operator', stopped_reason: stopReasonB, stopped_at: new Date().toISOString(),
    floor_hit: true, floor_hit_reason: 'equity $994.78 at/below floor $995.00', floor_hit_at: new Date().toISOString(),
    liveB: {
      stop_requested: true, stop_source: 'floor', stopped_reason: stopReasonB, stopped_at: new Date().toISOString(),
      floor_hit: true, floor_hit_reason: 'equity $994.78 at/below floor $995.00', floor_hit_at: new Date().toISOString(),
    },
    flatten_on_reconnect: false, live_halted: false, trades_today: 0,
    live_open_risk_usd: 0, live_realized_pnl_usd: 0, live_day_realized_pnl_usd: 0, day_start_equity: 1000,
    account_snapshot: { account_number: ACCTB, account_id: ACCTB_ID, account_type: 'Funded', equity: 994.78, starting_equity: 1000, max_drawdown_limit: 990, open_positions: 0 },
  });
  const liveAOwn = () => ({
    enabled: true, armed: true, auto_disarmed: false,
    baseline_equity_usd: 1056.62, floor_equity_usd: 1016.62, drawdown_stop_usd: 40,
    drawdown_hit: false, floor_hit: false, stopped_reason: null, stopped_at: null,
    account_snapshot: {
      account_number: ACCTA, account_id: ACCTA_ID, account_type: 'Funded',
      equity: 1056.44, equity_readback: 1056.44, starting_equity: 1040, max_drawdown_limit: 1000,
      open_positions: 0, positions_known: true, dom_account_number: ACCTA,
      snapshot_at: new Date().toISOString(), snapshot_fresh: true,
    },
    open_trade: null, open_risk_usd: 0, intent: null, pending_exit: null, flatten_request: null,
  });
  const now = Date.now();
  Object.assign(hook.state, {
    mounted: false,
    shadow: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null },
    host: null,
    power: true, running: true, armed: false, armedA: true, dryRun: false, paperMode: false,
    runtime: runtimeBStopped(),
    liveA: liveAOwn(),
    liveAccounts: {
      '1002': { account_number: ACCTB, armed: false, floor_hit: true, account: { equity: 994.78 } },
      '1001': { account_number: ACCTA, armed: true, floor_hit: false, account: { equity: 1056.44 } },
    },
    floorHitB: true,
    flattenOnReconnect: false,
    openTrade: null,
    openTrades: {},
    serverOnline: true, serverFailSince: 0, heartbeatBusy: false, stopBusy: false, execBusy: false, intentBusy: false,
    lastPrice: 28130,
    lastFeedAt: now,
    quote: { bid: 28129.25, ask: 28130.75, at: now },
    tradesToday: 0,
    accounts: [{ number: ACCTA, type: 'Funded', balance: 1056.44, startingBalance: 1040 }],
    apiSnapshots: { '/v3/accounts': { data: { accounts: [{ account_id: ACCTA_ID, amount: 1056.44, account_type: 'Funded', active: true }] }, at: now } },
    netLog: [],
    processedIntentIds: {},
    processedDecisionKeys: {},
    executedAlertIds: {},
    logAlerts: [],
    realizedPnlUsd: -0.19,
    accountInfo: {},
  });
  const entryRef = 28130;
  // Account A uses risk_fraction of room to the Vest hard floor: equity $1056.44 - $1000 = $56.44 room.
  const riskRoomA = 56.44;
  const riskBudgetA = riskRoomA * 0.5;
  const roomRiskA = Risk.sizeFixedRisk({ riskUsd: riskBudgetA, entryPrice: entryRef, stopPrice: 28090, equity: 1056.44, roomUsd: riskRoomA });
  assert.equal(roomRiskA.ok, true, 'room-fraction sizing valid: ' + JSON.stringify(roomRiskA));
  const signalLot = roomRiskA.lots;
  assert.equal(signalLot, 0.7055, '0.5 x $56.44 room = $28.22 over 40 points = 0.7055 lots');
  const intentA = {
    intent_id: 'intent-1001-ignore-1002-stops-1', paper_call_id: 'paper-1001-1', alert_id: 'eval-1001-1',
    account_number: ACCTA, account_id: ACCTA_ID, symbol: Risk.SYMBOL, side: 'long', entry_type: 'market',
    entry_ref: entryRef, stop: 28090, target: 28210, lots: signalLot,
    risk_fraction: 0.5, risk_budget_usd: riskBudgetA, room_usd: riskRoomA,
    planned_risk_usd: roomRiskA.riskAtStopUsd,
    reason: 'regression: Account A live entry while Account B is floor-stopped',
    created_at: new Date().toISOString(), expires_at_ms: Date.now() + 120000,
  };
  const ok = await hook.handleLiveIntent({ ...intentA });
  assert.equal(ok, true, 'handleLiveIntent handled the Account A entry');
  const skipMsgs = messages.filter((m) => m.body && m.body.event === 'live_skip');
  assert.ok(!skipMsgs.some((m) => /live trading is stopped/i.test(String(m.body.reason || ''))), 'Account A entry NOT blocked by "Account A live trading is stopped": ' + JSON.stringify(skipMsgs.map((m) => m.body.reason)));
  assert.equal(skipMsgs.length, 0, 'no live_skip for the Account A entry: ' + JSON.stringify(skipMsgs.map((m) => m.body.reason)));
  assert.equal(metrics.prepared, 1, 'Account A entry passed the extension pre-order caps check (ticket prepared)');
  assert.equal(metrics.submitted, 1, 'Account A entry was submitted to Vest (sent)');
  const filled = messages.filter((m) => m.body && m.body.event === 'order_filled');
  assert.equal(filled.length, 1, 'order_filled recorded for Account A: ' + JSON.stringify(messages.filter((m) => m.body && m.body.event === 'execution_error').map((m) => m.body.error)));
  assert.equal(String(filled[0].body.account_number), ACCTA, 'order_filled names Account A');
  assert.equal(Number(filled[0].body.lots), signalLot, 'order_filled lots equal the room-fraction lot');
  assert.equal(filled[0].body.fixed_risk_usd, null, 'order_filled no longer records fixed $5 risk');
  assert.equal(filled[0].body.size_rule, 'room_fraction', 'order_filled records room_fraction sizing');
  assert.equal(Number(filled[0].body.risk_fraction), 0.5, 'order_filled records the risk fraction');
  assert.equal(Number(filled[0].body.room_usd), riskRoomA, 'order_filled records full room');
  assert.ok(Math.abs(Number(filled[0].body.risk_at_stop_usd) - 28.22) <= 0.01, 'risk at stop is 0.5 x $56.44 = about $28.22: ' + filled[0].body.risk_at_stop_usd);
  assert.equal(hook.state.runtime.floor_hit, true, 'Account B legacy flag unchanged by the Account A entry');
  assert.equal(hook.state.runtime.liveB.floor_hit, true, 'Account B scoped floor flag unchanged by the Account A entry');
  assert.equal(hook.state.liveA.armed, true, 'Account A still armed');
  console.log('PASS extension regression: Account B floor-stopped (legacy + liveB flags) does not block Account A; entry passed caps check and was sent');

  // Auto-disarm on equity/drawdown is OFF for Account A: an old drawdown_hit /
  // floor_hit flag with armed true does not block; manual disarm (armed false) does.
  flatNow = false;
  hook.state.execBusy = false;
  hook.state.intentBusy = false;
  hook.state.openTrades = {};
  hook.state.openTrade = null;
  hook.state.liveA = Object.assign(liveAOwn(), {
    armed: true, drawdown_hit: true, floor_hit: true,
    stopped_reason: 'legacy old floor flag (auto-disarm off)',
  });
  hook.state.armedA = true;
  hook.state.runtime = runtimeBStopped();
  hook.state.lastFeedAt = Date.now();
  hook.state.quote = { bid: 28129.25, ask: 28130.75, at: Date.now() };
  const preparedBeforeOld = metrics.prepared;
  const sentOldHit = await hook.handleLiveIntent({ ...intentA, intent_id: 'intent-1001-old-flag-1', paper_call_id: 'paper-1001-old', expires_at_ms: Date.now() + 120000 });
  assert.equal(sentOldHit, true, 'old drawdown_hit flag does not block an armed Account A (auto-disarm off)');
  assert.equal(metrics.prepared, preparedBeforeOld + 1, 'Account A entry prepared despite old drawdown_hit flag');
  assert.equal(metrics.submitted, 2, 'Account A sent with old drawdown_hit flag while armed');
  console.log('PASS extension regression: old Account A drawdown_hit flag does not block while armed (auto-disarm off)');
  // Manual disarm (armed false) still blocks the live entry.
  flatNow = false;
  hook.state.execBusy = false;
  hook.state.intentBusy = false;
  hook.state.openTrades = {};
  hook.state.openTrade = null;
  hook.state.liveA = Object.assign(liveAOwn(), {
    armed: false,
    stopped_reason: 'manual disarm by the operator',
  });
  hook.state.armedA = false;
  hook.state.runtime = runtimeBStopped();
  hook.state.lastFeedAt = Date.now();
  hook.state.quote = { bid: 28129.25, ask: 28130.75, at: Date.now() };
  const preparedBefore = metrics.prepared;
  await hook.handleLiveIntent({ ...intentA, intent_id: 'intent-1001-manual-disarm-1', paper_call_id: 'paper-1001-2', expires_at_ms: Date.now() + 120000 });
  assert.equal(metrics.prepared, preparedBefore, 'manual disarm blocks Account A before the ticket');
  assert.equal(metrics.submitted, 2, 'no new order sent when Account A is manually disarmed');
  const ownSkip = messages.filter((m) => m.body && m.body.event === 'live_skip' && m.body.intent_id === 'intent-1001-manual-disarm-1');
  assert.equal(ownSkip.length, 1, 'manual disarm records one live_skip');
  assert.match(String(ownSkip[0].body.reason || ''), /Account A not armed \/ manually disarmed/, 'Account A skip reason names manual disarm');
  console.log('PASS extension regression: manual disarm blocks Account A live entry');
}

function runtimeFixture(nowIso) {
  return {
    armed: true, dry_run: false, paper_mode: false, engine_running: true,
    stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
    live_halted: false, live_halt_reason: null,
    floor_hit: false, floor_hit_reason: null, floor_hit_at: null, live_flatten_request: null,
    day_key: Risk.tradingDayKey(Date.now()), live_day_key: Risk.tradingDayKey(Date.now()),
    day_start_equity: 1000, trades_today: 0,
    live_realized_pnl_usd: 0, live_day_realized_pnl_usd: 0, live_open_risk_usd: 0,
    live_closed_journal_ids: [], live_intent: null, live_open_trade: null, live_pending_exit: null,
    last_heartbeat_at: nowIso, extension_connected: true,
    account_snapshot: {
      account_number: ACCTB, account_id: ACCTB_ID, account_type: 'Funded',
      equity: 1000, equity_readback: 1000, equity_source: 'dom_account_value',
      starting_equity: 1000, max_drawdown_limit: 990,
      open_positions: 0, snapshot_at: nowIso, snapshot_fresh: true, snapshot_age_ms: 0,
      source: 'test 1002 dom',
    },
    vest_accounts: { received_at: nowIso, captured_at: nowIso, selected_account_number: ACCTB, accounts: [] },
    liveA: {
      enabled: true, armed: true, auto_disarmed: false,
      baseline_equity_usd: 1056.62, floor_equity_usd: 1016.62, drawdown_stop_usd: 40,
      drawdown_hit: false, stopped_reason: null, stopped_at: null,
      account_snapshot: {
        account_number: ACCTA, account_id: ACCTA_ID, account_type: 'Funded',
        equity: 1056.44, equity_readback: 1056.44, equity_source: 'dom_account_value',
        dom_account_number: ACCTA, starting_equity: 1040, max_drawdown_limit: 1000,
        open_positions: 0, positions_known: true, snapshot_at: nowIso, snapshot_fresh: true,
        source: 'test 1001 dom',
      },
      open_trade: null, open_risk_usd: 0, intent: null, pending_exit: null, flatten_request: null,
      realized_pnl_usd: -0.19, trades_today: 2,
    },
  };
}

async function serverIsolationTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-acct-isolation-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify([
    { id: ACCTA_ID, number: ACCTA, type: 'Funded', balance: 1056.44, startingBalance: 1040, source: 'vest' },
    { id: ACCTB_ID, number: ACCTB, type: 'Funded', balance: 1000, startingBalance: 1000, source: 'vest' },
  ]));
  fs.writeFileSync(path.join(tmp, 'proofs.json'), JSON.stringify({ tests_passed: true, tests_at: nowIso }));
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'journal.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'executions.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(runtimeFixture(nowIso)));

  const port = 7700 + Math.floor(Math.random() * 200);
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

  function heartbeat(opts) {
    const o = opts || {};
    const ts = new Date().toISOString();
    const eqB = o.eqB !== undefined ? o.eqB : 1000;
    const eqA = o.eqA !== undefined ? o.eqA : 1056.44;
    const sellA = o.sellA || {};
    const liveA = Object.assign({
      accountNumber: ACCTA, accountId: ACCTA_ID, accountType: 'Funded',
      equity: eqA, equityRaw: eqA, equityBase: eqA, equitySource: 'dom_account_value',
      lockedMarginUsd: o.lockedMarginUsd !== undefined ? o.lockedMarginUsd : 0,
      unrealizedPnlUsd: o.unrealizedPnlUsd !== undefined ? o.unrealizedPnlUsd : 0,
      domAccountNumber: o.domA !== undefined ? o.domA : ACCTA,
      startingEquity: 1040, maxDrawdownLimit: 1000, snapshotAt: ts,
      openPositions: 0, positionsKnown: true, selected: o.selectedA !== false,
      source: 'test 1001 dom',
    }, sellA);
    const body = {
      at: Date.now(), accountSnapshotAt: ts,
      equity: eqB, equityRaw: eqB, equitySource: 'dom_account_value', marginAdjusted: false,
      startingEquity: 1000, maxDrawdownLimit: 990, drawdownLimitSource: 'Vest account data',
      accountNumber: ACCTB, accountId: ACCTB_ID, accountType: 'Funded',
      openPositions: 0, hasOpenPosition: false, flatOnPage: true,
      engineRunning: true, powerOn: true, armed: eqB > 995, dryRun: false, tradesToday: 0,
      lastPrice: 28130, hasOpenTrade: false,       source: 'test 1002 dom',
      tabSessionId: o.tabSessionId !== undefined ? o.tabSessionId : undefined,
      vestDataAt: o.vestDataAt !== undefined ? o.vestDataAt : undefined,
      vestLoggedOut: o.vestLoggedOut === true,
      vestLoggedOutReason: o.vestLoggedOutReason || undefined,
      vestAccounts: {
        captured_at: ts, selected_account_number: o.selectedVest || ACCTB, accounts: [
          { id: ACCTB_ID, number: ACCTB, type: 'Funded', status: 'active', balance: eqB, starting_balance: 1000, balance_source: 'dom_account_value', max_drawdown_limit: 990, active: true, snapshot_at: ts, balance_snapshot_at: ts },
          { id: ACCTA_ID, number: ACCTA, type: 'Funded', status: 'active', balance: o.vestA !== undefined ? o.vestA : eqA, starting_balance: 1040, balance_source: 'capital_accounts', max_drawdown_limit: 1000, active: true, snapshot_at: ts, balance_snapshot_at: ts },
        ],
      },
      quote: { bid: 28129.25, ask: 28130.75, at: ts, source: 'vest_page_ws' },
      liveAccounts: {
        '1002': {
          accountNumber: ACCTB, accountId: ACCTB_ID, accountType: 'Funded',
          equity: eqB, equityRaw: eqB, equitySource: 'dom_account_value', domAccountNumber: ACCTB,
          startingEquity: 1000, maxDrawdownLimit: 990, snapshotAt: ts,
          openPositions: 0, positionsKnown: true, selected: true, source: 'test 1002 dom',
        },
        '1001': liveA,
      },
    };
    return api('POST', '/api/heartbeat', body);
  }

  let n = 0;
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

    // 1. Healthy heartbeat with both accounts armed.
    let h = await heartbeat({ eqB: 1000, eqA: 1056.44 });
    assert.equal(h.status, 200, JSON.stringify(h.data).slice(0, 300));
    let rt = readRt();
    assert.equal(rt.armed, true, 'Account B armed before its floor hit');
    assert.equal(rt.liveA.armed, true, 'Account A armed before Account B floor hit');
    assert.equal(rt.floor_hit, false);
    assert.equal(rt.liveA.drawdown_hit, false);
    n++;

    // 2. Account B floor hit: only Account B stops. Account A keeps its own state.
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44 });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.liveB && rt.liveB.floor_hit, true, 'Account B floor_hit set in Account B scope (runtime.liveB)');
    assert.equal(rt.floor_hit, undefined, 'legacy top-level floor_hit NOT written by Account B floor stop');
    assert.notEqual(rt.stop_requested, true, 'legacy top-level stop_requested NOT written by Account B floor stop');
    assert.equal(rt.liveB && rt.liveB.stop_requested, true, 'Account B stop requested in Account B scope');
    assert.equal(rt.armed, false, 'Account B disarmed');
    assert.equal(rt.dry_run, true, 'Account B dry run on');
    assert.equal(rt.paper_mode, true, 'Account B paper mode on');
    assert.equal(rt.liveB && rt.liveB.stop_source, 'floor', 'Account B stop source floor (scoped)');
    assert.match((rt.liveB && rt.liveB.floor_hit_reason) || '', /\$994\.78.*\$995\.00/, 'Account B floor reason names 1002 equity/floor');
    assert.match((rt.liveB && rt.liveB.stopped_reason) || '', /drawdown floor: equity \$994\.78 at\/below floor \$995\.00/, 'Account B stop reason names 1002 equity/floor');
    assert.equal(rt.liveA.armed, true, 'Account B floor stop MUST leave Account A armed');
    assert.equal(rt.liveA.drawdown_hit, false, 'Account B floor stop MUST NOT set Account A drawdown_hit');
    assert.equal(rt.liveA.stopped_reason, null, 'Account B floor stop MUST NOT set Account A stop reason');
    assert.equal(rt.liveA.stopped_at, null, 'Account B floor stop MUST NOT set Account A stopped_at');
    let st = (await api('GET', '/api/state')).data;
    assert.equal(st.live_accounts['1002'].floor_hit, true, 'state 1002 floor_hit true');
    assert.equal(st.live_accounts['1002'].armed, false, 'state 1002 not armed');
    assert.equal(st.runtime.floor_hit, undefined, 'state runtime has no legacy top-level floor_hit');
    assert.notEqual(st.runtime.stop_requested, true, 'state runtime has no legacy top-level stop_requested');
    assert.equal(st.runtime.liveB && st.runtime.liveB.floor_hit, true, 'state runtime.liveB carries Account B floor_hit');
    assert.equal(st.live_accounts['1001'].floor_hit, false, 'state 1001 floor_hit false');
    assert.equal(st.live_accounts['1001'].drawdown && st.live_accounts['1001'].drawdown.hit, false, 'state 1001 drawdown.hit false');
    assert.equal(st.live_accounts['1001'].armed, true, 'state 1001 armed');
    assert.equal(st.live_accounts['1001'].stopped_reason || null, null, 'state 1001 stop reason null');
    assert.equal(st.live_accounts['1001'].account.equity, 1056.44, 'state 1001 own equity');
    assert.ok(st.arming_requirements_A && st.arming_requirements_A.all_ok, 'Account A arming checks stay clear: ' + JSON.stringify(st.arming_requirements_A && st.arming_requirements_A.missing));
    n++;

    // 3. Old/global stop call carrying Account B's floor reason must not touch Account A.
    const floorReason = 'drawdown floor: equity $994.78 at/below floor $995.00';
    const es = await api('POST', '/api/engine/stop', { reason: floorReason });
    assert.equal(es.status, 200, JSON.stringify(es.data).slice(0, 200));
    rt = readRt();
    assert.equal(rt.liveB && rt.liveB.floor_hit, true, 'Account B floor_hit preserved in liveB scope');
    assert.equal(rt.floor_hit, undefined, 'legacy top-level floor_hit stays absent');
    assert.notEqual(rt.stop_requested, true, 'legacy top-level stop_requested stays absent');
    assert.equal(rt.liveB && rt.liveB.stop_source, 'floor', 'Account B stop_source preserved as floor (scoped)');
    assert.equal(rt.liveB && rt.liveB.stopped_reason, floorReason, 'Account B stop reason preserved (scoped)');
    assert.equal(rt.liveA.armed, true, 'Account A still armed after Account B floor reason stop call');
    assert.equal(rt.liveA.drawdown_hit, false, 'Account A drawdown_hit still false');
    assert.equal(rt.liveA.stopped_reason, null, 'Account A stop reason still null');
    n++;

    // 4. Stale/forged Account A DOM snapshot must be rejected; Account A keeps its own API balance.
    h = await heartbeat({
      eqB: 994.78, eqA: 994.78, vestA: 1056.44, domA: null, selectedA: true,
    });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.liveA.armed, true, 'stale DOM snapshot does not stop Account A');
    assert.equal(rt.liveA.drawdown_hit, false, 'stale DOM snapshot does not set drawdown_hit');
    assert.ok(Math.abs(Number(rt.liveA.account_snapshot.equity) - 1056.44) < 1e-6, 'Account A keeps own equity: ' + rt.liveA.account_snapshot.equity);
    assert.equal(rt.liveA.stopped_reason, null, 'stale DOM snapshot does not set a stop reason');
    h = await heartbeat({
      eqB: 994.78, eqA: 994.78, vestA: 1056.44, domA: '1002', selectedA: true,
    });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.liveA.drawdown_hit, false, 'mismatched DOM account B rejected for Account A');
    assert.ok(Math.abs(Number(rt.liveA.account_snapshot.equity) - 1056.44) < 1e-6, 'Account A keeps own equity after mismatched header');
    n++;

    // 5. Account A equity below the stored floor does not auto-disarm or touch Account B
    //    (auto-disarm on equity/drawdown is OFF). The stored floor is baseline (zero drawdown).
    const rtForAStop = runtimeFixture(new Date().toISOString());
    rtForAStop.liveA.account_snapshot.dom_account_number = ACCTA;
    writeRt(rtForAStop);
    h = await heartbeat({ eqB: 1000.49, eqA: 1016.62 });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.liveA.armed, true, 'Account A stays armed at $1016.62 (auto-disarm off)');
    assert.equal(rt.liveA.auto_disarmed, false, 'no auto_disarmed flag');
    assert.equal(rt.liveA.drawdown_hit, false, 'no drawdown_hit on equity drop');
    assert.equal(rt.liveA.stopped_reason, null, 'no stop reason on Account A');
    assert.equal(rt.armed, true, 'Account A keeps its own state; Account B remains armed');
    assert.equal(rt.floor_hit || false, false, 'Account A drop does not set Account B floor_hit');
    assert.equal(rt.stopped_reason || null, null, 'Account A drop does not set Account B stop reason');
    st = (await api('GET', '/api/state')).data;
    assert.equal(st.live_accounts['1001'].armed, true, 'state 1001 armed');
    assert.equal(st.live_accounts['1001'].auto_disarmed, false, 'state 1001 auto_disarmed false');
    assert.equal(st.live_accounts['1001'].floor_hit, false, 'state 1001 floor_hit false (auto-disarm off)');
    assert.equal(st.live_accounts['1001'].drawdown.hit, false, 'state 1001 drawdown.hit false');
    assert.equal(st.live_accounts['1001'].drawdown.auto_disarm, false, 'state 1001 drawdown.auto_disarm false');
    assert.equal(st.live_accounts['1002'].floor_hit, false, 'state 1002 floor_hit stays false');
    assert.equal(st.live_accounts['1002'].armed, true, 'state 1002 remains armed');
    n++;

    // 6. Re-arm Account A while Account B stays below $995; stored floor matches baseline (zero drawdown).
    const rtRearm = runtimeFixture(new Date().toISOString());
    rtRearm.armed = false;
    rtRearm.dry_run = true;
    rtRearm.paper_mode = true;
    rtRearm.engine_running = false;
    rtRearm.stop_requested = true;
    rtRearm.stop_source = 'operator'; // actual 09:48 state: floor stop later rewritten by extension stop call
    rtRearm.floor_hit = true;
    rtRearm.floor_hit_reason = 'equity $994.78 at/below floor $995.00';
    rtRearm.floor_hit_at = new Date().toISOString();
    rtRearm.stopped_reason = floorReason;
    rtRearm.stopped_at = new Date().toISOString();
    rtRearm.account_snapshot.equity = 994.78;
    rtRearm.account_snapshot.equity_readback = 994.78;
    rtRearm.liveA.armed = false;
    rtRearm.liveA.drawdown_hit = false;
    rtRearm.liveA.stopped_reason = null;
    rtRearm.liveA.stopped_at = null;
    rtRearm.liveA.account_snapshot.equity = 1056.44;
    rtRearm.liveA.account_snapshot.equity_readback = 1056.44;
    writeRt(rtRearm);
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, vestA: 1056.44 });
    assert.equal(h.status, 200);
    // Legacy fixture flags (stop_requested/floor_hit at top level) migrate to Account B scope.
    st = (await api('GET', '/api/state')).data;
    assert.equal(st.runtime.liveB && st.runtime.liveB.floor_hit, true, 'legacy Account B floor_hit read from liveB scope');
    assert.equal(st.runtime.floor_hit, undefined, 'legacy top-level floor_hit is not exposed');
    assert.notEqual(st.runtime.stop_requested, true, 'legacy top-level stop_requested is not exposed');
    const arm = await api('POST', '/api/arming', { arm: true, confirm_account: ACCTA });
    assert.equal(arm.status, 200, 'Account A re-arm on existing floor: ' + JSON.stringify(arm.data).slice(0, 300));
    assert.equal(arm.data.armed, true, 'Account A armed');
    assert.equal(arm.data.auto_disarmed, false, 'Account A auto_disarmed false');
    assert.equal(arm.data.baseline_equity_usd, 1056.62, 'Account A baseline unchanged');
    assert.equal(arm.data.floor_equity_usd, 1056.62, 'Account A stored floor = baseline (zero drawdown)');
    rt = readRt();
    assert.equal(rt.liveA.armed, true);
    assert.equal(rt.liveA.drawdown_hit, false);
    assert.equal(rt.liveA.floor_hit, undefined, 'no false floor_hit flag stored on liveA');
    assert.equal(rt.liveA.stopped_reason, null);
    assert.equal(rt.liveB && rt.liveB.floor_hit, true, 'Account B floor_hit stays true in liveB scope after Account A arm');
    assert.equal(rt.floor_hit, undefined, 'no legacy top-level floor_hit after migration + Account A arm');
    assert.notEqual(rt.stop_requested, true, 'no legacy top-level stop_requested after migration + Account A arm');
    assert.equal(rt.armed, false, 'Account B stays disarmed');
    assert.equal(rt.paper_mode, true, 'Account B stays in paper mode');
    assert.equal(rt.dry_run, true, 'Account B stays in dry run');
    assert.equal(rt.account_snapshot.equity, 994.78, 'Account B equity stays 994.78');
    st = (await api('GET', '/api/state')).data;
    assert.equal(st.live_accounts['1001'].armed, true, 'state 1001 armed');
    assert.equal(st.live_accounts['1001'].drawdown.hit, false, 'state 1001 drawdown.hit false');
    assert.equal(st.live_accounts['1001'].floor_hit, false, 'state 1001 floor_hit false');
    assert.equal(st.live_accounts['1001'].drawdown.floor_equity_usd, 1056.62, 'state 1001 floor = baseline $1056.62 (zero drawdown)');
    assert.equal(st.live_accounts['1001'].auto_disarmed, false, 'state 1001 auto_disarmed false');
    assert.equal(st.live_accounts['1002'].armed, false, 'state 1002 disarmed');
    assert.equal(st.live_accounts['1002'].floor_hit, true, 'state 1002 floor_hit true');
    assert.equal(st.live_accounts['1002'].account.equity, 994.78, 'state 1002 equity 994.78');
    assert.equal(st.paper_mode, true, 'state paper_mode true');
    n++;

    // 8. Vest login watchdog: logged-out flag + one journal entry per transition.
    const readJournal = () => fs.readFileSync(path.join(tmp, 'journal.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, vestLoggedOut: true });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.vest_logged_out, true, 'runtime vest_logged_out flag set');
    assert.ok(rt.vest_logged_out_at, 'runtime vest_logged_out_at set');
    st = (await api('GET', '/api/state')).data;
    assert.equal(st.vest_logged_out, true, 'state exposes vest_logged_out');
    assert.equal(st.vest_logged_out_reason, 'Vest page shows Sign Up / Log In', 'state exposes the logged-out reason');
    assert.equal(readJournal().filter((e) => e.kind === 'vest_logged_out').length, 1, 'one vest_logged_out journal entry');
    assert.equal(st.runtime.vest_logged_out, true, 'heartbeat runtime payload carries vest_logged_out');
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, vestLoggedOut: true });
    assert.equal(h.status, 200);
    assert.equal(readJournal().filter((e) => e.kind === 'vest_logged_out').length, 1, 'repeated logged-out heartbeat does not duplicate the journal entry');
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, vestLoggedOut: false });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.vest_logged_out, false, 'logged-in heartbeat clears vest_logged_out');
    assert.ok(rt.vest_logged_in_at, 'vest_logged_in_at set');
    st = (await api('GET', '/api/state')).data;
    assert.equal(st.vest_logged_out, false, 'state vest_logged_out cleared');
    assert.equal(readJournal().filter((e) => e.kind === 'vest_logged_in').length, 1, 'one vest_logged_in journal entry');
    n++;

    // 9. Vest login watchdog scoping + debounce (2026-12-22 12:05 PT): a single
    //    401, or 401s from a stale tab, must not mark the bot logged out while
    //    the live tab still delivers fresh Vest account data.
    const journalCount = (kind) => readJournal().filter((e) => e.kind === kind).length;
    const outBefore = journalCount('vest_logged_out');
    const inBefore = journalCount('vest_logged_in');
    const reason401 = 'Vest session expired: account data returned HTTP 401';
    // Live tab A delivers fresh Vest account data.
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, tabSessionId: 'tab-A', vestDataAt: Date.now() });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.vest_data_tab_id, 'tab-A', 'live Vest tab id tracked');
    // Stale tab B reports 401s: ignored while tab A supplies fresh data.
    for (let i = 0; i < 3; i++) {
      h = await heartbeat({ eqB: 994.78, eqA: 1056.44, tabSessionId: 'tab-B', vestLoggedOut: true, vestLoggedOutReason: reason401 });
      assert.equal(h.status, 200);
    }
    rt = readRt();
    assert.equal(rt.vest_logged_out, false, 'stale tab 401 does not set vest_logged_out');
    assert.equal(journalCount('vest_logged_out'), outBefore, 'stale tab 401 writes no journal entry');
    // One 401 from the live tab while data is still fresh: not logged out.
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, tabSessionId: 'tab-A', vestLoggedOut: true, vestLoggedOutReason: reason401 });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.vest_logged_out, false, 'single 401 from live tab does not set vest_logged_out');
    assert.equal(journalCount('vest_logged_out'), outBefore, 'single 401 writes no journal entry');
    // Data goes stale: first 401 report is pending only, second sets the flag.
    rt.vest_data_tab_at = new Date(Date.now() - 60000).toISOString();
    writeRt(rt);
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, tabSessionId: 'tab-A', vestLoggedOut: true, vestLoggedOutReason: reason401 });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.vest_logged_out, false, 'first stale 401 report is only pending');
    assert.equal(journalCount('vest_logged_out'), outBefore, 'pending report writes no journal entry');
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, tabSessionId: 'tab-A', vestLoggedOut: true, vestLoggedOutReason: reason401 });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.vest_logged_out, true, 'second stale 401 report sets vest_logged_out');
    assert.equal(journalCount('vest_logged_out'), outBefore + 1, 'second stale 401 report writes one journal entry');
    // Fresh Vest data clears the flag.
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, tabSessionId: 'tab-A', vestLoggedOut: false, vestDataAt: Date.now() });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.vest_logged_out, false, 'fresh Vest data clears vest_logged_out');
    assert.equal(journalCount('vest_logged_in'), inBefore + 1, 'one vest_logged_in entry on recovery');
    // DOM Sign Up / Log In on the live tab sets the flag at once.
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, tabSessionId: 'tab-A', vestLoggedOut: true });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.vest_logged_out, true, 'live tab Sign Up / Log In sets vest_logged_out at once');
    assert.equal(journalCount('vest_logged_out'), outBefore + 2, 'Sign Up / Log In writes one journal entry');
    h = await heartbeat({ eqB: 994.78, eqA: 1056.44, tabSessionId: 'tab-A', vestLoggedOut: false, vestDataAt: Date.now() });
    assert.equal(h.status, 200);
    rt = readRt();
    assert.equal(rt.vest_logged_out, false, 'logged-in heartbeat clears the flag');
    n++;

    console.log(`PASS server account isolation: ${n} checks`);
    return n;
  } finally {
    try { child.kill(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

(async () => {
  extensionDomIsolationTests();
  await extensionAIgnoresBStopFlagsTest();
  await serverIsolationTests();
  console.log('account-isolation.test.cjs: all checks passed');
})().catch((err) => {
  console.error('account-isolation.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
