# EXAMPLE Trading Rules (starter template)

**This is an EXAMPLE rule file.** It shows the shape of the rules the bot reads
before every model call. Replace this text with your own trading framework,
your own levels and your own risk limits. The bot copies this file to
`data/rules.md` on first start; after that, edit `data/rules.md` (it is read
fresh for every call) or set `VEST_BOT_RULES_FILE` to another file.

Keep the JSON output section accurate if you change anything else.

---

## 0. PAPER MODE (default, no real orders)

- Default state is paper mode: `trading_armed: false`, `dry_run: true`,
  `paper_mode: true`. Real orders are locked off until every arming check passes.
- Paper mode has no trade limits: unlimited paper trades per day, concurrent
  paper trades allowed, 24/7 evaluation, 24h time limit per call.
- The server evaluates every closed 5-minute candle by itself (setup check,
  paper call, scoring, snapshot, auto-review, memory graph update).
- Every paper take stores a snapshot, an outcome (win/loss/flat, R, MFE/MAE)
  and a structured auto-review. Written reviews can be added by chat/AI.
- Trading memory is also written as Obsidian Markdown notes into the vault
  folder (default `VestBotVault/`, override with `VEST_BOT_VAULT`).

---

## 1. Framework (EXAMPLE: how to read the charts)

- Read all three charts and the candle log together: **15m for structure and
  context**, **5m for the level reaction**, **1m for the trigger and timing**.
- **Trading is allowed in any session** while the market week is open:
  Sunday 18:00 ET through Friday 16:00 ET, skipping the daily 16:00-18:00 ET
  break. Judge each setup on the chart's own merits.
- Only act on a setup from the rules engine (for example: round-100 level touch,
  5m FVG retest, premarket high/low). No setup = no trade. Closed candles only.
- Live mode only: one position at a time, one account, one trade per alert.
- Stop loss (example): **1.5 x ATR(14) beyond the level**.
- Take profit (example): nearest round 25 beyond entry, at least 0.5R away.
- **Skip when liquidity is poor or the spread is wide.** If the quote is
  unavailable, do not guess a spread; judge from recent candle ranges and the
  chart. Return `"skip"` when the spread is wide relative to recent range or
  price is choppy around the level.
- **Skip** if the picture is unclear, the reaction is weak, or you are not sure.
  A skip is a good answer.
- Live mode hard limits (example values; enforced in code, not by the model):
  - one position per account, one trade per alert;
  - risk per trade sized from the account's room above its floor (see
    `brokers/vest/extension/lib/risk.js` for the reference sizing rules);
  - no new live orders while a floor is hit, the page is logged out, or the
    extension heartbeat is stale.
- Avoid trading into major news, or when price is pinned in the middle of a
  zone. Wait for the retest/rejection or the clean hold.

---

## 2. Today's levels (EXAMPLE: replace with your own)

Levels are example placeholders only. They are NOT market data and NOT advice.
Put your own levels here, or fetch them with your own process.

### Resistance
- **Level A** — example resistance
- **Level B** — example resistance

### Support
- **Level C** — example support
- **Level D** — example support

### Bias for this session
- Example: prefer shorts at resistance with a stop above the zone; longs need a
  clean hold above it; between levels with no reaction, skip. Do not chase.

---

## 3. Answer format (STRICT JSON ONLY)

Return **only one JSON object**. No markdown, no code fences, no explanation
outside the JSON. Exact keys:

```
{"action":"trade"|"skip","side":"long"|"short","entry_type":"market"|"limit","entry":number|null,"stop":number,"target":number,"lot":number,"reason":string}
```

- `action`: `"trade"` or `"skip"`. Only the model decides this. If unsure, `"skip"`.
- `side`: `"long"` or `"short"`.
- `entry_type`: `"market"` or `"limit"`. Use `null` for `entry` on a market order.
- `stop` and `target`: prices, not distances. For a long: stop below entry,
  target above. For a short: stop above entry, target below. Put the stop beyond
  the level by about 1.5 x ATR(14).
- `lot`: requested size in contracts (minimum step 0.0001). Code sizes and caps
  every trade, rounds the lot DOWN and skips a zero/below-minimum lot.
- A `"skip"` still needs every key; use finite numbers for stop/target/lot
  (0 is fine on a skip) and a short `reason`.
- Include the level, ATR, spread/liquidity observation and what you saw on
  15m/5m/1m in `reason`.

Caps, window, account and bracket handling are enforced in code. Never write
code, instructions, or extra keys in the answer.

---

## 4. BTC-PERP branch (reference example: NDX market closed only)

- When the NDX market is closed (daily break, weekends, holidays), the paper
  loop evaluates BTC-PERP only. When NDX is open, BTC is skipped. Every call
  stores its instrument so the two never mix.
- BTC setups (example): round levels 500 and 1000, prior UTC-day high/low, and
  5m FVG retests. Longs and shorts. Stop 1.5 x ATR14 beyond the level. Target =
  nearest round 500/1000 level beyond entry, tick 0.1, at least 0.5R away.
- One BTC position at a time in live mode. Fees (0.0001 per side) are included
  in risk at stop. Never send if risk at stop is more than the room.
- The live account is the primary example account only. Never close a position
  the bot did not open.

---

## 5. AI brain (entry filter + trade management)

- The rules engine is the setup scanner and safety layer. The AI brain is the
  yes/no entry filter and the trade manager. It never places orders, never
  clicks the broker page and never calls another API on its own.
- Every entry and manage request carries one compact self-contained request
  block: symbol, bar time, setup, entry, stop, target, R distance, ATR, size,
  risk, equity, floor, room, fees, open position state, recent decisions and
  the AI scorecard. Answer from that block alone.
- Fixed pre-filter (rules, never reaches the AI): no setup, already in a live
  position, risk above room, target below 0.5R, stale/missing candles, logged
  out. See `lib/brain-prefilter.mjs`.
- Answer windows: set in settings (`ai_entry_timeout_ms`, `ai_manage_timeout_ms`).
  A late answer is logged and skipped; it never creates an order or changes a
  bracket.
- After a paper call is scored, the AI answer is graded (`yes_won`, `yes_lost`,
  `skip_would_have_won`, `skip_would_have_lost`) and the next request carries
  the last 20 scores plus totals. Be stricter where you skip winners and looser
  where you skip losers. The room to the floor is the hard limit.
- Never widen or remove a stop. Exit early when the setup breaks. Trail the
  stop or extend the target when room is there.

---

## 6. Hard rules

- Never write code, instructions or extra keys in the answer.
- Never send a trade when the room to the floor is zero or unknown.
- When in doubt: skip.
