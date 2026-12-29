/*
 * Trading-memory graph for the Vest bot (paper mode, Account A).
 *
 * Builds a JSON graph from the paper ledger and writes it to
 * data/memory-graph.json.
 *
 * Structure:
 *   category (Setups, Levels, Conditions, Lessons, Trades, Instruments)
 *     -> sub-category (scoped per instrument, e.g. Setups / round_100 / BTC-PERP)
 *       -> nodes (setup, level, regime, lesson, trade, call, instrument)
 *         -> trades and tags they came from.
 *
 * Learning is kept per instrument: setup, regime, level and lesson nodes have
 * instrument-scoped ids (`setup:btc:round_100`, `lesson:btc:clean_follow_through`)
 * and an `instrument` field, so BTC lessons/stats never merge with NDX.
 * Paper only: this module never sends an order.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './memory.mjs';
import { fileURLToPath } from 'node:url';
import { INSTRUMENTS } from './instrument.mjs';
import {
  instrumentIdOfCall,
  instrumentMeta,
  latestCalls,
  setupTypeOfCall,
  setupLabelOfCall,
  marketContextOfCall,
  deriveAllInstruments,
} from './learning.mjs';
import { strategyNameOfCall, strategyLabelFor, PAPER_STRATEGY_FIVE_MIN, PAPER_STRATEGY_R1, PAPER_STRATEGY_EMA02, BTC_TREND_STRATEGIES } from './paper.mjs';

export function memoryGraphFile(dataRoot) {
  return path.join(dataRoot, 'memory-graph.json');
}

export const CATEGORY_DEFS = [
  { slug: 'setups', label: 'Setups', order: 1 },
  { slug: 'levels', label: 'Levels', order: 2 },
  { slug: 'conditions', label: 'Conditions', order: 3 },
  { slug: 'lessons', label: 'Lessons', order: 4 },
  { slug: 'trades', label: 'Trades', order: 5 },
  { slug: 'instruments', label: 'Instruments', order: 6 },
  { slug: 'knowledge', label: 'Knowledge', order: 7 },
];

/* Optional research knowledge notes (sourced, UNVERIFIED until tested). The
 * file is optional: knowledge/research.json (shape: { notes: [...], playbook }
 * or a bare array). Missing file = no knowledge notes. Graph rebuilds never
 * touch the paper loop settings. */
export function knowledgeFile() {
  const templateRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dir = process.env.VEST_BOT_KNOWLEDGE ? path.resolve(process.env.VEST_BOT_KNOWLEDGE) : path.join(templateRoot, 'knowledge');
  return path.join(dir, 'research.json');
}
export function loadKnowledgeNotes() {
  try {
    const j = JSON.parse(fsSync.readFileSync(knowledgeFile(), 'utf8'));
    if (Array.isArray(j)) return { notes: j, playbook: null, updated: null };
    return { notes: Array.isArray(j.notes) ? j.notes : [], playbook: j.playbook || null, updated: j.updated || null };
  } catch {
    return { notes: [], playbook: null, updated: null };
  }
}

function tradeLabel(c) {
  const side = String(c.side || '').toUpperCase();
  const out = c.outcome ? ' ' + String(c.outcome).toUpperCase() + (c.r_multiple !== null && c.r_multiple !== undefined ? ' ' + (c.r_multiple >= 0 ? '+' : '') + c.r_multiple + 'R' : '') : (c.score_status === 'pending' ? ' OPEN' : '');
  return side + ' ' + (c.entry != null ? c.entry : '—') + out;
}

function emptyStats() {
  return { calls: 0, takes: 0, closed: 0, wins: 0, losses: 0, flats: 0, net_r: 0 };
}

function cleanSlug(v) {
  return String(v === null || v === undefined ? 'unknown' : v).replace(/[^a-zA-Z0-9_:-]/g, '_') || 'unknown';
}

/* Build the memory graph from paper calls (takes, skips, opens) plus separate
 * live Account B trade nodes from the journal (own entry/stop/target/exit/P&L). */
/* Extra paper-only strategies (R1 sweep, ema-02 forward, and every passed BTC
 * trend rule) each get their own instrument/setup/lesson strand so their trades
 * never mix with the 5m engine or with each other. */
const EXTRA_STRATEGIES = [PAPER_STRATEGY_R1, PAPER_STRATEGY_EMA02, ...BTC_TREND_STRATEGIES];
function isExtraStrategy(s) { return EXTRA_STRATEGIES.includes(s); }
function strategyPrefix(s) {
  if (s === PAPER_STRATEGY_R1) return 'r1_sweep:';
  if (s === PAPER_STRATEGY_EMA02) return 'ema-02:';
  if (BTC_TREND_STRATEGIES.includes(s)) return s + ':';
  return '';
}
function strategyLabelPrefix(s) {
  if (s === PAPER_STRATEGY_R1) return 'R1 sweep · ';
  if (s === PAPER_STRATEGY_EMA02) return 'ema-02 · ';
  if (BTC_TREND_STRATEGIES.includes(s)) return s.replace('btc-trend-', '').toUpperCase() + ' · ';
  return '';
}
function strategyShortLabel(s) {
  if (s === PAPER_STRATEGY_R1) return 'R1 sweep';
  if (s === PAPER_STRATEGY_EMA02) return 'ema-02';
  if (BTC_TREND_STRATEGIES.includes(s)) return s.replace('btc-trend-', '').toUpperCase();
  return '';
}

export function buildMemoryGraph(calls, nowMs, liveTrades) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const all = latestCalls(calls);
  const liveList = Array.isArray(liveTrades) ? liveTrades.filter((e) => e && e.kind === 'live_trade') : [];
  const liveCounters = { unknownExits: 0, realizedPnlUsd: 0, closed: 0 };
  const nodes = [];
  const edges = [];
  const nodeIds = new Set();
  const edgeIds = new Set();
  const addNode = (node) => {
    if (nodeIds.has(node.id)) return;
    nodeIds.add(node.id);
    nodes.push(node);
  };
  const addEdge = (from, to, type, label) => {
    if (!nodeIds.has(from) || !nodeIds.has(to) || from === to) return;
    const id = 'e:' + from + '->' + to + ':' + type;
    if (edgeIds.has(id)) return;
    edgeIds.add(id);
    edges.push({ id, from, to, type, label: label || type });
  };

  // ---- categories ----
  const categories = new Map();
  for (const def of CATEGORY_DEFS) {
    const node = { id: 'category:' + def.slug, type: 'category', slug: def.slug, label: def.label, order: def.order, subcategoryIds: [], nodeIds: [] };
    categories.set(def.slug, node);
    addNode(node);
  }

  // ---- sub-categories ----
  const subcats = new Map();
  const getSubcat = (catSlug, instId, key, label, strategy) => {
    const cat = categories.get(catSlug);
    const cleanKey = cleanSlug(key);
    const instPart = instId || 'all';
    const strat = isExtraStrategy(strategy) ? strategy : PAPER_STRATEGY_FIVE_MIN;
    const prefix = strategyPrefix(strat);
    const id = 'subcategory:' + catSlug + ':' + prefix + instPart + ':' + cleanKey;
    if (!subcats.has(id)) {
      const instLabel = instId ? instrumentMeta(instId).label : null;
      const sc = {
        id,
        type: 'subcategory',
        strategy_name: strat,
        strategy_label: strategyLabelFor(strat),
        category_id: cat ? cat.id : null,
        category_slug: catSlug,
        key: cleanKey,
        instrument: instId || null,
        instrument_label: instLabel,
        label: label || (strategyLabelPrefix(strat) + (instLabel ? instLabel + ' · ' : '') + cleanKey),
        stats: emptyStats(),
        nodeIds: [],
        tradeIds: [],
      };
      subcats.set(id, sc);
      addNode(sc);
      if (cat) {
        if (!cat.subcategoryIds.includes(id)) cat.subcategoryIds.push(id);
        addEdge(cat.id, id, 'has_subcategory', cat.label + ' → ' + sc.label);
      }
    }
    return subcats.get(id);
  };
  const linkToCategory = (node, catSlug, subcat) => {
    const cat = categories.get(catSlug);
    if (!cat || !subcat) return;
    node.category_id = cat.id;
    node.subcategory_id = subcat.id;
    addNode(node);
    addEdge(node.id, cat.id, 'in_category', 'category: ' + cat.label);
    addEdge(node.id, subcat.id, 'in_subcategory', 'sub-category: ' + subcat.label);
    if (!cat.nodeIds.includes(node.id)) cat.nodeIds.push(node.id);
    if (!subcat.nodeIds.includes(node.id)) subcat.nodeIds.push(node.id);
  };
  const addSubcatTrade = (subcat, tradeId, c) => {
    if (!subcat) return;
    if (!subcat.tradeIds.includes(tradeId)) subcat.tradeIds.push(tradeId);
    if (c && c.paper_action === 'take') {
      subcat.stats.calls++;
      subcat.stats.takes++;
      if (c.score_status === 'scored') {
        subcat.stats.closed++;
        if (c.outcome === 'win') subcat.stats.wins++;
        else if (c.outcome === 'loss') subcat.stats.losses++;
        else if (c.outcome === 'flat') subcat.stats.flats++;
        subcat.stats.net_r = Math.round((subcat.stats.net_r + (Number(c.r_multiple) || 0)) * 100) / 100;
      }
    }
  };

  const setups = new Map();
  const levels = new Map();
  const regimes = new Map();
  const lessons = new Map();
  const failureTrades = new Map();
  const trades = [];
  const tradesR1 = [];
  const tradesEma02 = [];
  const tradesBtcTrend = [];
  const instrumentNodes = new Map();

  const getSetup = (instId, type, label, strategy) => {
    const strat = isExtraStrategy(strategy) ? strategy : PAPER_STRATEGY_FIVE_MIN;
    const prefix = strategyPrefix(strat);
    const id = 'setup:' + prefix + instId + ':' + cleanSlug(type || 'unknown');
    if (!setups.has(id)) {
      const sc = getSubcat('setups', instId, type || 'unknown', null, strat);
      const node = {
        id,
        type: 'setup',
        strategy_name: strat,
        strategy_label: strategyLabelFor(strat),
        instrument: instId,
        instrument_label: instrumentMeta(instId).label,
        setup_type: type || 'unknown',
        label: 'Setup: ' + (label || type || 'unknown'),
        stats: emptyStats(),
        tradeIds: [],
      };
      linkToCategory(node, 'setups', sc);
      setups.set(id, { node, subcat: sc });
    }
    return setups.get(id);
  };
  const getLevel = (instId, type, price, strategy) => {
    const strat = isExtraStrategy(strategy) ? strategy : PAPER_STRATEGY_FIVE_MIN;
    const prefix = strategyPrefix(strat);
    const levelType = cleanSlug(type || 'unknown');
    const pricePart = price === null || price === undefined || !Number.isFinite(Number(price)) ? 'na' : String(Number(price));
    const id = 'level:' + prefix + instId + ':' + levelType + ':' + pricePart;
    if (!levels.has(id)) {
      const sub = getSubcat('levels', instId, levelType, null, strat);
      const node = {
        id,
        type: 'level',
        strategy_name: strat,
        strategy_label: strategyLabelFor(strat),
        instrument: instId,
        instrument_label: instrumentMeta(instId).label,
        level_type: type || 'unknown',
        level_price: price === null || price === undefined || !Number.isFinite(Number(price)) ? null : Number(price),
        label: 'Level: ' + (type || 'unknown') + (price !== null && price !== undefined && Number.isFinite(Number(price)) ? ' ' + Number(price) : ''),
        stats: emptyStats(),
        tradeIds: [],
      };
      linkToCategory(node, 'levels', sub);
      levels.set(id, { node, subcat: sub });
    }
    return levels.get(id);
  };
  const getRegime = (instId, ctx, strategy) => {
    const strat = isExtraStrategy(strategy) ? strategy : PAPER_STRATEGY_FIVE_MIN;
    const prefix = strategyPrefix(strat);
    const trend = (ctx && ctx.trend_5m) || 'unknown';
    const vol = (ctx && ctx.volatility) || 'unknown';
    const key = trend + '|' + vol;
    const id = 'regime:' + prefix + instId + ':' + cleanSlug(key);
    if (!regimes.has(id)) {
      const sub = getSubcat('conditions', instId, key, null, strat);
      const node = {
        id,
        type: 'regime',
        strategy_name: strat,
        strategy_label: strategyLabelFor(strat),
        instrument: instId,
        instrument_label: instrumentMeta(instId).label,
        key,
        trend,
        volatility: vol,
        label: 'Condition: 5m trend ' + trend + ' · ' + vol + ' volatility',
        stats: emptyStats(),
        tradeIds: [],
      };
      linkToCategory(node, 'conditions', sub);
      regimes.set(id, { node, subcat: sub });
    }
    return regimes.get(id);
  };
  const getLesson = (instId, tag, label, source, strategy) => {
    const strat = isExtraStrategy(strategy) ? strategy : PAPER_STRATEGY_FIVE_MIN;
    const prefix = strategyPrefix(strat);
    const clean = cleanSlug(tag);
    const id = 'lesson:' + prefix + instId + ':' + clean;
    if (!lessons.has(id)) {
      const sub = getSubcat('lessons', instId, clean, null, strat);
      const node = {
        id,
        type: 'lesson',
        strategy_name: strat,
        strategy_label: strategyLabelFor(strat),
        instrument: instId,
        instrument_label: instrumentMeta(instId).label,
        tag: clean,
        label: label || ('Lesson: ' + clean),
        sources: [],
        occurrences: 0,
        tradeIds: [],
        what_to_do_better: [],
        summaries: [],
      };
      linkToCategory(node, 'lessons', sub);
      lessons.set(id, { node, subcat: sub });
    }
    const l = lessons.get(id);
    if (source && !l.node.sources.includes(source)) l.node.sources.push(source);
    return l;
  };

  // One instrument node per known instrument (always present, even with 0 trades).
  // The 5m engine's instrument nodes and learning use only 5m_engine calls; R1
  // gets its own strategy-scoped instrument node, setup/lesson/level/regime nodes
  // and trades sub-category so R1 wins/losses never mix with the 5m engine.
  const instrumentIds = new Set(Object.keys(INSTRUMENTS));
  const extraInstrumentIds = Object.fromEntries(EXTRA_STRATEGIES.map((s) => [s, new Set()]));
  for (const c of all) {
    const instId = instrumentIdOfCall(c);
    const strat = strategyNameOfCall(c);
    if (isExtraStrategy(strat)) extraInstrumentIds[strat].add(instId);
    else instrumentIds.add(instId);
  }
  const all5m = all.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_FIVE_MIN);
  const learningAll = deriveAllInstruments(all5m, now);
  for (const instId of instrumentIds) {
    const meta = instrumentMeta(instId);
    const sc = getSubcat('instruments', instId, 'instrument', meta.label);
    const node = {
      id: 'instrument:' + instId,
      type: 'instrument',
      strategy_name: PAPER_STRATEGY_FIVE_MIN,
      strategy_label: strategyLabelFor(PAPER_STRATEGY_FIVE_MIN),
      instrument: instId,
      label: meta.label,
      data_symbol: meta.data_symbol,
      asset: meta.asset,
      hours: meta.hours,
      stats: emptyStats(),
      tradeIds: [],
    };
    linkToCategory(node, 'instruments', sc);
    addNode(node);
    instrumentNodes.set(instId, node);
  }
  for (const strat of EXTRA_STRATEGIES) {
    for (const instId of extraInstrumentIds[strat]) {
      const meta = instrumentMeta(instId);
      const shortLabel = strategyShortLabel(strat);
      const sc = getSubcat('instruments', instId, strat, meta.label + ' · ' + shortLabel, strat);
      const node = {
        id: 'instrument:' + strat + ':' + instId,
        type: 'instrument',
        strategy_name: strat,
        strategy_label: strategyLabelFor(strat),
        instrument: instId,
        instrument_label: meta.label,
        label: meta.label + ' · ' + shortLabel,
        data_symbol: meta.data_symbol,
        asset: meta.asset,
        hours: meta.hours,
        stats: emptyStats(),
        tradeIds: [],
      };
      linkToCategory(node, 'instruments', sc);
      addNode(node);
      instrumentNodes.set(strat + ':' + instId, node);
    }
  }

  for (const c of all) {
    const pid = c.paper_id || ('paper-' + c.alert_id);
    const instId = instrumentIdOfCall(c);
    const strat = strategyNameOfCall(c);
    const isR1 = strat === PAPER_STRATEGY_R1;
    const isExtra = isExtraStrategy(strat);
    const instNode = instrumentNodes.get(strategyPrefix(strat) + instId) || instrumentNodes.get(instId);
    const snap = c.snapshot || {};
    const setupTypeName = setupTypeOfCall(c);
    const setupLabel = setupLabelOfCall(c);
    const ctx = marketContextOfCall(c);
    const alert = c.alert || {};
    const levelType = alert.level_type || setupTypeName;
    const levelPrice = alert.level_price !== undefined ? alert.level_price : (alert.level !== undefined ? alert.level : null);
    const isTake = c.paper_action === 'take';

    const nodeId = (isTake ? 'trade:' : 'call:') + pid;
    const node = {
      id: nodeId,
      type: isTake ? 'trade' : 'call',
      instrument: instId,
      instrument_label: instrumentMeta(instId).label,
      symbol: c.symbol || c.data_symbol || null,
      data_symbol: c.data_symbol || null,
      label: isTake ? tradeLabel(c) : 'SKIP' + (c.outcome ? ' (would-have ' + String(c.outcome).toUpperCase() + (c.r_multiple !== null && c.r_multiple !== undefined ? ' ' + (c.r_multiple >= 0 ? '+' : '') + c.r_multiple + 'R' : '') + ')' : ''),
      sublabel: setupLabel,
      paper_id: pid,
      alert_id: c.alert_id || null,
      loop: c.loop || null,
      strategy_name: strat,
      strategy_label: strategyLabelFor(strat),
      decision_action: c.decision_action || null,
      paper_action: c.paper_action || null,
      side: c.side || null,
      setup_type: setupTypeName,
      setup_label: setupLabel,
      level_type: levelType,
      level_price: levelPrice !== undefined ? levelPrice : null,
      entry: c.entry, stop: c.stop, target: c.target,
      lot: c.paper_lot, risk_cap_usd: c.risk_cap_usd, planned_r: c.planned_r,
      decision_at: c.decision_at || null,
      bar_time: c.bar_time || null,
      entry_bar_time: c.entry_bar_time || null,
      entry_bar_price: c.entry_bar_price !== undefined ? c.entry_bar_price : null,
      overnight_range: c.r1 && c.r1.overnight_range ? c.r1.overnight_range : null,
      pnl_usd: c.result && c.result.pnl_usd !== undefined ? c.result.pnl_usd : null,
      eval_at: c.eval_at || null,
      score_status: c.score_status || 'unscored',
      outcome: c.outcome || null,
      r_multiple: c.r_multiple !== null && c.r_multiple !== undefined ? c.r_multiple : null,
      exit_reason: (c.result && c.result.exit_reason) || null,
      exit_price: c.result && c.result.exit_price !== undefined ? c.result.exit_price : null,
      exit_at: c.result && c.result.exit_at ? c.result.exit_at : null,
      mfe_r: c.result && c.result.mfe_r !== undefined ? c.result.mfe_r : null,
      mae_r: c.result && c.result.mae_r !== undefined ? c.result.mae_r : null,
      review: c.review || null,
      chat_review: c.chat_review || null,
      snapshot: snap && Object.keys(snap).length ? snap : null,
      result: c.result || null,
      reason: c.reason || null,
      // Paper result only. Real Account B fills are separate live:<journal>
      // nodes (built below) so the model target/outcome is never shown as the
      // live trade result.
      source: 'paper',
      live: null,
      live_trade: false,
      account_number: null,
      linked_live_journal_id: (c.live && typeof c.live === 'object' && c.live.journal_id) || null,
      live_journal_id: null,
      live_lot: null,
      live_entry_price: null,
      live_exit_reason: null,
      live_exit_price: null,
      live_fees_usd: null,
      live_realized_pnl_usd: null,
      live_pnl_usd: null,
      live_closed_at: null,
      live_intent_id: null,
    };
    addNode(node);

    // Trades / skipped-calls sub-categories under the Trades category.
    const tradesSub = getSubcat('trades', instId, isTake ? 'trades' : 'skips', strategyLabelPrefix(strat) + instrumentMeta(instId).label + (isTake ? ' trades' : ' skipped calls'), strat);
    linkToCategory(node, 'trades', tradesSub);
    addSubcatTrade(tradesSub, nodeId, c);

    // Instrument link.
    if (instNode) {
      addEdge(nodeId, instNode.id, 'in_instrument', 'instrument: ' + instNode.label + ' (' + instId + ')');
      if (!instNode.tradeIds.includes(nodeId)) instNode.tradeIds.push(nodeId);
      if (isTake) {
        instNode.stats.calls++;
        instNode.stats.takes++;
        if (c.score_status === 'scored') {
          instNode.stats.closed++;
          if (c.outcome === 'win') instNode.stats.wins++;
          else if (c.outcome === 'loss') instNode.stats.losses++;
          else if (c.outcome === 'flat') instNode.stats.flats++;
          instNode.stats.net_r = Math.round((instNode.stats.net_r + (Number(c.r_multiple) || 0)) * 100) / 100;
        }
      }
    }

    // Setup node (scoped to the instrument) + hierarchy. Skipped calls link to an
    // existing setup/level/regime node but never create empty ones.
    {
      const setupKeyPrefix = strategyPrefix(strat);
      const existingSetup = setups.get('setup:' + setupKeyPrefix + instId + ':' + cleanSlug(setupTypeName));
      if (isTake || existingSetup) {
        const s = isTake ? getSetup(instId, setupTypeName, setupLabel, strat) : existingSetup;
        addEdge(nodeId, s.node.id, 'same_setup', 'same setup: ' + setupTypeName + ' (' + instId + ')');
        if (!s.node.tradeIds.includes(nodeId)) s.node.tradeIds.push(nodeId);
        if (isTake) {
          s.node.stats.calls++; s.node.stats.takes++;
          if (c.score_status === 'scored') {
            s.node.stats.closed++;
            if (c.outcome === 'win') s.node.stats.wins++;
            else if (c.outcome === 'loss') s.node.stats.losses++;
            else if (c.outcome === 'flat') s.node.stats.flats++;
            s.node.stats.net_r = Math.round((s.node.stats.net_r + (Number(c.r_multiple) || 0)) * 100) / 100;
          }
        }
        addSubcatTrade(s.subcat, nodeId, c);
      }
    }

    // Level node + hierarchy.
    {
      const levelKeyPrefix = strategyPrefix(strat);
      const levelId = 'level:' + levelKeyPrefix + instId + ':' + cleanSlug(levelType) + ':' + (levelPrice === null || levelPrice === undefined || !Number.isFinite(Number(levelPrice)) ? 'na' : String(Number(levelPrice)));
      const existingLevel = levels.get(levelId);
      if (isTake || existingLevel) {
        const lv = isTake ? getLevel(instId, levelType, levelPrice, strat) : existingLevel;
        addEdge(nodeId, lv.node.id, 'same_level', 'same level: ' + levelType + (levelPrice !== null && levelPrice !== undefined ? ' ' + levelPrice : ''));
        if (!lv.node.tradeIds.includes(nodeId)) lv.node.tradeIds.push(nodeId);
        if (isTake) {
          lv.node.stats.calls++; lv.node.stats.takes++;
          if (c.score_status === 'scored') {
            lv.node.stats.closed++;
            if (c.outcome === 'win') lv.node.stats.wins++;
            else if (c.outcome === 'loss') lv.node.stats.losses++;
            else if (c.outcome === 'flat') lv.node.stats.flats++;
            lv.node.stats.net_r = Math.round((lv.node.stats.net_r + (Number(c.r_multiple) || 0)) * 100) / 100;
          }
        }
        addSubcatTrade(lv.subcat, nodeId, c);
      }
    }

    // Condition (regime) node + hierarchy.
    {
      const trendKey = (ctx && ctx.trend_5m) || 'unknown';
      const volKey = (ctx && ctx.volatility) || 'unknown';
      const regimeKeyPrefix = strategyPrefix(strat);
      const regimeId = 'regime:' + regimeKeyPrefix + instId + ':' + cleanSlug(trendKey + '|' + volKey);
      const existingRegime = regimes.get(regimeId);
      if (isTake || existingRegime) {
        const rg = isTake ? getRegime(instId, ctx, strat) : existingRegime;
        addEdge(nodeId, rg.node.id, 'same_regime', 'same regime: 5m ' + rg.node.trend + ', ' + rg.node.volatility + ' vol (' + instId + ')');
        if (!rg.node.tradeIds.includes(nodeId)) rg.node.tradeIds.push(nodeId);
        if (isTake) {
          rg.node.stats.calls++; rg.node.stats.takes++;
          if (c.score_status === 'scored') {
            rg.node.stats.closed++;
            if (c.outcome === 'win') rg.node.stats.wins++;
            else if (c.outcome === 'loss') rg.node.stats.losses++;
            else if (c.outcome === 'flat') rg.node.stats.flats++;
            rg.node.stats.net_r = Math.round((rg.node.stats.net_r + (Number(c.r_multiple) || 0)) * 100) / 100;
          }
        }
        addSubcatTrade(rg.subcat, nodeId, c);
      }
    }

    // Lessons (auto-review failure tag + chat review tags), scoped per instrument.
    const lessonTags = [];
    const rv = c.review;
    if (rv && rv.failure_tag && rv.failure_tag !== 'pending' && rv.failure_tag !== 'no_setup') {
      lessonTags.push({ tag: rv.failure_tag, label: 'Lesson: ' + (rv.failure_label || rv.failure_tag), source: 'auto_review' });
    }
    if (c.chat_review && Array.isArray(c.chat_review.tags)) {
      for (const t of c.chat_review.tags) lessonTags.push({ tag: t, label: 'Lesson: ' + t, source: 'chat_review' });
    }
    const seenTags = new Set();
    for (const lt of lessonTags) {
      if (!lt.tag || seenTags.has(lt.tag)) continue;
      seenTags.add(lt.tag);
      const l = getLesson(instId, lt.tag, lt.label, lt.source, strat);
      const ln = l.node;
      if (!ln.tradeIds.includes(nodeId)) {
        ln.tradeIds.push(nodeId);
        ln.occurrences++;
        if (rv && rv.failure_tag === lt.tag) {
          if (rv.summary && ln.summaries.length < 5) ln.summaries.push(rv.summary);
          for (const b of rv.what_to_do_better || []) if (!ln.what_to_do_better.includes(b)) ln.what_to_do_better.push(b);
        }
        if (c.chat_review && c.chat_review.note && ln.sources.includes('chat_review')) {
          const note = 'Chat: ' + String(c.chat_review.note).slice(0, 400);
          if (!ln.what_to_do_better.includes(note)) ln.what_to_do_better.push(note);
        }
        const ftKey = strategyPrefix(strat) + instId + '|' + cleanSlug(lt.tag);
        failureTrades.set(ftKey, (failureTrades.get(ftKey) || []).concat(nodeId));
      }
      addEdge(nodeId, ln.id, 'lesson_from_trade', 'lesson from trade: ' + ln.tag + ' (' + instId + ')');
      addSubcatTrade(l.subcat, nodeId, c);
    }

    if (isTake) {
      if (isExtra) {
        if (isR1) tradesR1.push(c);
        else if (strat === PAPER_STRATEGY_EMA02) tradesEma02.push(c);
        else tradesBtcTrend.push(c);
      } else {
        trades.push(c);
      }
    }
  }

  // Direct trade/call-to-trade edges for the same failure reason, per instrument.
  for (const [key, ids] of failureTrades.entries()) {
    const tag = key.split('|').slice(1).join('|');
    for (let i = 1; i < ids.length; i++) addEdge(ids[i - 1], ids[i], 'same_failure', 'same failure reason: ' + tag);
  }

  // Research knowledge notes: instrument-scoped, sourced, UNVERIFIED until tested.
  // They never change stats, weights or any paper-loop setting.
  let knowledgeCount = 0;
  const knowledgeSource = loadKnowledgeNotes();
  for (const kn of knowledgeSource.notes) {
    if (!kn || !kn.slug) continue;
    const instId = kn.instrument || 'btc';
    const topic = cleanSlug(kn.topic || 'general');
    const slug = cleanSlug(kn.slug);
    const id = 'knowledge:' + instId + ':' + slug;
    if (nodeIds.has(id)) continue;
    const sc = getSubcat('knowledge', instId, topic, null);
    const node = {
      id,
      type: 'knowledge',
      instrument: instId,
      instrument_label: instrumentMeta(instId).label,
      slug,
      topic,
      rank: kn.rank !== undefined ? kn.rank : null,
      title: kn.title || slug,
      label: 'Knowledge: ' + (kn.title || slug),
      idea: kn.idea || '',
      applies: kn.applies || '',
      source_url: kn.source_url || '',
      source_name: kn.source_name || '',
      source_author: kn.source_author || '',
      source_date: kn.source_date || '',
      evidence: kn.evidence || 'weak',
      evidence_note: kn.evidence_note || '',
      anecdote: !!kn.anecdote,
      test_plan: kn.test_plan || '',
      status: kn.status || 'unverified',
      verified: false,
    };
    linkToCategory(node, 'knowledge', sc);
    if (!sc.nodeIds.includes(id)) sc.nodeIds.push(id);
    const instNode = instrumentNodes.get(instId);
    if (instNode) {
      addEdge(id, instNode.id, 'about_instrument', 'about: ' + instNode.label + ' (' + instId + ')');
      if (!instNode.tradeIds.includes(id)) instNode.tradeIds.push(id);
    }
    knowledgeCount++;
  }

  // ---- live Account B trades: own nodes with own prices, fees and P&L ----
  for (const e of liveList) {
    const id = String(e.id || '');
    if (!id) continue;
    const ex = e.execution && typeof e.execution === 'object' ? e.execution : {};
    const out = e.outcome && typeof e.outcome === 'object' ? e.outcome : {};
    const dec = e.decision && typeof e.decision === 'object' ? e.decision : {};
    const instId = e.instrument ? String(e.instrument) : (String(e.data_symbol || '').includes('BTC') ? 'btc' : 'ndx');
    const meta = instrumentMeta(instId);
    const instNode = instrumentNodes.get(instId);
    const side = dec.side === 'short' || ex.side === 'short' || e.direction_hint === 'short' ? 'short' : 'long';
    const num = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);
    const entry = num(ex.entry_price ?? e.price ?? out.entry_price);
    const stop = num(dec.stop ?? ex.stop ?? out.stop);
    const target = num(dec.target ?? ex.target ?? out.target);
    const lot = num(ex.lot ?? ex.lots ?? out.lot ?? dec.lot ?? dec.lots);
    const exit = num(ex.exit_price ?? out.exit_price);
    const entryFee = num(ex.entry_fee_usd ?? out.entry_fee_usd);
    const exitFee = num(ex.exit_fee_usd ?? out.exit_fee_usd);
    const fees = num(ex.fees_usd ?? out.fees_usd);
    const realized = num(ex.realized_pnl_usd ?? out.realized_pnl_usd);
    const pnl = num(ex.pnl_usd ?? out.pnl_usd);
    const rMultiple = num(ex.r_multiple ?? out.r_multiple);
    const plannedRisk = num(ex.risk_at_stop_usd ?? out.planned_risk_usd);
    const closedAt = ex.closed_at || out.closed_at || null;
    const openedAt = ex.filled_at || out.opened_at || e.created_at || null;
    const closed = out.closed === true || ex.status === 'closed' || !!closedAt;
    const exitUnknown = closed && exit === null;
    const outcome = !closed ? null : (pnl === null ? 'unknown' : (pnl > 0 ? 'win' : (pnl < 0 ? 'loss' : 'flat')));
    const label = 'LIVE ' + side.toUpperCase() + ' ' + (entry !== null ? entry : '—') + ' → ' + (exit !== null ? exit : (closed ? 'EXIT UNKNOWN' : 'open')) + (closed ? ' · ' + (outcome === 'unknown' ? 'EXIT UNKNOWN' : String(outcome).toUpperCase() + (pnl !== null ? ' ' + (pnl >= 0 ? '+$' : '-$') + Math.abs(pnl).toFixed(2) : '')) : ' OPEN');
    const node = {
      id: 'live:' + id,
      type: 'trade',
      source: 'live',
      instrument: instId,
      instrument_label: meta.label,
      symbol: e.symbol || 'NAS100-PERP',
      data_symbol: e.data_symbol || meta.data_symbol,
      label,
      sublabel: e.level_label || ('Live trade · Account ' + (e.account_number || '1002')),
      paper_id: null,
      alert_id: null,
      loop: 'live',
      journal_id: id,
      live_journal_id: id,
      account_number: e.account_number || '1002',
      live_trade: true,
      live: { journal_id: id, account_number: e.account_number || '1002', entry_price: entry, exit_price: exit, exit_reason: ex.exit_reason || out.exit_reason || null, fees_usd: fees, realized_pnl_usd: realized, pnl_usd: pnl, closed_at: closedAt, outcome },
      decision_action: 'take',
      paper_action: 'take',
      side,
      setup_type: 'live_5m_call',
      setup_label: 'Live 5m call (Account B)',
      level_type: e.level_type || 'live_5m_call',
      level_price: entry,
      entry, entry_price: entry, stop, target,
      lot, lots: lot,
      planned_risk_usd: plannedRisk,
      risk_at_stop_usd: plannedRisk,
      decision_at: e.created_at || null,
      opened_at: openedAt,
      closed_at: closedAt,
      score_status: closed ? (pnl === null ? 'unknown' : 'scored') : 'pending',
      outcome,
      r_multiple: rMultiple,
      exit_reason: ex.exit_reason || out.exit_reason || null,
      exit_reason_platform: ex.exit_reason_platform || out.exit_reason_raw || out.exit_reason_platform || null,
      exit_price: exit,
      exit_at: closedAt,
      exit_unknown: exitUnknown,
      exit_price_unknown: exitUnknown,
      readback_missing_exit: ex.readback_missing_exit === true || out.readback_missing_exit === true || exitUnknown,
      readback_source: ex.readback_source || out.readback_source || null,
      fees_usd: fees,
      entry_fee_usd: entryFee,
      exit_fee_usd: exitFee,
      gross_realized_pnl_usd: num(ex.gross_realized_pnl_usd ?? out.gross_realized_pnl_usd),
      realized_pnl_usd: realized,
      pnl_usd: pnl,
      net_pnl_usd: pnl,
      live_lot: lot,
      live_entry_price: entry,
      live_exit_price: exit,
      live_exit_reason: ex.exit_reason || out.exit_reason || null,
      live_fees_usd: fees,
      live_realized_pnl_usd: realized,
      live_pnl_usd: pnl,
      live_closed_at: closedAt,
      live_intent_id: e.intent_id || ex.intent_id || null,
      exit_leg: ex.exit_leg || out.exit_leg || null,
    };
    addNode(node);
    const liveSub = getSubcat('trades', instId, 'live', meta.label + ' live trades');
    linkToCategory(node, 'trades', liveSub);
    if (!liveSub.tradeIds.includes(node.id)) liveSub.tradeIds.push(node.id);
    liveSub.stats.calls++;
    liveSub.stats.takes++;
    if (closed) {
      liveSub.stats.closed++;
      liveCounters.closed++;
      if (outcome === 'win') liveSub.stats.wins++;
      else if (outcome === 'loss') liveSub.stats.losses++;
      else if (outcome === 'flat') liveSub.stats.flats++;
      else liveCounters.unknownExits++;
      if (rMultiple !== null) liveSub.stats.net_r = Math.round((liveSub.stats.net_r + rMultiple) * 100) / 100;
      if (pnl !== null) liveCounters.realizedPnlUsd = Math.round((liveCounters.realizedPnlUsd + pnl) * 1e6) / 1e6;
    }
    if (instNode) {
      addEdge(node.id, instNode.id, 'in_instrument', 'instrument: ' + instNode.label + ' (' + instId + ')');
      if (!instNode.tradeIds.includes(node.id)) instNode.tradeIds.push(node.id);
    }
    const linkedPid = e.paper_call_id || ex.paper_call_id || null;
    if (linkedPid && nodeIds.has('trade:' + linkedPid)) {
      addEdge(node.id, 'trade:' + linkedPid, 'live_of_paper_call', 'live execution of paper call ' + linkedPid);
    }
  }

  const lessonList = Array.from(lessons.values())
    .map((x) => x.node)
    .sort((a, b) => b.occurrences - a.occurrences)
    .map((l) => ({
      id: l.id,
      tag: l.tag,
      label: l.label,
      strategy_name: l.strategy_name || PAPER_STRATEGY_FIVE_MIN,
      strategy_label: l.strategy_label || strategyLabelFor(l.strategy_name || PAPER_STRATEGY_FIVE_MIN),
      instrument: l.instrument,
      instrument_label: l.instrument_label,
      occurrences: l.occurrences,
      sources: l.sources,
      tradeIds: l.tradeIds,
      what_to_do_better: l.what_to_do_better,
      summaries: l.summaries,
      category_id: l.category_id,
      subcategory_id: l.subcategory_id,
    }));

  const edgeTypeCounts = {};
  for (const e of edges) edgeTypeCounts[e.type] = (edgeTypeCounts[e.type] || 0) + 1;
  const nodeTypeCounts = {};
  for (const n of nodes) nodeTypeCounts[n.type] = (nodeTypeCounts[n.type] || 0) + 1;

  const summarizeStrategy = (strat, list) => {
    const takes = list.filter((c) => c.paper_action === 'take');
    const closed = takes.filter((c) => c.score_status === 'scored');
    const wins = closed.filter((c) => c.outcome === 'win').length;
    const losses = closed.filter((c) => c.outcome === 'loss').length;
    const flats = closed.filter((c) => c.outcome === 'flat').length;
    const decided = wins + losses;
    const netR = closed.reduce((s, c) => s + (Number(c.r_multiple) || 0), 0);
    const netUsd = closed.reduce((s, c) => s + (Number(c.result && c.result.pnl_usd) || 0), 0);
    return {
      strategy_name: strat,
      strategy_label: strategyLabelFor(strat),
      calls: list.length,
      takes: takes.length,
      skips: list.filter((c) => c.paper_action === 'skip').length,
      closed: closed.length,
      open: takes.filter((c) => c.score_status === 'pending').length,
      wins, losses, flats,
      win_rate: decided > 0 ? Math.round((wins / decided) * 100) / 100 : null,
      net_r: Math.round(netR * 100) / 100,
      net_usd: Math.round(netUsd * 1e6) / 1e6,
    };
  };
  const strategiesOut = {
    [PAPER_STRATEGY_FIVE_MIN]: summarizeStrategy(PAPER_STRATEGY_FIVE_MIN, all5m),
    [PAPER_STRATEGY_R1]: summarizeStrategy(PAPER_STRATEGY_R1, all.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_R1)),
    [PAPER_STRATEGY_EMA02]: summarizeStrategy(PAPER_STRATEGY_EMA02, all.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_EMA02)),
  };
  for (const s of BTC_TREND_STRATEGIES) strategiesOut[s] = summarizeStrategy(s, all.filter((c) => strategyNameOfCall(c) === s));

  // Per-instrument summary: stats + learned settings (derived only from that instrument's closed takes).
  const instrumentsOut = {};
  const byInstrument = {};
  for (const instId of instrumentIds) {
    const l = learningAll[instId];
    const meta = instrumentMeta(instId);
    instrumentsOut[instId] = {
      id: instId,
      label: meta.label,
      data_symbol: meta.data_symbol,
      asset: meta.asset,
      hours: meta.hours,
      node_id: 'instrument:' + instId,
      stats: l.stats,
      sample: l.sample,
      learned_settings: l.settings,
      generated_at: l.generated_at,
    };
    byInstrument[instId] = {
      calls: l.stats.calls,
      takes: l.stats.takes,
      closed: l.stats.closed,
      open: l.stats.pending,
      wins: l.stats.wins,
      losses: l.stats.losses,
      flats: l.stats.flats,
      net_r: l.stats.net_r,
      win_rate: l.stats.win_rate,
      stop_atr_multiple: l.settings.stop_atr_multiple,
      stop_atr_multiple_source: l.settings.stop_atr_multiple_source,
      target_rule: l.settings.target_rule,
      target_rule_label: l.settings.target_rule_label,
      target_rule_source: l.settings.target_rule_source,
      avoid_sides: l.settings.avoid_sides,
    };
  }

  return {
    schema: 'vest-bot-memory-graph-v1',
    generated_at: new Date(now).toISOString(),
    mode: 'paper',
    note: 'Trading memory graph. Categories → sub-categories → nodes → trades. Learning is scoped per instrument and strategy: the 5m engine, R1 sweep (r1_sweep), ema-02 forward (ema-02) and the passed BTC trend rules (btc-trend-r1, r3, r4, r5, r6, r7, r8, r9, r10) each have separate strategy nodes/stats so their wins and losses never mix. Paper mode only. No real orders.',
    stats: {
      nodes: nodes.length,
      edges: edges.length,
      trades: trades.length,
      calls: all5m.length,
      skipped_calls: all5m.filter((c) => c.paper_action !== 'take').length,
      closed_trades: trades.filter((c) => c.score_status === 'scored').length,
      open_trades: trades.filter((c) => c.score_status === 'pending').length,
      wins: trades.filter((c) => c.outcome === 'win').length,
      losses: trades.filter((c) => c.outcome === 'loss').length,
      flats: trades.filter((c) => c.outcome === 'flat').length,
      net_r: Math.round(trades.reduce((s, c) => s + (Number(c.r_multiple) || 0), 0) * 100) / 100,
      strategies: strategiesOut,
      all_calls: all.length,
      r1_calls: all.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_R1).length,
      r1_trades: tradesR1.length,
      ema02_calls: all.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_EMA02).length,
      ema02_trades: tradesEma02.length,
      btc_trend_calls: all.filter((c) => BTC_TREND_STRATEGIES.includes(strategyNameOfCall(c))).length,
      btc_trend_trades: tradesBtcTrend.length,
      strategy_instruments: EXTRA_STRATEGIES.reduce((sum, s) => sum + extraInstrumentIds[s].size, 0),
      setups: setups.size,
      levels: levels.size,
      regimes: regimes.size,
      lessons: lessons.size,
      knowledge: knowledgeCount,
      categories: categories.size,
      subcategories: subcats.size,
      instruments: instrumentIds.size,
      by_instrument: byInstrument,
      node_types: nodeTypeCounts,
      edge_types: edgeTypeCounts,
      live_trades: liveList.length,
      live_closed_trades: liveCounters.closed,
      live_open_trades: liveList.length - liveCounters.closed,
      live_unknown_exits: liveCounters.unknownExits,
      live_realized_pnl_usd: liveCounters.realizedPnlUsd,
    },
    categories: Array.from(categories.values()).map((c) => ({ id: c.id, slug: c.slug, label: c.label, order: c.order, subcategoryIds: c.subcategoryIds.slice(), nodeIds: c.nodeIds.slice() })),
    instruments: instrumentsOut,
    nodes,
    edges,
    lessons: lessonList,
  };
}

/* Small cache of only the graph stats (file size + mtime key). /api/state only
 * needs stats, so the full 7.5 MB graph object is not kept in memory. */
const GRAPH_STATS_CACHE = { file: null, size: -1, mtimeMs: -1, value: null };

export async function readMemoryGraphStats(dataRoot) {
  const file = memoryGraphFile(dataRoot);
  try {
    const st = await fs.stat(file);
    if (GRAPH_STATS_CACHE.file === file && GRAPH_STATS_CACHE.size === st.size && GRAPH_STATS_CACHE.mtimeMs === st.mtimeMs) return GRAPH_STATS_CACHE.value;
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    const value = { stats: parsed && parsed.stats ? parsed.stats : null, generated_at: parsed ? parsed.generated_at || null : null };
    GRAPH_STATS_CACHE.file = file;
    GRAPH_STATS_CACHE.size = st.size;
    GRAPH_STATS_CACHE.mtimeMs = st.mtimeMs;
    GRAPH_STATS_CACHE.value = value;
    return value;
  } catch (err) {
    return null;
  }
}

export async function readMemoryGraph(dataRoot) {
  try {
    const text = await fs.readFile(memoryGraphFile(dataRoot), 'utf8');
    return JSON.parse(text);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    return null;
  }
}

export async function writeMemoryGraph(dataRoot, graph) {
  await fs.mkdir(dataRoot, { recursive: true });
  const file = memoryGraphFile(dataRoot);
  // atomicWriteJson: queued write, unique temp file, rename retry on
  // EPERM/EBUSY/EACCES (Windows file lock) and temp cleanup on failure.
  await atomicWriteJson(file, graph);
  return file;
}

export async function syncMemoryGraph(dataRoot, calls, nowMs, liveTrades) {
  const graph = buildMemoryGraph(calls, nowMs, liveTrades);
  await writeMemoryGraph(dataRoot, graph);
  return graph;
}

export function searchMemoryGraph(graph, query, limit = 50) {
  const q = String(query || '').trim().toLowerCase();
  const g = graph || { nodes: [], edges: [] };
  if (!q) return { query: '', count: 0, nodes: [] };
  const terms = q.split(/\s+/).filter(Boolean);
  const hay = (n) => {
    const parts = [n.id, n.type, n.label, n.sublabel, n.paper_id, n.alert_id, n.journal_id, n.setup_type, n.setup_label, n.outcome, n.score_status, n.side, n.tag, n.exit_reason, n.exit_reason_platform, n.reason, n.instrument, n.instrument_label, n.key, n.category_slug, n.level_type, n.live_journal_id, n.linked_live_journal_id, n.live_exit_reason, n.live_intent_id, n.exit_price !== null && n.exit_price !== undefined ? String(n.exit_price) : null, n.pnl_usd !== null && n.pnl_usd !== undefined ? String(n.pnl_usd) : null, n.live_exit_price !== null && n.live_exit_price !== undefined ? String(n.live_exit_price) : null, n.live_fees_usd !== null && n.live_fees_usd !== undefined ? String(n.live_fees_usd) : null, n.live_realized_pnl_usd !== null && n.live_realized_pnl_usd !== undefined ? String(n.live_realized_pnl_usd) : null, n.live_closed_at, n.readback_source, n.exit_unknown ? 'exit unknown' : null, n.live_trade ? 'live trade' : null];
    if (n.review) parts.push(n.review.summary, n.review.failure_tag, n.review.failure_label, (n.review.what_to_do_better || []).join(' '));
    if (n.chat_review) parts.push(n.chat_review.note, (n.chat_review.tags || []).join(' '));
    if (n.what_to_do_better) parts.push(n.what_to_do_better.join(' '), (n.summaries || []).join(' '));
    if (n.snapshot) parts.push(JSON.stringify(n.snapshot.setup || {}));
    if (n.type === 'knowledge') parts.push(n.title, n.idea, n.applies, n.topic, n.evidence, n.test_plan, n.source_name, n.source_url);
    return parts.filter(Boolean).join(' ').toLowerCase();
  };
  const hits = [];
  for (const n of g.nodes || []) {
    const h = hay(n);
    if (terms.every((t) => h.includes(t))) hits.push(n);
  }
  const order = { trade: 0, call: 1, lesson: 2, knowledge: 2, setup: 3, regime: 4, level: 5, instrument: 6, category: 7, subcategory: 8 };
  hits.sort((a, b) => (order[a.type] ?? 9) - (order[b.type] ?? 9));
  return { query: q, count: hits.length, nodes: hits.slice(0, limit) };
}
