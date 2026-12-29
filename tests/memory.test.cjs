/* Memory graph + trading-memory dashboard tests: graph builder, search, API endpoints, /memory page. */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.mjs');
const RULES = path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const ACCT_NUM = Risk.ACCOUNT_NUMBER;
const ACCT_ID = Risk.ACCOUNT_ID;
const MDL = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function unitTests() {
  const Paper = await import('../lib/paper.mjs');
  const Graph = await import('../lib/graph.mjs');
  let n = 0;
  const ok = (c, m) => { assert.ok(c, m); n++; };
  const eq = (a, b, m) => { assert.deepEqual(a, b, m); n++; };

  const runtime = { account_snapshot: { equity: 1051.79, max_drawdown_limit: MDL }, day_start_equity: 1040 };
  const baseMs = Date.parse('2026-12-17T18:30:10.000Z');
  const mkAlert = (id, type, close, ctx) => ({
    id, created_at: new Date(baseMs - 10000).toISOString(), symbol: 'NAS100-PERP', level_type: type,
    level_label: type === 'round_100' ? 'Round 100 (26900) touch' : 'FVG test', level_price: 26900, close_price: close,
    direction_hint: 'both', atr_14: 12, session: { ny_date: '2026-12-17' }, market_context: ctx,
  });
  const mkDecision = (atMs, o) => Object.assign({
    action: 'trade', side: 'long', entry_type: 'market', entry: null, stop: 26850, target: 26950, lot: 0.01,
    reason: 'unit test trade', source: 'chat', decided_by: 'chat', validation: { valid: true, errors: [], late: false },
    at: new Date(atMs).toISOString(), decided_at_ms: atMs,
  }, o);
  const quoteAt = (ms) => ({ bid: 26899.5, ask: 26900.5, at: new Date(ms).toISOString(), at_ms: ms, source: 'vest_page_ws' });

  // Trade 1: round_100 long, 5m trend down -> stopped -> wrong_regime.
  const t1d = baseMs;
  const t1 = Paper.makePaperCall({ entry: mkAlert('t1', 'round_100', 26900, { trend_5m: 'down', volatility: 'normal', session_ny: 'regular' }), decision: mkDecision(t1d), runtime, existingCalls: [], nowMs: t1d, quote: quoteAt(t1d) });
  const t1b = Math.ceil(t1d / 60000) * 60000;
  const t1s = Paper.scoreCall(t1, [{ t: t1b, o: 26900, h: 26905, l: 26840, c: 26860 }], t1d + 120000);
  eq(t1s.outcome, 'loss', 'trade 1 loss scored');
  eq(t1s.review.failure_tag, 'wrong_regime', 'trade 1 auto-review tag wrong_regime');

  // Trade 2: same setup + same failure (concurrent, within the same minute).
  const t2d = baseMs + 30000;
  const t2 = Paper.makePaperCall({ entry: mkAlert('t2', 'round_100', 26900, { trend_5m: 'down', volatility: 'normal', session_ny: 'regular' }), decision: mkDecision(t2d), runtime, existingCalls: [t1], nowMs: t2d, quote: quoteAt(t2d) });
  const t2s = Paper.scoreCall(t2, [{ t: t1b, o: 26900, h: 26905, l: 26840, c: 26860 }], t2d + 120000);
  eq(t2s.paper_action, 'take', 'concurrent trade 2 allowed');
  eq(t2s.review.failure_tag, 'wrong_regime', 'trade 2 same failure tag');

  // Trade 3: fvg long, uptrend -> win -> clean_follow_through.
  const t3d = baseMs + 60000;
  const t3 = Paper.makePaperCall({ entry: mkAlert('t3', 'fvg', 26900, { trend_5m: 'up', volatility: 'high', session_ny: 'regular' }), decision: mkDecision(t3d, { stop: 26870, target: 26930 }), runtime, existingCalls: [t1, t2], nowMs: t3d, quote: quoteAt(t3d) });
  const t3s = Paper.scoreCall(t3, [{ t: Math.ceil(t3d / 60000) * 60000, o: 26900, h: 26940, l: 26895, c: 26935 }], t3d + 120000);
  eq(t3s.outcome, 'win', 'trade 3 win scored');
  eq(t3s.review.failure_tag, 'clean_follow_through', 'trade 3 auto-review tag clean_follow_through');

  // Trade 4: open pending trade.
  const t4d = baseMs + 120000;
  const t4 = Paper.makePaperCall({ entry: mkAlert('t4', 'premarket_low', 26900, { trend_5m: 'flat', volatility: 'low', session_ny: 'overnight' }), decision: mkDecision(t4d), runtime, existingCalls: [t1, t2, t3], nowMs: t4d, quote: quoteAt(t4d) });

  // A skip call must not become a trade node.
  const skip = Paper.makePaperCall({ entry: mkAlert('skip1', 'round_100', 26900, {}), decision: mkDecision(t1d, { action: 'skip', stop: 0, target: 0, lot: 0, reason: 'no setup' }), runtime, existingCalls: [], nowMs: t1d });

  const calls = [t1s, t2s, t3s, t4, skip];
  const graph = Graph.buildMemoryGraph(calls, Date.now());
  eq(graph.schema, 'vest-bot-memory-graph-v1', 'graph schema');
  eq(graph.stats.trades, 4, 'graph has 4 trade nodes (skip excluded)');
  eq(graph.stats.closed_trades, 3, '3 closed trades');
  eq(graph.stats.open_trades, 1, '1 open trade');
  eq(graph.stats.wins, 1, '1 win');
  eq(graph.stats.losses, 2, '2 losses');
  const byType = (t) => graph.nodes.filter((x) => x.type === t);
  eq(byType('trade').length, 4, 'trade nodes');
  eq(byType('setup').length, 3, 'setup nodes (round_100, fvg, premarket_low)');
  eq(byType('regime').length, 3, 'regime nodes (down/normal, up/high, flat/low)');
  ok(byType('lesson').length >= 2, 'lesson nodes created');
  const edgeTypes = new Set(graph.edges.map((e) => e.type));
  ok(edgeTypes.has('same_setup'), 'edges: same_setup');
  ok(edgeTypes.has('same_regime'), 'edges: same_regime');
  ok(edgeTypes.has('lesson_from_trade'), 'edges: lesson_from_trade');
  ok(edgeTypes.has('same_failure'), 'edges: same_failure between trades with the same failure');
  const tradeNode = graph.nodes.find((x) => x.paper_id === 'paper-t3');
  ok(tradeNode && tradeNode.snapshot && tradeNode.snapshot.setup.type === 'fvg', 'trade node stores snapshot');
  ok(tradeNode.review && tradeNode.review.source === 'auto_review' && tradeNode.review.summary, 'trade node stores auto-review');
  ok(tradeNode.result && tradeNode.result.exit_reason === 'target' && tradeNode.result.mfe_r > 0, 'trade node stores result/MFE');
  const wrongLesson = graph.lessons.find((l) => l.tag === 'wrong_regime');
  ok(wrongLesson && wrongLesson.occurrences === 2, 'lesson wrong_regime aggregates 2 trades');
  ok(wrongLesson.what_to_do_better.length >= 1, 'lesson has what-to-do-better text');
  eq(wrongLesson.tradeIds.length, 2, 'lesson links the 2 trades');
  const sfEdges = graph.edges.filter((e) => e.type === 'same_failure' && /wrong_regime/.test(e.label));
  eq(sfEdges.length, 1, 'one same_failure edge between the 2 wrong_regime trades');

  // Search.
  const s1 = Graph.searchMemoryGraph(graph, 'wrong_regime');
  ok(s1.count >= 3 && s1.nodes.some((x) => x.type === 'lesson') && s1.nodes.some((x) => x.type === 'trade'), 'search finds lesson + trades');
  const s2 = Graph.searchMemoryGraph(graph, 'round_100');
  ok(s2.nodes.some((x) => x.type === 'setup'), 'search finds setup node');
  const s3 = Graph.searchMemoryGraph(graph, 'zzz-nothing');
  eq(s3.count, 0, 'search no match = 0');

  // Chat review adds tags as lesson nodes and is stored on the trade node.
  const withChat = Object.assign({}, t3s, { chat_review: { at: new Date().toISOString(), reviewer: 'chat', note: 'Wait for retest before entry', tags: ['patience'], source: 'chat' } });
  const g2 = Graph.buildMemoryGraph([t1s, t2s, withChat, t4], Date.now());
  const chatLesson = g2.lessons.find((l) => l.tag === 'patience');
  ok(chatLesson && chatLesson.occurrences === 1 && chatLesson.sources.includes('chat_review'), 'chat review tag becomes a lesson node');
  ok(g2.nodes.find((x) => x.paper_id === 'paper-t3').chat_review.note === 'Wait for retest before entry', 'chat review stored on trade node');

  // Write + read graph file.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-memory-unit-'));
  try {
    await Graph.writeMemoryGraph(tmp, graph);
    const back = await Graph.readMemoryGraph(tmp);
    ok(back && back.stats.nodes === graph.stats.nodes && back.edges.length === graph.edges.length, 'graph file written and read back');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return n;
}

/* Per-instrument learning, categories/sub-categories and skip-call nodes. */
async function learningTests() {
  const assert = require('node:assert/strict');
  const Graph = await import('../lib/graph.mjs');
  const Learning = await import('../lib/learning.mjs');
  const Paper = await import('../lib/paper.mjs');
  let n = 0;
  const ok = (c, m) => { assert.ok(c, m); n++; };
  const eq = (a, b, m) => { assert.deepEqual(a, b, m); n++; };

  function mk(inst, i, side, outcome, tag, opts = {}) {
    const sym = inst === 'btc' ? 'BTC-PERP' : 'NDX-USD-PERP';
    const r = outcome === 'win' ? (opts.r !== undefined ? opts.r : 1.5) : outcome === 'loss' ? -1 : 0;
    const setup = opts.setup || (inst === 'btc' ? 'round_500' : 'round_100');
    return {
      setup_profile: inst === 'btc' ? 'btc-round500-v1' : undefined,
      paper_id: 'paper-' + inst + '-' + i,
      alert_id: inst + '-' + i,
      instrument: inst,
      symbol: sym,
      data_symbol: sym,
      mode: 'paper',
      decision_action: 'take',
      paper_action: 'take',
      side,
      entry: inst === 'btc' ? 47000 : 27000,
      stop: inst === 'btc' ? 46800 : 26950,
      target: inst === 'btc' ? 47300 : 27075,
      planned_r: 1.5,
      score_status: 'scored',
      outcome,
      r_multiple: r,
      decision_at: new Date(Date.parse('2026-12-19T00:00:00Z') + i * 300000).toISOString(),
      decision_at_ms: Date.parse('2026-12-19T00:00:00Z') + i * 300000,
      day_key: '2026-12-19',
      review: { source: 'auto_review', failure_tag: tag, failure_label: tag, summary: tag + ' on ' + inst, what_to_do_better: ['do better on ' + inst], tags: [tag, setup] },
      snapshot: { instrument: inst, symbol: sym, setup: { type: setup, label: setup }, market_context: { trend_5m: opts.trend || 'up', volatility: opts.vol || 'normal', session_ny: inst === 'btc' ? 'crypto_24_7' : 'regular' } },
      alert: { level_type: setup, level_label: setup, level_price: inst === 'btc' ? 47000 : 27000 },
      result: outcome ? { exit_reason: outcome === 'win' ? 'target' : 'stop', exit_price: 0, mfe_r: 1, mae_r: 0.5, closed_at_ms: Date.parse('2026-12-19T00:00:00Z') + i * 300000 + 60000 } : null,
    };
  }
  const skipBtc = { paper_id: 'paper-skip-btc-1', alert_id: 'skip-btc-1', instrument: 'btc', symbol: 'BTC-PERP', data_symbol: 'BTC-PERP', decision_action: 'skip', paper_action: 'skip', side: 'long', score_status: 'unscored', reason: 'no setup: test', decision_at: '2026-12-19T01:00:00Z', decision_at_ms: Date.parse('2026-12-19T01:00:00Z'), review: { failure_tag: 'no_setup', summary: 'no setup' }, snapshot: null };

  // Same tag on both instruments stays separate (scoped ids + instrument field).
  const calls = [mk('ndx', 1, 'long', 'loss', 'wrong_regime'), mk('ndx', 2, 'long', 'loss', 'wrong_regime'), mk('btc', 1, 'long', 'loss', 'wrong_regime'), skipBtc];
  const g = Graph.buildMemoryGraph(calls, Date.now());
  const ndxLesson = g.lessons.find((l) => l.instrument === 'ndx' && l.tag === 'wrong_regime');
  const btcLesson = g.lessons.find((l) => l.instrument === 'btc' && l.tag === 'wrong_regime');
  ok(ndxLesson && btcLesson && ndxLesson.id !== btcLesson.id, 'same tag on NDX and BTC = two separate lesson nodes');
  eq(ndxLesson.id, 'lesson:ndx:wrong_regime', 'lesson id scoped by instrument');
  eq(btcLesson.id, 'lesson:btc:wrong_regime', 'lesson id scoped by instrument');
  eq(ndxLesson.occurrences, 2, 'NDX lesson counts only NDX trades');
  eq(btcLesson.occurrences, 1, 'BTC lesson counts only BTC trades');
  ok(g.nodes.find((x) => x.id === 'setup:ndx:round_100') && g.nodes.find((x) => x.id === 'setup:btc:round_500'), 'setup nodes scoped per instrument');
  ok(g.nodes.find((x) => x.id === 'regime:btc:up_normal'), 'regime nodes scoped per instrument');

  // Categories -> sub-categories -> nodes/trades edges exist in graph data.
  const cats = g.nodes.filter((x) => x.type === 'category');
  eq(cats.length, 7, '7 top-level categories (Setups, Levels, Conditions, Lessons, Trades, Instruments, Knowledge)');
  const catIds = new Set(cats.map((c) => c.id));
  ok(catIds.has('category:setups') && catIds.has('category:levels') && catIds.has('category:conditions') && catIds.has('category:lessons') && catIds.has('category:trades') && catIds.has('category:instruments') && catIds.has('category:knowledge'), 'category names present');
  ok(g.nodes.filter((x) => x.type === 'knowledge').length === 0, 'no knowledge notes until the user adds them (knowledge/ is blank except examples)');
  const subs = g.nodes.filter((x) => x.type === 'subcategory');
  ok(subs.length >= 8, 'sub-category nodes created');
  for (const sc of subs) {
    ok(sc.category_id && catIds.has(sc.category_id), 'sub-category points to its parent category: ' + sc.id);
    ok(g.edges.some((e) => e.type === 'has_subcategory' && e.from === sc.category_id && e.to === sc.id), 'parent category edge exists: ' + sc.id);
  }
  const btcSetupNode = g.nodes.find((x) => x.id === 'setup:btc:round_500');
  ok(btcSetupNode.category_id === 'category:setups' && btcSetupNode.subcategory_id, 'setup node links to its category + sub-category');
  ok(g.edges.some((e) => e.type === 'in_category' && e.from === btcSetupNode.id && e.to === 'category:setups'), 'setup node -> category edge');
  ok(g.edges.some((e) => e.type === 'in_subcategory' && e.from === btcSetupNode.id && e.to === btcSetupNode.subcategory_id), 'setup node -> sub-category edge');
  const btcTrade = g.nodes.find((x) => x.paper_id === 'paper-btc-1');
  ok(btcTrade && btcTrade.instrument === 'btc' && btcTrade.type === 'trade', 'trade node tagged with instrument');
  ok(g.edges.some((e) => e.from === btcTrade.id && e.to === 'subcategory:trades:btc:trades'), 'trade links to BTC trades sub-category');
  ok(g.edges.some((e) => e.type === 'in_instrument' && e.from === btcTrade.id && e.to === 'instrument:btc'), 'trade links to its instrument node');
  ok(g.edges.some((e) => e.type === 'lesson_from_trade' && e.from === btcTrade.id && e.to === 'lesson:btc:wrong_regime'), 'trade links to its own instrument lesson');

  // Skipped call is in the graph (not dropped) but is not a trade.
  const skipNode = g.nodes.find((x) => x.id === 'call:paper-skip-btc-1');
  ok(skipNode && skipNode.type === 'call' && skipNode.instrument === 'btc', 'skipped paper call becomes call node');
  ok(g.edges.some((e) => e.type === 'in_category' && e.from === skipNode.id && e.to === 'category:trades'), 'call node linked to category');
  ok(g.edges.some((e) => e.type === 'in_subcategory' && e.from === skipNode.id), 'call node linked to sub-category');
  eq(g.stats.trades, 3, 'call nodes are not counted as trades');
  eq(g.stats.calls, 4, 'graph stats count every paper call');
  eq(g.stats.by_instrument.btc.closed, 1, 'graph stats expose per-instrument BTC closed count');
  eq(g.stats.by_instrument.ndx.closed, 2, 'graph stats expose per-instrument NDX closed count');

  // Derived learning: BTC-like results 10W/20L (-5R): stop widens, short side avoided.
  const btcCalls = [];
  for (let i = 0; i < 10; i++) btcCalls.push(mk('btc', 100 + i, 'long', 'win', 'clean_follow_through'));
  for (let i = 0; i < 10; i++) btcCalls.push(mk('btc', 200 + i, 'short', 'loss', 'stop_too_tight'));
  for (let i = 0; i < 10; i++) btcCalls.push(mk('btc', 300 + i, 'short', 'loss', 'wrong_regime'));
  const ndxCalls = [];
  for (let i = 0; i < 6; i++) ndxCalls.push(mk('ndx', 100 + i, 'long', 'win', 'clean_follow_through'));
  for (let i = 0; i < 4; i++) ndxCalls.push(mk('ndx', 200 + i, 'short', 'loss', 'wrong_regime'));
  const all = btcCalls.concat(ndxCalls);
  const btcL = Learning.deriveInstrumentLearning(all, 'btc', Date.now());
  eq(btcL.sample.closed, 30, 'BTC learning uses only BTC closed trades');
  eq(btcL.sample.wins, 10, 'BTC wins');
  eq(btcL.sample.losses, 20, 'BTC losses');
  eq(btcL.sample.net_r, -5, 'BTC net R');
  eq(btcL.settings.stop_atr_multiple, 1.75, 'BTC stop widened one step (stop_too_tight 10/20 = 50% >= 40%)');
  eq(btcL.settings.stop_atr_multiple_source, 'derived', 'BTC stop marked derived');
  eq(btcL.settings.target_rule, 'round_500_min_0_5r_tick_0_1', 'BTC uses the fixed round 500/1000 (min 0.5R, tick 0.1) target rule');
  eq(btcL.settings.target_rule_label, 'round 500/1000 level (min 0.5R, tick 0.1)', 'BTC target rule label is round 500/1000 (min 0.5R, tick 0.1)');
  eq(btcL.settings.target_rule_source, 'fixed', 'BTC target rule marked fixed');
  ok(/round 500\/1000/.test(btcL.settings.target_rule_reason) && /0\.5R/.test(btcL.settings.target_rule_reason), 'BTC target rule text names round 500/1000 and min 0.5R');
  eq(btcL.settings.min_setup_weight, 0.67, 'BTC setup weight filter lowered to 0.67');
  eq(btcL.settings.stop_atr_multiple_source, 'derived', 'stop multiple derivation is unchanged');
  eq(btcL.settings.setup_weights.round_500, 0.83, 'BTC setup weight derived from net R / closed');
  eq(btcL.settings.side_weights.short, 0.25, 'BTC short side weight floored at 0.25');
  eq(btcL.settings.side_weights.long, 1.5, 'BTC long side weight capped at 1.5');
  eq(btcL.settings.avoid_sides, ['short'], 'BTC short side avoided (win rate 0% < 30%, net R <= -10)');
  const ndxL = Learning.deriveInstrumentLearning(all, 'ndx', Date.now());
  eq(ndxL.sample.closed, 10, 'NDX learning uses only NDX closed trades');
  eq(ndxL.settings.stop_atr_multiple, 1.5, 'NDX stop stays at default 1.5x (stop_too_tight 0/4)');
  eq(ndxL.settings.stop_atr_multiple_source, 'default', 'NDX stop marked default');
  eq(ndxL.settings.target_rule, 'round_25_min_0_5r', 'NDX uses the fixed round 25 (min 0.5R) target rule');
  eq(ndxL.settings.target_rule_label, 'round 25 (min 0.5R)', 'NDX target rule label is round 25 (min 0.5R)');
  eq(ndxL.settings.min_setup_weight, 0.75, 'NDX setup weight filter stays 0.75');
  eq(ndxL.settings.setup_weights.round_100, 1.5, 'NDX setup weight derivation is unchanged');
  eq(ndxL.settings.avoid_sides, [], 'NDX keeps no side filter');
  eq(Learning.learnedFilterFor({ strategy: { ...Learning.strategyForLoop(btcL), setup_weights: { fvg: 0.67 } }, setupType: 'fvg', side: 'long', instrument: 'btc' }), null, 'BTC FVG weight 0.67 passes the lowered 0.67 threshold');
  ok(Learning.learnedFilterFor({ strategy: { ...Learning.strategyForLoop(btcL), setup_weights: { fvg: 0.66 } }, setupType: 'fvg', side: 'long', instrument: 'btc' }), 'BTC FVG weight 0.66 is still filtered out');
  ok(Learning.learnedFilterFor({ strategy: { ...Learning.strategyForLoop(ndxL), setup_weights: { fvg: 0.67 } }, setupType: 'fvg', side: 'long', instrument: 'ndx' }), 'NDX threshold stays 0.75, so 0.67 is still filtered out')
  eq(Learning.learnedFilterFor({ strategy: Learning.strategyForLoop(btcL), setupType: 'round_100', side: 'short', instrument: 'btc' }), null, 'BTC short setup is not filtered (short-side block removed, side weight 0.25)');
  eq(Learning.learnedFilterFor({ strategy: Learning.strategyForLoop(btcL), setupType: 'round_100', side: 'long', instrument: 'btc' }), null, 'BTC strategy keeps long setups (weight 0.83 >= 0.75)');
  eq(Learning.learnedFilterFor({ strategy: Learning.strategyForLoop(ndxL), setupType: 'round_100', side: 'short', instrument: 'ndx' }), null, 'NDX strategy filters nothing');
  const sideNote = Learning.learnedSideNoteFor({ strategy: Learning.strategyForLoop(btcL), side: 'short', instrument: 'btc' });
  ok(sideNote && sideNote.tag === 'learned_side_note', 'BTC short gets a side note (information only, not a skip)');
  eq(sideNote.avoided, true, 'side note records avoid_sides');
  eq(sideNote.side_weight, 0.25, 'side note records the low side weight');
  ok(/side block removed/.test(sideNote.reason) && /still taken/.test(sideNote.reason), 'side note says the trade is still taken');
  eq(Learning.learnedSideNoteFor({ strategy: Learning.strategyForLoop(btcL), side: 'long', instrument: 'btc' }), null, 'normal side gets no note');
  const lowOnly = Learning.learnedSideNoteFor({ strategy: { side_weights: { short: 0.75 }, avoid_sides: [] }, side: 'short', instrument: 'ndx' });
  ok(lowOnly && lowOnly.avoided === false, 'side weight 0.75 alone is noted');
  ok(Learning.learnedFilterFor({ strategy: { setup_weights: { round_100: 0.5 }, min_setup_weight: 0.75, side_weights: { short: 0.25 }, avoid_sides: ['short'] }, setupType: 'round_100', side: 'short', instrument: 'btc' }), 'setup weight filter below 0.75 still applies');
  const g2 = Graph.buildMemoryGraph(all, Date.now());
  eq(g2.instruments.btc.learned_settings.stop_atr_multiple, 1.75, 'graph exposes BTC learned settings');
  eq(g2.instruments.ndx.learned_settings.stop_atr_multiple, 1.5, 'graph exposes NDX learned settings');
  eq(g2.instruments.btc.learned_settings.avoid_sides, ['short'], 'graph exposes BTC avoid_sides');
  eq(g2.instruments.btc.learned_settings.target_rule_label, 'round 500/1000 level (min 0.5R, tick 0.1)', 'graph exposes the BTC round 500/1000 target rule');
  eq(g2.stats.by_instrument.ndx.target_rule_label, 'round 25 (min 0.5R)', 'graph per-instrument summary exposes the round 25 (min 0.5R) target rule');

  // Scored shadow calls skipped only by the removed side gate count on the short
  // side weight. They never change setup/size/other stats and have no USD P&L.
  const mkShadow = (i, outcome, r, filterTag) => Object.assign({}, mk('btc', 500 + i, 'short', outcome, 'clean_follow_through'), {
    paper_id: 'paper-shadow-btc-' + i, alert_id: 'shadow-btc-' + i, decision_action: 'skip', paper_action: 'skip',
    paper_lot: null, risk_usd: null, learned_filter: { tag: filterTag || 'learned_side_filter', reason: 'side short is in avoid_sides' },
  });
  const shadows = [mkShadow(1, 'win', 1.5), mkShadow(2, 'win', 1.5), mkShadow(3, 'win', 1.5), mkShadow(4, 'win', 1.5, 'learned_setup_filter')];
  const withShadow = btcCalls.concat(shadows);
  const btcS = Learning.deriveInstrumentLearning(withShadow, 'btc', Date.now());
  eq(btcS.sample.closed, 30, 'shadow calls do not change the closed-take sample');
  eq(btcS.sample.net_r, -5, 'shadow calls do not change the closed-take net R');
  eq(btcS.settings.setup_weights, btcL.settings.setup_weights, 'setup weights stay exactly as before (no shadow calls)');
  eq(btcS.settings.stop_atr_multiple, btcL.settings.stop_atr_multiple, 'stop multiple unchanged by shadow calls');
  eq(btcS.settings.target_rule, btcL.settings.target_rule, 'target rule unchanged by shadow calls');
  eq(btcS.settings.side_weights.long, 1.5, 'long side weight unchanged by short shadow calls');
  eq(btcS.stats.sides.short.closed, 23, 'short side counts 20 short losses + 3 side-filter shadow wins');
  eq(btcS.stats.sides.short.wins, 3, 'short side wins include the 3 shadow wins');
  eq(btcS.stats.sides.short.shadow_closed, 3, 'only learned_side_filter shadows count (setup-filter shadow ignored)');
  eq(btcS.stats.sides.short.shadow_net_r, 4.5, 'shadow net R = 3 x +1.5R');
  eq(btcS.stats.sides.short.net_r, -15.5, 'short side net R = -20 + 4.5');
  eq(btcS.settings.side_weights.short, 0.33, 'short side weight updates from the shadow results (1 - 15.5/23 = 0.33)');
  eq(btcS.settings.side_weight_details.short.shadow_closed, 3, 'side weight details expose the shadow count');
  eq(btcS.settings.side_weight_details.short.shadow_wins, 3, 'side weight details expose the shadow wins');
  ok(/shadow calls.*no USD P&L/.test(btcS.settings.side_weight_details.short.formula), 'formula notes shadow calls and no USD P&L');
  const sbBase = Paper.computeScoreboard(btcCalls, Date.now());
  const sbShadow = Paper.computeScoreboard(withShadow, Date.now());
  eq(sbShadow.take.net_usd, sbBase.take.net_usd, 'shadow wins do not change taken paper USD P&L');
  eq(sbShadow.skip.net_usd, 0, 'shadow wins carry no USD P&L');
  return n;
}

function oneMin5m(endT5, O, H, L, C) {
  // 1m bars for one closed 5m bar + 19 quiet bars before it (enough for ATR14).
  const rows = [];
  for (let i = 19; i >= 0; i--) {
    const t5 = endT5 - i * 300000;
    const [o, h, l, c] = i === 0 ? [O, H, L, C] : [27550, 27554, 27548, 27551];
    rows.push([t5, o, h, l, c, 10]);
    for (let m = 1; m < 5; m++) rows.push([t5 + m * 60000, c, c + 0.1, c - 0.1, c, 10]);
  }
  return rows.reverse();
}

async function integrationTests() {
  // Stub klines returns no bars: prewritten closed trades stay as-is, the 5m loop stays quiet.
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;
  const PORT = 6600 + Math.floor(Math.random() * 300);
  const BASE = `http://127.0.0.1:${PORT}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-memory-test-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));

  const Paper = await import('../lib/paper.mjs');
  const now = Date.now();
  const runtime = { account_snapshot: { account_number: ACCT_NUM, account_id: ACCT_ID, equity: 1051.79, max_drawdown_limit: MDL, open_positions: 0, snapshot_at: new Date(now).toISOString() }, day_start_equity: 1040, paper_mode: true };
  fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify({
    armed: false, dry_run: true, paper_mode: true, engine_running: true, stop_requested: false,
    day_key: Risk.tradingDayKey(now), day_start_equity: 1040, trades_today: 0,
    account_snapshot: runtime.account_snapshot,
    last_quote: { bid: 27602.5, ask: 27603.5, at: new Date(now).toISOString(), at_ms: now, source: 'vest_page_ws' },
  }));

  // Closed loss (1h ago) with snapshot + auto-review.
  const d1 = now - 3600000;
  const alert1 = { id: 'mem-loss-1', created_at: new Date(d1 - 10000).toISOString(), symbol: 'NAS100-PERP', level_type: 'round_100', level_label: 'Round 100 (26900) touch', level_price: 26900, close_price: 26900, direction_hint: 'from below', atr_14: 12, session: { ny_date: Risk.tradingDayKey(d1) }, market_context: { trend_5m: 'down', volatility: 'normal', session_ny: 'regular', atr_14: 12 } };
  const dec1 = { action: 'trade', side: 'long', entry_type: 'market', entry: null, stop: 26850, target: 26950, lot: 0.01, reason: 'integration test loss trade', source: 'chat', decided_by: 'chat', validation: { valid: true, errors: [], late: false }, at: new Date(d1).toISOString(), decided_at_ms: d1 };
  const c1open = Paper.makePaperCall({ entry: alert1, decision: dec1, runtime, existingCalls: [], nowMs: d1, quote: { bid: 26899.5, ask: 26900.5, at: new Date(d1).toISOString(), at_ms: d1, source: 'vest_page_ws' } });
  const c1 = Paper.scoreCall(c1open, [{ t: Math.ceil(d1 / 60000) * 60000, o: 26900, h: 26905, l: 26840, c: 26860 }], d1 + 120000);
  c1.paper_id = 'paper-mem-loss-1';
  // Open trade (now) with snapshot, pending.
  const d2 = now - 5000;
  const alert2 = { id: 'mem-open-2', created_at: new Date(d2 - 10000).toISOString(), symbol: 'NAS100-PERP', level_type: 'fvg', level_label: 'Bearish FVG retest (27580-27595)', level_price: 27595, close_price: 27600, direction_hint: 'from below', atr_14: 12, session: { ny_date: Risk.tradingDayKey(d2) }, market_context: { trend_5m: 'up', volatility: 'high', session_ny: 'regular', atr_14: 12 } };
  const dec2 = { action: 'trade', side: 'short', entry_type: 'market', entry: null, stop: 27640, target: 27540, lot: 0.01, reason: 'integration test open trade', source: 'chat', decided_by: 'chat', validation: { valid: true, errors: [], late: false }, at: new Date(d2).toISOString(), decided_at_ms: d2 };
  const c2 = Paper.makePaperCall({ entry: alert2, decision: dec2, runtime, existingCalls: [c1], nowMs: d2, quote: { bid: 27602.5, ask: 27603.5, at: new Date(d2).toISOString(), at_ms: d2, source: 'vest_page_ws' } });
  c2.paper_id = 'paper-mem-open-2';
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), [c1, c2].map((c) => JSON.stringify(c)).join('\n') + '\n');

  let serverLog = '';
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env, VEST_BOT_DATA: tmp, VEST_BOT_PORT: String(PORT),
      VEST_BOT_KLINES_URL: `http://127.0.0.1:${stubPort}/klines`, VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_CHAT_TIMEOUT_MS: '1500', VEST_BOT_MODEL_PROVIDER: '', VEST_BOT_PAPER_LOOP_TICK_MS: '2000',
    },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  child.stdout.on('data', (d) => { serverLog += String(d); });
  child.stderr.on('data', (d) => { serverLog += String(d); });
  const api = async (method, p, body) => {
    const res = await fetch(BASE + p, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch {}
    return { status: res.status, data };
  };
  let n = 0;
  try {
    for (let i = 0; i < 100; i++) {
      try { const r = await fetch(BASE + '/api/health'); if (r.ok) break; } catch {}
      await sleep(150);
    }
    // Memory graph API.
    const gr = await api('GET', '/api/memory/graph');
    assert.equal(gr.status, 200, JSON.stringify(gr.data)); n++;
    assert.ok(gr.data.graph && gr.data.graph.nodes.length >= 4 && gr.data.graph.edges.length >= 2, 'graph API returns nodes + edges'); n++;
    assert.ok(gr.data.graph.edges.some((e) => e.type === 'same_setup') && gr.data.graph.edges.some((e) => e.type === 'same_regime') && gr.data.graph.edges.some((e) => e.type === 'lesson_from_trade'), 'graph API edge types'); n++;
    assert.ok(fs.existsSync(path.join(tmp, 'memory-graph.json')), 'memory-graph.json exists in data dir'); n++;
    // Obsidian vault is written next to the test data dir (VEST_BOT_DATA => tmp/vault).
    const vaultRoot = path.join(tmp, 'vault');
    for (let i = 0; i < 40 && !fs.existsSync(path.join(vaultRoot, 'Home.md')); i++) await sleep(100);
    for (const rel of ['Home.md', path.join('Trades'), path.join('Lessons'), path.join('Reviews'), path.join('Days')]) {
      assert.ok(fs.existsSync(path.join(vaultRoot, rel)), 'vault has ' + rel); n++;
    }
    const vApi = await api('GET', '/api/vault');
    assert.equal(vApi.status, 200, JSON.stringify(vApi.data)); n++;
    assert.equal(vApi.data.path, vaultRoot, 'vault API path = isolated test vault'); n++;
    assert.ok(vApi.data.total >= 8 && vApi.data.counts.Trades >= 2 && vApi.data.counts.Lessons >= 1, 'vault API exposes note counts'); n++;
    const dayFiles = fs.readdirSync(path.join(vaultRoot, 'Days'));
    const dayAll = dayFiles.map((f) => fs.readFileSync(path.join(vaultRoot, 'Days', f), 'utf8')).join('\n');
    assert.ok(/Memory graph|Wrong regime/.test(dayAll) || dayAll.includes('[['), 'day note lists calls and wikilinks'); n++;
    assert.ok(/Obsidian vault/.test(await (await fetch(BASE + '/memory')).text()), 'memory page has Obsidian vault section'); n++;
    assert.ok(/VestBotVault|Open folder as vault/.test(await (await fetch(BASE + '/')).text()), 'dashboard mentions Obsidian vault'); n++;
    const tradeNode = gr.data.graph.nodes.find((x) => x.id === 'trade:paper-mem-loss-1');
    assert.ok(tradeNode && tradeNode.review && tradeNode.review.failure_tag === 'wrong_regime' && tradeNode.snapshot, 'graph trade node has snapshot + review'); n++;

    // Trade detail API.
    const td = await api('GET', '/api/memory/trade?paper_id=paper-mem-loss-1');
    assert.equal(td.status, 200, JSON.stringify(td.data)); n++;
    assert.equal(td.data.trade.paper_id, 'paper-mem-loss-1'); n++;
    assert.ok(td.data.trade.snapshot && td.data.trade.snapshot.setup.rule_conditions.length >= 4, 'trade detail has snapshot'); n++;
    assert.ok(td.data.trade.review && td.data.trade.review.what_to_do_better.length >= 1, 'trade detail has auto-review'); n++;
    assert.equal(td.data.trade.result.exit_reason, 'stop', 'trade detail has exit reason'); n++;
    assert.ok(typeof td.data.trade.result.exit_price === 'number' && td.data.trade.result.exit_at, 'trade detail has exit price + time'); n++;
    assert.ok(td.data.neighbors && td.data.neighbors.some((x) => x.type === 'setup') && td.data.neighbors.some((x) => x.type === 'lesson'), 'trade detail has graph neighbors'); n++;
    const td2 = await api('GET', '/api/memory/trade/paper-mem-open-2');
    assert.equal(td2.status, 200); n++;
    assert.equal(td2.data.trade.score_status, 'pending'); n++;
    const tdMissing = await api('GET', '/api/memory/trade?paper_id=nope');
    assert.equal(tdMissing.status, 404, 'unknown trade = 404'); n++;

    // Search API.
    const se = await api('GET', '/api/memory/search?q=wrong_regime');
    assert.equal(se.status, 200); n++;
    assert.ok(se.data.count >= 2 && se.data.nodes.some((x) => x.type === 'lesson'), 'search API finds lesson + trades'); n++;
    const se2 = await api('GET', '/api/memory/search?q=round_100');
    assert.ok(se2.data.nodes.some((x) => x.type === 'setup'), 'search API finds setup'); n++;

    // Reviews API: pending chat review for the closed trade.
    const rv = await api('GET', '/api/paper/reviews?pending=1');
    assert.equal(rv.status, 200); n++;
    assert.ok(rv.data.pending === 1 && rv.data.reviews.length === 1 && rv.data.reviews[0].paper_id === 'paper-mem-loss-1', 'pending reviews lists the closed trade'); n++;
    assert.equal(rv.data.reviews[0].auto_review.source, 'auto_review'); n++;

    // Chat adds a deeper written review.
    const bad = await api('POST', '/api/paper/review', { paper_id: 'paper-mem-loss-1', note: '' });
    assert.equal(bad.status, 400, 'empty note rejected'); n++;
    const badId = await api('POST', '/api/paper/review', { paper_id: 'nope', note: 'x' });
    assert.equal(badId.status, 404, 'unknown trade review = 404'); n++;
    const post = await api('POST', '/api/paper/review', { paper_id: 'paper-mem-loss-1', note: 'Deep chat review: long was against the 5m downtrend; wait for a 1m higher low.', tags: ['wrong_regime_filter', 'patience'] });
    assert.equal(post.status, 200, JSON.stringify(post.data)); n++;
    assert.equal(post.data.call.chat_review.note.indexOf('Deep chat review') === 0, true); n++;
    assert.deepEqual(post.data.call.chat_review.tags, ['wrong_regime_filter', 'patience']); n++;
    const rv2 = await api('GET', '/api/paper/reviews?pending=1');
    assert.equal(rv2.data.pending, 0, 'pending reviews empty after chat review'); n++;
    const gr2 = await api('GET', '/api/memory/graph');
    const tn2 = gr2.data.graph.nodes.find((x) => x.id === 'trade:paper-mem-loss-1');
    assert.ok(tn2.chat_review && /Deep chat review/.test(tn2.chat_review.note), 'graph trade node stores chat review'); n++;
    assert.ok(gr2.data.graph.lessons.some((l) => l.tag === 'patience'), 'chat review tag becomes a lesson node'); n++;
    const td3 = await api('GET', '/api/memory/trade?paper_id=paper-mem-loss-1');
    assert.ok(td3.data.trade.chat_review && td3.data.trade.chat_review.reviewer === 'chat', 'trade detail includes chat review'); n++;
    const tradeNotes = fs.readdirSync(path.join(vaultRoot, 'Trades')).map((f) => fs.readFileSync(path.join(vaultRoot, 'Trades', f), 'utf8'));
    const lossNote = tradeNotes.find((x) => x.includes('trade_id: "paper-mem-loss-1"'));
    assert.ok(lossNote && /Deep chat review/.test(lossNote) && /## Auto-review/.test(lossNote) && /## Chat review/.test(lossNote), 'chat review + auto-review written into trade note'); n++;
    assert.ok(/\[\[Review /.test(lossNote), 'trade note links the chat review note'); n++;
    const reviewNotes = fs.readdirSync(path.join(vaultRoot, 'Reviews')).map((f) => fs.readFileSync(path.join(vaultRoot, 'Reviews', f), 'utf8'));
    assert.ok(reviewNotes.some((x) => /Deep chat review/.test(x) && /\[\[Trade /.test(x)), 'review note written and links trade'); n++;
    const stVault = await api('GET', '/api/state');
    assert.ok(stVault.data.paper.vault && stVault.data.paper.vault.path === vaultRoot && stVault.data.paper.vault.counts, 'state exposes vault path + counts'); n++;

    // State exposes no-limit paper mode + memory links.
    const st = await api('GET', '/api/state');
    assert.equal(st.status, 200); n++;
    assert.equal(st.data.paper_mode, true); n++;
    assert.equal(st.data.trading_armed, false); n++;
    assert.equal(st.data.paper.memory_page, '/memory'); n++;
    assert.ok(st.data.paper.memory_graph && st.data.paper.memory_graph.nodes >= 4, 'state exposes memory graph stats'); n++;
    assert.ok(st.data.paper.limits && st.data.paper.limits.no_trade_limit === true && st.data.paper.limits.concurrent_trades === true && st.data.paper.limits.hours === '24/7', 'state exposes no-limit paper mode'); n++;
    assert.equal(st.data.paper.memory_graph.file, 'data/memory-graph.json'); n++;
    assert.ok(st.data.paper.learning && st.data.paper.learning.instruments.ndx && st.data.paper.learning.instruments.btc, 'state exposes per-instrument learning'); n++;
    assert.ok(st.data.paper.learning.instruments.ndx.learned_settings && st.data.paper.learning.instruments.btc.learned_settings, 'state has learned settings per instrument'); n++;
    assert.ok(st.data.paper.scoreboard_by_instrument && st.data.paper.scoreboard_by_instrument.ndx && st.data.paper.scoreboard_by_instrument.btc, 'state has per-instrument scoreboards'); n++;
    assert.ok(st.data.paper.loop.learned_strategy && st.data.paper.loop.learned_strategy.instrument, 'state loop exposes learned strategy'); n++;
    assert.ok(gr.data.graph.instruments && gr.data.graph.instruments.btc && gr.data.graph.instruments.ndx, 'graph API exposes instruments'); n++;
    assert.ok(gr.data.graph.categories && gr.data.graph.categories.length === 7, 'graph API exposes categories (including Knowledge)'); n++;
    assert.ok(gr.data.graph.nodes.some((x) => x.type === 'subcategory' && x.category_id), 'graph API exposes sub-categories'); n++;

    // /memory page is served offline and linked from the main dashboard.
    const page = await fetch(BASE + '/memory');
    assert.equal(page.status, 200); n++;
    assert.match(page.headers.get('content-type') || '', /text\/html/); n++;
    const html = await page.text();
    assert.ok(/Vest Bot . Trading Memory/.test(html) && /memory graph/i.test(html) && /Trades . snapshots/.test(html) && /Lessons learned/.test(html), 'memory page has graph, trades, lessons sections'); n++;
    assert.ok(/Categories . sub-categories . trades/.test(html) && /id="categories-body"/.test(html) && /id="learning-body"/.test(html), 'memory page has categories hierarchy + per-instrument learning sections'); n++;
    assert.ok(/Learning per instrument/.test(html) && /id="f-instrument"/.test(html), 'memory page has instrument filter + learning card'); n++;
    assert.ok(/<canvas[^>]+id="brain"/.test(html) && /id="hud-cells"/.test(html), 'memory page has the canvas brain sphere + HUD bar'); n++;
    for (const s of ['OPEN PAPER TRADES', 'SCORED TRADES', 'WINS / LOSSES', 'NET R', 'CALLS TODAY', 'LAST 5M EVAL', 'NEXT 5M EVAL', 'PAPER MODE']) assert.ok(html.includes(s), 'HUD readout present: ' + s); n++;
    assert.ok(/@media \(max-width: 720px\)/.test(html) && /viewport-fit=cover/.test(html) && /prefers-reduced-motion/.test(html), 'memory page has mobile + reduced-motion CSS'); n++;
    assert.ok(!/https?:\/\//.test(html), 'memory page has zero external URLs (fully offline)'); n++;
    assert.ok(/\/api\/memory\/graph/.test(html) && /\/api\/paper\/review/.test(html), 'memory page calls the memory + review APIs'); n++;
    assert.ok(!/<script[^>]+src=["']https?:/i.test(html) && !/<link[^>]+href=["']https?:/i.test(html) && !/@import\s+url\(\s*["']?https?:/i.test(html), 'memory page has no external CDN assets (offline)'); n++;
    const home = await fetch(BASE + '/');
    const homeHtml = await home.text();
    assert.ok(/href="\/memory"/.test(homeHtml), 'main dashboard links to /memory'); n++;
    assert.ok(/width=device-width/.test((homeHtml.match(/<meta[^>]+viewport[^>]+>/) || [''])[0]), 'dashboard has mobile viewport'); n++;
    const memTail = await fetch(BASE + '/memory');
    const memHtml = await memTail.text();
    assert.ok(memTail.status === 200 && /id="brain"/.test(memHtml), '/memory serves the sphere page on a second fetch too'); n++;
    const md = fs.readFileSync(path.join(tmp, 'vest-bot-paper-calls.md'), 'utf8');
    assert.ok(/Auto-reviews/.test(md) && /NO trade limits/.test(md), 'summary markdown has no-limit note and auto-reviews'); n++;
    const execFile = path.join(tmp, 'executions.jsonl');
    assert.ok(!fs.existsSync(execFile) || !/positions\/open/.test(fs.readFileSync(execFile, 'utf8')), 'no real order path in executions'); n++;
    return n;
  } finally {
    try { child.kill(); } catch {}
    try { stub.close(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

(async () => {
  const u = await unitTests();
  const l = await learningTests();
  const i = await integrationTests();
  console.log(`memory.test.cjs: ${u} graph unit checks + ${l} per-instrument learning/category checks + ${i} memory/dashboard endpoint checks passed`);
})().catch((err) => {
  console.error('memory.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
