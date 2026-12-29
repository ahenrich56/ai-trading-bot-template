/*
 * Decision memory for Account A brain entry skips (the operator approved 2026-12-27).
 *
 * When the brain skips a setup, the skip is stored with its level, setup type,
 * side and time. The same setup (instrument + side + setup type + level) is
 * not sent to the brain again for 10 minutes, or 5 minutes for scalps
 * (FVG setups and setups with planned R 1.5 or less). The server logs each
 * suppressed call with how long it was held.
 *
 * Pure data helpers only: no orders, no state changes, no network.
 */
export const DECISION_MEMORY_VERSION = 'decision_memory_v1';
export const DECISION_MEMORY_FILE = 'decision-memory.json';
export const SKIP_TTL_MS = 10 * 60 * 1000;
export const SCALP_TTL_MS = 5 * 60 * 1000;
export const SCALP_MAX_PLANNED_R = 1.5;
export const SCALP_SETUP_TYPES = Object.freeze(['fvg']);
export const DECISION_MEMORY_MAX_ENTRIES = 200;

function round6(n) {
  return Math.round(Number(n) * 1e6) / 1e6;
}
function posNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function normSide(s) {
  return s === 'long' || s === 'short' ? s : null;
}
function normType(t) {
  return String(t === undefined || t === null || t === '' ? 'setup' : t).trim().toLowerCase();
}

export function emptyDecisionMemory() {
  return { version: DECISION_MEMORY_VERSION, updated_at: null, skips: [] };
}

export function normalizeDecisionMemory(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const skips = (Array.isArray(r.skips) ? r.skips : [])
    .filter((e) => e && typeof e === 'object' && posNum(e.level) !== null && normSide(e.side) && e.instrument && Number(e.expires_at_ms) > 0)
    .map((e) => Object.assign({}, e, {
      instrument: String(e.instrument).toLowerCase(),
      side: normSide(e.side),
      setup_type: normType(e.setup_type),
      level: round6(e.level),
      ttl_ms: Number(e.ttl_ms) > 0 ? Number(e.ttl_ms) : SKIP_TTL_MS,
      is_scalp: e.is_scalp === true,
    }))
    .slice(-DECISION_MEMORY_MAX_ENTRIES);
  return { version: DECISION_MEMORY_VERSION, updated_at: r.updated_at || null, skips };
}

/* A scalp is a quick one-push setup: an FVG setup, or any setup with planned
 * R at or below 1.5. Scalps are held for 5 minutes instead of 10. */
export function isScalpSetup({ setupType, plannedR } = {}) {
  const t = normType(setupType);
  if (SCALP_SETUP_TYPES.includes(t)) return true;
  const r = Number(plannedR);
  return Number.isFinite(r) && r > 0 && r <= SCALP_MAX_PLANNED_R + 1e-9;
}

export function ttlMsForSetup(input) {
  return isScalpSetup(input || {}) ? SCALP_TTL_MS : SKIP_TTL_MS;
}

/* Levels match when they are within 0.02% of the level (min $0.50). */
export function levelTolerance(level) {
  const l = Math.abs(Number(level));
  if (!Number.isFinite(l)) return 0.5;
  return Math.max(0.5, l * 0.0002);
}

export function sameSkippedSetup(entry, query) {
  if (!entry || !query) return false;
  const inst = String(entry.instrument || '').toLowerCase();
  const qInst = String(query.instrument || '').toLowerCase();
  if (!inst || inst !== qInst) return false;
  if (normSide(entry.side) !== normSide(query.side)) return false;
  if (normType(entry.setup_type) !== normType(query.setupType)) return false;
  const a = posNum(entry.level);
  const b = posNum(query.level);
  if (a === null || b === null) return false;
  return Math.abs(a - b) <= levelTolerance(b) + 1e-9;
}

function sameKey(a, b) {
  if (String(a.instrument) !== String(b.instrument)) return false;
  if (normSide(a.side) !== normSide(b.side)) return false;
  if (normType(a.setup_type) !== normType(b.setup_type)) return false;
  return Math.abs(Number(a.level) - Number(b.level)) <= levelTolerance(b.level) + 1e-9;
}

/* Store one brain skip. Replaces an active entry for the same setup. Returns
 * the stored record, or null when required fields are missing. */
export function recordSkippedSetup(mem, input) {
  const m = mem && typeof mem === 'object' ? mem : emptyDecisionMemory();
  if (!Array.isArray(m.skips)) m.skips = [];
  const i = input && typeof input === 'object' ? input : {};
  const atMs = Number.isFinite(Number(i.atMs)) && Number(i.atMs) > 0 ? Number(i.atMs) : Date.now();
  const level = posNum(i.level);
  const side = normSide(i.side);
  const instrument = String(i.instrument || '').toLowerCase();
  if (level === null || !side || !instrument) return null;
  const setupType = normType(i.setupType);
  const plannedR = posNum(i.plannedR);
  const scalp = isScalpSetup({ setupType, plannedR });
  const ttlMs = scalp ? SCALP_TTL_MS : SKIP_TTL_MS;
  const rec = {
    instrument,
    side,
    setup_type: setupType,
    level: round6(level),
    level_label: i.levelLabel ? String(i.levelLabel).slice(0, 160) : null,
    paper_call_id: i.paperCallId ? String(i.paperCallId) : null,
    planned_r: plannedR !== null ? plannedR : null,
    is_scalp: scalp,
    skipped_at: new Date(atMs).toISOString(),
    skipped_at_ms: atMs,
    ttl_ms: ttlMs,
    expires_at_ms: atMs + ttlMs,
    reason: i.reason ? String(i.reason).slice(0, 400) : null,
    request_id: i.requestId ? String(i.requestId) : null,
  };
  m.skips = m.skips.filter((e) => !(e && sameKey(e, rec) && Number(e.expires_at_ms) > atMs));
  m.skips.push(rec);
  m.skips = m.skips.slice(-DECISION_MEMORY_MAX_ENTRIES);
  m.updated_at = new Date(atMs).toISOString();
  return rec;
}

/* Is this setup still held by a recent skip? Returns the active hold with how
 * long it was held and how long is left. */
export function findSuppressedSetup(mem, query) {
  const m = mem && typeof mem === 'object' ? mem : emptyDecisionMemory();
  const q = query && typeof query === 'object' ? query : {};
  const nowMs = Number.isFinite(Number(q.nowMs)) && Number(q.nowMs) > 0 ? Number(q.nowMs) : Date.now();
  const side = normSide(q.side);
  const instrument = String(q.instrument || '').toLowerCase();
  const level = posNum(q.level);
  if (!side || !instrument || level === null) return { hit: false };
  const matches = (Array.isArray(m.skips) ? m.skips : []).filter((e) => e && Number(e.expires_at_ms) > nowMs && sameSkippedSetup(e, { instrument, side, setupType: q.setupType, level }));
  if (!matches.length) return { hit: false };
  matches.sort((a, b) => Number(b.skipped_at_ms) - Number(a.skipped_at_ms));
  const entry = matches[0];
  const heldMs = Math.max(0, nowMs - Number(entry.skipped_at_ms));
  const remainingMs = Math.max(0, Number(entry.expires_at_ms) - nowMs);
  return {
    hit: true,
    entry,
    held_ms: heldMs,
    held_min: Math.round(heldMs / 6000) / 10,
    remaining_ms: remainingMs,
    remaining_min: Math.round(remainingMs / 6000) / 10,
  };
}

export function pruneDecisionMemory(mem, nowMs) {
  const m = mem && typeof mem === 'object' ? mem : emptyDecisionMemory();
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  m.skips = (Array.isArray(m.skips) ? m.skips : []).filter((e) => e && Number(e.expires_at_ms) > now);
  return m;
}
