#!/usr/bin/env node
/*
 * One-time and rerunnable paper ledger compaction + rotation tool.
 *
 * Folds data/paper-calls.jsonl to one current record per call plus
 * loop_gap notes, backs up the old file as gzip, verifies the result, replaces
 * the live file, and rolls closed calls older than N days (default 7) into
 * monthly archives data/paper-calls-archive-YYYY-MM.jsonl.gz.
 *
 * Usage:
 *   node tools/compact-ledger.mjs
 *   node tools/compact-ledger.mjs --data-root <dir> --days 7
 *   node tools/compact-ledger.mjs --no-rotate --dry-run
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compactLedger, DEFAULT_ARCHIVE_DAYS } from '../lib/ledger-maint.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

function arg(name, dflt) {
  const argv = process.argv;
  const i = argv.indexOf(name);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  const pref = name + '=';
  const hit = argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : dflt;
}

const dataRoot = path.resolve(arg('--data-root', process.env.VEST_BOT_DATA || path.join(projectRoot, 'data')));
const daysRaw = arg('--days', process.env.VEST_BOT_LEDGER_ARCHIVE_DAYS || String(DEFAULT_ARCHIVE_DAYS));
const days = Number(daysRaw);
const rotate = !process.argv.includes('--no-rotate');
const dryRun = process.argv.includes('--dry-run');
const backupDir = arg('--backup-dir', null);

const res = await compactLedger({
  dataRoot,
  days: Number.isFinite(days) ? days : DEFAULT_ARCHIVE_DAYS,
  rotate,
  dryRun,
  backupDir,
  log: (m) => console.error('[compact-ledger] ' + m),
});

console.log(JSON.stringify(res, null, 2));
if (!res.ok) process.exit(1);
