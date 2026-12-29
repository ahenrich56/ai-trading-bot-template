/*
 * Template seams test: broker adapter, AI providers (mock included), knowledge
 * seeding, placeholder account IDs and safe defaults. Offline, no key, no
 * network. Starts the template server on a free random port with a temp data
 * folder (never the default port during tests).
 * Run: node tests/template.test.cjs
 */
'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); n++; };

async function freePort() {
  return await new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

(async () => {
  // 1. Broker adapter registry + reference adapter.
  const Brokers = await import(pathToFileURL(path.join(ROOT, 'brokers', 'index.mjs')).href);
  const vest = Brokers.getBroker('vest');
  eq(vest.id, 'vest', 'registry resolves the Vest reference adapter');
  eq(Brokers.getBroker().id, 'vest', 'default broker is vest');
  eq(vest.klines.symbols.ndx, 'NDX-USD-PERP', 'adapter exposes the NDX kline symbol');
  eq(vest.klines.symbols.btc, 'BTC-PERP', 'adapter exposes the BTC kline symbol');
  eq(vest.execution.mode, 'browser-extension', 'adapter execution mode is the browser extension');
  ok(fs.existsSync(vest.execution.extensionManifest), 'adapter extension manifest exists');
  eq(vest.marketForPath('/trade/BTC-PERP'), 'btc', 'marketForPath maps the BTC page');
  eq(vest.marketForPath('/trade/NAS100-PERP'), 'ndx', 'marketForPath maps the NDX page');
  eq(vest.marketForSymbol('NDX-USD-PERP'), 'ndx', 'marketForSymbol maps NDX');
  ok(vest.klinesUrl({ symbol: 'BTC-PERP', interval: '5m', limit: 10 }).includes('symbol=BTC-PERP&interval=5m&limit=10'), 'klinesUrl builds a candle URL');
  ok(Brokers.listBrokers().some((b) => b.id === 'vest'), 'listBrokers lists vest');

  // 2. Extension points at the template default port.
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'manifest.json'), 'utf8'));
  ok(manifest.host_permissions.includes('http://127.0.0.1:5288/*'), 'manifest allows the template local server port');
  const bg = fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'background.js'), 'utf8');
  ok(bg.includes("SERVER_BASE = 'http://127.0.0.1:5288'"), 'background bridge uses the template port');
  const contentSrc = fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'content.js'), 'utf8');
  ok(contentSrc.includes("SERVER_BASE = 'http://127.0.0.1:5288'"), 'content script uses the template port');

  // 3. Account IDs are placeholders, not real IDs.
  ok(/^00000000-0000-4000-8000-000000001002$/.test(Risk.ACCOUNT_ID), 'secondary account id is a placeholder');
  ok(/^00000000-0000-4000-8000-000000001001$/.test(Risk.ACCOUNT_A_ID), 'primary account id is a placeholder');
  eq(vest.accounts.primary.id, Risk.ACCOUNT_A_ID, 'adapter and risk share the primary placeholder id');
  eq(vest.accounts.secondary.id, Risk.ACCOUNT_ID, 'adapter and risk share the secondary placeholder id');

  // 4. AI providers: mock needs no key; default provider is freebuff.
  const AI = await import(pathToFileURL(path.join(ROOT, 'ai', 'index.mjs')).href);
  const Model = await import(pathToFileURL(path.join(ROOT, 'lib', 'model.mjs')).href);
  eq(AI.getProviderConfig({}, {}).name, 'freebuff', 'default provider is freebuff');
  const mockCfg = AI.getProviderConfig({ VEST_BOT_MODEL_PROVIDER: 'mock' }, {});
  eq(mockCfg.name, 'mock', 'env forces the mock provider');
  eq(AI.getProviderConfig({}, { decision_provider: 'mock' }).name, 'mock', 'settings can select the mock provider');
  const mockRes = await AI.callModel({
    promptLog: { system_prompt: 's', user_prompt: 'u', chart_paths: [] },
    provider: mockCfg,
    env: {},
  });
  eq(mockRes.ok, true, 'mock provider returns ok without a key');
  eq(mockRes.model, 'mock-1', 'mock provider reports its model');
  const parsed = JSON.parse(mockRes.raw);
  eq(parsed.action, 'skip', 'mock default reply is a skip');
  const v = Risk.validateDecision(mockRes.raw, { referencePrice: 26900, alertTimeMs: Date.now(), nowMs: Date.now() });
  eq(v.valid, true, 'mock default reply passes strict validation: ' + JSON.stringify(v.errors));
  const mockFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vest-tpl-mock-')), 'reply.json');
  fs.writeFileSync(mockFile, JSON.stringify({ action: 'skip', side: 'short', entry_type: 'market', entry: null, stop: 27000, target: 26800, lot: 0, reason: 'file reply' }), 'utf8');
  const mockRes2 = await AI.callModel({
    promptLog: { system_prompt: 's', user_prompt: 'u', chart_paths: [] },
    provider: mockCfg,
    env: { VEST_BOT_MOCK_REPLY_FILE: mockFile },
  });
  eq(JSON.parse(mockRes2.raw).side, 'short', 'mock reply file is used when set');
  fs.rmSync(path.dirname(mockFile), { recursive: true, force: true });
  ok(typeof Model.runModelDecision === 'function' && typeof Model.buildPrompt === 'function', 'model.mjs keeps the decision layer API');
  ok(typeof Model.callFreebuff === 'function' && typeof Model.getProviderConfig === 'function', 'model.mjs re-exports provider helpers for compatibility');

  // 5. Knowledge folder is blank except EXAMPLE files; loader seeds from example.
  const kbFiles = fs.readdirSync(path.join(ROOT, 'knowledge'), { recursive: true }).map(String).filter((f) => !fs.statSync(path.join(ROOT, 'knowledge', f)).isDirectory());
  ok(kbFiles.length > 0 && kbFiles.every((f) => /EXAMPLE/i.test(f)), 'knowledge/ holds only EXAMPLE files: ' + kbFiles.join(', '));
  ok(fs.existsSync(path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md')), 'example rule file exists');
  const Mem = await import(pathToFileURL(path.join(ROOT, 'lib', 'memory.mjs')).href);
  const Graph = await import(pathToFileURL(path.join(ROOT, 'lib', 'graph.mjs')).href);
  const tmpRules = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-tpl-rules-'));
  const loadedRules = await Mem.loadRules(tmpRules);
  eq(loadedRules.ok, true, 'loadRules falls back to knowledge/rules.EXAMPLE.md when data/rules.md is missing');
  ok(/EXAMPLE Trading Rules/.test(loadedRules.text), 'fallback rules text is the example file');
  fs.rmSync(tmpRules, { recursive: true, force: true });
  const kn = Graph.loadKnowledgeNotes();
  eq(kn.notes.length, 0, 'no research knowledge notes by default');
  ok(/_comment/.test(fs.readFileSync(path.join(ROOT, 'knowledge', 'memory', 'EXAMPLE-daily-summary.json'), 'utf8')), 'example memory note is marked as example');

  // 6. Template server: fresh data folder, mock provider, paper mode, broker info.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-tpl-server-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let log = '';
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      VEST_BOT_DATA: tmp,
      VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_PORT: String(port),
      VEST_BOT_KLINES_URL: 'http://127.0.0.1:1/klines',
      VEST_BOT_MODEL_PROVIDER: 'mock',
      VEST_BOT_PAPER_LOOP_TICK_MS: '600000',
      VEST_BOT_MILESTONE_TICK_MS: '600000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', (d) => { log += String(d); });
  child.stderr.on('data', (d) => { log += String(d); });
  try {
    let state = null;
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(base + '/api/state');
        if (r.status === 200) { state = await r.json(); break; }
      } catch {}
      await sleep(150);
    }
    ok(state && state.ok !== false, 'template server starts on a free port:\n' + log);
    eq(state.broker.id, 'vest', 'state exposes the broker adapter id');
    eq(state.broker.execution_mode, 'browser-extension', 'state exposes the adapter execution mode');
    ok(state.knowledge_dir && fs.existsSync(state.knowledge_dir), 'state exposes the knowledge folder');
    eq(state.paper_mode, true, 'server starts in paper mode');
    eq(state.trading_armed, false, 'server starts not armed');
    eq(state.dry_run, true, 'server starts in dry run');
    eq(state.paper.loop !== undefined, true, 'paper loop state present');
    const seeded = path.join(tmp, 'rules.md');
    ok(fs.existsSync(seeded), 'first start seeds data/rules.md from knowledge/');
    ok(fs.readFileSync(seeded, 'utf8').includes('EXAMPLE Trading Rules'), 'seeded rules come from rules.EXAMPLE.md');
    const dash = await fetch(base + '/');
    eq(dash.status, 200, 'dashboard page serves');
    const dashHtml = await dash.text();
    ok(!/C:\\\\Users[\\\\/]|@gmail\./i.test(dashHtml), 'dashboard has no personal paths or email addresses');
    const mem = await fetch(base + '/memory');
    eq(mem.status, 200, 'memory page serves');
    ok(state.settings && state.settings.decision_provider === 'chat', 'saved default settings remain compatible');
    // Mock provider decision on a test alert (no key, no network).
    const png = 'data:image/png;base64,' + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 2)]).toString('base64');
    const nowMs = Date.now();
    const alert = {
      id: 'tpl-alert-1', test: true, level_type: 'round_100', level_label: 'Round 100', level_price: 26900,
      close_price: 26900, price: 26900, direction_hint: 'both', atr_14: 20,
      created_at: new Date(nowMs).toISOString(), created_at_ny: new Date(nowMs).toISOString(), candle_close_ny: new Date(nowMs).toISOString(),
      candle: { open: 26890, high: 26910, low: 26880, close: 26900, volume: 100, close_time: nowMs, close_time_iso: new Date(nowMs).toISOString() },
      session: { ny_date: '2026-12-22' }, recent_1m_bars: [],
    };
    const post = await fetch(base + '/api/alerts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alert, images: ['15m', '5m', '1m'].map((timeframe) => ({ timeframe, dataUrl: png })) }),
    });
    ok(post.status === 200 || post.status === 201, 'test alert accepted: HTTP ' + post.status);
    let journalText = '';
    for (let i = 0; i < 40; i++) {
      journalText = fs.existsSync(path.join(tmp, 'journal.jsonl')) ? fs.readFileSync(path.join(tmp, 'journal.jsonl'), 'utf8') : '';
      if (/"source":"model"|"source": "model"/.test(journalText) && /tpl-alert-1/.test(journalText)) break;
      await sleep(150);
    }
    const lines = journalText.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const entry = lines.find((e) => e.id === 'tpl-alert-1' || e.alert_id === 'tpl-alert-1');
    ok(entry && entry.decision, 'test alert logged a decision with the mock provider:\n' + journalText.slice(0, 800) + '\n--- server log ---\n' + log);
    eq(entry.decision.action, 'skip', 'mock decision is a safe skip');
    eq(entry.decision.model && entry.decision.model.provider, 'mock', 'decision records provider=mock');
  } finally {
    try { child.kill(); } catch {}
    await sleep(250);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n${n} template seam checks passed.`);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
