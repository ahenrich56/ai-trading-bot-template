/*
 * Vest Opening Bot - Stage 3 content script.
 *
 * Panel injected on https://next.vestmarkets.com/trade/NAS100-PERP.
 * Stage 1: account reader, candle alerts, chart PNGs, journal.
 * Stage 2: sends each alert to the local server for the model decision and
 * shows the model answer/outcome from the journal/scorecard.
 * Stage 3: guarded execution through THIS signed-in Vest page's own ticket
 * DOM (no API keys, no passwords, no invented endpoints). Every hard cap is
 * checked in code via VestBotRisk before any submit; the page itself sends
 * POST /v3/positions/open and page-hook captures the request/response.
 * Defaults to dry run / NOT ARMED; orders only when the server arming gate
 * is open and the panel is RUNNING on the target Funded Vest account (Account B).
 * Live orders come only from the server 5m loop live intent. Paper calls keep
 * recording. STOP/OFF and the drawdown floors disarm only; only a floor hit
 * flattens the bot-opened trade (Close own position, never Flatten All).
 */
(function () {
  'use strict';
  if (window.__vestBotContentScriptLoaded) return;
  window.__vestBotContentScriptLoaded = true;

  var Engine = globalThis.VestBotEngine;
  var Chart = globalThis.VestBotChart;
  var Risk = globalThis.VestBotRisk;
  function acctLabel(n) {
    var s = String(n === undefined || n === null ? "" : n);
    if (Risk && s === String(Risk.ACCOUNT_A_NUMBER)) return "A";
    if (Risk && s === String(Risk.ACCOUNT_NUMBER)) return "B";
    return s;
  }
  var ExecutorFactory = globalThis.VestBotExecutor;
  var NavGuard = globalThis.VestBotNavGuard;
  if (!Engine || !Chart || !Risk || !ExecutorFactory || !NavGuard) {
    console.error('[vest-bot] engine/chart/risk/executor/navguard module did not load');
    return;
  }
  function pageInstrumentFromPath(path) {
    var p = String(path || '').replace(/\/+$/, '').toUpperCase();
    if (p === '/TRADE/BTC-PERP') {
      return { id: 'btc', data_symbol: 'BTC-PERP', display_symbol: 'BTC-PERP', tick_size: 0.1, price_decimals: 1, taker_fee_rate: 0.0001, leverage: 50, contract_size: 1, point_value_per_lot: 1, round_step: 500, round_steps: [500, 1000] };
    }
    return { id: 'ndx', data_symbol: 'NDX-USD-PERP', display_symbol: 'NAS100-PERP', tick_size: 0.25, price_decimals: 2, taker_fee_rate: 0.000025, leverage: 50, contract_size: 1, point_value_per_lot: 1, round_step: 100, round_steps: [25, 50, 100] };
  }
  var PAGE_INSTRUMENT = pageInstrumentFromPath(location.pathname);
  function pageSymbolMatches(s) {
    var u = String(s || '').toUpperCase();
    if (!u) return true;
    if (PAGE_INSTRUMENT.id === 'btc') return u.indexOf('BTC') >= 0;
    return u.indexOf('NDX') >= 0 || u.indexOf('NAS') >= 0 || u.indexOf('US100') >= 0;
  }
  var EXEC = ExecutorFactory.create({ document: document, window: window, accountNumber: Risk.ACCOUNT_NUMBER, instrument: PAGE_INSTRUMENT });
  var EXEC_A = null;
  var ACCOUNT_IDS = { '1002': Risk.ACCOUNT_ID, '1001': Risk.ACCOUNT_A_ID };
  function execFor(accountNumber) {
    if (String(accountNumber) === Risk.ACCOUNT_A_NUMBER) {
      if (!EXEC_A) EXEC_A = ExecutorFactory.create({ document: document, window: window, accountNumber: Risk.ACCOUNT_A_NUMBER, instrument: PAGE_INSTRUMENT });
      return EXEC_A;
    }
    return EXEC;
  }

  var TARGET_PATH = PAGE_INSTRUMENT.id === 'btc' ? '/trade/BTC-PERP' : '/trade/NAS100-PERP';
  var TARGET_PATHS = ['/trade/NAS100-PERP', '/trade/BTC-PERP'];
  var SERVER_BASE = 'http://127.0.0.1:5288';
  var LOG_LIMIT = 30;
  var MAX_ACCOUNTS = 10;
  var POLL_MS = 2000;
  // Per-tab id for this Vest page load. Sent in the heartbeat so the server can
  // tell which Vest tab supplies fresh account data and ignore stale tabs.
  var TAB_SESSION_ID = 'vesttab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  var CHAT_DECISION_WAIT_MS = 80000;

  var state = {
    mounted: false,
    loopStarted: false,
    host: null,
    shadow: null,
    el: {},
    power: true,
    running: false,
    activeTab: 'accounts',
    collapsed: false,
    serverOnline: null,
    serverLoaded: false,
    localEdits: false,
    accounts: [],
    settings: { fvg_atr_multiple: 0.5, active_release_bars: 3, rearm_bars: 5 },
    logAlerts: [],
    pending: [],
    pendingAlert: null,
    decisionWaiters: {},
    apiSnapshots: {},
    netLog: [],
    wsLog: [],
    barsAll: [],
    closed1m: [],
    lastPrice: null,
    lastFeedAt: 0,
    quote: null,
    risk: null,
    feedError: null,
    polling: false,
    loopTimer: null,
    ticks: 0,
    runningState: null,
    engineState: Engine.createState(),
    lastProcessedBarT: null,
    closesEvaluated: 0,
    lastCloseNy: null,
    lastAlertAt: null,
    acctMessage: null,
    testBusy: false,
    saveTimer: null,
    toastTimer: null,
    // Stage 2/3
    stage: 3,
    runtime: null,
    modelStatus: null,
    arming: null,
    memory: null,
    scorecard: null,
    dryRun: true,
    paperMode: true,
    paper: null,
    armed: false,
    tradesToday: 0,
    serverDayStartEquity: 1000,
    stoppedForDay: false,
    flattenOnReconnect: false,
    openTrade: null,
    openTrades: {},
    liveIntent: null,
    realizedPnlUsd: 0,
    liveHalted: false,
    liveAccounts: {},
    liveA: null,
    armedA: false,
    simB: null,
    armedSimB: false,
    simBFloorNoted: false,
    lastTicketFailure: null,
    armedB: false,
    accountInfo: {},
    lastAcctAScanAt: 0,
    armingA: null,
    processedIntentIds: {},
    intentBusy: false,
    liveIntentGate: false,
    execBusy: false,
    manageBusy: false,
    manageReqBusy: false,
    processedManageReqIds: {},
    heartbeatBusy: false,
    alertPollBusy: false,
    processedDecisionKeys: {},
    executedAlertIds: {},
    dryRunLoggedKeys: {},
    lastHeartbeatAt: 0,
    lastAlertPollAt: 0,
    reconnectFlattenDone: false,
    breachSince: 0,
    breachTag: null,
    stopBusy: false,
    lastStatusNote: null,
    serverFailSince: 0,
    pendingExitBusy: false,
    lastPendingExitTryAt: 0,
    // Vest login watchdog (2026-12-22 09:03 PT): true while the Vest tab shows
    // Sign Up / Log In or the session returns 401/403 on account data. No
    // password, cookie or credential is read or stored by the bot.
    vestLoggedOut: false,
    vestLoggedOutReason: null,
    vestLoggedOutSince: 0,
    vestAuthExpiredAt: 0,
    lastFreshSnapshotAt: 0,
    branch: null,
  };

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------
  function $(id) {
    return state.shadow ? state.shadow.getElementById(id) : null;
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function round2(v) {
    return Math.round(v * 100) / 100;
  }

  function round4(v) {
    return Math.round(v * 10000) / 10000;
  }

  function parseNum(v) {
    if (v === null || v === undefined) return null;
    var s = String(v).replace(/[$,\s]/g, '').trim();
    if (s === '') return null;
    var n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  function fmtPrice(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    var pd = PAGE_INSTRUMENT.price_decimals === 1 ? 1 : 2;
    return Number(v).toLocaleString('en-US', { minimumFractionDigits: pd, maximumFractionDigits: pd === 1 ? 1 : 3 });
  }

  function fmtMoney(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    var n = Number(v);
    return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function newId(prefix) {
    return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function isTargetPath() {
    return TARGET_PATHS.indexOf(location.pathname.replace(/\/+$/, '')) >= 0;
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function showToast(text, kind) {
    var el = $('vb-toast');
    if (!el) return;
    el.textContent = text;
    el.className = 'vb-toast ' + (kind || '');
    el.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      el.hidden = true;
    }, 5500);
  }

  function bgSend(msg) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(msg, function (res) {
          var err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message || String(err) });
          else resolve(res || { ok: false, error: 'No response from extension background' });
        });
      } catch (e) {
        resolve({ ok: false, error: String((e && e.message) || e) });
      }
    });
  }

  function normalizeSettingsLite(s) {
    var n = Engine.normalizeSettings(s || {});
    return { fvg_atr_multiple: n.fvg_atr_multiple, active_release_bars: n.active_release_bars, rearm_bars: n.rearm_bars };
  }

  // ---------------------------------------------------------------------------
  // Vest klines (same public endpoint the chart page uses)
  // ---------------------------------------------------------------------------
  async function getKlines(interval) {
    var r = await bgSend({ type: 'klines', interval: interval, limit: 1000, symbol: PAGE_INSTRUMENT.data_symbol });
    if (!r || !r.ok) throw new Error((r && r.error) || 'Vest klines request failed');
    var raw = r.data && Array.isArray(r.data.data) ? r.data.data : Array.isArray(r.data) ? r.data : [];
    var bars = [];
    for (var i = 0; i < raw.length; i++) {
      var row = raw[i];
      var b = {
        t: Number(row[0]),
        o: Number(row[1]),
        h: Number(row[2]),
        l: Number(row[3]),
        c: Number(row[4]),
        v: Number(row[5]),
      };
      if (Number.isFinite(b.t) && Number.isFinite(b.o) && Number.isFinite(b.h) && Number.isFinite(b.l) && Number.isFinite(b.c)) bars.push(b);
    }
    bars.sort(function (x, y) {
      return x.t - y.t;
    });
    if (!bars.length) throw new Error('Vest klines returned no rows');
    return bars;
  }

  async function fetchClosedForTf(tf, tfMs, alertCloseMs, count) {
    var lastErr = null;
    for (var attempt = 0; attempt < 2; attempt++) {
      try {
        var all = await getKlines(tf);
        var closed = all
          .slice(0, -1)
          .filter(function (b) {
            return b.t + tfMs <= alertCloseMs + 1;
          });
        if (closed.length) return closed.slice(-count);
        lastErr = new Error('no closed ' + tf + ' bars at or before the alert candle');
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('could not fetch ' + tf + ' bars');
  }

  // ---------------------------------------------------------------------------
  // Account reading (Vest page DOM + captured /v3/capital/accounts responses)
  // ---------------------------------------------------------------------------
  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    var cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function normText(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  }

  function parseMoneyText(text) {
    var m = String(text || '').match(/-?\$?\s*\d[\d,]*(?:\.\d+)?\s*[KMB]?/i);
    if (!m) return null;
    var s = m[0].replace(/[$,\s]/g, '').toUpperCase();
    var mult = 1;
    if (s.slice(-1) === 'K') { mult = 1000; s = s.slice(0, -1); }
    else if (s.slice(-1) === 'M') { mult = 1000000; s = s.slice(0, -1); }
    else if (s.slice(-1) === 'B') { mult = 1000000000; s = s.slice(0, -1); }
    var n = Number(s);
    return Number.isFinite(n) ? n * mult : null;
  }

  function toNum(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    var s = String(v).replace(/[$,\s]/g, '');
    if (s === '') return null;
    var n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  function typeFromRaw(raw) {
    var t = String(raw.account_type || raw.type || raw.kind || raw.plan_product_type || '').toLowerCase();
    if (t.indexOf('eval') >= 0) return 'Eval';
    if (t.indexOf('fund') >= 0) return 'Funded';
    if (t.indexOf('demo') >= 0) return 'Demo';
    if (t === 'default' || t === 'primary') return 'Other';
    if (Number(raw.stage) === 1) return 'Eval';
    if (Number(raw.stage) === 2) return 'Funded';
    var p = String(raw.plan_product_type || '').toLowerCase();
    if (p.indexOf('eval') >= 0) return 'Eval';
    if (p.indexOf('fund') >= 0) return 'Funded';
    return 'Unknown';
  }

  function statusFromRaw(raw) {
    var s = raw.status;
    if (s === null || s === undefined) return null;
    var map = {
      '1': 'created',
      '2': 'active',
      '3': 'target reached',
      '4': 'blown (max drawdown)',
      '5': 'blown (daily loss)',
      '6': 'claimed',
      '7': 'expired',
    };
    var key = String(s).trim().toLowerCase();
    if (map[key]) return map[key];
    return String(s).replace(/_/g, ' ').slice(0, 60);
  }

  function accountNumberFromRaw(raw) {
    var explicit = raw.number != null ? raw.number : raw.account_number != null ? raw.account_number : raw.accountNumber != null ? raw.accountNumber : raw.login != null ? raw.login : raw.account_no != null ? raw.account_no : null;
    if (explicit !== null && explicit !== undefined && String(explicit).trim() !== '') return String(explicit).trim();
    if (raw.attempt_index !== undefined && raw.attempt_index !== null && Number.isFinite(Number(raw.attempt_index)) && Number(raw.attempt_index) >= 0) {
      var idx = Number(raw.attempt_index);
      return (idx < 9 ? '0' : '') + (idx + 1);
    }
    if (raw.id !== null && raw.id !== undefined && String(raw.id).trim() !== '') return String(raw.id).trim();
    if (raw.account_id !== null && raw.account_id !== undefined && String(raw.account_id).trim() !== '') return String(raw.account_id).trim();
    if (raw.accountId !== null && raw.accountId !== undefined && String(raw.accountId).trim() !== '') return String(raw.accountId).trim();
    return null;
  }

  function applyDerivedFields(acc) {
    if (!acc) return acc;
    if (acc.made == null && acc.balance != null && acc.startingBalance != null) acc.made = round2(acc.balance - acc.startingBalance);
    if (acc.left == null && acc.target != null && acc.balance != null) acc.left = round2(acc.target - acc.balance);
    return acc;
  }

  function normalizeRawAccount(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var numId = accountNumberFromRaw(raw);
    if (numId === null) return null;
    var accountish = 'account_type' in raw || 'target_equity' in raw || 'initial_capital' in raw || 'starting_balance' in raw || 'kind' in raw || 'plan_product_type' in raw || 'status' in raw || 'equity' in raw || 'balance' in raw;
    if (!accountish) return null;
    var type = typeFromRaw(raw);
    var rawTarget = toNum(raw.target_equity != null ? raw.target_equity : raw.target_balance != null ? raw.target_balance : raw.targetBalance != null ? raw.targetBalance : raw.target != null ? raw.target : raw.profit_target);
    var stageTarget = null;
    if (Array.isArray(raw.stages) && raw.stages.length && raw.stages[0] && typeof raw.stages[0] === 'object') {
      stageTarget = toNum(raw.stages[0].profit_target);
    }
    // Funded accounts have no profit target. Vest sets target_equity equal to
    // the starting capital for them and leaves stages[0].profit_target empty.
    var target = type === 'Funded' ? stageTarget : rawTarget;
    var starting = toNum(raw.initial_capital != null ? raw.initial_capital : raw.starting_balance != null ? raw.starting_balance : raw.startingBalance != null ? raw.startingBalance : raw.account_size);
    var balance = toNum(raw.balance != null ? raw.balance : raw.account_value != null ? raw.account_value : raw.accountValue != null ? raw.accountValue : raw.equity != null ? raw.equity : raw.final_balance != null ? raw.final_balance : raw.final_equity);
    var made = toNum(raw.made != null ? raw.made : raw.profit != null ? raw.profit : raw.total_profit != null ? raw.total_profit : raw.pnl);
    var left = toNum(raw.left != null ? raw.left : raw.left_to_target != null ? raw.left_to_target : raw.leftToTarget != null ? raw.leftToTarget : raw.distance_to_target != null ? raw.distance_to_target : raw.remaining_to_target);
    var tradeable = toNum(raw.tradeable != null ? raw.tradeable : raw.trading_power != null ? raw.trading_power : raw.tradingPower != null ? raw.tradingPower : raw.available_margin != null ? raw.available_margin : raw.availableMargin != null ? raw.availableMargin : raw.buying_power != null ? raw.buying_power : raw.available);
    var acc = {
      number: String(numId).trim(),
      type: type,
      target: target,
      pricePaid: toNum(raw.price_paid != null ? raw.price_paid : raw.pricePaid),
      balance: balance,
      left: left,
      made: made,
      tradeable: tradeable,
      startingBalance: starting,
      status: statusFromRaw(raw),
      source: 'vest',
      readAt: new Date().toISOString(),
    };
    return applyDerivedFields(acc);
  }

  function extractRawAccounts(data) {
    var out = [];
    function addArr(arr) {
      if (!Array.isArray(arr)) return;
      for (var i = 0; i < arr.length; i++) if (arr[i] && typeof arr[i] === 'object') out.push(arr[i]);
    }
    if (Array.isArray(data)) addArr(data);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      addArr(data.accounts);
      if (data.data && typeof data.data === 'object') addArr(data.data.accounts);
      if (data.account && typeof data.account === 'object') out.push(data.account);
      if (data.data && typeof data.data === 'object' && data.data.account && typeof data.data.account === 'object') out.push(data.data.account);
    }
    return out;
  }

  function balancesFromSnapshots() {
    var map = {};
    var keys = Object.keys(state.apiSnapshots);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] !== '/v3/accounts') continue;
      var d = state.apiSnapshots[keys[i]].data;
      var arr = d && Array.isArray(d.accounts) ? d.accounts : [];
      for (var j = 0; j < arr.length; j++) {
        var a = arr[j];
        if (!a || a.account_id === null || a.account_id === undefined || a.active === false) continue;
        var amt = toNum(a.amount);
        if (amt === null) continue;
        map[String(a.account_id).toLowerCase()] = {
          balance: amt,
          accountType: a.account_type,
          updatedAt: a.updated_at || null,
          balanceVersion: a.balance_version || null,
          snapshotAt: state.apiSnapshots[keys[i]].at,
        };
      }
    }
    return map;
  }

  function accountsFromSnapshots() {
    var balances = balancesFromSnapshots();
    var snaps = Object.keys(state.apiSnapshots)
      .filter(function (k) {
        return k.indexOf('/v3/capital/accounts') === 0;
      })
      .map(function (k) {
        return state.apiSnapshots[k];
      })
      .sort(function (a, b) {
        return a.at - b.at;
      });
    var map = {};
    var order = [];
    for (var i = 0; i < snaps.length; i++) {
      var raws = extractRawAccounts(snaps[i].data);
      for (var j = 0; j < raws.length; j++) {
        var raw = raws[j];
        var acc = normalizeRawAccount(raw);
        if (!acc) continue;
        var rawId = raw.id != null ? raw.id : raw.account_id != null ? raw.account_id : raw.accountId;
        var b = rawId != null ? balances[String(rawId).toLowerCase()] : null;
        if (b && acc.balance === null) acc.balance = b.balance;
        applyDerivedFields(acc);
        var key = acc.number.toLowerCase();
        if (!(key in map)) order.push(key);
        map[key] = acc;
      }
    }
    return order.map(function (k) {
      return map[k];
    });
  }

  function detectSignedOut() {
    var els = document.querySelectorAll('button, a');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!isVisible(el)) continue;
      var r = el.getBoundingClientRect();
      if (r.top > 260 || r.bottom < 0) continue;
      var t = normText(el.innerText || el.textContent).toLowerCase();
      if (t === 'log in' || t === 'sign up' || t === 'sign in') return true;
    }
    return false;
  }

  function readDomSnapshot() {
    var labelList = ['Account Value', 'Available Margin', 'Trading Power', 'Buying Power', 'Account Balance', 'Equity', 'Profit Target', 'Evaluation Goal', 'Left to target', 'Total Profit', 'Account Profit', 'Value'];
    var found = {};
    var els = document.querySelectorAll('div, span, p, dt, dd, th, td, label, small, strong, b');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!isVisible(el)) continue;
      var own = normText(el.innerText || el.textContent);
      if (!own || own.length > 40) continue;
      var clean = own.replace(/:$/, '').trim().toLowerCase();
      var label = null;
      for (var l = 0; l < labelList.length; l++) {
        if (labelList[l].toLowerCase() === clean) {
          label = labelList[l];
          break;
        }
      }
      // Header-only fields used for the Account A floor check.
      if (!label) {
        if (/^(unr\.?\s*(pnl|p&l)|unrealized\s*(pnl|p&l))$/.test(clean)) label = 'Unr. PnL';
        else if (/^in\s*positions$/.test(clean)) label = 'In Positions';
      }
      if (!label || found[label] !== undefined) continue;
      if (label === 'Value' || label === 'Unr. PnL' || label === 'In Positions') {
        var rv = el.getBoundingClientRect();
        if (rv.top > 260) continue;
      }
      var val = null;
      var sib = el.nextElementSibling;
      if (sib && isVisible(sib)) val = parseMoneyText(normText(sib.innerText));
      if (val === null && el.parentElement) {
        var parentText = normText(el.parentElement.innerText);
        var idx = parentText.toLowerCase().indexOf(label.toLowerCase());
        if (idx >= 0) val = parseMoneyText(parentText.slice(idx + label.length));
      }
      if (val !== null) found[label] = val;
    }

    var accountNumber = null;
    var topEls = document.querySelectorAll('button, a, [role="button"], header *, nav *');
    for (var t = 0; t < topEls.length; t++) {
      var te = topEls[t];
      if (!isVisible(te)) continue;
      var rect = te.getBoundingClientRect();
      if (rect.top > 260) continue;
      var txt = normText(te.innerText || te.textContent);
      if (!txt || txt.length > 90) continue;
      var m = txt.match(/(?:#|account\s*#?\s*|acct\s*#?\s*)(\d{1,6})/i);
      if (m) {
        accountNumber = m[1];
        break;
      }
    }

    function firstOf() {
      for (var a = 0; a < arguments.length; a++) {
        var v = arguments[a];
        if (v !== undefined && v !== null) return v;
      }
      return null;
    }

    return {
      accountValue: firstOf(found['Account Value'], found['Account Balance'], found['Equity'], found['Value']),
      tradingPower: firstOf(found['Trading Power'], found['Buying Power']),
      availableMargin: firstOf(found['Available Margin']),
      unrealizedPnl: firstOf(found['Unr. PnL']),
      inPositions: firstOf(found['In Positions']),
      target: firstOf(found['Profit Target'], found['Evaluation Goal']),
      left: firstOf(found['Left to target']),
      profit: firstOf(found['Total Profit'], found['Account Profit']),
      accountNumber: accountNumber,
    };
  }

  function mergeVestAccounts(rows) {
    var out = state.accounts.slice();
    var added = 0;
    var updated = 0;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var key = String(row.number || '').trim().toLowerCase();
      var idx = -1;
      if (key) {
        for (var j = 0; j < out.length; j++) {
          if (String(out[j].number || '').trim().toLowerCase() === key) {
            idx = j;
            break;
          }
        }
      }
      if (idx >= 0) {
        var old = out[idx];
        var merged = {};
        var k;
        for (k in row) if (Object.prototype.hasOwnProperty.call(row, k)) merged[k] = row[k];
        merged.id = old.id;
        merged.pricePaid = old.pricePaid != null ? old.pricePaid : row.pricePaid != null ? row.pricePaid : null;
        merged.target = row.target != null ? row.target : old.target != null ? old.target : null;
        merged.type = row.type && row.type !== 'Unknown' ? row.type : old.type || 'Unknown';
        merged.source = 'vest';
        merged.readAt = row.readAt || new Date().toISOString();
        out[idx] = merged;
        updated++;
      } else {
        var copy = {};
        var kk;
        for (kk in row) if (Object.prototype.hasOwnProperty.call(row, kk)) copy[kk] = row[kk];
        copy.id = newId('acc');
        copy.pricePaid = row.pricePaid != null ? row.pricePaid : null;
        out.push(copy);
        added++;
      }
    }
    var truncated = out.length > MAX_ACCOUNTS;
    return { accounts: out.slice(0, MAX_ACCOUNTS), added: added, updated: updated, truncated: truncated };
  }

  async function readFromVest() {
    if (detectSignedOut()) {
      state.acctMessage = {
        kind: 'warn',
        text: 'Not signed in on this page. No Vest account info is visible. Sign in to Vest in this browser (same profile), then click Read from Vest again.',
      };
      renderAccounts();
      return;
    }

    var apiRows = accountsFromSnapshots();
    var dom = readDomSnapshot();
    var rows = apiRows;
    var domUsed = false;
    var notes = [];

    if (!rows.length && dom.accountNumber) {
      rows = [
        {
          number: dom.accountNumber,
          type: 'Unknown',
          target: dom.target,
          pricePaid: null,
          balance: dom.accountValue,
          left: dom.left,
          made: dom.profit,
          tradeable: dom.tradingPower !== null ? dom.tradingPower : dom.availableMargin,
          startingBalance: null,
          status: null,
          source: 'vest',
          readAt: new Date().toISOString(),
        },
      ];
      notes.push('account number read from the page header');
    }

    if (!rows.length) {
      var hasValues = dom.accountValue !== null || dom.tradingPower !== null;
      state.acctMessage = {
        kind: 'warn',
        text: hasValues
          ? 'The page shows account values, but no account number was found. Open the account selector on Vest or add the account by hand.'
          : 'No Vest account info found on this page yet. Make sure you are signed in, an account is selected, and the trade page has finished loading. Then click Read from Vest again.',
      };
      renderAccounts();
      return;
    }

    // Attach labeled page values (Balance / Tradeable / etc.) only when the
    // account they belong to is unambiguous.
    var domBalance = dom.accountValue;
    var domTrade = dom.tradingPower !== null ? dom.tradingPower : dom.availableMargin;
    if (domBalance !== null || domTrade !== null || dom.target !== null || dom.left !== null || dom.profit !== null) {
      var targetIdx = -1;
      if (rows.length === 1) targetIdx = 0;
      else if (dom.accountNumber) {
        for (var i = 0; i < rows.length; i++) {
          if (String(rows[i].number) === String(dom.accountNumber)) {
            targetIdx = i;
            break;
          }
        }
      }
      if (targetIdx >= 0) {
        var r = rows[targetIdx];
        if (r.balance === null && domBalance !== null) {
          r.balance = domBalance;
          domUsed = true;
        }
        if (r.tradeable === null && domTrade !== null) {
          r.tradeable = domTrade;
          domUsed = true;
        }
        if (r.target === null && dom.target !== null) r.target = dom.target;
        if (r.left === null && dom.left !== null) r.left = dom.left;
        if (r.made === null && dom.profit !== null) r.made = dom.profit;
      } else if (rows.length > 1) {
        notes.push('page totals not assigned because ' + rows.length + ' accounts were found and none matched the selected account number');
      }
    }

    var nowIso = new Date().toISOString();
    rows = rows.map(function (x) {
      var c = {};
      for (var k in x) if (Object.prototype.hasOwnProperty.call(x, k)) c[k] = x[k];
      c.readAt = nowIso;
      return c;
    });

    var res = mergeVestAccounts(rows);
    state.accounts = res.accounts;
    state.localEdits = true;
    state.acctMessage = {
      kind: 'ok',
      text:
        'Read ' + rows.length + ' account(s) from Vest (' + res.added + ' added, ' + res.updated + ' updated)' +
        (domUsed ? '; values not in the API taken from page labels' : '') +
        (notes.length ? '. ' + notes.join('; ') : '') +
        '.' +
        (res.truncated ? ' Only the first ' + MAX_ACCOUNTS + ' accounts are kept.' : ''),
    };
    renderAccounts();
    await saveAccountsNow();
  }

  // ---------------------------------------------------------------------------
  // Server persistence (local journal server on 127.0.0.1:5288)
  // ---------------------------------------------------------------------------
  function accountPayload(a) {
    return {
      id: a.id,
      number: a.number || '',
      type: a.type || 'Eval',
      target: a.target !== undefined ? a.target : null,
      pricePaid: a.pricePaid !== undefined ? a.pricePaid : null,
      balance: a.balance !== undefined ? a.balance : null,
      left: a.left !== undefined ? a.left : null,
      made: a.made !== undefined ? a.made : null,
      tradeable: a.tradeable !== undefined ? a.tradeable : null,
      startingBalance: a.startingBalance !== undefined ? a.startingBalance : null,
      status: a.status || null,
      source: a.source || 'manual',
      readAt: a.readAt || null,
    };
  }

  async function saveAccountsNow() {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
    if (!state.accounts.length) {
      // Still send the empty list so a removal persists on disk.
    }
    var payload = { accounts: state.accounts.map(accountPayload) };
    var r = await bgSend({ type: 'server', method: 'PUT', path: '/api/accounts', body: payload });
    if (r && r.ok && r.data && r.data.ok) {
      state.serverOnline = true;
      state.serverLoaded = true;
      state.localEdits = false;
      if (Array.isArray(r.data.accounts)) state.accounts = r.data.accounts;
      renderAccounts();
      renderFooter();
      renderHeader();
    } else {
      state.serverOnline = false;
      renderFooter();
      showToast('Accounts not saved: local server offline. Run: node server.mjs', 'err');
    }
  }

  function queueSaveAccounts() {
    state.localEdits = true;
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(function () {
      saveAccountsNow();
    }, 250);
  }

  function syncSettingsInputs() {
    var fvg = $('vb-set-fvg');
    var rel = $('vb-set-release');
    var rea = $('vb-set-rearm');
    if (fvg) fvg.value = state.settings.fvg_atr_multiple;
    if (rel) rel.value = state.settings.active_release_bars;
    if (rea) rea.value = state.settings.rearm_bars;
  }

  async function saveSettingsFromInputs() {
    var fvgEl = $('vb-set-fvg');
    var relEl = $('vb-set-release');
    var reaEl = $('vb-set-rearm');
    var s = normalizeSettingsLite({
      fvg_atr_multiple: fvgEl ? fvgEl.value : state.settings.fvg_atr_multiple,
      active_release_bars: relEl ? relEl.value : state.settings.active_release_bars,
      rearm_bars: reaEl ? reaEl.value : state.settings.rearm_bars,
    });
    state.settings = s;
    state.localEdits = true;
    syncSettingsInputs();
    var r = await bgSend({ type: 'server', method: 'PUT', path: '/api/settings', body: s });
    if (r && r.ok && r.data && r.data.ok) {
      state.serverOnline = true;
      state.serverLoaded = true;
      state.localEdits = false;
      if (r.data.settings) state.settings = normalizeSettingsLite(r.data.settings);
      syncSettingsInputs();
      renderFooter();
      showToast('Settings saved.', 'ok');
    } else {
      state.serverOnline = false;
      renderFooter();
      showToast('Settings not saved: local server offline.', 'err');
    }
  }

  function toUiAlert(entry) {
    if (!entry) return null;
    return {
      id: entry.id,
      kind: entry.kind || null,
      test: entry.test === true,
      saved: !!entry.saved_at || entry.saved === true,
      created_at_ny: entry.created_at_ny || entry.created_at || '',
      level_label: entry.level_label || entry.level_type || 'alert',
      level_type: entry.level_type || '',
      level_price: entry.level_price !== undefined ? entry.level_price : null,
      zone: entry.zone || null,
      direction_hint: entry.direction_hint || entry.direction || '',
      price: entry.price !== undefined ? entry.price : entry.close_price,
      close_price: entry.close_price !== undefined ? entry.close_price : entry.price,
      candle: entry.candle || null,
      atr_14: entry.atr_14 !== undefined ? entry.atr_14 : null,
      charts: entry.charts || null,
      decision: entry.decision !== undefined ? entry.decision : null,
      outcome: entry.outcome !== undefined ? entry.outcome : null,
      execution: entry.execution !== undefined ? entry.execution : null,
      dry_run: entry.dry_run !== undefined ? entry.dry_run : null,
      test_note: entry.test_note || null,
    };
  }

  async function loadStateFromServer(showError) {
    var r = await bgSend({ type: 'server', method: 'GET', path: '/api/state' });
    if (r && r.ok && r.data && r.data.ok) {
      state.serverOnline = true;
      state.serverLoaded = true;
      if (!state.localEdits) {
        state.accounts = (r.data.accounts || []).map(function (a) {
          var c = {};
          for (var k in a) if (Object.prototype.hasOwnProperty.call(a, k)) c[k] = a[k];
          return c;
        });
        state.settings = normalizeSettingsLite(r.data.settings || {});
      }
      state.logAlerts = (r.data.alerts || []).slice(0, LOG_LIMIT).map(toUiAlert);
      state.stage = 3;
      if (r.data.model_status) state.modelStatus = r.data.model_status;
      state.pendingAlert = r.data.pending_alert || null;
      if (r.data.arming_requirements) state.arming = r.data.arming_requirements;
      if (r.data.arming_requirements_A) state.armingA = r.data.arming_requirements_A;
      if (r.data.live_accounts && typeof r.data.live_accounts === 'object') {
        state.liveAccounts = r.data.live_accounts;
        if (r.data.live_accounts['1002'] && r.data.live_accounts['1002'].account) state.accountInfo['1002'] = r.data.live_accounts['1002'].account;
        if (r.data.live_accounts['1001']) state.liveA = r.data.live_accounts['1001'];
        state.armedA = !!(state.liveA && state.liveA.armed === true);
      }
      if (r.data.memory) state.memory = r.data.memory;
      if (r.data.scorecard) state.scorecard = r.data.scorecard;
      if (r.data.paper) state.paper = r.data.paper;
      if (r.data.risk) state.risk = r.data.risk;
      if (r.data.runtime) applyRuntime(r.data.runtime);
      if (r.data.simB && typeof r.data.simB === 'object') {
        state.simB = r.data.simB;
        state.armedSimB = r.data.simB.enabled === true && r.data.simB.armed === true && r.data.simB.floor_hit !== true;
      }
      if (r.data.vest_logged_out === true) {
        state.vestLoggedOut = true;
        state.vestLoggedOutReason = r.data.vest_logged_out_reason || 'Vest page is logged out';
      } else if (r.data.vest_logged_out === false) {
        state.vestLoggedOut = false;
        state.vestLoggedOutReason = null;
      }
      renderAll();
    } else {
      state.serverOnline = false;
      renderFooter();
      if (showError) showToast('Local server offline. Start it with: node server.mjs', 'err');
    }
  }

  async function pingHealth() {
    var r = await bgSend({ type: 'server', method: 'GET', path: '/api/health' });
    var online = !!(r && r.ok && r.data && r.data.ok);
    var was = state.serverOnline;
    state.serverOnline = online;
    if (online && !state.serverLoaded && !state.localEdits) {
      await loadStateFromServer(false);
    } else {
      renderFooter();
      if (online && was !== true) showToast('Local server online.', 'ok');
    }
  }

  async function refreshAlerts() {
    var r = await bgSend({ type: 'server', method: 'GET', path: '/api/alerts?limit=' + LOG_LIMIT });
    if (r && r.ok && r.data && r.data.ok) {
      state.serverOnline = true;
      state.serverLoaded = true;
      state.logAlerts = (r.data.alerts || []).slice(0, LOG_LIMIT).map(toUiAlert);
      renderLog();
      renderHeader();
      renderFooter();
      showToast('Alert log refreshed.', 'ok');
    } else {
      state.serverOnline = false;
      renderFooter();
      showToast('Cannot refresh log: local server offline.', 'err');
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 2/3: runtime, heartbeat, decisions, readback, guarded execution
  // ---------------------------------------------------------------------------
  function getOpenTrade(accountNumber) {
    if (String(accountNumber) === Risk.ACCOUNT_A_NUMBER) return state.openTrades['1001'] || null;
    return state.openTrade;
  }

  function setOpenTrade(accountNumber, t) {
    if (String(accountNumber) === Risk.ACCOUNT_A_NUMBER) {
      if (t) state.openTrades['1001'] = t; else delete state.openTrades['1001'];
      return t;
    }
    state.openTrade = t || null;
    return t;
  }

  function hasAnyOpenTrade() {
    return !!state.openTrade || !!state.openTrades['1001'];
  }

  function accountNumberFromExec(accountNumber) {
    var ex = execFor(accountNumber);
    if (ex && typeof ex.getSelectedAccountNumber === 'function') {
      try { return ex.getSelectedAccountNumber(); } catch (e) { return null; }
    }
    return null;
  }

  function isAccountSelected(accountNumber) {
    var acct = String(accountNumber || Risk.ACCOUNT_NUMBER);
    var ex = execFor(acct);
    var selNum = accountNumberFromExec(acct);
    if (selNum !== null && selNum !== undefined && selNum !== '') return String(selNum) === acct;
    try { return ex.isTargetAccountSelected() === true; } catch (e) { return false; }
  }

  async function ensureAccountSelected(accountNumber) {
    var acct = String(accountNumber || Risk.ACCOUNT_NUMBER);
    var ex = execFor(acct);
    if (isAccountSelected(acct)) return { ok: true, already: true, account: acct };
    if (ex && typeof ex.selectAccount === 'function') {
      try {
        var r = await ex.selectAccount();
        if (r && r.ok) return r;
        if (!isAccountSelected(acct)) return { ok: false, error: (r && r.error) || ('Account ' + acctLabel(acct) + ' could not be selected') };
        return { ok: true, account: acct };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }
    return isAccountSelected(acct) ? { ok: true, account: acct } : { ok: false, error: 'account selector unavailable for Account ' + acctLabel(acct) };
  }

  function applyRuntime(rt) {
    if (!rt || typeof rt !== 'object') return;
    var wasArmed = state.armed;
    state.runtime = rt;
    state.armed = rt.armed === true && rt.paper_mode === false;
    state.armedB = state.armed;
    if (rt.simB && typeof rt.simB === 'object') {
      var wasSimB = state.armedSimB;
      state.simB = Object.assign({}, state.simB && typeof state.simB === 'object' ? state.simB : {}, rt.simB);
      state.armedSimB = rt.simB.enabled === true && rt.simB.armed === true && rt.simB.floor_hit !== true;
      if (!wasSimB && state.armedSimB) {
        var srBa = rt.simB.risk_room || {};
        showToast('ARMED sim route on Account B' + ' — paper takes become real Vest tickets on Account B' + ' only · floor $' + Number(srBa.hard_floor_usd || Risk.SIMB_FLOOR_USD).toFixed(2) + (srBa.room_usd !== null && srBa.room_usd !== undefined ? ' · room $' + Number(srBa.room_usd).toFixed(2) : ''), 'ok');
      }
      if (rt.simB.floor_hit === true && rt.simB.armed !== true && !wasSimB && state.simBFloorNoted !== true) {
        state.simBFloorNoted = true;
        showToast('SIM B FLOOR HIT: ' + String(rt.simB.floor_hit_reason || ('equity at/below floor $' + Risk.SIMB_FLOOR_USD.toFixed(2))) + ' — sim route disarmed, no auto re-arm; only the bot sim trade is flattened', 'err');
      }
      // Sim B trade management (milestones +0.5R / +1R): sync the journal id
      // of the local sim trade and act on a server simB manage request
      // (close own position at market / tighten the Vest stop).
      var simOtR = rt.simB.open_trade && typeof rt.simB.open_trade === 'object' ? rt.simB.open_trade : null;
      var simLocR = getOpenTrade('1002');
      if (simLocR && simOtR && simOtR.journal_id && !simLocR.journal_id) simLocR.journal_id = simOtR.journal_id;
      if (rt.simB.manage_request && !state.manageReqBusy) {
        handleSimBManageRequest(rt.simB.manage_request).catch(function () {});
      }
    }
    if (rt.live_accounts && typeof rt.live_accounts === 'object') {
      state.liveAccounts = rt.live_accounts;
      var lB = rt.live_accounts['1002'];
      if (lB && typeof lB === 'object') state.armedB = lB.armed === true;
      var lA = rt.live_accounts['1001'];
      if (lA && typeof lA === 'object') {
        var wasA = state.armedA;
        state.liveA = Object.assign({}, state.liveA && typeof state.liveA === 'object' ? state.liveA : {}, lA);
        state.armedA = lA.armed === true;
        if (!wasA && state.armedA && lA.enabled === true) {
          var arA = lA.risk_room || {};
          var arAFloor = Number(arA.hard_floor_usd || ((lA.account || {}).max_drawdown_limit)) || 0;
          var arARoom = Number(arA.room_usd);
          showToast('ARMED on Account A' + ' — brain risk_fraction (0.1–1.0, default ' + Risk.RISK_FRACTION_DEFAULT + ') of room to Vest hard floor $' + arAFloor.toFixed(2) + (Number.isFinite(arARoom) && arA.room_usd !== null && arA.room_usd !== undefined ? ' · room $' + arARoom.toFixed(2) + ' · default risk $' + (arARoom * Risk.RISK_FRACTION_DEFAULT).toFixed(2) : '') + '; lots = risk$ / stop distance, 50x Vest percent slider. Auto-disarm OFF: trades until you disarm it by hand. One trade.', 'ok');
        }
        if (lA.open_trade && !getOpenTrade('1001') && !state.execBusy && !state.intentBusy) {
          rehydrateOpenTradeFromRuntime(lA.open_trade, '1001');
        }
        if (lA.pending_exit && !getOpenTrade('1001') && !state.pendingExitBusy) {
          tryPendingExitReadback(lA.pending_exit).catch(function () {});
        }
        // Trade management (2026-12-23): sync the managed fields of the open
        // Account A trade and act on a server manage request (close own
        // position / move the TP on Vest) when one is pending.
        if (lA.open_trade && getOpenTrade('1001')) {
          var otSync = getOpenTrade('1001');
          otSync.manage_exit_level = (lA.open_trade.manage_exit_level !== null && lA.open_trade.manage_exit_level !== undefined && Number.isFinite(Number(lA.open_trade.manage_exit_level))) ? Number(lA.open_trade.manage_exit_level) : null;
          otSync.manage_exit_reason = lA.open_trade.manage_exit_reason || null;
          if (lA.open_trade.target !== null && lA.open_trade.target !== undefined && Number.isFinite(Number(lA.open_trade.target)) && Number(lA.open_trade.target) > 0) otSync.target = Number(lA.open_trade.target);
        }
        if (lA.manage_request && !state.manageReqBusy) {
          handleLiveAManageRequest(lA.manage_request).catch(function () {});
        }
      }
    }
    state.dryRun = rt.dry_run !== false || rt.paper_mode !== false;
    state.paperMode = rt.paper_mode !== false;
    state.tradesToday = Number.isFinite(Number(rt.trades_today)) ? Number(rt.trades_today) : state.tradesToday;
    state.stoppedForDay = false;
    state.floorHitB = rt.floor_hit === true || !!(rt.liveB && rt.liveB.floor_hit === true);
    state.flattenOnReconnect = rt.flatten_on_reconnect === true;
    var ds = Number(rt.day_start_equity);
    if (Number.isFinite(ds) && ds > 0) state.serverDayStartEquity = ds;
    state.liveIntent = rt.live_intent || null;
    state.realizedPnlUsd = Number.isFinite(Number(rt.live_realized_pnl_usd)) ? Number(rt.live_realized_pnl_usd) : state.realizedPnlUsd;
    state.liveHalted = rt.live_halted === true;
    // If the server knows a live trade is open but this content script has no
    // local copy (extension/tab reload), rebuild it so close detection and
    // entry readback keep working instead of leaving a ghost position.
    if (rt.live_open_trade && !state.openTrade && !state.execBusy && !state.intentBusy) {
      rehydrateOpenTradeFromRuntime(rt.live_open_trade, Risk.ACCOUNT_NUMBER);
    }
    // Late exit readback: the close was recorded but Vest history had no row
    // yet. Retry from runtime/heartbeat until the real exit fill is backfilled.
    if (rt.live_pending_exit && !state.openTrade && !state.pendingExitBusy) {
      tryPendingExitReadback(rt.live_pending_exit).catch(function () {});
    }
    // Account B drawdown floor: the server disarms and sends flatten_request
    // for ONLY the bot-opened trade. Manual phone trades are never touched.
    var lBf = rt.live_accounts && rt.live_accounts['1002'] ? rt.live_accounts['1002'] : null;
    if (lBf && lBf.floor_hit === true) state.floorHitB = true;
    state.liveFlattenRequestB = rt.live_flatten_request || (lBf && lBf.flatten_request) || null;
    if (state.liveFlattenRequestB && !state.flattenBBusy && !state.execBusy && !state.intentBusy) {
      handleLiveBFlattenRequest(state.liveFlattenRequestB).catch(function () {});
    }
    if (!wasArmed && state.armed) {
      state.lastStopReason = null;
      state.lastStopAt = 0;
      state.lastServerStopSig = null;
      showToast('ARMED on Account B' + ' — 20% power size (cut to fit room), no per-trade risk cap, floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2) + ' only (no day stop, no hard stop), one trade. STOP/OFF disarms only (no flatten); floor flattens only the bot trade.', 'ok');
    }
  }

  function rehydrateOpenTradeFromRuntime(lt, accountNumber) {
    if (!lt || typeof lt !== 'object' || lt.live !== true) return null;
    var acct = String(accountNumber || lt.account_number || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    if (getOpenTrade(acct)) return getOpenTrade(acct);
    var openedMs = tradeOpenedMs(lt);
    if (!Number.isFinite(openedMs)) openedMs = Date.now();
    var lots = Number(lt.lots !== undefined && lt.lots !== null ? lt.lots : lt.lot);
    var rec = {
      live: true,
      rehydrated: true,
      account_number: acct,
      account_id: lt.account_id || ACCOUNT_IDS[acct] || Risk.ACCOUNT_ID,
      alertId: lt.alert_id || lt.paper_call_id || null,
      paper_call_id: lt.paper_call_id || null,
      intent_id: lt.intent_id || null,
      journal_id: lt.journal_id || null,
      test: false,
      side: lt.side === 'short' ? 'short' : 'long',
      lot: Number.isFinite(lots) ? lots : null,
      stop: Number(lt.stop),
      target: Number(lt.target),
      entry_type: 'market',
      entry_price: lt.entry_price !== null && lt.entry_price !== undefined && Number.isFinite(Number(lt.entry_price)) ? Number(lt.entry_price) : null,
      entry_fee: lt.fees_usd !== null && lt.fees_usd !== undefined && Number.isFinite(Number(lt.fees_usd)) ? Number(lt.fees_usd) : null,
      entry_price_source: lt.entry_price !== null && lt.entry_price !== undefined ? 'server runtime readback' : 'pending readback',
      manage_exit_level: lt.manage_exit_level !== null && lt.manage_exit_level !== undefined && Number.isFinite(Number(lt.manage_exit_level)) ? Number(lt.manage_exit_level) : null,
      manage_exit_reason: lt.manage_exit_reason || null,
      order_id: lt.order_id || null,
      position_id: lt.position_id || null,
      command_id: lt.command_id || null,
      stop_loss_ids: Array.isArray(lt.stop_loss_ids) ? lt.stop_loss_ids : [],
      take_profit_ids: Array.isArray(lt.take_profit_ids) ? lt.take_profit_ids : [],
      bracket_attached: true,
      bracket_verified: lt.bracket_verified === true,
      openedAt: openedMs,
      opened_at: openedMs,
      balance_before: null,
      planned_risk_usd: Number.isFinite(Number(lt.planned_risk_usd)) ? Number(lt.planned_risk_usd) : null,
      simB: lt.simB === true || lt.route === 'simB',
      route: (lt.simB === true || lt.route === 'simB') ? 'simB' : (lt.route || null),
      reason: lt.reason || null,
    };
    setOpenTrade(acct, rec);
    return rec;
  }

  function latestAccountRaw(accountNumber) {
    var acct = String(accountNumber || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    var wantId = ACCOUNT_IDS[acct] || Risk.ACCOUNT_ID;
    var keys = Object.keys(state.apiSnapshots)
      .filter(function (k) { return k.indexOf('/v3/capital/accounts') === 0; })
      .sort(function (a, b) { return state.apiSnapshots[b].at - state.apiSnapshots[a].at; });
    for (var i = 0; i < keys.length; i++) {
      var snap = state.apiSnapshots[keys[i]];
      var raws = extractRawAccounts(snap.data);
      for (var j = 0; j < raws.length; j++) {
        var raw = raws[j];
        var rid = raw.id != null ? raw.id : raw.account_id != null ? raw.account_id : raw.accountId;
        if (String(rid) === String(wantId) || accountNumberFromRaw(raw) === acct) {
          return { raw: raw, at: snap.at, key: keys[i] };
        }
      }
    }
    return null;
  }

  function extractMaxDrawdownDeep(obj, depth) {
    if (!obj || typeof obj !== 'object' || depth > 5) return null;
    if (Array.isArray(obj)) {
      for (var i = 0; i < obj.length && i < 20; i++) {
        var av = extractMaxDrawdownDeep(obj[i], depth + 1);
        if (av !== null) return av;
      }
      return null;
    }
    var keys = Object.keys(obj);
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      if (/^(max_?drawdown_?limit|maximum_?drawdown_?limit|drawdown_?limit)(_usd)?$/i.test(key)) {
        var v = toNum(obj[key]);
        if (v !== null && v > 0) return v;
      }
    }
    for (var k2 = 0; k2 < keys.length; k2++) {
      var val = obj[keys[k2]];
      if (val && typeof val === 'object') {
        var nested = extractMaxDrawdownDeep(val, depth + 1);
        if (nested !== null) return nested;
      }
    }
    return null;
  }

  function maxDrawdownFromSnapshots(accountNumber) {
    var acct = String(accountNumber || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    var wantId = ACCOUNT_IDS[acct] || Risk.ACCOUNT_ID;
    var keys = Object.keys(state.apiSnapshots).sort(function (a, b) { return state.apiSnapshots[b].at - state.apiSnapshots[a].at; });
    for (var i = 0; i < keys.length; i++) {
      var snap = state.apiSnapshots[keys[i]];
      if (keys[i].indexOf('/v3/accounts') === 0) {
        var arr = snap.data && Array.isArray(snap.data.accounts) ? snap.data.accounts : [];
        for (var j = 0; j < arr.length; j++) {
          var a = arr[j];
          if (!a || String(a.account_id || '') !== String(wantId)) continue;
          var av = extractMaxDrawdownDeep(a, 0);
          if (av !== null) return av;
        }
        continue;
      }
      if (keys[i].indexOf('/v3/capital/accounts') !== 0) continue;
      var raws = extractRawAccounts(snap.data);
      for (var r = 0; r < raws.length; r++) {
        var raw = raws[r];
        var rid = raw.id != null ? raw.id : raw.account_id != null ? raw.account_id : raw.accountId;
        if (String(rid) !== String(wantId) && accountNumberFromRaw(raw) !== acct) continue;
        var v = extractMaxDrawdownDeep(raw, 0);
        if (v !== null) return v;
      }
    }
    return null;
  }

  function maxDrawdownFromDom() {
    var els = document.querySelectorAll('div, span, p, dt, dd, small, strong, b, td, th, label');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!isVisible(el)) continue;
      var own = normText(el.innerText || el.textContent);
      if (!own || own.length > 100) continue;
      var m = own.match(/^(?:max(?:imum)?\s+drawdown(?:\s+limit)?|drawdown\s+limit)\s*:?\s*(.*)$/i);
      if (!m) continue;
      var val = m[1] ? parseMoneyText(m[1]) : null;
      if (val === null) {
        var sib = el.nextElementSibling;
        if (sib && isVisible(sib)) val = parseMoneyText(normText(sib.innerText));
      }
      if (val === null && el.parentElement) {
        var pt = normText(el.parentElement.innerText);
        var idx = pt.toLowerCase().indexOf(own.toLowerCase());
        if (idx >= 0) val = parseMoneyText(pt.slice(idx + own.length));
      }
      if (val !== null && val > 0) return { value: val, label: own.slice(0, 80) };
    }
    return null;
  }

  function ownTradeLockedMarginUsd(t) {
    if (!t || typeof t !== 'object') return 0;
    var direct = toNum(t.margin_usd !== undefined ? t.margin_usd : (t.sizing && t.sizing.margin_usd));
    if (direct !== null && direct > 0) return Math.round(direct * 1e6) / 1e6;
    var lots = toNum(t.lots !== undefined ? t.lots : t.lot);
    var entry = toNum(t.entry_price !== undefined ? t.entry_price : t.entryPrice);
    var lev = Number(Risk.LEVERAGE) > 0 ? Number(Risk.LEVERAGE) : 50;
    if (lots !== null && lots > 0 && entry !== null && entry > 0) return Math.round((lots * entry / lev) * 1e6) / 1e6;
    return 0;
  }

  // Account A floor equity. Same formula for the page "Value" field and the API
  // balance: cash + locked margin + unrealized P&L.
  // - locked margin comes ONLY from the page "In Positions" value. It is never
  //   guessed from the trade record. If it cannot be read, the floor check is
  //   skipped for this reading (a missing number can never close a trade).
  // - unrealized P&L comes from the page "Unr. PnL" value.
  // - the API balance (/v3/accounts amount) is the cash part.
  // - the page "Value" field already includes unrealized P&L, so its cash part is
  //   Value - Unr. PnL (total = Value + locked margin). If the API balance shows
  //   the Value already includes the locked margin too, the Value is used as-is.
  function computeFloorEquityA(p) {
    var base = toNum(p.base);
    var out = { equity: base, cash: null, adjusted: false, skipped: null };
    var isPage = p.baseSource === 'dom_account_value';
    if (p.pageOk !== true) { out.skipped = 'locked margin ("In Positions") not readable on page (header not on Account A' + ')'; return out; }
    var lm = toNum(p.lockedMargin);
    var up = toNum(p.unrealizedPnl);
    if (lm === null) { out.skipped = 'locked margin ("In Positions") not readable on page'; return out; }
    if (lm < -0.000000001) { out.skipped = 'locked margin ("In Positions") is negative on page'; return out; }
    if (up === null) { out.skipped = 'unrealized P&L ("Unr. PnL") not readable on page'; return out; }
    if (p.botOpen === true && !(lm > 0.000000001)) { out.skipped = 'page shows $0.00 locked margin ("In Positions") while the bot trade is open'; return out; }
    if (base === null) { out.skipped = 'no cash/balance reading'; return out; }
    var apiBal = toNum(p.apiBalance);
    var addMargin = lm;
    if (isPage && apiBal !== null && base > apiBal + up + Math.max(1, lm * 0.5)) addMargin = 0; // page Value already includes locked margin
    var cash = isPage ? base - up : base;
    out.cash = Math.round(cash * 1e6) / 1e6;
    out.equity = Math.round((cash + addMargin + up) * 1e6) / 1e6;
    out.adjusted = Math.abs(out.equity - base) > 0.0000005;
    return out;
  }

  function liveAccountInfo(accountNumber) {
    var acct = String(accountNumber || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    var ex = execFor(acct);
    var wantId = ACCOUNT_IDS[acct] || Risk.ACCOUNT_ID;
    var rawInfo = latestAccountRaw(acct);
    var raw = rawInfo ? rawInfo.raw : null;
    var balances = balancesFromSnapshots();
    var b = balances[String(wantId).toLowerCase()] || null;
    var dom = readDomSnapshot();
    var savedAcct = null;
    for (var i = 0; i < state.accounts.length; i++) {
      if (String(state.accounts[i].number || '').trim() === acct) { savedAcct = state.accounts[i]; break; }
    }
    var selected = isAccountSelected(acct);
    var acctText = '';
    try { acctText = ex.getAccountText ? ex.getAccountText() : ''; } catch (e) { acctText = ''; }
    var rawId = raw ? (raw.id != null ? raw.id : raw.account_id != null ? raw.account_id : raw.accountId) : null;
    var number = raw ? accountNumberFromRaw(raw) : savedAcct ? String(savedAcct.number) : null;
    if (!number) number = acct;
    var type = raw ? typeFromRaw(raw) : savedAcct ? savedAcct.type : 'Unknown';
    var equity = null;
    var equityRaw = null;
    var equitySource = null;
    var balanceSnapshotAt = null;
    if (b && b.balance !== null && b.balance !== undefined) {
      equity = Number(b.balance);
      equityRaw = equity;
      equitySource = 'api_amount';
      balanceSnapshotAt = b.snapshotAt || null;
    }
    // /v3/accounts amount can be available margin while a position is open;
    // the page header Value is the account equity (balance + unrealized PnL).
    // Read the page header ONLY when this account is selected AND the header
    // itself shows this account number. A missing header number is rejected so
    // a stale header from the other account can never enter this snapshot.
    var domNum = dom.accountNumber !== null && dom.accountNumber !== undefined ? String(dom.accountNumber).trim() : '';
    var domAccountOk = selected && dom.accountValue !== null && domNum === acct;
    if (domAccountOk) { equity = dom.accountValue; equityRaw = equity; equitySource = 'dom_account_value'; }
    if (equity === null && savedAcct && savedAcct.balance != null) { equity = Number(savedAcct.balance); equityRaw = equity; equitySource = 'saved_accounts'; }
    if (equity === null && acct === Risk.ACCOUNT_A_NUMBER) {
      var ct = capturedVestAccounts().accounts || [];
      for (var ca = 0; ca < ct.length; ca++) {
        if (String(ct[ca].number || '') === acct || String(ct[ca].id || '') === String(Risk.ACCOUNT_A_ID)) {
          if (ct[ca].balance !== null && ct[ca].balance !== undefined) { equity = Number(ct[ca].balance); equityRaw = equity; equitySource = ct[ca].balance_source || 'captured_vest_accounts'; break; }
        }
      }
    }
    var snapshotAt = rawInfo && balanceSnapshotAt ? Math.min(rawInfo.at, balanceSnapshotAt) : null;
    var dayStartRaw = null;
    if (raw && raw.personal_risk_controls && raw.personal_risk_controls.day) {
      dayStartRaw = toNum(raw.personal_risk_controls.day.start_equity);
    }
    if (dayStartRaw === null && raw) dayStartRaw = toNum(raw.initial_capital);
    var dayStart = null;
    if (acct === Risk.ACCOUNT_NUMBER && Number.isFinite(Number(state.serverDayStartEquity)) && Number(state.serverDayStartEquity) > 0) dayStart = Number(state.serverDayStartEquity);
    if ((dayStart === null || dayStart <= 0) && dayStartRaw !== null) dayStart = dayStartRaw;
    if ((dayStart === null || dayStart <= 0) && savedAcct && savedAcct.startingBalance != null) dayStart = Number(savedAcct.startingBalance);
    var maxDrawdownLimit = raw ? extractMaxDrawdownDeep(raw, 0) : null;
    var maxDrawdownSource = maxDrawdownLimit !== null ? 'Vest account data' : null;
    if (maxDrawdownLimit === null) {
      maxDrawdownLimit = maxDrawdownFromSnapshots(acct);
      if (maxDrawdownLimit !== null) maxDrawdownSource = 'Vest account snapshots';
    }
    if (maxDrawdownLimit === null && selected) {
      var domMdl = maxDrawdownFromDom();
      if (domMdl) { maxDrawdownLimit = domMdl.value; maxDrawdownSource = 'Vest page: ' + domMdl.label; }
    }
    if (maxDrawdownLimit === null) {
      var prevMdl = acct === Risk.ACCOUNT_A_NUMBER
        ? toNum(state.liveA && state.liveA.account_snapshot ? state.liveA.account_snapshot.max_drawdown_limit : null)
        : (state.runtime && state.runtime.account_snapshot ? toNum(state.runtime.account_snapshot.max_drawdown_limit) : null);
      if (prevMdl !== null && prevMdl > 0) { maxDrawdownLimit = prevMdl; maxDrawdownSource = 'server snapshot from Vest'; }
    }
    // Position indicators and the /v3/positions/opened snapshot belong to the
    // account selected on the page. For another account, only the bot's own
    // open trade record is known; positionsKnown stays false until scanned.
    var pos = { hasOpenPosition: false, inPositionsUsd: null, flattenEnabled: false };
    var posSnap = state.apiSnapshots['/v3/positions/opened'];
    var snapCount = null;
    if (selected) {
      try { pos = ex.getPositionIndicators(); } catch (e) { pos = { hasOpenPosition: false, inPositionsUsd: null, flattenEnabled: false }; }
      // The account selector can update before the header/positions panel
      // finishes switching. If the page header still shows the other account,
      // do not attribute its open position to this account.
      if (dom.accountNumber !== null && String(dom.accountNumber) !== acct) {
        pos = { hasOpenPosition: false, inPositionsUsd: null, flattenEnabled: false };
        snapCount = null;
      }
      if (posSnap && posSnap.data && posSnap.data.positions !== undefined) {
        snapCount = Array.isArray(posSnap.data.positions) ? posSnap.data.positions.length : 0;
      }
    }
    var botOpen = getOpenTrade(acct);
    var openPositions = botOpen ? 1 : (selected && pos.hasOpenPosition) ? Math.max(1, snapCount || 0) : 0;
    // Account A floor equity: page "Value" or API balance, plus the locked
    // margin shown in the page "In Positions" field, plus the page "Unr. PnL".
    // Missing locked margin -> floorCheckSkipped (the server skips the floor
    // check and logs it; the reading cannot close a trade). Account B keeps
    // its existing behavior (own-trade locked margin add-back on api_amount).
    var lockedMarginUsd = 0;
    var marginAdjusted = false;
    var unrealizedPnlUsd = null;
    var floorCheckSkipped = null;
    var equityBase = equity;
    var equityBaseSource = equitySource;
    if (acct === Risk.ACCOUNT_A_NUMBER) {
      var pageOkA = domAccountOk === true;
      var pageLmA = pageOkA && dom.inPositions !== null && dom.inPositions !== undefined ? Number(dom.inPositions) : null;
      var pageUpA = pageOkA && dom.unrealizedPnl !== null && dom.unrealizedPnl !== undefined ? Number(dom.unrealizedPnl) : null;
      var apiBalA = b && b.balance !== null && b.balance !== undefined ? Number(b.balance) : null;
      var feA = computeFloorEquityA({
        base: equityBase, baseSource: equityBaseSource, apiBalance: apiBalA,
        lockedMargin: pageLmA, unrealizedPnl: pageUpA,
        botOpen: !!botOpen, pageOk: pageOkA,
      });
      lockedMarginUsd = pageLmA;
      unrealizedPnlUsd = pageUpA;
      floorCheckSkipped = feA.skipped || null;
      if (!feA.skipped) {
        equityRaw = equityBase;
        if (feA.adjusted) {
          equity = feA.equity;
          equitySource = equityBaseSource + '_plus_locked_margin_plus_unrealized_pnl';
          marginAdjusted = true;
        }
      }
    } else if (botOpen && equity !== null && equitySource === 'api_amount' && (pos.hasOpenPosition === true || !selected)) {
      lockedMarginUsd = ownTradeLockedMarginUsd(botOpen);
      if (lockedMarginUsd > 0) {
        equityRaw = Number(equity);
        equity = Math.round((Number(equity) + lockedMarginUsd) * 1e6) / 1e6;
        equitySource = 'api_amount_plus_own_locked_margin';
        marginAdjusted = true;
      }
    }
    var startingEquity = null;
    if (raw) {
      startingEquity = toNum(raw.initial_capital != null ? raw.initial_capital : raw.starting_balance != null ? raw.starting_balance : raw.startingBalance != null ? raw.startingBalance : raw.account_size);
    }
    if ((startingEquity === null || startingEquity <= 0) && savedAcct && savedAcct.startingBalance != null) startingEquity = Number(savedAcct.startingBalance);
    if ((startingEquity === null || startingEquity <= 0) && raw && raw.personal_risk_controls && raw.personal_risk_controls.day) startingEquity = toNum(raw.personal_risk_controls.day.start_equity);
    if (startingEquity === null || startingEquity <= 0) startingEquity = acct === Risk.ACCOUNT_A_NUMBER ? 1040 : Risk.STARTING_EQUITY_USD;
    var hasOpen = (selected && pos.hasOpenPosition === true) || !!botOpen;
    return {
      accountNumber: number,
      accountId: rawId || (acct === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_ID : Risk.ACCOUNT_ID),
      accountType: type,
      equity: equity,
      equityRaw: equityRaw,
      equitySource: equitySource,
      equityBase: equityBase,
      equityBaseSource: equityBaseSource,
      domAccountNumber: domNum || null,
      lockedMarginUsd: lockedMarginUsd,
      unrealizedPnlUsd: unrealizedPnlUsd,
      apiBalanceUsd: acct === Risk.ACCOUNT_A_NUMBER && b && b.balance !== null && b.balance !== undefined ? Number(b.balance) : null,
      marginAdjusted: marginAdjusted,
      floorCheckSkipped: floorCheckSkipped,
      startingEquity: startingEquity,
      maxDrawdownLimit: maxDrawdownLimit,
      maxDrawdownLimitSource: maxDrawdownSource,
      dayStartEquity: dayStart,
      dayStartSource: raw && raw.personal_risk_controls && raw.personal_risk_controls.day ? 'Vest personal_risk_controls.day.start_equity' : 'server/saved/initial_capital',
      openPositions: openPositions,
      hasOpenPosition: hasOpen,
      flatOnPage: selected ? !pos.hasOpenPosition : !botOpen,
      positionsKnown: selected,
      selected: selected,
      botOpenTrade: !!botOpen,
      inPositionsUsd: pos.inPositionsUsd,
      flattenEnabled: selected ? pos.flattenEnabled === true : false,
      domAccountText: acctText,
      accountText42: acct === Risk.ACCOUNT_NUMBER ? isAccountSelected(acct) : undefined,
      accountTextB: acct === Risk.ACCOUNT_NUMBER ? isAccountSelected(acct) : undefined,
      accountTextA: acct === Risk.ACCOUNT_A_NUMBER ? isAccountSelected(acct) : undefined,
      source: raw ? 'Vest /v3/capital/accounts/active + /v3/accounts + DOM' : 'saved accounts + DOM (no Vest snapshot yet)',
      rawAt: rawInfo ? rawInfo.at : null,
      balanceSnapshotAt: balanceSnapshotAt,
      snapshotAt: snapshotAt,
    };
  }

  function capturedVestAccounts() {
    var byKey = {};
    var balances = balancesFromSnapshots();
    var domSnap = readDomSnapshot();
    var selectedNow = domSnap.accountNumber || null;
    var keys = Object.keys(state.apiSnapshots);
    for (var i = 0; i < keys.length; i++) {
      var e = state.apiSnapshots[keys[i]];
      if (!e || !e.data) continue;
      if (keys[i].indexOf('/v3/capital/accounts') === 0) {
        var raws = extractRawAccounts(e.data);
        for (var j = 0; j < raws.length; j++) {
          var raw = raws[j];
          var rid = raw.id != null ? raw.id : raw.account_id != null ? raw.account_id : raw.accountId != null ? raw.accountId : null;
          var num = accountNumberFromRaw(raw);
          var acc = normalizeRawAccount(raw) || {};
          var key = String(rid || num || '').toLowerCase();
          if (!key) continue;
          var bal = balances[String(rid || '').toLowerCase()];
          var balance = acc.balance != null ? acc.balance : bal ? bal.balance : null;
          if (balance == null) balance = toNum(raw.balance != null ? raw.balance : raw.amount);
          var starting = toNum(raw.initial_capital != null ? raw.initial_capital : raw.starting_balance != null ? raw.starting_balance : raw.startingBalance != null ? raw.startingBalance : raw.account_size);
          var mdl = extractMaxDrawdownDeep(raw, 0);
          var balanceSource = balance != null ? 'capital_accounts' : null;
          if (num != null && String(num) === selectedNow && String(num) === Risk.ACCOUNT_NUMBER && domSnap.accountValue !== null) { balance = domSnap.accountValue; balanceSource = 'dom_account_value'; }
          byKey[key] = {
            id: rid != null ? String(rid) : null,
            number: num != null ? String(num) : null,
            type: acc.type || typeFromRaw(raw),
            status: statusFromRaw(raw) || null,
            balance: balance,
            balance_source: balanceSource,
            starting_balance: starting,
            max_drawdown_limit: mdl,
            active: raw.active !== false,
            snapshot_at: new Date(e.at).toISOString(),
            balance_snapshot_at: bal && bal.snapshotAt ? new Date(bal.snapshotAt).toISOString() : null,
          };
        }
      } else if (keys[i] === '/v3/accounts') {
        var arr = e.data && Array.isArray(e.data.accounts) ? e.data.accounts : [];
        for (var k = 0; k < arr.length; k++) {
          var a = arr[k];
          if (!a) continue;
          var aid = a.account_id != null ? a.account_id : a.accountId != null ? a.accountId : a.id != null ? a.id : null;
          if (aid == null) continue;
          var akey = String(aid).toLowerCase();
          var amt = toNum(a.amount);
          if (byKey[akey]) {
            if (byKey[akey].balance == null) { byKey[akey].balance = amt; byKey[akey].balance_source = 'api_amount'; }
            byKey[akey].balance_snapshot_at = new Date(e.at).toISOString();
            byKey[akey].active = a.active !== false;
            if (!byKey[akey].type && a.account_type) byKey[akey].type = a.account_type;
          } else {
            byKey[akey] = {
              id: String(aid), number: null, type: a.account_type || null, status: null,
              balance: amt, balance_source: 'api_amount', starting_balance: null, max_drawdown_limit: null,
              active: a.active !== false, snapshot_at: null, balance_snapshot_at: new Date(e.at).toISOString(),
            };
          }
        }
      }
    }
    var out = [];
    Object.keys(byKey).forEach(function (k) { out.push(byKey[k]); });
    return { captured_at: new Date().toISOString(), selected_account_number: selectedNow, accounts: out };
  }

  function currentQuote() {
    var q = state.quote;
    if (!q || typeof q !== 'object') return null;
    var bid = Number(q.bid);
    var ask = Number(q.ask);
    if (!(Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0 && ask >= bid)) return null;
    var at = Number(q.at) || 0;
    if (!at || Date.now() - at > 15000) return null;
    return {
      bid: bid,
      ask: ask,
      spread: round4(ask - bid),
      mid: round4((ask + bid) / 2),
      at: new Date(at).toISOString(),
      at_ms: at,
      source: q.source || 'vest_page',
      symbol: PAGE_INSTRUMENT.data_symbol,
      data_symbol: PAGE_INSTRUMENT.data_symbol,
      instrument: PAGE_INSTRUMENT.id,
    };
  }

  function riskCapFromLive(acct) {
    if (!acct) acct = liveAccountInfo();
    return Risk.computeRiskCap({ balance: acct.equity, maxDrawdownLimit: acct.maxDrawdownLimit });
  }

  function isPaperMode() {
    return state.paperMode === true || state.dryRun !== false || !state.runtime || state.runtime.paper_mode !== false;
  }

  // STOP/OFF and connection loss NEVER flatten positions. The attached Vest
  // stop/target bracket stays in place for any open trade.
  function stopMayFlatten() {
    return false;
  }

  function shouldStopOnConnectionLost(acct) {
    if (isPaperMode()) return !!(state.armed || state.armedA || state.running || hasAnyOpenTrade());
    return !!(state.armed || state.armedA || state.running || hasAnyOpenTrade() || (acct && acct.hasOpenPosition));
  }

  function shouldActOnStopRequested(acct) {
    if (isPaperMode()) return !!(state.armed || state.armedA || state.running || hasAnyOpenTrade());
    return !!(state.armed || state.armedA || state.running || hasAnyOpenTrade() || (acct && acct.hasOpenPosition));
  }

  // Account B floor/stop flags are scoped to Account B (runtime.liveB, plus
  // legacy top-level flags from old runtimes/tests). Account A code must never
  // read these: it reads only state.liveA (its own armed flag, floor, drawdown
  // hit and stop reason).
  function liveBFloorHit() {
    var rt = state.runtime || {};
    if (rt.liveB && rt.liveB.floor_hit === true) return true;
    if (rt.floor_hit === true) return true;
    var lB = state.liveAccounts && state.liveAccounts['1002'];
    if (lB && lB.floor_hit === true) return true;
    return false;
  }

  function liveBStopRequested() {
    var rt = state.runtime || {};
    if (rt.liveB && rt.liveB.stop_requested === true) return true;
    if (rt.stop_requested === true) return true;
    return false;
  }

  // Account A room guard floor: Vest max_drawdown_limit (e.g. $1000), NOT the
  // stored baseline/floor. Auto-disarm on equity/drawdown is OFF for 43.
  function liveARoomGuardFloor(acct) {
    var a = acct || {};
    var mdl = Number(a.maxDrawdownLimit);
    if (Number.isFinite(mdl) && mdl > 0) return mdl;
    var lA = state.liveA || {};
    var sm = Number(lA.account && lA.account.max_drawdown_limit);
    if (Number.isFinite(sm) && sm > 0) return sm;
    sm = Number(lA.account_snapshot && lA.account_snapshot.max_drawdown_limit);
    if (Number.isFinite(sm) && sm > 0) return sm;
    var la = state.liveAccounts && state.liveAccounts['1001'];
    sm = Number(la && la.risk_room && la.risk_room.hard_floor_usd);
    if (Number.isFinite(sm) && sm > 0) return sm;
    sm = Number(la && la.account && la.account.max_drawdown_limit);
    if (Number.isFinite(sm) && sm > 0) return sm;
    return null;
  }

  async function recordPaperStopIncident(reason, acct) {
    var rsn = String(reason || 'stop').slice(0, 120);
    state.lastIncident = {
      at: new Date().toISOString(),
      reason: rsn,
      paper_mode: true,
      flatten_skipped: true,
      account: Risk.ACCOUNT_NUMBER,
      position_seen: !!(acct && acct.hasOpenPosition),
      note: 'Paper mode stop: engine/alert loop stopped. No order, close, Flatten All or executions flatten record was sent.',
    };
    state.lastStatusNote = 'Stopped (paper): ' + rsn + ' — no close sent';
    try { console.warn('[vest-bot] paper stop incident: ' + rsn + ' — no flatten, no close sent'); } catch (e) {}
    await bgSend({
      type: 'server',
      method: 'POST',
      path: '/api/executions',
      body: {
        event: 'paper_stop_incident',
        alert_id: null,
        reason: rsn,
        paper_mode: true,
        flatten_skipped: true,
        account: Risk.ACCOUNT_NUMBER,
        position_seen: !!(acct && acct.hasOpenPosition),
        at: new Date().toISOString(),
      },
    });
  }

  // Close ONLY the bot-opened trade on Account A after the server's $40
  // drawdown stop. Never calls Flatten All. If Account A has no bot trade
  // (for example a manual phone position), it is left completely untouched.
  async function handleLiveAFlattenRequest(req) {
    if (!req || typeof req !== 'object') return false;
    var t = getOpenTrade('1001');
    if (!t || (req.journal_id && t.journal_id && String(req.journal_id) !== String(t.journal_id))) {
      await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'flatten_done', account_number: Risk.ACCOUNT_A_NUMBER, journal_id: req.journal_id || null, ok: false, reason: t ? 'journal mismatch; bot trade left as-is' : 'no bot trade on Account A; manual position untouched', at: new Date().toISOString() } });
      return false;
    }
    var sel = await ensureAccountSelected('1001');
    if (!sel.ok) {
      await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'flatten_done', account_number: Risk.ACCOUNT_A_NUMBER, journal_id: t.journal_id || null, ok: false, reason: 'Account A select failed: ' + String(sel.error || '').slice(0, 120), at: new Date().toISOString() } });
      return false;
    }
    var ex = execFor('1001');
    var closeInfo = null;
    for (var i = 0; i < 3; i++) {
      try { if (typeof ex.resetTicket === 'function') ex.resetTicket(); } catch (e0) {}
      try { closeInfo = await ex.closeOwnPosition(); } catch (e) { closeInfo = { ok: false, error: String((e && e.message) || e) }; }
      if (closeInfo && (closeInfo.ok === true || closeInfo.flatNow === true)) break;
      await sleep(900);
    }
    var flatNow = false;
    try { var ind = ex.getPositionIndicators(); flatNow = ind.hasOpenPosition !== true; } catch (e2) {}
    if (closeInfo && closeInfo.flatNow === true) flatNow = true;
    if (!flatNow) {
      await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'flatten_done', account_number: Risk.ACCOUNT_A_NUMBER, journal_id: t.journal_id || null, ok: false, reason: 'closeOwnPosition did not flatten yet', at: new Date().toISOString() } });
      showToast('ACCOUNT A DRAWDOWN STOP — close of bot trade not confirmed yet; manual trades untouched.', 'err');
      return false;
    }
    setOpenTrade('1001', t);
    await finalizeOpenTrade('drawdown_stop', '1001');
    await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'flatten_done', account_number: Risk.ACCOUNT_A_NUMBER, journal_id: t.journal_id || null, ok: true, reason: 'Account A drawdown stop: bot trade closed (own position only)', at: new Date().toISOString() } });
    showToast('ACCOUNT A DRAWDOWN STOP — bot trade closed. Manual phone trades untouched.', 'warn');
    return true;
  }

  // Close ONLY the bot-opened trade on Account B after the server's $995
  // drawdown floor. Never calls Flatten All. Manual phone trades are untouched.
  async function handleLiveBFlattenRequest(req) {
    if (!req || typeof req !== 'object' || state.flattenBBusy) return false;
    state.flattenBBusy = true;
    try {
      var t = getOpenTrade('1002');
      if (!t || (req.journal_id && t.journal_id && String(req.journal_id) !== String(t.journal_id))) {
        await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'flatten_done', account_number: Risk.ACCOUNT_NUMBER, journal_id: req.journal_id || null, ok: true, reason: t ? 'journal mismatch; bot trade left as-is' : 'no bot trade on Account B; manual position untouched', at: new Date().toISOString() } });
        return false;
      }
      var sel = await ensureAccountSelected('1002');
      if (!sel.ok) {
        await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'flatten_done', account_number: Risk.ACCOUNT_NUMBER, journal_id: t.journal_id || null, ok: false, reason: 'Account B select failed: ' + String(sel.error || '').slice(0, 120), at: new Date().toISOString() } });
        return false;
      }
      var ex = execFor('1002');
      var closeInfo = null;
      for (var i = 0; i < 3; i++) {
        try { if (typeof ex.resetTicket === 'function') ex.resetTicket(); } catch (e0) {}
        try { closeInfo = await ex.closeOwnPosition(); } catch (e) { closeInfo = { ok: false, error: String((e && e.message) || e) }; }
        if (closeInfo && (closeInfo.ok === true || closeInfo.flatNow === true)) break;
        await sleep(900);
      }
      var flatNow = false;
      try { var ind = ex.getPositionIndicators(); flatNow = ind.hasOpenPosition !== true; } catch (e2) {}
      if (closeInfo && closeInfo.flatNow === true) flatNow = true;
      if (!flatNow) {
        await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'flatten_done', account_number: Risk.ACCOUNT_NUMBER, journal_id: t.journal_id || null, ok: false, reason: 'closeOwnPosition did not flatten yet', at: new Date().toISOString() } });
        showToast('ACCOUNT B DRAWDOWN FLOOR — close of bot trade not confirmed yet; manual trades untouched.', 'err');
        return false;
      }
      setOpenTrade('1002', t);
      await finalizeOpenTrade('drawdown_floor', '1002');
      await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'flatten_done', account_number: Risk.ACCOUNT_NUMBER, journal_id: t.journal_id || null, ok: true, reason: 'Account B drawdown floor: bot trade closed (own position only)', at: new Date().toISOString() } });
      showToast('ACCOUNT B DRAWDOWN FLOOR — bot trade closed. Manual phone trades untouched.', 'warn');
      return true;
    } finally {
      state.flattenBBusy = false;
    }
  }

  // Read Account A while the page is briefly switched to it, then switch back
  // to Account B. Skips when no real account selector is available (tests) or
  // while an execution is in flight. Scans every ~8s (or ~2s with a 1001 bot
  // trade / flatten request).
  async function scanAccountA() {
    if (!state.power || state.execBusy || state.intentBusy || state.manageBusy || state.manageReqBusy || state.stopBusy || state.testBusy) return null;
    var exA = execFor('1001');
    if (typeof exA.selectAccount !== 'function' || typeof exA.getSelectedAccountNumber !== 'function') return null;
    var now = Date.now();
    var lA = state.liveA || {};
    var needFast = !!getOpenTrade('1001') || !!lA.flatten_request || !!lA.manage_request;
    var interval = needFast ? 2000 : 8000;
    if (state.lastAcctAScanAt && now - state.lastAcctAScanAt < interval) return null;
    var res = null;
    try { res = await exA.selectAccount(); } catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
    if (!res || !res.ok) {
      try {
        var failInfo = liveAccountInfo('1001');
        failInfo.selected = false;
        failInfo.positionsKnown = false;
        state.accountInfo['1001'] = failInfo;
      } catch (e2) {}
      state.lastAcctAScanAt = Date.now();
      if (isAccountSelected('1001')) { try { await EXEC.selectAccount(); } catch (e3) {} }
      return state.accountInfo['1001'] || null;
    }
    var infoA = null;
    try {
      // Wait for the Account A header/positions panel to finish loading before
      // reading its position indicators.
      try { await sleep(450); } catch (eWait) {}
      infoA = liveAccountInfo('1001');
      infoA.selected = true;
      infoA.positionsKnown = true;
      infoA.snapshotAt = Date.now();
      state.accountInfo['1001'] = infoA;
      state.lastAcctAScanAt = Date.now();
      var req = state.liveA && state.liveA.flatten_request ? state.liveA.flatten_request : null;
      var mreq = state.liveA && state.liveA.manage_request ? state.liveA.manage_request : null;
      if (req) await handleLiveAFlattenRequest(req);
      else if (mreq && !state.manageReqBusy) await handleLiveAManageRequest(mreq);
      else if (getOpenTrade('1001')) await manageOpenTrade('1001');
    } catch (e4) {
      if (infoA) state.accountInfo['1001'] = infoA;
    } finally {
      if (state.power) {
        try { await EXEC.selectAccount(); } catch (e5) {}
        // Let the Account B header and positions panel settle before the
        // heartbeat reads Account B indicators.
        try { await sleep(350); } catch (e6) {}
      }
    }
    return state.accountInfo['1001'] || null;
  }

  async function sendHeartbeat() {
    if (state.heartbeatBusy || !state.mounted || !isTargetPath()) return;
    state.heartbeatBusy = true;
    try {
      // Vest login watchdog: read the page DOM for Sign Up / Log In, and recover
      // the flag once the page is signed in and fresh account data arrives.
      var signedOutNow = false;
      try { signedOutNow = detectSignedOut(); } catch (eSo) { signedOutNow = false; }
      if (signedOutNow) {
        if (!state.vestLoggedOut) state.vestLoggedOutSince = Date.now();
        state.vestLoggedOut = true;
        state.vestLoggedOutReason = 'Vest page shows Sign Up / Log In';
      } else if (state.vestLoggedOut && state.lastFreshSnapshotAt && state.lastFreshSnapshotAt > Math.max(state.vestAuthExpiredAt || 0, state.vestLoggedOutSince || 0)) {
        state.vestLoggedOut = false;
        state.vestLoggedOutReason = null;
        state.vestLoggedOutSince = 0;
      }
      // Account A scan first (switches back to Account B when done).
      try { await scanAccountA(); } catch (eA) {}
      var acct = liveAccountInfo('1002');
      acct.snapshotAt = Date.now();
      state.accountInfo['1002'] = acct;
      var infoA = state.accountInfo['1001'] || null;
      var liveAccountsPayload = { '1002': acct, '1001': infoA };
      var payload = {
        at: Date.now(),
        vestAccounts: capturedVestAccounts(),
        accountSnapshotAt: acct.snapshotAt ? new Date(acct.snapshotAt).toISOString() : null,
        equity: acct.equity,
        equityRaw: acct.equityRaw,
        equitySource: acct.equitySource,
        marginAdjusted: acct.marginAdjusted === true,
        lockedMarginUsd: acct.lockedMarginUsd,
        startingEquity: acct.startingEquity,
        dayStartEquity: acct.dayStartEquity,
        maxDrawdownLimit: acct.maxDrawdownLimit,
        drawdownLimitSource: acct.maxDrawdownLimitSource,
        quote: currentQuote(),
        instrument: PAGE_INSTRUMENT.id,
        pageInstrument: PAGE_INSTRUMENT.id,
        pageSymbol: PAGE_INSTRUMENT.data_symbol,
        pagePath: location.pathname,
        accountNumber: acct.accountNumber,
        accountId: acct.accountId,
        accountType: acct.accountType,
        positionsKnown: acct.positionsKnown !== false,
        openPositions: acct.openPositions,
        hasOpenPosition: acct.hasOpenPosition,
        flatOnPage: acct.flatOnPage,
        engineRunning: state.running,
        simBManage: true,
        powerOn: state.power,
        armed: state.armed || state.armedA,
        dryRun: state.dryRun,
        tradesToday: state.runtime && Number.isFinite(Number(state.runtime.trades_today)) ? Number(state.runtime.trades_today) : state.tradesToday,
        lastPrice: state.lastPrice,
        hasOpenTrade: hasAnyOpenTrade(),
        reconnectFlattenDone: state.reconnectFlattenDone,
        source: acct.source,
        liveAccounts: liveAccountsPayload,
        tabSessionId: TAB_SESSION_ID,
        vestDataAt: state.lastFreshSnapshotAt || 0,
        vestLoggedOut: state.vestLoggedOut === true,
        vestLoggedOutReason: state.vestLoggedOut ? (state.vestLoggedOutReason || (signedOutNow ? 'Vest page shows Sign Up / Log In' : 'Vest session expired; no fresh Vest snapshot')) : null,
      };
      var r = await bgSend({ type: 'server', method: 'POST', path: '/api/heartbeat', body: payload });
      if (r && r.ok && r.data && r.data.ok) {
        state.serverOnline = true;
        state.serverFailSince = 0;
        state.lastHeartbeatAt = Date.now();
        state.branch = r.data.branch || null;
        if (r.data.model_status) state.modelStatus = r.data.model_status;
        state.pendingAlert = r.data.pending_alert || null;
        if (r.data.risk) state.risk = r.data.risk;
        if (r.data.runtime) applyRuntime(r.data.runtime);
        if (r.data.runtime && r.data.runtime.vest_logged_out === true) {
          state.vestLoggedOut = true;
          if (!state.vestLoggedOutReason) state.vestLoggedOutReason = 'Vest page is logged out';
        }
        if (r.data.live_accounts && typeof r.data.live_accounts === 'object') {
          state.liveAccounts = r.data.live_accounts;
          if (r.data.live_accounts['1001']) {
            state.liveA = r.data.live_accounts['1001'];
            if (state.liveA.enabled === true) state.armedA = state.liveA.armed === true;
          }
        }
        if (state.runtime && state.runtime.stop_requested) {
          var stopSig = String(state.runtime.stopped_reason || 'server stop requested') + '|' + String(state.runtime.stopped_at || '');
          var mustAct = shouldActOnStopRequested(acct) && state.lastServerStopSig !== stopSig;
          if (mustAct) {
            state.lastServerStopSig = stopSig;
            // Account B's floor stop is account-specific. Do not run the global
            // stop path that would disarm or overwrite Account A's state.
            var lBst = state.runtime.liveB && typeof state.runtime.liveB === 'object' ? state.runtime.liveB : null;
            var stopOnlyBFloor = liveBFloorHit() && (((lBst && lBst.stop_source === 'floor') || state.runtime.stop_source === 'floor'));
            await performStop(state.runtime.stopped_reason || 'server stop requested', {
              silent: true,
              accountOnly: stopOnlyBFloor ? Risk.ACCOUNT_NUMBER : null,
            });
          }
        } else {
          state.lastServerStopSig = null;
        }
        var incomingIntent = r.data.live_intent;
        if (incomingIntent && state.armed && !state.dryRun && !isPaperMode()) {
          handleLiveIntent(incomingIntent).catch(function (e) {
            handleExecFailure(null, 'live intent error: ' + ((e && e.message) || e), { live: true, account_number: Risk.ACCOUNT_NUMBER, intent_id: incomingIntent.intent_id || null, paper_call_id: incomingIntent.paper_call_id || null }).catch(function () {});
          });
        }
        var incomingIntentA = r.data.live_intent_A || (r.data.runtime && r.data.runtime.live_intent_A) || null;
        if (incomingIntentA && state.power && !state.stopBusy) {
          handleLiveIntent(incomingIntentA).catch(function (e) {
            handleExecFailure(null, 'Account A live intent error: ' + ((e && e.message) || e), { live: true, account_number: Risk.ACCOUNT_A_NUMBER, intent_id: incomingIntentA.intent_id || null, paper_call_id: incomingIntentA.paper_call_id || null }).catch(function () {});
          });
        }
        var incomingIntentS = r.data.live_intent_simB || (r.data.runtime && r.data.runtime.live_intent_simB) || null;
        if (incomingIntentS && state.power && !state.stopBusy) {
          handleLiveIntent(incomingIntentS).catch(function (e) {
            handleExecFailure(null, 'Sim B live intent error: ' + ((e && e.message) || e), { live: true, account_number: Risk.ACCOUNT_NUMBER, intent_id: incomingIntentS.intent_id || null, paper_call_id: incomingIntentS.paper_call_id || null, route: 'simB', simB: true });
          });
        }
        renderHeader();
        renderStatus();
        renderSettingsStage23();
        renderFooter();
        // Session branch follow: the executor fills the Vest ticket of the
        // market shown on this page, so the tab follows the server branch page
        // (NDX while open, BTC-PERP while NDX is closed). Wait 20s on the wrong
        // page and never navigate with an open bot trade or an execution in
        // flight. This is the bot's OWN navigation: navGuard marks it so the
        // leave-guard ignores it (no tab_closed stop, no "Leave site?" dialog)
        // and the server gives the page load a heartbeat grace (see
        // /api/page-switch) instead of disarming.
        var brR = r.data.branch || null;
        if (brR && brR.page_path) {
          var busyR = hasAnyOpenTrade() || state.execBusy || state.intentBusy || state.manageBusy || state.manageReqBusy || state.stopBusy || state.testBusy;
          var navR = navGuard.step(location.pathname, brR.page_path, busyR);
          if (navR.navigate) {
            announcePageSwitch(navR.from, navR.to);
            location.href = 'https://next.vestmarkets.com' + navR.to;
          }
        }
      } else {
        state.serverOnline = false;
        if (!state.serverFailSince) state.serverFailSince = Date.now();
        renderFooter();
        if (shouldStopOnConnectionLost(acct)) {
          showToast(isPaperMode() ? 'Local server lost — stopping paper loop. No order or close sent.' : 'Local server lost — disarming live trading. No position flattened; open trade keeps its bracket.', 'warn');
          await performStop('server_connection_lost', { silent: true });
        }
      }
    } catch (e) {
      state.serverOnline = false;
      renderFooter();
      if (isPaperMode()) {
        if (state.armed || state.armedA || state.running || hasAnyOpenTrade()) await performStop('server_connection_lost', { silent: true });
      } else if (state.armed || state.armedA || hasAnyOpenTrade()) {
        await performStop('server_connection_lost', { silent: true });
      }
    } finally {
      state.heartbeatBusy = false;
    }
  }

  function alertDecisionKey(a) {
    return a.id + '|' + ((a.decision && (a.decision.decided_at_ms || a.decision.at)) || 'pending');
  }

  function findAlertById(id) {
    for (var i = 0; i < state.logAlerts.length; i++) {
      if (state.logAlerts[i].id === id) return state.logAlerts[i];
    }
    return null;
  }

  function startDecisionWait(alertId) {
    if (!alertId || state.decisionWaiters[alertId]) return;
    state.decisionWaiters[alertId] = true;
    var deadline = Date.now() + CHAT_DECISION_WAIT_MS;
    (async function waitLoop() {
      try {
        while (Date.now() < deadline) {
          await sleep(2000);
          var cur = findAlertById(alertId);
          if (cur && cur.decision && cur.decision.action) {
            if (state.pendingAlert && state.pendingAlert.alert_id === alertId) state.pendingAlert = null;
            await processDecisionsFromAlerts();
            renderStatus();
            return;
          }
          var r = await bgSend({ type: 'server', method: 'GET', path: '/api/alerts?limit=' + LOG_LIMIT });
          if (r && r.ok && r.data && r.data.ok) {
            state.logAlerts = (r.data.alerts || []).slice(0, LOG_LIMIT).map(toUiAlert);
            state.lastAlertPollAt = Date.now();
            renderLog();
            renderHeader();
            var found = findAlertById(alertId);
            if (found && found.decision && found.decision.action) {
              if (state.pendingAlert && state.pendingAlert.alert_id === alertId) state.pendingAlert = null;
              await processDecisionsFromAlerts();
              renderStatus();
              return;
            }
          }
        }
        var timedOut = findAlertById(alertId);
        if (timedOut && !(timedOut.decision && timedOut.decision.action)) {
          timedOut.decision = {
            action: 'skip', side: 'long', entry_type: 'market', entry: null, stop: 0, target: 0, lot: 0,
            reason: 'no chat decision within ' + Math.round(CHAT_DECISION_WAIT_MS / 1000) + 's — skipped',
            source: 'safety_skip', decided_by: 'chat',
            model: { provider: 'chat', model: 'freebuff-chat', provider_ok: false, ok: false, error: 'timeout' },
            validation: { valid: false, errors: ['timeout'], late: false },
            at: new Date().toISOString(),
          };
          state.processedDecisionKeys[alertDecisionKey(timedOut)] = true;
          renderLog();
          renderHeader();
        }
        if (state.pendingAlert && state.pendingAlert.alert_id === alertId) state.pendingAlert = null;
        renderStatus();
      } catch (e) {
      } finally {
        delete state.decisionWaiters[alertId];
      }
    })();
  }

  async function pollAlertsAndDecisions() {
    if (state.alertPollBusy || !state.serverOnline) return;
    state.alertPollBusy = true;
    try {
      var r = await bgSend({ type: 'server', method: 'GET', path: '/api/alerts?limit=' + LOG_LIMIT });
      if (!r || !r.ok || !r.data || !r.data.ok) return;
      var incoming = (r.data.alerts || []).slice(0, LOG_LIMIT).map(toUiAlert);
      // Keep local 'saved' flags for pending entries not on server yet.
      state.logAlerts = incoming;
      state.lastAlertPollAt = Date.now();
      if (state.pendingAlert) {
        var pa = findAlertById(state.pendingAlert.alert_id);
        if (pa && pa.decision && pa.decision.action) state.pendingAlert = null;
      }
      renderLog();
      renderHeader();
      await processDecisionsFromAlerts();
    } catch (e) {
    } finally {
      state.alertPollBusy = false;
    }
  }

  async function processDecisionsFromAlerts() {
    if (state.execBusy || state.stopBusy) return;
    for (var i = 0; i < state.logAlerts.length; i++) {
      var a = state.logAlerts[i];
      if (!a.decision || !a.decision.action) continue;
      var key = alertDecisionKey(a);
      if (state.processedDecisionKeys[key]) continue;
      // Manual test-order proof lines are journal records, not alerts to execute or dry-run.
      if (a.kind === 'test_trade_proof' || (a.decision && a.decision.source === 'manual_order_path_proof')) {
        state.processedDecisionKeys[key] = true;
        continue;
      }
      if (a.decision.action !== 'trade') {
        state.processedDecisionKeys[key] = true;
        continue;
      }
      // Old alert decisions are PAPER-ONLY. Live orders come only from the
      // server 5m loop live intent (Account B).
      await logDryRunForDecision(a, key);
      state.processedDecisionKeys[key] = true;
    }
  }

  async function logDryRunForDecision(alert, key) {
    var d = alert.decision;
    if (state.dryRunLoggedKeys[key]) return;
    state.dryRunLoggedKeys[key] = true;
    var refPrice = d.entry_type === 'limit' && d.entry ? Number(d.entry) : Number(state.lastPrice !== null ? state.lastPrice : alert.close_price);
    // PAPER ONLY: record the alert decision. Never fill or touch the Vest ticket,
    // never post to the order path. The server writes the paper ledger entry.
    var paperBody = {
      event: 'paper_decision',
      alert_id: alert.id,
      test: alert.test === true,
      sent: false,
      paper_mode: true,
      order_path_called: false,
      action: d.action,
      side: d.side,
      lot: d.lot,
      model_decision: d,
      ref_price: refPrice,
      at: new Date().toISOString(),
      note: 'PAPER: decision recorded only. Vest ticket was NOT filled and no order was posted. Live orders come only from the server 5m loop live intent on Account B' + '.',
    };
    await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: paperBody });
    showToast('PAPER: decision ' + String(d.action || '').toUpperCase() + ' for ' + alert.id + ' logged. No order sent.', 'ok');
    renderLog();
  }

  async function runDryRunProbe(accountArg) {
    if (state.testBusy) return;
    if (state.liveIntentGate || state.execBusy || state.intentBusy || state.stopBusy) {
      showToast('Ticket is busy; dry-run probe not started.', 'warn');
      return;
    }
    var probeAcctNum = String(accountArg || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    var isAProbe = probeAcctNum === Risk.ACCOUNT_A_NUMBER;
    if (PAGE_INSTRUMENT.id === 'btc' && !isAProbe) {
      showToast('BTC-PERP branch is Account A only; no Account B BTC probe.', 'warn');
      return;
    }
    var exProbe = null;
    state.liveIntentGate = true;
    state.execBusy = true;
    state.testBusy = true;
    syncTestButtons();
    try {
      if (state.lastPrice === null) {
        var bars = await getKlines('1m');
        if (bars.length) {
          state.barsAll = bars;
          state.closed1m = bars.slice(0, -1);
          state.lastPrice = bars[bars.length - 1].c;
          state.lastFeedAt = Date.now();
        }
      }
      var ref = Number(state.lastPrice);
      if (!(ref > 0)) throw new Error('Wait for the Vest feed price first');
      var ctx = state.closed1m.length ? Engine.analyzeBar(state.closed1m.slice(-500), state.settings) : null;
      var atr = ctx && ctx.atr ? ctx.atr : 10;
      var probeTick = PAGE_INSTRUMENT.tick_size || 0.25;
      var probeStep = PAGE_INSTRUMENT.round_step || 100;
      var stopDistRaw = Math.max(PAGE_INSTRUMENT.id === 'btc' ? 100 : 10, atr * 1.75);
      var stopDist = Math.ceil(stopDistRaw / probeTick) * probeTick;
      var side = 'long';
      var stop = Math.floor((ref - stopDist) / probeTick + 1e-7) * probeTick;
      var target = Math.ceil((ref + probeStep * (PAGE_INSTRUMENT.id === 'btc' ? 2 : 0.5)) / probeTick - 1e-7) * probeTick;
      var d = { action: 'trade', side: side, entry_type: 'market', entry: null, stop: stop, target: target, lot: 0.0001, reason: 'DRY-RUN PROBE ONLY (not a model decision, never sent)' };
      // Make sure the Vest page is on Account B before filling the ticket, so
      // the preview and ticket account are the Account B ticket.
      var probeSel = await ensureAccountSelected(probeAcctNum);
      if (!probeSel || !probeSel.ok) throw new Error('Account ' + probeAcctNum + ' could not be selected for the probe: ' + String((probeSel && probeSel.error) || ''));
      await sleep(400);
      exProbe = execFor(probeAcctNum);
      var probeAcct = liveAccountInfo(probeAcctNum);
      var probeCap = riskCapFromLive(probeAcct);
      // Same live size rule as real orders: Account A sizes from the default
      // risk_fraction of room to the Vest hard floor; Account B uses the
      // unchanged 20% power rule cut to fit room.
      var floorProbe = isAProbe
        ? liveARoomGuardFloor(probeAcct)
        : Risk.LIVE_EQUITY_FLOOR_USD;
      var probeRoomA = isAProbe && Number(probeAcct.equity) > 0 && floorProbe !== null ? Math.max(0, Number(probeAcct.equity) - floorProbe) : 0;
      var sizing = isAProbe
        ? (PAGE_INSTRUMENT.id === 'btc'
          ? Risk.sizeBtcOrder({ equity: probeAcct.equity, floorEquity: floorProbe, entryPrice: ref, stopPrice: stop })
          : (probeRoomA > 0 ? Risk.sizeFixedRisk({ riskUsd: Math.floor(probeRoomA * Risk.RISK_FRACTION_DEFAULT * 100 + 1e-9) / 100, entryPrice: ref, stopPrice: stop, equity: probeAcct.equity, roomUsd: probeRoomA }) : { ok: false }))
        : (PAGE_INSTRUMENT.id === 'btc' ? { ok: false, reason: 'BTC-PERP live branch is Account A only' } : Risk.sizeLiveOrder({ equity: probeAcct.equity, floorEquity: floorProbe, entryPrice: ref, stopPrice: stop }));
      var probeLot = sizing.ok ? sizing.lots : Risk.MIN_LOT;
      var prep = await exProbe.prepareTicket({ side: side, lot: probeLot, modelLot: probeLot, entry_type: 'market', entry: null, stop: stop, target: target, refPrice: ref, equity: probeAcct.equity });
      var payload = Risk.buildOrderPayload(d, probeLot);
      var plan = null;
      var prepError = null;
      if (prep.ok) {
        plan = prep.plan;
        if (plan && plan.payload) payload = plan.payload;
      } else prepError = prep.error;
      exProbe.resetTicket();
      var body = {
        event: 'dry_run',
        alert_id: isAProbe ? 'dry-run-probe-1001' : 'dry-run-probe',
        test: true,
        probe: true,
        sent: false,
        dry_run: true,
        live_account_number: probeAcctNum,
        account_number: probeAcct.accountNumber,
        account_id: probeAcct.accountId,
        instrument: PAGE_INSTRUMENT.id,
        symbol: PAGE_INSTRUMENT.data_symbol,
        data_symbol: PAGE_INSTRUMENT.data_symbol,
        display_symbol: PAGE_INSTRUMENT.display_symbol,
        taker_fee_rate: PAGE_INSTRUMENT.taker_fee_rate,
        contract_size: PAGE_INSTRUMENT.contract_size,
        side: side,
        lot: probeLot,
        requested_lot: probeLot,
        target_lots: probeLot,
        preview_lots: plan && plan.preview_lots !== undefined ? plan.preview_lots : null,
        fill_lots: null,
        size_method: plan ? plan.size_method : null,
        slider_percent: plan ? plan.slider_percent : null,
        slider_method: plan ? plan.slider_method : null,
        slider_min_percent: plan ? plan.slider_min_percent : null,
        slider_step_percent: plan ? plan.slider_step_percent : null,
        slider_meta: plan ? plan.slider_meta : null,
        slider_attempts: plan ? plan.slider_attempts : null,
        slider_fallback_reason: plan ? plan.slider_fallback_reason : null,
        amount_usd: plan ? plan.amountUsd : null,
        model_decision: d,
        sizing: sizing,
        risk_cap: probeCap,
        max_drawdown_limit: probeAcct.maxDrawdownLimit,
        ref_price: ref,
        payload: payload,
        ticket_plan: plan,
        ticket_prepare_error: prepError,
        at: new Date().toISOString(),
        note: 'DRY-RUN PAYLOAD PROBE (test) on Account ' + probeAcctNum + ': ticket fields were filled by the real path, preview read from Vest, then reset. Submit was NOT clicked. Nothing was sent.',
      };
      var r = await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: body });
      if (r && r.ok && r.data && r.data.ok) {
        showToast('Dry-run payload logged (sent NOTHING).' + (prepError ? ' Ticket note: ' + prepError : ' Exact payload saved.'), prepError ? 'warn' : 'ok');
        await loadStateFromServer(false);
      } else {
        showToast('Dry-run probe not saved: local server offline.', 'err');
      }
    } catch (e) {
      showToast('Dry-run probe failed: ' + ((e && e.message) || e), 'err');
    } finally {
      try { if (exProbe) exProbe.resetTicket(); else EXEC.resetTicket(); } catch (eRst) {}
      if (isAProbe && state.power) {
        try { await ensureAccountSelected(Risk.ACCOUNT_NUMBER); await sleep(350); } catch (eSw) {}
      }
      state.testBusy = false;
      state.liveIntentGate = false;
      state.execBusy = false;
      syncTestButtons();
      renderHeader();
    }
  }

  // Alert building, chart drawing and saving
  // ---------------------------------------------------------------------------
  function makeAlertId(closeMs, isTest) {
    var p = Engine.nyParts(closeMs);
    var rand = Math.random().toString(36).slice(2, 6);
    return (isTest ? 'test-' : 'alert-') + '' + p.y + pad2(p.m) + pad2(p.d) + '-' + pad2(p.H) + pad2(p.M) + '-' + rand;
  }

  function buildJournalAlert(engineAlert, bars1m, settingsN, isTest, id) {
    var bar = bars1m[bars1m.length - 1];
    var closeMs = bar.t + Engine.BAR_MS;
    var ctx = Engine.analyzeBar(bars1m, settingsN);
    var pClose = Engine.nyParts(closeMs);
    var recent = bars1m.slice(-60).map(function (b) {
      return { t: b.t, open_time_ny: Engine.formatNY(b.t), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
    });
    var activeFvgs = (ctx ? ctx.fvgs : []).slice(-15).map(function (z) {
      return {
        id: z.id,
        direction: z.dir,
        low: z.low,
        high: z.high,
        gap: round4(z.gap),
        atr: round4(z.atr),
        created_bar_open_ny: Engine.formatNY(z.createdBarT),
      };
    });
    var accts = state.accounts.map(function (a) {
      return {
        account: a.number || null,
        type: a.type || null,
        target: a.target !== undefined ? a.target : null,
        price_paid: a.pricePaid !== undefined ? a.pricePaid : null,
        balance: a.balance !== undefined ? a.balance : null,
        left: a.left !== undefined ? a.left : null,
        made: a.made !== undefined ? a.made : null,
        tradeable: a.tradeable !== undefined ? a.tradeable : null,
        status: a.status || null,
        source: a.source || 'manual',
        read_at: a.readAt || null,
      };
    });
    var zone = null;
    if (engineAlert.zone) {
      zone = {
        low: engineAlert.zone.low,
        high: engineAlert.zone.high,
        direction: engineAlert.zone.direction || null,
        fvg_id: engineAlert.zone.fvg_id || null,
        created_bar_time: engineAlert.zone.created_bar_time || null,
      };
    }
    return {
      id: id,
      schema: 'vest-bot-journal-v3',
      stage: 3,
      read_only: false,
      trading_enabled: false,
      test: !!isTest,
      created_at: new Date().toISOString(),
      created_at_ny: Engine.formatNY(Date.now()),
      symbol: 'NAS100-PERP',
      data_symbol: 'NDX-USD-PERP',
      session: {
        ny_date: Risk.tradingDayKey(closeMs),
        alert_window_ny: 'Sun 18:00 ET - Fri 16:00 ET; closed daily 16:00-18:00 ET',
        premarket_ny: 'available 04:00-16:00 ET (built from 04:00-09:30 ET bars)',
        day_reset_et: '16:00',
      },
      level_type: engineAlert.level_type,
      level_label: engineAlert.level_label,
      level_key: engineAlert.level_key,
      level: round4(engineAlert.level_price),
      level_price: round4(engineAlert.level_price),
      zone: zone,
      direction_hint: engineAlert.direction,
      price: bar.c,
      close_price: bar.c,
      candle_close_ny: Engine.formatNY(closeMs),
      candle: {
        open_time: bar.t,
        close_time: closeMs,
        open_time_iso: new Date(bar.t).toISOString(),
        close_time_iso: new Date(closeMs).toISOString(),
        open_time_ny: Engine.formatNY(bar.t),
        close_time_ny: Engine.formatNY(closeMs),
        open: bar.o,
        high: bar.h,
        low: bar.l,
        close: bar.c,
        volume: bar.v,
      },
      atr_14: ctx && ctx.atr !== null ? round4(ctx.atr) : null,
      settings: {
        fvg_atr_multiple: settingsN.fvg_atr_multiple,
        active_release_bars: settingsN.active_release_bars,
        rearm_bars: settingsN.rearm_bars,
        atr_period: 14,
        round_step: 100,
        alert_window_ny: 'Sun 18:00 ET - Fri 16:00 ET; closed daily 16:00-18:00 ET',
        premarket_ny: 'available 04:00-16:00 ET (built from 04:00-09:30 ET bars)',
        day_reset_et: '16:00',
        timezone: 'America/New_York',
      },
      premarket: ctx && ctx.premarket ? {
        high: ctx.premarket.high,
        low: ctx.premarket.low,
        bars: ctx.premarket.bars,
        first_bar_open_ny: ctx.premarket.first_bar_open_ny,
        last_bar_open_ny: ctx.premarket.last_bar_open_ny,
      } : null,
      active_fvgs: activeFvgs,
      quote: currentQuote(),
      recent_1m_bars: recent,
      accounts: accts,
      decision: null,
      outcome: null,
      execution: null,
      test_note: isTest ? 'Forced test alert from the panel. Uses the latest closed 1m candle and the nearest 100-point level. Ignores the NY alert window and cooldowns. This is not a live market touch.' : null,
      chart_errors: [],
    };
  }

  async function createAndSaveAlert(engineAlert, hist, isTest) {
    var settingsN = Engine.normalizeSettings(state.settings);
    var bars1m = hist.slice(-1000);
    var bar = bars1m[bars1m.length - 1];
    var closeMs = bar.t + Engine.BAR_MS;
    var id = makeAlertId(closeMs, isTest);
    var alertObj = buildJournalAlert(engineAlert, bars1m, settingsN, isTest, id);
    var chartErrors = [];
    var built = Engine.buildChartLevels(bars1m, settingsN, engineAlert);
    var levels = built.levels || [];
    var chartAlert = {
      price: engineAlert.level_price,
      zone: engineAlert.zone || null,
      level_type: engineAlert.level_type,
      level_label: engineAlert.level_label,
      test: !!isTest,
      close: bar.c,
      close_ny: Engine.formatNY(closeMs),
      created_bar_time: engineAlert.zone && engineAlert.zone.created_bar_time ? engineAlert.zone.created_bar_time : null,
    };

    var fetched = await Promise.allSettled([
      fetchClosedForTf('15m', 15 * 60000, closeMs, 64),
      fetchClosedForTf('5m', 5 * 60000, closeMs, 78),
    ]);
    var bars15 = fetched[0].status === 'fulfilled' ? fetched[0].value : null;
    var bars5 = fetched[1].status === 'fulfilled' ? fetched[1].value : null;
    if (!bars15) chartErrors.push('15m: ' + ((fetched[0].reason && fetched[0].reason.message) || 'fetch failed'));
    if (!bars5) chartErrors.push('5m: ' + ((fetched[1].reason && fetched[1].reason.message) || 'fetch failed'));

    var images = [];
    function drawOne(tf, bars, count) {
      if (!bars || !bars.length) {
        if (tf === '1m') chartErrors.push('1m: no closed bars');
        return;
      }
      try {
        var canvas = document.createElement('canvas');
        Chart.drawAlertChart(canvas, {
          timeframe: tf,
          bars: bars.slice(-count),
          levels: levels,
          alert: chartAlert,
          settings: settingsN,
          generated_at: new Date().toISOString(),
        });
        var dataUrl = canvas.toDataURL('image/png');
        if (typeof dataUrl === 'string' && dataUrl.indexOf('data:image/png;base64,') === 0) {
          images.push({ timeframe: tf, dataUrl: dataUrl });
        } else {
          chartErrors.push(tf + ': canvas returned no PNG');
        }
      } catch (e) {
        chartErrors.push(tf + ': draw failed ' + ((e && e.message) || e));
      }
    }
    drawOne('15m', bars15, 64);
    drawOne('5m', bars5, 78);
    drawOne('1m', bars1m, 130);
    alertObj.chart_errors = chartErrors;

    var r = await bgSend({ type: 'server', method: 'POST', path: '/api/alerts', body: { alert: alertObj, images: images } });
    var saved = !!(r && r.ok && r.data && r.data.ok);
    var entry = saved ? r.data.entry || null : null;
    if (saved) {
      state.serverOnline = true;
      state.serverLoaded = true;
    } else {
      state.serverOnline = false;
      state.pending.push({ alert: alertObj, images: images });
      if (state.pending.length > 20) state.pending.shift();
    }

    var ui = toUiAlert(entry || alertObj);
    ui.saved = saved;
    state.logAlerts.unshift(ui);
    state.logAlerts = state.logAlerts.slice(0, LOG_LIMIT);
    state.lastAlertAt = Date.now();
    renderHeader();
    renderLog();
    renderLogMeta();
    renderFooter();

    if (saved) {
      state.pendingAlert = { alert_id: id, test: !!isTest, created_at: new Date().toISOString(), expires_at_ms: Date.now() + CHAT_DECISION_WAIT_MS, timeout_ms: CHAT_DECISION_WAIT_MS, remaining_ms: CHAT_DECISION_WAIT_MS };
      startDecisionWait(id);
      renderStatus();
      showToast((isTest ? 'Test alert' : 'Alert') + ' saved: journal + ' + images.length + ' chart PNG' + (images.length === 1 ? '' : 's') + (chartErrors.length ? ' (' + chartErrors.length + ' chart issue)' : '') + '. Waiting for chat decision (up to ' + Math.round(CHAT_DECISION_WAIT_MS / 1000) + 's)…', 'ok');
    } else {
      showToast('Alert not saved: local server offline. It will retry. Run: node server.mjs', 'err');
    }
    return ui;
  }

  async function flushPending() {
    var guard = 0;
    while (state.pending.length && guard < 3) {
      guard++;
      var item = state.pending[0];
      var r = await bgSend({ type: 'server', method: 'POST', path: '/api/alerts', body: { alert: item.alert, images: item.images } });
      if (!r || !r.ok || !r.data || !r.data.ok) {
        state.serverOnline = false;
        renderFooter();
        break;
      }
      state.pending.shift();
      state.serverOnline = true;
      state.serverLoaded = true;
      var entry = r.data.entry || null;
      if (entry) {
        var ui = toUiAlert(entry);
        ui.saved = true;
        var idx = -1;
        for (var i = 0; i < state.logAlerts.length; i++) {
          if (state.logAlerts[i].id === ui.id) {
            idx = i;
            break;
          }
        }
        if (idx >= 0) state.logAlerts[idx] = ui;
        else {
          state.logAlerts.unshift(ui);
          state.logAlerts = state.logAlerts.slice(0, LOG_LIMIT);
        }
        renderLog();
        renderLogMeta();
        renderHeader();
        renderFooter();
        startDecisionWait(ui.id);
        showToast('Pending alert saved to journal. Waiting for chat decision…', 'ok');
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Vest readback, outcome and guarded execution (Stage 3)
  // ---------------------------------------------------------------------------
  function round6(v) {
    return Math.round(Number(v) * 1e6) / 1e6;
  }

  function round4(v) {
    return Math.round(Number(v) * 10000) / 10000;
  }

  // Open time of state.openTrade. Both opened_at (stored) and openedAt are
  // accepted so old records and server-rehydrated trades resolve correctly.
  function tradeOpenedMs(t) {
    if (!t || typeof t !== 'object') return NaN;
    var v = t.openedAt !== undefined && t.openedAt !== null ? t.openedAt : t.opened_at;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v) { var ms = Date.parse(v); if (Number.isFinite(ms)) return ms; }
    if (t.openedAtMs !== undefined && Number.isFinite(Number(t.openedAtMs))) return Number(t.openedAtMs);
    return NaN;
  }

  function extractApiTrades(resp) {
    var out = [];
    var seen = {};
    function add(o) {
      var t = normalizeApiTrade(o);
      if (!t) return;
      var key = (t.id || '') + '|' + (t.executed_ms || 0) + '|' + t.price + '|' + t.lot + '|' + t.action;
      if (seen[key]) return;
      seen[key] = true;
      out.push(t);
    }
    function walk(node, depth) {
      if (!node || depth > 6) return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) {
          var item = node[i];
          if (item && typeof item === 'object' && !Array.isArray(item) && looksLikeTrade(item)) add(item);
          else walk(item, depth + 1);
        }
      } else if (typeof node === 'object') {
        if (looksLikeTrade(node)) { add(node); return; }
        var keys = Object.keys(node);
        for (var k = 0; k < keys.length; k++) walk(node[keys[k]], depth + 1);
      }
    }
    walk(resp, 0);
    return out;
  }

  function looksLikeTrade(o) {
    if (!o || typeof o !== 'object') return false;
    var hasPrice = o.executedPrice !== undefined || o.price !== undefined || o.avgPrice !== undefined || o.fillPrice !== undefined;
    var hasSize = o.executedSize !== undefined || o.size !== undefined || o.quantity !== undefined || o.qty !== undefined;
    var hasMeta = o.fee !== undefined || o.realizedPnl !== undefined || o.executedAt !== undefined || o.side !== undefined || o.orderType !== undefined || o.order_type !== undefined;
    return !!(hasPrice && hasSize && hasMeta);
  }

  function normalizeApiTrade(o) {
    var price = toNum(o.executedPrice !== undefined ? o.executedPrice : o.avgPrice !== undefined ? o.avgPrice : o.fillPrice !== undefined ? o.fillPrice : o.price);
    var lot = toNum(o.executedSize !== undefined ? o.executedSize : o.size !== undefined ? o.size : o.quantity !== undefined ? o.quantity : o.qty);
    if (!(price > 0) || !(lot > 0)) return null;
    var fee = toNum(o.fee !== undefined ? o.fee : o.feeAmount !== undefined ? o.feeAmount : o.feeUsd !== undefined ? o.feeUsd : o.fee_usd);
    var realized = toNum(o.realizedPnl !== undefined ? o.realizedPnl : o.realized_pnl !== undefined ? o.realized_pnl : o.pnl);
    var value = toNum(o.executedValue !== undefined ? o.executedValue : o.value);
    var tsRaw = o.executedAt !== undefined ? o.executedAt : o.createdAt !== undefined ? o.createdAt : o.updatedAt !== undefined ? o.updatedAt : o.timestamp !== undefined ? o.timestamp : o.time;
    var ms = null;
    if (typeof tsRaw === 'number') ms = tsRaw < 1e12 ? Math.round(tsRaw * 1000) : Math.round(tsRaw);
    else if (typeof tsRaw === 'string') { var parsed = Date.parse(tsRaw); if (Number.isFinite(parsed)) ms = parsed; }
    var sideRaw = String(o.side !== undefined ? o.side : o.orderSide !== undefined ? o.orderSide : o.direction !== undefined ? o.direction : '').toLowerCase();
    var typeRaw = String(o.type !== undefined ? o.type : o.orderType !== undefined ? o.orderType : o.order_type !== undefined ? o.order_type : o.kind !== undefined ? o.kind : '').toLowerCase();
    var action = null;
    if (/buy|bid/.test(typeRaw) || /buy|bid/.test(sideRaw)) action = 'buy';
    if (/sell|ask/.test(typeRaw) || /sell|ask/.test(sideRaw)) action = 'sell';
    var reason = o.reason !== undefined ? o.reason : o.closeReason !== undefined ? o.closeReason : o.close_reason;
    var isExit = o.reduces === true || o.reduceOnly === true || o.reduce_only === true || /close|reduce|take_profit|stop_loss/.test(typeRaw) || /self|stop|take|manual/i.test(String(reason || ''));
    return {
      source: 'api',
      id: o.id !== undefined ? String(o.id) : o.tradeId !== undefined ? String(o.tradeId) : null,
      order_id: o.orderId !== undefined ? String(o.orderId) : o.order_id !== undefined ? String(o.order_id) : null,
      position_id: o.positionId !== undefined ? String(o.positionId) : o.position_id !== undefined ? String(o.position_id) : null,
      symbol: o.symbol || null,
      account_id: o.accountId || o.account_id || null,
      action: action,
      is_exit: isExit,
      lot: lot,
      price: price,
      value: value,
      realized_pnl: realized,
      fee: fee,
      executed_ms: ms,
      reason: reason ? String(reason) : '',
      raw: o,
    };
  }

  function parseVestLocalTime(s) {
    if (!s) return null;
    var direct = Date.parse(s);
    if (Number.isFinite(direct)) return direct;
    var m = String(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s*([APap][Mm])?$/);
    if (!m) return null;
    var hh = Number(m[4]);
    var ap = (m[7] || '').toLowerCase();
    if (ap === 'pm' && hh < 12) hh += 12;
    if (ap === 'am' && hh === 12) hh = 0;
    var d = new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2]), hh, Number(m[5]), Number(m[6]));
    var ms = d.getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  function parseDomTradeRow(row, accountId) {
    var rowAcctId = accountId || Risk.ACCOUNT_ID;
    var txt = normText(row && (row.text || (row.cells || []).join(' ')));
    if (!txt || !pageSymbolMatches(PAGE_INSTRUMENT.display_symbol) || txt.toUpperCase().indexOf(PAGE_INSTRUMENT.display_symbol.toUpperCase()) < 0) return null;
    var action = null;
    if (/Market\s+Buy/i.test(txt)) action = 'buy';
    else if (/Market\s+Sell/i.test(txt)) action = 'sell';
    else if (row.cells) {
      for (var c = 0; c < row.cells.length; c++) {
        if (/^Buy$/i.test(row.cells[c])) action = 'buy';
        if (/^Sell$/i.test(row.cells[c])) action = 'sell';
      }
    }
    var isExit = /On\s+(Long|Short)/i.test(txt);
    var size = null, price = null, value = null, realized = null, fee = null, timeStr = null, reason = '', id = null, timeMs = null;
    // Realized PnL can be "+$1.37", "-$0.05" or "$0.00" on the Vest table.
    var m = txt.match(/(\d+(?:\.\d+)?)\s+\$([\d,]+(?:\.\d+)?)\s+\$([\d,]+(?:\.\d+)?)\s+([+-]?\$[\d,]+(?:\.\d+)?|\$?0\.00|--|-)?\s*(\$[\d,]+(?:\.\d+)?)\s+(\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}:\d{2}(?:\s*[APap][Mm])?)\s*(.*)$/);
    if (m) {
      size = toNum(m[1]);
      price = toNum(m[2]);
      value = toNum(m[3]);
      realized = m[4] ? toNum(m[4]) : null;
      fee = toNum(m[5]);
      timeStr = m[6];
      var rest = normText(m[7] || '');
      var parts = rest.split(' ');
      if (parts.length && /(\.\.\.|[0-9a-f]{6,})/i.test(parts[parts.length - 1])) {
        id = parts.pop();
      }
      reason = normText(parts.join(' '));
      timeMs = parseVestLocalTime(timeStr);
    } else if (row && row.cells && row.cells.length) {
      for (var i = 0; i < row.cells.length; i++) {
        var ct = row.cells[i];
        if (size === null && /^\d+\.\d+$/.test(ct)) size = toNum(ct);
        else if (size !== null && price === null && /^\$[\d,]+\.\d+$/.test(ct)) price = toNum(ct);
        else if (price !== null && value === null && /^\$[\d,]+\.\d+$/.test(ct)) value = toNum(ct);
        else if (value !== null && realized === null && /[+-]?\$[\d,]+\.\d+$/.test(ct)) realized = toNum(ct);
        else if (realized !== null && fee === null && /^\$[\d,]+\.\d+$/.test(ct)) fee = toNum(ct);
        else if (timeStr === null && /^\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}:\d{2}(?:\s*[APap][Mm])?$/.test(ct)) {
          timeStr = ct;
          timeMs = parseVestLocalTime(ct);
        } else if (/Self-requested|Stop Loss|Take Profit|Liquidation|N\/A/i.test(ct)) reason = ct;
      }
      if (row.cells.length) {
        var last = row.cells[row.cells.length - 1];
        if (last && /(\.\.\.|[0-9a-f]{6,})/i.test(last) && last !== timeStr) id = last;
      }
    }
    if (!(price > 0) || !(size > 0)) return null;
    return {
      source: 'dom',
      id: id,
      order_id: id,
      position_id: null,
      symbol: PAGE_INSTRUMENT.data_symbol,
      account_id: rowAcctId,
      action: action,
      is_exit: isExit,
      lot: size,
      price: price,
      value: value,
      realized_pnl: realized,
      fee: fee,
      executed_ms: timeMs,
      reason: reason,
      raw_text: txt,
    };
  }

  async function readVestTradeHistory(accountNumber) {
    var acctNum = String(accountNumber || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    var exH = execFor(acctNum);
    var wantId = ACCOUNT_IDS[acctNum] || Risk.ACCOUNT_ID;
    var start = Date.now();
    var clicked = await exH.clickAccountTab('trade_history');
    await sleep(1200);
    var apiItems = [];
    var apiPath = null;
    function scanNet(sinceAt) {
      // Prefer the Trade History endpoint; also accept any observed history,
      // positions or executions GET response that carries fill fields.
      for (var pass = 0; pass < 2 && !apiItems.length; pass++) {
        for (var i = state.netLog.length - 1; i >= 0; i--) {
          var e = state.netLog[i];
          if (!e || e.method !== 'GET' || !e.path) continue;
          if (sinceAt && e.at < sinceAt - 800) continue;
          if (pass === 0) {
            if (e.path !== '/v3/history/trades') continue;
          } else if (!/^\/v3\/(history\/|executions|positions\/history|positions$)/.test(e.path)) {
            continue;
          }
          var parsed = [];
          try { parsed = extractApiTrades(e.response); } catch (err) { parsed = []; }
          if (parsed.length) { apiPath = e.path; return parsed; }
        }
      }
      return [];
    }
    function filterAcct(items) {
      var out = (items || []).filter(function (it) { return !it || !it.symbol || pageSymbolMatches(it.symbol); });
      if (acctNum !== Risk.ACCOUNT_A_NUMBER) return out;
      return out.filter(function (it) { return !it || !it.account_id || String(it.account_id) === String(wantId); });
    }
    apiItems = filterAcct(scanNet(start));
    if (!apiItems.length) apiItems = filterAcct(scanNet(0));
    var domItems = [];
    function readRows() {
      domItems = [];
      try {
        var rows = exH.readTradeHistoryDom();
        for (var k = 0; k < rows.length; k++) {
          var p = parseDomTradeRow(rows[k], wantId);
          if (p) domItems.push(p);
        }
      } catch (err) {}
      return domItems;
    }
    readRows();
    // The virtual table can render a moment after the tab click. Poll briefly
    // so a fresh fill is read from the platform instead of guessed.
    if (clicked) {
      for (var wait = 0; wait < 8 && !domItems.length && !apiItems.length; wait++) {
        await sleep(350);
        readRows();
        if (!apiItems.length) apiItems = filterAcct(scanNet(start));
      }
    }
    if (clicked) {
      try { await exH.clickAccountTab('positions'); } catch (e3) {}
    }
    return { api_items: apiItems, dom_items: domItems, api_path: apiPath, items: domItems.length ? domItems.concat(apiItems) : apiItems, clicked: clicked, read_at: Date.now() };
  }

  function findTradeLegs(items, opts) {
    var side = opts.side === 'short' ? 'short' : 'long';
    var entryAction = side === 'long' ? 'buy' : 'sell';
    var exitAction = side === 'long' ? 'sell' : 'buy';
    var since = Number(opts.since) || 0;
    var list = (items || []).filter(function (it) {
      if (!it || !(it.price > 0) || !(it.lot > 0)) return false;
      if (it.executed_ms && it.executed_ms < since) return false;
      return true;
    });
    list.sort(function (a, b) {
      return (a.executed_ms || 0) - (b.executed_ms || 0);
    });
    var entryCands = list.filter(function (it) {
      if (it.is_exit === true) return false;
      if (it.action && it.action !== entryAction) return false;
      return true;
    });
    var exitCands = list.filter(function (it) {
      if (it.action && it.action !== exitAction) return false;
      return it.is_exit === true || !it.action || (entryCands.length === 0) || true;
    });
    var entry = entryCands.length ? entryCands[entryCands.length - 1] : null;
    var minExitMs = entry && entry.executed_ms ? entry.executed_ms : since;
    var exits = exitCands.filter(function (it) {
      if (it.executed_ms && it.executed_ms < minExitMs) return false;
      if (entry && it.executed_ms && entry.executed_ms && it.executed_ms === entry.executed_ms) return false;
      return true;
    });
    // Prefer explicit exit rows (reduce / On Long-Short / close reason).
    var explicit = exits.filter(function (it) { return it.is_exit === true; });
    var exit = explicit.length ? explicit[explicit.length - 1] : exits.length ? exits[exits.length - 1] : null;
    return { entry: entry, exit: exit };
  }

  function mapExitReason(rawReason, hint) {
    var r = String(rawReason || '').toLowerCase();
    if (r.indexOf('stop') >= 0) return 'stop';
    if (r.indexOf('take') >= 0 || r.indexOf('target') >= 0 || r.indexOf('profit') >= 0) return 'target';
    if (r.indexOf('liq') >= 0) return 'liquidation_external';
    if (r.indexOf('self') >= 0 || r.indexOf('user') >= 0 || r.indexOf('manual') >= 0) return 'manual_ui';
    if (hint) return hint;
    return 'closed_on_vest';
  }

  async function finalizeOpenTrade(reasonHint, accountNumber) {
    var acctNum = String(accountNumber || (state.openTrade && state.openTrade.account_number) || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    var exF = execFor(acctNum);
    var t = getOpenTrade(acctNum);
    if (!t) return false;
    var openedMs = tradeOpenedMs(t);
    if (!Number.isFinite(openedMs)) openedMs = Date.now();
    var hist = null;
    var legs = { entry: null, exit: null };
    var acct = null;
    for (var attempt = 0; attempt < 5; attempt++) {
      hist = await readVestTradeHistory(acctNum);
      legs = findTradeLegs(hist.items, { side: t.side, since: openedMs - 180000 });
      acct = liveAccountInfo(acctNum);
      var balMoved = acct.equity !== null && t.balance_before !== null && t.balance_before !== undefined && Math.abs(Number(acct.equity) - Number(t.balance_before)) > 1e-9;
      if (legs.exit || balMoved) break;
      if (hist && hist.clicked === false) break;
      await sleep(700);
    }
    var entryLeg = legs.entry || null;
    var exitLeg = legs.exit || null;
    if (!exitLeg) {
      var stillOpen = false;
      if (isAccountSelected(acctNum)) {
        try { stillOpen = exF.getPositionIndicators().hasOpenPosition === true; } catch (eS) { stillOpen = false; }
      }
      if (stillOpen) return false; // position is still there; keep managing
      // Page is flat and no bracket order remains. If Vest history has not
      // rendered yet, record only what Vest shows (never invent prices).
    }
    var entryPrice = entryLeg && entryLeg.price ? entryLeg.price : (t.entry_price !== null && t.entry_price !== undefined && Number.isFinite(Number(t.entry_price)) ? Number(t.entry_price) : null);
    var exitPrice = exitLeg && exitLeg.price ? exitLeg.price : null;
    var entryFee = entryLeg && entryLeg.fee !== null && entryLeg.fee !== undefined ? Number(entryLeg.fee) : (t.entry_fee !== null && t.entry_fee !== undefined && Number.isFinite(Number(t.entry_fee)) ? Number(t.entry_fee) : null);
    var exitFee = exitLeg && exitLeg.fee !== null && exitLeg.fee !== undefined ? Number(exitLeg.fee) : null;
    var fees = null;
    if (entryFee !== null && exitFee !== null) fees = round6(entryFee + exitFee);
    else if (entryFee !== null) fees = round6(entryFee);
    else if (exitFee !== null) fees = round6(exitFee);
    var balanceBefore = t.balance_before !== null && t.balance_before !== undefined ? Number(t.balance_before) : null;
    var balanceAfter = acct && acct.equity !== null && acct.equity !== undefined ? Number(acct.equity) : null;
    var equityChange = balanceBefore !== null && balanceAfter !== null && Math.abs(balanceAfter - balanceBefore) > 1e-9 ? round6(balanceAfter - balanceBefore) : null;
    var equityReadbackAfter = balanceAfter;
    var realizedPricePnl = exitLeg && exitLeg.realized_pnl !== null && exitLeg.realized_pnl !== undefined ? round6(Number(exitLeg.realized_pnl)) : null;
    if (realizedPricePnl === null && exitLeg && entryPrice !== null && exitPrice !== null && t.lot) {
      realizedPricePnl = round6((exitPrice - entryPrice) * Number(t.lot) * (t.side === 'short' ? -1 : 1));
    }
    // Net P&L for the scorecard: prefer the verified price P&L minus fees.
    // An equity readback that is off by more than the price move (for example
    // /v3/accounts amount excluding locked margin) must never become P&L.
    var priceNetPnl = realizedPricePnl !== null ? round6(realizedPricePnl - (fees !== null ? fees : 0)) : null;
    var equityChangeUsable = equityChange !== null && (priceNetPnl === null || Math.abs(equityChange - priceNetPnl) <= Math.max(1, Math.abs(priceNetPnl) * 0.05));
    var equityReadbackRejected = equityChange !== null && priceNetPnl !== null && !equityChangeUsable;
    if (equityReadbackRejected && balanceBefore !== null) {
      balanceAfter = round6(balanceBefore + priceNetPnl);
      equityChange = round6(balanceAfter - balanceBefore);
    }
    var pnl = equityChangeUsable && equityChange !== null ? equityChange : priceNetPnl;
    var pnlSource = equityReadbackRejected
      ? 'Vest Trade History realized PnL minus fees (equity readback $' + (equityReadbackAfter !== null ? equityReadbackAfter : '?') + ' rejected)'
      : (equityChangeUsable && equityChange !== null
        ? 'Vest platform equity before/after ($' + balanceBefore + ' -> $' + balanceAfter + ')'
        : (priceNetPnl !== null ? 'Vest Trade History realized PnL minus fees' : (equityChange !== null ? 'Vest platform equity before/after ($' + balanceBefore + ' -> $' + balanceAfter + ')' : null)));
    var plannedRisk = Number(t.planned_risk_usd);
    var rMultiple = pnl !== null && Number.isFinite(plannedRisk) && plannedRisk > 0 ? round4(pnl / plannedRisk) : null;
    var manageExit = t.manage_exit && typeof t.manage_exit === 'object' ? t.manage_exit : null;
    var exitReason = manageExit ? String(manageExit.reason_code || 'managed_exit') : mapExitReason(exitLeg ? exitLeg.reason : '', reasonHint);
    var exitMs = exitLeg && exitLeg.executed_ms ? Number(exitLeg.executed_ms) : null;
    var closedIso = exitMs && Number.isFinite(exitMs) ? new Date(exitMs).toISOString() : new Date().toISOString();
    var outcome = {
      closed: true,
      live: t.live === true,
      account_number: acctNum,
      account_id: ACCOUNT_IDS[acctNum] || Risk.ACCOUNT_ID,
      instrument: t.instrument || PAGE_INSTRUMENT.id,
      symbol: t.symbol || PAGE_INSTRUMENT.data_symbol,
      data_symbol: t.data_symbol || PAGE_INSTRUMENT.data_symbol,
      paper_call_id: t.paper_call_id || null,
      intent_id: t.intent_id || null,
      side: t.side,
      lot: t.lot,
      entry_price: entryPrice,
      entry_price_source: entryLeg ? 'Vest Trade History readback' : (t.entry_price_source || null),
      exit_price: exitPrice,
      exit_price_source: exitLeg ? 'Vest Trade History readback' : null,
      stop: t.stop,
      target: t.target,
      exit_reason: exitReason,
      exit_reason_raw: exitLeg ? exitLeg.reason || null : null,
      exit_reason_hint: manageExit ? ('management: ' + String(manageExit.reason || manageExit.reason_code || '').slice(0, 200)) : (reasonHint || null),
      managed_exit: manageExit ? {
        reason_code: manageExit.reason_code || null,
        reason: manageExit.reason || null,
        trail_level: manageExit.trail_level !== undefined ? manageExit.trail_level : null,
        trigger_price: manageExit.trigger_price !== undefined ? manageExit.trigger_price : null,
        request_id: manageExit.request_id || null,
        at: manageExit.at || null,
      } : null,
      exit_order_id: exitLeg && exitLeg.order_id ? exitLeg.order_id : null,
      fees_usd: fees,
      entry_fee_usd: entryFee,
      exit_fee_usd: exitFee,
      gross_realized_pnl_usd: realizedPricePnl,
      realized_pnl_usd: realizedPricePnl,
      realized_price_pnl_usd: realizedPricePnl,
      pnl_usd: pnl,
      net_pnl_usd: pnl,
      pnl_source: pnlSource,
      equity_before_usd: balanceBefore,
      equity_after_usd: balanceAfter,
      equity_change_usd: equityChange,
      equity_readback_after_usd: equityReadbackAfter,
      equity_readback_rejected: equityReadbackRejected,
      r_multiple: rMultiple,
      planned_risk_usd: Number.isFinite(plannedRisk) ? plannedRisk : null,
      balance_before: balanceBefore,
      balance_after: balanceAfter,
      opened_at: new Date(openedMs).toISOString(),
      closed_at: closedIso,
      bracket_attached: t.bracket_attached === true,
      bracket_verified: t.bracket_verified === true,
      entry_leg: entryLeg,
      exit_leg: exitLeg,
      readback_source: hist && hist.dom_items.length ? 'Vest Trade History table DOM + /v3/accounts' : hist && hist.api_items.length ? 'Vest ' + (hist.api_path || '/v3/history/trades') + ' + /v3/accounts' : 'Vest /v3/accounts only (history row not found)',
      readback_at: new Date().toISOString(),
      readback_missing_exit: !exitLeg,
      exit_unknown: exitPrice === null,
    };
    var alertId = t.alertId;
    setOpenTrade(acctNum, null);
    if (acctNum === Risk.ACCOUNT_NUMBER) {
      state.closeConfirmCount = 0;
      state.breachSince = 0;
      state.breachTag = null;
    }
    var r = await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'position_closed', ...(t.simB === true || t.route === 'simB' ? { route: 'simB', simB: true } : {}), journal_id: t.journal_id || null, alert_id: alertId, paper_call_id: t.paper_call_id || null, intent_id: t.intent_id || null, live: t.live === true, account_number: acctNum, account_id: ACCOUNT_IDS[acctNum] || Risk.ACCOUNT_ID, test: t.test === true, order_path_proof: false, outcome: outcome } });
    if (r && r.ok && r.data && r.data.ok) state.serverOnline = true;
    showToast('Account ' + acctLabel(acctNum) + ' closed ' + t.side + ' ' + t.lot + ' @ ' + (exitPrice !== null ? exitPrice : 'unread') + ': PnL ' + (pnl === null ? 'unread' : (pnl >= 0 ? '+$' : '-$') + Math.abs(pnl).toFixed(4)) + (rMultiple === null ? '' : ' (' + rMultiple + 'R)') + ' · ' + exitReason + '.', pnl !== null && pnl < 0 ? 'warn' : 'ok');
    renderAll();
    return true;
  }

  async function tryPendingExitReadback(pe) {
    if (!pe || typeof pe !== 'object' || !pe.journal_id) return false;
    var peAcct = String(pe.account_number || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    var peEx = execFor(peAcct);
    // Never run while a live trade is open on that account or an execution is in flight.
    if (getOpenTrade(peAcct) || state.execBusy || state.intentBusy) return false;
    if (state.pendingExitBusy) return false;
    var now = Date.now();
    if (state.lastPendingExitTryAt && now - state.lastPendingExitTryAt < 8000) return false;
    var detectedMs = pe.closed_at ? Date.parse(pe.closed_at) : 0;
    // Keep retrying historical pending closes for up to 24h (server restart/backfill).
    if (detectedMs && Number.isFinite(detectedMs) && now - detectedMs > 24 * 3600 * 1000) return false;
    state.lastPendingExitTryAt = now;
    state.pendingExitBusy = true;
    try {
      if (peAcct === Risk.ACCOUNT_A_NUMBER && !isAccountSelected('1001')) {
        var selPe = await ensureAccountSelected('1001');
        if (!selPe.ok) return false;
      }
      var hist = await readVestTradeHistory(peAcct);
      if (peAcct === Risk.ACCOUNT_A_NUMBER && state.power) { try { await EXEC.selectAccount(); } catch (eSw) {} }
      var openedMs = pe.opened_ms !== null && pe.opened_ms !== undefined && Number.isFinite(Number(pe.opened_ms)) ? Number(pe.opened_ms) : (pe.opened_at ? Date.parse(pe.opened_at) : 0);
      if (!Number.isFinite(openedMs)) openedMs = 0;
      var side = pe.side === 'short' ? 'short' : 'long';
      var legs = findTradeLegs(hist.items, { side: side, since: openedMs ? openedMs - 180000 : 0 });
      var exitLeg = legs.exit;
      if (!exitLeg || !(exitLeg.price > 0)) return false;
      var entryLeg = legs.entry;
      var entryPrice = entryLeg && entryLeg.price > 0 ? Number(entryLeg.price) : (pe.entry_price !== null && pe.entry_price !== undefined && Number.isFinite(Number(pe.entry_price)) ? Number(pe.entry_price) : null);
      var entryFee = entryLeg && entryLeg.fee !== null && entryLeg.fee !== undefined ? Number(entryLeg.fee) : (pe.entry_fee_usd !== null && pe.entry_fee_usd !== undefined && Number.isFinite(Number(pe.entry_fee_usd)) ? Number(pe.entry_fee_usd) : null);
      var exitFee = exitLeg.fee !== null && exitLeg.fee !== undefined ? Number(exitLeg.fee) : null;
      var fees = (entryFee !== null || exitFee !== null) ? round6((entryFee || 0) + (exitFee || 0)) : null;
      var lot = exitLeg.lot > 0 ? Number(exitLeg.lot) : (pe.lot !== null && pe.lot !== undefined && Number.isFinite(Number(pe.lot)) ? Number(pe.lot) : null);
      var exitPrice = Number(exitLeg.price);
      var realized = exitLeg.realized_pnl !== null && exitLeg.realized_pnl !== undefined ? round6(Number(exitLeg.realized_pnl)) : null;
      if (realized === null && entryPrice !== null && entryPrice > 0 && lot && lot > 0) {
        realized = round6((exitPrice - entryPrice) * lot * (side === 'short' ? -1 : 1));
      }
      var pnl = realized !== null ? round6(realized - (fees !== null ? fees : 0)) : null;
      var plannedRisk = Number(pe.planned_risk_usd);
      var rMultiple = pnl !== null && Number.isFinite(plannedRisk) && plannedRisk > 0 ? round4(pnl / plannedRisk) : null;
      var exitMs = exitLeg.executed_ms ? Number(exitLeg.executed_ms) : null;
      var closedIso = exitMs && Number.isFinite(exitMs) ? new Date(exitMs).toISOString() : (pe.closed_at || new Date().toISOString());
      var exitReason = mapExitReason(exitLeg.reason || '', 'closed_on_vest');
      var source = hist.dom_items && hist.dom_items.length ? 'Vest Trade History table DOM + /v3/accounts' : (hist.api_items && hist.api_items.length ? 'Vest ' + (hist.api_path || '/v3/history/trades') + ' + /v3/accounts' : 'Vest /v3/accounts only (history row not found)');
      var outcome = {
        closed: true, live: true, account_number: peAcct, account_id: ACCOUNT_IDS[peAcct] || Risk.ACCOUNT_ID,
        paper_call_id: pe.paper_call_id || null, journal_id: pe.journal_id, side: side, lot: lot,
        entry_price: entryPrice, entry_price_source: entryLeg ? 'Vest Trade History readback' : 'runtime open trade',
        exit_price: exitPrice, exit_price_source: 'Vest Trade History readback',
        stop: pe.stop !== undefined ? pe.stop : null, target: pe.target !== undefined ? pe.target : null,
        exit_reason: exitReason, exit_reason_raw: exitLeg.reason || null,
        exit_order_id: exitLeg.order_id || exitLeg.id || null,
        fees_usd: fees, entry_fee_usd: entryFee, exit_fee_usd: exitFee,
        gross_realized_pnl_usd: realized, realized_pnl_usd: realized, realized_price_pnl_usd: realized,
        pnl_usd: pnl, net_pnl_usd: pnl,
        pnl_source: realized !== null ? 'Vest Trade History readback (realized PnL minus fees)' : null,
        r_multiple: rMultiple, planned_risk_usd: Number.isFinite(plannedRisk) ? plannedRisk : null,
        opened_at: pe.opened_at || null, closed_at: closedIso,
        entry_leg: entryLeg || null, exit_leg: exitLeg,
        readback_source: source, readback_at: new Date().toISOString(),
        readback_missing_exit: false, exit_unknown: false,
      };
      var r = await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'exit_readback', live: true, account_number: peAcct, account_id: ACCOUNT_IDS[peAcct] || Risk.ACCOUNT_ID, journal_id: pe.journal_id, paper_call_id: pe.paper_call_id || null, outcome: outcome } });
      if (r && r.ok && r.data && r.data.ok) {
        state.lastStatusNote = 'Exit readback [Account ' + peAcct + ']: ' + pe.journal_id + ' @ ' + exitPrice + (pnl !== null ? ' · net $' + pnl : ' · PnL unknown');
        showToast('Account ' + peAcct + ' exit readback saved: ' + pe.journal_id + ' @ ' + exitPrice + (pnl !== null ? ' · PnL ' + (pnl >= 0 ? '+$' : '-$') + Math.abs(pnl).toFixed(2) : ' · PnL unknown') + '.', 'ok');
        renderAll();
        return true;
      }
      return false;
    } catch (err) {
      return false;
    } finally {
      state.pendingExitBusy = false;
    }
  }

  async function flattenOpenTrade(reason) {
    var t = state.openTrade;
    // Never flatten a position the bot did not open, and never flatten in paper mode.
    if (!t || !stopMayFlatten()) return true;
    var res = await EXEC.flattenAll();
    await sleep(1300);
    var ind = EXEC.getPositionIndicators();
    if (ind.hasOpenPosition) {
      await sleep(900);
      res = await EXEC.flattenAll();
      await sleep(1400);
      ind = EXEC.getPositionIndicators();
    }
    if (ind.hasOpenPosition) {
      await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'execution_error', alert_id: t ? t.alertId : null, error: 'Flatten failed: position still open after Flatten All + Confirm (' + reason + ')', reason: reason } });
      showToast('FLATTEN FAILED — position may still be open. Flatten manually on Vest NOW.', 'err');
      state.lastStatusNote = 'FLATTEN FAILED — check Vest';
      state.armed = false;
      state.running = false;
      renderAll();
      return false;
    }
    var done = await finalizeOpenTrade(reason);
    return done;
  }

  async function performStop(reason, opts) {
    if (state.stopBusy) return false;
    var rsn = String(reason || 'stop').slice(0, 120);
    var accountOnly = opts && opts.accountOnly ? String(opts.accountOnly) : null;
    // A stop_requested runtime repeats on every heartbeat; write the stop and
    // its incident only on a real transition (never repeat the same reason
    // while already stopped for it).
    if (!state.armed && !state.armedSimB && !state.running && !state.stopBusy && state.lastStopReason === rsn) return false;
    state.lastStopReason = rsn;
    state.lastStopAt = Date.now();
    state.stopBusy = true;
    try {
      var simWasArmed = state.armedSimB === true || !!(state.simB && state.simB.enabled === true && state.simB.armed === true);
      if (simWasArmed) {
        // STOP disarms the Account B sim route too (no flatten). Never touches Account A rules.
        await bgSend({ type: 'server', method: 'POST', path: '/api/arming', body: { arm: false, confirm_account: Risk.ACCOUNT_NUMBER, route: 'simB', reason: 'STOP pressed: ' + rsn } });
        state.armedSimB = false;
        if (state.simB) state.simB.armed = false;
      }
      state.armed = false;
      state.running = false;
      state.engineState = Engine.createState();
      state.lastProcessedBarT = null;
      // Disarm live trading at once. NEVER flatten positions here; any open
      // trade keeps its attached Vest stop/target bracket.
      var stopBody = { reason: rsn };
      if (accountOnly === Risk.ACCOUNT_NUMBER || accountOnly === Risk.ACCOUNT_A_NUMBER) stopBody.account_number = accountOnly;
      await bgSend({ type: 'server', method: 'POST', path: '/api/engine/stop', body: stopBody });
      var info = liveAccountInfo();
      var paper = isPaperMode();
      if (paper) {
        await recordPaperStopIncident(rsn, info);
      }
      if (state.runtime) {
        state.runtime.armed = false;
        state.runtime.paper_mode = true;
        state.runtime.dry_run = true;
        state.runtime.engine_running = false;
        state.runtime.stop_requested = true;
        state.runtime.stopped_reason = rsn;
      }
      if (accountOnly !== Risk.ACCOUNT_NUMBER) {
        state.armedA = false;
        if (state.liveA) state.liveA.armed = false;
      }
      if (opts && opts.silent) {
        if (!paper) state.lastStatusNote = 'Disarmed: ' + rsn + ' — no position flattened';
      } else {
        showToast(simWasArmed ? 'STOPPED (' + rsn + ') — sim route disarmed. No position flattened; open trade keeps its stop/target.' : (paper ? 'STOPPED (' + rsn + ') — paper loop off. No order or close sent.' : 'STOPPED (' + rsn + ') — live trading disarmed. No position flattened; open trade keeps its stop/target.'), 'warn');
      }
      renderAll();
      return true;
    } finally {
      state.stopBusy = false;
    }
  }

  async function waitForOrderEvent(clickedAt, timeoutMs) {
    var start = Date.now();
    while (Date.now() - start < timeoutMs) {
      for (var i = state.netLog.length - 1; i >= 0; i--) {
        var e = state.netLog[i];
        if (e && e.method === 'POST' && e.path === '/v3/positions/open' && e.at >= clickedAt - 1500) return e;
      }
      await sleep(180);
    }
    return null;
  }

  async function handleExecFailure(alert, error, extra) {
    var msg = String(error || 'execution error').slice(0, 400);
    var fAcct = String((extra && extra.account_number) || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    var fSimB = !!(extra && (extra.simB === true || extra.route === 'simB'));
    // Hard block: the sim route is Account B only, never Account A.
    if (fSimB) fAcct = Risk.ACCOUNT_NUMBER;
    var fEx = execFor(fAcct);
    try { fEx.resetTicket(); } catch (e) {}
    // Ticket-stage failure: the ticket was not filled and submit was not
    // clicked, so no order went out. That must not disarm the account: log it
    // as a ticket failure with its reason; arming stays the operator's decision.
    // Post-submit failures (no response, rejected, mismatch, bracket) still disarm.
    var ticketFailure = !!(extra && extra.ticket_failure === true && extra.position_opened !== true);
    // Only close OUR position if a fill happened and the bracket failed.
    // NEVER clicks Flatten All. Only on the account the order was sent to.
    var closeInfo = null;
    if (extra && extra.position_opened === true) {
      try { await ensureAccountSelected(fAcct); } catch (eSel) {}
      try { closeInfo = await fEx.closeOwnPosition(); } catch (e2) { closeInfo = { ok: false, error: String((e2 && e2.message) || e2) }; }
      if (closeInfo && closeInfo.flatNow === false) {
        try { await sleep(700); closeInfo = await fEx.closeOwnPosition(); } catch (e3) {}
      }
      if (fAcct === Risk.ACCOUNT_A_NUMBER && state.power) { try { await EXEC.selectAccount(); } catch (eSw) {} }
    }
    var body = { event: ticketFailure ? 'ticket_failure' : 'execution_error', alert_id: alert ? (alert.id || null) : null, error: msg, extra: extra || null, close_attempt: closeInfo, at: new Date().toISOString() };
    if (ticketFailure) {
      body.ticket_failure = true;
      body.position_opened = false;
      body.order_sent = false;
      body.short_preview = !!(extra && extra.short_preview === true);
      body.ticket_context = (extra && extra.ticket_context) || null;
    }
    if (extra && extra.live) {
      body.live = true;
      body.account_number = fAcct;
      body.account_id = ACCOUNT_IDS[fAcct] || Risk.ACCOUNT_ID;
      body.intent_id = extra.intent_id || null;
      body.paper_call_id = extra.paper_call_id || null;
      if (fSimB) { body.route = 'simB'; body.simB = true; }
    }
    await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: body });
    if (ticketFailure) {
      // Logged as a ticket failure; the account stays armed (no disarm here).
      if (alert && alert.id) state.processedDecisionKeys[alertDecisionKey(alert)] = true;
      state.lastTicketFailure = { at: body.at, account_number: fAcct, error: msg };
      state.lastStatusNote = 'Ticket failure' + (fAcct === Risk.ACCOUNT_A_NUMBER ? ' [Account A]' : ' [Account B]') + ' (no order sent; account stays armed): ' + msg;
      showToast('Ticket failure' + (fAcct === Risk.ACCOUNT_A_NUMBER ? ' (Account A)' : ' (Account B)') + ' — no order sent, account stays armed: ' + msg.slice(0, 130), 'warn');
      renderAll();
      return;
    }
    if (fSimB) {
      // Sim route on Account B: disarm ONLY the sim route; legacy Account B
      // flags and Account A stay untouched.
      state.armedSimB = false;
      if (state.simB) state.simB.armed = false;
      if (state.runtime) state.runtime.simB = Object.assign({}, state.runtime.simB || {}, { armed: false, stopped_reason: msg });
      if (alert && alert.id) state.processedDecisionKeys[alertDecisionKey(alert)] = true;
      state.lastStatusNote = 'Sim B execution failure: ' + msg;
      showToast('SIM B execution stopped: ' + msg.slice(0, 130) + (closeInfo ? (closeInfo.flatNow ? ' · own position closed.' : ' · CLOSE FAILED, check Vest NOW.') : ''), 'err');
      renderAll();
      return;
    }
    if (fAcct === Risk.ACCOUNT_A_NUMBER) {
      // Account A failure disarms Account A only; Account B state is untouched.
      state.armedA = false;
      if (state.liveA) state.liveA.armed = false;
    } else {
      state.armed = false;
      state.armedB = false;
      state.running = false;
      state.engineState = Engine.createState();
      state.lastProcessedBarT = null;
      if (state.runtime) {
        // Account B failure disarms 1002 only. Never set stop_requested here:
        // Account A stays armed and can keep filling its own trade.
        state.runtime.armed = false;
        state.runtime.stopped_reason = msg;
      }
    }
    if (alert && alert.id) state.processedDecisionKeys[alertDecisionKey(alert)] = true;
    state.lastStatusNote = 'Execution failure' + (fAcct === Risk.ACCOUNT_A_NUMBER ? ' [Account A]' : ' [Account B]') + ': ' + msg;
    showToast('Execution stopped' + (fAcct === Risk.ACCOUNT_A_NUMBER ? ' (Account A)' : ' (Account B)') + ': ' + msg.slice(0, 130) + (closeInfo ? (closeInfo.flatNow ? ' · own position closed.' : ' · CLOSE FAILED, check Vest NOW.') : ''), 'err');
    renderAll();
  }

  async function executeLiveDecision(alert, key) {
    if (state.execBusy || state.stopBusy || state.intentBusy) return false;
    if (PAGE_INSTRUMENT.id !== 'ndx') return false;
    var d = alert.decision;
    if (!d || d.action !== 'trade') return false;
    if (alert.test === true) return false;
    if (state.paperMode || state.runtime && state.runtime.paper_mode !== false) {
      showToast('Paper mode: real orders are disabled. No order sent.', 'warn');
      return false;
    }
    state.execBusy = true;
    try {
      await sendHeartbeat();
      if (!state.armed || state.dryRun || !state.running || !state.power || (state.runtime && state.runtime.stop_requested)) {
        showToast('Not armed at order time; no order sent.', 'warn');
        return false;
      }
      if (state.openTrade || state.executedAlertIds[alert.id]) return false;
      var acct = liveAccountInfo();
      var posNow = EXEC.getPositionIndicators();
      if (posNow.hasOpenPosition || posNow.flattenEnabled) {
        showToast('One position at a time: a position is already open; no new order.', 'warn');
        return false;
      }
      if (String(acct.accountNumber || '') !== Risk.ACCOUNT_NUMBER || (acct.accountId && String(acct.accountId) !== Risk.ACCOUNT_ID) || !EXEC.isTargetAccountSelected()) {
        showToast('Account guard: Account B' + ' is not the selected ticket account; no order sent.', 'err');
        return false;
      }
      var refPrice = d.entry_type === 'limit' && d.entry ? Number(d.entry) : Number(state.lastPrice !== null ? state.lastPrice : alert.close_price);
      if (!(refPrice > 0)) return false;
      var serverTrades = state.runtime && Number.isFinite(Number(state.runtime.trades_today)) ? Number(state.runtime.trades_today) : state.tradesToday;
      var dayStart = state.runtime && Number.isFinite(Number(state.runtime.day_start_equity)) ? Number(state.runtime.day_start_equity) : acct.dayStartEquity;
      var caps = Risk.evaluateCaps({
        accountNumber: acct.accountNumber,
        accountId: acct.accountId,
        accountType: acct.accountType,
        equity: acct.equity,
        maxDrawdownLimit: acct.maxDrawdownLimit,
        dayStartEquity: dayStart,
        tradesToday: serverTrades,
        openPositions: acct.openPositions,
        openPosition: posNow.hasOpenPosition,
        hasOpenPosition: acct.hasOpenPosition,
        dayRealizedPnlUsd: state.runtime && Number.isFinite(Number(state.runtime.live_day_realized_pnl_usd)) ? Number(state.runtime.live_day_realized_pnl_usd) : 0,
        test: alert.test === true,
        paused: state.floorHitB === true || !!(state.runtime && state.runtime.floor_hit === true),
        requireWindow: true,
        nowMs: Date.now(),
        modelOk: !!(state.modelStatus && state.modelStatus.ok === true),
        decisionValid: !!(d.validation && d.validation.valid === true),
        marketFreshMs: state.lastFeedAt ? Date.now() - state.lastFeedAt : 999999,
      });
      if (!caps.allowNewTrade) {
        await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'order_blocked_by_caps', alert_id: alert.id, reasons: caps.reasons, at: new Date().toISOString() } });
        showToast('Trade blocked by hard caps: ' + caps.reasons.join('; ').slice(0, 180), 'warn');
        renderLog();
        return false;
      }
      var finalLot = Risk.roundLot(Number(d.lot));
      if (!(finalLot >= Risk.MIN_LOT) || finalLot > Risk.MAX_LOT) {
        showToast('Signal lot invalid (' + d.lot + '); no order sent.', 'warn');
        return false;
      }
      var prep = await EXEC.prepareTicket({ side: d.side, lot: finalLot, modelLot: d.lot, entry_type: d.entry_type, entry: d.entry, stop: Number(d.stop), target: Number(d.target), refPrice: refPrice, equity: acct.equity });
      if (!prep.ok) {
        await handleExecFailure(alert, 'ticket prepare failed: ' + prep.error, { plan: null, ticket_failure: true });
        return true;
      }
      var plan = prep.plan;
      // Re-check arming and flat just before the single submit click.
      if (!state.armed || state.dryRun || state.stopBusy) {
        EXEC.resetTicket();
        showToast('Disarmed during preparation; no order sent.', 'warn');
        return false;
      }
      if (EXEC.getPositionIndicators().hasOpenPosition) {
        EXEC.resetTicket();
        showToast('Position appeared during preparation; no order sent.', 'warn');
        return false;
      }
      var sub = await EXEC.submitPrepared(d.side);
      if (!sub.ok) {
        await handleExecFailure(alert, 'submit click failed: ' + sub.error, { plan: plan, ticket_failure: true });
        return true;
      }
      var clickedAt = sub.clickedAt;
      var ev = await waitForOrderEvent(clickedAt, 12000);
      if (!ev) {
        await handleExecFailure(alert, 'no /v3/positions/open response captured within 12s after clicking submit', { plan: plan });
        return true;
      }
      if (ev.status < 200 || ev.status >= 300 || !ev.response || !ev.response.positionId) {
        await handleExecFailure(alert, 'order rejected HTTP ' + ev.status + ': ' + JSON.stringify(ev.response || {}).slice(0, 260), { plan: plan, event: ev });
        return true;
      }
      var actualReq = parseCapturedRequestBody(ev.requestBody) || {};
      var resp = ev.response;
      var actualQty = Number(actualReq.quantity || plan.expectedQuantity);
      var actualRisk = actualQty * (Math.abs(refPrice - Number(d.stop)) + Risk.SLIPPAGE_BUFFER_POINTS) * Risk.POINT_VALUE_PER_LOT + actualQty * refPrice * 2 * Risk.TAKER_FEE_RATE;
      if (!(actualQty > 0) || actualQty > finalLot + 1e-6 || actualReq.side !== d.side || actualReq.symbol !== Risk.SYMBOL) {
        try { await EXEC.closeOwnPosition(); } catch (e) {}
        await handleExecFailure(alert, 'post-submit cap mismatch: qty=' + actualQty + ' risk=' + actualRisk + ' req=' + JSON.stringify(actualReq).slice(0, 220), { plan: plan, event: ev, position_opened: true });
        return true;
      }
      var bracketVerified = Array.isArray(resp.stopLossIds) && resp.stopLossIds.length > 0 && Array.isArray(resp.takeProfitIds) && resp.takeProfitIds.length > 0;
      var entryLeg = null;
      for (var rb2 = 0; rb2 < 4 && !entryLeg; rb2++) {
        await sleep(rb2 === 0 ? 900 : 700);
        var hist = await readVestTradeHistory();
        var legs = findTradeLegs(hist.items, { side: d.side, since: clickedAt - 180000 });
        entryLeg = legs.entry || null;
        if (!entryLeg && hist.clicked === false) break;
      }
      var entryPrice = entryLeg && entryLeg.price ? entryLeg.price : null;
      var entryFee = entryLeg && entryLeg.fee !== null && entryLeg.fee !== undefined ? entryLeg.fee : null;
      var stopDistForRisk = entryPrice ? Math.abs(entryPrice - Number(d.stop)) : Math.abs(refPrice - Number(d.stop));
      var riskAtStop = actualQty * stopDistForRisk * Risk.POINT_VALUE_PER_LOT + actualQty * (entryPrice || refPrice) * 2 * Risk.TAKER_FEE_RATE;
      var balanceBefore = acct.equity !== null && acct.equity !== undefined ? Number(acct.equity) : null;
      state.openTrade = {
        alertId: alert.id,
        test: false,
        side: d.side,
        lot: actualQty,
        model_lot: d.lot,
        stop: Number(d.stop),
        target: Number(d.target),
        entry_type: d.entry_type,
        entry_price: entryPrice,
        entry_fee: entryFee,
        entry_price_source: entryLeg ? 'Vest Trade History readback' : 'pending readback',
        order_id: resp.orderId || null,
        position_id: resp.positionId || null,
        command_id: resp.commandId || null,
        stop_loss_ids: resp.stopLossIds || [],
        take_profit_ids: resp.takeProfitIds || [],
        bracket_attached: true,
        bracket_verified: bracketVerified,
        opened_at: clickedAt,
        balance_before: balanceBefore,
        planned_risk_usd: round4(riskAtStop),
        request: actualReq,
        response: resp,
        plan: plan,
        refPrice: refPrice,
      };
      state.executedAlertIds[alert.id] = true;
      state.processedDecisionKeys[key] = true;
      state.breachSince = 0;
      state.breachTag = null;
      state.tradesToday = serverTrades + 1;
      await bgSend({
        type: 'server',
        method: 'POST',
        path: '/api/executions',
        body: {
          event: 'order_filled',
          alert_id: alert.id,
          test: false,
          counts_as_trade: true,
          side: d.side,
          lot: actualQty,
          entry_price: entryPrice,
          fees_usd: entryFee,
          stop: Number(d.stop),
          target: Number(d.target),
          order_id: resp.orderId || null,
          position_id: resp.positionId || null,
          command_id: resp.commandId || null,
          bracket: true,
          bracket_verified: bracketVerified,
          stop_loss_ids: resp.stopLossIds || [],
          take_profit_ids: resp.takeProfitIds || [],
          request: actualReq,
          response: resp,
          filled_at: new Date(clickedAt).toISOString(),
          plan: plan,
          entry_leg: entryLeg,
          balance_before: balanceBefore,
          risk_estimate_usd: round4(actualRisk),
        },
      });
      showToast('FILLED ' + d.side + ' ' + actualQty + ' @ ' + (entryPrice || 'readback pending') + ' · SL ' + d.stop + ' TP ' + d.target + ' · bracket ' + (bracketVerified ? 'confirmed' : 'UNVERIFIED'), 'ok');
      renderAll();
      return true;
    } catch (e) {
      await handleExecFailure(alert, 'execution error: ' + ((e && e.message) || e), null);
      return true;
    } finally {
      state.execBusy = false;
    }
  }

  function liveBracketPricesMatch(actualReq, expectedTp, expectedSl) {
    if (!actualReq || typeof actualReq !== 'object') return false;
    function trig(arr) {
      if (!Array.isArray(arr) || !arr.length) return null;
      var v = Number(arr[0] && arr[0].triggerPrice);
      return Number.isFinite(v) ? v : null;
    }
    var s = trig(actualReq.stopLosses);
    var t = trig(actualReq.takeProfits);
    var wantTp = Number(expectedTp);
    var wantSl = Number(expectedSl);
    if (!Number.isFinite(wantTp) || !Number.isFinite(wantSl)) return false;
    var tol = PAGE_INSTRUMENT.price_decimals <= 1 ? PAGE_INSTRUMENT.tick_size / 2 : 0.005;
    return s !== null && t !== null && Math.abs(s - wantSl) < tol && Math.abs(t - wantTp) < tol;
  }

  // The page hook stores the captured requestBody as a JSON string. Parse it
  // when needed; return null when it is missing or not valid JSON.
  function parseCapturedRequestBody(raw) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    if (typeof raw !== 'string') return null;
    var text = raw.trim();
    if (!text) return null;
    try {
      var v = JSON.parse(text);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch (e) {
      return null;
    }
  }

  /*
   * Post-submit safety check. `rawReq` is the captured requestBody (JSON string
   * from the page hook, or an object). Reads side, qty and price from the
   * parsed request and checks qty <= signal lot, side and symbol. Risk is
   * reported as information only (no per-trade risk cap).
   * Returns { ok, req, qty, price, risk, problems }.
   */
  function checkPostSubmitOrder(rawReq, opts) {
    var o = opts || {};
    var side = o.side === 'short' ? 'short' : 'long';
    var parsed = parseCapturedRequestBody(rawReq);
    if (!parsed) {
      return { ok: false, req: null, qty: null, price: null, risk: null, problems: ['request body missing or not valid JSON'] };
    }
    var rawQty = parsed.quantity !== undefined && parsed.quantity !== null && parsed.quantity !== '' ? parsed.quantity : o.expectedQuantity;
    var qty = Number(rawQty);
    var price = Number(parsed.price);
    if (!(Number.isFinite(price) && price > 0)) price = Number(o.refPrice);
    var stop = Number(o.stop);
    var expectedQty = Number(o.expectedQuantity);
    var maxLot = Number.isFinite(Number(o.maxLot)) && Number(o.maxLot) > 0 ? Number(o.maxLot) : expectedQty;
    var minLot = Number.isFinite(Number(o.minLot)) && Number(o.minLot) > 0 ? Number(o.minLot) : null;
    var risk = null;
    var cbFeeRate = Number.isFinite(Number(o.takerFeeRate)) ? Number(o.takerFeeRate) : Risk.TAKER_FEE_RATE;
    var cbPointValue = Number.isFinite(Number(o.pointValuePerLot)) ? Number(o.pointValuePerLot) : Risk.POINT_VALUE_PER_LOT;
    var cbContract = Number.isFinite(Number(o.contractSize)) ? Number(o.contractSize) : 1;
    if (Number.isFinite(qty) && qty > 0 && Number.isFinite(price) && price > 0 && Number.isFinite(stop) && stop > 0) {
      risk = qty * (Math.abs(price - stop) + Risk.SLIPPAGE_BUFFER_POINTS) * cbPointValue + qty * price * cbContract * 2 * cbFeeRate;
    }
    var problems = [];
    if (!(Number.isFinite(qty) && qty > 0)) problems.push('qty invalid (' + JSON.stringify(rawQty) + ')');
    if (Number.isFinite(qty) && Number.isFinite(expectedQty) && expectedQty > 0 && (qty > maxLot + 1e-6 || qty > expectedQty + 1e-6)) {
      problems.push('qty ' + qty + ' > max lot ' + Math.min(maxLot, expectedQty));
    }
    if (Number.isFinite(qty) && minLot !== null && qty < minLot * 0.95 - 1e-9) {
      problems.push('qty ' + qty + ' is more than 5% below intended lot ' + minLot);
    }
    var cbSymbol = o.symbol || Risk.SYMBOL;
    if (parsed.side !== side) problems.push('side ' + JSON.stringify(parsed.side) + ' != ' + side);
    if (parsed.symbol !== cbSymbol) problems.push('symbol ' + JSON.stringify(parsed.symbol) + ' != ' + cbSymbol);
    return {
      ok: problems.length === 0,
      req: parsed,
      qty: Number.isFinite(qty) ? qty : null,
      price: Number.isFinite(price) ? price : null,
      risk: risk === null ? null : Math.round(risk * 1e6) / 1e6,
      problems: problems,
    };
  }

  async function handleLiveIntentInner(intent) {
    if (!intent || typeof intent !== 'object') return false;
    var id = String(intent.intent_id || '');
    if (!id || state.processedIntentIds[id]) return false;
    var isSimB = intent.simB === true || String(intent.route || '') === 'simB' || /^simB-/.test(id);
    var rawAcctNum = String(intent.account_number || Risk.ACCOUNT_NUMBER);
    // Hard block: the sim route is Account B ONLY and never sends to Account A.
    if (isSimB && rawAcctNum === Risk.ACCOUNT_A_NUMBER) {
      state.processedIntentIds[id] = true;
      await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'live_skip', intent_id: id, paper_call_id: intent.paper_call_id || null, account_number: Risk.ACCOUNT_A_NUMBER, route: 'simB', simB: true, reason: 'HARD BLOCK: simB route is Account B only; never sent to Account A', disarm: true, hard_stop: false, at: new Date().toISOString() } });
      showToast('SIM B HARD BLOCK: an intent tagged simB tried to use Account A; blocked.', 'err');
      renderLog();
      return false;
    }
    var acctNum = isSimB ? Risk.ACCOUNT_NUMBER : (rawAcctNum === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER);
    var isA = acctNum === Risk.ACCOUNT_A_NUMBER;
    var acctId = ACCOUNT_IDS[acctNum] || Risk.ACCOUNT_ID;
    var ex = execFor(acctNum);
    var isBtcPage = PAGE_INSTRUMENT.id === 'btc';
    var postSkip = async function (reason, disarm, hardStop) {
      await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'live_skip', intent_id: id, paper_call_id: intent.paper_call_id || null, account_number: acctNum, account_id: acctId, ...(isSimB ? { route: 'simB', simB: true } : {}), reason: String(reason || 'skip').slice(0, 300), disarm: disarm === true, hard_stop: hardStop === true, at: new Date().toISOString() } });
      showToast((isSimB ? 'SIM B SKIP [Account ' : 'LIVE SKIP [Account ') + acctNum + ']: ' + String(reason || 'skip').slice(0, 130), 'warn');
      renderLog();
    };
    if (intent.symbol && String(intent.symbol).toUpperCase() !== PAGE_INSTRUMENT.data_symbol) {
      state.processedIntentIds[id] = true;
      await postSkip('intent symbol ' + intent.symbol + ' does not match page ' + PAGE_INSTRUMENT.data_symbol + '; no order sent', false, false);
      return false;
    }
    if (!isA && !isSimB && isBtcPage) {
      state.processedIntentIds[id] = true;
      await postSkip('Account B trades NDX only; BTC-PERP branch is Account A only', false, false);
      return false;
    }
    if (isSimB && PAGE_INSTRUMENT.id !== String(intent.instrument || 'ndx')) {
      state.processedIntentIds[id] = true;
      await postSkip('sim intent instrument ' + String(intent.instrument || 'unknown') + ' does not match page ' + PAGE_INSTRUMENT.id + '; no order sent', false, false);
      return false;
    }
    if (isA && isBtcPage !== (String(intent.instrument || (isBtcPage ? 'btc' : 'ndx')) === 'btc')) {
      state.processedIntentIds[id] = true;
      await postSkip('intent instrument ' + String(intent.instrument || 'unknown') + ' does not match page ' + PAGE_INSTRUMENT.id + '; no order sent', false, false);
      return false;
    }
    if (String(intent.account_number || '') !== acctNum || (intent.account_id && String(intent.account_id) !== String(acctId))) {
      state.processedIntentIds[id] = true;
      await postSkip('live intent account mismatch (Account ' + acctLabel(acctNum) + ')', true, false);
      return false;
    }
    if (isA) {
      var lA = state.liveA;
      // Auto-disarm on equity/drawdown is OFF for Account A: only a manual
      // disarm (armed/enabled false) blocks it. Account A keeps trading until
      // the operator disarms it by hand.
      if (!lA || lA.enabled !== true || lA.armed !== true || state.armedA !== true) {
        state.processedIntentIds[id] = true;
        await postSkip('Account A not armed / manually disarmed / paper mode', false, false);
        return false;
      }
    } else if (isSimB) {
      var simArmNow = state.simB || null;
      if (!simArmNow || simArmNow.enabled !== true || simArmNow.armed !== true || state.armedSimB !== true || simArmNow.floor_hit === true) {
        state.processedIntentIds[id] = true;
        await postSkip('sim route not armed / disarmed / floor hit', false, false);
        return false;
      }
    } else if (!state.armed || state.dryRun || isPaperMode() || (state.runtime && (state.runtime.armed !== true || state.runtime.paper_mode !== false || state.runtime.dry_run !== false))) {
      state.processedIntentIds[id] = true;
      await postSkip('not armed / paper mode', false, false);
      return false;
    }
    if (!isA && !isSimB && state.runtime && state.runtime.stop_requested === true) {
      state.processedIntentIds[id] = true;
      await postSkip('stop requested', false, false);
      return false;
    }
    if (!isA && !isSimB && state.runtime && state.runtime.floor_hit === true) {
      state.processedIntentIds[id] = true;
      await postSkip('drawdown floor hit: Account B' + ' disarmed; no auto re-arm', false, false);
      return false;
    }
    if (Number(intent.expires_at_ms) && Date.now() > Number(intent.expires_at_ms)) {
      state.processedIntentIds[id] = true;
      await postSkip('live intent expired', false, false);
      return false;
    }
    if (getOpenTrade(acctNum)) {
      state.processedIntentIds[id] = true;
      await postSkip('a live trade is already open on Account ' + acctLabel(acctNum) + ' (one at a time)', false, false);
      return false;
    }
    var selRes = await ensureAccountSelected(acctNum);
    if (!selRes || !selRes.ok) {
      state.processedIntentIds[id] = true;
      showToast('Account guard: Account ' + acctLabel(acctNum) + ' is not the selected ticket account; no order sent.', 'err');
      await postSkip('Account ' + acctLabel(acctNum) + ' could not be selected on Vest: ' + String((selRes && selRes.error) || '').slice(0, 100), false, false);
      return false;
    }
    var acct = liveAccountInfo(acctNum);
    acct.snapshotAt = Date.now();
    state.accountInfo[acctNum] = acct;
    var posNow = ex.getPositionIndicators();
    if (posNow.hasOpenPosition || posNow.flattenEnabled || Number(acct.openPositions || 0) > 0 || acct.hasOpenPosition === true) {
      state.processedIntentIds[id] = true;
      await postSkip('not flat on Account ' + acctLabel(acctNum) + ' (one live trade at a time; manual positions block the bot)', false, false);
      return false;
    }
    if (String(acct.accountNumber || '') !== acctNum || (acct.accountId && String(acct.accountId) !== String(acctId)) || !isAccountSelected(acctNum)) {
      state.processedIntentIds[id] = true;
      showToast('Account guard: Account ' + acctLabel(acctNum) + ' is not the selected ticket account; no order sent.', 'err');
      await postSkip('Account ' + acctLabel(acctNum) + ' is not the selected ticket account', true, false);
      return false;
    }
    var q = currentQuote();
    if (!q) {
      state.processedIntentIds[id] = true;
      await postSkip('no fresh bid/ask quote', false, false);
      return false;
    }
    var feedAge = state.lastFeedAt ? Date.now() - state.lastFeedAt : 999999;
    if (feedAge > 15000) {
      state.processedIntentIds[id] = true;
      await postSkip('market feed stale (>15s)', false, false);
      return false;
    }
    var side = intent.side === 'short' ? 'short' : 'long';
    var rawStop = Number(intent.stop);
    var rawTarget = Number(intent.target);
    var refPrice = Number(q.mid);
    if (!(rawStop > 0) || !(rawTarget > 0) || !(refPrice > 0)) {
      state.processedIntentIds[id] = true;
      await postSkip('live intent levels or quote invalid', true, false);
      return false;
    }
    // Vest ticket accepts only 0.25 price steps. Round the stop/target ONCE
    // here (safe direction). Account A uses fixed $ risk (Risk.sizeFixedRisk);
    // Account B keeps the 20% power size rule cut to fit the room.
    var levels = ex.tpslLevels(side, rawStop, rawTarget, PAGE_INSTRUMENT.tick_size);
    var stop = Number(levels.stop);
    var target = Number(levels.target);
    if (!(stop > 0) || !(target > 0)) {
      state.processedIntentIds[id] = true;
      await postSkip('rounded TP/SL levels invalid (stop ' + levels.stop + ', target ' + levels.target + ')', true, false);
      return false;
    }
    // AI-confirmed entries may arrive after the bar closed (Max thinking is
    // slow). Never chase a stale price: skip if price is at/past the stop or
    // farther than AI_ENTRY_MAX_DRIFT_R (0.35R) from entry. State the limit.
    if (intent.ai_confirmed === true) {
      var maxDriftR = Risk.AI_ENTRY_MAX_DRIFT_R !== undefined ? Number(Risk.AI_ENTRY_MAX_DRIFT_R) : 0.35;
      var aiEntryRef = Number(intent.entry_ref || intent.entry || refPrice);
      var pastStop = side === 'long' ? refPrice <= stop : refPrice >= stop;
      if (pastStop) {
        state.processedIntentIds[id] = true;
        await postSkip('AI entry stale price: price ' + refPrice + ' is at/past the stop ' + stop + ' (limit: never chase past the stop — skip, no order)', false, false);
        return false;
      }
      var riskDistPts = aiEntryRef > 0 ? Math.abs(aiEntryRef - stop) : 0;
      if (riskDistPts > 0) {
        var driftR = Math.abs(refPrice - aiEntryRef) / riskDistPts;
        if (driftR > maxDriftR + 1e-9) {
          state.processedIntentIds[id] = true;
          await postSkip('AI entry stale price: price ' + refPrice + ' moved ' + driftR.toFixed(2) + 'R from entry ' + aiEntryRef + ' (limit ' + maxDriftR + 'R from entry; skip, no order)', false, false);
          return false;
        }
      }
    }
    state.processedIntentIds[id] = true;
    state.execBusy = true;
    state.intentBusy = true;
    try {
      var openRisk = state.runtime && Number.isFinite(Number(state.runtime.live_open_risk_usd)) ? Number(state.runtime.live_open_risk_usd) : 0;
      var realizedPnl = state.runtime && Number.isFinite(Number(state.runtime.live_realized_pnl_usd)) ? Number(state.runtime.live_realized_pnl_usd) : state.realizedPnlUsd;
      var caps;
      if (isSimB) {
        // Sim route on Account B: no legacy $995 floor / caps; gate on sim state
        // and the room above the sim floor ($990 or Vest max_drawdown_limit).
        var simCapS = state.simB || {};
        var simCapFloor = (simCapS.risk_room && Number(simCapS.risk_room.hard_floor_usd)) || Risk.SIMB_FLOOR_USD;
        var simCapRoom = acct.equity > 0 ? acct.equity - simCapFloor : 0;
        var simCapPaused = simCapS.enabled !== true || simCapS.armed !== true || simCapS.floor_hit === true || state.armedSimB !== true || state.stopBusy;
        caps = {
          allowNewTrade: !simCapPaused && simCapRoom > 0,
          reasons: simCapPaused ? ['sim route not armed'] : (simCapRoom > 0 ? [] : ['no room above sim floor $' + simCapFloor.toFixed(2)]),
          disarm: false, floorHit: false, stopTrading: false,
        };
      } else if (isA) {
        // Account A: risk_fraction of room to the Vest hard floor, one position. Read ONLY
        // Account A's own state: Account B's stop/floor flags (runtime.liveB
        // or legacy top-level stop_requested/floor_hit) never apply to 43.
        // Auto-disarm on equity/drawdown is OFF for Account A: only manual
        // disarm (enabled/armed false) blocks it.
        var lANow = state.liveA || {};
        var lAOwnStopped = lANow.enabled !== true || lANow.armed !== true || state.armedA !== true;
        var lAGuardFloor = liveARoomGuardFloor(acct);
        caps = Risk.evaluateCaps({
          accountNumber: Risk.ACCOUNT_A_NUMBER,
          accountId: acctId,
          accountType: acct.accountType,
          equity: acct.equity,
          baselineEquity: lANow.baseline_equity_usd,
          drawdownStopUsd: Risk.LIVEA_DRAWDOWN_STOP_USD,
          drawdownHit: false,
          floorHit: false,
          liveHalted: false,
          roomFloorUsd: lAGuardFloor,
          openPositions: 0,
          openPosition: false,
          paused: lAOwnStopped,
          test: false,
          // Account A has no session gate (entries allowed 24/7).
          requireWindow: false,
          nowMs: Date.now(),
          marketFreshMs: feedAge,
        });
      } else {
        caps = Risk.evaluateCaps({
          accountNumber: acct.accountNumber,
          accountId: acct.accountId,
          accountType: acct.accountType,
          equity: acct.equity,
          startingEquity: acct.startingEquity,
          realizedPnlUsd: realizedPnl,
          dayRealizedPnlUsd: state.runtime && Number.isFinite(Number(state.runtime.live_day_realized_pnl_usd)) ? Number(state.runtime.live_day_realized_pnl_usd) : 0,
          floorHit: liveBFloorHit() || state.floorHitB === true,
          liveHalted: state.runtime && state.runtime.live_halted === true,
          openPositions: 0,
          openPosition: false,
          openRiskUsd: openRisk,
          paused: liveBStopRequested() || liveBFloorHit() || state.floorHitB === true,
          test: false,
          requireWindow: true,
          nowMs: Date.now(),
          marketFreshMs: feedAge,
        });
      }
      if (!caps.allowNewTrade) {
        await postSkip('blocked by live caps [Account ' + acctLabel(acctNum) + ']: ' + caps.reasons.join('; '), caps.disarm === true || caps.floorHit === true || caps.stopTrading === true, false);
        return false;
      }
      // Account A: risk_fraction (0.1-1.0, default 0.5) of room down to the
      // Vest hard floor (max_drawdown_limit) — lots = risk$ / stop distance,
      // rounded DOWN to 0.0001 lot, converted to order value and Vest percent
      // slider at 50x, skipped below minimum lot or if risk at stop > room.
      // Never risk more than room; if room <= 0 no order. Account B: unchanged
      // 20% power size rule cut to fit the room. Re-checked here at the live
      // price before the ticket.
      var intentRiskFraction = isA && !isBtcPage ? Risk.clampRiskFraction(intent.risk_fraction !== undefined && intent.risk_fraction !== null ? intent.risk_fraction : Risk.RISK_FRACTION_DEFAULT) : null;
      var simFloorForSize = isSimB ? ((state.simB && state.simB.risk_room && Number(state.simB.risk_room.hard_floor_usd)) || Risk.SIMB_FLOOR_USD) : null;
      var floorForSize = isSimB
        ? simFloorForSize
        : (isA ? liveARoomGuardFloor(acct) : Risk.LIVE_EQUITY_FLOOR_USD);
      var roomForSizeA = (isA || isSimB) && acct.equity > 0 && floorForSize !== null ? acct.equity - floorForSize : 0;
      if ((isA || isSimB) && !(roomForSizeA > 0)) {
        await postSkip('Account ' + acctLabel(acctNum) + ' has no room to the ' + (isSimB ? 'sim' : 'Vest hard') + ' floor $' + (floorForSize !== null ? floorForSize.toFixed(2) : 'unknown') + ' — no order sent', false, false);
        return false;
      }
      var execRiskBudget = isA && !isBtcPage ? Math.floor(roomForSizeA * intentRiskFraction * 100 + 1e-9) / 100 : (isBtcPage || isSimB ? null : Risk.FIXED_RISK_USD);
      var execSizing;
      if (isSimB) {
        // Sim route on Account B: re-size at the live price to fit B's room
        // above floor $990 (risk budget = fraction of room, fees + slippage
        // buffer included). Never more than the room.
        execSizing = Risk.sizeSimOrder({
          equity: acct.equity, floorEquity: simFloorForSize, entryPrice: refPrice, stopPrice: stop,
          riskFraction: intent.risk_fraction !== undefined && intent.risk_fraction !== null ? intent.risk_fraction : Risk.RISK_FRACTION_DEFAULT,
          takerFeeRate: PAGE_INSTRUMENT.taker_fee_rate || Risk.TAKER_FEE_RATE,
          contractSize: PAGE_INSTRUMENT.contract_size || 1,
          pointValuePerLot: PAGE_INSTRUMENT.point_value_per_lot || Risk.POINT_VALUE_PER_LOT,
          lotStep: Risk.LOT_STEP, leverage: PAGE_INSTRUMENT.leverage || Risk.LIVE_SIZE_LEVERAGE,
          slippageBufferPoints: Risk.SLIPPAGE_BUFFER_POINTS,
        });
      } else if (isA && isBtcPage) {
        execSizing = Risk.sizeBtcOrder({ equity: acct.equity, floorEquity: floorForSize, entryPrice: refPrice, stopPrice: stop });
      } else if (isA) {
        execSizing = Risk.sizeFixedRisk({ riskUsd: execRiskBudget, entryPrice: refPrice, stopPrice: stop, equity: acct.equity, roomUsd: roomForSizeA });
      } else {
        execSizing = Risk.sizeLiveOrder({ equity: acct.equity, floorEquity: floorForSize, entryPrice: refPrice, stopPrice: stop });
      }
      if (!execSizing.ok) {
        await postSkip('size rule [Account ' + acctLabel(acctNum) + ']: ' + (execSizing.reason || 'cannot size trade') + '; no order sent', false, false);
        return false;
      }
      var finalLot = Risk.roundLot(Math.min(Number(intent.lots), execSizing.lots));
      if (!(finalLot >= Risk.MIN_LOT) || finalLot > Risk.MAX_LOT || finalLot > execSizing.lots) {
        await postSkip('size rule lot invalid (' + intent.lots + ' vs max ' + execSizing.lots + '); no order sent', false, false);
        return false;
      }
      var execPointValue = PAGE_INSTRUMENT.point_value_per_lot || Risk.POINT_VALUE_PER_LOT;
      var execFeeRate = PAGE_INSTRUMENT.taker_fee_rate || Risk.TAKER_FEE_RATE;
      var execContractSize = PAGE_INSTRUMENT.contract_size || 1;
      var execLeverage = PAGE_INSTRUMENT.leverage || Risk.LEVERAGE;
      var execOrderValue = round2(finalLot * refPrice * execContractSize);
      var execRiskExFees = round2(finalLot * execSizing.stopDistancePoints * execPointValue);
      var execFeesEntry = (isBtcPage || isSimB) ? round2(finalLot * refPrice * execContractSize * execFeeRate) : null;
      var execFeesExit = (isBtcPage || isSimB) ? round2(finalLot * stop * execContractSize * execFeeRate) : null;
      var execFeesRoundTrip = (isBtcPage || isSimB) ? round2((execFeesEntry || 0) + (execFeesExit || 0)) : null;
      var execSlipUsd = isSimB ? round2(finalLot * Risk.SLIPPAGE_BUFFER_POINTS * execPointValue * execContractSize) : 0;
      var execRiskAtStop = (isBtcPage || isSimB) ? round2(execRiskExFees + execFeesRoundTrip + execSlipUsd) : execRiskExFees;
      if (execRiskAtStop > execSizing.roomUsd + 1e-9) {
        await postSkip('risk at stop $' + execRiskAtStop.toFixed(2) + ' exceeds room $' + execSizing.roomUsd.toFixed(2) + '; no order sent', false, false);
        return false;
      }
      var orderSizing = {
        lots: finalLot,
        order_value_usd: execOrderValue,
        margin_usd: round2(execOrderValue / execLeverage),
        risk_at_stop_usd: execRiskAtStop,
        risk_at_stop_ex_fees_usd: execRiskExFees,
        room_usd: round2(execSizing.roomUsd),
        room_left_usd: round2(execSizing.roomUsd - execRiskAtStop),
        base_order_value_usd: execSizing.baseOrderValueUsd != null ? round2(execSizing.baseOrderValueUsd) : null,
        base_lots: execSizing.baseLots != null ? execSizing.baseLots : null,
        stop_distance_points: execSizing.stopDistancePoints,
        stop_adjusted: execSizing.stopAdjusted === true || (execSizing.baseLots != null && finalLot < execSizing.baseLots),
        drawdown_floor_usd: round2(floorForSize),
        equity_at_sizing_usd: round2(execSizing.equityUsd),
        size_rule: isSimB ? 'sim_room_fraction' : (isA ? (isBtcPage ? 'btc_power_25_percent_room_cut_with_fees' : 'room_fraction') : 'power_20_percent_room_cut'),
        fixed_risk_usd: null,
        risk_fraction: isSimB ? execSizing.riskFraction : (isA && !isBtcPage ? intentRiskFraction : null),
        risk_fraction_reason: isA && !isBtcPage ? (intent.risk_fraction_reason || null) : null,
        risk_multiplier: null,
        risk_budget_usd: isSimB ? execSizing.riskBudgetUsd : (isA && !isBtcPage ? execRiskBudget : null),
        slippage_usd: isSimB ? (fillSlipUsd != null ? fillSlipUsd : execSlipUsd) : null,
        floor_equity_usd: isSimB ? round2(execSizing.floorEquityUsd) : null,
        confidence_reason: null,
        size_power_percent: execSizing.powerPercent,
        size_leverage: execLeverage,
        order_multiplier: execSizing.orderMultiplier,
        slider_percent: execSizing.sliderPercent != null ? execSizing.sliderPercent : null,
        slider_step_percent: execSizing.sliderStepPercent != null ? execSizing.sliderStepPercent : null,
        slider_min_percent: execSizing.sliderMinPercent != null ? execSizing.sliderMinPercent : null,
        instrument: PAGE_INSTRUMENT.id,
        symbol: PAGE_INSTRUMENT.data_symbol,
        taker_fee_rate: execFeeRate,
        fees_entry_usd: execFeesEntry,
        fees_exit_est_usd: execFeesExit,
        fees_round_trip_usd: execFeesRoundTrip,
        lot_value_usd: round2(refPrice * execContractSize),
        contract_size: execContractSize,
        point_value_per_lot: execPointValue,
      };
      var exFailBase = { live: true, account_number: acctNum, account_id: acctId, intent_id: id, paper_call_id: intent.paper_call_id || null, ...(isSimB ? { route: 'simB', simB: true } : {}) };
      function exFailExtra(extra) {
        var o = {};
        for (var k in exFailBase) o[k] = exFailBase[k];
        if (extra) for (var k2 in extra) o[k2] = extra[k2];
        return o;
      }
      var prep = await ex.prepareTicket({ side: side, lot: finalLot, modelLot: Number(intent.lots), entry_type: 'market', entry: null, stop: stop, target: target, refPrice: refPrice, equity: acct.equity });
      if (!prep.ok) {
        await handleExecFailure({ id: intent.paper_call_id || 'live-intent' }, 'ticket prepare failed: ' + prep.error, exFailExtra({ plan: null, ticket_failure: true, short_preview: prep.short_preview === true, ticket_context: prep.ticket_context || null }));
        return true;
      }
      var plan = prep.plan;
      // Refuse a short preview: Vest's preview quantity must be within 5% of the
      // intended lot before submit. A short fill recorded as full size is worse
      // than no fill. executor.prepareTicket already corrects slider percent or
      // Amount USD to match the intended lot.
      var previewLots = Number(plan.previewQuantity !== undefined ? plan.previewQuantity : plan.expectedQuantity);
      orderSizing.size_method = plan.size_method || null;
      orderSizing.slider_percent = plan.slider_percent !== undefined ? plan.slider_percent : null;
      orderSizing.slider_method = plan.slider_method || null;
      orderSizing.slider_min_percent = plan.slider_min_percent !== undefined ? plan.slider_min_percent : null;
      orderSizing.slider_step_percent = plan.slider_step_percent !== undefined ? plan.slider_step_percent : null;
      orderSizing.preview_lots = plan.preview_lots !== undefined ? plan.preview_lots : previewLots;
      orderSizing.target_lots = finalLot;
      orderSizing.fill_lots = null;
      if (!(previewLots >= finalLot * 0.95 - 1e-9)) {
        try { ex.resetTicket(); } catch (eShort) {}
        var sizeDescShort = plan.size_method === 'slider' ? ('slider ' + plan.slider_percent + '%') : ('Amount USD $' + plan.amountUsd);
        var shortMsg = 'short preview refused: preview qty ' + previewLots + ' lots is ' + ((1 - previewLots / finalLot) * 100).toFixed(1) + '% below intended ' + finalLot + ' lots (size ' + sizeDescShort + ', preview Order Value $' + (plan.preview && plan.preview.orderValue) + ', ticket ' + (plan.accountText || '') + '); no order sent';
        await handleExecFailure({ id: intent.paper_call_id || 'live-intent' }, shortMsg, exFailExtra({ plan: plan, ticket_failure: true, short_preview: true, ticket_context: plan.ticket_context || null }));
        return true;
      }
      var stillArmed = isSimB
        ? !!(state.simB && state.simB.enabled === true && state.simB.armed === true && state.armedSimB === true && !state.stopBusy && state.simB.floor_hit !== true)
        : (isA
        ? !!(state.liveA && state.liveA.enabled === true && state.liveA.armed === true && state.armedA === true && !state.stopBusy)
        : !!(state.armed && !state.dryRun && !state.stopBusy && !(state.runtime && (state.runtime.armed !== true || state.runtime.paper_mode !== false))));
      if (!stillArmed || (!isA && !isSimB && state.runtime && state.runtime.stop_requested === true) || (!isA && !isSimB && liveBFloorHit())) {
        try { ex.resetTicket(); } catch (eR) {}
        showToast('Account ' + acctLabel(acctNum) + ' disarmed during preparation; no order sent.', 'warn');
        return false;
      }
      if (ex.getPositionIndicators().hasOpenPosition) {
        ex.resetTicket();
        showToast('Position appeared on Account ' + acctLabel(acctNum) + ' during preparation; no order sent.', 'warn');
        return false;
      }
      var sub = await ex.submitPrepared(side);
      if (!sub.ok) {
        await handleExecFailure({ id: intent.paper_call_id || 'live-intent' }, 'submit click failed: ' + sub.error, exFailExtra({ plan: plan, ticket_failure: true }));
        return true;
      }
      var clickedAt = sub.clickedAt;
      var ev = await waitForOrderEvent(clickedAt, 12000);
      if (!ev) {
        await handleExecFailure({ id: intent.paper_call_id || 'live-intent' }, 'no /v3/positions/open response captured within 12s after clicking submit', exFailExtra({ plan: plan, position_opened: true }));
        return true;
      }
      if (ev.status < 200 || ev.status >= 300 || !ev.response || !ev.response.positionId) {
        await handleExecFailure({ id: intent.paper_call_id || 'live-intent' }, 'order rejected HTTP ' + ev.status + ': ' + JSON.stringify(ev.response || {}).slice(0, 260), exFailExtra({ plan: plan, event: ev }));
        return true;
      }
      var resp = ev.response;
      // The page hook stores requestBody as a JSON string: parse it, then read
      // side, qty and price from the parsed request object.
      var postCheck = checkPostSubmitOrder(ev.requestBody, { side: side, refPrice: refPrice, stop: stop, expectedQuantity: plan.expectedQuantity, maxLot: finalLot, minLot: finalLot, symbol: PAGE_INSTRUMENT.data_symbol, takerFeeRate: PAGE_INSTRUMENT.taker_fee_rate, pointValuePerLot: PAGE_INSTRUMENT.point_value_per_lot, contractSize: PAGE_INSTRUMENT.contract_size });
      if (!postCheck.ok) {
        await handleExecFailure({ id: intent.paper_call_id || 'live-intent' }, 'post-submit cap mismatch: ' + postCheck.problems.join('; ') + ' qty=' + postCheck.qty + ' risk=' + postCheck.risk + ' req=' + JSON.stringify(postCheck.req || ev.requestBody || null).slice(0, 220), exFailExtra({ position_opened: true, plan: plan, event: ev }));
        return true;
      }
      var actualReq = postCheck.req;
      var actualQty = postCheck.qty;
      var actualRisk = postCheck.risk;
      var bracketVerified = Array.isArray(resp.stopLossIds) && resp.stopLossIds.length > 0 && Array.isArray(resp.takeProfitIds) && resp.takeProfitIds.length > 0 && liveBracketPricesMatch(actualReq, plan.tp_price, plan.sl_price);
      if (!bracketVerified) {
        await handleExecFailure({ id: intent.paper_call_id || 'live-intent' }, 'BRACKET FAILED: protective stop/target not verified on Account ' + acctLabel(acctNum) + ' response; closing own position at once', exFailExtra({ position_opened: true, plan: plan, event: ev, bracket_verified: false }));
        return true;
      }
      // Read the real entry fill from the platform Trade History. Poll a few
      // times because the virtual table can render a moment after submit.
      var entryLeg = null;
      for (var rb = 0; rb < 4 && !entryLeg; rb++) {
        await sleep(rb === 0 ? 900 : 700);
        var hist = await readVestTradeHistory(acctNum);
        var legs = findTradeLegs(hist.items, { side: side, since: clickedAt - 180000 });
        entryLeg = legs.entry || null;
        if (!entryLeg && hist.clicked === false) break;
      }
      var entryPrice = entryLeg && entryLeg.price ? entryLeg.price : null;
      var entryFee = entryLeg && entryLeg.fee !== null && entryLeg.fee !== undefined ? entryLeg.fee : null;
      var fillPrice = entryPrice && entryPrice > 0 ? entryPrice : refPrice;
      var stopDistForRisk = entryPrice ? Math.abs(entryPrice - stop) : Math.abs(refPrice - stop);
      var riskAtStop = actualQty * stopDistForRisk * execPointValue + actualQty * (entryPrice || refPrice) * execContractSize * 2 * execFeeRate;
      // Actual fill sizing: read back from fill quantity, entry and Vest's Order
      // Value preview for that quantity. Keep intent values separately so the
      // journal never calls a small fill full size.
      var fillOrderValue = (plan.preview && Number(plan.previewQuantity) === Number(actualQty) && Number(plan.preview.orderValue) > 0)
        ? round2(plan.preview.orderValue)
        : round2(actualQty * fillPrice * execContractSize);
      var fillMargin = round2(fillOrderValue / execLeverage);
      var fillStopDist = Math.abs(fillPrice - stop);
      var fillRiskExFees = round2(actualQty * fillStopDist * execPointValue);
      var fillFeesEntry = (isBtcPage || isSimB) ? round2(actualQty * fillPrice * execContractSize * execFeeRate) : null;
      var fillFeesExit = (isBtcPage || isSimB) ? round2(actualQty * stop * execContractSize * execFeeRate) : null;
      var fillFeesRoundTrip = (isBtcPage || isSimB) ? round2((fillFeesEntry || 0) + (fillFeesExit || 0)) : null;
      var fillSlipUsd = isSimB ? round2(actualQty * Risk.SLIPPAGE_BUFFER_POINTS * execPointValue * execContractSize) : 0;
      var fillRiskAtStop = (isBtcPage || isSimB) ? round2(fillRiskExFees + fillFeesRoundTrip + fillSlipUsd) : fillRiskExFees;
      var fillRoomUsd = round2(execSizing.roomUsd);
      var fillRoomLeft = round2(fillRoomUsd - fillRiskAtStop);
      var intentOrderValue = round2(finalLot * refPrice * execContractSize);
      var intentMargin = round2(intentOrderValue / execLeverage);
      var intentRiskExFees = round2(finalLot * execSizing.stopDistancePoints * execPointValue);
      var intentFeesEntry = (isBtcPage || isSimB) ? round2(finalLot * refPrice * execContractSize * execFeeRate) : null;
      var intentFeesExit = (isBtcPage || isSimB) ? round2(finalLot * stop * execContractSize * execFeeRate) : null;
      var intentFeesRoundTrip = (isBtcPage || isSimB) ? round2((intentFeesEntry || 0) + (intentFeesExit || 0)) : null;
      var intentSlipUsd = isSimB ? round2(finalLot * Risk.SLIPPAGE_BUFFER_POINTS * execPointValue * execContractSize) : 0;
      var intentRiskAtStop = (isBtcPage || isSimB) ? round2(intentRiskExFees + intentFeesRoundTrip + intentSlipUsd) : intentRiskExFees;
      var fillShort = actualQty < finalLot * 0.95 - 1e-9;
      var fillDiffers = Math.abs(actualQty - finalLot) > 1e-9 || Math.abs(fillOrderValue - intentOrderValue) > 0.5 || Math.abs(fillRiskAtStop - intentRiskAtStop) > 0.5;
      var intentVsFill = {
        intent_lots: finalLot, fill_lots: actualQty,
        intent_order_value_usd: intentOrderValue, fill_order_value_usd: fillOrderValue,
        intent_margin_usd: intentMargin, fill_margin_usd: fillMargin,
        intent_risk_at_stop_usd: intentRiskAtStop, fill_risk_at_stop_usd: fillRiskAtStop,
        entry_price: entryPrice, stop_distance_points: fillStopDist,
        short_fill: fillShort, differs: fillDiffers,
      };
      if (fillDiffers) {
        console.log('[vest-bot] INTENT vs FILL [Account ' + acctLabel(acctNum) + ']: intent ' + finalLot + ' lots / $' + intentOrderValue + ' / margin $' + intentMargin + ' / risk $' + intentRiskAtStop + ' -> fill ' + actualQty + ' lots / $' + fillOrderValue + ' / margin $' + fillMargin + ' / risk $' + fillRiskAtStop + (fillShort ? ' SHORT_FILL' : ''));
      }
      var fillSizing = {
        lots: actualQty,
        order_value_usd: fillOrderValue,
        margin_usd: fillMargin,
        risk_at_stop_usd: fillRiskAtStop,
        risk_at_stop_ex_fees_usd: fillRiskExFees,
        room_usd: fillRoomUsd,
        room_left_usd: fillRoomLeft,
        base_order_value_usd: execSizing.baseOrderValueUsd != null ? round2(execSizing.baseOrderValueUsd) : null,
        base_lots: execSizing.baseLots != null ? execSizing.baseLots : null,
        stop_distance_points: fillStopDist,
        stop_adjusted: execSizing.stopAdjusted === true || (execSizing.baseLots != null && finalLot < execSizing.baseLots),
        drawdown_floor_usd: round2(floorForSize),
        equity_at_sizing_usd: round2(execSizing.equityUsd),
        size_rule: isSimB ? 'sim_room_fraction' : (isA ? (isBtcPage ? 'btc_power_25_percent_room_cut_with_fees' : 'room_fraction') : 'power_20_percent_room_cut'),
        fixed_risk_usd: null,
        risk_fraction: isSimB ? execSizing.riskFraction : (isA && !isBtcPage ? intentRiskFraction : null),
        risk_fraction_reason: isA && !isBtcPage ? (intent.risk_fraction_reason || null) : null,
        risk_multiplier: null,
        risk_budget_usd: isSimB ? execSizing.riskBudgetUsd : (isA && !isBtcPage ? execRiskBudget : null),
        slippage_usd: isSimB ? (fillSlipUsd != null ? fillSlipUsd : execSlipUsd) : null,
        floor_equity_usd: isSimB ? round2(execSizing.floorEquityUsd) : null,
        confidence_reason: null,
        size_power_percent: execSizing.powerPercent,
        size_leverage: execLeverage,
        order_multiplier: execSizing.orderMultiplier,
        instrument: PAGE_INSTRUMENT.id,
        symbol: PAGE_INSTRUMENT.data_symbol,
        taker_fee_rate: execFeeRate,
        fees_entry_usd: fillFeesEntry,
        fees_exit_est_usd: fillFeesExit,
        fees_round_trip_usd: fillFeesRoundTrip,
        lot_value_usd: round2(fillPrice * execContractSize),
        contract_size: execContractSize,
        point_value_per_lot: execPointValue,
        size_method: plan.size_method || 'amount_usd',
        slider_percent: plan.slider_percent !== undefined ? plan.slider_percent : null,
        slider_method: plan.slider_method || null,
        slider_min_percent: plan.slider_min_percent !== undefined ? plan.slider_min_percent : null,
        slider_step_percent: plan.slider_step_percent !== undefined ? plan.slider_step_percent : null,
        slider_fallback_reason: plan.slider_fallback_reason || null,
        slider_attempts: plan.slider_attempts || [],
        target_lots: finalLot,
        preview_lots: plan.preview_lots !== undefined ? plan.preview_lots : previewLots,
        preview_quantity: plan.previewQuantity !== undefined ? plan.previewQuantity : previewLots,
        preview_order_value_usd: plan.preview && plan.preview.orderValue !== undefined ? plan.preview.orderValue : null,
        fill_lots: actualQty,
        intent_lots: finalLot,
        intent_order_value_usd: intentOrderValue,
        intent_margin_usd: intentMargin,
        intent_risk_at_stop_usd: intentRiskAtStop,
        fill_short: fillShort,
      };
      var balanceBefore = acct.equity !== null && acct.equity !== undefined ? Number(acct.equity) : null;
      setOpenTrade(acctNum, {
        live: true,
        account_number: acctNum,
        account_id: acctId,
        alertId: intent.paper_call_id || null,
        paper_call_id: intent.paper_call_id || null,
        intent_id: id,
        ...(isSimB ? { route: 'simB', simB: true } : {}),
        instrument: PAGE_INSTRUMENT.id,
        symbol: PAGE_INSTRUMENT.data_symbol,
        data_symbol: PAGE_INSTRUMENT.data_symbol,
        display_symbol: PAGE_INSTRUMENT.display_symbol,
        taker_fee_rate: execFeeRate,
        leverage: execLeverage,
        contract_size: execContractSize,
        test: false,
        side: side,
        lot: actualQty,
        model_lot: Number(intent.lots),
        stop: stop,
        target: target,
        entry_type: 'market',
        entry_price: entryPrice,
        entry_fee: entryFee,
        entry_price_source: entryLeg ? 'Vest Trade History readback' : 'pending readback',
        order_id: resp.orderId || null,
        position_id: resp.positionId || null,
        command_id: resp.commandId || null,
        stop_loss_ids: resp.stopLossIds || [],
        take_profit_ids: resp.takeProfitIds || [],
        bracket_attached: true,
        bracket_verified: true,
        openedAt: clickedAt,
        opened_at: clickedAt,
        balance_before: balanceBefore,
        planned_risk_usd: fillRiskAtStop,
        lots: actualQty,
        order_value_usd: fillSizing.order_value_usd,
        margin_usd: fillSizing.margin_usd,
        risk_at_stop_usd: fillSizing.risk_at_stop_usd,
        room_usd: fillSizing.room_usd,
        room_left_usd: fillSizing.room_left_usd,
        base_order_value_usd: fillSizing.base_order_value_usd,
        base_lots: fillSizing.base_lots,
        stop_distance_points: fillSizing.stop_distance_points,
        stop_adjusted: fillSizing.stop_adjusted,
        drawdown_floor_usd: fillSizing.drawdown_floor_usd,
        equity_at_sizing_usd: fillSizing.equity_at_sizing_usd,
        size_rule: fillSizing.size_rule,
        fixed_risk_usd: fillSizing.fixed_risk_usd,
        risk_fraction: fillSizing.risk_fraction,
        risk_fraction_reason: fillSizing.risk_fraction_reason,
        risk_multiplier: fillSizing.risk_multiplier,
        risk_budget_usd: fillSizing.risk_budget_usd,
        confidence_reason: fillSizing.confidence_reason,
        size_power_percent: fillSizing.size_power_percent,
        size_leverage: fillSizing.size_leverage,
        order_multiplier: fillSizing.order_multiplier,
        size_method: fillSizing.size_method,
        slider_percent: fillSizing.slider_percent,
        slider_method: fillSizing.slider_method,
        slider_step_percent: fillSizing.slider_step_percent,
        slider_min_percent: fillSizing.slider_min_percent,
        slider_fallback_reason: fillSizing.slider_fallback_reason,
        target_lots: finalLot,
        preview_lots: fillSizing.preview_lots,
        fill_lots: actualQty,
        intent_lots: finalLot,
        intent_order_value_usd: intentOrderValue,
        intent_margin_usd: intentMargin,
        intent_risk_at_stop_usd: intentRiskAtStop,
        fill_short: fillShort,
        intent_vs_fill: intentVsFill,
        intent_sizing: orderSizing,
        sizing: fillSizing,
        reason: intent.reason || null,
        request: actualReq,
        response: resp,
        plan: plan,
        refPrice: refPrice,
      });
      if (!isA) {
        state.breachSince = 0;
        state.breachTag = null;
        var serverTrades = state.runtime && Number.isFinite(Number(state.runtime.trades_today)) ? Number(state.runtime.trades_today) : state.tradesToday;
        state.tradesToday = serverTrades + 1;
      }
      var ofRes = await bgSend({
        type: 'server',
        method: 'POST',
        path: '/api/executions',
        body: {
          event: 'order_filled',
          live: true,
          ...(isSimB ? { route: 'simB', simB: true } : {}),
          account_number: acctNum,
          account_id: acctId,
          intent_id: id,
          paper_call_id: intent.paper_call_id || null,
          alert_id: intent.paper_call_id || intent.alert_id || null,
          instrument: PAGE_INSTRUMENT.id,
          symbol: PAGE_INSTRUMENT.data_symbol,
          data_symbol: PAGE_INSTRUMENT.data_symbol,
          display_symbol: PAGE_INSTRUMENT.display_symbol,
          taker_fee_rate: execFeeRate,
          leverage: execLeverage,
          contract_size: execContractSize,
          point_value_per_lot: execPointValue,
          fees_entry_usd: fillFeesEntry,
          fees_exit_est_usd: fillFeesExit,
          fees_round_trip_usd: fillFeesRoundTrip,
          risk_at_stop_ex_fees_usd: fillRiskExFees,
          test: false,
          counts_as_trade: true,
          side: side,
          lot: actualQty,
          lots: actualQty,
          entry_price: entryPrice,
          entry_price_source: entryLeg ? 'Vest Trade History readback' : 'pending readback',
          ref_price: refPrice,
          fees_usd: entryFee,
          stop: stop,
          target: target,
          reason: intent.reason || null,
          order_id: resp.orderId || null,
          position_id: resp.positionId || null,
          command_id: resp.commandId || null,
          bracket: true,
          bracket_verified: true,
          stop_loss_ids: resp.stopLossIds || [],
          take_profit_ids: resp.takeProfitIds || [],
          request: actualReq,
          response: resp,
          filled_at: new Date(clickedAt).toISOString(),
          plan: plan,
          entry_leg: entryLeg,
          balance_before: balanceBefore,
          risk_estimate_usd: round4(actualRisk),
          risk_at_stop_usd: fillSizing.risk_at_stop_usd,
          planned_risk_usd: fillRiskAtStop,
          order_value_usd: fillSizing.order_value_usd,
          margin_usd: fillSizing.margin_usd,
          room_usd: fillSizing.room_usd,
          room_left_usd: fillSizing.room_left_usd,
          base_order_value_usd: fillSizing.base_order_value_usd,
          base_lots: fillSizing.base_lots,
          stop_distance_points: fillSizing.stop_distance_points,
          stop_adjusted: fillSizing.stop_adjusted,
          drawdown_floor_usd: fillSizing.drawdown_floor_usd,
          equity_at_sizing_usd: fillSizing.equity_at_sizing_usd,
          size_rule: fillSizing.size_rule,
          fixed_risk_usd: fillSizing.fixed_risk_usd,
          risk_fraction: fillSizing.risk_fraction,
          risk_fraction_reason: fillSizing.risk_fraction_reason,
          risk_multiplier: fillSizing.risk_multiplier,
          risk_budget_usd: fillSizing.risk_budget_usd,
          confidence_reason: fillSizing.confidence_reason,
          size_power_percent: fillSizing.size_power_percent,
          size_leverage: fillSizing.size_leverage,
          order_multiplier: fillSizing.order_multiplier,
          size_method: fillSizing.size_method,
          slider_percent: fillSizing.slider_percent,
          slider_method: fillSizing.slider_method,
          slider_min_percent: fillSizing.slider_min_percent,
          slider_step_percent: fillSizing.slider_step_percent,
          slider_fallback_reason: fillSizing.slider_fallback_reason,
          slider_attempts: fillSizing.slider_attempts,
          target_lots: finalLot,
          preview_lots: fillSizing.preview_lots,
          preview_quantity: fillSizing.preview_quantity,
          preview_order_value_usd: fillSizing.preview_order_value_usd,
          fill_lots: actualQty,
          intent_lots: finalLot,
          intent_order_value_usd: intentOrderValue,
          intent_margin_usd: intentMargin,
          intent_risk_at_stop_usd: intentRiskAtStop,
          fill_short: fillShort,
          intent_vs_fill: intentVsFill,
          intent_sizing: orderSizing,
          sizing: fillSizing,
        },
      });
      if (ofRes && ofRes.ok && ofRes.data && ofRes.data.journal_id) {
        var otAfter = getOpenTrade(acctNum);
        if (otAfter) otAfter.journal_id = ofRes.data.journal_id;
      }
      showToast((isSimB ? 'SIM B FILLED [Account ' : 'LIVE FILLED [Account ') + acctNum + '] ' + side + ' ' + actualQty + ' @ ' + (entryPrice || 'readback pending') + ' · SL ' + stop + ' TP ' + target + ' · bracket confirmed', 'ok');
      renderAll();
      return true;
    } catch (e) {
      await handleExecFailure({ id: intent.paper_call_id || 'live-intent' }, 'Account ' + acctLabel(acctNum) + ' live execution error: ' + ((e && e.message) || e), { live: true, account_number: acctNum, account_id: acctId, intent_id: id, paper_call_id: intent.paper_call_id || null, position_opened: true, ...(isSimB ? { route: 'simB', simB: true } : {}) });
      return true;
    } finally {
      // Return the Vest page to Account B after working on Account A before
      // releasing the busy gate, so the share ticket is never used concurrently.
      if (isA && state.power) { try { await EXEC.selectAccount(); } catch (eSw) {} }
      state.execBusy = false;
      state.intentBusy = false;
    }
  }

  // Account A trade management request from the server (2026-12-23):
  //   close      -> close ONLY the bot's own position at market (Close, never
  //                 Flatten All); the stated cause is stored on the trade so
  //                 the close record carries the management exit reason.
  //   set_target -> move the Vest take-profit to the new real level through
  //                 the page's own TP/SL controls; the stop is never changed.
  // Every result is reported back with manage_result (ok true/false).
  async function handleLiveAManageRequest(req) {
    if (!req || typeof req !== 'object' || !req.id || state.manageReqBusy) return false;
    var t = getOpenTrade('1001');
    if (!t) return false;
    if (state.execBusy || state.intentBusy || state.stopBusy || state.manageBusy) return false;
    if (!state.processedManageReqIds) state.processedManageReqIds = {};
    if (state.processedManageReqIds[req.id]) return false;
    state.processedManageReqIds[req.id] = true;
    state.manageReqBusy = true;
    var exAm = execFor('1001');
    var reqJournal = req.journal_id ? String(req.journal_id) : null;
    var postManageResult = async function (ok, error, extra) {
      await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: Object.assign({ event: 'manage_result', live: true, account_number: Risk.ACCOUNT_A_NUMBER, journal_id: t.journal_id || reqJournal, request_id: req.id, action: req.action, ok: ok === true, error: error || null, reason_code: req.reason_code || null, at: new Date().toISOString() }, extra || {}) });
    };
    try {
      if (reqJournal && t.journal_id && String(t.journal_id) !== reqJournal) {
        await postManageResult(false, 'manage request is for another trade');
        return false;
      }
      if (!isAccountSelected('1001')) {
        var selM = await ensureAccountSelected('1001');
        if (!selM || !selM.ok) {
          await postManageResult(false, 'Account A could not be selected: ' + String((selM && selM.error) || '').slice(0, 100));
          return false;
        }
      }
      if (req.action === 'close') {
        t.manage_exit = { request_id: req.id, reason_code: req.reason_code || 'managed_exit', reason: req.reason || 'trade management exit', at: req.created_at || new Date().toISOString() };
        var ciM = await exAm.closeOwnPosition();
        if (ciM && ciM.flatNow !== true) { await sleep(700); ciM = await exAm.closeOwnPosition(); }
        var flatOkM = !!(ciM && ciM.flatNow === true);
        await postManageResult(flatOkM, flatOkM ? null : ('closeOwnPosition did not flatten yet: ' + String((ciM && ciM.error) || 'no confirm')));
        state.lastStatusNote = 'Management exit [Account A] (' + String(req.reason_code || 'managed_exit') + '): ' + (flatOkM ? 'bot trade closed at market' : 'close not confirmed yet');
        if (flatOkM) showToast('MANAGED EXIT [Account A]: ' + String(req.reason_code || 'invalid setup') + ' — bot trade closed at market.', 'warn');
        return flatOkM;
      }
      if (req.action === 'set_target') {
        var newTarget = Number(req.new_target);
        if (!(newTarget > 0)) { await postManageResult(false, 'new target invalid'); return false; }
        if (typeof exAm.modifyPositionTpSl !== 'function') { await postManageResult(false, 'executor has no TP/SL edit path'); return false; }
        var beforeTarget = Number(t.target);
        var mr = await exAm.modifyPositionTpSl({ side: t.side, target: newTarget, stop: null, oldTarget: beforeTarget });
        if (mr && mr.ok === true) {
          t.target = newTarget;
          await postManageResult(true, null, { target: newTarget, previous_target: Number.isFinite(beforeTarget) ? beforeTarget : null });
          state.lastStatusNote = 'Target moved [Account A]: TP ' + beforeTarget + ' -> ' + newTarget + ' on Vest (stop unchanged)';
          showToast('TARGET MOVED [Account A]: TP ' + newTarget + ' on Vest (stop stays).', 'ok');
          return true;
        }
        await postManageResult(false, (mr && mr.error) || 'TP/SL edit not available on the Vest page; old target kept');
        return false;
      }
      if (req.action === 'trail_stop') {
        var newStop = Number(req.new_stop);
        if (!(newStop > 0)) { await postManageResult(false, 'new stop invalid'); return false; }
        var beforeStop = Number(t.stop);
        var stopSide = t.side === 'short' ? 'short' : 'long';
        if (!(beforeStop > 0)) { await postManageResult(false, 'current stop missing'); return false; }
        if (stopSide === 'long' ? !(newStop > beforeStop + 1e-9) : !(newStop < beforeStop - 1e-9)) {
          await postManageResult(false, 'stop edit refused: would widen or remove the Vest stop');
          return false;
        }
        if (typeof exAm.modifyPositionTpSl !== 'function') { await postManageResult(false, 'executor has no TP/SL edit path'); return false; }
        var mrS = await exAm.modifyPositionTpSl({ side: stopSide, target: null, stop: newStop, oldStop: beforeStop });
        if (mrS && mrS.ok === true) {
          t.stop = newStop;
          if (!t.manage || typeof t.manage !== 'object') t.manage = {};
          t.manage.stop = newStop;
          await postManageResult(true, null, { stop: newStop, previous_stop: Number.isFinite(beforeStop) ? beforeStop : null, target_unchanged: Number(t.target) });
          state.lastStatusNote = 'Stop trailed [Account A]: SL ' + beforeStop + ' -> ' + newStop + ' on Vest (never widened; target unchanged)';
          showToast('STOP TRAILED [Account A]: SL ' + newStop + ' on Vest (never widened).', 'ok');
          return true;
        }
        await postManageResult(false, (mrS && mrS.error) || 'stop edit not available on the Vest page; old stop kept');
        return false;
      }
      await postManageResult(false, 'unknown manage action: ' + String(req.action || ''));
      return false;
    } catch (eM) {
      await postManageResult(false, String((eM && eM.message) || eM).slice(0, 200));
      return false;
    } finally {
      if (state.power) { try { await EXEC.selectAccount(); } catch (eSwM) {} }
      state.manageReqBusy = false;
    }
  }

  // Sim B trade management (2026-12-27): executed from the server simB
  // manage_request created by a +0.5R / +1R milestone check. Same actions as
  // Account A, scoped to the Account B sim trade only:
  //   close      -> close only the bot's own sim position at market and store
  //                 the named cause on the trade (finalizeOpenTrade reports it).
  //   trail_stop -> tighten the Vest stop through the page TP/SL controls
  //                 (never widen or remove the stop; target unchanged).
  //   set_target -> move the Vest take-profit (stop unchanged).
  // Every result is reported back with manage_result tagged route simB.
  async function handleSimBManageRequest(req) {
    if (!req || typeof req !== 'object' || !req.id || state.manageReqBusy) return false;
    var simCfgB = state.simB && typeof state.simB === 'object' ? state.simB : {};
    if (simCfgB.floor_hit === true) return false;
    var t = getOpenTrade('1002');
    if (!t || !(t.simB === true || t.route === 'simB')) return false;
    if (state.execBusy || state.intentBusy || state.stopBusy || state.manageBusy) return false;
    if (!state.processedManageReqIds) state.processedManageReqIds = {};
    if (state.processedManageReqIds[req.id]) return false;
    state.processedManageReqIds[req.id] = true;
    state.manageReqBusy = true;
    var exBm = execFor('1002');
    var reqJournal = req.journal_id ? String(req.journal_id) : null;
    var postSimBManageResult = async function (ok, error, extra) {
      await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: Object.assign({ event: 'manage_result', live: true, route: 'simB', simB: true, account_number: Risk.ACCOUNT_NUMBER, journal_id: t.journal_id || reqJournal, request_id: req.id, action: req.action, ok: ok === true, error: error || null, reason_code: req.reason_code || null, reason: req.reason || null, at: new Date().toISOString() }, extra || {}) });
    };
    try {
      if (reqJournal && t.journal_id && String(t.journal_id) !== reqJournal) {
        await postSimBManageResult(false, 'manage request is for another trade');
        return false;
      }
      if (!isAccountSelected('1002')) {
        var selSB = await ensureAccountSelected('1002');
        if (!selSB || !selSB.ok) {
          await postSimBManageResult(false, 'Account B could not be selected: ' + String((selSB && selSB.error) || '').slice(0, 100));
          return false;
        }
      }
      if (req.action === 'close') {
        t.manage_exit = { request_id: req.id, reason_code: req.reason_code || 'simB_managed_exit', reason: req.reason || 'sim trade management exit', at: req.created_at || new Date().toISOString() };
        var ciS = await exBm.closeOwnPosition();
        if (ciS && ciS.flatNow !== true) { await sleep(700); ciS = await exBm.closeOwnPosition(); }
        var flatOkS = !!(ciS && ciS.flatNow === true);
        if (!flatOkS) t.manage_exit = null;
        await postSimBManageResult(flatOkS, flatOkS ? null : ('closeOwnPosition did not flatten yet: ' + String((ciS && ciS.error) || 'no confirm')));
        state.lastStatusNote = 'Sim B management exit (' + String(req.reason_code || 'simB_managed_exit') + '): ' + (flatOkS ? 'bot sim trade closed at market' : 'close not confirmed yet; bracket stays');
        if (flatOkS) showToast('SIM B MANAGED EXIT (' + String(req.reason_code || 'named cause') + '): bot sim trade closed at market.', 'warn');
        return flatOkS;
      }
      if (req.action === 'set_target') {
        var newTargetB = Number(req.new_target);
        if (!(newTargetB > 0)) { await postSimBManageResult(false, 'new target invalid'); return false; }
        if (typeof exBm.modifyPositionTpSl !== 'function') { await postSimBManageResult(false, 'executor has no TP/SL edit path'); return false; }
        var beforeTargetB = Number(t.target);
        var mrBt = await exBm.modifyPositionTpSl({ side: t.side, target: newTargetB, stop: null, oldTarget: beforeTargetB });
        if (mrBt && mrBt.ok === true) {
          t.target = newTargetB;
          await postSimBManageResult(true, null, { target: newTargetB, previous_target: Number.isFinite(beforeTargetB) ? beforeTargetB : null, stop_unchanged: Number(t.stop) });
          state.lastStatusNote = 'Target moved [Sim B]: TP ' + beforeTargetB + ' -> ' + newTargetB + ' on Vest (stop unchanged)';
          showToast('TARGET MOVED [Sim B]: TP ' + newTargetB + ' on Vest (stop stays).', 'ok');
          return true;
        }
        await postSimBManageResult(false, (mrBt && mrBt.error) || 'TP/SL edit not available on the Vest page; old target kept');
        return false;
      }
      if (req.action === 'trail_stop') {
        var newStopB = Number(req.new_stop);
        if (!(newStopB > 0)) { await postSimBManageResult(false, 'new stop invalid'); return false; }
        var beforeStopB = Number(t.stop);
        var stopSideB = t.side === 'short' ? 'short' : 'long';
        if (!(beforeStopB > 0)) { await postSimBManageResult(false, 'current stop missing'); return false; }
        if (stopSideB === 'long' ? !(newStopB > beforeStopB + 1e-9) : !(newStopB < beforeStopB - 1e-9)) {
          await postSimBManageResult(false, 'stop edit refused: would widen or remove the Vest stop');
          return false;
        }
        if (typeof exBm.modifyPositionTpSl !== 'function') { await postSimBManageResult(false, 'executor has no TP/SL edit path'); return false; }
        var mrBs = await exBm.modifyPositionTpSl({ side: stopSideB, target: null, stop: newStopB, oldStop: beforeStopB });
        if (mrBs && mrBs.ok === true) {
          t.stop = newStopB;
          if (!t.manage || typeof t.manage !== 'object') t.manage = {};
          t.manage.stop = newStopB;
          await postSimBManageResult(true, null, { stop: newStopB, previous_stop: Number.isFinite(beforeStopB) ? beforeStopB : null, target_unchanged: Number(t.target) });
          state.lastStatusNote = 'Stop trailed [Sim B]: SL ' + beforeStopB + ' -> ' + newStopB + ' on Vest (never widened; target unchanged)';
          showToast('STOP TRAILED [Sim B]: SL ' + newStopB + ' on Vest (never widened).', 'ok');
          return true;
        }
        await postSimBManageResult(false, (mrBs && mrBs.error) || 'stop edit not available on the Vest page; old stop kept');
        return false;
      }
      await postSimBManageResult(false, 'unknown manage action: ' + String(req.action || ''));
      return false;
    } catch (eSB) {
      await postSimBManageResult(false, String((eSB && eSB.message) || eSB).slice(0, 200));
      return false;
    } finally {
      state.manageReqBusy = false;
    }
  }

  // Serialized gate: reserve the single Vest ticket synchronously before the
  // first await, so concurrent intents for 1002 and 1001 cannot race each other.
  async function handleLiveIntent(intent) {
    if (!intent || typeof intent !== 'object') return false;
    var id0 = String(intent.intent_id || '');
    if (!id0 || state.processedIntentIds[id0]) return false;
    if (state.liveIntentGate || state.intentBusy || state.execBusy || state.stopBusy || state.manageReqBusy) return false;
    state.liveIntentGate = true;
    state.intentBusy = true;
    state.execBusy = true;
    try {
      return await handleLiveIntentInner(intent);
    } finally {
      state.liveIntentGate = false;
      state.intentBusy = false;
      state.execBusy = false;
    }
  }

  // Read the platform Open Orders tab. Returns ok=true only when the tab was
  // actually opened and read; bracket_present=true means a stop or target
  // order is still listed on the page.
  async function readPlatformOpenOrders(accountNumber) {
    var acctNum = String(accountNumber || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    var exO = execFor(acctNum);
    try {
      var clicked = typeof exO.clickAccountTab === 'function' ? await exO.clickAccountTab('orders') : false;
      if (!clicked) return { ok: false, rows: [], count: null, bracket_present: null, reason: 'open orders tab not available' };
      await sleep(600);
      var rows = typeof exO.readOpenOrdersDom === 'function' ? (exO.readOpenOrdersDom() || []) : [];
      // The Open Orders table lists every account. Ignore a row that names
      // another account, the same way the Trade History readback does; a row
      // with no account label belongs to the selected account.
      var ownRows = [];
      var bracket = false;
      for (var i = 0; i < rows.length; i++) {
        var rawTxt = String((rows[i] && rows[i].text) || '');
        var acctMatch = rawTxt.match(/Account\s+(\d+)/i);
        if (acctMatch && acctMatch[1] !== acctNum) continue;
        ownRows.push(rows[i]);
        var txt = rawTxt.toLowerCase();
        if (txt && /(stop|take|profit|loss)/.test(txt)) { bracket = true; break; }
      }
      return { ok: true, rows: ownRows, count: ownRows.length, bracket_present: bracket };
    } catch (e) {
      return { ok: false, rows: [], count: null, bracket_present: null, reason: String((e && e.message) || e) };
    }
  }

  // Late entry-fill readback from the platform Trade History (used when the
  // history row was not ready right after submit).
  async function tryEntryReadback(t) {
    if (!t || (t.entry_price !== null && t.entry_price !== undefined && Number(t.entry_price) > 0)) return false;
    var now = Date.now();
    if (t.lastEntryReadbackAt && now - t.lastEntryReadbackAt < 4000) return false;
    t.lastEntryReadbackAt = now;
    var openedMs = tradeOpenedMs(t);
    if (!Number.isFinite(openedMs)) return false;
    var tAcct = String(t.account_number || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    if (tAcct === Risk.ACCOUNT_A_NUMBER && !isAccountSelected('1001')) return false;
    var hist = await readVestTradeHistory(tAcct);
    var legs = findTradeLegs(hist.items, { side: t.side, since: openedMs - 180000 });
    var entryLeg = legs.entry || null;
    if (!entryLeg || !(entryLeg.price > 0)) return false;
    t.entry_price = entryLeg.price;
    if (entryLeg.fee !== null && entryLeg.fee !== undefined) t.entry_fee = entryLeg.fee;
    t.entry_price_source = 'Vest Trade History readback';
    await bgSend({
      type: 'server',
      method: 'POST',
      path: '/api/executions',
      body: {
        event: 'entry_readback', live: t.live === true, account_number: t.account_number || Risk.ACCOUNT_NUMBER,
        paper_call_id: t.paper_call_id || null, journal_id: t.journal_id || null, alert_id: t.alertId || null,
        intent_id: t.intent_id || null, entry_price: t.entry_price, fees_usd: t.entry_fee !== undefined ? t.entry_fee : null,
        entry_leg: entryLeg, at: new Date().toISOString(),
      },
    });
    renderAll();
    return true;
  }

  async function manageOpenTrade(accountNumber) {
    var acctNum = String(accountNumber || Risk.ACCOUNT_NUMBER) === Risk.ACCOUNT_A_NUMBER ? Risk.ACCOUNT_A_NUMBER : Risk.ACCOUNT_NUMBER;
    var isA = acctNum === Risk.ACCOUNT_A_NUMBER;
    var mEx = execFor(acctNum);
    if (!getOpenTrade(acctNum) || state.manageBusy || state.stopBusy || state.execBusy || state.intentBusy) return;
    state.manageBusy = true;
    try {
      var t = getOpenTrade(acctNum);
      var acct = liveAccountInfo(acctNum);
      var pos = mEx.getPositionIndicators();
      var openedMs = tradeOpenedMs(t);
      var freshOpen = Number.isFinite(openedMs) && Date.now() - openedMs <= 2500;
      if (!freshOpen && !pos.hasOpenPosition) {
        // No position on the page. Confirm the Open Orders tab shows no open
        // stop/target order too, twice in a row, then mark the trade closed.
        var oo = await readPlatformOpenOrders(acctNum);
        if (oo.ok && oo.bracket_present === false) {
          if (isA) t._closeConfirm = (t._closeConfirm || 0) + 1;
          else state.closeConfirmCount = (state.closeConfirmCount || 0) + 1;
          var confirmN = isA ? t._closeConfirm : state.closeConfirmCount;
          if (confirmN >= 2) {
            await finalizeOpenTrade(!isA && t.breachTag ? 'bracket_' + t.breachTag : 'closed_on_vest', acctNum);
            return;
          }
        } else {
          if (isA) t._closeConfirm = 0;
          else state.closeConfirmCount = 0;
        }
        return;
      }
      if (isA) t._closeConfirm = 0;
      else state.closeConfirmCount = 0;
      if (t.entry_price === null || t.entry_price === undefined) {
        try { await tryEntryReadback(t); } catch (e) {}
      }
      // Account A trade management (2026-12-23): trailing take-profit level
      // set by the server behind structure after +1R while the trend agrees.
      // When price reaches it, close ONLY the bot trade at market. The Vest
      // stop stays attached and is never removed or changed here.
      if (isA) {
        var tel = t.manage_exit_level !== null && t.manage_exit_level !== undefined ? Number(t.manage_exit_level) : NaN;
        if (Number.isFinite(tel) && tel > 0 && !t._trailCloseBusy) {
          var tq = currentQuote();
          var tpx = tq && Number.isFinite(Number(tq.mid)) ? Number(tq.mid) : (state.lastPrice !== null && state.lastPrice !== undefined && Number.isFinite(Number(state.lastPrice)) ? Number(state.lastPrice) : null);
          if (tpx !== null) {
            var tHit = t.side === 'long' ? tpx <= tel : tpx >= tel;
            if (tHit) {
              t._trailCloseBusy = true;
              try {
                if (!isAccountSelected('1001')) {
                  var selT = await ensureAccountSelected('1001');
                  if (!selT || !selT.ok) { t._trailCloseBusy = false; return; }
                }
                var causeT = t.manage_exit_reason || { reason_code: 'trail_profit_lock', reason: 'trailing exit level set behind structure' };
                t.manage_exit = {
                  reason_code: 'trail_exit',
                  reason: 'price ' + tpx + ' hit the trailing exit level ' + tel + ' for the ' + t.side + ' trade (trail cause: ' + String(causeT.reason || causeT.reason_code || 'trailing protection') + ')',
                  trail_level: tel, trigger_price: tpx, at: new Date().toISOString(),
                };
                var cInfo = await mEx.closeOwnPosition();
                if (cInfo && cInfo.flatNow !== true) { await sleep(700); cInfo = await mEx.closeOwnPosition(); }
                if (mEx !== EXEC && state.power) { try { await EXEC.selectAccount(); } catch (eSwT) {} }
                var trailFlat = !!(cInfo && cInfo.flatNow === true);
                await bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'manage_result', live: true, account_number: Risk.ACCOUNT_A_NUMBER, journal_id: t.journal_id || null, action: 'trail_exit', ok: trailFlat, trigger_price: tpx, trail_level: tel, reason: 'trailing exit level hit: close own position' + (trailFlat ? ' (flat)' : ' (not confirmed yet; normal close detection continues)'), at: new Date().toISOString() } });
                state.lastStatusNote = 'Trailing exit [Account A]: level ' + tel + ' hit at ' + tpx + (trailFlat ? ' — bot trade closed' : ' — close not confirmed yet');
                if (trailFlat) showToast('TRAILING EXIT [Account A]: bot trade closed at market (trail level ' + tel + ' hit). Vest stop stayed in place until the close.', 'ok');
              } catch (eT) {
                state.lastStatusNote = 'Trailing exit error [Account A]: ' + String((eT && eT.message) || eT);
              } finally {
                t._trailCloseBusy = false;
              }
            }
          }
        }
      }
      // Account B boundary is only the $995 equity floor, enforced by the
      // server. On a hit the server disarms and sends flatten_request for the
      // bot-opened trade only. No day stop, no hard stop, no auto-flatten-all.
      // Account A uses only the $40 drawdown floor below the baseline.
      if (!isA) {
        var last = state.lastPrice;
        if (last !== null && last !== undefined && Number.isFinite(Number(last))) {
          var exChk = Risk.checkExit({
            side: t.side,
            stop: t.stop,
            target: t.target,
            lastPrice: Number(last),
            equity: acct.equity,
            floorEquityUsd: Risk.LIVE_EQUITY_FLOOR_USD,
            startingEquity: acct.startingEquity || Risk.STARTING_EQUITY_USD,
            realizedPnlUsd: state.runtime && Number.isFinite(Number(state.runtime.live_realized_pnl_usd)) ? Number(state.runtime.live_realized_pnl_usd) : state.realizedPnlUsd,
          });
          if (exChk.floorHit) {
            state.lastStatusNote = 'Drawdown floor hit — Account B' + ' disarmed; only the bot trade is flattened';
          } else if (exChk.tags.indexOf('stop_breached') >= 0 || exChk.tags.indexOf('target_breached') >= 0) {
            state.lastStatusNote = 'Bracket manages exit (no auto-flatten)';
          }
        }
      }
      renderHeader();
      renderStatus();
    } finally {
      state.manageBusy = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Feed polling and live engine loop
  // ---------------------------------------------------------------------------
  async function pollFeed() {
    var bars = await getKlines('1m');
    if (bars.length < 2) throw new Error('Not enough 1m candles from Vest feed');
    var closed = bars.slice(0, -1);
    state.barsAll = bars;
    state.closed1m = closed;
    state.lastPrice = bars[bars.length - 1].c;
    state.lastFeedAt = Date.now();
    state.feedError = null;

    // BTC-PERP uses the server 5m loop (paper + Account A live intents). The
    // old NDX 1m alert engine runs only on the NDX page.
    if (PAGE_INSTRUMENT.id !== 'ndx') return;
    if (!state.running) return;

    if (state.lastProcessedBarT === null) {
      state.lastProcessedBarT = closed[closed.length - 1].t;
      return;
    }

    var fresh = [];
    for (var i = 0; i < closed.length; i++) {
      if (closed[i].t > state.lastProcessedBarT) fresh.push(closed[i]);
    }
    if (!fresh.length) return;

    if (fresh.length > 5) {
      // Long gap (tab slept, network dropped). Do not fire stale alerts.
      state.lastProcessedBarT = closed[closed.length - 1].t;
      showToast('Feed gap: resynced to the latest 1m bar, skipped ' + (fresh.length - 1) + ' old bar(s).', 'warn');
      return;
    }

    for (var f = 0; f < fresh.length; f++) {
      var nb = fresh[f];
      var idx = -1;
      for (var c = 0; c < closed.length; c++) {
        if (closed[c].t === nb.t) {
          idx = c;
          break;
        }
      }
      if (idx < 0) continue;
      var hist = closed.slice(Math.max(0, idx - 999), idx + 1);
      var res = Engine.onBarClose(hist, state.settings, state.engineState);
      state.engineState = res.state;
      state.lastProcessedBarT = nb.t;
      state.closesEvaluated++;
      state.lastCloseNy = Engine.formatNY(nb.t + Engine.BAR_MS);
      if (res.alert) {
        try {
          await createAndSaveAlert(res.alert, hist, false);
        } catch (e) {
          showToast('Alert processing error: ' + ((e && e.message) || e), 'err');
        }
      }
    }
  }

  async function loopStep() {
    clearTimeout(state.loopTimer);
    if (state.mounted && isTargetPath()) {
      if (state.power) {
        if (!state.polling) {
          state.polling = true;
          try {
            await pollFeed();
          } catch (e) {
            state.feedError = String((e && e.message) || e);
          } finally {
            state.polling = false;
          }
          renderHeader();
          renderStatus();
        }
        state.ticks++;
        if (state.ticks % 5 === 0) {
          try { await pingHealth(); } catch (e) {}
        }
        if (state.pending.length) {
          try { await flushPending(); } catch (e) {}
        }
        if (state.running && state.lastFeedAt && Date.now() - state.lastFeedAt > 20000 && !state.feedError) {
          state.feedError = 'Feed stale (no update for 20s)';
        }
      }
      // Stage 3: heartbeat every tick (even when power is off); manage open trade; poll decisions.
      try { await sendHeartbeat(); } catch (e) {}
      if (state.openTrade) {
        try { await manageOpenTrade(); } catch (e) {}
      }
      if (!state.alertPollBusy && Date.now() - state.lastAlertPollAt > 1800 && state.serverOnline !== false) {
        pollAlertsAndDecisions().catch(function () {});
      } else if (state.serverOnline !== false && state.logAlerts.some(function (a) { return a.decision && a.decision.action === 'trade' && !state.processedDecisionKeys[alertDecisionKey(a)]; })) {
        processDecisionsFromAlerts().catch(function () {});
      }
    }
    state.loopTimer = setTimeout(loopStep, POLL_MS);
  }

  function startLoop() {
    if (state.loopStarted) return;
    state.loopStarted = true;
    loopStep();
  }

  function togglePower() {
    state.power = !state.power;
    if (!state.power) {
      state.running = false;
      state.engineState = Engine.createState();
      state.lastProcessedBarT = null;
      // OFF disarms and stops. NEVER flattens positions.
      performStop('power_off', { silent: true }).then(function () {
        showToast('Power OFF — live trading disarmed. No position flattened; open trade keeps its stop/target.', 'warn');
      }).catch(function () {});
    }
    renderHeader();
    renderStatus();
    renderFooter();
  }

  async function startEngine() {
    if (!state.power) return;
    if (!state.closed1m.length) {
      showToast('Feed is still loading. Wait a moment, then press START.', 'warn');
      return;
    }
    if (state.serverOnline === false) {
      showToast('Local server offline. Start node server.mjs first.', 'err');
      return;
    }
    var r = await bgSend({ type: 'server', method: 'POST', path: '/api/engine/start', body: { at: Date.now() } });
    if (!r || !r.ok || !r.data || !r.data.ok) {
      showToast('START failed: ' + ((r && r.data && r.data.error) || (r && r.error) || 'server error'), 'err');
      return;
    }
    if (r.data.runtime) applyRuntime(r.data.runtime);
    if (r.data.arming_requirements) state.arming = r.data.arming_requirements;
    state.running = true;
    state.engineState = Engine.createState();
    state.lastProcessedBarT = state.closed1m[state.closed1m.length - 1].t;
    state.closesEvaluated = 0;
    state.lastCloseNy = null;
    state.lastAlertAt = null;
    state.lastStatusNote = null;
    loadStateFromServer(false).catch(function () {});
    renderAll();
    if (liveBFloorHit() || state.floorHitB === true) {
      showToast('Engine started in MONITOR ONLY: Account B' + ' floor hit — alerts/decisions logged, no trades.', 'warn');
    } else if (state.armed) {
      showToast('Engine RUNNING · ARMED on Account B' + '.', 'ok');
    } else {
      showToast('Engine started. NOT ARMED (dry run): alerts will be decided and logged, no orders sent.', 'ok');
    }
  }

  function toggleRunning() {
    if (!state.power) return;
    if (state.running) {
      performStop('stop_button').catch(function () {});
      return;
    }
    startEngine().catch(function (e) {
      showToast('START error: ' + ((e && e.message) || e), 'err');
    });
  }

  async function runForcedTest() {
    if (state.testBusy) return;
    state.testBusy = true;
    syncTestButtons();
    showToast('Forced test alert: fetching Vest candles and drawing charts…', 'info');
    try {
      var all = await getKlines('1m');
      var closed = all.slice(0, -1);
      if (closed.length < 2) throw new Error('Not enough closed 1m candles from Vest feed');
      state.barsAll = all;
      state.closed1m = closed;
      state.lastPrice = all[all.length - 1].c;
      state.lastFeedAt = Date.now();
      state.feedError = null;
      if (state.running && state.lastProcessedBarT === null) state.lastProcessedBarT = closed[closed.length - 1].t;
      var hist = closed.slice(-1000);
      var testAlert = Engine.makeTestAlert(hist, state.settings);
      if (!testAlert) throw new Error('Could not build the test alert');
      await createAndSaveAlert(testAlert, hist, true);
      if (state.activeTab !== 'log') {
        state.activeTab = 'log';
        renderTabs();
        renderLog();
      }
      renderHeader();
      renderStatus();
      showToast('Test alert saved. Model decision pending; test alerts never send live orders.', 'ok');
      setTimeout(function () { pollAlertsAndDecisions().catch(function () {}); }, 1200);
    } catch (e) {
      showToast('Forced test alert failed: ' + ((e && e.message) || e), 'err');
    } finally {
      state.testBusy = false;
      syncTestButtons();
      renderHeader();
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------
  function accountLabels(a) {
    var left = a.left !== undefined && a.left !== null ? { v: a.left, calc: false } : a.target !== null && a.target !== undefined && a.balance !== null && a.balance !== undefined ? { v: round2(Number(a.target) - Number(a.balance)), calc: true } : null;
    var made = a.made !== undefined && a.made !== null ? { v: a.made, calc: false } : a.balance !== null && a.balance !== undefined && a.startingBalance !== null && a.startingBalance !== undefined ? { v: round2(Number(a.balance) - Number(a.startingBalance)), calc: true } : null;
    return { left: left, made: made };
  }

  // The panel must show the live mode and armed state from the server runtime,
  // and a model status only while it is current (checked within 24h).
  var MODEL_STATUS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  function modelStatusIsCurrent(ms) {
    if (!ms || typeof ms !== 'object') return false;
    var at = ms.checked_at ? Date.parse(ms.checked_at) : NaN;
    if (!isFinite(at)) return false;
    var age = Date.now() - at;
    return age >= -300000 && age <= MODEL_STATUS_MAX_AGE_MS;
  }
  function panelStageFromServer() {
    if (state.serverOnline === false) return { text: 'SERVER OFFLINE', cls: 'off' };
    if (state.vestLoggedOut === true) return { text: 'VEST LOGGED OUT · LOG IN ON VEST TAB', cls: 'off' };
    var rt = state.runtime;
    if (!rt || typeof rt !== 'object') return { text: 'WAITING FOR SERVER', cls: 'off' };
    var aBs = rt.armed === true && rt.paper_mode === false;
    var sims = !!(rt.simB && rt.simB.enabled === true && rt.simB.armed === true && rt.simB.floor_hit !== true);
    var lAs = rt.live_accounts && rt.live_accounts['1001'];
    var aAs = !!(lAs && lAs.armed === true);
    if (aBs && aAs) return { text: 'ARMED · ACCT 1002 + 1001', cls: 'armed' };
    if (sims && aAs) return { text: 'ARMED · SIM B + ACCT 1001', cls: 'armed' };
    if (sims) return { text: 'ARMED · SIM ACCT ' + Risk.ACCOUNT_NUMBER, cls: 'armed' };
    if (aBs) return { text: 'ARMED · ACCT ' + Risk.ACCOUNT_NUMBER, cls: 'armed' };
    if (aAs) return { text: 'ARMED · ACCT ' + Risk.ACCOUNT_A_NUMBER, cls: 'armed' };
    if (rt.simB && rt.simB.floor_hit === true) return { text: 'FLOOR HIT · SIM B DISARMED', cls: 'off' };
    var lBs = rt.live_accounts && rt.live_accounts['1002'];
    if ((rt.liveB && rt.liveB.floor_hit === true) || rt.floor_hit === true || (lBs && lBs.floor_hit === true)) return { text: 'FLOOR HIT · ACCT ' + Risk.ACCOUNT_NUMBER + ' DISARMED', cls: 'off' };
    if (lAs && lAs.drawdown_hit === true) return { text: 'FLOOR HIT · ACCT ' + Risk.ACCOUNT_A_NUMBER + ' DISARMED', cls: 'off' };
    if (rt.paper_mode === true) return { text: 'PAPER MODE · NOT ARMED', cls: 'off' };
    if (rt.dry_run !== false) return { text: 'DRY RUN · NOT ARMED', cls: 'off' };
    return { text: 'NOT ARMED', cls: 'off' };
  }

  function renderHeader() {
    if (!state.mounted) return;
    var powerBtn = $('vb-power');
    var startBtn = $('vb-start');
    var priceEl = $('vb-price');
    var acctEl = $('vb-acct');
    var countEl = $('vb-logcount');
    if (powerBtn) {
      powerBtn.textContent = state.power ? 'ON' : 'OFF';
      powerBtn.className = 'vb-power' + (state.power ? ' on' : '');
      powerBtn.setAttribute('aria-checked', state.power ? 'true' : 'false');
    }
    if (startBtn) {
      startBtn.textContent = state.running ? 'STOP' : 'START';
      startBtn.className = 'vb-start' + (state.running ? ' running' : '');
      startBtn.disabled = !state.power || state.testBusy;
      startBtn.title = state.running ? 'Stop evaluating 1m closes' : 'Start evaluating closed 1m candles';
    }
    if (priceEl) priceEl.textContent = state.lastPrice !== null ? fmtPrice(state.lastPrice) : '—';
    if (acctEl) {
      var live = liveAccountInfo();
      var num = live.accountNumber || (state.accounts.find(function (a) { return a.number && String(a.number).trim(); }) || {}).number;
      var infoAh = state.accountInfo['1001'] || null;
      var txt = num ? '#' + num + (live.equity !== null && live.equity !== undefined ? ' · ' + fmtMoney(live.equity) : '') : '—';
      if (infoAh && infoAh.equity !== null && infoAh.equity !== undefined) txt += ' | #1001 ' + fmtMoney(infoAh.equity);
      acctEl.textContent = txt;
      acctEl.title = 'Account #' + num + ' (1002) live equity' + (infoAh && infoAh.equity !== null ? ' · Account #1001 live equity ' + fmtMoney(infoAh.equity) : '') + ' — selected ticket account reads on Account B; Account A is scanned separately';
    }
    if (countEl) countEl.textContent = String(state.logAlerts.length);
    var stageEl = $('vb-stage');
    if (stageEl) {
      var stage = panelStageFromServer();
      stageEl.textContent = 'STAGE 3 · ' + stage.text;
      stageEl.className = 'vb-stage' + (stage.cls ? ' ' + stage.cls : '');
    }
    var modelEl = $('vb-model');
    if (modelEl) {
      var ms = state.modelStatus;
      if (!modelStatusIsCurrent(ms)) {
        modelEl.textContent = 'no current call';
        modelEl.title = ms && (ms.checked_at || ms.detail)
          ? 'Old model status hidden (last call ' + (ms.checked_at || 'unknown time') + '). It shows again only after a new decision call.'
          : 'No model call yet';
      } else if (ms.ok === true) {
        modelEl.textContent = (ms.provider || 'model') + ' · OK';
        modelEl.title = (ms.provider || '') + ' / ' + (ms.model || '') + ' · ' + (ms.checked_at || '') + ' · ' + (ms.detail || '');
      } else {
        modelEl.textContent = (ms.provider || 'model') + ' · FAILED';
        modelEl.title = String(ms.error || ms.detail || 'Model call failed');
      }
    }
  }

  function pendingAlertSuffix() {
    var pa = state.pendingAlert;
    if (!pa) return '';
    var rem = pa.remaining_ms !== undefined && pa.remaining_ms !== null ? pa.remaining_ms : (pa.expires_at_ms ? pa.expires_at_ms - Date.now() : null);
    return ' · PENDING ALERT ' + (pa.alert_id || '') + ' (chat, ' + (rem !== null ? Math.max(0, Math.round(rem / 1000)) + 's left' : 'waiting') + ')';
  }

  function renderStatus() {
    if (!state.mounted) return;
    var pill = $('vb-state');
    var sub = $('vb-subtext');
    if (!pill || !sub) return;
    if (!state.power) {
      pill.textContent = 'OFF';
      pill.className = 'vb-pill off';
      sub.textContent = 'Power off. No feed polling, no alerts, no orders.' + (state.lastStatusNote ? ' · ' + state.lastStatusNote : '');
      sub.title = sub.textContent;
      return;
    }
    if (state.vestLoggedOut === true) {
      pill.textContent = 'VEST LOGGED OUT';
      pill.className = 'vb-pill err';
      sub.textContent = 'Vest tab is logged out (Sign Up / Log In). Log in on the Vest tab. No fresh account data; live entries are blocked. Paper calls continue.' + (state.vestLoggedOutReason ? ' · ' + state.vestLoggedOutReason : '');
      sub.title = sub.textContent;
      return;
    }
    if (state.feedError) {
      pill.textContent = 'FEED ERR';
      pill.className = 'vb-pill err';
      sub.textContent = state.feedError;
      sub.title = state.feedError;
      return;
    }
    var now = Date.now();
    var p = Engine.nyParts(now);
    var clock = 'NY ' + pad2(p.H) + ':' + pad2(p.M) + ':' + pad2(p.S);
    var riskTxt = state.risk && state.risk.risk_cap_valid === true && state.risk.per_trade_risk_cap_usd !== null
      ? '$' + Number(state.risk.per_trade_risk_cap_usd).toFixed(2) + ' paper cap'
      : 'signal-sized lot (no risk cap)';
    if (!state.running) {
      var anyArmedIdle = state.armed || state.armedA || state.armedSimB;
      var idleTag = [];
      if (state.armed) idleTag.push('ACCT 1002');
      if (state.armedSimB) idleTag.push('SIM B');
      if (state.armedA) idleTag.push('ACCT 1001');
      pill.textContent = anyArmedIdle ? 'ARMED · IDLE · ' + idleTag.join(' + ') : 'IDLE';
      pill.className = 'vb-pill' + (anyArmedIdle ? ' running' : '');
      var idleInfo = '';
      if (state.armed) idleInfo += 'ARMED · live orders only from the server 5m loop (old 1m alert engine stopped; paper calls keep recording)';
      if (state.armed && state.armedSimB) idleInfo += ' · ';
      if (state.armedSimB) {
        var sIdle = state.simB || {};
        var sIdleR = sIdle.risk_room || {};
        idleInfo += 'ARMED · sim route on Account B' + ': 5m paper takes become real Vest tickets on Account B' + ' only (entry + SL + TP) · floor $' + Number(sIdleR.hard_floor_usd || Risk.SIMB_FLOOR_USD).toFixed(2) + (sIdleR.room_usd !== null && sIdleR.room_usd !== undefined ? ' · room $' + Number(sIdleR.room_usd).toFixed(2) : '') + ' · risk ' + Number(sIdle.risk_fraction || Risk.RISK_FRACTION_DEFAULT) + ' of room per trade' + (state.openTrade ? ' · POSITION OPEN' : ' · flat');
      }
      if (state.lastPrice === null) sub.textContent = 'Loading Vest 1m klines feed…' + pendingAlertSuffix();
      else sub.textContent = clock + ' · ' + (anyArmedIdle ? idleInfo : 'not armed · press START to evaluate 1m closes') + (state.lastStatusNote ? ' · ' + state.lastStatusNote : '') + pendingAlertSuffix();
      sub.title = sub.textContent;
      return;
    }
    var inWin = Engine.inNowWindow(now);
    var trades = state.runtime && Number.isFinite(Number(state.runtime.trades_today)) ? Number(state.runtime.trades_today) : state.tradesToday;
    if (state.paperMode || state.dryRun) {
      var paperSb = state.paper && state.paper.scoreboard;
      pill.textContent = 'RUNNING · PAPER' + (inWin ? ' · IN SESSION' : '');
      pill.className = 'vb-pill running' + (inWin ? ' in-window' : '');
      sub.textContent =
        clock + ' · ' + (inWin ? 'IN SESSION (Sun 18:00–Fri 16:00 ET)' : 'outside market session (closed 16:00–18:00 ET or weekend)') +
        ' · ' + riskTxt + ' · PAPER: decisions logged, no orders · closes ' + state.closesEvaluated +
        (paperSb ? ' · paper ' + (paperSb.wins || 0) + 'W/' + (paperSb.losses || 0) + 'L/' + (paperSb.flats || 0) + 'F net ' + (paperSb.net_r >= 0 ? '+' : '') + Number(paperSb.net_r || 0).toFixed(2) + 'R' : '') +
        (state.lastCloseNy ? ' · last ' + state.lastCloseNy.slice(11, 16) + ' NY' : '') + pendingAlertSuffix();
      sub.title = sub.textContent;
      return;
    }
    var floorBNow = state.floorHitB || liveBFloorHit();
    var floorANow = !!(state.liveA && state.liveA.drawdown_hit === true);
    if (floorBNow || floorANow) {
      pill.textContent = 'LIVE · DRAWDOWN FLOOR HIT';
      pill.className = 'vb-pill err';
      var fl = [];
      if (floorBNow) fl.push('Account B' + ' floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2) + ' hit — disarmed, no auto re-arm, only bot trade flattened');
      if (floorANow) fl.push('Account A' + ' floor $' + (Number((state.liveA || {}).floor_equity_usd) || 0).toFixed(2) + ' hit — disarmed, no auto re-arm, only bot trade flattened');
      sub.textContent = clock + ' · ' + fl.join(' · ') + ' — paper calls keep recording. Manual phone trades untouched.' + pendingAlertSuffix();
      sub.title = sub.textContent;
      return;
    }
    if (state.armed || state.armedA) {
      var acctTag = state.armed && state.armedA ? '1002+1001' : state.armed ? '1002' : '1001';
      pill.textContent = 'RUNNING · LIVE ARMED · ACCT ' + acctTag + (inWin ? ' · IN SESSION' : '');
      pill.className = 'vb-pill running armed' + (inWin ? ' in-window' : '');
      var parts = [];
      if (state.armed) {
        parts.push('Account B' + ': 20% power size (cut to fit room) · no per-trade risk cap · floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2) + ' only (no day stop, no hard stop)' + (state.openTrade ? ' · POSITION OPEN' : ' · flat'));
      }
      if (state.armedA) {
        var lAr = state.liveA || {};
        var lArr = lAr.risk_room || {};
        parts.push('Account A' + ': risk_fraction (0.1–1.0, default ' + Risk.RISK_FRACTION_DEFAULT + ') of room to Vest hard floor $' + (Number(lArr.hard_floor_usd) || Number((lAr.account || {}).max_drawdown_limit) || 0).toFixed(2) + (lArr.room_usd !== null && lArr.room_usd !== undefined ? ' · room $' + Number(lArr.room_usd).toFixed(2) : '') + ' · auto-disarm OFF' + (getOpenTrade('1001') ? ' · POSITION OPEN' : ' · flat'));
      }
      sub.textContent = clock + ' · LIVE · ' + parts.join(' · ') + pendingAlertSuffix();
      sub.title = sub.textContent;
      return;
    }
    pill.textContent = 'RUNNING · NOT ARMED' + (inWin ? ' · IN SESSION' : '');
    pill.className = 'vb-pill running' + (inWin ? ' in-window' : '');
    sub.textContent =
      clock + ' · ' + (inWin ? 'IN SESSION (Sun 18:00–Fri 16:00 ET)' : 'outside market session (closed 16:00–18:00 ET or weekend)') +
      ' · ' + riskTxt + ' · decisions/dry run only · closes ' + state.closesEvaluated +
      (state.lastCloseNy ? ' · last ' + state.lastCloseNy.slice(11, 16) + ' NY' : '') + pendingAlertSuffix();
    sub.title = sub.textContent;
  }

  function renderFooter() {
    if (!state.mounted) return;
    var modeEl = $('vb-foot-mode');
    if (modeEl) {
      var capTxt = 'no per-trade risk cap';
      var lAf = state.liveA || {};
      var modeTxt = [];
      if (state.armedSimB) {
        var sfB = state.simB || {};
        var sfBrr = sfB.risk_room || {};
        modeTxt.push('SIM ACCOUNT B' + ' ARMED · 5m paper takes → real Vest tickets on Account B' + ' only (entry + SL + TP) · floor $' + Number(sfBrr.hard_floor_usd || Risk.SIMB_FLOOR_USD).toFixed(2) + (sfBrr.room_usd !== null && sfBrr.room_usd !== undefined ? ' · room $' + Number(sfBrr.room_usd).toFixed(2) : '') + ' · risk ' + Number(sfB.risk_fraction || Risk.RISK_FRACTION_DEFAULT) + ' of room per trade');
      }
      if (state.armed) modeTxt.push('ACCOUNT B' + ' ARMED · 20% power size (cut to fit room) · no per-trade risk cap · floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2) + ' only (no day stop, no hard stop)');
      if (state.armedA) {
        var lAfrr = lAf.risk_room || {};
        modeTxt.push('ACCOUNT A' + ' ARMED · risk_fraction (0.1–1.0, default ' + Risk.RISK_FRACTION_DEFAULT + ') of room to Vest hard floor $' + (Number(lAfrr.hard_floor_usd) || Number((lAf.account || {}).max_drawdown_limit) || 0).toFixed(2) + (lAfrr.room_usd !== null && lAfrr.room_usd !== undefined ? ' · room $' + Number(lAfrr.room_usd).toFixed(2) : '') + ' · auto-disarm OFF');
      }
      modeEl.textContent = modeTxt.length
        ? 'LIVE ARMED · ' + modeTxt.join(' · ') + ' · STOP/OFF disarms only (no flatten)'
        : state.paperMode
        ? 'PAPER MODE · NOT ARMED · paper calls logged, no orders sent'
        : state.dryRun
        ? 'NOT ARMED · DRY RUN · no orders sent'
        : 'NOT ARMED · dry run off · no orders sent';
    }
    var el = $('vb-srv');
    if (!el) return;
    if (state.serverOnline === true) {
      el.textContent = 'Server: online :5288';
      el.className = 'vb-srv online';
    } else if (state.serverOnline === false) {
      el.textContent = 'Server: OFFLINE · start node server.mjs';
      el.className = 'vb-srv offline';
    } else {
      el.textContent = 'Server: checking…';
      el.className = 'vb-srv';
    }
  }

  function renderTabs() {
    if (!state.mounted) return;
    var tabs = state.shadow.querySelectorAll('.vb-tab');
    for (var i = 0; i < tabs.length; i++) {
      var isActive = tabs[i].getAttribute('data-tab') === state.activeTab;
      tabs[i].className = 'vb-tab' + (isActive ? ' active' : '');
      tabs[i].setAttribute('aria-selected', isActive ? 'true' : 'false');
    }
    var panes = ['accounts', 'log', 'settings'];
    for (var p = 0; p < panes.length; p++) {
      var pane = $('vb-pane-' + panes[p]);
      if (pane) pane.hidden = panes[p] !== state.activeTab;
    }
    var countEl = $('vb-logcount');
    if (countEl) countEl.textContent = String(state.logAlerts.length);
  }

  function switchTab(tab) {
    if (['accounts', 'log', 'settings'].indexOf(tab) < 0) return;
    state.activeTab = tab;
    renderTabs();
    if (tab === 'accounts') renderAccounts();
    if (tab === 'log') renderLog();
    if (tab === 'settings') syncSettingsInputs();
  }

  function renderAccounts() {
    if (!state.mounted) return;
    var countEl = $('vb-acct-count');
    var addBtn = $('vb-add');
    var readBtn = $('vb-read');
    var msgEl = $('vb-acct-msg');
    var tbody = state.shadow.querySelector('#vb-acct-table tbody');
    if (countEl) countEl.textContent = state.accounts.length + ' / ' + MAX_ACCOUNTS;
    if (addBtn) addBtn.disabled = state.accounts.length >= MAX_ACCOUNTS;
    if (readBtn) readBtn.disabled = false;
    if (msgEl) {
      if (state.acctMessage && state.acctMessage.text) {
        msgEl.hidden = false;
        msgEl.className = 'vb-msg ' + (state.acctMessage.kind || '');
        msgEl.textContent = state.acctMessage.text;
      } else {
        msgEl.hidden = true;
        msgEl.textContent = '';
      }
    }
    if (!tbody) return;
    if (!state.accounts.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="vb-empty">No accounts yet. Sign in on Vest and click <b>Read from Vest</b>, or add one by hand.</td></tr>';
      return;
    }
    var types = ['Eval', 'Funded', 'Demo', 'Other', 'Unknown'];
    var html = '';
    for (var i = 0; i < state.accounts.length; i++) {
      var a = state.accounts[i];
      var lab = accountLabels(a);
      var opts = '';
      for (var t = 0; t < types.length; t++) {
        opts += '<option value="' + types[t] + '"' + ((a.type || 'Eval') === types[t] ? ' selected' : '') + '>' + types[t] + '</option>';
      }
      var subParts = [];
      if (a.source === 'vest') subParts.push('<span class="vest">Vest</span>');
      else subParts.push('Manual');
      if (a.status) subParts.push(esc(a.status));
      if (a.source === 'vest' && a.readAt) {
        var dt = new Date(a.readAt);
        if (!isNaN(dt.getTime())) subParts.push('read ' + pad2(dt.getHours()) + ':' + pad2(dt.getMinutes()));
      }
      html +=
        '<tr data-id="' + esc(a.id) + '">' +
        '<td><input class="vb-in acct-in" data-field="number" value="' + esc(a.number || '') + '" placeholder="Account #" spellcheck="false" autocomplete="off"></td>' +
        '<td><select class="vb-in" data-field="type">' + opts + '</select><div class="vb-subline" title="' + esc(subParts.join(' · ').replace(/<[^>]+>/g, '')) + '">' + subParts.join(' · ') + '</div></td>' +
        '<td><input class="vb-in num-in" type="number" step="0.01" data-field="target" value="' + (a.target !== null && a.target !== undefined ? esc(a.target) : '') + '" placeholder="—"></td>' +
        '<td><input class="vb-in num-in" type="number" step="0.01" data-field="pricePaid" value="' + (a.pricePaid !== null && a.pricePaid !== undefined ? esc(a.pricePaid) : '') + '" placeholder="—"></td>' +
        '<td class="num' + (a.balance === null || a.balance === undefined ? ' vb-muted' : '') + '">' + esc(fmtMoney(a.balance)) + '</td>' +
        '<td class="num' + (lab.left && lab.left.calc ? ' calc' : '') + '" title="' + (lab.left && lab.left.calc ? 'Calculated: target minus balance' : lab.left ? 'Read from Vest' : '') + '">' + esc(lab.left ? fmtMoney(lab.left.v) : '—') + '</td>' +
        '<td class="num' + (lab.made && lab.made.calc ? ' calc' : '') + '" title="' + (lab.made && lab.made.calc ? 'Calculated: balance minus starting balance' : lab.made ? 'Read from Vest' : '') + '">' + esc(lab.made ? fmtMoney(lab.made.v) : '—') + '</td>' +
        '<td class="num' + (a.tradeable === null || a.tradeable === undefined ? ' vb-muted' : '') + '">' + esc(fmtMoney(a.tradeable)) + '</td>' +
        '<td><button class="vb-remove" data-action="remove-account" data-id="' + esc(a.id) + '" title="Remove account" aria-label="Remove account">×</button></td>' +
        '</tr>';
    }
    tbody.innerHTML = html;
  }

  function addAccount() {
    if (state.accounts.length >= MAX_ACCOUNTS) {
      showToast('Maximum of ' + MAX_ACCOUNTS + ' accounts reached.', 'warn');
      return;
    }
    state.accounts.push({
      id: newId('acc'),
      number: '',
      type: 'Eval',
      target: null,
      pricePaid: null,
      balance: null,
      left: null,
      made: null,
      tradeable: null,
      startingBalance: null,
      status: null,
      source: 'manual',
      readAt: null,
    });
    state.acctMessage = null;
    renderAccounts();
    queueSaveAccounts();
    renderHeader();
    setTimeout(function () {
      var inputs = state.shadow.querySelectorAll('#vb-acct-table tbody tr:last-child input[data-field="number"]');
      if (inputs.length) inputs[0].focus();
    }, 0);
  }

  function renderLogMeta() {
    if (!state.mounted) return;
    var meta = $('vb-log-meta');
    if (!meta) return;
    var tests = 0;
    for (var i = 0; i < state.logAlerts.length; i++) if (state.logAlerts[i].test) tests++;
    meta.textContent = state.logAlerts.length + ' shown · ' + tests + ' test · journal: data/journal.jsonl';
  }

  function chartUrl(rel) {
    if (!rel) return '';
    return SERVER_BASE + '/' + String(rel).replace(/^\/+/, '');
  }

  function renderLog() {
    if (!state.mounted) return;
    var listEl = $('vb-alerts');
    if (!listEl) return;
    renderLogMeta();
    if (!state.logAlerts.length) {
      listEl.innerHTML = '<div class="vb-msg">No alerts yet. Live alerts fire on closed 1m candles during the market week (Sun 18:00–Fri 16:00 ET, closed daily 16:00–18:00 ET) when a level is touched. Use <b>Force test alert</b> to test the journal and charts now.</div>';
      return;
    }
    var html = '';
    var tfs = ['15m', '5m', '1m'];
    for (var i = 0; i < state.logAlerts.length; i++) {
      var a = state.logAlerts[i];
      var c = a.candle || {};
      var zone = a.zone;
      var links = '';
      if (a.charts && typeof a.charts === 'object') {
        var parts = [];
        for (var t = 0; t < tfs.length; t++) {
          if (a.charts[tfs[t]]) {
            parts.push('<a href="' + esc(chartUrl(a.charts[tfs[t]])) + '" target="_blank" rel="noopener">' + tfs[t] + ' PNG</a>');
          }
        }
        if (parts.length) links = '<span class="vb-chart-links">' + parts.join('') + '</span>';
      }
      if (!links) links = '<span class="vb-chart-links">' + (a.saved ? '<span>no charts saved</span>' : '<span>charts pending</span>') + '</span>';
      html +=
        '<div class="vb-alert' + (a.test ? ' test' : '') + '">' +
        '<div class="vb-alert-top">' +
        '<span class="vb-alert-time">' + esc(a.created_at_ny || '') + '</span>' +
        (a.test ? '<span class="vb-tag test">TEST</span>' : '') +
        '<span class="vb-tag ' + (a.saved ? 'ok' : 'pending') + '">' + (a.saved ? 'saved' : 'not saved · retrying') + '</span>' +
        '</div>' +
        '<div class="vb-alert-head"><span class="vb-alert-type">' + esc(a.level_label) + '</span><span class="vb-alert-level mono">' + esc(fmtPrice(a.level_price)) + '</span></div>' +
        '<div class="vb-alert-meta">Close <b class="mono">' + esc(fmtPrice(a.close_price)) + '</b> · Direction hint <b>' + esc(a.direction_hint || '—') + '</b>' +
        (zone && zone.low !== undefined ? ' · Zone <span class="mono">' + esc(fmtPrice(zone.low)) + '–' + esc(fmtPrice(zone.high)) + '</span>' : '') +
        ' · ATR14 <b class="mono">' + esc(a.atr_14 !== undefined && a.atr_14 !== null ? fmtPrice(a.atr_14) : '—') + '</b></div>' +
        '<div class="vb-alert-candle">1m candle  O ' + esc(fmtPrice(c.open)) + '  H ' + esc(fmtPrice(c.high)) + '  L ' + esc(fmtPrice(c.low)) + '  C ' + esc(fmtPrice(c.close)) + '</div>' +
        '<div class="vb-alert-foot"><span>Candle close: ' + esc((c.close_time_ny || '—').slice(11, 19) || '—') + '</span><span>Decision: ' + esc(a.decision ? (a.decision.action || 'pending') : 'pending chat…') + '</span><span>Outcome: ' + esc(a.outcome && a.outcome.closed ? 'closed' : a.execution && a.execution.status === 'open' ? 'OPEN' : a.dry_run ? 'dry run' : '—') + '</span>' + links + '</div>' +
        renderDecisionBlock(a) +
        renderOutcomeBlock(a) +
        '</div>';
    }
    listEl.innerHTML = html;
  }

  function renderDecisionBlock(a) {
    var d = a.decision;
    if (!d) return '<div class="vb-dec pending">Decision: <b>pending chat decision…</b> (waiting up to ' + Math.round(CHAT_DECISION_WAIT_MS / 1000) + 's; malformed/late/timeout = skip)</div>';
    var who = d.decided_by || (d.model && d.model.provider === 'chat' ? 'chat' : 'model');
    var label = who === 'chat' ? 'CHAT' : 'MODEL';
    var out = '';
    if (d.action === 'trade') {
      out = '<div class="vb-dec trade"><b>' + label + ': TRADE ' + esc(d.side) + '</b> · ' + esc(d.entry_type || '') + (d.entry !== null && d.entry !== undefined ? ' @ ' + esc(fmtPrice(d.entry)) : '') + ' · lot ' + esc(d.lot) + ' · SL ' + esc(fmtPrice(d.stop)) + ' · TP ' + esc(fmtPrice(d.target)) + ' <span class="vb-muted">(' + esc(d.source || '') + ')</span><div class="vb-reason">' + esc(d.reason || '') + '</div></div>';
    } else {
      out = '<div class="vb-dec skip"><b>' + label + ': SKIP</b> <span class="vb-muted">(' + esc(d.source || '') + (d.validation && d.validation.late ? ' · LATE' : '') + ')</span><div class="vb-reason">' + esc(d.reason || '') + '</div></div>';
    }
    if (d.raw_response) {
      out += '<details class="vb-raw"><summary>Raw reply text</summary><pre>' + esc(String(d.raw_response).slice(0, 2000)) + '</pre></details>';
    }
    var meta = [];
    meta.push('decided by ' + who);
    if (d.model) meta.push((d.model.provider || '') + ' / ' + (d.model.model || '') + (d.model.ok ? ' · ok' : ' · error'));
    if (d.duration_ms !== undefined) meta.push('time ' + d.duration_ms + 'ms');
    meta.push('exact prompt + raw in journal.jsonl');
    out += '<div class="vb-dec-meta">' + esc(meta.join(' · ')) + '</div>';
    if (d.caps_precheck && d.caps_precheck.reasons && d.caps_precheck.reasons.length) {
      out += '<div class="vb-dec-meta">Caps precheck: ' + esc(d.caps_precheck.reasons.join('; ')) + '</div>';
    }
    return out;
  }

  function renderOutcomeBlock(a) {
    var parts = [];
    if (a.dry_run) {
      parts.push('<div class="vb-dec dryrun"><b>DRY RUN</b>: exact payload logged, nothing sent</div>');
    }
    if (a.execution && a.execution.status === 'open' && !(a.outcome && a.outcome.closed)) {
      parts.push('<div class="vb-dec trade"><b>POSITION OPEN</b> ' + esc(a.execution.side || '') + ' ' + esc(a.execution.lot !== undefined ? a.execution.lot : '') + ' @ ' + esc(a.execution.entry_price !== null && a.execution.entry_price !== undefined ? fmtPrice(a.execution.entry_price) : 'readback pending') + ' · SL ' + esc(fmtPrice(a.execution.stop)) + ' · TP ' + esc(fmtPrice(a.execution.target)) + '</div>');
    }
    if (a.outcome && a.outcome.closed) {
      var pnl = a.outcome.pnl_usd;
      var pnlTxt = pnl === null || pnl === undefined ? 'unread' : (pnl >= 0 ? '+$' : '-$') + Math.abs(Number(pnl)).toFixed(4);
      var rTxt = a.outcome.r_multiple !== null && a.outcome.r_multiple !== undefined ? ' (' + a.outcome.r_multiple + 'R)' : '';
      parts.push('<div class="vb-dec ' + (Number(pnl) > 0 ? 'trade' : 'skip') + '"><b>OUTCOME: ' + esc(pnlTxt) + esc(rTxt) + '</b> · exit ' + esc(a.outcome.exit_reason || '') + ' · entry ' + esc(a.outcome.entry_price !== null && a.outcome.entry_price !== undefined ? fmtPrice(a.outcome.entry_price) : '—') + ' → exit ' + esc(a.outcome.exit_price !== null && a.outcome.exit_price !== undefined ? fmtPrice(a.outcome.exit_price) : '—') + ' · fees ' + esc(a.outcome.fees_usd !== null && a.outcome.fees_usd !== undefined ? fmtPrice(a.outcome.fees_usd) : '—') + ' · ' + esc(a.outcome.bracket_verified ? 'bracket confirmed' : 'bracket unverified') + '</div>');
    } else if (a.decision && a.decision.action === 'skip') {
      parts.push('<div class="vb-dec-meta">Outcome: no trade (model skip or safety skip)</div>');
    } else if (a.execution && a.execution.status === 'failed') {
      parts.push('<div class="vb-dec skip"><b>EXECUTION FAILED</b>: ' + esc(a.execution.error || '') + '</div>');
    } else if (a.execution && a.execution.status === 'closed' && !(a.outcome && a.outcome.closed)) {
      parts.push('<div class="vb-dec-meta">Outcome: closed (no outcome details)</div>');
    }
    return parts.join('');
  }

  function syncTestButtons() {
    if (!state.mounted) return;
    var ids = ['vb-test1', 'vb-test2', 'vb-set-save', 'vb-dryrun-probe', 'vb-arm', 'vb-armA', 'vb-set-dryrun'];
    for (var i = 0; i < ids.length; i++) {
      var el = $(ids[i]);
      if (!el) continue;
      if (ids[i] === 'vb-test1' || ids[i] === 'vb-test2' || ids[i] === 'vb-dryrun-probe' || ids[i] === 'vb-arm' || ids[i] === 'vb-armA' || ids[i] === 'vb-set-dryrun') el.disabled = state.testBusy;
    }
  }

  function fmtRate(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    return (Number(v) * 100).toFixed(1) + '%';
  }

  function renderSettingsStage23() {
    if (!state.mounted) return;
    var modelEl = $('vb-model-box');
    if (modelEl) {
      var ms = state.modelStatus;
      var current = modelStatusIsCurrent(ms);
      var txt = 'Model: no current call.';
      if (ms) {
        if (!current) txt = 'Model: no current call — last status (' + (ms.checked_at || 'unknown time') + ') is old and hidden until a new decision call runs.';
        else if (ms.ok === true) txt = 'Model: ' + (ms.provider || '') + ' / ' + (ms.model || '') + ' · OK — valid strict JSON returned at ' + (ms.checked_at || '?') + '. ' + (ms.detail || '');
        else if (ms.ok === false) txt = 'Model: ' + (ms.provider || '') + ' / ' + (ms.model || '') + ' · FAILED at ' + (ms.checked_at || '?') + ' — ' + (ms.error || ms.detail || 'error') + '. Decisions become SKIP.';
        else txt = 'Model: ' + (ms.detail || 'not called yet') + '.';
      }
      if (state.pendingAlert) txt += ' PENDING ALERT ' + (state.pendingAlert.alert_id || '') + ' — waiting for chat decision.';
      modelEl.textContent = txt;
      modelEl.className = 'vb-model-box ' + (current && ms && ms.ok === true ? 'ok' : current && ms && ms.ok === false ? 'err' : '');
    }
    var dry = $('vb-set-dryrun');
    if (dry) {
      dry.checked = state.dryRun !== false;
      dry.disabled = state.testBusy;
    }
    var dryLbl = $('vb-dryrun-label');
    if (dryLbl) dryLbl.textContent = state.paperMode ? 'PAPER MODE ON — paper calls logged; live orders need ARM (Account B' + ')' : state.dryRun !== false ? 'Dry run ON — no live orders sent' : 'Dry run OFF — live orders only when ARMED on Account B';
    var armBtn = $('vb-arm');
    if (armBtn) {
      armBtn.textContent = state.armedSimB ? 'DISARM Account B' + ' sim (no flatten)' : (state.armed ? 'DISARM Account B' + ' (no flatten)' : 'ARM Account B' + ' sim (paper takes → Vest tickets on 1002 only)');
      armBtn.disabled = state.testBusy;
    }
    var armABtn = $('vb-armA');
    if (armABtn) {
      armABtn.textContent = state.armedA ? 'DISARM Account A' + ' + 1002 (no flatten)' : 'ARM Account A' + ' (auto-disarm OFF)';
      armABtn.disabled = state.testBusy;
    }
    var reasonsAEl = $('vb-arm-reasons-1001');
    if (reasonsAEl) {
      var listA = state.armingA && Array.isArray(state.armingA.list) ? state.armingA.list : null;
      if (!listA) reasonsAEl.innerHTML = '<li>Loading Account A' + ' checklist…</li>';
      else {
        var hA = '';
        for (var jA = 0; jA < listA.length; jA++) {
          hA += '<li class="' + (listA[jA].ok ? 'ok' : 'bad') + '"><b>' + (listA[jA].ok ? '✓' : '✗') + '</b> ' + esc(listA[jA].label) + ' <span class="vb-muted">— ' + esc(listA[jA].detail || '') + '</span></li>';
        }
        if (state.armedA) hA += '<li class="ok"><b>✓</b> ARMED right now on Account A' + ' · baseline $' + (Number((state.liveA || {}).baseline_equity_usd) || 0).toFixed(2) + ' · floor $' + (Number((state.liveA || {}).floor_equity_usd) || 0).toFixed(2) + '</li>';
        else hA += '<li class="bad"><b>✗</b> <b>NOT ARMED</b> right now on Account A' + ' — no live orders sent to Account A' + '</li>';
        reasonsAEl.innerHTML = hA;
      }
    }
    var reasonsEl = $('vb-arm-reasons');
    if (reasonsEl) {
      var simChk = state.simB && state.simB.checks && Array.isArray(state.simB.checks.list) ? state.simB.checks.list : null;
      var list = simChk || (state.arming && Array.isArray(state.arming.list) ? state.arming.list : null);
      if (!list) reasonsEl.innerHTML = '<li>Loading arming checklist…</li>';
      else {
        var h = '';
        for (var i = 0; i < list.length; i++) {
          h += '<li class="' + (list[i].ok ? 'ok' : 'bad') + '"><b>' + (list[i].ok ? '✓' : '✗') + '</b> ' + esc(list[i].label) + ' <span class="vb-muted">— ' + esc(list[i].detail || '') + '</span></li>';
        }
        if (state.armedSimB) h += '<li class="ok"><b>✓</b> SIM B ARMED right now on Account B' + ' — paper takes → real Vest tickets on Account B' + ' only</li>';
        else if (state.armed) h += '<li class="ok"><b>✓</b> ARMED right now on Account B' + '</li>';
        else h += '<li class="bad"><b>✗</b> <b>NOT ARMED</b> right now — no sim orders will be sent</li>';
        reasonsEl.innerHTML = h;
      }
    }
    var memEl = $('vb-memory-box');
    if (memEl) {
      var lines = [];
      var mem = state.memory;
      if (mem) {
        var ds = mem.daily_summary || {};
        var ss = mem.super_summary || {};
        var lt = mem.last_day_trades || {};
        lines.push('DAILY: ' + (ds.date_ny || 'none yet') + ' · trades ' + (ds.trades || 0) + ' · wins ' + (ds.wins || 0) + ' · losses ' + (ds.losses || 0) + ' · win rate ' + fmtRate(ds.win_rate) + ' · avg R ' + (ds.avg_r === null || ds.avg_r === undefined ? '—' : ds.avg_r) + ' · pnl $' + (ds.realized_pnl || 0));
        lines.push('SUPER: built ' + (ss.generated_at || 'not yet (START rebuilds)') + ' · days ' + (ss.days_count || 0) + ' · trades ' + (ss.trades || 0) + ' · win rate ' + fmtRate(ss.win_rate) + ' · avg R ' + (ss.avg_r === null || ss.avg_r === undefined ? '—' : ss.avg_r) + ' · pnl $' + (ss.total_pnl || 0));
        lines.push('LAST DAY TRADES: ' + (lt.date_ny || 'none') + ' · ' + ((lt.trades && lt.trades.length) || 0) + ' trade(s)');
      }
      var psb = state.paper && state.paper.scoreboard;
      if (psb) {
        lines.push('PAPER LEDGER: calls ' + psb.calls + ' · scored ' + psb.scored + ' · pending ' + psb.pending + ' · unscored ' + psb.unscored + ' · W/L/F ' + psb.wins + '/' + psb.losses + '/' + psb.flats + ' · win rate ' + (psb.win_rate === null || psb.win_rate === undefined ? '—' : Math.round(psb.win_rate * 100) + '%') + ' · net R ' + (psb.net_r >= 0 ? '+' : '') + Number(psb.net_r || 0).toFixed(2) + ' (paper only, no orders)');
      }
      var sc = state.scorecard;
      if (sc && sc.running) {
        var r = sc.running;
        lines.push('SCORECARD: alerts ' + r.alerts + ' · decisions ' + r.decisions + ' · real closed ' + r.closed_trades + ' · W/L ' + r.wins + '/' + r.losses + ' · win rate ' + fmtRate(r.win_rate) + ' · avg R ' + (r.avg_r === null || r.avg_r === undefined ? '—' : r.avg_r) + ' · test trades ' + r.test_trades);
      }
      var riskInfo = state.risk;
      if (riskInfo && riskInfo.risk_cap_valid === true && riskInfo.per_trade_risk_cap_usd !== null) {
        lines.push('LIVE CAPS (Account B' + '): size = 20% of 50x equity (' + Risk.LIVE_SIZE_ORDER_MULTIPLIER + 'x equity) as order value, cut to fit the room (equity - floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2) + ') if loss at stop > room · no per-trade risk cap · one live trade at a time · floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2) + ' only (no day stop, no hard stop) · at floor: disarm + flatten ONLY the bot trade, also triggers while flat, no auto re-arm · STOP/OFF disarms only, never flattens');
      if (riskInfo) lines.push('ACCOUNT B' + ': equity $' + (riskInfo.balance !== null && riskInfo.balance !== undefined ? Number(riskInfo.balance).toFixed(2) : '—') + ' · starting $' + Risk.STARTING_EQUITY_USD.toFixed(2) + ' · Vest max_drawdown_limit $' + (riskInfo.max_drawdown_limit !== null && riskInfo.max_drawdown_limit !== undefined ? Number(riskInfo.max_drawdown_limit).toFixed(2) : '—') + ' · paper info cap $' + (riskInfo.per_trade_risk_cap_usd !== null && riskInfo.per_trade_risk_cap_usd !== undefined ? Number(riskInfo.per_trade_risk_cap_usd).toFixed(2) : '—'));
      } else {
        lines.push('ACCOUNT B' + ': waiting for live balance and Vest max_drawdown_limit');
      }
      var lAm = state.liveA || {};
      var aiA = state.accountInfo['1001'] || {};
      var lAmRoom = lAm.risk_room || {};
      lines.push('ACCOUNT A' + ' (LIVE when armed): equity $' + (aiA.equity !== null && aiA.equity !== undefined ? Number(aiA.equity).toFixed(2) : (lAm.account && lAm.account.equity !== null && lAm.account.equity !== undefined ? Number(lAm.account.equity).toFixed(2) : '—')) + ' · hard floor $' + (Number(lAmRoom.hard_floor_usd || ((lAm.account || {}).max_drawdown_limit)) > 0 ? Number(lAmRoom.hard_floor_usd || ((lAm.account || {}).max_drawdown_limit)).toFixed(2) : '—') + ' (Vest max_drawdown_limit)' + (lAmRoom.room_usd !== null && lAmRoom.room_usd !== undefined ? ' · room $' + Number(lAmRoom.room_usd).toFixed(2) + ' · default risk $' + (Number(lAmRoom.room_usd) * Risk.RISK_FRACTION_DEFAULT).toFixed(2) : '') + ' · auto-disarm on equity/drawdown OFF: keeps trading until the operator disarms it by hand · size = risk_fraction (0.1–1.0, default ' + Risk.RISK_FRACTION_DEFAULT + ') of room to the Vest hard floor (lots = risk$ / stop distance in points, rounded down to 0.0001 lot, 50x, Vest % slider) · never more than room; room <= 0 means no new trade · no per-trade risk cap · one position · manual phone trades never touched · ' + (state.armedA ? 'ARMED' : 'not armed'));
      lines.push('WINDOW: Sun 18:00 ET – Fri 16:00 ET · daily break 16:00–18:00 ET · day resets 16:00 ET · premarket levels 04:00–16:00 ET');
      lines.push('QUOTE: ' + (riskInfo && riskInfo.last_quote ? 'bid ' + riskInfo.last_quote.bid + ' / ask ' + riskInfo.last_quote.ask + ' · spread ' + riskInfo.last_quote.spread : 'bid/ask/spread not captured from Vest page yet'));
      memEl.textContent = lines.length ? lines.join('\n') : 'Memory/scorecard loading from local server…';
    }
  }

  async function onDryRunToggle(ev) {
    var want = !!(ev && ev.target && ev.target.checked);
    if (ev && ev.target) ev.target.disabled = true;
    var r = await bgSend({ type: 'server', method: 'POST', path: '/api/dry-run', body: { dry_run: want } });
    if (ev && ev.target) ev.target.disabled = false;
    if (r && r.ok && r.data && r.data.ok) {
      if (r.data.runtime) applyRuntime(r.data.runtime);
      showToast(want ? 'Dry run ON — no orders will be sent.' : 'Dry run OFF — still NOT ARMED; arming needs all proofs and ARM.', 'info');
      renderAll();
    } else {
      if (ev && ev.target) ev.target.checked = !want;
      showToast('Dry run switch not saved: ' + ((r && r.data && r.data.error) || (r && r.error) || 'server error'), 'err');
    }
  }

  async function onArmAClick() {
    if (state.testBusy) return;
    if (state.armedA) {
      await performStop('disarm_button_A');
      return;
    }
    if (state.serverOnline === false) {
      showToast('Local server offline; cannot arm Account A' + '.', 'err');
      return;
    }
    state.testBusy = true;
    renderSettingsStage23();
    var r = await bgSend({ type: 'server', method: 'POST', path: '/api/arming', body: { arm: true, confirm_account: Risk.ACCOUNT_A_NUMBER } });
    state.testBusy = false;
    if (r && r.ok && r.data && r.data.ok && r.data.armed === true) {
      showToast('ARMED on Account A' + ' — risk_fraction (0.1–1.0, default ' + Risk.RISK_FRACTION_DEFAULT + ') of room to Vest hard floor $' + Number(((r.data || {}).risk_room || {}).hard_floor_usd || 0).toFixed(2) + (function () { var rr = (r.data || {}).risk_room || {}; return rr.room_usd !== null && rr.room_usd !== undefined ? ' · room $' + Number(rr.room_usd).toFixed(2) + ' · default risk $' + (Number(rr.room_usd) * Risk.RISK_FRACTION_DEFAULT).toFixed(2) : ''; })() + '; 50x, Vest % slider, min-lot skip. Auto-disarm OFF. No per-trade risk cap, one trade.', 'ok');
      loadStateFromServer(false).catch(function () {});
    } else {
      var msg = (r && r.data && r.data.error) || (r && r.error) || 'arming blocked for Account A';
      showToast('ACCOUNT A' + ' ARMING BLOCKED: ' + String(msg).slice(0, 200), 'err');
      loadStateFromServer(false).catch(function () {});
    }
    renderAll();
  }

  async function onArmClick() {
    if (state.testBusy) return;
    if (!state.simB || state.simB.enabled === true) {
      // Account B ARM button = sim route on Account B ONLY (paper takes become
      // real Vest tickets on Account B, floor $990). Account A is never touched.
      if (state.serverOnline === false) {
        showToast('Local server offline; cannot arm.', 'err');
        return;
      }
      if (state.armedSimB) {
        var rdS = await bgSend({ type: 'server', method: 'POST', path: '/api/arming', body: { arm: false, confirm_account: Risk.ACCOUNT_NUMBER, route: 'simB', reason: 'disarm_button' } });
        if (rdS && rdS.ok && rdS.data && rdS.data.ok) {
          state.armedSimB = false;
          if (state.simB) state.simB.armed = false;
          if (rdS.data.simB) state.simB = rdS.data.simB;
          showToast('DISARMED sim route on Account B' + ' (no flatten; Account A' + ' and paper runners untouched)', 'warn');
        } else {
          showToast('disarm sim route failed: ' + String((rdS && ((rdS.data && rdS.data.error) || rdS.error)) || 'no answer').slice(0, 160), 'err');
        }
        loadStateFromServer(false).catch(function () {});
        renderAll();
        return;
      }
      var raS = await bgSend({ type: 'server', method: 'POST', path: '/api/arming', body: { arm: true, confirm_account: Risk.ACCOUNT_NUMBER, route: 'simB' } });
      if (raS && raS.ok && raS.data && raS.data.ok && raS.data.armed === true) {
        if (raS.data.simB) {
          state.simB = raS.data.simB;
          state.armedSimB = raS.data.simB.armed === true;
          state.simBFloorNoted = false;
          if (state.runtime) state.runtime.simB = raS.data.simB;
        }
        var srOk = raS.data.simB || {};
        var srrOk = srOk.risk_room || {};
        showToast('ARMED sim route on Account B' + ' — paper takes → real Vest tickets on Account B' + ' only · floor $' + Number(srrOk.hard_floor_usd || Risk.SIMB_FLOOR_USD).toFixed(2) + ' · room $' + Number(srrOk.room_usd || 0).toFixed(2) + ' · risk ' + Number(srOk.risk_fraction || Risk.RISK_FRACTION_DEFAULT) + ' of room ($' + Number(srrOk.default_risk_usd || 0).toFixed(2) + ')', 'ok');
      } else {
        var msgS = (raS && ((raS.data && raS.data.error) || raS.error)) || 'sim arming blocked';
        showToast('SIM ARMING BLOCKED: ' + String(msgS).slice(0, 220), 'err');
      }
      loadStateFromServer(false).catch(function () {});
      renderAll();
      return;
    }
    if (state.armed) {
      await performStop('disarm_button');
      return;
    }
    if (state.serverOnline === false) {
      showToast('Local server offline; cannot arm.', 'err');
      return;
    }
    var r = await bgSend({ type: 'server', method: 'POST', path: '/api/arming', body: { arm: true, confirm_account: Risk.ACCOUNT_NUMBER } });
    if (r && r.ok && r.data && r.data.ok && r.data.armed === true) {
      if (r.data.runtime) applyRuntime(r.data.runtime);
      showToast('ARMED on Account B' + ' — 20% power size (cut to fit room), no per-trade risk cap, floor $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2) + ' only (no day stop, no hard stop). STOP/OFF disarms only (no flatten); floor flattens only the bot trade.', 'ok');
      loadStateFromServer(false).catch(function () {});
    } else {
      var msg = (r && r.data && r.data.error) || (r && r.error) || 'arming blocked';
      showToast('ARMING BLOCKED: ' + String(msg).slice(0, 220), 'err');
      loadStateFromServer(false).catch(function () {});
    }
    renderAll();
  }

  function renderAll() {
    if (!state.mounted) return;
    renderHeader();
    renderStatus();
    renderTabs();
    renderAccounts();
    renderLog();
    syncSettingsInputs();
    renderSettingsStage23();
    syncTestButtons();
    renderFooter();
  }

  // ---------------------------------------------------------------------------
  // Panel markup, events and lifecycle
  // ---------------------------------------------------------------------------
  function panelTemplate() {
    return (
      '<link rel="stylesheet" href="' + chrome.runtime.getURL('panel.css') + '">' +
      '<div class="vb-wrap">' +
      '<div class="vb-panel" id="vb-panel">' +
      '<div class="vb-hdr">' +
      '<div class="vb-brand"><span class="vb-logo">VB</span><span class="vb-title">VEST NAS100 BOT</span><span id="vb-stage" class="vb-stage">STAGE 3 · LOADING</span></div>' +
      '<div class="vb-hdr-btns">' +
      '<button id="vb-power" class="vb-power on" role="switch" aria-checked="true" title="Bot power ON/OFF">ON</button>' +
      '<button id="vb-start" class="vb-start" title="Start evaluating 1m closes">START</button>' +
      '<button id="vb-min" class="vb-icon" title="Collapse panel" aria-label="Collapse panel">–</button>' +
      '</div>' +
      '</div>' +
      '<div class="vb-body" id="vb-body">' +
      '<div class="vb-status">' +
      '<div class="vb-status-row">' +
      '<div class="vb-stat"><span class="vb-k">PRICE</span><b id="vb-price" class="vb-v mono">—</b></div>' +
      '<div class="vb-stat"><span class="vb-k">ACCOUNT</span><b id="vb-acct" class="vb-v mono">—</b></div>' +
      '<div class="vb-stat"><span class="vb-k">MODEL</span><b id="vb-model" class="vb-v">not called yet</b></div>' +
      '</div>' +
      '<div class="vb-status-sub"><span id="vb-state" class="vb-pill off">OFF</span><span id="vb-subtext">—</span></div>' +
      '</div>' +
      '<nav class="vb-tabs" role="tablist">' +
      '<button class="vb-tab active" data-tab="accounts" role="tab" aria-selected="true">Accounts</button>' +
      '<button class="vb-tab" data-tab="log" role="tab" aria-selected="false">Log / Alerts <span id="vb-logcount" class="vb-badge">0</span></button>' +
      '<button class="vb-tab" data-tab="settings" role="tab" aria-selected="false">Settings</button>' +
      '</nav>' +
      '<div class="vb-tabpanes">' +
      '<section id="vb-pane-accounts" class="vb-pane">' +
      '<div class="vb-row">' +
      '<button id="vb-read" class="vb-btn primary">Read from Vest</button>' +
      '<button id="vb-add" class="vb-btn">+ Add account</button>' +
      '<span class="vb-hint-inline" id="vb-acct-count">0 / 10</span>' +
      '</div>' +
      '<div id="vb-acct-msg" class="vb-msg" hidden></div>' +
      '<div class="vb-tablewrap"><table class="vb-table" id="vb-acct-table">' +
      '<thead><tr><th>Account #</th><th>Type</th><th>Target</th><th>Price paid</th><th>Balance</th><th>Left</th><th>Made</th><th>Tradeable</th><th></th></tr></thead>' +
      '<tbody></tbody>' +
      '</table></div>' +
      '<p class="vb-note">Read-only values come from the Vest page. Target and price paid can be edited by hand. Blue values (like Left/Made) are calculated when Vest does not show them directly. Changes save to <span class="mono">data/accounts.json</span>.</p>' +
      '</section>' +
      '<section id="vb-pane-log" class="vb-pane" hidden>' +
      '<div class="vb-row">' +
      '<button id="vb-log-refresh" class="vb-btn">Refresh</button>' +
      '<button id="vb-test2" class="vb-btn warn">Force test alert</button>' +
      '<span class="vb-hint-inline" id="vb-log-meta"></span>' +
      '</div>' +
      '<div id="vb-alerts"></div>' +
      '<p class="vb-note">Each alert is sent to the local server for one model call. Exact prompt, raw answer, validation, outcome and execution are stored in <span class="mono">data/journal.jsonl</span>; memory in <span class="mono">data/memory/</span>; scorecard in <span class="mono">data/scorecard.json</span>. Chart PNGs: <span class="mono">data/charts/</span>. Dashboard: <span class="mono">http://127.0.0.1:5288/</span></p>' +
      '</section>' +
      '<section id="vb-pane-settings" class="vb-pane" hidden>' +
      '<div class="vb-stagebox">' +
      '<h4>Stage 2/3 · Account B' + ' · guarded execution</h4>' +
      '<div id="vb-model-box" class="vb-model-box">Model: loading…</div>' +
      '<label class="vb-check"><input id="vb-set-dryrun" type="checkbox" checked><span id="vb-dryrun-label">Dry run ON — logs exact order payload, sends NOTHING</span></label>' +
      '<div class="vb-row"><button id="vb-dryrun-probe" class="vb-btn">Dry-run probe 1002 (never sends)</button><button id="vb-dryrun-probe-1001" class="vb-btn">Dry-run probe 1001 (never sends)</button></div>' +
      '<div class="vb-row"><button id="vb-arm" class="vb-btn danger">ARM Account B' + ' (all checks must pass)</button></div>' +
      '<ul id="vb-arm-reasons" class="vb-armlist"><li>Loading arming checklist…</li></ul>' +
      '<div class="vb-row"><button id="vb-armA" class="vb-btn danger">ARM Account A' + ' (auto-disarm OFF)</button></div>' +
      '<ul id="vb-arm-reasons-1001" class="vb-armlist"><li>Loading Account A' + ' checklist…</li></ul>' +
      '<pre id="vb-memory-box" class="vb-membox">Memory/scorecard loading…</pre>' +
      '<p class="vb-note">Hard rules in code — SIZE RULE (both accounts): base order value = 20% of Vest buying power at 50x leverage = 20% x (50 x equity) = ' + Risk.LIVE_SIZE_ORDER_MULTIPLIER + 'x equity; lots = base order value / entry price (1 lot = $1/point) rounded DOWN to the Vest lot step. Then loss at stop = lots x stop distance in points; if that is bigger than the room (equity - floor), cut lots to the largest size whose loss at the stop fits the room, rounded DOWN. Never send if risk at stop exceeds the room. ACCOUNT B LIVE: no per-trade risk cap; ONE live trade at a time; the ONLY account boundary is the $' + Risk.LIVE_EQUITY_FLOOR_USD.toFixed(2) + ' drawdown floor (Vest fails at $990). No day loss stop and no hard stop — the bot holds through a drawdown so a move can come back. At the floor: disarm Account B and flatten ONLY the trade the bot opened (Close own position, never Flatten All); the floor also triggers while flat, and Account B does not auto re-arm after a floor hit. ACCOUNT A LIVE: same bot, same signals, brain picks risk_fraction (0.1–1.0, default ' + Risk.RISK_FRACTION_DEFAULT + ') of room from equity down to Vest max_drawdown_limit hard floor ($1000), never more than room; room <= 0 means no new trade; NO per-trade risk cap; ONE live trade at a time on Account A (separate from 1002); baseline and floor are stored at the current equity (zero drawdown reference only); auto-disarm on equity/drawdown is OFF — Account A keeps trading until the operator disarms it by hand; room guard uses Vest max_drawdown_limit, not the stored floor; NO 1002 day stop / hard stop / $995 floor on Account A; manual phone trades on 1001 are never flattened; an Account A manual position blocks new bot trades on 43. Every live order records lots, order value USD, margin at 50x, risk at stop USD and room left in the journal and state. BOTH: every order sends take-profit + stop-loss bracket on the Vest ticket; if bracket fails, close own position at once. STOP/OFF/dashboard STOP/server loss only disarm live trading and NEVER flatten; open trades keep their stop/target. Old 1m alert decisions stay paper-only; paper calls keep recording. Live orders come only from the server 5m loop live intent, tagged with Account B or Account A.</p>' +
      '</div>' +
      '<div class="vb-set">' +
      '<div class="vb-field"><label for="vb-set-fvg">FVG spacing (× ATR14)</label><input id="vb-set-fvg" class="vb-in" type="number" min="0.05" max="10" step="0.05" inputmode="decimal"><small>Minimum FVG gap = spacing × ATR(14) of the middle candle. Default 0.5.</small></div>' +
      '<div class="vb-field"><label for="vb-set-release">Alert clears after (untouched 1m closes)</label><input id="vb-set-release" class="vb-in" type="number" min="1" max="120" step="1" inputmode="numeric"><small>Active alert unlocks after this many closed 1m bars do not touch its level. Default 3.</small></div>' +
      '<div class="vb-field"><label for="vb-set-rearm">Level re-arms after (untouched 1m closes)</label><input id="vb-set-rearm" class="vb-in" type="number" min="1" max="240" step="1" inputmode="numeric"><small>Same level + same direction can fire again only after this many untouched closed 1m bars. Default 5.</small></div>' +
      '<div class="vb-field"><label>Save settings</label><button id="vb-set-save" class="vb-btn">Save settings</button><small>Saved to data/settings.json. Changes also save when a field changes.</small></div>' +
      '</div>' +
      '<div class="vb-rules">' +
      '<h4>Stage 1 rules in force</h4>' +
      '<ul>' +
      '<li><b>Window:</b> whole market week — Sunday 18:00 ET to Friday 16:00 ET, skipping only the daily 16:00–18:00 ET break. Measured on the 1m candle CLOSE time. Only closed candles, never the forming bar. Trading is allowed in any session; the model judges the chart on its merits and must SKIP when spread is wide vs recent candle range or price is thin/choppy around the level.</li>' +
      '<li><b>FVG:</b> three-candle imbalance; gap between candle 1 high and candle 3 low (bullish) or candle 3 high and candle 1 low (bearish) must be at least the configured × ATR(14). Active only on the same trading day (16:00 ET reset); a close through the far side invalidates it.</li>' +
      '<li><b>Pre-market high/low:</b> high and low of bars opening 04:00–09:30 New York on the same day; the levels stay available for the whole New York day 04:00–16:00 ET.</li>' +
      '<li><b>Round levels:</b> every 100 points (26,700 / 26,800 …).</li>' +
      '<li><b>Touch:</b> the closed candle high/low reaches the zone or level (inclusive).</li>' +
      '<li><b>One active alert at a time:</b> after firing, no other alert fires until the active level has gone untouched for the configured number of closed 1m candles. Same level + direction also stays locked for its re-arm count. If several levels are touched on one close, priority is Pre-market high/low → Round 100 → FVG nearest to the close.</li>' +
      '<li><b>Direction hint:</b> “from above” when the previous 1m close was above the level/zone mid, “from below” when it was below.</li>' +
      '<li><b>Stage 2/3:</b> alerts feed the model decision layer. Orders can only be placed through the signed-in Vest ticket when ARMED on Account B' + ' with all proofs passed and caps clear.</li>' +
      '</ul>' +
      '</div>' +
      '<div class="vb-testbox">' +
      '<button id="vb-test1" class="vb-btn warn">Force test alert</button>' +
      '<p>TEST ONLY: builds one alert from the latest closed 1m Vest candle and the nearest 100-point level, draws 15m / 5m / 1m chart PNGs and writes a line marked <b>test: true</b>. The server calls the real model on it (exact prompt/answer logged) and any trade answer is logged as DRY RUN only — forced test alerts never send live orders.</p>' +
      '</div>' +
      '</section>' +
      '</div>' +
      '<div class="vb-foot"><span id="vb-foot-mode">STAGE 3 · NOT ARMED · dry run</span><span id="vb-srv" class="vb-srv">Server: checking…</span></div>' +
      '</div>' +
      '<div id="vb-toast" class="vb-toast" hidden></div>' +
      '</div>' +
      '</div>'
    );
  }

  function mountPanel() {
    if (state.mounted) return;
    var host = document.createElement('div');
    host.id = 'vest-bot-host';
    host.setAttribute('data-vest-bot', 'stage-3');
    var shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = panelTemplate();
    (document.body || document.documentElement).appendChild(host);
    state.host = host;
    state.shadow = shadow;
    state.mounted = true;
    state.el.host = host;
    state.el.shadow = shadow;

    $('vb-power').addEventListener('click', togglePower);
    $('vb-start').addEventListener('click', toggleRunning);
    $('vb-min').addEventListener('click', function () {
      state.collapsed = !state.collapsed;
      var panel = $('vb-panel');
      if (panel) panel.className = 'vb-panel' + (state.collapsed ? ' collapsed' : '');
      var btn = $('vb-min');
      if (btn) {
        btn.textContent = state.collapsed ? '+' : '–';
        btn.title = state.collapsed ? 'Expand panel' : 'Collapse panel';
      }
    });
    $('vb-read').addEventListener('click', readFromVest);
    $('vb-add').addEventListener('click', addAccount);
    $('vb-log-refresh').addEventListener('click', refreshAlerts);
    $('vb-test1').addEventListener('click', runForcedTest);
    $('vb-test2').addEventListener('click', runForcedTest);
    $('vb-set-dryrun').addEventListener('change', onDryRunToggle);
    $('vb-dryrun-probe').addEventListener('click', function () { runDryRunProbe(Risk.ACCOUNT_NUMBER); });
    if ($('vb-dryrun-probe-1001')) $('vb-dryrun-probe-1001').addEventListener('click', function () { runDryRunProbe(Risk.ACCOUNT_A_NUMBER); });
    $('vb-arm').addEventListener('click', onArmClick);
    var armABtnEl = $('vb-armA');
    if (armABtnEl) armABtnEl.addEventListener('click', onArmAClick);
    $('vb-set-save').addEventListener('click', saveSettingsFromInputs);
    ['vb-set-fvg', 'vb-set-release', 'vb-set-rearm'].forEach(function (id) {
      var el = $(id);
      if (el) el.addEventListener('change', saveSettingsFromInputs);
    });

    var tabs = shadow.querySelectorAll('.vb-tab');
    for (var i = 0; i < tabs.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          switchTab(btn.getAttribute('data-tab'));
        });
      })(tabs[i]);
    }

    var tbody = shadow.querySelector('#vb-acct-table tbody');
    if (tbody) {
      tbody.addEventListener('change', function (ev) {
        var target = ev.target;
        if (!target || !target.getAttribute) return;
        var field = target.getAttribute('data-field');
        if (!field) return;
        var tr = target.closest('tr');
        if (!tr) return;
        var id = tr.getAttribute('data-id');
        var idx = -1;
        for (var k = 0; k < state.accounts.length; k++) {
          if (state.accounts[k].id === id) {
            idx = k;
            break;
          }
        }
        if (idx < 0) return;
        var a = state.accounts[idx];
        if (field === 'number') {
          a.number = String(target.value || '').trim();
          a.source = a.source === 'vest' ? 'vest' : 'manual';
        } else if (field === 'type') {
          a.type = target.value || 'Eval';
        } else if (field === 'target') {
          a.target = parseNum(target.value);
        } else if (field === 'pricePaid') {
          a.pricePaid = parseNum(target.value);
        }
        queueSaveAccounts();
        renderAccounts();
        renderHeader();
      });
      tbody.addEventListener('click', function (ev) {
        var target = ev.target && ev.target.closest ? ev.target.closest('[data-action="remove-account"]') : null;
        if (!target) return;
        var id = target.getAttribute('data-id');
        state.accounts = state.accounts.filter(function (a) {
          return a.id !== id;
        });
        state.acctMessage = null;
        state.localEdits = true;
        renderAccounts();
        renderHeader();
        queueSaveAccounts();
        showToast('Account removed.', 'info');
      });
    }

    renderAll();
    postSnapshotRequest();
    loadStateFromServer(true);
    startLoop();
  }

  function postSnapshotRequest() {
    try {
      window.postMessage({ source: 'vest-bot-content', type: 'REQUEST_VEST_SNAPSHOTS' }, '*');
    } catch (e) {}
  }

  function checkPath() {
    navGuard.expire();
    var on = isTargetPath();
    if (on && !state.mounted) {
      if (document.body) mountPanel();
    }
    if (state.host) state.host.style.display = on ? '' : 'none';
    if (on && state.mounted) startLoop();
  }

  // Passive snapshots from page-hook.js (MAIN world).
  window.addEventListener('message', function (ev) {
    try {
      if (ev.source !== window) return;
      var d = ev.data;
      if (!d || d.source !== 'vest-bot-page-hook') return;
      if (d.type === 'VEST_NET_EVENT' && d.event) {
        state.netLog.push(d.event);
        if (state.netLog.length > 80) state.netLog.shift();
        return;
      }
      if (d.type === 'VEST_WS_EVENT' && d.event) {
        state.wsLog.push(d.event);
        if (state.wsLog.length > 60) state.wsLog.shift();
        return;
      }
      if (d.type === 'VEST_QUOTE_EVENT' && d.quote) {
        var qb = Number(d.quote.bid);
        var qa = Number(d.quote.ask);
        if (Number.isFinite(qb) && qb > 0 && Number.isFinite(qa) && qa > 0 && qa >= qb) {
          var qat = Number(d.quote.at);
          state.quote = {
            bid: qb,
            ask: qa,
            spread: round4(qa - qb),
            mid: round4((qa + qb) / 2),
            at: Number.isFinite(qat) && qat > 0 ? qat : Date.now(),
            source: d.quote.source || 'vest_page',
          };
        }
        return;
      }
      if (d.type === 'VEST_AUTH_EXPIRED') {
        // Debounce: a single failed (or already recovered) account call is not
        // a logout. Require 2 failed calls in a row in this tab and no fresh
        // account snapshot after the failure.
        var authFails = Number(d.fails || 0);
        var authAt = Number(d.at) || Date.now();
        if (authFails < 2) return;
        if (state.lastFreshSnapshotAt && state.lastFreshSnapshotAt >= authAt) return;
        state.vestAuthExpiredAt = Date.now();
        state.vestLoggedOut = true;
        state.vestLoggedOutReason = 'Vest session expired: account data returned HTTP ' + (d.status || 401);
        if (!state.vestLoggedOutSince) state.vestLoggedOutSince = Date.now();
        return;
      }
      if (d.type !== 'VEST_API_SNAPSHOT') return;
      if (!d.key || typeof d.key !== 'string') return;
      if (d.key.length > 120) return;
      state.apiSnapshots[d.key] = { url: d.key, data: d.data, at: Number(d.at) || Date.now() };
      if (d.key === '/v3/capital/accounts' || d.key === '/v3/capital/accounts/active' || d.key === '/v3/accounts') {
        var freshAt = Date.now();
        if (freshAt <= state.vestAuthExpiredAt) freshAt = state.vestAuthExpiredAt + 1;
        state.lastFreshSnapshotAt = freshAt;
      }
    } catch (e) {}
  });

  // ---------------------------------------------------------------------------
  // Best-effort stop on tab close. A page unload cannot wait for network; the
  // attached Vest bracket is the hard protection, the local server heartbeat
  // watchdog disarms within 8s, and on reconnect the panel flattens any
  // remaining position. While armed/open we also prompt before the tab closes
  // so the operator does not close it by accident.
  //
  // Exception (2026-12-28): the branch switch NDX <-> BTC-PERP is the bot's own
  // navigation. navGuard marks exactly that navigation, and the leave-guard
  // below ignores it: no tab_closed stop, no "Leave site?" prompt. A real tab
  // close, a manual reload or an address change is still caught (stop + prompt)
  // and so is a real logout on the Vest page (server blocks entries).
  // ---------------------------------------------------------------------------
  var navGuard = NavGuard.create({ delayMs: 20000, selfNavTtlMs: 15000 });
  var leaveGuard = NavGuard.createLeaveGuard(navGuard, {
    isOpen: function () {
      return !!(hasAnyOpenTrade() || state.armed || state.armedA || EXEC.getPositionIndicators().hasOpenPosition);
    },
    onGuardedUnload: function () {
      tabClosingFlattenStop();
    },
  });
  function announcePageSwitch(fromPath, toPath) {
    try {
      // Tell the server the bot itself is moving the tab, so the heartbeat
      // watchdog waits for the new page instead of disarming the routes.
      bgSend({ type: 'server', method: 'POST', path: '/api/page-switch', body: { from_path: fromPath, to_path: toPath, source: 'auto_route', at: Date.now() } }).catch(function () {});
    } catch (e) {}
  }
  function tabClosingFlattenStop() {
    try {
      var open = hasAnyOpenTrade() || state.armed || state.armedA || EXEC.getPositionIndicators().hasOpenPosition;
      if (!open) return;
      // Disarm only. NEVER flattens; the attached Vest stop/target bracket remains.
      bgSend({ type: 'server', method: 'POST', path: '/api/executions', body: { event: 'stop_requested', reason: 'tab_closed', alert_id: state.openTrade ? state.openTrade.alertId : (getOpenTrade('1001') ? getOpenTrade('1001').alertId : null), account_number: state.openTrade ? Risk.ACCOUNT_NUMBER : (getOpenTrade('1001') ? Risk.ACCOUNT_A_NUMBER : null), at: new Date().toISOString() } });
      bgSend({ type: 'server', method: 'POST', path: '/api/engine/stop', body: { reason: 'tab_closed' } });
      state.armed = false;
      state.armedA = false;
      state.running = false;
    } catch (e) {}
  }
  window.addEventListener('beforeunload', function (ev) {
    leaveGuard.beforeUnload(ev, location.pathname);
  });
  window.addEventListener('pagehide', function () {
    leaveGuard.pageHide(location.pathname);
  });

  setInterval(checkPath, 700);
  setInterval(function () {
    if (state.mounted) renderStatus();
  }, 500);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', checkPath, { once: true });
  }
  checkPath();
  if (typeof globalThis !== 'undefined' && globalThis.__VEST_BOT_TEST__ === true) {
    globalThis.__VEST_BOT_TEST_HOOK__ = {
      state: state,
      sendHeartbeat: sendHeartbeat,
      performStop: performStop,
      flattenOpenTrade: flattenOpenTrade,
      flattenAllForTest: tabClosingFlattenStop,
      liveAccountInfo: liveAccountInfo,
      applyRuntime: applyRuntime,
      handleLiveIntent: handleLiveIntent,
      handleLiveAManageRequest: handleLiveAManageRequest,
      handleSimBManageRequest: handleSimBManageRequest,
      simB: function () { return state.simB; },
      parseCapturedRequestBody: parseCapturedRequestBody,
      checkPostSubmitOrder: checkPostSubmitOrder,
      manageOpenTrade: manageOpenTrade,
      readPlatformOpenOrders: readPlatformOpenOrders,
      finalizeOpenTrade: finalizeOpenTrade,
      tryPendingExitReadback: tryPendingExitReadback,
      parseDomTradeRow: parseDomTradeRow,
      parseVestLocalTime: parseVestLocalTime,
      mapExitReason: mapExitReason,
      readVestTradeHistory: readVestTradeHistory,
      tradeOpenedMs: tradeOpenedMs,
      isPaperMode: isPaperMode,
      renderHeader: renderHeader,
      panelStageFromServer: panelStageFromServer,
      modelStatusIsCurrent: modelStatusIsCurrent,
      ensureAccountSelected: ensureAccountSelected,
      isAccountSelected: isAccountSelected,
      getOpenTrade: getOpenTrade,
      setOpenTrade: setOpenTrade,
      hasAnyOpenTrade: hasAnyOpenTrade,
      execFor: execFor,
      scanAccountA: scanAccountA,
      handleLiveAFlattenRequest: handleLiveAFlattenRequest,
      liveA: function () { return state.liveA; },
      detectSignedOut: detectSignedOut,
    };
  }
})();
