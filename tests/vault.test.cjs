/* Obsidian vault writer tests: notes created, frontmatter valid, wikilinks resolve, idempotent re-run/backfill. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const MDL = 1000;

function parseFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, 'note starts with YAML frontmatter');
  const data = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    assert.ok(i > 0, 'frontmatter line has key: ' + line);
    const key = line.slice(0, i).trim();
    const raw = line.slice(i + 1).trim();
    assert.equal(key in data, false, 'frontmatter key unique: ' + key);
    let val;
    if (raw === 'null') val = null;
    else if (raw === 'true') val = true;
    else if (raw === 'false') val = false;
    else if (/^-?\d+(\.\d+)?$/.test(raw)) val = Number(raw);
    else if (raw.startsWith('[')) val = JSON.parse(raw);
    else if (raw.startsWith('"')) val = JSON.parse(raw);
    else throw new Error('unexpected frontmatter value for ' + key + ': ' + raw);
    data[key] = val;
  }
  return data;
}

async function unitTests() {
  const Paper = await import('../lib/paper.mjs');
  const Graph = await import('../lib/graph.mjs');
  const Vault = await import('../lib/vault.mjs');
  let n = 0;
  const ok = (c, m) => { assert.ok(c, m); n++; };
  const eq = (a, b, m) => { assert.deepEqual(a, b, m); n++; };

  const runtime = { account_snapshot: { equity: 1051.79, max_drawdown_limit: MDL }, day_start_equity: 1040 };
  const baseMs = Date.parse('2026-12-17T18:30:10.000Z');
  const mkAlert = (id, type, ctx) => ({
    id, created_at: new Date(baseMs - 10000).toISOString(), symbol: 'NAS100-PERP', level_type: type,
    level_label: type === 'round_100' ? 'Round 100 (26900) touch' : 'FVG test', level_price: 26900, close_price: 26900,
    direction_hint: 'both', atr_14: 12, session: { ny_date: '2026-12-17' }, market_context: ctx,
  });
  const mkDecision = (atMs, o) => Object.assign({
    action: 'trade', side: 'long', entry_type: 'market', entry: null, stop: 26850, target: 26950, lot: 0.01,
    reason: 'unit test trade', source: 'chat', decided_by: 'chat', validation: { valid: true, errors: [], late: false },
    at: new Date(atMs).toISOString(), decided_at_ms: atMs,
  }, o);
  const quoteAt = (ms) => ({ bid: 26899.5, ask: 26900.5, at: new Date(ms).toISOString(), at_ms: ms, source: 'vest_page_ws' });

  // Trade 1: loss, wrong_regime.
  const t1d = baseMs;
  const t1 = Paper.makePaperCall({ entry: mkAlert('t1', 'round_100', { trend_5m: 'down', volatility: 'normal', session_ny: 'regular' }), decision: mkDecision(t1d), runtime, existingCalls: [], nowMs: t1d, quote: quoteAt(t1d) });
  const t1b = Math.ceil(t1d / 60000) * 60000;
  const t1s = Paper.scoreCall(t1, [{ t: t1b, o: 26900, h: 26905, l: 26840, c: 26860 }], t1d + 120000);
  // Trade 2: win, clean_follow_through, with a chat review.
  const t2d = baseMs + 60000;
  const t2 = Paper.makePaperCall({ entry: mkAlert('t2', 'fvg', { trend_5m: 'up', volatility: 'high', session_ny: 'regular' }), decision: mkDecision(t2d, { stop: 26870, target: 26930 }), runtime, existingCalls: [t1s], nowMs: t2d, quote: quoteAt(t2d) });
  const t2s = Paper.scoreCall(t2, [{ t: Math.ceil(t2d / 60000) * 60000, o: 26900, h: 26940, l: 26895, c: 26935 }], t2d + 120000);
  t2s.paper_id = 'paper-t2';
  t2s.chat_review = { at: new Date(t2d + 180000).toISOString(), reviewer: 'chat', note: 'Good hold above the level.\nWait for the retest next time.', tags: ['patience', 'good_entry'], source: 'chat' };
  // Trade 3: still open.
  const t3d = baseMs + 120000;
  const t3 = Paper.makePaperCall({ entry: mkAlert('t3', 'premarket_low', { trend_5m: 'flat', volatility: 'low', session_ny: 'overnight' }), decision: mkDecision(t3d), runtime, existingCalls: [t1s, t2s], nowMs: t3d, quote: quoteAt(t3d) });
  // Skip call (goes in day note, not a Trade note).
  const skip = Paper.makePaperCall({ entry: mkAlert('skip1', 'round_100', {}), decision: mkDecision(t1d, { action: 'skip', stop: 0, target: 0, lot: 0, reason: 'no setup on test bar' }), runtime, existingCalls: [], nowMs: t1d });
  const calls = [t1s, t2s, t3, skip];
  const graph = Graph.buildMemoryGraph(calls, Date.now());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-vault-unit-'));
  try {
    const v1 = await Vault.syncMemoryVault(tmp, calls, Date.now(), graph);
    const counts = v1.counts;
    eq(counts.Trades, 3, '3 trade notes (2 closed + 1 open)');
    eq(counts.Reviews, 1, '1 chat review note');
    eq(counts.Days, 1, '1 day note');
    ok(counts.Home === 1, 'Home note written');
    ok(counts.Setups >= 3, 'setup notes created');
    ok(counts.Conditions >= 3, 'condition notes created');
    ok(counts.Lessons >= 2, 'lesson notes created');
    ok(v1.created === v1.total, 'first run creates every note');
    for (const folder of ['Trades', 'Setups', 'Lessons', 'Conditions', 'Reviews', 'Days']) {
      ok(fs.existsSync(path.join(tmp, folder)) && fs.statSync(path.join(tmp, folder)).isDirectory(), folder + ' folder exists');
    }
    ok(fs.existsSync(path.join(tmp, 'Home.md')), 'Home.md exists');

    // Collect all notes + names + check file names Obsidian-safe.
    const allFiles = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.md')) allFiles.push(full);
      }
    })(tmp);
    eq(allFiles.length, v1.total, 'note file count matches writer stats');
    const basenames = new Set(allFiles.map((f) => path.basename(f, '.md')));
    eq(basenames.size, allFiles.length, 'every note name is unique');
    for (const f of allFiles) {
      const rel = path.relative(tmp, f).split(path.sep).join('/');
      const name = path.basename(f, '.md');
      ok(!/[<>:"/\\|?*#^\[\]]/.test(name), 'Obsidian-safe name: ' + rel);
      const text = fs.readFileSync(f, 'utf8');
      const fm = parseFrontmatter(text);
      ok(typeof fm.type === 'string' && fm.type.length > 0, 'frontmatter has type: ' + rel);
      ok(Array.isArray(fm.tags) && fm.tags.length >= 1, 'frontmatter has tags: ' + rel);
      ok(typeof text === 'string' && text.includes('\n# '), 'note has markdown heading: ' + rel);
    }

    // Trade note fields + links.
    const tradeDir = path.join(tmp, 'Trades');
    const tradeFiles = fs.readdirSync(tradeDir).filter((f) => f.endsWith('.md'));
    const t2File = tradeFiles.find((f) => fs.readFileSync(path.join(tradeDir, f), 'utf8').includes('trade_id: "paper-t2"'));
    ok(t2File, 'trade 2 note found by trade_id');
    const t2Text = fs.readFileSync(path.join(tradeDir, t2File), 'utf8');
    const t2fm = parseFrontmatter(t2Text);
    eq(t2fm.type, 'trade', 'trade note type');
    eq(t2fm.trade_id, 'paper-t2', 'trade id in frontmatter');
    eq(t2fm.setup, 'fvg', 'setup in frontmatter');
    eq(t2fm.result, 'win', 'result in frontmatter');
    eq(t2fm.r, 1, 'R in frontmatter');
    eq(t2fm.status, 'scored', 'status in frontmatter');
    ok(typeof t2fm.date === 'string' && /^2026-12-17$/.test(t2fm.date), 'date in frontmatter');
    ok(typeof t2fm.opened === 'string' && typeof t2fm.closed === 'string', 'opened/closed dates in frontmatter');
    ok(t2Text.includes('## Why it was taken') && t2Text.includes('## Snapshot') && t2Text.includes('## Outcome'), 'trade note has why/snapshot/outcome sections');
    ok(/MFE:/.test(t2Text) && /MAE:/.test(t2Text) && /exit reason: target/i.test(t2Text), 'trade note has MFE/MAE/exit');
    ok(/## Auto-review/.test(t2Text) && /clean_follow_through/.test(t2Text), 'trade note has auto-review tag');
    ok(/## Chat review/.test(t2Text) && /Good hold above the level/.test(t2Text), 'trade note includes chat review text');
    ok(t2Text.includes('[[Setup fvg]]'), 'trade links its setup');
    ok(/\[\[Condition 5m up high volatility\]\]/.test(t2Text), 'trade links its condition');
    ok(/\[\[Lesson clean_follow_through\]\]/.test(t2Text), 'trade links its auto-review lesson');
    ok(/\[\[Lesson patience\]\]/.test(t2Text), 'trade links its chat-review lesson');
    ok(t2Text.includes('[[Review '), 'trade links its review note');
    ok(t2Text.includes('[[Day 2026-12-17]]'), 'trade links its day note');
    const openText = fs.readdirSync(tradeDir).map((f) => fs.readFileSync(path.join(tradeDir, f), 'utf8')).find((x) => x.includes('trade_id: "paper-t3"'));
    ok(openText && /result: "open"/.test(openText) && /## Snapshot/.test(openText), 'open trade gets a note with snapshot');
    ok(fs.readdirSync(tradeDir).every((f) => !fs.readFileSync(path.join(tradeDir, f), 'utf8').includes('skip1')), 'skip call does not become a trade note');

    // Lesson note links the trades it came from.
    const lessonFile = fs.readdirSync(path.join(tmp, 'Lessons')).find((f) => f === 'Lesson clean_follow_through.md');
    ok(lessonFile, 'lesson note for clean_follow_through exists');
    const lessonText = fs.readFileSync(path.join(tmp, 'Lessons', lessonFile), 'utf8');
    ok(lessonText.includes('[[' + path.basename(t2File, '.md') + ']]'), 'lesson links the trade it came from');
    ok(/^occurrences: 1$/m.test(lessonText) && /^type: "lesson"$/m.test(lessonText), 'lesson frontmatter has occurrences/type');
    const lessonPatience = fs.readFileSync(path.join(tmp, 'Lessons', 'Lesson patience.md'), 'utf8');
    ok(lessonPatience.includes('[[' + path.basename(t2File, '.md') + ']]') && lessonPatience.includes('Good hold above the level'), 'chat review tag lesson links trade + source note');

    // Review note links trade; day note links trades and lists calls incl. skip.
    const reviewFile = fs.readdirSync(path.join(tmp, 'Reviews'))[0];
    const reviewText = fs.readFileSync(path.join(tmp, 'Reviews', reviewFile), 'utf8');
    ok(reviewText.includes('[[' + path.basename(t2File, '.md') + ']]') && /Wait for the retest next time/.test(reviewText), 'review note links trade and stores text');
    const dayText = fs.readFileSync(path.join(tmp, 'Days', 'Day 2026-12-17.md'), 'utf8');
    ok(dayText.includes('[[' + path.basename(t2File, '.md') + '|') && dayText.includes('no setup on test bar') && /alert|chat/.test(dayText), 'day note links trades and lists every call');
    ok(parseFrontmatter(dayText).type === 'day' && parseFrontmatter(dayText).calls === 4 && parseFrontmatter(dayText).closed === 2, 'day frontmatter counts calls and closed trades');
    const homeText = fs.readFileSync(path.join(tmp, 'Home.md'), 'utf8');
    ok(parseFrontmatter(homeText).type === 'home' && homeText.includes('[[Setup fvg]]') && homeText.includes('[[Lesson clean_follow_through]]') && homeText.includes('[[Day 2026-12-17|'), 'Home indexes setups, lessons and days');

    // Every wikilink resolves to a real note name.
    let links = 0;
    for (const f of allFiles) {
      const text = fs.readFileSync(f, 'utf8');
      const re = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
      let m;
      while ((m = re.exec(text))) {
        const target = m[1].trim();
        ok(basenames.has(target), 'wikilink resolves: ' + target + ' in ' + path.basename(f));
        links++;
      }
    }
    ok(links > 20, 'vault has wikilinks (' + links + ')');

    // Idempotent re-run: nothing created or updated, no duplicates.
    const v2 = await Vault.syncMemoryVault(tmp, calls, Date.now(), graph);
    eq(v2.created, 0, 're-run creates nothing');
    eq(v2.updated, 0, 're-run updates nothing');
    eq(v2.unchanged, v2.total, 're-run leaves every note unchanged');
    eq(fs.readdirSync(path.join(tmp, 'Trades')).length, counts.Trades, 'no duplicate trade notes on re-run');
    eq(fs.readdirSync(path.join(tmp, 'Lessons')).length, counts.Lessons, 'no duplicate lesson notes on re-run');
    eq(fs.readdirSync(path.join(tmp, 'Days')).length, counts.Days, 'no duplicate day notes on re-run');

    // Backfill idempotent after an update (chat review changed -> same notes updated in place).
    const calls2 = calls.map((c) => c === t2s ? Object.assign({}, t2s, { chat_review: Object.assign({}, t2s.chat_review, { note: 'Updated chat review text.' }) }) : c);
    const g2 = Graph.buildMemoryGraph(calls2, Date.now());
    const b1 = await Vault.backfillVault(tmp, calls2, g2, Date.now());
    eq(b1.total, v1.total, 'backfill keeps the same note count');
    eq(b1.created, 0, 'backfill creates no new notes after update');
    ok(b1.updated >= 1, 'backfill updates changed notes');
    eq(fs.readdirSync(path.join(tmp, 'Trades')).length, counts.Trades, 'backfill adds no duplicate trade notes');
    const t2Text2 = fs.readFileSync(path.join(tradeDir, t2File), 'utf8');
    ok(t2Text2.includes('Updated chat review text.') && !t2Text2.includes('Good hold above the level'), 'backfill updates trade note in place');
    const b2 = await Vault.backfillVault(tmp, calls2, g2, Date.now());
    eq(b2.created, 0, 'second backfill creates nothing');
    eq(b2.updated, 0, 'second backfill updates nothing');
    eq(b2.unchanged, b2.total, 'second backfill is fully idempotent');
    const back = await Vault.vaultNoteCounts(tmp);
    ok(back.exists && back.total === b2.total && back.counts.Trades === 3, 'vaultNoteCounts scans notes on disk');

    // Default vault root resolution.
    const prevVault = process.env.VEST_BOT_VAULT, prevData = process.env.VEST_BOT_DATA;
    try {
      delete process.env.VEST_BOT_VAULT; delete process.env.VEST_BOT_DATA;
      const def = Vault.defaultVaultRoot();
      ok(/VestBotVault$/.test(def), 'default vault root ends with VestBotVault');
      process.env.VEST_BOT_DATA = tmp;
      eq(Vault.defaultVaultRoot(), path.join(tmp, 'vault'), 'test data dir gets isolated vault');
      process.env.VEST_BOT_VAULT = path.join(tmp, 'custom');
      eq(Vault.defaultVaultRoot(), path.join(tmp, 'custom'), 'VEST_BOT_VAULT overrides');
    } finally {
      if (prevVault === undefined) delete process.env.VEST_BOT_VAULT; else process.env.VEST_BOT_VAULT = prevVault;
      if (prevData === undefined) delete process.env.VEST_BOT_DATA; else process.env.VEST_BOT_DATA = prevData;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return n;
}

/* Per-instrument vault scoping + categories/instruments notes. */
async function scopedTests() {
  const assert = require('node:assert/strict');
  const Paper = await import('../lib/paper.mjs');
  const Graph = await import('../lib/graph.mjs');
  const Vault = await import('../lib/vault.mjs');
  let n = 0;
  const ok = (c, m) => { assert.ok(c, m); n++; };
  const eq = (a, b, m) => { assert.deepEqual(a, b, m); n++; };
  const mk = (inst, i, outcome, tag) => {
    const btc = inst === 'btc';
    const sym = btc ? 'BTC-PERP' : 'NDX-USD-PERP';
    const ms = Date.parse('2026-12-19T00:00:00Z') + i * 300000;
    return {
      paper_id: 'paper-' + inst + '-' + i,
      alert_id: inst + '-' + i,
      instrument: inst,
      symbol: sym,
      data_symbol: sym,
      mode: 'paper',
      decision_action: 'take',
      paper_action: 'take',
      side: 'long',
      entry: btc ? 47000 : 27000,
      stop: btc ? 46800 : 26950,
      target: btc ? 47300 : 27075,
      planned_r: 1.5,
      score_status: 'scored',
      outcome,
      r_multiple: outcome === 'win' ? 1.5 : -1,
      decision_at: new Date(ms).toISOString(),
      decision_at_ms: ms,
      day_key: '2026-12-19',
      review: { source: 'auto_review', failure_tag: tag, failure_label: tag, summary: tag + ' on ' + inst, what_to_do_better: ['better ' + inst], tags: [tag, 'round_100'] },
      snapshot: { instrument: inst, symbol: sym, setup: { type: 'round_100', label: 'Round 100 touch' }, market_context: { trend_5m: 'up', volatility: 'normal', session_ny: btc ? 'crypto_24_7' : 'regular' }, levels: { entry_type: 'market' }, setup_detail: 'test' },
      alert: { level_type: 'round_100', level_label: 'Round 100 (47000)', level_price: btc ? 47000 : 27000 },
      result: { exit_reason: outcome === 'win' ? 'target' : 'stop', exit_price: btc ? 47300 : 27075, exit_at: new Date(ms + 60000).toISOString(), closed_at_ms: ms + 60000, mfe_r: 1.5, mae_r: 0.4, mfe_points: 100, mae_points: 30 },
    };
  };
  const calls = [mk('ndx', 1, 'win', 'clean_follow_through'), mk('btc', 1, 'win', 'clean_follow_through'), mk('btc', 2, 'loss', 'wrong_regime')];
  const graph = Graph.buildMemoryGraph(calls, Date.now());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-vault-scoped-'));
  try {
    const v = await Vault.syncMemoryVault(tmp, calls, Date.now(), graph);
    ok(v.counts.Instruments === 2, 'one note per instrument (NDX + BTC)');
    ok(v.counts.Categories >= 6, 'category/sub-category notes written');
    const all = [];
    (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name.endsWith('.md')) all.push(f); } })(tmp);
    const names = new Set(all.map((f) => path.basename(f, '.md')));
    eq(names.size, all.length, 'every vault note name is unique across instruments');
    ok(names.has('Lesson clean_follow_through') && names.has('Lesson clean_follow_through BTC-PERP'), 'NDX and BTC have separate lesson notes for the same tag');
    ok(names.has('Instrument BTC-PERP') && names.has('Instrument NAS100-PERP'), 'instrument notes exist');
    ok(names.has('Category Lessons') && names.has('Category Setups') && names.has('Category Instruments'), 'category notes exist');
    ok([...names].some((x) => /^Subcategory lessons BTC-PERP/.test(x)), 'BTC lesson sub-category note exists');
    const btcLesson = fs.readFileSync(path.join(tmp, 'Lessons', 'Lesson clean_follow_through BTC-PERP.md'), 'utf8');
    ok(/instrument: "btc"/.test(btcLesson) && /BTC-PERP/.test(btcLesson) && !/paper-ndx-1/.test(btcLesson), 'BTC lesson note only lists BTC trades');
    const ndxLesson = fs.readFileSync(path.join(tmp, 'Lessons', 'Lesson clean_follow_through.md'), 'utf8');
    ok(/instrument: "ndx"/.test(ndxLesson) && !/paper-btc-/.test(ndxLesson), 'NDX lesson note only lists NDX trades');
    const instNote = fs.readFileSync(path.join(tmp, 'Instruments', 'Instrument BTC-PERP.md'), 'utf8');
    ok(/Learned settings/.test(instNote) && /default/.test(instNote), 'instrument note shows learned settings with derived/default labels');
    let broken = 0;
    for (const f of all) {
      const txt = fs.readFileSync(f, 'utf8');
      const re = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
      let m;
      while ((m = re.exec(txt))) if (!names.has(m[1].trim())) broken++;
    }
    eq(broken, 0, 'all wikilinks resolve with scoped instrument/category notes');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return n;
}

(async () => {
  const u = await unitTests();
  const s = await scopedTests();
  console.log(`vault.test.cjs: ${u + s} vault writer checks passed`);
})().catch((err) => {
  console.error('vault.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
