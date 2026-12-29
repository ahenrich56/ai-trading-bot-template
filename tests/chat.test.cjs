/* Chat decision provider endpoint tests: valid, malformed, late, duplicate, timeout, long-poll. */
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
const START_BAL = 1000.483158;
const MDL = 990;
const EXPECTED_CAP = Math.min(10, Math.max(0, (START_BAL - MDL - 2) / 4));
const PORT = 5300 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-chat-test-'));
fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 1)]);
const PNG_URL = 'data:image/png;base64,' + PNG.toString('base64');
const IMAGES = ['15m', '5m', '1m'].map((timeframe) => ({ timeframe, dataUrl: PNG_URL }));

let serverLog = '';
const child = spawn(process.execPath, [SERVER], {
  cwd: ROOT,
  env: {
    ...process.env,
    VEST_BOT_DATA: tmp,
    VEST_BOT_PORT: String(PORT),
    VEST_BOT_KLINES_URL: 'http://127.0.0.1:1/klines',
    VEST_BOT_CHAT_TIMEOUT_MS: '1500',
    VEST_BOT_MODEL_PROVIDER: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
child.stdout.on('data', (d) => { serverLog += String(d); });
child.stderr.on('data', (d) => { serverLog += String(d); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await api('GET', '/api/health');
      if (r.status === 200 && r.data && r.data.ok) return;
    } catch {}
    await sleep(150);
  }
  throw new Error('server did not start:\n' + serverLog);
}

function makeAlert(id, closeMs) {
  const iso = new Date(closeMs).toISOString();
  return {
    id,
    test: true,
    test_note: 'chat endpoint test',
    level_type: 'round_100',
    level_label: 'Round 100 (chat test)',
    level_price: 26900,
    close_price: 26900,
    price: 26900,
    direction_hint: 'both',
    atr_14: 20,
    created_at: iso,
    created_at_ny: iso,
    candle_close_ny: iso,
    candle: { open: 26890, high: 26910, low: 26880, close: 26900, volume: 100, close_time: closeMs, close_time_iso: iso },
    session: { ny_date: '2026-12-17' },
    recent_1m_bars: [],
  };
}

async function postAlert(id, closeMs) {
  const r = await api('POST', '/api/alerts', { alert: makeAlert(id, closeMs), images: IMAGES });
  assert.equal(r.status, 200, 'POST /api/alerts: ' + JSON.stringify(r.data));
  assert.equal(r.data.ok, true);
  return r.data;
}

async function waitPending(id) {
  const r = await api('GET', '/api/pending-alert?wait=5000');
  assert.equal(r.status, 200);
  assert.ok(r.data.pending, 'expected pending alert; got ' + JSON.stringify(r.data));
  assert.equal(r.data.pending.alert_id, id);
  return r.data.pending;
}

async function waitDecision(id, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await api('GET', '/api/alerts?limit=30');
    if (r.status === 200 && r.data && Array.isArray(r.data.alerts)) {
      const a = r.data.alerts.find((x) => x.id === id);
      if (a && a.decision && a.decision.action) return a.decision;
    }
    await sleep(150);
  }
  throw new Error('decision did not appear for ' + id + '\n' + serverLog);
}

function journalEntry(id) {
  const lines = fs.readFileSync(path.join(tmp, 'journal.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const e = JSON.parse(lines[i]);
    if (e.id === id) return e;
  }
  return null;
}

const validTrade = JSON.stringify({
  action: 'trade', side: 'long', entry_type: 'market', entry: null,
  stop: 26850, target: 27050, lot: 0.0001, reason: 'chat test valid trade',
});
const validSkip = JSON.stringify({
  action: 'skip', side: 'long', entry_type: 'market', entry: null,
  stop: 0, target: 0, lot: 0, reason: 'chat test valid skip',
});

async function run() {
  await waitReady();
  const stamp = Date.now();

  // Unknown alert id rejected.
  const unknown = await api('POST', '/api/decision', { alert_id: 'unknown-' + stamp, raw: validSkip });
  assert.equal(unknown.status, 404, 'unknown alert id must be 404');

  // Long-poll blocks until an alert arrives.
  const pollPromise = api('GET', '/api/pending-alert?wait=5000');
  await sleep(350);
  const pollId = 'chat-poll-' + stamp;
  await postAlert(pollId, Date.now());
  const pollRes = await pollPromise;
  assert.equal(pollRes.status, 200);
  assert.ok(pollRes.data.pending, 'long-poll should return the pending alert');
  assert.equal(pollRes.data.pending.alert_id, pollId);
  assert.ok(pollRes.data.waited_ms >= 200, 'long-poll should have waited');
  const pollDecision = await api('POST', '/api/decision', { alert_id: pollId, raw: validSkip });
  assert.equal(pollDecision.status, 200);
  await waitDecision(pollId);

  // Valid decision: pending payload, accepted decision, duplicate rejected, journal source chat + raw reply.
  const validId = 'chat-valid-' + stamp;
  await postAlert(validId, Date.now());
  const pending = await waitPending(validId);
  assert.ok(pending.prompt_text && pending.prompt_text.length > 500, 'pending must include exact prompt text');
  assert.equal(pending.chart_paths.length, 3, 'pending must include 3 chart paths');
  assert.ok(pending.chart_paths.every((c) => c.exists === true), 'chart PNGs must exist');
  assert.ok(pending.account_context && typeof pending.account_context === 'object', 'pending must include account/risk context');
  assert.ok(pending.created_at && pending.expires_at, 'pending must include time window');
  assert.equal(pending.timeout_ms, 1500);

  const validRes = await api('POST', '/api/decision', { alert_id: validId, raw: validTrade });
  assert.equal(validRes.status, 200, JSON.stringify(validRes.data));
  assert.equal(validRes.data.decision.action, 'trade');
  assert.equal(validRes.data.decision.source, 'chat');
  assert.equal(validRes.data.decision.decided_by, 'chat');
  assert.equal(validRes.data.decision.raw_response, validTrade);
  assert.equal(validRes.data.decision.model.provider, 'chat');
  assert.equal(validRes.data.decision.validation.valid, true);

  const dup = await api('POST', '/api/decision', { alert_id: validId, raw: validSkip });
  assert.equal(dup.status, 409, 'duplicate decision must be 409');

  const validDec = await waitDecision(validId);
  assert.equal(validDec.source, 'chat');
  assert.equal(validDec.decided_by, 'chat');
  assert.equal(validDec.raw_response, validTrade);
  assert.ok(typeof validDec.duration_ms === 'number' && validDec.duration_ms >= 0);
  const validJournal = journalEntry(validId);
  assert.equal(validJournal.decision.source, 'chat');
  assert.equal(validJournal.decision.decided_by, 'chat');
  assert.equal(validJournal.decision.raw_response, validTrade);
  assert.equal(validJournal.decision.model.provider, 'chat');
  const afterValid = await api('GET', '/api/pending-alert?wait=0');
  assert.equal(afterValid.data.pending, null, 'pending must clear after decision');

  // Malformed decision: accepted as safety skip, raw reply logged.
  const malId = 'chat-malformed-' + stamp;
  await postAlert(malId, Date.now());
  await waitPending(malId);
  const malRaw = 'this is not json';
  const malRes = await api('POST', '/api/decision', { alert_id: malId, raw: malRaw });
  assert.equal(malRes.status, 200);
  assert.equal(malRes.data.decision.action, 'skip');
  assert.equal(malRes.data.decision.source, 'safety_skip');
  assert.equal(malRes.data.decision.validation.valid, false);
  assert.equal(malRes.data.decision.raw_response, malRaw);
  await waitDecision(malId);
  const malJournal = journalEntry(malId);
  assert.equal(malJournal.decision.source, 'safety_skip');
  assert.equal(malJournal.decision.raw_response, malRaw);
  assert.equal(malJournal.decision.model.provider, 'chat');

  // Late decision: valid JSON but alert candle is older than 90s -> safety skip.
  const lateId = 'chat-late-' + stamp;
  await postAlert(lateId, Date.now() - 120000);
  await waitPending(lateId);
  const lateRes = await api('POST', '/api/decision', { alert_id: lateId, raw: validSkip });
  assert.equal(lateRes.status, 200);
  assert.equal(lateRes.data.decision.action, 'skip');
  assert.equal(lateRes.data.decision.source, 'safety_skip');
  assert.equal(lateRes.data.decision.validation.late, true);
  await waitDecision(lateId);
  const lateJournal = journalEntry(lateId);
  assert.equal(lateJournal.decision.source, 'safety_skip');
  assert.equal(lateJournal.decision.validation.late, true);
  assert.match(lateJournal.decision.reason, /late/i);

  // Timeout: no decision within timeout -> safety skip; late POST rejected.
  const timeoutId = 'chat-timeout-' + stamp;
  await postAlert(timeoutId, Date.now());
  await waitPending(timeoutId);
  const timeoutDec = await waitDecision(timeoutId, 8000);
  assert.equal(timeoutDec.action, 'skip');
  assert.equal(timeoutDec.source, 'safety_skip');
  assert.match(timeoutDec.reason, /timeout/i);
  assert.equal(timeoutDec.model.provider, 'chat');
  const latePost = await api('POST', '/api/decision', { alert_id: timeoutId, raw: validSkip });
  assert.equal(latePost.status, 409, 'decision after timeout must be 409');
  const timeoutJournal = journalEntry(timeoutId);
  assert.equal(timeoutJournal.decision.source, 'safety_skip');
  assert.match(timeoutJournal.decision.reason, /timeout/i);

  // Stale-balance guard: saved/DOM fallback without a fresh Vest snapshot must not pass risk cap or quote checks.
  const acctPut = await api('PUT', '/api/accounts', { accounts: [{ id: 'acc-test-' + ACCT_NUM, number: ACCT_NUM, type: 'Funded', balance: START_BAL, startingBalance: 1000, source: 'vest', readAt: new Date().toISOString() }] });
  assert.equal(acctPut.status, 200, JSON.stringify(acctPut.data));
  const staleHb = await api('POST', '/api/heartbeat', {
    at: Date.now(), equity: START_BAL, maxDrawdownLimit: MDL, accountNumber: ACCT_NUM, accountId: ACCT_ID, accountType: 'Funded',
    openPositions: 0, engineRunning: false, powerOn: true, armed: false, dryRun: true, source: 'saved accounts + DOM (no Vest snapshot yet)',
  });
  assert.equal(staleHb.status, 200, JSON.stringify(staleHb.data));
  const staleState = await api('GET', '/api/state');
  assert.equal(staleState.data.risk.balance, null, 'stale saved balance must not be used');
  assert.equal(staleState.data.risk.max_drawdown_limit, null, 'stale saved floor must not be used');
  assert.equal(staleState.data.risk.risk_cap_valid, false, 'risk cap must be unavailable without fresh Vest snapshot');
  assert.equal(staleState.data.risk.account_snapshot_fresh, false);
  assert.ok(staleState.data.arming_requirements.missing.some((m) => /equity and starting value/i.test(m)), 'equity/starting must be missing without fresh snapshot');
  assert.ok(staleState.data.arming_requirements.missing.some((m) => /quote/i.test(m)), 'quote must be missing');
  const staleBaseline = await api('POST', '/api/day-baseline', { confirm_account: ACCT_NUM, source: 'stale_test' });
  assert.equal(staleBaseline.status, 409, 'baseline reset must require a fresh Vest snapshot');

  const freshVestAccounts = {
    received_at: new Date().toISOString(),
    captured_at: new Date().toISOString(),
    selected_account_number: ACCT_NUM,
    accounts: [{ id: ACCT_ID, number: ACCT_NUM, type: 'Funded', status: 'active', balance: START_BAL, starting_balance: 1000, max_drawdown_limit: MDL, active: true, snapshot_at: new Date().toISOString() }],
  };
  const freshHb = await api('POST', '/api/heartbeat', {
    at: Date.now(), accountSnapshotAt: new Date().toISOString(), equity: START_BAL, maxDrawdownLimit: MDL, accountNumber: ACCT_NUM, accountId: ACCT_ID, accountType: 'Funded',
    openPositions: 0, engineRunning: false, powerOn: true, armed: false, dryRun: true, source: 'Vest /v3/capital/accounts/active + /v3/accounts + DOM',
    vestAccounts: freshVestAccounts,
    quote: { bid: 27325.25, ask: 27326.75, at: new Date().toISOString(), source: 'vest_page_ws' },
  });
  assert.equal(freshHb.status, 200, JSON.stringify(freshHb.data));
  const freshState = await api('GET', '/api/state');
  assert.equal(freshState.data.risk.balance, START_BAL);
  assert.equal(freshState.data.risk.max_drawdown_limit, MDL);
  assert.equal(freshState.data.risk.risk_cap_valid, true);
  assert.ok(Math.abs(freshState.data.risk.per_trade_risk_cap_usd - EXPECTED_CAP) < 0.0001, 'risk cap should match min($10, (balance - floor - $2)/4) = $' + EXPECTED_CAP.toFixed(2));
  assert.equal(freshState.data.risk.account_snapshot_fresh, true);
  assert.equal(freshState.data.risk.quote_fresh, true);
  assert.ok(freshState.data.vest_accounts && freshState.data.vest_accounts.accounts && freshState.data.vest_accounts.accounts[0].number === ACCT_NUM, 'fresh Vest accounts must be exposed');
  assert.ok(!freshState.data.arming_requirements.missing.some((m) => /risk cap/i.test(m)), 'risk cap should pass with fresh snapshot');
  assert.ok(!freshState.data.arming_requirements.missing.some((m) => /quote/i.test(m)), 'quote should pass with fresh quote');

  // Day-stop baseline = new account starting equity from the fresh Vest account snapshot.
  const baselineRes = await api('POST', '/api/day-baseline', {
    confirm_account: ACCT_NUM,
    use_starting_balance: true,
    source: 'new_account_starting_equity',
    note: 'New account starting equity; day stop counts losses from this point only.',
  });
  assert.equal(baselineRes.status, 200, JSON.stringify(baselineRes.data));
  assert.equal(baselineRes.data.day_start_equity, 1000);
  assert.equal(baselineRes.data.day_stop_baseline.equity, 1000);
  assert.equal(baselineRes.data.day_stop_baseline.basis, 'starting_balance');
  assert.equal(baselineRes.data.day_stop_baseline.previous_day_start_equity, 1000);
  assert.ok(baselineRes.data.day_stop_baseline.at, 'baseline must have a timestamp');
  const afterBaseline = await api('GET', '/api/state');
  assert.equal(afterBaseline.data.risk.day_start_equity, 1000);
  assert.equal(afterBaseline.data.risk.day_stop_baseline.equity, 1000);
  assert.ok(Math.abs(afterBaseline.data.risk.day_loss_usd) < 1e-6, 'day loss must be $0 from the starting-equity baseline');
  assert.equal(afterBaseline.data.runtime.day_stop_baseline.equity, 1000);
  assert.ok(!afterBaseline.data.arming_requirements.missing.some((m) => /floor/i.test(m)), 'floor gate must pass above the $995 floor');
  const baselineJournalLines = fs.readFileSync(path.join(tmp, 'journal.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const baselineJournal = baselineJournalLines.find((e) => e.kind === 'day_baseline_set');
  assert.ok(baselineJournal, 'baseline must be recorded in the journal');
  assert.equal(baselineJournal.day_stop_baseline.equity, 1000);
  assert.equal(baselineJournal.day_stop_baseline.basis, 'starting_balance');

  // No day stop and no hard stop: a day loss above the $995 floor does NOT block.
  const lossHb = await api('POST', '/api/heartbeat', {
    at: Date.now(), accountSnapshotAt: new Date().toISOString(), equity: 998, maxDrawdownLimit: MDL, accountNumber: ACCT_NUM, accountId: ACCT_ID, accountType: 'Funded',
    openPositions: 0, engineRunning: false, powerOn: true, armed: false, dryRun: true, source: 'Vest /v3/capital/accounts/active + /v3/accounts + DOM',
    vestAccounts: freshVestAccounts,
    quote: { bid: 27325.25, ask: 27326.75, at: new Date().toISOString(), source: 'vest_page_ws' },
  });
  assert.equal(lossHb.status, 200, JSON.stringify(lossHb.data));
  const lossState = await api('GET', '/api/state');
  assert.ok(Math.abs(lossState.data.risk.day_loss_usd - 2) < 1e-6, 'day loss must be $2 below the new baseline');
  assert.ok(!lossState.data.arming_requirements.missing.some((m) => /day stop|hard stop/i.test(m)), 'no day stop and no hard stop block arming');
  assert.ok(!lossState.data.arming_requirements.missing.some((m) => /floor/i.test(m)), 'floor $995 still passes at $998');
  assert.equal(lossState.data.live.floor_hit, false, 'no floor hit above $995');
  // Only the $995 floor triggers: equity at the floor while flat disarms and blocks.
  const floorHb = await api('POST', '/api/heartbeat', {
    at: Date.now(), accountSnapshotAt: new Date().toISOString(), equity: 995, maxDrawdownLimit: MDL, accountNumber: ACCT_NUM, accountId: ACCT_ID, accountType: 'Funded',
    openPositions: 0, engineRunning: false, powerOn: true, armed: false, dryRun: true, source: 'Vest /v3/capital/accounts/active + /v3/accounts + DOM',
    vestAccounts: freshVestAccounts,
    quote: { bid: 27325.25, ask: 27326.75, at: new Date().toISOString(), source: 'vest_page_ws' },
  });
  assert.equal(floorHb.status, 200, JSON.stringify(floorHb.data));
  const floorState = await api('GET', '/api/state');
  assert.equal(floorState.data.live.floor_hit, true, 'floor hit recorded at $995');
  assert.match(floorState.data.live.floor_hit_reason, /floor|\$995/i, 'floor hit reason recorded');
  assert.ok(floorState.data.arming_requirements.missing.some((m) => /floor/i.test(m)), 'floor must block when equity is at $995');

  console.log('chat.test.cjs: 6 endpoint cases + stale/fresh snapshot guard + day baseline + floor-only stop passed');
}

run()
  .catch((err) => {
    console.error('chat.test.cjs FAILED:', err && err.stack ? err.stack : err);
    if (serverLog) console.error('--- server log ---\n' + serverLog);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { child.kill(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  });
