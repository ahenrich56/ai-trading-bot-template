/*
 * Stage 2/3 persistence helpers: rules, memory bank, scorecard, journal
 * updates, proofs and runtime state. All file writes are atomic.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const TEMPLATE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_KNOWLEDGE_DIR = path.resolve(process.env.VEST_BOT_KNOWLEDGE || path.join(TEMPLATE_ROOT, 'knowledge'));

const require = createRequire(import.meta.url);
const Risk = require('../brokers/vest/extension/lib/risk.js');

export function nyParts(ms) {
  return Risk.nyParts(ms);
}

export function nowIso() {
  return new Date().toISOString();
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

export async function readJsonFile(file, fallback) {
  try {
    const text = await fs.readFile(file, 'utf8');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

// Windows can lock the target briefly (readers, sync tools, antivirus), which
// makes rename fail with EPERM/EBUSY. Retry with bounded backoff and keep every
// JSON write on one in-process queue so two writers never race the same file.
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const RENAME_RETRY_DELAYS_MS = [20, 40, 80, 160, 250, 400];
let atomicWriteChain = Promise.resolve();
function enqueueAtomicWrite(fn) {
  const run = atomicWriteChain.then(fn, fn);
  atomicWriteChain = run.catch(() => {});
  return run;
}
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
export async function renameWithRetry(from, to, opts = {}) {
  const delays = Array.isArray(opts.delays) ? opts.delays : RENAME_RETRY_DELAYS_MS;
  const rename = typeof opts.rename === 'function' ? opts.rename : (a, b) => fs.rename(a, b);
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return attempt;
    } catch (err) {
      const code = err && err.code;
      if (!RETRYABLE_RENAME_CODES.has(code) || attempt >= delays.length) throw err;
      await sleepMs(delays[attempt]);
    }
  }
}
export async function atomicWriteJson(file, value, opts = {}) {
  return enqueueAtomicWrite(async () => {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    const text = JSON.stringify(value, null, 2) + '\n';
    await fs.writeFile(tmp, text, 'utf8');
    try {
      await renameWithRetry(tmp, file, opts);
    } catch (err) {
      try { await fs.unlink(tmp); } catch {}
      throw err;
    }
  });
}

export async function appendJsonLine(file, obj) {
  const line = JSON.stringify(obj) + '\n';
  let existing = '';
  try {
    existing = await fs.readFile(file, 'utf8');
  } catch {}
  await fs.writeFile(file, existing + (existing && !existing.endsWith('\n') ? '\n' : '') + line, 'utf8');
}

/* Parsed-journal cache keyed by file size + mtime (avoids re-reading 5.8 MB on
 * every /api/state poll). Cached records are read-only; writers clear the
 * cache after they change the file. */
const JOURNAL_CACHE = { file: null, size: -1, mtimeMs: -1, entries: [] };

function clearJournalCache() {
  JOURNAL_CACHE.file = null;
  JOURNAL_CACHE.size = -1;
  JOURNAL_CACHE.mtimeMs = -1;
  JOURNAL_CACHE.entries = [];
}

async function parseJournalFile(file) {
  let text = '';
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return [];
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') entries.push(obj);
    } catch {}
  }
  return entries;
}

export async function readJournalEntries(dataRoot) {
  const file = path.join(dataRoot, 'journal.jsonl');
  let st = null;
  try {
    st = await fs.stat(file);
  } catch {
    return [];
  }
  if (JOURNAL_CACHE.file === file && JOURNAL_CACHE.size === st.size && JOURNAL_CACHE.mtimeMs === st.mtimeMs) {
    return JOURNAL_CACHE.entries.slice();
  }
  const entries = await parseJournalFile(file);
  JOURNAL_CACHE.file = file;
  JOURNAL_CACHE.size = st.size;
  JOURNAL_CACHE.mtimeMs = st.mtimeMs;
  JOURNAL_CACHE.entries = entries;
  return entries.slice();
}

export async function updateJournalEntry(dataRoot, id, updater) {
  const file = path.join(dataRoot, 'journal.jsonl');
  // Read fresh from disk (never mutate cached objects) so other readers cannot
  // observe the update before the file is replaced.
  const entries = await parseJournalFile(file);
  let updated = null;
  let found = false;
  for (const entry of entries) {
    if (entry && entry.id === id) {
      const res = updater(entry);
      if (res && typeof res === 'object') Object.assign(entry, res);
      updated = entry;
      found = true;
      break;
    }
  }
  if (!found) return null;
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  const text = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
  await fs.writeFile(tmp, text, 'utf8');
  await renameWithRetry(tmp, file);
  clearJournalCache();
  return updated;
}

// ---------------------------------------------------------------------------
// Rules and memory
// ---------------------------------------------------------------------------
/* Rules are read fresh for every model call. Precedence:
 *   1. env VEST_BOT_RULES_FILE
 *   2. <dataRoot>/rules.md (seeded from knowledge/ on first start; the file the
 *      dashboard shows and the file users edit while the bot runs)
 *   3. knowledge/rules.md (your own rules file, if present)
 *   4. knowledge/rules.EXAMPLE.md (template example)
 */
export async function loadRules(dataRoot) {
  const candidates = [];
  if (process.env.VEST_BOT_RULES_FILE) candidates.push(path.resolve(process.env.VEST_BOT_RULES_FILE));
  if (dataRoot) candidates.push(path.join(dataRoot, 'rules.md'));
  const knowledgeDir = path.resolve(process.env.VEST_BOT_KNOWLEDGE || DEFAULT_KNOWLEDGE_DIR);
  candidates.push(path.join(knowledgeDir, 'rules.md'), path.join(knowledgeDir, 'rules.EXAMPLE.md'));
  const seen = new Set();
  let missing = null;
  let empty = null;
  for (const file of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    try {
      const text = await fs.readFile(file, 'utf8');
      if (!text.trim()) { empty = { ok: false, error: 'rules.md is empty', text: '', sha256: null, path: file }; continue; }
      const sha256 = crypto.createHash('sha256').update(text).digest('hex');
      return { ok: true, text, sha256, path: file };
    } catch (err) {
      if (!missing) missing = { ok: false, error: 'rules.md missing: ' + ((err && err.message) || err), text: '', sha256: null, path: file };
    }
  }
  return empty || missing || { ok: false, error: 'rules.md missing', text: '', sha256: null, path: null };
}

export async function ensureStage23Files(dataRoot) {
  await ensureDir(dataRoot);
  await ensureDir(path.join(dataRoot, 'charts'));
  await ensureDir(path.join(dataRoot, 'memory', 'daily'));
  const mem = path.join(dataRoot, 'memory');
  const ensure = async (file, content) => {
    try {
      await fs.access(file);
    } catch {
      await fs.writeFile(file, content, 'utf8');
    }
  };
  await ensure(
    path.join(mem, 'daily-summary.json'),
    JSON.stringify(
      {
        date_ny: null,
        generated_at: null,
        written_at_ny: '16:05',
        trades: 0,
        wins: 0,
        losses: 0,
        win_rate: null,
        avg_r: null,
        realized_pnl: 0,
        alerts: 0,
        decisions: 0,
        test_trades: 0,
        notes: 'No completed session yet. The daily summary is written at 16:05 ET (after the 16:00 ET trading-day reset) each trading day.',
      },
      null,
      2
    ) + '\n'
  );
  await ensure(
    path.join(mem, 'super-summary.json'),
    JSON.stringify(
      {
        generated_at: null,
        source: 'initial',
        days_count: 0,
        trades: 0,
        wins: 0,
        losses: 0,
        win_rate: null,
        avg_r: null,
        total_pnl: 0,
        by_day: [],
        lessons: ['No prior sessions yet. Follow the framework and hard caps; skip unclear setups.'],
      },
      null,
      2
    ) + '\n'
  );
  await ensure(path.join(mem, 'last-day-trades.json'), JSON.stringify({ date_ny: null, trades: [] }, null, 2) + '\n');
  await ensure(
    path.join(dataRoot, 'scorecard.json'),
    JSON.stringify({ updated_at: null, running: computeRunning([]), entries: [] }, null, 2) + '\n'
  );
  await ensure(
    path.join(dataRoot, 'proofs.json'),
    JSON.stringify(
      {
        tests_passed: false,
        tests_at: null,
        tests_detail: null,
        dry_run_payload_at: null,
        dry_run_payload: null,
        model_call_ok: false,
        model_call_at: null,
        model_call_summary: null,
        order_path_verified: false,
        order_path_at: null,
        order_path_summary: null,
      },
      null,
      2
    ) + '\n'
  );
  const today = Risk.tradingDayKey(Date.now());
  await ensure(
    path.join(dataRoot, 'runtime-state.json'),
    JSON.stringify(
      {
        armed: false,
        dry_run: true,
        paper_mode: true,
        engine_running: false,
        stopped_reason: null,
        stopped_at: null,
        stop_requested: false,
        stopped_for_day: false,
        day_key: today,
        live_day_key: today,
        live_day_realized_pnl_usd: 0,
        day_start_equity: 1000,
        model_status: {
          ok: null,
          provider_ok: null,
          provider: null,
          model: null,
          checked_at: null,
          error: null,
          detail: 'No model call has been made yet.',
        },
        account_snapshot: {
          account_number: Risk.ACCOUNT_NUMBER,
          account_id: Risk.ACCOUNT_ID,
          account_type: 'Funded',
          equity: null,
          day_start_equity: 1000,
          max_drawdown_limit: null,
          drawdown_limit_source: null,
          open_positions: 0,
          trades_today: 0,
          updated_at: null,
          source: 'none',
        },
        last_heartbeat_at: null,
        extension_connected: false,
        flatten_on_reconnect: false,
        trades_today: 0,
        last_stop_reason: null,
        last_heartbeat: null,
      },
      null,
      2
    ) + '\n'
  );
  await ensure(path.join(dataRoot, 'executions.jsonl'), '');
  await ensure(path.join(dataRoot, 'dry-runs.jsonl'), '');
}

export async function loadMemory(dataRoot) {
  const mem = path.join(dataRoot, 'memory');
  const [daily, superSummary, lastDay] = await Promise.all([
    readJsonFile(path.join(mem, 'daily-summary.json'), { date_ny: null, trades: 0, notes: 'No daily summary yet.' }),
    readJsonFile(path.join(mem, 'super-summary.json'), { generated_at: null, trades: 0, lessons: [] }),
    readJsonFile(path.join(mem, 'last-day-trades.json'), { date_ny: null, trades: [] }),
  ]);
  return { daily_summary: daily, super_summary: superSummary, last_day_trades: lastDay };
}

/* Account B stop/floor flags are scoped to Account B in rt.liveB.
 * The legacy top-level stop_requested/floor_hit flags are never written by the
 * Account B floor stop anymore; old runtimes are migrated on read so nothing
 * account-agnostic can read them as a global stop. */
export function migrateRuntimeScopes(rt) {
  if (!rt || typeof rt !== 'object') return false;
  let changed = false;
  const hasLegacyFloor = rt.floor_hit === true || rt.floor_hit_reason != null || rt.floor_hit_at != null;
  const legacyFloorStop = rt.floor_hit === true && rt.stop_requested === true &&
    (rt.stop_source === 'floor' || /^drawdown floor:/i.test(String(rt.stopped_reason || '')) || !rt.stopped_reason);
  if (hasLegacyFloor || legacyFloorStop) {
    if (!rt.liveB || typeof rt.liveB !== 'object') rt.liveB = {};
    const s = rt.liveB;
    if (rt.floor_hit === true) {
      if (s.floor_hit !== true) { s.floor_hit = true; changed = true; }
      if (s.floor_hit_reason === undefined) { s.floor_hit_reason = rt.floor_hit_reason || null; changed = true; }
      if (s.floor_hit_at === undefined) { s.floor_hit_at = rt.floor_hit_at || null; changed = true; }
    }
    if (legacyFloorStop) {
      s.stop_requested = true;
      if (!s.stop_source) s.stop_source = 'floor';
      if (!s.stopped_reason) s.stopped_reason = rt.stopped_reason || (rt.floor_hit_reason ? 'drawdown floor: ' + rt.floor_hit_reason : null);
      if (!s.stopped_at) s.stopped_at = rt.stopped_at || rt.floor_hit_at || null;
      delete rt.stop_requested;
      delete rt.stop_source;
      delete rt.stopped_reason;
      delete rt.stopped_at;
      changed = true;
    }
    for (const k of ['floor_hit', 'floor_hit_reason', 'floor_hit_at']) {
      if (k in rt) { delete rt[k]; changed = true; }
    }
  }
  return changed;
}

export async function readRuntime(dataRoot) {
  const file = path.join(dataRoot, 'runtime-state.json');
  const raw = await readJsonFile(file, {});
  const today = Risk.tradingDayKey(Date.now());
  const rt = Object.assign(
    {
      armed: false,
      dry_run: true,
      paper_mode: true,
      engine_running: false,
      stopped_reason: null,
      stopped_at: null,
      stop_requested: false,
      stopped_for_day: false,
      day_key: today,
      live_day_key: null,
      live_day_realized_pnl_usd: 0,
      day_start_equity: 1000,
      model_status: { ok: null, checked_at: null, detail: 'No model call yet.' },
      account_snapshot: { account_number: Risk.ACCOUNT_NUMBER, account_id: Risk.ACCOUNT_ID, equity: null, day_start_equity: 1000, max_drawdown_limit: null, drawdown_limit_source: null, open_positions: 0, trades_today: 0 },
      last_heartbeat_at: null,
      last_quote: null,
      extension_connected: false,
      flatten_on_reconnect: false,
      trades_today: 0,
    },
    raw && typeof raw === 'object' ? raw : {}
  );
  migrateRuntimeScopes(rt);
  return rt;
}

export async function saveRuntime(dataRoot, runtime) {
  await atomicWriteJson(path.join(dataRoot, 'runtime-state.json'), runtime);
  return runtime;
}

export async function readProofs(dataRoot) {
  return readJsonFile(path.join(dataRoot, 'proofs.json'), {});
}

export async function saveProofs(dataRoot, proofs) {
  await atomicWriteJson(path.join(dataRoot, 'proofs.json'), proofs);
  return proofs;
}

// ---------------------------------------------------------------------------
// Scorecard and running stats
// ---------------------------------------------------------------------------
export function computeRunning(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const closedAll = list.filter((e) => e && e.outcome && e.outcome.closed === true);
  const real = closedAll.filter((e) => e.test !== true);
  const test = closedAll.filter((e) => e.test === true);
  const wins = real.filter((e) => Number(e.outcome.pnl_usd) > 0).length;
  const losses = real.filter((e) => Number(e.outcome.pnl_usd) < 0).length;
  const breakeven = real.length - wins - losses;
  const decidedWl = wins + losses;
  const winRate = decidedWl > 0 ? Math.round((wins / decidedWl) * 10000) / 10000 : null;
  const rs = real.map((e) => Number(e.outcome.r_multiple)).filter((v) => Number.isFinite(v));
  const avgR = rs.length ? Math.round((rs.reduce((a, b) => a + b, 0) / rs.length) * 10000) / 10000 : null;
  const pnls = real.map((e) => Number(e.outcome.pnl_usd)).filter((v) => Number.isFinite(v));
  const totalPnl = Math.round(pnls.reduce((a, b) => a + b, 0) * 1e6) / 1e6;
  const withDecision = list.filter((e) => e.decision && e.decision.action);
  const tradesDecided = list.filter((e) => e.decision && e.decision.action === 'trade').length;
  return {
    alerts: list.length,
    decisions: withDecision.length,
    trade_decisions: tradesDecided,
    closed_trades: real.length,
    wins,
    losses,
    breakeven,
    win_rate: winRate,
    avg_r: avgR,
    total_pnl_usd: totalPnl,
    test_trades: test.length,
    test_closed: test.length ? test.length : 0,
    all_closed_including_test: closedAll.length,
  };
}

export async function loadScorecard(dataRoot) {
  const sc = await readJsonFile(path.join(dataRoot, 'scorecard.json'), null);
  if (!sc || typeof sc !== 'object' || !Array.isArray(sc.entries)) {
    return { updated_at: null, running: computeRunning([]), entries: [] };
  }
  sc.running = computeRunning(sc.entries);
  return sc;
}

export async function saveScorecard(dataRoot, sc) {
  sc.updated_at = nowIso();
  sc.running = computeRunning(sc.entries);
  await atomicWriteJson(path.join(dataRoot, 'scorecard.json'), sc);
  return sc;
}

export async function upsertScorecardEntry(dataRoot, id, updater) {
  const sc = await loadScorecard(dataRoot);
  let entry = sc.entries.find((e) => e && e.id === id);
  if (!entry) {
    entry = {
      id,
      alert_id: id,
      created_at: nowIso(),
      updated_at: null,
      ny_date: Risk.tradingDayKey(Date.now()),
      test: false,
      alert: null,
      decision: null,
      execution: null,
      outcome: null,
    };
    sc.entries.push(entry);
  }
  const res = updater(entry, sc);
  if (res && typeof res === 'object') Object.assign(entry, res);
  entry.updated_at = nowIso();
  await saveScorecard(dataRoot, sc);
  return { scorecard: sc, entry };
}

// ---------------------------------------------------------------------------
// Daily summary (16:05 ET after the 16:00 ET trading-day reset), last-day trades, super summary (START)
// ---------------------------------------------------------------------------
function compactTrade(e) {
  const o = e.outcome || {};
  return {
    alert_id: e.id,
    ny_date: e.ny_date,
    test: e.test === true,
    opened_at: e.execution && e.execution.opened_at ? e.execution.opened_at : (e.execution && e.execution.filled_at) || null,
    closed_at: o.closed_at || null,
    side: (e.decision && e.decision.side) || (e.execution && e.execution.side) || null,
    lot: o.lot !== undefined ? o.lot : e.execution && e.execution.lot,
    entry: o.entry_price !== undefined ? o.entry_price : e.execution && e.execution.entry_price,
    exit: o.exit_price !== undefined ? o.exit_price : null,
    stop: (e.decision && e.decision.stop) || null,
    target: (e.decision && e.decision.target) || null,
    exit_reason: o.exit_reason || null,
    pnl_usd: o.pnl_usd !== undefined ? o.pnl_usd : null,
    r_multiple: o.r_multiple !== undefined ? o.r_multiple : null,
    fees_usd: o.fees_usd !== undefined ? o.fees_usd : null,
    bracket_verified: o.bracket_verified === true,
  };
}

export async function updateLastDayTrades(dataRoot, dateKey) {
  const sc = await loadScorecard(dataRoot);
  const trades = sc.entries
    .filter((e) => e && e.ny_date === dateKey && e.outcome && e.outcome.closed === true)
    .map(compactTrade);
  const file = path.join(dataRoot, 'memory', 'last-day-trades.json');
  await atomicWriteJson(file, { date_ny: dateKey, updated_at: nowIso(), trades });
  return { date_ny: dateKey, trades };
}

export async function maybeWriteDailySummary(dataRoot, nowMs) {
  const now = nowMs === undefined ? Date.now() : nowMs;
  const p = Risk.nyParts(now);
  const mins = p.minuteOfDay + p.S / 60;
  if (mins < 16 * 60 + 5) return { written: false, reason: 'before 16:05 ET' };
  const dayKey = Risk.tradingDayKey(now);
  const memDir = path.join(dataRoot, 'memory');
  const current = await readJsonFile(path.join(memDir, 'daily-summary.json'), {});
  if (current && current.date_ny === dayKey) return { written: false, reason: 'already written for ' + dayKey };
  const sc = await loadScorecard(dataRoot);
  const todays = sc.entries.filter((e) => e && e.ny_date === dayKey);
  const todayReal = todays.filter((e) => e.test !== true);
  const closedReal = todayReal.filter((e) => e.outcome && e.outcome.closed === true);
  const closedTest = todays.filter((e) => e.test === true && e.outcome && e.outcome.closed === true);
  const wins = closedReal.filter((e) => Number(e.outcome.pnl_usd) > 0).length;
  const losses = closedReal.filter((e) => Number(e.outcome.pnl_usd) < 0).length;
  const decidedWl = wins + losses;
  const winRate = decidedWl ? Math.round((wins / decidedWl) * 10000) / 10000 : null;
  const rs = closedReal.map((e) => Number(e.outcome.r_multiple)).filter(Number.isFinite);
  const avgR = rs.length ? Math.round((rs.reduce((a, b) => a + b, 0) / rs.length) * 10000) / 10000 : null;
  const pnl = closedReal.reduce((a, e) => a + (Number(e.outcome.pnl_usd) || 0), 0);
  const summary = {
    date_ny: dayKey,
    generated_at: nowIso(),
    written_at_ny: '16:05',
    trades: closedReal.length,
    wins,
    losses,
    win_rate: winRate,
    avg_r: avgR,
    realized_pnl: Math.round(pnl * 1e6) / 1e6,
    alerts: todays.length,
    decisions: todays.filter((e) => e.decision && e.decision.action).length,
    skipped: todays.filter((e) => e.decision && e.decision.action === 'skip').length,
    test_trades: closedTest.length,
    trades_list: closedReal.map(compactTrade),
    notes:
      todays.length === 0
        ? 'No alerts or trades recorded for this session.'
        : closedReal.length === 0
        ? 'No real trades closed; check skip reasons and setups.'
        : 'Session closed flat at 16:00 ET; results from Vest balance and trade history.',
  };
  await atomicWriteJson(path.join(memDir, 'daily', `${dayKey}.json`), summary);
  await atomicWriteJson(path.join(memDir, 'daily-summary.json'), summary);
  await updateLastDayTrades(dataRoot, dayKey);
  return { written: true, summary };
}

export async function rebuildSuperSummary(dataRoot, nowMs) {
  const memDir = path.join(dataRoot, 'memory');
  const dailyDir = path.join(memDir, 'daily');
  let files = [];
  try {
    files = (await fs.readdir(dailyDir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  } catch {}
  const byDay = [];
  for (const f of files) {
    const d = await readJsonFile(path.join(dailyDir, f), null);
    if (d && d.date_ny) {
      byDay.push({
        date_ny: d.date_ny,
        trades: Number(d.trades) || 0,
        wins: Number(d.wins) || 0,
        losses: Number(d.losses) || 0,
        win_rate: d.win_rate === undefined ? null : d.win_rate,
        avg_r: d.avg_r === undefined ? null : d.avg_r,
        realized_pnl: Number(d.realized_pnl) || 0,
        test_trades: Number(d.test_trades) || 0,
      });
    }
  }
  const sc = await loadScorecard(dataRoot);
  // If there are closed real trades with no daily archive yet, include them in totals.
  const archivedDates = new Set(byDay.map((d) => d.date_ny));
  const unarchived = sc.entries.filter(
    (e) => e && e.test !== true && e.outcome && e.outcome.closed === true && !archivedDates.has(e.ny_date)
  );
  const totals = byDay.reduce(
    (acc, d) => {
      acc.trades += d.trades;
      acc.wins += d.wins;
      acc.losses += d.losses;
      acc.total_pnl += d.realized_pnl;
      return acc;
    },
    { trades: 0, wins: 0, losses: 0, total_pnl: 0 }
  );
  const unarchPnl = unarchived.reduce((a, e) => a + (Number(e.outcome.pnl_usd) || 0), 0);
  const unarchWins = unarchived.filter((e) => Number(e.outcome.pnl_usd) > 0).length;
  const unarchLosses = unarchived.filter((e) => Number(e.outcome.pnl_usd) < 0).length;
  const allRs = [
    ...byDay.map((d) => d.avg_r),
    ...unarchived.map((e) => Number(e.outcome.r_multiple)),
  ].filter((v) => Number.isFinite(v));
  const decided = totals.wins + totals.losses + unarchWins + unarchLosses;
  const wins = totals.wins + unarchWins;
  const superSummary = {
    generated_at: nowIso(),
    source: 'rebuilt at START from daily summaries and scorecard',
    days_count: byDay.length,
    trades: totals.trades + unarchived.length,
    wins,
    losses: totals.losses + unarchLosses,
    win_rate: decided ? Math.round((wins / decided) * 10000) / 10000 : null,
    avg_r: allRs.length ? Math.round((allRs.reduce((a, b) => a + b, 0) / allRs.length) * 10000) / 10000 : null,
    total_pnl: Math.round((totals.total_pnl + unarchPnl) * 1e6) / 1e6,
    by_day: byDay.slice(-15),
    unarchived_closed_trades: unarchived.length,
    lessons: [],
  };
  if (byDay.length === 0 && unarchived.length === 0) {
    superSummary.lessons.push('No completed sessions yet. Follow the framework and hard caps; skip unclear setups.');
  } else {
    const best = byDay.slice().sort((a, b) => b.realized_pnl - a.realized_pnl)[0];
    if (best) superSummary.lessons.push(`Best recorded day: ${best.date_ny} ($${best.realized_pnl.toFixed(2)}).`);
    if (superSummary.win_rate !== null) superSummary.lessons.push(`Win rate so far ${(superSummary.win_rate * 100).toFixed(1)}% with average ${superSummary.avg_r === null ? 'n/a' : superSummary.avg_r.toFixed(2)}R. Keep risk ≤ $10 per trade.`);
    superSummary.lessons.push('Memory is built from recorded outcomes only; re-check the live charts and levels every alert.');
  }
  await atomicWriteJson(path.join(memDir, 'super-summary.json'), superSummary);
  return superSummary;
}
