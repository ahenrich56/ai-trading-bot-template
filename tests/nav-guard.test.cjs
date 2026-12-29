/*
 * Branch page-switch navigation guard tests (2026-12-28).
 *
 * Bug: at the NDX close (13:00 PT / 16:00 ET) the bot switches its session
 * branch to BTC-PERP and the extension moved the Vest tab to /trade/BTC-PERP.
 * The armed leave-guard (beforeunload) treated that own navigation as a tab
 * close and sent the tab_closed stop; both routes disarmed and Chrome showed
 * the "Leave site?" dialog.
 *
 * Fix: the tab move is the bot's OWN navigation (the executor fills the Vest
 * ticket of the market shown on the page, so the tab must follow the branch).
 * - brokers/vest/extension/lib/navguard.js: the auto-route marks exactly that navigation;
 *   the leave-guard ignores it (no tab_closed stop, no "Leave site?" prompt)
 *   and still guards every other unload (real close, manual reload, address
 *   change) and a real logout.
 * - server: POST /api/page-switch announces the own switch; the heartbeat
 *   watchdog grants a 120 s page-load grace while the switch is in flight
 *   instead of disarming after 8 s / 45 s.
 *
 * Part A (unit): navguard state machine + leave-guard hooks.
 * Part B (server): fixed clock Tue 2026-12-22 21:05Z (16:05 ET -> NDX closed,
 *   BTC branch active; the fixed clock is in the past so server wall-clock
 *   stamps stay ahead of it, as in simB.test.cjs), temp data dir, stub
 *   klines (flat bars, no setup).
 *   1. State before: active branch BTC, tab still on NDX page, both routes
 *      armed, trading_armed true.
 *   2. Extension announces its own page switch (POST /api/page-switch).
 *   3. 60 s without a heartbeat (tab loading BTC-PERP): no disarm, no stop.
 *   4. First heartbeat from the BTC page: switch completes, trading_armed
 *      still true, Account A and sim B still armed, zero tab_closed stops.
 *   5. Real tab close (the two requests the guarded unload sends):
 *      stop_requested tab_closed + engine/stop -> both routes disarmed.
 *   6. Real logout (Sign Up / Log In on the Vest page): vest_logged_out set,
 *      journal entry, arming and sim B blocked, no tab_closed stop.
 *   7. Control: a 60 s heartbeat gap WITHOUT an announced switch still
 *      auto-disarms Account A (the protection is intact).
 *
 * Run: node tests/nav-guard.test.cjs
 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.mjs');
const RULES = path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const NavGuard = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'navguard.js'));

const ACCTA = '1001';
const ACCTA_ID = '00000000-0000-4000-8000-000000001001';
const ACCTB = '1002';
const ACCTB_ID = Risk.ACCOUNT_ID;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
function check(cond, msg) {
  assert.ok(cond, msg);
  n++;
}

async function unitTests() {
  const Session = await import('../lib/session.mjs');
  // Tue 2026-12-29: NDX open at 15:59:30 ET, closes at 16:00:00 ET (21:00Z), reopens 18:00 ET (23:00Z).
  const beforeClose = Date.parse('2026-12-29T20:59:30.000Z');
  const atClose = Date.parse('2026-12-29T21:00:00.000Z');
  const reopen = Date.parse('2026-12-29T23:00:00.000Z');
  const bNdx = Session.activeBranchFor(beforeClose);
  const bBtc = Session.activeBranchFor(atClose);
  const bBack = Session.activeBranchFor(reopen);
  check(bNdx.active_instrument === 'ndx' && bNdx.page_path === '/trade/NAS100-PERP', 'before the close: branch NDX, page /trade/NAS100-PERP');
  check(bBtc.active_instrument === 'btc' && bBtc.page_path === '/trade/BTC-PERP' && bBtc.ndx_open === false, 'NDX close 16:00 ET: branch flips to BTC, page /trade/BTC-PERP');
  check(bBack.active_instrument === 'ndx' && bBack.page_path === '/trade/NAS100-PERP' && bBack.ndx_open === true, 'NDX reopen 18:00 ET: branch back to NDX');
  n += 3;

  // Simulated extension + server flags for the NDX close.
  let now = atClose;
  const server = { trading_armed: true, armedA: true, armedSimB: true, stop_requested: false, stop_reason: null };
  let localOpen = true; // armed or open position on this page
  const unloadStops = [];
  const nav = NavGuard.create({ delayMs: 20000, selfNavTtlMs: 15000, now: () => now });
  const guard = NavGuard.createLeaveGuard(nav, {
    isOpen: () => localOpen,
    onGuardedUnload: (phase) => {
      // Exactly what tabClosingFlattenStop + /api/engine/stop do on a real close.
      unloadStops.push(phase);
      server.trading_armed = false; server.armedA = false; server.armedSimB = false;
      server.stop_requested = true; server.stop_reason = 'tab_closed';
      localOpen = false;
    },
  });

  // --- 1. NDX close + branch switch to BTC ------------------------------------
  let r = nav.step('/trade/NAS100-PERP', bBtc.page_path, false);
  check(r.navigate === false, 'first check on the wrong page: no navigation yet');
  now += 19999;
  r = nav.step('/trade/NAS100-PERP', bBtc.page_path, false);
  check(r.navigate === false, '19.999 s on the wrong page: still no navigation');
  now += 2;
  r = nav.step('/trade/NAS100-PERP', bBtc.page_path, false);
  check(r.navigate === true && r.from === '/trade/NAS100-PERP' && r.to === '/trade/BTC-PERP', 'after 20 s the bot starts its own switch to BTC-PERP');
  r = nav.step('/trade/NAS100-PERP', bBtc.page_path, false);
  check(r.navigate === false, 'the own switch is started only once');
  check(nav.pending() && nav.pending().to === '/trade/BTC-PERP', 'self-navigation marker is set');

  // The tab unloads because of that own switch: no stop, no "Leave site?" prompt.
  const ev = { returnValue: undefined, preventDefault() { this.prevented = true; } };
  let g = guard.beforeUnload(ev, '/trade/NAS100-PERP');
  check(g.self_nav === true && g.stopped === false && g.prompt === false, 'own switch: beforeunload does not stop and does not prompt');
  check(ev.prevented !== true && ev.returnValue === undefined, 'own switch: no preventDefault, no returnValue prompt text');
  g = guard.pageHide('/trade/NAS100-PERP');
  check(g.self_nav === true && g.stopped === false, 'own switch: pagehide does not stop');
  check(unloadStops.length === 0, 'own switch: NO tab_closed stop sent (beforeunload and pagehide)');
  check(server.trading_armed === true && server.armedA === true && server.armedSimB === true && server.stop_requested === false, 'own switch: trading_armed stays true, Account A and sim B stay armed, no stop');
  // New BTC page loads: fresh guard, tab is on the right page.
  const navBtc = NavGuard.create({ delayMs: 20000, selfNavTtlMs: 15000, now: () => now });
  r = navBtc.step('/trade/BTC-PERP', bBtc.page_path, false);
  check(r.navigate === false, 'new BTC page: on the right page, no further navigation');

  // --- 2. Own switch back to NDX at 18:00 ET is ignored the same way ----------
  now = reopen;
  const navBack = NavGuard.create({ delayMs: 20000, selfNavTtlMs: 15000, now: () => now });
  let stopsBack = 0;
  const guardBack = NavGuard.createLeaveGuard(navBack, { isOpen: () => true, onGuardedUnload: () => { stopsBack++; } });
  navBack.step('/trade/BTC-PERP', bBack.page_path, false);
  now += 20000;
  const rBack = navBack.step('/trade/BTC-PERP', bBack.page_path, false);
  check(rBack.navigate === true && rBack.to === '/trade/NAS100-PERP', 'NDX reopen: bot starts its own switch back to NDX after 20 s');
  const evBack = { returnValue: undefined, preventDefault() { this.prevented = true; } };
  const gBack = guardBack.beforeUnload(evBack, '/trade/BTC-PERP');
  const gBackP = guardBack.pageHide('/trade/BTC-PERP');
  check(gBack.stopped === false && gBackP.stopped === false && stopsBack === 0 && evBack.prevented !== true, 'switch back to NDX: no stop, no prompt, marker cleared by pagehide');
  check(navBack.pending() === null, 'marker cleared after the own pagehide');

  // --- 3. Never move the tab with an open bot trade (busy) --------------------
  now = atClose;
  const navBusy = NavGuard.create({ delayMs: 20000, selfNavTtlMs: 15000, now: () => now });
  r = navBusy.step('/trade/NAS100-PERP', '/trade/BTC-PERP', true);
  now += 60000;
  r = navBusy.step('/trade/NAS100-PERP', '/trade/BTC-PERP', true);
  check(r.navigate === false && navBusy.pending() === null, 'no page switch while a bot trade / execution is busy');
  r = navBusy.step('/trade/NAS100-PERP', '/trade/BTC-PERP', false);
  check(r.navigate === false, 'no immediate switch when the trade closes: 20 s wait starts');
  now += 20000;
  r = navBusy.step('/trade/NAS100-PERP', '/trade/BTC-PERP', false);
  check(r.navigate === true && r.to === '/trade/BTC-PERP', 'switch starts only after the trade closes + 20 s');

  // --- 4. A real tab close is still caught (stop + prompt) --------------------
  const navReal = NavGuard.create({ now: () => now });
  let realStops = 0;
  const guardReal = NavGuard.createLeaveGuard(navReal, { isOpen: () => true, onGuardedUnload: () => { realStops++; } });
  const evReal = { returnValue: undefined, preventDefault() { this.prevented = true; } };
  const gReal = guardReal.beforeUnload(evReal, '/trade/BTC-PERP');
  check(gReal.stopped === true && gReal.prompt === true && evReal.prevented === true, 'real tab close: stop + "Leave site?" prompt');
  check(/disarms live trading/.test(String(evReal.returnValue)), 'real tab close: prompt text says closing disarms live trading');
  const gRealP = guardReal.pageHide('/trade/BTC-PERP');
  check(gRealP.stopped === true && realStops === 2, 'real tab close: tab_closed stop sent on beforeunload and pagehide');

  // --- 5. An own switch that never completes is guarded again after the TTL ---
  const navStall = NavGuard.create({ delayMs: 20000, selfNavTtlMs: 15000, now: () => now });
  let stallStops = 0;
  const guardStall = NavGuard.createLeaveGuard(navStall, { isOpen: () => true, onGuardedUnload: () => { stallStops++; } });
  navStall.step('/trade/NAS100-PERP', '/trade/BTC-PERP', false);
  now += 20000;
  const rStall = navStall.step('/trade/NAS100-PERP', '/trade/BTC-PERP', false);
  check(rStall.navigate === true, 'own switch started');
  now += NavGuard.DEFAULT_SELF_NAV_TTL_MS + 1000; // navigation stalled, page still here
  const evStall = { returnValue: undefined, preventDefault() { this.prevented = true; } };
  const gStall = guardStall.beforeUnload(evStall, '/trade/NAS100-PERP');
  check(gStall.self_nav === false && gStall.stopped === true && gStall.prompt === true && stallStops === 1, 'stalled own switch: after 15 s a real close is guarded again (stop + prompt)');

  // --- 6. A really disarmed, flat bot has no guard (unchanged behaviour) ------
  const navOff = NavGuard.create({ now: () => now });
  let offStops = 0;
  const guardOff = NavGuard.createLeaveGuard(navOff, { isOpen: () => false, onGuardedUnload: () => { offStops++; } });
  const evOff = { returnValue: undefined, preventDefault() { this.prevented = true; } };
  const gOff = guardOff.beforeUnload(evOff, '/trade/NAS100-PERP');
  const gOffP = guardOff.pageHide('/trade/NAS100-PERP');
  check(gOff.stopped === false && gOff.prompt === false && gOffP.stopped === false && offStops === 0 && evOff.prevented !== true, 'disarmed + flat: no stop, no prompt');

  console.log(`PASS nav-guard unit: ${n} checks`);
}

async function serverTests() {
  const fixed = Date.parse('2026-12-22T21:05:00.000Z'); // Tue 16:05 ET -> NDX closed, BTC branch active
  const FIXED_ISO = new Date(fixed).toISOString();
  const P = (ms) => new Date(fixed + (ms || 0)).toISOString();

  // Flat 1m bars away from every round level (BTC 50250; round levels 50000/50500):
  // no setup, so the startup 5m paper call is a skip and creates no intent.
  const stub = http.createServer((req, res) => {
    const rows = [];
    const lastMin = Math.floor(fixed / 60000) * 60000 - 60000;
    for (let i = 119; i >= 0; i--) rows.push([lastMin - i * 60000, 50250, 50252, 50248, 50250, 10]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: rows }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-navguard-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const preload = path.join(tmp, 'fixed-clock.cjs');
  fs.writeFileSync(preload, 'const fixed = Number(process.env.VEST_TEST_FIXED_NOW_MS || 0);\nif (fixed > 0) { Date.now = function () { return fixed; }; }\n');
  fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify([
    { id: 'acc-1001-example', number: '1001', type: 'Funded', balance: 1056.44, startingBalance: 1040, source: 'vest' },
    { id: 'acc-1002-example', number: '1002', type: 'Funded', balance: 994.78, startingBalance: 1000, status: 'active', source: 'vest' },
  ]));
  fs.writeFileSync(path.join(tmp, 'proofs.json'), JSON.stringify({ tests_passed: true, tests_at: FIXED_ISO }));
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'journal.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'executions.jsonl'), '');
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
    armed: true, dry_run: false, paper_mode: false, engine_running: true,
    stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
    live_halted: false, live_halt_reason: null,
    floor_hit: false, floor_hit_reason: null, floor_hit_at: null,
    liveB: { stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null, floor_hit: false, floor_hit_reason: null, floor_hit_at: null },
    live_intent: null, live_open_trade: null, live_pending_exit: null, live_flatten_request: null, live_open_risk_usd: 0,
    live_closed_journal_ids: [], trades_today: 0, live_realized_pnl_usd: 0, live_day_realized_pnl_usd: 0,
    day_key: Risk.tradingDayKey(fixed), live_day_key: Risk.tradingDayKey(fixed), day_start_equity: 1000,
    account_snapshot: {
      account_number: ACCTB, account_id: ACCTB_ID, account_type: 'Funded', equity: 994.78, starting_equity: 1000,
      max_drawdown_limit: 990, open_positions: 0, positions_known: true,
      snapshot_at: FIXED_ISO, snapshot_fresh: true, snapshot_age_ms: 0, updated_at: FIXED_ISO, source: 'test 1002',
    },
    last_quote: { bid: 27636.5, ask: 27638.5, at: FIXED_ISO, at_ms: fixed, source: 'vest_page_ws', symbol: 'NDX-USD-PERP', data_symbol: 'NDX-USD-PERP', instrument: 'ndx' },
    last_quote_btc: { bid: 50249.5, ask: 50250.5, at: FIXED_ISO, at_ms: fixed, source: 'vest_page_ws', symbol: 'BTC-PERP', data_symbol: 'BTC-PERP', instrument: 'btc' },
    last_heartbeat_at: FIXED_ISO, extension_connected: true,
    page_instrument: 'ndx', page_symbol: 'NDX-USD-PERP', page_path: '/trade/NAS100-PERP',
    vest_logged_out: false, page_switch: null,
    simB: {
      enabled: true, armed: true, floor_hit: false, floor_hit_reason: null, floor_hit_at: null,
      stopped_reason: null, stopped_at: null, armed_at: FIXED_ISO, armed_by: 'manual', risk_fraction: 0.5,
      intent: null, open_trade: null, flatten_request: null, manage_request: null, last_skip: null, trades_today: 0, realized_pnl_usd: 0,
    },
    liveA: {
      enabled: true, armed: true, auto_disarmed: false, drawdown_hit: false,
      armed_at: FIXED_ISO, baseline_equity_usd: 1056.62, floor_equity_usd: 1016.62, drawdown_stop_usd: 40,
      stopped_reason: null, stopped_at: null,
      account_snapshot: {
        account_number: ACCTA, account_id: ACCTA_ID, account_type: 'Funded', equity: 1056.44, starting_equity: 1040,
        max_drawdown_limit: 1000, open_positions: 0, positions_known: true,
        snapshot_at: FIXED_ISO, snapshot_fresh: true, snapshot_age_ms: 0, updated_at: FIXED_ISO, source: 'test 1001',
      },
      open_trade: null, open_risk_usd: 0, intent: null, pending_exit: null, flatten_request: null,
      realized_pnl_usd: 0, trades_today: 0,
    },
  }));

  const port = 8500 + Math.floor(Math.random() * 200);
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
  const state = async () => (await api('GET', '/api/state')).data;
  const rtFile = path.join(tmp, 'runtime-state.json');
  const readRt = () => JSON.parse(fs.readFileSync(rtFile, 'utf8'));
  const writeRt = (rt) => fs.writeFileSync(rtFile, JSON.stringify(rt));
  const readExecs = () => fs.readFileSync(path.join(tmp, 'executions.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const readJournal = () => fs.readFileSync(path.join(tmp, 'journal.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const hbBody = (o) => {
    o = o || {};
    const ts = o.ts || FIXED_ISO;
    return {
      at: fixed, accountSnapshotAt: ts, equity: 994.78, equityRaw: 994.78, equitySource: 'dom_account_value', marginAdjusted: false,
      startingEquity: 1000, maxDrawdownLimit: 990, drawdownLimitSource: 'Vest account data',
      accountNumber: ACCTB, accountId: ACCTB_ID, accountType: 'Funded', positionsKnown: true, openPositions: 0,
      hasOpenPosition: false, flatOnPage: true,
      instrument: 'btc', pageInstrument: 'btc', pageSymbol: 'BTC-PERP', pagePath: '/trade/BTC-PERP',
      quote: { bid: 50249.5, ask: 50250.5, at: ts, source: 'vest_page_ws', symbol: 'BTC-PERP', data_symbol: 'BTC-PERP' },
      engineRunning: true, simBManage: true, powerOn: true, armed: false, dryRun: true, tradesToday: 0,
      lastPrice: 50250, hasOpenTrade: false, source: 'test heartbeat (nav-guard)',
      tabSessionId: o.tabSessionId !== undefined ? o.tabSessionId : 'tab-nav-1',
      vestDataAt: o.vestDataAt !== undefined ? o.vestDataAt : fixed,
      vestLoggedOut: o.vestLoggedOut === true,
      vestLoggedOutReason: o.vestLoggedOut === true ? (o.vestLoggedOutReason || 'Vest page shows Sign Up / Log In') : undefined,
      vestAccounts: { captured_at: ts, selected_account_number: ACCTB, accounts: [] },
      liveAccounts: {
        '1002': {
          accountNumber: ACCTB, accountId: ACCTB_ID, accountType: 'Funded', equity: 994.78, equityRaw: 994.78,
          equitySource: 'dom_account_value', domAccountNumber: ACCTB, startingEquity: 1000, maxDrawdownLimit: 990,
          snapshotAt: ts, openPositions: 0, positionsKnown: true, selected: true, source: 'test 1002 dom',
        },
        '1001': {
          accountNumber: ACCTA, accountId: ACCTA_ID, accountType: 'Funded', equity: 1056.44, equityRaw: 1056.44,
          equityBase: 1056.44, equitySource: 'dom_account_value', domAccountNumber: ACCTA,
          lockedMarginUsd: 0, unrealizedPnlUsd: 0, startingEquity: 1040, maxDrawdownLimit: 1000,
          snapshotAt: ts, openPositions: 0, positionsKnown: true, selected: true, source: 'test 1001 dom',
        },
      },
    };
  };

  try {
    // --- 1. State before the switch: NDX closed, tab still on the NDX page -----
    let st = null;
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch(base + '/api/state');
        if (r.status === 200) st = await r.json();
        if (st && st.ok) break;
      } catch {}
      await sleep(150);
    }
    assert.ok(st && st.ok, 'test server is up: ' + logText.slice(-400)); n++;
    await sleep(400); // let the startup 5m paper loop finish
    st = await state();
    check(st.active_branch === 'btc' && st.branches.page_path === '/trade/BTC-PERP' && st.branches.ndx.open === false, 'NDX closed at 16:05 ET: active branch BTC, branch page /trade/BTC-PERP');
    check(st.runtime.page_instrument === 'ndx' && st.runtime.page_path === '/trade/NAS100-PERP', 'tab is still on the NDX page before the switch');
    check(st.trading_armed === true, 'before the switch: trading_armed true');
    check(st.live_accounts_armed['1001'] === true && st.live_accounts_armed.simB === true, 'before the switch: Account A and sim B armed');
    check(st.live_accounts['1001'].armed === true && st.simB.armed === true, 'before the switch: state sections show both routes armed');
    check(st.runtime.stop_requested === false && st.runtime.stopped_reason === null && st.runtime.engine_running === true, 'before the switch: engine running, no stop');
    check(st.vest_logged_out === false, 'before the switch: Vest signed in');
    check(st.simB.risk_fraction === 0.5 && st.live_accounts['1001'].limits.baseline_equity_usd === 1056.62, 'before the switch: sim risk fraction 0.5 and Account A baseline $1056.62 unchanged');

    // --- 2. Extension announces its own branch page switch ---------------------
    const ps = await api('POST', '/api/page-switch', { from_path: '/trade/NAS100-PERP', to_path: '/trade/BTC-PERP', source: 'auto_route', at: fixed });
    check(ps.status === 200 && ps.data && ps.data.ok === true, 'POST /api/page-switch accepted: ' + JSON.stringify(ps.data).slice(0, 200));
    check(ps.data.page_switch && ps.data.page_switch.from_path === '/trade/NAS100-PERP' && ps.data.page_switch.to_path === '/trade/BTC-PERP', 'page switch marker: NDX page -> BTC page');
    check(ps.data.page_switch.started_at_ms === fixed, 'page switch marker has the start time');
    const psBad = await api('POST', '/api/page-switch', { from_path: '/trade/NAS100-PERP', to_path: '/trade/DOGE-PERP' });
    check(psBad.status === 400, 'POST /api/page-switch rejects a non-Vest trade page');
    check(readExecs().some((e) => e.event === 'page_switch_started' && e.to_path === '/trade/BTC-PERP'), 'executions log: page_switch_started (not a stop)');
    check(!readExecs().some((e) => e.event === 'stop_requested'), 'executions log: no stop_requested after the page-switch announcement');
    check(readRt().armed === true && readRt().liveA.armed === true && readRt().simB.armed === true, 'announcing the switch leaves both routes armed');

    // --- 3. Tab is loading BTC-PERP: 60 s without a heartbeat -------------------
    // (over the normal 45 s Account A limit and the 8 s extension limit)
    const rtGapIn = readRt();
    rtGapIn.last_heartbeat_at = P(-60000);
    writeRt(rtGapIn);
    await sleep(3200); // at least one heartbeatMonitor tick (2.5 s)
    const rtGap = readRt();
    check(rtGap.liveA.armed === true && rtGap.liveA.auto_disarmed === false && rtGap.liveA.stopped_reason === null, '60 s page-load gap during the announced switch: Account A stays armed, no auto-disarm');
    check(rtGap.simB.armed === true && rtGap.simB.stopped_reason === null, '60 s page-load gap during the announced switch: sim B stays armed');
    check(rtGap.armed === true && rtGap.stop_requested === false && rtGap.stopped_reason === null, '60 s page-load gap during the announced switch: trading_armed stays true, no stop');
    check(rtGap.extension_connected === true, 'page-load grace keeps the extension connected while the new page loads');
    check(rtGap.page_switch && rtGap.page_switch.to_path === '/trade/BTC-PERP', 'marker still pending until the BTC page heartbeats');
    check(!/ACCOUNT A DISARMED/.test(logText) && !/ARMING DISARMED/.test(logText), 'heartbeat watchdog did not disarm during the announced switch');
    check(!readExecs().some((e) => e.event === 'stop_requested'), 'page-load gap: no stop_requested recorded');

    // --- 4. First heartbeat from the BTC page: switch complete ------------------
    const hb = await api('POST', '/api/heartbeat', hbBody({}));
    check(hb.status === 200 && hb.data && hb.data.ok === true, 'BTC page heartbeat accepted');
    const rtAfter = readRt();
    check(rtAfter.page_switch === null && rtAfter.last_page_switch && rtAfter.last_page_switch.to_path === '/trade/BTC-PERP', 'first BTC heartbeat completes the page switch (marker cleared, last_page_switch stored)');
    check(rtAfter.page_instrument === 'btc' && rtAfter.page_path === '/trade/BTC-PERP', 'server sees the BTC page now');
    check(/PAGE SWITCH completed/.test(logText), 'log: PAGE SWITCH completed');
    st = await state();
    check(st.active_branch === 'btc' && st.branches.btc.active === true && st.branches.page_path === '/trade/BTC-PERP', 'after the switch: branch BTC active');
    check(st.runtime.page_instrument === 'btc' && st.runtime.page_path === '/trade/BTC-PERP', 'after the switch: state shows the BTC page');
    check(st.trading_armed === true, 'AFTER SWITCH: trading_armed still true');
    check(st.live_accounts_armed['1001'] === true, 'AFTER SWITCH: Account A still armed');
    check(st.live_accounts_armed.simB === true, 'AFTER SWITCH: sim B still armed');
    check(st.live_accounts['1001'].armed === true && st.live_accounts['1001'].stopped_reason === null, 'AFTER SWITCH: Account A armed, no stop reason');
    check(st.simB.armed === true && st.simB.stopped_reason === null, 'AFTER SWITCH: sim B armed, no stop reason');
    check(st.runtime.stop_requested === false && st.runtime.stopped_reason === null, 'AFTER SWITCH: no stop requested');
    check(st.runtime.engine_running === true, 'AFTER SWITCH: engine still running');
    check(st.vest_logged_out === false, 'AFTER SWITCH: still signed in');
    check(!readExecs().some((e) => e.event === 'stop_requested'), 'AFTER SWITCH: zero stop_requested events (no tab_closed stop)');
    check(!/engine STOP/.test(logText), 'AFTER SWITCH: no engine STOP log line');
    check(!readJournal().some((j) => /tab_closed/.test(String(j.reason || '') + ' ' + String(j.note || ''))), 'AFTER SWITCH: no journal entry about tab_closed');
    check(readJournal().filter((j) => j.kind === 'live_account_armed').length === 0 && !readExecs().some((e) => e.event === 'simB_armed'), 'AFTER SWITCH: no re-arm needed or recorded (routes never disarmed)');

    // --- 5. Real tab close still stops the bot ---------------------------------
    // Exactly the two requests tabClosingFlattenStop sends from the guarded unload.
    const evStop = await api('POST', '/api/executions', { event: 'stop_requested', reason: 'tab_closed', alert_id: null, account_number: null, at: P(0) });
    check(evStop.status === 200, 'real close: stop_requested(tab_closed) accepted');
    const engStop = await api('POST', '/api/engine/stop', { reason: 'tab_closed' });
    check(engStop.status === 200 && engStop.data && engStop.data.ok === true, 'real close: engine/stop accepted');
    const rtClosed = readRt();
    check(rtClosed.armed === false && rtClosed.stop_requested === true && rtClosed.stopped_reason === 'tab_closed', 'REAL CLOSE: runtime disarmed, stop_requested true, reason tab_closed');
    check(rtClosed.liveA.armed === false && rtClosed.liveA.stopped_reason === 'Account A stop: tab_closed', 'REAL CLOSE: Account A disarmed with tab_closed reason');
    check(rtClosed.simB.armed === false && rtClosed.simB.stopped_reason === 'sim stop: tab_closed', 'REAL CLOSE: sim B disarmed with tab_closed reason');
    check(rtClosed.engine_running === false, 'REAL CLOSE: engine running false');
    st = await state();
    check(st.trading_armed === false, 'REAL CLOSE: state trading_armed false');
    check(st.live_accounts_armed['1001'] === false && st.live_accounts_armed.simB === false, 'REAL CLOSE: state shows both routes disarmed');
    check(st.runtime.stop_requested === true && st.runtime.stopped_reason === 'tab_closed', 'REAL CLOSE: state stop_requested true, reason tab_closed');
    check(readExecs().some((e) => e.event === 'stop_requested' && e.reason === 'tab_closed'), 'REAL CLOSE: tab_closed stop recorded in executions');
    check(rtClosed.stop_source === 'auto' && rtClosed.paper_mode === true && rtClosed.dry_run === true, 'REAL CLOSE: stop source auto, live switched to paper/dry-run');

    // --- 6. Real logout still stops new entries (no stop call, blocks arming) --
    const hbBack = await api('POST', '/api/heartbeat', hbBody({}));
    check(hbBack.status === 200, 'signed-in heartbeat accepted');
    check(readRt().stop_requested === false && readRt().stopped_reason === null, 'fresh heartbeat clears the stale automatic tab_closed stop');
    const armA = await api('POST', '/api/arming', { arm: true, confirm_account: ACCTA });
    check(armA.status === 200 && armA.data && armA.data.armed === true, 'Account A re-armed after the test close: ' + JSON.stringify(armA.data).slice(0, 200));
    const armSim = await api('POST', '/api/arming', { arm: true, confirm_account: ACCTB, route: 'simB' });
    check(armSim.status === 200 && armSim.data && armSim.data.armed === true, 'sim B re-armed after the test close: ' + JSON.stringify(armSim.data).slice(0, 200));
    st = await state();
    check(st.live_accounts_armed['1001'] === true && st.live_accounts_armed.simB === true, 'before the logout test: Account A and sim B armed');

    // Vest page shows Sign Up / Log In (signed out), account snapshots stale.
    const rtPreOut = readRt();
    rtPreOut.liveA.account_snapshot.snapshot_at = P(-180000);
    rtPreOut.account_snapshot.snapshot_at = P(-180000);
    writeRt(rtPreOut);
    const stopCountBefore = (logText.match(/engine STOP/g) || []).length;
    const hbOut = await api('POST', '/api/heartbeat', hbBody({ ts: P(-180000), vestLoggedOut: true, vestLoggedOutReason: 'Vest page shows Sign Up / Log In', tabSessionId: 'tab-nav-1', vestDataAt: fixed - 60000 }));
    check(hbOut.status === 200, 'logged-out heartbeat accepted');
    const rtOut = readRt();
    check(rtOut.vest_logged_out === true && rtOut.vest_logged_out_reason === 'Vest page shows Sign Up / Log In', 'REAL LOGOUT: runtime vest_logged_out true with reason');
    check(readJournal().filter((j) => j.kind === 'vest_logged_out').length === 1, 'REAL LOGOUT: one vest_logged_out journal entry');
    check((logText.match(/engine STOP/g) || []).length === stopCountBefore, 'REAL LOGOUT: no engine STOP (logout blocks entries, it is not a tab close)');
    st = await state();
    check(st.vest_logged_out === true && st.runtime.vest_logged_out === true, 'REAL LOGOUT: state vest_logged_out true');
    check(st.live_accounts['1001'].account.snapshot_fresh === false, 'REAL LOGOUT: Account A snapshot fresh false');
    const accAChk = st.live_accounts_checks['1001'].find((c) => c.key === 'account');
    check(accAChk && accAChk.ok === false && /logged out/i.test(String(accAChk.detail)), 'REAL LOGOUT: Account A arming check fails with "logged out"');
    check(st.arming_requirements_A.all_ok === false && st.arming_requirements_A.missing.length > 0, 'REAL LOGOUT: Account A arming requirements blocked');
    const simExtChk = st.simB.checks.list.find((c) => c.key === 'extension');
    check(simExtChk && simExtChk.ok === false && /logged out/i.test(String(simExtChk.detail)), 'REAL LOGOUT: sim B extension check fails with "logged out"');
    check(st.simB.checks.all_ok === false, 'REAL LOGOUT: sim B arming requirements blocked');
    const armOutA = await api('POST', '/api/arming', { arm: true, confirm_account: ACCTA });
    check(armOutA.status === 409, 'REAL LOGOUT: arming Account A is blocked (409)');
    const armOutSim = await api('POST', '/api/arming', { arm: true, confirm_account: ACCTB, route: 'simB' });
    check(armOutSim.status === 409, 'REAL LOGOUT: arming sim B is blocked (409)');
    check(!readExecs().some((e) => /order|fill|intent_created/.test(String(e.event || ''))), 'REAL CLOSE + LOGOUT tests: no order, fill or intent created');

    // --- 7. Control: the same 60 s gap WITHOUT an announced switch disarms -----
    const hbIn = await api('POST', '/api/heartbeat', hbBody({}));
    check(hbIn.status === 200 && readRt().vest_logged_out === false, 'signed-in heartbeat clears vest_logged_out');
    const rtCtlIn = readRt();
    check(rtCtlIn.liveA.armed === true && rtCtlIn.page_switch === null, 'control starts armed with no page-switch marker');
    rtCtlIn.last_heartbeat_at = P(-60000);
    writeRt(rtCtlIn);
    await sleep(3200);
    const rtCtl = readRt();
    check(rtCtl.liveA.armed === false && rtCtl.liveA.auto_disarmed === true, 'CONTROL: 60 s heartbeat gap without an announced switch still auto-disarms Account A');
    check(/heartbeat lost/.test(String(rtCtl.liveA.stopped_reason || '')), 'CONTROL: Account A stop reason is heartbeat lost');
    check(/ACCOUNT A DISARMED: extension heartbeat lost/.test(logText), 'CONTROL: ACCOUNT A DISARMED logged');
    st = await state();
    check(st.live_accounts_armed['1001'] === false && st.live_accounts['1001'].auto_disarmed === true, 'CONTROL: state shows Account A auto-disarmed');

    console.log(`PASS nav-guard server: ${n} checks total`);
  } catch (err) {
    console.error('nav-guard test failed:', err && err.message);
    console.error('--- server log tail ---\n' + logText.slice(-2500));
    throw err;
  } finally {
    try { child.kill(); } catch {}
    try { stub.close(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

(async () => {
  await unitTests();
  await serverTests();
  console.log('nav-guard tests: ALL PASS (' + n + ' checks)');
})().catch((err) => { console.error(err && err.stack || err); process.exit(1); });
