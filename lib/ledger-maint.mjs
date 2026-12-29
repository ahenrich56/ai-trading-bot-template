/*
 * Paper ledger maintenance: compaction and rotation (Account A, paper only).
 *
 * - Compaction: fold the append-only ledger to ONE current record per call
 *   plus any loop_gap notes. The old file is backed up as gzip before replace.
 * - Rotation: closed calls older than N days (default 7) move to monthly gzip
 *   archives (paper-calls-archive-YYYY-MM.jsonl.gz). The reader (readPaperCalls)
 *   merges archives + live file, so scoreboard, learning, graph and dashboard
 *   keep the full history.
 *
 * Nothing here changes any record content, trading logic, filters or risk.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { ledgerKey, listArchiveFiles, scanLedgerFile, sortCalls, stableStringify } from './ledger-io.mjs';
import { computeScoreboard, paperCallsFile, clearPaperCallsCache } from './paper.mjs';
import { computeInstrumentStats } from './learning.mjs';
import { renameWithRetry } from './memory.mjs';

const DAY_MS = 86400000;
export const DEFAULT_ARCHIVE_DAYS = 7;

async function backupGz(file, backupDir, label) {
  await fs.mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(backupDir, `${label}-${stamp}.jsonl.gz`);
  await pipeline(fsSync.createReadStream(file), zlib.createGzip(), fsSync.createWriteStream(out));
  return out;
}

async function writeLinesFile(tmp, lines) {
  const out = fsSync.createWriteStream(tmp, { encoding: 'utf8' });
  try {
    for (const line of lines) {
      if (!out.write(line + '\n')) {
        await new Promise((resolve, reject) => {
          const onErr = (err) => reject(err);
          out.once('error', onErr);
          out.once('drain', () => { out.off('error', onErr); resolve(); });
        });
      }
    }
    await new Promise((resolve, reject) => {
      out.once('error', reject);
      out.end(() => resolve());
    });
  } catch (err) {
    try { out.destroy(); } catch {}
    try { await fs.unlink(tmp); } catch {}
    throw err;
  }
}

async function writeGzAtomic(file, lines) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp.gz`;
  const gz = zlib.createGzip();
  const out = fsSync.createWriteStream(tmp);
  const finished = new Promise((resolve, reject) => {
    out.on('error', reject);
    out.on('finish', resolve);
    gz.on('error', reject);
  });
  gz.pipe(out);
  try {
    for (const line of lines) {
      if (!gz.write(line + '\n')) {
        await new Promise((resolve, reject) => {
          const onErr = (err) => reject(err);
          gz.once('error', onErr);
          gz.once('drain', () => { gz.off('error', onErr); resolve(); });
        });
      }
    }
    gz.end();
    await finished;
    await renameWithRetry(tmp, file);
  } catch (err) {
    try { gz.destroy(); } catch {}
    try { out.destroy(); } catch {}
    try { await fs.unlink(tmp); } catch {}
    throw err;
  }
  return file;
}

export function ledgerSummary(calls) {
  const all = computeScoreboard(calls, Date.now());
  const ndx = computeInstrumentStats(calls, 'ndx');
  const btc = computeInstrumentStats(calls, 'btc');
  const pick = (s) => ({ calls: s.calls, takes: s.takes, closed: s.closed, pending: s.pending, wins: s.wins, losses: s.losses, flats: s.flats, net_r: s.net_r });
  return {
    all: pick({ calls: all.calls, takes: all.takes, closed: all.scored, pending: all.pending, wins: all.wins, losses: all.losses, flats: all.flats, net_r: all.net_r }),
    ndx: pick(ndx),
    btc: pick(btc),
  };
}

function closedTimestampMs(c) {
  return Number(c.decision_at_ms) || Date.parse(c.decision_at || '') || Date.parse(c.recorded_at || '') || Date.parse(c.updated_at || '') || 0;
}

/*
 * Compact the live ledger and rotate old closed calls into monthly archives.
 * Verifies the compacted result against the original before replacing the live
 * file. Safe to rerun: when nothing needs to change it reports changed=false.
 */
export async function compactLedger({ dataRoot, nowMs = Date.now(), days = DEFAULT_ARCHIVE_DAYS, rotate = true, dryRun = false, backupDir = null, log = () => {} } = {}) {
  const liveFile = paperCallsFile(dataRoot);
  const before = await scanLedgerFile(liveFile);
  if (!before.exists) return { ok: true, changed: false, missing: true, liveFile };
  const calls = sortCalls(Array.from(before.byId.values()));
  const notes = before.notes;
  const cutoff = nowMs - Math.max(0, Number(days) || 0) * DAY_MS;
  const movable = [];
  const keep = [];
  for (const c of calls) {
    const final = c.score_status === 'scored' || c.score_status === 'unscored';
    const ts = closedTimestampMs(c);
    if (rotate && days > 0 && final && ts > 0 && ts < cutoff) movable.push(c);
    else keep.push(c);
  }
  const beforeSummary = ledgerSummary(calls);
  const notesLines = notes.map((n) => JSON.stringify(n));
  const liveNeedsRewrite = before.bad > 0 || before.duplicates > 0 || movable.length > 0 || before.lines !== keep.length + notesLines.length;
  const info = {
    ok: true,
    changed: liveNeedsRewrite,
    dryRun: !!dryRun,
    liveFile,
    before: { size: before.size, lines: before.lines, uniqueCalls: calls.length, notes: notes.length, duplicates: before.duplicates, bad: before.bad },
    rotation: { days: Number(days) || 0, cutoff: new Date(cutoff).toISOString(), moved: movable.length, byMonth: {} },
    summaryBefore: beforeSummary,
    summaryAfter: beforeSummary,
    backup: null,
    archives: [],
  };
  for (const c of movable) {
    const month = new Date(closedTimestampMs(c)).toISOString().slice(0, 7);
    info.rotation.byMonth[month] = (info.rotation.byMonth[month] || 0) + 1;
  }
  if (!liveNeedsRewrite) {
    info.after = { size: before.size, lines: before.lines, uniqueCalls: calls.length, notes: notes.length };
    return info;
  }
  if (dryRun) {
    info.after = { size: null, lines: keep.length + notesLines.length, uniqueCalls: keep.length, notes: notes.length };
    return info;
  }

  // 1) Backup the old live file (gzip) before any change.
  const bdir = backupDir || path.join(dataRoot, 'archive');
  info.backup = await backupGz(liveFile, bdir, 'paper-calls-full-backup');
  log(`backup written: ${info.backup}`);

  // 2) Move closed calls older than N days into monthly gzip archives.
  if (movable.length) {
    const byMonth = new Map();
    for (const c of movable) {
      const month = new Date(closedTimestampMs(c)).toISOString().slice(0, 7);
      if (!byMonth.has(month)) byMonth.set(month, new Map());
      byMonth.get(month).set(ledgerKey(c), c);
    }
    for (const [month, movedMap] of byMonth) {
      const file = path.join(dataRoot, `paper-calls-archive-${month}.jsonl.gz`);
      const existing = await scanLedgerFile(file, { gzip: true });
      const merged = existing.byId;
      for (const [k, rec] of movedMap) merged.set(k, rec);
      const lines = sortCalls(Array.from(merged.values())).map((c) => JSON.stringify(c));
      await writeGzAtomic(file, lines);
      info.archives.push(path.basename(file));
      log(`archive updated: ${path.basename(file)} records=${merged.size} moved_in=${movedMap.size}`);
    }
  }

  // 3) Write compacted live file to a temp file and verify it.
  const tmp = `${liveFile}.${process.pid}.compact.tmp`;
  const keepLines = keep.map((c) => JSON.stringify(c));
  await writeLinesFile(tmp, keepLines.concat(notesLines));
  const tmpScan = await scanLedgerFile(tmp);
  const tmpKeys = Array.from(tmpScan.byId.keys());
  if (tmpScan.bad > 0 || tmpScan.duplicates > 0 || tmpScan.notes.length !== notes.length) {
    try { await fs.unlink(tmp); } catch {}
    throw new Error(`compaction verify failed: bad=${tmpScan.bad} duplicates=${tmpScan.duplicates} notes=${tmpScan.notes.length}/${notes.length}`);
  }
  if (stableStringify(tmpScan.notes) !== stableStringify(notes)) {
    try { await fs.unlink(tmp); } catch {}
    throw new Error('compaction verify failed: loop_gap notes differ');
  }
  const afterSummary = ledgerSummary(Array.from(tmpScan.byId.values()));
  const expectAfterKeep = ledgerSummary(keep);
  if (stableStringify(afterSummary) !== stableStringify(expectAfterKeep)) {
    try { await fs.unlink(tmp); } catch {}
    throw new Error('compaction verify failed: live scoreboard differs from expected remaining calls');
  }

  // 4) Verify the full history (all archives + compacted live) equals the original calls.
  const combined = new Map();
  for (const a of await listArchiveFiles(dataRoot)) {
    const sc = await scanLedgerFile(a.file, { gzip: true });
    for (const [k, rec] of sc.byId) combined.set(k, rec);
  }
  for (const [k, rec] of tmpScan.byId) combined.set(k, rec);
  if (combined.size !== before.byId.size) {
    try { await fs.unlink(tmp); } catch {}
    throw new Error(`compaction verify failed: combined calls ${combined.size} != original ${before.byId.size}`);
  }
  let mismatches = 0;
  for (const [k, rec] of before.byId) {
    const got = combined.get(k);
    if (!got || stableStringify(got) !== stableStringify(rec)) mismatches++;
  }
  if (mismatches > 0) {
    try { await fs.unlink(tmp); } catch {}
    throw new Error(`compaction verify failed: ${mismatches} call record(s) differ after merge`);
  }
  const combinedSummary = ledgerSummary(Array.from(combined.values()));
  if (stableStringify(combinedSummary) !== stableStringify(beforeSummary)) {
    try { await fs.unlink(tmp); } catch {}
    throw new Error('compaction verify failed: scoreboard differs after merge (archives + live)');
  }

  // 5) Replace the live file atomically.
  await renameWithRetry(tmp, liveFile);
  clearPaperCallsCache();
  const after = await scanLedgerFile(liveFile);
  info.after = { size: after.size, lines: after.lines, uniqueCalls: after.byId.size, notes: after.notes.length };
  info.summaryAfter = ledgerSummary(Array.from(combined.values()));
  info.verified = { recordsEqual: true, scoreboardEqual: true, keys: before.byId.size, combinedKeys: combined.size };
  log(`compacted: ${before.lines} lines / ${before.size} bytes -> ${after.lines} lines / ${after.size} bytes`);
  return info;
}

/* Rotation check used by the server (runs compaction + archive of old closed calls). */
export async function maybeRotateLedger({ dataRoot, nowMs = Date.now(), days = DEFAULT_ARCHIVE_DAYS, log = () => {} } = {}) {
  return compactLedger({ dataRoot, nowMs, days, rotate: days > 0, log });
}
