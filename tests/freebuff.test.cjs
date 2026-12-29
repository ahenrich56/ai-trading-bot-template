/*
 * Freebuff provider tests with a stubbed HTTP server. No live key or network
 * is used. Covers: OpenAI-style image request, valid JSON, malformed JSON, 401,
 * timeout, image-rejection model fallback, and key loading (env / file /
 * missing) without ever printing a key.
 * Run: node tests/freebuff.test.cjs
 */
'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const Risk = require('../brokers/vest/extension/lib/risk.js');
const MODEL_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'model.mjs')).href;
const FAKE_KEY = 'fb-free-testkey1234567890';
const GOOD_JSON = JSON.stringify({
  action: 'skip',
  side: 'long',
  entry_type: 'market',
  entry: null,
  stop: 0,
  target: 0,
  lot: 0,
  reason: 'stub answer: spread wide vs recent range',
});

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name);
    throw err;
  }
}

function startStub(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1` });
    });
  });
}
function stopStub(server) {
  return new Promise((resolve) => server.close(resolve));
}
function tmpCharts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-fb-charts-'));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('stub-png')]);
  return ['15m', '5m', '1m'].map((tf) => {
    const p = path.join(dir, `${tf}.png`);
    fs.writeFileSync(p, png);
    return { timeframe: tf, path: p, exists: true };
  });
}
function stubOk(res, content, model) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id: 'chatcmpl-stub',
    model: model || 'stub-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  }));
}

(async () => {
  const mod = await import(MODEL_URL);
  const { getProviderConfig, loadFreebuffKey, callFreebuff, callFreebuffApi } = mod;

  await test('provider defaults to freebuff with the settings model and 45-60s timeout; Claude only when forced', () => {
    const cfg = getProviderConfig({}, { freebuff_model: 'anthropic/claude-haiku-5.5' });
    assert.equal(cfg.name, 'freebuff');
    assert.equal(cfg.model, 'anthropic/claude-haiku-5.5');
    assert.ok(cfg.timeoutMs >= 45000 && cfg.timeoutMs <= 60000, 'timeout ' + cfg.timeoutMs);
    const fallback = getProviderConfig({}, {});
    assert.equal(fallback.name, 'freebuff');
    assert.equal(fallback.model, 'openai/gpt-6-luna');
    assert.equal(getProviderConfig({ VEST_BOT_MODEL_PROVIDER: 'claude-cli' }, {}).name, 'claude-cli');
    assert.equal(getProviderConfig({ VEST_BOT_MODEL_PROVIDER: 'anthropic' }, {}).name, 'anthropic-api');
  });

  await test('key: env wins, file is trimmed, missing file gives a plain message and never a key', async () => {
    const fromEnv = await loadFreebuffKey({ FREEBUFF_API_KEY: '  ' + FAKE_KEY + '  ', FREEBUFF_API_KEY_FILE: path.join(os.tmpdir(), 'nope.txt') });
    assert.equal(fromEnv.ok, true);
    assert.equal(fromEnv.key, FAKE_KEY);
    assert.equal(fromEnv.source, 'env FREEBUFF_API_KEY');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-fb-key-'));
    const keyFile = path.join(dir, 'freebuff_api_key.txt');
    fs.writeFileSync(keyFile, '  ' + FAKE_KEY + '\n', 'utf8');
    const fromFile = await loadFreebuffKey({ FREEBUFF_API_KEY_FILE: keyFile });
    assert.equal(fromFile.ok, true);
    assert.equal(fromFile.key, FAKE_KEY);
    assert.equal(fromFile.source, keyFile);

    const missing = await loadFreebuffKey({ FREEBUFF_API_KEY_FILE: path.join(dir, 'missing.txt') });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /missing/i);
    assert.ok(!JSON.stringify(missing).includes(FAKE_KEY));
    assert.ok(!JSON.stringify(missing).includes('fb-free-'));
  });

  await test('valid JSON: OpenAI-compatible request carries 3 PNG data URLs and the reply passes validation', async () => {
    const charts = tmpCharts();
    let seen = null;
    const stub = await startStub((req, res, body) => {
      seen = { method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body) };
      stubOk(res, GOOD_JSON, 'openai/gpt-6-luna');
    });
    try {
      const env = { FREEBUFF_API_KEY: FAKE_KEY, FREEBUFF_API_BASE_URL: stub.baseUrl };
      const provider = getProviderConfig(env, {});
      const result = await callFreebuff({
        systemPrompt: 'SYSTEM RULES',
        userPrompt: 'USER ALERT',
        chartPaths: charts,
        provider,
        env,
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.raw, GOOD_JSON);
      assert.equal(seen.method, 'POST');
      assert.equal(seen.url, '/v1/chat/completions');
      assert.equal(seen.auth, 'Bearer ' + FAKE_KEY);
      assert.equal(seen.body.model, 'openai/gpt-6-luna');
      assert.equal(seen.body.messages[0].role, 'system');
      assert.equal(seen.body.messages[0].content, 'SYSTEM RULES');
      const parts = seen.body.messages[1].content;
      const images = parts.filter((p) => p.type === 'image_url');
      assert.equal(images.length, 3, 'three chart images sent');
      for (const img of images) {
        assert.ok(img.image_url.url.startsWith('data:image/png;base64,'));
      }
      const v = Risk.validateDecision(result.raw, {
        referencePrice: 26900,
        alertTimeMs: Date.now(),
        nowMs: Date.now(),
      });
      assert.equal(v.valid, true, JSON.stringify(v.errors));
      assert.ok(!JSON.stringify(result).includes(FAKE_KEY), 'key not echoed in result');
    } finally {
      await stopStub(stub.server);
    }
  });

  await test('malformed JSON reply is returned raw and fails strict validation (becomes safety skip)', async () => {
    const charts = tmpCharts();
    const stub = await startStub((req, res) => stubOk(res, 'Sure! Here is the answer: skip.'));
    try {
      const env = { FREEBUFF_API_KEY: FAKE_KEY, FREEBUFF_API_BASE_URL: stub.baseUrl };
      const provider = getProviderConfig(env, {});
      const result = await callFreebuff({ systemPrompt: 's', userPrompt: 'u', chartPaths: charts, provider, env });
      assert.equal(result.ok, true, 'transport ok so validation sees the junk');
      assert.equal(result.raw, 'Sure! Here is the answer: skip.');
      const v = Risk.validateDecision(result.raw, { referencePrice: 26900, alertTimeMs: Date.now(), nowMs: Date.now() });
      assert.equal(v.valid, false, 'malformed answer rejected');
      const bad = await callFreebuffApi({
        systemPrompt: 's', userPrompt: 'u', chartPaths: charts,
        provider: Object.assign({}, provider, { model: 'openai/gpt-6-luna' }),
        apiKey: FAKE_KEY, env,
      });
      assert.equal(bad.ok, true);
    } finally {
      await stopStub(stub.server);
    }
  });

  await test('401 returns a safe error and never includes the key', async () => {
    const charts = tmpCharts();
    const stub = await startStub((req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing or malformed bearer token' } }));
    });
    try {
      const env = { FREEBUFF_API_KEY: FAKE_KEY, FREEBUFF_API_BASE_URL: stub.baseUrl };
      const provider = getProviderConfig(env, {});
      const result = await callFreebuff({ systemPrompt: 's', userPrompt: 'u', chartPaths: charts, provider, env });
      assert.equal(result.ok, false);
      assert.match(result.error, /401/);
      assert.ok(!JSON.stringify(result).includes(FAKE_KEY));
      assert.ok(!JSON.stringify(result).includes('fb-free-'));
    } finally {
      await stopStub(stub.server);
    }
  });

  await test('timeout returns a safe error (no retry loop)', async () => {
    const charts = tmpCharts();
    const stub = await startStub((req, res) => {
      setTimeout(() => {
        try { stubOk(res, GOOD_JSON); } catch {}
      }, 1500);
    });
    try {
      const env = { FREEBUFF_API_KEY: FAKE_KEY, FREEBUFF_API_BASE_URL: stub.baseUrl };
      const provider = getProviderConfig(env, {});
      provider.timeoutMs = 150;
      const t0 = Date.now();
      const result = await callFreebuff({ systemPrompt: 's', userPrompt: 'u', chartPaths: charts, provider, env });
      const dt = Date.now() - t0;
      assert.equal(result.ok, false);
      assert.match(result.error, /timed out/);
      assert.ok(dt < 1200, 'aborted promptly, took ' + dt + 'ms');
      assert.ok(!JSON.stringify(result).includes(FAKE_KEY));
    } finally {
      await stopStub(stub.server);
    }
  });

  await test('image rejection falls back to the next vision model; other errors do not loop', async () => {
    const charts = tmpCharts();
    const triedModels = [];
    const stub = await startStub((req, res, body) => {
      const j = JSON.parse(body);
      triedModels.push(j.model);
      const hasImage = j.messages[1].content.some((p) => p.type === 'image_url');
      if (j.model === 'openai/gpt-6-luna' && hasImage) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'model does not support image input' } }));
        return;
      }
      stubOk(res, GOOD_JSON, j.model);
    });
    try {
      const env = { FREEBUFF_API_KEY: FAKE_KEY, FREEBUFF_API_BASE_URL: stub.baseUrl };
      const provider = getProviderConfig(env, { freebuff_model: 'openai/gpt-6-luna' });
      const result = await callFreebuff({ systemPrompt: 's', userPrompt: 'u', chartPaths: charts, provider, env });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.models_tried.length, 2);
      assert.equal(triedModels.length, 2);
      assert.equal(result.model, 'anthropic/claude-haiku-5.5');
      assert.ok(triedModels[0] === 'openai/gpt-6-luna');

      triedModels.length = 0;
      const stub2 = await startStub((req, res, body) => {
        const j = JSON.parse(body);
        triedModels.push(j.model);
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
      });
      try {
        const env2 = { FREEBUFF_API_KEY: FAKE_KEY, FREEBUFF_API_BASE_URL: stub2.baseUrl };
        const r2 = await callFreebuff({ systemPrompt: 's', userPrompt: 'u', chartPaths: charts, provider, env: env2 });
        assert.equal(r2.ok, false);
        assert.equal(triedModels.length, 1, 'non-image error does not try other models');
        assert.match(r2.error, /HTTP 500/);
      } finally {
        await stopStub(stub2.server);
      }
    } finally {
      await stopStub(stub.server);
    }
  });

  console.log(`\n${passed} Freebuff provider tests passed.`);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
