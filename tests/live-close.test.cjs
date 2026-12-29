/*
 * Live close / real-fill readback tests (2026-12-21):
 * A. Platform flat + no open stop/target order closes the bot's ghost trade,
 *    clears state.openTrade and posts position_closed with platform Trade
 *    History fills (entry, exit, fees, realized, net pnl, exit reason).
 * B. A readable platform fill is used as the live entry price instead of the
 *    reference/quote price.
 * C. Ghost state (server live_open_trade rehydrated after reload, or local
 *    openTrade) must not block new takes once the platform is flat.
 * D. Server: order_filled idempotency, entry_readback, rich position_closed
 *    (journal, scorecard, paper call, runtime, memory graph), duplicate
 *    order_filled after close never reopens the trade.
 * Run: node tests/live-close.test.cjs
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

// Market-open timestamp for the caps/session check so content-script tests do
// not depend on the real wall-clock session (Mon 2026-12-21 10:05 ET).
const FIXED_MARKET_MS = Date.parse('2026-12-21T15:05:00.000Z');
const RiskTest = Object.assign({}, Risk, {
  evaluateCaps: (input) => Risk.evaluateCaps(Object.assign({}, input, { nowMs: FIXED_MARKET_MS })),
});

function localTimeStr(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/* ---------------------------------------------------------------------------
 * A/B/C: content.js in a vm sandbox with controllable page state
 * ------------------------------------------------------------------------- */
async function contentScriptTests() {
  const contentSrc = fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'content.js'), 'utf8');
  const messages = [];
  const ctl = {
    flat: false,
    equity: 1000,
    historyRows: [],
    openOrderRows: [],
    sentQty: 0.0213,
    lastPrepared: null,
    ordersTabClicks: 0,
    historyTabClicks: 0,
    nextEntryFill: null,
  };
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
          getPositionIndicators: () => ({ hasOpenPosition: ctl.flat, flattenEnabled: ctl.flat, inPositionsUsd: 0 }),
          flattenAll: async () => { throw new Error('Flatten All must never be clicked'); },
          getAccountText: () => 'Account ' + ACCT_NUM,
          isAccount42Selected: () => true,
          isTargetAccountSelected: () => true,
          getAccountEquityFromDom: () => ctl.equity,
          readTradeHistoryDom: () => ctl.historyRows,
          readOpenOrdersDom: () => ctl.openOrderRows,
          resetTicket() {},
          clickAccountTab: async (tab) => {
            if (tab === 'trade_history') ctl.historyTabClicks++;
            if (tab === 'orders') ctl.ordersTabClicks++;
            return true;
          },
          tpslLevels: (side, stop, target) => Executor.ticketTpslLevels(side, stop, target),
          prepareTicket: async (o) => {
            const lv = Executor.ticketTpslLevels(o.side, o.stop, o.target);
            ctl.lastPrepared = { o, lv };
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
            hook.state.netLog.push({
              method: 'POST', path: '/v3/positions/open', at: clickedAt, status: 200,
              requestBody: JSON.stringify({
                orderType: 'market', quantity: String(ctl.sentQty), leverage: '50', timeInForce: 'IOC', symbol: Risk.SYMBOL, side,
                takeProfits: [{ executionType: 'market', triggerPrice: ctl.lastPrepared.lv.target.toFixed(2) }],
                stopLosses: [{ executionType: 'market', triggerPrice: ctl.lastPrepared.lv.stop.toFixed(2) }],
              }),
              response: { positionId: 'pos-1', orderId: 'ord-1', commandId: 'cmd-1', stopLossIds: ['sl-1'], takeProfitIds: ['tp-1'] },
            });
            ctl.flat = true;
            if (ctl.nextEntryFill !== null) {
              const px = ctl.nextEntryFill;
              ctl.nextEntryFill = null;
              ctl.historyRows = [{
                text: `Symbol NAS100-PERP Long 50x Market Buy ${Number(ctl.sentQty).toFixed(4)} $${px.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $600.00 $0.00 $0.02 ${localTimeStr(clickedAt - 1000)} N/A 118cf3344c8a`,
                cells: [],
              }];
            }
            return { ok: true, clickedAt };
          },
          closeOwnPosition: async () => { ctl.flat = false; return { ok: true, clicked: true, flatNow: true }; },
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
  assert.ok(hook && hook.manageOpenTrade && hook.handleLiveIntent && hook.applyRuntime && hook.tradeOpenedMs, 'content.js test hook exposes manageOpenTrade/handleLiveIntent/applyRuntime/tradeOpenedMs');
  assert.equal(typeof hook.readPlatformOpenOrders, 'function', 'content.js test hook exposes readPlatformOpenOrders');
  assert.equal(typeof hook.finalizeOpenTrade, 'function', 'content.js test hook exposes finalizeOpenTrade');

  const freshRuntime = () => ({
    armed: true, dry_run: false, paper_mode: false, engine_running: true, stop_requested: false, stopped_reason: null,
    flatten_on_reconnect: false, live_halted: false, trades_today: 0, live_open_risk_usd: 0, live_realized_pnl_usd: 0,
    day_start_equity: 1000,
    account_snapshot: { account_number: ACCT_NUM, account_id: ACCT_ID, account_type: 'Funded', equity: 1000, starting_equity: 1000, max_drawdown_limit: 990, open_positions: 0 },
  });
  const resetState = () => {
    Object.assign(hook.state, {
      mounted: false,
      shadow: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null },
      host: null,
      power: true, running: true, armed: true, dryRun: false, paperMode: false,
      runtime: freshRuntime(),
      flattenOnReconnect: false,
      openTrade: null,
      closeConfirmCount: 0,
      serverOnline: true, serverFailSince: 0, heartbeatBusy: false, stopBusy: false, execBusy: false, intentBusy: false,
      lastPrice: 28240.875,
      lastFeedAt: Date.now(),
      quote: { bid: 28239.875, ask: 28241.875, mid: 28240.875, at: Date.now() },
      tradesToday: 0,
      accounts: [{ number: ACCT_NUM, type: 'Funded', balance: ctl.equity, startingBalance: 1000 }],
      apiSnapshots: {},
      netLog: [],
      processedIntentIds: {},
      processedDecisionKeys: {},
      executedAlertIds: {},
      logAlerts: [],
      realizedPnlUsd: 0,
    });
  };

  // --- opened_at / openedAt both resolve ---
  assert.equal(hook.tradeOpenedMs({ opened_at: 123 }), 123, 'opened_at (snake) resolves');
  assert.equal(hook.tradeOpenedMs({ openedAt: 456 }), 456, 'openedAt (camel) resolves');
  const isoMs = Date.parse('2026-12-21T12:40:09.000Z');
  assert.equal(hook.tradeOpenedMs({ opened_at: '2026-12-21T12:40:09.000Z' }), isoMs, 'ISO opened_at resolves');

  // --- A. Platform flat + no bracket order closes the ghost trade ---
  const entryMs = Date.UTC(2026, 11, 21, 12, 40, 8);
  const exitMs = Date.UTC(2026, 11, 21, 13, 5, 38);
  resetState();
  ctl.flat = false; // platform shows no open position
  ctl.equity = 1000;
  ctl.historyRows = [];
  ctl.openOrderRows = [{ text: 'Stop Loss NAS100-PERP Long 0.0213 $28,197.50' }];
  ctl.ordersTabClicks = 0;
  ctl.historyTabClicks = 0;
  hook.state.openTrade = {
    live: true, account_number: ACCT_NUM, account_id: ACCT_ID, alertId: 'eval-close-1',
    paper_call_id: 'paper-close-1', intent_id: 'intent-close-1', journal_id: 'live-paper-close-1',
    test: false, side: 'long', lot: 0.0213, stop: 28197.5, target: 28315.75, entry_type: 'market',
    entry_price: 28207.25, entry_fee: 0.02, entry_price_source: 'Vest Trade History readback',
    bracket_attached: true, bracket_verified: true,
    opened_at: entryMs - 5000, // snake only: must still be detected by manageOpenTrade
    balance_before: 999.92, planned_risk_usd: 0.9566,
  };
  await hook.manageOpenTrade();
  assert.equal(ctl.ordersTabClicks, 1, 'flat page reads Open Orders tab');
  assert.equal(hook.state.closeConfirmCount, 0, 'a listed stop/target order prevents close detection');
  assert.ok(hook.state.openTrade, 'trade stays open while a stop/target order is still listed');
  assert.equal(messages.filter((m) => m.body && m.body.event === 'position_closed').length, 0, 'no position_closed while bracket order is open');

  // Open Orders tab now empty: first confirmation does not close yet.
  ctl.openOrderRows = [];
  await hook.manageOpenTrade();
  assert.equal(hook.state.closeConfirmCount, 1, 'one confirmation is not enough to close');
  assert.ok(hook.state.openTrade, 'trade stays open after one flat confirmation');
  assert.equal(messages.filter((m) => m.body && m.body.event === 'position_closed').length, 0, 'no position_closed after one confirmation');

  // Second flat confirmation: close from the real platform fills.
  ctl.equity = 1001.26;
  hook.state.accounts = [{ number: ACCT_NUM, type: 'Funded', balance: 1001.26, startingBalance: 1000 }];
  ctl.historyRows = [
    { text: `Symbol NAS100-PERP Long 50x Market Buy 0.0213 $28,207.25 $600.81 $0.00 $0.02 ${localTimeStr(entryMs)} N/A 118cf3344c89`, cells: [] },
    { text: `Symbol NAS100-PERP On Long 50x Take Profit Market 0.0213 $28,271.75 $602.19 +$1.37 $0.02 ${localTimeStr(exitMs)} Take Profit 676d75d0cf38`, cells: [] },
  ];
  messages.length = 0;
  await hook.manageOpenTrade();
  assert.equal(hook.state.openTrade, null, 'platform flat + empty Open Orders clears state.openTrade');
  assert.equal(hook.state.closeConfirmCount, 0, 'close confirm counter resets');
  const pcMsgs = messages.filter((m) => m.type === 'server' && m.path === '/api/executions' && m.body && m.body.event === 'position_closed');
  assert.equal(pcMsgs.length, 1, 'one position_closed event sent when platform flat');
  const pcb = pcMsgs[0].body;
  assert.equal(pcb.live, true);
  assert.equal(pcb.journal_id, 'live-paper-close-1', 'position_closed carries the journal id');
  assert.equal(pcb.paper_call_id, 'paper-close-1');
  const oc = pcb.outcome;
  assert.equal(oc.closed, true);
  assert.equal(oc.entry_price, 28207.25, 'entry from platform Trade History');
  assert.equal(oc.entry_price_source, 'Vest Trade History readback');
  assert.equal(oc.exit_price, 28271.75, 'exit from platform Trade History');
  assert.equal(oc.exit_price_source, 'Vest Trade History readback');
  assert.equal(oc.exit_reason, 'target', 'Take Profit maps to exit_reason target');
  assert.equal(oc.exit_reason_raw, 'Take Profit');
  assert.equal(oc.exit_order_id, '676d75d0cf38');
  assert.equal(oc.fees_usd, 0.04, 'fees = entry 0.02 + exit 0.02');
  assert.equal(oc.entry_fee_usd, 0.02);
  assert.equal(oc.exit_fee_usd, 0.02);
  assert.equal(oc.realized_pnl_usd, 1.37, 'realized PnL from platform column');
  assert.equal(oc.gross_realized_pnl_usd, 1.37);
  assert.equal(oc.pnl_usd, 1.34, 'net PnL = platform equity after 1001.26 minus before 999.92');
  assert.equal(oc.net_pnl_usd, 1.34);
  assert.equal(oc.equity_before_usd, 999.92);
  assert.equal(oc.equity_after_usd, 1001.26);
  assert.equal(oc.closed_at, '2026-12-21T13:05:38.000Z', 'closed_at from platform exit time (UTC)');
  assert.equal(oc.r_multiple, 1.4008, 'r_multiple = 1.34 / 0.9566');
  assert.equal(oc.bracket_verified, true);
  assert.ok(ctl.historyTabClicks >= 1, 'Trade History tab was read');
  assert.ok(!Number.isNaN(Date.parse(oc.opened_at)), 'opened_at is a valid ISO time');
  console.log('PASS platform flat + no bracket order closes the trade, clears state, records platform fills');

  // --- C1. Ghost runtime state rehydrates, closes on flat page, then new take allowed ---
  resetState();
  messages.length = 0;
  ctl.flat = false; // platform flat while bot thinks it has a position
  ctl.equity = 1000;
  ctl.openOrderRows = [{ text: 'Stop Loss NAS100-PERP Long 0.0230 $28,197.50' }];
  ctl.historyRows = [];
  hook.applyRuntime({
    armed: true, paper_mode: false, dry_run: false, stop_requested: false, live_halted: false, trades_today: 1,
    live_realized_pnl_usd: 0, live_open_risk_usd: 0.96,
    live_open_trade: {
      live: true, account_number: ACCT_NUM, account_id: ACCT_ID, journal_id: 'live-paper-old-2',
      paper_call_id: 'paper-old-2', alert_id: 'eval-old-2', intent_id: 'intent-old-2',
      side: 'long', lots: 0.023, lot: 0.023, entry_price: 28244.75, entry_price_source: 'Vest Trade History readback',
      fees_usd: 0.02, stop: 28197.5, target: 28315.75, planned_risk_usd: 1.0776,
      bracket_verified: true, stop_loss_ids: ['sl-old'], take_profit_ids: ['tp-old'],
      opened_at: new Date(Date.now() - 120000).toISOString(),
    },
  });
  assert.ok(hook.state.openTrade, 'applyRuntime rehydrates server live_open_trade after reload');
  assert.equal(hook.state.openTrade.journal_id, 'live-paper-old-2');
  assert.ok(Number.isFinite(hook.tradeOpenedMs(hook.state.openTrade)), 'rehydrated trade has a valid open time');

  // While the ghost is still present, a new intent is skipped as "already open".
  const baseIntent = {
    intent_id: 'intent-new-before', paper_call_id: 'paper-new-before', alert_id: 'eval-new-before',
    account_number: ACCT_NUM, account_id: ACCT_ID, symbol: Risk.SYMBOL, side: 'long', entry_type: 'market',
    entry_ref: 28247.375, stop: 28197.5, target: 28315.75, lots: 0.0213, planned_risk_usd: 0.99,
    reason: 'test take: ghost check', created_at: new Date().toISOString(), expires_at_ms: Date.now() + 120000,
  };
  await hook.handleLiveIntent({ ...baseIntent });
  const skipOpen = messages.filter((m) => m.body && m.body.event === 'live_skip');
  assert.equal(skipOpen.length, 1, 'new intent skipped while ghost trade still shown open');
  assert.match(skipOpen[0].body.reason, /already open/);
  assert.equal(messages.filter((m) => m.body && m.body.event === 'order_filled').length, 0, 'no order while ghost open');

  // Platform flat + no bracket -> two confirmations close the old trade from history.
  ctl.openOrderRows = [];
  ctl.equity = 1000.21;
  hook.state.accounts = [{ number: ACCT_NUM, type: 'Funded', balance: 1000.21, startingBalance: 1000 }];
  const oldEntry = Date.now() - 180000;
  const oldExit = Date.now() - 60000;
  ctl.historyRows = [
    { text: `Symbol NAS100-PERP Long 50x Market Buy 0.0230 $28,244.75 $649.63 $0.00 $0.02 ${localTimeStr(oldEntry)} N/A 99f7aa11ff48`, cells: [] },
    { text: `Symbol NAS100-PERP On Long 50x Self-requested Sell 0.0230 $28,242.75 $649.58 -$0.05 $0.02 ${localTimeStr(oldExit)} Self-requested 67b7bb22190f`, cells: [] },
  ];
  messages.length = 0;
  await hook.manageOpenTrade();
  assert.equal(hook.state.openTrade && hook.state.openTrade.journal_id, 'live-paper-old-2', 'first flat tick only confirms');
  await hook.manageOpenTrade();
  assert.equal(hook.state.openTrade, null, 'second flat confirmation clears the rehydrated ghost trade');
  const pcOld = messages.filter((m) => m.body && m.body.event === 'position_closed');
  assert.equal(pcOld.length, 1, 'ghost trade gets position_closed');
  assert.equal(pcOld[0].body.journal_id, 'live-paper-old-2');
  assert.equal(pcOld[0].body.outcome.exit_price, 28242.75);
  assert.equal(pcOld[0].body.outcome.realized_pnl_usd, -0.05);
  assert.equal(pcOld[0].body.outcome.fees_usd, 0.04);

  // --- B. Readable platform fill is used for the live entry instead of the ref price ---
  resetState();
  messages.length = 0;
  ctl.flat = false;
  ctl.equity = 1000;
  ctl.openOrderRows = [];
  ctl.historyRows = [];
  ctl.sentQty = 0.0211;
  ctl.nextEntryFill = 28244.25; // real fill, different from quote mid 28240.875 and intent entry_ref 28244.75
  hook.state.lastFeedAt = Date.now();
  hook.state.quote = { bid: 28239.875, ask: 28241.875, mid: 28240.875, at: Date.now() };
  const okFill = await hook.handleLiveIntent({
    intent_id: 'intent-fill-1', paper_call_id: 'paper-fill-1', alert_id: 'eval-fill-1',
    account_number: ACCT_NUM, account_id: ACCT_ID, symbol: Risk.SYMBOL, side: 'long', entry_type: 'market',
    entry_ref: 28244.75, stop: 28197.433036, target: 28315.725446, lots: 0.0211, planned_risk_usd: 0.998,
    reason: 'test take: fill readback', created_at: new Date().toISOString(), expires_at_ms: Date.now() + 120000,
  });
  assert.equal(okFill, true, 'handleLiveIntent handled the take');
  const ofMsgs = messages.filter((m) => m.body && m.body.event === 'order_filled');
  assert.equal(ofMsgs.length, 1, 'one live order_filled recorded');
  const ofb = ofMsgs[0].body;
  assert.equal(ofb.entry_price, 28244.25, 'order_filled uses the platform Trade History fill (28244.25), not the ref price');
  assert.equal(ofb.entry_price_source, 'Vest Trade History readback');
  assert.equal(ofb.ref_price, 28240.875, 'reference price recorded separately and is different from the fill');
  assert.notEqual(ofb.entry_price, ofb.ref_price);
  assert.ok(hook.state.openTrade, 'openTrade armed after fill');
  assert.equal(hook.state.openTrade.entry_price, 28244.25, 'state.openTrade entry_price is the real fill');
  assert.equal(hook.state.openTrade.entry_price_source, 'Vest Trade History readback');
  console.log('PASS readable platform fill is used as the live entry price instead of the reference price');

  // --- Ghost state must not block new takes ---
  resetState();
  messages.length = 0;
  ctl.flat = false;
  ctl.equity = 1000;
  ctl.openOrderRows = [];
  ctl.historyRows = [];
  ctl.sentQty = 0.0211;
  ctl.nextEntryFill = 28244.25;
  hook.state.lastFeedAt = Date.now();
  hook.state.quote = { bid: 28239.875, ask: 28241.875, mid: 28240.875, at: Date.now() };
  const okNew = await hook.handleLiveIntent({
    intent_id: 'intent-new-after', paper_call_id: 'paper-new-after', alert_id: 'eval-new-after',
    account_number: ACCT_NUM, account_id: ACCT_ID, symbol: Risk.SYMBOL, side: 'long', entry_type: 'market',
    entry_ref: 28240.875, stop: 28197.433036, target: 28315.725446, lots: 0.0211, planned_risk_usd: 0.998,
    reason: 'test take: after ghost close', created_at: new Date().toISOString(), expires_at_ms: Date.now() + 120000,
  });
  assert.equal(okNew, true, 'handleLiveIntent ran after ghost trade was closed');
  const ofNew = messages.filter((m) => m.body && m.body.event === 'order_filled');
  assert.equal(ofNew.length, 1, 'new take placed after platform-close detection (ghost state did not block it): ' + JSON.stringify(messages.filter((m) => m.body).map((m) => [m.body.event, m.body.reason || m.body.error || m.body.event])));
  assert.equal(ofNew[0].body.paper_call_id, 'paper-new-after');
  assert.ok(hook.state.openTrade && hook.state.openTrade.paper_call_id === 'paper-new-after', 'state.openTrade now holds the new trade');
  assert.equal(messages.filter((m) => m.body && m.body.event === 'live_skip').length, 0, 'no skip for the new take after ghost close');
  console.log('PASS ghost state does not block new takes after platform close');

  // --- E. Manual close reason, 12-hour time parse and late exit readback ---
  assert.equal(hook.mapExitReason('Self-requested', 'closed_on_vest'), 'manual_ui', 'Self-requested maps to manual_ui before the hint');
  assert.equal(hook.parseVestLocalTime('12/21/2026 08:57:55 PM'), new Date(2026, 11, 21, 20, 57, 55).getTime(), '12-hour PM time parses');
  assert.equal(hook.parseVestLocalTime('12/21/2026 12:05:00 AM'), new Date(2026, 11, 21, 0, 5, 0).getTime(), '12-hour AM time parses');
  resetState();
  messages.length = 0;
  ctl.flat = false;
  ctl.historyRows = [];
  ctl.openOrderRows = [];
  const pendNow = Date.now();
  const pendOpen = pendNow - 3600000;
  const pendExit = pendNow - 60000;
  ctl.historyRows = [
    { text: `Symbol NAS100-PERP Long 50x Market Buy 0.0075 $28,022.50 $210.17 $0.00 $0.0053 ${localTimeStr(pendOpen)} N/A 5b9a1111b89e`, cells: [] },
    { text: `Symbol NAS100-PERP On Long 50x Self-requested Sell 0.0075 $28,182.25 $211.37 +$1.20 $0.00 ${localTimeStr(pendExit)} Self-requested 5b9a2222b89e`, cells: [] },
  ];
  hook.state.pendingExitBusy = false;
  hook.state.lastPendingExitTryAt = 0;
  const okPend = await hook.tryPendingExitReadback({
    journal_id: 'live-paper-pending-1', paper_call_id: 'paper-pending-1', side: 'long', lot: 0.0075,
    entry_price: 28022.5, entry_fee_usd: 0.0053, stop: 27900.75, target: 28205.25, planned_risk_usd: 0.9724,
    opened_at: new Date(pendOpen).toISOString(), opened_ms: pendOpen, closed_at: new Date(pendNow).toISOString(),
  });
  assert.equal(okPend, true, 'late exit readback posts the real fill');
  const xrMsg = messages.find((m) => m.body && m.body.event === 'exit_readback');
  assert.ok(xrMsg, 'exit_readback event posted');
  assert.equal(xrMsg.body.journal_id, 'live-paper-pending-1');
  assert.equal(xrMsg.body.outcome.exit_price, 28182.25, 'real exit price from Trade History');
  assert.equal(xrMsg.body.outcome.exit_reason, 'manual_ui', 'manual close reason');
  assert.equal(xrMsg.body.outcome.exit_reason_raw, 'Self-requested');
  assert.equal(xrMsg.body.outcome.realized_pnl_usd, 1.2);
  assert.ok(Math.abs(xrMsg.body.outcome.pnl_usd - 1.1947) < 1e-9, 'pnl = realized - fees, got ' + xrMsg.body.outcome.pnl_usd);
  assert.equal(xrMsg.body.outcome.readback_missing_exit, false);
  assert.equal(xrMsg.body.outcome.exit_unknown, false);
  console.log('PASS late exit readback posts real fill with manual reason and fees');

  return 15;
}

/* ---------------------------------------------------------------------------
 * D: server execution events in a spawned server with temp data
 * ------------------------------------------------------------------------- */
async function serverTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-live-close-test-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), [
    {
      paper_id: 'paper-close-1', alert_id: 'eval-close-1', loop: '5m_eval', instrument: 'ndx',
      data_symbol: Risk.SYMBOL, side: 'long', decision_action: 'take', paper_action: 'take',
      entry: 28207.25, stop: 28197.5, target: 28315.75, paper_lot: 0.0213, risk_usd: 0.9, risk_cap_usd: 10,
      score_status: 'scored', created_at: nowIso, bar_time: nowIso, decision_at: nowIso,
    },
    {
      paper_id: 'paper-close-2', alert_id: 'eval-close-2', loop: '5m_eval', instrument: 'ndx',
      data_symbol: Risk.SYMBOL, side: 'long', decision_action: 'take', paper_action: 'take',
      entry: 28022.5, stop: 27900.75, target: 28205.25, paper_lot: 0.0075, risk_usd: 0.97, risk_cap_usd: 10,
      score_status: 'pending', created_at: nowIso, bar_time: nowIso, decision_at: nowIso,
    },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
    armed: true, dry_run: false, paper_mode: false, engine_running: true, stop_requested: false,
    armed_at: nowIso, day_key: Risk.tradingDayKey(now), day_start_equity: 1000, trades_today: 0,
    live_realized_pnl_usd: -0.08, live_closed_journal_ids: ['live-paper-eval-5m-1797854700000'],
    account_snapshot: { account_number: ACCT_NUM, account_id: ACCT_ID, account_type: 'Funded', equity: 999.92, starting_equity: 1000, max_drawdown_limit: 990, open_positions: 1, snapshot_at: nowIso, snapshot_fresh: true },
  }));
  const port = 6700 + Math.floor(Math.random() * 200);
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
  const readJournal = () => {
    const f = path.join(tmp, 'journal.jsonl');
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  };
  // Ledger is append-only: latest line per paper_id wins.
  const readCalls = () => {
    const lines = fs.readFileSync(path.join(tmp, 'paper-calls.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const byId = new Map();
    for (const c of lines) byId.set(c.paper_id, c);
    return [...byId.values()];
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

    // 1. order_filled live with entry not yet readable (null) -> pending readback.
    const of1 = await api('POST', '/api/executions', {
      event: 'order_filled', live: true, account_number: ACCT_NUM, account_id: ACCT_ID,
      paper_call_id: 'paper-close-1', alert_id: 'eval-close-1', intent_id: 'intent-close-1',
      side: 'long', lots: 0.0213, lot: 0.0213, entry_price: null, entry_price_source: 'pending readback',
      ref_price: 28208.25, fees_usd: null, stop: 28197.5, target: 28315.75,
      stop_loss_ids: ['72b17422c240400a9c254804cbbd60f9'], take_profit_ids: ['676d75d04f634237800bc599af83cf38'],
      order_id: '118cf3344c8942e1986f813c3846aca9', position_id: '3c7ca6191a8d4cddbf3d05ac9c03f933',
      bracket: true, bracket_verified: true, filled_at: '2026-12-21T12:40:09.000Z',
      risk_at_stop_usd: 0.9566, planned_risk_usd: 0.9566,
    });
    assert.equal(of1.status, 200, 'order_filled accepted: ' + JSON.stringify(of1.data));
    assert.equal(of1.data.journal_id, 'live-paper-close-1', 'journal id derived from paper call');
    let rt = readRt();
    assert.equal(rt.live_open_trade.entry_price, null, 'entry stays null until platform fill is readable (no ref price)');
    assert.equal(rt.live_open_trade.entry_price_source, 'pending readback');
    assert.equal(rt.trades_today, 1, 'trade counted once'); n++;

    // 2. entry_readback fills the real entry into journal, scorecard, paper call and runtime.
    const er = await api('POST', '/api/executions', {
      event: 'entry_readback', live: true, paper_call_id: 'paper-close-1', journal_id: 'live-paper-close-1',
      entry_price: 28207.25, fees_usd: 0.02, entry_leg: { price: 28207.25, fee: 0.02 },
    });
    assert.equal(er.data.ok, true, 'entry_readback ok');
    rt = readRt();
    assert.equal(rt.live_open_trade.entry_price, 28207.25, 'runtime entry updated from readback');
    assert.equal(rt.live_open_trade.entry_price_source, 'Vest Trade History readback');
    assert.equal(rt.live_open_trade.fees_usd, 0.02);
    let je = readJournal().find((e) => e.id === 'live-paper-close-1');
    assert.ok(je, 'journal entry exists');
    assert.ok(je.execution, 'journal entry has execution: ' + JSON.stringify(je).slice(0, 500));
    assert.equal(je.execution.entry_price, 28207.25, 'journal entry updated from readback');
    assert.equal(je.execution.entry_price_source, 'Vest Trade History readback');
    assert.equal(je.execution.ref_price, 28208.25, 'reference price kept separate');
    assert.equal(je.price, 28207.25, 'journal price set to real fill');
    let sc = (await api('GET', '/api/scorecard')).data.scorecard;
    let scEntry = (sc.entries || []).find((e) => e.id === 'live-paper-close-1');
    assert.ok(scEntry, 'scorecard entry exists');
    assert.ok(scEntry.execution, 'scorecard entry has execution: ' + JSON.stringify(scEntry).slice(0, 600));
    assert.equal(scEntry.execution.entry_price, 28207.25, 'scorecard entry updated from readback');
    let call = readCalls().find((c) => c.paper_id === 'paper-close-1');
    assert.equal(call.live.entry_price, 28207.25, 'paper call live entry updated');
    assert.equal(call.live.fees_usd, 0.02); n++;

    // 3. Duplicate order_filled while still open: not counted twice, keeps real entry.
    const ofDup = await api('POST', '/api/executions', {
      event: 'order_filled', live: true, account_number: ACCT_NUM, account_id: ACCT_ID,
      paper_call_id: 'paper-close-1', alert_id: 'eval-close-1', intent_id: 'intent-close-1',
      side: 'long', lots: 0.0213, lot: 0.0213, entry_price: null, ref_price: 28208.25, fees_usd: null,
      stop: 28197.5, target: 28315.75, order_id: '118cf3344c8942e1986f813c3846aca9', position_id: '3c7ca6191a8d4cddbf3d05ac9c03f933',
      bracket: true, bracket_verified: true, filled_at: '2026-12-21T12:40:09.000Z', planned_risk_usd: 0.9566,
    });
    assert.equal(ofDup.data.ok, true);
    rt = readRt();
    assert.equal(rt.trades_today, 1, 'duplicate order_filled does not count a second trade');
    assert.equal(rt.live_open_trade.entry_price, 28207.25, 'duplicate order_filled keeps the real entry');
    je = readJournal().find((e) => e.id === 'live-paper-close-1');
    assert.equal(je.execution.entry_price, 28207.25); n++;

    // 4. position_closed with real fills -> journal, scorecard, paper call, runtime.
    const pcr = await api('POST', '/api/executions', {
      event: 'position_closed', live: true, journal_id: 'live-paper-close-1', paper_call_id: 'paper-close-1',
      alert_id: 'eval-close-1', intent_id: 'intent-close-1',
      outcome: {
        closed: true, live: true, side: 'long', lot: 0.0213,
        entry_price: 28207.25, entry_price_source: 'Vest Trade History readback',
        exit_price: 28271.75, exit_price_source: 'Vest Trade History readback',
        exit_reason: 'target', exit_reason_raw: 'Take Profit', exit_order_id: '676d75d04f634237800bc599af83cf38',
        fees_usd: 0.04, entry_fee_usd: 0.02, exit_fee_usd: 0.02,
        gross_realized_pnl_usd: 1.37, realized_pnl_usd: 1.37, pnl_usd: 1.34, net_pnl_usd: 1.34,
        pnl_source: 'Vest platform equity before/after ($999.92 -> $1001.26)',
        r_multiple: 1.4008, balance_before: 999.92, balance_after: 1001.26,
        closed_at: '2026-12-21T13:05:38.000Z', bracket_verified: true,
      },
    });
    assert.equal(pcr.status, 200, 'position_closed accepted: ' + JSON.stringify(pcr.data));
    rt = readRt();
    assert.equal(rt.live_open_trade, null, 'runtime live_open_trade cleared');
    assert.equal(rt.live_open_risk_usd, 0, 'runtime live open risk reset to 0');
    assert.equal(rt.account_snapshot.open_positions, 0, 'runtime open_positions set to 0');
    assert.equal(rt.live_realized_pnl_usd, 1.26, 'realized P&L rolled forward: -0.08 + 1.34 = +1.26');
    assert.ok(rt.live_closed_journal_ids.includes('live-paper-close-1'), 'closed journal id recorded');
    assert.equal(rt.trades_today, 1, 'trades_today unchanged by close');
    je = readJournal().find((e) => e.id === 'live-paper-close-1');
    assert.equal(je.outcome.closed, true);
    assert.equal(je.execution.status, 'closed', 'journal execution marked closed');
    assert.equal(je.execution.exit_price, 28271.75);
    assert.equal(je.execution.exit_reason, 'target');
    assert.equal(je.execution.exit_reason_platform, 'Take Profit');
    assert.equal(je.execution.exit_order_id, '676d75d04f634237800bc599af83cf38');
    assert.equal(je.execution.fees_usd, 0.04);
    assert.equal(je.execution.entry_fee_usd, 0.02);
    assert.equal(je.execution.exit_fee_usd, 0.02);
    assert.equal(je.execution.realized_pnl_usd, 1.37, 'journal execution realized PnL from platform');
    assert.equal(je.execution.gross_realized_pnl_usd, 1.37);
    assert.equal(je.execution.pnl_usd, 1.34, 'journal net PnL = equity move');
    assert.equal(je.execution.net_pnl_usd, 1.34);
    assert.equal(je.execution.entry_price, 28207.25);
    assert.equal(je.execution.closed_at, '2026-12-21T13:05:38.000Z');
    assert.equal(je.outcome.entry_price, 28207.25);
    assert.equal(je.outcome.exit_price, 28271.75);
    assert.equal(je.outcome.fees_usd, 0.04);
    assert.equal(je.outcome.realized_pnl_usd, 1.37);
    assert.equal(je.outcome.pnl_usd, 1.34);
    assert.equal(je.outcome.exit_reason, 'target');
    assert.equal(je.outcome.closed_at, '2026-12-21T13:05:38.000Z');
    sc = (await api('GET', '/api/scorecard')).data.scorecard;
    scEntry = (sc.entries || []).find((e) => e.id === 'live-paper-close-1');
    assert.equal(scEntry.execution.status, 'closed');
    assert.equal(scEntry.execution.exit_price, 28271.75);
    assert.equal(scEntry.execution.exit_reason, 'target');
    assert.equal(scEntry.execution.fees_usd, 0.04);
    assert.equal(scEntry.execution.realized_pnl_usd, 1.37);
    assert.equal(scEntry.execution.pnl_usd, 1.34);
    assert.equal(scEntry.outcome.pnl_usd, 1.34);
    assert.equal(scEntry.outcome.realized_pnl_usd, 1.37);
    assert.equal(scEntry.outcome.exit_price, 28271.75);
    call = readCalls().find((c) => c.paper_id === 'paper-close-1');
    assert.equal(call.live.status, 'closed');
    assert.equal(call.live.entry_price, 28207.25);
    assert.equal(call.live.exit_price, 28271.75);
    assert.equal(call.live.exit_reason, 'target');
    assert.equal(call.live.exit_reason_platform, 'Take Profit');
    assert.equal(call.live.fees_usd, 0.04);
    assert.equal(call.live.realized_pnl_usd, 1.37);
    assert.equal(call.live.pnl_usd, 1.34);
    assert.equal(call.live.closed_at, '2026-12-21T13:05:38.000Z'); n++;

    // 4b. Close with no exit row: exit stays null and clearly unknown, pending readback queued,
    //     realized P&L does not move. Then exit_readback backfills all four places + live node.
    const of2 = await api('POST', '/api/executions', {
      event: 'order_filled', live: true, account_number: ACCT_NUM, account_id: ACCT_ID,
      paper_call_id: 'paper-close-2', alert_id: 'eval-close-2', intent_id: 'intent-close-2',
      side: 'long', lots: 0.0075, lot: 0.0075, entry_price: 28022.5, entry_price_source: 'Vest Trade History readback',
      ref_price: 28022.5, fees_usd: 0.0053, stop: 27900.75, target: 28205.25,
      order_id: 'ord-2', position_id: 'pos-2', bracket: true, bracket_verified: true,
      filled_at: nowIso, risk_at_stop_usd: 0.9724, planned_risk_usd: 0.9724,
    });
    assert.equal(of2.status, 200, 'second order_filled accepted: ' + JSON.stringify(of2.data));
    const rtBefore2 = readRt();
    const realizedBefore2 = rtBefore2.live_realized_pnl_usd;
    const dayBefore2 = rtBefore2.live_day_realized_pnl_usd || 0;
    const pc2 = await api('POST', '/api/executions', {
      event: 'position_closed', live: true, journal_id: 'live-paper-close-2', paper_call_id: 'paper-close-2',
      alert_id: 'eval-close-2', intent_id: 'intent-close-2',
      outcome: {
        closed: true, live: true, side: 'long', lot: 0.0075,
        entry_price: 28022.5, entry_price_source: 'Vest Trade History readback',
        exit_price: null, exit_price_source: null, exit_reason: 'closed_on_vest', exit_reason_raw: null,
        fees_usd: 0.0053, entry_fee_usd: 0.0053, exit_fee_usd: null,
        realized_pnl_usd: null, pnl_usd: null, r_multiple: null,
        closed_at: nowIso, readback_missing_exit: true, exit_unknown: true,
        stop: 27900.75, target: 28205.25,
      },
    });
    assert.equal(pc2.status, 200, 'close without exit accepted: ' + JSON.stringify(pc2.data));
    let rt2 = readRt();
    assert.ok(rt2.live_pending_exit && rt2.live_pending_exit.journal_id === 'live-paper-close-2', 'pending exit readback queued');
    assert.equal(rt2.live_pending_exit.opened_ms, Date.parse(nowIso), 'pending readback keeps open time for leg matching');
    let je2 = readJournal().find((e) => e.id === 'live-paper-close-2');
    assert.equal(je2.execution.exit_price, null, 'exit stays null when no row was found');
    assert.equal(je2.execution.exit_unknown, true, 'exit marked unknown in journal execution');
    assert.equal(je2.execution.readback_missing_exit, true);
    assert.equal(je2.outcome.exit_unknown, true, 'exit marked unknown in journal outcome');
    assert.equal(je2.outcome.pnl_usd, null, 'unknown close is not scored as a win');
    assert.equal(je2.outcome.outcome, undefined, 'no win outcome stamped on unknown close');
    assert.equal(rt2.live_realized_pnl_usd, realizedBefore2, 'unknown exit does not move realized P&L');
    let sc2 = (await api('GET', '/api/scorecard')).data.scorecard;
    let scEntry2 = (sc2.entries || []).find((e) => e.id === 'live-paper-close-2');
    assert.equal(scEntry2.execution.exit_price, null);
    assert.equal(scEntry2.execution.exit_unknown, true);
    let call2 = readCalls().find((c) => c.paper_id === 'paper-close-2');
    assert.equal(call2.live.status, 'closed');
    assert.equal(call2.live.exit_price, null, 'paper call live exit null until backfilled');
    const xr = await api('POST', '/api/executions', {
      event: 'exit_readback', live: true, journal_id: 'live-paper-close-2', paper_call_id: 'paper-close-2',
      outcome: {
        exit_price: 28182.25, exit_price_source: 'Vest Trade History readback',
        exit_reason: 'manual_ui', exit_reason_raw: 'Self-requested', exit_order_id: '5b9a2222b89e',
        exit_fee_usd: 0.0053, entry_fee_usd: 0.0053, fees_usd: 0.0106,
        realized_pnl_usd: 1.198125, gross_realized_pnl_usd: 1.198125, pnl_usd: 1.187525, r_multiple: 1.2212,
        closed_at: nowIso, readback_source: 'Vest /v3/history/trades + /v3/accounts',
        exit_leg: { price: 28182.25, fee: 0.0053, reason: 'Self-requested' },
      },
    });
    assert.equal(xr.status, 200, 'exit_readback accepted: ' + JSON.stringify(xr.data));
    rt2 = readRt();
    assert.equal(rt2.live_pending_exit, null, 'pending exit readback cleared');
    assert.ok(Math.abs(rt2.live_realized_pnl_usd - (realizedBefore2 + 1.187525)) < 1e-6, 'realized P&L moved by net fill: ' + rt2.live_realized_pnl_usd);
    assert.ok(Math.abs((rt2.live_day_realized_pnl_usd || 0) - (dayBefore2 + 1.187525)) < 1e-6, 'day realized P&L moved for same trading day');
    je2 = readJournal().find((e) => e.id === 'live-paper-close-3' || e.id === 'live-paper-close-2');
    assert.equal(je2.execution.exit_price, 28182.25, 'journal backfilled exit price');
    assert.equal(je2.execution.exit_fee_usd, 0.0053, 'journal backfilled exit fee');
    assert.equal(je2.execution.fees_usd, 0.0106, 'journal total fees');
    assert.equal(je2.execution.realized_pnl_usd, 1.198125);
    assert.equal(je2.execution.pnl_usd, 1.187525);
    assert.equal(je2.execution.exit_reason, 'manual_ui');
    assert.equal(je2.execution.exit_reason_platform, 'Self-requested');
    assert.equal(je2.execution.exit_unknown, false);
    assert.equal(je2.execution.readback_missing_exit, false);
    assert.equal(je2.outcome.exit_price, 28182.25);
    assert.equal(je2.outcome.exit_unknown, false);
    sc2 = (await api('GET', '/api/scorecard')).data.scorecard;
    scEntry2 = (sc2.entries || []).find((e) => e.id === 'live-paper-close-2');
    assert.equal(scEntry2.execution.exit_price, 28182.25, 'scorecard backfilled exit price');
    assert.equal(scEntry2.execution.exit_fee_usd, 0.0053);
    assert.equal(scEntry2.execution.pnl_usd, 1.187525);
    assert.equal(scEntry2.execution.readback_missing_exit, false);
    call2 = readCalls().find((c) => c.paper_id === 'paper-close-2');
    assert.equal(call2.live.exit_price, 28182.25, 'paper call backfilled exit price');
    assert.equal(call2.live.exit_reason, 'manual_ui');
    assert.equal(call2.live.pnl_usd, 1.187525);
    assert.equal(call2.live.exit_unknown, false);
    const graphAfterXr = (await api('GET', '/api/memory/graph')).data.graph;
    const liveNode2 = (graphAfterXr.nodes || []).find((x) => x.id === 'live:live-paper-close-2');
    assert.ok(liveNode2, 'exit_readback refreshes memory graph with separate live node');
    assert.equal(liveNode2.exit_price, 28182.25);
    assert.equal(liveNode2.pnl_usd, 1.187525);
    assert.equal(liveNode2.exit_reason, 'manual_ui');
    assert.equal(liveNode2.exit_unknown, false);
    assert.equal(liveNode2.outcome, 'win');
    // Duplicate exit_readback: P&L is not applied twice.
    const xrDup = await api('POST', '/api/executions', {
      event: 'exit_readback', live: true, journal_id: 'live-paper-close-2', paper_call_id: 'paper-close-2',
      outcome: { exit_price: 28182.25, exit_fee_usd: 0.0053, fees_usd: 0.0106, realized_pnl_usd: 1.198125, pnl_usd: 1.187525, exit_reason: 'manual_ui', closed_at: nowIso },
    });
    assert.equal(xrDup.status, 200);
    assert.ok(Math.abs(readRt().live_realized_pnl_usd - rt2.live_realized_pnl_usd) < 1e-9, 'duplicate exit_readback does not double-apply P&L'); n++;

    // 5. Duplicate/late order_filled after close never reopens the trade.
    const rtBeforeLate = readRt();
    const tradesBeforeLate = rtBeforeLate.trades_today;
    const realizedBeforeLate = rtBeforeLate.live_realized_pnl_usd;
    const ofLate = await api('POST', '/api/executions', {
      event: 'order_filled', live: true, account_number: ACCT_NUM, account_id: ACCT_ID,
      paper_call_id: 'paper-close-1', alert_id: 'eval-close-1', intent_id: 'intent-close-1',
      side: 'long', lots: 0.0213, lot: 0.0213, entry_price: 28207.25, ref_price: 28208.25, fees_usd: 0.02,
      stop: 28197.5, target: 28315.75, order_id: '118cf3344c8942e1986f813c3846aca9', position_id: '3c7ca6191a8d4cddbf3d05ac9c03f933',
      bracket: true, bracket_verified: true, filled_at: '2026-12-21T12:40:09.000Z', planned_risk_usd: 0.9566,
    });
    assert.equal(ofLate.data.ok, true);
    assert.equal(ofLate.data.duplicate_closed, true, 'late order_filled flagged as duplicate of a closed trade');
    rt = readRt();
    assert.equal(rt.live_open_trade, null, 'late order_filled does not recreate live_open_trade');
    assert.equal(rt.trades_today, tradesBeforeLate, 'late order_filled does not count another trade');
    assert.equal(rt.live_realized_pnl_usd, realizedBeforeLate, 'late order_filled does not change realized P&L');
    je = readJournal().find((e) => e.id === 'live-paper-close-1');
    assert.equal(je.execution.status, 'closed', 'closed journal entry stays closed');
    assert.equal(je.outcome.closed, true, 'outcome is not wiped by late order_filled');
    assert.equal(je.outcome.exit_price, 28271.75); n++;

    // 6. Memory graph: live trade is its own node with its own prices;
    //    the paper node keeps only the paper model result (no live target/outcome).
    const score = await api('POST', '/api/paper/score', {});
    assert.equal(score.status, 200, 'paper score ok: ' + JSON.stringify(score.data).slice(0, 200));
    const graph = (await api('GET', '/api/memory/graph')).data.graph;
    const node = (graph.nodes || []).find((x) => x.id === 'live:live-paper-close-1');
    assert.ok(node, 'memory graph has a separate live node for the live trade');
    assert.equal(node.type, 'trade');
    assert.equal(node.source, 'live');
    assert.equal(node.live_trade, true);
    assert.equal(node.journal_id, 'live-paper-close-1');
    assert.equal(node.entry_price, 28207.25, 'live node entry from real fill');
    assert.equal(node.exit_price, 28271.75, 'live node exit from platform');
    assert.equal(node.exit_reason, 'target');
    assert.equal(node.fees_usd, 0.04, 'live node fees');
    assert.equal(node.realized_pnl_usd, 1.37, 'live node realized PnL');
    assert.equal(node.pnl_usd, 1.34, 'live node net PnL');
    assert.equal(node.closed_at, '2026-12-21T13:05:38.000Z');
    assert.equal(node.outcome, 'win');
    const paperNode = (graph.nodes || []).find((x) => x.id === 'trade:paper-close-1');
    assert.ok(paperNode, 'paper call node exists');
    assert.equal(paperNode.live_trade, false, 'paper node is not the live trade');
    assert.equal(paperNode.live_exit_price, null, 'paper node has no live exit price');
    assert.equal(paperNode.live_pnl_usd, null, 'paper node has no live PnL');
    assert.equal(paperNode.linked_live_journal_id, 'live-paper-close-1', 'paper node links to the separate live node');
    assert.equal(paperNode.target, 28315.75, 'paper node keeps its own model target');
    assert.equal(graph.stats.live_trades, 2, 'graph stats count live trades separately');
    assert.ok(Math.abs(graph.stats.live_realized_pnl_usd - (1.34 + 1.187525)) < 1e-6, 'live realized PnL summed separately from paper'); n++;
    return n;
  } finally {
    try { child.kill(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

(async () => {
  const c = await contentScriptTests();
  const s = await serverTests();
  console.log(`live-close.test.cjs: ${c} content-script checks + ${s} server checks passed`);
})().catch((err) => {
  console.error('live-close.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
