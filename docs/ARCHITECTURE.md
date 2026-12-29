# Architecture

The template is a local Node.js server plus static pages, one broker adapter
folder (with a browser extension) and pluggable AI providers. It runs a paper
simulation by default and never places orders from the server itself.

## High-level view

```
                      +-------------------------------------------+
                      |  Browser: dashboard.html / memory.html    |
                      |  http://127.0.0.1:5288/  and  /memory     |
                      +---------------------+---------------------+
                                            | HTTP JSON (local only)
                      +---------------------v---------------------+
                      |  server.mjs  (127.0.0.1:5288)             |
                      |  - static pages, /api/* endpoints         |
                      |  - 5m paper loop + scoring (15s timer)    |
                      |  - arming gate + heartbeat watchdog       |
                      |  - brain request/answer queue             |
                      |  - NO order code, NO broker credentials   |
                      +------+----------------+-------------+-----+
                             |                |             |
             +---------------v---+   +--------v-------+  +--v----------------+
             | brokers/<id>/     |   | ai/providers/  |  | lib/ + data/      |
             | adapter.mjs       |   | freebuff       |  | memory graph      |
             | + extension/      |   | anthropic-api  |  | vault writer      |
             |   (reference:     |   | claude-cli     |  | journal/ledger    |
             |    vest)          |   | mock           |  | settings/runtime  |
             +---------+---------+   +----------------+  +-------------------+
                       | public klines (candles)
                       | signed-in page snapshots, quotes, ticket UI
             +---------v-------------------------+
             | Broker page in Chrome             |
             | extension: panel, heartbeat,      |
             | engine, chart, executor, navguard |
             +-----------------------------------+
```

## Main flows

### 1. Paper loop (no chat turn needed)

1. `server.mjs` runs `paperLoopTick()` on a timer. It picks the active branch
   (`lib/session.mjs`: NDX when the index market is open, BTC-PERP when closed)
   and fetches 1m/5m candles from the broker adapter's public klines endpoint
   (`lib/paper.mjs`).
2. At each closed 5-minute bar it checks the rule setups, sizes the paper trade
   with `brokers/vest/extension/lib/risk.js`, and writes ONE paper call (take or
   skip) to `data/paper-calls.jsonl` (`lib/paper.mjs`).
3. A 15-second scorer walks pending paper calls with real 1m candles, marks
   win/loss/flat, R, MFE/MAE, exit reason and writes an auto-review plus a
   snapshot (`lib/paper.mjs`, `lib/learning.mjs`).
4. Every update rebuilds the memory graph (`lib/graph.mjs`) and syncs the
   Obsidian vault (`lib/vault.mjs`), the summary markdown, and the `/memory`
   page data.

### 2. Alert + decision layer (optional)

1. The extension watches closed 1m candles on the broker page (`engine.js`,
   `chart.js`, `content.js`) and posts an alert with chart PNGs to
   `POST /api/alerts`.
2. When the provider is a model adapter (`freebuff`, `anthropic-api`,
   `claude-cli`, `mock`), `lib/model.mjs` builds the prompt (rules + memory +
   account/risk + quote + candles + chart paths), calls the provider from `ai/`,
   validates the strict JSON with `Risk.validateDecision` and logs the decision.
3. When `settings.decision_provider` is `"chat"` (default when no env provider
   is forced), the server stores a pending alert instead. An external chat or
   brain loop polls `GET /api/pending-alert?wait=<ms>` and posts the strict JSON
   to `POST /api/decision` (`tools/brain-poll.mjs`, `tools/brain-answer.mjs`).
4. Invalid, late, timed-out or failed answers become safe `skip` decisions.
5. The optional AI brain (`lib/brain.mjs`, `lib/brain-memory.mjs`,
   `lib/brain-prefilter.mjs`) asks the provider to filter entries and manage
   live positions. Fixed pre-filter rules answer clear rejects first. Answers
   are graded after the paper call is scored and feed the next request block.

### 3. Live path (reference adapter only, at your own risk)

- The server never sends an order. When an account is armed and a live intent
  exists, the extension picks it up in the heartbeat response and fills the
  broker's own order ticket DOM (`brokers/vest/extension/lib/executor.js`),
  then reads back the fill and reports it.
- The arming gate lives in `server.mjs` (`buildArmingRequirements`,
  `buildArmingRequirementsA`). It needs recorded proofs, a fresh account
  snapshot, a fresh extension heartbeat, a flat account and risk room.
- The heartbeat watchdog disarms an account when the page stops reporting,
  with a longer grace during the bot's own branch page switch (announced with
  `POST /api/page-switch`, guarded by `lib/navguard.js` in the extension).
- STOP / OFF disarms and never flattens. Account floors, caps and sizing live in
  `brokers/vest/extension/lib/risk.js` for the reference adapter.

## Modules

### Server and pages

| File | Role |
| --- | --- |
| `server.mjs` | HTTP API, static dashboard/memory pages, paper loop scheduler, scoring timer, arming gate, heartbeat monitor, brain request queue, memory review/vault endpoints. Holds no credentials and has no order endpoint. |
| `dashboard.html` | Local dashboard: status, proofs, live/paper cards, rules, memory link, periodic `/api/state` refresh. |
| `memory.html` | Offline memory graph page (canvas graph, trade snapshots/reviews, lessons, categories, per-instrument learning, review form). No CDN. |

### Shared logic (`lib/`)

| File | Role |
| --- | --- |
| `lib/paper.mjs` | Paper ledger, 5m setup evaluation, scoring, snapshots, auto-review, strategies, summary markdown. |
| `lib/session.mjs` | Market session clock, NDX open/closed branch routing, next 5m close. |
| `lib/instrument.mjs` | Instrument profiles (NDX, BTC) and `instrument.json` switch. |
| `lib/learning.mjs` | Per-instrument statistics, tag/setup/side weights, learned settings, target rule. |
| `lib/manage.mjs` | Trade management rules applied to an open paper/live trade. |
| `lib/brain.mjs` | Entry/manage/milestone prompt builders, reply shapes, validation. |
| `lib/brain-memory.mjs` | AI answer grading, scorecard, last decisions. |
| `lib/brain-prefilter.mjs` | Fixed pre-filter before any AI call; reason codes. |
| `lib/decision-memory.mjs` | Skip memory for repeated setups. |
| `lib/level-gate.mjs` | Level trigger gate for live entries. |
| `lib/graph.mjs` | Memory graph builder: trades, setups, regimes, lessons, categories, instruments, optional knowledge notes. |
| `lib/vault.mjs` | Obsidian vault writer: Markdown notes, frontmatter, wikilinks, idempotent backfill. |
| `lib/memory.mjs` | Rules loader, memory bank, journal, scorecard, runtime, proofs, daily/super summaries. |
| `lib/model.mjs` | Decision layer: prompt builder + strict validation; delegates provider calls to `ai/`. |
| `lib/ledger-io.mjs` | Ledger parsing/dedup/archive scanning helpers. |
| `lib/ledger-maint.mjs` | Ledger compaction and monthly gzip rotation. |

### Adapters

| Path | Role |
| --- | --- |
| `brokers/index.mjs` | Broker registry; `getBroker()` resolves `BROKER_ID`. |
| `brokers/vest/adapter.mjs` | Vest reference adapter metadata and contract functions. |
| `brokers/vest/extension/` | Chrome MV3 extension for the Vest page: `manifest.json`, `background.js`, `page-hook.js`, `content.js`, `panel.css`, `lib/risk.js`, `lib/executor.js`, `lib/engine.js`, `lib/chart.js`, `lib/navguard.js`. |
| `ai/index.mjs` | AI provider registry, config resolution, call dispatch. |
| `ai/providers/*.mjs` | Provider adapters: `freebuff`, `anthropic`, `claude-cli`, `mock`. |
| `ai/sanitize.mjs` | Secret redaction and error cleanup. |

## Data files (runtime, gitignored)

Default data folder: `data/` (override with `VEST_BOT_DATA`).

| File / folder | Written by | Contents |
| --- | --- | --- |
| `rules.md` | seeded from `knowledge/` on first start; edited by user | Rule text + JSON answer format sent in every model prompt. |
| `memory/daily-summary.json`, `memory/super-summary.json`, `memory/last-day-trades.json` | `lib/memory.mjs` | Memory bank sent with the prompt; optionally seeded from `knowledge/memory/`. |
| `memory/daily/YYYY-MM-DD.json` | `lib/memory.mjs` | Archived daily summaries. |
| `journal.jsonl` | server | Alerts, decisions, prompts, executions, outcomes. |
| `executions.jsonl`, `dry-runs.jsonl` | server | Execution events and dry-run payloads. |
| `paper-calls.jsonl` | `lib/paper.mjs` | One record per paper call (append-only). |
| `scorecard.json`, `proofs.json`, `runtime-state.json`, `settings.json`, `accounts.json` | server | Alert scorecard, arming proofs, runtime state, settings, saved accounts. |
| `memory-graph.json` | `lib/graph.mjs` | Graph nodes/edges used by `/memory` and the vault. |
| `brain-memory.json`, `decision-memory.json`, `instrument.json`, `btc-perp.json` | server | AI scorecard memory, skip memory, active paper instrument, BTC config. |
| `charts/` | extension/server | Saved chart PNGs for alerts. |
| `review/vest-bot-paper-calls.md` | `lib/paper.mjs` | Human-readable summary markdown. |
| `VestBotVault/` (repo root by default) | `lib/vault.mjs` | Obsidian vault (`Home.md`, `Trades/`, `Setups/`, `Conditions/`, `Lessons/`, `Days/`, `Instruments/`, `Categories/`, `Reviews/`, optional `Knowledge/`). |

## HTTP API (summary)

All endpoints are on `127.0.0.1`. The extension's allowlist permits only the
paths it needs.

| Method + path | Purpose |
| --- | --- |
| `GET /`, `GET /memory` | Dashboard and memory pages. |
| `GET /api/health` | Liveness + basic info. |
| `GET /api/state` | Full runtime state: arming, accounts, paper scoreboard, loop, memory, vault, broker info. |
| `GET /api/paper-calls`, `POST /api/paper/score` | Paper ledger and on-demand scoring. |
| `GET /api/paper/reviews`, `POST /api/paper/review` | List closed trades missing a written review; add a written review. |
| `GET /api/memory/graph`, `/api/memory/trade`, `/api/memory/search` | Memory graph queries. |
| `GET /api/vault` | Vault path and note counts. |
| `GET /api/brain/status`, `/api/memory` | Brain status and rules/memory snapshot. |
| `GET /api/pending-alert?wait=<ms>`, `POST /api/decision` | Chat/brain long-poll and answer. |
| `POST /api/alerts`, `POST /api/heartbeat`, `POST /api/executions`, `POST /api/dry-run` | Extension reporting and intent transport. |
| `POST /api/page-switch` | Extension announces the bot's own branch page switch (nav guard). |
| `POST /api/arming`, `PUT /api/settings`, `PUT /api/accounts`, `PUT /api/proofs` | Operator controls. |
| `POST /api/engine/start`, `POST /api/engine/stop` | Engine start/stop flags. |

## Pluggable seams

1. **Broker** — `brokers/<id>/adapter.mjs` (+ optional browser extension).
   `BROKER_ID` selects it; `getBroker()` supplies the klines URL and metadata.
   See `docs/ADAPTERS.md`.
2. **AI provider** — `ai/providers/<name>.mjs` returning `{ ok, raw, model }`.
   `VEST_BOT_MODEL_PROVIDER` (or `settings.decision_provider`) selects it. See
   `docs/AI_PROVIDERS.md`.
3. **Knowledge** — `knowledge/rules.md`, optional `knowledge/memory/*.json`,
   optional `knowledge/research.json`. See `README.md`.

## Tests

`tests/` holds 25 behavior suites copied from the working bot plus
`template.test.cjs` for the pluggable seams. Every suite runs offline:

- server suites spawn `server.mjs` on random high ports with a temp
  `VEST_BOT_DATA`, a local klines stub (or an unreachable port), and
  `VEST_BOT_REVIEW_DIR` set to the temp folder;
- provider tests use a local HTTP stub for Freebuff and a fake key;
- no suite reads `.env`, a real key, real accounts or the network.

Run all suites with `npm test` (`node tests/run-all.cjs`). The runner strips
provider keys and data/port overrides from the environment before it starts each
suite, so a local `.env` or shell secret cannot leak into tests.
