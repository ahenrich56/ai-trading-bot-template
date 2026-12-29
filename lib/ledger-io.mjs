/*
 * Low-level paper ledger I/O helpers (Account A, paper mode only).
 *
 * The paper ledger is append-only JSONL and can be large, so it is always
 * streamed line by line (plain or gzipped monthly archive). Nothing here holds
 * the whole file as one string.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';

export function ledgerKey(rec) {
  if (!rec) return null;
  return rec.paper_id || (rec.alert_id ? 'paper-' + rec.alert_id : null);
}

export function archiveFile(dataRoot, month) {
  return path.join(dataRoot, `paper-calls-archive-${month}.jsonl.gz`);
}

/* Monthly archive files present in the data folder, oldest month first. */
export async function listArchiveFiles(dataRoot) {
  let names = [];
  try {
    names = await fs.readdir(dataRoot);
  } catch {
    return [];
  }
  return names
    .filter((n) => /^paper-calls-archive-\d{4}-\d{2}\.jsonl\.gz$/.test(n))
    .sort()
    .map((name) => ({ name, file: path.join(dataRoot, name), month: name.match(/\d{4}-\d{2}/)[0] }));
}

/* Stream one ledger file (plain or .gz) and call onLine for each non-empty line. */
export function forEachLedgerLine(file, { gzip = false } = {}, onLine) {
  return new Promise((resolve, reject) => {
    const raw = fsSync.createReadStream(file);
    let input = raw;
    let gz = null;
    if (gzip) {
      gz = zlib.createGunzip();
      raw.on('error', (err) => gz.destroy(err));
      input = raw.pipe(gz);
    }
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      try { rl.close(); } catch {}
      try { raw.destroy(); } catch {}
      if (gz) { try { gz.destroy(); } catch {} }
      reject(err);
    };
    rl.on('line', (line) => {
      if (failed) return;
      const s = String(line).trim();
      if (!s) return;
      try { onLine(s); } catch (err) { fail(err); }
    });
    rl.on('error', fail);
    raw.on('error', fail);
    if (gz) gz.on('error', fail);
    rl.on('close', () => { if (!failed) resolve(); });
  });
}

/*
 * Scan a ledger file into { byId, notes }. Latest line per paper_id wins.
 * Lines without a paper_id/alert_id (e.g. loop_gap notes) go to notes.
 */
export async function scanLedgerFile(file, { gzip = false } = {}) {
  const byId = new Map();
  const notes = [];
  const empty = { exists: false, size: 0, mtimeMs: 0, lines: 0, bad: 0, duplicates: 0, byId, notes };
  let st = null;
  try {
    st = await fs.stat(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') return empty;
    throw err;
  }
  let lines = 0;
  let bad = 0;
  let duplicates = 0;
  await forEachLedgerLine(file, { gzip }, (s) => {
    lines++;
    let rec;
    try {
      rec = JSON.parse(s);
    } catch {
      bad++;
      return;
    }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      bad++;
      return;
    }
    const key = ledgerKey(rec);
    if (!key) {
      notes.push(rec);
      return;
    }
    if (byId.has(key)) duplicates++;
    byId.set(key, rec);
  });
  return { exists: true, size: st.size, mtimeMs: st.mtimeMs, lines, bad, duplicates, byId, notes };
}

export function sortCalls(list) {
  return list.sort((a, b) => (Number(a.decision_at_ms) || 0) - (Number(b.decision_at_ms) || 0));
}

/* Stable (key-sorted) JSON stringify for deep comparison of records. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return '[' + value.map((v) => stableStringify(v)).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}
