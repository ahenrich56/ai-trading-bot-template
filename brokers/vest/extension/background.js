/*
 * Vest Opening Bot - Stage 2/3 service worker.
 *
 * The only outside request this worker can make is a GET to Vest's public
 * klines endpoint for NDX-USD-PERP (the same endpoint the Vest trade chart
 * calls). It also forwards explicit calls to the local Stage 2/3 server on
 * 127.0.0.1:5288 through a strict path allowlist. There is no order code,
 * no POST/PUT to Vest, and no credential handling here; orders happen only
 * through the signed-in Vest page's own ticket controls in content.js.
 */
'use strict';

const SERVER_BASE = 'http://127.0.0.1:5288';
const VEST_KLINES_URL = 'https://api-gateway.hz.vestmarkets.com/v2/klines';
const KLINE_INTERVALS = ['1m', '5m', '15m'];

// method + pathname pairs allowed on the local server (Stage 2/3).
const LOCAL_ALLOWLIST = [
  { method: 'GET', re: /^\/api\/(state|health|alerts|memory|scorecard|pending-alert)$/ },
  { method: 'PUT', re: /^\/api\/(accounts|settings|proofs)$/ },
  { method: 'POST', re: /^\/api\/(alerts|heartbeat|executions|dry-run|arming|page-switch)$/ },
  { method: 'POST', re: /^\/api\/engine\/(start|stop)$/ },
];

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return {
      ok: res.ok,
      status: res.status,
      data,
      error: res.ok ? undefined : (data && data.error) || `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err && err.name === 'AbortError' ? 'Request timed out' : String((err && err.message) || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return { ok: false, error: 'Bad message' };

  if (msg.type === 'klines') {
    const interval = KLINE_INTERVALS.includes(msg.interval) ? msg.interval : null;
    if (!interval) return { ok: false, error: 'Unsupported interval' };
    const limit = Math.min(1000, Math.max(1, parseInt(msg.limit, 10) || 500));
    const requestedSymbol = String(msg.symbol || '').trim().toUpperCase();
    const symbol = (requestedSymbol === 'BTC-PERP' || requestedSymbol === 'NDX-USD-PERP') ? requestedSymbol : 'NDX-USD-PERP';
    const url = `${VEST_KLINES_URL}?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`;
    // GET only. This is the same public klines endpoint the Vest chart uses.
    return fetchJson(url, { method: 'GET', cache: 'no-store' }, 12000);
  }

  if (msg.type === 'server') {
    const method = String(msg.method || 'GET').toUpperCase();
    const path = String(msg.path || '');
    const pathname = path.split('?')[0];
    const allowed = LOCAL_ALLOWLIST.some((entry) => entry.method === method && entry.re.test(pathname));
    if (!allowed) return { ok: false, error: 'Blocked by extension allowlist' };
    if (path.includes('?') && pathname !== '/api/alerts') {
      return { ok: false, error: 'Blocked by extension allowlist' };
    }
    if (pathname === '/api/alerts' && method !== 'GET') {
      // POST /api/alerts uses no query string; only GET may carry ?limit=.
      if (path.includes('?')) return { ok: false, error: 'Blocked by extension allowlist' };
    }
    const options = { method, cache: 'no-store', headers: {} };
    if (msg.body !== undefined && method !== 'GET') {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(msg.body);
    }
    return fetchJson(SERVER_BASE + path, options, 25000);
  }

  return { ok: false, error: 'Unknown message type' };
}

// Keep the Vest tab alive in the background: stop Chrome from discarding it.
// This is tab housekeeping only; no page content, credentials or storage are read.
function keepVestTabsAlive() {
  try {
    if (!chrome.tabs || typeof chrome.tabs.query !== 'function') return;
    chrome.tabs.query({ url: 'https://next.vestmarkets.com/*' }, (tabs) => {
      if (chrome.runtime && chrome.runtime.lastError) return;
      (tabs || []).forEach((tab) => {
        try {
          chrome.tabs.update(tab.id, { autoDiscardable: false }, () => { void chrome.runtime.lastError; });
        } catch (e) {}
      });
    });
  } catch (e) {}
}
if (chrome.tabs && chrome.tabs.onUpdated) chrome.tabs.onUpdated.addListener((tabId, info, tab) => { if (info && info.status === 'complete') keepVestTabsAlive(); });
if (chrome.tabs && chrome.tabs.onActivated) chrome.tabs.onActivated.addListener(() => keepVestTabsAlive());
if (chrome.runtime && chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(keepVestTabsAlive);
if (chrome.runtime && chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(keepVestTabsAlive);
keepVestTabsAlive();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg)
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
  return true;
});
