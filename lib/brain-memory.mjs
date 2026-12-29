/*
 * AI brain memory + answer grading for the Vest bot on Account A.
 *
 * After a setup's outcome is known (the paper call is scored win/loss), the
 * brain's entry answer is graded:
 *   - take + win  -> yes_won
 *   - take + loss -> yes_lost
 *   - skip + win  -> skip_would_have_won  (a missed winner)
 *   - skip + loss -> skip_would_have_lost (a good skip)
 * Flat outcomes are not graded.
 *
 * Grades are stored in data/brain-memory.json (the brain's memory)
 * and appended to journal.jsonl as kind "ai_entry_grade". Every new entry or
 * manage request block carries the recent scorecard (last 20 scores plus
 * totals) and the last 10 decisions with their outcomes.
 *
 * Legacy BTC calls (instrument btc and setup_profile !== btc-round500-v1, the
 * 546 old round-100 calls) are excluded from AI grading and from the scorecard
 * so they never tune the new BTC profile. This module is pure file/data code:
 * it never places an order and never changes runtime trading state.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const BRAIN_MEMORY_VERSION = 'ai_brain_memory_v1';
export const BRAIN_MEMORY_FILE = 'brain-memory.json';
export const BTC_NEW_SETUP_PROFILE = 'btc-round500-v1';
export const AI_SCORECARD_RECENT_LIMIT = 20;
export const AI_LAST_DECISIONS_LIMIT = 10;
export const AI_SCORE_KEYS = ['yes_won', 'yes_lost', 'skip_would_have_won', 'skip_would_have_lost'];
export const AI_SCORE_LABELS = {
  yes_won: 'take won',
  yes_lost: 'take lost',
  skip_would_have_won: 'skip would have won',
  skip_would_have_lost: 'skip would have lost',
};

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}
function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

function utcDayKey(v) {
  const ms = typeof v === 'number' ? v : Date.parse(String(v || ''));
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
}

/* True for a BTC record whose setup_profile is not the new round-500/1000
 * profile (the 546 legacy BTC calls). Mirrors lib/learning.mjs. */
export function isLegacyBtc(rec) {
  if (!rec || typeof rec !== 'object') return false;
  const inst = String(rec.instrument || '').toLowerCase();
  const sym = String(rec.data_symbol || rec.symbol || '').toUpperCase();
  const isBtc = inst === 'btc' || sym.includes('BTC');
  return isBtc && rec.setup_profile !== BTC_NEW_SETUP_PROFILE;
}
export function isLegacyBtcCall(call) {
  return isLegacyBtc(call);
}

export function gradeAiAnswer({ aiAction, outcome }) {
  const a = aiAction === 'take' ? 'take' : aiAction === 'skip' ? 'skip' : null;
  const o = outcome === 'win' || outcome === 'loss' ? outcome : null;
  if (!a || !o) return null;
  if (a === 'take') return o === 'win' ? 'yes_won' : 'yes_lost';
  return o === 'win' ? 'skip_would_have_won' : 'skip_would_have_lost';
}

export function emptyAiTotals() {
  return {
    graded: 0,
    yes_won: 0,
    yes_lost: 0,
    skip_would_have_won: 0,
    skip_would_have_lost: 0,
    take_win_rate: null,
    skip_win_rate: null,
  };
}

/* Totals from score records. take_win_rate = yes_won / (yes_won + yes_lost);
 * skip_win_rate = share of graded skips that would have won (missed winners). */
export function summarizeScores(scores) {
  const t = emptyAiTotals();
  for (const s of Array.isArray(scores) ? scores : []) {
    if (!s || !AI_SCORE_KEYS.includes(s.score)) continue;
    t.graded++;
    t[s.score]++;
  }
  const takes = t.yes_won + t.yes_lost;
  const skips = t.skip_would_have_won + t.skip_would_have_lost;
  t.take_win_rate = takes > 0 ? round4(t.yes_won / takes) : null;
  t.skip_win_rate = skips > 0 ? round4(t.skip_would_have_won / skips) : null;
  return t;
}

export function compactAiScore(s) {
  const rec = s && typeof s === 'object' ? s : {};
  return {
    at: rec.at || rec.graded_at || null,
    symbol: rec.symbol || null,
    side: rec.side || null,
    setup_type: rec.setup_type || null,
    ai_action: rec.ai_action || null,
    outcome: rec.outcome || null,
    r_multiple: rec.r_multiple !== undefined ? rec.r_multiple : null,
    score: rec.score || null,
  };
}

/* Short guidance from the graded counts. It pushes the brain to be stricter
 * where it skips winners and looser where it skips losers, with the room to
 * the Vest hard floor as the hard limit. */
export function guidanceFor(counts, opts) {
  const c = counts || {};
  const o = opts || {};
  const roomUsd = o.roomUsd !== undefined && o.roomUsd !== null && Number.isFinite(Number(o.roomUsd)) ? Number(o.roomUsd) : null;
  const parts = [];
  const graded = Number(c.graded) || 0;
  if (graded <= 0) {
    parts.push('No graded AI decisions yet: decide from the setup, levels and room in this block; protect the floor first.');
  } else {
    const missed = Number(c.skip_would_have_won) || 0;
    const avoided = Number(c.skip_would_have_lost) || 0;
    const won = Number(c.yes_won) || 0;
    const lost = Number(c.yes_lost) || 0;
    if (missed > avoided) parts.push('Your skips missed more winners than losers (' + missed + ' vs ' + avoided + '): raise your bar for saying skip — only skip when the setup is clearly weak, late or invalid.');
    else if (avoided > missed) parts.push('Your skips avoided more losers than winners (' + avoided + ' vs ' + missed + '): keep skipping weak setups.');
    if (lost > won) parts.push('Your takes lost more than they won (' + lost + ' vs ' + won + '): be stricter on takes — demand a clean level hold or rejection and a real target.');
    else if (won > lost) parts.push('Your takes won more than they lost (' + won + ' vs ' + lost + '): keep the same standard.');
  }
  parts.push('Hard limit: never risk more than ' + (roomUsd !== null ? '$' + roomUsd.toFixed(2) + ' of room' : 'the room') + ' to the Vest hard floor; one position at a time; never widen or remove a stop.');
  return parts.join(' ');
}

/* Graded scores that count for the brain: valid score + legacy BTC excluded,
 * oldest first. */
export function filterScoresForPrompt(scores) {
  return (Array.isArray(scores) ? scores : [])
    .filter((s) => s && AI_SCORE_KEYS.includes(s.score) && !isLegacyBtc(s))
    .slice()
    .sort((a, b) => (Date.parse(a.at || a.graded_at || '') || 0) - (Date.parse(b.at || b.graded_at || '') || 0));
}

export function buildScorecard(scores, opts) {
  const o = opts || {};
  const limit = Number.isFinite(Number(o.limit)) && Number(o.limit) > 0 ? Math.floor(Number(o.limit)) : AI_SCORECARD_RECENT_LIMIT;
  const list = filterScoresForPrompt(scores);
  const recentRaw = list.slice(-limit);
  const totals = summarizeScores(list);
  const last20 = summarizeScores(recentRaw);
  return {
    recent: recentRaw.map(compactAiScore),
    totals,
    last_20: last20,
    guidance: guidanceFor(last20.graded > 0 ? last20 : totals, { roomUsd: o.roomUsd }),
    legacy_btc_excluded: true,
    note: 'Graded AI entry answers only: take won/lost; skip would have won/lost. Legacy BTC calls (not ' + BTC_NEW_SETUP_PROFILE + ') are excluded.',
  };
}

export function buildLastDecisions(scores, limit) {
  const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : AI_LAST_DECISIONS_LIMIT;
  return filterScoresForPrompt(scores).slice(-n).map(compactAiScore);
}

export function emptyBrainMemory() {
  return { version: BRAIN_MEMORY_VERSION, updated_at: null, answers: [], scores: [], totals: emptyAiTotals(), backfill_at: null };
}

function normalizeMemory(raw) {
  const m = raw && typeof raw === 'object' ? raw : {};
  const scores = Array.isArray(m.scores) ? m.scores.filter((s) => s && typeof s === 'object') : [];
  const answers = Array.isArray(m.answers) ? m.answers.filter((a) => a && typeof a === 'object') : [];
  return {
    version: BRAIN_MEMORY_VERSION,
    updated_at: m.updated_at || null,
    answers,
    scores,
    totals: summarizeScores(scores),
    backfill_at: m.backfill_at || null,
  };
}

export async function loadBrainMemory(dataRoot) {
  const file = path.join(dataRoot, BRAIN_MEMORY_FILE);
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    return normalizeMemory(raw);
  } catch (err) {
    return emptyBrainMemory();
  }
}

export async function saveBrainMemory(dataRoot, mem) {
  const file = path.join(dataRoot, BRAIN_MEMORY_FILE);
  const m = normalizeMemory(mem);
  m.updated_at = new Date().toISOString();
  m.totals = summarizeScores(m.scores);
  await fs.mkdir(dataRoot, { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(16).slice(2, 8) + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(m, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, file);
  return m;
}

/* Add an AI entry answer that is waiting for its setup outcome. */
export function addAiAnswer(mem, answer) {
  const m = mem && typeof mem === 'object' ? mem : emptyBrainMemory();
  if (!Array.isArray(m.answers)) m.answers = [];
  if (!answer || !answer.request_id || !answer.paper_call_id) return false;
  if (m.answers.some((a) => a.request_id === answer.request_id)) return false;
  if (Array.isArray(m.scores) && m.scores.some((s) => s.request_id === answer.request_id)) return false;
  m.answers.push(Object.assign({}, answer, { graded: false }));
  m.answers = m.answers.slice(-300);
  return true;
}

/* Build the grade record from an AI answer + a scored paper call. Returns null
 * when the outcome is not win/loss (flat/unknown) or the record is legacy BTC. */
export function buildAiGradeRecord(answer, call, gradedAtIso) {
  if (!answer || !call) return null;
  if (isLegacyBtc(call) || isLegacyBtc(answer)) return null;
  const grade = gradeAiAnswer({ aiAction: answer.ai_action, outcome: call.outcome });
  if (!grade) return null;
  const at = answer.decided_at || call.decision_at || gradedAtIso;
  return {
    at,
    graded_at: gradedAtIso,
    request_id: answer.request_id || null,
    paper_call_id: call.paper_id || call.alert_id || answer.paper_call_id || null,
    instrument: call.instrument || answer.instrument || 'ndx',
    symbol: call.data_symbol || call.symbol || answer.symbol || null,
    setup_profile: call.setup_profile !== undefined && call.setup_profile !== null ? call.setup_profile : (answer.setup_profile || null),
    setup_type: (call.alert && call.alert.level_type) || answer.setup_type || null,
    side: call.side || answer.side || null,
    ai_action: answer.ai_action,
    ai_reason: String(answer.ai_reason || '').slice(0, 400),
    ai_duration_ms: answer.ai_duration_ms !== undefined && answer.ai_duration_ms !== null ? answer.ai_duration_ms : null,
    outcome: call.outcome || null,
    r_multiple: call.r_multiple !== undefined ? call.r_multiple : null,
    planned_r: call.planned_r !== undefined ? call.planned_r : null,
    entry: call.entry !== undefined ? call.entry : null,
    stop: call.stop !== undefined ? call.stop : null,
    target: call.target !== undefined ? call.target : null,
    score: grade,
    label: AI_SCORE_LABELS[grade],
    day_key: utcDayKey(at),
  };
}

export { utcDayKey as brainUtcDayKey };
