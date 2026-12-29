#!/usr/bin/env node
/* Send one AI brain decision (entry or manage) to the Vest bot.
 * Usage:
 *   node tools/brain-answer.mjs --request-id brain-entry-... --json '{"action":"hold","target":null,"stop":null,"reason":"..."}'
 *   node tools/brain-answer.mjs --request-id brain-entry-... --file decision.json
 *   echo '{"action":"skip",...}' | node tools/brain-answer.mjs --request-id brain-entry-...
 * Options: --server URL (default http://127.0.0.1:5288 or VEST_BOT_URL), --by NAME.
 * The decision JSON is sent as raw text in POST /api/decision with request_id.
 * Exit codes: 0 accepted, 2 usage/network error, 3 server rejected (404/409/400).
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const server = String(argValue('--server', process.env.VEST_BOT_URL || 'http://127.0.0.1:5288')).replace(/\/+$/, '');
const requestId = String(argValue('--request-id', argValue('--request_id', '')) || '').trim();
const jsonArg = argValue('--json', null);
const fileArg = argValue('--file', null);
const by = String(argValue('--by', 'freebuff-brain-chat'));

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

async function main() {
  if (!requestId) {
    process.stderr.write('error: --request-id is required\n');
    process.exit(2);
  }
  let raw = jsonArg;
  if (raw === null && fileArg) raw = fs.readFileSync(fileArg, 'utf8');
  if (raw === null) raw = await readStdin();
  raw = String(raw || '').trim();
  if (!raw) {
    process.stderr.write('error: decision JSON is required (--json, --file, or stdin)\n');
    process.exit(2);
  }
  let obj;
  try { obj = JSON.parse(raw); } catch (err) {
    process.stderr.write('error: decision is not valid JSON: ' + String((err && err.message) || err) + '\n');
    process.exit(2);
  }
  const payload = JSON.stringify({ request_id: requestId, raw: JSON.stringify(obj), by });
  const res = await fetch(`${server}/api/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: payload,
  });
  const body = await res.json().catch(() => null);
  process.stdout.write(JSON.stringify(body || { ok: false, status: res.status }, null, 2) + '\n');
  if (!res.ok) process.exit(3);
}

main().catch((err) => {
  process.stderr.write(String((err && err.stack) || err) + '\n');
  process.exit(2);
});
