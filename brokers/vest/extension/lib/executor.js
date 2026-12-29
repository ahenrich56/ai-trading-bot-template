/*
 * Stage 3 Vest ticket DOM executor.
 *
 * Works only through the signed-in Vest page's own ticket controls (no API
 * calls, no tokens, no passwords, no invented endpoints). It fills the ticket
 * and clicks the page's own Buy/Long or Sell/Short button; the page itself
 * sends POST /v3/positions/open from its own session. Every action is
 * read back from page-hook network captures and Vest's own responses.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VestBotExecutor = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* Vest TP/SL fields accept only prices in 0.25 steps ("Price must be a
   * multiple of 0.25") and show 2 decimals. Round the stop so it is never
   * wider than the intended risk and the target so it is never closer than the
   * intended reward: long stop up / target up; short stop down / target down. */
  var ROUND_EPS = 1e-7;
  var TPSL_TICK = 0.25;
  function roundUpTick(v, tick) {
    var t = Number(tick) > 0 ? Number(tick) : TPSL_TICK;
    return Math.round((Math.ceil(Number(v) / t - ROUND_EPS) * t) * 1e8) / 1e8;
  }
  function roundDownTick(v, tick) {
    var t = Number(tick) > 0 ? Number(tick) : TPSL_TICK;
    return Math.round((Math.floor(Number(v) / t + ROUND_EPS) * t) * 1e8) / 1e8;
  }
  function ticketTpslLevels(side, stop, target, tick) {
    var isShort = side === 'short';
    return {
      stop: isShort ? roundDownTick(stop, tick) : roundUpTick(stop, tick),
      target: isShort ? roundDownTick(target, tick) : roundUpTick(target, tick),
    };
  }

  function createExecutor(opts) {
    var doc = (opts && opts.document) || (typeof document !== 'undefined' ? document : null);
    var win = (opts && opts.window) || (typeof window !== 'undefined' ? window : null);
    var sleepFn = (opts && opts.sleep) || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
    var hostSelector = (opts && opts.hostSelector) || '#vest-bot-host';
    var ACCOUNT_NUMBER = String((opts && opts.accountNumber) || '1002');
    var instOpts = (opts && opts.instrument) || {};
    var IS_BTC = String(instOpts.id || '').toLowerCase() === 'btc' || String(instOpts.data_symbol || '').toUpperCase() === 'BTC-PERP';
    var DATA_SYMBOL = instOpts.data_symbol || (IS_BTC ? 'BTC-PERP' : 'NDX-USD-PERP');
    var DISPLAY_SYMBOL = instOpts.display_symbol || (IS_BTC ? 'BTC-PERP' : 'NAS100-PERP');
    var TICK = Number(instOpts.tick_size) > 0 ? Number(instOpts.tick_size) : (IS_BTC ? 0.1 : TPSL_TICK);
    var PRICE_DECIMALS = Number.isFinite(Number(instOpts.price_decimals)) ? Number(instOpts.price_decimals) : (IS_BTC ? 1 : 2);
    var TAKER_FEE = Number(instOpts.taker_fee_rate) > 0 ? Number(instOpts.taker_fee_rate) : (IS_BTC ? 0.0001 : 0.000025);
    var LEVERAGE = Number(instOpts.leverage) > 0 ? Number(instOpts.leverage) : 50;
    var CONTRACT_SIZE = Number(instOpts.contract_size) > 0 ? Number(instOpts.contract_size) : 1;
    var POINT_VALUE = Number(instOpts.point_value_per_lot) > 0 ? Number(instOpts.point_value_per_lot) : 1;
    var PRICE_TOL = PRICE_DECIMALS <= 1 ? TICK / 2 : 0.005;
    function fmtPrice(v) { return Number(v).toFixed(PRICE_DECIMALS); }
    var symbolRe = new RegExp(String(DISPLAY_SYMBOL).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '|' + String(DATA_SYMBOL).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    var accountRe = new RegExp('\\b' + ACCOUNT_NUMBER + '\\s+Account\\s+' + ACCOUNT_NUMBER + '\\b');

    function norm(s) {
      return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    }

    function parseMoney(s) {
      if (s === null || s === undefined) return null;
      var m = String(s).match(/-?\$?\s*\d[\d,]*(?:\.\d+)?/);
      if (!m) return null;
      var n = Number(m[0].replace(/[$,\s]/g, ''));
      return Number.isFinite(n) ? n : null;
    }

    function isVisible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      try {
        var cs = win.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch (e) {
        return false;
      }
    }

    function byTestId(id) {
      if (!doc) return null;
      return doc.querySelector('[data-testid="' + id + '"]');
    }

    function isOurs(el) {
      try {
        return !!(el && el.closest && el.closest(hostSelector));
      } catch (e) {
        return false;
      }
    }

    function setNativeValue(el, value) {
      if (!el) return;
      try {
        var proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
        var desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, String(value));
        else el.value = String(value);
        el.dispatchEvent(new win.Event('input', { bubbles: true }));
        el.dispatchEvent(new win.Event('change', { bubbles: true }));
        el.dispatchEvent(new win.Event('blur', { bubbles: true }));
      } catch (e) {
        try { el.value = String(value); } catch (e2) {}
      }
    }

    function pageBodyText() {
      try {
        return (doc && doc.body && doc.body.innerText) || '';
      } catch (e) {
        return '';
      }
    }

    function getAccountText() {
      var trigger = byTestId('account-selector-trigger');
      if (trigger) return norm(trigger.innerText || trigger.textContent);
      var m = pageBodyText().match(accountRe);
      return m ? norm(m[0]) : '';
    }

    function isTargetAccountSelected() {
      var txt = getAccountText();
      if (!accountRe.test(txt)) return false;
      // Ticket account button also shows "1001 Account A".
      var sizeEl = byTestId('size-input');
      var scope = sizeEl;
      var foundTicketAcct = false;
      for (var i = 0; i < 10 && scope; i++) {
        scope = scope.parentElement;
        if (!scope) break;
        var t = norm(scope.innerText || '');
        if (t.length > 12000) break;
        if (accountRe.test(t)) foundTicketAcct = true;
      }
      return foundTicketAcct;
    }

    // Selected Vest account number from the account selector ("1002 Account B").
    function getSelectedAccountNumber() {
      var txt = getAccountText();
      var m = txt.match(/\b(\d+)\s+Account\s+(\d+)\b/);
      return m ? m[1] : null;
    }

    function firePointerClick(el) {
      if (!el) return;
      try { el.scrollIntoView({ block: 'nearest' }); } catch (e0) {}
      try { el.focus({ preventScroll: true }); } catch (e1) {}
      try {
        el.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
        el.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, buttons: 1, view: win }));
        el.dispatchEvent(new win.PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
        el.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0, view: win }));
      } catch (e2) {}
      try { el.click(); } catch (e3) {}
    }

    // Switch the signed-in Vest page to this executor's account through the
    // page's own account selector, then verify the selector and ticket show it.
    async function selectAccount() {
      if (isTargetAccountSelected() && getSelectedAccountNumber() === ACCOUNT_NUMBER) {
        return { ok: true, already: true, account: ACCOUNT_NUMBER };
      }
      var trigger = byTestId('account-selector-trigger');
      if (!trigger) return { ok: false, error: 'account selector trigger not found' };
      firePointerClick(trigger);
      await sleepFn(450);
      var opts = doc.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], [data-radix-collection-item], [data-slot="select-item"]');
      var picked = null;
      for (var i = 0; i < opts.length; i++) {
        var o = opts[i];
        if (isOurs(o) || !isVisible(o)) continue;
        if (accountRe.test(norm(o.innerText || o.textContent))) { picked = o; break; }
      }
      if (!picked) {
        try { doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (e) {}
        return { ok: false, error: 'Account ' + ACCOUNT_NUMBER + ' option not found in account selector' };
      }
      firePointerClick(picked);
      for (var w = 0; w < 12; w++) {
        await sleepFn(300);
        if (getSelectedAccountNumber() === ACCOUNT_NUMBER && isTargetAccountSelected()) {
          return { ok: true, switched: true, account: ACCOUNT_NUMBER };
        }
      }
      return { ok: false, error: 'Account ' + ACCOUNT_NUMBER + ' is not selected after clicking the account selector (shows "' + getAccountText() + '")' };
    }

    function ticketContainer() {
      var sizeEl = byTestId('size-input');
      if (!sizeEl) return null;
      var el = sizeEl;
      for (var i = 0; i < 12 && el; i++) {
        el = el.parentElement;
        if (!el) break;
        var t = norm(el.innerText || '');
        if (t.length > 8000) break;
        if (t.indexOf('Order Value') >= 0 && (t.indexOf('Buy/Long') >= 0 || t.indexOf('Sell/Short') >= 0)) return el;
      }
      return null;
    }

    function readPreview() {
      var box = ticketContainer();
      var raw = box ? normLines(box.innerText || '') : normLines(pageBodyText());
      var out = { orderValue: null, fee: null, estSlippage: null, tpslEstPnl: [], text: raw.join('\n').slice(0, 3000) };
      for (var i = 0; i < raw.length; i++) {
        var l = raw[i];
        if (l === 'Order Value' && raw[i + 1]) out.orderValue = parseMoney(raw[i + 1]);
        if (l === 'Fee' && raw[i + 1]) out.fee = parseMoney(raw[i + 1]);
        if (l === 'Est. Slippage' && raw[i + 1]) out.estSlippage = parseMoney(raw[i + 1]);
        if (/Est\. PnL/i.test(l)) out.tpslEstPnl.push(l);
      }
      return out;
    }

    function normLines(text) {
      return String(text || '')
        .split(/\r?\n/)
        .map(norm)
        .filter(Boolean);
    }

    function getPositionIndicators() {
      var body = pageBodyText();
      var inPos = null;
      var m = body.match(/In Positions:\s*\$?\s*(-?[\d,]+(?:\.\d+)?)/i);
      if (m) {
        var n = Number(m[1].replace(/,/g, ''));
        if (Number.isFinite(n)) inPos = n;
      }
      var flattenBtn = null;
      var btns = doc.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        if (isOurs(btns[i])) continue;
        if (norm(btns[i].innerText || btns[i].textContent) === 'Flatten All') {
          flattenBtn = btns[i];
          break;
        }
      }
      var flattenEnabled = !!(flattenBtn && !flattenBtn.disabled && isVisible(flattenBtn));
      var openTable = false;
      try {
        var bodyUpper = body;
        if (/You have no open positions/i.test(bodyUpper)) openTable = false;
      } catch (e) {}
      // In Positions is the selected account's own value. Flatten All can be
      // visible/enabled for the multi-account aggregate while this account is
      // flat, so only use it as a fallback when In Positions is not shown.
      var hasOpenPosition = inPos !== null ? inPos > 0.0000001 : (flattenEnabled || openTable);
      return {
        inPositionsUsd: inPos,
        flattenEnabled: hasOpenPosition && flattenEnabled,
        hasOpenPosition: hasOpenPosition,
      };
    }

    function getAccountEquityFromDom() {
      var m = pageBodyText().match(/Value:\s*\$?\s*([\d,]+(?:\.\d+)?)/i);
      return m ? Number(m[1].replace(/,/g, '')) : null;
    }

    function ticketReadyIssues() {
      var issues = [];
      var size = byTestId('size-input');
      var longBtn = byTestId('submit-long');
      var shortBtn = byTestId('submit-short');
      if (!size) issues.push('size-input missing');
      else if (!isVisible(size)) issues.push('size-input hidden');
      if (!longBtn) issues.push('submit-long missing');
      else if (!isVisible(longBtn)) issues.push('submit-long hidden');
      if (!shortBtn) issues.push('submit-short missing');
      else if (!isVisible(shortBtn)) issues.push('submit-short hidden');
      return issues;
    }

    function isTicketReady() {
      return ticketReadyIssues().length === 0;
    }

    function selectTab(testid) {
      var el = byTestId(testid);
      if (!el) return false;
      el.click();
      return true;
    }

    function unitLabel(el) {
      return norm((el && (el.innerText || el.textContent)) || '').toUpperCase();
    }

    /*
     * Vest's size unit control has two shapes:
     *   old tickets: [data-testid="size-unit-select"], a select ("%" opens a menu with "USD");
     *   new tickets (seen on BTC-PERP 2026-12-26): [data-testid="size-unit-toggle"], a button
     *   that cycles USD <-> base asset label (for example "BTC-PERP") on each click.
     * Both shapes are handled. Every failure names the control that was missing or stuck
     * and the labels that were seen, so a Vest ticket change cannot fail silently.
     */
    async function ensureSizeUnitUsd() {
      var sel = byTestId('size-unit-select');
      var toggle = byTestId('size-unit-toggle');
      if (sel && isVisible(sel)) {
        var txt = unitLabel(sel);
        if (txt === 'USD') return { ok: true, control: 'size-unit-select' };
        if (txt === '%' || txt.indexOf('%') >= 0) {
          sel.click();
          await sleepFn(250);
          var options = doc.querySelectorAll('[role="option"], [role="menuitem"], [data-radix-collection-item]');
          for (var i = 0; i < options.length; i++) {
            var ot = unitLabel(options[i]);
            if (ot === 'USD' && isVisible(options[i])) {
              options[i].click();
              await sleepFn(250);
              var again = unitLabel(sel);
              if (again === 'USD') return { ok: true, control: 'size-unit-select' };
              return { ok: false, error: 'size unit did not change to USD (now "' + (again || 'empty') + '") — control size-unit-select' };
            }
          }
          return { ok: false, error: 'USD option not found in size unit menu — control size-unit-select (shows "' + (txt || 'empty') + '")' };
        }
        return { ok: false, error: 'size unit is "' + (txt || 'empty') + '", expected USD — control size-unit-select' };
      }
      if (toggle && isVisible(toggle)) {
        var seen = [];
        var cur = unitLabel(toggle);
        for (var c = 0; c < 4; c++) {
          var label = cur || 'empty';
          if (seen.indexOf(label) < 0) seen.push(label);
          if (label === 'USD') return { ok: true, control: 'size-unit-toggle', clicks: c, seen: seen };
          toggle.click();
          await sleepFn(400);
          cur = unitLabel(toggle);
          if (seen.indexOf(cur || 'empty') >= 0) break; // the toggle cycled without reaching USD
        }
        return { ok: false, error: 'size unit toggle did not reach USD after clicking size-unit-toggle (saw "' + seen.join(' -> ') + '")' };
      }
      var hidden = [];
      if (sel) hidden.push('size-unit-select (hidden)');
      if (toggle) hidden.push('size-unit-toggle (hidden)');
      return {
        ok: false,
        error: 'size unit control not found on the Vest ticket: expected data-testid "size-unit-select" or "size-unit-toggle"' + (hidden.length ? ' (found only ' + hidden.join(', ') + ')' : ' (neither control is in the ticket DOM)'),
      };
    }

    async function ensureTpslFields() {
      var tp = byTestId('tpsl-input-tp');
      var sl = byTestId('tpsl-input-sl');
      if (tp && sl && isVisible(tp) && isVisible(sl)) return { ok: true };
      var toggle = byTestId('tpsl-toggle');
      if (!toggle) return { ok: false, error: 'TP/SL toggle not found' };
      toggle.click();
      await sleepFn(350);
      tp = byTestId('tpsl-input-tp');
      sl = byTestId('tpsl-input-sl');
      if (tp && sl && isVisible(tp) && isVisible(sl)) return { ok: true };
      return { ok: false, error: 'TP/SL inputs did not appear' };
    }

    function readSwitchState(el) {
      if (!el) return null;
      try {
        if (el.getAttribute('aria-checked') !== null) return el.getAttribute('aria-checked') === 'true';
        if (el.getAttribute('data-state') !== null) return /^(checked|on|active)$/i.test(el.getAttribute('data-state'));
        if (typeof el.checked === 'boolean') return el.checked;
      } catch (e) {}
      return null;
    }

    async function ensureTpslMarketExecution() {
      var sw = byTestId('tpsl-limit-switch');
      if (!sw) return { ok: true, state: 'not-found-assumed-market-default' };
      var state = readSwitchState(sw);
      if (state === true) {
        sw.click();
        await sleepFn(250);
        state = readSwitchState(sw);
      }
      if (state === true) return { ok: false, error: 'TP/SL "Execute as limit order" switch is still on' };
      return { ok: true, state: state === null ? 'unknown' : 'off' };
    }

    function effectiveQuantityFromPreview(orderValue, refPrice, lot) {
      // Preview Order Value is Vest's own estimate. Round the implied size UP
      // one 0.0001 step when it is close to the boundary; always at least min lot.
      if (!(orderValue > 0) || !(refPrice > 0)) return null;
      var implied = (orderValue / refPrice) * 10000;
      var q = Math.ceil(implied - 0.15) / 10000; // tolerate cent rounding of Order Value
      if (!(q >= 0.0001)) q = 0.0001;
      q = Math.round(q * 10000) / 10000;
      return q;
    }

    var SIZE_LEVERAGE = 50;
    var SLIDER_STEP_PERCENT = 1;
    var SLIDER_MIN_PERCENT = 1;

    // Vest's size percent slider (Radix slider, 0..100, step 1) sits next to a
    // percent text field, and the ticket has 25/50/75/100 preset buttons. Find
    // the visible size slider (not the leverage slider) and its controls.
    function readSizeSliderInfo() {
      var box = ticketContainer() || doc;
      if (!box || !box.querySelectorAll) return { present: false, reason: 'ticket container missing' };
      var ranges = box.querySelectorAll('input[type="range"]');
      for (var r = 0; r < ranges.length; r++) {
        var ri = ranges[r];
        if (isOurs(ri) || !isVisible(ri)) continue;
        if (String(ri.getAttribute('data-testid') || '') === 'leverage-slider') continue;
        var rmin = Number(ri.getAttribute('min') !== null ? ri.getAttribute('min') : 0);
        var rmax = Number(ri.getAttribute('max') !== null ? ri.getAttribute('max') : 100);
        if (rmin !== 0 || rmax !== 100) continue;
        var rstep = Number(ri.getAttribute('step'));
        return { present: true, kind: 'range', root: ri, thumb: ri, input: null, min: 0, max: 100, step: Number.isFinite(rstep) && rstep > 0 ? rstep : 1, percent: Number(ri.value) };
      }
      var roots = box.querySelectorAll('[data-slot="slider"]');
      for (var i = 0; i < roots.length; i++) {
        var root = roots[i];
        if (isOurs(root) || !isVisible(root)) continue;
        if (String(root.getAttribute('data-testid') || '') === 'leverage-slider') continue;
        var thumb = root.querySelector ? root.querySelector('[role="slider"]') : null;
        if (!thumb && root.querySelector) thumb = root.querySelector('[data-slot="slider-thumb"]');
        if (!thumb) continue;
        var mn = Number(thumb.getAttribute('aria-valuemin') !== null ? thumb.getAttribute('aria-valuemin') : 0);
        var mx = Number(thumb.getAttribute('aria-valuemax') !== null ? thumb.getAttribute('aria-valuemax') : 100);
        if (mn !== 0 || mx !== 100) continue;
        var wrap = root.parentElement;
        var pctInput = wrap && wrap.querySelector ? wrap.querySelector('input') : null;
        if (pctInput && (isOurs(pctInput) || !isVisible(pctInput) || String(pctInput.type || '').toLowerCase() === 'range')) pctInput = null;
        var nowRaw = thumb.getAttribute('aria-valuenow');
        var pctNow = nowRaw !== null && nowRaw !== '' && Number.isFinite(Number(nowRaw)) ? Number(nowRaw) : (pctInput && pctInput.value !== '' ? Number(pctInput.value) : null);
        return { present: true, kind: 'radix', root: root, thumb: thumb, input: pctInput, min: 0, max: 100, step: 1, percent: pctNow };
      }
      return { present: false, reason: 'size percent slider not found in ticket' };
    }

    function sliderPercentNow(info) {
      if (!info || !info.present) return null;
      if (info.thumb && info.thumb.getAttribute) {
        var n = info.thumb.getAttribute('aria-valuenow');
        if (n !== null && n !== '' && Number.isFinite(Number(n))) return Number(n);
        if (info.kind === 'range' && info.thumb.value !== '' && Number.isFinite(Number(info.thumb.value))) return Number(info.thumb.value);
      }
      if (info.input && info.input.value !== '' && Number.isFinite(Number(info.input.value))) return Number(info.input.value);
      return null;
    }

    async function setSizeSliderPercent(info, targetPct) {
      var want = Math.round(Number(targetPct));
      var attempts = [];
      if (!info || !info.present) return { ok: false, error: 'size percent slider not found', attempts: attempts };
      if (!(want >= 0 && want <= 100)) return { ok: false, error: 'slider percent ' + targetPct + ' out of range 0..100', attempts: attempts };
      if (info.kind === 'range') {
        info.root.focus();
        setNativeValue(info.root, String(want));
        await sleepFn(350);
        var rnow = sliderPercentNow(info);
        attempts.push({ method: 'range_input', want: want, read: rnow });
        if (rnow === want) return { ok: true, percent: rnow, method: 'range_input', attempts: attempts };
        return { ok: false, percent: rnow, error: 'range slider read ' + rnow + '%, wanted ' + want + '%', attempts: attempts };
      }
      if (info.input) {
        try { info.input.focus(); } catch (eF) {}
        setNativeValue(info.input, String(want));
        await sleepFn(350);
        var nowIn = sliderPercentNow(info);
        attempts.push({ method: 'percent_input', want: want, read: nowIn });
        if (nowIn === want) return { ok: true, percent: nowIn, method: 'percent_input', attempts: attempts };
      }
      if (want > 0 && want % 25 === 0) {
        var preset = byTestId('size-pct-' + want);
        if (preset && isVisible(preset)) {
          preset.click();
          await sleepFn(350);
          var nowPre = sliderPercentNow(info);
          attempts.push({ method: 'preset_button', want: want, read: nowPre });
          if (nowPre === want) return { ok: true, percent: nowPre, method: 'preset_button', attempts: attempts };
        }
      }
      if (info.thumb) {
        try { info.thumb.focus(); } catch (eT) {}
        var press = function (key) {
          try {
            if (typeof win.KeyboardEvent !== 'function') return;
            info.thumb.dispatchEvent(new win.KeyboardEvent('keydown', { key: key, bubbles: true, cancelable: true }));
            info.thumb.dispatchEvent(new win.KeyboardEvent('keyup', { key: key, bubbles: true, cancelable: true }));
          } catch (eK) {}
        };
        press('Home');
        await sleepFn(80);
        for (var k = 0; k < want; k++) {
          press('ArrowRight');
          await sleepFn(20);
        }
        await sleepFn(350);
        var nowKey = sliderPercentNow(info);
        attempts.push({ method: 'slider_keys', want: want, read: nowKey });
        if (nowKey === want) return { ok: true, percent: nowKey, method: 'slider_keys', attempts: attempts };
      }
      var lastRead = sliderPercentNow(info);
      return { ok: false, percent: lastRead, error: 'slider percent read ' + lastRead + '%, wanted ' + want + '%', attempts: attempts };
    }

    /*
     * Fill the ticket for an intended order WITHOUT submitting. Returns the
     * exact ticket plan + expected API payload. Used by dry run and as the
     * first half of a real order.
     */
    async function prepareTicket(order) {
      if (!doc) return { ok: false, error: 'no document' };
      var readyIssues = ticketReadyIssues();
      if (readyIssues.length) return { ok: false, error: 'Vest ticket is not visible/ready: missing ' + readyIssues.join(', ') };
      if (!isTargetAccountSelected()) return { ok: false, error: 'Account ' + ACCOUNT_NUMBER + ' is not the selected ticket account (got "' + getAccountText() + '")' };
      var side = order.side === 'short' ? 'short' : 'long';
      var isLimit = order.entry_type === 'limit';
      var refPrice = Number(order.refPrice);
      var lot = Number(order.lot);
      var stop = Number(order.stop);
      var target = Number(order.target);
      if (!(refPrice > 0)) return { ok: false, error: 'reference price missing' };
      if (!(lot >= 0.0001)) return { ok: false, error: 'lot below minimum 0.0001' };
      if (!(stop > 0) || !(target > 0)) return { ok: false, error: 'stop/target missing' };

      if (isLimit) {
        if (!selectTab('ordertype-tab-limit')) return { ok: false, error: 'Limit tab not found' };
        await sleepFn(350);
        var priceInput = null;
        var candidates = doc.querySelectorAll('[data-testid="limit-price-input"], [data-testid="price-input"], input[name="price"], input[placeholder*="Price" i]');
        for (var ci = 0; ci < candidates.length; ci++) {
          if (!isOurs(candidates[ci]) && isVisible(candidates[ci])) { priceInput = candidates[ci]; break; }
        }
        if (!priceInput) {
          return { ok: false, error: 'limit price input not found; limit entry path is unverified and blocked' };
        }
        priceInput.focus();
        setNativeValue(priceInput, String(refPrice));
        await sleepFn(350);
      } else {
        if (!selectTab('ordertype-tab-market')) return { ok: false, error: 'Market tab not found' };
        await sleepFn(300);
      }

      var unit = await ensureSizeUnitUsd();
      if (!unit.ok) return { ok: false, error: unit.error };

      // Size the order with Vest's percent slider first. Required percent =
      // target order value / (50 x equity) x 100. The slider's step is 1%, so
      // small room-cut sizes on Account B may not be reachable; then fall back
      // to Amount USD for this order only. Both paths are verified against
      // Vest's preview quantity before submit.
      var sizeEl = byTestId('size-input');
      if (!sizeEl) return { ok: false, error: 'size-input not found on the Vest ticket after switching the size unit to USD' };
      var amountUsd = Math.floor(lot * refPrice * 100) / 100;
      if (!(amountUsd >= 1)) amountUsd = 1;
      var minAcceptQty = lot * 0.95 - 1e-9;
      var preview = null;
      var expectedQty = null;
      var previewQty = null;
      var okQty = false;
      var lastErr = null;
      var correction = { tries: 0, raised: 0, lowered: 0, initialAmountUsd: amountUsd, fieldCut: false, history: [] };
      var accountChanged = function () {
        return !isTargetAccountSelected() || getSelectedAccountNumber() !== ACCOUNT_NUMBER;
      };
      var sizeMethod = null;
      var sliderPercent = null;
      var sliderMethod = null;
      var sliderAttempts = [];
      var sliderFallbackReason = null;
      var sliderInfo = readSizeSliderInfo();
      var equityForSlider = Number(order.equity);
      if (!(equityForSlider > 0)) {
        var domEquity = getAccountEquityFromDom();
        if (domEquity > 0) equityForSlider = domEquity;
      }
      var buyingPowerUsd = equityForSlider > 0 ? SIZE_LEVERAGE * equityForSlider : null;
      var targetOrderValueUsd = Math.round(lot * refPrice * 100) / 100;
      var rawPercent = buyingPowerUsd > 0 ? (lot * refPrice) / buyingPowerUsd * 100 : null;
      var sliderMeta = {
        available: !!(sliderInfo && sliderInfo.present),
        method: sliderInfo && sliderInfo.present ? sliderInfo.kind : null,
        min_percent: SLIDER_MIN_PERCENT,
        step_percent: SLIDER_STEP_PERCENT,
        max_percent: 100,
        equity_usd: equityForSlider > 0 ? Math.round(equityForSlider * 100) / 100 : null,
        buying_power_usd: buyingPowerUsd !== null ? Math.round(buyingPowerUsd * 100) / 100 : null,
        target_order_value_usd: targetOrderValueUsd,
        target_percent: rawPercent !== null ? Math.round(rawPercent * 100) / 100 : null,
      };
      if (!sliderInfo || !sliderInfo.present) {
        sliderFallbackReason = (sliderInfo && sliderInfo.reason) || 'size percent slider not found on ticket';
      } else if (!(buyingPowerUsd > 0)) {
        sliderFallbackReason = 'account equity for slider percent is unknown';
      } else if (rawPercent < SLIDER_MIN_PERCENT - 1e-9) {
        sliderFallbackReason = 'target percent ' + rawPercent.toFixed(3) + '% is below slider minimum ' + SLIDER_MIN_PERCENT + '%';
      } else {
        var pct = Math.max(SLIDER_MIN_PERCENT, Math.min(100, Math.round(rawPercent)));
        for (var sTry = 0; sTry < 5; sTry++) {
          if (accountChanged()) {
            return { ok: false, error: 'ticket account changed to "' + getAccountText() + '" during slider prepare; no order sent', ticket_context: { size_method: 'slider', slider_percent: pct, slider_attempts: sliderAttempts, correction: correction } };
          }
          var setRes = await setSizeSliderPercent(sliderInfo, pct);
          if (!setRes.ok) {
            sliderFallbackReason = 'could not set slider percent ' + pct + '%: ' + (setRes.error || 'unknown error');
            break;
          }
          await sleepFn(200);
          if (accountChanged()) {
            return { ok: false, error: 'ticket account changed to "' + getAccountText() + '" during slider prepare; no order sent', ticket_context: { size_method: 'slider', slider_percent: setRes.percent, slider_attempts: sliderAttempts, correction: correction } };
          }
          preview = readPreview();
          if (preview.orderValue === null || preview.orderValue <= 0) {
            sliderFallbackReason = 'slider ' + setRes.percent + '% gave no Order Value preview';
            break;
          }
          previewQty = effectiveQuantityFromPreview(preview.orderValue, refPrice, lot);
          if (!(previewQty > 0)) previewQty = Math.max(0.0001, Math.floor((preview.orderValue / refPrice) * 10000) / 10000);
          var sliderHist = { attempt: sliderAttempts.length, method: 'slider', slider_percent: setRes.percent, set_method: setRes.method, previewOrderValue: preview.orderValue, previewQty: previewQty, targetLot: lot, targetPercent: Math.round(rawPercent * 100) / 100, accountText: getAccountText() };
          sliderAttempts.push(sliderHist);
          correction.history.push(sliderHist);
          var shortOk = previewQty >= minAcceptQty - 1e-9;
          var notOver = previewQty <= lot + 1e-9;
          if (shortOk && notOver) {
            okQty = true;
            sizeMethod = 'slider';
            sliderPercent = setRes.percent;
            sliderMethod = setRes.method;
            amountUsd = null;
            break;
          }
          if (previewQty > lot + 1e-9) {
            lastErr = 'slider preview qty ' + previewQty + ' exceeds intended lot ' + lot + ' at ' + setRes.percent + '% (Order Value $' + preview.orderValue + ')';
            if (setRes.percent <= SLIDER_MIN_PERCENT) {
              sliderFallbackReason = lastErr + '; slider minimum is ' + SLIDER_MIN_PERCENT + '%';
              break;
            }
            pct = setRes.percent - SLIDER_STEP_PERCENT;
          } else {
            lastErr = 'slider preview qty ' + previewQty + ' is ' + ((1 - previewQty / lot) * 100).toFixed(1) + '% below intended lot ' + lot + ' at ' + setRes.percent + '% (Order Value $' + preview.orderValue + ')';
            if (setRes.percent >= 100) {
              sliderFallbackReason = lastErr + '; slider maximum is 100%';
              break;
            }
            pct = setRes.percent + SLIDER_STEP_PERCENT;
          }
        }
        if (!okQty) {
          sliderFallbackReason = sliderFallbackReason || lastErr || 'slider percent could not match intended lot within 5%';
        }
      }
      correction.slider_attempts = sliderAttempts;
      correction.slider_fallback_reason = sliderFallbackReason;
      if (!okQty) {
        // Fallback: type Amount USD for this order only and verify preview.
        sizeMethod = 'amount_usd';
        sliderPercent = null;
        amountUsd = Math.floor(lot * refPrice * 100) / 100;
        if (!(amountUsd >= 1)) amountUsd = 1;
        for (var qtyAttempt = 0; qtyAttempt < 6; qtyAttempt++) {
          if (accountChanged()) {
            return { ok: false, error: 'ticket account changed to "' + getAccountText() + '" during ticket prepare; no order sent', ticket_context: { size_method: 'amount_usd', slider_attempts: sliderAttempts, slider_fallback_reason: sliderFallbackReason, correction: correction } };
          }
          sizeEl.focus();
          setNativeValue(sizeEl, amountUsd.toFixed(2));
          await sleepFn(500);
          if (accountChanged()) {
            return { ok: false, error: 'ticket account changed to "' + getAccountText() + '" during ticket prepare; no order sent', ticket_context: { size_method: 'amount_usd', slider_attempts: sliderAttempts, slider_fallback_reason: sliderFallbackReason, correction: correction } };
          }
          var fieldText = norm(sizeEl.value).replace(/,/g, '');
          var fieldNum = Number(fieldText);
          if (fieldText !== '' && Number.isFinite(fieldNum) && Math.abs(fieldNum - amountUsd) > 0.011) {
            correction.fieldCut = true;
            lastErr = 'amount field cut the typed value: typed $' + amountUsd.toFixed(2) + ', field has $' + fieldText;
          }
          preview = readPreview();
          if (preview.orderValue === null || preview.orderValue <= 0) {
            return { ok: false, error: 'ticket preview Order Value missing/zero after setting size (check amount/unit)', ticket_context: { size_method: 'amount_usd', slider_attempts: sliderAttempts, slider_fallback_reason: sliderFallbackReason, correction: correction } };
          }
          previewQty = effectiveQuantityFromPreview(preview.orderValue, refPrice, lot);
          if (!(previewQty > 0)) previewQty = Math.max(0.0001, Math.floor((amountUsd / refPrice) * 10000) / 10000);
          correction.history.push({ attempt: qtyAttempt, method: 'amount_usd', amountUsd: amountUsd, fieldValue: String(sizeEl.value || ''), previewOrderValue: preview.orderValue, previewQty: previewQty, accountText: getAccountText() });
          if (previewQty > lot + 1e-9) {
            // Vest's preview can imply slightly more quantity than amount / price (market buffer).
            var lowerAmount = Math.floor(amountUsd * (lot / previewQty) * 100) / 100;
            if (!(lowerAmount >= 1) || lowerAmount >= amountUsd) {
              lastErr = 'preview qty ' + previewQty + ' exceeds capped lot ' + lot + ' and amount cannot be lowered (previewOrderValue=' + preview.orderValue + ', amountUsd=' + amountUsd.toFixed(2) + ')';
              break;
            }
            amountUsd = lowerAmount;
            correction.lowered++;
            correction.tries++;
            continue;
          }
          if (previewQty < minAcceptQty) {
            var shortPct = ((1 - previewQty / lot) * 100).toFixed(1);
            lastErr = 'preview qty ' + previewQty + ' is ' + shortPct + '% below intended lot ' + lot + ' (preview Order Value $' + preview.orderValue + ', Amount USD $' + amountUsd.toFixed(2) + ', field "' + fieldText + '", account "' + getAccountText() + '")';
            if (correction.raised >= 2) {
              lastErr = 'still short after raising Amount USD: ' + lastErr;
              break;
            }
            var raiseAmount = Math.floor(amountUsd * (lot / previewQty) * 100) / 100;
            // Do not jump to an unsafe giant amount on a gross mismatch; try a bounded raise.
            if (raiseAmount > amountUsd * 2) raiseAmount = Math.floor(amountUsd * 2 * 100) / 100;
            if (!(raiseAmount > amountUsd)) {
              lastErr = 'cannot raise Amount USD for short preview: ' + lastErr;
              break;
            }
            amountUsd = raiseAmount;
            correction.raised++;
            correction.tries++;
            continue;
          }
          okQty = true;
          break;
        }
      }
      if (!okQty) {
        var shortCtx = {
          intent_lot: lot, amount_usd: amountUsd, size_method: sizeMethod,
          slider_percent: sliderPercent, slider_attempts: sliderAttempts,
          slider_fallback_reason: sliderFallbackReason,
          preview_order_value_usd: preview ? preview.orderValue : null,
          preview_quantity: previewQty, account_text: getAccountText(), correction: correction,
        };
        try { resetTicket(); } catch (eRst) {}
        return { ok: false, error: 'preview quantity mismatch (refused, no order sent): ' + (lastErr || ('preview qty ' + previewQty + ' not within 5% of intended lot ' + lot)), short_preview: true, ticket_context: shortCtx };
      }
      // The page submits the quantity shown in its own preview; record that as the expected quantity.
      expectedQty = previewQty;
      // Risk is recorded as information only: there is no per-trade risk cap on
      // live order size, so it never rejects the order.
      var stopDist = Math.abs(refPrice - stop);
      var feePerLot = refPrice * CONTRACT_SIZE * 2 * TAKER_FEE;
      var risk = expectedQty * (stopDist + 2) * POINT_VALUE + expectedQty * feePerLot;

      // Vest TP/SL fields take 0.25 steps. Keep the stop at or inside the
      // intended risk and the target at or beyond the intended reward.
      var tpSl = ticketTpslLevels(side, stop, target, TICK);
      var tpPrice = tpSl.target;
      var slPrice = tpSl.stop;
      var tpsl = await ensureTpslFields();
      if (!tpsl.ok) return { ok: false, error: tpsl.error };
      var mode = await ensureTpslMarketExecution();
      if (!mode.ok) return { ok: false, error: mode.error };
      var tpEl = byTestId('tpsl-input-tp');
      var slEl = byTestId('tpsl-input-sl');
      if (!tpEl || !slEl) return { ok: false, error: 'TP/SL inputs missing' };
      tpEl.focus();
      setNativeValue(tpEl, fmtPrice(tpPrice));
      await sleepFn(200);
      slEl.focus();
      setNativeValue(slEl, fmtPrice(slPrice));
      await sleepFn(600);
      var preview2 = readPreview();
      var tpVal = String(tpEl.value || '').trim();
      var slVal = String(slEl.value || '').trim();
      var tpGot = Number(tpVal);
      var slGot = Number(slVal);
      // Compare at the ticket's own price precision (platform may round the display).
      if (!Number.isFinite(tpGot) || !Number.isFinite(slGot) || Math.abs(tpGot - tpPrice) > PRICE_TOL || Math.abs(slGot - slPrice) > PRICE_TOL) {
        return { ok: false, error: 'TP/SL fields did not accept values (tp=' + tpVal + ', sl=' + slVal + ', want tp=' + fmtPrice(tpPrice) + ', sl=' + fmtPrice(slPrice) + ')' };
      }
      // The ticket may show its own validation message (for example "Price
      // must be a multiple of 0.25") and keep submit disabled. Report that
      // exact message instead of retrying.
      var tpInvalid = String(tpEl.getAttribute('aria-invalid') || '') === 'true';
      var slInvalid = String(slEl.getAttribute('aria-invalid') || '') === 'true';
      var msgBox = ticketContainer();
      var msgText = msgBox ? String(msgBox.innerText || '') : '';
      var platformMsg = (msgText.match(/Price must be a multiple of [0-9.]+/i) || [])[0] || null;
      if (tpInvalid || slInvalid || platformMsg) {
        return { ok: false, error: 'ticket validation rejected TP/SL: ' + (platformMsg || 'TP/SL input marked invalid') + ' (tp=' + tpVal + ', sl=' + slVal + ')' };
      }
      // Check submit button exists and is enabled for this side.
      var submitBtn = byTestId(side === 'long' ? 'submit-long' : 'submit-short');
      if (!submitBtn || submitBtn.disabled) {
        var why = '';
        if (submitBtn) {
          var bad = [];
          ['size-input', 'tpsl-input-tp', 'tpsl-input-sl'].forEach(function (id) {
            var el = byTestId(id);
            if (el && String(el.getAttribute('aria-invalid') || '') === 'true') bad.push(id);
          });
          var boxNow = ticketContainer();
          var warnLines = boxNow ? String(boxNow.innerText || '').split(/\n+/).map(norm).filter(function (l) { return /must|invalid|required|minimum|insufficient|too (small|large)|exceed|cannot|not available/i.test(l); }) : [];
          if (bad.length) why += ' invalid=[' + bad.join(',') + ']';
          if (warnLines.length) why += ' text="' + warnLines.slice(0, 3).join(' | ').slice(0, 240) + '"';
        }
        return { ok: false, error: submitBtn ? 'submit button is disabled after filling ticket' + why : 'submit button not found' };
      }
      var payload = {
        orderType: isLimit ? 'limit' : 'market',
        quantity: String(expectedQty),
        leverage: String(LEVERAGE),
        timeInForce: isLimit ? 'GTC' : 'IOC',
        symbol: DATA_SYMBOL,
        side: side,
      };
      if (isLimit) payload.price = fmtPrice(refPrice);
      payload.takeProfits = [{ executionType: 'market', triggerPrice: fmtPrice(tpPrice) }];
      payload.stopLosses = [{ executionType: 'market', triggerPrice: fmtPrice(slPrice) }];
      var finalOrderValue = preview2.orderValue !== null ? preview2.orderValue : (preview ? preview.orderValue : null);
      var ticketContext = {
        size_method: sizeMethod,
        slider_percent: sliderPercent,
        slider_method: sliderMethod,
        slider_min_percent: SLIDER_MIN_PERCENT,
        slider_step_percent: SLIDER_STEP_PERCENT,
        slider_meta: sliderMeta,
        slider_attempts: sliderAttempts,
        slider_fallback_reason: sliderFallbackReason,
        target_lots: lot,
        preview_lots: previewQty,
        preview_order_value_usd: finalOrderValue,
        amount_usd: sizeMethod === 'amount_usd' ? amountUsd : null,
        field_value: sizeMethod === 'amount_usd' ? String(sizeEl.value || '') : null,
        correction: correction,
      };
      return {
        ok: true,
        plan: {
          side: side,
          lot: lot,
          requested_lot: order.modelLot !== undefined ? order.modelLot : null,
          amountUsd: amountUsd,
          size_method: sizeMethod,
          slider_percent: sliderPercent,
          slider_method: sliderMethod,
          slider_min_percent: SLIDER_MIN_PERCENT,
          slider_step_percent: SLIDER_STEP_PERCENT,
          slider_meta: sliderMeta,
          slider_attempts: sliderAttempts,
          slider_fallback_reason: sliderFallbackReason,
          target_lots: lot,
          preview_lots: previewQty,
          preview_order_value_usd: finalOrderValue,
          expectedQuantity: expectedQty,
          previewQuantity: expectedQty,
          refPrice: refPrice,
          stop: stop,
          target: target,
          sl_price: slPrice,
          tp_price: tpPrice,
          entry_type: isLimit ? 'limit' : 'market',
          preview: { orderValue: finalOrderValue, fee: preview2.fee !== null ? preview2.fee : preview.fee, estSlippage: preview2.estSlippage, tpslEstPnl: preview2.tpslEstPnl },
          accountText: getAccountText(),
          tpsl_mode: mode.state,
          risk_estimate_usd: Math.round(risk * 1e6) / 1e6,
          preview_quantity: previewQty,
          ticket_context: ticketContext,
          payload: payload,
        },
      };
    }

    function resetTicket() {
      try {
        // Return the percent slider to 0 and the Amount field to 0, so the next
        // order starts clean. Focusing size-input makes Vest leave slider mode.
        var slider = readSizeSliderInfo();
        if (slider && slider.present) {
          if (slider.input) {
            try { slider.input.focus(); } catch (eSi) {}
            setNativeValue(slider.input, '0');
          } else if (slider.thumb && typeof win.KeyboardEvent === 'function') {
            try {
              slider.thumb.focus();
              slider.thumb.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
            } catch (eSk) {}
          }
        }
        var sizeEl = byTestId('size-input');
        if (sizeEl) {
          try { sizeEl.focus(); } catch (eSf) {}
          setNativeValue(sizeEl, '0');
        }
        var tpEl = byTestId('tpsl-input-tp');
        var slEl = byTestId('tpsl-input-sl');
        if (tpEl) setNativeValue(tpEl, '');
        if (slEl) setNativeValue(slEl, '');
      } catch (e) {}
    }

    async function clickConfirmIfPresent() {
      var btns = doc.querySelectorAll('button, [role="button"]');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (isOurs(b) || !isVisible(b)) continue;
        var t = norm(b.innerText || b.textContent);
        if (t === 'Confirm' || t === 'Confirm Order' || t === 'Place Order') {
          b.click();
          return true;
        }
      }
      return false;
    }

    async function submitPrepared(side) {
      var btn = byTestId(side === 'long' ? 'submit-long' : 'submit-short');
      if (!btn || btn.disabled) return { ok: false, error: 'submit button missing or disabled' };
      btn.click();
      await sleepFn(700);
      // Some states show a confirmation dialog; click only a visible Confirm.
      await clickConfirmIfPresent();
      return { ok: true, clickedAt: Date.now() };
    }

    /* Close only our own open position (used when a protective stop/target bracket fails).
     * NEVER clicks Flatten All. */
    async function closeOwnPosition() {
      var clicked = false;
      var confirmed = false;
      var btns = doc.querySelectorAll('button, [role="button"]');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (isOurs(b) || !isVisible(b) || b.disabled) continue;
        var t = norm(b.innerText || b.textContent);
        if (/^(Close|Close Position|Market Close|Flat)$/i.test(t)) {
          b.click();
          clicked = true;
          await sleepFn(350);
          confirmed = await clickConfirmIfPresent();
          break;
        }
      }
      await sleepFn(500);
      var ind = getPositionIndicators();
      return { ok: clicked, clicked: clicked, confirmed: confirmed, flatNow: !ind.hasOpenPosition, indicators: ind };
    }

    /*
     * Trade management: move the take-profit trigger or tighten the stop-loss
     * through the Vest page's own position controls (TP/SL edit button/dialog
     * or an inline price input). Target moves never touch the stop. Stop edits
     * are accepted only when strictly tighter (never widen or remove the Vest
     * stop). It never clicks Flatten All or Close, never submits an order, and
     * makes no API call. Returns ok=true only when the page shows the new value
     * after saving; otherwise ok=false with the reason, so the caller keeps the
     * old target and old bracket.
     */
    function fieldMeta(el) {
      if (!el || !el.getAttribute) return '';
      return [
        el.getAttribute('data-testid'), el.getAttribute('name'), el.getAttribute('placeholder'),
        el.getAttribute('aria-label'), el.getAttribute('id'),
      ].filter(Boolean).join(' ').toLowerCase();
    }
    function rowHasSymbol(el) {
      if (!el) return false;
      var t = norm(el.innerText || el.textContent || '');
      return symbolRe.test(t) || (!IS_BTC && /NAS100/i.test(t));
    }
    function findPositionRowEl() {
      var els = doc.querySelectorAll('table tbody tr, tr, [role="row"]');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (isOurs(el) || !isVisible(el)) continue;
        var owner = el.closest ? el.closest('tr, [role="row"]') : null;
        if (owner && owner !== el) continue;
        if (rowHasSymbol(el) && /\b(close|buy|sell|long|short|market|limit|pnl|entry|size|margin)\b/i.test(norm(el.innerText || el.textContent || ''))) return el;
      }
      return null;
    }
    function findEditControl(scopeEl) {
      if (!scopeEl || !scopeEl.querySelectorAll) return null;
      var btns = scopeEl.querySelectorAll('button, [role="button"], a');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (isOurs(b) || !isVisible(b) || b.disabled) continue;
        var label = norm(b.innerText || b.textContent || '').toLowerCase();
        var aria = b.getAttribute ? String(b.getAttribute('aria-label') || b.getAttribute('title') || '') : '';
        var meta = (label + ' ' + aria).toLowerCase();
        if (/\b(flatten|close|panic)\b/.test(label)) continue;
        if (/(edit|modify|change|update|set|amend).*(tp|sl|tpsl|take.?profit|stop.?loss|target)|\btp\s*\/\s*sl\b|\btpsl\b|edit.*take.?profit|take.?profit.*edit/.test(meta)) return b;
      }
      return null;
    }
    function findTargetField(scopeEl, oldTarget) {
      if (!scopeEl || !scopeEl.querySelectorAll) return null;
      var inputs = scopeEl.querySelectorAll('input');
      var list = [];
      for (var i = 0; i < inputs.length; i++) {
        var el = inputs[i];
        if (isOurs(el) || !isVisible(el)) continue;
        list.push(el);
      }
      for (var a = 0; a < list.length; a++) {
        var meta = fieldMeta(list[a]);
        if (/(take.?profit|\btp\b|target)/.test(meta) && !/(stop.?loss|\bsl\b|stop)/.test(meta)) return list[a];
      }
      if (oldTarget > 0) {
        for (var b = 0; b < list.length; b++) {
          var v = parseMoney(list[b].value);
          if (v !== null && Math.abs(v - oldTarget) < 0.01) return list[b];
        }
      }
      return null;
    }
    function findStopField(scopeEl, oldStop) {
      if (!scopeEl || !scopeEl.querySelectorAll) return null;
      var inputs = scopeEl.querySelectorAll('input');
      var list = [];
      for (var i = 0; i < inputs.length; i++) {
        var el = inputs[i];
        if (isOurs(el) || !isVisible(el)) continue;
        list.push(el);
      }
      for (var a = 0; a < list.length; a++) {
        var meta = fieldMeta(list[a]);
        if (/(stop.?loss|\bsl\b|stop)/.test(meta) && !/(take.?profit|\btp\b|target)/.test(meta)) return list[a];
      }
      if (oldStop > 0) {
        for (var b = 0; b < list.length; b++) {
          var v = parseMoney(list[b].value);
          if (v !== null && Math.abs(v - oldStop) < 0.01) return list[b];
        }
      }
      return null;
    }
    function findSaveControl(scopeEl) {
      if (!scopeEl || !scopeEl.querySelectorAll) return null;
      var btns = scopeEl.querySelectorAll('button, [role="button"]');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (isOurs(b) || !isVisible(b) || b.disabled) continue;
        var t = norm(b.innerText || b.textContent || '').toLowerCase();
        var aria = b.getAttribute ? String(b.getAttribute('aria-label') || b.getAttribute('title') || '') : '';
        if (/^(save|save changes|update|apply|confirm|confirm order|ok|set)$/i.test(t) || /^(save|update|apply|confirm)/i.test(aria)) return b;
      }
      return null;
    }
    function tpslValueText(v) {
      var p = Math.pow(10, PRICE_DECIMALS);
      return (Math.round(Number(v) * p) / p).toFixed(PRICE_DECIMALS);
    }
    async function modifyPositionTpSl(opts) {
      var o = opts || {};
      var mode = (o.stop !== undefined && o.stop !== null) ? 'stop' : 'target';
      var newTarget = Number(o.target);
      var oldTarget = Number(o.oldTarget);
      var newStop = Number(o.stop);
      var oldStop = Number(o.oldStop);
      var side = o.side === 'short' ? 'short' : 'long';
      if (mode === 'stop') {
        if (o.target !== undefined && o.target !== null && Number(o.target) > 0) return { ok: false, available: false, error: 'edit one level at a time (target and stop not both)' };
        if (!(newStop > 0)) return { ok: false, available: false, error: 'new stop must be a positive number' };
        if (oldStop > 0 && (side === 'long' ? !(newStop > oldStop + 1e-9) : !(newStop < oldStop - 1e-9))) {
          return { ok: false, available: false, error: 'stop edit refused: would widen or remove the Vest stop (old stop kept)' };
        }
      } else {
        if (o.stop !== undefined && o.stop !== null) return { ok: false, available: false, error: 'stop edit missing a positive stop price' };
        if (!(newTarget > 0)) return { ok: false, available: false, error: 'new target must be a positive number' };
      }
      var rowEl = findPositionRowEl();
      if (!rowEl) return { ok: false, available: false, error: 'open ' + DISPLAY_SYMBOL + ' position row not found on the page' };
      var oldLevel = mode === 'stop' ? oldStop : oldTarget;
      var findField = mode === 'stop' ? findStopField : findTargetField;
      var fieldLabel = mode === 'stop' ? 'stop-loss' : 'take-profit';
      var noun = mode === 'stop' ? 'stop' : 'target';
      var inlineField = findField(rowEl, oldLevel);
      var editBtn = inlineField ? null : findEditControl(rowEl);
      if (!inlineField && !editBtn) return { ok: false, available: false, error: 'no TP/SL edit control found on the position row (' + noun + ' not changed)' };
      var scopeEl = rowEl;
      if (editBtn) {
        firePointerClick(editBtn);
        await sleepFn(450);
        var dialogs = doc.querySelectorAll('[role="dialog"], [data-state="open"], form');
        var field = null;
        for (var d = 0; d < dialogs.length && !field; d++) {
          var dl = dialogs[d];
          if (isOurs(dl) || !isVisible(dl)) continue;
          field = findField(dl, oldLevel);
          if (field) scopeEl = dl;
        }
        if (!field) field = findField(doc, oldLevel);
        if (!field) return { ok: false, available: false, error: 'TP/SL edit opened but no ' + fieldLabel + ' input was found (' + noun + ' not changed)' };
        inlineField = field;
      }
      var newLevel = mode === 'stop' ? newStop : newTarget;
      setNativeValue(inlineField, tpslValueText(newLevel));
      await sleepFn(200);
      var saveBtn = findSaveControl(scopeEl) || findSaveControl(doc);
      if (saveBtn) firePointerClick(saveBtn);
      else {
        try { inlineField.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); } catch (eK) {}
      }
      await sleepFn(600);
      var readBack = parseMoney(inlineField.value);
      // Confirmation must come from the position row itself after the save
      // (not from the input we just typed into). If the row still shows the
      // old value, report failure so the caller keeps the old level.
      var rowAfter = findPositionRowEl();
      var rowText = rowAfter ? norm(rowAfter.innerText || rowAfter.textContent || '') : '';
      var levelTxt = tpslValueText(newLevel).replace(/\.00$/, '');
      var verified = rowText.indexOf(tpslValueText(newLevel)) >= 0 || new RegExp('(^|[^0-9.])' + levelTxt.replace('.', '\\.') + '([^0-9]|$)').test(rowText);
      if (!verified) return { ok: false, available: false, error: 'TP/SL ' + noun + ' change not confirmed on the page after save; old ' + noun + ' kept', read_back: readBack };
      if (mode === 'stop') {
        return { ok: true, applied: true, available: true, stop: newStop, old_stop: oldStop > 0 ? oldStop : null, target_unchanged: true, method: 'vest_page_ui' };
      }
      return { ok: true, applied: true, available: true, target: newTarget, old_target: oldTarget > 0 ? oldTarget : null, stop_unchanged: true, method: 'vest_page_ui' };
    }

    async function flattenAll() {
      var clicked = false;
      var confirmed = false;
      var btns = doc.querySelectorAll('button, [role="button"]');
      var target = null;
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (isOurs(b) || !isVisible(b) || b.disabled) continue;
        if (norm(b.innerText || b.textContent) === 'Flatten All') {
          target = b;
          break;
        }
      }
      if (target) {
        target.click();
        clicked = true;
        await sleepFn(350);
        confirmed = await clickConfirmIfPresent();
      } else {
        // Fallback: visible Close Position / Close buttons in the positions table.
        for (var j = 0; j < btns.length; j++) {
          var b2 = btns[j];
          if (isOurs(b2) || !isVisible(b2) || b2.disabled) continue;
          var t2 = norm(b2.innerText || b2.textContent);
          if (/^(Close|Close Position|Market Close|Flat)$/i.test(t2)) {
            b2.click();
            clicked = true;
            await sleepFn(300);
            confirmed = await clickConfirmIfPresent();
            break;
          }
        }
      }
      await sleepFn(400);
      var ind = getPositionIndicators();
      return { ok: clicked, clicked: clicked, confirmed: confirmed, flatNow: !ind.hasOpenPosition, indicators: ind };
    }

    async function clickAccountTab(tab) {
      var map = {
        positions: 'account-tab-active-positions',
        trade_history: 'account-tab-trade-history',
        order_history: 'account-tab-order-history',
        positions_history: 'account-tab-positions-history',
        orders: 'account-tab-open-orders',
      };
      var labels = {
        positions: /^Positions$/i,
        trade_history: /^Trade History$/i,
        order_history: /^Order History$/i,
        positions_history: /^Positions History$/i,
        orders: /^Open Orders$/i,
      };
      var el = byTestId(map[tab] || tab);
      if (!el && doc && doc.querySelector) {
        // Radix Tabs trigger ids look like "_r_33_-trade-history".
        var idSuffix = { trade_history: '-trade-history', order_history: '-order-history', positions_history: '-positions-history', orders: '-open-orders', positions: '-positions' };
        if (idSuffix[tab]) el = doc.querySelector('[id$="' + idSuffix[tab] + '"], [aria-controls*="' + idSuffix[tab].slice(1) + '"]');
      }
      if (!el) {
        // The Vest account table tabs are role=tab items without data-testid.
        // Fall back to the visible tab label so readback can open the table.
        var want = labels[tab];
        if (want && doc && doc.querySelectorAll) {
          var cands = doc.querySelectorAll('[role="tab"], button, [role="button"]');
          for (var i = 0; i < cands.length; i++) {
            var c = cands[i];
            if (isOurs(c) || !isVisible(c)) continue;
            var txt = norm(c.innerText || c.textContent || c.getAttribute('aria-label') || '');
            if (want.test(txt)) { el = c; break; }
          }
        }
      }
      if (!el) return false;
      // Radix Tabs activate on pointer/mouse down, not on synthetic click alone.
      try { el.scrollIntoView({ block: 'nearest' }); } catch (e0) {}
      try { el.focus({ preventScroll: true }); } catch (e1) {}
      try {
        el.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
        el.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, buttons: 1, view: win }));
        el.dispatchEvent(new win.PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
        el.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0, view: win }));
      } catch (e2) {}
      try { el.click(); } catch (e3) {}
      await sleepFn(500);
      return true;
    }

    // Read visible account-tab table rows. Works for a real <table> and for
    // the page's virtual grid (role=row / role=cell).
    function readTableRowsDom() {
      var out = [];
      var seen = [];
      var els = doc.querySelectorAll('table tbody tr, tr, [role="row"]');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (seen.indexOf(el) >= 0) continue;
        seen.push(el);
        var owner = el.closest ? el.closest('tr, [role="row"]') : null;
        if (owner && owner !== el) continue;
        if (isOurs(el) || !isVisible(el)) continue;
        var cells = [];
        var tds = el.querySelectorAll('td, th, [role="cell"], [role="gridcell"]');
        for (var c = 0; c < tds.length; c++) {
          var ct = norm(tds[c].innerText || tds[c].textContent);
          if (ct) cells.push(ct);
        }
        var t = norm(el.innerText || el.textContent);
        if (!t || !cells.length) continue;
        if (/no open (orders|positions)|no data/i.test(t) && cells.length <= 2) continue;
        out.push({ text: t, cells: cells, el: el });
      }
      return out;
    }

    function readTradeHistoryDom() {
      var rows = [];
      var all = readTableRowsDom();
      for (var i = 0; i < all.length; i++) {
        var t = all[i].text;
        if (!symbolRe.test(t)) continue;
        // Rows normally have no account label (the tab shows the selected
        // account only). Exclude a row only when it names another account.
        if (/Account\s+\d+/i.test(t) && t.indexOf('Account ' + ACCOUNT_NUMBER) < 0) continue;
        rows.push(all[i]);
      }
      return rows;
    }

    // Open Orders tab rows (empty array when there are no open orders).
    function readOpenOrdersDom() {
      return readTableRowsDom();
    }

    return {
      instrument: { id: IS_BTC ? 'btc' : 'ndx', data_symbol: DATA_SYMBOL, display_symbol: DISPLAY_SYMBOL, tick_size: TICK, price_decimals: PRICE_DECIMALS, taker_fee_rate: TAKER_FEE, leverage: LEVERAGE, contract_size: CONTRACT_SIZE, point_value_per_lot: POINT_VALUE },
      norm: norm,
      parseMoney: parseMoney,
      isVisible: isVisible,
      byTestId: byTestId,
      getAccountText: getAccountText,
      getSelectedAccountNumber: getSelectedAccountNumber,
      selectAccount: selectAccount,
      isAccount42Selected: isTargetAccountSelected,
      isTargetAccountSelected: isTargetAccountSelected,
      isTicketReady: isTicketReady,
      readPreview: readPreview,
      readSizeSliderInfo: readSizeSliderInfo,
      getPositionIndicators: getPositionIndicators,
      getAccountEquityFromDom: getAccountEquityFromDom,
      prepareTicket: prepareTicket,
      tpslLevels: ticketTpslLevels,
      resetTicket: resetTicket,
      submitPrepared: submitPrepared,
      closeOwnPosition: closeOwnPosition,
      modifyPositionTpSl: modifyPositionTpSl,
      flattenAll: flattenAll,
      clickAccountTab: clickAccountTab,
      readTradeHistoryDom: readTradeHistoryDom,
      readOpenOrdersDom: readOpenOrdersDom,
      sleep: sleepFn,
    };
  }

  return { create: createExecutor, ticketTpslLevels: ticketTpslLevels, roundUpTick: roundUpTick, roundDownTick: roundDownTick };
});
