#!/usr/bin/env node
/* Long-poll the Vest bot for the next AI brain request (entry or manage).
 * Usage:
 *   node tools/brain-poll.mjs [--wait 25000] [--once] [--loop] [--server URL]
 * Prints the pending request JSON (with prompt_text and reply_shape), or
 * {"ok":true,"pending":null} when the wait ends with no request.
 * Exit codes: 0 request or empty timeout, 2 usage/network error.
 */
const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const server = String(argValue('--server', process.env.VEST_BOT_URL || 'http://127.0.0.1:5288')).replace(/\/+$/, '');
const waitMs = Math.max(0, Math.min(300000, Number(argValue('--wait', process.env.BRAIN_POLL_WAIT_MS || 25000)) || 0));
const loop = args.includes('--loop');
const once = args.includes('--once') || !loop;

async function pollOnce() {
  const url = `${server}/api/pending-alert?wait=${waitMs}`;
  const res = await fetch(url, { method: 'GET', headers: { Accept: 'application/json' } });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.ok !== true) {
    const err = new Error('poll failed: HTTP ' + res.status + ' ' + JSON.stringify(body));
    throw err;
  }
  return body;
}

async function main() {
  for (;;) {
    const body = await pollOnce();
    if (body.pending) {
      process.stdout.write(JSON.stringify({
        ok: true,
        kind: body.kind || body.pending.kind || 'alert',
        waited_ms: body.waited_ms,
        pending: body.pending,
      }, null, 2) + '\n');
      if (once) return;
      // In loop mode keep waiting for the next request after a short pause.
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    if (once) {
      process.stdout.write(JSON.stringify({ ok: true, pending: null, waited_ms: body.waited_ms || 0 }) + '\n');
      return;
    }
  }
}

main().catch((err) => {
  process.stderr.write(String((err && err.stack) || err) + '\n');
  process.exit(2);
});
