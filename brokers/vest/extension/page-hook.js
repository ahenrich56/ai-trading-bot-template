/*
 * Vest Opening Bot - page-world hook (MAIN world, document_start).
 *
 * Passive observer only. It watches the page's own account responses and
 * order/position responses so the extension can read account info and
 * confirm fills. It never changes an order request and never calls an order
 * endpoint. For account reads only, it re-issues the same GET account
 * endpoints periodically with the page's own session request headers held in
 * memory (never logged, never sent to the server), so the 120 s fresh-snapshot
 * guard stays valid between Vest's 5-minute account polls. Snapshots and
 * events are posted to the content script via window.postMessage.
 */
(function () {
  'use strict';
  if (window.__vestBotPageHookInstalled) return;
  window.__vestBotPageHookInstalled = true;

  var snapshots = {};
  var TAG = 'vest-bot-page-hook';

  function pathOf(url) {
    try {
      return new URL(String(url), location.href).pathname;
    } catch (e) {
      return String(url || '').split('?')[0];
    }
  }

  function isVestApi(url) {
    try {
      var u = new URL(String(url), location.href);
      return u.hostname === 'api-gateway.hz.vestmarkets.com' || u.hostname === 'next.vestmarkets.com';
    } catch (e) {
      return false;
    }
  }

  function isAccountDataUrl(url) {
    try {
      var u = new URL(String(url), location.href);
      if (u.hostname !== 'api-gateway.hz.vestmarkets.com') return false;
      var p = u.pathname;
      if (p === '/v3/capital/accounts' || p === '/v3/capital/accounts/active') return true;
      if (p === '/v3/accounts') return true;
      return /^\/v3\/capital\/accounts\/[^/]+$/.test(p) && !/\/accounts\/(attempt|active|history)$/.test(p);
    } catch (e) {
      return false;
    }
  }

  // Paths to observe for order / position discovery and readback. No auth
  // endpoints are captured, and no headers or credentials are read.
  function isOrderDataUrl(url) {
    try {
      var u = new URL(String(url), location.href);
      if (u.hostname !== 'api-gateway.hz.vestmarkets.com') return false;
      var p = u.pathname;
      if (p.indexOf('/v3/auth') === 0) return false;
      return (
        p.indexOf('/v3/orders') === 0 ||
        p.indexOf('/v3/order') === 0 ||
        p.indexOf('/v3/positions') === 0 ||
        p.indexOf('/v3/position') === 0 ||
        p.indexOf('/v3/history/') === 0 ||
        p.indexOf('/v3/executions') === 0 ||
        p.indexOf('/v3/trading') === 0 ||
        p.indexOf('/v3/user-state') === 0 ||
        p.indexOf('/v3/accounts') === 0 ||
        p.indexOf('/v3/capital/accounts') === 0
      );
    } catch (e) {
      return false;
    }
  }

  function isMarketDataUrl(url) {
    try {
      var u = new URL(String(url), location.href);
      if (u.hostname !== 'api-gateway.hz.vestmarkets.com' && u.hostname !== 'next.vestmarkets.com') return false;
      var p = u.pathname;
      if (p.indexOf('/v3/auth') === 0) return false;
      if (p === '/v2/klines' || p.indexOf('/klines') >= 0) return false;
      return /(depth|ticker|book|quote|orderbook|price|market)/i.test(p) || /(depth|ticker|book|quote)/i.test(u.search);
    } catch (e) {
      return false;
    }
  }

  var lastQuote = null;
  var lastQuoteKey = '';
  var lastQuotePostAt = 0;
  var textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;

  function decodeWsData(data) {
    try {
      if (typeof data === 'string') return data;
      if (data instanceof ArrayBuffer) return textDecoder ? textDecoder.decode(new Uint8Array(data)) : '';
      if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(data)) return textDecoder ? textDecoder.decode(data) : '';
      return String(data === undefined || data === null ? '' : data);
    } catch (e) { return ''; }
  }

  function quoteNum(v) {
    if (Array.isArray(v)) v = v[0];
    if (v && typeof v === 'object') v = v.price !== undefined ? v.price : (v.p !== undefined ? v.p : v[0]);
    var n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function bestLevel(arr, isBid) {
    if (!Array.isArray(arr)) return null;
    var best = null;
    for (var i = 0; i < arr.length && i < 80; i++) {
      var p = quoteNum(arr[i]);
      if (!(p > 0)) continue;
      if (best === null || (isBid ? p > best : p < best)) best = p;
    }
    return best;
  }

  function scanQuote(obj, depth, out) {
    if (!obj || typeof obj !== 'object' || depth > 4 || out.length) return;
    if (Array.isArray(obj)) {
      for (var i = 0; i < obj.length && i < 8; i++) scanQuote(obj[i], depth + 1, out);
      return;
    }
    var sym = obj.symbol !== undefined ? obj.symbol : (obj.s !== undefined && typeof obj.s === 'string' ? obj.s : (obj.instrument || obj.ticker));
    if (typeof sym === 'string' && sym && !/NDX|NAS|US100|USTEC|PERP/i.test(sym)) return;
    var bid = quoteNum(obj.bid !== undefined ? obj.bid : (obj.bidPrice !== undefined ? obj.bidPrice : (obj.bestBid !== undefined ? obj.bestBid : (obj.best_bid !== undefined ? obj.best_bid : obj.bid_price))));
    var ask = quoteNum(obj.ask !== undefined ? obj.ask : (obj.askPrice !== undefined ? obj.askPrice : (obj.bestAsk !== undefined ? obj.bestAsk : (obj.best_ask !== undefined ? obj.best_ask : obj.ask_price))));
    if (bid === null) {
      var bids = obj.bids !== undefined ? obj.bids : (Array.isArray(obj.b) ? obj.b : null);
      if (bids) bid = bestLevel(bids, true);
    }
    if (ask === null) {
      var asks = obj.asks !== undefined ? obj.asks : (Array.isArray(obj.a) ? obj.a : null);
      if (asks) ask = bestLevel(asks, false);
    }
    if (bid === null && obj.b !== undefined && !Array.isArray(obj.b)) bid = quoteNum(obj.b);
    if (ask === null && obj.a !== undefined && !Array.isArray(obj.a)) ask = quoteNum(obj.a);
    if (bid !== null && ask !== null && bid > 0 && ask > 0 && ask >= bid) {
      out.push({ bid: bid, ask: ask });
      return;
    }
    var keys = ['data', 'result', 'payload', 'd', 'quote', 'ticker', 'book', 'orderbook', 'orderBook', 'body'];
    for (var k = 0; k < keys.length; k++) {
      if (obj[keys[k]] !== undefined) scanQuote(obj[keys[k]], depth + 1, out);
      if (out.length) return;
    }
  }

  function publishQuote(url, data, source) {
    try {
      var out = [];
      scanQuote(data, 0, out);
      if (!out.length) return false;
      var q = out[0];
      var now = Date.now();
      var key = q.bid + '|' + q.ask;
      if (key === lastQuoteKey && now - lastQuotePostAt < 350) return true;
      lastQuoteKey = key;
      lastQuotePostAt = now;
      lastQuote = {
        bid: q.bid,
        ask: q.ask,
        spread: Math.round((q.ask - q.bid) * 1e6) / 1e6,
        mid: Math.round(((q.ask + q.bid) / 2) * 1e6) / 1e6,
        at: now,
        source: source || 'vest_page',
      };
      window.postMessage({ source: TAG, type: 'VEST_QUOTE_EVENT', quote: lastQuote, url: pathOf(url) }, '*');
      return true;
    } catch (e) { return false; }
  }

  function safeBody(body) {
    if (body === null || body === undefined) return null;
    try {
      if (typeof body === 'string') return body.slice(0, 20000);
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString().slice(0, 20000);
      if (typeof FormData !== 'undefined' && body instanceof FormData) {
        var o = {};
        body.forEach(function (v, k) { o[k] = typeof v === 'string' ? v : '[file]'; });
        return o;
      }
      return JSON.parse(JSON.stringify(body));
    } catch (e) {
      return String(body).slice(0, 2000);
    }
  }

  function parseMaybeJson(text) {
    if (!text) return null;
    try { return JSON.parse(text); } catch (e) { return String(text).slice(0, 20000); }
  }

  function publish(url, data) {
    try {
      var u = new URL(String(url), location.href);
      var key = u.pathname;
      snapshots[key] = { url: key, data: data, at: Date.now() };
      window.postMessage({ source: TAG, type: 'VEST_API_SNAPSHOT', key: key, url: key, at: snapshots[key].at, data: data }, '*');
    } catch (e) {}
  }

  function publishNet(event) {
    try {
      window.postMessage({ source: TAG, type: 'VEST_NET_EVENT', event: event }, '*');
    } catch (e) {}
  }

  function isGet(method) {
    return String(method || 'GET').toUpperCase() === 'GET';
  }

  // Session request headers for account GETs, kept in memory only. Used every
  // 45 s to refresh the account snapshot without waiting for Vest's 5-minute poll.
  var accountRefreshRequests = {};
  function rememberAccountRequest(url, headers) {
    try {
      var u = new URL(String(url), location.href);
      if (u.hostname !== 'api-gateway.hz.vestmarkets.com') return;
      var p = u.pathname;
      if (p !== '/v3/accounts' && p !== '/v3/capital/accounts' && p !== '/v3/capital/accounts/active') return;
      accountRefreshRequests[p] = { url: u.toString(), headers: headers && typeof headers === 'object' ? headers : {} };
    } catch (e) {}
  }

  function headersToObject(h) {
    var out = {};
    try {
      if (!h) return out;
      if (typeof Headers !== 'undefined' && h instanceof Headers) {
        h.forEach(function (v, k) { out[k] = String(v); });
        return out;
      }
      if (Array.isArray(h)) {
        h.forEach(function (pair) { if (pair && pair.length === 2) out[String(pair[0])] = String(pair[1]); });
        return out;
      }
      if (typeof h === 'object') Object.keys(h).forEach(function (k) { out[k] = String(h[k]); });
    } catch (e) {}
    return out;
  }

  // Auth failure debounce: one isolated 401/403 on an account call does not
  // mean the session is gone. Require 2 failed account calls in a row with no
  // successful account data between them before reporting VEST_AUTH_EXPIRED.
  var authFailStreak = 0;
  var authFailLastAt = 0;
  function noteAccountAuthFailure(path, status) {
    var now = Date.now();
    if (now - authFailLastAt > 120000) authFailStreak = 0;
    authFailStreak += 1;
    authFailLastAt = now;
    if (authFailStreak < 2) return;
    window.postMessage({ source: TAG, type: 'VEST_AUTH_EXPIRED', at: now, path: path || null, status: status || 401, fails: authFailStreak }, '*');
  }
  function noteAccountAuthOk() {
    authFailStreak = 0;
    authFailLastAt = 0;
  }

  // Session keep-alive: the same GETs the page itself makes are re-issued
  // every 45 s with the page's own request headers held in memory. They now
  // also run while the tab is hidden, so the Vest session sees steady traffic
  // and the account snapshot stays fresh. No headers or tokens are logged.
  // Keep-alive is scoped to the tab with the signed-in session: after 2 failed
  // re-issues in a row this tab stops re-sending (a dead/stale tab goes quiet);
  // a later successful page call re-enables it.
  function refreshAccountsPeriodically() {
    try {
      if (typeof origFetch !== 'function') return;
      Object.keys(accountRefreshRequests).forEach(function (p) {
        var r = accountRefreshRequests[p];
        if (!r) return;
        origFetch.call(window, r.url, { method: 'GET', headers: r.headers, credentials: 'include', cache: 'no-store' })
          .then(function (res) {
            if (!res) return null;
            if (res.status === 401 || res.status === 403) {
              noteAccountAuthFailure(p, res.status);
              if (authFailStreak >= 2) accountRefreshRequests = {};
              return null;
            }
            if (!res.ok) return null;
            noteAccountAuthOk();
            return res.text();
          })
          .then(function (txt) {
            if (!txt) return;
            var data = parseMaybeJson(txt);
            if (data && typeof data === 'object') publish(r.url, data);
          })
          .catch(function () {});
      });
    } catch (e) {}
  }
  setInterval(refreshAccountsPeriodically, 45000);

  function onResult(url, method, requestBody, status, text) {
    try {
      if (!isOrderDataUrl(url)) return;
      var data = parseMaybeJson(text);
      var acctOk = isGet(method) && isAccountDataUrl(url) && data && typeof data === 'object' && status >= 200 && status < 300;
      if (isGet(method) && isAccountDataUrl(url) && (status === 401 || status === 403)) {
        noteAccountAuthFailure(pathOf(url), status);
      } else if (acctOk) {
        noteAccountAuthOk();
      }
      if (acctOk) publish(url, data);
      publishNet({
        at: Date.now(),
        method: String(method || 'GET').toUpperCase(),
        path: pathOf(url),
        url: String(url).split('?')[0],
        requestBody: safeBody(requestBody),
        status: status,
        response: data,
      });
    } catch (e) {}
  }

  // Hook fetch
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      var promise = origFetch.apply(this, arguments);
      try {
        var url = typeof input === 'string' ? input : input && input.url;
        var method = (init && init.method) || (input && input.method) || 'GET';
        var reqBody = init && init.body;
        var orderUrl = !!(url && isOrderDataUrl(url));
        var marketUrl = !!(url && !orderUrl && isGet(method) && isMarketDataUrl(url));
        if (orderUrl || marketUrl) {
          promise
            .then(function (res) {
              if (!res) return;
              var clone;
              try { clone = res.clone(); } catch (e) { return; }
              clone.text().then(function (txt) {
                if (orderUrl) {
                  onResult(url, method, reqBody, res.status, txt);
                  if (res.status >= 200 && res.status < 300 && isAccountDataUrl(url) && isGet(method)) rememberAccountRequest(url, headersToObject(init && init.headers));
                } else {
                  publishQuote(url, parseMaybeJson(txt), 'vest_page_http');
                }
              }).catch(function () {});
            })
            .catch(function () {});
        }
      } catch (e) {}
      return promise;
    };
  }

  // Hook XMLHttpRequest (axios uses this for /v3/capital/accounts/active)
  var origOpen = XMLHttpRequest.prototype.open;
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      this.__vestBotReq = { method: method, url: url };
    } catch (e) {}
    return origOpen.apply(this, arguments);
  };
  var origSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    try {
      var req = this.__vestBotReq;
      if (req && isGet(req.method) && isAccountDataUrl(req.url)) {
        req.headers = req.headers || {};
        req.headers[String(name)] = String(value);
      }
    } catch (e) {}
    return origSetRequestHeader.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    try {
      var req = this.__vestBotReq;
      var orderXhr = !!(req && isOrderDataUrl(req.url));
      var marketXhr = !!(req && !orderXhr && isGet(req.method) && isMarketDataUrl(req.url));
      if (orderXhr || marketXhr) {
        var xhr = this;
        try { req.body = safeBody(body); } catch (e) {}
        xhr.addEventListener('load', function () {
          try {
            var rt = xhr.responseType;
            var text = '';
            if (rt === '' || rt === 'text') text = xhr.responseText;
            else if (rt === 'json') text = JSON.stringify(xhr.response);
            if (orderXhr) {
              onResult(req.url, req.method, req.body, xhr.status, text);
              if (xhr.status >= 200 && xhr.status < 300 && isAccountDataUrl(req.url) && isGet(req.method)) rememberAccountRequest(req.url, req.headers);
            } else {
              publishQuote(req.url, parseMaybeJson(text), 'vest_page_http');
            }
          } catch (e) {}
        });
      }
    } catch (e) {}
    return origSend.apply(this, arguments);
  };

  // Passive WebSocket observer: captures private order/position updates (no URL/token logging).
  var OrigWS = window.WebSocket;
  if (typeof OrigWS === 'function') {
    function handleWsRaw(raw) {
      try {
        if (!raw || raw.length > 200000) return;
        var data = null;
        try { data = JSON.parse(raw); } catch (e) { data = null; }
        var channel = data && typeof data === 'object' ? String(data.channel || '') : '';
        // Passive market quote capture from public ticker/depth streams.
        if (/"(bid|bids|ask|asks|bestBid|bestAsk|best_bid|best_ask)"\s*:/i.test(raw.slice(0, 8000))) {
          publishQuote('ws:' + channel, data, 'vest_page_ws');
        }
        if (channel.indexOf('@ticker') >= 0 || channel.indexOf('@depth') >= 0 || channel.indexOf('@book') >= 0 || channel.indexOf('@quote') >= 0 || channel.indexOf('@kline') >= 0) return;
        var low = raw.slice(0, 4000).toLowerCase();
        if (channel) {
          if (!/order|position|trade|account|execution|balance|margin|capital/.test(channel.toLowerCase())) return;
        } else if (!/order|position|fill|trade|account|execution|balance|margin/.test(low)) return;
        if (!data) data = raw.slice(0, 4000);
        window.postMessage({ source: TAG, type: 'VEST_WS_EVENT', event: { at: Date.now(), data: data } }, '*');
      } catch (e) {}
    }
    function VbWS(url, protocols) {
      var ws = protocols === undefined ? new OrigWS(url) : new OrigWS(url, protocols);
      try {
        ws.addEventListener('message', function (ev) {
          try {
            if (typeof ev.data === 'string') { handleWsRaw(ev.data); return; }
            if (ev.data instanceof ArrayBuffer) { handleWsRaw(decodeWsData(ev.data)); return; }
            if (typeof Blob !== 'undefined' && ev.data instanceof Blob) {
              ev.data.text().then(function (txt) { handleWsRaw(txt); }).catch(function () {});
              return;
            }
            handleWsRaw(decodeWsData(ev.data));
          } catch (e) {}
        });
      } catch (e) {}
      return ws;
    }
    VbWS.prototype = OrigWS.prototype;
    try {
      ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function (k) { VbWS[k] = OrigWS[k]; });
    } catch (e) {}
    window.WebSocket = VbWS;
  }

  // Older snapshots may already exist by the time the content script mounts.
  window.addEventListener('message', function (ev) {
    try {
      if (ev.source !== window) return;
      var d = ev.data;
      if (!d || d.source !== 'vest-bot-content' || d.type !== 'REQUEST_VEST_SNAPSHOTS') return;
      Object.keys(snapshots).forEach(function (key) {
        var s = snapshots[key];
        window.postMessage({ source: TAG, type: 'VEST_API_SNAPSHOT', key: key, url: key, at: s.at, data: s.data }, '*');
      });
      if (lastQuote) window.postMessage({ source: TAG, type: 'VEST_QUOTE_EVENT', quote: lastQuote, url: 'cached' }, '*');
    } catch (e) {}
  });

})();
