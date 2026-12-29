#!/usr/bin/env node
/*
 * Runs every tests/*.test.cjs suite in sequence with a clean environment.
 * Provider keys, data/port overrides and .env values are removed so a local
 * secret or live data folder can never leak into the tests. No network is used:
 * each suite starts its own local stub or points klines at an unreachable port.
 *
 * Run: node tests/run-all.cjs   (or: npm test)
 */
'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const dir = __dirname;
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.cjs')).sort();

const cleanEnv = { ...process.env };
for (const k of [
  'VEST_BOT_DATA', 'VEST_BOT_KNOWLEDGE', 'VEST_BOT_VAULT', 'VEST_BOT_RULES_FILE',
  'VEST_BOT_PORT', 'VEST_BOT_URL', 'VEST_BOT_KLINES_URL', 'VEST_BOT_MODEL_PROVIDER',
  'VEST_BOT_CHAT_TIMEOUT_MS', 'VEST_BOT_PAPER_LOOP_TICK_MS', 'VEST_BOT_AUTO_REARM_RETRY_MS',
  'VEST_BOT_MILESTONE_TICK_MS', 'BROKER_ID', 'FREEBUFF_API_KEY', 'FREEBUFF_API_KEY_FILE',
  'FREEBUFF_API_BASE_URL', 'ANTHROPIC_API_KEY', 'VEST_BOT_MOCK_REPLY', 'VEST_BOT_MOCK_REPLY_FILE',
]) {
  delete cleanEnv[k];
}

const results = [];
let failed = 0;
const t0 = Date.now();
for (const f of files) {
  const start = Date.now();
  process.stdout.write(`\n=== ${f} ===\n`);
  const r = spawnSync(process.execPath, [path.join(dir, f)], {
    cwd: path.resolve(dir, '..'),
    env: cleanEnv,
    stdio: 'inherit',
    windowsHide: true,
  });
  const ok = r.status === 0;
  if (!ok) failed++;
  results.push({ file: f, ok, status: r.status, ms: Date.now() - start });
}

console.log('\n================ TEST SUMMARY ================');
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.file}  (${(r.ms / 1000).toFixed(1)}s, exit ${r.status})`);
}
console.log(`\n${results.length - failed}/${results.length} suites passed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
process.exit(failed ? 1 : 0);
