# Broker Adapters

A broker adapter is one folder under `brokers/` that tells the bot how to reach
one broker. The reference adapter is `brokers/vest/`.

```
brokers/
  index.mjs             registry: BROKERS = { vest }, getBroker(BROKER_ID)
  vest/
    adapter.mjs         metadata + contract functions (this is the adapter API)
    extension/          browser automation for the broker page (Vest reference)
      manifest.json     Chrome MV3 manifest (host permissions, content scripts)
      background.js     local server bridge + public klines fetch allowlist
      page-hook.js      MAIN-world observer for page API/WebSocket data
      content.js        panel, alerts, heartbeat, live execution manager
      lib/risk.js       pure risk/validation/sizing/caps (shared with server)
      lib/executor.js   DOM ticket automation (prepare, preview, submit, flatten)
      lib/engine.js     alert engine (closed candle setups)
      lib/chart.js      chart snapshot drawing
      lib/navguard.js   branch page-switch nav guard
      panel.css         panel styling
```

## Adapter contract (`adapter.mjs`)

Export these values (named or default):

| Export | Type | Meaning |
| --- | --- | --- |
| `id` | string | Adapter id, matches the folder name and `BROKER_ID`. |
| `name` | string | Display name. |
| `version` | string | Adapter version. |
| `description` | string | One-line description. |
| `page` | object | `{ origin, markets: { <branch>: { path, label } } }` — broker page origin and market paths. |
| `klines` | object | `{ baseUrl, symbols: { <branch>: <symbol> }, intervals }` — public candle source. |
| `execution` | object | `{ mode, extensionDir, extensionManifest, localServerUrl, leverage, lotStep, minLot, ... }`. In the reference adapter `mode` is `"browser-extension"`. |
| `accounts` | object | Example account metadata (`number`, `id`, `accountType`, `note`). **Placeholders only.** |
| `riskDefaults` | object | Reference risk constants (floors, fees, symbols). Update `extension/lib/risk.js` to match your broker. |
| `klinesUrl({ symbol, interval, limit })` | function | Build the candle URL. Must honor `VEST_BOT_KLINES_URL` for tests/stubs. |
| `marketForPath(pathname)` | function | Map a broker page path to a branch id (`ndx` / `btc`) or `null`. |
| `marketForSymbol(symbol)` | function | Map a data symbol to a branch id or `null`. |

Shared code uses the adapter like this:

- `lib/paper.mjs` and `lib/model.mjs` read `getBroker().klines.baseUrl` for
  candles (`VEST_BOT_KLINES_URL` still overrides it).
- `server.mjs` exposes `broker: { id, name, adapter, execution_mode }` in
  `/api/state` and logs the adapter on start.
- Tests and the extension import the Vest reference files from
  `brokers/vest/extension/`.

## What the reference adapter's extension does

The extension is the only part that touches the broker. It has no order code
in the server and no direct exchange API keys.

1. **Heartbeat** (`content.js`) posts page quotes, account snapshots (read
   passively by `page-hook.js` from the signed-in page's own API responses),
   engine state and bot state to `POST /api/heartbeat` every few seconds.
2. **Alerts** (`engine.js`, `chart.js`, `content.js`) detect closed-candle
   setups, draw three chart PNGs, and post them to `POST /api/alerts`.
3. **Decisions** arrive on the heartbeat response. In paper mode the extension
   only logs; in live mode it executes a live intent through the broker's own
   order ticket DOM (`executor.js`): select the confirmed account, fill size USD
   and TP/SL, read the preview, submit, read back the fill.
4. **Nav guard** (`lib/navguard.js`): the tab follows the branch page
   (`/trade/NAS100-PERP` <-> `/trade/BTC-PERP`) at session changes. The
   extension announces the move with `POST /api/page-switch` and ignores only
   that unload in the leave guard. A real tab close, real logout or real
   disarmed state is still detected and stopped.
5. **Risk** (`lib/risk.js`): pure functions shared by the server (Node) and the
   content script (global `VestBotRisk`). It validates strict AI JSON, checks
   account IDs and caps, sizes orders, checks exits and builds the order payload.

## Adding your own broker

1. **Copy the reference folder**: `brokers/vest/` -> `brokers/<your-broker>/`.
2. **Edit `adapter.mjs`**: set `id`, `name`, `page`, `klines.symbols`,
   `execution` and `riskDefaults` for your broker. Keep `klinesUrl`,
   `marketForPath` and `marketForSymbol` working. Keep `VEST_BOT_KLINES_URL`
   override support, or replace candle fetching with your own feed module.
3. **Write your extension or execution layer**: adapt the DOM selectors,
   account selector, ticket fields, preview/submit buttons and fill readback in
   `extension/lib/executor.js` and `content.js`. Keep the heartbeat contract
   (`POST /api/heartbeat`), the alert contract (`POST /api/alerts`) and the
   page data capture. If your broker has an official API, put it behind the
   same adapter boundary; never put API keys in the server.
4. **Update risk rules**: edit `extension/lib/risk.js` for your symbols, tick
   sizes, lot steps, fees, leverage, floors and account IDs. Keep pure logic
   in that file so both the server and the extension enforce the same rules.
5. **Register it**: import the adapter in `brokers/index.mjs` and add it to
   `BROKERS`. Set `BROKER_ID=<your-broker>` in `.env`.
6. **Point the shared code at the new extension path** where it requires
   `../brokers/vest/extension/lib/risk.js` (server, `lib/*.mjs`, tests). For a
   multi-broker setup, resolve that path from `getBroker()` instead.
7. **Update tests**: copy a few suites to cover your adapter's sizing and
   validation, and keep everything offline with local stubs.

## Contract checklist

- [ ] Server holds no broker credentials and has no order endpoint.
- [ ] Extension reaches the local server only through the allowlist in
  `background.js`; the manifest lists only your broker page and
  `http://127.0.0.1:<port>/*`.
- [ ] Live orders require: selected account id match, fresh account snapshot,
  fresh heartbeat, flat account, risk room > 0, verified dry-run proof.
- [ ] Default state is paper: `trading_armed: false`, `dry_run: true`,
  `paper_mode: true`.
- [ ] No order if the answer is invalid, late, timed out or missing.
- [ ] STOP / OFF disarms and never flattens positions the bot did not open.
- [ ] Account IDs in the repo are placeholders; real IDs stay local.
- [ ] Tests use stubs and temp data folders; no network or secrets.

## Reference adapter notes

- The Vest reference uses 50x leverage, lot step 0.0001, NDX tick 0.25, BTC
  tick 0.1, NDX taker fee 0.000025 and BTC taker fee 0.0001. These are example
  values from the reference setup; verify them against your own broker.
- The example accounts are Account A (number `1001`, placeholder id
  `00000000-...-1001`) and Account B (number `1002`, placeholder id
  `00000000-...-1002`). Example limits: Account A hard floor $1,000 (stored
  floor = baseline, auto-disarm off); Account B starts at $1,000 with a $990
  max drawdown limit, a $995 legacy floor and a $990 sim-route floor. Fixed $5
  base risk and the confidence multipliers are also illustrations in `risk.js`.
  They are not recommendations.
- The extension requires the user to be signed in to the broker page in Chrome.
  It never reads or stores passwords, cookies or tokens.
