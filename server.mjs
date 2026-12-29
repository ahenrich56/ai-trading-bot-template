#!/usr/bin/env node
/*
 * Vest Opening Bot - Stage 2/3 local server.
 *
 * - Stage 2: on each alert, builds the model prompt (rules.md + all three
 *   memory files + recent candles + 3 chart PNG paths), calls the configured
 *   model once, validates strict JSON and logs the exact prompt/answer in the
 *   journal. Malformed / late / failed answers become safe skips.
 * - Stage 3: execution happens only through the signed-in Vest tab via the
 *   extension (DOM ticket + page's own POST /v3/positions/open). This server
 *   never talks to Vest, holds no credentials and has no order code. It stores
 *   execution events, enforces the server side arming gate, scorecard, memory
 *   summaries and the heartbeat/disconnect stop flag.
 *
 * Start: node server.mjs   ->   http://127.0.0.1:5288/
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  ensureStage23Files,
  readJournalEntries,
  updateJournalEntry,
  loadRules,
  loadMemory,
  readRuntime,
  saveRuntime,
  readProofs,
  saveProofs,
  loadScorecard,
  upsertScorecardEntry,
  maybeWriteDailySummary,
  rebuildSuperSummary,
  updateLastDayTrades,
  appendJsonLine,
  atomicWriteJson,
  readJsonFile,
  nyParts,
  nowIso,
} from './lib/memory.mjs';
import { runModelDecision, getProviderConfig, buildDecisionPrompt } from './lib/model.mjs';
import {
  readPaperCalls,
  recordPaperCall,
  backfillPaperLedger,
  fetchKlines,
  fetchKlines1m,
  scorePendingCalls,
  appendPaperCall,
  computeScoreboard,
  writeSummaryFile,
  evaluate5mCall,
  evaluateR1Call,
  computeLoopState,
  computeR1LoopState,
  enrichPaperCallMemory,
  closed5mFrom1m,
  strategyNameOfCall,
  PAPER_STRATEGY_FIVE_MIN,
  PAPER_STRATEGY_R1,
  PAPER_STRATEGY_EMA02,
  BTC_TREND_STRATEGIES,
  R1_STRATEGY,
  R1_SYMBOL,
  R1_LABEL,
  R1_RULE_SUMMARY,
  R1_SIZING_RULE_TEXT,
} from './lib/paper.mjs';
import {
  evaluateTradeManagement,
  applyManagementToPaperCall,
  MANAGE_VERSION,
  MANAGE_RULES,
} from './lib/manage.mjs';
import {
  BRAIN_VERSION,
  BRAIN_ONLINE_WINDOW_MS,
  AI_ENTRY_TIMEOUT_MS_DEFAULT,
  AI_ENTRY_TIMEOUT_MS_MIN,
  AI_ENTRY_TIMEOUT_MS_MAX,
  AI_MANAGE_TIMEOUT_MS_DEFAULT,
  AI_MANAGE_TIMEOUT_MS_MIN,
  AI_MANAGE_TIMEOUT_MS_MAX,
  AI_ENTRY_MAX_DRIFT_R,
  ENTRY_REPLY_SHAPE,
  MANAGE_REPLY_SHAPE,
  MILESTONE_REPLY_SHAPE,
  buildEntryPrompt,
  buildManagePrompt,
  validateEntryReply,
  validateManageReply,
  brainConstants,
} from './lib/brain.mjs';
import {
  loadBrainMemory,
  saveBrainMemory,
  addAiAnswer,
  buildAiGradeRecord,
  buildScorecard,
  buildLastDecisions,
  summarizeScores,
  isLegacyBtcCall,
  brainUtcDayKey,
  BRAIN_MEMORY_VERSION,
  BTC_NEW_SETUP_PROFILE,
} from './lib/brain-memory.mjs';
import {
  DECISION_MEMORY_FILE,
  emptyDecisionMemory,
  normalizeDecisionMemory,
  recordSkippedSetup,
  findSuppressedSetup,
} from './lib/decision-memory.mjs';
import {
  ENTRY_PREFILTER_CODES,
  MIN_TARGET_R as PREFILTER_MIN_TARGET_R,
  evaluateEntryPrefilter,
  prefilterCodeFromGateReason,
  staleOrMissingCandles,
} from './lib/brain-prefilter.mjs';
import {
  readMemoryGraph,
  readMemoryGraphStats,
  syncMemoryGraph,
  searchMemoryGraph,
} from './lib/graph.mjs';
import {
  defaultVaultRoot,
  syncMemoryVault,
  vaultNoteCounts,
} from './lib/vault.mjs';
import { loadInstrument, resolveInstrument, instrumentForSymbol } from './lib/instrument.mjs';
import { activeBranchFor, ndxMarketState, next5mCloseMs } from './lib/session.mjs';
import { deriveInstrumentLearning, deriveAllInstruments, strategyForLoop, computeInstrumentStats } from './lib/learning.mjs';
import { maybeRotateLedger, DEFAULT_ARCHIVE_DAYS } from './lib/ledger-maint.mjs';
import { getBroker } from './brokers/index.mjs';

const require = createRequire(import.meta.url);
const Risk = require('./brokers/vest/extension/lib/risk.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = __dirname;
const DATA_ROOT = path.resolve(process.env.VEST_BOT_DATA || path.join(PROJECT_ROOT, 'data'));
const KNOWLEDGE_DIR = path.resolve(process.env.VEST_BOT_KNOWLEDGE || path.join(PROJECT_ROOT, 'knowledge'));
const BROKER = getBroker();
const VAULT_ROOT = defaultVaultRoot({ dataRoot: DATA_ROOT });
const CHARTS_DIR = path.join(DATA_ROOT, 'charts');
const ACCOUNTS_FILE = path.join(DATA_ROOT, 'accounts.json');
const SETTINGS_FILE = path.join(DATA_ROOT, 'settings.json');
const JOURNAL_FILE = path.join(DATA_ROOT, 'journal.jsonl');
const EXECUTIONS_FILE = path.join(DATA_ROOT, 'executions.jsonl');
const DECISION_MEMORY_PATH = path.join(DATA_ROOT, DECISION_MEMORY_FILE);
const DRY_RUNS_FILE = path.join(DATA_ROOT, 'dry-runs.jsonl');
const DASHBOARD_FILE = path.join(__dirname, 'dashboard.html');
const MEMORY_PAGE_FILE = path.join(__dirname, 'memory.html');
const REVIEW_DIR = process.env.VEST_BOT_REVIEW_DIR || path.join(DATA_ROOT, 'review');
const PAPER_SUMMARY_FILE = path.join(REVIEW_DIR, 'vest-bot-paper-calls.md');
const PAPER_SUMMARY_REL = 'review/vest-bot-paper-calls.md';
// Active paper-loop instrument (data/instrument.json or env VEST_BOT_INSTRUMENT).
// Default NDX; switch to BTC-PERP with `node lib/instrument.mjs btc` + restart.
const INSTRUMENT = loadInstrument(DATA_ROOT);
const NDX_INSTRUMENT = resolveInstrument('ndx');
const BTC_INSTRUMENT = resolveInstrument('btc');
const PAPER_LOOP_INTERVAL_MS = 300000;
let paperKlinesCache = { at: 0, symbol: null, bars: [] };
let r1Klines5mCache = { at: 0, symbol: null, bars: [] };
const PAPER_LOOP_TICK_MS = Math.max(2000, Number(process.env.VEST_BOT_PAPER_LOOP_TICK_MS || 5000));
// Closed paper calls older than this many days move to monthly gzip archives.
const LEDGER_ARCHIVE_DAYS = Math.max(0, Number(process.env.VEST_BOT_LEDGER_ARCHIVE_DAYS || DEFAULT_ARCHIVE_DAYS));
let paperOpChain = Promise.resolve();
function enqueuePaperOp(fn) {
  const run = paperOpChain.then(fn, fn);
  paperOpChain = run.catch(() => {});
  return run;
}

const HOST = '127.0.0.1';
const PORT = Number(process.env.VEST_BOT_PORT || 5288);
const MAX_BODY_BYTES = 30 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ACCOUNTS = 10;
const ALLOWED_TIMEFRAMES = ['15m', '5m', '1m'];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HEARTBEAT_TIMEOUT_MS = 8000;
// Chrome throttles page timers in a hidden tab, so the Vest tab heartbeat can
// arrive every 10-25s while Chrome is behind another window. Account A keeps
// its armed state through that short gap and only auto-disarms when the page
// is really unresponsive (over 45s without a heartbeat). Account B keeps the
// 8s timeout.
const LIVEA_HEARTBEAT_LOST_MS = 45000;
// The extension moves the Vest tab between /trade/NAS100-PERP and
// /trade/BTC-PERP at a session branch change (the order ticket and the page
// quote are tied to the market shown on the page). That move is the bot's OWN
// navigation: the extension posts /api/page-switch just before it starts, and
// the heartbeat watchdog uses this longer grace while the switch is in flight
// so the bot never disarms itself during its own page load. A page that never
// returns (real crash, lost tab, big sleep) still auto-disarms after the grace.
const PAGE_SWITCH_GRACE_MS = 120000;
function pageSwitchPending(rt, nowMs) {
  const ps = rt && rt.page_switch && typeof rt.page_switch === 'object' ? rt.page_switch : null;
  if (!ps) return null;
  const rawMs = Number(ps.started_at_ms);
  const startedMs = Number.isFinite(rawMs) && rawMs > 0 ? rawMs : (ps.started_at ? Date.parse(ps.started_at) : NaN);
  if (!Number.isFinite(startedMs)) return null;
  const age = Number(nowMs) - startedMs;
  if (age < 0 || age > PAGE_SWITCH_GRACE_MS) return null;
  return ps;
}
// An entry may proceed if Account A was auto-disarmed for a heartbeat gap in
// the last two minutes, the heartbeat is back, Vest is signed in, and the
// account snapshot is fresh.
const LIVEA_GAP_REARM_WINDOW_MS = 120000;
const AUTO_REARM_MIN_EQUITY_USD = Risk.LIVE_EQUITY_FLOOR_USD; // $995 drawdown floor: never auto re-arm at or below it (Vest max drawdown fails at $990).
// Auto re-arm retries with short backoff for up to a few minutes when a close
// is blocked by transient freshness checks (stale quote / heartbeat / flat check).
const AUTO_REARM_RETRY_DELAYS_MS = (() => {
  const raw = String(process.env.VEST_BOT_AUTO_REARM_RETRY_MS || '').trim();
  const parsed = raw ? raw.split(',').map((x) => Number(x)).filter((x) => Number.isFinite(x) && x >= 0) : [];
  return parsed.length ? parsed : [2000, 4000, 8000, 15000, 20000, 30000, 30000, 30000, 30000, 30000, 30000, 30000, 30000];
})();
const autoRearmTimers = new Map();
const REARM_TRANSIENT_RE = /Fresh bid\/ask quote from Vest page|Extension connected with fresh heartbeat|No open position before arming/;
function isTransientRearmBlock(reasons) {
  const list = Array.isArray(reasons) ? reasons : [];
  return list.length > 0 && list.every((r) => REARM_TRANSIENT_RE.test(String(r)));
}
const ACCOUNT_SNAPSHOT_MAX_AGE_MS = 120000;
const QUOTE_MAX_AGE_MS = 15000;
const LIVEA_NUMBER = Risk.ACCOUNT_A_NUMBER;
const LIVEA_ID = Risk.ACCOUNT_A_ID;
// Sim route on Vest Account B (2026-12-26, ): a paper take is copied
// to a real Vest ticket on Account B ONLY, with entry + SL + TP at entry, sized
// to fit the room above Account B's floor $990 (Vest max_drawdown_limit).
// Account A is never used by this route. The legacy Account B route keeps its
// own fields, its $995 floor and its rules unchanged.
const SIMB_NUMBER = Risk.ACCOUNT_NUMBER;
const SIMB_ID = Risk.ACCOUNT_ID;
const SIMB_FLOOR_USD = Risk.SIMB_FLOOR_USD;
const SIMB_ROUTE = 'simB';
/* Human-readable account label for logs and prompts (A = 1001, B = 1002). */
function acctLabel(n) {
  const s = String(n === undefined || n === null ? '' : n);
  if (s === String(LIVEA_NUMBER)) return 'A';
  if (s === String(SIMB_NUMBER)) return 'B';
  return s;
}
const LIVEA_DRAWDOWN_STOP_USD = Risk.LIVEA_DRAWDOWN_STOP_USD;
const DEFAULT_SETTINGS = { fvg_atr_multiple: 0.5, active_release_bars: 3, rearm_bars: 5, freebuff_model: 'openai/gpt-6-luna', decision_provider: 'chat', chat_timeout_ms: 120000, allow_live_5m_entries: true, ai_entry_filter: false, ai_trade_management: false, ai_entry_timeout_ms: AI_ENTRY_TIMEOUT_MS_DEFAULT, ai_manage_timeout_ms: AI_MANAGE_TIMEOUT_MS_DEFAULT };
const LIVE_5M_PAUSE_REASON = '5m entry engine failed validation';
const LIVE_5M_ENTRY_FLAG = 'allow_live_5m_entries';
const LIVE_5M_ENTRY_FLAG_FILE = 'data/settings.json';
const CHAT_PROVIDER_MODEL = 'freebuff-chat';
const pendingAlerts = new Map();
const pendingBrain = new Map();
const brainPollState = { activePollers: 0, lastPollAt: 0, lastPollAtIso: null, lastDecisionAt: 0, lastDecisionAtIso: null, lastPersistAt: 0 };
// Serial chain for data/brain-memory.json (AI answer grading + scorecard).
let brainMemChain = Promise.resolve();
function enqueueBrainMem(fn) {
  const run = brainMemChain.then(fn, fn);
  brainMemChain = run.catch(() => {});
  return run;
}

let writeChain = Promise.resolve();
function enqueueWrite(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.catch(() => {});
  return run;
}
let decisionQueue = Promise.resolve();
function enqueueDecision(alertId) {
  const run = decisionQueue.then(() => processAlertDecision(alertId));
  decisionQueue = run.catch(() => {});
  return run;
}

function log(...args) {
  console.log(`[vest-bot ${new Date().toISOString()}]`, ...args);
}

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || null;
  }
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 10000) / 10000;
}

function finiteOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function clipped(v, maxLen) {
  if (v === null || v === undefined) return '';
  return String(v).trim().slice(0, maxLen);
}

function clampNumber(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}

async function ensureFile(file, content) {
  try {
    await fs.access(file);
  } catch {
    await fs.writeFile(file, content, 'utf8');
  }
}

/* First start: seed the editable rules from knowledge/. A user's own
 * knowledge/rules.md wins; otherwise knowledge/rules.EXAMPLE.md is copied to
 * data/rules.md. Optional knowledge/memory/*.json notes are copied too; the
 * stage 2/3 files fill in any remaining defaults afterwards. */
async function seedKnowledge() {
  const rulesTarget = path.join(DATA_ROOT, 'rules.md');
  let hasRules = false;
  try { await fs.access(rulesTarget); hasRules = true; } catch {}
  if (!hasRules) {
    for (const src of [path.join(KNOWLEDGE_DIR, 'rules.md'), path.join(KNOWLEDGE_DIR, 'rules.EXAMPLE.md')]) {
      try {
        const text = await fs.readFile(src, 'utf8');
        if (!text.trim()) continue;
        await fs.mkdir(DATA_ROOT, { recursive: true });
        await fs.writeFile(rulesTarget, text, 'utf8');
        log(`rules seeded from ${src}`);
        break;
      } catch {}
    }
  }
  for (const name of ['daily-summary.json', 'super-summary.json', 'last-day-trades.json']) {
    const target = path.join(DATA_ROOT, 'memory', name);
    try { await fs.access(target); continue; } catch {}
    try {
      const text = await fs.readFile(path.join(KNOWLEDGE_DIR, 'memory', name), 'utf8');
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, text, 'utf8');
    } catch {}
  }
}

async function initDataDir() {
  await fs.mkdir(CHARTS_DIR, { recursive: true });
  await ensureFile(ACCOUNTS_FILE, '[]\n');
  await ensureFile(SETTINGS_FILE, JSON.stringify(DEFAULT_SETTINGS, null, 2) + '\n');
  await ensureFile(JOURNAL_FILE, '');
  await seedKnowledge();
  await ensureStage23Files(DATA_ROOT);
  // Adopt Vest's personal day start equity if present in the saved account read.
  await enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    const today = Risk.tradingDayKey(Date.now());
    if (!rt.day_key) rt.day_key = today;
    if (!Number.isFinite(Number(rt.day_start_equity)) || Number(rt.day_start_equity) <= 0) rt.day_start_equity = 1000;
    // A live trade closed without an exit row keeps a pending readback request
    // across restarts so the extension can backfill the real Vest fill.
    let queued = false;
    if (!(rt.live_pending_exit && rt.live_pending_exit.journal_id)) {
      const entries = await readJournalEntries(DATA_ROOT);
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (!e || e.kind !== 'live_trade' || e.live !== true || e.test === true) continue;
        const ex = e.execution || {};
        const out = e.outcome || {};
        const closed = out.closed === true || ex.status === 'closed';
        if (!closed) continue;
        const exitPx = finiteOrNull(ex.exit_price !== undefined ? ex.exit_price : out.exit_price);
        if (exitPx !== null) continue;
        const dec = e.decision || {};
        const filledAt = ex.filled_at || out.opened_at || e.created_at || null;
        const filledMs = filledAt ? Date.parse(filledAt) : NaN;
        rt.live_pending_exit = {
          journal_id: e.id,
          paper_call_id: e.paper_call_id || ex.paper_call_id || null,
          side: e.direction_hint || dec.side || ex.side || 'long',
          lot: finiteOrNull(ex.lot) ?? finiteOrNull(ex.lots),
          entry_price: finiteOrNull(ex.entry_price) ?? finiteOrNull(e.price),
          entry_fee_usd: finiteOrNull(ex.entry_fee_usd) ?? finiteOrNull(ex.fees_usd),
          stop: finiteOrNull(ex.stop) ?? finiteOrNull(dec.stop),
          target: finiteOrNull(ex.target) ?? finiteOrNull(dec.target),
          planned_risk_usd: finiteOrNull(ex.risk_at_stop_usd) ?? finiteOrNull(dec.planned_risk_usd),
          opened_at: filledAt,
          opened_ms: Number.isFinite(filledMs) ? filledMs : null,
          closed_at: ex.closed_at || out.closed_at || e.saved_at || null,
          detected_at: nowIso(),
        };
        queued = true;
        break;
      }
    }
    await saveRuntime(DATA_ROOT, rt);
    if (queued) log('pending exit readback queued from journal for ' + rt.live_pending_exit.journal_id);
  });
}

function sanitizeSettings(input) {
  const s = input && typeof input === 'object' ? input : {};
  const fvg = clampNumber(s.fvg_atr_multiple, 0.05, 10, DEFAULT_SETTINGS.fvg_atr_multiple);
  const release = Math.round(clampNumber(s.active_release_bars, 1, 120, DEFAULT_SETTINGS.active_release_bars));
  const rearm = Math.round(clampNumber(s.rearm_bars, 1, 240, DEFAULT_SETTINGS.rearm_bars));
  const rawModel = typeof s.freebuff_model === 'string' ? s.freebuff_model.trim() : '';
  const freebuffModel = /^[A-Za-z0-9][A-Za-z0-9._\/-]{2,79}$/.test(rawModel) ? rawModel : DEFAULT_SETTINGS.freebuff_model;
  const rawProvider = typeof s.decision_provider === 'string' ? s.decision_provider.trim().toLowerCase() : '';
  const decisionProvider = ['chat', 'freebuff', 'claude-cli', 'anthropic-api', 'mock'].includes(rawProvider) ? rawProvider : DEFAULT_SETTINGS.decision_provider;
  const chatTimeoutMs = Math.round(clampNumber(s.chat_timeout_ms, 10000, 180000, DEFAULT_SETTINGS.chat_timeout_ms));
  const allowLive5mEntries = s[LIVE_5M_ENTRY_FLAG] !== false;
  const aiEntryFilter = s.ai_entry_filter === true;
  const aiTradeManagement = s.ai_trade_management === true;
  const aiEntryTimeoutMs = Math.round(clampNumber(s.ai_entry_timeout_ms, AI_ENTRY_TIMEOUT_MS_MIN, AI_ENTRY_TIMEOUT_MS_MAX, DEFAULT_SETTINGS.ai_entry_timeout_ms));
  const aiManageTimeoutMs = Math.round(clampNumber(s.ai_manage_timeout_ms, AI_MANAGE_TIMEOUT_MS_MIN, AI_MANAGE_TIMEOUT_MS_MAX, DEFAULT_SETTINGS.ai_manage_timeout_ms));
  return {
    fvg_atr_multiple: Math.round(fvg * 100) / 100,
    active_release_bars: release,
    rearm_bars: rearm,
    freebuff_model: freebuffModel,
    decision_provider: decisionProvider,
    chat_timeout_ms: chatTimeoutMs,
    allow_live_5m_entries: allowLive5mEntries,
    ai_entry_filter: aiEntryFilter,
    ai_trade_management: aiTradeManagement,
    ai_entry_timeout_ms: aiEntryTimeoutMs,
    ai_manage_timeout_ms: aiManageTimeoutMs,
  };
}

function live5mPauseInfo(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const allowed = s[LIVE_5M_ENTRY_FLAG] !== false;
  return {
    paused: !allowed,
    allow_live_5m_entries: allowed,
    reason: allowed ? null : LIVE_5M_PAUSE_REASON,
    flag: LIVE_5M_ENTRY_FLAG,
    flag_file: LIVE_5M_ENTRY_FLAG_FILE,
    applies_to_accounts: [Risk.ACCOUNT_NUMBER, LIVEA_NUMBER],
    paper_5m_continues: true,
    r1_paper_continues: true,
    floors_and_baselines_unchanged: true,
  };
}

async function readLive5mPauseInfo() {
  const raw = await readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS);
  return live5mPauseInfo(sanitizeSettings(raw));
}

function live5mPauseInfoSync() {
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'));
    return live5mPauseInfo(sanitizeSettings(raw));
  } catch {
    return live5mPauseInfo(DEFAULT_SETTINGS);
  }
}

async function recordLive5mPauseInJournal(pauseInfo) {
  if (!pauseInfo || pauseInfo.paused !== true) return false;
  const entries = await readJournalEntries(DATA_ROOT);
  const already = entries.some((e) => e && e.kind === 'live_entries_paused' && e.reason === LIVE_5M_PAUSE_REASON && e.flag === LIVE_5M_ENTRY_FLAG && e.active === true);
  if (already) return false;
  const now = nowIso();
  const entry = {
    id: 'live-entries-pause-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
    schema: 'vest-bot-journal-v3', stage: 3, kind: 'live_entries_paused', live: true, test: false,
    account_numbers: [Risk.ACCOUNT_NUMBER, LIVEA_NUMBER], account_number: null,
    created_at: now, created_at_ny: now, saved_at: now,
    reason: LIVE_5M_PAUSE_REASON,
    flag: LIVE_5M_ENTRY_FLAG,
    flag_file: LIVE_5M_ENTRY_FLAG_FILE,
    active: true,
    paused: true,
    note: 'New live 5m entries are on hold for Accounts 1002 and 43. Both accounts stay enabled with unchanged floors and baselines. Paper 5m and R1 paper keep running. No position was closed.',
  };
  await appendJsonLine(JOURNAL_FILE, entry);
  log('journal: live entries paused — ' + LIVE_5M_PAUSE_REASON + ' (flag ' + LIVE_5M_ENTRY_FLAG + ' in ' + LIVE_5M_ENTRY_FLAG_FILE + ')');
  return true;
}

function resolveDecisionProvider(settings, env = process.env) {
  const forced = String(env.VEST_BOT_MODEL_PROVIDER || '').trim().toLowerCase();
  if (!forced && settings && settings.decision_provider === 'chat') {
    const envTimeout = Number(env.VEST_BOT_CHAT_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(envTimeout) && envTimeout >= 500 ? Math.min(180000, Math.round(envTimeout)) : settings.chat_timeout_ms || DEFAULT_SETTINGS.chat_timeout_ms;
    return { name: 'chat', model: CHAT_PROVIDER_MODEL, timeoutMs };
  }
  return getProviderConfig(env, settings);
}

function activePendingAlert() {
  const now = Date.now();
  for (const p of pendingAlerts.values()) {
    if (p.status === 'pending' && p.expires_at_ms > now) return p;
  }
  return null;
}

function pendingAlertPublic(p) {
  if (!p) return null;
  const now = Date.now();
  return {
    alert_id: p.alert_id,
    test: p.test === true,
    status: p.status,
    created_at: p.created_at,
    created_at_ms: p.created_at_ms,
    expires_at: p.expires_at,
    expires_at_ms: p.expires_at_ms,
    timeout_ms: p.timeout_ms,
    age_ms: Math.max(0, now - p.created_at_ms),
    remaining_ms: Math.max(0, p.expires_at_ms - now),
    system_prompt: p.system_prompt,
    user_prompt: p.user_prompt,
    prompt_text: p.prompt_text,
    chart_paths: p.chart_paths,
    account_context: p.account_context,
    quote_context: p.quote_context,
    rules_sha256: p.rules_sha256,
    decided_by: p.decided_by || null,
    decided_at: p.decided_at || null,
    duration_ms: p.duration_ms !== undefined ? p.duration_ms : null,
    decision_summary: p.decision_summary || null,
  };
}

async function waitForPendingAlert(waitMs) {
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const p = activePendingAlert();
    if (p) return p;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, Math.min(250, Math.max(10, deadline - Date.now()))));
  }
}

/* ---------------- AI brain request queue (entry + manage + readiness) ---------------- */
function prunePendingBrain() {
  const now = Date.now();
  if (pendingBrain.size < 80) return;
  const list = Array.from(pendingBrain.values());
  for (const p of list) {
    if (p.status !== 'pending' && p.expires_at_ms && now - p.expires_at_ms > 600000) pendingBrain.delete(p.request_id);
  }
}

function activePendingBrain() {
  const now = Date.now();
  const live = [];
  const tests = [];
  for (const p of pendingBrain.values()) {
    if (!p || p.status !== 'pending') continue;
    if (p.expires_at_ms && p.expires_at_ms <= now) continue;
    (p.test === true ? tests : live).push(p);
  }
  const pick = (arr, kinds) => {
    for (const k of kinds) { const found = arr.find((p) => p.kind === k); if (found) return found; }
    return null;
  };
  // Real trade requests first (open trade management > new entry), then readiness tests.
  return pick(live, ['manage', 'entry']) || pick(tests, ['entry', 'manage']);
}

function pendingBrainPublic(p) {
  if (!p) return null;
  const now = Date.now();
  return {
    kind: p.kind,
    request_id: p.request_id,
    alert_id: p.request_id,
    journal_id: p.journal_id || null,
    readiness_id: p.readiness_id || null,
    test: p.test === true,
    dry_run: p.dry_run === true,
    status: p.status,
    created_at: p.created_at,
    created_at_ms: p.created_at_ms,
    route: p.route || null,
    simB: p.simB === true,
    expires_at: p.expires_at,
    expires_at_ms: p.expires_at_ms,
    timeout_ms: p.timeout_ms,
    age_ms: Math.max(0, now - p.created_at_ms),
    remaining_ms: Math.max(0, p.expires_at_ms - now),
    model: p.model || CHAT_PROVIDER_MODEL,
    system_prompt: p.system_prompt,
    user_prompt: p.user_prompt,
    prompt_text: p.prompt_text,
    context: p.context || null,
    reply_shape: p.reply_shape || (p.kind === 'entry' ? ENTRY_REPLY_SHAPE : MANAGE_REPLY_SHAPE),
    decided_by: p.decided_by || null,
    decided_at: p.decided_at || null,
    duration_ms: p.duration_ms !== undefined ? p.duration_ms : null,
    decision_summary: p.decision_summary || null,
  };
}

async function waitForPendingRequest(waitMs) {
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const alert = activePendingAlert();
    if (alert) return { kind: 'alert', item: alert };
    const brain = activePendingBrain();
    if (brain) return { kind: brain.kind, item: brain };
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, Math.min(250, Math.max(10, deadline - Date.now()))));
  }
}

function touchBrainPoll() {
  const now = Date.now();
  brainPollState.lastPollAt = now;
  brainPollState.lastPollAtIso = new Date(now).toISOString();
  if (now - brainPollState.lastPersistAt < 5000) return;
  brainPollState.lastPersistAt = now;
  enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    const ab = rt.ai_brain && typeof rt.ai_brain === 'object' ? rt.ai_brain : {};
    ab.version = BRAIN_VERSION;
    ab.last_poll_at = new Date(now).toISOString();
    ab.last_poll_at_ms = now;
    rt.ai_brain = ab;
    await saveRuntime(DATA_ROOT, rt);
  }).catch((err) => log('brain poll persist error', (err && err.message) || err));
}

function brainStatusFromRuntime(rt, settings, nowMs) {
  const now = nowMs !== undefined && nowMs !== null ? Number(nowMs) : Date.now();
  const ab = rt && rt.ai_brain && typeof rt.ai_brain === 'object' ? rt.ai_brain : {};
  const lastPollMs = Math.max(Number(ab.last_poll_at_ms) || 0, Date.parse(ab.last_poll_at || '') || 0, Number(brainPollState.lastPollAt) || 0);
  const lastDecisionMs = Math.max(Number(ab.last_decision_at_ms) || 0, Date.parse(ab.last_decision_at || '') || 0, Number(brainPollState.lastDecisionAt) || 0);
  const activePollers = Number(brainPollState.activePollers) || 0;
  const lastActivityMs = Math.max(lastPollMs, lastDecisionMs);
  // Online means the brain is actually polling (or polled inside the window).
  // A server-side skip/fallback decision must never make an absent brain look online.
  const online = activePollers > 0 || (lastPollMs > 0 && now - lastPollMs <= BRAIN_ONLINE_WINDOW_MS);
  const s = settings && typeof settings === 'object' ? settings : null;
  const entryOn = s ? s.ai_entry_filter === true : null;
  const manageOn = s ? s.ai_trade_management === true : null;
  const pending = activePendingBrain();
  const entryTimeout = s && s.ai_entry_timeout_ms ? s.ai_entry_timeout_ms : DEFAULT_SETTINGS.ai_entry_timeout_ms;
  const manageTimeout = s && s.ai_manage_timeout_ms ? s.ai_manage_timeout_ms : DEFAULT_SETTINGS.ai_manage_timeout_ms;
  const entriesNote = entryOn === true
    ? (online
      ? 'AI entry filter ON: brain chat is polling; each live setup on Account A waits for its take/skip answer before any order.'
      : 'AI entry filter ON: brain chat is NOT polling — every live setup on Account A is skipped (no order without its answer).')
    : (entryOn === false ? 'AI entry filter OFF: rules engine entries unchanged.' : 'AI entry filter state not loaded.');
  const manageNote = manageOn === true
    ? (online
      ? 'AI trade management ON: each 5m cycle asks the brain; no answer or a damaged reply keeps the bracket and lib/manage.mjs rules act as fallback.'
      : 'AI trade management ON: brain chat is NOT polling — bracket stays and lib/manage.mjs rules act as fallback until it polls again.')
    : (manageOn === false ? 'AI trade management OFF: rules in lib/manage.mjs manage open trades.' : 'AI trade management state not loaded.');
  return {
    version: BRAIN_VERSION,
    online,
    active_pollers: activePollers,
    last_poll_at: lastPollMs > 0 ? new Date(lastPollMs).toISOString() : null,
    last_decision_at: lastDecisionMs > 0 ? new Date(lastDecisionMs).toISOString() : null,
    last_activity_at: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : null,
    online_window_ms: BRAIN_ONLINE_WINDOW_MS,
    entry_filter_enabled: entryOn,
    trade_management_enabled: manageOn,
    entry_timeout_ms: entryTimeout,
    manage_timeout_ms: manageTimeout,
    ai_entry_max_drift_r: AI_ENTRY_MAX_DRIFT_R,
    pending_request: pending ? {
      kind: pending.kind, request_id: pending.request_id, test: pending.test === true, dry_run: pending.dry_run === true,
      created_at: pending.created_at, expires_at: pending.expires_at, timeout_ms: pending.timeout_ms,
    } : null,
    entries_note: entriesNote,
    management_note: manageNote,
    entries_blocked_without_brain: entryOn === true && !online,
    entry_counts: entryCountsView(rt, now),
    ai_scorecard: ab.ai_scorecard || null,
    last_entry_decision: ab.last_entry_decision || null,
    last_manage_decision: ab.last_manage_decision || null,
    last_late_answer: ab.last_late_answer || null,
    late_answers: Number(ab.late_answers) || 0,
    decisions_logged: Number(ab.decisions_logged) || 0,
    readiness: ab.readiness || null,
    log_file: 'data/executions.jsonl (events ai_entry_decision, ai_manage_decision)',
    reply_shapes: { entry: ENTRY_REPLY_SHAPE, manage: MANAGE_REPLY_SHAPE, milestone: MILESTONE_REPLY_SHAPE },
    constants: brainConstants(),
  };
}

async function recordBrainDecisionLog(kind, rec) {
  const at = rec.at || nowIso();
  const event = kind === 'entry' ? 'ai_entry_decision' : 'ai_manage_decision';
  try { await appendJsonLine(EXECUTIONS_FILE, Object.assign({ event, at }, rec)); } catch (err) { log('AI decision log error', (err && err.message) || err); }
  const ms = Date.parse(at) || Date.now();
  brainPollState.lastDecisionAt = ms;
  brainPollState.lastDecisionAtIso = at;
  await enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    const ab = rt.ai_brain && typeof rt.ai_brain === 'object' ? rt.ai_brain : {};
    ab.version = BRAIN_VERSION;
    ab.last_decision_at = at;
    ab.last_decision_at_ms = ms;
    ab.decisions_logged = (Number(ab.decisions_logged) || 0) + 1;
    if (kind === 'entry') ab.last_entry_decision = rec; else ab.last_manage_decision = rec;
    rt.ai_brain = ab;
    await saveRuntime(DATA_ROOT, rt);
  });
}

/* ---------------- Entry pre-filter counts (per UTC day) ---------------- */
function entryCountsDefault(dayKey) {
  return { day_key: dayKey, ai_requests: 0, rules_handled: 0, ai_takes: 0, ai_skips: 0, ai_timeouts: 0, ai_late_answers: 0, rules_by_code: {}, updated_at: null };
}
function entryCountsView(rt, nowMs) {
  const day = brainUtcDayKey(nowMs !== undefined && nowMs !== null ? nowMs : Date.now());
  const c = rt && rt.ai_entry_counts && typeof rt.ai_entry_counts === 'object' ? rt.ai_entry_counts : null;
  const base = entryCountsDefault(day);
  if (!c || c.day_key !== day) return base;
  return Object.assign(base, c, { day_key: day, rules_by_code: Object.assign({}, c.rules_by_code || {}) });
}
async function bumpEntryCounts(nowMs, patch) {
  const day = brainUtcDayKey(nowMs);
  const p = patch && typeof patch === 'object' ? patch : {};
  await enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    const c = rt.ai_entry_counts && typeof rt.ai_entry_counts === 'object' && rt.ai_entry_counts.day_key === day ? rt.ai_entry_counts : entryCountsDefault(day);
    if (p.rules_by_code) {
      c.rules_handled = (Number(c.rules_handled) || 0) + 1;
      const code = String(p.rules_by_code);
      c.rules_by_code = c.rules_by_code && typeof c.rules_by_code === 'object' ? c.rules_by_code : {};
      c.rules_by_code[code] = (Number(c.rules_by_code[code]) || 0) + 1;
    }
    for (const k of ['ai_requests', 'ai_takes', 'ai_skips', 'ai_timeouts', 'ai_late_answers']) {
      if (p[k]) c[k] = (Number(c[k]) || 0) + Number(p[k]);
    }
    c.updated_at = nowIso();
    rt.ai_entry_counts = c;
    await saveRuntime(DATA_ROOT, rt);
  });
}

/* Record one rules-handled 5m evaluation or rejected live setup with its
 * reason code: appends a skip record (live_skip for take setups, compact
 * entry_prefilter_skip for no-setup bars) and bumps the per-day counts. */
async function recordRulesHandled({ call, inst, nowMs, reasonCode, reason, liveSkip }) {
  const when = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const dayKey = brainUtcDayKey(when);
  const code = String(reasonCode || ENTRY_PREFILTER_CODES.GATE_BLOCKED);
  const text = clipped(reason || code, 300);
  try {
    if (liveSkip) {
      await appendLiveSkipRecordA(await readRuntime(DATA_ROOT), call, inst, text, when, { reason_code: code, handled_by: 'rules' });
    } else {
      await appendJsonLine(EXECUTIONS_FILE, {
        event: 'entry_prefilter_skip', at: new Date(when).toISOString(), at_ms: when, day_key: dayKey,
        account_number: LIVEA_NUMBER, instrument: inst ? inst.id : null, symbol: inst ? inst.data_symbol : null,
        paper_call_id: call && call.paper_id ? call.paper_id : null, side: call && call.side ? call.side : null,
        reason_code: code, handled_by: 'rules', reason: text,
      });
    }
  } catch (err) {
    log('entry prefilter record error', (err && err.message) || err);
  }
  await bumpEntryCounts(when, { rules_by_code: code });
}

/* Load the brain's graded scorecard + last 10 decisions for a request block. */
async function readBrainPromptMemory(roomUsd) {
  try {
    const mem = await loadBrainMemory(DATA_ROOT);
    return {
      scorecard: buildScorecard(mem.scores, { roomUsd }),
      lastDecisions: buildLastDecisions(mem.scores, 10),
    };
  } catch (err) {
    log('brain memory read error', (err && err.message) || err);
    return { scorecard: buildScorecard([]), lastDecisions: [] };
  }
}

/* Persist the brain's entry answer so it can be graded when the setup closes. */
async function rememberEntryAnswerForGrading(pending, decision, aiAction, nowMs) {
  try {
    const setup = pending.prompt_log && pending.prompt_log.setup ? pending.prompt_log.setup : {};
    const ans = {
      request_id: pending.request_id,
      paper_call_id: pending.call ? pending.call.paper_id : null,
      instrument: (pending.inst && pending.inst.id) || setup.instrument || null,
      symbol: (pending.inst && pending.inst.data_symbol) || setup.symbol || null,
      setup_profile: (pending.inst && pending.inst.setup_profile) || setup.setup_profile || null,
      setup_type: setup.level_type || null,
      side: setup.side || null,
      ai_action: aiAction,
      ai_reason: (decision.parsed && decision.parsed.reason) || decision.reason || null,
      ai_duration_ms: decision.duration_ms !== undefined ? decision.duration_ms : null,
      decided_at: decision.at || new Date(nowMs).toISOString(),
      entry: decision.parsed ? decision.parsed.entry : setup.entry,
      stop: decision.parsed ? decision.parsed.stop : setup.stop,
      target: decision.parsed ? decision.parsed.target : setup.proposed_target,
      planned_r: decision.parsed ? decision.parsed.planned_r : setup.planned_r,
      live_intent_id: decision.intent_id || null,
      order_created: decision.order_created === true,
    };
    await enqueueBrainMem(async () => {
      const mem = await loadBrainMemory(DATA_ROOT);
      if (addAiAnswer(mem, ans)) await saveBrainMemory(DATA_ROOT, mem);
    });
  } catch (err) {
    log('AI answer remember error', (err && err.message) || err);
  }
}

/* Grade AI entry answers once their paper call outcome is known. Writes one
 * ai_entry_grade journal entry per grade and updates data/brain-memory.json. */
async function gradeAiEntryOutcomes(scoredCalls) {
  const list = (Array.isArray(scoredCalls) ? scoredCalls : []).filter((c) => c && c.score_status === 'scored');
  if (!list.length) return 0;
  return enqueueBrainMem(async () => {
    const mem = await loadBrainMemory(DATA_ROOT);
    let changed = false;
    let graded = 0;
    for (const call of list) {
      try {
        if (!call || call.test === true) continue;
        if (strategyNameOfCall(call) !== PAPER_STRATEGY_FIVE_MIN) continue;
        if (isLegacyBtcCall(call)) continue; // legacy BTC calls stay out of AI grading + learning
        const pid = call.paper_id || call.alert_id;
        if (!pid) continue;
        if (mem.scores.some((s) => s.paper_call_id === pid)) continue;
        const ans = mem.answers.find((a) => a && a.paper_call_id === pid && a.graded !== true);
        if (!ans) continue;
        const gradedAt = nowIso();
        const rec = buildAiGradeRecord(ans, call, gradedAt);
        ans.graded = true;
        ans.graded_at = gradedAt;
        ans.outcome = call.outcome || null;
        ans.r_multiple = call.r_multiple !== undefined ? call.r_multiple : null;
        ans.score = rec ? rec.score : null;
        changed = true;
        if (!rec) continue; // flat or not gradable
        mem.scores.push(rec);
        graded++;
        try {
          await appendJsonLine(JOURNAL_FILE, {
            id: 'ai-grade-' + pid, schema: 'vest-bot-journal-v3', stage: 3, kind: 'ai_entry_grade', live: false, test: false,
            account_number: LIVEA_NUMBER, account_id: LIVEA_ID, created_at: gradedAt, created_at_ny: gradedAt, saved_at: gradedAt,
            day_key: rec.day_key, instrument: rec.instrument, symbol: rec.symbol, data_symbol: rec.symbol,
            setup_profile: rec.setup_profile, setup_type: rec.setup_type, side: rec.side,
            paper_call_id: pid, request_id: rec.request_id, ai_action: rec.ai_action, ai_reason: rec.ai_reason, ai_duration_ms: rec.ai_duration_ms,
            outcome: rec.outcome, r_multiple: rec.r_multiple, planned_r: rec.planned_r, entry: rec.entry, stop: rec.stop, target: rec.target,
            score: rec.score, score_label: rec.label,
            note: 'AI entry answer graded after the setup outcome: ' + rec.score + ' (' + rec.label + '). Stored in brain-memory.json; legacy BTC calls excluded.',
            decision: null, execution: null,
          });
        } catch (err) {
          log('AI grade journal error', (err && err.message) || err);
        }
        log(`AI ANSWER GRADE: ${pid} request=${rec.request_id || '—'} ${rec.instrument} ${rec.side || ''} ai=${rec.ai_action} outcome=${rec.outcome} r=${rec.r_multiple} score=${rec.score}`);
      } catch (err) {
        log('AI grade error', (err && err.message) || err);
      }
    }
    if (changed) {
      mem.scores = mem.scores.slice(-2000);
      await saveBrainMemory(DATA_ROOT, mem);
      const totals = summarizeScores(mem.scores);
      try {
        await enqueueWrite(async () => {
          const rt = await readRuntime(DATA_ROOT);
          const ab = rt.ai_brain && typeof rt.ai_brain === 'object' ? rt.ai_brain : {};
          ab.version = BRAIN_VERSION;
          ab.ai_scorecard = { updated_at: mem.updated_at || nowIso(), totals, memory_file: 'data/brain-memory.json', legacy_btc_excluded: true };
          rt.ai_brain = ab;
          await saveRuntime(DATA_ROOT, rt);
        });
      } catch (err) {
        log('AI scorecard state error', (err && err.message) || err);
      }
    }
    return graded;
  });
}

/* One-time backfill: recover AI entry answers already logged in executions.jsonl
 * (source chat, non-test) so their outcomes can be graded, then grade any scored
 * paper calls. */
async function backfillAiEntryAnswers() {
  try {
    const text = await fs.readFile(EXECUTIONS_FILE, 'utf8');
    const found = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || e.event !== 'ai_entry_decision' || e.test === true || e.dry_run === true) continue;
      if (!e.request_id || !e.paper_call_id) continue;
      const valid = e.validation && e.validation.valid === true;
      const aiAction = e.action === 'take' ? 'take' : (e.requested_action === 'take' && valid ? 'take' : (e.source === 'chat' && valid ? 'skip' : null));
      if (!aiAction) continue;
      found.push({
        request_id: e.request_id, paper_call_id: e.paper_call_id, ai_action: aiAction,
        ai_reason: (e.parsed && e.parsed.reason) || e.reason || null,
        ai_duration_ms: e.duration_ms !== undefined ? e.duration_ms : null,
        decided_at: e.at || null,
        entry: e.parsed ? e.parsed.entry : null, stop: e.parsed ? e.parsed.stop : null, target: e.parsed ? e.parsed.target : null,
        planned_r: e.parsed ? e.parsed.planned_r : null, live_intent_id: e.intent_id || null, order_created: e.order_created === true,
      });
    }
    if (found.length) {
      await enqueueBrainMem(async () => {
        const mem = await loadBrainMemory(DATA_ROOT);
        let changed = false;
        for (const f of found) if (addAiAnswer(mem, f)) changed = true;
        if (changed) { mem.backfill_at = nowIso(); await saveBrainMemory(DATA_ROOT, mem); }
      });
    }
    const calls = await readPaperCalls(DATA_ROOT);
    await gradeAiEntryOutcomes(calls);
  } catch (err) {
    log('AI answer backfill error', (err && err.message) || err);
  }
}

/* Late brain answer (arrived after the answer window): log elapsed time and
 * why it was skipped; never creates an order or changes a trade. */
async function recordBrainLateAnswer(pending, { raw, nowMs }) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const elapsed = Math.max(0, now - Number(pending.created_at_ms || now));
  const timeoutMs = Number(pending.timeout_ms) || 0;
  const lateBy = Math.max(0, elapsed - timeoutMs);
  const isEntry = pending.kind === 'entry';
  const skipReason = isEntry
    ? 'answer arrived after the ' + timeoutMs + 'ms answer window; the setup was already skipped by timeout — no order'
    : (pending.simB === true
      ? 'answer arrived after the ' + timeoutMs + 'ms answer window; the bracket stayed unchanged (sim B has no rules auto-change)'
      : 'answer arrived after the ' + timeoutMs + 'ms answer window; the bracket stayed unchanged and the rules fallback acted');
  const rec = {
    kind: pending.kind, action: 'skip', status: 'late_answer', source: 'late_answer', decided_by: 'chat', late: true,
    request_id: pending.request_id, paper_call_id: pending.call && pending.call.paper_id ? pending.call.paper_id : null,
    journal_id: pending.journal_id || null, test: pending.test === true, dry_run: pending.dry_run === true,
    reason: 'late AI ' + pending.kind + ' answer after ' + elapsed + 'ms (timeout ' + timeoutMs + 'ms, ' + lateBy + 'ms late) — skipped: ' + skipReason,
    skip_reason: skipReason, elapsed_ms: elapsed, timeout_ms: timeoutMs, late_by_ms: lateBy,
    raw_response: typeof raw === 'string' ? raw.slice(0, 8000) : null,
    validation: { valid: false, errors: ['late answer'], late: true }, order_created: false, trade_modified: false,
    at: new Date(now).toISOString(),
  };
  try { await appendJsonLine(EXECUTIONS_FILE, Object.assign({ event: isEntry ? 'ai_entry_late_answer' : 'ai_manage_late_answer' }, rec)); } catch (err) { log('AI late answer log error', (err && err.message) || err); }
  if (pending.test !== true) {
    await enqueueWrite(async () => {
      const rt = await readRuntime(DATA_ROOT);
      const ab = rt.ai_brain && typeof rt.ai_brain === 'object' ? rt.ai_brain : {};
      ab.version = BRAIN_VERSION;
      ab.last_late_answer = rec;
      ab.late_answers = (Number(ab.late_answers) || 0) + 1;
      rt.ai_brain = ab;
      await saveRuntime(DATA_ROOT, rt);
    });
    await bumpEntryCounts(now, { ai_late_answers: 1 });
  }
  log(`AI LATE ANSWER [Account ${pending.simB === true ? 'B simB' : 'A'}] ${pending.kind} request=${pending.request_id}: ${elapsed}ms (timeout ${timeoutMs}ms) — skipped; ${skipReason}`);
  return rec;
}

function alertTimeMsOf(alert, fallbackNow) {
  return (
    (alert && alert.candle && alert.candle.close_time) ||
    (alert && alert.candle && alert.candle.close_time_iso ? Date.parse(alert.candle.close_time_iso) : null) ||
    (alert && alert.candle_close_ny ? Date.parse(alert.candle_close_ny) : null) ||
    (alert && alert.created_at ? Date.parse(alert.created_at) : null) ||
    fallbackNow
  );
}

function referencePriceOf(alert) {
  return Number(alert && alert.close_price !== undefined ? alert.close_price : alert && alert.price !== undefined ? alert.price : alert && alert.level_price);
}

function sanitizeAccount(raw, index) {
  const a = raw && typeof raw === 'object' ? raw : {};
  let id = clipped(a.id, 80);
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) id = 'acc-' + crypto.randomBytes(5).toString('hex');
  const typeRaw = clipped(a.type, 24);
  const type = ['Eval', 'Funded', 'Demo', 'Other', 'Unknown'].includes(typeRaw) ? typeRaw : typeRaw || 'Eval';
  return {
    id,
    number: clipped(a.number, 60),
    type: type.slice(0, 24),
    target: numOrNull(a.target),
    pricePaid: numOrNull(a.pricePaid),
    balance: numOrNull(a.balance),
    left: numOrNull(a.left),
    made: numOrNull(a.made),
    tradeable: numOrNull(a.tradeable),
    startingBalance: numOrNull(a.startingBalance),
    status: clipped(a.status, 60) || null,
    source: clipped(a.source, 20) || 'manual',
    readAt: clipped(a.readAt, 40) || null,
  };
}

function sanitizeAccounts(input) {
  if (!Array.isArray(input)) throw new HttpError(400, 'accounts must be an array');
  if (input.length > MAX_ACCOUNTS) throw new HttpError(400, `At most ${MAX_ACCOUNTS} accounts are allowed`);
  const out = [];
  const seen = new Set();
  input.forEach((raw) => {
    const acc = sanitizeAccount(raw);
    if (seen.has(acc.id)) acc.id = 'acc-' + crypto.randomBytes(5).toString('hex');
    seen.add(acc.id);
    out.push(acc);
  });
  return out;
}

async function saveAccounts(body) {
  const list = sanitizeAccounts(body && body.accounts);
  await enqueueWrite(() => atomicWriteJson(ACCOUNTS_FILE, list));
  log(`accounts saved: count=${list.length}`);
  return list;
}

async function saveSettings(body) {
  const incoming = body && body.settings ? body.settings : body;
  const existing = await readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS);
  const merged = Object.assign({}, existing && typeof existing === 'object' ? existing : {}, incoming && typeof incoming === 'object' ? incoming : {});
  const settings = sanitizeSettings(merged);
  await enqueueWrite(() => atomicWriteJson(SETTINGS_FILE, settings));
  log(`settings saved: fvg=${settings.fvg_atr_multiple}xATR release=${settings.active_release_bars} rearm=${settings.rearm_bars} freebuff_model=${settings.freebuff_model} allow_live_5m_entries=${settings.allow_live_5m_entries} ai_entry_filter=${settings.ai_entry_filter} ai_trade_management=${settings.ai_trade_management} ai_entry_timeout_ms=${settings.ai_entry_timeout_ms} ai_manage_timeout_ms=${settings.ai_manage_timeout_ms}`);
  await recordLive5mPauseInJournal(live5mPauseInfo(settings));
  return settings;
}

// ---------------------------------------------------------------------------
// Runtime day roll, arming gate, heartbeat monitor
// ---------------------------------------------------------------------------
function rollDayIfNeeded(rt, nowMs) {
  // Trading day resets at 16:00 ET, not midnight.
  const today = Risk.tradingDayKey(nowMs);
  let changed = false;
  if (!rt.day_key) { rt.day_key = today; changed = true; }
  if (!rt.live_day_key) {
    rt.live_day_key = rt.day_key;
    rt.live_day_realized_pnl_usd = rt.live_day_key === today ? (finiteOrNull(rt.live_realized_pnl_usd) || 0) : 0;
    changed = true;
  }
  if (rt.day_key !== today) {
    const eq = finiteOrNull(rt.account_snapshot && rt.account_snapshot.equity);
    rt.day_key = today;
    rt.live_day_key = today;
    rt.live_day_realized_pnl_usd = 0;
    rt.day_start_equity = eq !== null && eq > 0 ? eq : rt.day_start_equity || 1000;
    rt.day_stop_baseline = null;
    rt.trades_today = 0;
    rt.stopped_for_day = false;
    rt.stop_requested = false;
    rt.stop_source = null;
    rt.paper_stop_incident_active = null;
    rt.armed = false;
    rt.stopped_reason = 'new day: re-arm required';
    rt.flatten_on_reconnect = false;
    changed = true;
  }
  return changed;
}

function buildArmingRequirements({ runtime, proofs, scorecard, accounts }) {
  const rt = runtime || {};
  const pf = proofs || {};
  const sc = scorecard || { entries: [], running: {} };
  const snap = rt.account_snapshot || {};
  const nowMs = Date.now();
  const snapFresh = isSnapshotFresh(snap, nowMs);
  const snapAge = snapshotAgeMs(snap, nowMs);
  const snapAgeTxt = snapAge === null ? 'no timestamp' : Math.round(snapAge / 1000) + 's old';
  const equity = snapFresh ? finiteOrNull(snap.equity) : null;
  const startingEquity = finiteOrNull(snap.starting_equity) || Risk.STARTING_EQUITY_USD;
  const maxDrawdownLimit = snapFresh ? finiteOrNull(snap.max_drawdown_limit) : null;
  const realizedPnl = finiteOrNull(rt.live_realized_pnl_usd) || 0;
  const realizedLoss = Math.max(0, -realizedPnl);
  const dayRealizedPnl = finiteOrNull(rt.live_day_realized_pnl_usd) || 0;
  const dayLoss = Math.max(0, -dayRealizedPnl);
  const equityDrop = equity !== null ? round6(startingEquity - equity) : null;
  const floor = Risk.LIVE_EQUITY_FLOOR_USD;
  const room = equity !== null ? round6(equity - floor) : null;
  const fBNow = liveBFloor(rt);
  const floorHit = fBNow.hit || (equity !== null && equity <= floor + 1e-9);
  const floorOk = equity !== null && equity > floor + 1e-9;
  const openPos = Number(snap.open_positions) || 0;
  const hasLiveTrade = !!rt.live_open_trade;
  const quote = normalizeQuote(rt.last_quote, nowMs);
  const quoteAge = quote ? Math.max(0, nowMs - quote.at_ms) : null;
  const quoteFresh = !!quote && quoteAge !== null && quoteAge <= QUOTE_MAX_AGE_MS;
  const targetNum = Risk.ACCOUNT_NUMBER;
  const hasTarget = (Array.isArray(accounts) ? accounts : []).some((a) => String(a.number) === targetNum);
  const acctOk = snapFresh && String(snap.account_number || '') === targetNum && String(snap.account_id || '') === Risk.ACCOUNT_ID && String(snap.account_type || '') === 'Funded' && hasTarget;
  const hbAt = rt.last_heartbeat_at ? Date.parse(rt.last_heartbeat_at) : 0;
  const hbAge = hbAt ? Math.max(0, nowMs - hbAt) : null;
  const extensionOk = rt.extension_connected === true && hbAge !== null && hbAge <= HEARTBEAT_TIMEOUT_MS;
  const dryAt = pf.dry_run_payload_at ? Date.parse(pf.dry_run_payload_at) : 0;
  const dryFresh = dryAt && nowMs - dryAt < 24 * 3600 * 1000;
  const plan = pf.dry_run_ticket_plan || null;
  const dryPayload = pf.dry_run_payload || null;
  const acctTxt = plan && plan.accountText ? String(plan.accountText) : '';
  const acctBRe = new RegExp('\\b' + targetNum + '\\s+Account\\s+' + targetNum + '\\b');
  const dryBracketOk = !!(dryPayload && Array.isArray(dryPayload.stopLosses) && dryPayload.stopLosses.length > 0 && Array.isArray(dryPayload.takeProfits) && dryPayload.takeProfits.length > 0);
  const dryOk = !!(dryFresh && plan && dryBracketOk && acctBRe.test(acctTxt));
  const limitsOk = Risk.ACCOUNT_NUMBER === '1002' && Risk.LIVE_MAX_OPEN_POSITIONS === 1 && Risk.LIVE_EQUITY_FLOOR_USD === 995 && Risk.LIVE_SIZE_POWER_PERCENT === 20 && Risk.LIVE_SIZE_LEVERAGE === 50 && Risk.LIVE_DAY_STOP_LOSS_USD === undefined && Risk.LIVE_HARD_STOP_LOSS_USD === undefined;
  const list = [
    { key: 'tests', label: 'Engine + decision code tests passed', ok: pf.tests_passed === true, detail: pf.tests_at || 'not recorded' },
    { key: 'dry_run_probe', label: 'Dry-run ticket probe on Account B proved stop+target payload', ok: dryOk, detail: !pf.dry_run_payload_at ? 'run the dry-run payload test on Account B' : !dryFresh ? 'dry-run proof older than 24h' : !plan ? 'no ticket plan saved' : !dryBracketOk ? 'payload missing takeProfit or stopLoss' : !acctBRe.test(acctTxt) ? 'ticket account was "' + acctTxt + '" (need "' + targetNum + ' Account ' + targetNum + '")' : 'ticket ' + acctTxt + ' · bracket TP+SL present · ' + pf.dry_run_payload_at },
    { key: 'account', label: 'Account B' + ' (Funded) is the only selected account', ok: acctOk, detail: !snapFresh ? (rt.vest_logged_out === true ? 'Vest page is logged out — log in on the Vest tab · ' : '') + 'fresh Vest account snapshot required (' + snapAgeTxt + ')' : 'account #' + (snap.account_number || '—') + ' · type ' + (snap.account_type || '—') + ' · id ' + (snap.account_id ? String(snap.account_id).slice(0, 8) + '…' : 'unknown') + ' · snapshot ' + snapAgeTxt },
    { key: 'equity', label: 'Account B' + ' equity and starting value are known', ok: snapFresh && equity !== null && equity > 0 && startingEquity > 0, detail: snapFresh && equity !== null ? 'equity $' + equity.toFixed(2) + ' · starting $' + startingEquity.toFixed(2) + ' · Vest max_drawdown_limit ' + (maxDrawdownLimit !== null ? '$' + maxDrawdownLimit.toFixed(2) : 'unknown') : (rt.vest_logged_out === true ? 'Vest page is logged out — log in on the Vest tab · ' : '') + 'fresh Vest snapshot required (' + snapAgeTxt + ')' },
    { key: 'flat', label: 'No open position before arming (one live trade at a time)', ok: snapFresh && openPos === 0 && !hasLiveTrade, detail: openPos + ' open position(s)' + (hasLiveTrade ? ' · live trade record open' : '') },
    { key: 'floor', label: 'Drawdown floor not hit (equity above $' + floor.toFixed(2) + '; no day stop, no hard stop)', ok: floorOk, detail: 'equity ' + (equity !== null ? '$' + equity.toFixed(2) : 'unknown') + ' · floor $' + floor.toFixed(2) + ' · room ' + (room !== null ? '$' + Math.max(0, room).toFixed(2) : 'unknown') + ' · floor_hit=' + floorHit + (fBNow.reason ? ' (' + fBNow.reason + ')' : '') + (floorHit && floorOk ? ' · manual re-arm clears the floor hit' : '') },
    { key: 'risk_cap', label: 'Live limits: one position, no per-trade risk cap, 20% power size rule, floor-only stop', ok: limitsOk, detail: 'no per-trade risk cap · ' + Risk.LIVE_MAX_OPEN_POSITIONS + ' live trade at a time · size = 20% of 50x equity (' + Risk.LIVE_SIZE_ORDER_MULTIPLIER + 'x), cut to fit room · only boundary: floor $' + floor.toFixed(2) + ' · no day stop, no hard stop, no max open risk guard' },
    { key: 'quote', label: 'Fresh bid/ask quote from Vest page', ok: quoteFresh, detail: quote ? 'bid ' + quote.bid + ' / ask ' + quote.ask + ' · spread ' + quote.spread + ' · age ' + Math.round(quoteAge) + 'ms' : 'no fresh quote (older than 15s or missing)' },
    { key: 'extension', label: 'Extension connected with fresh heartbeat', ok: extensionOk, detail: hbAge === null ? 'no heartbeat yet' : 'heartbeat ' + Math.round(hbAge) + 'ms old · connected=' + (rt.extension_connected === true) },
  ];
  const missing = list.filter((r) => !r.ok).map((r) => r.label);
  return { all_ok: list.length > 0 && missing.length === 0, list, missing };
}

function round6(n) {
  return Math.round(Number(n) * 1e6) / 1e6;
}

function round2(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function parseTimeMs(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? ms : null;
}

function snapshotAgeMs(snap, nowMs) {
  const at = parseTimeMs(snap && snap.snapshot_at);
  if (at === null) return null;
  return Math.max(0, nowMs - at);
}

function isSnapshotFresh(snap, nowMs) {
  const at = parseTimeMs(snap && snap.snapshot_at);
  if (at === null) return false;
  const age = nowMs - at;
  return age >= -5000 && age <= ACCOUNT_SNAPSHOT_MAX_AGE_MS;
}

function normalizeQuote(raw, nowMs) {
  const q = raw && typeof raw === 'object' ? raw : null;
  if (!q) return null;
  const bid = Number(q.bid);
  const ask = Number(q.ask);
  if (!(Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0 && ask >= bid)) return null;
  let atMs = nowMs;
  if (q.at_ms !== undefined && Number.isFinite(Number(q.at_ms))) atMs = Number(q.at_ms);
  else if (q.at !== undefined && Number.isFinite(Date.parse(q.at))) atMs = Date.parse(q.at);
  const sym = q.data_symbol || q.symbol ? String(q.data_symbol || q.symbol).trim().toUpperCase() : null;
  const inst = q.instrument ? String(q.instrument).toLowerCase() : (sym && sym.includes('BTC') ? 'btc' : (sym && (sym.includes('NDX') || sym.includes('NAS')) ? 'ndx' : null));
  return {
    bid: round6(bid),
    ask: round6(ask),
    spread: round6(ask - bid),
    mid: round6((ask + bid) / 2),
    at: new Date(atMs).toISOString(),
    at_ms: atMs,
    source: clipped(q.source, 40) || 'vest_page',
    symbol: sym,
    data_symbol: sym,
    instrument: inst,
  };
}

function quoteForInstrument(rt, inst, nowMs, maxAgeMs = 15000) {
  const isBtc = !!inst && inst.id === 'btc';
  const candidates = isBtc
    ? [rt && rt.last_quote_btc]
    : [rt && rt.last_quote, rt && rt.last_quote_btc];
  for (const c of candidates) {
    if (!c) continue;
    const q = normalizeQuote(c, nowMs);
    if (!q) continue;
    if (isBtc) {
      const sym = String(q.data_symbol || q.symbol || '').toUpperCase();
      if (sym && sym !== 'BTC-PERP') continue;
    } else {
      const sym = String(q.data_symbol || q.symbol || '').toUpperCase();
      if (sym && sym === 'BTC-PERP') continue;
    }
    const age = nowMs - q.at_ms;
    if (age <= maxAgeMs && age >= -5000) return q;
  }
  return null;
}

function quoteForPrompt(rt, entry, nowMs, maxAgeMs = 15000) {
  const candidates = [rt && rt.last_quote, entry && entry.quote];
  for (const c of candidates) {
    const q = normalizeQuote(c, nowMs);
    if (!q) continue;
    const age = nowMs - q.at_ms;
    if (age <= maxAgeMs && age >= -5000) return q;
  }
  return null;
}

function quoteForPromptForInstrument(rt, inst, nowMs, maxAgeMs = 15000) {
  const q = quoteForInstrument(rt, inst, nowMs, maxAgeMs);
  if (q) return q;
  if (inst && inst.id === 'btc') return null;
  return quoteForPrompt(rt, null, nowMs, maxAgeMs);
}

function buildAccountContext(rt, nowMs) {
  const r = rt || {};
  const snap = r.account_snapshot || {};
  const snapFresh = isSnapshotFresh(snap, nowMs);
  const snapAge = snapshotAgeMs(snap, nowMs);
  const balance = snapFresh ? finiteOrNull(snap.equity) : null;
  const maxDrawdownLimit = snapFresh ? finiteOrNull(snap.max_drawdown_limit) : null;
  const riskCap = Risk.computeRiskCap({ balance, maxDrawdownLimit });
  const dayStart = finiteOrNull(r.day_start_equity);
  const dayBaseline = r.day_stop_baseline && typeof r.day_stop_baseline === 'object' ? r.day_stop_baseline : null;
  const quote = normalizeQuote(r.last_quote, nowMs);
  const quoteAge = quote ? Math.max(0, nowMs - quote.at_ms) : null;
  const quoteFresh = !!quote && quoteAge !== null && quoteAge <= QUOTE_MAX_AGE_MS;
  return {
    account_number: snap.account_number || null,
    account_id: snap.account_id || null,
    account_type: snap.account_type || null,
    balance,
    max_drawdown_limit: maxDrawdownLimit,
    max_drawdown_limit_source: snapFresh ? snap.drawdown_limit_source || (maxDrawdownLimit !== null ? 'vest_account_data' : null) : null,
    account_snapshot_at: snap.snapshot_at || null,
    account_snapshot_age_ms: snapAge,
    account_snapshot_fresh: snapFresh,
    quote_at: quote ? quote.at : null,
    quote_age_ms: quoteAge,
    quote_fresh: quoteFresh,
    risk_cap_valid: riskCap.valid,
    per_trade_risk_cap_usd: riskCap.valid ? riskCap.capUsd : null,
    risk_cap_formula: 'min($10, max(0, (balance - max_drawdown_limit - $2) / 4))',
    drawdown_buffer_usd: Risk.DRAWDOWN_BUFFER_USD,
    drawdown_risk_divisor: Risk.DRAWDOWN_RISK_DIVISOR,
    day_key: r.day_key || Risk.tradingDayKey(nowMs),
    day_start_equity: dayStart,
    day_stop_baseline: dayBaseline,
    day_loss_usd: balance !== null && dayStart !== null ? Math.max(0, round6(dayStart - balance)) : null,
    day_pnl_usd: balance !== null && dayStart !== null ? round6(balance - dayStart) : null,
    trades_today: Number(r.trades_today) || 0,
    max_trades_per_day: Risk.MAX_TRADES_PER_DAY,
    day_stop_usd: Risk.DAY_STOP_USD,
    alert_window_ny: 'Sun 18:00 ET - Fri 16:00 ET; daily break 16:00-18:00 ET',
    day_reset_et: '16:00',
    as_of: new Date(nowMs).toISOString(),
    risk_cap_notes: riskCap.reasons,
  };
}

async function computeArmingState() {
  const [runtime, proofs, scorecard, accountsRaw] = await Promise.all([
    readRuntime(DATA_ROOT),
    readProofs(DATA_ROOT),
    loadScorecard(DATA_ROOT),
    readJsonFile(ACCOUNTS_FILE, []),
  ]);
  return { runtime, proofs, scorecard, accounts: Array.isArray(accountsRaw) ? accountsRaw : [] };
}

/* Automatic stop reasons (reload gap / lost heartbeat, closed tab, server blip,
 * close detection) can be cleared once a live heartbeat is back, and can auto
 * re-arm after a live close. Operator stops (OFF, STOP button, DISARM, board
 * stop) are never cleared and never auto re-armed. */
function isAutoStopReason(reason) {
  return /extension heartbeat lost|tab[_ ]?closed|server[_ ]?connection[_ ]?lost|own[_ ]?position[_ ]?closed|close[_ ]?detect|live[_ ]?trade[_ ]?closed|position[_ ]?closed|reload/i.test(String(reason || ''));
}

/* Account B stop/floor flags are scoped to Account B in rt.liveB.
 * The legacy top-level stop_requested/floor_hit flags are never written by the
 * Account B floor stop anymore; old runtimes migrate on read so nothing
 * account-agnostic can read them as a global stop. */
function ensureLiveB(rt) {
  if (!rt.liveB || typeof rt.liveB !== 'object') rt.liveB = {};
  const l = rt.liveB;
  if (l.stop_requested === undefined) l.stop_requested = false;
  if (l.stop_source === undefined) l.stop_source = null;
  if (l.stopped_reason === undefined) l.stopped_reason = null;
  if (l.stopped_at === undefined) l.stopped_at = null;
  if (l.floor_hit === undefined) l.floor_hit = false;
  if (l.floor_hit_reason === undefined) l.floor_hit_reason = null;
  if (l.floor_hit_at === undefined) l.floor_hit_at = null;
  if (l.last_ticket_failure === undefined) l.last_ticket_failure = null;
  return l;
}

function liveBFloor(rt) {
  const r = rt && typeof rt === 'object' ? rt : {};
  const s = r.liveB && typeof r.liveB === 'object' ? r.liveB : null;
  if (r.floor_hit === true) {
    return { hit: true, reason: r.floor_hit_reason || (s && s.floor_hit_reason) || null, at: r.floor_hit_at || (s && s.floor_hit_at) || null };
  }
  if (s && s.floor_hit === true) return { hit: true, reason: s.floor_hit_reason || null, at: s.floor_hit_at || null };
  return { hit: false, reason: null, at: null };
}

function liveBStop(rt) {
  const r = rt && typeof rt === 'object' ? rt : {};
  const s = r.liveB && typeof r.liveB === 'object' ? r.liveB : null;
  const f = liveBFloor(r);
  const scoped = !!(s && s.stop_requested === true);
  return {
    stop_requested: scoped || (f.hit && r.stop_requested === true),
    stop_source: (s && s.stop_source) || (f.hit ? (r.stop_source || 'floor') : null),
    stopped_reason: (s && s.stopped_reason) || (f.hit ? (r.stopped_reason || null) : null),
    stopped_at: (s && s.stopped_at) || (f.hit ? (r.stopped_at || null) : null),
    floor_hit: f.hit,
    floor_hit_reason: f.reason,
    floor_hit_at: f.at,
  };
}

function stopSourceOf(rt) {
  if (!rt || typeof rt !== 'object') return null;
  if (rt.stop_source === 'operator' || rt.stop_source === 'auto' || rt.stop_source === 'floor') return rt.stop_source;
  const lB = rt.liveB && typeof rt.liveB === 'object' ? rt.liveB : null;
  if (lB && (lB.stop_source === 'operator' || lB.stop_source === 'auto' || lB.stop_source === 'floor')) return lB.stop_source;
  if (liveBFloor(rt).hit) return 'floor';
  if (rt.stop_requested === true || rt.stopped_reason) return isAutoStopReason(rt.stopped_reason) ? 'auto' : 'operator';
  return null;
}

/* Account B's $995 floor stop is account-specific: it must never be treated
 * as a global stop for Account A. Global STOP/OFF still disarms both. */
function isBFloorStop(rt) {
  if (!rt || typeof rt !== 'object') return false;
  if (!liveBFloor(rt).hit) return false;
  const lB = rt.liveB && typeof rt.liveB === 'object' ? rt.liveB : null;
  if (rt.stop_source === 'floor' || (lB && lB.stop_source === 'floor')) return true;
  // Older floor-stop flow let the extension's stop call rewrite stop_source
  // to operator while keeping the Account B floor reason.
  return /^drawdown floor:/i.test(String((lB && lB.stopped_reason) || rt.stopped_reason || ''));
}

function isGlobalStopRequested(rt) {
  return !!(rt && rt.stop_requested === true && !isBFloorStop(rt));
}

function isAccountBFloorReason(reason) {
  const s = String(reason || '');
  const floorTxt = '$' + Number(Risk.LIVE_EQUITY_FLOOR_USD).toFixed(2);
  return /equity \$[\d.,]+\s+at\/below floor \$/.test(s) && s.indexOf(floorTxt) >= 0;
}

async function readLiveTradeEntries() {
  const entries = await readJournalEntries(DATA_ROOT);
  return entries.filter((e) => e && e.kind === 'live_trade' && e.live === true && e.test !== true);
}

async function refreshGraphOnly() {
  const calls = await readPaperCalls(DATA_ROOT);
  const live = await readLiveTradeEntries();
  return syncMemoryGraph(DATA_ROOT, calls, Date.now(), live);
}

/* Try to arm after a live close. Returns { armed, already, done, blocked }.
 * done=true means no retry should be scheduled (armed or a permanent block). */
async function attemptAutoRearmForJournal(journalId) {
  return enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    if (rt.armed === true) return { armed: true, already: true, done: true, blocked: [] };
    const src = stopSourceOf(rt);
    const blocked = [];
    if (liveBFloor(rt).hit) blocked.push('drawdown floor hit: no auto re-arm');
    if ((rt.stop_requested === true || liveBStop(rt).stop_requested === true) && src === 'operator') blocked.push('operator stop requested (' + (liveBStop(rt).stopped_reason || rt.stopped_reason || 'stop') + ')');
    if (blocked.length) return { armed: false, done: true, blocked };
    if (src === 'auto') { rt.stop_requested = false; rt.stopped_reason = null; rt.stopped_at = null; rt.stop_source = null; rt.paper_stop_incident_active = null; }
    const proofsNow = await readProofs(DATA_ROOT);
    const scNow = await loadScorecard(DATA_ROOT);
    const accountsNow = await readJsonFile(ACCOUNTS_FILE, []);
    const reqsNow = buildArmingRequirements({ runtime: rt, proofs: proofsNow, scorecard: scNow, accounts: Array.isArray(accountsNow) ? accountsNow : [] });
    const missingNow = reqsNow.missing.slice();
    const snapNow = rt.account_snapshot || {};
    const eqNow = isSnapshotFresh(snapNow, Date.now()) ? finiteOrNull(snapNow.equity) : null;
    if (!(eqNow !== null && eqNow > AUTO_REARM_MIN_EQUITY_USD)) {
      missingNow.push('equity ' + (eqNow !== null ? '$' + eqNow.toFixed(2) : 'unknown') + ' is not above the $' + AUTO_REARM_MIN_EQUITY_USD.toFixed(2) + ' floor');
    }
    if (missingNow.length) {
      if (src === 'auto') await saveRuntime(DATA_ROOT, rt);
      return { armed: false, done: !isTransientRearmBlock(missingNow), blocked: missingNow };
    }
    rt.armed = true;
    rt.dry_run = false;
    rt.paper_mode = false;
    rt.stop_requested = false;
    rt.stopped_reason = null;
    rt.stopped_at = null;
    rt.live_halted = false;
    rt.live_halt_reason = null;
    rt.live_intent = null;
    rt.armed_at = nowIso();
    rt.armed_by = 'auto_rearm_after_close';
    rt.armed_after_journal = journalId;
    rt.stop_source = null;
    rt.paper_stop_incident_active = null;
    await saveRuntime(DATA_ROOT, rt);
    return { armed: true, already: false, done: true, blocked: [] };
  });
}

function clearAutoRearmTimer(journalId) {
  const cur = autoRearmTimers.get(journalId);
  if (cur) { clearTimeout(cur.timer); autoRearmTimers.delete(journalId); }
}

function scheduleAutoRearmRetry(journalId, attempt) {
  const delays = AUTO_REARM_RETRY_DELAYS_MS;
  if (!journalId || attempt >= delays.length || autoRearmTimers.has(journalId)) return false;
  const delay = delays[attempt];
  const timer = setTimeout(() => {
    autoRearmTimers.delete(journalId);
    void runAutoRearmRetry(journalId, attempt);
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
  autoRearmTimers.set(journalId, timer);
  return true;
}

async function runAutoRearmRetry(journalId, attempt) {
  const delays = AUTO_REARM_RETRY_DELAYS_MS;
  try {
    const res = await attemptAutoRearmForJournal(journalId);
    if (res && res.armed && !res.already) {
      log(`AUTO RE-ARMED live for Account B after close of ${journalId} — no per-trade risk cap, 20% power size rule, floor $${Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2)} only, bracket orders (retry ${attempt + 1})`);
      return;
    }
    if (res && res.already) return;
    const reasons = res && Array.isArray(res.blocked) && res.blocked.length ? res.blocked : ['unknown block'];
    const next = delays[attempt + 1];
    if (!res || res.done || next === undefined) {
      log(`AUTO RE-ARM retry ${attempt + 1}/${delays.length} for ${journalId} stopped: ${reasons.join('; ')}`);
      return;
    }
    log(`AUTO RE-ARM retry ${attempt + 1}/${delays.length} for ${journalId} blocked: ${reasons.join('; ')}; next try in ${Math.round(next / 1000)}s`);
    scheduleAutoRearmRetry(journalId, attempt + 1);
  } catch (err) {
    log(`AUTO RE-ARM retry ${attempt + 1}/${delays.length} error for ${journalId}: ${(err && err.message) || err}`);
    scheduleAutoRearmRetry(journalId, attempt + 1);
  }
}

/* Clear an automatic stop reason once, using the live heartbeat age (a fresh
 * heartbeat means the old gap stop is stale). Operator stops, halts and day
 * stops are never cleared. */
function clearAutoStopIfStale(rt, reasonForLog) {
  if (!rt || rt.stop_requested !== true || rt.armed === true || rt.live_halted === true || liveBFloor(rt).hit) return false;
  if (stopSourceOf(rt) !== 'auto') return false;
  const hbAt = rt.last_heartbeat_at ? Date.parse(rt.last_heartbeat_at) : 0;
  const hbAge = hbAt ? Math.max(0, Date.now() - hbAt) : null;
  if (hbAge === null || hbAge > HEARTBEAT_TIMEOUT_MS) return false;
  const oldReason = clipped(rt.stopped_reason || 'automatic stop', 120);
  rt.stop_requested = false;
  rt.stopped_reason = null;
  rt.stopped_at = null;
  rt.stop_source = null;
  rt.paper_stop_incident_active = null;
  rt.last_cleared_stop_reason = oldReason;
  rt.last_cleared_stop_at = nowIso();
  log(`cleared stale automatic stop reason: ${oldReason} (${reasonForLog}, heartbeat age ${Math.round(hbAge)}ms; live stays disarmed)`);
  return true;
}

async function heartbeatMonitor() {
  try {
    await enqueueWrite(async () => {
      const rt = await readRuntime(DATA_ROOT);
      const now = Date.now();
      const last = rt.last_heartbeat_at ? Date.parse(rt.last_heartbeat_at) : 0;
      const hbAge = last ? now - last : null;
      let changed = false;
      // A branch page switch the extension announced is the bot's own
      // navigation: give the page load PAGE_SWITCH_GRACE_MS before treating the
      // missing heartbeat as a lost extension. The marker expires here, or is
      // cleared by the new page's first heartbeat (heartbeatLite) or a stop.
      const switchPend = pageSwitchPending(rt, now);
      if (rt.page_switch && !switchPend) { rt.page_switch = null; changed = true; }
      const hbLostLimitMs = switchPend ? PAGE_SWITCH_GRACE_MS : HEARTBEAT_TIMEOUT_MS;
      if (rt.extension_connected && hbAge !== null && hbAge > hbLostLimitMs) {
        rt.extension_connected = false;
        if (rt.armed) {
          rt.armed = false;
          rt.dry_run = true;
          rt.paper_mode = true;
          rt.stop_requested = true;
          rt.stop_source = 'auto';
          rt.paper_stop_incident_active = null;
          rt.flatten_on_reconnect = false;
          rt.live_intent = null;
          rt.stopped_reason = 'extension heartbeat lost';
          rt.stopped_at = nowIso();
          log('ARMING DISARMED: extension heartbeat lost; no flatten (open trade keeps bracket)');
        }
        changed = true;
      }
      // Account A only auto-disarms after a long heartbeat loss (45s). A
      // short hidden-tab gap (10-25s) keeps Account A armed and does not
      // block a valid take.
      const lAhb = ensureLiveA(rt);
      const lALostLimitMs = switchPend ? PAGE_SWITCH_GRACE_MS : LIVEA_HEARTBEAT_LOST_MS;
      if (lAhb.enabled === true && (lAhb.armed === true || lAhb.intent) && hbAge !== null && hbAge > lALostLimitMs) {
        lAhb.armed = false;
        lAhb.auto_disarmed = true;
        lAhb.intent = null;
        lAhb.stopped_reason = 'Account A' + ' extension heartbeat lost';
        lAhb.stopped_at = nowIso();
        log('ACCOUNT A DISARMED: extension heartbeat lost; no flatten (open trade keeps bracket)');
        changed = true;
      }
      if (changed) await saveRuntime(DATA_ROOT, rt);
    });
  } catch (err) {
    log('heartbeat monitor error', (err && err.message) || err);
  }
}

async function runPaperScoring(opts) {
  return enqueuePaperOp(() => runPaperScoringInner(opts));
}

async function runPaperScoringInner({ force = false } = {}) {
  const nowMs = Date.now();
  const newlyScored = [];
  const calls = await readPaperCalls(DATA_ROOT);
  const pending = calls.filter((c) => c.score_status === 'pending');
  if (pending.length) {
    // Score each pending call with its own instrument's 1m candles (NDX calls
    // stay on NDX-USD-PERP, BTC calls use BTC-PERP).
    const groups = new Map();
    for (const c of pending) {
      const sym = paperCallSymbol(c);
      if (!groups.has(sym)) groups.set(sym, []);
      groups.get(sym).push(c);
    }
    for (const [sym, group] of groups) {
      let bars = [];
      if (!force && paperKlinesCache.symbol === sym && paperKlinesCache.bars.length && nowMs - paperKlinesCache.at < 25000) {
        bars = paperKlinesCache.bars;
      } else {
        try {
          const res = await fetchKlines1m({ limit: 1000, symbol: sym });
          if (res.ok && res.bars.length) {
            bars = res.bars;
            paperKlinesCache = { at: nowMs, symbol: sym, bars };
          }
        } catch (err) {
          log('paper scoring klines error (' + sym + ')', (err && err.message) || err);
        }
      }
      if (!bars.length) continue;
      const { updated } = scorePendingCalls(group, bars, nowMs);
      for (const c of updated) {
        c.updated_at = nowIso();
        await appendPaperCall(DATA_ROOT, c);
        if (c.score_status === 'scored' || c.score_status === 'unscored') {
          log(`paper call scored: ${c.paper_id} decision=${c.decision_action} paper=${c.paper_action} outcome=${c.outcome || 'unscored'} r=${c.r_multiple === null ? '—' : c.r_multiple}`);
        }
        if (c.score_status === 'scored') newlyScored.push(c);
      }
    }
    if (newlyScored.length) {
      try { await gradeAiEntryOutcomes(newlyScored); } catch (err) { log('AI entry grade error', (err && err.message) || err); }
    }
  }
  // Upgrade older calls: add snapshot + auto-review (no chat turn needed).
  let latest = await readPaperCalls(DATA_ROOT);
  for (const c of latest) {
    const en = enrichPaperCallMemory(c);
    if (en.changed) await appendPaperCall(DATA_ROOT, en.call);
  }
  latest = await readPaperCalls(DATA_ROOT);
  const calls5m = latest.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_FIVE_MIN);
  const r1Calls = latest.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_R1);
  const scoreboard = computeScoreboard(latest, nowMs);
  const r1Scoreboard = computeScoreboard(latest, nowMs, { strategy: PAPER_STRATEGY_R1 });
  const rtNow = await readRuntime(DATA_ROOT);
  const loop = computeLoopState(latest, rtNow, nowMs, INSTRUMENT);
  const r1Loop = computeR1LoopState(latest, rtNow, nowMs);
  const graph = await syncMemoryGraph(DATA_ROOT, latest, nowMs, await readLiveTradeEntries());
  let vault = null;
  try {
    vault = await syncMemoryVault(VAULT_ROOT, latest, nowMs, graph);
  } catch (err) {
    log('vault sync error', (err && err.message) || err);
  }
  await writeSummaryFile(PAPER_SUMMARY_FILE, calls5m, scoreboard, { ledgerRel: 'data/paper-calls.jsonl', loop, r1Loop, r1Scoreboard });
  return { calls: latest, calls_5m: calls5m, r1_calls: r1Calls, scoreboard, r1_scoreboard: r1Scoreboard, loop, r1_loop: r1Loop, graph, vault };
}

/* 1m-kline symbol for a paper call (old calls without data_symbol: NDX). */
function paperCallSymbol(c) {
  if (!c) return Risk.SYMBOL;
  if (c.data_symbol) return String(c.data_symbol);
  return paperCallInstrumentId(c) === 'btc' ? 'BTC-PERP' : Risk.SYMBOL;
}

function paperCallInstrumentId(c) {
  if (!c) return 'ndx';
  if (c.instrument) return String(c.instrument);
  const s = String(c.data_symbol || c.symbol || '').toUpperCase();
  return s.includes('BTC') ? 'btc' : 'ndx';
}

/* Refresh scoreboard, summary markdown, the memory graph and the Obsidian vault from the ledger. */
async function refreshPaperViews() {
  const calls = await readPaperCalls(DATA_ROOT);
  const nowMs = Date.now();
  const calls5m = calls.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_FIVE_MIN);
  const r1Calls = calls.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_R1);
  const scoreboard = computeScoreboard(calls, nowMs);
  const r1Scoreboard = computeScoreboard(calls, nowMs, { strategy: PAPER_STRATEGY_R1 });
  const rt = await readRuntime(DATA_ROOT);
  const loop = computeLoopState(calls, rt, nowMs, activeBranchFor(nowMs).instrument || INSTRUMENT);
  const r1Loop = computeR1LoopState(calls, rt, nowMs);
  const graph = await syncMemoryGraph(DATA_ROOT, calls, nowMs, await readLiveTradeEntries());
  let vault = null;
  try {
    vault = await syncMemoryVault(VAULT_ROOT, calls, nowMs, graph);
  } catch (err) {
    log('vault sync error', (err && err.message) || err);
  }
  await writeSummaryFile(PAPER_SUMMARY_FILE, calls5m, scoreboard, { ledgerRel: 'data/paper-calls.jsonl', loop, r1Loop, r1Scoreboard });
  return { calls, calls_5m: calls5m, r1_calls: r1Calls, scoreboard, r1_scoreboard: r1Scoreboard, loop, r1_loop: r1Loop, graph, vault };
}

/* Live Account B helpers. Live orders come only from server 5m take calls
 * as a live_intent; the extension executes it through the signed-in Vest ticket.
 * Hard stops and STOP/OFF only disarm; they never flatten. */
function liveStartingEquity(rt) {
  const snap = (rt && rt.account_snapshot) || {};
  const s = finiteOrNull(snap.starting_equity);
  return s !== null && s > 0 ? s : Risk.STARTING_EQUITY_USD;
}

/* ---------------------------------------------------------------------------
 * Live Account A helpers. Same bot, same signals, same lot size logic as
 * Account B. Auto-disarm on equity/drawdown is OFF (the operator 2026-12-23):
 * baseline and floor are stored at the current equity (zero drawdown), and
 * Account A keeps trading until the operator disarms it by hand. One position per
 * account; manual phone trades on Account A are never flattened. The room
 * guard for sizing uses Vest's max_drawdown_limit, not the stored floor.
 * ------------------------------------------------------------------------- */
function defaultLiveA() {
  return {
    enabled: false,
    armed: false,
    auto_disarmed: false,
    baseline_equity_usd: null,
    floor_equity_usd: null,
    drawdown_stop_usd: LIVEA_DRAWDOWN_STOP_USD,
    drawdown_hit: false,
    stopped_reason: null,
    stopped_at: null,
    last_ticket_failure: null,
    armed_at: null,
    armed_by: null,
    account_snapshot: {
      account_number: LIVEA_NUMBER,
      account_id: LIVEA_ID,
      account_type: 'Funded',
      equity: null,
      starting_equity: 1040,
      max_drawdown_limit: 1000,
      open_positions: 0,
      positions_known: false,
      snapshot_at: null,
      snapshot_fresh: false,
      source: null,
    },
    open_trade: null,
    open_risk_usd: 0,
    intent: null,
    pending_exit: null,
    flatten_request: null,
    manage_request: null,
    realized_pnl_usd: 0,
    trades_today: 0,
    floor_check_skipped: null,
    last_floor_skip_log: null,
  };
}

function ensureLiveA(rt) {
  if (!rt.liveA || typeof rt.liveA !== 'object' || Array.isArray(rt.liveA)) rt.liveA = defaultLiveA();
  const l = rt.liveA;
  const d = defaultLiveA();
  for (const k of Object.keys(d)) {
    if (l[k] === undefined) l[k] = d[k];
  }
  if (!l.account_snapshot || typeof l.account_snapshot !== 'object' || Array.isArray(l.account_snapshot)) l.account_snapshot = d.account_snapshot;
  return l;
}

function liveAHeartbeatAgeMs(rt, nowMs) {
  const at = rt && rt.last_heartbeat_at ? Date.parse(rt.last_heartbeat_at) : 0;
  if (!Number.isFinite(at) || at <= 0) return null;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return Math.max(0, now - at);
}

function liveAHeartbeatRecent(rt, nowMs) {
  const age = liveAHeartbeatAgeMs(rt, nowMs);
  return age !== null && age <= LIVEA_HEARTBEAT_LOST_MS;
}

function liveAHeartbeatLostReason(l) {
  return /heartbeat lost/i.test(String((l && l.stopped_reason) || ''));
}

/* Auto re-arm Account A at the entry gate if it was auto-disarmed moments ago
 * by a heartbeat gap and the safety conditions are true NOW: heartbeat is
 * recent, Vest is signed in, account snapshot is fresh and position state is
 * known, and no global stop. Manual disarms never auto re-arm. */
async function rearmLiveAAfterHeartbeatGap(nowMs) {
  return enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    const l = ensureLiveA(rt);
    if (l.enabled !== true) return { rearmed: false, reason: 'disabled' };
    if (l.armed === true) return { rearmed: false, already: true };
    if (l.auto_disarmed !== true || !liveAHeartbeatLostReason(l)) return { rearmed: false, reason: 'manual or non-heartbeat disarm' };
    if (l.drawdown_hit === true || isGlobalStopRequested(rt)) return { rearmed: false, reason: 'stop or floor hit' };
    if (rt.vest_logged_out === true) return { rearmed: false, reason: 'Vest page is logged out' };
    if (!liveAHeartbeatRecent(rt, nowMs)) return { rearmed: false, reason: 'heartbeat stale' };
    const snap = l.account_snapshot || {};
    if (!isSnapshotFresh(snap, nowMs) || snap.positions_known !== true) return { rearmed: false, reason: 'snapshot not fresh' };
    const stoppedAt = l.stopped_at ? Date.parse(l.stopped_at) : NaN;
    if (!Number.isFinite(stoppedAt) || nowMs - stoppedAt > LIVEA_GAP_REARM_WINDOW_MS || stoppedAt > nowMs + 5000) return { rearmed: false, reason: 'gap too old' };
    l.armed = true;
    l.auto_disarmed = false;
    l.stopped_reason = null;
    l.stopped_at = null;
    await saveRuntime(DATA_ROOT, rt);
    log('AUTO RE-ARMED Account A at entry gate: short heartbeat gap (' + Math.round(liveAHeartbeatAgeMs(rt, nowMs)) + 'ms), Vest signed in, snapshot fresh; entry can proceed');
    return { rearmed: true };
  });
}

function liveAFloorOf(l) {
  const base = finiteOrNull(l && l.baseline_equity_usd);
  return base !== null && base > 0 ? round6(base - LIVEA_DRAWDOWN_STOP_USD) : null;
}

/* Hard floor and room for Account A (2026-12-24): use Vest's own
 * max_drawdown_limit (confirmed $1000 on Account A) as the floor. Room =
 * equity - hard floor. If Vest's limit is missing, room is unknown and no new
 * trade can be sized. Stored baseline/floor is only a zero-drawdown reference. */
function liveARoomGuardFloor(l, equity) {
  const snap = (l && l.account_snapshot) || {};
  const mdl = finiteOrNull(snap.max_drawdown_limit);
  return mdl !== null && mdl > 0 ? round6(mdl) : null;
}

function liveARiskRoom(l, equity) {
  const eq = finiteOrNull(equity);
  const hardFloor = liveARoomGuardFloor(l, eq);
  const room = eq !== null && eq > 0 && hardFloor !== null ? round6(Math.max(0, eq - hardFloor)) : null;
  return { hardFloor, room, positive: room !== null && room > 0 };
}

function buildAccountAPromptContext(rt, nowMs, gate) {
  const l = ensureLiveA(rt || {});
  const snap = l.account_snapshot || {};
  const fresh = gate ? true : isSnapshotFresh(snap, nowMs);
  const equity = gate && gate.equity !== undefined ? finiteOrNull(gate.equity) : (fresh ? finiteOrNull(snap.equity) : null);
  const hardFloor = gate && gate.floorA !== undefined ? finiteOrNull(gate.floorA) : (fresh ? finiteOrNull(snap.max_drawdown_limit) : null);
  const room = gate && gate.roomA !== undefined ? finiteOrNull(gate.roomA) : (equity !== null && hardFloor !== null ? round6(Math.max(0, equity - hardFloor)) : null);
  const quote = normalizeQuote(rt && rt.last_quote, nowMs);
  const quoteAge = quote ? Math.max(0, nowMs - quote.at_ms) : null;
  const defaultRisk = room !== null && room > 0 ? round2(room * Risk.RISK_FRACTION_DEFAULT) : 0;
  return {
    account_number: LIVEA_NUMBER,
    account_id: LIVEA_ID,
    account_type: snap.account_type || 'Funded',
    equity_usd: equity !== null ? round2(equity) : null,
    hard_floor_usd: hardFloor !== null ? round2(hardFloor) : null,
    hard_floor_source: 'Vest max_drawdown_limit',
    room_usd: room !== null ? round2(room) : null,
    room_formula: 'room = equity - Vest hard floor; never risk more than the room; if room is 0 or less, take no new trade',
    risk_fraction_default: Risk.RISK_FRACTION_DEFAULT,
    risk_fraction_min: Risk.RISK_FRACTION_MIN,
    risk_fraction_max: Risk.RISK_FRACTION_MAX,
    risk_fraction: Risk.RISK_FRACTION_DEFAULT,
    default_risk_budget_usd: defaultRisk,
    full_room_loss_usd: room !== null && room > 0 ? round2(room) : 0,
    full_room_loss_note: room !== null && room > 0 && equity !== null && hardFloor !== null
      ? 'a full-room loss (risk_fraction 1.0) would take equity from $' + equity.toFixed(2) + ' to the $' + hardFloor.toFixed(2) + ' Vest hard floor'
      : 'room is 0 or less: no new trade',
    account_snapshot_at: snap.snapshot_at || null,
    account_snapshot_fresh: fresh,
    quote_at: quote ? quote.at : null,
    quote_age_ms: quoteAge,
    quote_fresh: !!quote && quoteAge !== null && quoteAge <= QUOTE_MAX_AGE_MS,
  };
}

/* Prompt context for the Account B sim route: same shape the prompt builder
 * reads (equity/floor/room), clearly marked as the sim route with the $990
 * Vest floor. Account A context is never used for a sim B request. */
function buildSimBPromptContext(rt, nowMs, gate) {
  const s = ensureSimB(rt || {});
  const snap = (rt && rt.account_snapshot) || {};
  const fresh = gate ? true : isSnapshotFresh(snap, nowMs);
  const equity = gate && gate.equity !== undefined ? finiteOrNull(gate.equity) : (fresh ? finiteOrNull(snap.equity) : null);
  const hardFloor = simBFloor(rt || {});
  const room = equity !== null ? round6(Math.max(0, equity - hardFloor)) : null;
  const quote = normalizeQuote(rt && rt.last_quote_btc, nowMs) || normalizeQuote(rt && rt.last_quote, nowMs);
  const quoteAge = quote ? Math.max(0, nowMs - quote.at_ms) : null;
  const fraction = Risk.clampRiskFraction(s.risk_fraction);
  return {
    account_number: SIMB_NUMBER,
    account_id: SIMB_ID,
    account_type: snap.account_type || 'Funded',
    route: SIMB_ROUTE,
    simB: true,
    account_label: 'Vest Account B (sim route)',
    equity_usd: equity !== null ? round2(equity) : null,
    hard_floor_usd: round2(hardFloor),
    hard_floor_source: 'Vest max_drawdown_limit (min $' + SIMB_FLOOR_USD + '); sim route floor',
    room_usd: room !== null ? round2(room) : null,
    room_formula: 'room = equity - sim floor; the open sim trade is already sized; never widen or remove its stop, and never risk more than the room',
    risk_fraction: fraction,
    risk_fraction_min: Risk.RISK_FRACTION_MIN,
    risk_fraction_max: Risk.RISK_FRACTION_MAX,
    default_risk_budget_usd: room !== null && room > 0 ? round2(room * fraction) : 0,
    realized_pnl_usd: round2(finiteOrNull(s.realized_pnl_usd) || 0),
    sim_only_note: 'Sim route on Account B only (real Vest ticket on Account B, $990 floor). Account A is not touched by this decision.',
    account_snapshot_at: snap.snapshot_at || null,
    account_snapshot_fresh: fresh,
    quote_at: quote ? quote.at : null,
    quote_age_ms: quoteAge,
    quote_fresh: !!quote && quoteAge !== null && quoteAge <= QUOTE_MAX_AGE_MS,
  };
}

/* The open sim B bot trade lives in rt.live_open_trade and rt.simB.open_trade
 * (two copies after a runtime save). Always read one and keep both in sync. */
function simBOpenTradeOf(rt) {
  if (!rt || typeof rt !== 'object') return null;
  const a = rt.live_open_trade && typeof rt.live_open_trade === 'object' && isSimBRecord(rt.live_open_trade) ? rt.live_open_trade : null;
  const b = rt.simB && rt.simB.open_trade && typeof rt.simB.open_trade === 'object' && isSimBRecord(rt.simB.open_trade) ? rt.simB.open_trade : null;
  const ot = a || b || null;
  if (ot) syncSimBOpenTrade(rt, ot);
  return ot;
}
function syncSimBOpenTrade(rt, ot) {
  if (!rt || typeof rt !== 'object' || !ot) return;
  const s = ensureSimB(rt);
  s.open_trade = ot;
  rt.live_open_trade = ot;
}
function simBInstrument(ot) {
  return instrumentForSymbol((ot && (ot.data_symbol || ot.symbol)) || '') || (ot && ot.instrument === 'btc' ? BTC_INSTRUMENT : NDX_INSTRUMENT);
}

/* Margin locked by the bot's own open trade (50x). Never treat this locked
 * margin as a loss: /v3/accounts amount is available margin while a position
 * is open. */
function lockedMarginForOpenTrade(openTrade) {
  const t = openTrade && typeof openTrade === 'object' ? openTrade : null;
  if (!t) return 0;
  const direct = finiteOrNull(t.margin_usd !== undefined ? t.margin_usd : (t.sizing && t.sizing.margin_usd));
  if (direct !== null && direct > 0) return round6(direct);
  const lots = finiteOrNull(t.lots !== undefined ? t.lots : t.lot);
  const entry = finiteOrNull(t.entry_price !== undefined ? t.entry_price : t.entryPrice);
  const lev = Number(Risk.LIVE_SIZE_LEVERAGE) > 0 ? Number(Risk.LIVE_SIZE_LEVERAGE) : 50;
  if (lots !== null && lots > 0 && entry !== null && entry > 0) return round6((lots * entry) / lev);
  return 0;
}

/* Normalize an equity readback for floor / drawdown checks. If the extension
 * already added back the bot's own locked margin, keep it. If the source is
 * /v3/accounts amount (available margin while a position is open), add back
 * only the margin locked by the bot's own open trade. */
function normalizeEquityReadback(rawEquity, opts) {
  const o = opts || {};
  const base = finiteOrNull(rawEquity);
  if (base === null) return null;
  if (o.marginAdjusted === true || o.equitySource === 'api_amount_plus_own_locked_margin') return base;
  if (o.equitySource === 'api_amount' && o.openTrade) {
    const margin = lockedMarginForOpenTrade(o.openTrade);
    if (margin > 0) return round6(base + margin);
  }
  return base;
}

/* Total equity for the Account A floor check. Same formula for both sources:
 *   cash + locked margin + unrealized P&L
 * - locked margin comes ONLY from the page "In Positions" value. It is never
 *   guessed from the trade record or the order sizing.
 * - unrealized P&L comes from the page "Unr. PnL" value.
 * - the API balance (/v3/accounts amount) is the cash part.
 * - the page "Value" field already includes unrealized P&L, so its cash part is
 *   Value - Unr. PnL (total = Value + locked margin). If the API balance shows
 *   the Value already includes the locked margin too, the Value is used as-is.
 * If the locked margin or unrealized P&L cannot be read from the page, the
 * reading is skipped: no floor check, no stop, and the skip is logged. */
function liveAFloorEquity(inA, openTrade) {
  const o = inA && typeof inA === 'object' ? inA : {};
  const baseRaw = o.equityBase !== undefined && o.equityBase !== null ? o.equityBase : (o.equityRaw !== undefined ? o.equityRaw : o.equity);
  const base = finiteOrNull(baseRaw);
  const source = o.equityBaseSource ? String(o.equityBaseSource) : (o.equitySource ? String(o.equitySource) : '');
  const lm = o.lockedMarginUsd === undefined ? null : finiteOrNull(o.lockedMarginUsd);
  const up = o.unrealizedPnlUsd === undefined ? null : finiteOrNull(o.unrealizedPnlUsd);
  const apiBal = finiteOrNull(o.apiBalanceUsd);
  const botOpen = !!(openTrade && typeof openTrade === 'object');
  const out = { equity: base, cash: null, adjusted: false, skipped: null, lockedMarginUsd: lm, unrealizedPnlUsd: up };
  if (lm === null) { out.skipped = 'locked margin ("In Positions") not readable on page'; return out; }
  if (lm < -1e-9) { out.skipped = 'locked margin ("In Positions") is negative on page'; return out; }
  if (up === null) { out.skipped = 'unrealized P&L ("Unr. PnL") not readable on page'; return out; }
  if (botOpen && !(lm > 1e-9)) { out.skipped = 'page shows $0.00 locked margin ("In Positions") while the bot trade is open'; return out; }
  if (base === null) { out.skipped = 'no cash/balance reading'; return out; }
  const isPage = source === 'dom_account_value' || source.indexOf('dom_account_value') === 0;
  let addMargin = lm;
  if (isPage && apiBal !== null && base > apiBal + up + Math.max(1, lm * 0.5)) addMargin = 0; // page Value already includes locked margin
  const cash = isPage ? round6(base - up) : base;
  out.cash = round6(cash);
  out.equity = round6(cash + addMargin + up);
  out.adjusted = Math.abs(out.equity - base) > 1e-6;
  return out;
}

/* Update the Account A snapshot from the extension heartbeat (liveAccounts['1001']
 * when the page was switched to Account A) or the fresh Vest account list. */
function updateLiveASnapshot(rt, body, nowMs) {
  const l = ensureLiveA(rt);
  const prev = l.account_snapshot || {};
  let next = Object.assign({}, prev, {
    account_number: LIVEA_NUMBER,
    account_id: LIVEA_ID,
    account_type: 'Funded',
    starting_equity: finiteOrNull(prev.starting_equity) || 1000,
  });
  const inA = body && body.liveAccounts && body.liveAccounts[LIVEA_NUMBER];
  if (inA && typeof inA === 'object') {
    const atMs = parseTimeMs(inA.snapshotAt);
    const rawEqA = finiteOrNull(inA.equityBase !== undefined && inA.equityBase !== null ? inA.equityBase : (inA.equityRaw !== undefined ? inA.equityRaw : inA.equity));
    const feA = liveAFloorEquity(inA, l.open_trade);
    const eq = feA.equity;
    const skipA = feA.skipped || null;
    const fresh = atMs !== null && nowMs - atMs >= -5000 && nowMs - atMs <= ACCOUNT_SNAPSHOT_MAX_AGE_MS && eq !== null && eq > 0;
    // Require the payload to identify Account A explicitly. A missing number
    // or id must not default to Account A and let another account's data in.
    const numOk = inA.accountNumber !== undefined && inA.accountNumber !== null && String(inA.accountNumber).trim() === LIVEA_NUMBER;
    const idOk = inA.accountId !== undefined && inA.accountId !== null && String(inA.accountId).trim() === LIVEA_ID;
    // The page header value is only valid when the page header itself says 43.
    const domSource = String(inA.equitySource || '').indexOf('dom_account_value') === 0;
    const domNum = inA.domAccountNumber !== undefined && inA.domAccountNumber !== null ? String(inA.domAccountNumber).trim() : '';
    const domOk = !domSource || (inA.selected === true && domNum === LIVEA_NUMBER);
    if (fresh && numOk && idOk && domOk) {
      const known = inA.positionsKnown === true || inA.selected === true;
      const addedA = rawEqA !== null && eq !== null && !skipA ? round6(eq - rawEqA) : 0;
      let baseSrcA = inA.equityBaseSource ? String(inA.equityBaseSource) : (inA.equitySource ? String(inA.equitySource) : '');
      baseSrcA = baseSrcA.replace(/_plus_locked_margin_plus_unrealized(_pnl)?$/, '');
      const effSourceA = baseSrcA ? ((feA.adjusted && !skipA) ? baseSrcA + '_plus_locked_margin_plus_unrealized_pnl' : baseSrcA) : null;
      next = {
        account_number: LIVEA_NUMBER,
        account_id: LIVEA_ID,
        account_type: inA.accountType || 'Funded',
        equity: eq,
        equity_readback: rawEqA,
        equity_source: effSourceA,
        dom_account_number: domNum || null,
        locked_margin_added_usd: addedA > 0 ? addedA : 0,
        locked_margin_usd: feA.lockedMarginUsd,
        unrealized_pnl_usd: feA.unrealizedPnlUsd,
        cash_usd: feA.cash,
        floor_check_skipped: skipA,
        margin_adjusted: addedA > 0 || inA.marginAdjusted === true,
        starting_equity: finiteOrNull(inA.startingEquity) || next.starting_equity || 1000,
        max_drawdown_limit: finiteOrNull(inA.maxDrawdownLimit),
        snapshot_at: new Date(atMs).toISOString(),
        open_positions: known ? Math.max(0, Math.trunc(Number(inA.openPositions) || 0)) : Number(prev.open_positions) || 0,
        positions_known: known,
        source: clipped(inA.source, 80) || 'extension heartbeat (Account A selected)',
      };
    }
  }
  // Fresh Account A balance from the Vest account list also updates equity.
  const va = rt.vest_accounts;
  const vaAt = va && va.received_at ? Date.parse(va.received_at) : NaN;
  if (va && Number.isFinite(vaAt) && nowMs - vaAt <= ACCOUNT_SNAPSHOT_MAX_AGE_MS && Array.isArray(va.accounts)) {
    const aA = va.accounts.find((a) => a && String(a.number) === LIVEA_NUMBER);
    if (aA) {
      const balAt = parseTimeMs(aA.balance_snapshot_at) || parseTimeMs(aA.snapshot_at) || vaAt;
      const prevAt = parseTimeMs(next.snapshot_at);
      const bal = finiteOrNull(aA.balance);
      const balEff = normalizeEquityReadback(bal, { equitySource: aA.balance_source, openTrade: l.open_trade });
      // Never replace a fresh page reading that has the locked margin ("In
      // Positions") and unrealized P&L ("Unr. PnL"): the account-list balance has
      // no page locked margin, so it would only force a skipped floor check.
      const nextHasPageA = isSnapshotFresh(next, nowMs) && next.floor_check_skipped === null && next.locked_margin_usd !== undefined && next.locked_margin_usd !== null && String(next.dom_account_number || '') === LIVEA_NUMBER;
      if (balEff !== null && balEff > 0 && !nextHasPageA && (prevAt === null || balAt > prevAt || !(finiteOrNull(next.equity) > 0))) {
        const addedA = bal !== null ? round6(balEff - bal) : 0;
        next.equity = balEff;
        next.equity_readback = bal;
        next.equity_source = aA.balance_source || null;
        next.dom_account_number = null;
        next.locked_margin_added_usd = addedA > 0 ? addedA : 0;
        next.locked_margin_usd = null;
        next.unrealized_pnl_usd = null;
        next.cash_usd = bal;
        // This account-list balance has no page locked margin ("In Positions"):
        // skip the floor check for this reading instead of guessing the margin.
        next.floor_check_skipped = 'locked margin ("In Positions") not readable on page';
        next.margin_adjusted = addedA > 0;
        next.starting_equity = finiteOrNull(aA.starting_balance) || next.starting_equity || 1000;
        next.max_drawdown_limit = finiteOrNull(aA.max_drawdown_limit) || next.max_drawdown_limit || null;
        next.snapshot_at = new Date(balAt).toISOString();
        next.source = 'Vest /v3/capital/accounts (Account A balance)';
      }
    }
  }
  next.snapshot_fresh = isSnapshotFresh(next, nowMs);
  if (!next.snapshot_fresh) {
    next.equity = null;
    next.max_drawdown_limit = null;
  }
  if (!(finiteOrNull(next.starting_equity) > 0)) next.starting_equity = 1000;
  l.account_snapshot = next;
  return l;
}

/* Account A auto-disarm on equity/drawdown is OFF (the operator 2026-12-23).
 * Equity below the stored floor no longer disarms, blocks or flattens Account
 * 1001; it keeps trading until the operator disarms it by hand. Only keep the stored
 * floor in sync with baseline (zero drawdown). */
function checkLiveADrawdown(rt, nowMs) {
  const l = ensureLiveA(rt);
  if (l.enabled !== true) return false;
  const snap = l.account_snapshot || {};
  const fresh = isSnapshotFresh(snap, nowMs);
  // Defence in depth: never read another account's snapshot for Account A.
  if (String(snap.account_number || '') !== LIVEA_NUMBER || String(snap.account_id || '') !== LIVEA_ID) return false;
  if (String(snap.equity_source || '').indexOf('dom_account_value') === 0 && String(snap.dom_account_number || '') !== LIVEA_NUMBER) return false;
  // Keep the readable-equity skip log so a missing page field is still visible.
  const skipReason = snap.floor_check_skipped ? String(snap.floor_check_skipped) : null;
  if (fresh && skipReason) {
    l.floor_check_skipped = skipReason;
    const last = l.last_floor_skip_log && typeof l.last_floor_skip_log === 'object' ? l.last_floor_skip_log : null;
    const lastAt = last && last.at ? Date.parse(last.at) : NaN;
    if (!last || last.reason !== skipReason || !Number.isFinite(lastAt) || nowMs - lastAt > 30000) {
      l.last_floor_skip_log = { reason: skipReason, at: nowIso() };
      log('ACCOUNT A FLOOR CHECK SKIPPED: ' + skipReason + ' — equity monitor skipped for this reading; auto-disarm is OFF, no stop and no close');
    }
    return false;
  }
  l.floor_check_skipped = null;
  // Stored baseline/floor are written only by arm/reset. Auto-disarm on
  // equity/drawdown is OFF for Account A: never disarm or flatten here.
  return false;
}

function disarmLiveA(rt, reason, opts) {
  const l = ensureLiveA(rt);
  l.armed = false;
  l.intent = null;
  l.stopped_reason = clipped(reason || 'Account A live stopped', 200);
  l.stopped_at = nowIso();
  if (opts && opts.auto) l.auto_disarmed = true;
  else if (opts && opts.operator) l.auto_disarmed = false;
  return l;
}

function publicLiveAIntent(rt) {
  if (live5mPauseInfoSync().paused) return null;
  const l = ensureLiveA(rt);
  const it = l.intent;
  if (!it || typeof it !== 'object' || it.status !== 'pending') return null;
  if (Number(it.expires_at_ms) && Date.now() > Number(it.expires_at_ms)) return null;
  if (l.enabled !== true || l.armed !== true) return null;
  if (isGlobalStopRequested(rt) || !liveAHeartbeatRecent(rt, Date.now())) return null;
  return {
    intent_id: it.intent_id,
    paper_call_id: it.paper_call_id || null,
    alert_id: it.alert_id || null,
    account_number: LIVEA_NUMBER,
    account_id: LIVEA_ID,
    symbol: it.symbol,
    instrument: it.instrument || null,
    display_symbol: it.display_symbol || null,
    side: it.side,
    entry_type: it.entry_type || 'market',
    entry_ref: it.entry_ref,
    stop: it.stop,
    target: it.target,
    rounded_stop: it.rounded_stop !== undefined ? it.rounded_stop : null,
    rounded_target: it.rounded_target !== undefined ? it.rounded_target : null,
    lots: it.lots,
    planned_risk_usd: it.planned_risk_usd,
    ...intentSizingRecord(it.sizing || it),
    sizing: intentSizingRecord(it.sizing || it),
    reason: it.reason || null,
    ai_confirmed: it.ai_confirmed === true,
    ai_request_id: it.ai_request_id || null,
    ai_entry: it.ai_entry || null,
    created_at: it.created_at,
    expires_at: it.expires_at,
    expires_at_ms: it.expires_at_ms,
  };
}

function buildArmingRequirementsA({ runtime, proofs }) {
  const rt = runtime || {};
  const l = ensureLiveA(rt);
  const pf = proofs || {};
  const snap = l.account_snapshot || {};
  const nowMs = Date.now();
  const snapFresh = isSnapshotFresh(snap, nowMs);
  const snapAge = snapshotAgeMs(snap, nowMs);
  const snapAgeTxt = snapAge === null ? 'no timestamp' : Math.round(snapAge / 1000) + 's old';
  const equity = snapFresh ? finiteOrNull(snap.equity) : null;
  const baseline = finiteOrNull(l.baseline_equity_usd);
  const floor = baseline !== null ? liveAFloorOf(l) : null;
  const drawdownUsd = baseline !== null && equity !== null ? round6(baseline - equity) : null;
  const hbAt = rt.last_heartbeat_at ? Date.parse(rt.last_heartbeat_at) : 0;
  const hbAge = hbAt ? Math.max(0, nowMs - hbAt) : null;
  const extensionOk = liveAHeartbeatRecent(rt, nowMs);
  const openPos = Math.max(0, Math.trunc(Number(snap.open_positions) || 0));
  const positionsKnown = snap.positions_known === true;
  const acctOk = snapFresh && String(snap.account_number || '') === LIVEA_NUMBER && String(snap.account_id || '') === LIVEA_ID && String(snap.account_type || '') === 'Funded';
  // Auto-disarm on equity/drawdown is OFF for Account A: the drawdown check
  // is informational only and never blocks arming or trading.
  const limitCheck = true;
  // Re-arming with the bot's own existing position is allowed (one position rule):
  // the bot can manage that trade but cannot open a second one. A manual position
  // without a bot open_trade still blocks arming.
  const ownOpenTrade = !!(l.open_trade && l.open_trade.live === true);
  const flatOk = snapFresh && positionsKnown && ((openPos === 0 && !l.open_trade) || (ownOpenTrade && openPos <= 1));
  const list = [
    { key: 'tests', label: 'Account A' + ': engine + decision code tests passed', ok: pf.tests_passed === true, detail: pf.tests_at || 'not recorded' },
    { key: 'account', label: 'Account A' + ' (Funded) snapshot is fresh from Vest', ok: acctOk, detail: !snapFresh ? (rt.vest_logged_out === true ? 'Vest page is logged out — log in on the Vest tab · ' : '') + 'fresh Account A' + ' snapshot required (' + snapAgeTxt + ')' : 'account #' + (snap.account_number || '—') + ' · type ' + (snap.account_type || '—') + ' · id ' + String(snap.account_id || '').slice(0, 8) + '…' },
    { key: 'equity', label: 'Account A' + ' equity is known', ok: snapFresh && equity !== null && equity > 0, detail: snapFresh && equity !== null ? 'equity $' + equity.toFixed(2) + (baseline !== null ? ' · baseline $' + baseline.toFixed(2) + ' · floor $' + floor.toFixed(2) : ' · baseline set from live equity at arm') : (rt.vest_logged_out === true ? 'Vest page is logged out — log in on the Vest tab · ' : '') + 'fresh Account A' + ' snapshot required' },
    { key: 'drawdown', label: 'Account A' + ' auto-disarm on equity/drawdown is OFF (trades until manual disarm)', ok: limitCheck, detail: baseline !== null && equity !== null ? 'equity $' + equity.toFixed(2) + ' vs baseline $' + baseline.toFixed(2) + ' · drawdown $' + drawdownUsd.toFixed(2) + ' · stored floor $' + floor.toFixed(2) + ' (zero drawdown, no auto-disarm)' : 'baseline/equity not ready' },
    { key: 'flat', label: 'Account A' + ' has no open position (manual phone trade blocks; the bot\'s own open trade may stay open under the one position rule)', ok: flatOk, detail: positionsKnown ? openPos + ' open position(s)' + (l.open_trade ? ' · bot trade open (one position rule: no new trade)' : '') : 'position state not read on Account A' + ' yet' },
    { key: 'limits', label: 'Account A' + ' limits: risk_fraction of room to the Vest hard floor $' + (finiteOrNull(snap.max_drawdown_limit) || '—') + ' (0.1-1.0, default ' + Risk.RISK_FRACTION_DEFAULT + '), never more than room, auto-disarm OFF, one position', ok: true, detail: 'size = risk_fraction x room; room = equity - Vest max_drawdown_limit hard floor; risk_fraction clamped 0.1 to 1.0 (default ' + Risk.RISK_FRACTION_DEFAULT + ' when the brain leaves it out); if room <= 0 no new trade; lots = floor(risk$ / stop distance in points) to 0.0001 lot; order value = lots x price; 50x leverage; Vest % slider; skip below minimum lot or if risk at stop > room · no 1002 day stop / hard stop / $995 floor / max open risk guard on Account A' + ' · baseline and floor stored at current equity (zero drawdown reference only); auto-disarm on equity/drawdown is OFF and Account A' + ' keeps trading until the operator disarms it by hand · never flattens manual trades' },
    { key: 'extension', label: 'Extension connected with fresh heartbeat', ok: extensionOk, detail: hbAge === null ? 'no heartbeat yet' : 'heartbeat ' + Math.round(hbAge) + 'ms old · connected=' + (rt.extension_connected === true) },
    { key: 'stop', label: 'No global stop requested', ok: !isGlobalStopRequested(rt), detail: isGlobalStopRequested(rt) ? 'stop requested: ' + (rt.stopped_reason || 'stop') : ((liveBStop(rt).floor_hit || liveBStop(rt).stop_requested) ? 'Account B floor stop is separate from Account A' : 'clear') },
  ];
  const missing = list.filter((r) => !r.ok).map((r) => r.label);
  return { account_number: LIVEA_NUMBER, all_ok: missing.length === 0, list, missing };
}

/* ---------------- sim route: Account B only (rt.simB) ---------------- */
function defaultSimB() {
  return {
    // Opt-in: enabled stays false until POST /api/arming {arm:true, confirm_account:'1002', route:'simB'}.
    enabled: false,
    armed: false,
    floor_hit: false,
    floor_hit_reason: null,
    floor_hit_at: null,
    stopped_reason: null,
    stopped_at: null,
    armed_at: null,
    armed_by: null,
    risk_fraction: Risk.RISK_FRACTION_DEFAULT,
    intent: null,
    open_trade: null,
    flatten_request: null,
    manage_request: null,
    last_skip: null,
    trades_today: 0,
    realized_pnl_usd: 0,
  };
}
function ensureSimB(rt) {
  if (!rt.simB || typeof rt.simB !== 'object') rt.simB = defaultSimB();
  const s = rt.simB;
  const d = defaultSimB();
  for (const k of Object.keys(d)) {
    if (s[k] === undefined) s[k] = d[k];
  }
  return s;
}
function simBEnabled(rt) {
  return !!(rt && typeof rt === 'object' && rt.simB && typeof rt.simB === 'object' && rt.simB.enabled === true);
}
function isSimBIntentId(id) {
  return typeof id === 'string' && id.indexOf('simB-') === 0;
}
function isSimBRecord(body) {
  if (!body || typeof body !== 'object') return false;
  return body.simB === true || String(body.route || '') === SIMB_ROUTE || isSimBIntentId(String(body.intent_id || ''));
}
function simBHeartbeatRecent(rt, nowMs) {
  if (!rt || rt.extension_connected !== true || rt.vest_logged_out === true) return false;
  const at = rt.last_heartbeat_at ? Date.parse(rt.last_heartbeat_at) : 0;
  return !!at && nowMs - at <= HEARTBEAT_TIMEOUT_MS;
}
// Floor for the sim route: $990 or Vest's own max_drawdown_limit when it is higher.
function simBFloor(rt) {
  const snap = (rt && rt.account_snapshot) || {};
  const mdl = finiteOrNull(snap.max_drawdown_limit);
  return Math.max(SIMB_FLOOR_USD, mdl !== null && mdl > 0 ? mdl : 0);
}
function simBRiskRoom(rt) {
  const snap = (rt && rt.account_snapshot) || {};
  const fresh = isSnapshotFresh(snap, Date.now());
  const equity = fresh ? finiteOrNull(snap.equity) : null;
  const floor = simBFloor(rt);
  const room = equity !== null && equity > 0 ? round6(Math.max(0, equity - floor)) : null;
  const fraction = Risk.clampRiskFraction(rt && rt.simB ? rt.simB.risk_fraction : undefined);
  return {
    floor,
    equity: equity !== null ? round2(equity) : null,
    room: room !== null ? round2(room) : null,
    risk_fraction: fraction,
    risk_budget_usd: room !== null && room > 0 ? round2(room * fraction) : 0,
    full_room_usd: room !== null && room > 0 ? round2(room) : 0,
  };
}
function publicSimBIntent(rt) {
  if (live5mPauseInfoSync().paused) return null;
  const s = ensureSimB(rt);
  const it = s.intent;
  if (!it || typeof it !== 'object' || it.status !== 'pending') return null;
  if (Number(it.expires_at_ms) && Date.now() > Number(it.expires_at_ms)) return null;
  if (s.enabled !== true || s.armed !== true) return null;
  if (s.floor_hit === true || isGlobalStopRequested(rt) || !simBHeartbeatRecent(rt, Date.now())) return null;
  return {
    intent_id: it.intent_id,
    paper_call_id: it.paper_call_id || null,
    alert_id: it.alert_id || null,
    account_number: SIMB_NUMBER,
    account_id: SIMB_ID,
    route: SIMB_ROUTE,
    simB: true,
    symbol: it.symbol,
    instrument: it.instrument || null,
    display_symbol: it.display_symbol || null,
    side: it.side,
    entry_type: 'market',
    entry_ref: it.entry_ref,
    stop: it.stop,
    target: it.target,
    rounded_stop: it.rounded_stop !== undefined ? it.rounded_stop : null,
    rounded_target: it.rounded_target !== undefined ? it.rounded_target : null,
    lots: it.lots,
    planned_risk_usd: it.planned_risk_usd,
    risk_at_stop_usd: it.risk_at_stop_usd,
    risk_budget_usd: it.risk_budget_usd,
    room_usd: it.room_usd,
    floor_equity_usd: it.floor_equity_usd,
    equity_usd: it.equity_usd,
    risk_fraction: it.risk_fraction,
    taker_fee_rate: it.taker_fee_rate,
    leverage: it.leverage,
    size_rule: it.size_rule,
    stop_distance_points: it.stop_distance_points,
    fees_round_trip_usd: it.fees_round_trip_usd,
    slippage_usd: it.slippage_usd,
    reason: it.reason || null,
    created_at: it.created_at || null,
    expires_at_ms: it.expires_at_ms || null,
  };
}
function buildSimBArmingRequirements({ runtime }) {
  const rt = runtime || {};
  const snap = rt.account_snapshot || {};
  const nowMs = Date.now();
  const snapFresh = isSnapshotFresh(snap, nowMs);
  const equity = snapFresh ? finiteOrNull(snap.equity) : null;
  const floor = simBFloor(rt);
  const s = ensureSimB(rt);
  const openPos = Number(snap.open_positions) || 0;
  const hasTrade = !!rt.live_open_trade || !!rt.live_intent || !!s.open_trade || !!s.intent;
  const hbAt = rt.last_heartbeat_at ? Date.parse(rt.last_heartbeat_at) : 0;
  const hbAge = hbAt ? Math.max(0, nowMs - hbAt) : null;
  const extensionOk = rt.extension_connected === true && rt.vest_logged_out !== true && hbAge !== null && hbAge <= HEARTBEAT_TIMEOUT_MS;
  const acctOk = snapFresh && String(snap.account_number || '') === SIMB_NUMBER && String(snap.account_id || '') === SIMB_ID && String(snap.account_type || '') === 'Funded';
  const floorOk = rt.vest_logged_out !== true && s.floor_hit !== true && snapFresh && equity !== null && equity > floor + 1e-9;
  const flatOk = snapFresh && openPos === 0 && !hasTrade;
  const list = [
    { key: 'extension', label: 'Extension connected with fresh heartbeat (Vest logged in)', ok: extensionOk, detail: rt.vest_logged_out === true ? 'Vest tab is logged out — log in on the Vest tab' : hbAge === null ? 'no heartbeat yet' : 'heartbeat ' + Math.round(hbAge) + 'ms old · connected=' + (rt.extension_connected === true) },
    { key: 'account', label: 'Account B' + ' (Funded) snapshot is fresh — the sim route only uses Account B', ok: acctOk, detail: !snapFresh ? 'fresh Account B' + ' snapshot required' : 'account #' + (snap.account_number || '?') + ' · ' + (snap.account_type || '?') + ' · snapshot ' + (snap.snapshot_at || 'no time') },
    { key: 'floor', label: 'Equity above the $' + SIMB_FLOOR_USD.toFixed(2) + ' floor (Vest max_drawdown_limit)', ok: floorOk, detail: 'equity ' + (equity !== null ? '$' + equity.toFixed(2) : 'unknown') + ' · floor $' + floor.toFixed(2) + ' · room ' + (equity !== null ? '$' + Math.max(0, equity - floor).toFixed(2) : 'unknown') + ' · base risk ' + (equity !== null && equity > floor ? '$' + (Math.max(0, equity - floor) * Risk.clampRiskFraction(s.risk_fraction)).toFixed(2) + ' (' + clampRiskFractionLabel(s.risk_fraction) + ' of room)' : '—') },
    { key: 'flat', label: 'No open position before arming (one sim trade at a time)', ok: flatOk, detail: openPos + ' open position(s)' + (hasTrade ? ' · trade or intent record already open' : '') },
  ];
  const missing = list.filter((r) => !r.ok).map((r) => r.label);
  return { all_ok: list.length > 0 && missing.length === 0, list, missing };
}
function clampRiskFractionLabel(v) {
  const f = Risk.clampRiskFraction(v);
  return String(f);
}
function simBSection(rt, checks) {
  const s = ensureSimB(rt);
  const room = simBRiskRoom(rt);
  const snap = rt.account_snapshot || {};
  return {
    enabled: s.enabled === true,
    armed: s.enabled === true && s.armed === true && isGlobalStopRequested(rt) !== true && s.floor_hit !== true,
    route: SIMB_ROUTE,
    account_number: SIMB_NUMBER,
    account_id: SIMB_ID,
    floor_equity_usd: SIMB_FLOOR_USD,
    effective_floor_equity_usd: room.floor,
    vest_max_drawdown_limit: finiteOrNull(snap.max_drawdown_limit),
    risk_room: {
      hard_floor_usd: room.floor,
      hard_floor_source: 'Vest max_drawdown_limit (min $' + SIMB_FLOOR_USD + ')',
      equity_usd: room.equity,
      room_usd: room.room,
      risk_fraction: room.risk_fraction,
      risk_fraction_default: Risk.RISK_FRACTION_DEFAULT,
      risk_fraction_min: Risk.RISK_FRACTION_MIN,
      risk_fraction_max: Risk.RISK_FRACTION_MAX,
      default_risk_usd: room.risk_budget_usd,
      full_room_risk_usd: room.full_room_usd,
    },
    floor_hit: s.floor_hit === true,
    floor_hit_reason: s.floor_hit_reason || null,
    floor_hit_at: s.floor_hit_at || null,
    stopped_reason: s.stopped_reason || null,
    stopped_at: s.stopped_at || null,
    armed_at: s.armed_at || null,
    armed_by: s.armed_by || null,
    risk_fraction: room.risk_fraction,
    open_trade: rt.live_open_trade || s.open_trade || null,
    intent: publicSimBIntent(rt),
    flatten_request: s.flatten_request || null,
    manage_request: s.manage_request || null,
    last_skip: s.last_skip || null,
    trades_today: Number(s.trades_today) || 0,
    realized_pnl_usd: finiteOrNull(s.realized_pnl_usd) || 0,
    ...(checks ? { checks } : {}),
    limits: {
      account_number: SIMB_NUMBER,
      route: SIMB_ROUTE,
      one_position_at_a_time: true,
      entry_sl_tp_at_entry: true,
      sizing: 'risk_fraction of room to $' + SIMB_FLOOR_USD + ' floor, slippage buffer and fees included; never more than room',
      account_A_allowed: false,
      default_risk_fraction: Risk.RISK_FRACTION_DEFAULT,
      taker_fee_rate_ndx: Risk.TAKER_FEE_RATE,
      taker_fee_rate_btc: Risk.BTC_TAKER_FEE_RATE,
      leverage: Risk.LIVE_SIZE_LEVERAGE,
    },
  };
}
function simBFloorStop(rt, reason) {
  const s = ensureSimB(rt);
  const why = clipped(reason || 'sim floor hit', 200);
  s.armed = false;
  s.floor_hit = true;
  s.floor_hit_reason = why;
  s.floor_hit_at = nowIso();
  s.stopped_reason = why;
  s.stopped_at = nowIso();
  s.intent = null;
  // Flatten ONLY the sim bot's own trade on Account B (never a manual trade,
  // never Account A). The request is scoped to the sim route.
  if (rt.live_open_trade && isSimBRecord(rt.live_open_trade)) {
    rt.live_flatten_request = {
      id: 'simB-floor-' + Date.now(),
      route: SIMB_ROUTE,
      simB: true,
      account_number: SIMB_NUMBER,
      reason: why,
      journal_id: rt.live_open_trade.journal_id || null,
      at: nowIso(),
    };
  }
}

function liveAccountsRuntime(rt) {
  const l = ensureLiveA(rt);
  const base = finiteOrNull(l.baseline_equity_usd);
  const floor = base !== null ? liveAFloorOf(l) : null;
  const snapA = l.account_snapshot || {};
  const equityA = finiteOrNull(snapA.equity);
  const hardFloorA = liveARoomGuardFloor(l, equityA);
  const roomA = equityA !== null && equityA > 0 && hardFloorA !== null ? round6(Math.max(0, equityA - hardFloorA)) : null;
  const riskRoomA = {
    hard_floor_usd: hardFloorA,
    hard_floor_source: 'Vest max_drawdown_limit',
    equity_usd: equityA !== null ? round2(equityA) : null,
    room_usd: roomA !== null ? round2(roomA) : null,
    risk_fraction_default: Risk.RISK_FRACTION_DEFAULT,
    risk_fraction_min: Risk.RISK_FRACTION_MIN,
    risk_fraction_max: Risk.RISK_FRACTION_MAX,
    default_risk_usd: roomA !== null && roomA > 0 ? round2(roomA * Risk.RISK_FRACTION_DEFAULT) : 0,
    full_room_risk_usd: roomA !== null && roomA > 0 ? round2(roomA) : 0,
  };
  return {
    '1002': {
      account_number: Risk.ACCOUNT_NUMBER,
      armed: rt.armed === true && rt.paper_mode === false && rt.dry_run === false,
      halted: rt.live_halted === true,
      stop_requested: liveBStop(rt).stop_requested,
      stop_source: liveBStop(rt).stop_source,
      stopped_reason: liveBStop(rt).stopped_reason,
      stopped_at: liveBStop(rt).stopped_at,
      floor_hit: liveBFloor(rt).hit,
      floor_hit_reason: liveBFloor(rt).reason,
      floor_equity_usd: Risk.LIVE_EQUITY_FLOOR_USD,
      flatten_request: rt.live_flatten_request || null,
      open_trade: rt.live_open_trade || null,
      intent: publicLiveIntent(rt),
      pending_exit: rt.live_pending_exit || null,
      realized_pnl_usd: finiteOrNull(rt.live_realized_pnl_usd) || 0,
    },
    '1001': {
      account_number: LIVEA_NUMBER,
      enabled: l.enabled === true,
      armed: l.enabled === true && l.armed === true && !isGlobalStopRequested(rt),
      auto_disarmed: l.auto_disarmed === true,
      drawdown_hit: l.drawdown_hit === true,
      stopped_reason: l.stopped_reason || null,
      stopped_at: l.stopped_at || null,
      baseline_equity_usd: base,
      floor_equity_usd: floor,
      max_drawdown_limit: hardFloorA,
      hard_floor_equity_usd: hardFloorA,
      room_usd: roomA !== null ? round2(roomA) : null,
      risk_room: riskRoomA,
      account: { number: LIVEA_NUMBER, max_drawdown_limit: hardFloorA, equity: equityA !== null ? round2(equityA) : null, snapshot_at: snapA.snapshot_at || null },
      account_snapshot: snapA,
      drawdown_stop_usd: LIVEA_DRAWDOWN_STOP_USD,
      open_trade: l.open_trade || null,
      intent: publicLiveAIntent(rt),
      pending_exit: l.pending_exit || null,
      flatten_request: l.flatten_request || null,
      manage_request: l.open_trade ? (l.manage_request || null) : null,
      realized_pnl_usd: finiteOrNull(l.realized_pnl_usd) || 0,
    },
  };
}

function liveASection(rt, armingA, settings) {
  const l = ensureLiveA(rt);
  const snap = l.account_snapshot || {};
  const nowMs = Date.now();
  const fresh = isSnapshotFresh(snap, nowMs);
  const equity = fresh ? finiteOrNull(snap.equity) : null;
  const baseline = finiteOrNull(l.baseline_equity_usd);
  const floor = baseline !== null ? liveAFloorOf(l) : null;
  const drawdownUsd = baseline !== null && equity !== null ? round6(baseline - equity) : null;
  const armedNow = l.enabled === true && l.armed === true && !isGlobalStopRequested(rt) && liveAHeartbeatRecent(rt, nowMs);
  const roomInfo = liveARiskRoom(l, equity);
  const roomFloor = roomInfo.hardFloor;
  const roomUsd = roomInfo.room;
  const pendingPreviewIntent = publicLiveAIntent(rt);
  const previewFraction = pendingPreviewIntent && finiteOrNull(pendingPreviewIntent.risk_fraction) !== null ? Number(pendingPreviewIntent.risk_fraction) : Risk.RISK_FRACTION_DEFAULT;
  const previewStop = l.open_trade && finiteOrNull(l.open_trade.stop) > 0 ? finiteOrNull(l.open_trade.stop) : (() => { const s = pendingPreviewIntent ? finiteOrNull(pendingPreviewIntent.rounded_stop !== null && pendingPreviewIntent.rounded_stop !== undefined ? pendingPreviewIntent.rounded_stop : pendingPreviewIntent.stop) : null; return s > 0 ? s : null; })();
  const defaultRiskUsd = roomUsd !== null && roomUsd > 0 ? round2(roomUsd * Risk.RISK_FRACTION_DEFAULT) : 0;
  const previewBudgetUsd = roomUsd !== null && roomUsd > 0 ? round2(roomUsd * previewFraction) : 0;
  const checks = armingA || buildArmingRequirementsA({ runtime: rt, proofs: {} });
  const aiBrain = brainStatusFromRuntime(rt, settings || null, nowMs);
  return {
    account_number: LIVEA_NUMBER,
    account_id: LIVEA_ID,
    account_type: 'Funded',
    enabled: l.enabled === true,
    armed: armedNow,
    auto_disarmed: l.auto_disarmed === true,
    account: {
      number: LIVEA_NUMBER,
      id: LIVEA_ID,
      type: 'Funded',
      starting_equity_usd: finiteOrNull(snap.starting_equity) || 1000,
      equity,
      max_drawdown_limit: fresh ? finiteOrNull(snap.max_drawdown_limit) : null,
      drawdown_limit_type: 'max_drawdown_limit',
      drawdown_left_usd: equity !== null && fresh && finiteOrNull(snap.max_drawdown_limit) !== null ? round6(equity - finiteOrNull(snap.max_drawdown_limit)) : null,
      leverage: Risk.LEVERAGE,
      open_positions: fresh ? Math.max(0, Math.trunc(Number(snap.open_positions) || 0)) : null,
      positions_known: snap.positions_known === true,
      locked_margin_usd: fresh ? finiteOrNull(snap.locked_margin_usd) : null,
      unrealized_pnl_usd: fresh ? finiteOrNull(snap.unrealized_pnl_usd) : null,
      floor_check_skipped: fresh ? (snap.floor_check_skipped || null) : null,
      snapshot_at: snap.snapshot_at || null,
      snapshot_fresh: fresh,
      source: snap.source || null,
    },
    limits: Object.assign(Risk.capsSummaryA(), {
      baseline_equity_usd: baseline, floor_equity_usd: floor,
      hard_floor_equity_usd: roomFloor, room_usd: roomUsd,
      risk_fraction: previewFraction, risk_budget_usd: previewBudgetUsd,
    }),
    risk_room: {
      hard_floor_usd: roomFloor,
      hard_floor_source: 'Vest max_drawdown_limit',
      equity_usd: equity,
      room_usd: roomUsd,
      risk_fraction_default: Risk.RISK_FRACTION_DEFAULT,
      risk_fraction_min: Risk.RISK_FRACTION_MIN,
      risk_fraction_max: Risk.RISK_FRACTION_MAX,
      risk_fraction: previewFraction,
      default_risk_usd: defaultRiskUsd,
      full_room_risk_usd: roomUsd !== null && roomUsd > 0 ? round2(roomUsd) : 0,
      risk_budget_usd: previewBudgetUsd,
      full_room_loss_note: roomUsd !== null && roomUsd > 0 && equity !== null && roomFloor !== null
        ? 'a full-room loss (risk_fraction 1.0) would take equity from $' + equity.toFixed(2) + ' to the $' + roomFloor.toFixed(2) + ' Vest hard floor'
        : 'room is 0 or less: no new trade',
    },
    floor_hit: l.drawdown_hit === true,
    sizing_preview: publicRoomRiskPreview(rt, equity, roomFloor, previewStop, previewFraction),
    drawdown: {
      baseline_equity_usd: baseline,
      floor_equity_usd: floor,
      stop_usd: LIVEA_DRAWDOWN_STOP_USD,
      auto_disarm: false,
      room_guard_floor_usd: roomFloor,
      room_usd: roomUsd,
      equity,
      drawdown_usd: drawdownUsd,
      hit: false,
    },
    realized_pnl_usd: finiteOrNull(l.realized_pnl_usd) || 0,
    floor_check_skipped: l.floor_check_skipped || null,
    open_trade: l.open_trade || null,
    pending_exit: l.pending_exit || null,
    flatten_request: l.flatten_request || null,
    manage_request: l.open_trade ? (l.manage_request || null) : null,
    trade_management: {
      version: MANAGE_VERSION,
      scope: 'open bot trades only (paper 5m calls + live Account A' + ') on every 5-minute cycle',
      rules: MANAGE_RULES,
      ai: aiBrain,
      live_note: 'exit and set_target/trail_stop go to the extension (own position close / Vest TP or SL edit); the trailing exit level is a bot market close; the Vest stop always stays attached and is never removed',
    },
    ai_brain: aiBrain,
    pending_brain: pendingBrainPublic(activePendingBrain()),
    intent: publicLiveAIntent(rt),
    stopped_reason: l.stopped_reason || null,
    stopped_at: l.stopped_at || null,
    last_ticket_failure: l.last_ticket_failure || null,
    checks: checks.list,
    all_checks_ok: checks.all_ok === true,
    auto_flatten_all: false,
    flatten_scope: 'only the trade the bot opened on Account A' + ' (Close own position); manual phone trades on Account A' + ' are never flattened',
  };
}

function publicLiveIntent(rt) {
  if (live5mPauseInfoSync().paused) return null;
  const it = rt && rt.live_intent;
  if (!it || typeof it !== 'object' || it.status !== 'pending') return null;
  if (Number(it.expires_at_ms) && Date.now() > Number(it.expires_at_ms)) return null;
  if (rt.armed !== true || rt.paper_mode !== false || rt.dry_run !== false) return null;
  return {
    intent_id: it.intent_id,
    paper_call_id: it.paper_call_id || null,
    alert_id: it.alert_id || null,
    account_number: it.account_number,
    account_id: it.account_id,
    symbol: it.symbol,
    side: it.side,
    entry_type: it.entry_type || 'market',
    entry_ref: it.entry_ref,
    stop: it.stop,
    target: it.target,
    rounded_stop: it.rounded_stop !== undefined ? it.rounded_stop : null,
    rounded_target: it.rounded_target !== undefined ? it.rounded_target : null,
    lots: it.lots,
    planned_risk_usd: it.planned_risk_usd,
    ...intentSizingRecord(it.sizing || it),
    sizing: intentSizingRecord(it.sizing || it),
    reason: it.reason || null,
    created_at: it.created_at,
    expires_at: it.expires_at,
    expires_at_ms: it.expires_at_ms,
  };
}

/* Account B drawdown floor ($995): disarm Account B and, if the bot has an
 * open trade, request a close of ONLY that bot trade (Close own position,
 * NEVER Flatten All). The floor also triggers while flat; then the account
 * stays disarmed and does not auto re-arm. No day stop, no hard stop. */
function floorStopLive(rt, reason) {
  const floor = Risk.LIVE_EQUITY_FLOOR_USD;
  const lB = ensureLiveB(rt);
  const wasHit = liveBFloor(rt).hit;
  rt.armed = false;
  rt.dry_run = true;
  rt.paper_mode = true;
  rt.live_intent = null;
  rt.engine_running = false;
  // Account B's floor stop is scoped to Account B (rt.liveB). Never write
  // the legacy top-level stop_requested/floor_hit flags: no account-agnostic
  // reader (Account A or anything else) can mistake them for a global stop.
  const legacyFloorStop = rt.stop_requested === true &&
    (rt.stop_source === 'floor' || /^drawdown floor:/i.test(String(rt.stopped_reason || '')) || !rt.stopped_reason);
  if (!wasHit) {
    lB.floor_hit = true;
    lB.floor_hit_reason = clipped(reason || ('equity at/below floor $' + floor.toFixed(2)), 200);
    lB.floor_hit_at = nowIso();
    lB.stop_requested = true;
    lB.stop_source = 'floor';
    lB.stopped_reason = clipped('drawdown floor: ' + lB.floor_hit_reason, 160);
    lB.stopped_at = nowIso();
    rt.paper_stop_incident_active = null;
    if (rt.live_open_trade && rt.live_open_trade.journal_id) {
      rt.live_flatten_request = {
        journal_id: rt.live_open_trade.journal_id,
        account_number: Risk.ACCOUNT_NUMBER,
        reason: 'drawdown_floor',
        requested_at: nowIso(),
        flatten_scope: 'bot_trade_only_close_own_position',
        journal_entry_id: rt.live_open_trade.journal_id,
      };
    }
    log('ACCOUNT B' + ' DRAWDOWN FLOOR: ' + lB.floor_hit_reason + (rt.live_flatten_request ? ' — flatten requested for bot trade ' + rt.live_flatten_request.journal_id + ' (own position only)' : ' — no bot trade open; flat, disarmed, no auto re-arm'));
  } else {
    if (lB.stop_source !== 'floor' && lB.stop_requested !== true) lB.stop_source = 'floor';
    log('ACCOUNT B' + ' DRAWDOWN FLOOR: still hit; Account B' + ' disarmed (no auto re-arm)');
  }
  if (legacyFloorStop) {
    delete rt.stop_requested;
    delete rt.stop_source;
    delete rt.stopped_reason;
    delete rt.stopped_at;
  }
  delete rt.floor_hit;
  delete rt.floor_hit_reason;
  delete rt.floor_hit_at;
  return rt;
}

/* Sizing record fields shared by intents, fills, journal entries and state. */
function sizingFields(sz) {
  const s = sz && typeof sz === 'object' ? sz : {};
  const lots = finiteOrNull(s.lots);
  const orderValue = finiteOrNull(s.order_value_usd !== undefined ? s.order_value_usd : s.orderValueUsd);
  const margin = finiteOrNull(s.margin_usd !== undefined ? s.margin_usd : s.marginUsd);
  const risk = finiteOrNull(s.risk_at_stop_usd !== undefined ? s.risk_at_stop_usd : (s.riskAtStopUsd !== undefined ? s.riskAtStopUsd : s.planned_risk_usd));
  const room = finiteOrNull(s.room_usd !== undefined ? s.room_usd : s.roomUsd);
  return {
    lots,
    order_value_usd: orderValue,
    margin_usd: margin,
    risk_at_stop_usd: risk,
    risk_usd: finiteOrNull(s.risk_usd !== undefined ? s.risk_usd : risk),
    risk_budget_usd: finiteOrNull(s.risk_budget_usd !== undefined ? s.risk_budget_usd : s.riskBudgetUsd),
    risk_fraction: finiteOrNull(s.risk_fraction !== undefined ? s.risk_fraction : s.riskFraction),
    risk_fraction_reason: s.risk_fraction_reason ? clipped(String(s.risk_fraction_reason), 500) : null,
    risk_multiplier: finiteOrNull(s.risk_multiplier !== undefined ? s.risk_multiplier : s.riskMultiplier),
    confidence_reason: s.confidence_reason ? clipped(String(s.confidence_reason), 500) : null,
    size_rule: s.size_rule ? clipped(String(s.size_rule), 32) : null,
    fixed_risk_usd: finiteOrNull(s.fixed_risk_usd !== undefined ? s.fixed_risk_usd : s.fixedRiskUsd),
    room_usd: room,
    room_left_usd: finiteOrNull(s.room_left_usd !== undefined ? s.room_left_usd : s.roomLeftAfterStopUsd),
    base_order_value_usd: finiteOrNull(s.base_order_value_usd !== undefined ? s.base_order_value_usd : s.baseOrderValueUsd),
    base_lots: finiteOrNull(s.base_lots !== undefined ? s.base_lots : s.baseLots),
    stop_distance_points: finiteOrNull(s.stop_distance_points !== undefined ? s.stop_distance_points : s.stopDistancePoints),
    stop_adjusted: s.stop_adjusted === true || s.stopAdjusted === true,
    drawdown_floor_usd: finiteOrNull(s.drawdown_floor_usd !== undefined ? s.drawdown_floor_usd : s.floorEquityUsd),
    hard_floor_equity_usd: finiteOrNull(s.hard_floor_equity_usd !== undefined ? s.hard_floor_equity_usd : (s.hardFloorEquityUsd !== undefined ? s.hardFloorEquityUsd : s.drawdown_floor_usd)),
    equity_at_sizing_usd: finiteOrNull(s.equity_at_sizing_usd !== undefined ? s.equity_at_sizing_usd : s.equityUsd),
    size_power_percent: finiteOrNull(s.size_power_percent !== undefined ? s.size_power_percent : s.powerPercent),
    size_leverage: finiteOrNull(s.size_leverage !== undefined ? s.size_leverage : s.leverage),
    order_multiplier: finiteOrNull(s.order_multiplier !== undefined ? s.order_multiplier : s.orderMultiplier),
    size_method: s.size_method ? clipped(String(s.size_method), 24) : null,
    slider_percent: finiteOrNull(s.slider_percent !== undefined ? s.slider_percent : s.sliderPercent),
    slider_method: s.slider_method ? clipped(String(s.slider_method), 32) : null,
    slider_min_percent: finiteOrNull(s.slider_min_percent !== undefined ? s.slider_min_percent : s.sliderMinPercent),
    slider_step_percent: finiteOrNull(s.slider_step_percent !== undefined ? s.slider_step_percent : s.sliderStepPercent),
    slider_fallback_reason: s.slider_fallback_reason ? clipped(String(s.slider_fallback_reason), 300) : null,
    slider_attempts: Array.isArray(s.slider_attempts) ? s.slider_attempts.slice(-12) : null,
    target_lots: finiteOrNull(s.target_lots !== undefined ? s.target_lots : s.targetLots),
    preview_lots: finiteOrNull(s.preview_lots !== undefined ? s.preview_lots : s.previewLots),
    preview_quantity: finiteOrNull(s.preview_quantity !== undefined ? s.preview_quantity : s.previewQuantity),
    preview_order_value_usd: finiteOrNull(s.preview_order_value_usd !== undefined ? s.preview_order_value_usd : s.previewOrderValueUsd),
    fill_lots: finiteOrNull(s.fill_lots !== undefined ? s.fill_lots : s.fillLots),
    taker_fee_rate: finiteOrNull(s.taker_fee_rate !== undefined ? s.taker_fee_rate : s.takerFeeRate),
    fees_entry_usd: finiteOrNull(s.fees_entry_usd !== undefined ? s.fees_entry_usd : s.feesEntryUsd),
    fees_exit_est_usd: finiteOrNull(s.fees_exit_est_usd !== undefined ? s.fees_exit_est_usd : s.feesExitEstUsd),
    fees_round_trip_usd: finiteOrNull(s.fees_round_trip_usd !== undefined ? s.fees_round_trip_usd : s.feesRoundTripUsd),
    lot_value_usd: finiteOrNull(s.lot_value_usd !== undefined ? s.lot_value_usd : s.lotValueUsd),
    contract_size: finiteOrNull(s.contract_size !== undefined ? s.contract_size : s.contractSize),
    leverage: finiteOrNull(s.leverage !== undefined ? s.leverage : s.size_leverage),
    point_value_per_lot: finiteOrNull(s.point_value_per_lot !== undefined ? s.point_value_per_lot : s.pointValuePerLot),
    risk_at_stop_ex_fees_usd: finiteOrNull(s.risk_at_stop_ex_fees_usd !== undefined ? s.risk_at_stop_ex_fees_usd : s.riskAtStopExFeesUsd),
  };
}

function intentSizingRecord(sz) {
  const f = sizingFields(sz);
  return {
    lots: f.lots,
    order_value_usd: f.order_value_usd,
    margin_usd: f.margin_usd,
    risk_at_stop_usd: f.risk_at_stop_usd,
    risk_usd: f.risk_usd,
    risk_budget_usd: f.risk_budget_usd,
    risk_fraction: f.risk_fraction,
    risk_fraction_reason: f.risk_fraction_reason,
    risk_multiplier: f.risk_multiplier,
    confidence_reason: f.confidence_reason,
    size_rule: f.size_rule,
    fixed_risk_usd: f.fixed_risk_usd,
    room_usd: f.room_usd,
    room_left_usd: f.room_left_usd,
    base_order_value_usd: f.base_order_value_usd,
    base_lots: f.base_lots,
    stop_distance_points: f.stop_distance_points,
    stop_adjusted: f.stop_adjusted,
    drawdown_floor_usd: f.drawdown_floor_usd,
    hard_floor_equity_usd: f.hard_floor_equity_usd,
    equity_at_sizing_usd: f.equity_at_sizing_usd,
    size_power_percent: f.size_power_percent,
    size_leverage: f.size_leverage,
    order_multiplier: f.order_multiplier,
    size_method: f.size_method,
    slider_percent: f.slider_percent,
    slider_method: f.slider_method,
    slider_min_percent: f.slider_min_percent,
    slider_step_percent: f.slider_step_percent,
    slider_fallback_reason: f.slider_fallback_reason,
    slider_attempts: f.slider_attempts,
    target_lots: f.target_lots,
    preview_lots: f.preview_lots,
    preview_quantity: f.preview_quantity,
    preview_order_value_usd: f.preview_order_value_usd,
    fill_lots: f.fill_lots,
    taker_fee_rate: f.taker_fee_rate,
    fees_entry_usd: f.fees_entry_usd,
    fees_exit_est_usd: f.fees_exit_est_usd,
    fees_round_trip_usd: f.fees_round_trip_usd,
    lot_value_usd: f.lot_value_usd,
    contract_size: f.contract_size,
    leverage: f.leverage,
    point_value_per_lot: f.point_value_per_lot,
    risk_at_stop_ex_fees_usd: f.risk_at_stop_ex_fees_usd,
  };
}

function publicRoomRiskPreview(rt, equity, hardFloorUsd, stopPrice, riskFraction) {
  const q = normalizeQuote(rt && rt.last_quote, Date.now());
  const price = q ? q.mid : null;
  const hardFloor = hardFloorUsd !== null && hardFloorUsd !== undefined && Number.isFinite(Number(hardFloorUsd)) ? Number(hardFloorUsd) : null;
  const room = equity !== null && hardFloor !== null ? round2(Math.max(0, equity - hardFloor)) : null;
  const frac = Risk.clampRiskFraction(riskFraction !== undefined && riskFraction !== null ? riskFraction : Risk.RISK_FRACTION_DEFAULT);
  const riskBudget = room !== null && room > 0 ? round2(room * frac) : 0;
  const out = {
    rule: 'room = equity - Vest max_drawdown_limit (hard floor); risk_fraction = brain choice clamped 0.1 to 1.0 (default 0.5); risk_usd = risk_fraction x room; never risk more than the room; if room <= 0 no new trade; lots = floor(risk_usd / stop distance in points) to 0.0001 lot (1 lot = $1 per point); order value = lots x price; margin = order value / 50x leverage; Vest percent slider = order value / (50 x equity) x 100; below minimum lot or risk at stop > room = skip',
    size_rule: 'room_fraction',
    fixed_risk_usd: null,
    risk_fraction: frac,
    risk_fraction_default: Risk.RISK_FRACTION_DEFAULT,
    risk_fraction_min: Risk.RISK_FRACTION_MIN,
    risk_fraction_max: Risk.RISK_FRACTION_MAX,
    risk_budget_usd: riskBudget,
    risk_usd: null,
    confidence_reason: 'risk_fraction ' + frac + ' of room $' + (room !== null ? room.toFixed(2) : 'unknown') + ' = $' + riskBudget.toFixed(2),
    power_percent: null,
    leverage: Risk.LIVE_SIZE_LEVERAGE,
    order_multiplier: null,
    equity_usd: equity !== null ? round2(equity) : null,
    floor_equity_usd: hardFloor !== null ? round2(hardFloor) : null,
    hard_floor_equity_usd: hardFloor !== null ? round2(hardFloor) : null,
    room_guard_floor_usd: hardFloor !== null ? round2(hardFloor) : null,
    room_usd: room,
    price: price !== null ? round6(price) : null,
    stop_reference: null,
    stop_distance_points: null,
    lots: null,
    order_value_usd: null,
    margin_usd: null,
    risk_at_stop_usd: null,
    slider_percent: null,
    slider_step_percent: Risk.SLIDER_STEP_PERCENT,
    slider_min_percent: Risk.SLIDER_MIN_PERCENT,
    room_left_usd: null,
  };
  if (room === null || !(room > 0)) { out.note = 'no room to the Vest hard floor (equity - floor <= 0); no new trade'; return out; }
  if (!(price > 0) || !(stopPrice > 0)) return out;
  const sz = Risk.sizeFixedRisk({ riskUsd: riskBudget, entryPrice: price, stopPrice, equity, roomUsd: room });
  out.stop_reference = round6(stopPrice);
  out.stop_distance_points = sz.stopDistancePoints;
  out.lots = sz.ok ? sz.lots : null;
  out.order_value_usd = sz.ok ? sz.orderValueUsd : null;
  out.margin_usd = sz.ok ? sz.marginUsd : null;
  out.risk_at_stop_usd = sz.ok ? sz.riskAtStopUsd : null;
  out.risk_usd = sz.ok ? sz.riskAtStopUsd : null;
  out.slider_percent = sz.ok ? sz.sliderPercent : null;
  out.room_left_usd = sz.ok ? sz.roomLeftAfterStopUsd : null;
  if (!sz.ok) out.note = sz.reason;
  return out;
}

function publicSizingPreview(rt, equity, floor, stopPrice) {
  const q = normalizeQuote(rt && rt.last_quote, Date.now());
  const price = q ? q.mid : null;
  const out = {
    rule: 'base order value = 20% x 50 x equity (10x equity); lots = floor(base order value / price); if lots x stop distance > room (equity - floor), lots = floor(room / stop distance); round DOWN, never send if risk at stop > room',
    power_percent: Risk.LIVE_SIZE_POWER_PERCENT,
    leverage: Risk.LIVE_SIZE_LEVERAGE,
    order_multiplier: Risk.LIVE_SIZE_ORDER_MULTIPLIER,
    equity_usd: equity !== null ? round2(equity) : null,
    floor_equity_usd: floor !== null ? round2(floor) : null,
    room_usd: equity !== null && floor !== null ? round2(Math.max(0, equity - floor)) : null,
    price: price !== null ? round6(price) : null,
    base_order_value_usd: null,
    base_lots: null,
    base_risk_at_stop_usd: null,
    stop_reference: null,
    stop_distance_points: null,
    stop_adjusted_lots: null,
    stop_adjusted: null,
    order_value_usd: null,
    margin_usd: null,
    risk_at_stop_usd: null,
  };
  if (!(equity > 0) || !(price > 0)) return out;
  out.base_order_value_usd = round2(equity * Risk.LIVE_SIZE_ORDER_MULTIPLIER);
  out.base_lots = Risk.floorToStep(out.base_order_value_usd / price, Risk.LOT_STEP);
  if (stopPrice > 0) {
    const sz = Risk.sizeLiveOrder({ equity, floorEquity: floor, entryPrice: price, stopPrice });
    out.stop_reference = round6(stopPrice);
    out.stop_distance_points = sz.stopDistancePoints;
    out.stop_adjusted_lots = sz.ok ? sz.lots : null;
    out.stop_adjusted = sz.ok ? sz.stopAdjusted : null;
    out.base_risk_at_stop_usd = sz.baseRiskAtStopUsd;
    out.order_value_usd = sz.ok ? sz.orderValueUsd : null;
    out.margin_usd = sz.ok ? sz.marginUsd : null;
    out.risk_at_stop_usd = sz.ok ? sz.riskAtStopUsd : null;
    if (!sz.ok) out.note = sz.reason;
  }
  return out;
}

async function setPaperCallLive(paperId, liveObj, accountNumber) {
  if (!paperId) return null;
  try {
    const calls = await readPaperCalls(DATA_ROOT);
    const idx = calls.findIndex((c) => c && (c.paper_id === paperId || c.alert_id === paperId));
    if (idx < 0) return null;
    const base = calls[idx];
    const acct = String(accountNumber || Risk.ACCOUNT_NUMBER);
    if (acct === LIVEA_NUMBER) {
      const byAcct = Object.assign({}, base.live_accounts && typeof base.live_accounts === 'object' ? base.live_accounts : {});
      byAcct[LIVEA_NUMBER] = Object.assign({}, byAcct[LIVEA_NUMBER] && typeof byAcct[LIVEA_NUMBER] === 'object' ? byAcct[LIVEA_NUMBER] : {}, liveObj || {}, { account_number: LIVEA_NUMBER, account_id: LIVEA_ID });
      const updatedA = { ...base, live_accounts: byAcct, updated_at: nowIso() };
      await appendPaperCall(DATA_ROOT, updatedA);
      return updatedA;
    }
    const updated = { ...base, live: Object.assign({}, base.live && typeof base.live === 'object' ? base.live : {}, liveObj || {}, { account_number: Risk.ACCOUNT_NUMBER, account_id: Risk.ACCOUNT_ID }), updated_at: nowIso() };
    await appendPaperCall(DATA_ROOT, updated);
    return updated;
  } catch (err) {
    log('paper call live tag update error', (err && err.message) || err);
    return null;
  }
}

async function appendLiveSkipRecord(rt, call, inst, reason, nowMs) {
  const rec = {
    event: 'live_skip',
    at: nowIso(),
    at_ms: nowMs,
    paper_call_id: call && call.paper_id ? call.paper_id : null,
    alert_id: call && call.alert_id ? call.alert_id : null,
    account_number: Risk.ACCOUNT_NUMBER,
    instrument: inst ? inst.id : null,
    symbol: inst ? inst.data_symbol : Risk.SYMBOL,
    side: call && call.side ? call.side : null,
    reason: clipped(reason || 'live skipped; paper call still recorded', 300),
    note: 'Paper call recorded; live order skipped. Paper calls continue for learning.',
  };
  try { await appendJsonLine(EXECUTIONS_FILE, rec); } catch (err) { log('live skip log error', (err && err.message) || err); }
  if (call && call.paper_id) await setPaperCallLive(call.paper_id, { status: 'skipped', account_number: Risk.ACCOUNT_NUMBER, reason: rec.reason, skipped_at: rec.at, paper_call_id: call.paper_id });
  log(`live skip (${rec.paper_call_id || '—'}): ${rec.reason}`);
  return rec;
}

/* Paper calls store decision_action 'take' for a 5m trade (makePaperCall turns
 * 'trade' into 'take'); the ticket picker emits 'trade'. Accept both take
 * values and reject only skip / other non-trade actions. */
const LIVE_TAKE_ACTIONS = new Set(['take', 'trade']);
function isLiveTakeAction(action) {
  return LIVE_TAKE_ACTIONS.has(action);
}

async function maybeCreateLiveIntent(call, inst, nowMs) {
  try {
    if (!call || !call.paper_id) return null;
    if (!inst || inst.id !== 'ndx' || call.instrument !== 'ndx') return null;
    if (call.loop !== '5m_eval') return null;
    if (strategyNameOfCall(call) !== PAPER_STRATEGY_FIVE_MIN) return null;
    // A 5m take never drops silently: every live block logs its reason (and
    // records an executions live_skip when the live path is armed).
    if (!isLiveTakeAction(call.decision_action) || call.paper_action !== 'take') return null;
    const rt0 = await readRuntime(DATA_ROOT);
    const blockedLiveTake = async (reason, record) => {
      const text = clipped(reason, 300);
      if (record) await appendLiveSkipRecord(rt0, call, inst, text, nowMs);
      else log(`live take blocked (${call.paper_id}): ${text}`);
      return null;
    };
    const pauseInfo = await readLive5mPauseInfo();
    if (pauseInfo.paused) return await blockedLiveTake(pauseInfo.reason, true);
    if (liveBFloor(rt0).hit) return await blockedLiveTake('drawdown floor hit: Account B' + ' needs manual re-arm', true);
    if (rt0.armed !== true) return await blockedLiveTake('live not armed');
    if (rt0.paper_mode !== false || rt0.dry_run !== false) return await blockedLiveTake('live is off (paper/dry-run mode)');
    if (rt0.live_halted === true) return await blockedLiveTake('live halted' + (rt0.live_halt_reason ? ': ' + rt0.live_halt_reason : ''), true);
    if (rt0.stop_requested === true || liveBStop(rt0).stop_requested === true) return await blockedLiveTake('live stop requested', true);
    if (rt0.live_open_trade) return await blockedLiveTake('already armed with an open position', true);
    if (rt0.live_intent && rt0.live_intent.status === 'pending' && Number(rt0.live_intent.expires_at_ms) > nowMs) return await blockedLiveTake('live order request already pending', true);
    const snap = rt0.account_snapshot || {};
    const snapFresh = isSnapshotFresh(snap, nowMs);
    if (!snapFresh) { await appendLiveSkipRecord(rt0, call, inst, (rt0.vest_logged_out === true ? 'Vest page is logged out — log in on the Vest tab; ' : '') + 'no fresh Account B' + ' Vest snapshot', nowMs); return null; }
    const acctNum = String(snap.account_number || '');
    const acctId = String(snap.account_id || '');
    if (acctNum !== Risk.ACCOUNT_NUMBER || (acctId && acctId !== Risk.ACCOUNT_ID)) {
      await appendLiveSkipRecord(rt0, call, inst, 'selected account is #' + (acctNum || '?') + ' (need Account B' + ')', nowMs);
      return null;
    }
    const entryRef = Number(call.entry !== null && call.entry !== undefined ? call.entry : call.price);
    const stop = Number(call.stop);
    const side = call.side === 'short' ? 'short' : 'long';
    // Account B target stays unchanged: entry +/- 1.5R (1.5 x stop distance).
    // The round 25 target (min 0.5R) is used by paper calls and Account A.
    const riskPointsB = Math.abs(entryRef - stop);
    const target = side === 'short'
      ? round6(entryRef - 1.5 * riskPointsB)
      : round6(entryRef + 1.5 * riskPointsB);
    if (!(entryRef > 0) || !(stop > 0) || !(target > 0)) { await appendLiveSkipRecord(rt0, call, inst, 'paper call levels missing entry/stop/target', nowMs); return null; }
    // Vest ticket TP/SL accepts only 0.25 price steps: round the levels in the
    // safe direction. Lot size comes from the 5m signal (paper call lot); there
    // is no per-trade risk cap on live order size.
    const tpsl = Risk.roundTpslLevels(side, stop, target);
    const roundedStop = tpsl.stop;
    const roundedTarget = tpsl.target;
    const equity = finiteOrNull(snap.equity);
    const startingEquity = liveStartingEquity(rt0);
    const realizedPnl = finiteOrNull(rt0.live_realized_pnl_usd) || 0;
    const openRisk = finiteOrNull(rt0.live_open_risk_usd) || 0;
    const openPositions = Math.max(0, Math.trunc(Number(snap.open_positions) || 0));
    const caps = Risk.evaluateCaps({
      accountNumber: acctNum,
      accountId: acctId,
      accountType: snap.account_type,
      equity,
      startingEquity,
      realizedPnlUsd: realizedPnl,
      liveHalted: rt0.live_halted === true,
      openPositions,
      openPosition: !!rt0.live_open_trade,
      openRiskUsd: openRisk,
      floorHit: liveBFloor(rt0).hit,
      paused: rt0.stop_requested === true || liveBStop(rt0).stop_requested === true,
      test: call.test === true,
      requireWindow: true,
      nowMs,
      dayRealizedPnlUsd: finiteOrNull(rt0.live_day_realized_pnl_usd) || 0,
    });
    if (caps.floorHit) {
      await enqueueWrite(async () => {
        const r = await readRuntime(DATA_ROOT);
        if (!liveBFloor(r).hit) floorStopLive(r, 'equity at/below floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2));
        await saveRuntime(DATA_ROOT, r);
      });
      await appendLiveSkipRecord(rt0, call, inst, 'drawdown floor hit: ' + caps.reasons.join('; '), nowMs);
      return null;
    }
    if (!caps.allowNewTrade) {
      await appendLiveSkipRecord(rt0, call, inst, 'live caps: ' + caps.reasons.join('; '), nowMs);
      return null;
    }
    // Size rule (Account B): base = 20% of 50x equity as order value, then
    // cut lots if the loss at the stop is bigger than the room to the floor.
    const sizing = Risk.sizeLiveOrder({ equity, floorEquity: Risk.LIVE_EQUITY_FLOOR_USD, entryPrice: entryRef, stopPrice: roundedStop });
    if (!sizing.ok) {
      await appendLiveSkipRecord(rt0, call, inst, 'size rule on Account B' + ': ' + (sizing.reason || 'cannot size trade'), nowMs);
      return null;
    }
    const lots = sizing.lots;
    const plannedRisk = sizing.riskAtStopUsd;
    const sizingRec = intentSizingRecord({
      lots, order_value_usd: sizing.orderValueUsd, margin_usd: sizing.marginUsd, risk_at_stop_usd: sizing.riskAtStopUsd,
      room_usd: sizing.roomUsd, room_left_usd: sizing.roomLeftAfterStopUsd, base_order_value_usd: sizing.baseOrderValueUsd,
      base_lots: sizing.baseLots, stop_distance_points: sizing.stopDistancePoints, stop_adjusted: sizing.stopAdjusted,
      drawdown_floor_usd: sizing.floorEquityUsd, equity_at_sizing_usd: sizing.equityUsd, size_power_percent: sizing.powerPercent,
      size_leverage: sizing.leverage, order_multiplier: sizing.orderMultiplier,
    });
    const intent = {
      intent_id: 'live-' + call.paper_id + '-' + nowMs.toString(36),
      status: 'pending',
      paper_call_id: call.paper_id,
      alert_id: call.alert_id || null,
      account_number: Risk.ACCOUNT_NUMBER,
      account_id: Risk.ACCOUNT_ID,
      account_type: 'Funded',
      symbol: Risk.SYMBOL,
      side: call.side === 'short' ? 'short' : 'long',
      entry_type: 'market',
      entry_ref: entryRef,
      stop,
      target,
      rounded_stop: roundedStop,
      rounded_target: roundedTarget,
      lots,
      planned_risk_usd: plannedRisk,
      ...sizingRec,
      sizing: sizingRec,
      reason: clipped(call.reason || (call.setup && call.setup.label) || '5m paper call take', 600),
      created_at: nowIso(),
      created_at_ms: nowMs,
      expires_at: new Date(nowMs + 45000).toISOString(),
      expires_at_ms: nowMs + 45000,
    };
    const saveBlock = await enqueueWrite(async () => {
      const pauseNow = await readLive5mPauseInfo();
      if (pauseNow.paused) return pauseNow.reason;
      const r = await readRuntime(DATA_ROOT);
      if (liveBFloor(r).hit) return 'drawdown floor hit';
      if (r.armed !== true) return 'live not armed';
      if (r.paper_mode !== false || r.dry_run !== false) return 'live is off (paper/dry-run mode)';
      if (r.live_halted === true) return 'live halted' + (r.live_halt_reason ? ': ' + r.live_halt_reason : '');
      if (r.stop_requested === true || liveBStop(r).stop_requested === true) return 'live stop requested';
      if (r.live_open_trade) return 'already armed with an open position';
      if (r.live_intent && r.live_intent.status === 'pending' && Number(r.live_intent.expires_at_ms) > nowMs) return 'live order request already pending';
      r.live_intent = intent;
      await saveRuntime(DATA_ROOT, r);
      return null;
    });
    if (saveBlock) return await blockedLiveTake(saveBlock, true);
    await appendJsonLine(EXECUTIONS_FILE, { event: 'live_intent_created', at: nowIso(), ...intent });
    log(`LIVE INTENT created: ${intent.intent_id} paper=${intent.paper_call_id} ${side} lots=${lots} order_value=$${sizing.orderValueUsd} margin=$${sizing.marginUsd} risk_at_stop=$${sizing.riskAtStopUsd} room=$${sizing.roomUsd} base_lots=${sizing.baseLots} stop_adjusted=${sizing.stopAdjusted} entry_ref=${entryRef} stop=${stop} target=${target} rounded_stop=${roundedStop} rounded_target=${roundedTarget}`);
    return intent;
  } catch (err) {
    log('live intent create error', (err && err.message) || err);
    return null;
  }
}

async function appendLiveSkipRecordA(rt, call, inst, reason, nowMs, extra) {
  const rec = Object.assign({
    event: 'live_skip',
    at: nowIso(),
    at_ms: nowMs,
    account_number: LIVEA_NUMBER,
    account_id: LIVEA_ID,
    paper_call_id: call && call.paper_id ? call.paper_id : null,
    alert_id: call && call.alert_id ? call.alert_id : null,
    instrument: inst ? inst.id : null,
    symbol: inst ? inst.data_symbol : Risk.SYMBOL,
    side: call && call.side ? call.side : null,
    reason: clipped(reason || 'Account A live skipped; paper call still recorded', 300),
    note: 'Account A paper call recorded; live order on Account A skipped. Account B is separate.',
  }, (extra && typeof extra === 'object') ? extra : {});
  try { await appendJsonLine(EXECUTIONS_FILE, rec); } catch (err) { log('live skip log (Account A) error', (err && err.message) || err); }
  log(`live skip [Account A] (${rec.paper_call_id || '—'}): ${rec.reason}`);
  return rec;
}

/* Account A live gate from a 5m take call: armed, flat, fresh snapshot, caps,
 * sizing budget. NDX runs while the NDX market is open; BTC-PERP runs only
 * while NDX is closed. Logs and returns null when blocked. */
async function liveATakeGate(call, inst, nowMs, ai) {
  if (!call || !call.paper_id) return null;
  if (!inst || (inst.id !== 'ndx' && inst.id !== 'btc') || call.instrument !== inst.id) return null;
  if (call.loop !== '5m_eval') return null;
  if (strategyNameOfCall(call) !== PAPER_STRATEGY_FIVE_MIN) return null;
  if (!isLiveTakeAction(call.decision_action) || call.paper_action !== 'take') return null;
  let rt0 = await readRuntime(DATA_ROOT);
  let l0 = ensureLiveA(rt0);
  if (l0.enabled !== true) return null;
    const blocked = async (reason, record) => {
    const text = clipped(reason, 300);
    if (ai && typeof ai === 'object') ai._reject_reason = text;
    if (record) {
      if (ai && typeof ai === 'object') ai._reject_logged = true;
      await appendLiveSkipRecordA(rt0, call, inst, text, nowMs, { reason_code: prefilterCodeFromGateReason(text), handled_by: (ai && ai.request_id) ? 'ai' : 'rules' });
    } else log(`live skip [Account A] (${call.paper_id}): ${text}`);
    return null;
  };
  const pauseInfo = await readLive5mPauseInfo();
  if (pauseInfo.paused) return await blocked(pauseInfo.reason, true);
  if (isGlobalStopRequested(rt0)) return await blocked('live stop requested (global stop disarms both accounts)', true);
  if (rt0.vest_logged_out === true) return await blocked('Vest page is logged out — log in on the Vest tab', true);
  const branch0 = activeBranchFor(nowMs);
  if (inst.id === 'btc' && branch0.ndx_open) {
    return await blocked('BTC branch skipped: NDX market is open (' + branch0.ndx_reason + ')', true);
  }
  if (inst.id === 'ndx' && !branch0.ndx_open) {
    return await blocked('NDX branch skipped: NDX market is closed (' + branch0.ndx_reason + ') — BTC branch active', true);
  }
  if (inst.id === 'btc' && rt0.page_instrument && rt0.page_instrument !== 'btc') {
    return await blocked('BTC branch needs the Vest tab on /trade/BTC-PERP (page reports ' + rt0.page_instrument + ')', true);
  }
  const hbAge0 = liveAHeartbeatAgeMs(rt0, nowMs);
  if (hbAge0 === null || hbAge0 > LIVEA_HEARTBEAT_LOST_MS) {
    return await blocked('Account A' + ' extension heartbeat stale (' + (hbAge0 === null ? 'no heartbeat' : Math.round(hbAge0 / 1000) + 's') + ' > ' + Math.round(LIVEA_HEARTBEAT_LOST_MS / 1000) + 's) — page unresponsive', true);
  }
  const quote0 = normalizeQuote(inst.id === 'btc' ? rt0.last_quote_btc : rt0.last_quote, nowMs);
  if (!quote0 || nowMs - quote0.at_ms > LIVEA_HEARTBEAT_LOST_MS) {
    return await blocked('no fresh ' + inst.data_symbol + ' bid/ask quote from Vest page (page unresponsive)', true);
  }
  if (inst.id === 'btc') {
    const qsym = String(quote0.data_symbol || quote0.symbol || '').toUpperCase();
    if (qsym && qsym !== 'BTC-PERP') return await blocked('BTC quote symbol mismatch (' + qsym + ')', true);
  }
  if (l0.armed !== true) {
    const re = await rearmLiveAAfterHeartbeatGap(nowMs);
    if (!re.rearmed) return await blocked('Account A' + ' live not armed', false);
    rt0 = await readRuntime(DATA_ROOT);
    l0 = ensureLiveA(rt0);
  }
  if (l0.flatten_request) return await blocked('Account A' + ' flatten request pending', true);
  if (l0.open_trade) return await blocked('Account A' + ' already has an open bot trade', true);
  if (l0.intent && l0.intent.status === 'pending' && Number(l0.intent.expires_at_ms) > nowMs) return await blocked('Account A' + ' live order request already pending', true);
  const snap = l0.account_snapshot || {};
  const snapFresh = isSnapshotFresh(snap, nowMs);
  if (!snapFresh) return await blocked((rt0.vest_logged_out === true ? 'Vest page is logged out — log in on the Vest tab; ' : '') + 'no fresh Account A' + ' Vest snapshot', true);
  if (String(snap.account_number || '') !== LIVEA_NUMBER || (snap.account_id && String(snap.account_id) !== LIVEA_ID)) {
    return await blocked('snapshot is not Account A', true);
  }
  if (snap.positions_known !== true) return await blocked('Account A' + ' position state not read yet', true);
  const entryRef = Number(call.entry !== null && call.entry !== undefined ? call.entry : call.price);
  const stop = Number(call.stop);
  const target = Number(call.target);
  if (!(entryRef > 0) || !(stop > 0) || !(target > 0)) return await blocked('paper call levels missing entry/stop/target', true);
  const side = call.side === 'short' ? 'short' : 'long';
  const openPositions = Math.max(0, Math.trunc(Number(snap.open_positions) || 0));
  const equity = finiteOrNull(snap.equity);
  const roomFloorA = liveARoomGuardFloor(l0, equity);
  const roomA = equity !== null && equity > 0 && roomFloorA !== null ? round6(Math.max(0, equity - roomFloorA)) : 0;
  if (!(roomA > 0)) {
    const floorTxt = roomFloorA !== null ? '$' + roomFloorA.toFixed(2) : 'unknown';
    const eqTxt = equity !== null ? '$' + equity.toFixed(2) : 'unknown';
    return await blocked('Account A' + ' has no room to the Vest hard floor ' + floorTxt + ' (equity ' + eqTxt + ') — no new trade', true);
  }
  const caps = Risk.evaluateCaps({
    accountNumber: LIVEA_NUMBER,
    accountId: LIVEA_ID,
    accountType: snap.account_type || 'Funded',
    equity,
    baselineEquity: finiteOrNull(l0.baseline_equity_usd),
    drawdownStopUsd: LIVEA_DRAWDOWN_STOP_USD,
    drawdownHit: false,
    floorHit: false,
    openPositions,
    openPosition: !!l0.open_trade,
    liveHalted: false,
    paused: isGlobalStopRequested(rt0),
    test: call.test === true,
    // No session gate on Account A: live 5m entries are allowed at any hour.
    // Heartbeat/quote freshness was already checked against the Account A
    // short-gap grace above; do not apply the 15s caps rule to the hidden-tab gap.
    marketFreshMs: 0,
  });
  if (!caps.allowNewTrade) return await blocked('Account A' + ' caps: ' + caps.reasons.join('; '), true);
  // Account A sizes each trade as risk_fraction of room down to Vest's hard
  // floor (max_drawdown_limit). The brain picks the fraction; default 0.5 and
  // clamp 0.1-1.0. Never more than the room.
  return { rt0, l0, snap, entryRef, stop, target, side, floorA: roomFloorA, roomFloorA, roomA, equity };
}

async function createLiveAIntentNow(call, inst, nowMs, ai) {
  try {
    const aiLevels = ai && typeof ai === 'object' ? ai : null;
    const gate = await liveATakeGate(call, inst, nowMs, aiLevels);
    if (!gate) return null;
    const rt0 = gate.rt0;
    const side = aiLevels && (aiLevels.side === 'short' || aiLevels.side === 'long') ? aiLevels.side : gate.side;
    const entryRef = aiLevels && Number(aiLevels.entry) > 0 ? Number(aiLevels.entry) : gate.entryRef;
    const stop = aiLevels && Number(aiLevels.stop) > 0 ? Number(aiLevels.stop) : gate.stop;
    const target = aiLevels && Number(aiLevels.target) > 0 ? Number(aiLevels.target) : gate.target;
    const tpsl = Risk.roundTpslLevels(side, stop, target, inst.id === 'btc' ? (inst.tick_size || 0.1) : Risk.TPSL_TICK);
    const roundedStop = tpsl.stop;
    const roundedTarget = tpsl.target;
    const equity = gate.equity;
    const roomA = gate.roomA;
    const floorA = gate.floorA;
    if (!(roomA > 0)) {
      const reason = 'Account A' + ' has no room to the Vest hard floor $' + (floorA !== null ? floorA.toFixed(2) : 'unknown') + ' — no new trade';
      if (aiLevels) { aiLevels._reject_reason = reason; aiLevels._reject_logged = true; }
      await appendLiveSkipRecordA(rt0, call, inst, reason, nowMs);
      return null;
    }
    const isBtc = inst.id === 'btc';
    if (isBtc) {
      const btcSizing = Risk.sizeBtcOrder({ equity, floorEquity: floorA, entryPrice: entryRef, stopPrice: roundedStop });
      if (!btcSizing.ok) {
        const reason = 'Account A' + ' BTC sizing [25% of 50x equity cut to room $' + roomA.toFixed(2) + ', fee 0.0001/side, room guard: skip]: ' + (btcSizing.reason || 'cannot size trade');
        if (aiLevels) { aiLevels._reject_reason = reason; aiLevels._reject_logged = true; }
        await appendLiveSkipRecordA(rt0, call, inst, reason, nowMs);
        return null;
      }
      const sizingRec = intentSizingRecord({
        lots: btcSizing.lots, order_value_usd: btcSizing.orderValueUsd, margin_usd: btcSizing.marginUsd, risk_at_stop_usd: btcSizing.riskAtStopUsd,
        risk_fraction: null, risk_fraction_reason: null, risk_budget_usd: null,
        risk_multiplier: null, fixed_risk_usd: null, confidence_reason: null,
        room_usd: btcSizing.roomUsd, room_left_usd: btcSizing.roomLeftAfterStopUsd, base_order_value_usd: btcSizing.baseOrderValueUsd,
        base_lots: btcSizing.baseLots, stop_distance_points: btcSizing.stopDistancePoints, stop_adjusted: btcSizing.stopAdjusted,
        drawdown_floor_usd: floorA, hard_floor_equity_usd: floorA, equity_at_sizing_usd: equity,
        size_power_percent: btcSizing.powerPercent, size_leverage: btcSizing.leverage, order_multiplier: btcSizing.orderMultiplier,
        size_rule: 'btc_power_25_percent_room_cut', size_method: btcSizing.sizeMethod,
        instrument: 'btc', symbol: 'BTC-PERP', taker_fee_rate: btcSizing.takerFeeRate, leverage: btcSizing.leverage,
        fees_entry_usd: btcSizing.feesEntryUsd, fees_exit_est_usd: btcSizing.feesExitEstUsd, fees_round_trip_usd: btcSizing.feesRoundTripUsd,
        lot_value_usd: btcSizing.lotValueUsd, contract_size: btcSizing.contractSize, point_value_per_lot: inst.point_value_per_lot || 1,
        risk_at_stop_ex_fees_usd: btcSizing.riskAtStopExFeesUsd,
      });
      const expiresMs = nowMs + (aiLevels ? 60000 : 45000);
      const intent = {
        intent_id: 'liveA-' + call.paper_id + '-' + nowMs.toString(36),
        status: 'pending', paper_call_id: call.paper_id, alert_id: call.alert_id || null,
        account_number: LIVEA_NUMBER, account_id: LIVEA_ID, account_type: 'Funded',
        instrument: 'btc', symbol: inst.data_symbol, display_symbol: inst.display_symbol,
        taker_fee_rate: inst.taker_fee_rate || Risk.BTC_TAKER_FEE_RATE, leverage: inst.leverage || 50, contract_size: inst.contract_size || 1,
        side, entry_type: 'market', entry_ref: entryRef, stop, target, rounded_stop: roundedStop, rounded_target: roundedTarget,
        lots: btcSizing.lots, planned_risk_usd: btcSizing.riskAtStopUsd,
        ...sizingRec, sizing: sizingRec,
        ai_confirmed: !!aiLevels, ai_request_id: aiLevels ? aiLevels.request_id || null : null,
        ai_entry: aiLevels ? {
          request_id: aiLevels.request_id || null, confirmed_at: nowIso(), side, entry: entryRef, stop: roundedStop, target: roundedTarget,
          risk_fraction: null, room_usd: roomA, risk_budget_usd: null, hard_floor_usd: floorA,
          reason: aiLevels.reason || null, max_drift_r: AI_ENTRY_MAX_DRIFT_R,
          duration_ms: aiLevels.duration_ms !== undefined ? aiLevels.duration_ms : null,
        } : null,
        reason: clipped(aiLevels && aiLevels.reason ? ('AI take [' + (aiLevels.request_id || '') + ']: ' + aiLevels.reason) : (call.reason || (call.setup && call.setup.label) || '5m BTC paper call take'), 600),
        created_at: nowIso(), created_at_ms: nowMs, expires_at: new Date(expiresMs).toISOString(), expires_at_ms: expiresMs,
      };
      const saveBlockBtc = await enqueueWrite(async () => {
        const pauseNow = await readLive5mPauseInfo();
        if (pauseNow.paused) return pauseNow.reason;
        const r = await readRuntime(DATA_ROOT);
        const l = ensureLiveA(r);
        if (l.enabled !== true) return 'Account A' + ' live not enabled';
        if (l.armed !== true) return 'Account A' + ' not armed';
        if (isGlobalStopRequested(r)) return 'live stop requested';
        if (l.flatten_request) return 'Account A' + ' flatten request pending';
        if (l.open_trade) return 'Account A' + ' already has an open bot trade';
        if (l.intent && l.intent.status === 'pending' && Number(l.intent.expires_at_ms) > nowMs) return 'Account A' + ' live order request already pending';
        l.intent = intent;
        await saveRuntime(DATA_ROOT, r);
        return null;
      });
      if (saveBlockBtc) {
        if (aiLevels) { aiLevels._reject_reason = saveBlockBtc; aiLevels._reject_logged = true; }
        await appendLiveSkipRecordA(rt0, call, inst, saveBlockBtc, nowMs);
        return null;
      }
      await appendJsonLine(EXECUTIONS_FILE, { event: 'live_intent_created', at: nowIso(), ...intent });
      log(`LIVE INTENT created [Account A] [BTC-PERP]: ${intent.intent_id} paper=${intent.paper_call_id} ${side} rule=btc_power_25_percent_room_cut room=$${roomA.toFixed(2)} hard_floor=$${floorA.toFixed(2)} lots=${btcSizing.lots} stop_dist=${btcSizing.stopDistancePoints}pts risk_at_stop=$${btcSizing.riskAtStopUsd} (incl fees $${btcSizing.feesRoundTripUsd}) order_value=$${btcSizing.orderValueUsd} margin=$${btcSizing.marginUsd} lot_value=$${btcSizing.lotValueUsd} fees_entry=$${btcSizing.feesEntryUsd} fees_exit_est=$${btcSizing.feesExitEstUsd} entry_ref=${entryRef} stop=${stop} target=${target} rounded_stop=${roundedStop} rounded_target=${roundedTarget}${intent.ai_confirmed ? ' AI_CONFIRMED request=' + (intent.ai_request_id || '') : ''}`);
      return intent;
    }
    const hasFraction = aiLevels && aiLevels.risk_fraction !== undefined && aiLevels.risk_fraction !== null;
    const riskFraction = Risk.clampRiskFraction(hasFraction ? aiLevels.risk_fraction : Risk.RISK_FRACTION_DEFAULT);
    const riskBudget = round6(roomA * riskFraction);
    const riskFractionReason = 'risk_fraction ' + riskFraction + ' of room $' + roomA.toFixed(2) + ' = $' + riskBudget.toFixed(2) + ' (equity $' + equity.toFixed(2) + ' - Vest hard floor $' + floorA.toFixed(2) + ')';
    const sizing = Risk.sizeFixedRisk({ riskUsd: riskBudget, entryPrice: entryRef, stopPrice: roundedStop, equity, roomUsd: roomA });
    if (!sizing.ok) {
      const guard = /room/i.test(String(sizing.reason || '')) ? 'room guard: skip (risk is not cut down)' : 'size below minimum lot: skip';
      const reason = 'Account A' + ' room-fraction sizing [risk_fraction ' + riskFraction + ' x room $' + roomA.toFixed(2) + ' = $' + riskBudget.toFixed(2) + ', ' + guard + ']: ' + (sizing.reason || 'cannot size trade') + '; ' + riskFractionReason;
      if (aiLevels) { aiLevels._reject_reason = reason; aiLevels._reject_logged = true; }
      await appendLiveSkipRecordA(rt0, call, inst, reason, nowMs);
      return null;
    }
    const lots = sizing.lots;
    const plannedRisk = sizing.riskAtStopUsd;
    const sizingRec = intentSizingRecord({
      lots, order_value_usd: sizing.orderValueUsd, margin_usd: sizing.marginUsd, risk_at_stop_usd: sizing.riskAtStopUsd,
      risk_fraction: riskFraction, risk_fraction_reason: riskFractionReason, risk_budget_usd: riskBudget,
      risk_multiplier: null, fixed_risk_usd: null, confidence_reason: null,
      room_usd: sizing.roomUsd, room_left_usd: sizing.roomLeftAfterStopUsd, stop_distance_points: sizing.stopDistancePoints,
      drawdown_floor_usd: floorA, hard_floor_equity_usd: floorA, equity_at_sizing_usd: equity, size_power_percent: null,
      size_leverage: sizing.leverage, order_multiplier: null, size_rule: 'room_fraction',
      size_method: sizing.sizeMethod, slider_percent: sizing.sliderPercent,
      slider_step_percent: sizing.sliderStepPercent, slider_min_percent: sizing.sliderMinPercent,
      instrument: 'ndx', symbol: Risk.SYMBOL,
    });
    const expiresMs = nowMs + (aiLevels ? 60000 : 45000);
    const intent = {
      intent_id: 'liveA-' + call.paper_id + '-' + nowMs.toString(36),
      status: 'pending',
      paper_call_id: call.paper_id,
      alert_id: call.alert_id || null,
      account_number: LIVEA_NUMBER,
      account_id: LIVEA_ID,
      account_type: 'Funded',
      instrument: 'ndx',
      symbol: Risk.SYMBOL,
      display_symbol: 'NAS100-PERP',
      side,
      entry_type: 'market',
      entry_ref: entryRef,
      stop,
      target,
      rounded_stop: roundedStop,
      rounded_target: roundedTarget,
      lots,
      planned_risk_usd: plannedRisk,
      ...sizingRec,
      sizing: sizingRec,
      ai_confirmed: !!aiLevels,
      ai_request_id: aiLevels ? aiLevels.request_id || null : null,
      ai_entry: aiLevels ? {
        request_id: aiLevels.request_id || null,
        confirmed_at: nowIso(),
        side, entry: entryRef, stop: roundedStop, target: roundedTarget,
        risk_fraction: riskFraction,
        room_usd: roomA,
        risk_budget_usd: riskBudget,
        hard_floor_usd: floorA,
        reason: aiLevels.reason || null,
        max_drift_r: AI_ENTRY_MAX_DRIFT_R,
        duration_ms: aiLevels.duration_ms !== undefined ? aiLevels.duration_ms : null,
      } : null,
      reason: clipped(aiLevels && aiLevels.reason ? ('AI take [' + (aiLevels.request_id || '') + ']: ' + aiLevels.reason) : (call.reason || (call.setup && call.setup.label) || '5m paper call take'), 600),
      created_at: nowIso(),
      created_at_ms: nowMs,
      expires_at: new Date(expiresMs).toISOString(),
      expires_at_ms: expiresMs,
    };
    const saveBlock = await enqueueWrite(async () => {
      const pauseNow = await readLive5mPauseInfo();
      if (pauseNow.paused) return pauseNow.reason;
      const r = await readRuntime(DATA_ROOT);
      const l = ensureLiveA(r);
      if (l.enabled !== true) return 'Account A' + ' live not enabled';
      if (l.armed !== true) return 'Account A' + ' not armed';
      if (isGlobalStopRequested(r)) return 'live stop requested';
      if (l.flatten_request) return 'Account A' + ' flatten request pending';
      if (l.open_trade) return 'Account A' + ' already has an open bot trade';
      if (l.intent && l.intent.status === 'pending' && Number(l.intent.expires_at_ms) > nowMs) return 'Account A' + ' live order request already pending';
      l.intent = intent;
      await saveRuntime(DATA_ROOT, r);
      return null;
    });
    if (saveBlock) {
      if (aiLevels) { aiLevels._reject_reason = saveBlock; aiLevels._reject_logged = true; }
      await appendLiveSkipRecordA(rt0, call, inst, saveBlock, nowMs);
      return null;
    }
    await appendJsonLine(EXECUTIONS_FILE, { event: 'live_intent_created', at: nowIso(), ...intent });
    log(`LIVE INTENT created [Account A]: ${intent.intent_id} paper=${intent.paper_call_id} ${side} rule=room_fraction risk_fraction=${riskFraction} room=$${roomA.toFixed(2)} hard_floor=$${floorA.toFixed(2)} risk_budget=$${riskBudget} lots=${lots} stop_dist=${sizing.stopDistancePoints}pts risk_at_stop=$${sizing.riskAtStopUsd} order_value=$${sizing.orderValueUsd} margin=$${sizing.marginUsd} slider=${sizing.sliderPercent}%@${sizing.leverage}x entry_ref=${entryRef} stop=${stop} target=${target} rounded_stop=${roundedStop} rounded_target=${roundedTarget} size=${JSON.stringify(riskFractionReason)}${intent.ai_confirmed ? ' AI_CONFIRMED request=' + (intent.ai_request_id || '') : ''}`);
    return intent;
  } catch (err) {
    log('Account A live intent create error', (err && err.message) || err);
    return null;
  }
}

/* Fixed pre-filter before the AI (2026-12-26): clear rejects are answered by
 * rules and never reach the brain. Order: logged out, branch closed, already
 * in a live position, no setup levels, target below the minimum R (cheap
 * checks, no market calls), then fresh candles, then room/sizing, then the
 * Account A live gate (armed, heartbeat, quote, snapshot, caps; it logs its
 * own live_skip) mapped to a reason code. */
async function runEntryPrefilterA(call, inst, nowMs, rt0, l0) {
  const C = ENTRY_PREFILTER_CODES;
  const snap = l0.account_snapshot || {};
  const equity = finiteOrNull(snap.equity);
  const floorA = liveARoomGuardFloor(l0, equity);
  const roomA = equity !== null && equity > 0 && floorA !== null ? round6(Math.max(0, equity - floorA)) : 0;
  const branch = activeBranchFor(nowMs);
  let branchBlockedReason = null;
  if (inst.id === 'btc' && branch.ndx_open) branchBlockedReason = 'BTC branch skipped: NDX market is open (' + branch.ndx_reason + ')';
  if (inst.id === 'ndx' && !branch.ndx_open) branchBlockedReason = 'NDX branch skipped: NDX market is closed (' + branch.ndx_reason + ') — BTC branch active';
  const openTrade = l0.open_trade || null;
  const acctOpen = snap.positions_known === true ? Math.max(0, Math.trunc(Number(snap.open_positions) || 0)) : 0;
  // Current price for the level trigger gate: fresh quote mid when available,
  // else the setup entry (evaluateEntryPrefilter falls back to call.entry).
  const gateQ = freshQuoteMid(inst.id === 'btc' ? rt0.last_quote_btc : rt0.last_quote, nowMs);
  const baseInput = {
    call, inst, nowMs, vestLoggedOut: rt0.vest_logged_out === true, enabled: l0.enabled === true,
    branchBlockedReason, openTrade, accountOpenPositions: acctOpen, equity, floorUsd: floorA, roomUsd: roomA,
    minTargetR: PREFILTER_MIN_TARGET_R, price: gateQ !== null ? gateQ : null,
  };
  // Phase A: cheap clear rejects (no candle data needed).
  const preA = evaluateEntryPrefilter(Object.assign({}, baseInput, { candles: null, skipCandleCheck: true }));
  if (!preA.allow) {
    const counted = preA.reason_code !== C.DISABLED;
    return { allow: false, handled_by: 'rules', reason_code: preA.reason_code, reason: preA.reason, counted, gate_logged: false };
  }
  // Phase B: fresh candle data for every timeframe the brain prompt needs.
  const sym = inst.data_symbol || Risk.SYMBOL;
  const safeFetch = (o) => fetchKlines(o).catch((e) => ({ ok: false, error: String((e && e.message) || e), bars: [] }));
  const [r1, r5, r15, r1h, r4hRaw] = await Promise.all([
    safeFetch({ interval: '1m', limit: 120, symbol: sym }),
    safeFetch({ interval: '5m', limit: 120, symbol: sym }),
    safeFetch({ interval: '15m', limit: 120, symbol: sym }),
    safeFetch({ interval: '1h', limit: 120, symbol: sym }),
    safeFetch({ interval: '4h', limit: 120, symbol: sym }),
  ]);
  let r4h = r4hRaw;
  if (!r4h || !r4h.ok || !r4h.bars || !r4h.bars.length) r4h = await safeFetch({ interval: '240m', limit: 120, symbol: sym });
  const candles = { '1m': r1, '5m': r5, '15m': r15, '1h': r1h, '4h': r4h };
  const cs = staleOrMissingCandles({ candles, nowMs, barCloseAt: call.bar_close_at });
  if (cs.stale) return { allow: false, handled_by: 'rules', reason_code: cs.reason_code || C.STALE_OR_MISSING_CANDLES, reason: cs.reason, counted: true, gate_logged: false };
  // Phase C: Account A live gate (armed, pending intent, heartbeat, quote, snapshot, caps).
  const cap = {};
  const gate = await liveATakeGate(call, inst, Date.now(), cap);
  if (!gate) {
    const reason = cap._reject_reason || 'Account A live gate rejected the setup';
    return { allow: false, handled_by: 'rules', reason_code: prefilterCodeFromGateReason(reason), reason, counted: true, gate_logged: cap._reject_logged === true };
  }
  return { allow: true, handled_by: 'ai', gate, candles, pre: preA, rt0: gate.rt0 };
}

/* Decision memory file (data/decision-memory.json): brain entry skips
 * so the same setup is not sent to the brain again for 10 min (5 min scalps). */
async function readDecisionMemory() {
  try { return normalizeDecisionMemory(JSON.parse(await fs.readFile(DECISION_MEMORY_PATH, 'utf8'))); } catch (err) { return emptyDecisionMemory(); }
}
async function saveDecisionMemory(mem) {
  const m = normalizeDecisionMemory(mem);
  m.updated_at = nowIso();
  await atomicWriteJson(DECISION_MEMORY_PATH, m);
  return m;
}
function callSetupInfo(call) {
  const a = call && call.alert && typeof call.alert === 'object' ? call.alert : {};
  const level = finiteOrNull(a.level_price !== undefined ? a.level_price : (call && call.level_price));
  return {
    setupType: a.level_type || (call && call.setup_type) || null,
    level,
    levelLabel: a.level_label || null,
    plannedR: call && finiteOrNull(call.planned_r) !== null ? Number(call.planned_r) : null,
  };
}

/* Store a brain entry skip in decision memory (level, setup type, side, time).
 * The same setup is suppressed for 10 minutes (5 minutes for scalps). */
async function rememberSkippedSetup(call, inst, decision, nowMs) {
  try {
    const info = callSetupInfo(call);
    const instrument = (inst && inst.id) || (call && call.instrument) || null;
    const mem = await readDecisionMemory();
    const rec = recordSkippedSetup(mem, {
      atMs: nowMs, instrument, side: call && call.side, setupType: info.setupType, level: info.level,
      levelLabel: info.levelLabel, paperCallId: call && call.paper_id, plannedR: info.plannedR,
      reason: decision && decision.reason, requestId: decision && decision.request_id,
    });
    if (!rec) return null;
    await saveDecisionMemory(mem);
    const ttlMin = Math.round(rec.ttl_ms / 60000);
    await appendJsonLine(EXECUTIONS_FILE, {
      event: 'decision_memory_saved', at: new Date(nowMs).toISOString(), at_ms: nowMs, account_number: LIVEA_NUMBER,
      instrument: rec.instrument, side: rec.side, setup_type: rec.setup_type, level: rec.level, level_label: rec.level_label,
      is_scalp: rec.is_scalp, ttl_ms: rec.ttl_ms, expires_at: new Date(rec.expires_at_ms).toISOString(),
      skipped_at: rec.skipped_at, paper_call_id: rec.paper_call_id, planned_r: rec.planned_r, reason_code: 'ai_skip',
    });
    log(`DECISION MEMORY saved [Account A] ${rec.paper_call_id}: brain skip ${rec.side} ${rec.setup_type} @ ${rec.level} — same setup held back for ${ttlMin} min (${rec.is_scalp ? 'scalp' : 'setup'})`);
    return rec;
  } catch (err) {
    log('decision memory save error', (err && err.message) || err);
    return null;
  }
}

/* Account A live intent from a 5m take call. When settings.ai_entry_filter
 * is ON the fixed pre-filter answers clear rejects by rules (never reaching
 * the brain) and only close calls become AI requests. No live intent/order is
 * created until the Freebuff chat brain answers "take". Paper calls always
 * keep logging the rules-only baseline. */
async function maybeCreateLiveAIntent(call, inst, nowMs) {
  try {
    if (!call || !call.paper_id) return null;
    if (!inst || (inst.id !== 'ndx' && inst.id !== 'btc') || call.instrument !== inst.id) return null;
    if (inst.id === 'btc' && activeBranchFor(nowMs).ndx_open) return null;
    if (call.loop !== '5m_eval') return null;
    if (strategyNameOfCall(call) !== PAPER_STRATEGY_FIVE_MIN) return null;
    const settings = sanitizeSettings(await readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS));
    const isTake = isLiveTakeAction(call.decision_action) && call.paper_action === 'take';
    if (settings.ai_entry_filter !== true) {
      if (!isTake) return null;
      return await createLiveAIntentNow(call, inst, nowMs, null);
    }
    const rt0 = await readRuntime(DATA_ROOT);
    const l0 = ensureLiveA(rt0);
    if (l0.enabled !== true) return null;
    if (!isTake) {
      // Rules handled this 5m evaluation: no setup. No brain request.
      const noSetup = call.decision_action !== 'take';
      await recordRulesHandled({
        call, inst, nowMs,
        reasonCode: noSetup ? ENTRY_PREFILTER_CODES.NO_SETUP : ENTRY_PREFILTER_CODES.PAPER_SKIP,
        reason: clipped(call.reason || (noSetup ? 'no setup on closed 5m bar' : 'paper call skipped'), 300),
        liveSkip: false,
      });
      return null;
    }
    const pre = await runEntryPrefilterA(call, inst, nowMs, rt0, l0);
    if (!pre.allow) {
      if (pre.counted !== false) {
        await recordRulesHandled({ call, inst, nowMs, reasonCode: pre.reason_code, reason: pre.reason, liveSkip: pre.gate_logged !== true });
      }
      return null;
    }
    // Decision memory: the brain already skipped this same setup (level + setup
    // type + side) inside its hold window — do not send it to the brain again.
    const setupInfo = callSetupInfo(call);
    const dm = await readDecisionMemory();
    const sup = findSuppressedSetup(dm, { nowMs, instrument: inst.id, side: call.side, setupType: setupInfo.setupType, level: setupInfo.level });
    if (sup.hit) {
      const ttlMin = Math.round(Number(sup.entry.ttl_ms) / 60000);
      const reason = 'decision memory: same setup (side ' + call.side + ', ' + (setupInfo.setupType || 'setup') + ' at ' + setupInfo.level + ') skipped by the brain ' + sup.held_min + ' min ago — held ' + sup.held_min + ' of ' + ttlMin + ' min, ' + sup.remaining_min + ' min left; not sent to the brain again';
      await recordRulesHandled({ call, inst, nowMs, reasonCode: ENTRY_PREFILTER_CODES.DECISION_MEMORY, reason, liveSkip: false });
      try {
        await appendJsonLine(EXECUTIONS_FILE, {
          event: 'decision_memory_suppressed', at: new Date(nowMs).toISOString(), at_ms: nowMs, account_number: LIVEA_NUMBER,
          instrument: inst.id, paper_call_id: call.paper_id || null, side: call.side, setup_type: setupInfo.setupType, level: setupInfo.level,
          skipped_at: sup.entry.skipped_at, held_ms: sup.held_ms, held_min: sup.held_min, ttl_ms: sup.entry.ttl_ms,
          remaining_ms: sup.remaining_ms, remaining_min: sup.remaining_min, reason_code: ENTRY_PREFILTER_CODES.DECISION_MEMORY, handled_by: 'rules', reason,
        });
      } catch (err) { log('decision memory log error', (err && err.message) || err); }
      log(`DECISION MEMORY suppress [Account A] ${call.paper_id}: same setup ${call.side} ${setupInfo.setupType || 'setup'} @ ${setupInfo.level} was skipped ${sup.held_min} min ago (held ${sup.held_min}/${ttlMin} min, ${sup.remaining_min} min left) — brain not called`);
      return null;
    }
    await startAiEntryRequest(call, inst, nowMs, settings, pre);
    return null;
  } catch (err) {
    log('Account A live intent create error', (err && err.message) || err);
    return null;
  }
}

/*
 * Sim route on Vest Account B (2026-12-26): every 5m paper TAKE becomes a real
 * Vest ticket on Account B only (entry + SL + TP at entry), sized to fit the
 * room above $990 (Vest max_drawdown_limit) with fees and a 2-point slippage
 * buffer. No AI filter. Account A is never touched here. All gates run inside
 * one runtime transaction so a concurrent heartbeat save is not overwritten.
 */
async function maybeCreateSimBIntent(call, inst, nowMs) {
  try {
    if (!call || !call.paper_id) return null;
    if (!inst || (inst.id !== 'ndx' && inst.id !== 'btc') || call.instrument !== inst.id) return null;
    if (call.loop !== '5m_eval') return null;
    if (strategyNameOfCall(call) !== PAPER_STRATEGY_FIVE_MIN) return null;
    if (call.paper_action !== 'take') return null;
    const pre = await readRuntime(DATA_ROOT);
    const preS = pre && pre.simB && typeof pre.simB === 'object' ? pre.simB : null;
    if (!preS || preS.enabled !== true || preS.armed !== true) return null;
    if (live5mPauseInfoSync().paused) return null;
    const side = call.side === 'short' ? 'short' : 'long';
    const entryRef = finiteOrNull(call.entry);
    const rawStop = finiteOrNull(call.stop);
    const rawTarget = finiteOrNull(call.target);
    const isBtc = inst.id === 'btc';
    const tick = isBtc ? (inst.tick_size || Risk.BTC_TICK) : Risk.TPSL_TICK;
    const outcome = await enqueueWrite(async () => {
      const rt = await readRuntime(DATA_ROOT);
      const s = ensureSimB(rt);
      if (s.enabled !== true || s.armed !== true) return { skip: 'simB not armed', quiet: true };
      const skipIt = async (reason) => {
        const key = String(call.paper_id) + ':' + reason;
        if (s.last_skip !== key) {
          s.last_skip = key;
          await saveRuntime(DATA_ROOT, rt);
          await appendJsonLine(EXECUTIONS_FILE, { event: 'simB_skip', at: nowIso(), route: SIMB_ROUTE, simB: true, account_number: SIMB_NUMBER, paper_call_id: call.paper_id || null, instrument: inst.id, reason });
          log(`SIM B skip [Account B]: ${reason}`);
        }
        return { skip: reason };
      };
      if (isGlobalStopRequested(rt)) return await skipIt('global stop requested');
      if (rt.vest_logged_out === true) return await skipIt('Vest tab is logged out');
      if (!simBHeartbeatRecent(rt, nowMs)) return await skipIt('extension heartbeat missing or stale');
      const branch = activeBranchFor(nowMs);
      if (branch.active_instrument !== inst.id) return await skipIt(inst.id + ' branch is not the active branch (' + branch.active_instrument + ' is active)');
      if (String(rt.page_instrument || '') !== inst.id) return await skipIt('extension page is on ' + (rt.page_instrument || 'unknown') + ', not ' + inst.id);
      const snap = rt.account_snapshot || {};
      if (!isSnapshotFresh(snap, nowMs) || String(snap.account_number || '') !== SIMB_NUMBER) return await skipIt('no fresh Account B' + ' snapshot');
      if (s.floor_hit === true) return await skipIt('sim floor hit: ' + (s.floor_hit_reason || 'floor $' + simBFloor(rt).toFixed(2)));
      const equity = finiteOrNull(snap.equity);
      const floor = simBFloor(rt);
      const room = equity !== null && equity > 0 ? round6(equity - floor) : null;
      if (room === null || !(room > 0)) return await skipIt('no room: equity ' + (equity !== null ? '$' + equity.toFixed(2) : 'unknown') + ' at/below floor $' + floor.toFixed(2));
      if (rt.live_open_trade || s.open_trade) return await skipIt('a trade is already open');
      if (rt.live_intent && rt.live_intent.status === 'pending' && Number(rt.live_intent.expires_at_ms) > nowMs) return await skipIt('Account B' + ' live intent already pending');
      if (rt.live_pending_exit) return await skipIt('exit readback pending');
      if (rt.live_flatten_request || s.flatten_request) return await skipIt('flatten request pending');
      const acctOpen = snap.positions_known === true ? Math.max(0, Math.trunc(Number(snap.open_positions) || 0)) : 0;
      if (acctOpen > 0) return await skipIt('Account B' + ' shows ' + acctOpen + ' open position(s)');
      if (s.intent && s.intent.status === 'pending' && Number(s.intent.expires_at_ms) > nowMs) return { skip: 'sim intent pending', quiet: true };
      const q = normalizeQuote(isBtc ? rt.last_quote_btc : rt.last_quote, nowMs);
      if (!q || !q.at_ms || nowMs - q.at_ms > QUOTE_MAX_AGE_MS) return await skipIt('no fresh ' + (isBtc ? 'BTC' : 'NDX') + ' quote (older than 15s or missing)');
      if (!(entryRef > 0) || !(rawStop > 0) || !(rawTarget > 0)) return await skipIt('paper take has no valid entry/stop/target levels');
      const tpsl = Risk.roundTpslLevels(side, rawStop, rawTarget, tick);
      const risk = Risk.sizeSimOrder({
        equity, floorEquity: floor, entryPrice: entryRef, stopPrice: tpsl.stop,
        riskFraction: s.risk_fraction, takerFeeRate: isBtc ? Risk.BTC_TAKER_FEE_RATE : Risk.TAKER_FEE_RATE,
        contractSize: 1, pointValuePerLot: Risk.POINT_VALUE_PER_LOT, lotStep: Risk.LOT_STEP,
        leverage: Risk.LIVE_SIZE_LEVERAGE, slippageBufferPoints: Risk.SLIPPAGE_BUFFER_POINTS,
      });
      if (!risk.ok) {
        return await skipIt('sizing: ' + (risk.reason || 'cannot size trade') + ' [room $' + room.toFixed(2) + ', risk budget $' + round2(room * Risk.clampRiskFraction(s.risk_fraction)).toFixed(2) + ']');
      }
      const expiresMs = nowMs + 45000;
      const intent = {
        intent_id: 'simB-' + nowMs.toString(36) + '-' + Math.random().toString(36).slice(2, 8),
        route: SIMB_ROUTE,
        simB: true,
        status: 'pending',
        paper_call_id: call.paper_id,
        alert_id: call.alert_id || null,
        account_number: SIMB_NUMBER,
        account_id: SIMB_ID,
        symbol: isBtc ? 'BTC-PERP' : 'NDX-USD-PERP',
        instrument: inst.id,
        display_symbol: isBtc ? 'BTC-PERP' : 'NDX-USD-PERP',
        side,
        entry_type: 'market',
        entry_ref: entryRef,
        stop: rawStop,
        target: rawTarget,
        rounded_stop: tpsl.stop,
        rounded_target: tpsl.target,
        lots: risk.lots,
        planned_risk_usd: risk.riskAtStopUsd,
        risk_at_stop_usd: risk.riskAtStopUsd,
        risk_budget_usd: risk.riskBudgetUsd,
        room_usd: risk.roomUsd,
        floor_equity_usd: risk.floorEquityUsd,
        equity_usd: risk.equityUsd,
        risk_fraction: risk.riskFraction,
        size_rule: 'sim_room_fraction',
        stop_distance_points: risk.stopDistancePoints,
        taker_fee_rate: risk.takerFeeRate,
        leverage: risk.leverage,
        order_value_usd: risk.orderValueUsd,
        margin_usd: risk.marginUsd,
        fees_round_trip_usd: risk.feesRoundTripUsd,
        slippage_usd: risk.slippageUsd,
        risk_per_lot_usd: risk.riskPerLotUsd,
        room_left_after_stop_usd: risk.roomLeftAfterStopUsd,
        quote: { bid: q.bid, ask: q.ask, at: q.at || null, spread: q.spread },
        reason: clipped(call.reason || (call.setup && call.setup.label) || '5m paper take', 600),
        created_at: nowIso(),
        created_at_ms: nowMs,
        expires_at: new Date(expiresMs).toISOString(),
        expires_at_ms: expiresMs,
      };
      s.intent = intent;
      s.last_skip = null;
      await saveRuntime(DATA_ROOT, rt);
      await appendJsonLine(EXECUTIONS_FILE, { event: 'sim_intent_created', at: nowIso(), ...intent });
      log(`SIM B INTENT created [Account B]: ${intent.intent_id} paper=${intent.paper_call_id} ${side} ${intent.symbol} lots=${intent.lots} entry=${intent.entry_ref} sl=${intent.rounded_stop} tp=${intent.rounded_target} risk=$${risk.riskAtStopUsd} (fees $${risk.feesRoundTripUsd} + slippage $${risk.slippageUsd}) budget=$${risk.riskBudgetUsd} room=$${risk.roomUsd} floor=$${risk.floorEquityUsd}`);
      return { intent };
    });
    return outcome && outcome.intent ? outcome.intent : null;
  } catch (err) {
    log('simB intent create error', (err && err.message) || err);
    return null;
  }
}

function brainModelStatus(decision, modelName) {
  const errors = decision && decision.validation && Array.isArray(decision.validation.errors) ? decision.validation.errors : [];
  const valid = !!(decision && decision.validation && decision.validation.valid === true);
  const answered = decision && decision.decided_by === 'chat';
  const manageValid = decision && (decision.kind === 'manage' || ['hold', 'exit', 'move_target', 'trail_stop'].includes(decision.action)) && ['hold', 'exit', 'move_target', 'trail_stop'].includes(decision.action) && decision.source === 'chat';
  return {
    ok: valid && (decision.action === 'take' || (decision.action === 'skip' && decision.source === 'chat') || manageValid),
    provider_ok: answered,
    provider: 'chat',
    model: modelName || CHAT_PROVIDER_MODEL,
    checked_at: nowIso(),
    error: errors.length ? errors.join('; ') : (valid ? null : (decision && decision.reason) || 'invalid'),
    detail: decision ? (decision.action + ' (' + decision.source + '): ' + String(decision.reason || '').slice(0, 180)) : 'no decision',
    duration_ms: decision && decision.duration_ms !== undefined ? decision.duration_ms : null,
    raw_preview: decision && decision.raw_response ? String(decision.raw_response).slice(0, 1000) : null,
  };
}

async function startAiEntryRequest(call, inst, nowMs, settings, pre) {
  const existingEntry = Array.from(pendingBrain.values()).find((p) => p && p.kind === 'entry' && p.test !== true && p.status === 'pending' && p.expires_at_ms > Date.now());
  if (existingEntry) {
    const reason = 'AI entry request already pending (' + existingEntry.request_id + ') — new setup skipped; no order';
    await recordBrainDecisionLog('entry', {
      kind: 'entry', action: 'skip', source: 'safety_skip', decided_by: 'server', request_id: null,
      paper_call_id: call.paper_id, reason, validation: { valid: false, errors: ['another AI entry request is pending'], late: false },
      duration_ms: 0, timeout_ms: settings.ai_entry_timeout_ms, test: false, dry_run: false,
    });
    await recordRulesHandled({ call, inst, nowMs, reasonCode: ENTRY_PREFILTER_CODES.PENDING_REQUEST, reason, liveSkip: true });
    return null;
  }
  const gate = pre && pre.gate ? pre.gate : null;
  if (!gate) {
    // Enabled, not armed, no auto-rearm: no order, but not an "already in a position" style clear reject.
    const reason = (pre && pre.reason) || 'Account A is not armed — live entry skipped; no order';
    await appendLiveSkipRecordA(await readRuntime(DATA_ROOT), call, inst, reason, Date.now(), { reason_code: 'not_armed', handled_by: 'rules' });
    return null;
  }
  const rt0 = gate.rt0;
  const brain = brainStatusFromRuntime(rt0, settings, Date.now());
  if (!brain.online) {
    const reason = 'AI entry filter: brain chat is not polling — live entry skipped; no order';
    await recordBrainDecisionLog('entry', {
      kind: 'entry', action: 'skip', source: 'brain_offline', decided_by: 'server', request_id: null,
      paper_call_id: call.paper_id, reason, validation: { valid: false, errors: ['brain chat is not polling'], late: false },
      duration_ms: 0, timeout_ms: settings.ai_entry_timeout_ms, test: false, dry_run: false,
    });
    await recordRulesHandled({ call, inst, nowMs, reasonCode: 'brain_offline', reason, liveSkip: true });
    log('AI ENTRY SKIP [Account A' + '] ' + call.paper_id + ': brain chat is not polling — no order');
    return null;
  }
  const r5 = pre.candles['5m'];
  const r15 = pre.candles['15m'];
  const r1h = pre.candles['1h'];
  const r4h = pre.candles['4h'];
  const rules = await loadRules(DATA_ROOT);
  if (!rules.ok) {
    const reason = 'AI entry prompt rules unavailable: ' + (rules.error || 'rules.md missing') + ' — AI skip, no order';
    await appendLiveSkipRecordA(rt0, call, inst, reason, Date.now(), { reason_code: ENTRY_PREFILTER_CODES.SAFETY_SKIP, handled_by: 'rules' });
    await recordBrainDecisionLog('entry', {
      kind: 'entry', action: 'skip', source: 'safety_skip', decided_by: 'server', request_id: null,
      paper_call_id: call.paper_id, reason, validation: { valid: false, errors: [reason], late: false },
      duration_ms: 0, timeout_ms: settings.ai_entry_timeout_ms, test: false, dry_run: false,
    });
    await bumpEntryCounts(Date.now(), { rules_by_code: ENTRY_PREFILTER_CODES.SAFETY_SKIP });
    return null;
  }
  const promptNow = Date.now();
  const accountContext = buildAccountAPromptContext(rt0, promptNow, gate);
  const quote = quoteForPromptForInstrument(rt0, inst, promptNow);
  const memPrompt = await readBrainPromptMemory(gate.roomA);
  let prompt;
  try {
    prompt = buildEntryPrompt({
      call, inst, bars1m: pre.candles['1m'].bars || [], bars5: r5.bars || [], bars15: r15.bars || [], bars1h: r1h.bars || [],
      bars4h: r4h && r4h.ok ? r4h.bars : [], accountContext, quote, rulesText: rules.text || '', nowMs: promptNow,
      scorecard: memPrompt.scorecard, lastDecisions: memPrompt.lastDecisions,
    });
  } catch (err) {
    const reason = 'AI entry prompt build failed: ' + String((err && err.message) || err).slice(0, 200) + ' — AI skip, no order';
    await appendLiveSkipRecordA(rt0, call, inst, reason, Date.now(), { reason_code: ENTRY_PREFILTER_CODES.SAFETY_SKIP, handled_by: 'rules' });
    await recordBrainDecisionLog('entry', {
      kind: 'entry', action: 'skip', source: 'safety_skip', decided_by: 'server', request_id: null,
      paper_call_id: call.paper_id, reason, validation: { valid: false, errors: [reason], late: false },
      duration_ms: 0, timeout_ms: settings.ai_entry_timeout_ms, test: false, dry_run: false,
    });
    await bumpEntryCounts(Date.now(), { rules_by_code: ENTRY_PREFILTER_CODES.SAFETY_SKIP });
    return null;
  }
  const timeoutMs = settings.ai_entry_timeout_ms;
  const requestId = 'brain-entry-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const pending = {
    kind: 'entry', request_id: requestId, test: false, dry_run: false, status: 'pending',
    created_at: new Date(promptNow).toISOString(), created_at_ms: promptNow,
    expires_at: new Date(promptNow + timeoutMs).toISOString(), expires_at_ms: promptNow + timeoutMs,
    timeout_ms: timeoutMs, model: CHAT_PROVIDER_MODEL,
    system_prompt: prompt.system_prompt, user_prompt: prompt.user_prompt, prompt_text: prompt.prompt_text,
    context: { setup: prompt.setup, levels_context: prompt.levels_context, request_block: prompt.request_block, scorecard: memPrompt.scorecard, reply_shape: prompt.reply_shape },
    reply_shape: prompt.reply_shape, prompt_log: prompt,
    call, inst,
    validation_ctx: {
      setupSide: prompt.setup.side,
      setupEntry: prompt.setup.entry,
      equityUsd: gate.equity,
      roomUsd: gate.roomA,
      hardFloorUsd: gate.floorA,
      instrument: inst.id,
      tickSize: inst.id === 'btc' ? (inst.tick_size || 0.1) : Risk.TPSL_TICK,
    },
  };
  pending.finish = (outcome) => finishEntryBrainRequest(pending, outcome);
  pending.timer = setTimeout(() => {
    pending.finish({ timeout: true }).catch((err) => log('AI entry timeout handler error', (err && err.message) || err));
  }, timeoutMs);
  if (pending.timer.unref) pending.timer.unref();
  pendingBrain.set(requestId, pending);
  prunePendingBrain();
  await bumpEntryCounts(promptNow, { ai_requests: 1 });
  const rb = prompt.request_block || {};
  log(`AI entry request created [Account A]: request=${requestId} paper=${call.paper_id} side=${prompt.setup.side} entry=${prompt.setup.entry} stop=${prompt.setup.stop} target=${prompt.setup.proposed_target} room=$${gate.roomA.toFixed(2)} hard_floor=$${gate.floorA.toFixed(2)} risk_fraction_default=${Risk.RISK_FRACTION_DEFAULT} default_risk=$${(gate.roomA * Risk.RISK_FRACTION_DEFAULT).toFixed(2)} timeout=${timeoutMs}ms prompt_chars=${prompt.prompt_text.length} request_block=${rb.version || '—'} lots=${rb.size_lots === null || rb.size_lots === undefined ? '—' : rb.size_lots} risk_at_stop=$${rb.risk_at_stop_usd === null || rb.risk_at_stop_usd === undefined ? '—' : rb.risk_at_stop_usd} fee=$${rb.fee_estimate_usd === null || rb.fee_estimate_usd === undefined ? '—' : rb.fee_estimate_usd} scorecard_total=${rb.scorecard && rb.scorecard.totals ? rb.scorecard.totals.total : 0}`);
  return pending;
}

async function finishEntryBrainRequest(pending, outcome) {
  if (!pending || pending.status !== 'pending') return { ok: false, conflict: true, error: 'request already decided or expired: ' + (pending && pending.request_id) };
  const now = Date.now();
  const duration = now - pending.created_at_ms;
  if (pending.timer) clearTimeout(pending.timer);
  let decision;
  if (outcome && outcome.timeout) {
    pending.status = 'expired';
    pending.decided_by = 'timeout';
    decision = {
      kind: 'entry', action: 'skip', status: 'skip', source: 'safety_skip', decided_by: 'chat',
      reason_code: 'ai_timeout',
      request_id: pending.request_id, paper_call_id: pending.call.paper_id,
      reason: `AI entry timeout: no answer within ${pending.timeout_ms}ms — AI skip, no order`,
      raw_response: null, validation: { valid: false, errors: ['timeout'], late: false },
      duration_ms: duration, timeout_ms: pending.timeout_ms, at: new Date(now).toISOString(),
    };
  } else {
    pending.status = 'decided';
    pending.decided_by = 'chat';
    const raw = outcome && typeof outcome.raw === 'string' ? outcome.raw : '';
    pending.raw_response = raw.slice(0, 8000);
    const v = validateEntryReply(raw, pending.validation_ctx);
    if (!v.valid) {
      decision = {
        kind: 'entry', action: 'skip', status: 'skip', source: 'safety_skip', decided_by: 'chat', reason_code: 'ai_invalid_answer',
        request_id: pending.request_id, paper_call_id: pending.call.paper_id,
        reason: 'invalid AI entry answer: ' + (v.errors || ['invalid answer']).join('; ') + ' — AI skip, no order',
        raw_response: raw.slice(0, 8000), validation: { valid: false, errors: v.errors || ['invalid answer'], late: false },
        duration_ms: duration, timeout_ms: pending.timeout_ms, at: new Date(now).toISOString(),
      };
    } else if (v.action === 'skip') {
      decision = {
        kind: 'entry', action: 'skip', status: 'skip', source: 'chat', decided_by: 'chat', reason_code: 'ai_skip',
        request_id: pending.request_id, paper_call_id: pending.call.paper_id,
        reason: 'AI skip: ' + v.decision.reason,
        raw_response: raw.slice(0, 8000), parsed: v.decision, validation: { valid: true, errors: [], late: false },
        duration_ms: duration, timeout_ms: pending.timeout_ms, at: new Date(now).toISOString(),
      };
    } else {
      const aiApply = Object.assign({}, v.decision, { request_id: pending.request_id, duration_ms: duration });
      let intent = null;
      try { intent = await createLiveAIntentNow(pending.call, pending.inst, Date.now(), aiApply); } catch (err) { log('AI entry take apply error', (err && err.message) || err); }
      decision = {
        kind: 'entry', action: intent ? 'take' : 'skip', status: intent ? 'take' : 'skip',
        requested_action: 'take', source: intent ? 'chat' : 'safety_skip', decided_by: 'chat',
        reason_code: intent ? 'ai_take' : 'ai_take_rejected',
        request_id: pending.request_id, paper_call_id: pending.call.paper_id,
        reason: intent ? ('AI take: ' + v.decision.reason) : ('AI take rejected: ' + (aiApply._reject_reason || 'live gate/sizing rejected the take') + ' — AI skip, no order'),
        raw_response: raw.slice(0, 8000), parsed: v.decision,
        validation: { valid: true, errors: [], late: false }, gate_logged: !intent && aiApply._reject_logged === true,
        intent_id: intent ? intent.intent_id : null, order_created: !!intent,
        duration_ms: duration, timeout_ms: pending.timeout_ms, at: new Date(now).toISOString(),
      };
    }
  }
  pending.decided_at = pending.decided_at || new Date(now).toISOString();
  pending.duration_ms = duration;
  pending.decision_summary = { action: decision.action, source: decision.source, reason: decision.reason };
  if (decision.action === 'skip' && decision.gate_logged !== true) {
    try { await appendLiveSkipRecordA(await readRuntime(DATA_ROOT), pending.call, pending.inst, 'AI entry filter: ' + decision.reason, Date.now(), { reason_code: decision.reason_code || 'ai_skip', handled_by: 'ai' }); } catch (err) { log('AI entry skip log error', (err && err.message) || err); }
  }
  await recordBrainDecisionLog('entry', decision);
  // Decision memory: a brain skip stores level + setup type + side + time so the
  // same setup is not sent to the brain again for 10 min (5 min for scalps).
  if (decision.action === 'skip' && pending.call && decision.source === 'chat' && pending.test !== true && pending.dry_run !== true) {
    await rememberSkippedSetup(pending.call, pending.inst, decision, now);
  }
  if (pending.test !== true && pending.dry_run !== true) {
    if (outcome && outcome.timeout) {
      await bumpEntryCounts(now, { ai_timeouts: 1 });
    } else if (decision.validation && decision.validation.valid === true) {
      // The brain gave a real answer: count it and remember it for grading after the outcome.
      const aiAction = decision.action === 'take' ? 'take' : (decision.requested_action === 'take' ? 'take' : 'skip');
      if (aiAction === 'take') await bumpEntryCounts(now, { ai_takes: 1 }); else await bumpEntryCounts(now, { ai_skips: 1 });
      await rememberEntryAnswerForGrading(pending, decision, aiAction, now);
    }
  }
  log(`AI ENTRY ${String(decision.action).toUpperCase()} [Account A] ${pending.call.paper_id}: source=${decision.source} code=${decision.reason_code || '—'} duration=${duration}ms intent=${decision.intent_id || 'none'} reason=${String(decision.reason || '').slice(0, 240)}`);
  return { ok: true, request_id: pending.request_id, kind: 'entry', decision, model_status: brainModelStatus(decision), dry_run: pending.dry_run === true, order_created: decision.order_created === true };
}

/* ------------------------------------------------------------------------- *
 * Trade management (2026-12-23): on every 5-minute decision cycle, re-check
 * ONLY the open bot trades (pending 5m paper takes + live Account A open
 * trade) and apply the rules in lib/manage.mjs: early exit when the setup is
 * no longer valid, move the target farther to the next real level when the
 * target is near and the market still supports more, trail the take-profit
 * behind structure (profit lock) after +1R while the trend still agrees.
 * Every decision logs what it saw, what it changed and why. The Vest stop is
 * never removed; the stop and the one-position rule and fixed risk budget stay
 * exactly as they are. ----------------------------------------------------------------- */
function freshQuoteMid(quote, nowMs) {
  const q = quote && typeof quote === 'object' ? quote : null;
  if (!q) return null;
  const bid = finiteOrNull(q.bid);
  const ask = finiteOrNull(q.ask);
  const mid = finiteOrNull(q.mid) !== null ? finiteOrNull(q.mid) : (bid !== null && ask !== null ? round6((bid + ask) / 2) : null);
  if (mid === null || !(mid > 0)) return null;
  const atMs = finiteOrNull(q.at_ms) !== null ? Number(q.at_ms) : (q.at ? Date.parse(q.at) : NaN);
  if (!Number.isFinite(atMs) || nowMs - atMs > 15000 || atMs - nowMs > 5000) return null;
  return round6(mid);
}

async function appendLiveManageJournal(journalId, h) {
  if (!journalId) return;
  try {
    await updateJournalEntry(DATA_ROOT, journalId, (e) => {
      const list = Array.isArray(e.management) ? e.management.slice() : [];
      list.push(h);
      return { management: list.slice(-40), last_managed_at: h.at };
    });
  } catch (err) {
    if (!/not found/i.test(String((err && err.message) || err))) log('live manage journal error', (err && err.message) || err);
  }
}

/* Rules fallback for the open Account A trade (lib/manage.mjs). Used when AI
 * trade management is OFF, the brain is not polling, or it times out / sends
 * a damaged reply. Re-reads runtime so it is safe from a timer callback. */
async function applyRulesManageLive({ journalId, bars5, price, nowMsUse, inst }) {
  return enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    const calls = await readPaperCalls(DATA_ROOT);
    const l = ensureLiveA(rt);
    const ot = l.open_trade && l.open_trade.live === true && (!journalId || l.open_trade.journal_id === journalId) ? l.open_trade : null;
    if (!ot) return { applied: false, action: null, live_action: null, reason: 'no open bot trade on Account A' };
    const mgInst = inst || instrumentForSymbol(ot.data_symbol || ot.symbol) || (ot.instrument === 'btc' ? BTC_INSTRUMENT : NDX_INSTRUMENT);
    const mgTick = mgInst.id === 'btc' ? (mgInst.tick_size || 0.1) : Risk.TPSL_TICK;
    const mgRoundStep = mgInst.id === 'btc' ? (mgInst.round_step || 500) : MANAGE_RULES.round_step;
    if (l.manage_request) return { applied: false, action: null, live_action: null, reason: 'manage request already pending' };
    if (!ot.manage || typeof ot.manage !== 'object') ot.manage = {};
    const om = ot.manage;
    if (om.version !== MANAGE_VERSION) {
      const pc = calls.slice().reverse().find((c) => c && c.paper_id === ot.paper_call_id) || null;
      om.version = MANAGE_VERSION;
      om.started_at = om.started_at || nowIso();
      om.original_stop = finiteOrNull(om.original_stop) !== null ? om.original_stop : finiteOrNull(ot.stop);
      om.original_target = finiteOrNull(om.original_target) !== null ? om.original_target : finiteOrNull(ot.target);
      om.setup_level = finiteOrNull(om.setup_level) !== null ? om.setup_level : finiteOrNull(pc && pc.alert ? pc.alert.level_price : null);
      om.setup_type = om.setup_type || (pc && pc.alert && pc.alert.level_type) || null;
      om.target = finiteOrNull(om.target) !== null ? om.target : finiteOrNull(ot.target);
      om.target_source = om.target_source || 'initial';
      om.extensions = Number(om.extensions) || 0;
      om.failed_extensions = Number(om.failed_extensions) || 0;
      om.stop_trails = Number(om.stop_trails) || 0;
      om.failed_stop_trails = Number(om.failed_stop_trails) || 0;
      om.checks = Number(om.checks) || 0;
      om.trail_exit_level = finiteOrNull(om.trail_exit_level);
      om.history = Array.isArray(om.history) ? om.history : [];
    }
    if (!Array.isArray(om.history)) om.history = [];
    const decision = evaluateTradeManagement({
      side: ot.side, entry: ot.entry_price, stop: ot.stop, target: ot.target,
      originalTarget: om.original_target, setupLevel: om.setup_level, setupType: om.setup_type,
      bars5, price, openedAtMs: Date.parse(ot.opened_at || '') || 0, nowMs: nowMsUse,
      extensions: om.extensions || 0, failedExtensions: om.failed_extensions || 0,
      trailExitLevel: om.trail_exit_level,
      roundStep: mgRoundStep, tickSize: mgTick,
    });
    om.checks = (Number(om.checks) || 0) + 1;
    om.last_check = {
      at: nowIso(), at_ms: nowMsUse, action: decision.action, reason_code: decision.reason_code,
      reason: decision.reason, saw: decision.saw || null, source: 'rules_fallback',
    };
    let liveAction = null;
    if (decision.action === 'exit') {
      const ch = decision.changes[0];
      const at = nowIso();
      l.manage_request = {
        id: 'manageA-' + nowMsUse.toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
        account_number: LIVEA_NUMBER, journal_id: ot.journal_id, paper_call_id: ot.paper_call_id || null,
        action: 'close', reason_code: ch.reason_code, reason: ch.reason, saw: ch.saw || decision.saw || null,
        created_at: at, created_at_ms: nowMsUse,
      };
      const h = {
        at, at_ms: nowMsUse, scope: 'live', account_number: LIVEA_NUMBER, journal_id: ot.journal_id,
        request_id: l.manage_request.id, action: 'exit', result: 'requested', source: 'rules_fallback',
        reason_code: ch.reason_code, reason: ch.reason, saw: ch.saw || decision.saw || null,
        changed: { exit_at_market: true, entry: ot.entry_price, stop: ot.stop, target: ot.target, trail_exit_level: om.trail_exit_level },
      };
      om.history.push(h);
      await appendLiveManageJournal(ot.journal_id, h);
      await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
      log(`MANAGE [Account A] EXIT requested: journal=${ot.journal_id} reason=${ch.reason_code} price=${price} — ${String(ch.reason || '').slice(0, 260)}`);
      liveAction = 'exit';
    } else if (decision.action === 'hold') {
      const h = {
        at: nowIso(), at_ms: nowMsUse, scope: 'live', account_number: LIVEA_NUMBER, journal_id: ot.journal_id,
        action: 'hold', result: 'held', reason_code: decision.reason_code || 'no_change',
        reason: decision.reason || null, saw: decision.saw || null, changed: null, source: 'rules_fallback',
      };
      om.history.push(h);
      await appendLiveManageJournal(ot.journal_id, h);
    } else {
      for (const ch of decision.changes) {
        if (ch.action === 'move_target') {
          const at = nowIso();
          l.manage_request = {
            id: 'manageA-' + nowMsUse.toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
            account_number: LIVEA_NUMBER, journal_id: ot.journal_id, paper_call_id: ot.paper_call_id || null,
            action: 'set_target', new_target: ch.new_target, new_stop: null,
            instrument: ot.instrument || mgInst.id, symbol: ot.data_symbol || ot.symbol || mgInst.data_symbol,
            reason_code: ch.reason_code, reason: ch.reason, saw: ch.saw || decision.saw || null,
            created_at: at, created_at_ms: nowMsUse,
          };
          const h = {
            at, at_ms: nowMsUse, scope: 'live', account_number: LIVEA_NUMBER, journal_id: ot.journal_id,
            request_id: l.manage_request.id, action: 'move_target', result: 'requested', source: 'rules_fallback',
            reason_code: ch.reason_code, reason: ch.reason, saw: ch.saw || decision.saw || null,
            changed: { target_before: ot.target, target_after: ch.new_target, stop_unchanged: ot.stop },
          };
          om.history.push(h);
          await appendLiveManageJournal(ot.journal_id, h);
          await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
          log(`MANAGE [Account A] MOVE TARGET requested: journal=${ot.journal_id} ${ot.target} -> ${ch.new_target} (applied only after the Vest page confirms) — ${String(ch.reason || '').slice(0, 240)}`);
          liveAction = 'move_target';
          break;
        }
      }
      const trailCh = decision.changes.find((x) => x.action === 'trail_target');
      if (trailCh) {
        const at = nowIso();
        const before = finiteOrNull(om.trail_exit_level);
        om.trail_exit_level = trailCh.new_exit_level;
        ot.manage_exit_level = trailCh.new_exit_level;
        ot.manage_exit_reason = { reason_code: 'trail_profit_lock', level: trailCh.new_exit_level, reason: trailCh.reason, set_at: at };
        const h = {
          at, at_ms: nowMsUse, scope: 'live', account_number: LIVEA_NUMBER, journal_id: ot.journal_id,
          action: 'trail_target', result: 'applied', reason_code: trailCh.reason_code, reason: trailCh.reason,
          saw: trailCh.saw || decision.saw || null, source: 'rules_fallback',
          changed: { trail_exit_level_before: before, trail_exit_level_after: trailCh.new_exit_level, stop_unchanged: ot.stop, target_unchanged: ot.target },
        };
        om.history.push(h);
        await appendLiveManageJournal(ot.journal_id, h);
        await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
        log(`MANAGE [Account A] TRAIL: journal=${ot.journal_id} exit level ${before !== null ? before : '—'} -> ${trailCh.new_exit_level} (Vest stop ${ot.stop} unchanged) — ${String(trailCh.reason || '').slice(0, 240)}`);
        liveAction = liveAction || 'trail_target';
      }
    }
    await saveRuntime(DATA_ROOT, rt);
    return { applied: true, action: decision.action, live_action: liveAction, reason_code: decision.reason_code || null, reason: decision.reason || null, saw: decision.saw || null };
  });
}

/* Extension answer for a sim B manage request (close own position / tighten
 * stop). The sim trade changes only after an explicit ok=true reply; a failed
 * edit keeps the old levels and is recorded on the sim trade's manage history.
 * Account A state is never read or changed here. */
async function applySimBManageResult(body, rt, record) {
  const s = ensureSimB(rt);
  const req = s.manage_request && String(s.manage_request.id) === String(body.request_id || '') ? s.manage_request : null;
  const base = { ok: true, record, live: true, simB: true, route: SIMB_ROUTE, account_number: SIMB_NUMBER };
  if (!req) return Object.assign({}, base, { skipped: true, reason: 'no matching simB manage request' });
  s.manage_request = null;
  const okRes = body.ok === true;
  const ot = simBOpenTradeOf(rt);
  if (ot) {
    syncSimBOpenTrade(rt, ot);
    if (!ot.manage || typeof ot.manage !== 'object') ot.manage = { version: MANAGE_VERSION, history: [] };
    if (!Array.isArray(ot.manage.history)) ot.manage.history = [];
    const at = nowIso();
    const atMs = Date.now();
    const mgInst = simBInstrument(ot);
    const tick = mgInst.id === 'btc' ? (mgInst.tick_size || 0.1) : Risk.TPSL_TICK;
    const hBase = { at, at_ms: atMs, scope: 'simB', account_number: SIMB_NUMBER, route: SIMB_ROUTE, simB: true, journal_id: ot.journal_id || req.journal_id || null, request_id: req.id, reason_code: req.reason_code || null, reason: req.reason || null, saw: req.saw || null };
    if (req.action === 'set_target' && okRes) {
      const nt = finiteOrNull(req.new_target);
      if (nt !== null && nt > 0) {
        const rounded = Risk.roundTpslLevels(ot.side === 'short' ? 'short' : 'long', ot.stop, nt, tick).target;
        const before = finiteOrNull(req.saw && req.saw.target !== undefined ? req.saw.target : ot.target);
        ot.target = rounded;
        ot.manage.target = rounded;
        ot.manage.target_source = 'managed_extend';
        ot.manage.extensions = (Number(ot.manage.extensions) || 0) + 1;
        const h = Object.assign({}, hBase, { action: 'move_target', result: 'applied', changed: { target_before: before, target_after: rounded, stop_unchanged: ot.stop } });
        ot.manage.history.push(h);
        await appendLiveManageJournal(ot.journal_id || req.journal_id, h);
        await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
        log(`MANAGE [Account B simB] target applied on Vest: journal=${ot.journal_id || req.journal_id} target ${before !== null ? before : '?'} -> ${rounded}; stop ${ot.stop} unchanged`);
      }
    } else if (req.action === 'set_target') {
      ot.manage.failed_extensions = (Number(ot.manage.failed_extensions) || 0) + 1;
      const h = Object.assign({}, hBase, { action: 'move_target', result: 'failed', error: clipped(body.error || 'extension could not apply the change', 240), changed: null });
      ot.manage.history.push(h);
      await appendLiveManageJournal(ot.journal_id || req.journal_id, h);
      await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
      log(`MANAGE [Account B simB] TARGET MOVE FAILED: journal=${ot.journal_id || req.journal_id} ${body.error || ''} — old target ${ot.target} and stop ${ot.stop} kept`);
    } else if (req.action === 'trail_stop') {
      const sideT = ot.side === 'short' ? 'short' : 'long';
      const nt = finiteOrNull(req.new_stop);
      const curStop = finiteOrNull(ot.stop);
      const rounded = nt !== null ? Risk.roundTpslLevels(sideT, nt, ot.target, tick).stop : null;
      const tighter = okRes && rounded !== null && curStop !== null && (sideT === 'long' ? rounded > curStop + 1e-9 : rounded < curStop - 1e-9);
      if (tighter) {
        const before = curStop;
        ot.stop = rounded;
        ot.manage.stop = rounded;
        ot.manage.stop_trails = (Number(ot.manage.stop_trails) || 0) + 1;
        const h = Object.assign({}, hBase, { action: 'trail_stop', result: 'applied', changed: { stop_before: before, stop_after: rounded, target_unchanged: ot.target } });
        ot.manage.history.push(h);
        await appendLiveManageJournal(ot.journal_id || req.journal_id, h);
        await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
        log(`MANAGE [Account B simB] STOP TRAILED on Vest: journal=${ot.journal_id || req.journal_id} stop ${before} -> ${rounded}; target ${ot.target} unchanged`);
      } else {
        ot.manage.failed_stop_trails = (Number(ot.manage.failed_stop_trails) || 0) + 1;
        const errTxt = okRes ? 'stop edit rejected: would widen or remove the Vest stop' : clipped(body.error || 'extension could not apply the stop change', 240);
        const h = Object.assign({}, hBase, { action: 'trail_stop', result: 'failed', error: errTxt, changed: null });
        ot.manage.history.push(h);
        await appendLiveManageJournal(ot.journal_id || req.journal_id, h);
        await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
        log(`MANAGE [Account B simB] STOP TRAIL FAILED: journal=${ot.journal_id || req.journal_id} ${errTxt} — old stop ${ot.stop} kept`);
      }
    } else {
      const h = Object.assign({}, hBase, {
        action: req.action === 'close' ? 'exit' : req.action, result: okRes ? 'done' : 'failed',
        error: okRes ? null : clipped(body.error || 'extension could not apply the change', 240), changed: null,
      });
      ot.manage.history.push(h);
      await appendLiveManageJournal(ot.journal_id || req.journal_id, h);
      await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
      log(`MANAGE [Account B simB] ${req.action} ${okRes ? 'done' : 'FAILED'}: journal=${ot.journal_id || req.journal_id}${okRes ? '' : ' — ' + (body.error || '')}`);
    }
    syncSimBOpenTrade(rt, ot);
  }
  await saveRuntime(DATA_ROOT, rt);
  return Object.assign({}, base, { runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, simB: simBSection(rt) } });
}

async function startAiManageRequest({ rt, ot, om, bars1m, bars5, price, nowMsUse, settings, inst, milestone = null, simB = false }) {
  const isSimBManage = simB === true || isSimBRecord(ot);
  const promptAcctNumber = isSimBManage ? SIMB_NUMBER : LIVEA_NUMBER;
  const promptAcctLabel = isSimBManage ? 'Account B' + ' simB' : 'Account A';
  const mgInst = inst || instrumentForSymbol(ot.data_symbol || ot.symbol) || (ot.instrument === 'btc' ? BTC_INSTRUMENT : NDX_INSTRUMENT);
  const sym = mgInst.data_symbol || Risk.SYMBOL;
  const safeFetch = (o) => fetchKlines(o).catch((e) => ({ ok: false, error: String((e && e.message) || e), bars: [] }));
  const [r15, r1h, r4hRaw] = await Promise.all([
    safeFetch({ interval: '15m', limit: 120, symbol: sym }),
    safeFetch({ interval: '1h', limit: 120, symbol: sym }),
    safeFetch({ interval: '4h', limit: 120, symbol: sym }),
  ]);
  let r4h = r4hRaw;
  if (!r4h || !r4h.ok || !r4h.bars || !r4h.bars.length) r4h = await safeFetch({ interval: '240m', limit: 120, symbol: sym });
  const rules = await loadRules(DATA_ROOT);
  if (!rules.ok) return { started: false, reason: 'rules unavailable: ' + (rules.error || '') };
  const promptNow = Date.now();
  const accountContext = isSimBManage ? buildSimBPromptContext(rt, promptNow, null) : buildAccountAPromptContext(rt, promptNow, null);
  const quote = quoteForPromptForInstrument(rt, mgInst, promptNow);
  // Setup info for the manage request block comes from the paper call behind the live trade.
  const paperCalls = await readPaperCalls(DATA_ROOT);
  const pc = ot.paper_call_id ? paperCalls.slice().reverse().find((c) => c && c.paper_id === ot.paper_call_id) : null;
  const pcAlert = pc && pc.alert && typeof pc.alert === 'object' ? pc.alert : {};
  const setupInfo = {
    symbol: (pc && pc.symbol) || sym,
    bar_time: (pc && (pc.bar_close_at || pc.created_at)) || ot.opened_at || null,
    setup_type: pcAlert.level_type || om.setup_type || null,
    setup_label: pcAlert.level_label || null,
    setup_profile: (pc && pc.setup_profile) || null,
    atr: pcAlert.atr_14 !== undefined ? pcAlert.atr_14 : (pcAlert.atr !== undefined ? pcAlert.atr : null),
    level_price: pcAlert.level_price !== undefined ? pcAlert.level_price : (om.setup_level !== undefined ? om.setup_level : null),
  };
  // R milestone check (the operator approved 2026-12-27): at +0.50R and +1R the brain
  // gets the trade status + chart and picks hold, move stop to breakeven, trail,
  // take profit early or close. R is measured from entry to the original stop.
  const sideMs = ot.side === 'short' ? 'short' : 'long';
  const entryMs = finiteOrNull(ot.entry_price);
  const origStopMs = finiteOrNull(om && om.original_stop !== undefined && om.original_stop !== null ? om.original_stop : ot.stop);
  const priceMs = finiteOrNull(price);
  const rDistMs = entryMs !== null && origStopMs !== null ? Math.abs(entryMs - origStopMs) : null;
  const profitMs = entryMs !== null && priceMs !== null ? (sideMs === 'long' ? priceMs - entryMs : entryMs - priceMs) : null;
  const rNowMs = profitMs !== null && rDistMs !== null && rDistMs > 0 ? Math.round((profitMs / rDistMs) * 100) / 100 : null;
  const milestoneCtx = milestone && milestone.key ? {
    milestone_key: String(milestone.key),
    milestone_r: Number(milestone.key),
    r_now: rNowMs,
    asked_at: new Date(nowMsUse).toISOString(),
    trade_status: {
      side: sideMs, entry: entryMs, stop: finiteOrNull(ot.stop), target: finiteOrNull(ot.target), price: priceMs,
      profit_points: profitMs !== null ? Math.round(profitMs * 1e6) / 1e6 : null,
      risk_distance_points: rDistMs !== null ? Math.round(rDistMs * 1e6) / 1e6 : null,
      original_stop: origStopMs, trail_exit_level: om && finiteOrNull(om.trail_exit_level) !== null ? Number(om.trail_exit_level) : null,
      lots: finiteOrNull(ot.lots !== undefined ? ot.lots : ot.lot), setup_level: om && om.setup_level !== undefined ? om.setup_level : null,
    },
    allowed_actions: ['hold', 'move_stop_breakeven', 'trail_stop', 'take_profit_early', 'close'],
    bracket_rule: isSimBManage
      ? 'Entry bracket (stop-loss + take-profit) on the sim B trade stays in place until TP, SL or a manage close. Account A is not affected by this decision.'
      : 'Entry bracket (stop-loss + take-profit) stays in place until TP, SL or a manage close. Sim B is not affected.',
  } : null;
  const memPrompt = await readBrainPromptMemory(null);
  let prompt;
  try {
    prompt = buildManagePrompt({
      openTrade: ot, management: om, accountContext, quote, bars1m, bars5,
      bars15: r15.ok ? r15.bars : [], bars1h: r1h.ok ? r1h.bars : [], bars4h: r4h.ok ? r4h.bars : [],
      rulesText: rules.text || '', nowMs: nowMsUse, price, inst: mgInst,
      scorecard: memPrompt.scorecard, lastDecisions: memPrompt.lastDecisions, setupInfo, milestone: milestoneCtx,
    });
  } catch (err) {
    return { started: false, reason: 'prompt build failed: ' + String((err && err.message) || err).slice(0, 200) };
  }
  const timeoutMs = settings.ai_manage_timeout_ms;
  const requestId = 'brain-manage-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const pending = {
    kind: 'manage', request_id: requestId, test: false, dry_run: false, status: 'pending',
    journal_id: ot.journal_id || null,
    account_number: promptAcctNumber,
    ...(isSimBManage ? { route: SIMB_ROUTE, simB: true, scope: 'simB' } : { scope: 'live' }),
    created_at: new Date(promptNow).toISOString(), created_at_ms: promptNow,
    expires_at: new Date(promptNow + timeoutMs).toISOString(), expires_at_ms: promptNow + timeoutMs,
    timeout_ms: timeoutMs, model: CHAT_PROVIDER_MODEL,
    system_prompt: prompt.system_prompt, user_prompt: prompt.user_prompt, prompt_text: prompt.prompt_text,
    context: { trade: prompt.trade, management: prompt.management, levels_context: prompt.levels_context, request_block: prompt.request_block, scorecard: memPrompt.scorecard, reply_shape: prompt.reply_shape, milestone: milestoneCtx },
    reply_shape: prompt.reply_shape, prompt_log: prompt, milestone: milestoneCtx,
    inst: mgInst,
    fallback: { bars5, price, nowMsUse, inst: mgInst },
  };
  pending.finish = (outcome) => finishManageBrainRequest(pending, outcome);
  pending.timer = setTimeout(() => {
    pending.finish({ timeout: true }).catch((err) => log('AI manage timeout handler error', (err && err.message) || err));
  }, timeoutMs);
  if (pending.timer.unref) pending.timer.unref();
  pendingBrain.set(requestId, pending);
  prunePendingBrain();
  log(`AI manage request created [${promptAcctLabel}]: request=${requestId} journal=${ot.journal_id} side=${ot.side} entry=${ot.entry_price} stop=${ot.stop} target=${ot.target} price=${price} timeout=${timeoutMs}ms prompt_chars=${prompt.prompt_text.length} milestone=${milestoneCtx ? '+' + milestoneCtx.milestone_key + 'R r_now=' + milestoneCtx.r_now : '—'}`);
  return { started: true, request_id: requestId };
}

async function applyAiManageOutcome(pending, decision) {
  return enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    const isSim = !!(pending && (pending.simB === true || pending.route === SIMB_ROUTE));
    const acctNum = isSim ? SIMB_NUMBER : LIVEA_NUMBER;
    const scope = isSim ? 'simB' : 'live';
    const reqIdPrefix = isSim ? 'manageB-' : 'manageA-';
    const simStamp = isSim ? { route: SIMB_ROUTE, simB: true } : {};
    let ot = null;
    let getReq = null;
    let setReq = null;
    if (isSim) {
      const s = ensureSimB(rt);
      const cand = simBOpenTradeOf(rt);
      ot = cand && (!pending.journal_id || cand.journal_id === pending.journal_id) ? cand : null;
      if (ot) syncSimBOpenTrade(rt, ot);
      getReq = () => s.manage_request;
      setReq = (v) => { s.manage_request = v; };
    } else {
      const l = ensureLiveA(rt);
      ot = l.open_trade && l.open_trade.live === true && (!pending.journal_id || l.open_trade.journal_id === pending.journal_id) ? l.open_trade : null;
      getReq = () => l.manage_request;
      setReq = (v) => { l.manage_request = v; };
    }
    if (!ot) return { applied: false, action: null, reason: 'open trade is no longer open' };
    if (!ot.manage || typeof ot.manage !== 'object') ot.manage = {};
    const om = ot.manage;
    if (!Array.isArray(om.history)) om.history = [];
    om.checks = (Number(om.checks) || 0) + 1;
    const at = nowIso();
    const atMs = Date.now();
    const saw = decision.saw || { price: pending.fallback ? pending.fallback.price : null, stop: ot.stop, target: ot.target };
    const msKey = pending.milestone && pending.milestone.milestone_key ? pending.milestone.milestone_key : null;
    const noteMs = (action) => {
      if (!msKey) return;
      if (!om.milestones || typeof om.milestones !== 'object') om.milestones = {};
      const prev = om.milestones[msKey] && typeof om.milestones[msKey] === 'object' ? om.milestones[msKey] : { key: msKey, r: Number(msKey) };
      om.milestones[msKey] = Object.assign({}, prev, { status: 'answered', action, answered_at: at, answered_at_ms: atMs, ai_request_id: pending.request_id });
    };
    if (decision.action === 'hold') {
      noteMs('hold');
      const h = { at, at_ms: atMs, scope, account_number: acctNum, ...simStamp, journal_id: ot.journal_id, action: 'hold', result: 'held', reason_code: 'ai_hold', reason: decision.reason, saw, changed: null, source: 'ai_chat', ai_request_id: pending.request_id, milestone: msKey, milestone_action: decision.milestone_action || null };
      om.history.push(h);
      om.last_check = { at, at_ms: atMs, action: 'hold', reason_code: 'ai_hold', reason: decision.reason, saw, source: 'ai_chat' };
      await appendLiveManageJournal(ot.journal_id, h);
      await saveRuntime(DATA_ROOT, rt);
      return { applied: true, action: 'hold', reason_code: 'ai_hold' };
    }
    if (getReq()) return { applied: false, action: decision.action, reason: 'a manage request is already pending for the extension' };
    if (decision.action === 'exit') {
      const exitCode = decision.milestone_action ? 'ai_' + decision.milestone_action : 'ai_exit';
      noteMs(decision.milestone_action || 'exit');
      setReq({
        id: reqIdPrefix + atMs.toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
        account_number: acctNum, ...simStamp, journal_id: ot.journal_id, paper_call_id: ot.paper_call_id || null,
        action: 'close', reason_code: exitCode, reason: decision.reason, saw,
        ai_request_id: pending.request_id, created_at: at, created_at_ms: atMs,
      });
      const reqRec = getReq();
      const h = { at, at_ms: atMs, scope, account_number: acctNum, ...simStamp, journal_id: ot.journal_id, request_id: reqRec.id, action: 'exit', result: 'requested', reason_code: exitCode, reason: decision.reason, saw, source: 'ai_chat', ai_request_id: pending.request_id, milestone: msKey, milestone_action: decision.milestone_action || null, changed: { exit_at_market: true, entry: ot.entry_price, stop: ot.stop, target: ot.target, trail_exit_level: om.trail_exit_level } };
      om.history.push(h);
      om.last_check = { at, at_ms: atMs, action: 'exit', reason_code: exitCode, reason: decision.reason, saw, source: 'ai_chat' };
      await appendLiveManageJournal(ot.journal_id, h);
      await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
      log(`MANAGE [Account ${acctLabel(acctNum)}${isSim ? ' simB' : ''}] AI EXIT requested: journal=${ot.journal_id} request=${pending.request_id} code=${exitCode} price=${saw.price} — ${String(decision.reason || '').slice(0, 260)}`);
      await saveRuntime(DATA_ROOT, rt);
      return { applied: true, action: 'exit', manage_request_id: reqRec.id, reason_code: exitCode };
    }
    if (decision.action === 'move_target') {
      if ((Number(om.extensions) || 0) >= MANAGE_RULES.max_target_extensions) return { applied: false, action: 'move_target', reason: 'target extension limit reached (max ' + MANAGE_RULES.max_target_extensions + ')' };
      if ((Number(om.failed_extensions) || 0) >= MANAGE_RULES.max_failed_extensions) return { applied: false, action: 'move_target', reason: 'failed target edit limit reached (max ' + MANAGE_RULES.max_failed_extensions + ')' };
      const newTarget = finiteOrNull(decision.target);
      if (!(newTarget > 0)) return { applied: false, action: 'move_target', reason: 'invalid new target' };
      setReq({
        id: reqIdPrefix + atMs.toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
        account_number: acctNum, ...simStamp, journal_id: ot.journal_id, paper_call_id: ot.paper_call_id || null,
        action: 'set_target', new_target: newTarget, new_stop: null, reason_code: 'ai_move_target', reason: decision.reason, saw,
        ai_request_id: pending.request_id, created_at: at, created_at_ms: atMs,
      });
      const reqRecT = getReq();
      const h = { at, at_ms: atMs, scope, account_number: acctNum, ...simStamp, journal_id: ot.journal_id, request_id: reqRecT.id, action: 'move_target', result: 'requested', reason_code: 'ai_move_target', reason: decision.reason, saw, source: 'ai_chat', ai_request_id: pending.request_id, changed: { target_before: ot.target, target_after: newTarget, stop_unchanged: ot.stop } };
      om.history.push(h);
      om.last_check = { at, at_ms: atMs, action: 'move_target', reason_code: 'ai_move_target', reason: decision.reason, saw, source: 'ai_chat' };
      await appendLiveManageJournal(ot.journal_id, h);
      await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
      noteMs('move_target');
      log(`MANAGE [Account ${acctLabel(acctNum)}${isSim ? ' simB' : ''}] AI MOVE TARGET requested: journal=${ot.journal_id} ${ot.target} -> ${newTarget} (applied only after the Vest page confirms) — ${String(decision.reason || '').slice(0, 240)}`);
      await saveRuntime(DATA_ROOT, rt);
      return { applied: true, action: 'move_target', manage_request_id: reqRecT.id, reason_code: 'ai_move_target' };
    }
    if (decision.action === 'trail_stop') {
      if ((Number(om.failed_stop_trails) || 0) >= MANAGE_RULES.max_failed_extensions) return { applied: false, action: 'trail_stop', reason: 'failed stop edit limit reached (max ' + MANAGE_RULES.max_failed_extensions + ')' };
      const newStop = finiteOrNull(decision.stop);
      const curStop = finiteOrNull(ot.stop);
      const side = ot.side === 'short' ? 'short' : 'long';
      if (!(curStop > 0) || !(newStop > 0) || (side === 'long' ? !(newStop > curStop + 1e-9) : !(newStop < curStop - 1e-9))) {
        return { applied: false, action: 'trail_stop', reason: 'stop change would widen or remove the Vest stop; rejected' };
      }
      const trailCode = decision.milestone_action ? 'ai_' + decision.milestone_action : 'ai_trail_stop';
      noteMs(decision.milestone_action || 'trail_stop');
      setReq({
        id: reqIdPrefix + atMs.toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
        account_number: acctNum, ...simStamp, journal_id: ot.journal_id, paper_call_id: ot.paper_call_id || null,
        action: 'trail_stop', new_stop: newStop, new_target: null, old_stop: curStop, reason_code: trailCode, reason: decision.reason, saw,
        ai_request_id: pending.request_id, created_at: at, created_at_ms: atMs,
      });
      const reqRecS = getReq();
      const h = { at, at_ms: atMs, scope, account_number: acctNum, ...simStamp, journal_id: ot.journal_id, request_id: reqRecS.id, action: 'trail_stop', result: 'requested', reason_code: trailCode, reason: decision.reason, saw, source: 'ai_chat', ai_request_id: pending.request_id, milestone: msKey, milestone_action: decision.milestone_action || null, changed: { stop_before: curStop, stop_after: newStop, target_unchanged: ot.target } };
      om.history.push(h);
      om.last_check = { at, at_ms: atMs, action: 'trail_stop', reason_code: trailCode, reason: decision.reason, saw, source: 'ai_chat' };
      await appendLiveManageJournal(ot.journal_id, h);
      await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
      log(`MANAGE [Account ${acctLabel(acctNum)}${isSim ? ' simB' : ''}] AI TRAIL STOP requested: journal=${ot.journal_id} ${curStop} -> ${newStop} code=${trailCode} (never widened; applied only after the Vest page confirms) — ${String(decision.reason || '').slice(0, 240)}`);
      await saveRuntime(DATA_ROOT, rt);
      return { applied: true, action: 'trail_stop', manage_request_id: reqRecS.id, reason_code: trailCode };
    }
    return { applied: false, action: decision.action, reason: 'unknown manage action' };
  });
}

async function finishManageBrainRequest(pending, outcome) {
  if (!pending || pending.status !== 'pending') return { ok: false, conflict: true, error: 'request already decided or expired: ' + (pending && pending.request_id) };
  const now = Date.now();
  const duration = now - pending.created_at_ms;
  const isSimManage = !!(pending && (pending.simB === true || pending.route === SIMB_ROUTE));
  const mgAcctLabel = isSimManage ? 'Account B' + ' simB' : 'Account A';
  // Sim B has no rules auto-change: a late, damaged or rejected answer keeps
  // the bracket exactly as it is (same as the 1001 timeout path, minus the rules).
  const simNoChange = { ok: true, skipped: true, action: 'hold', live_action: null, applied: false, reason: 'sim B has no rules auto-change; bracket stays' };
  if (pending.timer) clearTimeout(pending.timer);
  let decision;
  if (outcome && outcome.timeout) {
    pending.status = 'expired';
    pending.decided_by = 'timeout';
    const fb = isSimManage ? simNoChange : await applyRulesManageLive({ journalId: pending.journal_id, ...pending.fallback });
    decision = {
      kind: 'manage', action: fb.live_action || fb.action || 'hold', status: isSimManage ? 'fallback_hold' : 'fallback_rules', source: 'safety_skip', decided_by: 'chat',
      request_id: pending.request_id, journal_id: pending.journal_id,
      reason: isSimManage
        ? `AI manage timeout: no answer within ${pending.timeout_ms}ms — sim B bracket stays (no auto change)`
        : `AI manage timeout: no answer within ${pending.timeout_ms}ms — bracket stays; rules fallback (${fb.action || fb.reason || 'no action'})`,
      raw_response: null, validation: { valid: false, errors: ['timeout'], late: false }, fallback: fb,
      duration_ms: duration, timeout_ms: pending.timeout_ms, at: new Date(now).toISOString(),
    };
  } else {
    pending.status = 'decided';
    pending.decided_by = 'chat';
    const raw = outcome && typeof outcome.raw === 'string' ? outcome.raw : '';
    pending.raw_response = raw.slice(0, 8000);
    const rtNow = await readRuntime(DATA_ROOT);
    let otNow = null;
    if (isSimManage) {
      const cand = simBOpenTradeOf(rtNow);
      otNow = cand && (!pending.journal_id || cand.journal_id === pending.journal_id) ? cand : null;
    } else {
      const lNow = ensureLiveA(rtNow);
      otNow = lNow.open_trade && lNow.open_trade.live === true && (!pending.journal_id || lNow.open_trade.journal_id === pending.journal_id) ? lNow.open_trade : null;
    }
    if (!otNow) {
      decision = {
        kind: 'manage', action: 'no_trade', status: 'ignored', source: 'safety_skip', decided_by: 'chat',
        request_id: pending.request_id, journal_id: pending.journal_id,
        reason: 'open trade is no longer open; manage answer ignored', raw_response: raw.slice(0, 8000),
        validation: { valid: false, errors: ['trade is closed'], late: false },
        duration_ms: duration, timeout_ms: pending.timeout_ms, at: new Date(now).toISOString(),
      };
    } else {
      const omNow = otNow.manage && typeof otNow.manage === 'object' ? otNow.manage : {};
      const priceNow = pending.fallback && finiteOrNull(pending.fallback.price) !== null ? Number(pending.fallback.price) : (pending.fallback && pending.fallback.price);
      const mgInstNow = pending.inst || instrumentForSymbol(otNow.data_symbol || otNow.symbol) || (otNow.instrument === 'btc' ? BTC_INSTRUMENT : NDX_INSTRUMENT);
      const ctx = {
        side: otNow.side, entry: otNow.entry_price, stop: otNow.stop, target: otNow.target, price: priceNow,
        extensions: Number(omNow.extensions) || 0, failedExtensions: Number(omNow.failed_extensions) || 0,
        stopTrails: Number(omNow.stop_trails) || 0, failedStopTrails: Number(omNow.failed_stop_trails) || 0,
        maxExtensions: MANAGE_RULES.max_target_extensions, maxFailedExtensions: MANAGE_RULES.max_failed_extensions, maxFailedEdits: MANAGE_RULES.max_failed_extensions,
        instrument: mgInstNow.id, tickSize: mgInstNow.id === 'btc' ? (mgInstNow.tick_size || 0.1) : Risk.TPSL_TICK,
        milestone: !!pending.milestone, milestoneLevel: pending.milestone ? pending.milestone.milestone_key : null,
      };
      const v = validateManageReply(raw, ctx);
      if (!v.valid) {
        const fb = isSimManage ? simNoChange : await applyRulesManageLive({ journalId: pending.journal_id, ...pending.fallback });
        decision = {
          kind: 'manage', action: fb.live_action || fb.action || 'hold', status: isSimManage ? 'fallback_hold' : 'fallback_rules', source: 'safety_skip', decided_by: 'chat',
          request_id: pending.request_id, journal_id: pending.journal_id,
          reason: 'invalid AI manage answer: ' + (v.errors || ['invalid answer']).join('; ') + (isSimManage
            ? ' — sim B bracket stays (no auto change)'
            : ' — bracket stays; rules fallback (' + (fb.action || fb.reason || 'no action') + ')'),
          raw_response: raw.slice(0, 8000), validation: { valid: false, errors: v.errors || ['invalid answer'], late: false }, fallback: fb,
          duration_ms: duration, timeout_ms: pending.timeout_ms, at: new Date(now).toISOString(),
        };
      } else {
        const dec = Object.assign({}, v.decision, { saw: { price: ctx.price, stop: ctx.stop, target: ctx.target, extensions: ctx.extensions, failed_extensions: ctx.failedExtensions, stop_trails: ctx.stopTrails, failed_stop_trails: ctx.failedStopTrails } });
        const applied = await applyAiManageOutcome(pending, dec);
        if (applied.applied === true) {
          decision = {
            kind: 'manage', action: dec.action, status: 'applied', source: 'chat', decided_by: 'chat',
            request_id: pending.request_id, journal_id: pending.journal_id, reason: dec.reason,
            raw_response: raw.slice(0, 8000), parsed: dec, validation: { valid: true, errors: [], late: false },
            applied, manage_request_id: applied.manage_request_id || null,
            duration_ms: duration, timeout_ms: pending.timeout_ms, at: new Date(now).toISOString(),
          };
        } else {
          const fb = isSimManage ? simNoChange : await applyRulesManageLive({ journalId: pending.journal_id, ...pending.fallback });
          decision = {
            kind: 'manage', action: fb.live_action || fb.action || 'hold', status: isSimManage ? 'fallback_hold' : 'fallback_rules', source: 'safety_skip', decided_by: 'chat',
            request_id: pending.request_id, journal_id: pending.journal_id,
            reason: 'AI manage action rejected (' + (applied.reason || 'not applied') + ')' + (isSimManage
              ? ' — sim B bracket stays (no auto change)'
              : ' — bracket stays; rules fallback (' + (fb.action || fb.reason || 'no action') + ')'),
            raw_response: raw.slice(0, 8000), parsed: dec, validation: { valid: true, errors: [], late: false }, fallback: fb,
            duration_ms: duration, timeout_ms: pending.timeout_ms, at: new Date(now).toISOString(),
          };
        }
      }
    }
  }
  pending.decided_at = pending.decided_at || new Date(now).toISOString();
  pending.duration_ms = duration;
  pending.decision_summary = { action: decision.action, source: decision.source, reason: decision.reason };
  await recordBrainDecisionLog('manage', decision);
  log(`AI MANAGE ${String(decision.action).toUpperCase()} [${mgAcctLabel}] journal=${pending.journal_id}: source=${decision.source} duration=${duration}ms request=${pending.request_id} reason=${String(decision.reason || '').slice(0, 240)}`);
  return { ok: true, request_id: pending.request_id, kind: 'manage', decision, model_status: brainModelStatus(decision), dry_run: pending.dry_run === true };
}

async function manageOpenTradesOnCycle({ bars1m, inst, nowMs }) {
  const nowMsUse = finiteOrNull(nowMs) !== null ? Number(nowMs) : Date.now();
  const activeInst = inst && (inst.id === 'ndx' || inst.id === 'btc') ? inst : NDX_INSTRUMENT;
  const fetchMgmtBars = async (i, fallbackBars) => {
    if (i.id === activeInst.id && Array.isArray(fallbackBars) && fallbackBars.length) return fallbackBars;
    try {
      const res = await fetchKlines1m({ limit: 1000, symbol: i.data_symbol });
      if (res.ok && res.bars.length) return res.bars;
    } catch (err) {
      log('trade management klines error (' + i.data_symbol + ')', (err && err.message) || err);
    }
    return [];
  };
  const mgmtBars = await fetchMgmtBars(activeInst, Array.isArray(bars1m) ? bars1m : []);
  if (!mgmtBars.length) {
    log('trade management skipped: no ' + activeInst.data_symbol + ' 1m bars');
    return { skipped: true, reason: 'no bars' };
  }
  const closed5 = mgmtBars.filter((b) => Number(b.t) + 60000 <= nowMsUse).sort((a, b) => Number(a.t) - Number(b.t));
  const bars5 = closed5mFrom1m(mgmtBars, nowMsUse);
  if (!bars5.length) {
    log('trade management skipped: no closed 5m bars');
    return { skipped: true, reason: 'no closed 5m bars' };
  }
  const rt = await readRuntime(DATA_ROOT);
  const calls = await readPaperCalls(DATA_ROOT);
  const qRaw = activeInst.id === 'btc' ? (rt.last_quote_btc || null) : (rt.last_quote || null);
  const qMid = freshQuoteMid(qRaw, nowMsUse);
  const last1m = closed5.length ? closed5[closed5.length - 1] : null;
  const price = qMid !== null ? qMid : (last1m ? finiteOrNull(last1m.c) : null);
  if (price === null || !(price > 0)) {
    log('trade management skipped: no fresh price (' + activeInst.data_symbol + ')');
    return { skipped: true, reason: 'no price' };
  }
  let rtChanged = false;
  let paperChanges = 0;
  let liveAction = null;
  const mgTickActive = activeInst.id === 'btc' ? (activeInst.tick_size || 0.1) : Risk.TPSL_TICK;
  const mgRoundActive = activeInst.id === 'btc' ? (activeInst.round_step || 500) : MANAGE_RULES.round_step;

  // Paper: every open (pending) 5m take for the active branch instrument.
  for (const c of calls) {
    if (!c || c.loop !== '5m_eval' || strategyNameOfCall(c) !== PAPER_STRATEGY_FIVE_MIN) continue;
    if (c.paper_action !== 'take' || !isLiveTakeAction(c.decision_action)) continue;
    if (c.score_status !== 'pending') continue;
    if (c.instrument && c.instrument !== activeInst.id) continue;
    const decidedMs = finiteOrNull(c.decision_at_ms) !== null ? Number(c.decision_at_ms) : 0;
    if (!(decidedMs > 0) || decidedMs >= nowMsUse) continue;
    const m = c.manage && typeof c.manage === 'object' ? c.manage : {};
    const decision = evaluateTradeManagement({
      side: c.side, entry: c.entry, stop: c.stop, target: c.target,
      originalTarget: m.original_target, setupLevel: (m.setup_level !== undefined && m.setup_level !== null ? m.setup_level : (c.alert && c.alert.level_price)),
      setupType: m.setup_type || (c.alert && c.alert.level_type),
      bars5, price, openedAtMs: decidedMs, nowMs: nowMsUse,
      extensions: m.extensions || 0, failedExtensions: m.failed_extensions || 0,
      trailExitLevel: m.trail_exit_level,
      roundStep: mgRoundActive, tickSize: mgTickActive,
    });
    const applied = applyManagementToPaperCall(c, decision, nowMsUse);
    if (!applied.write) continue;
    await appendPaperCall(DATA_ROOT, applied.call);
    if (!applied.changed) continue;
    paperChanges++;
    for (const lg of applied.logs) {
      await appendJsonLine(EXECUTIONS_FILE, {
        event: 'trade_managed', at: nowIso(), scope: 'paper', paper_id: c.paper_id,
        symbol: c.data_symbol || Risk.SYMBOL, ...lg,
      });
      const chg = lg.changed || {};
      log(`MANAGE paper ${c.paper_id}: ${lg.action} (${lg.reason_code}) target=${chg.target_after !== undefined ? chg.target_after : c.target} trail=${chg.trail_exit_level_after !== undefined ? chg.trail_exit_level_after : (chg.trail_exit_level !== undefined ? chg.trail_exit_level : '—')} r=${chg.r_multiple !== undefined ? chg.r_multiple : '—'} — ${String(lg.reason || '').slice(0, 240)}`);
    }
  }

  // Live: the open bot trade on Account A (one position rule stays).
  const l = ensureLiveA(rt);
  const ot = l.open_trade && l.open_trade.live === true ? l.open_trade : null;
  if (ot) {
    const mgInst = instrumentForSymbol(ot.data_symbol || ot.symbol) || (ot.instrument === 'btc' ? BTC_INSTRUMENT : NDX_INSTRUMENT);
    const liveMgmtBars = mgInst.id === activeInst.id ? mgmtBars : await fetchMgmtBars(mgInst, []);
    const liveBars5Raw = mgInst.id === activeInst.id ? bars5 : closed5mFrom1m(liveMgmtBars, nowMsUse);
    const liveBars5 = liveBars5Raw.length ? liveBars5Raw : bars5;
    const liveQuoteRaw = quoteForInstrument(rt, mgInst, nowMsUse) || (mgInst.id === 'btc' ? rt.last_quote_btc : rt.last_quote);
    const liveQMid = freshQuoteMid(liveQuoteRaw, nowMsUse);
    const liveClosed1m = liveMgmtBars.filter((b) => Number(b.t) + 60000 <= nowMsUse).sort((a, b) => Number(a.t) - Number(b.t));
    const liveLast1m2 = liveClosed1m.length ? liveClosed1m[liveClosed1m.length - 1] : null;
    const livePrice = liveQMid !== null ? liveQMid : (liveLast1m2 ? finiteOrNull(liveLast1m2.c) : price);
    if (!ot.manage || typeof ot.manage !== 'object') ot.manage = {};
    const om = ot.manage;
    if (om.version !== MANAGE_VERSION) {
      const pc = calls.slice().reverse().find((c) => c && c.paper_id === ot.paper_call_id) || null;
      om.version = MANAGE_VERSION;
      om.started_at = nowIso();
      om.original_stop = finiteOrNull(om.original_stop) !== null ? om.original_stop : finiteOrNull(ot.stop);
      om.original_target = finiteOrNull(om.original_target) !== null ? om.original_target : finiteOrNull(ot.target);
      om.setup_level = finiteOrNull(om.setup_level) !== null ? om.setup_level : finiteOrNull(pc && pc.alert ? pc.alert.level_price : null);
      om.setup_type = om.setup_type || (pc && pc.alert && pc.alert.level_type) || null;
      om.target = finiteOrNull(om.target) !== null ? om.target : finiteOrNull(ot.target);
      om.target_source = om.target_source || 'initial';
      om.extensions = Number(om.extensions) || 0;
      om.failed_extensions = Number(om.failed_extensions) || 0;
      om.stop_trails = Number(om.stop_trails) || 0;
      om.failed_stop_trails = Number(om.failed_stop_trails) || 0;
      om.checks = Number(om.checks) || 0;
      om.trail_exit_level = finiteOrNull(om.trail_exit_level);
      om.history = Array.isArray(om.history) ? om.history : [];
      rtChanged = true;
    }
    if (!Array.isArray(om.history)) om.history = [];
    // Drop a stale pending manage request (extension did not answer in 60s).
    if (l.manage_request && Number(l.manage_request.created_at_ms) && nowMsUse - Number(l.manage_request.created_at_ms) > MANAGE_RULES.manage_request_ttl_ms) {
      const stale = l.manage_request;
      l.manage_request = null;
      const h = {
        at: nowIso(), at_ms: nowMsUse, scope: 'live', account_number: LIVEA_NUMBER, journal_id: ot.journal_id || null,
        action: stale.action === 'close' ? 'exit' : stale.action, result: 'expired', reason_code: stale.reason_code || null,
        reason: 'no extension answer within 60s; request dropped, old levels kept', saw: stale.saw || null, changed: null,
      };
      om.history.push(h);
      await appendLiveManageJournal(ot.journal_id, h);
      await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
      log(`MANAGE [Account A] request expired: ${stale.id} ${stale.action}`);
      rtChanged = true;
    }
    if (ot.journal_id && !l.manage_request) {
      const settings = sanitizeSettings(await readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS));
      if (settings.ai_trade_management === true) {
        const activeManage = Array.from(pendingBrain.values()).find((p) => p && p.kind === 'manage' && p.test !== true && p.status === 'pending' && p.journal_id === ot.journal_id && p.expires_at_ms > Date.now());
        if (activeManage) {
          if (rtChanged) await saveRuntime(DATA_ROOT, rt);
        } else {
          const brain = brainStatusFromRuntime(rt, settings, nowMsUse);
          if (!brain.online) {
            if (rtChanged) await saveRuntime(DATA_ROOT, rt);
            const fb = await applyRulesManageLive({ journalId: ot.journal_id, bars5: liveBars5, price: livePrice, nowMsUse, inst: mgInst });
            await recordBrainDecisionLog('manage', {
              kind: 'manage', action: fb.live_action || fb.action || 'hold', status: 'fallback_rules', source: 'brain_offline', decided_by: 'server',
              request_id: null, journal_id: ot.journal_id,
              reason: 'AI brain chat is not polling — bracket stays; lib/manage.mjs rules act as fallback (' + (fb.action || fb.reason || 'no action') + ')',
              validation: { valid: false, errors: ['brain chat is not polling'], late: false }, fallback: fb,
              duration_ms: 0, timeout_ms: settings.ai_manage_timeout_ms, test: false, dry_run: false, at: nowIso(),
            });
            liveAction = fb.live_action || null;
          } else {
            const started = await startAiManageRequest({ rt, l, ot, om, bars1m: liveMgmtBars, bars5: liveBars5, price: livePrice, nowMsUse, settings, inst: mgInst });
            if (started && started.started === true) {
              if (rtChanged) await saveRuntime(DATA_ROOT, rt);
            } else {
              if (rtChanged) await saveRuntime(DATA_ROOT, rt);
              const fb = await applyRulesManageLive({ journalId: ot.journal_id, bars5: liveBars5, price: livePrice, nowMsUse, inst: mgInst });
              await recordBrainDecisionLog('manage', {
                kind: 'manage', action: fb.live_action || fb.action || 'hold', status: 'fallback_rules', source: 'safety_skip', decided_by: 'server',
                request_id: null, journal_id: ot.journal_id,
                reason: 'AI manage prompt failed (' + (started && started.reason ? started.reason : 'unknown') + ') — bracket stays; rules fallback (' + (fb.action || fb.reason || 'no action') + ')',
                validation: { valid: false, errors: ['prompt build failed'], late: false }, fallback: fb,
                duration_ms: 0, timeout_ms: settings.ai_manage_timeout_ms, test: false, dry_run: false, at: nowIso(),
              });
              liveAction = fb.live_action || null;
            }
          }
        }
      } else {
        if (rtChanged) await saveRuntime(DATA_ROOT, rt);
        const fb = await applyRulesManageLive({ journalId: ot.journal_id, bars5: liveBars5, price: livePrice, nowMsUse, inst: mgInst });
        liveAction = fb.live_action || null;
      }
    } else if (rtChanged) {
      await saveRuntime(DATA_ROOT, rt);
    }
  } else if (rtChanged) {
    await saveRuntime(DATA_ROOT, rt);
  }
  return { paper_changes: paperChanges, live_action: liveAction, price, bar_t: bars5[bars5.length - 1].t };
}

/* R milestone checks (the operator approved 2026-12-27). In addition to the 5-minute
 * manage cycle, the open Account A trade is checked on every tick: when price
 * reaches +0.50R and again at +1R (R measured from entry to the original stop)
 * the brain is asked, with the trade status and the chart, for one of: hold,
 * move stop to breakeven, trail, take profit early, or close. Each milestone is
 * asked once per trade (up to 3 attempts if the prompt cannot be built).
 * The entry bracket stays in place until TP, SL or a manage close. The open
 * Account B sim trade gets the same +0.5R/+1R checks in milestoneTickSimB
 * (sim-only; no rules auto-change; Account A is never touched). */
const MILESTONE_TICK_MS = Math.max(2000, Number(process.env.VEST_BOT_MILESTONE_TICK_MS || 4000));

async function milestoneTickA() {
  try {
    const settings = sanitizeSettings(await readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS));
    if (settings.ai_trade_management !== true) return null;
    const plan = await enqueueWrite(async () => {
      const rt = await readRuntime(DATA_ROOT);
      const l = ensureLiveA(rt);
      const ot = l.open_trade && l.open_trade.live === true ? l.open_trade : null;
      if (!ot || !ot.journal_id || l.manage_request) return null;
      const nowMsUse = Date.now();
      const brain = brainStatusFromRuntime(rt, settings, nowMsUse);
      if (!brain.online) return null; // the 5-minute cycle keeps rules fallback when the brain is offline
      const activeManage = Array.from(pendingBrain.values()).find((p) => p && p.kind === 'manage' && p.test !== true && p.status === 'pending' && p.journal_id === ot.journal_id && p.expires_at_ms > nowMsUse);
      if (activeManage) return null;
      const mgInst = instrumentForSymbol(ot.data_symbol || ot.symbol) || (ot.instrument === 'btc' ? BTC_INSTRUMENT : NDX_INSTRUMENT);
      const qRaw = quoteForInstrument(rt, mgInst, nowMsUse) || (mgInst.id === 'btc' ? rt.last_quote_btc : rt.last_quote);
      const price = freshQuoteMid(qRaw, nowMsUse);
      if (!(price > 0)) return null;
      const entry = finiteOrNull(ot.entry_price);
      if (!ot.manage || typeof ot.manage !== 'object') ot.manage = {};
      const om = ot.manage;
      const origStop = finiteOrNull(om.original_stop) !== null ? finiteOrNull(om.original_stop) : finiteOrNull(ot.stop);
      if (!(entry > 0) || !(origStop > 0) || Math.abs(entry - origStop) <= 1e-9) return null;
      const side = ot.side === 'short' ? 'short' : 'long';
      const rNow = Math.round(((side === 'long' ? price - entry : entry - price) / Math.abs(entry - origStop)) * 100) / 100;
      if (!om.milestones || typeof om.milestones !== 'object') om.milestones = {};
      const canAsk = (key) => {
        const m = om.milestones[key];
        if (!m) return true;
        if (m.status === 'failed') return (Number(m.attempts) || 0) < 3;
        return false;
      };
      let key = null;
      if (rNow >= 1.0 && canAsk('1.0')) key = '1.0';
      else if (rNow >= 0.5 && canAsk('0.5')) key = '0.5';
      if (!key) return null;
      const at = nowIso();
      const prev = om.milestones[key] && typeof om.milestones[key] === 'object' ? om.milestones[key] : null;
      const attempts = prev && prev.status === 'failed' ? (Number(prev.attempts) || 0) + 1 : 1;
      om.milestones[key] = { key, r: Number(key), status: 'requested', attempts, requested_at: at, requested_at_ms: nowMsUse, r_at_request: rNow, price, requested_stop: finiteOrNull(ot.stop), requested_target: finiteOrNull(ot.target) };
      await saveRuntime(DATA_ROOT, rt);
      log(`R MILESTONE +${key}R reached [Account A]: journal=${ot.journal_id} price=${price} r=${rNow} (entry ${entry}, original stop ${origStop}) — asking the brain: hold / move stop to breakeven / trail / take profit early / close`);
      return {
        journal_id: ot.journal_id, ot: JSON.parse(JSON.stringify(ot)), om: JSON.parse(JSON.stringify(om)), mgInst, price, nowMsUse, rNow, key, attempts,
        rtLight: { liveA: { account_snapshot: l.account_snapshot || null }, last_quote: rt.last_quote || null, last_quote_btc: rt.last_quote_btc || null },
      };
    });
    if (!plan) return null;
    // Chart behind the milestone: 1m bars -> closed 5m bars (15m/1h/4h are fetched by startAiManageRequest).
    let bars1mRaw = [];
    try {
      const res = await fetchKlines1m({ limit: 1000, symbol: plan.mgInst.data_symbol });
      if (res && res.ok && Array.isArray(res.bars) && res.bars.length) bars1mRaw = res.bars;
    } catch (err) { log('R milestone klines error (' + plan.mgInst.data_symbol + ')', (err && err.message) || err); }
    const closed1m = bars1mRaw.filter((b) => Number(b.t) + 60000 <= plan.nowMsUse).sort((a, b) => Number(a.t) - Number(b.t));
    const bars5 = bars1mRaw.length ? closed5mFrom1m(bars1mRaw, plan.nowMsUse) : [];
    const started = await startAiManageRequest({
      rt: plan.rtLight, ot: plan.ot, om: plan.om, bars1m: closed1m.length ? closed1m : bars1mRaw, bars5,
      price: plan.price, nowMsUse: plan.nowMsUse, settings, inst: plan.mgInst,
      milestone: { key: plan.key, r_now: plan.rNow },
    });
    if (!started || started.started !== true) {
      const why = started && started.reason ? started.reason : 'unknown';
      await enqueueWrite(async () => {
        const rt2 = await readRuntime(DATA_ROOT);
        const l2 = ensureLiveA(rt2);
        const ot2 = l2.open_trade && l2.open_trade.journal_id === plan.journal_id ? l2.open_trade : null;
        if (ot2 && ot2.manage && ot2.manage.milestones && ot2.manage.milestones[plan.key]) {
          ot2.manage.milestones[plan.key] = Object.assign({}, ot2.manage.milestones[plan.key], { status: 'failed', attempts: plan.attempts, failed_at: nowIso(), error: String(why).slice(0, 200) });
          await saveRuntime(DATA_ROOT, rt2);
        }
      });
      log(`R MILESTONE +${plan.key}R manage prompt failed [Account A]: ${why} — bracket stays; retry on next tick (attempt ${plan.attempts}/3)`);
      return null;
    }
    await appendJsonLine(EXECUTIONS_FILE, {
      event: 'r_milestone_check', at: nowIso(), at_ms: plan.nowMsUse, account_number: LIVEA_NUMBER, journal_id: plan.journal_id,
      milestone: plan.key, r_now: plan.rNow, price: plan.price, ai_request_id: started.request_id,
    });
    log(`R MILESTONE +${plan.key}R brain request created [Account A]: request=${started.request_id} journal=${plan.journal_id} r_now=${plan.rNow} price=${plan.price}`);
    return { started: true, request_id: started.request_id, milestone: plan.key };
  } catch (err) {
    log('R milestone tick error', (err && err.message) || err);
    return null;
  }
}

/* R milestone checks for the open Account B sim trade (same milestones and
 * actions as Account A): at +0.50R and +1R, measured from entry to the
 * original stop, the brain picks hold / move stop to breakeven / trail /
 * take profit early / close. Sim-only: no rules auto-change and no time-based
 * close; a late or rejected answer keeps the sim B bracket. */
async function milestoneTickSimB() {
  try {
    const settings = sanitizeSettings(await readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS));
    if (settings.ai_trade_management !== true) return null;
    const plan = await enqueueWrite(async () => {
      const rt = await readRuntime(DATA_ROOT);
      const s = ensureSimB(rt);
      const ot = simBOpenTradeOf(rt);
      if (!ot || ot.live !== true || !ot.journal_id || s.manage_request) return null;
      if (s.floor_hit === true) return null;
      const flatReq = (rt.live_flatten_request && isSimBRecord(rt.live_flatten_request) ? rt.live_flatten_request : null) || (s.flatten_request && s.flatten_request.journal_id ? s.flatten_request : null);
      if (flatReq && (!flatReq.journal_id || flatReq.journal_id === ot.journal_id)) return null;
      const nowMsUse = Date.now();
      const brain = brainStatusFromRuntime(rt, settings, nowMsUse);
      if (!brain.online) return null;
      const activeManage = Array.from(pendingBrain.values()).find((p) => p && p.kind === 'manage' && p.test !== true && p.status === 'pending' && p.journal_id === ot.journal_id && p.expires_at_ms > nowMsUse);
      if (activeManage) return null;
      const mgInst = simBInstrument(ot);
      const qRaw = quoteForInstrument(rt, mgInst, nowMsUse) || (mgInst.id === 'btc' ? rt.last_quote_btc : rt.last_quote);
      const price = freshQuoteMid(qRaw, nowMsUse);
      if (!(price > 0)) return null;
      const entry = finiteOrNull(ot.entry_price);
      if (!ot.manage || typeof ot.manage !== 'object') ot.manage = {};
      const om = ot.manage;
      if (om.version !== MANAGE_VERSION || !om.started_at) {
        const calls = await readPaperCalls(DATA_ROOT);
        const pc = calls.slice().reverse().find((c) => c && c.paper_id === ot.paper_call_id) || null;
        om.version = MANAGE_VERSION;
        om.started_at = om.started_at || nowIso();
        om.original_stop = finiteOrNull(om.original_stop) !== null ? om.original_stop : finiteOrNull(ot.stop);
        om.original_target = finiteOrNull(om.original_target) !== null ? om.original_target : finiteOrNull(ot.target);
        om.setup_level = finiteOrNull(om.setup_level) !== null ? om.setup_level : finiteOrNull(pc && pc.alert ? pc.alert.level_price : null);
        om.setup_type = om.setup_type || (pc && pc.alert && pc.alert.level_type) || null;
        om.target = finiteOrNull(om.target) !== null ? om.target : finiteOrNull(ot.target);
        om.target_source = om.target_source || 'initial';
        om.extensions = Number(om.extensions) || 0;
        om.failed_extensions = Number(om.failed_extensions) || 0;
        om.stop_trails = Number(om.stop_trails) || 0;
        om.failed_stop_trails = Number(om.failed_stop_trails) || 0;
        om.checks = Number(om.checks) || 0;
        om.trail_exit_level = finiteOrNull(om.trail_exit_level);
        om.history = Array.isArray(om.history) ? om.history : [];
      }
      if (!Array.isArray(om.history)) om.history = [];
      const origStop = finiteOrNull(om.original_stop) !== null ? finiteOrNull(om.original_stop) : finiteOrNull(ot.stop);
      if (!(entry > 0) || !(origStop > 0) || Math.abs(entry - origStop) <= 1e-9) return null;
      const side = ot.side === 'short' ? 'short' : 'long';
      const rNow = Math.round(((side === 'long' ? price - entry : entry - price) / Math.abs(entry - origStop)) * 100) / 100;
      if (!om.milestones || typeof om.milestones !== 'object') om.milestones = {};
      const canAsk = (key) => {
        const m = om.milestones[key];
        if (!m) return true;
        if (m.status === 'failed') return (Number(m.attempts) || 0) < 3;
        return false;
      };
      let key = null;
      if (rNow >= 1.0 && canAsk('1.0')) key = '1.0';
      else if (rNow >= 0.5 && canAsk('0.5')) key = '0.5';
      if (!key) return null;
      const at = nowIso();
      const prev = om.milestones[key] && typeof om.milestones[key] === 'object' ? om.milestones[key] : null;
      const attempts = prev && prev.status === 'failed' ? (Number(prev.attempts) || 0) + 1 : 1;
      om.milestones[key] = { key, r: Number(key), status: 'requested', attempts, requested_at: at, requested_at_ms: nowMsUse, r_at_request: rNow, price, requested_stop: finiteOrNull(ot.stop), requested_target: finiteOrNull(ot.target) };
      syncSimBOpenTrade(rt, ot);
      await saveRuntime(DATA_ROOT, rt);
      log(`R MILESTONE +${key}R reached [Account B simB]: journal=${ot.journal_id} price=${price} r=${rNow} (entry ${entry}, original stop ${origStop}) — asking the brain: hold / move stop to breakeven / trail / take profit early / close`);
      return {
        journal_id: ot.journal_id, ot: JSON.parse(JSON.stringify(ot)), om: JSON.parse(JSON.stringify(om)), mgInst, price, nowMsUse, rNow, key, attempts,
        rtLight: { simB: { risk_fraction: s.risk_fraction, realized_pnl_usd: finiteOrNull(s.realized_pnl_usd) || 0 }, account_snapshot: rt.account_snapshot || null, last_quote: rt.last_quote || null, last_quote_btc: rt.last_quote_btc || null },
      };
    });
    if (!plan) return null;
    let bars1mRaw = [];
    try {
      const res = await fetchKlines1m({ limit: 1000, symbol: plan.mgInst.data_symbol });
      if (res && res.ok && Array.isArray(res.bars) && res.bars.length) bars1mRaw = res.bars;
    } catch (err) { log('R milestone klines error (' + plan.mgInst.data_symbol + ')', (err && err.message) || err); }
    const closed1m = bars1mRaw.filter((b) => Number(b.t) + 60000 <= plan.nowMsUse).sort((a, b) => Number(a.t) - Number(b.t));
    const bars5 = bars1mRaw.length ? closed5mFrom1m(bars1mRaw, plan.nowMsUse) : [];
    const started = await startAiManageRequest({
      rt: plan.rtLight, ot: plan.ot, om: plan.om, bars1m: closed1m.length ? closed1m : bars1mRaw, bars5,
      price: plan.price, nowMsUse: plan.nowMsUse, settings, inst: plan.mgInst,
      milestone: { key: plan.key, r_now: plan.rNow }, simB: true,
    });
    if (!started || started.started !== true) {
      const why = started && started.reason ? started.reason : 'unknown';
      await enqueueWrite(async () => {
        const rt2 = await readRuntime(DATA_ROOT);
        const ot2 = simBOpenTradeOf(rt2);
        if (ot2 && ot2.journal_id === plan.journal_id && ot2.manage && ot2.manage.milestones && ot2.manage.milestones[plan.key]) {
          ot2.manage.milestones[plan.key] = Object.assign({}, ot2.manage.milestones[plan.key], { status: 'failed', attempts: plan.attempts, failed_at: nowIso(), error: String(why).slice(0, 200) });
          syncSimBOpenTrade(rt2, ot2);
          await saveRuntime(DATA_ROOT, rt2);
        }
      });
      log(`R MILESTONE +${plan.key}R manage prompt failed [Account B simB]: ${why} — bracket stays; retry on next tick (attempt ${plan.attempts}/3)`);
      return null;
    }
    await appendJsonLine(EXECUTIONS_FILE, {
      event: 'r_milestone_check', at: nowIso(), at_ms: plan.nowMsUse, account_number: SIMB_NUMBER, route: SIMB_ROUTE, simB: true, journal_id: plan.journal_id,
      milestone: plan.key, r_now: plan.rNow, price: plan.price, ai_request_id: started.request_id,
    });
    log(`R MILESTONE +${plan.key}R brain request created [Account B simB]: request=${started.request_id} journal=${plan.journal_id} r_now=${plan.rNow} price=${plan.price}`);
    return { started: true, request_id: started.request_id, milestone: plan.key };
  } catch (err) {
    log('R milestone tick error (simB)', (err && err.message) || err);
    return null;
  }
}

async function milestoneTick() {
  const a = await milestoneTickA();
  const b = await milestoneTickSimB();
  return b && b.started ? b : a;
}

/* Automatic 5-minute paper loop: at every close of the 5-minute candle of the
 * active paper-loop instrument (NDX-USD-PERP by default, e.g. BTC-PERP), evaluate
 * the rules on the closed 1m/5m candles and write ONE paper call (take or
 * skip/no-setup) to the ledger. Deduped by bar time + instrument, so a restart
 * or an instrument switch never duplicates a bar. Paper calls always record;
 * live Account B orders come only from a live intent made from a 5m take. */
async function paperLoopTick() {
  return enqueuePaperOp(() => paperLoopTickInner());
}

async function paperLoopTickInner() {
  try {
    const nowMs = Date.now();
    const branch = activeBranchFor(nowMs);
    const inst = branch.instrument;
    const calls = await readPaperCalls(DATA_ROOT);
    const lastClosedT = Math.floor(nowMs / PAPER_LOOP_INTERVAL_MS) * PAPER_LOOP_INTERVAL_MS - PAPER_LOOP_INTERVAL_MS;
    const expectedAlertId = 'eval-5m-' + (inst.id_prefix || '') + lastClosedT;
    if (calls.some((c) => c && c.loop === '5m_eval' && (c.alert_id === expectedAlertId || (Number(c.bar_time_ms) === lastClosedT && paperCallInstrumentId(c) === inst.id)))) {
      return { skipped: true, reason: 'bar already evaluated', bar_t: lastClosedT, instrument: inst.id };
    }
    let bars = [];
    if (paperKlinesCache.symbol === inst.data_symbol && paperKlinesCache.bars.length && nowMs - paperKlinesCache.at < 8000) {
      bars = paperKlinesCache.bars;
    } else {
      try {
        const res = await fetchKlines1m({ limit: 1000, symbol: inst.data_symbol });
        if (res.ok && res.bars.length) {
          bars = res.bars;
          paperKlinesCache = { at: nowMs, symbol: inst.data_symbol, bars };
        } else {
          log('paper 5m loop klines error (' + inst.data_symbol + '): ' + (res && res.error ? res.error : 'empty'));
        }
      } catch (err) {
        log('paper 5m loop klines error (' + inst.data_symbol + ')', (err && err.message) || err);
      }
    }
    if (!bars.length) return { skipped: true, reason: 'no klines available', instrument: inst.id };
    // Crypto (no premarket): fetch closed 5m candles for the prior UTC day high/low.
    let bars5History = [];
    if (inst.session_levels === 'prior_day') {
      try {
        const res5 = await fetchKlines({ interval: '5m', limit: 1000, symbol: inst.data_symbol });
        if (res5.ok && res5.bars.length) {
          bars5History = res5.bars.filter((b) => Number(b.t) + PAPER_LOOP_INTERVAL_MS <= nowMs);
        }
      } catch (err) {
        log('paper 5m loop history klines error (' + inst.data_symbol + ')', (err && err.message) || err);
      }
    }
    const rt = await readRuntime(DATA_ROOT);
    const settings = sanitizeSettings(await readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS));
    // Instrument-scoped learned strategy: derived only from this instrument's own closed paper takes.
    const learning = deriveInstrumentLearning(calls, inst.id, nowMs);
    const strategy = strategyForLoop(learning);
    const paperQuote = inst.id === 'btc' ? (rt.last_quote_btc || null) : (rt.last_quote || null);
    const ev = evaluate5mCall({ bars1m: bars, bars5History, nowMs, runtime: rt, quote: paperQuote, existingCalls: calls, settings, instrument: inst, strategy });
    if (!ev || ev.duplicate || !ev.call) return ev;
    await appendPaperCall(DATA_ROOT, ev.call);
    await enqueueWrite(async () => {
      const r = await readRuntime(DATA_ROOT);
      const loopRec = {
        instrument: inst.id,
        symbol: inst.data_symbol,
        display_symbol: inst.display_symbol,
        branch: branch.active_instrument,
        ndx_open: branch.ndx_open,
        ndx_closed_reason: branch.ndx_reason,
        next_eval_at: branch.next_eval_at,
        last_bar_t: ev.call.bar_time_ms,
        last_bar_time: ev.call.bar_time,
        last_bar_close_at: ev.call.bar_close_at,
        last_eval_at: ev.call.eval_at,
        last_eval_at_ms: ev.call.eval_at_ms,
        last_call_id: ev.call.paper_id,
        last_decision: ev.call.decision_action,
        last_paper_action: ev.call.paper_action,
        learned_strategy: {
          instrument: inst.id,
          stop_atr_multiple: strategy.stop_atr_multiple,
          stop_source: strategy.stop_source,
          target_rule: strategy.target_rule,
          target_rule_label: strategy.target_rule_label,
          target_rule_source: strategy.target_rule_source,
          setup_weights: strategy.setup_weights,
          side_weights: strategy.side_weights,
          avoid_sides: strategy.avoid_sides,
          sample_closed: learning.sample.closed,
        },
      };
      r.paper_loop = loopRec;
      if (inst.id === 'btc') r.btc_paper_loop = loopRec; else r.ndx_paper_loop = loopRec;
      await saveRuntime(DATA_ROOT, r);
    });
    log(`paper 5m call (${inst.data_symbol}): ${ev.call.paper_id} bar=${ev.call.bar_time} close=${ev.call.bar_close_at} decision=${ev.call.decision_action} paper=${ev.call.paper_action} score=${ev.call.score_status}${ev.call.paper_action === 'take' ? ' lot=' + ev.call.paper_lot + ' fixed_risk=$' + Risk.FIXED_RISK_USD + ' risk_mult=' + (ev.call.risk_multiplier != null ? ev.call.risk_multiplier : 1) + 'x risk_budget=$' + (ev.call.risk_budget_usd != null ? ev.call.risk_budget_usd : Risk.FIXED_RISK_USD) + ' stop_dist=' + ev.call.stop_distance_points + 'pts risk_at_stop=$' + ev.call.risk_usd + ' confidence=' + JSON.stringify(ev.call.confidence_reason || '') : ''}${ev.call.paper_block_reasons && ev.call.paper_block_reasons.length ? ' blocked=' + ev.call.paper_block_reasons.join(' | ') : ''} strategy=stop${strategy.stop_atr_multiple}x(target:${strategy.target_rule_label || strategy.target_rule}(${strategy.target_rule_source || 'fixed'}),avoid:${strategy.avoid_sides.join('|') || 'none'},closed:${learning.sample.closed}) reason=${String(ev.call.reason || '').slice(0, 180)}`);
    if (ev.call.learned_side_note) log(`paper 5m side noted (not skipped) [${inst.data_symbol}]: ${ev.call.paper_id} ${ev.call.learned_side_note.reason}`);
    try { await maybeCreateLiveIntent(ev.call, inst, Date.now()); } catch (err) { log('live intent error (Account B)', (err && err.message) || err); }
    try { await maybeCreateLiveAIntent(ev.call, inst, Date.now()); } catch (err) { log('live intent error (Account A)', (err && err.message) || err); }
    try { await maybeCreateSimBIntent(ev.call, inst, Date.now()); } catch (err) { log('simB intent error', (err && err.message) || err); }
    try {
      await manageOpenTradesOnCycle({ bars1m: bars, inst, nowMs: Date.now() });
    } catch (err) {
      log('trade management error', (err && err.message) || err);
    }
    await runPaperScoringInner({ force: false });
    return { call: ev.call, bar_t: ev.bar_t };
  } catch (err) {
    log('paper 5m loop error', (err && err.message) || err);
    return null;
  }
}

/* R1 sweep paper loop: separate strategy, separate loop, paper only. One
 * evaluation per cash session 10:00-10:05 ET on closed 5m NDX-USD-PERP bars:
 * 5m bars 09:30-09:55 plus the causal overnight range 18:00-09:25 ET. It writes
 * an R1 take or skip to the same paper ledger with strategy_name='r1_sweep' and
 * never calls maybeCreateLiveIntent/maybeCreateLiveAIntent. */
async function r1PaperLoopTick() {
  return enqueuePaperOp(() => r1PaperLoopTickInner());
}

async function r1PaperLoopTickInner() {
  try {
    const nowMs = Date.now();
    const p = Risk.nyParts(nowMs);
    const mins = p.minuteOfDay + p.S / 60;
    if (p.weekday < 1 || p.weekday > 5) return { skipped: true, reason: 'weekend — R1 does not evaluate' };
    if (!(mins >= 10 * 60 && mins < 10 * 60 + 5)) return { skipped: true, reason: 'outside R1 evaluation window 10:00-10:05 ET' };
    const sessionDate = p.dateKey;
    const alertId = 'eval-r1-' + sessionDate;
    const calls = await readPaperCalls(DATA_ROOT);
    if (calls.some((c) => c && strategyNameOfCall(c) === PAPER_STRATEGY_R1 && (c.alert_id === alertId || c.session_date === sessionDate))) {
      return { skipped: true, duplicate: true, session_date: sessionDate, alert_id: alertId };
    }
    let bars = [];
    if (r1Klines5mCache.symbol === R1_SYMBOL && r1Klines5mCache.bars.length && nowMs - r1Klines5mCache.at < 8000) {
      bars = r1Klines5mCache.bars;
    } else {
      try {
        const res = await fetchKlines({ interval: '5m', limit: 1000, symbol: R1_SYMBOL });
        if (res.ok && res.bars.length) {
          bars = res.bars;
          r1Klines5mCache = { at: nowMs, symbol: R1_SYMBOL, bars };
        } else {
          log('paper R1 loop klines error (' + R1_SYMBOL + '): ' + (res && res.error ? res.error : 'empty'));
        }
      } catch (err) {
        log('paper R1 loop klines error (' + R1_SYMBOL + ')', (err && err.message) || err);
      }
    }
    if (!bars.length) return { skipped: true, reason: 'no 5m klines available for R1' };
    const rt = await readRuntime(DATA_ROOT);
    const ev = evaluateR1Call({ bars5: bars, nowMs, runtime: rt, quote: rt.last_quote || null, existingCalls: calls });
    if (!ev || ev.duplicate || !ev.call) {
      if (ev && ev.reason) log('paper R1 eval not recorded: ' + ev.reason);
      return ev || { skipped: true };
    }
    await appendPaperCall(DATA_ROOT, ev.call);
    const range = ev.call.r1 && ev.call.r1.overnight_range ? ev.call.r1.overnight_range : null;
    await enqueueWrite(async () => {
      const r = await readRuntime(DATA_ROOT);
      r.r1_paper = {
        strategy_name: R1_STRATEGY,
        strategy_label: R1_LABEL,
        loop: 'r1_paper',
        mode: 'paper_only',
        symbol: R1_SYMBOL,
        feed: 'NDX-USD-PERP 5m klines',
        eval_window_et: '10:00-10:05 ET',
        last_eval_at: ev.call.eval_at,
        last_eval_at_ms: ev.call.eval_at_ms,
        last_session_date: ev.call.session_date || sessionDate,
        last_call_id: ev.call.paper_id,
        last_decision: ev.call.decision_action,
        last_paper_action: ev.call.paper_action,
        last_reason: String(ev.call.reason || '').slice(0, 300),
        last_skip_reason: ev.call.r1 && ev.call.r1.skip_reason ? ev.call.r1.skip_reason : null,
        last_entry_bar_time: ev.call.entry_bar_time || null,
        last_entry_bar_price: ev.call.entry_bar_price !== undefined ? ev.call.entry_bar_price : null,
        last_overnight_range: range ? {
          from_et: range.from_et, to_et: range.to_et, bars_used: range.bars_used, bars_expected: range.bars_expected,
          first_bar_et: range.first_bar_et, last_bar_et: range.last_bar_et, last_bar_covers_et: range.last_bar_covers_et,
          high: range.high, low: range.low, complete: range.complete,
        } : null,
        sizing_assumption: ev.call.r1 && ev.call.r1.sizing_assumption ? ev.call.r1.sizing_assumption : ('R1 paper record uses room-based live sizing; ' + R1_SIZING_RULE_TEXT + '; assumed Account B room from runtime.account_snapshot (equity - $995 floor)'),
        live_order_path: false,
      };
      await saveRuntime(DATA_ROOT, r);
    });
    log(`paper R1 sweep call (${R1_SYMBOL}): ${ev.call.paper_id} session=${ev.call.session_date} decision=${ev.call.decision_action} paper=${ev.call.paper_action} side=${ev.call.side || '—'} entry_bar_price=${ev.call.entry_bar_price != null ? ev.call.entry_bar_price : '—'} overnight=${range ? range.bars_used + ' bars ' + (range.first_bar_et || '—') + ' -> ' + (range.last_bar_et || '—') + ' (' + (range.complete ? 'complete' : 'INCOMPLETE') + ')' : '—'} skip=${(ev.call.r1 && ev.call.r1.skip_reason) || '—'} sizing=${(ev.call.r1 && ev.call.r1.sizing_assumption) || '—'}`);
    await runPaperScoringInner({ force: false });
    return { call: ev.call, session_date: ev.session_date, alert_id: ev.alert_id };
  } catch (err) {
    log('paper R1 loop error', (err && err.message) || err);
    return null;
  }
}

async function schedulerTick() {
  try {
    await enqueueWrite(async () => {
      const res = await maybeWriteDailySummary(DATA_ROOT, Date.now());
      if (res.written) {
        log(`daily summary written at 16:05 ET: date=${res.summary.date_ny} trades=${res.summary.trades}`);
        await appendJsonLine(EXECUTIONS_FILE, {
          event: 'daily_summary_written',
          at: nowIso(),
          date_ny: res.summary.date_ny,
          summary: res.summary,
        });
      }
    });
  } catch (err) {
    log('daily summary scheduler error', (err && err.message) || err);
  }
  try {
    await runPaperScoring();
  } catch (err) {
    log('paper scoring scheduler error', (err && err.message) || err);
  }
  await heartbeatMonitor();
}

// ---------------------------------------------------------------------------
// Alerts, model decisions, executions, proofs
// ---------------------------------------------------------------------------
function decodePngDataUrl(dataUrl, tf) {
  if (typeof dataUrl !== 'string') throw new HttpError(400, `image ${tf}: dataUrl must be a string`);
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) throw new HttpError(400, `image ${tf}: expected a PNG data URL`);
  const b64 = dataUrl.slice(prefix.length);
  let buf;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch {
    throw new HttpError(400, `image ${tf}: invalid base64`);
  }
  if (buf.length < 100 || buf.length > MAX_IMAGE_BYTES) {
    throw new HttpError(400, `image ${tf}: PNG size out of range (${buf.length} bytes)`);
  }
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) throw new HttpError(400, `image ${tf}: not a PNG`);
  return buf;
}

function alertScoreSummary(entry) {
  const closeMs =
    (entry.candle && (entry.candle.close_time || (entry.candle.close_time_iso ? Date.parse(entry.candle.close_time_iso) : null))) ||
    (entry.candle_close_ny ? Date.parse(entry.candle_close_ny) : null);
  const nyDate = (entry.session && entry.session.ny_date) || (Number.isFinite(Number(closeMs)) ? nyParts(Number(closeMs)).dateKey : nyParts(Date.now()).dateKey);
  return {
    id: entry.id,
    alert_id: entry.id,
    created_at: entry.saved_at || nowIso(),
    updated_at: nowIso(),
    ny_date: nyDate,
    test: entry.test === true,
    alert: {
      level_type: entry.level_type || null,
      level_label: entry.level_label || null,
      level_price: entry.level_price !== undefined ? entry.level_price : entry.level || null,
      direction_hint: entry.direction_hint || null,
      close_price: entry.close_price !== undefined ? entry.close_price : entry.price,
      atr_14: entry.atr_14 !== undefined ? entry.atr_14 : null,
      candle_close_ny: entry.candle_close_ny || null,
    },
  };
}

function conciseDecision(dec) {
  if (!dec) return null;
  return {
    status: dec.status,
    action: dec.action,
    side: dec.side,
    entry_type: dec.entry_type,
    entry: dec.entry,
    stop: dec.stop,
    target: dec.target,
    lot: dec.lot,
    reason: dec.reason,
    source: dec.source,
    model: dec.model || null,
    raw_response: dec.raw_response || null,
    validation: dec.validation || null,
    at: dec.at || null,
    decided_at_ms: dec.decided_at_ms || null,
    duration_ms: dec.duration_ms || null,
    timeout_ms: dec.timeout_ms || null,
    prompt: dec.prompt_log
      ? {
          provider: dec.prompt_log.provider,
          model: dec.prompt_log.model,
          built_at: dec.prompt_log.built_at,
          rules_sha256: dec.prompt_log.rules_sha256,
          image_paths: dec.prompt_log.image_paths,
          journal_has_full_prompt: true,
        }
      : null,
    caps_precheck: dec.caps_precheck || null,
  };
}

async function saveAlert(body) {
  const alert = body && body.alert;
  if (!alert || typeof alert !== 'object' || Array.isArray(alert)) throw new HttpError(400, 'alert object is required');
  const imagesInput = Array.isArray(body.images) ? body.images : [];
  if (imagesInput.length > 3) throw new HttpError(400, 'at most 3 chart images');
  const seenTf = new Set();
  const decoded = [];
  for (const img of imagesInput) {
    const tf = img && img.timeframe;
    if (!ALLOWED_TIMEFRAMES.includes(tf)) throw new HttpError(400, `bad timeframe: ${tf}`);
    if (seenTf.has(tf)) throw new HttpError(400, `duplicate timeframe: ${tf}`);
    seenTf.add(tf);
    decoded.push({ tf, buf: decodePngDataUrl(img.dataUrl, tf) });
  }
  const incomingId = typeof alert.id === 'string' ? alert.id.trim() : '';
  const id = /^[A-Za-z0-9_-]{6,80}$/.test(incomingId) ? incomingId : `alert-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;

  const result = await enqueueWrite(async () => {
    const entries = await readJournalEntries(DATA_ROOT);
    const existing = entries.find((e) => e.id === id);
    if (existing) {
      log(`alert duplicate ignored: id=${id}`);
      return { duplicate: true, id, entry: existing, charts: existing.charts || {} };
    }
    const rt = await readRuntime(DATA_ROOT);
    const charts = {};
    for (const { tf, buf } of decoded) {
      const filename = `${id}-${tf}.png`;
      await fs.writeFile(path.join(CHARTS_DIR, filename), buf);
      charts[tf] = `charts/${filename}`;
    }
    const entry = {
      ...alert,
      id,
      schema: 'vest-bot-journal-v3',
      stage: 3,
      read_only: false,
      trading_enabled: rt.armed === true,
      test: alert.test === true,
      saved_at: nowIso(),
      charts,
      decision: null,
      outcome: null,
      execution: null,
    };
    if (!entry.created_at_ny) entry.created_at_ny = entry.created_at || entry.saved_at;
    await appendJsonLine(JOURNAL_FILE, entry);
    log(`alert saved: id=${id} test=${entry.test} level=${entry.level_type} charts=${Object.keys(charts).join(',') || 'none'} -> model decision queued`);
    return { duplicate: false, id, entry, charts };
  });

  if (!result.duplicate) {
    await enqueueWrite(async () => {
      await upsertScorecardEntry(DATA_ROOT, id, (e) => {
        const summary = alertScoreSummary(result.entry);
        e.test = summary.test;
        e.ny_date = summary.ny_date;
        e.alert = summary.alert;
        e.created_at = e.created_at || summary.created_at;
      });
    });
    enqueueDecision(id);
  }
  return result;
}

async function runChatDecision({ alertId, entry, settings, providerCfg, accountContext, quote, promptNow }) {
  const started = Date.now();
  const timeoutMs = providerCfg.timeoutMs;
  const modelName = providerCfg.model || CHAT_PROVIDER_MODEL;
  const makeSkip = (reason, extra) => {
    const decision = Object.assign(
      {
        status: 'skip', action: 'skip', side: 'long', entry_type: 'market', entry: null, stop: 0, target: 0, lot: 0,
        reason, source: 'safety_skip', decided_by: 'chat',
        model: { provider: 'chat', model: modelName, provider_ok: false, ok: false, error: reason },
        raw_response: null, parsed: null,
        validation: { valid: false, errors: [reason], late: false },
        at: new Date().toISOString(), decided_at_ms: Date.now(), duration_ms: Date.now() - started, timeout_ms: timeoutMs,
        prompt_log: null,
      },
      extra || {}
    );
    return {
      decision,
      model_status: {
        ok: false, provider_ok: false, provider: 'chat', model: modelName,
        checked_at: new Date().toISOString(), error: reason, detail: reason,
        duration_ms: decision.duration_ms, raw_preview: null,
      },
    };
  };
  let prepared;
  try {
    prepared = await buildDecisionPrompt({ alert: entry, dataRoot: DATA_ROOT, nowMs: promptNow, accountContext, quote });
  } catch (err) {
    return makeSkip('chat prompt build failed: ' + String((err && err.message) || err).slice(0, 300));
  }
  if (!prepared.rules.ok) return makeSkip('chat decision skipped: ' + prepared.rules.error);
  const missing = prepared.charts.filter((c) => !c.exists);
  if (missing.length) return makeSkip('chat decision skipped: missing chart PNG(s): ' + missing.map((c) => c.timeframe).join(', '));
  const decisionLog = {
    provider: 'chat', model: modelName, timeout_ms: timeoutMs, built_at: new Date(promptNow).toISOString(),
    rules_sha256: prepared.rules.sha256, rules_error: null,
    system_prompt: prepared.promptLog.system_prompt, user_prompt: prepared.promptLog.user_prompt,
    chart_paths: prepared.promptLog.chart_paths,
    image_paths: prepared.charts.map((c) => ({ timeframe: c.timeframe, path: c.path, exists: c.exists })),
    memory_snapshot: prepared.memory, account_context: accountContext,
    quote_context: prepared.quoteContext, klines_notes: prepared.promptLog.klines_notes,
  };
  const nowMs = Date.now();
  const pending = {
    alert_id: alertId, test: entry.test === true, status: 'pending',
    created_at: new Date(nowMs).toISOString(), created_at_ms: nowMs,
    expires_at: new Date(nowMs + timeoutMs).toISOString(), expires_at_ms: nowMs + timeoutMs,
    timeout_ms: timeoutMs, model: modelName,
    system_prompt: decisionLog.system_prompt, user_prompt: decisionLog.user_prompt,
    prompt_text: decisionLog.system_prompt + '\n\n===== USER MESSAGE =====\n' + decisionLog.user_prompt,
    chart_paths: decisionLog.chart_paths, account_context: accountContext, quote_context: prepared.quoteContext,
    rules_sha256: prepared.rules.sha256, prompt_log: decisionLog,
    resolve: null, timer: null,
  };
  pendingAlerts.set(alertId, pending);
  log(`chat pending alert: alert=${alertId} test=${entry.test === true} timeout=${timeoutMs}ms charts=${prepared.charts.map((c) => c.timeframe).join(',')}`);
  const outcome = await new Promise((resolve) => {
    pending.resolve = resolve;
    pending.timer = setTimeout(() => resolve({ timeout: true }), timeoutMs);
  });
  clearTimeout(pending.timer);
  if (outcome && outcome.timeout) {
    const duration = Date.now() - started;
    pending.status = 'expired';
    pending.decided_by = 'timeout';
    pending.decided_at = nowIso();
    pending.duration_ms = duration;
    const reason = `chat decision timeout: no decision within ${timeoutMs}ms — safety skip`;
    pending.decision_summary = { action: 'skip', source: 'safety_skip', reason };
    const decision = {
      status: 'skip', action: 'skip', side: 'long', entry_type: 'market', entry: null, stop: 0, target: 0, lot: 0,
      reason, source: 'safety_skip', decided_by: 'chat',
      model: { provider: 'chat', model: modelName, provider_ok: false, ok: false, error: 'timeout' },
      raw_response: null, parsed: null,
      validation: { valid: false, errors: ['timeout'], late: false },
      at: new Date().toISOString(), decided_at_ms: Date.now(), duration_ms: duration, timeout_ms: timeoutMs,
      prompt_log: decisionLog,
    };
    return {
      decision,
      model_status: {
        ok: false, provider_ok: false, provider: 'chat', model: modelName,
        checked_at: new Date().toISOString(), error: reason, detail: reason,
        duration_ms: duration, raw_preview: null,
      },
    };
  }
  return { decision: outcome.decision, model_status: outcome.model_status };
}

/* ---------------- Readiness dry run (test entry + test manage, no orders) ---------------- */
function syntheticReadinessBars(intervalMs, count, base, nowMs) {
  const lastT = Math.floor(nowMs / intervalMs) * intervalMs - intervalMs;
  const bars = [];
  for (let i = 0; i < count; i++) {
    const t = lastT - (count - 1 - i) * intervalMs;
    const drift = (i - count / 2) * 0.05;
    const o = base + drift;
    const c = o + (i % 2 === 0 ? 0.75 : -0.25);
    const h = Math.max(o, c) + 1;
    const l = Math.min(o, c) - 1;
    bars.push({ t, o: round6(o), h: round6(h), l: round6(l), c: round6(c), v: 100 });
  }
  return bars;
}

async function fetchReadinessBars(symbol, nowMs) {
  const safeFetch = (o) => fetchKlines(o).catch((e) => ({ ok: false, error: String((e && e.message) || e), bars: [] }));
  const [r1, r5, r15, r1h, r4hRaw] = await Promise.all([
    safeFetch({ interval: '1m', limit: 120, symbol }),
    safeFetch({ interval: '5m', limit: 120, symbol }),
    safeFetch({ interval: '15m', limit: 120, symbol }),
    safeFetch({ interval: '1h', limit: 120, symbol }),
    safeFetch({ interval: '4h', limit: 120, symbol }),
  ]);
  let r4h = r4hRaw;
  if (!r4h || !r4h.ok || !r4h.bars || !r4h.bars.length) r4h = await safeFetch({ interval: '240m', limit: 120, symbol });
  const base = 28000;
  const fb = (ms, n) => syntheticReadinessBars(ms, n, base, nowMs);
  return {
    bars1m: r1.ok && r1.bars && r1.bars.length ? r1.bars : fb(60000, 60),
    bars5: r5.ok && r5.bars && r5.bars.length ? r5.bars : fb(300000, 60),
    bars15: r15.ok && r15.bars && r15.bars.length ? r15.bars : fb(900000, 60),
    bars1h: r1h.ok && r1h.bars && r1h.bars.length ? r1h.bars : fb(3600000, 60),
    bars4h: r4h.ok && r4h.bars && r4h.bars.length ? r4h.bars : fb(14400000, 30),
    source: r1.ok && r5.ok && r15.ok && r1h.ok ? 'vest_klines' : 'synthetic_fallback',
  };
}

async function finishReadinessRequest(pending, outcome) {
  if (!pending || pending.status !== 'pending') return { ok: false, conflict: true, error: 'readiness request already decided or expired: ' + (pending && pending.request_id) };
  const now = Date.now();
  const duration = now - pending.created_at_ms;
  if (pending.timer) clearTimeout(pending.timer);
  let valid = false;
  let action = 'timeout';
  let errors = [];
  let reason = null;
  let parsed = null;
  let raw = null;
  if (outcome && outcome.timeout) {
    pending.status = 'expired';
    pending.decided_by = 'timeout';
    errors = ['timeout'];
    reason = `readiness ${pending.kind} timeout after ${pending.timeout_ms}ms (dry run, no order)`;
  } else {
    pending.status = 'decided';
    pending.decided_by = 'chat';
    raw = outcome && typeof outcome.raw === 'string' ? outcome.raw : '';
    pending.raw_response = raw.slice(0, 8000);
    const v = pending.kind === 'entry' ? validateEntryReply(raw, pending.validation_ctx) : validateManageReply(raw, pending.validation_ctx);
    valid = v.valid === true;
    action = valid ? v.action : 'invalid';
    errors = v.errors || [];
    reason = valid ? v.decision.reason : ('invalid AI ' + pending.kind + ' answer: ' + errors.join('; '));
    parsed = valid ? v.decision : null;
  }
  const decision = {
    kind: pending.kind, action, status: valid ? 'validated_dry_run' : 'failed_dry_run', source: valid ? 'chat' : 'safety_skip', decided_by: 'chat',
    request_id: pending.request_id, test: true, dry_run: true, order_created: false, trade_modified: false,
    reason: reason || ('invalid: ' + errors.join('; ')), raw_response: raw ? raw.slice(0, 8000) : null, parsed,
    validation: { valid, errors, late: false }, duration_ms: duration, timeout_ms: pending.timeout_ms, at: new Date(now).toISOString(),
  };
  pending.decided_at = pending.decided_at || new Date(now).toISOString();
  pending.duration_ms = duration;
  pending.decision_summary = { action, source: decision.source, reason: decision.reason };
  await recordBrainDecisionLog(pending.kind, decision);
  await enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    const ab = rt.ai_brain && typeof rt.ai_brain === 'object' ? rt.ai_brain : {};
    const rd = ab.readiness && typeof ab.readiness === 'object' && ab.readiness.id === pending.readiness_id
      ? ab.readiness : { id: pending.readiness_id, dry_run: true, orders_created: 0, trade_modified: false, started_at: pending.readiness_started_at || new Date(now).toISOString(), entry: null, manage: null };
    rd[pending.kind] = { request_id: pending.request_id, answered: true, valid: valid === true, action, reason: decision.reason, errors, duration_ms: duration, at: decision.at };
    rd.dry_run = true;
    rd.orders_created = 0;
    rd.trade_modified = false;
    rd.passed = !!(rd.entry && rd.entry.answered === true && rd.entry.valid === true && rd.manage && rd.manage.answered === true && rd.manage.valid === true);
    rd.completed_at = rd.passed ? new Date(now).toISOString() : null;
    rd.note = rd.passed
      ? 'Readiness dry run passed: test entry and test manage requests answered and validated end to end; no order created, no trade modified.'
      : 'Readiness dry run in progress or failed: answer the pending test request(s); no order created, no trade modified.';
    ab.readiness = rd;
    rt.ai_brain = ab;
    await saveRuntime(DATA_ROOT, rt);
  });
  log(`AI readiness ${pending.kind}: ${valid ? 'VALID' : 'FAILED'} action=${action} dry_run=true order_created=false request=${pending.request_id} reason=${String(decision.reason || '').slice(0, 200)}`);
  return { ok: true, request_id: pending.request_id, kind: pending.kind, decision, model_status: brainModelStatus(decision), dry_run: true, order_created: false, trade_modified: false };
}

async function startBrainReadiness() {
  for (const p of Array.from(pendingBrain.values())) {
    if (p.test === true && p.status === 'pending') {
      if (p.timer) clearTimeout(p.timer);
      pendingBrain.delete(p.request_id);
    }
  }
  const now = Date.now();
  const settings = sanitizeSettings(await readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS));
  const rules = await loadRules(DATA_ROOT);
  const bars = await fetchReadinessBars(Risk.SYMBOL, now);
  const quote = { bid: 28024.5, ask: 28025.5, spread: 1, mid: 28025, at: new Date(now).toISOString(), at_ms: now, source: 'readiness_synthetic' };
  const accountContext = {
    account_number: LIVEA_NUMBER, dry_run_test: true, equity_usd: 1040, hard_floor_usd: 1030, max_drawdown_limit: 1030, room_usd: 10,
    risk_fraction_default: Risk.RISK_FRACTION_DEFAULT, risk_fraction_min: Risk.RISK_FRACTION_MIN, risk_fraction_max: Risk.RISK_FRACTION_MAX,
    full_room_loss_usd: 10, default_risk_budget_usd: 5, full_room_loss_note: 'readiness dry run synthetic room; no order, no trade change',
    note: 'readiness dry run: synthetic context, no order, no trade change',
  };
  const setupCall = {
    paper_id: 'readiness-entry-test', alert_id: 'readiness-entry-test', instrument: 'ndx', data_symbol: Risk.SYMBOL,
    side: 'long', entry: 28000, stop: 27950, target: 28100, planned_r: 2, risk_multiplier: 1, risk_budget_usd: Risk.FIXED_RISK_USD,
    reason: 'readiness test setup (dry run, no order)',
    alert: { level_type: 'round_100', level_label: 'Round 100 (28000) readiness test', level_price: 27995, atr_14: 33, close_price: 28000, premarket: { high: 28100, low: 27900 } },
  };
  const entryPrompt = buildEntryPrompt({
    call: setupCall, inst: { id: 'ndx', data_symbol: Risk.SYMBOL }, bars1m: bars.bars1m, bars5: bars.bars5, bars15: bars.bars15,
    bars1h: bars.bars1h, bars4h: bars.bars4h, accountContext, quote, rulesText: rules.ok ? rules.text : '', nowMs: now,
  });
  const openTrade = {
    journal_id: 'readiness-test-trade', paper_call_id: 'readiness-entry-test', side: 'long', lots: 0.1, lot: 0.1,
    entry_price: 28000, stop: 27950, target: 28100, opened_at: new Date(now - 10 * 60000).toISOString(), planned_risk_usd: Risk.FIXED_RISK_USD,
    reason: 'readiness test trade (dry run, no order)',
  };
  const mgmt = { version: MANAGE_VERSION, setup_level: 27995, setup_type: 'round_100', original_stop: 27950, original_target: 28100, target_source: 'initial', extensions: 0, failed_extensions: 0, stop_trails: 0, failed_stop_trails: 0, history: [] };
  const managePrompt = buildManagePrompt({
    openTrade, management: mgmt, accountContext, quote, bars1m: bars.bars1m, bars5: bars.bars5, bars15: bars.bars15,
    bars1h: bars.bars1h, bars4h: bars.bars4h, rulesText: rules.ok ? rules.text : '', nowMs: now, price: 28025,
  });
  const readinessId = 'readiness-' + now.toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const timeoutMs = Math.max(60000, Math.min(180000, Number(settings.ai_entry_timeout_ms) || 120000));
  const stamp = now.toString(36) + '-' + crypto.randomBytes(2).toString('hex');
  const entryReqId = 'brain-ready-entry-' + stamp;
  const manageReqId = 'brain-ready-manage-' + stamp;
  const mk = (kind, requestId, prompt, validationCtx) => ({
    kind, request_id: requestId, test: true, dry_run: true, status: 'pending',
    readiness_id: readinessId, readiness_started_at: new Date(now).toISOString(),
    created_at: new Date(now).toISOString(), created_at_ms: now,
    expires_at: new Date(now + timeoutMs).toISOString(), expires_at_ms: now + timeoutMs,
    timeout_ms: timeoutMs, model: CHAT_PROVIDER_MODEL,
    system_prompt: prompt.system_prompt, user_prompt: prompt.user_prompt, prompt_text: prompt.prompt_text,
    context: kind === 'entry'
      ? { setup: prompt.setup, levels_context: prompt.levels_context, request_block: prompt.request_block, reply_shape: prompt.reply_shape }
      : { trade: prompt.trade, management: prompt.management, levels_context: prompt.levels_context, request_block: prompt.request_block, reply_shape: prompt.reply_shape },
    reply_shape: prompt.reply_shape, prompt_log: prompt, validation_ctx: validationCtx,
  });
  const entryPending = mk('entry', entryReqId, entryPrompt, { setupSide: 'long', setupEntry: 28000, equityUsd: 1040, roomUsd: 10, hardFloorUsd: 1030 });
  const managePending = mk('manage', manageReqId, managePrompt, { side: 'long', entry: 28000, stop: 27950, target: 28100, price: 28025, extensions: 0, failedExtensions: 0, stopTrails: 0, failedStopTrails: 0, maxExtensions: MANAGE_RULES.max_target_extensions, maxFailedExtensions: MANAGE_RULES.max_failed_extensions, maxFailedEdits: MANAGE_RULES.max_failed_extensions });
  for (const p of [entryPending, managePending]) {
    p.finish = (outcome) => finishReadinessRequest(p, outcome);
    p.timer = setTimeout(() => { p.finish({ timeout: true }).catch((err) => log('AI readiness timeout error', (err && err.message) || err)); }, timeoutMs);
    if (p.timer.unref) p.timer.unref();
    pendingBrain.set(p.request_id, p);
  }
  prunePendingBrain();
  await enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    const ab = rt.ai_brain && typeof rt.ai_brain === 'object' ? rt.ai_brain : {};
    ab.readiness = {
      id: readinessId, started_at: new Date(now).toISOString(), dry_run: true, orders_created: 0, trade_modified: false,
      bars_source: bars.source, passed: false,
      entry: { request_id: entryReqId, answered: false, valid: false, action: null, reason: null },
      manage: { request_id: manageReqId, answered: false, valid: false, action: null, reason: null },
      note: 'Readiness dry run started: answer the test entry and test manage requests through the normal poll/post loop; no order created, no trade modified.',
    };
    rt.ai_brain = ab;
    await saveRuntime(DATA_ROOT, rt);
  });
  log(`AI readiness started: id=${readinessId} entry_request=${entryReqId} manage_request=${manageReqId} timeout=${timeoutMs}ms dry_run=true bars=${bars.source}`);
  const st = await readinessStatus();
  return Object.assign({}, st, { entry_request_id: entryReqId, manage_request_id: manageReqId });
}

async function readinessStatus() {
  const rt = await readRuntime(DATA_ROOT);
  const ab = rt.ai_brain && typeof rt.ai_brain === 'object' ? rt.ai_brain : {};
  const rd = ab.readiness && typeof ab.readiness === 'object' ? ab.readiness : {
    status: 'not_started', dry_run: true, orders_created: 0, trade_modified: false, passed: false,
    entry: null, manage: null, note: 'No readiness dry run yet. POST /api/brain/readiness to start one.',
  };
  const pendingTests = Array.from(pendingBrain.values()).filter((p) => p.test === true && p.status === 'pending').map((p) => ({ kind: p.kind, request_id: p.request_id, expires_at: p.expires_at, timeout_ms: p.timeout_ms }));
  return Object.assign({ ok: true }, rd, { pending_test_requests: pendingTests, orders_created: 0, trade_modified: false, dry_run: true });
}

async function processAlertDecision(alertId) {
  try {
    const entries = await readJournalEntries(DATA_ROOT);
    const entry = entries.find((e) => e.id === alertId);
    if (!entry) { log(`decision skipped: alert ${alertId} not found`); return; }
    if (entry.decision && entry.decision.attempted_at) {
      log(`decision already present for ${alertId}; skipping repeat call`);
      return;
    }
    const settingsRaw = await readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS);
    const settings = sanitizeSettings(settingsRaw);
    const providerCfg = resolveDecisionProvider(settings);
    log(`decision start: alert=${alertId} test=${entry.test === true} provider=${providerCfg.name} model=${providerCfg.model}`);
    const rtForPrompt = await readRuntime(DATA_ROOT);
    const promptNow = Date.now();
    rollDayIfNeeded(rtForPrompt, promptNow);
    const accountContext = buildAccountContext(rtForPrompt, promptNow);
    const quote = quoteForPrompt(rtForPrompt, entry, promptNow);
    let decision;
    let model_status;
    if (providerCfg.name === 'chat') {
      const chatRes = await runChatDecision({ alertId, entry, settings, providerCfg, accountContext, quote, promptNow });
      decision = chatRes.decision;
      model_status = chatRes.model_status;
    } else {
      const modelRes = await runModelDecision({
        alert: entry,
        dataRoot: DATA_ROOT,
        nowMs: promptNow,
        accountContext,
        quote,
        settings,
      });
      decision = modelRes.decision;
      model_status = modelRes.model_status;
    }
    decision.attempted_at = nowIso();
    await enqueueWrite(async () => {
      const rt = await readRuntime(DATA_ROOT);
      const proofs = await readProofs(DATA_ROOT);
      rollDayIfNeeded(rt, Date.now());
      // Server-side cap precheck from the last fresh Vest snapshot (defence in depth).
      const snap = rt.account_snapshot || {};
      const snapFresh = isSnapshotFresh(snap, Date.now());
      const precheck = Risk.evaluateCaps({
        accountNumber: snap.account_number,
        accountId: snap.account_id,
        accountType: snap.account_type || 'Funded',
        equity: snapFresh ? finiteOrNull(snap.equity) : null,
        maxDrawdownLimit: snapFresh ? finiteOrNull(snap.max_drawdown_limit) : null,
        dayStartEquity: finiteOrNull(rt.day_start_equity),
        tradesToday: Number(rt.trades_today) || 0,
        openPositions: Number(snap.open_positions) || 0,
        test: entry.test === true,
        paused: liveBFloor(rt).hit || rt.armed !== true || rt.stop_requested === true || liveBStop(rt).stop_requested === true,
        dayRealizedPnlUsd: finiteOrNull(rt.live_day_realized_pnl_usd) || 0,
        requireWindow: true,
        nowMs: Date.now(),
        modelOk: model_status.ok === true,
        decisionValid: decision.validation && decision.validation.valid === true,
        entryPrice: decision.entry_type === 'limit' && decision.entry ? decision.entry : Number(entry.close_price !== undefined ? entry.close_price : entry.price),
        stopPrice: decision.stop,
        requestedLot: decision.lot,
        marketFreshMs: rt.last_heartbeat_at ? Date.now() - Date.parse(rt.last_heartbeat_at) : 999999,
      });
      decision.caps_precheck = {
        allowed: precheck.allowNewTrade && decision.action === 'trade',
        armed: rt.armed === true,
        dry_run: rt.dry_run === true,
        reasons: precheck.reasons,
        sizing: precheck.sizing,
        risk_cap: precheck.riskCap || null,
        max_loss_usd: precheck.maxLossUsd !== undefined ? precheck.maxLossUsd : null,
        checked_at: nowIso(),
      };
      await updateJournalEntry(DATA_ROOT, alertId, (e) => ({
        decision,
        decided_at: decision.at,
        stage: 3,
        trading_enabled: rt.armed === true,
      }));
      await upsertScorecardEntry(DATA_ROOT, alertId, (e) => ({
        decision: conciseDecision(decision),
        ny_date: (entry.session && entry.session.ny_date) || e.ny_date,
        test: entry.test === true,
      }));
      try {
        const pr = await recordPaperCall({
          dataRoot: DATA_ROOT,
          entry,
          decision,
          runtime: rt,
          nowMs: Date.now(),
          quote: rt.last_quote || entry.quote || null,
        });
        if (pr && pr.created) log(`paper call recorded: ${pr.call.paper_id} decision=${pr.call.decision_action} paper_action=${pr.call.paper_action} status=${pr.call.score_status}`);
        await refreshPaperViews();
      } catch (perr) {
        log('paper ledger error', (perr && perr.message) || perr);
      }
      rt.model_status = model_status;
      const modelAttempted = decision.attempted_at;
      let changedRuntime = false;
      if (model_status.ok === true && decision.validation && decision.validation.valid === true) {
        proofs.model_call_ok = true;
        proofs.model_call_at = nowIso();
        proofs.model_call_summary = {
          alert_id: alertId,
          test: entry.test === true,
          provider: model_status.provider,
          model: model_status.model,
          action: decision.action,
          side: decision.side,
          reason: decision.reason,
          raw_preview: (decision.raw_response || '').slice(0, 600),
          validation_valid: true,
          at: modelAttempted,
        };
        changedRuntime = true;
      } else {
        changedRuntime = true;
      }
      await saveRuntime(DATA_ROOT, rt);
      if (changedRuntime) await saveProofs(DATA_ROOT, proofs);
    });
    log(
      `decision done: alert=${alertId} status=${decision.action} source=${decision.source} provider=${model_status.provider} model_ok=${model_status.ok} duration=${decision.duration_ms}ms reason=${String(decision.reason || '').slice(0, 140)}`
    );
  } catch (err) {
    log('decision worker ERROR', alertId, (err && err.stack) || String(err));
  }
}

/* Close of a live trade on Account A: journal, scorecard, paper call
 * live_accounts['1001'], Account A realized P&L and runtime open trade. Never
 * touches Account B P&L, stops or auto re-arm. */
async function recordLiveAClose(body, alertId, rt, record) {
  const outcome = Object.assign(
    { closed: true, live: true, account_number: LIVEA_NUMBER, recorded_at: nowIso() },
    body.outcome && typeof body.outcome === 'object' ? body.outcome : body,
    { account_number: LIVEA_NUMBER, account_id: LIVEA_ID }
  );
  const paperCallId = clipped(body.paper_call_id || outcome.paper_call_id, 120) || null;
  const journalId = body.journal_id ? clipped(body.journal_id, 160) : ('live-1001-' + (paperCallId || alertId || String(outcome.order_id || Date.now())));
  const pnl = finiteOrNull(outcome.pnl_usd);
  const closedAt = outcome.closed_at || nowIso();
  const realizedPnl = finiteOrNull(outcome.realized_pnl_usd !== undefined ? outcome.realized_pnl_usd : outcome.realized_price_pnl_usd);
  const feesUsd = finiteOrNull(outcome.fees_usd);
  const closedEntry = finiteOrNull(outcome.entry_price);
  const l = ensureLiveA(rt);
  const priorOtClose = l.open_trade && l.open_trade.live === true ? l.open_trade : null;
  const closeIsBtc = (priorOtClose && priorOtClose.instrument === 'btc') || priorOtClose && priorOtClose.symbol === 'BTC-PERP' || body.instrument === 'btc' || outcome.instrument === 'btc' || body.symbol === 'BTC-PERP' || outcome.symbol === 'BTC-PERP';
  const closeInst = closeIsBtc ? BTC_INSTRUMENT : NDX_INSTRUMENT;
  if (l.open_trade && l.open_trade.manage && Array.isArray(l.open_trade.manage.history) && l.open_trade.manage.history.length) {
    if (!Array.isArray(outcome.management)) outcome.management = l.open_trade.manage.history.slice(-40);
    if (outcome.managed !== true && l.open_trade.manage.target_source && l.open_trade.manage.target_source !== 'initial') {
      outcome.target_source = l.open_trade.manage.target_source;
    }
    if (outcome.trail_exit_level === undefined && l.open_trade.manage.trail_exit_level !== undefined) {
      outcome.trail_exit_level = l.open_trade.manage.trail_exit_level;
    }
  }
  if (!Array.isArray(rt.live_closed_journal_ids)) rt.live_closed_journal_ids = [];
  if (!rt.live_closed_journal_ids.includes(journalId)) {
    rt.live_closed_journal_ids.push(journalId);
    if (pnl !== null) l.realized_pnl_usd = round6((finiteOrNull(l.realized_pnl_usd) || 0) + pnl);
  }
  const closedPatch = {
    status: 'closed',
    closed_at: closedAt,
    account_number: LIVEA_NUMBER,
    account_id: LIVEA_ID,
    exit_price: finiteOrNull(outcome.exit_price),
    exit_reason: outcome.exit_reason || null,
    pnl_usd: pnl,
    realized_pnl_usd: realizedPnl,
    fees_usd: feesUsd,
    readback_missing_exit: outcome.readback_missing_exit === true,
    exit_unknown: outcome.exit_unknown === true,
    instrument: closeInst.id,
    symbol: closeInst.data_symbol,
    data_symbol: closeInst.data_symbol,
    display_symbol: closeInst.display_symbol,
  };
  if (closedEntry !== null) closedPatch.entry_price = closedEntry;
  const entries = await readJournalEntries(DATA_ROOT);
  const prior = entries.find((e) => e && e.id === journalId);
  if (prior) {
    await updateJournalEntry(DATA_ROOT, journalId, (e) => ({
      outcome,
      execution: Object.assign({}, e.execution || {}, closedPatch),
      live: true,
      account_number: LIVEA_NUMBER,
      account_id: LIVEA_ID,
      paper_call_id: paperCallId,
      stage: 3,
    }));
  } else {
    const je = {
      id: journalId, schema: 'vest-bot-journal-v3', stage: 3, kind: 'live_trade', live: true, test: false,
      account_number: LIVEA_NUMBER, account_id: LIVEA_ID, paper_call_id: paperCallId,
      created_at: closedAt, created_at_ny: closedAt, saved_at: nowIso(),
      symbol: closeInst.display_symbol, data_symbol: closeInst.data_symbol, instrument: closeInst.id,
      level_type: 'live_5m_call', level_label: 'Live 5m call (Account A' + ')',
      direction_hint: outcome.side === 'short' ? 'short' : 'long',
      price: closedEntry, close_price: closedEntry,
      decision: null, execution: closedPatch, outcome, reason: outcome.reason || null,
    };
    await appendJsonLine(JOURNAL_FILE, je);
  }
  await upsertScorecardEntry(DATA_ROOT, journalId, (e) => ({
    outcome,
    execution: Object.assign({}, e.execution || {}, closedPatch),
    live: true, account_number: LIVEA_NUMBER, paper_call_id: paperCallId,
  }));
  await setPaperCallLive(paperCallId, {
    status: 'closed', account_number: LIVEA_NUMBER, paper_call_id: paperCallId, journal_id: journalId,
    exit_price: finiteOrNull(outcome.exit_price), exit_reason: outcome.exit_reason || null,
    pnl_usd: pnl, realized_pnl_usd: realizedPnl, fees_usd: feesUsd, closed_at: closedAt, outcome,
  }, LIVEA_NUMBER);
  if (l.open_trade && (!l.open_trade.journal_id || l.open_trade.journal_id === journalId)) {
    l.open_trade = null;
    l.open_risk_usd = 0;
  }
  if (l.pending_exit && l.pending_exit.journal_id === journalId) l.pending_exit = null;
  if (l.flatten_request && (!l.flatten_request.journal_id || l.flatten_request.journal_id === journalId)) l.flatten_request = null;
  if (l.manage_request && (!l.manage_request.journal_id || l.manage_request.journal_id === journalId)) l.manage_request = null;
  await saveRuntime(DATA_ROOT, rt);
  log(`LIVE [Account A] position closed: journal=${journalId} entry=${closedEntry} exit=${finiteOrNull(outcome.exit_price)} fees=${feesUsd} realized_price=${realizedPnl} pnl=${pnl} reason=${outcome.exit_reason} closed_at=${closedAt}`);
  try { await refreshGraphOnly(); } catch (err) { log('memory graph refresh (Account A close) error', (err && err.message) || err); }
  return {
    ok: true, record, live: true, account_number: LIVEA_NUMBER, journal_id: journalId,
    runtime: {
      armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested,
      liveA: { account_number: LIVEA_NUMBER, armed: l.armed === true, drawdown_hit: l.drawdown_hit === true, realized_pnl_usd: finiteOrNull(l.realized_pnl_usd) || 0, open_trade: l.open_trade || null, flatten_request: l.flatten_request || null },
    },
  };
}

async function recordExecution(body) {
  if (!body || typeof body !== 'object' || !body.event) throw new HttpError(400, 'execution event required');
  const event = clipped(body.event, 60);
  const alertId = clipped(body.alert_id || body.alertId, 80);
  const record = { ...body, event, alert_id: alertId || null, received_at: nowIso() };
  delete record.prompt_log;
  return enqueueWrite(async () => {
    if (event === 'paper_stop_incident') {
      // One incident line per real stop transition; a repeat of the same active
      // stop reason is not written again.
      const incReason = clipped(body.reason || 'stop', 120);
      const rtInc = await readRuntime(DATA_ROOT);
      if (rtInc.paper_stop_incident_active === incReason) {
        return { ok: true, record: null, duplicate: true };
      }
      rtInc.paper_stop_incident_active = incReason;
      await saveRuntime(DATA_ROOT, rtInc);
    }
    await appendJsonLine(EXECUTIONS_FILE, record);
    const rt = await readRuntime(DATA_ROOT);
    rollDayIfNeeded(rt, Date.now());
    let changedRuntime = false;
    let proofsChanged = false;

    // Hard block: NO event tagged simB may ever touch Account A.
    if (isSimBRecord(body) && String(body.account_number || (body.outcome && body.outcome.account_number) || '').trim() === LIVEA_NUMBER) {
      log('SIM B HARD BLOCK: rejected a ' + event + ' tagged simB for Account A');
      return { ok: false, skipped: true, block: 'simB_route_account_A_forbidden' };
    }

    if (event === 'dry_run') {
      await appendJsonLine(DRY_RUNS_FILE, record);
      const proofs = await readProofs(DATA_ROOT);
      // Proof only counts when the real ticket path was filled and no submit was clicked.
      const ticketPrepared = !!(body.ticket_plan && !body.ticket_prepare_error);
      const dryAcct = String(body.live_account_number || body.account_number || Risk.ACCOUNT_NUMBER).trim();
      // A probe on Account A must not replace the Account B arming proof.
      if (body.payload && body.sent !== true && ticketPrepared && dryAcct === Risk.ACCOUNT_NUMBER) {
        proofs.dry_run_payload_at = nowIso();
        proofs.dry_run_payload = body.payload;
        proofs.dry_run_ticket_plan = body.ticket_plan;
        proofs.dry_run_alert_id = alertId || 'dry-run-probe';
        await saveProofs(DATA_ROOT, proofs);
      }
      if (alertId) {
        await updateJournalEntry(DATA_ROOT, alertId, (e) => ({ dry_run: body, stage: 3 }));
        await upsertScorecardEntry(DATA_ROOT, alertId, (e) => ({ execution: Object.assign({}, e.execution || {}, { dry_run: body }) }));
      }
      const tp = body.ticket_plan || {};
      log(`dry run logged: account=${dryAcct} alert=${alertId || 'probe'} sent=false side=${body.side || (body.payload && body.payload.side) || '?'} method=${body.size_method || tp.size_method || 'n/a'} slider_pct=${body.slider_percent !== undefined && body.slider_percent !== null ? body.slider_percent : (tp.slider_percent !== undefined && tp.slider_percent !== null ? tp.slider_percent : 'n/a')} preview_lots=${body.preview_lots !== undefined && body.preview_lots !== null ? body.preview_lots : (tp.preview_lots !== undefined ? tp.preview_lots : 'n/a')} target_lots=${body.target_lots !== undefined && body.target_lots !== null ? body.target_lots : (tp.target_lots !== undefined ? tp.target_lots : 'n/a')} fill_lots=none`);
      return { ok: true, record };
    }

    if (event === 'manage_result' && body.live === true) {
      // Sim B route: result of a sim milestone manage request (close own
      // position / tighten stop on Vest). Account A state is not touched.
      if (isSimBRecord(body)) return await applySimBManageResult(body, rt, record);
      // Result of a live management request from the extension: close (own
      // position), set_target (Vest TP edit) or trail_exit (trailing level hit).
      // The open trade target changes ONLY after an explicit ok=true answer;
      // a failed set_target keeps the old target and old bracket unchanged.
      const mgAcct = String(body.account_number || '').trim() === LIVEA_NUMBER ? LIVEA_NUMBER : Risk.ACCOUNT_NUMBER;
      if (mgAcct !== LIVEA_NUMBER) return { ok: true, record, live: true, skipped: true, reason: 'trade management is live on Account A only' };
      const l = ensureLiveA(rt);
      const ot = l.open_trade && l.open_trade.live === true ? l.open_trade : null;
      const req = l.manage_request && String(l.manage_request.id) === String(body.request_id || '') ? l.manage_request : null;
      if (req) {
        l.manage_request = null;
        const okRes = body.ok === true;
        if (ot) {
          if (!ot.manage || typeof ot.manage !== 'object') ot.manage = { version: MANAGE_VERSION, history: [] };
          if (!Array.isArray(ot.manage.history)) ot.manage.history = [];
          const at = nowIso();
          if (req.action === 'set_target' && okRes) {
            const nt = finiteOrNull(req.new_target);
            if (nt !== null && nt > 0) {
              const rounded = Risk.roundTpslLevels(ot.side === 'short' ? 'short' : 'long', ot.stop, nt, ot.instrument === 'btc' ? 0.1 : Risk.TPSL_TICK).target;
              const before = finiteOrNull(req.saw && req.saw.target !== undefined ? req.saw.target : ot.target);
              ot.target = rounded;
              ot.manage.target = rounded;
              ot.manage.target_source = 'managed_extend';
              ot.manage.extensions = (Number(ot.manage.extensions) || 0) + 1;
              const h = {
                at, at_ms: Date.now(), scope: 'live', account_number: LIVEA_NUMBER, journal_id: ot.journal_id || req.journal_id || null,
                request_id: req.id, action: 'move_target', result: 'applied', reason_code: req.reason_code || null,
                reason: req.reason || null, saw: req.saw || null,
                changed: { target_before: before, target_after: rounded, stop_unchanged: ot.stop },
              };
              ot.manage.history.push(h);
              await appendLiveManageJournal(ot.journal_id || req.journal_id, h);
              await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
              log(`MANAGE [Account A] target applied on Vest: journal=${ot.journal_id || req.journal_id} target ${before !== null ? before : '?'} -> ${rounded}; stop ${ot.stop} unchanged`);
            }
          } else if (req.action === 'set_target') {
            ot.manage.failed_extensions = (Number(ot.manage.failed_extensions) || 0) + 1;
            const h = {
              at, at_ms: Date.now(), scope: 'live', account_number: LIVEA_NUMBER, journal_id: ot.journal_id || req.journal_id || null,
              request_id: req.id, action: 'move_target', result: 'failed', reason_code: req.reason_code || null,
              reason: req.reason || null, saw: req.saw || null, error: clipped(body.error || 'extension could not apply the change', 240), changed: null,
            };
            ot.manage.history.push(h);
            await appendLiveManageJournal(ot.journal_id || req.journal_id, h);
            await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
            log(`MANAGE [Account A] TARGET MOVE FAILED: journal=${ot.journal_id || req.journal_id} ${body.error || ''} — old target ${ot.target} and stop ${ot.stop} kept`);
          } else if (req.action === 'trail_stop') {
            const sideT = ot.side === 'short' ? 'short' : 'long';
            const nt = finiteOrNull(req.new_stop);
            const curStop = finiteOrNull(ot.stop);
            const rounded = nt !== null ? Risk.roundTpslLevels(sideT, nt, ot.target, ot.instrument === 'btc' ? 0.1 : Risk.TPSL_TICK).stop : null;
            const tighter = okRes && rounded !== null && curStop !== null && (sideT === 'long' ? rounded > curStop + 1e-9 : rounded < curStop - 1e-9);
            if (tighter) {
              const before = curStop;
              ot.stop = rounded;
              ot.manage.stop = rounded;
              ot.manage.stop_trails = (Number(ot.manage.stop_trails) || 0) + 1;
              const h = {
                at, at_ms: Date.now(), scope: 'live', account_number: LIVEA_NUMBER, journal_id: ot.journal_id || req.journal_id || null,
                request_id: req.id, action: 'trail_stop', result: 'applied', reason_code: req.reason_code || null,
                reason: req.reason || null, saw: req.saw || null,
                changed: { stop_before: before, stop_after: rounded, target_unchanged: ot.target },
              };
              ot.manage.history.push(h);
              await appendLiveManageJournal(ot.journal_id || req.journal_id, h);
              await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
              log(`MANAGE [Account A] STOP TRAILED on Vest: journal=${ot.journal_id || req.journal_id} stop ${before} -> ${rounded}; target ${ot.target} unchanged`);
            } else {
              ot.manage.failed_stop_trails = (Number(ot.manage.failed_stop_trails) || 0) + 1;
              const errTxt = okRes ? 'stop edit rejected: would widen or remove the Vest stop' : clipped(body.error || 'extension could not apply the stop change', 240);
              const h = {
                at, at_ms: Date.now(), scope: 'live', account_number: LIVEA_NUMBER, journal_id: ot.journal_id || req.journal_id || null,
                request_id: req.id, action: 'trail_stop', result: 'failed', reason_code: req.reason_code || null,
                reason: req.reason || null, saw: req.saw || null, error: errTxt, changed: null,
              };
              ot.manage.history.push(h);
              await appendLiveManageJournal(ot.journal_id || req.journal_id, h);
              await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
              log(`MANAGE [Account A] STOP TRAIL FAILED: journal=${ot.journal_id || req.journal_id} ${errTxt} — old stop ${ot.stop} kept`);
            }
          } else {
            const h = {
              at, at_ms: Date.now(), scope: 'live', account_number: LIVEA_NUMBER, journal_id: ot.journal_id || req.journal_id || null,
              request_id: req.id, action: req.action === 'close' ? 'exit' : req.action, result: okRes ? 'done' : 'failed',
              reason_code: req.reason_code || null, reason: req.reason || null, saw: req.saw || null,
              error: okRes ? null : clipped(body.error || 'extension could not apply the change', 240), changed: null,
            };
            ot.manage.history.push(h);
            await appendLiveManageJournal(ot.journal_id || req.journal_id, h);
            await appendJsonLine(EXECUTIONS_FILE, { event: 'trade_managed', ...h });
            log(`MANAGE [Account A] ${req.action} ${okRes ? 'done' : 'FAILED'}: journal=${ot.journal_id || req.journal_id}${okRes ? '' : ' — ' + (body.error || '')}`);
          }
        }
        await saveRuntime(DATA_ROOT, rt);
      }
      return {
        ok: true, record, live: true, account_number: LIVEA_NUMBER,
        runtime: {
          armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode,
          liveA: { open_trade: ensureLiveA(rt).open_trade || null, manage_request: ensureLiveA(rt).manage_request || null },
        },
      };
    }

    if (event === 'order_filled' && body.live === true) {
      const acctNum = String(body.account_number || '').trim() === LIVEA_NUMBER ? LIVEA_NUMBER : Risk.ACCOUNT_NUMBER;
      const simFill = isSimBRecord(body);
      if (simFill && acctNum === LIVEA_NUMBER) {
        // Hard block: the sim route never uses Account A.
        log('SIM B HARD BLOCK: rejected an order_filled tagged simB for Account A');
        return { ok: false, skipped: true, block: 'simB_route_account_A_forbidden' };
      }
      const isA = acctNum === LIVEA_NUMBER;
      const acctId = isA ? LIVEA_ID : Risk.ACCOUNT_ID;
      const lAFill = isA ? ensureLiveA(rt) : null;
      const fillIsBtc = body.instrument === 'btc' || body.data_symbol === 'BTC-PERP' || body.symbol === 'BTC-PERP' ||
        (lAFill && lAFill.intent && lAFill.intent.instrument === 'btc') ||
        (body.sizing && (body.sizing.symbol === 'BTC-PERP' || body.sizing.instrument === 'btc'));
      const fillInst = fillIsBtc ? BTC_INSTRUMENT : NDX_INSTRUMENT;
      const paperCallId = clipped(body.paper_call_id, 120) || null;
      const side = body.side === 'short' ? 'short' : 'long';
      const bodySizing = body.sizing && typeof body.sizing === 'object' ? body.sizing : {};
      // Actual fill quantity: prefer lots/lot sent from the fill readback, then request quantity.
      // Never let body.sizing.lots override the real fill quantity.
      const lots = finiteOrNull(body.lots !== undefined ? body.lots : (body.lot !== undefined ? body.lot : (body.request && body.request.quantity)));
      const stop = finiteOrNull(body.stop);
      const target = finiteOrNull(body.target);
      const entry = finiteOrNull(body.entry_price);
      const refPriceVal = finiteOrNull(body.ref_price);
      const fillPrice = entry !== null && entry > 0 ? entry : refPriceVal;
      // Intent values (from sizing) are kept separately for comparison only.
      const intentLots = finiteOrNull(body.intent_lots !== undefined ? body.intent_lots : (bodySizing.intent_lots !== undefined ? bodySizing.intent_lots : (bodySizing.lots !== undefined ? bodySizing.lots : lots)));
      const sizeMethod = clipped(body.size_method !== undefined ? body.size_method : (bodySizing.size_method !== undefined ? bodySizing.size_method : ((body.plan && body.plan.size_method) || '')), 24) || null;
      const sliderPercent = finiteOrNull(body.slider_percent !== undefined ? body.slider_percent : (bodySizing.slider_percent !== undefined ? bodySizing.slider_percent : (body.plan && body.plan.slider_percent)));
      const previewLotsRec = finiteOrNull(body.preview_lots !== undefined ? body.preview_lots : (bodySizing.preview_lots !== undefined ? bodySizing.preview_lots : (body.plan && body.plan.preview_lots)));
      const targetLotsRec = finiteOrNull(body.target_lots !== undefined ? body.target_lots : (bodySizing.target_lots !== undefined ? bodySizing.target_lots : intentLots));
      const bodyFillOrderValue = finiteOrNull(body.fill_order_value_usd !== undefined ? body.fill_order_value_usd : body.fill_order_value);
      const actualOrderValue = bodyFillOrderValue !== null ? bodyFillOrderValue : ((lots !== null && fillPrice !== null && fillPrice > 0) ? round2(lots * fillPrice) : finiteOrNull(body.order_value_usd !== undefined ? body.order_value_usd : bodySizing.order_value_usd));
      const fillLeverage = fillInst.leverage || Risk.LIVE_SIZE_LEVERAGE;
      const actualMargin = actualOrderValue !== null ? round2(actualOrderValue / fillLeverage) : (finiteOrNull(body.margin_usd !== undefined ? body.margin_usd : bodySizing.margin_usd));
      const roomUsd = finiteOrNull(body.room_usd !== undefined ? body.room_usd : bodySizing.room_usd);
      const actualStopDistance = (lots !== null && stop !== null && fillPrice !== null && fillPrice > 0) ? Math.abs(fillPrice - stop) : finiteOrNull(body.stop_distance_points !== undefined ? body.stop_distance_points : bodySizing.stop_distance_points);
      const fillPointValue = fillInst.point_value_per_lot || Risk.POINT_VALUE_PER_LOT;
      const actualRiskAtStop = (lots !== null && actualStopDistance !== null) ? round2(lots * actualStopDistance * fillPointValue) : finiteOrNull(body.risk_at_stop_usd !== undefined ? body.risk_at_stop_usd : bodySizing.risk_at_stop_usd);
      const actualRoomLeft = (roomUsd !== null && actualRiskAtStop !== null) ? round2(roomUsd - actualRiskAtStop) : finiteOrNull(body.room_left_usd !== undefined ? body.room_left_usd : bodySizing.room_left_usd);
      const intentOrderValue = finiteOrNull(body.intent_order_value_usd !== undefined ? body.intent_order_value_usd : (bodySizing.intent_order_value_usd !== undefined ? bodySizing.intent_order_value_usd : (body.order_value_usd !== undefined ? body.order_value_usd : (bodySizing.order_value_usd !== undefined ? bodySizing.order_value_usd : actualOrderValue))));
      const intentMargin = finiteOrNull(body.intent_margin_usd !== undefined ? body.intent_margin_usd : (bodySizing.intent_margin_usd !== undefined ? bodySizing.intent_margin_usd : (intentOrderValue !== null ? round2(intentOrderValue / Risk.LIVE_SIZE_LEVERAGE) : actualMargin)));
      const intentRiskAtStop = finiteOrNull(body.intent_risk_at_stop_usd !== undefined ? body.intent_risk_at_stop_usd : (bodySizing.intent_risk_at_stop_usd !== undefined ? bodySizing.intent_risk_at_stop_usd : (body.planned_risk_usd !== undefined ? body.planned_risk_usd : (bodySizing.risk_at_stop_usd !== undefined ? bodySizing.risk_at_stop_usd : actualRiskAtStop))));
      const fillShort = intentLots !== null && lots !== null && lots < intentLots * 0.95 - 1e-9;
      const fillDiffers = (intentLots !== null && lots !== null && Math.abs(lots - intentLots) > 1e-9) || (intentOrderValue !== null && actualOrderValue !== null && Math.abs(actualOrderValue - intentOrderValue) > 0.5) || (intentRiskAtStop !== null && actualRiskAtStop !== null && Math.abs(actualRiskAtStop - intentRiskAtStop) > 0.5);
      const intentVsFill = {
        intent_lots: intentLots, fill_lots: lots,
        intent_order_value_usd: intentOrderValue, fill_order_value_usd: actualOrderValue,
        intent_margin_usd: intentMargin, fill_margin_usd: actualMargin,
        intent_risk_at_stop_usd: intentRiskAtStop, fill_risk_at_stop_usd: actualRiskAtStop,
        entry_price: entry, stop_distance_points: actualStopDistance,
        short_fill: fillShort, differs: fillDiffers,
      };
      const sizingRec = Object.assign(intentSizingRecord({
        ...bodySizing,
        lots: lots !== null ? lots : (intentLots !== null ? intentLots : bodySizing.lots),
        order_value_usd: actualOrderValue !== null ? actualOrderValue : bodySizing.order_value_usd,
        margin_usd: actualMargin !== null ? actualMargin : bodySizing.margin_usd,
        risk_at_stop_usd: actualRiskAtStop !== null ? actualRiskAtStop : bodySizing.risk_at_stop_usd,
        room_usd: roomUsd,
        room_left_usd: actualRoomLeft !== null ? actualRoomLeft : bodySizing.room_left_usd,
        base_order_value_usd: body.base_order_value_usd !== undefined ? body.base_order_value_usd : bodySizing.base_order_value_usd,
        base_lots: body.base_lots !== undefined ? body.base_lots : bodySizing.base_lots,
        stop_distance_points: actualStopDistance !== null ? actualStopDistance : bodySizing.stop_distance_points,
        stop_adjusted: body.stop_adjusted !== undefined ? body.stop_adjusted : bodySizing.stop_adjusted,
        drawdown_floor_usd: body.drawdown_floor_usd !== undefined ? body.drawdown_floor_usd : bodySizing.drawdown_floor_usd,
        equity_at_sizing_usd: body.equity_at_sizing_usd !== undefined ? body.equity_at_sizing_usd : bodySizing.equity_at_sizing_usd,
        size_power_percent: body.size_power_percent !== undefined ? body.size_power_percent : bodySizing.size_power_percent,
        size_leverage: body.size_leverage !== undefined ? body.size_leverage : bodySizing.size_leverage,
        order_multiplier: body.order_multiplier !== undefined ? body.order_multiplier : bodySizing.order_multiplier,
        instrument: fillInst.id, symbol: fillInst.data_symbol,
        taker_fee_rate: body.taker_fee_rate !== undefined ? body.taker_fee_rate : (bodySizing.taker_fee_rate !== undefined ? bodySizing.taker_fee_rate : fillInst.taker_fee_rate),
        fees_entry_usd: body.fees_entry_usd !== undefined ? body.fees_entry_usd : bodySizing.fees_entry_usd,
        fees_exit_est_usd: body.fees_exit_est_usd !== undefined ? body.fees_exit_est_usd : bodySizing.fees_exit_est_usd,
        fees_round_trip_usd: body.fees_round_trip_usd !== undefined ? body.fees_round_trip_usd : bodySizing.fees_round_trip_usd,
        lot_value_usd: body.lot_value_usd !== undefined ? body.lot_value_usd : bodySizing.lot_value_usd,
        contract_size: body.contract_size !== undefined ? body.contract_size : bodySizing.contract_size,
        leverage: fillLeverage,
        point_value_per_lot: fillPointValue,
        risk_at_stop_ex_fees_usd: body.risk_at_stop_ex_fees_usd !== undefined ? body.risk_at_stop_ex_fees_usd : bodySizing.risk_at_stop_ex_fees_usd,
      }), {
        intent_lots: intentLots, intent_order_value_usd: intentOrderValue, intent_margin_usd: intentMargin, intent_risk_at_stop_usd: intentRiskAtStop,
        fill_short: fillShort, intent_vs_fill: intentVsFill,
        size_method: sizeMethod,
        slider_percent: sliderPercent,
        slider_method: body.slider_method !== undefined ? clipped(body.slider_method, 32) : (bodySizing.slider_method || (body.plan && body.plan.slider_method) || null),
        slider_min_percent: finiteOrNull(body.slider_min_percent !== undefined ? body.slider_min_percent : (bodySizing.slider_min_percent !== undefined ? bodySizing.slider_min_percent : (body.plan && body.plan.slider_min_percent))),
        slider_step_percent: finiteOrNull(body.slider_step_percent !== undefined ? body.slider_step_percent : (bodySizing.slider_step_percent !== undefined ? bodySizing.slider_step_percent : (body.plan && body.plan.slider_step_percent))),
        slider_fallback_reason: body.slider_fallback_reason || bodySizing.slider_fallback_reason || (body.plan && body.plan.slider_fallback_reason) || null,
        slider_attempts: Array.isArray(body.slider_attempts) ? body.slider_attempts.slice(-12) : (Array.isArray(bodySizing.slider_attempts) ? bodySizing.slider_attempts.slice(-12) : (body.plan && Array.isArray(body.plan.slider_attempts) ? body.plan.slider_attempts.slice(-12) : null)),
        target_lots: targetLotsRec,
        preview_lots: previewLotsRec,
        preview_order_value_usd: finiteOrNull(body.preview_order_value_usd !== undefined ? body.preview_order_value_usd : (bodySizing.preview_order_value_usd !== undefined ? bodySizing.preview_order_value_usd : (body.plan && body.plan.preview_order_value_usd))),
        fill_lots: lots,
      });
      let simFeesRoundTrip = null;
      let simSlippage = null;
      let simRiskAtStop = null;
      if (simFill) {
        // Sim route: record the real Vest fill with the sim risk numbers
        // (risk at stop incl. round-trip fees and the slippage buffer).
        const szContract = fillInst.contract_size || 1;
        const szFeeRate = fillIsBtc ? Risk.BTC_TAKER_FEE_RATE : Risk.TAKER_FEE_RATE;
        simFeesRoundTrip = (lots !== null && fillPrice !== null && stop !== null) ? round6(lots * szFeeRate * (fillPrice + stop) * szContract) : finiteOrNull(bodySizing.fees_round_trip_usd);
        simSlippage = lots !== null ? round6(lots * Risk.SLIPPAGE_BUFFER_POINTS * fillPointValue * szContract) : finiteOrNull(bodySizing.slippage_usd);
        const exFees = actualRiskAtStop !== null ? actualRiskAtStop : finiteOrNull(bodySizing.risk_at_stop_ex_fees_usd);
        simRiskAtStop = exFees !== null ? round6(exFees + (simFeesRoundTrip || 0) + (simSlippage || 0)) : finiteOrNull(bodySizing.risk_at_stop_usd);
        sizingRec.risk_at_stop_ex_fees_usd = exFees;
        sizingRec.risk_at_stop_usd = simRiskAtStop;
        sizingRec.fees_round_trip_usd = simFeesRoundTrip;
        sizingRec.slippage_usd = simSlippage;
        sizingRec.room_left_usd = (roomUsd !== null && simRiskAtStop !== null) ? round6(roomUsd - simRiskAtStop) : sizingRec.room_left_usd;
        sizingRec.risk_budget_usd = finiteOrNull(bodySizing.risk_budget_usd);
        sizingRec.floor_equity_usd = finiteOrNull(bodySizing.floor_equity_usd);
        sizingRec.risk_fraction = finiteOrNull(bodySizing.risk_fraction);
      }
      const plannedRisk = simFill ? simRiskAtStop : (actualRiskAtStop !== null ? actualRiskAtStop : finiteOrNull(body.planned_risk_usd !== undefined ? body.planned_risk_usd : body.risk_estimate_usd));
      const filledAt = body.filled_at || nowIso();
      const journalId = (isA ? 'live-1001-' : (simFill ? 'simB-' : 'live-')) + (paperCallId || String(body.order_id || body.position_id || body.intent_id || Date.now()));
      const reason = clipped(body.reason || '5m paper call take', 1000);
      const prior = await readJournalEntries(DATA_ROOT);
      const existing = prior.find((e) => e.id === journalId);
      const alreadyClosed = !!(existing && ((existing.outcome && existing.outcome.closed === true) || (existing.execution && existing.execution.status === 'closed')));
      if (alreadyClosed) {
        // Duplicate/late order_filled for a trade that is already closed.
        // Never reopen it, never count it twice, never re-arm a ghost open trade.
        // Only the entry fill may be filled in here; the closed trade's fees,
        // exit, outcome and realized P&L are final and must not be changed.
        const patch = {};
        if (entry !== null) { patch.entry_price = entry; patch.entry_price_source = clipped(body.entry_price_source, 80) || 'Vest Trade History readback'; }
        if (Object.keys(patch).length) {
          await updateJournalEntry(DATA_ROOT, journalId, (e) => ({ execution: Object.assign({}, e.execution || {}, patch) }));
          await upsertScorecardEntry(DATA_ROOT, journalId, (e) => ({ execution: Object.assign({}, e.execution || {}, patch) }));
          await setPaperCallLive(paperCallId, { entry, entry_price: entry }, acctNum);
        }
        log(`LIVE order_filled ignored [Account ${acctLabel(acctNum)}]: journal=${journalId} already closed`);
        return { ok: true, record, live: true, account_number: acctNum, journal_id: journalId, duplicate_closed: true, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, trades_today: rt.trades_today, live_open_trade: rt.live_open_trade, liveA_open_trade: rt.liveA ? rt.liveA.open_trade : null } };
      }
      const keptEntry = entry !== null ? entry : (existing && existing.execution && finiteOrNull(existing.execution.entry_price) !== null ? finiteOrNull(existing.execution.entry_price) : null);
      const entrySource = body.entry_price_source ? clipped(body.entry_price_source, 80) : (keptEntry !== null ? 'Vest Trade History readback' : 'pending readback');
      const entryFee = finiteOrNull(body.fees_usd);
      const execution = {
        status: 'open', live: true, account_number: acctNum, account_id: acctId,
        ...(simFill ? { route: SIMB_ROUTE, simB: true } : {}),
        instrument: fillInst.id, symbol: fillInst.data_symbol, data_symbol: fillInst.data_symbol, display_symbol: fillInst.display_symbol,
        paper_call_id: paperCallId, intent_id: clipped(body.intent_id, 120) || null,
        lots, lot: lots, entry_price: keptEntry, entry_price_source: entrySource, ref_price: finiteOrNull(body.ref_price), stop, target,
        fees_usd: entryFee, entry_fee_usd: entryFee,
        bracket_attached: true, bracket_verified: body.bracket_verified === true,
        stop_loss_ids: Array.isArray(body.stop_loss_ids) ? body.stop_loss_ids : [],
        take_profit_ids: Array.isArray(body.take_profit_ids) ? body.take_profit_ids : [],
        order_id: body.order_id || null, position_id: body.position_id || null, command_id: body.command_id || null,
        ...sizingRec,
        sizing: sizingRec,
        risk_at_stop_usd: plannedRisk, risk_estimate_usd: finiteOrNull(body.risk_estimate_usd),
        request: body.request || null, response: body.response || null,
        filled_at: filledAt, reason,
      };
      let decisionForScore = null;
      if (!existing) {
        decisionForScore = {
          status: 'trade', action: 'trade', side, entry_type: 'market', entry: null, stop, target, lot: lots, lots, reason,
          source: 'live_5m_loop', validation: { valid: true, errors: [], late: false }, at: filledAt,
        };
        const je = {
          id: journalId, schema: 'vest-bot-journal-v3', stage: 3, kind: 'live_trade', live: true, test: false,
          account_number: acctNum, account_id: acctId, paper_call_id: paperCallId,
          ...(simFill ? { route: SIMB_ROUTE, simB: true } : {}),
          intent_id: clipped(body.intent_id, 120) || null,
          created_at: filledAt, created_at_ny: filledAt, saved_at: nowIso(),
          symbol: fillInst.display_symbol, data_symbol: fillInst.data_symbol, instrument: fillInst.id,
          level_type: simFill ? 'simB_5m_call' : 'live_5m_call', level_label: (simFill ? 'Sim 5m call (Account ' + acctLabel(acctNum) + ')' : 'Live 5m call (Account ' + acctLabel(acctNum) + ')'),
          direction_hint: side, price: entry, close_price: entry,
          decision: decisionForScore, execution, outcome: null, reason,
        };
        await appendJsonLine(JOURNAL_FILE, je);
      } else {
        decisionForScore = existing.decision || null;
        await updateJournalEntry(DATA_ROOT, journalId, (e) => ({ execution: Object.assign({}, e.execution || {}, execution), reason: reason || e.reason || null, live: true, account_number: acctNum, paper_call_id: paperCallId, stage: 3 }));
      }
      await upsertScorecardEntry(DATA_ROOT, journalId, (e) => ({
        test: false, live: true, account_number: acctNum, paper_call_id: paperCallId,
        ...(simFill ? { route: SIMB_ROUTE, simB: true } : {}),
        alert: { level_type: simFill ? 'simB_5m_call' : 'live_5m_call', level_label: (simFill ? 'Sim 5m call (Account ' + acctLabel(acctNum) + ')' : 'Live 5m call (Account ' + acctLabel(acctNum) + ')'), level_price: entry, direction_hint: side },
        decision: conciseDecision(decisionForScore),
        execution,
      }));
      const openTradeRec = {
        live: true, account_number: acctNum, account_id: acctId, journal_id: journalId,
        ...(simFill ? { route: SIMB_ROUTE, simB: true } : {}),
        instrument: fillInst.id, symbol: fillInst.data_symbol, data_symbol: fillInst.data_symbol, display_symbol: fillInst.display_symbol,
        taker_fee_rate: fillInst.taker_fee_rate, leverage: fillLeverage, contract_size: fillInst.contract_size || 1, point_value_per_lot: fillPointValue,
        paper_call_id: paperCallId, intent_id: clipped(body.intent_id, 120) || null, alert_id: clipped(body.alert_id, 80) || null,
        side, lots, lot: lots, entry_price: keptEntry, entry_price_source: entrySource, fees_usd: entryFee, stop, target, planned_risk_usd: plannedRisk,
        ...sizingRec,
        sizing: sizingRec,
        bracket_verified: body.bracket_verified === true,
        stop_loss_ids: Array.isArray(body.stop_loss_ids) ? body.stop_loss_ids : [],
        take_profit_ids: Array.isArray(body.take_profit_ids) ? body.take_profit_ids : [],
        order_id: body.order_id || null, position_id: body.position_id || null, command_id: body.command_id || null,
        opened_at: filledAt, reason,
      };
      if (isA) {
        if (!existing) lAFill.trades_today = (Number(lAFill.trades_today) || 0) + 1;
        lAFill.open_trade = openTradeRec;
        lAFill.open_risk_usd = Math.max(0, plannedRisk || 0);
        if (lAFill.intent && (!body.intent_id || lAFill.intent.intent_id === body.intent_id)) lAFill.intent = null;
        if (lAFill.flatten_request && lAFill.flatten_request.journal_id && lAFill.flatten_request.journal_id !== journalId) lAFill.flatten_request = null;
      } else {
        if (!existing) rt.trades_today = (Number(rt.trades_today) || 0) + 1;
        rt.live_open_trade = openTradeRec;
        rt.live_open_risk_usd = Math.max(0, plannedRisk || 0);
        if (rt.live_intent && (!body.intent_id || rt.live_intent.intent_id === body.intent_id)) rt.live_intent = null;
        if (simFill) {
          const sSimFill = ensureSimB(rt);
          if (!existing) sSimFill.trades_today = (Number(sSimFill.trades_today) || 0) + 1;
          sSimFill.open_trade = openTradeRec;
          if (sSimFill.intent && (!body.intent_id || sSimFill.intent.intent_id === body.intent_id)) sSimFill.intent = null;
          sSimFill.last_skip = null;
          rt.live_intent = null;
        }
      }
      changedRuntime = true;
      await saveRuntime(DATA_ROOT, rt);
      if (intentVsFill.differs) {
        log(`INTENT vs FILL [Account ${acctLabel(acctNum)}]: journal=${journalId} intent lots=${intentLots} order=$${intentOrderValue !== null ? intentOrderValue : 'n/a'} margin=$${intentMargin !== null ? intentMargin : 'n/a'} risk=$${intentRiskAtStop !== null ? intentRiskAtStop : 'n/a'} -> fill lots=${lots} order=$${actualOrderValue !== null ? actualOrderValue : 'n/a'} margin=$${actualMargin !== null ? actualMargin : 'n/a'} risk=$${actualRiskAtStop !== null ? actualRiskAtStop : 'n/a'}${fillShort ? ' SHORT_FILL' : ''}`);
      }
      await setPaperCallLive(paperCallId, {
        status: 'filled', live: true, account_number: acctNum, account_id: acctId,
        ...(simFill ? { route: SIMB_ROUTE, simB: true, risk_at_stop_usd: simRiskAtStop, risk_budget_usd: finiteOrNull(bodySizing.risk_budget_usd), risk_fraction: finiteOrNull(bodySizing.risk_fraction), floor_equity_usd: finiteOrNull(bodySizing.floor_equity_usd), fees_round_trip_usd: simFeesRoundTrip, slippage_usd: simSlippage } : {}),
        paper_call_id: paperCallId, intent_id: clipped(body.intent_id, 120) || null, journal_id: journalId,
        lots, lot: lots, entry: keptEntry, entry_price: keptEntry, entry_price_source: entrySource, fees_usd: entryFee, stop, target,
        bracket_verified: body.bracket_verified === true,
        stop_loss_ids: Array.isArray(body.stop_loss_ids) ? body.stop_loss_ids : [],
        take_profit_ids: Array.isArray(body.take_profit_ids) ? body.take_profit_ids : [],
        order_id: body.order_id || null, position_id: body.position_id || null,
        ...sizingRec,
        sizing: sizingRec,
        planned_risk_usd: plannedRisk, risk_at_stop_usd: plannedRisk, filled_at: filledAt, reason,
      }, acctNum);
      log(`LIVE order filled [Account ${acctLabel(acctNum)}] [${fillInst.data_symbol}]: journal=${journalId} paper=${paperCallId} account=${acctNum} side=${side} lots=${lots} order_value=${sizingRec.order_value_usd !== null ? '$' + sizingRec.order_value_usd : 'n/a'} margin=${sizingRec.margin_usd !== null ? '$' + sizingRec.margin_usd : 'n/a'} risk_at_stop=${plannedRisk !== null ? '$' + plannedRisk : 'n/a'} room=${sizingRec.room_usd !== null ? '$' + sizingRec.room_usd : 'n/a'} entry=${keptEntry} (${entrySource}) stop=${stop} target=${target} bracket=${body.bracket_verified === true} size_method=${sizeMethod || 'n/a'}${sliderPercent !== null ? ' slider_pct=' + sliderPercent : ''} preview_lots=${previewLotsRec !== null ? previewLotsRec : 'n/a'} target_lots=${targetLotsRec !== null ? targetLotsRec : 'n/a'} fill_lots=${lots}`);
      return { ok: true, record, live: true, account_number: acctNum, journal_id: journalId, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, trades_today: rt.trades_today, live_open_trade: rt.live_open_trade, liveA_open_trade: rt.liveA ? rt.liveA.open_trade : null } };
    }

    if (event === 'entry_readback' && body.live === true) {
      // Late readback of the real entry fill from platform Trade History.
      const acctNum = String(body.account_number || '').trim() === LIVEA_NUMBER ? LIVEA_NUMBER : Risk.ACCOUNT_NUMBER;
      const isA = acctNum === LIVEA_NUMBER;
      const acctId = isA ? LIVEA_ID : Risk.ACCOUNT_ID;
      const paperCallId = clipped(body.paper_call_id, 120) || null;
      const journalId = body.journal_id ? clipped(body.journal_id, 160) : ((isA ? 'live-1001-' : 'live-') + (paperCallId || alertId || 'trade'));
      const entry = finiteOrNull(body.entry_price);
      const fee = finiteOrNull(body.fees_usd);
      if (entry !== null) {
        const entryPatch = { entry_price: entry, entry_price_source: 'Vest Trade History readback', entry_leg: body.entry_leg || null };
        if (fee !== null) { entryPatch.fees_usd = fee; entryPatch.entry_fee_usd = fee; }
        await updateJournalEntry(DATA_ROOT, journalId, (e) => ({
          execution: Object.assign({}, e.execution || {}, entryPatch),
          price: finiteOrNull(e.price) === null ? entry : e.price,
          live: true, account_number: acctNum, account_id: acctId, paper_call_id: paperCallId, stage: 3,
        }));
        await upsertScorecardEntry(DATA_ROOT, journalId, (e) => ({
          execution: Object.assign({}, e.execution || {}, entryPatch),
          alert: Object.assign({}, e.alert || {}, { level_price: finiteOrNull(e.alert && e.alert.level_price) === null ? entry : e.alert.level_price }),
          live: true, account_number: acctNum, paper_call_id: paperCallId,
        }));
        if (isA) {
          const l = ensureLiveA(rt);
          if (l.open_trade && l.open_trade.live === true && (!l.open_trade.journal_id || l.open_trade.journal_id === journalId)) {
            l.open_trade.entry_price = entry;
            l.open_trade.entry_price_source = 'Vest Trade History readback';
            if (fee !== null) l.open_trade.fees_usd = fee;
            changedRuntime = true;
          }
        } else if (rt.live_open_trade && rt.live_open_trade.live === true && (!rt.live_open_trade.journal_id || rt.live_open_trade.journal_id === journalId)) {
          rt.live_open_trade.entry_price = entry;
          rt.live_open_trade.entry_price_source = 'Vest Trade History readback';
          if (fee !== null) rt.live_open_trade.fees_usd = fee;
          changedRuntime = true;
        }
        await setPaperCallLive(paperCallId, { entry, entry_price: entry, entry_price_source: 'Vest Trade History readback', fees_usd: fee }, acctNum);
        if (changedRuntime) await saveRuntime(DATA_ROOT, rt);
        log(`LIVE entry readback [Account ${acctLabel(acctNum)}]: journal=${journalId} entry=${entry} fees=${fee}`);
      }
      return { ok: true, record, live: true, account_number: acctNum, journal_id: journalId, entry_price: entry };
    }

    if (event === 'exit_readback' && (body.live === true || body.journal_id)) {
      // Late readback of the real exit fill from Vest Trade History. Updates the
      // journal, scorecard, paper call live block, runtime realized P&L and the
      // memory graph live node. P&L is applied once (delta against the last applied value).
      const o = body.outcome && typeof body.outcome === 'object' ? body.outcome : body;
      const exitPrice = finiteOrNull(o.exit_price);
      if (!(exitPrice !== null && exitPrice > 0)) return { ok: false, skipped: true, reason: 'exit price missing' };
      const journalId = body.journal_id ? clipped(body.journal_id, 160) : ('live-' + (clipped(body.paper_call_id || o.paper_call_id, 120) || alertId || 'trade'));
      const entries = await readJournalEntries(DATA_ROOT);
      const prior = entries.find((e) => e && e.id === journalId);
      if (!prior) throw new HttpError(404, 'journal entry not found');
      const xrAcct = String(prior.account_number || body.account_number || o.account_number || '').trim() === LIVEA_NUMBER ? LIVEA_NUMBER : Risk.ACCOUNT_NUMBER;
      const xrIsA = xrAcct === LIVEA_NUMBER;
      const xrAcctId = xrIsA ? LIVEA_ID : Risk.ACCOUNT_ID;
      const pExec = prior.execution || {};
      const pOut = prior.outcome || {};
      const paperCallId = clipped(body.paper_call_id || o.paper_call_id || pExec.paper_call_id || prior.paper_call_id, 120) || null;
      const entryPrice = finiteOrNull(o.entry_price) ?? finiteOrNull(pExec.entry_price) ?? finiteOrNull(prior.price);
      const entryFee = finiteOrNull(o.entry_fee_usd) ?? finiteOrNull(pExec.entry_fee_usd);
      const exitFee = finiteOrNull(o.exit_fee_usd);
      let fees = finiteOrNull(o.fees_usd);
      if (fees === null && (entryFee !== null || exitFee !== null)) fees = round6((entryFee || 0) + (exitFee || 0));
      if (fees === null) fees = finiteOrNull(pExec.fees_usd);
      const lot = finiteOrNull(o.lot) ?? finiteOrNull(pExec.lot) ?? finiteOrNull(pExec.lots);
      const side = (o.side === 'short' || pExec.side === 'short' || prior.direction_hint === 'short') ? 'short' : 'long';
      let realized = finiteOrNull(o.realized_pnl_usd !== undefined ? o.realized_pnl_usd : o.realized_price_pnl_usd);
      if (realized === null && entryPrice !== null && lot !== null && lot > 0) realized = round6((exitPrice - entryPrice) * lot * (side === 'short' ? -1 : 1));
      const gross = finiteOrNull(o.gross_realized_pnl_usd) ?? realized;
      let pnl = finiteOrNull(o.pnl_usd);
      if (pnl === null && realized !== null) pnl = round6(realized - (fees !== null ? fees : 0));
      const exitReason = clipped(o.exit_reason || pExec.exit_reason || 'closed_on_vest', 60);
      const exitReasonRaw = clipped(o.exit_reason_raw || o.exit_reason_platform || pExec.exit_reason_platform || exitReason, 120);
      const closedAt = o.closed_at || pExec.closed_at || nowIso();
      const plannedRisk = finiteOrNull(pExec.risk_at_stop_usd);
      const rMultiple = finiteOrNull(o.r_multiple) ?? (pnl !== null && plannedRisk > 0 ? Math.round((pnl / plannedRisk) * 10000) / 10000 : null);
      const closedPatch = {
        status: 'closed',
        closed_at: closedAt,
        entry_price: entryPrice,
        entry_price_source: entryPrice !== null ? (pExec.entry_price_source || 'Vest Trade History readback') : null,
        exit_price: exitPrice,
        exit_price_source: clipped(o.exit_price_source, 80) || 'Vest Trade History readback',
        exit_reason: exitReason,
        exit_reason_platform: exitReasonRaw,
        exit_order_id: o.exit_order_id || pExec.exit_order_id || null,
        fees_usd: fees,
        entry_fee_usd: entryFee,
        exit_fee_usd: exitFee,
        realized_pnl_usd: realized,
        gross_realized_pnl_usd: gross,
        pnl_usd: pnl,
        net_pnl_usd: pnl,
        pnl_source: clipped(o.pnl_source, 140) || 'Vest Trade History readback',
        r_multiple: rMultiple,
        readback_source: clipped(o.readback_source, 160) || 'Vest Trade History readback',
        readback_missing_exit: false,
        exit_unknown: false,
        exit_leg: o.exit_leg || pExec.exit_leg || null,
        readback_at: nowIso(),
      };
      const outcomeMerged = Object.assign({}, pOut, o, {
        closed: true, live: true, account_number: xrAcct, account_id: xrAcctId, journal_id: journalId,
        entry_price: entryPrice, exit_price: exitPrice, exit_price_source: closedPatch.exit_price_source,
        exit_reason: exitReason, exit_reason_raw: exitReasonRaw, exit_order_id: closedPatch.exit_order_id,
        lot, side, fees_usd: fees, entry_fee_usd: entryFee, exit_fee_usd: exitFee,
        gross_realized_pnl_usd: gross, realized_pnl_usd: realized, realized_price_pnl_usd: realized,
        pnl_usd: pnl, net_pnl_usd: pnl, pnl_source: closedPatch.pnl_source, r_multiple: rMultiple,
        planned_risk_usd: plannedRisk,
        opened_at: o.opened_at || pOut.opened_at || pExec.filled_at || prior.created_at || null,
        closed_at: closedAt,
        readback_source: closedPatch.readback_source,
        readback_missing_exit: false, exit_unknown: false, readback_at: closedPatch.readback_at,
      });
      closedPatch.account_number = xrAcct;
      closedPatch.account_id = xrAcctId;
      const beforeApplied = finiteOrNull(pExec.pnl_applied_usd);
      if (pnl !== null && beforeApplied !== pnl) {
        const delta = round6(pnl - (beforeApplied !== null ? beforeApplied : 0));
        if (xrIsA) {
          const l = ensureLiveA(rt);
          l.realized_pnl_usd = round6((finiteOrNull(l.realized_pnl_usd) || 0) + delta);
        } else {
          rt.live_realized_pnl_usd = round6((finiteOrNull(rt.live_realized_pnl_usd) || 0) + delta);
          const closedMs = Date.parse(closedAt);
          const tradeDay = Risk.tradingDayKey(Number.isFinite(closedMs) ? closedMs : Date.now());
          if (tradeDay === rt.live_day_key) {
            rt.live_day_realized_pnl_usd = round6((finiteOrNull(rt.live_day_realized_pnl_usd) || 0) + delta);
          }
        }
        closedPatch.pnl_applied_usd = pnl;
      } else if (pnl !== null) {
        closedPatch.pnl_applied_usd = pnl;
      }
      await updateJournalEntry(DATA_ROOT, journalId, (e) => ({
        outcome: outcomeMerged,
        execution: Object.assign({}, e.execution || {}, closedPatch),
        price: entryPrice !== null ? entryPrice : e.price,
        live: true, account_number: xrAcct, account_id: xrAcctId, paper_call_id: paperCallId, stage: 3,
      }));
      await upsertScorecardEntry(DATA_ROOT, journalId, (e) => ({
        outcome: outcomeMerged,
        execution: Object.assign({}, e.execution || {}, closedPatch),
        live: true, account_number: xrAcct, paper_call_id: paperCallId,
      }));
      await setPaperCallLive(paperCallId, {
        status: 'closed', account_number: xrAcct, paper_call_id: paperCallId, journal_id: journalId,
        lots: lot, entry: entryPrice, entry_price: entryPrice, exit_price: exitPrice,
        stop: o.stop !== undefined ? finiteOrNull(o.stop) : pOut.stop,
        target: o.target !== undefined ? finiteOrNull(o.target) : pOut.target,
        exit_reason: exitReason, exit_reason_platform: exitReasonRaw,
        pnl_usd: pnl, realized_pnl_usd: realized, gross_realized_pnl_usd: gross,
        r_multiple: rMultiple, fees_usd: fees, entry_fee_usd: entryFee, exit_fee_usd: exitFee,
        closed_at: closedAt, outcome: outcomeMerged, readback_missing_exit: false, exit_unknown: false,
      }, xrAcct);
      if (xrIsA) {
        const l = ensureLiveA(rt);
        if (l.pending_exit && l.pending_exit.journal_id === journalId) l.pending_exit = null;
        if (l.open_trade && l.open_trade.journal_id === journalId) { l.open_trade = null; l.open_risk_usd = 0; }
      } else {
        if (rt.live_pending_exit && rt.live_pending_exit.journal_id === journalId) rt.live_pending_exit = null;
        const xrSnap = rt.account_snapshot || {};
        const xrEq = isSnapshotFresh(xrSnap, Date.now()) ? finiteOrNull(xrSnap.equity) : null;
        if (simBEnabled(rt)) {
          // Sim route: floor $990 (Vest max_drawdown_limit), never the legacy $995 floor.
          const xrS = ensureSimB(rt);
          if (xrS.open_trade && xrS.open_trade.journal_id === journalId) { xrS.open_trade = null; }
          const xrFloor = simBFloor(rt);
          if (!xrS.floor_hit && xrEq !== null && xrEq <= xrFloor + 1e-9) {
            simBFloorStop(rt, 'equity $' + xrEq.toFixed(2) + ' at/below sim floor $' + xrFloor.toFixed(2) + ' (exit readback)');
          }
        } else if (!liveBFloor(rt).hit && xrEq !== null && xrEq <= Risk.LIVE_EQUITY_FLOOR_USD + 1e-9) {
          // Only the $995 drawdown floor can stop Account B (no day stop, no hard stop).
          floorStopLive(rt, 'equity $' + xrEq.toFixed(2) + ' at/below floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2) + ' (exit readback)');
        }
      }
      await saveRuntime(DATA_ROOT, rt);
      try { await refreshGraphOnly(); } catch (err) { log('memory graph refresh after exit readback error', (err && err.message) || err); }
      const xrTotal = xrIsA ? (finiteOrNull(ensureLiveA(rt).realized_pnl_usd) || 0) : (finiteOrNull(rt.live_realized_pnl_usd) || 0);
      log(`LIVE exit readback applied [Account ${acctLabel(xrAcct)}]: journal=${journalId} exit=${exitPrice} exit_fee=${exitFee !== null ? exitFee : '—'} fees=${fees !== null ? fees : '—'} realized=${realized !== null ? realized : '—'} pnl=${pnl !== null ? pnl : 'unknown'} reason=${exitReason} raw=${exitReasonRaw} source=${closedPatch.readback_source} realized_total=$${xrTotal.toFixed(2)}`);
      return { ok: true, record, live: true, account_number: xrAcct, journal_id: journalId, exit_price: exitPrice, fees_usd: fees, realized_pnl_usd: realized, pnl_usd: pnl, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, live_realized_pnl_usd: rt.live_realized_pnl_usd || 0, live_pending_exit: rt.live_pending_exit || null, liveA: xrIsA ? { realized_pnl_usd: finiteOrNull(ensureLiveA(rt).realized_pnl_usd) || 0, pending_exit: ensureLiveA(rt).pending_exit || null, open_trade: ensureLiveA(rt).open_trade || null } : undefined } };
    }

    if ((event === 'position_closed' || event === 'outcome') && (body.live === true || (body.outcome && body.outcome.live === true))) {
      const evAcct = String(body.account_number || (body.outcome && body.outcome.account_number) || '').trim() === LIVEA_NUMBER ? LIVEA_NUMBER : Risk.ACCOUNT_NUMBER;
      if (evAcct === LIVEA_NUMBER) return await recordLiveAClose(body, alertId, rt, record);
      const simClose = isSimBRecord(body) || isSimBRecord(body.outcome);
      const outcome = Object.assign({ closed: true, live: true, account_number: Risk.ACCOUNT_NUMBER, recorded_at: nowIso() }, body.outcome && typeof body.outcome === 'object' ? body.outcome : body);
      const paperCallId = clipped(body.paper_call_id || outcome.paper_call_id, 120) || null;
      const journalId = body.journal_id ? clipped(body.journal_id, 160) : ((simClose ? 'simB-' : 'live-') + (paperCallId || alertId || String(outcome.order_id || Date.now())));
      const pnl = finiteOrNull(outcome.pnl_usd);
      const closedAt = outcome.closed_at || nowIso();
      const realizedPnl = finiteOrNull(outcome.realized_pnl_usd !== undefined ? outcome.realized_pnl_usd : outcome.realized_price_pnl_usd);
      const grossRealized = finiteOrNull(outcome.gross_realized_pnl_usd !== undefined ? outcome.gross_realized_pnl_usd : outcome.realized_price_pnl_usd);
      const feesUsd = finiteOrNull(outcome.fees_usd);
      const closedEntry = finiteOrNull(outcome.entry_price);
      if (!Array.isArray(rt.live_closed_journal_ids)) rt.live_closed_journal_ids = [];
      if (!rt.live_closed_journal_ids.includes(journalId)) {
        rt.live_closed_journal_ids.push(journalId);
        if (pnl !== null) {
          if (simClose) {
            // Sim P&L is kept in the sim route; the legacy Account B P&L stays clean.
            const scSim = ensureSimB(rt);
            scSim.realized_pnl_usd = round6((finiteOrNull(scSim.realized_pnl_usd) || 0) + pnl);
          } else {
            rt.live_realized_pnl_usd = round6((finiteOrNull(rt.live_realized_pnl_usd) || 0) + pnl);
            rt.live_day_realized_pnl_usd = round6((finiteOrNull(rt.live_day_realized_pnl_usd) || 0) + pnl);
          }
        }
        changedRuntime = true;
      }
      const execClosedPatch = (prevExec, fromOutcome) => {
        const base = Object.assign({}, prevExec || {});
        if (closedEntry !== null) { base.entry_price = closedEntry; base.entry_price_source = outcome.entry_price_source || 'Vest Trade History readback'; }
        base.status = 'closed';
        base.closed_at = closedAt;
        base.exit_price = finiteOrNull(outcome.exit_price);
        base.exit_price_source = outcome.exit_price_source || (finiteOrNull(outcome.exit_price) !== null ? 'Vest Trade History readback' : null);
        base.exit_reason = outcome.exit_reason || null;
        base.exit_reason_platform = outcome.exit_reason_raw || outcome.exit_reason || null;
        base.exit_order_id = outcome.exit_order_id || null;
        base.fees_usd = feesUsd;
        base.entry_fee_usd = finiteOrNull(outcome.entry_fee_usd);
        base.exit_fee_usd = finiteOrNull(outcome.exit_fee_usd);
        base.realized_pnl_usd = realizedPnl;
        base.gross_realized_pnl_usd = grossRealized;
        base.pnl_usd = pnl;
        base.net_pnl_usd = pnl;
        base.pnl_source = outcome.pnl_source || base.pnl_source || null;
        base.readback_source = outcome.readback_source || base.readback_source || null;
        base.readback_missing_exit = finiteOrNull(outcome.exit_price) === null;
        base.exit_unknown = finiteOrNull(outcome.exit_price) === null;
        if (outcome.r_multiple !== undefined) base.r_multiple = outcome.r_multiple;
        if (fromOutcome) base.outcome_recorded = true;
        return base;
      };
      await updateJournalEntry(DATA_ROOT, journalId, (e) => ({
        outcome: Object.assign({}, outcome, { journal_id: journalId }),
        execution: execClosedPatch(e.execution, false),
        price: closedEntry !== null ? closedEntry : e.price,
        live: true, ...(simClose ? { route: SIMB_ROUTE, simB: true } : {}), account_number: Risk.ACCOUNT_NUMBER, paper_call_id: paperCallId, stage: 3,
      }));
      await upsertScorecardEntry(DATA_ROOT, journalId, (e) => ({
        outcome: Object.assign({}, outcome, { journal_id: journalId }),
        execution: execClosedPatch(e.execution, false),
        alert: Object.assign({}, e.alert || {}, closedEntry !== null && finiteOrNull(e.alert && e.alert.level_price) === null ? { level_price: closedEntry } : {}),
        live: true, ...(simClose ? { route: SIMB_ROUTE, simB: true } : {}), account_number: Risk.ACCOUNT_NUMBER, paper_call_id: paperCallId,
      }));
      const openSnap = rt.live_open_trade && typeof rt.live_open_trade === 'object' ? rt.live_open_trade : {};
      if (finiteOrNull(outcome.exit_price) === null) {
        // Exit row not found yet: keep a pending readback request so the
        // extension retries the Vest history readback and backfills the fill.
        const openedAtVal = outcome.opened_at || openSnap.opened_at || openSnap.openedAt || null;
        const openedMsVal = openedAtVal ? Date.parse(openedAtVal) : NaN;
        rt.live_pending_exit = {
          journal_id: journalId,
          paper_call_id: paperCallId,
          side: outcome.side || openSnap.side || 'long',
          lot: finiteOrNull(outcome.lot) ?? finiteOrNull(openSnap.lot) ?? finiteOrNull(openSnap.lots),
          entry_price: finiteOrNull(outcome.entry_price) ?? finiteOrNull(openSnap.entry_price),
          entry_fee_usd: finiteOrNull(outcome.entry_fee_usd) ?? finiteOrNull(openSnap.fees_usd),
          stop: finiteOrNull(outcome.stop) ?? finiteOrNull(openSnap.stop),
          target: finiteOrNull(outcome.target) ?? finiteOrNull(openSnap.target),
          planned_risk_usd: finiteOrNull(outcome.planned_risk_usd) ?? finiteOrNull(openSnap.planned_risk_usd),
          opened_at: openedAtVal,
          opened_ms: Number.isFinite(openedMsVal) ? openedMsVal : null,
          closed_at: closedAt,
          detected_at: nowIso(),
        };
        log(`LIVE exit unknown after close of ${journalId}: Vest history row not found; pending readback queued`);
      } else if (rt.live_pending_exit && rt.live_pending_exit.journal_id === journalId) {
        rt.live_pending_exit = null;
      }
      rt.live_open_trade = null;
      rt.live_open_risk_usd = 0;
      rt.live_intent = null;
      if (simClose) { const scOpen = ensureSimB(rt); scOpen.open_trade = null; }
      if (rt.account_snapshot && typeof rt.account_snapshot === 'object') rt.account_snapshot.open_positions = 0;
      changedRuntime = true;
      await setPaperCallLive(paperCallId, {
        status: 'closed', ...(simClose ? { route: SIMB_ROUTE, simB: true } : {}), account_number: Risk.ACCOUNT_NUMBER, paper_call_id: paperCallId, journal_id: journalId,
        lots: outcome.lot, entry: outcome.entry_price, entry_price: outcome.entry_price, exit_price: outcome.exit_price,
        stop: outcome.stop, target: outcome.target, exit_reason: outcome.exit_reason,
        exit_reason_platform: outcome.exit_reason_raw || outcome.exit_reason || null,
        pnl_usd: pnl, realized_pnl_usd: realizedPnl, gross_realized_pnl_usd: grossRealized,
        r_multiple: outcome.r_multiple, fees_usd: outcome.fees_usd, entry_fee_usd: finiteOrNull(outcome.entry_fee_usd), exit_fee_usd: finiteOrNull(outcome.exit_fee_usd),
        closed_at: closedAt, outcome: Object.assign({}, outcome, { journal_id: journalId }),
        bracket_verified: outcome.bracket_verified === true,
      });
      const realized = simClose ? (finiteOrNull(ensureSimB(rt).realized_pnl_usd) || 0) : (finiteOrNull(rt.live_realized_pnl_usd) || 0);
      const snap = rt.account_snapshot || {};
      const eq = isSnapshotFresh(snap, Date.now()) ? finiteOrNull(snap.equity) : null;
      const simActiveClose = simBEnabled(rt);
      let autoRearm = null;
      if (simActiveClose) {
        // Sim route on Account B: floor $990 (Vest max_drawdown_limit). No legacy
        // $995 floor and no legacy auto-rearm (the sim route stays armed after a
        // normal close until the floor hits or the operator disarms it).
        const sAfter = ensureSimB(rt);
        const simFloorNow = simBFloor(rt);
        if (!sAfter.floor_hit && eq !== null && eq <= simFloorNow + 1e-9) {
          simBFloorStop(rt, 'equity $' + eq.toFixed(2) + ' at/below sim floor $' + simFloorNow.toFixed(2));
        }
      } else {
      // Only the $995 drawdown floor can stop Account B (no day stop, no hard stop).
      if (!liveBFloor(rt).hit && eq !== null && eq <= Risk.LIVE_EQUITY_FLOOR_USD + 1e-9) {
        floorStopLive(rt, 'equity $' + eq.toFixed(2) + ' at/below floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2));
      }
      // Auto re-arm after a live close on Account B (no reload, no manual step).
      // Only after an automatic disarm (reload gap, lost heartbeat, close
      // detection) or a normal armed close. NEVER after an operator stop or a
      // drawdown floor hit. The floor also blocks auto re-arm while flat.
      if (rt.armed !== true) {
        const src = stopSourceOf(rt);
        const sB = liveBStop(rt);
        const operatorStop = (rt.stop_requested === true || sB.stop_requested === true) && src === 'operator';
        const blockedReasons = [];
        if (liveBFloor(rt).hit) blockedReasons.push('drawdown floor hit: no auto re-arm');
        if (operatorStop) blockedReasons.push('operator stop requested (' + (sB.stopped_reason || rt.stopped_reason || 'stop') + ')');
        if (!blockedReasons.length) {
          if (src === 'auto') { rt.stop_requested = false; rt.stopped_reason = null; rt.stopped_at = null; rt.stop_source = null; rt.paper_stop_incident_active = null; }
          const proofsNow = await readProofs(DATA_ROOT);
          const scNow = await loadScorecard(DATA_ROOT);
          const accountsNow = await readJsonFile(ACCOUNTS_FILE, []);
          const reqsNow = buildArmingRequirements({ runtime: rt, proofs: proofsNow, scorecard: scNow, accounts: Array.isArray(accountsNow) ? accountsNow : [] });
          const missingNow = reqsNow.missing.slice();
          const snapNow = rt.account_snapshot || {};
          const eqNow = isSnapshotFresh(snapNow, Date.now()) ? finiteOrNull(snapNow.equity) : null;
          if (!(eqNow !== null && eqNow > AUTO_REARM_MIN_EQUITY_USD)) {
            missingNow.push('equity ' + (eqNow !== null ? '$' + eqNow.toFixed(2) : 'unknown') + ' is not above the $' + AUTO_REARM_MIN_EQUITY_USD.toFixed(2) + ' floor');
          }
          if (missingNow.length) blockedReasons.push(...missingNow);
          else {
            rt.armed = true;
            rt.dry_run = false;
            rt.paper_mode = false;
            rt.stop_requested = false;
            rt.stopped_reason = null;
            rt.stopped_at = null;
            rt.live_halted = false;
            rt.live_halt_reason = null;
            rt.live_intent = null;
            rt.armed_at = nowIso();
            rt.armed_by = 'auto_rearm_after_close';
            rt.armed_after_journal = journalId;
            rt.stop_source = null;
            rt.paper_stop_incident_active = null;
            autoRearm = { armed: true };
          }
        }
        if (!autoRearm) autoRearm = { armed: false, reasons: blockedReasons };
      }
      }
      changedRuntime = true;
      await saveRuntime(DATA_ROOT, rt);
      if (simClose) log(`SIM B position closed [Account B]: journal=${journalId} paper=${paperCallId} pnl=${pnl} fees=${feesUsd} exit_reason=${outcome.exit_reason} · sim route stays ${ensureSimB(rt).armed === true ? 'ARMED' : 'disarmed'}`);
      log(`LIVE position closed: journal=${journalId} entry=${closedEntry} exit=${finiteOrNull(outcome.exit_price)} fees=${feesUsd} realized_price=${realizedPnl} pnl=${pnl} realized=$${realized.toFixed(2)} reason=${outcome.exit_reason} raw=${outcome.exit_reason_raw || '—'} closed_at=${closedAt}`);
      if (autoRearm && autoRearm.armed) {
        clearAutoRearmTimer(journalId);
        log(`AUTO RE-ARMED live for Account B after close of ${journalId} — no per-trade risk cap, 20% power size rule, floor $${Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2)} only, bracket orders`);
      } else if (autoRearm) {
        log(`AUTO RE-ARM blocked after close of ${journalId}: ${autoRearm.reasons.join('; ')}`);
        if (isTransientRearmBlock(autoRearm.reasons)) {
          const delaysNow = AUTO_REARM_RETRY_DELAYS_MS;
          if (scheduleAutoRearmRetry(journalId, 0)) {
            log(`AUTO RE-ARM retry 1/${delaysNow.length} scheduled for ${journalId} in ${Math.round((delaysNow[0] || 0) / 1000)}s`);
          }
        }
      }
      try { await refreshGraphOnly(); } catch (err) { log('memory graph refresh after close error', (err && err.message) || err); }
      return { ok: true, record, live: true, journal_id: journalId, auto_rearmed: !!(autoRearm && autoRearm.armed), auto_rearm_blocked: autoRearm && !autoRearm.armed ? autoRearm.reasons : [], live_pending_exit: rt.live_pending_exit || null, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, live_halted: rt.live_halted === true, live_realized_pnl_usd: rt.live_realized_pnl_usd || 0, live_pending_exit: rt.live_pending_exit || null } };
    }

    if (event === 'live_skip') {
      if (isSimBRecord(body)) {
        if (String(body.account_number || '').trim() === LIVEA_NUMBER) {
          log('SIM B HARD BLOCK: rejected a live_skip tagged simB for Account A');
          return { ok: false, skipped: true, block: 'simB_route_account_A_forbidden' };
        }
        const sL = ensureSimB(rt);
        const intentIdS = clipped(body.intent_id, 120) || null;
        if (sL.intent && (!intentIdS || sL.intent.intent_id === intentIdS)) { sL.intent = null; changedRuntime = true; }
        if (body.disarm === true || body.hard_stop === true) {
          sL.armed = false;
          sL.intent = null;
          sL.stopped_reason = clipped('sim skip: ' + (body.reason || 'disarmed'), 200);
          sL.stopped_at = nowIso();
          changedRuntime = true;
        }
        log(`sim skip recorded [Account B]: paper=${body.paper_call_id || '—'} reason=${body.reason || '—'}`);
        if (changedRuntime) await saveRuntime(DATA_ROOT, rt);
        return { ok: true, record, account_number: SIMB_NUMBER, route: SIMB_ROUTE, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, simB: { armed: sL.armed === true } } };
      }
      if (String(body.account_number || '').trim() === LIVEA_NUMBER) {
        const l = ensureLiveA(rt);
        const intentIdA = clipped(body.intent_id, 120) || null;
        if (l.intent && (!intentIdA || l.intent.intent_id === intentIdA)) { l.intent = null; changedRuntime = true; }
        if (body.hard_stop === true || body.disarm === true) {
          l.armed = false;
          l.intent = null;
          l.stopped_reason = clipped('Account A' + ' live skip: ' + (body.reason || 'disarmed'), 200);
          l.stopped_at = nowIso();
          changedRuntime = true;
        }
        log(`live skip recorded [Account A]: paper=${body.paper_call_id || '—'} reason=${body.reason || '—'}`);
        if (changedRuntime) await saveRuntime(DATA_ROOT, rt);
        return { ok: true, record, account_number: LIVEA_NUMBER, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, liveA: { armed: l.armed === true, stopped_reason: l.stopped_reason || null } } };
      }
      const intentId = clipped(body.intent_id, 120) || null;
      if (rt.live_intent && (!intentId || rt.live_intent.intent_id === intentId)) { rt.live_intent = null; changedRuntime = true; }
      if ((body.disarm === true || body.hard_stop === true) && rt.armed) {
        rt.armed = false;
        rt.dry_run = true;
        rt.paper_mode = true;
        rt.stop_requested = true;
        rt.stop_source = isAutoStopReason(body.reason) ? 'auto' : 'operator';
        rt.paper_stop_incident_active = null;
        rt.live_intent = null;
        rt.stopped_reason = clipped('live skip: ' + (body.reason || 'disarmed'), 160);
        rt.stopped_at = nowIso();
        changedRuntime = true;
      }
      log(`live skip recorded: paper=${body.paper_call_id || '—'} reason=${body.reason || '—'}`);
      if (changedRuntime) await saveRuntime(DATA_ROOT, rt);
      return { ok: true, record, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, live_halted: rt.live_halted === true } };
    }

    if (event === 'hard_stop') {
      // Legacy disarm event: only disarms (no flatten, no floor flag).
      rt.armed = false;
      rt.dry_run = true;
      rt.paper_mode = true;
      rt.stop_requested = true;
      rt.stop_source = 'operator';
      rt.paper_stop_incident_active = null;
      rt.live_intent = null;
      rt.stopped_reason = clipped('stop event: ' + (body.reason || 'stop'), 160);
      rt.stopped_at = nowIso();
      await saveRuntime(DATA_ROOT, rt);
      return { ok: true, record, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested } };
    }

    if (event === 'order_filled') {
      // Count each filled order once toward max 2 trades/day.
      const recent = await fs.readFile(EXECUTIONS_FILE, 'utf8').catch(() => '');
      const key = `${alertId || 'probe'}|${body.order_id || ''}`;
      const already = recent
        .split(/\r?\n/)
        .filter(Boolean)
        .some((line) => {
          try {
            const o = JSON.parse(line);
            return o.event === 'order_filled' && `${o.alert_id || 'probe'}|${o.order_id || ''}` === key;
          } catch { return false; }
        });
      const countTrade = body.counts_as_trade !== false && !already;
      if (countTrade) {
        rt.trades_today = (Number(rt.trades_today) || 0) + 1;
        changedRuntime = true;
      }
      if (alertId) {
        await updateJournalEntry(DATA_ROOT, alertId, (e) => ({
          execution: Object.assign({}, e.execution || {}, {
            status: 'open',
            counts_as_trade: countTrade,
            filled_at: body.filled_at || nowIso(),
            ...body,
          }),
          stage: 3,
        }));
        await upsertScorecardEntry(DATA_ROOT, alertId, (e) => ({
          execution: Object.assign({}, e.execution || {}, {
            status: 'open',
            opened_at: body.filled_at || body.opened_at || nowIso(),
            side: body.side || null,
            lot: body.lot !== undefined ? body.lot : null,
            entry_price: body.entry_price !== undefined ? body.entry_price : null,
            stop: body.stop !== undefined ? body.stop : null,
            target: body.target !== undefined ? body.target : null,
            fees_usd: body.fees_usd !== undefined ? body.fees_usd : null,
            bracket_attached: body.bracket !== false,
            bracket_verified: body.bracket_verified === true,
            order_id: body.order_id || null,
            position_id: body.position_id || null,
            request: body.request || null,
            response: body.response || null,
          }),
        }));
      }
      log(`order filled recorded: alert=${alertId || 'probe'} side=${body.side} lot=${body.lot} entry=${body.entry_price} trades_today=${rt.trades_today}`);
    } else if (event === 'position_closed' || event === 'outcome') {
      const outcome = Object.assign({ closed: true, recorded_at: nowIso() }, body.outcome && typeof body.outcome === 'object' ? body.outcome : body);
      if (alertId) {
        await updateJournalEntry(DATA_ROOT, alertId, (e) => ({
          outcome,
          execution: Object.assign({}, e.execution || {}, { status: 'closed', closed_at: outcome.closed_at || nowIso() }),
          stage: 3,
        }));
        const sc = await upsertScorecardEntry(DATA_ROOT, alertId, (e) => ({
          outcome,
          execution: Object.assign({}, e.execution || {}, { status: 'closed', closed_at: outcome.closed_at || nowIso() }),
        }));
        const nyDate = sc.entry.ny_date || nyParts(Date.now()).dateKey;
        if (nyDate === nyParts(Date.now()).dateKey) await updateLastDayTrades(DATA_ROOT, nyDate);
      }
      if (body.test === true && body.order_path_proof !== false && outcome.entry_price > 0 && outcome.exit_price > 0) {
        const proofs = await readProofs(DATA_ROOT);
        proofs.order_path_verified = true;
        proofs.order_path_at = nowIso();
        proofs.order_path_summary = {
          alert_id: alertId || 'test-order',
          account: Risk.ACCOUNT_NUMBER,
          symbol: Risk.SYMBOL,
          side: outcome.side || body.side || null,
          lot: outcome.lot || body.lot || null,
          entry_price: outcome.entry_price,
          exit_price: outcome.exit_price,
          fees_usd: outcome.fees_usd,
          realized_pnl_usd: outcome.pnl_usd,
          balance_before: outcome.balance_before,
          balance_after: outcome.balance_after,
          opened_at: outcome.opened_at || null,
          closed_at: outcome.closed_at || null,
          exit_reason: outcome.exit_reason || null,
          bracket_verified: outcome.bracket_verified === true,
          marked_test: true,
        };
        await saveProofs(DATA_ROOT, proofs);
        proofsChanged = true;
      }
      log(`position closed recorded: alert=${alertId || 'probe'} test=${body.test === true} pnl=${outcome.pnl_usd} r=${outcome.r_multiple} reason=${outcome.exit_reason}`);
    } else if (event === 'ticket_failure' && body.position_opened !== true) {
      // Ticket-stage failure (ticket could not be filled / submit was not
      // clicked): no order went out. Log it as a ticket failure and keep the
      // reason, but do NOT disarm: arming stays the operator's decision.
      const tfError = clipped(body.error || 'ticket failure', 300);
      const tfAcct = String(body.account_number || '').trim();
      const isATf = tfAcct === LIVEA_NUMBER;
      if (alertId) {
        await updateJournalEntry(DATA_ROOT, alertId, (e) => ({
          execution: Object.assign({}, e.execution || {}, { status: 'failed', ticket_failure: true, error: tfError, failed_at: nowIso() }),
          stage: 3,
        }));
        await upsertScorecardEntry(DATA_ROOT, alertId, (e) => ({
          execution: Object.assign({}, e.execution || {}, { status: 'failed', ticket_failure: true, error: tfError, failed_at: nowIso() }),
        }));
      }
      if (body.live !== true) {
        log(`ticket failure recorded (no order sent, not live): alert=${alertId || '—'} error=${tfError}`);
        return { ok: true, record, ticket_failure: true };
      }
      const liveCallId = clipped(body.paper_call_id, 120) || null;
      const tfSim = isSimBRecord(body);
      const liveJournalId = body.journal_id
        ? clipped(body.journal_id, 160)
        : (isATf ? 'live-1001-' : (tfSim ? 'simB-' : 'live-')) + (liveCallId || alertId || 'trade');
      const tf = {
        at: nowIso(),
        account_number: isATf ? LIVEA_NUMBER : Risk.ACCOUNT_NUMBER,
        stage: 'ticket',
        error: tfError,
        intent_id: clipped(body.intent_id, 120) || null,
        paper_call_id: liveCallId,
        alert_id: alertId || null,
        short_preview: body.short_preview === true,
        ticket_context: body.ticket_context || (body.extra && body.extra.ticket_context) || null,
        position_opened: false,
        order_sent: false,
      };
      const tfJournalPatch = (e) => ({
        execution: Object.assign({}, (e && e.execution) || {}, { status: 'failed', ticket_failure: true, error: tfError, failed_at: tf.at, close_attempt: null }),
        live: true, account_number: tf.account_number, ...(isATf ? { account_id: LIVEA_ID } : {}), ...(tfSim ? { route: SIMB_ROUTE, simB: true } : {}),
        paper_call_id: liveCallId, stage: 3, ticket_failure: true, position_opened: false, order_sent: false,
      });
      const tfJournalUpdated = await updateJournalEntry(DATA_ROOT, liveJournalId, tfJournalPatch);
      if (!tfJournalUpdated) {
        // No live journal entry exists yet (the order never filled): write one
        // so the ticket failure is visible in the trade journal with its reason.
        const tfPatch = tfJournalPatch(null);
        await appendJsonLine(JOURNAL_FILE, {
          id: liveJournalId,
          schema: 'vest-bot-journal-v3',
          stage: 3,
          kind: 'live_ticket_failure',
          live: true,
          test: false,
          ...(tfSim ? { route: SIMB_ROUTE, simB: true } : {}),
          account_number: tf.account_number,
          account_id: isATf ? LIVEA_ID : null,
          created_at: tf.at,
          created_at_ny: tf.at,
          saved_at: tf.at,
          alert_id: alertId || null,
          paper_call_id: liveCallId,
          intent_id: tf.intent_id,
          symbol: Risk.SYMBOL,
          decision: null,
          execution: tfPatch.execution,
          reason: 'ticket failure: ' + tfError,
          ticket_failure: true,
          position_opened: false,
          order_sent: false,
        });
      }
      if (isATf) {
        const l = ensureLiveA(rt);
        l.last_ticket_failure = tf;
        if (l.intent && (!tf.intent_id || l.intent.intent_id === tf.intent_id)) l.intent = null;
        changedRuntime = true;
        await saveRuntime(DATA_ROOT, rt);
        log(`TICKET FAILURE recorded [Account A]; no order sent; Account A stays ${l.armed === true ? 'ARMED' : 'disarmed'} (ticket failure does not disarm): ${tfError}`);
        return { ok: true, record, account_number: LIVEA_NUMBER, ticket_failure: tf, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, liveA: { armed: l.armed === true, last_ticket_failure: l.last_ticket_failure, stopped_reason: l.stopped_reason || null } } };
      }
      if (tfSim) {
        // Sim route on Account B: ticket failure never disarms and never
        // touches the legacy Account B route or Account A.
        const sTf = ensureSimB(rt);
        sTf.last_ticket_failure = tf;
        if (sTf.intent && (!tf.intent_id || sTf.intent.intent_id === tf.intent_id)) sTf.intent = null;
        sTf.last_skip = 'ticket_failure:' + clipped(tfError, 160);
        changedRuntime = true;
        await saveRuntime(DATA_ROOT, rt);
        log(`TICKET FAILURE recorded [sim Account B]; no order sent; sim route stays ${sTf.armed === true ? 'ARMED' : 'disarmed'} (ticket failure does not disarm; Account A untouched): ${tfError}`);
        return { ok: true, record, account_number: SIMB_NUMBER, route: SIMB_ROUTE, ticket_failure: tf, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, simB: { armed: sTf.armed === true, last_ticket_failure: sTf.last_ticket_failure } } };
      }
      // Account B: same rule, isolated to Account B; Account A is untouched.
      const lB = ensureLiveB(rt);
      lB.last_ticket_failure = tf;
      rt.last_ticket_failure = tf;
      if (rt.live_intent && (!tf.intent_id || rt.live_intent.intent_id === tf.intent_id)) rt.live_intent = null;
      changedRuntime = true;
      await saveRuntime(DATA_ROOT, rt);
      const lAt = ensureLiveA(rt);
      log(`TICKET FAILURE recorded [Account B]; no order sent; Account B stays ${rt.armed === true ? 'ARMED' : 'disarmed'} (ticket failure does not disarm; Account A untouched, armed=${lAt.armed === true}): ${tfError}`);
      return { ok: true, record, account_number: Risk.ACCOUNT_NUMBER, ticket_failure: tf, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, stopped_reason: rt.stopped_reason || null, liveA: { armed: lAt.armed === true, stopped_reason: lAt.stopped_reason || null, open_trade: lAt.open_trade || null } } };
    } else if (event === 'order_rejected' || event === 'execution_error') {
      if (alertId) {
        await updateJournalEntry(DATA_ROOT, alertId, (e) => ({
          execution: Object.assign({}, e.execution || {}, { status: 'failed', error: body.error || null, failed_at: nowIso(), ...body }),
          stage: 3,
        }));
        await upsertScorecardEntry(DATA_ROOT, alertId, (e) => ({
          execution: Object.assign({}, e.execution || {}, { status: 'failed', error: body.error || null, failed_at: nowIso() }),
        }));
      }
      if (body.live === true && String(body.account_number || '').trim() === LIVEA_NUMBER) {
        const l = ensureLiveA(rt);
        const liveCallId = clipped(body.paper_call_id, 120) || null;
        const liveJournalId = body.journal_id ? clipped(body.journal_id, 160) : ('live-1001-' + (liveCallId || alertId || 'trade'));
        await updateJournalEntry(DATA_ROOT, liveJournalId, (e) => ({
          execution: Object.assign({}, e.execution || {}, { status: 'failed', error: body.error || event, failed_at: nowIso(), close_attempt: body.close_attempt || null }),
          live: true, account_number: LIVEA_NUMBER, account_id: LIVEA_ID, paper_call_id: liveCallId, stage: 3,
        }));
        l.armed = false;
        l.intent = null;
        l.stopped_reason = 'Account A' + ' execution failure: ' + clipped(body.error || event, 160);
        l.stopped_at = nowIso();
        changedRuntime = true;
        await saveRuntime(DATA_ROOT, rt);
        log(`execution failure recorded [Account A]; Account A disarmed (no flatten): ${l.stopped_reason}`);
        return { ok: true, record, account_number: LIVEA_NUMBER, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, liveA: { armed: l.armed === true, stopped_reason: l.stopped_reason || null } } };
      }
      if (body.live === true && isSimBRecord(body)) {
        // Sim route execution failure: disarm ONLY the sim route, never the
        // legacy Account B flags and never Account A, no global stop.
        const sE = ensureSimB(rt);
        const liveCallIdS = clipped(body.paper_call_id, 120) || null;
        const liveJournalIdS = body.journal_id ? clipped(body.journal_id, 160) : ('simB-' + (liveCallIdS || alertId || 'trade'));
        await updateJournalEntry(DATA_ROOT, liveJournalIdS, (e) => ({
          execution: Object.assign({}, e.execution || {}, { status: 'failed', error: body.error || event, failed_at: nowIso(), close_attempt: body.close_attempt || null }),
          live: true, route: SIMB_ROUTE, simB: true, account_number: SIMB_NUMBER, paper_call_id: liveCallIdS, stage: 3,
        }));
        sE.armed = false;
        sE.intent = null;
        sE.stopped_reason = 'sim execution failure: ' + clipped(body.error || event, 160);
        sE.stopped_at = nowIso();
        changedRuntime = true;
        await saveRuntime(DATA_ROOT, rt);
        log(`execution failure recorded [sim Account B]; sim route disarmed only (no flatten; legacy Account B flags and Account A untouched): ${sE.stopped_reason}`);
        return { ok: true, record, account_number: SIMB_NUMBER, route: SIMB_ROUTE, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, simB: { armed: false, stopped_reason: sE.stopped_reason } } };
      }
      if (body.live === true) {
        // Account B failure is isolated to Account B. It must not set the global
        // stop_requested flag, because Account A stays armed and independent.
        const liveCallId = clipped(body.paper_call_id, 120) || null;
        const liveJournalId = 'live-' + (liveCallId || alertId || 'trade');
        await updateJournalEntry(DATA_ROOT, liveJournalId, (e) => ({
          execution: Object.assign({}, e.execution || {}, { status: 'failed', error: body.error || event, failed_at: nowIso(), close_attempt: body.close_attempt || null }),
          live: true, account_number: Risk.ACCOUNT_NUMBER, paper_call_id: liveCallId, stage: 3,
        }));
        rt.dry_run = true;
        rt.paper_mode = true;
        rt.live_intent = null;
        rt.armed = false;
        rt.stopped_reason = 'Account B' + ' execution failure: ' + clipped(body.error || event, 160);
        rt.stopped_at = nowIso();
        changedRuntime = true;
        await saveRuntime(DATA_ROOT, rt);
        const lAe = ensureLiveA(rt);
        log(`execution failure recorded [Account B]; Account B disarmed only (no global stop; Account A untouched, armed=${lAe.armed === true}): ${rt.stopped_reason}`);
        return { ok: true, record, account_number: Risk.ACCOUNT_NUMBER, runtime: { armed: rt.armed, dry_run: rt.dry_run, paper_mode: rt.paper_mode, stop_requested: rt.stop_requested, stopped_reason: rt.stopped_reason || null, liveA: { armed: lAe.armed === true, stopped_reason: lAe.stopped_reason || null, open_trade: lAe.open_trade || null } } };
      } else if (rt.paper_mode === false) {
        rt.dry_run = true;
        rt.paper_mode = true;
        rt.live_intent = null;
      }
      rt.armed = false;
      rt.stop_requested = true;
      rt.stop_source = 'operator';
      rt.paper_stop_incident_active = null;
      rt.stopped_reason = 'execution failure: ' + clipped(body.error || event, 160);
      rt.stopped_at = nowIso();
      changedRuntime = true;
      log(`execution failure recorded; disarmed and stopped (no flatten): ${rt.stopped_reason}`);
    } else if (event === 'stop_requested') {
      const srAcct = String(body.account_number || '').trim();
      const srReason = String(body.reason || 'stop requested');
      const srB = srAcct === Risk.ACCOUNT_NUMBER || (!srAcct && isAccountBFloorReason(srReason));
      if (srAcct === LIVEA_NUMBER) {
        const lAsr = ensureLiveA(rt);
        lAsr.armed = false;
        lAsr.intent = null;
        lAsr.stopped_reason = clipped('Account A' + ' stop: ' + srReason, 200);
        lAsr.stopped_at = nowIso();
        changedRuntime = true;
      } else if (simBEnabled(rt) && srAcct === SIMB_NUMBER && rt.armed !== true) {
        // Sim route stop on Account B: disarm only the sim route (never the
        // legacy Account B flags, never a global stop, never Account A).
        const sSr = ensureSimB(rt);
        sSr.armed = false;
        sSr.intent = null;
        sSr.stopped_reason = clipped('sim stop: ' + srReason, 200);
        sSr.stopped_at = nowIso();
        changedRuntime = true;
      } else {
        const wasLive = rt.armed === true || rt.paper_mode === false;
        rt.armed = false;
        if (srB && liveBFloor(rt).hit) {
          // Account B floor stop: keep the stop scoped to Account B.
          const lBsr = ensureLiveB(rt);
          lBsr.stop_requested = true;
          if (lBsr.stop_source !== 'floor') lBsr.stop_source = isAutoStopReason(srReason) ? 'auto' : 'operator';
          if (!lBsr.stopped_reason) lBsr.stopped_reason = clipped(srReason, 120);
          if (!lBsr.stopped_at) lBsr.stopped_at = nowIso();
        } else {
          rt.stop_requested = true;
          rt.stop_source = isAutoStopReason(srReason) ? 'auto' : 'operator';
          rt.paper_stop_incident_active = null;
          rt.stopped_reason = clipped(srReason, 120);
          rt.stopped_at = nowIso();
        }
        rt.engine_running = false;
        rt.live_intent = null;
        if (wasLive) {
          rt.dry_run = true;
          rt.paper_mode = true;
        }
        if (!srB) {
          const lAsr = ensureLiveA(rt);
          lAsr.armed = false;
          lAsr.intent = null;
          lAsr.stopped_reason = clipped('Account A' + ' stop: ' + srReason, 200);
          lAsr.stopped_at = nowIso();
        }
        changedRuntime = true;
      }
    } else if (event === 'flatten_done') {
      if (rt.flatten_on_reconnect) {
        rt.flatten_on_reconnect = false;
        changedRuntime = true;
      }
      if (String(body.account_number || '').trim() === LIVEA_NUMBER) {
        const lAf = ensureLiveA(rt);
        if (lAf.flatten_request && (!body.journal_id || lAf.flatten_request.journal_id === body.journal_id)) {
          lAf.flatten_request = null;
          lAf.flatten_done_at = nowIso();
          lAf.flatten_done_reason = clipped(body.reason || 'done', 120);
          lAf.flatten_done_ok = body.ok === true;
          changedRuntime = true;
          log(`ACCOUNT A flatten_done recorded: journal=${body.journal_id || '—'} ok=${body.ok === true} reason=${body.reason || '—'}`);
        }
      } else if (rt.live_flatten_request && (!body.journal_id || rt.live_flatten_request.journal_id === body.journal_id)) {
        rt.live_flatten_request = null;
        rt.live_flatten_done_at = nowIso();
        rt.live_flatten_done_reason = clipped(body.reason || 'done', 120);
        rt.live_flatten_done_ok = body.ok === true;
        if (rt.simB && typeof rt.simB === 'object') {
          const sFl = ensureSimB(rt);
          if (sFl.flatten_request && (!body.journal_id || sFl.flatten_request.journal_id === body.journal_id)) sFl.flatten_request = null;
        }
        changedRuntime = true;
        log(`ACCOUNT B flatten_done recorded: journal=${body.journal_id || '—'} ok=${body.ok === true} reason=${body.reason || '—'}`);
      }
    }

    if (changedRuntime) await saveRuntime(DATA_ROOT, rt);
    return { ok: true, record, runtime: { armed: rt.armed, dry_run: rt.dry_run, stop_requested: rt.stop_requested, trades_today: rt.trades_today, stopped_for_day: rt.stopped_for_day }, proofs_changed: proofsChanged };
  });
}

async function recordTestOrderProof(body) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'test order body required');
  const id = clipped(body.id, 80) || `test-trade-${Date.now().toString(36)}`;
  const entry = body.entry && typeof body.entry === 'object' ? body.entry : {};
  const outcome = body.outcome && typeof body.outcome === 'object' ? body.outcome : {};
  const execution = body.execution && typeof body.execution === 'object' ? body.execution : {};
  if (!(Number(outcome.entry_price) > 0) || !(Number(outcome.exit_price) > 0)) {
    throw new HttpError(400, 'outcome.entry_price and outcome.exit_price are required');
  }
  return enqueueWrite(async () => {
    const existing = await readJournalEntries(DATA_ROOT);
    if (existing.some((e) => e.id === id)) return { ok: true, duplicate: true, id };
    const now = nowIso();
    const journalEntry = {
      id,
      schema: 'vest-bot-journal-v3',
      stage: 3,
      kind: 'test_trade_proof',
      test: true,
      created_at: now,
      created_at_ny: body.created_at_ny || now,
      saved_at: now,
      symbol: 'NAS100-PERP',
      data_symbol: Risk.SYMBOL,
      session: { ny_date: body.ny_date || Risk.tradingDayKey(Date.now()), alert_window_ny: 'Sun 18:00 ET - Fri 16:00 ET; daily break 16:00-18:00 ET' },
      level_type: 'test_order_proof',
      level_label: body.level_label || 'Smallest-lot order-path proof (test)',
      level_price: Number(body.level_price) || null,
      direction_hint: outcome.side || execution.side || 'long',
      price: Number(outcome.entry_price),
      close_price: Number(outcome.entry_price),
      atr_14: body.atr_14 !== undefined ? body.atr_14 : null,
      test_note:
        body.test_note ||
        'ONE smallest-lot market order on Account B' + ' to prove the order path; closed immediately via the page Flatten All control. Marked test; excluded from performance win rate and average R.',
      charts: {},
      decision: {
        status: 'trade',
        action: 'trade',
        side: outcome.side || execution.side || 'long',
        entry_type: 'market',
        entry: null,
        stop: Number(body.stop !== undefined ? body.stop : outcome.stop !== undefined ? outcome.stop : execution.stop),
        target: Number(body.target !== undefined ? body.target : outcome.target !== undefined ? outcome.target : execution.target),
        lot: Number(outcome.lot || execution.lot),
        reason: 'User-authorized smallest-lot order-path proof (not a model decision; test only).',
        source: 'manual_order_path_proof',
        model: null,
        validation: { valid: true, errors: [], late: false },
        at: now,
      },
      execution,
      outcome: Object.assign({ closed: true }, outcome),
      dry_run: null,
    };
    await appendJsonLine(JOURNAL_FILE, journalEntry);
    const summary = alertScoreSummary(journalEntry);
    await upsertScorecardEntry(DATA_ROOT, id, (e) => ({
      id,
      alert_id: id,
      created_at: now,
      updated_at: now,
      ny_date: summary.ny_date,
      test: true,
      alert: summary.alert,
      decision: conciseDecision(journalEntry.decision),
      execution,
      outcome: journalEntry.outcome,
    }));
    const rt = await readRuntime(DATA_ROOT);
    rt.trades_today = (Number(rt.trades_today) || 0) + 1;
    await saveRuntime(DATA_ROOT, rt);
    const proofs = await readProofs(DATA_ROOT);
    proofs.order_path_verified = true;
    proofs.order_path_at = now;
    proofs.order_path_summary = {
      alert_id: id,
      account: Risk.ACCOUNT_NUMBER,
      symbol: Risk.SYMBOL,
      side: outcome.side || execution.side || 'long',
      lot: outcome.lot || execution.lot,
      entry_price: outcome.entry_price,
      exit_price: outcome.exit_price,
      fees_usd: outcome.fees_usd,
      realized_pnl_usd: outcome.pnl_usd,
      balance_before: outcome.balance_before,
      balance_after: outcome.balance_after,
      opened_at: outcome.opened_at || execution.filled_at || null,
      closed_at: outcome.closed_at || null,
      exit_reason: outcome.exit_reason || 'manual_flatten_test',
      bracket_verified: outcome.bracket_verified === true,
      marked_test: true,
    };
    await saveProofs(DATA_ROOT, proofs);
    await appendJsonLine(EXECUTIONS_FILE, {
      event: 'test_order_proof_recorded',
      at: now,
      alert_id: id,
      test: true,
      outcome: journalEntry.outcome,
      execution,
    });
    await updateLastDayTrades(DATA_ROOT, summary.ny_date);
    log(`test order proof recorded: ${id} entry=${outcome.entry_price} exit=${outcome.exit_price} pnl=${outcome.pnl_usd}`);
    return { ok: true, id, entry: journalEntry };
  });
}

// ---------------------------------------------------------------------------
// HTTP helpers and state
// ---------------------------------------------------------------------------
function corsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return null;
  if (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://')) return origin;
  if (origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`) return origin;
  return false;
}

function setCors(req, res) {
  const allowed = corsOrigin(req);
  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', allowed);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  return allowed;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid JSON body'));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

async function servePng(res, filename) {
  if (!/^[A-Za-z0-9_-]+\.png$/.test(filename)) throw new HttpError(400, 'bad chart filename');
  const full = path.join(CHARTS_DIR, filename);
  if (!existsSync(full)) throw new HttpError(404, 'chart not found');
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
  createReadStream(full).pipe(res);
}

async function readState() {
  const [accountsRaw, settingsRaw, entries, rules, memory, scorecard, runtime, proofs, paperCalls, graphRaw, vaultCounts] = await Promise.all([
    readJsonFile(ACCOUNTS_FILE, []),
    readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS),
    readJournalEntries(DATA_ROOT),
    loadRules(DATA_ROOT),
    loadMemory(DATA_ROOT),
    loadScorecard(DATA_ROOT),
    readRuntime(DATA_ROOT),
    readProofs(DATA_ROOT),
    readPaperCalls(DATA_ROOT),
    readMemoryGraphStats(DATA_ROOT),
    vaultNoteCounts(VAULT_ROOT),
  ]);
  const stateNow = Date.now();
  const calls5m = paperCalls.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_FIVE_MIN);
  const r1Calls = paperCalls.filter((c) => strategyNameOfCall(c) === PAPER_STRATEGY_R1);
  const paperScoreboard = computeScoreboard(paperCalls, stateNow);
  const r1Scoreboard = computeScoreboard(paperCalls, stateNow, { strategy: PAPER_STRATEGY_R1 });
  const r1Loop = computeR1LoopState(paperCalls, runtime, stateNow);
  const branchNow = activeBranchFor(stateNow);
  const activeInstNow = branchNow.instrument || NDX_INSTRUMENT;
  const learningAll = deriveAllInstruments(calls5m, stateNow);
  const learningPublic = {};
  for (const [id, l] of Object.entries(learningAll)) {
    learningPublic[id] = {
      id,
      label: l.label,
      data_symbol: l.data_symbol,
      sample: l.sample,
      stats: l.stats,
      learned_settings: l.settings,
      loop_strategy: strategyForLoop(l),
      generated_at: l.generated_at,
    };
  }
  const activeLearning = learningAll[activeInstNow.id] || learningAll.ndx || null;
  const accounts = Array.isArray(accountsRaw) ? accountsRaw : [];
  const settings = sanitizeSettings(settingsRaw);
  const liveEntriesPause = live5mPauseInfo(settings);
  const alerts = entries.slice(-50).reverse();
  const arming = buildArmingRequirements({ runtime, proofs, scorecard, accounts });
  const armingA = buildArmingRequirementsA({ runtime, proofs });
  const snap = runtime.account_snapshot || {};
  const snapFreshNow = isSnapshotFresh(snap, Date.now());
  const riskCapNow = Risk.computeRiskCap({
    balance: snapFreshNow ? finiteOrNull(snap.equity) : null,
    maxDrawdownLimit: snapFreshNow ? finiteOrNull(snap.max_drawdown_limit) : null,
  });
  const liveEquity = snapFreshNow ? finiteOrNull(snap.equity) : null;
  const liveMdl = snapFreshNow ? finiteOrNull(snap.max_drawdown_limit) : null;
  const liveStarting = finiteOrNull(snap.starting_equity) || Risk.STARTING_EQUITY_USD;
  const liveRealized = finiteOrNull(runtime.live_realized_pnl_usd) || 0;
  const liveOpenRisk = finiteOrNull(runtime.live_open_risk_usd) || 0;
  const stopRefPreviewB = runtime.live_open_trade && finiteOrNull(runtime.live_open_trade.stop) > 0
    ? finiteOrNull(runtime.live_open_trade.stop)
    : (() => { const i = publicLiveIntent(runtime); const s = i ? finiteOrNull(i.rounded_stop !== null && i.rounded_stop !== undefined ? i.rounded_stop : i.stop) : null; return s > 0 ? s : null; })();
  const liveSection = {
    account_number: Risk.ACCOUNT_NUMBER,
    account_id: Risk.ACCOUNT_ID,
    account_type: 'Funded',
    account: {
      number: snap.account_number !== undefined ? snap.account_number : null,
      id: snap.account_id || null,
      type: snap.account_type || null,
      starting_equity_usd: liveStarting,
      equity: liveEquity,
      max_drawdown_limit: liveMdl,
      drawdown_limit_type: 'max_drawdown_limit',
      drawdown_left_usd: liveEquity !== null && liveMdl !== null ? round6(liveEquity - liveMdl) : null,
      leverage: Risk.LEVERAGE,
      snapshot_at: snap.snapshot_at || null,
      snapshot_fresh: snapFreshNow,
    },
    limits: Risk.capsSummary(),
    armed: runtime.armed === true && runtime.paper_mode === false && runtime.dry_run === false,
    halted: runtime.live_halted === true,
    halt_reason: runtime.live_halt_reason || null,
    halted_at: runtime.live_halted_at || null,
    realized_pnl_usd: liveRealized,
    realized_loss_usd: Math.max(0, -liveRealized),
    day_realized_pnl_usd: finiteOrNull(runtime.live_day_realized_pnl_usd) || 0,
    day_loss_usd: Math.max(0, -(finiteOrNull(runtime.live_day_realized_pnl_usd) || 0)),
    stopped_for_day: false,
    floor_hit: liveBFloor(runtime).hit,
    floor_hit_reason: liveBFloor(runtime).reason,
    floor_hit_at: liveBFloor(runtime).at,
    flatten_request: runtime.live_flatten_request || null,
    floor_action: 'equity at/below floor -> disarm Account B' + ', flatten only the bot-opened trade (when open), also triggers while flat, no auto re-arm',
    equity_drop_usd: liveEquity !== null ? round6(liveStarting - liveEquity) : null,
    equity_floor_usd: Risk.LIVE_EQUITY_FLOOR_USD,
    hard_stop_loss_usd: null,
    hard_stop_equity_drop_usd: null,
    day_stop_loss_usd: null,
    risk_per_trade_usd: null,
    max_loss_usd: null,
    per_trade_risk_cap: null,
    total_open_risk_usd: null,
    sizing_preview: publicSizingPreview(runtime, liveEquity, Risk.LIVE_EQUITY_FLOOR_USD, stopRefPreviewB),
    max_open_positions: Risk.LIVE_MAX_OPEN_POSITIONS,
    one_live_trade_at_a_time: true,
    open_trade: runtime.live_open_trade || null,
    pending_exit: runtime.live_pending_exit || null,
    open_risk_usd: liveOpenRisk,
    intent: publicLiveIntent(runtime),
    paper_calls_continue: true,
    stop_behavior: 'STOP/OFF in extension or dashboard disarms live trading at once and NEVER flattens positions; open trades keep their stop and target; no auto-flatten-all',
    auto_flatten_all: false,
    bracket: 'every live order sends protective stop-loss and take-profit bracket on the Vest ticket',
  };
  const liveASec = liveASection(runtime, armingA, settings);
  const simBSec = simBSection(runtime, buildSimBArmingRequirements({ runtime }));
  const aiBrainState = brainStatusFromRuntime(runtime, settings, stateNow);
  const latest5mTake = calls5m.slice().reverse().find((c) => c && c.paper_action === 'take') || null;
  const latestRiskMult = latest5mTake && finiteOrNull(latest5mTake.risk_multiplier) !== null ? Number(latest5mTake.risk_multiplier) : 1;
  const latestRisk = {
    base_risk_usd: Risk.FIXED_RISK_USD,
    strong_multiplier: Risk.CONFIDENCE_STRONG_MULTIPLIER,
    very_strong_multiplier: Risk.CONFIDENCE_VERY_STRONG_MULTIPLIER,
    source: latest5mTake ? 'latest_5m_take' : 'no_5m_take_yet',
    paper_call_id: latest5mTake ? latest5mTake.paper_id : null,
    bar_time: latest5mTake ? latest5mTake.bar_time || null : null,
    decision_at: latest5mTake ? latest5mTake.decision_at || null : null,
    side: latest5mTake ? latest5mTake.side || null : null,
    risk_multiplier: latestRiskMult,
    risk_budget_usd: latest5mTake ? (finiteOrNull(latest5mTake.risk_budget_usd) !== null ? Number(latest5mTake.risk_budget_usd) : round2(Risk.FIXED_RISK_USD * latestRiskMult)) : null,
    risk_usd: latest5mTake ? finiteOrNull(latest5mTake.risk_usd) : null,
    stop_distance_points: latest5mTake ? finiteOrNull(latest5mTake.stop_distance_points) : null,
    lot: latest5mTake ? finiteOrNull(latest5mTake.paper_lot) : null,
    confidence_reason: latest5mTake ? latest5mTake.confidence_reason || null : 'no 5m take yet',
    fields: latest5mTake ? {
      setup_weight: latest5mTake.strategy ? finiteOrNull(latest5mTake.strategy.setup_weight) : null,
      side_weight: latest5mTake.strategy ? finiteOrNull(latest5mTake.strategy.side_weight) : null,
      trend_5m: (latest5mTake.snapshot && latest5mTake.snapshot.market_context && latest5mTake.snapshot.market_context.trend_5m) || null,
      planned_r: finiteOrNull(latest5mTake.planned_r),
    } : null,
  };
  liveASec.latest_risk = latestRisk;
  return {
    ok: true,
    stage: 3,
    read_only: false,
    trading_armed: runtime.armed === true,
    trading_off: runtime.armed !== true,
    dry_run: runtime.dry_run !== false,
    paper_mode: runtime.paper_mode !== false,
    live: liveSection,
    live_risk: latestRisk,
    live_accounts: { '1002': liveSection, '1001': liveASec },
    live_accounts_armed: { '1002': liveSection.armed === true, '1001': liveASec.armed === true, 'simB': simBSec.armed === true },
    simB: simBSec,
    live_intent_simB: simBSec.intent || null,
    active_branch: branchNow.active_instrument,
    branches: {
      active_instrument: branchNow.active_instrument,
      ndx_open: branchNow.ndx_open,
      ndx_reason: branchNow.ndx_reason,
      next_eval_at: branchNow.next_eval_at,
      next_eval_at_ms: branchNow.next_eval_at_ms,
      next_ndx_open_at: branchNow.next_ndx_open_at,
      next_ndx_open_at_ms: branchNow.next_ndx_open_at_ms,
      page_path: branchNow.page_path,
      btc: {
        instrument: 'btc',
        symbol: 'BTC-PERP',
        data_symbol: 'BTC-PERP',
        display_symbol: 'BTC-PERP',
        active: branchNow.active_instrument === 'btc',
        ndx_open: branchNow.ndx_open,
        ndx_closed_reason: branchNow.ndx_reason,
        next_eval_at: branchNow.active_instrument === 'btc' ? new Date(branchNow.next_eval_at_ms).toISOString() : null,
        next_eval_at_ms: branchNow.active_instrument === 'btc' ? branchNow.next_eval_at_ms : null,
        page_path: '/trade/BTC-PERP',
        page_url: 'https://next.vestmarkets.com/trade/BTC-PERP',
        round_levels: [500, 1000],
        tpsl_tick: 0.1,
        taker_fee_rate: 0.0001,
        maker_fee_rate: 0,
        leverage: 50,
        lot_step: 0.0001,
        min_lot: 0.0001,
        contract_size: 1,
        lot_value_note: '1 lot = 1 BTC = 1 USDC per 1 USD price move; order value = lots x price; min lot 0.0001',
        sizing_rule: 'power_25_percent_room_cut_with_fees',
        one_position_at_a_time: true,
        daily_stop: false,
        per_trade_cap: false,
        hard_stop: false,
        setup_profile: 'btc-round500-v1',
        last_paper_loop: runtime.btc_paper_loop || null,
        legacy_calls_excluded_from_learning: calls5m.filter((c) => paperCallInstrumentId(c) === 'btc' && c.setup_profile !== 'btc-round500-v1').length,
        new_profile_calls: calls5m.filter((c) => paperCallInstrumentId(c) === 'btc' && c.setup_profile === 'btc-round500-v1').length,
      },
      ndx: {
        instrument: 'ndx',
        symbol: 'NDX-USD-PERP',
        display_symbol: 'NAS100-PERP',
        active: branchNow.active_instrument === 'ndx',
        open: branchNow.ndx_open,
        closed_reason: branchNow.ndx_reason,
        next_open_at: branchNow.next_ndx_open_at,
        next_open_at_ms: branchNow.next_ndx_open_at_ms,
        next_eval_at: branchNow.active_instrument === 'ndx' ? new Date(branchNow.next_eval_at_ms).toISOString() : null,
        page_path: '/trade/NAS100-PERP',
        round_step: 100,
        tpsl_tick: 0.25,
        taker_fee_rate: 0.000025,
        rules_changed: false,
        last_paper_loop: runtime.ndx_paper_loop || null,
        live_account_A_armed: liveASec.armed === true,
        live_account_A_enabled: liveASec.enabled === true,
        live_account_A_open_trade: liveASec.open_trade || null,
        live_account_B_armed: liveSection.armed === true,
      },
    },
    btc_branch: {
      instrument: 'btc',
      symbol: 'BTC-PERP',
      data_symbol: 'BTC-PERP',
      display_symbol: 'BTC-PERP',
      active: branchNow.active_instrument === 'btc',
      ndx_open: branchNow.ndx_open,
      ndx_closed_reason: branchNow.ndx_reason,
      next_eval_at: branchNow.active_instrument === 'btc' ? new Date(branchNow.next_eval_at_ms).toISOString() : null,
      next_eval_at_ms: branchNow.active_instrument === 'btc' ? branchNow.next_eval_at_ms : null,
      page_path: '/trade/BTC-PERP',
      next_ndx_open_at: branchNow.next_ndx_open_at,
      next_ndx_open_at_ms: branchNow.next_ndx_open_at_ms,
      setup_profile: 'btc-round500-v1',
      setup_rules: ['round_500', 'round_1000', 'session_high_low_prior_utc_day', '5m_fvg_retest'],
      round_levels: [500, 1000],
      tpsl_tick: 0.1,
      taker_fee_rate: 0.0001,
      maker_fee_rate: 0,
      leverage: 50,
      lot_step: 0.0001,
      min_lot: 0.0001,
      contract_size: 1,
      lot_value_note: '1 lot = 1 BTC = 1 USDC per 1 USD price move; order value = lots x price; min lot 0.0001',
      sizing_rule: 'base 25% of 50x equity, cut to fit room above Account A Vest hard floor; fees 0.0001 per side included in risk at stop; never send if risk at stop > room',
      one_position_at_a_time: true,
      daily_stop: false,
      per_trade_cap: false,
      hard_stop: false,
      last_paper_loop: runtime.btc_paper_loop || null,
      last_live_intent: liveASec.intent && liveASec.intent.instrument === 'btc' ? liveASec.intent : null,
      last_live_open_trade: liveASec.open_trade && String(liveASec.open_trade.instrument || '') === 'btc' ? liveASec.open_trade : null,
      live_account_A: { armed: liveASec.armed === true, enabled: liveASec.enabled === true, room_usd: liveASec.risk_room ? liveASec.risk_room.room_usd : null, hard_floor_usd: liveASec.risk_room ? liveASec.risk_room.hard_floor_usd : null, vest_logged_out: runtime.vest_logged_out === true },
      legacy_calls_excluded_from_learning: calls5m.filter((c) => paperCallInstrumentId(c) === 'btc' && c.setup_profile !== 'btc-round500-v1').length,
      new_profile_calls: calls5m.filter((c) => paperCallInstrumentId(c) === 'btc' && c.setup_profile === 'btc-round500-v1').length,
      scoreboard_new_profile: computeInstrumentStats(calls5m.filter((c) => paperCallInstrumentId(c) === 'btc' && c.setup_profile === 'btc-round500-v1'), 'btc'),
    },
    live_accounts_limits: { '1002': liveSection.limits, '1001': liveASec.limits },
    live_entries_paused: liveEntriesPause.paused,
    live_entries_pause_reason: liveEntriesPause.reason,
    allow_live_5m_entries: liveEntriesPause.allow_live_5m_entries,
    live_entries_pause: liveEntriesPause,
    live_accounts_checks: { '1002': arming.list, '1001': armingA.list },
    arming_requirements_A: armingA,
    vest_logged_out: runtime.vest_logged_out === true,
    vest_logged_out_at: runtime.vest_logged_out_at || null,
    vest_logged_out_reason: runtime.vest_logged_out_reason || null,
    vest_logged_in_at: runtime.vest_logged_in_at || null,
    paper: {
      mode: 'paper',
      ledger_file: 'data/paper-calls.jsonl',
      summary_file: PAPER_SUMMARY_REL,
      memory_page: '/memory',
      memory_graph: {
        file: 'data/memory-graph.json',
        nodes: graphRaw && graphRaw.stats ? graphRaw.stats.nodes : 0,
        edges: graphRaw && graphRaw.stats ? graphRaw.stats.edges : 0,
        lessons: graphRaw && graphRaw.stats ? graphRaw.stats.lessons : 0,
        categories: graphRaw && graphRaw.stats ? graphRaw.stats.categories || 0 : 0,
        subcategories: graphRaw && graphRaw.stats ? graphRaw.stats.subcategories || 0 : 0,
        by_instrument: graphRaw && graphRaw.stats ? graphRaw.stats.by_instrument || null : null,
        strategies: graphRaw && graphRaw.stats ? graphRaw.stats.strategies || null : null,
        updated_at: graphRaw ? graphRaw.generated_at : null,
      },
      learning: {
        note: 'Per-instrument learning. Each instrument uses only its own closed paper trades. Defaults: 1.5x ATR stop, round 25 target (min 0.5R), setup/side weight 1.0. Derived values carry source=derived and the counts that caused them.',
        active_instrument: activeInstNow.id,
        instruments: learningPublic,
      },
      scoreboard_by_instrument: {
        ndx: computeInstrumentStats(calls5m, 'ndx'),
        btc: computeInstrumentStats(calls5m, 'btc'),
      },
      vault: {
        path: VAULT_ROOT,
        home: path.join(VAULT_ROOT, 'Home.md'),
        exists: vaultCounts.exists,
        total: vaultCounts.total,
        counts: vaultCounts.counts,
        how_to_open: 'Obsidian → Open folder as vault → pick this folder (Home.md is the index)',
      },
      limits: {
        no_trade_limit: true,
        concurrent_trades: true,
        hours: '24/7',
        day_stop: false,
        session_window: false,
        time_limit_hours: 24,
        note: 'paper mode: no trade limits; live-mode limits stay in code for real trading only',
      },
      pending_reviews: calls5m.filter((c) => c.paper_action === 'take' && c.score_status === 'scored' && !c.chat_review).length,
      r1_pending_reviews: r1Calls.filter((c) => c.paper_action === 'take' && c.score_status === 'scored' && !c.chat_review).length,
      instrument: {
        id: activeInstNow.id,
        label: activeInstNow.label,
        data_symbol: activeInstNow.data_symbol,
        display_symbol: activeInstNow.display_symbol,
        asset: activeInstNow.asset,
        hours: activeInstNow.hours,
        round_step: activeInstNow.round_step,
        round_steps: activeInstNow.round_steps || [activeInstNow.round_step],
        tick_size: activeInstNow.tick_size || (activeInstNow.id === 'btc' ? 0.1 : Risk.TPSL_TICK),
        price_decimals: activeInstNow.price_decimals || (activeInstNow.id === 'btc' ? 1 : 2),
        leverage: activeInstNow.leverage || 50,
        lot_step: activeInstNow.lot_step || Risk.LOT_STEP,
        min_lot: activeInstNow.min_lot || Risk.MIN_LOT,
        contract_size: activeInstNow.contract_size || 1,
        point_value_per_lot: activeInstNow.point_value_per_lot || 1,
        sizing_rule: activeInstNow.sizing_rule || null,
        session_levels: activeInstNow.session_levels,
        taker_fee_rate: activeInstNow.taker_fee_rate,
        slippage_buffer_points: activeInstNow.slippage_buffer_points,
        setup_profile: activeInstNow.setup_profile || null,
        source: 'session branch (NDX open -> ndx, NDX closed -> btc)',
        configured_at: activeInstNow.configured_at || null,
        note: activeInstNow.note,
        config_file: 'data/btc-perp.json',
      },
      strategy: PAPER_STRATEGY_FIVE_MIN,
      scoreboard_by_strategy: {
        [PAPER_STRATEGY_FIVE_MIN]: paperScoreboard,
        [PAPER_STRATEGY_R1]: r1Scoreboard,
      },
      loop: Object.assign(computeLoopState(paperCalls, runtime, stateNow, activeInstNow), {
        learned_strategy: activeLearning ? strategyForLoop(activeLearning) : null,
        branch: branchNow.active_instrument,
        ndx_open: branchNow.ndx_open,
        ndx_reason: branchNow.ndx_reason,
      }),
      scoreboard: paperScoreboard,
      latest_risk: latestRisk,
      calls: calls5m.slice(-50).reverse(),
      r1: {
        strategy_name: R1_STRATEGY,
        strategy_label: R1_LABEL,
        mode: 'paper_only',
        ledger_file: 'data/paper-calls.jsonl',
        loop: r1Loop,
        scoreboard: r1Scoreboard,
        calls: r1Calls.slice(-50).reverse(),
        pending_reviews: r1Calls.filter((c) => c.paper_action === 'take' && c.score_status === 'scored' && !c.chat_review).length,
        sizing_assumption: 'R1 paper R and dollars use the live room-based sizing rule (20% of 50x equity, cut to fit equity - $995 floor, rounded down), assuming Account B room from runtime.account_snapshot; the exact equity, floor, room, lots and risk are written on each R1 call.',
        rule: R1_RULE_SUMMARY,
        live_order_path: false,
        note: 'Separate R1 sweep line; R1 calls never mix with the 5m engine scoreboard and never create live intents. Live Accounts 1001/1002 keep their current rules (short-side block removed).',
      },
    },
    paper_scoreboard: paperScoreboard,
    server_time: nowIso(),
    broker: { id: BROKER.id, name: BROKER.name, adapter: `brokers/${BROKER.id}/adapter.mjs`, execution_mode: BROKER.execution.mode },
    data_root: DATA_ROOT,
    knowledge_dir: KNOWLEDGE_DIR,
    accounts,
    settings,
    alerts,
    limits: { max_accounts: MAX_ACCOUNTS },
    stats: {
      accounts: accounts.length,
      alerts: entries.length,
      test_alerts: entries.filter((e) => e.test === true).length,
      live_alerts: entries.filter((e) => e.test !== true).length,
      decisions: scorecard.running.decisions,
      trade_decisions: scorecard.running.trade_decisions,
      closed_trades: scorecard.running.closed_trades,
      wins: scorecard.running.wins,
      losses: scorecard.running.losses,
      win_rate: scorecard.running.win_rate,
      avg_r: scorecard.running.avg_r,
      total_pnl_usd: scorecard.running.total_pnl_usd,
      test_trades: scorecard.running.test_trades,
    },
    rules: {
      timezone: 'America/New_York',
      alert_window_ny: 'Sun 18:00 ET - Fri 16:00 ET; closed daily 16:00-18:00 ET (closed 1m candle closes only)',
      entry_window_ny: 'market open; no new entries in last 2 minutes before 16:00 ET',
      timeout_ny: 'flat at 16:00 ET (daily break 16:00-18:00 ET)',
      day_reset_et: '16:00',
      premarket_ny: 'available 04:00-16:00 ET (high/low built from 04:00-09:30 ET bars)',
      round_step: INSTRUMENT.round_step,
      paper_loop_instrument: activeInstNow.id,
      paper_loop_symbol: activeInstNow.data_symbol,
      paper_loop_session_levels: activeInstNow.session_levels === 'prior_day' ? 'prior UTC day high/low (crypto has no premarket)' : 'premarket high/low (04:00-09:30 ET)',
      fvg_atr_multiple: settings.fvg_atr_multiple,
      active_release_bars: settings.active_release_bars,
      rearm_bars: settings.rearm_bars,
      freebuff_model: settings.freebuff_model,
      decision_provider: settings.decision_provider,
      chat_timeout_ms: settings.chat_timeout_ms,
      allow_live_5m_entries: settings.allow_live_5m_entries,
      ai_entry_filter: settings.ai_entry_filter,
      ai_trade_management: settings.ai_trade_management,
      ai_entry_timeout_ms: settings.ai_entry_timeout_ms,
      ai_manage_timeout_ms: settings.ai_manage_timeout_ms,
      rules_file: rules.path,
      rules_sha256: rules.sha256,
      rules_loaded: rules.ok,
    },
    caps: Risk.capsSummary(),
    risk: Object.assign(buildAccountContext(runtime, Date.now()), {
      per_trade_risk_cap_usd: riskCapNow.valid ? riskCapNow.capUsd : null,
      risk_cap_valid: riskCapNow.valid,
      last_quote: quoteForPrompt(runtime, null, Date.now()),
    }),
    runtime: {
      ...runtime,
      liveB: liveBStop(runtime),
      stop_requested: runtime.stop_requested === true,
      account_snapshot: snap,
    },
    model_status: runtime.model_status || { ok: null, detail: 'No model call yet.' },
    pending_alert: pendingAlertPublic(activePendingAlert()),
    ai_brain: aiBrainState,
    ai_entry_counts: entryCountsView(runtime, stateNow),
    pending_brain: pendingBrainPublic(activePendingBrain()),
    vest_accounts: runtime.vest_accounts || null,
    proofs,
    arming_requirements: arming,
    memory,
    scorecard,
    decisions: alerts.map((a) => ({
      id: a.id,
      test: a.test === true,
      created_at_ny: a.created_at_ny || null,
      level_label: a.level_label || null,
      level_price: a.level_price !== undefined ? a.level_price : a.level,
      decision: a.decision || null,
      outcome: a.outcome || null,
      execution: a.execution || null,
    })),
  };
}

async function heartbeatLite(body) {
  return enqueueWrite(async () => {
    const rt = await readRuntime(DATA_ROOT);
    const prevDayKey = rt.day_key;
    rollDayIfNeeded(rt, Date.now());
    const rolled = !!prevDayKey && rt.day_key !== prevDayKey;
    const now = nowIso();
    rt.last_heartbeat_at = now;
    rt.extension_connected = true;
    // Which Vest page delivered this heartbeat (NDX or BTC branch).
    const pageInstIn = String(body.pageInstrument || '').trim().toLowerCase();
    const pageSymIn = String(body.pageSymbol || body.dataSymbol || '').trim().toUpperCase();
    if (pageInstIn === 'ndx' || pageInstIn === 'btc') {
      rt.page_instrument = pageInstIn;
      rt.page_instrument_at = now;
      rt.page_path = body.pagePath ? clipped(String(body.pagePath), 80) : (pageInstIn === 'btc' ? '/trade/BTC-PERP' : '/trade/NAS100-PERP');
    }
    if (pageSymIn) rt.page_symbol = clipped(pageSymIn, 40);
    // The new branch page is heartbeating: the bot's own page switch is done.
    if (rt.page_switch && typeof rt.page_switch === 'object') {
      const psWant = String(rt.page_switch.to_path || '').replace(/\/+$/, '');
      const psCur = String(rt.page_path || '').replace(/\/+$/, '');
      if (psWant && psCur === psWant) {
        rt.last_page_switch = Object.assign({}, rt.page_switch, { completed_at: now, completed_page_instrument: rt.page_instrument || null });
        rt.page_switch = null;
        log(`PAGE SWITCH completed: heartbeat from ${psCur} — armed routes keep their state`);
      }
    }
    // The heartbeat is current now: clear a stale automatic stop reason once.
    clearAutoStopIfStale(rt, 'fresh heartbeat');
    // Vest login watchdog: the extension reports when the Vest page shows
    // Sign Up / Log In or account data returns 401/403. Set a visible state
    // flag and write one journal entry per change. No password or credential
    // is read or stored by the bot.
    // Scope: the live Vest tab is the tab that most recently delivered fresh
    // Vest account data (body.vestDataAt). A report from another tab, or a
    // short 401 while fresh data is still arriving, must not mark logged out.
    // Debounce: a 401-based report must hold for 2 heartbeat reports in a row.
    const nowMsWd = Date.now();
    const tabIdWd = body.tabSessionId !== undefined && body.tabSessionId !== null ? clipped(String(body.tabSessionId), 80) : null;
    const vestDataAtIn = finiteOrNull(body.vestDataAt);
    if (tabIdWd && vestDataAtIn !== null && vestDataAtIn > 0 && nowMsWd - vestDataAtIn >= -5000 && nowMsWd - vestDataAtIn <= 15000) {
      rt.vest_data_tab_id = tabIdWd;
      rt.vest_data_tab_at = new Date(vestDataAtIn).toISOString();
    }
    if (typeof body.vestLoggedOut === 'boolean') {
      const wasLoggedOut = rt.vest_logged_out === true;
      if (body.vestLoggedOut === true) {
        const why = clipped(body.vestLoggedOutReason || 'Vest page shows Sign Up / Log In', 200);
        const domSignedOut = /Sign Up \/ Log In/i.test(why);
        const liveTabId = rt.vest_data_tab_id || null;
        const fromOtherTab = !!(tabIdWd && liveTabId && tabIdWd !== liveTabId);
        const liveDataAt = rt.vest_data_tab_at ? Date.parse(rt.vest_data_tab_at) : 0;
        const liveDataRecent = Number.isFinite(liveDataAt) && liveDataAt > 0 && nowMsWd - liveDataAt <= 15000;
        let acceptLogout = domSignedOut ? !fromOtherTab : (!fromOtherTab && !liveDataRecent);
        if (acceptLogout && !domSignedOut) {
          const pend = rt.vest_logged_out_pending && typeof rt.vest_logged_out_pending === 'object' ? rt.vest_logged_out_pending : null;
          const pendAt = pend && pend.at ? Date.parse(pend.at) : 0;
          const sameTab = pend && (pend.tab_id || null) === (tabIdWd || null);
          const stillPending = pend && sameTab && Number.isFinite(pendAt) && nowMsWd - pendAt <= 120000;
          const count = stillPending ? (Number(pend.count) || 0) + 1 : 1;
          rt.vest_logged_out_pending = { tab_id: tabIdWd, count, at: now };
          if (count < 2) acceptLogout = false;
        }
        if (acceptLogout) {
          rt.vest_logged_out_pending = null;
          if (!wasLoggedOut) {
            rt.vest_logged_out = true;
            rt.vest_logged_out_at = now;
            rt.vest_logged_out_reason = why;
            try {
              await appendJsonLine(JOURNAL_FILE, {
                id: 'vest-logged-out-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
                schema: 'vest-bot-journal-v3', stage: 3, kind: 'vest_logged_out', live: true, test: false,
                account_numbers: [Risk.ACCOUNT_NUMBER, LIVEA_NUMBER], account_number: null,
                created_at: now, created_at_ny: now, saved_at: now,
                reason: why,
                note: 'Vest tab is logged out. No new account snapshots arrive and live entries are blocked until the operator logs in on the Vest tab. The bot stores no password or credential.',
                decision: null, outcome: null, execution: null,
              });
              log('VEST LOGGED OUT: ' + why + ' — log in on the Vest tab; live entries blocked, paper calls continue');
            } catch (err) { log('vest logged out journal error', (err && err.message) || err); }
          }
        }
        rt.vest_logged_out_seen_at = now;
      } else if (wasLoggedOut) {
        rt.vest_logged_out_pending = null;
        rt.vest_logged_out = false;
        rt.vest_logged_out_at = null;
        rt.vest_logged_out_reason = null;
        rt.vest_logged_in_at = now;
        try {
          await appendJsonLine(JOURNAL_FILE, {
            id: 'vest-logged-in-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
            schema: 'vest-bot-journal-v3', stage: 3, kind: 'vest_logged_in', live: true, test: false,
            account_numbers: [Risk.ACCOUNT_NUMBER, LIVEA_NUMBER], account_number: null,
            created_at: now, created_at_ny: now, saved_at: now,
            reason: 'Vest page shows the signed-in account view again',
            note: 'Vest tab is signed in again. Account snapshots can arrive again; live entries still need a fresh snapshot, arming and the normal checks.',
            decision: null, outcome: null, execution: null,
          });
          log('VEST LOGGED IN: Vest tab session restored');
        } catch (err) { log('vest logged in journal error', (err && err.message) || err); }
      } else {
        rt.vest_logged_out_pending = null;
      }
    }
    const prev = rt.account_snapshot || {};
    const nowMs = Date.now();
    const reportedEquity = finiteOrNull(body.equity);
    const equity = normalizeEquityReadback(reportedEquity, {
      equitySource: body.equitySource,
      marginAdjusted: body.marginAdjusted === true,
      openTrade: rt.live_open_trade,
    });
    const marginAddedIn = equity !== null && reportedEquity !== null ? round6(equity - reportedEquity) : 0;
    const dayStartIn = finiteOrNull(body.dayStartEquity);
    const maxDrawdownLimitIn = finiteOrNull(body.maxDrawdownLimit);
    const snapAtIn = parseTimeMs(body.accountSnapshotAt);
    const incomingFresh = snapAtIn !== null && nowMs - snapAtIn >= -5000 && nowMs - snapAtIn <= ACCOUNT_SNAPSHOT_MAX_AGE_MS && equity !== null && maxDrawdownLimitIn !== null;
    let startEquityIn = finiteOrNull(body.startingEquity);
    if (startEquityIn === null && body.vestAccounts && Array.isArray(body.vestAccounts.accounts)) {
      const aB = body.vestAccounts.accounts.find((a) => a && String(a.number) === Risk.ACCOUNT_NUMBER);
      if (aB) startEquityIn = finiteOrNull(aB.starting_balance);
    }
    if (startEquityIn === null) startEquityIn = finiteOrNull(prev.starting_equity) || Risk.STARTING_EQUITY_USD;
    const openPos = Math.max(0, Math.trunc(Number(body.openPositions || 0)));
    let nextEquity = prev.equity !== undefined ? prev.equity : null;
    let nextMdl = prev.max_drawdown_limit !== undefined ? prev.max_drawdown_limit : null;
    let nextSnapAt = prev.snapshot_at || null;
    let nextSource = prev.source || body.source || 'extension heartbeat';
    let nextMdlSource = prev.drawdown_limit_source || null;
    if (incomingFresh) {
      nextEquity = equity;
      nextMdl = maxDrawdownLimitIn;
      nextSnapAt = new Date(snapAtIn).toISOString();
      nextSource = body.source || 'extension heartbeat';
      nextMdlSource = body.drawdownLimitSource || 'vest_account_data';
    }
    const snap = {
      account_number: body.accountNumber !== undefined ? String(body.accountNumber || '') : prev.account_number || '',
      account_id: body.accountId || prev.account_id || '',
      account_type: body.accountType || prev.account_type || 'Funded',
      equity: nextEquity,
      equity_readback: incomingFresh ? (finiteOrNull(body.equityRaw) !== null ? finiteOrNull(body.equityRaw) : reportedEquity) : (prev.equity_readback !== undefined ? prev.equity_readback : null),
      equity_source: incomingFresh ? (body.equitySource ? clipped(body.equitySource, 80) : null) : (prev.equity_source || null),
      locked_margin_added_usd: incomingFresh ? (marginAddedIn > 0 ? marginAddedIn : 0) : (prev.locked_margin_added_usd !== undefined ? prev.locked_margin_added_usd : 0),
      margin_adjusted: incomingFresh ? (marginAddedIn > 0 || body.marginAdjusted === true) : prev.margin_adjusted === true,
      starting_equity: startEquityIn,
      day_start_equity: dayStartIn !== null ? dayStartIn : prev.day_start_equity,
      max_drawdown_limit: nextMdl,
      drawdown_limit_source: nextMdlSource,
      snapshot_at: nextSnapAt,
      snapshot_fresh: false,
      snapshot_age_ms: null,
      open_positions: openPos,
      positions_known: body.positionsKnown !== false,
      updated_at: now,
      source: nextSource,
    };
    snap.snapshot_fresh = isSnapshotFresh(snap, nowMs);
    snap.snapshot_age_ms = snapshotAgeMs(snap, nowMs);
    if (!snap.snapshot_fresh) {
      snap.equity = null;
      snap.max_drawdown_limit = null;
      snap.drawdown_limit_source = null;
    }
    rt.account_snapshot = snap;
    // Day-start equity resets to the balance at 16:00 ET when the trading day rolls.
    if (rolled) {
      rt.day_start_equity = equity !== null && equity > 0 ? equity : (dayStartIn !== null && dayStartIn > 0 ? dayStartIn : rt.day_start_equity || 1000);
      snap.day_start_equity = rt.day_start_equity;
    } else if (!(Number(rt.day_start_equity) > 0) && dayStartIn !== null && dayStartIn > 0) {
      rt.day_start_equity = dayStartIn;
    }
    if (body.vestAccounts && typeof body.vestAccounts === 'object' && Array.isArray(body.vestAccounts.accounts)) {
      const seenAccounts = body.vestAccounts.accounts.slice(0, 25).map((a) => ({
        id: a && a.id ? clipped(a.id, 80) : null,
        number: a && a.number !== null && a.number !== undefined ? clipped(a.number, 30) : null,
        type: a && a.type ? clipped(a.type, 24) : null,
        status: a && a.status ? clipped(a.status, 40) : null,
        balance: a ? finiteOrNull(a.balance) : null,
        starting_balance: a ? finiteOrNull(a.starting_balance) : null,
        balance_source: a && a.balance_source ? clipped(a.balance_source, 40) : null,
        max_drawdown_limit: a ? finiteOrNull(a.max_drawdown_limit) : null,
        active: !a || a.active !== false,
        snapshot_at: a && a.snapshot_at ? clipped(a.snapshot_at, 40) : null,
        balance_snapshot_at: a && a.balance_snapshot_at ? clipped(a.balance_snapshot_at, 40) : null,
      }));
      rt.vest_accounts = {
        received_at: now,
        captured_at: body.vestAccounts.captured_at ? clipped(body.vestAccounts.captured_at, 40) : null,
        selected_account_number: body.vestAccounts.selected_account_number !== null && body.vestAccounts.selected_account_number !== undefined ? clipped(body.vestAccounts.selected_account_number, 30) : null,
        accounts: seenAccounts,
      };
    }
    // Account A snapshot + drawdown stop check (independent of Account B limits).
    const lAhb = updateLiveASnapshot(rt, body, nowMs);
    if (lAhb.enabled === true && lAhb.auto_disarmed === true && lAhb.drawdown_hit !== true && !isGlobalStopRequested(rt)) {
      lAhb.armed = true;
      lAhb.auto_disarmed = false;
      lAhb.stopped_reason = null;
      lAhb.stopped_at = null;
      log('AUTO RE-ARMED Account A after extension heartbeat returned');
    }
    checkLiveADrawdown(rt, nowMs);
    const quoteRawIn = body.quote && typeof body.quote === 'object' ? body.quote : null;
    const quoteSymRaw = quoteRawIn ? String(quoteRawIn.data_symbol || quoteRawIn.symbol || '').toUpperCase() : '';
    const quoteIsBtc = pageInstIn === 'btc' || pageSymIn === 'BTC-PERP' || quoteSymRaw === 'BTC-PERP' || String(quoteRawIn && quoteRawIn.instrument || '').toLowerCase() === 'btc';
    const quoteIn = normalizeQuote(quoteRawIn ? Object.assign({}, quoteRawIn, {
      instrument: quoteIsBtc ? 'btc' : 'ndx',
      symbol: quoteIsBtc ? 'BTC-PERP' : 'NDX-USD-PERP',
      data_symbol: quoteIsBtc ? 'BTC-PERP' : 'NDX-USD-PERP',
    }) : null, Date.now());
    if (quoteIn) {
      if (quoteIsBtc) {
        rt.last_quote_btc = quoteIn;
        rt.last_quote_btc_received_at = now;
      } else {
        rt.last_quote = quoteIn;
        rt.last_quote_received_at = now;
      }
    }
    if (body.tradesToday !== undefined && Number.isFinite(Number(body.tradesToday))) {
      // Server's own count from recorded fills is authoritative; keep the higher value.
      rt.trades_today = Math.max(Number(rt.trades_today) || 0, Math.trunc(Number(body.tradesToday)));
    }
    rt.last_heartbeat = {
      at: now,
      engine_running: body.engineRunning === true,
      simB_manage: body.simBManage === true,
      power_on: body.powerOn !== false,
      armed: body.armed === true,
      dry_run: body.dryRun !== false,
      account: snap.account_number,
      open_positions: openPos,
      last_price: finiteOrNull(body.lastPrice),
      has_open_trade: body.hasOpenTrade === true,
      flat_on_page: body.flatOnPage === true,
      quote_available: !!quoteIn,
      quote_instrument: quoteIn ? (quoteIsBtc ? 'btc' : 'ndx') : null,
      page_instrument: rt.page_instrument || null,
      page_symbol: rt.page_symbol || null,
      max_drawdown_limit: snap.snapshot_fresh ? snap.max_drawdown_limit : null,
      account_snapshot_at: snap.snapshot_at,
      account_snapshot_age_ms: snap.snapshot_age_ms,
      account_snapshot_fresh: snap.snapshot_fresh,
    };
    // Account B boundary: only the $995 equity floor. It triggers when a trade
    // is open and also while flat. It disarms and requests flatten of the bot
    // trade only. There is no day stop and no hard stop.
    const simHb = simBEnabled(rt) ? ensureSimB(rt) : null;
    if (!simHb && !liveBFloor(rt).hit && snap.snapshot_fresh && snap.equity !== null && finiteOrNull(snap.equity) <= Risk.LIVE_EQUITY_FLOOR_USD + 1e-9) {
      floorStopLive(rt, 'equity $' + Number(snap.equity).toFixed(2) + ' at/below floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2));
    }
    if (!simHb && rt.armed && liveBFloor(rt).hit) floorStopLive(rt, liveBFloor(rt).reason || 'drawdown floor hit');
    if (simHb) {
      // Sim route on Account B: floor $990 (Vest max_drawdown_limit), never the
      // legacy $995 floor. On hit: disarm the sim route and request flatten of
      // the sim bot's own trade only; Account A and manual trades untouched.
      const simFloorHb = simBFloor(rt);
      const simEq = snap.snapshot_fresh ? finiteOrNull(snap.equity) : null;
      if (!simHb.floor_hit && simEq !== null && simEq <= simFloorHb + 1e-9) {
        simBFloorStop(rt, 'equity $' + simEq.toFixed(2) + ' at/below sim floor $' + simFloorHb.toFixed(2));
        log(`SIM B FLOOR HIT [Account B]: equity $${simEq.toFixed(2)} at/below floor $${simFloorHb.toFixed(2)} — sim route disarmed (no auto re-arm), only the sim bot trade is flattened; Account A untouched`);
      }
      if (simHb.floor_hit === true && simHb.armed === true) simHb.armed = false;
    }
    // If the bot was armed and the extension power is OFF, disarm live. Never flatten.
    if (rt.armed && body.powerOn === false) {
      rt.armed = false;
      rt.dry_run = true;
      rt.paper_mode = true;
      rt.stop_requested = true;
      rt.engine_running = false;
      rt.live_intent = null;
      rt.stopped_reason = 'extension power off while armed';
      rt.stopped_at = now;
    }
    if (body.powerOn === false) {
      const lAp = ensureLiveA(rt);
      if (lAp.enabled === true && (lAp.armed === true || lAp.intent)) {
        lAp.armed = false;
        lAp.intent = null;
        lAp.auto_disarmed = false;
        lAp.stopped_reason = 'extension power off (Account A' + ')';
        lAp.stopped_at = now;
      }
      if (simHb && simHb.enabled === true && (simHb.armed === true || simHb.intent)) {
        simHb.armed = false;
        simHb.intent = null;
        simHb.stopped_reason = 'extension power off (sim Account B' + ')';
        simHb.stopped_at = now;
      }
    }
    try {
      await saveRuntime(DATA_ROOT, rt);
    } catch (err) {
      // A failed disk save must not turn a heartbeat into HTTP 500: the extension
      // treats a 5xx heartbeat as a lost server and runs its stop path.
      log('heartbeat save failed after retries; heartbeat accepted without persisting', (err && (err.code || err.message)) || err);
    }
    const branchNowHb = activeBranchFor(Date.now());
    return {
      ok: true,
      server_time: now,
      branch: branchNowHb,
      btc_branch: {
        active: branchNowHb.active_instrument === 'btc',
        instrument: 'btc',
        symbol: 'BTC-PERP',
        page_path: '/trade/BTC-PERP',
        next_eval_at: new Date(branchNowHb.next_eval_at_ms).toISOString(),
        ndx_open: branchNowHb.ndx_open,
        ndx_closed_reason: branchNowHb.ndx_reason,
        next_ndx_open_at: branchNowHb.next_ndx_open_at,
      },
      page_instrument: rt.page_instrument || null,
      page_symbol: rt.page_symbol || null,
      runtime: {
        armed: rt.armed === true,
        dry_run: rt.dry_run !== false,
        paper_mode: rt.paper_mode !== false,
        engine_running: rt.engine_running === true,
        stop_requested: rt.stop_requested === true,
        liveB: liveBStop(rt),
        stop_source: rt.stop_source || null,
        stopped_for_day: rt.stopped_for_day === true,
        stopped_reason: rt.stopped_reason || null,
        flatten_on_reconnect: false,
        day_key: rt.day_key,
        day_start_equity: rt.day_start_equity,
        trades_today: rt.trades_today,
        extension_connected: true,
        live_halted: rt.live_halted === true,
        live_halt_reason: rt.live_halt_reason || null,
        live_realized_pnl_usd: finiteOrNull(rt.live_realized_pnl_usd) || 0,
        live_day_realized_pnl_usd: finiteOrNull(rt.live_day_realized_pnl_usd) || 0,
        live_open_risk_usd: finiteOrNull(rt.live_open_risk_usd) || 0,
        live_open_trade: rt.live_open_trade || null,
        live_pending_exit: rt.live_pending_exit || null,
        live_intent: publicLiveIntent(rt),
        live_intent_A: publicLiveAIntent(rt),
        live_intent_simB: publicSimBIntent(rt),
        live_accounts: liveAccountsRuntime(rt),
        simB: simBSection(rt),
        vest_logged_out: rt.vest_logged_out === true,
        vest_logged_out_at: rt.vest_logged_out_at || null,
      },
      live_intent: publicLiveIntent(rt),
      live_intent_A: publicLiveAIntent(rt),
      live_intent_simB: publicSimBIntent(rt),
      simB: simBSection(rt),
      live_accounts: liveAccountsRuntime(rt),
      live: {
        account_number: Risk.ACCOUNT_NUMBER,
        account_id: Risk.ACCOUNT_ID,
        armed: rt.armed === true && rt.paper_mode === false && rt.dry_run === false,
        halted: rt.live_halted === true,
        realized_pnl_usd: finiteOrNull(rt.live_realized_pnl_usd) || 0,
        open_risk_usd: finiteOrNull(rt.live_open_risk_usd) || 0,
        open_trade: rt.live_open_trade || null,
        limits: Risk.capsSummary(),
      },
      model_status: rt.model_status,
      pending_alert: pendingAlertPublic(activePendingAlert()),
      account_snapshot: rt.account_snapshot,
      risk: Object.assign(buildAccountContext(rt, Date.now()), {
        last_quote: quoteForPrompt(rt, null, Date.now()),
      }),
    };
  });
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';
  const allowedOrigin = setCors(req, res);

  if (method === 'OPTIONS') {
    if (allowedOrigin === false) throw new HttpError(403, 'origin not allowed');
    res.writeHead(204);
    res.end();
    return;
  }
  if ((method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') && allowedOrigin === false) {
    throw new HttpError(403, 'origin not allowed');
  }

  if (method === 'GET' && (pathname === '/' || pathname === '/dashboard.html')) {
    const html = await fs.readFile(DASHBOARD_FILE);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }
  if (method === 'GET' && (pathname === '/memory' || pathname === '/memory.html')) {
    const html = await fs.readFile(MEMORY_PAGE_FILE);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }
  if (method === 'GET' && pathname.startsWith('/charts/')) {
    const filename = decodeURIComponent(pathname.slice('/charts/'.length));
    await servePng(res, filename);
    return;
  }
  if (method === 'GET' && pathname === '/api/health') {
    const rt = await readRuntime(DATA_ROOT);
    sendJson(res, 200, {
      ok: true,
      name: 'vest-bot-local',
      stage: 3,
      trading_armed: rt.armed === true,
      dry_run: rt.dry_run !== false,
      model_ok: rt.model_status ? rt.model_status.ok : null,
      time: nowIso(),
      data_root: DATA_ROOT,
    });
    return;
  }
  if (method === 'GET' && pathname === '/api/state') {
    sendJson(res, 200, await readState());
    return;
  }
  if (method === 'GET' && pathname === '/api/alerts') {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 30)));
    const entries = await readJournalEntries(DATA_ROOT);
    sendJson(res, 200, { ok: true, alerts: entries.slice(-limit).reverse() });
    return;
  }
  if (method === 'GET' && pathname === '/api/memory') {
    const [memory, rules] = await Promise.all([loadMemory(DATA_ROOT), loadRules(DATA_ROOT)]);
    sendJson(res, 200, { ok: true, memory, rules: { path: rules.path, sha256: rules.sha256, loaded: rules.ok } });
    return;
  }
  if (method === 'GET' && pathname === '/api/scorecard') {
    sendJson(res, 200, { ok: true, scorecard: await loadScorecard(DATA_ROOT) });
    return;
  }
  if (method === 'GET' && pathname === '/api/paper-calls') {
    const calls = await readPaperCalls(DATA_ROOT);
    const apiNow = Date.now();
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 200)));
    const wanted = url.searchParams.get('strategy') || '';
    const filtered = wanted ? calls.filter((c) => strategyNameOfCall(c) === wanted) : calls;
    sendJson(res, 200, {
      ok: true,
      ledger_file: 'data/paper-calls.jsonl',
      summary_file: PAPER_SUMMARY_REL,
      scoreboard: computeScoreboard(calls, apiNow),
      r1_scoreboard: computeScoreboard(calls, apiNow, { strategy: PAPER_STRATEGY_R1 }),
      scoreboards_by_strategy: Object.assign({
        [PAPER_STRATEGY_FIVE_MIN]: computeScoreboard(calls, apiNow),
        [PAPER_STRATEGY_R1]: computeScoreboard(calls, apiNow, { strategy: PAPER_STRATEGY_R1 }),
        [PAPER_STRATEGY_EMA02]: computeScoreboard(calls, apiNow, { strategy: PAPER_STRATEGY_EMA02 }),
      }, Object.fromEntries(BTC_TREND_STRATEGIES.map((s) => [s, computeScoreboard(calls, apiNow, { strategy: s })]))),
      calls: filtered.slice(-limit).reverse(),
    });
    return;
  }
  if (method === 'GET' && pathname === '/api/btc-trend-forward') {
    // Read-only view of the BTC trend forward paper runner (all passed rules + ema-02 row).
    // Paper only: the runner writes files; it never places an order.
    let stats = null;
    let ema02 = null;
    try { stats = JSON.parse(await fs.readFile(path.join(DATA_ROOT, 'btc-trend-forward-stats.json'), 'utf8')); } catch {}
    try { ema02 = JSON.parse(await fs.readFile(path.join(DATA_ROOT, 'ema-02-forward-stats.json'), 'utf8')); } catch {}
    const rows = [];
    if (ema02) {
      rows.push({
        rule_id: 'ema-02', strategy_name: ema02.strategy || PAPER_STRATEGY_EMA02, label: ema02.strategy_label || 'ema-02 forward', short_label: 'ema-02 4h EMA 20/50 cross', timeframe: '4h',
        trades: Number(ema02.closed_trades) || 0, total_r: Number(ema02.total_r) || 0, win_rate: ema02.win_rate === undefined ? null : ema02.win_rate, max_dd_r: Number(ema02.max_dd_r) || 0,
        days_logged: Number(ema02.days_logged) || 0, bars_logged: Number(ema02.bars_logged) || 0, bars_check: Number(ema02.bars_check) || 360, sessions_check: Number(ema02.sessions_check) || 60, bars_per_day: Number(ema02.bars_per_day) || 6, check_text: ema02.check_text || null, updated_at: ema02.updated_at || null,
      });
    }
    if (stats && stats.rules) {
      const order = Array.isArray(stats.rule_order) ? stats.rule_order : Object.keys(stats.rules);
      for (const id of order) {
        const r = stats.rules[id];
        if (!r) continue;
        rows.push({
          rule_id: r.rule_id || id, strategy_name: r.strategy_name || null, label: r.label || id, short_label: r.short_label || r.label || id, timeframe: r.timeframe || null,
          trades: Number(r.closed_trades) || 0, total_r: Number(r.total_r) || 0, win_rate: r.win_rate === undefined ? null : r.win_rate, max_dd_r: Number(r.max_dd_r) || 0,
          days_logged: Number(r.days_logged) || 0, bars_logged: Number(r.bars_logged) || 0, bars_check: Number(r.bars_check) || 0, sessions_check: Number(r.sessions_check) || 60, bars_per_day: Number(r.bars_per_day) || 0, check_text: r.check_text || null, updated_at: r.updated_at || null,
        });
      }
    }
    sendJson(res, 200, {
      ok: true,
      mode: 'paper only — no orders, no live branch',
      updated_at: new Date().toISOString(),
      runner: 'tools/btc-trend-forward.mjs',
      stats_file: 'data/btc-trend-forward-stats.json',
      record_files: stats && stats.files ? stats.files.records : null,
      rows,
      stats: stats || null,
      ema02_stats: ema02 || null,
    });
    return;
  }
  if (method === 'GET' && pathname === '/api/ema-02-forward') {
    // Read-only view of the ema-02 forward paper runner (data/ema-02-forward-stats.json).
    // Paper only: the runner writes files; it never places an order.
    let stats = null;
    try {
      stats = JSON.parse(await fs.readFile(path.join(DATA_ROOT, 'ema-02-forward-stats.json'), 'utf8'));
    } catch {}
    sendJson(res, 200, {
      ok: true,
      mode: 'paper only — no orders, no live branch',
      strategy: PAPER_STRATEGY_EMA02,
      runner: 'tools/ema-02-forward.mjs',
      record_file: 'data/ema-02-forward.jsonl',
      stats_file: 'data/ema-02-forward-stats.json',
      stats: stats || null,
    });
    return;
  }
  if (method === 'POST' && pathname === '/api/paper/score') {
    const res2 = await runPaperScoring({ force: true });
    sendJson(res, 200, { ok: true, scoreboard: res2.scoreboard, r1_scoreboard: res2.r1_scoreboard || null, loop: res2.loop, r1_loop: res2.r1_loop || null, graph_stats: res2.graph ? res2.graph.stats : null, calls: res2.calls_5m ? res2.calls_5m.slice(-50).reverse() : res2.calls.slice(-50).reverse(), r1_calls: res2.r1_calls ? res2.r1_calls.slice(-50).reverse() : [], runs_on_timer: true, timer_seconds: 15, summary_file: PAPER_SUMMARY_REL });
    return;
  }
  if (method === 'GET' && pathname === '/api/memory/graph') {
    let graph = await readMemoryGraph(DATA_ROOT);
    if (!graph) graph = await syncMemoryGraph(DATA_ROOT, await readPaperCalls(DATA_ROOT), Date.now(), await readLiveTradeEntries());
    sendJson(res, 200, { ok: true, file: 'data/memory-graph.json', graph });
    return;
  }
  if (method === 'GET' && pathname === '/api/vault') {
    const vc = await vaultNoteCounts(VAULT_ROOT);
    sendJson(res, 200, {
      ok: true,
      path: VAULT_ROOT,
      home: path.join(VAULT_ROOT, 'Home.md'),
      exists: vc.exists,
      total: vc.total,
      counts: vc.counts,
      folders: ['Trades', 'Setups', 'Lessons', 'Conditions', 'Reviews', 'Days', 'Instruments', 'Categories'],
      how_to_open: 'Obsidian → Open folder as vault → pick this folder (Home.md is the index)',
    });
    return;
  }
  if (method === 'GET' && (pathname === '/api/memory/trade' || pathname.startsWith('/api/memory/trade/'))) {
    const pidParam = pathname.startsWith('/api/memory/trade/') ? decodeURIComponent(pathname.slice('/api/memory/trade/'.length)) : (url.searchParams.get('paper_id') || '');
    const aidParam = url.searchParams.get('alert_id') || '';
    const calls = await readPaperCalls(DATA_ROOT);
    const trade = calls.find((c) => (pidParam && (c.paper_id === pidParam || c.alert_id === pidParam)) || (aidParam && c.alert_id === aidParam));
    if (!trade) throw new HttpError(404, 'paper trade not found');
    let graph = await readMemoryGraph(DATA_ROOT);
    if (!graph) graph = await syncMemoryGraph(DATA_ROOT, calls, Date.now(), await readLiveTradeEntries());
    const nodeId = 'trade:' + trade.paper_id;
    const node = (graph.nodes || []).find((n) => n.id === nodeId) || null;
    const incident = (graph.edges || []).filter((e) => e.from === nodeId || e.to === nodeId);
    const neighborIds = new Set();
    for (const e of incident) neighborIds.add(e.from === nodeId ? e.to : e.from);
    const neighbors = (graph.nodes || []).filter((n) => neighborIds.has(n.id));
    sendJson(res, 200, { ok: true, trade, node, edges: incident, neighbors });
    return;
  }
  if (method === 'GET' && pathname === '/api/memory/search') {
    const q = url.searchParams.get('q') || '';
    let graph = await readMemoryGraph(DATA_ROOT);
    if (!graph) graph = await syncMemoryGraph(DATA_ROOT, await readPaperCalls(DATA_ROOT), Date.now(), await readLiveTradeEntries());
    const result = searchMemoryGraph(graph, q, Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50))));
    sendJson(res, 200, { ok: true, query: result.query, count: result.count, nodes: result.nodes });
    return;
  }
  if (method === 'GET' && pathname === '/api/paper/reviews') {
    const calls = await readPaperCalls(DATA_ROOT);
    const pendingOnly = url.searchParams.get('pending') === '1' || url.searchParams.get('pending') === 'true';
    const all = calls.filter((c) => c.paper_action === 'take' && (c.review || c.chat_review));
    const pending = all.filter((c) => c.score_status === 'scored' && !c.chat_review);
    const list = pendingOnly ? pending : all;
    sendJson(res, 200, {
      ok: true,
      pending: pending.length,
      reviews: list.slice().reverse().map((c) => ({
        paper_id: c.paper_id, alert_id: c.alert_id, loop: c.loop || null, side: c.side, setup: (c.snapshot && c.snapshot.setup && c.snapshot.setup.label) || (c.alert && c.alert.level_label) || null,
        outcome: c.outcome || null, r_multiple: c.r_multiple !== null && c.r_multiple !== undefined ? c.r_multiple : null, score_status: c.score_status,
        auto_review: c.review || null, chat_review: c.chat_review || null,
      })),
    });
    return;
  }
  if (method === 'POST' && pathname === '/api/paper/review') {
    const body = await readJsonBody(req);
    const pid = clipped(body.paper_id || (body.alert_id ? 'paper-' + body.alert_id : ''), 120);
    const note = clipped(body.note || body.review || '', 4000);
    if (!pid) throw new HttpError(400, 'paper_id is required');
    if (!note) throw new HttpError(400, 'note is required');
    const tags = Array.isArray(body.tags) ? body.tags.slice(0, 12).map((t) => clipped(t, 60)).filter(Boolean) : (typeof body.tags === 'string' ? body.tags.split(',').map((t) => clipped(t, 60)).filter(Boolean) : []);
    const out = await enqueuePaperOp(async () => {
      const calls = await readPaperCalls(DATA_ROOT);
      const found = calls.find((c) => c.paper_id === pid || c.alert_id === pid);
      if (!found) throw new HttpError(404, 'paper trade not found');
      const updated = {
        ...found,
        chat_review: { at: nowIso(), reviewer: clipped(body.reviewer || 'chat', 80), note, tags, source: 'chat' },
        updated_at: nowIso(),
      };
      await appendPaperCall(DATA_ROOT, updated);
      const views = await refreshPaperViews();
      return { ok: true, call: updated, graph_stats: views.graph.stats, vault: views.vault ? { root: views.vault.root, counts: views.vault.counts } : null };
    });
    sendJson(res, 200, out);
    return;
  }
  if (method === 'PUT' && pathname === '/api/accounts') {
    const body = await readJsonBody(req);
    const accounts = await saveAccounts(body);
    sendJson(res, 200, { ok: true, accounts });
    return;
  }
  if (method === 'PUT' && pathname === '/api/settings') {
    const body = await readJsonBody(req);
    const settings = await saveSettings(body && body.settings ? body.settings : body);
    sendJson(res, 200, { ok: true, settings });
    return;
  }
  if (method === 'POST' && pathname === '/api/alerts') {
    const body = await readJsonBody(req);
    const result = await saveAlert(body);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (method === 'GET' && pathname === '/api/pending-alert') {
    const waitMs = Math.min(300000, Math.max(0, Number(url.searchParams.get('wait') || url.searchParams.get('wait_ms') || 0) || 0));
    const startedWait = Date.now();
    touchBrainPoll();
    brainPollState.activePollers = (Number(brainPollState.activePollers) || 0) + 1;
    let found = null;
    try {
      found = await waitForPendingRequest(waitMs);
    } finally {
      brainPollState.activePollers = Math.max(0, (Number(brainPollState.activePollers) || 0) - 1);
    }
    touchBrainPoll();
    let pending = null;
    let kind = null;
    if (found && found.kind === 'alert') {
      pending = pendingAlertPublic(found.item);
      kind = 'alert';
    } else if (found && found.item) {
      pending = pendingBrainPublic(found.item);
      kind = found.item.kind;
    }
    sendJson(res, 200, { ok: true, pending, kind, waited_ms: Date.now() - startedWait });
    return;
  }
  if (method === 'POST' && pathname === '/api/brain/readiness') {
    const status = await startBrainReadiness();
    sendJson(res, 200, status);
    return;
  }
  if (method === 'GET' && pathname === '/api/brain/readiness') {
    sendJson(res, 200, await readinessStatus());
    return;
  }
  if (method === 'GET' && pathname === '/api/brain/status') {
    const rt = await readRuntime(DATA_ROOT);
    const settings = sanitizeSettings(await readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS));
    sendJson(res, 200, { ok: true, ai_brain: brainStatusFromRuntime(rt, settings, Date.now()), pending_brain: pendingBrainPublic(activePendingBrain()) });
    return;
  }
  if (method === 'POST' && pathname === '/api/decision') {
    const body = await readJsonBody(req);
    const brainIdRaw = clipped(body.request_id || body.brain_request_id || '', 100);
    let brainPending = brainIdRaw ? pendingBrain.get(brainIdRaw) : null;
    if (!brainPending) {
      const altId = clipped(body.alert_id || body.alertId || body.id, 100);
      if (altId && pendingBrain.has(altId)) brainPending = pendingBrain.get(altId);
    }
    if (brainPending || brainIdRaw) {
      if (!brainPending) throw new HttpError(404, 'unknown brain request id: ' + brainIdRaw);
      const decideNowMs = Date.now();
      let raw = null;
      if (typeof body.raw === 'string') raw = body.raw;
      else if (typeof body.raw_response === 'string') raw = body.raw_response;
      else if (typeof body.decision === 'string') raw = body.decision;
      else if (body.decision && typeof body.decision === 'object' && !Array.isArray(body.decision)) raw = JSON.stringify(body.decision);
      else {
        const copy = {};
        for (const k of Object.keys(body)) {
          if (k === 'request_id' || k === 'brain_request_id' || k === 'alert_id' || k === 'alertId' || k === 'id' || k === 'by') continue;
          copy[k] = body[k];
        }
        raw = JSON.stringify(copy);
      }
      const windowPassed = decideNowMs > Number(brainPending.expires_at_ms);
      const lateAfterTimeout = brainPending.status === 'expired' && brainPending.decided_by === 'timeout';
      if (brainPending.status !== 'pending' && !lateAfterTimeout) throw new HttpError(409, 'brain request already decided or expired: ' + brainPending.request_id);
      if (brainPending.status === 'pending' && windowPassed) {
        // The answer arrived after the window but before the timer fired: finish the timeout skip first.
        try { await brainPending.finish({ timeout: true }); } catch (err) { log('AI late answer timeout finalize error', (err && err.message) || err); }
      }
      if (windowPassed || lateAfterTimeout || brainPending.status === 'expired') {
        // Late answer: log elapsed time and the skip reason; never create an order or change a trade.
        const lateRec = await recordBrainLateAnswer(brainPending, { raw, nowMs: decideNowMs });
        sendJson(res, 200, {
          ok: true, request_id: brainPending.request_id, kind: brainPending.kind,
          late: true, skipped: true, decision: lateRec,
          elapsed_ms: lateRec.elapsed_ms, timeout_ms: lateRec.timeout_ms, late_by_ms: lateRec.late_by_ms,
          skip_reason: lateRec.skip_reason, order_created: false, trade_modified: false, dry_run: brainPending.dry_run === true,
        });
        return;
      }
      const out = await brainPending.finish({ raw, by: clipped(body.by || 'chat-brain', 60) });
      if (out && out.conflict) throw new HttpError(409, out.error || 'request already decided');
      sendJson(res, 200, {
        ok: true, request_id: brainPending.request_id, kind: brainPending.kind,
        decision: out.decision, model_status: out.model_status,
        dry_run: out.dry_run === true, order_created: false, trade_modified: out.trade_modified === true,
      });
      return;
    }
    const alertId = clipped(body.alert_id || body.alertId || body.id, 80);
    if (!alertId) throw new HttpError(400, 'alert_id is required');
    const pending = pendingAlerts.get(alertId);
    if (!pending) throw new HttpError(404, 'unknown alert id: ' + alertId);
    if (pending.status !== 'pending') throw new HttpError(409, 'alert already decided or expired: ' + alertId);
    if (Date.now() > pending.expires_at_ms) throw new HttpError(409, 'alert decision window expired: ' + alertId);
    const entries = await readJournalEntries(DATA_ROOT);
    const entry = entries.find((e) => e.id === alertId);
    if (!entry) throw new HttpError(404, 'alert not found in journal: ' + alertId);
    let raw = null;
    if (typeof body.raw === 'string') raw = body.raw;
    else if (typeof body.raw_response === 'string') raw = body.raw_response;
    else if (typeof body.decision === 'string') raw = body.decision;
    else if (body.decision && typeof body.decision === 'object' && !Array.isArray(body.decision)) raw = JSON.stringify(body.decision);
    else {
      const copy = {};
      for (const k of Object.keys(body)) {
        if (k === 'alert_id' || k === 'alertId' || k === 'id') continue;
        copy[k] = body[k];
      }
      raw = JSON.stringify(copy);
    }
    const nowMs = Date.now();
    const validation = Risk.validateDecision(raw, {
      referencePrice: referencePriceOf(entry),
      alertTimeMs: alertTimeMsOf(entry, nowMs),
      nowMs,
      maxAgeMs: Risk.MAX_DECISION_AGE_MS,
    });
    const parsed = validation.valid ? validation.decision : null;
    const duration = nowMs - pending.created_at_ms;
    const modelName = pending.model || CHAT_PROVIDER_MODEL;
    let decision;
    let model_status;
    if (!validation.valid) {
      const errors = validation.errors || ['invalid answer'];
      decision = {
        status: 'skip', action: 'skip', side: parsed ? parsed.side : 'long', entry_type: 'market', entry: null, stop: 0, target: 0, lot: 0,
        reason: (validation.late ? 'late chat answer: ' : 'invalid chat answer: ') + errors.join('; '),
        source: 'safety_skip', decided_by: 'chat',
        model: { provider: 'chat', model: modelName, provider_ok: true, ok: false, error: errors.join('; ') },
        raw_response: raw.slice(0, 8000), parsed: null,
        validation: { valid: false, errors, late: validation.late === true },
        at: new Date().toISOString(), decided_at_ms: nowMs, duration_ms: duration, timeout_ms: pending.timeout_ms,
        prompt_log: pending.prompt_log,
      };
      model_status = {
        ok: false, provider_ok: true, provider: 'chat', model: modelName,
        checked_at: new Date().toISOString(), error: errors.join('; '),
        detail: validation.late ? 'Chat answered late; treated as skip.' : 'Chat answered but JSON failed validation; treated as skip.',
        duration_ms: duration, raw_preview: raw.slice(0, 1000),
      };
    } else {
      decision = {
        status: parsed.action, action: parsed.action, side: parsed.side, entry_type: parsed.entry_type, entry: parsed.entry, stop: parsed.stop, target: parsed.target, lot: parsed.lot, reason: parsed.reason,
        source: 'chat', decided_by: 'chat',
        model: { provider: 'chat', model: modelName, provider_ok: true, ok: true, error: null },
        raw_response: raw.slice(0, 8000), parsed,
        validation: { valid: true, errors: [], late: false },
        at: new Date().toISOString(), decided_at_ms: nowMs, duration_ms: duration, timeout_ms: pending.timeout_ms,
        prompt_log: pending.prompt_log,
      };
      model_status = {
        ok: true, provider_ok: true, provider: 'chat', model: modelName,
        checked_at: new Date().toISOString(), error: null,
        detail: 'Valid strict JSON chat answer returned; decision=' + parsed.action + '.',
        duration_ms: duration, raw_preview: raw.slice(0, 1000),
      };
    }
    pending.status = 'decided';
    pending.decided_by = 'chat';
    pending.decided_at = nowIso();
    pending.duration_ms = duration;
    pending.decision_summary = { action: decision.action, side: decision.side, source: decision.source, reason: decision.reason, validation_valid: validation.valid, late: validation.late === true };
    pending.resolve({ timeout: false, decision, model_status });
    sendJson(res, 200, { ok: true, alert_id: alertId, decision, model_status });
    return;
  }
  if (method === 'POST' && pathname === '/api/page-switch') {
    // The extension announces its own branch page switch (NDX <-> BTC-PERP)
    // right before it moves the tab. This is NOT a stop: both routes keep
    // their armed state; the heartbeat watchdog only grants a grace while the
    // new page loads. The first heartbeat from the target page clears it.
    const body = await readJsonBody(req);
    const fromPath = clipped(String(body.from_path || ''), 80).replace(/\/+$/, '');
    const toPath = clipped(String(body.to_path || ''), 80).replace(/\/+$/, '');
    const allowedPaths = ['/trade/BTC-PERP', '/trade/NAS100-PERP'];
    if (allowedPaths.indexOf(toPath) < 0) throw new HttpError(400, 'to_path must be /trade/BTC-PERP or /trade/NAS100-PERP');
    if (!fromPath || fromPath === toPath) throw new HttpError(400, 'from_path must be a different Vest trade page');
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const rtPS = await enqueueWrite(async () => {
      const r = await readRuntime(DATA_ROOT);
      r.page_switch = { from_path: fromPath, to_path: toPath, started_at: startedAt, started_at_ms: startedMs, source: 'auto_route' };
      await saveRuntime(DATA_ROOT, r);
      return r;
    });
    try {
      await appendJsonLine(EXECUTIONS_FILE, { event: 'page_switch_started', at: nowIso(), from_path: fromPath, to_path: toPath, source: 'auto_route', grace_ms: PAGE_SWITCH_GRACE_MS });
    } catch (err) { log('page switch log error', (err && err.message) || err); }
    log(`PAGE SWITCH started by the extension: ${fromPath} -> ${toPath} (own navigation; heartbeat grace ${Math.round(PAGE_SWITCH_GRACE_MS / 1000)}s, no stop)`);
    sendJson(res, 200, { ok: true, page_switch: rtPS.page_switch });
    return;
  }
  if (method === 'POST' && pathname === '/api/engine/start') {
    const body = await readJsonBody(req);
    void body;
    const superSummary = await enqueueWrite(async () => {
      const rt = await readRuntime(DATA_ROOT);
      rollDayIfNeeded(rt, Date.now());
      rt.engine_running = true;
      rt.stop_requested = false;
      rt.stopped_reason = null;
      await saveRuntime(DATA_ROOT, rt);
      return await rebuildSuperSummary(DATA_ROOT, Date.now());
    });
    const arming = await computeArmingState();
    log(`engine START requested: super summary rebuilt (${superSummary.days_count} days, ${superSummary.trades} trades)`);
    sendJson(res, 200, {
      ok: true,
      super_summary: superSummary,
      runtime: arming.runtime,
      arming_requirements: buildArmingRequirements(arming),
    });
    return;
  }
  if (method === 'POST' && pathname === '/api/engine/stop') {
    const body = await readJsonBody(req);
    const reason = clipped(body.reason || 'stop requested', 120);
    const acctSel = String(body.account_number || '').trim();
    const accountScoped = acctSel === Risk.ACCOUNT_NUMBER ? Risk.ACCOUNT_NUMBER
      : acctSel === LIVEA_NUMBER ? LIVEA_NUMBER
      : (isAccountBFloorReason(reason) ? Risk.ACCOUNT_NUMBER : null);
    let duplicate = false;
    const rt = await enqueueWrite(async () => {
      const r = await readRuntime(DATA_ROOT);
      rollDayIfNeeded(r, Date.now());
      // Any engine stop (operator STOP, tab_closed, heartbeat lost) ends a
      // page-switch grace so the normal heartbeat limits apply at once.
      r.page_switch = null;
      if (accountScoped === LIVEA_NUMBER) {
        const lAstop = ensureLiveA(r);
        lAstop.armed = false;
        lAstop.intent = null;
        lAstop.auto_disarmed = false;
        lAstop.stopped_reason = clipped('Account A' + ' stop: ' + reason, 200);
        lAstop.stopped_at = nowIso();
        await saveRuntime(DATA_ROOT, r);
        return r;
      }
      const kind = isAutoStopReason(reason) ? 'auto' : 'operator';
      const wasLive = r.armed === true || r.paper_mode === false;
      const wasStoppedSame = r.stop_requested === true && r.armed !== true && r.paper_mode === true && r.stopped_reason === reason && stopSourceOf(r) === kind;
      const prevStoppedAt = r.stopped_at;
      if (accountScoped === Risk.ACCOUNT_NUMBER) {
        // Account B only: never touch Account A fields, flags or stop reason.
        r.armed = false;
        r.engine_running = false;
        r.live_intent = null;
        const lBk = ensureLiveB(r);
        if (wasLive || !liveBFloor(r).hit) {
          r.dry_run = true;
          r.paper_mode = true;
        }
        if (liveBFloor(r).hit) {
          // Account B floor stop: keep the stop scoped to Account B.
          lBk.stop_requested = true;
          if (lBk.stop_source !== 'floor') lBk.stop_source = kind;
          if (!lBk.stopped_reason) lBk.stopped_reason = clipped(reason, 160);
          if (!lBk.stopped_at) lBk.stopped_at = nowIso();
        } else {
          r.stop_requested = true;
          r.stop_source = kind;
          r.stopped_reason = clipped(reason, 160);
          r.stopped_at = nowIso();
          r.paper_stop_incident_active = null;
        }
        await saveRuntime(DATA_ROOT, r);
        return r;
      }
      r.armed = false;
      r.engine_running = false;
      r.stop_requested = true;
      r.live_intent = null;
      // Global STOP/OFF disarms all routes (including the Account B sim route)
      // and never copies one account's floor equity into another's stop reason.
      if (r.simB && typeof r.simB === 'object') {
        const sBstop = ensureSimB(r);
        sBstop.armed = false;
        sBstop.intent = null;
        sBstop.stopped_reason = clipped('sim stop: ' + reason, 200);
        sBstop.stopped_at = nowIso();
      }
      const lAstop = ensureLiveA(r);
      lAstop.armed = false;
      lAstop.intent = null;
      lAstop.auto_disarmed = false;
      if (!isAccountBFloorReason(reason)) {
        lAstop.stopped_reason = clipped('Account A' + ' stop: ' + reason, 200);
        lAstop.stopped_at = nowIso();
      }
      r.stopped_reason = reason;
      r.stopped_at = nowIso();
      // STOP/OFF only disarms live trading; it NEVER flattens positions.
      if (wasLive) {
        r.dry_run = true;
        r.paper_mode = true;
      }
      if (wasStoppedSame) {
        // Already stopped for this exact reason: no new stop event, no new log line.
        duplicate = true;
        r.stopped_at = prevStoppedAt;
      } else {
        r.stop_source = kind;
        r.paper_stop_incident_active = null;
      }
      await saveRuntime(DATA_ROOT, r);
      return r;
    });
    if (!duplicate) log(`engine STOP: reason=${reason} armed=${rt.armed} live_halted=${rt.live_halted === true} (no flatten)`);
    sendJson(res, 200, { ok: true, runtime: rt, flattened: false, duplicate });
    return;
  }
  if (method === 'POST' && pathname === '/api/heartbeat') {
    const body = await readJsonBody(req);
    sendJson(res, 200, await heartbeatLite(body));
    return;
  }
  if (method === 'POST' && pathname === '/api/executions') {
    const body = await readJsonBody(req);
    const result = await recordExecution(body);
    sendJson(res, 200, result);
    return;
  }
  if (method === 'POST' && pathname === '/api/test-order') {
    const body = await readJsonBody(req);
    const result = await recordTestOrderProof(body);
    sendJson(res, 200, result);
    return;
  }
  if (method === 'PUT' && pathname === '/api/proofs') {
    const body = await readJsonBody(req);
    const proofs = await readProofs(DATA_ROOT);
    if (body.tests_passed === true || body.tests_passed === false) {
      proofs.tests_passed = body.tests_passed === true;
      proofs.tests_at = nowIso();
      proofs.tests_detail = clipped(body.tests_detail || 'node tests/engine.test.cjs && node tests/stage23.test.cjs', 500);
    }
    await saveProofs(DATA_ROOT, proofs);
    log(`proofs updated: tests_passed=${proofs.tests_passed}`);
    sendJson(res, 200, { ok: true, proofs });
    return;
  }
  if (method === 'POST' && pathname === '/api/dry-run') {
    const body = await readJsonBody(req);
    const want = body.dry_run !== false;
    const rt = await enqueueWrite(async () => {
      const r = await readRuntime(DATA_ROOT);
      rollDayIfNeeded(r, Date.now());
      if (want) {
        if (r.armed) {
          r.stop_requested = true;
          r.armed = false;
          r.stopped_reason = 'dry run enabled';
          r.stopped_at = nowIso();
        }
        r.dry_run = true;
      } else {
        r.dry_run = false;
      }
      await saveRuntime(DATA_ROOT, r);
      return r;
    });
    log(`dry run switch: dry_run=${rt.dry_run} armed=${rt.armed}`);
    sendJson(res, 200, { ok: true, runtime: rt });
    return;
  }
  if (method === 'POST' && pathname === '/api/day-baseline') {
    const body = await readJsonBody(req);
    if (String(body.confirm_account || '') !== Risk.ACCOUNT_NUMBER) {
      throw new HttpError(400, 'confirm_account must be "' + Risk.ACCOUNT_NUMBER + '"');
    }
    const result = await enqueueWrite(async () => {
      const rt = await readRuntime(DATA_ROOT);
      const nowMs = Date.now();
      rollDayIfNeeded(rt, nowMs);
      const snap = rt.account_snapshot || {};
      if (!isSnapshotFresh(snap, nowMs)) {
        throw new HttpError(409, 'Fresh Vest Account B' + ' snapshot is required to set the day-stop baseline');
      }
      if (String(snap.account_number || '') !== Risk.ACCOUNT_NUMBER) {
        throw new HttpError(409, 'Fresh Vest Account B' + ' snapshot is required (got account #' + (snap.account_number || '—') + ')');
      }
      let equity = null;
      let basis = 'fresh_equity';
      if (body.use_starting_balance === true) {
        const va = rt.vest_accounts;
        const vaAt = va && va.received_at ? Date.parse(va.received_at) : NaN;
        const vaFresh = Number.isFinite(vaAt) && nowMs - vaAt >= -5000 && nowMs - vaAt <= ACCOUNT_SNAPSHOT_MAX_AGE_MS;
        const vaAcct = vaFresh && Array.isArray(va.accounts) ? va.accounts.find((a) => String(a.number) === Risk.ACCOUNT_NUMBER) : null;
        const start = vaAcct ? finiteOrNull(vaAcct.starting_balance) : null;
        if (!(start > 0)) throw new HttpError(409, 'Fresh Vest starting balance for Account B' + ' is unavailable');
        equity = start;
        basis = 'starting_balance';
      } else {
        equity = finiteOrNull(snap.equity);
        if (!(equity > 0)) throw new HttpError(409, 'Fresh Vest equity for Account B' + ' is unavailable');
      }
      const prev = finiteOrNull(rt.day_start_equity);
      const at = nowIso();
      const baseline = {
        equity: round6(equity),
        basis,
        at,
        source: clipped(body.source, 60) || 'manual_baseline',
        note: clipped(body.note, 300) || (basis === 'starting_balance'
          ? 'Day-stop baseline set to the new account starting equity from the fresh Vest snapshot; the $25 day stop counts losses from this point only.'
          : 'Day-stop baseline set to the current fresh Vest equity; the $25 day stop counts losses from this point only.'),
        previous_day_start_equity: prev,
        previous_day_loss_usd: prev !== null ? round6(prev - equity) : null,
        account_snapshot_at: snap.snapshot_at || null,
        max_drawdown_limit: snap.max_drawdown_limit !== undefined ? snap.max_drawdown_limit : null,
        set_by: 'POST /api/day-baseline',
      };
      rt.day_start_equity = baseline.equity;
      rt.day_stop_baseline = baseline;
      if (rt.account_snapshot) rt.account_snapshot.day_start_equity = baseline.equity;
      await saveRuntime(DATA_ROOT, rt);
      const dayKey = rt.day_key || Risk.tradingDayKey(nowMs);
      const entry = {
        id: 'day-baseline-' + nowMs.toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
        schema: 'vest-bot-journal-v3',
        stage: 3,
        read_only: false,
        kind: 'day_baseline_set',
        test: false,
        created_at: at,
        created_at_ny: dayKey,
        saved_at: at,
        day_key: dayKey,
        day_start_equity: baseline.equity,
        day_stop_baseline: baseline,
        symbol: 'NAS100-PERP',
        data_symbol: Risk.SYMBOL,
        session: { ny_date: dayKey },
        note: 'Day-stop baseline reset: ' + baseline.note,
        decision: null,
        outcome: null,
        execution: null,
      };
      await appendJsonLine(JOURNAL_FILE, entry);
      return { rt, baseline, entry };
    });
    log(`day-stop baseline set: equity=$${result.baseline.equity} basis=${result.baseline.basis} at=${result.baseline.at} previous=$${result.baseline.previous_day_start_equity}`);
    sendJson(res, 200, {
      ok: true,
      day_key: result.rt.day_key,
      day_start_equity: result.rt.day_start_equity,
      day_stop_baseline: result.baseline,
      journal_id: result.entry.id,
    });
    return;
  }
  if (method === 'POST' && pathname === '/api/arming') {
    const body = await readJsonBody(req);
    const arm = body.arm === true;
    const confirmAcct = String(body.confirm_account || '').trim();
    if (String(body.route || '') === SIMB_ROUTE) {
      // Sim route on Vest Account B ONLY. Never touches Account A, the legacy
      // Account B route fields (rt.armed / rt.liveB) or rules.md.
      if (confirmAcct !== SIMB_NUMBER) {
        throw new HttpError(400, 'simB route is Account B' + ' only; confirm_account must be "' + SIMB_NUMBER + '"');
      }
      if (!arm) {
        const rtD = await enqueueWrite(async () => {
          const r = await readRuntime(DATA_ROOT);
          const s = ensureSimB(r);
          s.armed = false;
          s.intent = null;
          s.stopped_reason = clipped(body.reason || 'sim route disarmed by operator', 160);
          s.stopped_at = nowIso();
          await saveRuntime(DATA_ROOT, r);
          return r;
        });
        log(`DISARMED sim route [Account B] (no flatten; Account A and legacy Account B flags untouched)`);
        sendJson(res, 200, { ok: true, armed: false, route: SIMB_ROUTE, account_number: SIMB_NUMBER, flattened: false, simB: simBSection(rtD), liveA: liveASection(rtD) });
        return;
      }
      const armRes = await enqueueWrite(async () => {
        const r = await readRuntime(DATA_ROOT);
        const s = ensureSimB(r);
        const reqs = buildSimBArmingRequirements({ runtime: r });
        const bad = reqs.list.filter((x) => !x.ok);
        if (bad.length) return { error: bad.map((x) => x.label).join('; '), reqs };
        const room = simBRiskRoom(r);
        s.enabled = true;
        s.armed = true;
        s.floor_hit = false;
        s.floor_hit_reason = null;
        s.floor_hit_at = null;
        s.stopped_reason = null;
        s.stopped_at = null;
        s.armed_at = nowIso();
        s.armed_by = 'manual';
        s.intent = null;
        s.flatten_request = null;
        s.last_skip = null;
        if (body.risk_fraction !== undefined) s.risk_fraction = Risk.clampRiskFraction(body.risk_fraction);
        // The legacy $995 floor flag is cleared: on Account B the sim route's
        // floor is $990 (Vest max_drawdown_limit) while simB is enabled.
        const lB = ensureLiveB(r);
        lB.floor_hit = false;
        lB.floor_hit_reason = null;
        lB.floor_hit_at = null;
        if (r.floor_hit === true) { r.floor_hit = false; r.floor_hit_reason = null; r.floor_hit_at = null; }
        await saveRuntime(DATA_ROOT, r);
        return { rt: r, s, reqs, room };
      });
      if (armRes.error) {
        throw new HttpError(409, 'Arming blocked for sim Account B' + ': ' + armRes.error, { simB_requirements: armRes.reqs });
      }
      await appendJsonLine(EXECUTIONS_FILE, { event: 'simB_armed', at: nowIso(), route: SIMB_ROUTE, simB: true, account_number: SIMB_NUMBER, account_id: SIMB_ID, floor_equity_usd: armRes.room.floor, equity_usd: armRes.room.equity, room_usd: armRes.room.room, risk_fraction: armRes.room.risk_fraction, risk_budget_usd: armRes.room.risk_budget_usd, armed_by: 'manual' });
      log(`ARMED sim route [Account B]: floor $${armRes.room.floor.toFixed(2)} (Vest max_drawdown_limit, min $${SIMB_FLOOR_USD}), equity $${armRes.room.equity !== null ? armRes.room.equity.toFixed(2) : '?'}, room $${armRes.room.room !== null ? armRes.room.room.toFixed(2) : '?'}, risk ${armRes.room.risk_fraction} of room = $${armRes.room.risk_budget_usd !== null ? armRes.room.risk_budget_usd.toFixed(2) : '?'}; Account A untouched`);
      sendJson(res, 200, { ok: true, armed: true, route: SIMB_ROUTE, account_number: SIMB_NUMBER, simB: simBSection(armRes.rt, armRes.reqs), liveA: liveASection(armRes.rt), runtime: armRes.rt });
      return;
    }
    if (!arm) {
      // Disarm live for both accounts: armed false, dry run ON, paper calls keep
      // recording. NEVER flattens positions; any open trade keeps its bracket.
      const rt = await enqueueWrite(async () => {
        const r = await readRuntime(DATA_ROOT);
        const wasArmed = r.armed === true || r.paper_mode === false;
        r.armed = false;
        r.dry_run = true;
        r.paper_mode = true;
        r.live_intent = null;
        r.stop_requested = body.stop === true || wasArmed;
        r.stop_source = 'operator';
        r.paper_stop_incident_active = null;
        r.stopped_reason = clipped(body.reason || 'disarmed; paper calls keep recording, no real orders, no flatten', 120);
        r.stopped_at = nowIso();
        const l = ensureLiveA(r);
        l.armed = false;
        l.intent = null;
        l.auto_disarmed = false;
        l.stopped_reason = clipped('operator stop: ' + r.stopped_reason, 200);
        l.stopped_at = r.stopped_at;
        if (r.simB && typeof r.simB === 'object') {
          const sB = ensureSimB(r);
          sB.armed = false;
          sB.intent = null;
          sB.stopped_reason = clipped('operator stop: ' + r.stopped_reason, 200);
          sB.stopped_at = r.stopped_at;
        }
        await saveRuntime(DATA_ROOT, r);
        return r;
      });
      log('DISARMED live for Accounts 1002 and 1001 (no real orders, no flatten); paper calls keep recording');
      sendJson(res, 200, { ok: true, armed: false, paper_mode: true, dry_run: true, flattened: false, runtime: rt, live_accounts: liveAccountsRuntime(rt) });
      return;
    }
    if (confirmAcct === LIVEA_NUMBER) {
      const state = await computeArmingState();
      rollDayIfNeeded(state.runtime, Date.now());
      const reqsA = buildArmingRequirementsA({ runtime: state.runtime, proofs: state.proofs });
      // Auto-disarm on equity/drawdown is OFF for Account A (the operator
      // 2026-12-23): an old drawdown_hit flag never blocks a manual arm.
      const blocking = reqsA.list.filter((r) => !r.ok && r.key !== 'drawdown');
      if (blocking.length) {
        throw new HttpError(409, 'Arming blocked for Account A' + ': ' + blocking.map((r) => r.label).join('; '), { arming_requirements_A: reqsA });
      }
      const nowMs = Date.now();
      const armRes = await enqueueWrite(async () => {
        const r = await readRuntime(DATA_ROOT);
        const l = ensureLiveA(r);
        updateLiveASnapshot(r, { liveAccounts: state.runtime.liveAccounts || {} }, nowMs);
        const snapNow = l.account_snapshot || {};
        const equity = isSnapshotFresh(snapNow, nowMs) ? finiteOrNull(snapNow.equity) : null;
        if (!(equity > 0)) return { error: 'fresh Account A' + ' equity is required to set the baseline' };
        const oldBaseline = finiteOrNull(l.baseline_equity_usd);
        const oldStoredStop = finiteOrNull(l.drawdown_stop_usd);
        // Old stored floor: baseline - old stored drawdown stop when present
        // (e.g. old $40 stop -> floor $1016.62), else the stored floor field.
        const oldFloor = oldBaseline !== null && oldBaseline > 0 && oldStoredStop !== null && oldStoredStop >= 0
          ? round6(oldBaseline - oldStoredStop)
          : finiteOrNull(l.floor_equity_usd);
        const setBaseline = !(oldBaseline > 0) || body.reset_baseline === true || l.drawdown_hit === true;
        if (setBaseline) {
          const newBase = round6(equity);
          const newFloor = round6(newBase - LIVEA_DRAWDOWN_STOP_USD);
          l.baseline_equity_usd = newBase;
          l.floor_equity_usd = newFloor;
          l.drawdown_hit = false;
          l.stopped_reason = null;
          l.stopped_at = null;
          if (!l.open_trade) l.flatten_request = null;
          log('ACCOUNT A BASELINE RESET: baseline $' + (oldBaseline !== null ? oldBaseline.toFixed(2) : 'none') + ' -> $' + newBase.toFixed(2) + ' · floor $' + (oldFloor !== null ? oldFloor.toFixed(2) : 'none') + ' -> $' + newFloor.toFixed(2) + ' (old drawdown stop $' + (oldStoredStop !== null ? oldStoredStop.toFixed(2) : 'none') + ', new drawdown $' + LIVEA_DRAWDOWN_STOP_USD.toFixed(2) + ', auto-disarm off)');
        } else {
          l.floor_equity_usd = liveAFloorOf(l);
        }
        l.drawdown_stop_usd = LIVEA_DRAWDOWN_STOP_USD;
        l.drawdown_hit = false;
        l.enabled = true;
        l.armed = true;
        l.auto_disarmed = false;
        l.armed_at = nowIso();
        l.armed_by = 'manual';
        l.stopped_reason = null;
        l.stopped_at = null;
        await saveRuntime(DATA_ROOT, r);
        return { rt: r, l, baselineSet: setBaseline, oldBaseline, oldFloor, newBaseline: l.baseline_equity_usd, newFloor: l.floor_equity_usd };
      });
      if (armRes.error) throw new HttpError(409, 'Arming blocked for Account A' + ': ' + armRes.error);
      const l = armRes.l;
      const entry = {
        id: 'liveA-armed-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
        schema: 'vest-bot-journal-v3', stage: 3, kind: 'live_account_armed', live: true, test: false,
        account_number: LIVEA_NUMBER, account_id: LIVEA_ID, account_type: 'Funded',
        created_at: nowIso(), created_at_ny: nowIso(), saved_at: nowIso(),
        drawdown_baseline_usd: l.baseline_equity_usd, drawdown_floor_usd: l.floor_equity_usd, drawdown_stop_usd: LIVEA_DRAWDOWN_STOP_USD,
        previous_baseline_equity_usd: armRes.oldBaseline, previous_floor_equity_usd: armRes.oldFloor,
        baseline_reset: armRes.baselineSet === true, auto_disarm_on_equity_drawdown: false,
        note: 'Account A' + ' live trading enabled: risk_fraction (0.1-1.0, default ' + Risk.RISK_FRACTION_DEFAULT + ') of room to the Vest hard floor $' + (() => { const rr = liveARiskRoom(l, finiteOrNull((l.account_snapshot || {}).equity)); return rr.hardFloor !== null ? rr.hardFloor.toFixed(2) : 'unknown'; })() + ' (room $' + (() => { const rr = liveARiskRoom(l, finiteOrNull((l.account_snapshot || {}).equity)); return rr.room !== null ? rr.room.toFixed(2) : 'unknown'; })() + '), never more than room, one position, bracket orders. Baseline and floor stored at the current equity $' + (finiteOrNull(l.baseline_equity_usd) || 0).toFixed(2) + ' (floor $' + (finiteOrNull(l.floor_equity_usd) || 0).toFixed(2) + ', zero drawdown reference). Auto-disarm on equity/drawdown is OFF: Account A' + ' keeps trading until the operator disarms it by hand. Room guard uses Vest max_drawdown_limit',
        decision: null, outcome: null, execution: null,
      };
      await appendJsonLine(JOURNAL_FILE, entry);
      await appendJsonLine(EXECUTIONS_FILE, {
        event: 'live_account_armed', at: nowIso(), account_number: LIVEA_NUMBER, account_id: LIVEA_ID,
        baseline_equity_usd: l.baseline_equity_usd, floor_equity_usd: l.floor_equity_usd, drawdown_stop_usd: LIVEA_DRAWDOWN_STOP_USD,
        previous_baseline_equity_usd: armRes.oldBaseline, previous_floor_equity_usd: armRes.oldFloor,
        baseline_reset: armRes.baselineSet === true, auto_disarm_on_equity_drawdown: false,
      });
      log('ARMED live for Account A' + ' — risk_fraction of room to Vest hard floor (0.1-1.0, default ' + Risk.RISK_FRACTION_DEFAULT + '), baseline $' + (finiteOrNull(l.baseline_equity_usd) || 0).toFixed(2) + ', floor $' + (finiteOrNull(l.floor_equity_usd) || 0).toFixed(2) + ', auto-disarm OFF, one trade, bracket orders');
      sendJson(res, 200, {
        ok: true, armed: true, account_number: LIVEA_NUMBER,
        baseline_equity_usd: l.baseline_equity_usd, floor_equity_usd: l.floor_equity_usd, baseline_set: armRes.baselineSet,
        previous_baseline_equity_usd: armRes.oldBaseline, previous_floor_equity_usd: armRes.oldFloor,
        auto_disarmed: false, auto_disarm_on_equity_drawdown: false,
        journal_id: entry.id, runtime: armRes.rt, liveA: liveASection(armRes.rt),
      });
      return;
    }
    if (confirmAcct !== Risk.ACCOUNT_NUMBER) {
      throw new HttpError(400, 'confirm_account must be "' + Risk.ACCOUNT_NUMBER + '" or "' + LIVEA_NUMBER + '"');
    }
    const state = await computeArmingState();
    rollDayIfNeeded(state.runtime, Date.now());
    const reqs = buildArmingRequirements(state);
    if (!reqs.all_ok) {
      throw new HttpError(409, 'Arming blocked: ' + reqs.missing.join('; '), { arming_requirements: reqs });
    }
    const rt = await enqueueWrite(async () => {
      const r = await readRuntime(DATA_ROOT);
      r.armed = true;
      r.dry_run = false;
      r.paper_mode = false;
      r.stop_requested = false;
      r.stop_source = null;
      r.paper_stop_incident_active = null;
      r.stopped_reason = null;
      r.stopped_at = null;
      r.live_halted = false;
      r.live_halt_reason = null;
      r.live_intent = null;
      const lBarm = ensureLiveB(r);
      lBarm.stop_requested = false;
      lBarm.stop_source = null;
      lBarm.stopped_reason = null;
      lBarm.stopped_at = null;
      lBarm.floor_hit = false;
      lBarm.floor_hit_reason = null;
      lBarm.floor_hit_at = null;
      delete r.floor_hit;
      delete r.floor_hit_reason;
      delete r.floor_hit_at;
      if (!r.live_open_trade) r.live_flatten_request = null;
      r.armed_at = nowIso();
      r.armed_by = 'manual';
      r.armed_after_journal = null;
      await saveRuntime(DATA_ROOT, r);
      return r;
    });
    log('ARMED live for Account B' + ' — 20% power size rule (10x equity, cut to fit the room), no per-trade risk cap, floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2) + ' only (no day stop, no hard stop), bracket orders, STOP/OFF disarm only');
    sendJson(res, 200, { ok: true, armed: true, paper_mode: false, dry_run: false, runtime: rt });
    return;
  }
  if (pathname.startsWith('/api/')) throw new HttpError(404, 'unknown API endpoint');
  throw new HttpError(404, 'not found');
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  handle(req, res)
    .catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (!(err instanceof HttpError)) log('ERROR', req.method, req.url, err && err.stack ? err.stack : String(err));
      if (res.headersSent) {
        try { res.end(); } catch {}
        return;
      }
      const payload = { ok: false, error: err && err.message ? err.message : 'server error' };
      if (err && err.extra) Object.assign(payload, err.extra);
      sendJson(res, status, payload);
    })
    .finally(() => {
      if (req.method !== 'GET' || req.url.startsWith('/api/')) {
        log(`${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - started}ms)`);
      }
    });
});

async function main() {
  await initDataDir();
  try {
    await recordLive5mPauseInJournal(await readLive5mPauseInfo());
  } catch (err) {
    log('live entries pause journal error', (err && err.message) || err);
  }
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') log(`ERROR port ${PORT} is already in use. Stop the other server or set VEST_BOT_PORT.`);
    else log('ERROR server:', err && err.message ? err.message : err);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    log(`listening on http://${HOST}:${PORT}/ (Stage 2/3 dashboard + API)`);
    log(`broker adapter: ${BROKER.id} (${BROKER.name}); execution=${BROKER.execution.mode}`);
    log(`data folder: ${DATA_ROOT}`);
    log(`knowledge folder: ${KNOWLEDGE_DIR}`);
    log(`Obsidian vault: ${VAULT_ROOT}`);
    { const bStart = activeBranchFor(Date.now()); const iStart = bStart.instrument; log(`5m session branch: active=${iStart.id} (${iStart.data_symbol}, ${iStart.hours}; round-${iStart.round_step}, ${iStart.session_levels}); NDX open=${bStart.ndx_open} (${bStart.ndx_reason}); NDX open -> NDX, NDX closed -> BTC-PERP; manual switch file ${INSTRUMENT.source} ignored for branch routing`); }
    log('Stage 3: no order code in this server; orders only through the signed-in Vest tab; ARMED=false until all proofs pass');
  });
  try {
    const mnt = await enqueuePaperOp(() => maybeRotateLedger({ dataRoot: DATA_ROOT, days: LEDGER_ARCHIVE_DAYS }));
    if (mnt && !mnt.missing && mnt.changed) {
      log(`paper ledger maintenance: compacted live ledger lines=${mnt.after.lines} size=${mnt.after.size} moved_to_archive=${mnt.rotation.moved} archives=${mnt.archives.join(',') || 'none'} backup=${mnt.backup ? path.basename(mnt.backup) : 'none'}`);
    }
  } catch (err) {
    log('paper ledger maintenance error', (err && err.message) || err);
  }
  try {
    const bf = await backfillPaperLedger({
      dataRoot: DATA_ROOT,
      entries: await readJournalEntries(DATA_ROOT),
      runtime: await readRuntime(DATA_ROOT),
      nowMs: Date.now(),
    });
    if (bf.added.length) log(`paper ledger backfill: ${bf.added.length} call(s) added from the journal`);
    const sc = await runPaperScoring({ force: true });
    log(`paper ledger ready: calls=${sc.scoreboard.calls} scored=${sc.scoreboard.scored} pending=${sc.scoreboard.pending} unscored=${sc.scoreboard.unscored}`);
    await backfillAiEntryAnswers();
    try {
      const lAll = deriveAllInstruments(sc.calls, Date.now());
      for (const [id, l] of Object.entries(lAll)) {
        const s = l.settings;
        log(`memory learning (${id}): closed=${l.sample.closed} wins=${l.sample.wins} losses=${l.sample.losses} netR=${l.sample.net_r} stop=${s.stop_atr_multiple}x(${s.stop_atr_multiple_source}) target=${s.target_rule_label || s.target_rule}(${s.target_rule_source || 'fixed'}) setups=${JSON.stringify(s.setup_weights)} sides=${JSON.stringify(s.side_weights)} avoid=${s.avoid_sides.join('|') || 'none'}`);
      }
    } catch (err) {
      log('memory learning log error', (err && err.message) || err);
    }
    const ev = await paperLoopTick();
    if (ev && ev.call) log(`paper 5m loop first eval recorded: ${ev.call.paper_id} decision=${ev.call.decision_action} paper=${ev.call.paper_action}`);
    const r1ev = await r1PaperLoopTick();
    if (r1ev && r1ev.call) log(`paper R1 loop first eval recorded: ${r1ev.call.paper_id} decision=${r1ev.call.decision_action} paper=${r1ev.call.paper_action}`);
  } catch (err) {
    log('paper ledger startup error', (err && err.message) || err);
  }
  setInterval(schedulerTick, 15000).unref();
  setInterval(() => { paperLoopTick().catch(() => {}); }, PAPER_LOOP_TICK_MS).unref();
  setInterval(() => { r1PaperLoopTick().catch(() => {}); }, PAPER_LOOP_TICK_MS).unref();
  setInterval(() => { heartbeatMonitor().catch(() => {}); }, 2500).unref();
  setInterval(() => { milestoneTick().catch(() => {}); }, MILESTONE_TICK_MS).unref();
  setInterval(() => {
    enqueuePaperOp(() => maybeRotateLedger({ dataRoot: DATA_ROOT, days: LEDGER_ARCHIVE_DAYS }))
      .then((r) => {
        if (r && !r.missing && r.changed) log(`paper ledger maintenance: compacted live ledger lines=${r.after.lines} size=${r.after.size} moved_to_archive=${r.rotation.moved} archives=${r.archives.join(',') || 'none'}`);
      })
      .catch((err) => log('paper ledger maintenance error', (err && err.message) || err));
  }, 6 * 3600 * 1000).unref();
  schedulerTick().catch(() => {});
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log(`stopping (${sig})`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}

main().catch((err) => {
  log('FATAL', err && err.stack ? err.stack : String(err));
  process.exit(1);
});
