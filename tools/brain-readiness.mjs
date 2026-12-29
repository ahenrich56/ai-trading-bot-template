#!/usr/bin/env node
/* Readiness dry run for the AI brain chat: test entry + test manage requests,
 * answered end to end through the normal poll/post loop. No orders are placed
 * and the live runtime trade/intent is not changed.
 *
 * Usage:
 *   node tools/brain-readiness.mjs --start          start a fresh dry run and print status
 *   node tools/brain-readiness.mjs --status         print current readiness status
 *   node tools/brain-readiness.mjs --wait 180000    poll status until passed or timeout
 *   node tools/brain-readiness.mjs --start --wait 180000
 * Options: --server URL (default http://127.0.0.1:5288 or VEST_BOT_URL)
 * Exit codes: 0 passed/started/status shown, 1 --wait timed out without passing, 2 error.
 */
const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const server = String(argValue('--server', process.env.VEST_BOT_URL || 'http://127.0.0.1:5288')).replace(/\/+$/, '');
const doStart = args.includes('--start');
const doWait = args.includes('--wait');
const waitMs = doWait ? Math.max(0, Number(argValue('--wait', '180000')) || 180000) : 0;

async function req(method, path) {
  const res = await fetch(`${server}${path}`, { method, headers: { Accept: 'application/json' } });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) throw new Error(`${method} ${path} failed: HTTP ${res.status} ${JSON.stringify(body)}`);
  return body;
}

async function main() {
  let st;
  if (doStart) st = await req('POST', '/api/brain/readiness');
  else st = await req('GET', '/api/brain/readiness');
  if (!doWait) {
    process.stdout.write(JSON.stringify(st, null, 2) + '\n');
    if (st.passed === true) return;
    if (doStart) process.stderr.write('Readiness dry run started. Poll and answer the test entry + test manage requests with brain-poll.mjs/brain-answer.mjs, then run --status.\n');
    return;
  }
  const deadline = Date.now() + waitMs;
  let last = st;
  for (;;) {
    if (last.passed === true) {
      process.stdout.write(JSON.stringify(last, null, 2) + '\n');
      return;
    }
    if (Date.now() >= deadline) {
      process.stdout.write(JSON.stringify(last, null, 2) + '\n');
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 1500));
    last = await req('GET', '/api/brain/readiness');
  }
}

main().catch((err) => {
  process.stderr.write(String((err && err.stack) || err) + '\n');
  process.exit(2);
});
