/*
 * Live 5m entry pause tests (2026-12-22):
 * 1. With settings allow_live_5m_entries=false, the 5m paper loop still
 *    records its paper call, but both Account B and Account A live intents
 *    are blocked with reason "5m entry engine failed validation".
 * 2. The pause is recorded in the journal and in /api/state.
 * 3. Both accounts keep their enabled/armed state, floors and baselines.
 * 4. Flipping allow_live_5m_entries back to true clears the pause in state;
 *    flipping it to false sets it again, without changing floors/baselines.
 * Run: node tests/live-pause.test.cjs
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
const ACCTB = Risk.ACCOUNT_NUMBER;
const ACCTB_ID = Risk.ACCOUNT_ID;
const ACCTA = Risk.ACCOUNT_A_NUMBER;
const ACCTA_ID = Risk.ACCOUNT_A_ID;
const PAUSE_REASON = '5m entry engine failed validation';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  // Fixed clock: Thu 2026-12-17 13:32 ET, NDX market open -> NDX branch.
  const FIXED_NOW = Date.parse('2026-12-17T18:32:10Z');
  Date.now = function () { return FIXED_NOW; };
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
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: lastBar5m(27597, 27604, 27596, 27602) }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-live-pause-test-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const preload = path.join(tmp, 'fixed-clock.cjs');
  fs.writeFileSync(preload, 'const fixed = ' + FIXED_NOW + '; Date.now = function () { return fixed; };\n');
  fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({
    fvg_atr_multiple: 0.5, active_release_bars: 3, rearm_bars: 5,
    freebuff_model: 'openai/gpt-6-luna', decision_provider: 'chat', chat_timeout_ms: 75000,
    allow_live_5m_entries: false,
  }, null, 2));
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
    last_quote: { bid: 27602.5, ask: 27603.5, at: nowIso, at_ms: now, source: 'vest_page_ws' },
    liveA: {
      enabled: true, armed: true, auto_disarmed: false,
      baseline_equity_usd: 1056.62, floor_equity_usd: 1056.62, drawdown_stop_usd: 0,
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

  const port = 7900 + Math.floor(Math.random() * 200);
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
  const readExecs = () => {
    const file = path.join(tmp, 'executions.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  };

  let n = 0;
  try {
    let st = null;
    for (let i = 0; i < 100; i++) {
      try {
        const r = await api('GET', '/api/state');
        if (r.status === 200) st = r.data;
        if (st && st.paper && Array.isArray(st.paper.calls) && st.paper.calls.some((c) => c.loop === '5m_eval')) break;
      } catch {}
      await sleep(150);
    }
    assert.ok(st && st.ok, 'test server is up: ' + logText.slice(-400)); n++;
    // The 5m paper call must still be recorded while live entries are paused.
    const calls = st.paper.calls.filter((c) => c.loop === '5m_eval');
    assert.equal(calls.length, 1, '5m paper call still written while live entries are paused'); n++;
    const ledgerFile = path.join(tmp, 'paper-calls.jsonl');
    assert.ok(fs.existsSync(ledgerFile), 'paper-calls.jsonl still written'); n++;
    const ledgerLines = fs.readFileSync(ledgerFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.ok(ledgerLines.length >= 1, 'paper ledger has the recorded call'); n++;
    assert.equal(st.paper.loop.enabled, true, 'paper 5m loop still enabled'); n++;
    assert.equal(st.paper.r1.strategy_name, 'r1_sweep', 'R1 paper strategy still exposed'); n++;
    assert.equal(st.paper.r1.mode, 'paper_only', 'R1 paper stays paper only'); n++;
    assert.equal(st.paper.r1.live_order_path, false, 'R1 has no live order path'); n++;

    // Pause is recorded in /api/state with the exact reason.
    assert.equal(st.live_entries_paused, true, '/api/state live_entries_paused true'); n++;
    assert.equal(st.live_entries_pause_reason, PAUSE_REASON, '/api/state exact pause reason'); n++;
    assert.equal(st.allow_live_5m_entries, false, 'allow_live_5m_entries false in state'); n++;
    assert.equal(st.settings.allow_live_5m_entries, false, 'flag visible in settings'); n++;
    assert.equal(st.live_entries_pause.flag, 'allow_live_5m_entries', 'state names the flag'); n++;
    assert.equal(st.live_entries_pause.flag_file, 'data/settings.json', 'state names the flag file'); n++;
    assert.deepEqual(st.live_entries_pause.applies_to_accounts, ['1002', '1001'], 'pause applies to both accounts'); n++;

    // Pause is recorded in the journal with the exact reason.
    const pauseEntries = st.alerts.filter((a) => a.kind === 'live_entries_paused');
    assert.equal(pauseEntries.length, 1, 'one live_entries_paused journal entry'); n++;
    assert.equal(pauseEntries[0].reason, PAUSE_REASON, 'journal entry exact pause reason'); n++;
    assert.equal(pauseEntries[0].flag, 'allow_live_5m_entries', 'journal entry names the flag'); n++;
    assert.equal(pauseEntries[0].flag_file, 'data/settings.json', 'journal entry names the flag file'); n++;

    // No new live intents for either account; both takes log a live_skip with the pause reason.
    const execs = readExecs();
    assert.equal(execs.filter((e) => e.event === 'live_intent_created').length, 0, 'no live_intent_created while paused'); n++;
    const skipsB = execs.filter((e) => e.event === 'live_skip' && String(e.account_number) === ACCTB);
    const skipsA = execs.filter((e) => e.event === 'live_skip' && String(e.account_number) === ACCTA);
    assert.equal(skipsB.length, 1, 'Account B live entry blocked and logged'); n++;
    assert.equal(skipsA.length, 1, 'Account A live entry blocked and logged'); n++;
    assert.equal(skipsB[0].reason, PAUSE_REASON, 'Account B skip reason is the pause reason'); n++;
    assert.equal(skipsA[0].reason, PAUSE_REASON, 'Account A skip reason is the pause reason'); n++;
    assert.equal(st.live.intent, null, 'no Account B live intent in state'); n++;
    assert.equal(st.live_accounts['1001'].intent, null, 'no Account A live intent in state'); n++;
    assert.equal(st.runtime.live_intent, null, 'runtime has no Account B intent'); n++;
    assert.equal(st.runtime.liveA.intent, null, 'runtime has no Account A intent'); n++;

    // Both accounts remain enabled/armed on their own unchanged floors/baselines.
    assert.equal(st.live_accounts_armed['1002'], true, 'Account B stays armed/enabled'); n++;
    assert.equal(st.live_accounts['1002'].armed, true); n++;
    assert.equal(st.live_accounts['1002'].floor_hit, false); n++;
    assert.equal(st.live_accounts['1002'].limits.equity_floor_usd, 995, 'Account B floor unchanged at $995'); n++;
    assert.equal(st.live_accounts['1002'].account.starting_equity_usd, 1000, 'Account B baseline unchanged at $1000'); n++;
    assert.equal(st.live_accounts['1001'].enabled, true, 'Account A stays enabled'); n++;
    assert.equal(st.live_accounts['1001'].armed, true, 'Account A stays armed'); n++;
    assert.equal(st.live_accounts['1001'].drawdown.baseline_equity_usd, 1056.62, 'Account A baseline unchanged'); n++;
    assert.equal(st.live_accounts['1001'].drawdown.floor_equity_usd, 1056.62, 'Account A stored floor = baseline (zero drawdown)'); n++;
    assert.equal(st.runtime.live_open_trade, null, 'Account B still flat'); n++;
    assert.equal(st.runtime.liveA.open_trade, null, 'Account A still flat'); n++;

    // Flipping the single flag true clears the pause in state.
    const putOn = await api('PUT', '/api/settings', { settings: { allow_live_5m_entries: true } });
    assert.equal(putOn.status, 200, JSON.stringify(putOn.data).slice(0, 300)); n++;
    assert.equal(putOn.data.settings.allow_live_5m_entries, true, 'single flag switched on'); n++;
    let stOn = (await api('GET', '/api/state')).data;
    assert.equal(stOn.live_entries_paused, false, 'state paused false after flag true'); n++;
    assert.equal(stOn.live_entries_pause_reason, null, 'state pause reason null after flag true'); n++;
    assert.equal(stOn.allow_live_5m_entries, true); n++;
    assert.equal(stOn.live_accounts['1001'].drawdown.baseline_equity_usd, 1056.62, 'Account A baseline still unchanged'); n++;
    assert.equal(stOn.live_accounts['1001'].drawdown.floor_equity_usd, 1056.62, 'Account A stored floor = baseline still unchanged'); n++;
    assert.equal(stOn.live_accounts['1002'].limits.equity_floor_usd, 995, 'Account B floor still unchanged'); n++;

    // Flipping it false again sets the pause again and does not duplicate the active journal entry.
    const putOff = await api('PUT', '/api/settings', { settings: { allow_live_5m_entries: false } });
    assert.equal(putOff.status, 200, JSON.stringify(putOff.data).slice(0, 300)); n++;
    assert.equal(putOff.data.settings.allow_live_5m_entries, false); n++;
    const stOff = (await api('GET', '/api/state')).data;
    assert.equal(stOff.live_entries_paused, true, 'state paused true after flag false'); n++;
    assert.equal(stOff.live_entries_pause_reason, PAUSE_REASON, 'state exact reason after flag false'); n++;
    assert.equal(stOff.alerts.filter((a) => a.kind === 'live_entries_paused').length, 1, 'pause journal entry not duplicated'); n++;
    assert.equal(stOff.live_accounts['1001'].enabled, true); n++;
    assert.equal(stOff.live_accounts['1001'].drawdown.baseline_equity_usd, 1056.62); n++;
    assert.equal(stOff.live_accounts['1001'].drawdown.floor_equity_usd, 1056.62); n++;
    assert.equal(stOff.live_accounts['1002'].limits.equity_floor_usd, 995); n++;

    console.log(`PASS live 5m entry pause: ${n} checks (paper 5m + R1 still running, no live intents, accounts/floors unchanged)`);
  } finally {
    try { child.kill(); } catch {}
    try { stub.close(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

run().catch((err) => {
  console.error('live-pause.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
