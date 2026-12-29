/*
 * Obsidian vault writer for the Vest bot trading memory (paper mode, Account A).
 *
 * Turns the same paper ledger + memory graph into plain Markdown notes linked
 * with [[wikilinks]], so the bot can keep writing to an Obsidian vault while
 * the interactive /memory page and data/memory-graph.json still work.
 *
 * Folders: Trades/, Setups/, Lessons/, Conditions/, Reviews/, Days/ + Home.md.
 * Writes are deterministic and idempotent: a note is only rewritten when its
 * content changes. Paper only: this module never sends an order.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMemoryGraph, loadKnowledgeNotes } from './graph.mjs';
import { instrumentMeta, TARGET_RULE_LABEL } from './learning.mjs';

export const VAULT_FOLDERS = ['Trades', 'Setups', 'Lessons', 'Knowledge', 'Conditions', 'Reviews', 'Days', 'Instruments', 'Categories'];

/* Default vault location: VEST_BOT_VAULT, else <data>/vault when
 * VEST_BOT_DATA is set, else <template>/VestBotVault. */
export function defaultVaultRoot(opts = {}) {
  if (opts.vaultRoot) return path.resolve(opts.vaultRoot);
  if (process.env.VEST_BOT_VAULT) return path.resolve(process.env.VEST_BOT_VAULT);
  if (process.env.VEST_BOT_DATA) return path.join(path.resolve(process.env.VEST_BOT_DATA), 'vault');
  const templateRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  return path.join(templateRoot, 'VestBotVault');
}

/* Obsidian-safe file name: no <>:"/\|?*#^[] control chars, trimmed dots/spaces. */
export function safeName(value, maxLen = 120) {
  let s = String(value === null || value === undefined ? '' : value)
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>:"/\\|?*#^\[\]]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '');
  if (s.length > maxLen) s = s.slice(0, maxLen).replace(/[ .]+$/g, '');
  return s || 'untitled';
}

function isoDay(iso) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}
function utcStamp(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return 'unknown time';
  const p = d.toISOString();
  return p.slice(0, 10) + ' ' + p.slice(11, 16) + 'Z';
}
function ymdhms(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return 'unknown';
  const p = d.toISOString();
  return p.slice(0, 10) + ' ' + p.slice(11, 16) + 'Z';
}

function tradeNoteName(c) {
  const when = utcStamp(c.decision_at || c.eval_at || c.bar_time || c.recorded_at);
  const side = c.side ? String(c.side)[0].toUpperCase() + String(c.side).slice(1).toLowerCase() : 'Trade';
  const pid = String(c.paper_id || ('paper-' + (c.alert_id || 'unknown'))).replace(/^paper-/, '');
  return safeName('Trade ' + when + ' ' + side + ' ' + pid, 140);
}
/* NDX keeps the original note names (existing vault notes stay valid). Other
 * instruments get their symbol appended so BTC and NDX never share a note. */
function instSuffix(instId) {
  const id = instId || 'ndx';
  return id === 'ndx' ? '' : ' ' + instrumentMeta(id).label;
}
function setupNoteName(type, instId) {
  return safeName('Setup ' + (type || 'unknown') + instSuffix(instId));
}
function conditionNoteName(trend, vol, instId) {
  return safeName('Condition 5m ' + (trend || 'unknown') + ' ' + (vol || 'unknown') + ' volatility' + instSuffix(instId));
}
function lessonNoteName(tag, instId) {
  return safeName('Lesson ' + (tag || 'unknown') + instSuffix(instId));
}
function knowledgeNoteName(n) {
  return safeName('Knowledge ' + (n.slug || 'note') + instSuffix(n.instrument || 'btc'));
}
function instrumentNoteName(instId) {
  return safeName('Instrument ' + instrumentMeta(instId).label);
}
function categoryNoteName(label) {
  return safeName('Category ' + (label || 'unknown'));
}
function subcatNoteName(sc) {
  return safeName('Subcategory ' + (sc.category_slug || '') + ' ' + (sc.label || sc.key || 'unknown'));
}
function reviewNoteName(c) {
  return safeName('Review ' + tradeNoteName(c).replace(/^Trade /, ''), 140);
}
function dayNoteName(dayKey) {
  return safeName('Day ' + dayKey);
}

function cleanTag(t) {
  return String(t || '').trim().toLowerCase().replace(/[^a-z0-9_/-]+/g, '-').replace(/^-+|-+$/g, '') || 'untagged';
}
function uniqueTags(list) {
  const out = [];
  for (const t of list || []) {
    const c = cleanTag(t);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

/* ---------- frontmatter ---------- */
function yamlScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return '[' + v.map(yamlScalar).join(', ') + ']';
  return JSON.stringify(String(v));
}
function frontmatter(obj) {
  const lines = ['---'];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    lines.push(k + ': ' + yamlScalar(v));
  }
  lines.push('---');
  return lines.join('\n');
}
function link(name, alias) {
  if (!name) return '';
  const target = safeName(name, 200);
  return alias ? '[[' + target + '|' + String(alias).replace(/[\[\]|]/g, ' ') + ']]' : '[[' + target + ']]';
}
function mdCell(v) {
  return String(v === null || v === undefined ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
function bulletList(items) {
  return (items || []).filter(Boolean).map((x) => '- ' + String(x).replace(/\r?\n/g, ' '));
}
function fmtNum(n, d = 2) {
  if (n === null || n === undefined || n === '' || !Number.isFinite(Number(n))) return '—';
  return Number(n).toFixed(d);
}

/* ---------- build all notes in memory ---------- */
function latestCalls(calls) {
  const map = new Map();
  for (const c of Array.isArray(calls) ? calls : []) {
    if (!c || c.test === true) continue;
    const key = c.paper_id || (c.alert_id ? 'paper-' + c.alert_id : null);
    if (!key) continue;
    map.set(key, c);
  }
  return Array.from(map.values()).sort((a, b) => (Number(a.decision_at_ms) || 0) - (Number(b.decision_at_ms) || 0));
}

function callDay(c) {
  if (c.day_key) return c.day_key;
  if (c.ny_date) return c.ny_date;
  if (c.session && c.session.ny_date) return c.session.ny_date;
  if (c.alert && c.alert.session && c.alert.session.ny_date) return c.alert.session.ny_date;
  return isoDay(c.decision_at || c.eval_at || c.bar_time || c.recorded_at) || 'unknown-day';
}

export function buildVaultNotes(calls, graph, nowMs) {
  const g = graph || buildMemoryGraph(calls, nowMs);
  const latest = latestCalls(calls);
  const byPid = new Map(latest.map((c) => [c.paper_id || ('paper-' + c.alert_id), c]));
  const notes = []; // { folder, name, relPath, content }
  const add = (folder, name, body, fm) => {
    notes.push({ folder, name, relPath: folder ? folder + '/' + name + '.md' : name + '.md', content: frontmatter(fm) + '\n\n' + body.replace(/\s+$/g, '') + '\n' });
  };

  const tradeNodes = (g.nodes || []).filter((n) => n.type === 'trade');
  const setupNodes = (g.nodes || []).filter((n) => n.type === 'setup');
  const regimeNodes = (g.nodes || []).filter((n) => n.type === 'regime');
  const instrumentNodes = (g.nodes || []).filter((n) => n.type === 'instrument');
  const categoryNodes = (g.nodes || []).filter((n) => n.type === 'category');
  const subcatNodes = (g.nodes || []).filter((n) => n.type === 'subcategory');
  const lessons = g.lessons || [];
  const knowledgeNodes = (g.nodes || []).filter((n) => n.type === 'knowledge').sort((a, b) => (a.rank === null || a.rank === undefined ? 999 : a.rank) - (b.rank === null || b.rank === undefined ? 999 : b.rank));

  // Trades (paper takes only: open or closed).
  const tradeNameByPid = new Map();
  for (const n of tradeNodes) tradeNameByPid.set(n.paper_id, tradeNoteName(byPid.get(n.paper_id) || n));
  const lessonTrades = new Map();
  for (const l of lessons) {
    lessonTrades.set(l.id || l.tag, (l.tradeIds || []).map((id) => String(id).replace(/^trade:/, '')));
  }
  const lessonsByTrade = new Map();
  for (const l of lessons) {
    for (const tid of l.tradeIds || []) {
      const pid = String(tid).replace(/^trade:/, '');
      if (!lessonsByTrade.has(pid)) lessonsByTrade.set(pid, []);
      lessonsByTrade.get(pid).push(l);
    }
  }

  for (const n of tradeNodes) {
    const c = byPid.get(n.paper_id) || {};
    const tName = tradeNameByPid.get(n.paper_id);
    const dName = dayNoteName(callDay(c));
    const instId = n.instrument || 'ndx';
    const sName = setupNoteName(n.setup_type || 'unknown', instId);
    const iName = instrumentNoteName(instId);
    const ctx = (n.snapshot && n.snapshot.market_context) || (c.alert && c.alert.market_context) || {};
    const condName = conditionNoteName(ctx.trend_5m || 'unknown', ctx.volatility || 'unknown', instId);
    const rv = n.review || c.review || null;
    const cr = n.chat_review || c.chat_review || null;
    const res = n.result || c.result || {};
    const snap = n.snapshot || c.snapshot || {};
    const tags = uniqueTags([
      ...(rv && Array.isArray(rv.tags) ? rv.tags : []),
      ...(cr && Array.isArray(cr.tags) ? cr.tags : []),
      n.outcome || 'open',
      n.side || '',
      n.setup_type || '',
      'instrument-' + instId,
    ]);
    const myLessons = lessonsByTrade.get(n.paper_id) || [];
    const reviewName = cr ? reviewNoteName(c) : null;
    const resultText = n.outcome ? String(n.outcome).toUpperCase() + (n.r_multiple !== null && n.r_multiple !== undefined ? ' (' + (n.r_multiple >= 0 ? '+' : '') + n.r_multiple + 'R)' : '') : (n.score_status === 'pending' || c.score_status === 'pending' ? 'OPEN' : 'UNSCORED');

    const fm = {
      type: 'trade',
      trade_id: n.paper_id,
      alert_id: n.alert_id || null,
      instrument: instId,
      instrument_note: link(iName),
      source: n.loop === '5m_eval' ? '5m_loop' : (n.loop ? n.loop : 'alert'),
      status: n.score_status || 'unscored',
      result: n.outcome || (n.score_status === 'pending' ? 'open' : 'none'),
      r: n.r_multiple !== null && n.r_multiple !== undefined ? Number(n.r_multiple) : null,
      planned_r: n.planned_r !== null && n.planned_r !== undefined ? Number(n.planned_r) : null,
      side: n.side || null,
      setup: n.setup_type || 'unknown',
      setup_note: link(sName),
      condition_note: link(condName),
      day_note: link(dName),
      date: isoDay(n.decision_at || c.decision_at) || callDay(c),
      opened: n.decision_at || c.decision_at || null,
      closed: res.closed_at_ms ? new Date(res.closed_at_ms).toISOString() : null,
      entry: n.entry !== undefined ? n.entry : null,
      stop: n.stop !== undefined ? n.stop : null,
      target: n.target !== undefined ? n.target : null,
      lot: n.lot !== undefined ? n.lot : null,
      risk_cap_usd: n.risk_cap_usd !== undefined ? n.risk_cap_usd : null,
      exit_reason: n.exit_reason || null,
      exit_price: n.exit_price !== undefined ? n.exit_price : null,
      mfe_r: n.mfe_r !== undefined ? n.mfe_r : null,
      mae_r: n.mae_r !== undefined ? n.mae_r : null,
      review_tag: rv && rv.failure_tag ? rv.failure_tag : null,
      tags,
    };

    const body = [];
    body.push('# ' + tName);
    body.push('');
    body.push('**' + String(n.side || '').toUpperCase() + '** · ' + resultText + ' · paper trade (no real order)');
    body.push('');
    body.push('## Links');
    body.push('- Instrument: ' + link(iName, instrumentMeta(instId).label));
    body.push('- Setup: ' + link(sName));
    body.push('- Condition: ' + link(condName));
    body.push('- Day: ' + link(dName));
    for (const l of myLessons) body.push('- Lesson: ' + link(lessonNoteName(l.tag, l.instrument || instId)));
    if (reviewName) body.push('- Chat review: ' + link(reviewName));
    body.push('');
    body.push('## Why it was taken');
    body.push(snap.why || c.reason || (c.snapshot && c.snapshot.why) || '—');
    body.push('');
    body.push('## Snapshot');
    body.push('- Setup: ' + (n.setup_label || n.setup_type || 'unknown'));
    body.push('- Side: ' + (n.side || '—') + ' · entry type: ' + ((snap.levels && snap.levels.entry_type) || (c.entry_type || 'market')));
    body.push('- Entry: ' + fmtNum(n.entry) + ' · stop: ' + fmtNum(n.stop) + ' · target: ' + fmtNum(n.target));
    body.push('- Lot: ' + fmtNum(n.lot, 4) + ' · risk cap info: $' + fmtNum(n.risk_cap_usd) + ' · planned R: ' + fmtNum(n.planned_r));
    body.push('- Market context: 5m trend ' + (ctx.trend_5m || 'unknown') + ' · volatility ' + (ctx.volatility || 'unknown') + ' · session ' + (ctx.session_ny || 'unknown') + (ctx.atr_14 !== undefined ? ' · ATR14 ' + fmtNum(ctx.atr_14) : ''));
    if (snap.quote) body.push('- Quote at decision: bid ' + snap.quote.bid + ' / ask ' + snap.quote.ask + ' (' + (snap.quote.source || 'quote') + ', ' + (snap.quote.at || '—') + ')');
    body.push('- Times: bar ' + (n.bar_time || '—') + ' · eval ' + (n.eval_at || n.decision_at || '—'));
    const conds = (snap.setup && Array.isArray(snap.setup.rule_conditions) && snap.setup.rule_conditions) || (snap.rule_conditions || []);
    if (conds.length) {
      body.push('');
      body.push('### Rule conditions');
      body.push(...bulletList(conds));
    }
    body.push('');
    body.push('## Outcome');
    if (res.outcome || n.outcome) {
      body.push('- Result: **' + resultText + '** · exit reason: ' + (res.exit_reason || n.exit_reason || 'unknown'));
      body.push('- Exit price: ' + fmtNum(res.exit_price !== undefined ? res.exit_price : n.exit_price) + ' · exit at: ' + (res.exit_at || (res.closed_at_ms ? new Date(res.closed_at_ms).toISOString() : '—')));
      if (res.hit_at) body.push('- Hit at: ' + res.hit_at + ' (bar ' + res.hit_bar_t + ') · bars used: ' + (res.bars_used !== undefined ? res.bars_used : '—'));
      body.push('- MFE: ' + (res.mfe_points !== undefined && res.mfe_points !== null ? fmtNum(res.mfe_points) + ' pts (' + fmtNum(res.mfe_r) + 'R)' : 'unknown') + ' · MAE: ' + (res.mae_points !== undefined && res.mae_points !== null ? fmtNum(res.mae_points) + ' pts (' + fmtNum(res.mae_r) + 'R)' : 'unknown'));
      if (res.note) body.push('- Note: ' + res.note);
    } else {
      body.push('- Trade is still open. Score note: ' + (c.score_note || 'waiting for target/stop/24h time limit') + '.');
    }
    body.push('');
    body.push('## Auto-review');
    if (rv) {
      body.push('- Tag: `' + (rv.failure_tag || 'unknown') + '`' + (rv.failure_label ? ' — ' + rv.failure_label : ''));
      if (rv.summary) body.push('- Summary: ' + rv.summary);
      if (Array.isArray(rv.what_to_do_better) && rv.what_to_do_better.length) {
        body.push('- What to do better:');
        body.push(...bulletList(rv.what_to_do_better).map((x) => '  ' + x));
      }
    } else {
      body.push('- No auto-review yet (trade open or not scored).');
    }
    if (cr) {
      body.push('');
      body.push('## Chat review');
      body.push('- Reviewer: ' + (cr.reviewer || 'chat') + ' · at: ' + (cr.at || '—') + ' · tags: ' + ((cr.tags || []).join(', ') || '—'));
      if (reviewName) body.push('- Review note: ' + link(reviewName));
      body.push('');
      body.push(...String(cr.note || '').split(/\r?\n/));
    }
    body.push('');
    body.push('## Related trades');
    const myLessonIds = new Set(myLessons.map((l) => l.id));
    const related = tradeNodes.filter((x) => {
      if (x.paper_id === n.paper_id) return false;
      if ((x.instrument || 'ndx') !== instId) return false;
      const xLessons = lessonsByTrade.get(x.paper_id) || [];
      return x.setup_type === n.setup_type || xLessons.some((l) => myLessonIds.has(l.id));
    }).map((x) => '- ' + link(tradeNameByPid.get(x.paper_id), x.label));
    body.push(...(related.length ? related.slice(0, 12) : ['- None yet.']));
    add('Trades', tName, body.join('\n'), fm);
  }

  // Lessons (scoped per instrument: NDX and BTC never share a lesson note).
  for (const l of lessons) {
    const lInst = l.instrument || 'ndx';
    const lName = lessonNoteName(l.tag, lInst);
    const tids = lessonTrades.get(l.id || l.tag) || [];
    const fm = {
      type: 'lesson',
      lesson: l.tag,
      instrument: lInst,
      occurrences: l.occurrences,
      sources: l.sources || [],
      tags: uniqueTags([l.tag, 'instrument-' + lInst, ...(l.sources || [])]),
      trades: tids.map((pid) => link(tradeNameByPid.get(pid))).filter(Boolean),
      updated: (g.generated_at || null),
    };
    const body = [];
    body.push('# ' + lName);
    body.push('');
    body.push(String(l.label || ('Lesson: ' + l.tag)).replace(/^Lesson:\s*/, '') + ' — seen ' + l.occurrences + ' time(s) on ' + instrumentMeta(lInst).label + ' from ' + ((l.sources || []).join(', ') || 'reviews') + '.');
    body.push('');
    body.push('- Instrument: ' + link(instrumentNoteName(lInst), instrumentMeta(lInst).label));
    body.push('');
    body.push('## Trades that produced this lesson');
    for (const pid of tids) {
      const tn = tradeNodes.find((x) => x.paper_id === pid);
      body.push('- ' + link(tradeNameByPid.get(pid), tn ? tn.label : pid));
    }
    if (!tids.length) body.push('- None yet.');
    body.push('');
    body.push('## What to do better');
    body.push(...(l.what_to_do_better && l.what_to_do_better.length ? bulletList(l.what_to_do_better) : ['- No note yet.']));
    if (l.summaries && l.summaries.length) {
      body.push('');
      body.push('## Summaries');
      body.push(...bulletList(l.summaries));
    }
    body.push('');
    body.push('Back to ' + link('Home') + '.');
    add('Lessons', lName, body.join('\n'), fm);
  }

  // Knowledge (research notes, sourced, instrument-scoped, UNVERIFIED until tested).
  for (const k of knowledgeNodes) {
    const kInst = k.instrument || 'btc';
    const kName = knowledgeNoteName(k);
    const fm = {
      type: 'knowledge',
      instrument: kInst,
      topic: k.topic || 'general',
      evidence: k.evidence || 'weak',
      anecdote: !!k.anecdote,
      status: k.status || 'unverified',
      verified: false,
      rank: k.rank !== undefined ? k.rank : null,
      source_url: k.source_url || null,
      source_name: k.source_name || null,
      source_date: k.source_date || null,
      tags: uniqueTags(['knowledge', 'unverified', 'instrument-' + kInst, k.topic || 'general', 'evidence-' + (k.evidence || 'weak')]),
    };
    const body = [];
    body.push('# ' + kName);
    body.push('');
    body.push('**UNVERIFIED research note** for ' + instrumentMeta(kInst).label + ' — sourced idea, not a live rule. Do not promote into the paper filter until it passes a test on our own data.');
    body.push('');
    body.push('- Instrument: ' + link(instrumentNoteName(kInst), instrumentMeta(kInst).label));
    body.push('- Category: ' + link(categoryNoteName('Knowledge'), 'Knowledge') + ' · topic `' + (k.topic || 'general') + '` · rank ' + (k.rank !== undefined && k.rank !== null ? k.rank : '—'));
    body.push('- Evidence: **' + (k.evidence || 'weak') + '**' + (k.anecdote ? ' · contains anecdote' : '') + ' · status: **' + (k.status || 'unverified') + '**');
    body.push('');
    body.push('## Idea');
    body.push(String(k.idea || '—'));
    body.push('');
    body.push('## When it applies');
    body.push(String(k.applies || '—'));
    body.push('');
    body.push('## Evidence');
    body.push('- Strength: **' + (k.evidence || 'weak') + '**' + (k.anecdote ? ' (marked anecdote)' : ''));
    if (k.evidence_note) body.push('- Note: ' + k.evidence_note);
    body.push('');
    body.push('## Source');
    if (k.source_name) body.push('- ' + k.source_name);
    if (k.source_author) body.push('- Author/site: ' + k.source_author);
    if (k.source_date) body.push('- Date: ' + k.source_date);
    if (k.source_url) body.push('- Link: ' + k.source_url);
    body.push('');
    body.push('## How to test on our data');
    body.push(String(k.test_plan || '—'));
    body.push('');
    body.push('## Links');
    body.push('- Category: ' + link(categoryNoteName('Knowledge'), 'Knowledge'));
    const hasPlaybookNote = !!loadKnowledgeNotes().playbook;
    if (hasPlaybookNote) body.push('- Summary: ' + link('Crypto Playbook'));
    body.push('- Instrument: ' + link(instrumentNoteName(kInst), instrumentMeta(kInst).label));
    body.push('');
    body.push('Back to ' + (hasPlaybookNote ? link('Crypto Playbook') + ' · ' : '') + link('Home') + '.');
    add('Knowledge', kName, body.join('\n'), fm);
  }

  // Setups (per instrument).
  for (const s of setupNodes) {
    const sInst = s.instrument || 'ndx';
    const sName = setupNoteName(s.setup_type, sInst);
    const tradesFor = (s.tradeIds || []).map((id) => String(id).replace(/^(trade|call):/, ''));
    const fm = {
      type: 'setup',
      setup: s.setup_type,
      instrument: sInst,
      label: s.label,
      trades_count: tradesFor.length,
      wins: s.stats ? s.stats.wins : 0,
      losses: s.stats ? s.stats.losses : 0,
      flats: s.stats ? s.stats.flats : 0,
      net_r: s.stats ? s.stats.net_r : 0,
      tags: uniqueTags(['setup', 'instrument-' + sInst, s.setup_type]),
    };
    const body = [];
    body.push('# ' + sName);
    body.push('');
    body.push(String(s.label || sName) + ' — paper trades that used this setup on ' + instrumentMeta(sInst).label + '.');
    body.push('');
    body.push('- Instrument: ' + link(instrumentNoteName(sInst), instrumentMeta(sInst).label));
    body.push('- Trades: ' + tradesFor.length + ' · wins ' + fm.wins + ' · losses ' + fm.losses + ' · flat ' + fm.flats + ' · net R ' + fm.net_r);
    body.push('');
    body.push('## Trades');
    for (const pid of tradesFor) {
      const tn = tradeNodes.find((x) => x.paper_id === pid);
      body.push('- ' + link(tradeNameByPid.get(pid), tn ? tn.label : pid));
    }
    if (!tradesFor.length) body.push('- None yet.');
    body.push('');
    body.push('Back to ' + link('Home') + '.');
    add('Setups', sName, body.join('\n'), fm);
  }

  // Conditions (market regime: 5m trend + volatility, per instrument).
  for (const rg of regimeNodes) {
    const rgInst = rg.instrument || 'ndx';
    const cName = conditionNoteName(rg.trend, rg.volatility, rgInst);
    const tradesFor = (rg.tradeIds || []).map((id) => String(id).replace(/^(trade|call):/, ''));
    const fm = {
      type: 'condition',
      instrument: rgInst,
      trend_5m: rg.trend || 'unknown',
      volatility: rg.volatility || 'unknown',
      trades_count: tradesFor.length,
      wins: rg.stats ? rg.stats.wins : 0,
      losses: rg.stats ? rg.stats.losses : 0,
      flats: rg.stats ? rg.stats.flats : 0,
      net_r: rg.stats ? rg.stats.net_r : 0,
      tags: uniqueTags(['condition', 'instrument-' + rgInst, 'trend-' + (rg.trend || 'unknown'), 'vol-' + (rg.volatility || 'unknown')]),
    };
    const body = [];
    body.push('# ' + cName);
    body.push('');
    body.push('Market condition on ' + instrumentMeta(rgInst).label + ': 5m trend **' + (rg.trend || 'unknown') + '**, volatility **' + (rg.volatility || 'unknown') + '**.');
    body.push('');
    body.push('- Instrument: ' + link(instrumentNoteName(rgInst), instrumentMeta(rgInst).label));
    body.push('- Trades: ' + tradesFor.length + ' · wins ' + fm.wins + ' · losses ' + fm.losses + ' · flat ' + fm.flats + ' · net R ' + fm.net_r);
    body.push('');
    body.push('## Trades in this condition');
    for (const pid of tradesFor) {
      const tn = tradeNodes.find((x) => x.paper_id === pid);
      body.push('- ' + link(tradeNameByPid.get(pid), tn ? tn.label : pid));
    }
    if (!tradesFor.length) body.push('- None yet.');
    body.push('');
    body.push('Back to ' + link('Home') + '.');
    add('Conditions', cName, body.join('\n'), fm);
  }

  // Written chat reviews in Reviews/.
  for (const n of tradeNodes) {
    const c = byPid.get(n.paper_id) || {};
    const cr = n.chat_review || c.chat_review || null;
    if (!cr) continue;
    const rName = reviewNoteName(c);
    const tName = tradeNameByPid.get(n.paper_id);
    const dName = dayNoteName(callDay(c));
    const tags = uniqueTags([...(cr.tags || []), 'chat-review', n.outcome || 'open']);
    const fm = {
      type: 'review',
      trade_id: n.paper_id,
      trade_note: link(tName),
      reviewer: cr.reviewer || 'chat',
      reviewed_at: cr.at || null,
      source: cr.source || 'chat',
      outcome: n.outcome || 'open',
      r: n.r_multiple !== null && n.r_multiple !== undefined ? Number(n.r_multiple) : null,
      tags,
    };
    const body = [];
    body.push('# ' + rName);
    body.push('');
    body.push('Written chat review for ' + link(tName, n.label) + '. Paper trade only.');
    body.push('');
    body.push('- Trade: ' + link(tName));
    body.push('- Day: ' + link(dName));
    if (cr.tags && cr.tags.length) body.push('- Lesson tags: ' + cr.tags.map((t) => link(lessonNoteName(t, n.instrument || 'ndx'))).join(' · '));
    body.push('- Reviewer: ' + (cr.reviewer || 'chat') + ' · at: ' + (cr.at || '—'));
    body.push('');
    body.push('## Review');
    body.push('');
    body.push(...String(cr.note || '').split(/\r?\n/));
    body.push('');
    body.push('Back to trade: ' + link(tName) + ' · ' + link('Home'));
    add('Reviews', rName, body.join('\n'), fm);
  }

  // Days.
  const days = new Map();
  for (const c of latest) {
    const k = callDay(c);
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(c);
  }
  const dayKeys = Array.from(days.keys()).sort();
  for (const dayKey of dayKeys) {
    const list = days.get(dayKey).slice().sort((a, b) => (Number(a.decision_at_ms) || 0) - (Number(b.decision_at_ms) || 0));
    const dName = dayNoteName(dayKey);
    const dayTrades = list.filter((c) => c.paper_action === 'take');
    const closed = dayTrades.filter((c) => c.score_status === 'scored');
    const wins = closed.filter((c) => c.outcome === 'win').length;
    const losses = closed.filter((c) => c.outcome === 'loss').length;
    const flats = closed.filter((c) => c.outcome === 'flat').length;
    const netR = Math.round(closed.reduce((s, c) => s + (Number(c.r_multiple) || 0), 0) * 100) / 100;
    const alerts = list.filter((c) => c.loop !== '5m_eval').length;
    const loopCalls = list.length - alerts;
    const fm = {
      type: 'day',
      date: dayKey,
      calls: list.length,
      loop_calls: loopCalls,
      alert_calls: alerts,
      trades: dayTrades.length,
      closed: closed.length,
      wins,
      losses,
      flats,
      net_r: netR,
      tags: uniqueTags(['daily', 'day-' + dayKey]),
    };
    const body = [];
    body.push('# ' + dayKey);
    body.push('');
    body.push('Paper calls for this day. Scoreboard: **' + closed.length + ' closed** · ' + wins + 'W / ' + losses + 'L / ' + flats + 'F · net **' + (netR >= 0 ? '+' : '') + netR + 'R** · ' + list.length + ' calls (' + loopCalls + ' loop, ' + alerts + ' alert).');
    body.push('');
    body.push('## Trades');
    if (dayTrades.length) {
      for (const c of dayTrades) {
        const pid = c.paper_id || ('paper-' + c.alert_id);
        const tn = tradeNameByPid.get(pid);
        const resText = c.score_status === 'scored' ? String(c.outcome || '').toUpperCase() + ' ' + (Number(c.r_multiple) >= 0 ? '+' : '') + c.r_multiple + 'R' : (c.score_status === 'pending' ? 'OPEN' : 'UNSCORED');
        body.push('- ' + link(tn, utcStamp(c.decision_at) + ' ' + String(c.side || '').toUpperCase() + ' ' + ((c.snapshot && c.snapshot.setup && c.snapshot.setup.label) || c.setup_type || '')) + ' — ' + resText);
      }
    } else {
      body.push('- No paper trades this day.');
    }
    body.push('');
    body.push('## Calls (5m loop + alerts)');
    body.push('');
    body.push('| Time (UTC) | Source | Bar | Action | Side | Levels / reason | Score | Note |');
    body.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const c of list) {
      const when = c.loop === '5m_eval' ? (c.bar_close_at || c.eval_at || c.decision_at) : (c.decision_at || c.eval_at);
      const src = c.loop === '5m_eval' ? '5m loop' : (c.decision_source || 'alert');
      const bar = c.bar_time ? utcStamp(c.bar_time).slice(11) : '—';
      const action = (c.decision_action || '—') + ' → ' + (c.paper_action || '—');
      const lvl = c.paper_action === 'take'
        ? 'Entry ' + fmtNum(c.entry) + ' · stop ' + fmtNum(c.stop) + ' · target ' + fmtNum(c.target)
        : (c.reason || '');
      const score = c.paper_action === 'take'
        ? (c.score_status === 'scored' ? String(c.outcome || '').toUpperCase() + ' ' + (Number(c.r_multiple) >= 0 ? '+' : '') + c.r_multiple + 'R' : (c.score_status === 'pending' ? 'OPEN' : 'UNSCORED'))
        : (c.paper_action === 'skip' && c.score_status === 'scored' ? 'hypothetical ' + (c.outcome || '') + ' ' + (c.r_multiple !== null && c.r_multiple !== undefined ? c.r_multiple + 'R' : '') : (c.score_status || 'unscored'));
      body.push('| ' + mdCell(ymdhms(when).slice(11)) + ' | ' + mdCell(src) + ' | ' + mdCell(bar) + ' | ' + mdCell(action) + ' | ' + mdCell(c.side || '—') + ' | ' + mdCell(lvl) + ' | ' + mdCell(score) + ' | ' + mdCell(c.paper_action === 'take' && tradeNameByPid.get(c.paper_id) ? link(tradeNameByPid.get(c.paper_id)) : '') + ' |');
    }
    body.push('');
    const idx = dayKeys.indexOf(dayKey);
    const nav = ['Home'].concat(idx > 0 ? [link(dayNoteName(dayKeys[idx - 1]), 'previous day')] : []).concat(idx < dayKeys.length - 1 ? [link(dayNoteName(dayKeys[idx + 1]), 'next day')] : []);
    body.push('Back to ' + link('Home') + (idx > 0 ? ' · ' + link(dayNoteName(dayKeys[idx - 1]), '← ' + dayKeys[idx - 1]) : '') + (idx < dayKeys.length - 1 ? ' · ' + link(dayNoteName(dayKeys[idx + 1]), dayKeys[idx + 1] + ' →') : ''));
    add('Days', dName, body.join('\n'), fm);
  }

  // Instruments (one note per instrument: stats + learned settings, derived vs default).
  const instrumentInfo = g.instruments || {};
  for (const n of instrumentNodes) {
    const id = n.instrument || 'ndx';
    const meta = instrumentMeta(id);
    const info = instrumentInfo[id] || null;
    const st = (info && info.stats) || (n.stats || {});
    const ls = (info && info.learned_settings) || {};
    const iName = instrumentNoteName(id);
    const myTrades = tradeNodes.filter((t) => (t.instrument || 'ndx') === id);
    const mySetups = setupNodes.filter((t) => (t.instrument || 'ndx') === id);
    const myConds = regimeNodes.filter((t) => (t.instrument || 'ndx') === id);
    const myLessons = lessons.filter((l) => (l.instrument || 'ndx') === id);
    const fm = {
      type: 'instrument',
      instrument: id,
      label: meta.label,
      data_symbol: meta.data_symbol,
      calls: st.calls || 0,
      closed: st.closed || 0,
      wins: st.wins || 0,
      losses: st.losses || 0,
      net_r: st.net_r || 0,
      stop_atr_multiple: ls.stop_atr_multiple !== undefined ? Number(ls.stop_atr_multiple) : null,
      stop_source: ls.stop_atr_multiple_source || null,
      target_rule: ls.target_rule || null,
      target_rule_label: ls.target_rule_label || null,
      target_source: ls.target_rule_source || null,
      tags: uniqueTags(['instrument', id, 'paper']),
    };
    const body = [];
    body.push('# ' + iName);
    body.push('');
    body.push('Paper memory for **' + meta.label + '** (' + meta.data_symbol + ', ' + meta.asset + ', ' + meta.hours + '). Learning on this instrument uses only its own closed paper trades; side stats also count scored shadow calls skipped only by the removed side gate (no USD P&L, paper cash unchanged). Sides are noted, never skipped.');
    body.push('');
    body.push('## Paper scoreboard (this instrument only)');
    body.push('');
    body.push('- Calls ' + (st.calls || 0) + ' · paper takes ' + (st.takes || 0) + ' · closed ' + (st.closed || 0) + ' · open ' + (st.pending || 0));
    body.push('- Wins ' + (st.wins || 0) + ' · losses ' + (st.losses || 0) + ' · flat ' + (st.flats || 0) + ' · net R ' + (Number(st.net_r || 0) >= 0 ? '+' : '') + fmtNum(st.net_r || 0) + ' · win rate ' + (st.win_rate != null ? (st.win_rate * 100).toFixed(1) + '%' : '—'));
    body.push('');
    body.push('## Learned settings (derived from this instrument\'s closed paper results only)');
    body.push('');
    if (!ls || !ls.stop_atr_multiple) {
      body.push('- No learned settings yet (defaults: 1.5x ATR stop, target round 25 (min 0.5R), setup/side weight 1.0).');
    } else {
      body.push('- Stop: **' + ls.stop_atr_multiple + 'x ATR** (' + ls.stop_atr_multiple_source + ') — ' + (ls.stop_atr_multiple_reason || ''));
      body.push('- Target: **' + (ls.target_rule_label || TARGET_RULE_LABEL) + '** (' + (ls.target_rule_source || 'fixed') + ') — ' + (ls.target_rule_reason || ''));
      body.push('- Min setup weight: ' + ls.min_setup_weight + ' (default)');
      const sw = ls.setup_weight_details || {};
      for (const [k, v] of Object.entries(sw)) body.push('- Setup weight ' + k + ': **' + v.weight + '** (' + v.source + (v.source === 'derived' ? ' from ' + v.closed + ' closed, ' + v.wins + 'W/' + v.losses + 'L, ' + (v.net_r >= 0 ? '+' : '') + v.net_r + 'R' : '') + ')');
      const sd = ls.side_weight_details || {};
      for (const [k, v] of Object.entries(sd)) body.push('- Side weight ' + k + ': **' + v.weight + '** (' + v.source + (v.source === 'derived' ? ' from ' + v.closed + ' closed, ' + v.wins + 'W/' + v.losses + 'L, ' + (v.net_r >= 0 ? '+' : '') + v.net_r + 'R' : '') + (v.shadow_closed ? ' — includes ' + v.shadow_closed + ' scored shadow calls skipped only by the removed side gate, ' + (v.shadow_wins || 0) + 'W/' + (v.shadow_losses || 0) + 'L, ' + ((v.shadow_net_r || 0) >= 0 ? '+' : '') + (v.shadow_net_r || 0) + 'R, no USD P&L' : '') + (v.avoid ? ' — noted only (trade still taken)' : '') + ')');
      body.push('- Sides noted by learning (never skipped): ' + ((ls.avoid_sides || []).join(', ') || 'none'));
      body.push('- Preferred setups: ' + ((ls.preferred_setups || []).map((x) => x.setup + ' (' + x.weight + ')').join(', ') || 'none'));
    }
    body.push('');
    body.push('## Categories for this instrument');
    body.push('');
    for (const s of mySetups) body.push('- Setup: ' + link(setupNoteName(s.setup_type, id)));
    for (const r of myConds) body.push('- Condition: ' + link(conditionNoteName(r.trend, r.volatility, id)));
    for (const l of myLessons) body.push('- Lesson: ' + link(lessonNoteName(l.tag, id)) + ' (' + l.occurrences + 'x)');
    if (!mySetups.length && !myConds.length && !myLessons.length) body.push('- None yet.');
    body.push('');
    body.push('## Trades (' + myTrades.length + ')');
    body.push('');
    for (const t of myTrades.slice(-40).reverse()) body.push('- ' + link(tradeNameByPid.get(t.paper_id), (t.decision_at ? utcStamp(t.decision_at).slice(5) + ' ' : '') + (t.label || t.paper_id)) + (t.outcome ? ' — ' + String(t.outcome).toUpperCase() + ' ' + (Number(t.r_multiple) >= 0 ? '+' : '') + t.r_multiple + 'R' : ' — OPEN'));
    if (!myTrades.length) body.push('- No paper trades yet.');
    body.push('');
    body.push('Back to ' + link('Home') + ' · ' + link(categoryNoteName('Instruments')) + '.');
    add('Instruments', iName, body.join('\n'), fm);
  }

  // Categories → sub-categories (graph data, mirrored as notes).
  const catSlugToLabel = new Map(categoryNodes.map((c) => [c.slug, c.label]));
  for (const cat of categoryNodes) {
    const catName = categoryNoteName(cat.label);
    const subs = subcatNodes.filter((sc) => sc.category_id === cat.id);
    const fm = {
      type: 'category',
      category: cat.slug,
      label: cat.label,
      subcategories: subs.length,
      tags: uniqueTags(['category', cat.slug]),
    };
    const body = [];
    body.push('# ' + catName);
    body.push('');
    body.push('Top-level memory category **' + cat.label + '** with ' + subs.length + ' sub-categor' + (subs.length === 1 ? 'y' : 'ies') + ', each scoped per instrument where relevant.');
    body.push('');
    for (const sc of subs) body.push('- ' + link(subcatNoteName(sc), sc.label) + ' — ' + ((sc.tradeIds || []).length) + ' linked trade/call(s)');
    if (!subs.length) body.push('- No sub-categories yet.');
    body.push('');
    body.push('Back to ' + link('Home') + ' · ' + link(categoryNoteName('Instruments')) + '.');
    add('Categories', catName, body.join('\n'), fm);
  }
  for (const sc of subcatNodes) {
    const scName = subcatNoteName(sc);
    const catLabel = catSlugToLabel.get(sc.category_slug) || sc.category_slug || 'Category';
    const catName = categoryNoteName(catLabel);
    const scInst = sc.instrument || null;
    const fm = {
      type: 'subcategory',
      category: sc.category_slug,
      parent_category: link(catName),
      instrument: scInst,
      key: sc.key,
      label: sc.label,
      linked_trades: (sc.tradeIds || []).length,
      wins: sc.stats ? sc.stats.wins : 0,
      losses: sc.stats ? sc.stats.losses : 0,
      net_r: sc.stats ? sc.stats.net_r : 0,
      tags: uniqueTags(['subcategory', sc.category_slug, scInst || 'all', sc.key]),
    };
    const body = [];
    body.push('# ' + scName);
    body.push('');
    body.push('Sub-category **' + sc.label + '** under ' + link(catName, catLabel) + '.');
    body.push('');
    if (scInst) body.push('- Instrument: ' + link(instrumentNoteName(scInst), instrumentMeta(scInst).label));
    body.push('- Parent category: ' + link(catName, catLabel));
    body.push('- Trades/calls: ' + ((sc.tradeIds || []).length) + ' · closed ' + (sc.stats ? sc.stats.closed : 0) + ' · wins ' + (sc.stats ? sc.stats.wins : 0) + ' · losses ' + (sc.stats ? sc.stats.losses : 0) + ' · net R ' + (sc.stats ? (sc.stats.net_r >= 0 ? '+' : '') + fmtNum(sc.stats.net_r) : '0.00'));
    body.push('');
    body.push('## Trades');
    const seen = new Set();
    for (const tid of sc.tradeIds || []) {
      const pid = String(tid).replace(/^(trade|call):/, '');
      if (!tradeNameByPid.has(pid) || seen.has(pid)) continue;
      seen.add(pid);
      const tn = tradeNodes.find((x) => x.paper_id === pid);
      if (tn) body.push('- ' + link(tradeNameByPid.get(pid), tn.label));
    }
    if (!seen.size) body.push('- None yet.');
    const extraLinks = [];
    for (const nid of sc.nodeIds || []) {
      const n = (g.nodes || []).find((x) => x.id === nid);
      if (!n) continue;
      if (n.type === 'setup') extraLinks.push('- Setup: ' + link(setupNoteName(n.setup_type, scInst || n.instrument || 'ndx')));
      else if (n.type === 'regime') extraLinks.push('- Condition: ' + link(conditionNoteName(n.trend, n.volatility, scInst || n.instrument || 'ndx')));
      else if (n.type === 'lesson') extraLinks.push('- Lesson: ' + link(lessonNoteName(n.tag, scInst || n.instrument || 'ndx')));
      else if (n.type === 'instrument') extraLinks.push('- Instrument: ' + link(instrumentNoteName(n.instrument || scInst || 'ndx')));
      else if (n.type === 'knowledge') extraLinks.push('- Knowledge: ' + link(knowledgeNoteName(n)));
    }
    const uniqExtra = Array.from(new Set(extraLinks));
    if (uniqExtra.length) {
      body.push('');
      body.push('## Linked nodes');
      body.push(...uniqExtra.slice(0, 40));
    }
    body.push('');
    body.push('Back to ' + link(catName, catLabel) + ' · ' + link('Home') + '.');
    add('Categories', scName, body.join('\n'), fm);
  }

  // Home index.
  const sb = g.stats || {};
  const latestStamp = latest.reduce((m, c) => {
    const t = Date.parse(c.updated_at || c.eval_at || c.decision_at || c.recorded_at || 0) || 0;
    return Math.max(m, t);
  }, 0);
  const updatedIso = latestStamp ? new Date(latestStamp).toISOString() : (g.generated_at || null);
  const fmHome = {
    type: 'home',
    vault: 'VestBotVault',
    mode: 'paper',
    updated: updatedIso,
    trades: tradeNodes.length,
    lessons: lessons.length,
    calls: latest.length,
    tags: ['vest-bot', 'trading-memory', 'paper'],
  };
  const homeBody = [];
  homeBody.push('# Vest Bot Trading Memory');
  homeBody.push('');
  homeBody.push('Obsidian vault for the bot paper trading memory (paper mode only, no real orders). The bot writes these notes by itself after every 5-minute call, alert call, trade open/close and review.');
  homeBody.push('');
  homeBody.push('- Mode: **paper** · no trade limits · 24/7 loop');
  homeBody.push('- Vault folder: `' + safeName('VestBotVault') + '` (open this folder as a vault in Obsidian)');
  homeBody.push('- JSON graph kept in sync: `data/memory-graph.json` · web page: `http://127.0.0.1:5288/memory`');
  homeBody.push('- Updated: ' + (updatedIso || '—'));
  homeBody.push('');
  homeBody.push('## Scoreboard');
  homeBody.push('');
  homeBody.push('- Paper trades: ' + (sb.trades || tradeNodes.length) + ' · closed ' + (sb.closed_trades || 0) + ' · open ' + (sb.open_trades || 0));
  homeBody.push('- Wins ' + (sb.wins || 0) + ' · losses ' + (sb.losses || 0) + ' · flat ' + (sb.flats || 0) + ' · net R ' + (sb.net_r !== undefined ? sb.net_r : 0));
  homeBody.push('- Calls: ' + latest.length + ' · setups ' + setupNodes.length + ' · conditions ' + regimeNodes.length + ' · lessons ' + lessons.length + ' · categories ' + categoryNodes.length + ' · sub-categories ' + subcatNodes.length);
  if (sb.by_instrument) {
    for (const [id, s] of Object.entries(sb.by_instrument)) {
      homeBody.push('- **' + instrumentMeta(id).label + '** (separate learning): calls ' + s.calls + ' · takes ' + s.takes + ' · closed ' + s.closed + ' · ' + s.wins + 'W/' + s.losses + 'L · net R ' + (s.net_r >= 0 ? '+' : '') + s.net_r + ' · stop ' + s.stop_atr_multiple + 'x (' + s.stop_atr_multiple_source + ') · target ' + (s.target_rule_label || TARGET_RULE_LABEL) + ' (' + (s.target_rule_source || 'fixed') + ') · sides noted (never skipped): ' + ((s.avoid_sides || []).join(', ') || 'none'));
    }
  }
  homeBody.push('');
  homeBody.push('## Folders');
  homeBody.push('- **Trades/** — one note per paper trade (snapshot, why taken, levels, outcome, MFE/MAE, exit, auto-review, chat review).');
  homeBody.push('- **Setups/** — one note per setup type per instrument, linked to its trades.');
  homeBody.push('- **Conditions/** — one note per market condition (5m trend + volatility) per instrument, linked to its trades.');
  homeBody.push('- **Lessons/** — one note per lesson tag per instrument from auto-reviews and chat reviews, linked to the trades it came from.');
  homeBody.push('- **Instruments/** — one note per instrument (BTC-PERP, NAS100-PERP): own scoreboard + learned settings (derived vs default).');
  homeBody.push('- **Categories/** — category and sub-category notes (Categories → sub-categories → trades).');
  homeBody.push('- **Reviews/** — written chat reviews, linked to their trade.');
  homeBody.push('- **Days/** — daily notes with every 5-minute call and alert call, and links to the trades of that day.');
  homeBody.push('');
  homeBody.push('## Instruments');
  homeBody.push('');
  homeBody.push(...instrumentNodes.map((n) => '- ' + link(instrumentNoteName(n.instrument || 'ndx'), instrumentMeta(n.instrument || 'ndx').label) + ' — own stats, own learned settings'));
  homeBody.push('');
  homeBody.push('## Categories');
  homeBody.push('');
  homeBody.push(...categoryNodes.map((c) => '- ' + link(categoryNoteName(c.label), c.label) + ' — ' + ((c.subcategoryIds || []).length) + ' sub-categories'));
  if (!categoryNodes.length) homeBody.push('- No categories yet.');
  homeBody.push('');
  homeBody.push('## Knowledge (unverified research notes)');
  homeBody.push('');
  if (loadKnowledgeNotes().playbook) homeBody.push('- ' + link('Crypto Playbook', 'Crypto Playbook') + ' — ranked research ideas, sources and observed paper weaknesses');
  for (const k of knowledgeNodes) homeBody.push('- ' + link(knowledgeNoteName(k), (k.rank !== undefined && k.rank !== null ? k.rank + '. ' : '') + (k.title || k.slug)) + ' — ' + (k.evidence || 'weak') + ' evidence · unverified');
  if (!knowledgeNodes.length && !loadKnowledgeNotes().playbook) homeBody.push('- No knowledge notes yet.');
  homeBody.push('');
  homeBody.push('## Days');
  homeBody.push('');
  for (const dayKey of dayKeys) homeBody.push('- ' + link(dayNoteName(dayKey), dayKey));
  homeBody.push('');
  homeBody.push('## Trades');
  homeBody.push('');
  const tradeLines = tradeNodes.map((n) => '- ' + link(tradeNameByPid.get(n.paper_id), (n.decision_at ? utcStamp(n.decision_at).slice(5) + ' ' : '') + (n.label || n.paper_id)) + (n.outcome ? ' — ' + String(n.outcome).toUpperCase() + ' ' + (Number(n.r_multiple) >= 0 ? '+' : '') + n.r_multiple + 'R' : ' — OPEN'));
  homeBody.push(...(tradeLines.length ? tradeLines : ['- No paper trades yet.']));
  homeBody.push('');
  homeBody.push('## Lessons');
  homeBody.push('');
  const lessonLines = lessons.map((l) => '- ' + link(lessonNoteName(l.tag, l.instrument || 'ndx')) + ' — ' + l.occurrences + 'x · ' + instrumentMeta(l.instrument || 'ndx').label + ' · ' + ((l.sources || []).join(', ') || '—'));
  homeBody.push(...(lessonLines.length ? lessonLines : ['- No lessons yet.']));
  homeBody.push('');
  homeBody.push('## Setups');
  homeBody.push('');
  homeBody.push(...setupNodes.map((s) => '- ' + link(setupNoteName(s.setup_type, s.instrument || 'ndx')) + ' — ' + instrumentMeta(s.instrument || 'ndx').label + ' · ' + ((s.tradeIds || []).length) + ' trade(s)'));
  if (!setupNodes.length) homeBody.push('- No setups yet.');
  homeBody.push('');
  homeBody.push('## Conditions');
  homeBody.push('');
  homeBody.push(...regimeNodes.map((r) => '- ' + link(conditionNoteName(r.trend, r.volatility, r.instrument || 'ndx')) + ' — ' + instrumentMeta(r.instrument || 'ndx').label + ' · ' + ((r.tradeIds || []).length) + ' trade(s)'));
  if (!regimeNodes.length) homeBody.push('- No conditions yet.');
  homeBody.push('');
  homeBody.push('## Reviews');
  homeBody.push('');
  const reviewNotes = notes.filter((x) => x.folder === 'Reviews');
  homeBody.push(...reviewNotes.map((x) => '- ' + link(x.name) + ' — ' + (x.fmSummary || 'chat review')));
  if (!reviewNotes.length) homeBody.push('- No written chat reviews yet.');
  add('', 'Home', homeBody.join('\n'), fmHome);

  // Crypto Playbook summary note (root of the vault), built from the knowledge pack.
  const pb = loadKnowledgeNotes().playbook;
  if (pb) {
    const pbBody = [];
    pbBody.push('# Crypto Playbook (BTC-PERP research notes - unverified)');
    pbBody.push('');
    pbBody.push('Sourced knowledge pack for the Vest bot BTC-PERP paper loop. **Every idea is UNVERIFIED until tested on our own data.** Nothing here changes the live paper rules (stop 1.5x ATR, target round 25 (min 0.5R), setup and side weights) or the bot arming state.');
    pbBody.push('');
    if (Array.isArray(pb.intro) && pb.intro.length) {
      pbBody.push(...pb.intro.map((x) => String(x).replace(/\r?\n/g, ' ')));
      pbBody.push('');
    }
    if (Array.isArray(pb.observed_weaknesses) && pb.observed_weaknesses.length) {
      pbBody.push('## Current BTC paper weaknesses (observed)');
      pbBody.push('');
      for (const w of pb.observed_weaknesses) pbBody.push('- ' + String(w).replace(/\r?\n/g, ' '));
      pbBody.push('');
    }
    if (Array.isArray(pb.test_next) && pb.test_next.length) {
      pbBody.push('## Ranked shortlist: 3 ideas to test next');
      pbBody.push('');
      const bySlug = new Map(knowledgeNodes.map((k) => [k.slug, k]));
      let idx = 0;
      for (const t of pb.test_next) {
        idx++;
        const k = bySlug.get(t.slug);
        const kLink = k ? link(knowledgeNoteName(k), k.title || t.slug) : (t.slug || 'idea');
        pbBody.push(idx + '. ' + kLink);
        if (t.why) pbBody.push('   - Why: ' + String(t.why).replace(/\r?\n/g, ' '));
        if (t.test) pbBody.push('   - Test: ' + String(t.test).replace(/\r?\n/g, ' '));
      }
      pbBody.push('');
    }
    pbBody.push('## Ranked ideas (all unverified)');
    pbBody.push('');
    pbBody.push('| Rank | Idea | Evidence | Source |');
    pbBody.push('| --- | --- | --- | --- |');
    for (const k of knowledgeNodes) {
      pbBody.push('| ' + (k.rank !== undefined && k.rank !== null ? k.rank : '—') + ' | ' + link(knowledgeNoteName(k), k.title || k.slug) + ' | ' + mdCell((k.evidence || 'weak') + (k.anecdote ? ' (anecdote)' : '')) + ' | ' + mdCell((k.source_name || '') + (k.source_date ? ' · ' + k.source_date : '') + (k.source_url ? ' · ' + k.source_url : '')) + ' |');
    }
    pbBody.push('');
    if (Array.isArray(pb.disagreements) && pb.disagreements.length) {
      pbBody.push('## Where sources disagree');
      pbBody.push('');
      for (const d of pb.disagreements) pbBody.push('- ' + String(d).replace(/\r?\n/g, ' '));
      pbBody.push('');
    }
    pbBody.push('## Sources');
    pbBody.push('');
    for (const k of knowledgeNodes) {
      pbBody.push('- ' + (k.source_name || k.slug) + (k.source_author ? ' — ' + k.source_author : '') + (k.source_date ? ' · ' + k.source_date : '') + (k.source_url ? ' · ' + k.source_url : ''));
    }
    pbBody.push('');
    pbBody.push('Back to ' + link('Home') + ' · ' + link(categoryNoteName('Knowledge'), 'Knowledge') + ' · ' + link(instrumentNoteName('btc'), 'BTC-PERP') + '.');
    add('', 'Crypto Playbook', pbBody.join('\n'), {
      type: 'playbook',
      instrument: 'btc',
      status: 'unverified',
      ideas: knowledgeNodes.length,
      tags: uniqueTags(['knowledge', 'playbook', 'unverified', 'crypto', 'instruction-btc']),
      updated: g.generated_at || null,
    });
  }

  return notes;
}

/* ---------- write notes ---------- */
async function writeIfChanged(file, content) {
  let old = null;
  try { old = await fs.readFile(file, 'utf8'); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  if (old === content) return 'unchanged';
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, file);
  return old === null ? 'created' : 'updated';
}

export async function syncMemoryVault(vaultRoot, calls, nowMs, graph) {
  const root = path.resolve(vaultRoot);
  const g = graph || buildMemoryGraph(calls, nowMs);
  const notes = buildVaultNotes(calls, g, nowMs);
  await fs.mkdir(root, { recursive: true });
  for (const folder of VAULT_FOLDERS) await fs.mkdir(path.join(root, folder), { recursive: true });
  const counts = { Home: 0 };
  for (const folder of VAULT_FOLDERS) counts[folder] = 0;
  let created = 0, updated = 0, unchanged = 0;
  for (const note of notes) {
    const rel = note.relPath;
    const key = note.folder || (note.name === 'Home' ? 'Home' : note.name);
    counts[key] = (counts[key] || 0) + 1;
    const status = await writeIfChanged(path.join(root, rel.split('/').join(path.sep)), note.content);
    if (status === 'created') created++;
    else if (status === 'updated') updated++;
    else unchanged++;
  }
  const total = notes.length;
  // Notes are written in order; Home.md was built before writes, so nothing to patch.
  return {
    root,
    home: path.join(root, 'Home.md'),
    counts,
    total,
    created,
    updated,
    unchanged,
    names: notes.map((x) => x.name),
  };
}

/* Scan the vault on disk for note counts (for /api/state, /api/vault). */
export async function vaultNoteCounts(vaultRoot) {
  const root = path.resolve(vaultRoot);
  const counts = { Home: 0 };
  for (const folder of VAULT_FOLDERS) counts[folder] = 0;
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    const rootNotes = entries.filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name);
    if (rootNotes.includes('Home.md')) counts.Home = 1;
    for (const name of rootNotes) if (name !== 'Home.md') counts[path.basename(name, '.md')] = 1;
  } catch {
    return { root, exists: false, counts, total: 0 };
  }
  let total = counts.Home + Object.keys(counts).filter((k) => k !== 'Home' && !VAULT_FOLDERS.includes(k)).reduce((s, k) => s + counts[k], 0);
  for (const folder of VAULT_FOLDERS) {
    try {
      const files = await fs.readdir(path.join(root, folder));
      counts[folder] = files.filter((f) => f.endsWith('.md')).length;
      total += counts[folder];
    } catch {}
  }
  return { root, exists: true, counts, total };
}

/* Backfill helper: read ledger from dataRoot, rebuild graph + vault from the same data. */
export async function backfillVault(vaultRoot, calls, graph, nowMs) {
  return syncMemoryVault(vaultRoot, calls, nowMs || Date.now(), graph);
}
