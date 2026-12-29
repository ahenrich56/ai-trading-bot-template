# Vest Bot Template

A pluggable starter template for a rules-based trading bot, derived from a
working perpetual-futures bot. It runs a **paper simulation** with no live
capital at risk. It shows how to wire a broker adapter, an AI decision provider,
a knowledge folder, a 5-minute paper loop, risk and sizing, trade management,
reviews, a memory graph, an Obsidian vault writer, a local dashboard and a
memory page.

The reference example is built for Vest Markets (NDX-USD-PERP and BTC-PERP)
through a Chrome extension. You can keep it as a working example, or copy the
interfaces to plug in your own broker, your own AI provider and your own rules.

> **This template ships with example configuration, not your data.** Account
> numbers (`1001` = Account A, `1002` = Account B), placeholder account IDs
> (`00000000-...-1001`, `...-1002`), example balances and limits (Account A
> floor $1,000; Account B start $1,000, max drawdown limit $990, floor $995),
> symbols and rule text are example values. Replace them before any live use.

## Safety warning (read first)

- **Trading can lose money.** This software can send real orders if you arm a
  live account with a live broker adapter and an extension. You can lose part of
  your account or all of it. Never trade money you cannot afford to lose.
- **Start in paper sim.** The default mode is paper: `trading_armed: false`,
  `dry_run: true`, `paper_mode: true`. Keep it there until you have read the
  code, run the tests, and understand every live-arming check.
- **This is not financial advice.** The rules file, example levels and example
  risk values are illustrations only. They are not recommendations and they
  promise no result. Past simulated results do not predict future results.
- **No warranty.** The code is provided "as is" under the MIT License. You are
  responsible for your own broker account, your own keys and your own risk.
- **No profit claims.** The example scoring, win-rate and R metrics in the
  dashboard are measurements of recorded paper calls, not promises.

## Quick start (paper sim, no key)

Requires Node.js 20.6 or newer. There are no npm dependencies to install.

```bash
cp .env.example .env          # Windows: copy .env.example .env
npm run start:mock            # loads .env, starts on http://127.0.0.1:5288/
```

Open:

- Dashboard: <http://127.0.0.1:5288/>
- Memory page: <http://127.0.0.1:5288/memory>

On first start the server creates `data/` and copies
`knowledge/rules.EXAMPLE.md` to `data/rules.md`. The paper loop then evaluates
closed 5-minute candles from the broker adapter's public klines endpoint. The
mock AI provider makes no network call and returns a strict JSON `skip` by
default, so nothing is ever taken from an invented answer. To try a different
provider, see [docs/AI_PROVIDERS.md](docs/AI_PROVIDERS.md).

If you have no network access, set `VEST_BOT_KLINES_URL` to a local stub or
replay server. The paper loop logs the fetch error and keeps running.

Run the tests (no secret, no real network, local stub ports only):

```bash
npm test
```

The template server uses port **5288** by default. It never uses the live
reference port.

## What is in the box

| Part | Where | Purpose |
| --- | --- | --- |
| Broker adapter (reference: Vest) | `brokers/vest/` | Broker metadata, market paths, kline source, example accounts. The Chrome MV3 extension lives in `brokers/vest/extension/`. |
| AI providers | `ai/providers/` | `freebuff`, `anthropic-api`, `claude-cli`, and a keyless `mock` provider. |
| Knowledge | `knowledge/` | Blank except an EXAMPLE rule file and EXAMPLE memory notes. |
| Server + dashboard | `server.mjs`, `dashboard.html`, `memory.html` | Local API on `127.0.0.1:5288`, dashboard, memory graph page, review and vault endpoints. No order code. |
| Paper loop | `lib/paper.mjs`, `lib/session.mjs`, `lib/instrument.mjs` | 5-minute paper calls for NDX / BTC branches, scoring, snapshots, auto-reviews. |
| Risk, sizing, management | `brokers/vest/extension/lib/risk.js`, `lib/manage.mjs`, `lib/brain*.mjs` | Validation, sizing, caps, exit management, AI brain request/response blocks, pre-filter, grading. |
| Memory | `lib/graph.mjs`, `lib/learning.mjs`, `lib/vault.mjs` | Memory graph, per-instrument learning, Obsidian Markdown vault writer. |
| Extension | `brokers/vest/extension/` | Panel, heartbeat, chart drawing, DOM ticket executor, nav guard (branch page switch). |
| Tools | `tools/` | Long-poll and answer helpers for the chat/brain provider, ledger compaction. |
| Tests | `tests/` | 25 original suites plus a template check, all offline with local stubs. |

## Plug in your own knowledge

`knowledge/` is deliberately empty except examples:

```
knowledge/
  rules.EXAMPLE.md                     example rule text + strict JSON answer format
  memory/
    EXAMPLE-daily-summary.json         shape of data/memory/daily-summary.json
    EXAMPLE-super-summary.json         shape of data/memory/super-summary.json
    EXAMPLE-last-day-trades.json       shape of data/memory/last-day-trades.json
```

To use your own knowledge:

1. **Rules.** Create `knowledge/rules.md` with your framework, levels, risk
   limits and the strict JSON answer format. On first start the server copies it
   to `data/rules.md`. After that, edit `data/rules.md` (read fresh for every
   model call) or point `VEST_BOT_RULES_FILE` at your file. The prompt builder
   falls back to `knowledge/rules.EXAMPLE.md` when `data/rules.md` is missing.
2. **Memory notes (optional).** Create `knowledge/memory/daily-summary.json`,
   `super-summary.json` or `last-day-trades.json` before first start to seed the
   memory bank. The bot updates these files as it runs. `EXAMPLE-*.json` files
   are never read automatically.
3. **Research notes (optional).** Create `knowledge/research.json` (a JSON array
   of note objects, or `{ "notes": [...] }`) to show research notes in the
   memory graph and vault. Every note is marked unverified.
4. Do not paste secrets, account numbers, balances or personal paths into the
   knowledge folder. The repo ignores `data/` and the vault.

## Plug in your own AI provider

The decision layer calls one provider from `ai/` and validates the reply
strictly. A bad, late or missing answer becomes a safe `skip`.

| Provider | Key needed | How to select |
| --- | --- | --- |
| `mock` | No | `VEST_BOT_MODEL_PROVIDER=mock` (default in `.env.example`) |
| `freebuff` | Yes (`FREEBUFF_API_KEY` or `FREEBUFF_API_KEY_FILE`) | default when no provider is forced |
| `anthropic-api` | Yes (`ANTHROPIC_API_KEY`) | `VEST_BOT_MODEL_PROVIDER=anthropic-api` |
| `claude-cli` | Uses the CLI's own login | `VEST_BOT_MODEL_PROVIDER=claude-cli` |

The server also has a chat mode (`settings.decision_provider: "chat"`, the
default when no env provider is forced): it stores a pending alert, and an
external chat/brain loop polls `/api/pending-alert` and posts the strict JSON to
`/api/decision`. See [docs/AI_PROVIDERS.md](docs/AI_PROVIDERS.md) for the
adapter contract and how to add a provider.

## Plug in your own broker

The reference adapter is `brokers/vest/`. It shows the full contract:

- broker metadata (`id`, `name`, `page`, `klines`, `execution`, example accounts),
- the Chrome extension that reads the signed-in page and fills the broker's own
  order ticket (`brokers/vest/extension/`),
- page-switch navigation guard, heartbeat, account snapshots and guard rails.

To add a broker, copy `brokers/vest/` to `brokers/<your-broker>/`, replace the
metadata and the extension DOM layer, then set `BROKER_ID=<your-broker>`. Read
[docs/ADAPTERS.md](docs/ADAPTERS.md) and [SECURITY.md](SECURITY.md) first.

The local server holds no broker credentials and has **no order endpoint**.
Live orders in the reference adapter happen only inside the broker page's own
ticket UI, inside the extension, after every arming check passes.

## Paper mode and live mode

- **Paper mode (default):** `trading_armed: false`, `dry_run: true`,
  `paper_mode: true`. Real orders are disabled. Every paper call is logged,
  scored, reviewed and added to the memory graph and vault.
- **Live mode (reference adapter only, at your own risk):** each account must be
  armed separately through the server arming gate (proofs, fresh snapshot,
  fresh heartbeat, flat account, valid risk room). The server still has no
  order code; it only creates a live intent that the extension executes through
  the page ticket. The STOP / OFF command disarms and never flattens open
  trades; each open trade keeps its own stop and target bracket.
- **Do not enable live mode until** you have replaced the placeholder account
  IDs, limits and floors, reviewed the adapter code, and run the tests.

## Folder map

```
.
├── server.mjs                 local API + dashboard + paper loop (no order code)
├── dashboard.html             dashboard page (status, paper results, memory link)
├── memory.html                offline memory graph page
├── package.json               scripts: start, start:mock, test
├── .env.example               copy to .env; never commit .env
├── README.md, SECURITY.md, LICENSE
├── docs/
│   ├── ARCHITECTURE.md        components, data flow, data files, endpoints
│   ├── ADAPTERS.md            broker adapter contract and checklist
│   └── AI_PROVIDERS.md        AI provider contract, mock provider, adding one
├── brokers/
│   ├── index.mjs              adapter registry (BROKER_ID)
│   └── vest/
│       ├── adapter.mjs        Vest reference adapter metadata
│       └── extension/         Vest Chrome MV3 extension (panel, executor, risk, nav guard)
├── ai/
│   ├── index.mjs              provider registry + config + call dispatch
│   ├── sanitize.mjs           secret redaction helpers
│   └── providers/             freebuff, anthropic, claude-cli, mock
├── knowledge/                 EXAMPLE rule file + EXAMPLE memory notes only
├── lib/                       paper loop, risk, management, brain, memory graph, learning, vault
├── tools/                     brain poll/answer/readiness, ledger compaction
└── tests/                     offline test suites + run-all + template check
```

## Data and privacy

- Runtime state, journals, ledgers, charts and the vault go into `data/` and
  `VestBotVault/` (both ignored by git).
- The repo contains no keys, no personal paths, no real account IDs and no real
  balances. Account IDs in the reference adapter are placeholders.
- Keep `.env` local. The server binds `127.0.0.1` only and has no login; do not
  expose it to the public internet. See [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
