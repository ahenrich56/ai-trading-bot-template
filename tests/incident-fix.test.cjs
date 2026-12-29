/*
 * Incident fix tests (2026-12-18):
 * 1. /api/heartbeat survives EPERM on runtime-state.json rename (injected via preload)
 *    and returns 200 after bounded retries, and still 200 if all retries fail.
 * 2. Extension paper-mode server_connection_lost stop: zero Flatten All clicks,
 *    zero /api/executions close records, engine stopped + incident recorded.
 *    Also: live mode with a position the bot did not open is not flattened.
 * Run: node tests/incident-fix.test.cjs
 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.mjs');
const RULES = path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const Engine = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'engine.js'));
const Executor = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'executor.js'));
const ACCT_NUM = Risk.ACCOUNT_NUMBER;
const ACCT_ID = Risk.ACCOUNT_ID;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 1. Heartbeat save retry under EPERM
// ---------------------------------------------------------------------------
async function testHeartbeatRetry() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-incident-heartbeat-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const trigger = path.join(tmp, 'rename-trigger.txt');
  const renameLog = path.join(tmp, 'rename-failures.log');
  const preload = path.join(tmp, 'inject-eperm.mjs');
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs';
import fsp from 'node:fs/promises';
const orig = fsp.rename;
const trigger = process.env.VEST_TEST_RENAME_TRIGGER;
const logFile = process.env.VEST_TEST_RENAME_LOG;
let failed = 0;
fsp.rename = async function (from, to) {
  if (String(to).endsWith('runtime-state.json') && trigger && fs.existsSync(trigger)) {
    const mode = fs.readFileSync(trigger, 'utf8').trim();
    const max = mode === 'always' ? Infinity : Number(mode || 0);
    if (failed < max) {
      failed++;
      fs.appendFileSync(logFile, 'EPERM rename ' + String(to) + '\\n');
      const err = new Error('EPERM: operation not permitted, rename (simulated lock)');
      err.code = 'EPERM';
      throw err;
    }
  }
  return orig.call(fsp, from, to);
};
`,
    'utf8'
  );

  const port = 5700 + Math.floor(Math.random() * 300);
  const base = `http://127.0.0.1:${port}`;
  let serverLog = '';
  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(preload).href, SERVER],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        VEST_BOT_DATA: tmp,
        VEST_BOT_PORT: String(port),
        VEST_BOT_KLINES_URL: 'http://127.0.0.1:1/klines',
        VEST_BOT_PAPER_LOOP_TICK_MS: '600000',
        VEST_TEST_RENAME_TRIGGER: trigger,
        VEST_TEST_RENAME_LOG: renameLog,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );
  child.stdout.on('data', (d) => { serverLog += String(d); });
  child.stderr.on('data', (d) => { serverLog += String(d); });

  async function api(method, p, body) {
    const res = await fetch(base + p, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, data };
  }
  async function waitReady() {
    for (let i = 0; i < 100; i++) {
      try {
        const r = await api('GET', '/api/health');
        if (r.status === 200 && r.data && r.data.ok) return;
      } catch {}
      await sleep(150);
    }
    throw new Error('server did not start:\n' + serverLog);
  }
  function heartbeatBody(price) {
    return {
      at: Date.now(),
      accountSnapshotAt: new Date().toISOString(),
      equity: 1069.32,
      maxDrawdownLimit: 1000,
      accountNumber: ACCT_NUM,
      accountId: ACCT_ID,
      accountType: 'Funded',
      openPositions: 0,
      flatOnPage: true,
      engineRunning: false,
      powerOn: true,
      armed: false,
      dryRun: true,
      lastPrice: price,
      source: 'Vest /v3/capital/accounts/active + /v3/accounts + DOM',
      vestAccounts: { captured_at: new Date().toISOString(), selected_account_number: ACCT_NUM, accounts: [] },
      quote: { bid: price - 0.75, ask: price + 0.75, at: new Date().toISOString(), source: 'vest_page_ws' },
    };
  }

  try {
    await waitReady();

    // Fail the first two runtime-state renames with EPERM; third try must succeed.
    fs.writeFileSync(trigger, '2', 'utf8');
    const hb1 = await api('POST', '/api/heartbeat', heartbeatBody(28050.25));
    assert.equal(hb1.status, 200, 'heartbeat must be 200 after retried EPERM: ' + JSON.stringify(hb1.data));
    assert.equal(hb1.data.ok, true);
    const failures = fs.existsSync(renameLog) ? fs.readFileSync(renameLog, 'utf8').trim().split('\n').filter(Boolean) : [];
    assert.ok(failures.length >= 2, 'expected at least 2 injected EPERM failures, got ' + failures.length + '\n' + serverLog);
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'runtime-state.json'), 'utf8'));
    assert.equal(saved.last_heartbeat.last_price, 28050.25, 'heartbeat must be persisted after retry');
    assert.equal(saved.last_heartbeat_at, hb1.data.server_time, 'heartbeat timestamp persisted');
    assert.equal(saved.paper_mode, true, 'paper mode stays true');
    assert.equal(saved.armed, false, 'still not armed');

    // All retries fail: heartbeat must still not return 500 (extension must not think server is lost).
    fs.writeFileSync(trigger, 'always', 'utf8');
    const hb2 = await api('POST', '/api/heartbeat', heartbeatBody(28111.25));
    assert.equal(hb2.status, 200, 'heartbeat must stay 200 when save retries are exhausted: ' + JSON.stringify(hb2.data));
    assert.equal(hb2.data.ok, true);
    assert.match(serverLog, /heartbeat save failed after retries; heartbeat accepted without persisting/, 'server log must note failed save');
    const stillSaved = JSON.parse(fs.readFileSync(path.join(tmp, 'runtime-state.json'), 'utf8'));
    assert.equal(stillSaved.last_heartbeat.last_price, 28050.25, 'disk file keeps the last saved heartbeat');
    assert.equal(stillSaved.armed, false, 'never armed');

    console.log('PASS heartbeat save retry under EPERM (bounded retries, HTTP 200, no 500 on exhausted retries)');
  } finally {
    try { child.kill(); } catch {}
    await sleep(250);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

// ---------------------------------------------------------------------------
// 2. Extension paper-mode connection-lost must not flatten
// ---------------------------------------------------------------------------
async function testExtensionPaperConnectionLost() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-incident-ext-'));
  const contentSrc = fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'content.js'), 'utf8');
  let flattenClicks = 0;
  const messages = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => 0,
    location: { pathname: '/' },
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
          let response = { ok: true, data: { ok: true } };
          if (msg && msg.type === 'server' && msg.method === 'POST' && msg.path === '/api/heartbeat') {
            response = { ok: false, error: 'HTTP 500' };
          }
          setTimeout(() => cb(response), 0);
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
          getPositionIndicators: () => ({ hasOpenPosition: true, flattenEnabled: true, inPositionsUsd: 250 }),
          flattenAll: async () => { flattenClicks++; return { ok: true, clicked: true }; },
          getAccountText: () => '1001 Account 1001',
          isAccount42Selected: () => true,
          isTargetAccountSelected: () => true,
          getAccountEquityFromDom: () => 1069.32,
          readTradeHistoryDom: () => [],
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
  assert.ok(hook && hook.state, 'content.js test hook must exist');

  // Simulate paper mode, alert loop running, and the operator's phone position open on Account A.
  sandbox.location.pathname = '/trade/NAS100-PERP';
  Object.assign(hook.state, {
    mounted: true,
    shadow: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null },
    host: null,
    power: true,
    running: true,
    armed: false,
    dryRun: true,
    paperMode: true,
    runtime: { armed: false, dry_run: true, paper_mode: true, engine_running: true, stop_requested: false, stopped_reason: null, flatten_on_reconnect: false },
    flattenOnReconnect: false,
    openTrade: null,
    serverOnline: true,
    serverFailSince: 0,
    heartbeatBusy: false,
    stopBusy: false,
    lastPrice: 28060,
    tradesToday: 0,
    accounts: [],
    apiSnapshots: {},
    logAlerts: [],
  });

  await hook.sendHeartbeat();

  assert.equal(flattenClicks, 0, 'paper-mode connection lost must make ZERO Flatten All clicks');
  const closeEvents = messages
    .filter((m) => m.type === 'server' && m.path === '/api/executions')
    .map((m) => m.body && m.body.event)
    .filter((e) => e === 'flatten_done' || e === 'position_closed' || e === 'outcome' || e === 'execution_error');
  assert.equal(closeEvents.length, 0, 'paper-mode connection lost must send ZERO /api/executions close records, got ' + JSON.stringify(closeEvents));
  const engineStop = messages.find((m) => m.type === 'server' && m.path === '/api/engine/stop');
  assert.ok(engineStop && engineStop.body.reason === 'server_connection_lost', 'engine stop must be recorded');
  const incident = messages.find((m) => m.type === 'server' && m.path === '/api/executions' && m.body && m.body.event === 'paper_stop_incident');
  assert.ok(incident, 'paper stop incident must be recorded');
  assert.equal(incident.body.flatten_skipped, true);
  assert.equal(incident.body.paper_mode, true);
  assert.equal(hook.state.running, false, 'paper loop stopped');
  assert.equal(hook.state.armed, false, 'never armed');
  assert.equal(hook.state.runtime.stop_requested, true, 'runtime marked stopped');
  assert.ok(hook.state.lastIncident && hook.state.lastIncident.flatten_skipped === true, 'local incident recorded');
  assert.equal(hook.isPaperMode(), true, 'still paper mode');

  // Also: tab close path in paper mode must not click Flatten All.
  const beforeClose = messages.length;
  hook.state.running = true;
  hook.state.power = true;
  hook.flattenAllForTest();
  await sleep(20);
  assert.equal(flattenClicks, 0, 'paper-mode tab close must not click Flatten All');
  const closeFlatten = messages.slice(beforeClose).filter((m) => m.type === 'server' && m.path === '/api/executions' && m.body && (m.body.event === 'flatten_done' || m.body.event === 'position_closed'));
  assert.equal(closeFlatten.length, 0, 'paper-mode tab close must not send close records');

  // Live mode, not armed, position present that the bot did NOT open: stop must not flatten it.
  Object.assign(hook.state, {
    running: false,
    armed: false,
    dryRun: false,
    paperMode: false,
    openTrade: null,
    runtime: { armed: false, dry_run: false, paper_mode: false, engine_running: false, stop_requested: true, stopped_reason: 'server stop requested', flatten_on_reconnect: false },
    stopBusy: false,
  });
  messages.length = 0;
  await hook.performStop('server stop requested', { silent: true });
  assert.equal(flattenClicks, 0, 'live not-armed stop must not flatten a position the bot did not open');
  const closeEvents2 = messages
    .filter((m) => m.type === 'server' && m.path === '/api/executions')
    .map((m) => m.body && m.body.event)
    .filter((e) => e === 'flatten_done' || e === 'position_closed');
  assert.equal(closeEvents2.length, 0, 'no close records for a position the bot did not open');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('PASS paper-mode connection lost: zero Flatten All clicks, zero close records, engine stopped + incident recorded');
  console.log('PASS non-paper not-armed stop does not flatten an externally opened position');
}

// ---------------------------------------------------------------------------
// 3. Post-submit cap check parses string requestBody; rounded-stop sizing
// ---------------------------------------------------------------------------
async function testPostSubmitCapStringRequestBody() {
  const contentSrc = fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'content.js'), 'utf8');
  const messages = [];
  let closeCalls = 0;
  let flatNow = false;
  let lastPrepared = null;
  let sentQty = 0;
  // Market-open timestamp for the caps/session check so this test does not
  // depend on the real wall-clock session.
  const RiskTest = Object.assign({}, Risk, {
    evaluateCaps: (input) => Risk.evaluateCaps(Object.assign({}, input, { nowMs: Date.parse('2026-12-21T15:05:00.000Z') })),
  });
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
    VestBotRisk: RiskTest,
    VestBotNavGuard: require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'navguard.js')),
    VestBotExecutor: {
      create() {
        return {
          getPositionIndicators: () => ({ hasOpenPosition: flatNow, flattenEnabled: flatNow, inPositionsUsd: 0 }),
          flattenAll: async () => { throw new Error('Flatten All must never be clicked'); },
          getAccountText: () => '1002 Account 1002',
          isAccount42Selected: () => true,
          isTargetAccountSelected: () => true,
          getAccountEquityFromDom: () => 1000,
          readTradeHistoryDom: () => [],
          resetTicket() {},
          clickAccountTab: async () => false,
          tpslLevels: (side, stop, target) => Executor.ticketTpslLevels(side, stop, target),
          prepareTicket: async (o) => {
            const lv = Executor.ticketTpslLevels(o.side, o.stop, o.target);
            lastPrepared = { o, lv };
            const plan = {
              side: o.side, lot: o.lot, modelLot: o.modelLot, amountUsd: Math.floor(o.lot * o.refPrice * 100) / 100,
              expectedQuantity: o.lot, refPrice: o.refPrice, stop: o.stop, target: o.target,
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
            const clickedAt = Date.now() - 200;
            // The page hook stores requestBody as a JSON STRING.
            hook.state.netLog.push({
              method: 'POST', path: '/v3/positions/open', at: clickedAt, status: 200,
              requestBody: JSON.stringify({
                orderType: 'market', quantity: String(sentQty), leverage: '50', timeInForce: 'IOC', symbol: Risk.SYMBOL, side,
                takeProfits: [{ executionType: 'market', triggerPrice: lastPrepared.lv.target.toFixed(2) }],
                stopLosses: [{ executionType: 'market', triggerPrice: lastPrepared.lv.stop.toFixed(2) }],
              }),
              response: { positionId: 'pos-1', orderId: 'ord-1', commandId: 'cmd-1', stopLossIds: ['sl-1'], takeProfitIds: ['tp-1'] },
            });
            flatNow = true;
            return { ok: true, clickedAt };
          },
          closeOwnPosition: async () => { closeCalls++; flatNow = false; return { ok: true, clicked: true, flatNow: true }; },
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
  assert.ok(hook && hook.checkPostSubmitOrder && hook.handleLiveIntent, 'content.js test hook must expose the post-submit cap check');

  const freshRuntime = () => ({
    armed: true, dry_run: false, paper_mode: false, engine_running: true, stop_requested: false, stopped_reason: null,
    flatten_on_reconnect: false, live_halted: false, trades_today: 0, live_open_risk_usd: 0, live_realized_pnl_usd: 0,
    day_start_equity: 1000,
    account_snapshot: { account_number: ACCT_NUM, account_id: ACCT_ID, account_type: 'Funded', equity: 1000, starting_equity: 1000, max_drawdown_limit: 990, open_positions: 0 },
  });
  Object.assign(hook.state, {
    mounted: false,
    shadow: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null },
    host: null,
    power: true, running: true, armed: true, dryRun: false, paperMode: false,
    runtime: freshRuntime(),
    flattenOnReconnect: false,
    openTrade: null,
    serverOnline: true, serverFailSince: 0, heartbeatBusy: false, stopBusy: false, execBusy: false, intentBusy: false,
    lastPrice: 28244.75,
    lastFeedAt: Date.now(),
    quote: { bid: 28239.875, ask: 28241.875, at: Date.now() },
    tradesToday: 0,
    accounts: [{ number: ACCT_NUM, type: 'Funded', balance: 1000, startingBalance: 1000 }],
    apiSnapshots: {},
    netLog: [],
    processedIntentIds: {},
    processedDecisionKeys: {},
    executedAlertIds: {},
    logAlerts: [],
    realizedPnlUsd: 0,
  });

  // --- Direct helper checks on the string requestBody ---
  assert.equal(hook.parseCapturedRequestBody('{"side":"long"}').side, 'long', 'JSON string requestBody is parsed');
  assert.equal(hook.parseCapturedRequestBody('not json'), null, 'invalid JSON requestBody returns null');
  const stop = 28197.5;
  const refPrice = 28240.875;
  const goodBody = JSON.stringify({ orderType: 'market', quantity: '0.0427', leverage: '50', timeInForce: 'IOC', symbol: Risk.SYMBOL, side: 'long', takeProfits: [{ triggerPrice: '28315.75' }], stopLosses: [{ triggerPrice: '28197.50' }] });
  const checkArgs = { side: 'long', refPrice, stop, expectedQuantity: 0.0427, maxLot: 0.0427 };
  const goodCheck = hook.checkPostSubmitOrder(goodBody, checkArgs);
  assert.equal(goodCheck.ok, true, 'string requestBody good order passes the post-submit check: ' + JSON.stringify(goodCheck.problems));
  assert.equal(goodCheck.qty, 0.0427);
  assert.ok(goodCheck.risk > 0, 'parsed risk is reported as information: ' + goodCheck.risk);
  const overBody = JSON.stringify({ orderType: 'market', quantity: '0.043', leverage: '50', timeInForce: 'IOC', symbol: Risk.SYMBOL, side: 'long', takeProfits: [{ triggerPrice: '28315.75' }], stopLosses: [{ triggerPrice: '28197.50' }] });
  const overCheck = hook.checkPostSubmitOrder(overBody, checkArgs);
  assert.equal(overCheck.ok, false, 'string requestBody over the cap fails the cap check');
  assert.ok(overCheck.problems.some((p) => /qty 0\.043 > max lot/.test(p)), 'qty problem reported: ' + JSON.stringify(overCheck.problems));
  assert.ok(!overCheck.problems.some((p) => /risk/.test(p)), 'no risk-cap problem (cap removed): ' + JSON.stringify(overCheck.problems));
  const wrongSide = hook.checkPostSubmitOrder(goodBody.replace('"side":"long"', '"side":"short"'), checkArgs);
  assert.equal(wrongSide.ok, false, 'wrong side in string requestBody fails');
  assert.ok(wrongSide.problems.some((p) => /side/.test(p)));
  // Short-fill guard: 0.0443 lots sent for 0.4536 intended lots is rejected.
  const shortBody = JSON.stringify({ orderType: 'market', quantity: '0.0443', leverage: '50', timeInForce: 'IOC', symbol: Risk.SYMBOL, side: 'long', takeProfits: [{ triggerPrice: '28073.50' }], stopLosses: [{ triggerPrice: '27966.25' }] });
  const shortCheck = hook.checkPostSubmitOrder(shortBody, { side: 'long', refPrice: 28009.75, stop: 27966.25, expectedQuantity: 0.4536, maxLot: 0.4536, minLot: 0.4536 });
  assert.equal(shortCheck.ok, false, 'short fill below 95% of intended lot fails post-submit check');
  assert.ok(shortCheck.problems.some((p) => /more than 5% below intended lot/.test(p)), 'short qty problem reported: ' + JSON.stringify(shortCheck.problems));

  // --- Full handleLiveIntent: good string requestBody -> filled, no close ---
  const baseIntent = {
    intent_id: 'intent-good-1', paper_call_id: 'paper-test-good', alert_id: 'eval-test-good',
    account_number: ACCT_NUM, account_id: ACCT_ID, symbol: Risk.SYMBOL, side: 'long', entry_type: 'market',
    entry_ref: 28244.75, stop: 28197.433036, target: 28315.725446, lots: 0.0427, planned_risk_usd: 1.998,
    reason: 'test take: premarket low hold', created_at: new Date().toISOString(), expires_at_ms: Date.now() + 120000,
  };
  sentQty = 0.0427;
  const okGood = await hook.handleLiveIntent({ ...baseIntent });
  assert.equal(okGood, true, 'handleLiveIntent good order handled');
  assert.ok(lastPrepared, 'ticket was prepared');
  assert.equal(lastPrepared.o.stop, 28197.5, 'ticket prepared with rounded stop 28197.5');
  assert.equal(lastPrepared.o.target, 28315.75, 'ticket prepared with rounded target 28315.75');
  assert.equal(lastPrepared.o.lot, 0.0427, 'signal lot used as-is (0.0427, no per-trade risk cap)');
  const filledMsgs = messages.filter((m) => m.type === 'server' && m.path === '/api/executions' && m.body && m.body.event === 'order_filled');
  assert.equal(filledMsgs.length, 1, 'good string requestBody order records order_filled');
  assert.equal(filledMsgs[0].body.live, true);
  assert.equal(filledMsgs[0].body.lots, 0.0427);
  assert.equal(filledMsgs[0].body.stop, 28197.5);
  assert.equal(filledMsgs[0].body.target, 28315.75);
  assert.match(filledMsgs[0].body.reason, /premarket low hold/);
  assert.equal(filledMsgs[0].body.request.side, 'long', 'order_filled request is the parsed object');
  assert.equal(closeCalls, 0, 'good order must not close the position');
  const errMsgsGood = messages.filter((m) => m.body && m.body.event === 'execution_error');
  assert.equal(errMsgsGood.length, 0, 'good string requestBody must not fail post-submit cap check: ' + JSON.stringify(errMsgsGood.map((m) => m.body.error)));

  // --- Full handleLiveIntent: string requestBody OVER the cap -> fail + close own position + disarm ---
  hook.state.openTrade = null;
  hook.state.armed = true;
  hook.state.runtime = freshRuntime();
  hook.state.lastFeedAt = Date.now();
  hook.state.quote = { bid: 28239.875, ask: 28241.875, at: Date.now() };
  flatNow = false;
  messages.length = 0;
  sentQty = 0.043; // broker ticket sent 0.043 while max lot from rounded stop is 0.0427
  const okOver = await hook.handleLiveIntent({ ...baseIntent, intent_id: 'intent-over-1', paper_call_id: 'paper-test-over', expires_at_ms: Date.now() + 120000 });
  assert.equal(okOver, true, 'over-cap order failure handled');
  assert.equal(closeCalls, 1, 'over-cap string requestBody closes own position (closeOwnPosition), never Flatten All');
  const errOver = messages.filter((m) => m.body && m.body.event === 'execution_error');
  const filledOver = messages.filter((m) => m.body && m.body.event === 'order_filled');
  assert.equal(filledOver.length, 0, 'over-cap order is not recorded as filled');
  assert.equal(errOver.length, 1, 'over-cap string requestBody records one execution_error');
  assert.match(errOver[0].body.error, /^post-submit cap mismatch: /);
  assert.match(errOver[0].body.error, /qty 0\.043 > max lot/);
  assert.ok(!/\$2\.00 cap/.test(errOver[0].body.error), 'no $2 risk-cap message in the error');
  assert.equal(errOver[0].body.extra.position_opened, true);
  assert.equal(errOver[0].body.close_attempt.flatNow, true, 'close attempt confirmed flat');
  assert.equal(hook.state.armed, false, 'disarmed after post-submit failure');
  assert.equal(hook.state.openTrade, null, 'no open trade recorded');

  console.log('PASS post-submit check parses string requestBody: good order passes (' + goodCheck.risk.toFixed(4) + ' risk info), over-qty fails + closes own position + disarms');
  console.log('PASS handleLiveIntent uses the signal lot as-is (0.0427 lots, no per-trade risk cap) and prepares the ticket with rounded TP/SL');
}

async function main() {
  await testHeartbeatRetry();
  await testExtensionPaperConnectionLost();
  await testPostSubmitCapStringRequestBody();
  console.log('incident-fix.test.cjs: all checks passed');
}
main().catch((err) => {
  console.error('incident-fix.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
