# Security and Risk

## Read this first: this software can lose money

This is trading software. If you connect a live broker adapter and arm a live
account, it can send real orders. Trading with leverage can lose a large part
of your account quickly. Losses can exceed what you planned to risk if markets
gap, liquidity disappears, or a stop does not fill.

- **Start in paper simulation.** The default state is paper mode with real
  orders disabled. Keep it there while you learn the code.
- **Test with a demo or paper account first** if your broker offers one.
- **Use only money you can afford to lose.** Nothing here is financial advice
  and nothing here promises a result.
- **You own the risk.** The authors provide this code "as is" with no warranty
  (see `LICENSE`).

## Secrets and personal data

- Never commit `.env`, API keys, key files, account IDs, balances, broker
  cookies, screenshots or runtime data.
- `.gitignore` excludes `.env`, `data/`, `VestBotVault/` and logs. Check
  `git status` before every push.
- The repo ships with placeholder account IDs (`00000000-0000-4000-8000-...`).
  Replace them in `brokers/vest/extension/lib/risk.js` and
  `brokers/vest/adapter.mjs` only on your own machine.
- The server redacts key-like strings from provider errors and never logs an
  API key. Still, do not paste provider responses into public issues.

## Local server exposure

- `server.mjs` listens on `127.0.0.1` only and has no login or authorization.
- It stores no broker credentials and has **no order endpoint**. Orders in the
  reference adapter happen only in the browser extension, inside the signed-in
  broker page.
- Do not bind it to `0.0.0.0` and do not expose it to the public internet. If
  you need phone access, use a private tunnel (for example a VPN or an
  authenticated tunnel service) that only your own devices can reach, and turn
  it off when you are done.
- `/api/arming`, `/api/settings`, `/api/engine/*`, `/api/heartbeat`,
  `/api/alerts` and `/api/decision` change state or accept decisions. Anyone
  who can reach the port can call them.

## Browser extension

- The reference extension requests access to the broker page and the local
  server only. It has no background network calls, no credential handling and
  no analytics.
- It runs in the signed-in broker tab, so it can read page data (account
  snapshots, quotes) and fill the broker's own order ticket. Load it unpacked
  only from a copy of this repo that you trust.
- Live arming is gated by the server (proofs, fresh account snapshot, fresh
  heartbeat, flat account, risk room) and by the extension (selected account ID
  check, one position at a time, bracket required, dry-run switch).
- The STOP / OFF command disarms live trading and never flattens positions that
  the bot did not open. Each open trade keeps its own stop and target bracket.
- The branch page-switch nav guard ignores only the bot's own announced
  navigation (NDX <-> BTC page move). A real tab close, a real logout or a real
  disarmed state still blocks or stops trading.

## Fail-closed behavior

- An AI reply that is invalid, late, over the timeout, or missing is recorded as
  a safe `skip`. It never creates or changes an order.
- The paper loop and decision layer never guess a trade in code. Only a
  validated answer can say `trade`.
- Missing rules, missing charts, stale quotes, a stale account snapshot, an open
  position or a zero risk room blocks new live entries.

## AI providers

- The default `.env.example` uses the `mock` provider: no key, no network. Its
  reply is a strict JSON `skip`.
- If you use `freebuff`, `anthropic-api` or `claude-cli`, your prompt text and
  chart images go to that provider. Read that provider's terms and data policy.
  Keep keys in `.env` or your OS key store, never in code or commits.
- The prompt may contain account context you pass in (equity, floor, room). Do
  not add personal data your provider should not see.

## Reporting a problem

If you find a security issue in this template, open a private report to the
repository owner instead of a public issue with exploit details. Do not include
real keys, account IDs or live balances in any report or screenshot.
