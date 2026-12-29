# AI Providers

The decision layer (`lib/model.mjs`) builds the prompt and validates the reply.
The call itself goes to one provider adapter in `ai/providers/`.

```
ai/
  index.mjs            provider registry, getProviderConfig(), callModel()
  sanitize.mjs         redactSecrets(), sanitizeError()
  providers/
    freebuff.mjs       Freebuff OpenAI-compatible API (default provider)
    anthropic.mjs      Anthropic Messages API
    claude-cli.mjs     Claude Code one-shot CLI
    mock.mjs           Keyless mock: strict JSON skip by default
```

## Provider contract

Every provider exports a call function with this shape:

```js
async function call({ systemPrompt, userPrompt, chartPaths, provider, env, apiKey })
// -> { ok: true,  raw: "<strict JSON reply string>", model: "<model id>" }
// -> { ok: false, error: "<safe message>", raw: null | "<raw text>", model: "<model id>" }
```

- `raw` must be the exact text the model returned. No repair, no guessing.
- `lib/model.mjs` passes `raw` to `Risk.validateDecision`; markdown, wrong
  keys, wrong types, out-of-range prices, late answers, errors and timeouts all
  become a safe `skip` decision.
- Errors must be cleaned with `sanitizeError` (from `ai/sanitize.mjs`) so keys
  are never logged or returned.

## Selecting a provider

1. `VEST_BOT_MODEL_PROVIDER` (env) forces one provider:
   `freebuff`, `anthropic-api` / `anthropic`, `claude-cli` / `claude`, `mock`.
2. Without a forced provider, the server checks `settings.decision_provider`:
   - `"chat"` (server default when no env is set): stores a pending alert and
     waits for an external loop to call `/api/pending-alert` and
     `/api/decision`. Use `tools/brain-poll.mjs` and `tools/brain-answer.mjs`.
   - `"mock"`: keyless mock provider.
   - `"freebuff"`, `"anthropic-api"`, `"claude-cli"`: model providers.
3. `.env.example` sets `VEST_BOT_MODEL_PROVIDER=mock` for a zero-key quick
   start.

| Provider | Env vars | Notes |
| --- | --- | --- |
| `mock` | `VEST_BOT_MOCK_MODEL`, `VEST_BOT_MOCK_REPLY`, `VEST_BOT_MOCK_REPLY_FILE` | No key, no network. Default reply is a strict JSON skip. |
| `freebuff` | `FREEBUFF_API_KEY` or `FREEBUFF_API_KEY_FILE`, `FREEBUFF_API_BASE_URL`, `VEST_BOT_FREEBUFF_MODEL`, `VEST_BOT_FREEBUFF_FALLBACKS`, `VEST_BOT_MODEL_TIMEOUT_MS` | OpenAI-compatible chat completions with up to 3 chart PNGs as image data URLs. Retries another vision model only when the first model rejects image input. |
| `anthropic-api` | `ANTHROPIC_API_KEY`, `VEST_BOT_MODEL` or `VEST_BOT_ANTHROPIC_MODEL`, `VEST_BOT_MODEL_TIMEOUT_MS` | Anthropic Messages API with base64 image blocks. |
| `claude-cli` | `VEST_BOT_CLAUDE_BIN` (default `claude`), `VEST_BOT_CLAUDE_MODEL`, `VEST_BOT_MODEL_TIMEOUT_MS` | Runs `claude -p --output-format json` with read-only access to the chart folder. Uses only the CLI's own saved login or an explicit `ANTHROPIC_API_KEY`. Ambient gateway tokens are stripped from the child environment. |

Keys are read from the environment or (Freebuff) from the file named by
`FREEBUFF_API_KEY_FILE`. No key is stored in the repo, logged in the journal,
or returned in error messages.

## The mock provider

The mock provider lets you run and test the whole pipeline with no key and no
network.

- Default reply (valid strict JSON skip):

  ```json
  {"action":"skip","side":"long","entry_type":"market","entry":null,"stop":0,"target":0,"lot":0,"reason":"mock provider: no external model call"}
  ```

- To test another path, set `VEST_BOT_MOCK_REPLY` to one JSON object string, or
  set `VEST_BOT_MOCK_REPLY_FILE` to a file that holds the exact reply. The reply
  still goes through the same strict validation as a real model.
- The mock never sends orders and never changes a bracket. It only returns a
  reply string.

## Adding your own provider

1. Create `ai/providers/<your-provider>.mjs` with the call shape above.
2. Import it in `ai/index.mjs`, add it to `PROVIDER_NAMES`, handle it in
   `getProviderConfig` (env name -> model + timeout) and in `callModel`.
3. Redact errors with `sanitizeError`. Never log the key or the full request
   headers.
4. Return the raw reply text; do not parse or "fix" JSON in the provider.
5. Add an offline test with a local HTTP stub (see `tests/freebuff.test.cjs`).
   Never call a real provider in tests.

## Prompt contents

`lib/model.mjs` sends:

- the rules file (`data/rules.md`, seeded from `knowledge/`),
- the three memory notes (`daily-summary`, `super-summary`, `last-day-trades`),
- recent 1m/5m/15m candles from the broker adapter's klines URL,
- the three saved chart PNG paths (and the images for vision providers),
- account/risk/quote context passed by the server.

The exact prompt, provider name, model, duration and validation result are
stored on the journal entry. Late, invalid or failed answers are saved with
`source: "safety_skip"`.

## Safety rules

- Fail closed: any error, timeout, junk or late reply is a `skip`.
- The provider never places orders, clicks the broker page or calls another API.
- Do not add personal data to prompts that your provider should not see.
- Provider terms and data policies are your responsibility.
