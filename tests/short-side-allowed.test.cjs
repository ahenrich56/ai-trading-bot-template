/*
 * Short-side block removed tests (2026-12-23):
 * 1. Learning still writes side weights and avoid_sides, but avoid_sides no
 *    longer skips a setup (the setup weight filter below 0.75 still does).
 * 2. A short 5m setup that passes every other filter is taken in the paper
 *    loop even with side weight 0.25 and avoid_sides=['short'].
 * 3. The server live path creates an Account A short intent from that paper
 *    take (short allowed on Account A; no orders are sent in this test).
 * Run: node tests/short-side-allowed.test.cjs
 */
'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.mjs');
const RULES = path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const ACCTB = Risk.ACCOUNT_NUMBER;
const ACCTB_ID = Risk.ACCOUNT_ID;
const ACCTA = Risk.ACCOUNT_A_NUMBER;
const ACCTA_ID = Risk.ACCOUNT_A_ID;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  // Fixed clock: Thu 2026-12-17 13:32 ET, NDX market open -> NDX branch.
  const FIXED_NOW = Date.parse('2026-12-17T18:32:10Z');
  Date.now = function () { return FIXED_NOW; };
  let n = 0;
  const ok = (c, m) => { assert.ok(c, m); n++; };
  const eq = (a, b, m) => { assert.deepEqual(a, b, m); n++; };
  const Learning = await import('../lib/learning.mjs');
  const Paper = await import('../lib/paper.mjs');

  // ---- Unit: side gate removed, setup weight filter kept ----
  const btcCalls = [];
  const mkSeed = (inst, i, side, outcome, r) => ({
    paper_id: 'paper-seed-' + inst + '-' + i, alert_id: 'seed-' + inst + '-' + i, instrument: inst,
    loop: '5m_eval', paper_action: 'take', score_status: 'scored', side, outcome, r_multiple: r,
    decision_at_ms: 1000 + i, alert: { level_type: 'round_100' }, snapshot: { setup: { type: 'round_100' }, market_context: { trend_5m: 'up', volatility: 'normal' } },
  });
  for (let i = 0; i < 10; i++) btcCalls.push(mkSeed('ndx', i, 'long', 'win', 1.5));
  for (let i = 0; i < 10; i++) btcCalls.push(mkSeed('ndx', 100 + i, 'short', 'loss', -1));
  const L = Learning.deriveInstrumentLearning(btcCalls, 'ndx', Date.now());
  eq(L.settings.side_weights.short, 0.25, 'learning still writes low short side weight 0.25');
  eq(L.settings.setup_weights.round_100, 1.25, 'round_100 setup weight stays 1.25');
  eq(L.settings.avoid_sides, ['short'], 'learning still notes short in avoid_sides');
  eq(Learning.learnedFilterFor({ strategy: Learning.strategyForLoop(L), setupType: 'round_100', side: 'short', instrument: 'ndx' }), null, 'side gate removed: short not filtered');
  const note = Learning.learnedSideNoteFor({ strategy: Learning.strategyForLoop(L), side: 'short', instrument: 'ndx' });
  ok(note && note.tag === 'learned_side_note' && note.avoided === true && note.side_weight === 0.25, 'short side note is recorded, not a skip');
  ok(/side block removed/.test(note.reason) && /still taken/.test(note.reason), 'side note says the trade is still taken');
  ok(Learning.learnedFilterFor({ strategy: { ...Learning.strategyForLoop(L), setup_weights: { round_100: 0.5 } }, setupType: 'round_100', side: 'short', instrument: 'ndx' }), 'setup weight filter below 0.75 still skips');

  // ---- Integration: paper loop + live Account A both take a short ----
  const lastBar5m = (O, H, L, C) => {
    const lt5 = Math.floor(Date.now() / 300000) * 300000 - 300000;
    const rows = [];
    for (let i = 19; i >= 0; i--) {
      const t5 = lt5 - i * 300000;
      const [o, h, l, c] = i === 0 ? [O, H, L, C] : [27550, 27554, 27548, 27551];
      rows.push([t5, o, h, l, c, 10]);
      for (let m = 1; m < 5; m++) rows.push([t5 + m * 60000, c, c + 0.1, c - 0.1, c, 10]);
    }
    return rows.reverse();
  };
  // Round 100 (27600) touched from above and closed below -> short setup.
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: lastBar5m(27603, 27604, 27596, 27599) }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-short-allowed-test-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const preload = path.join(tmp, 'fixed-clock.cjs');
  fs.writeFileSync(preload, 'const fixed = ' + FIXED_NOW + '; Date.now = function () { return fixed; };\n');
  fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({
    fvg_atr_multiple: 0.5, active_release_bars: 3, rearm_bars: 5,
    freebuff_model: 'openai/gpt-6-luna', decision_provider: 'chat', chat_timeout_ms: 75000,
    allow_live_5m_entries: true,
  }, null, 2));
  // Seed 10 long wins and 10 short losses so the live strategy for this run has
  // side weight short 0.25, avoid_sides ['short'] and round_100 weight 1.25.
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), btcCalls.map((c) => JSON.stringify(c)).join('\n') + '\n');

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
    armed: true, dry_run: false, paper_mode: false, engine_running: true,
    stop_requested: false, stop_source: null, stopped_reason: null, stopped_at: null,
    floor_hit: false, floor_hit_reason: null, floor_hit_at: null, live_flatten_request: null,
    day_key: Risk.tradingDayKey(now), live_day_key: Risk.tradingDayKey(now),
    day_start_equity: 1000, trades_today: 0,
    live_realized_pnl_usd: 0, live_day_realized_pnl_usd: 0, live_open_risk_usd: 0,
    live_intent: null, live_open_trade: null, live_pending_exit: null,
    last_heartbeat_at: nowIso, extension_connected: true,
    account_snapshot: {
      account_number: ACCTB, account_id: ACCTB_ID, account_type: 'Funded',
      equity: 1000, starting_equity: 1000, max_drawdown_limit: 990,
      open_positions: 0, snapshot_at: nowIso, snapshot_fresh: true, source: 'test 1002',
    },
    last_quote: { bid: 27598.5, ask: 27599.5, at: nowIso, at_ms: now, source: 'vest_page_ws' },
    liveA: {
      enabled: true, armed: true, auto_disarmed: false,
      baseline_equity_usd: 1056.62, floor_equity_usd: 1016.62, drawdown_stop_usd: 40,
      drawdown_hit: false, stopped_reason: null, stopped_at: null,
      account_snapshot: {
        account_number: ACCTA, account_id: ACCTA_ID, account_type: 'Funded',
        equity: 1056.44, starting_equity: 1040, max_drawdown_limit: 1000,
        open_positions: 0, positions_known: true, snapshot_at: nowIso,
        snapshot_fresh: true, source: 'test 1001',
      },
      open_trade: null, open_risk_usd: 0, intent: null, pending_exit: null, flatten_request: null,
      realized_pnl_usd: -0.19, trades_today: 2,
    },
  }));

  const port = 8100 + Math.floor(Math.random() * 300);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--require', preload, SERVER], {
    cwd: ROOT,
    env: {
      ...process.env, VEST_BOT_DATA: tmp, VEST_BOT_PORT: String(port),
      VEST_BOT_KLINES_URL: `http://127.0.0.1:${stubPort}/klines`, VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_CHAT_TIMEOUT_MS: '1500', VEST_BOT_MODEL_PROVIDER: '', VEST_BOT_PAPER_LOOP_TICK_MS: '2000',
    },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let logText = '';
  child.stdout.on('data', (d) => { logText += String(d); });
  child.stderr.on('data', (d) => { logText += String(d); });
  const getState = async () => { try { const r = await fetch(base + '/api/state'); if (r.status === 200) return await r.json(); } catch {} return null; };
  const readExecs = () => {
    const file = path.join(tmp, 'executions.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  };
  try {
    let st = null;
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(base + '/api/paper-calls');
        if (r.status === 200) {
          const j = await r.json();
          if ((j.calls || []).some((c) => c.loop === '5m_eval' && /^paper-eval-5m-/.test(c.paper_id || ''))) break;
        }
      } catch {}
      await sleep(150);
    }
    for (let i = 0; i < 30; i++) {
      const execs = readExecs();
      if (execs.some((e) => e.event === 'live_intent_created' && e.account_number === ACCTA)) break;
      await sleep(150);
    }
    const callsRes = await fetch(base + '/api/paper-calls');
    const calls = (await callsRes.json()).calls.filter((c) => c.loop === '5m_eval' && /^paper-eval-5m-/.test(c.paper_id || ''));
    eq(calls.length, 1, 'one 5m paper call recorded');
    const call = calls[0];
    eq(call.side, 'short', 'paper loop detected the short setup');
    eq(call.decision_action, 'take', 'paper loop took the short');
    eq(call.paper_action, 'take', 'short is a paper take with low side weight and avoid_sides');
    eq(call.learned_filter, undefined, 'no side filter skip on the short');
    ok(call.learned_side_note && call.learned_side_note.tag === 'learned_side_note', 'short side note recorded on the take');
    eq(call.strategy && call.strategy.side_weight, 0.25, 'call records short side weight 0.25');
    ok(/side block removed/.test(call.reason || ''), 'take reason notes the side block is removed');
    ok(/paper 5m side noted \(not skipped\)/.test(logText), 'server logs the side note clearly');
    const execs = readExecs();
    const intentRec = execs.find((e) => e.event === 'live_intent_created' && e.account_number === ACCTA && e.paper_call_id === call.paper_id);
    ok(intentRec, 'Account A live intent created from the short paper take: ' + logText.slice(-600));
    eq(intentRec.side, 'short', 'Account A intent side is short');
    eq(intentRec.account_id, ACCTA_ID, 'Account A intent has the Account A id');
    ok(intentRec.stop > intentRec.entry_ref && intentRec.target < intentRec.entry_ref, 'Account A short intent has stop above and target below entry');
    ok(/LIVE INTENT created \[Account A\][^\n]* short /.test(logText), 'server logs the Account A short intent');
    st = await getState();
    ok(st && st.live_accounts && st.live_accounts['1001'] && st.live_accounts['1001'].drawdown.baseline_equity_usd === 1056.62 && st.live_accounts['1001'].drawdown.floor_equity_usd === 1056.62, 'Account A baseline unchanged and floor = baseline (zero drawdown)');
    return n;
  } finally {
    try { child.kill(); } catch {}
    try { stub.close(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

run().then((n) => {
  console.log(`short-side-allowed.test.cjs: ${n} checks passed`);
}).catch((err) => {
  console.error('short-side-allowed.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
