/*
 * Vest bot navigation guard (2026-12-28).
 *
 * The bot follows the session branch by switching the Vest tab between
 * /trade/NAS100-PERP and /trade/BTC-PERP. That page switch is still needed
 * because the executor fills the Vest ticket of the market shown on the page
 * (no API order path), and the page WebSocket quote is for that market too.
 *
 * The switch is the bot's OWN navigation. This module tells the leave-guard
 * to ignore exactly that navigation: no tab_closed stop, no "Leave site?"
 * prompt, armed routes stay armed on the server. Any other unload (real tab
 * close, manual reload, address change, window close) keeps the full
 * protection: when armed or in a trade it sends the tab_closed stop and asks
 * Chrome to confirm. A truly disarmed, flat bot has no guard (unchanged).
 *
 * Pure state machine with no DOM access, shared by content.js and the tests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VestBotNavGuard = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULT_DELAY_MS = 20000;
  var DEFAULT_SELF_NAV_TTL_MS = 15000;
  var LEAVE_PROMPT = 'Vest bot is armed or has an open position. Closing the tab disarms live trading (no flatten); the Vest stop/target bracket stays in place.';

  function normPath(p) {
    var s = String(p == null ? '' : p).trim().replace(/[?#].*$/, '');
    if (s.length > 1) s = s.replace(/\/+$/, '');
    return s;
  }

  /*
   * Branch follow (auto-route) state machine.
   * step(currentPath, wantPath, busy):
   *   - returns { navigate: false } while the tab is on the right page, while
   *     busy (open bot trade / execution in flight), or during the delay;
   *   - after delayMs on the wrong page it returns { navigate: true, from, to }
   *     ONCE and marks that navigation as the bot's own (self-nav).
   * isSelfNavUnload(currentPath): true only while that marker is fresh and the
   *   current page is the marker's "from" page. The marker expires after
   *   selfNavTtlMs if the page did not unload (for example a stalled
   *   navigation), so a later real close is guarded again.
   */
  function create(opts) {
    opts = opts || {};
    var delayMs = Number(opts.delayMs) > 0 ? Number(opts.delayMs) : DEFAULT_DELAY_MS;
    var ttlMs = Number(opts.selfNavTtlMs) > 0 ? Number(opts.selfNavTtlMs) : DEFAULT_SELF_NAV_TTL_MS;
    var now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
    var waitFor = null;
    var waitSince = 0;
    var doneFor = null;
    var selfNav = null;

    function expire() {
      if (selfNav && now() - selfNav.at > ttlMs) selfNav = null;
    }

    function step(curPath, wantPath, busy) {
      expire();
      var cur = normPath(curPath);
      var want = normPath(wantPath);
      if (!want || cur === want) {
        waitFor = null;
        waitSince = 0;
        doneFor = null;
        return { navigate: false, from: cur, to: want };
      }
      if (busy === true) {
        // Never move the tab with an open bot trade or an execution in flight.
        waitFor = null;
        waitSince = 0;
        return { navigate: false, from: cur, to: want };
      }
      if (doneFor === want) return { navigate: false, from: cur, to: want };
      var t = now();
      if (waitFor !== want) {
        waitFor = want;
        waitSince = t;
        return { navigate: false, from: cur, to: want };
      }
      if (t - waitSince < delayMs) return { navigate: false, from: cur, to: want };
      doneFor = want;
      selfNav = { from: cur, to: want, at: t };
      return { navigate: true, from: cur, to: want };
    }

    function isSelfNavUnload(curPath) {
      expire();
      if (!selfNav) return false;
      if (selfNav.to === selfNav.from) return false;
      return normPath(curPath) === selfNav.from;
    }

    function endSelfNav() {
      selfNav = null;
    }

    function pending() {
      expire();
      return selfNav ? { from: selfNav.from, to: selfNav.to, at: selfNav.at } : null;
    }

    return {
      step: step,
      isSelfNavUnload: isSelfNavUnload,
      endSelfNav: endSelfNav,
      expire: expire,
      pending: pending,
      delayMs: delayMs,
      selfNavTtlMs: ttlMs,
    };
  }

  /*
   * Leave-guard (beforeunload / pagehide) built on a nav guard.
   * opts.isOpen(): true when armed or a bot trade/position is open (the same
   *   predicate the panel always used).
   * opts.onGuardedUnload(phase): sends the tab_closed stop (content.js
   *   tabClosingFlattenStop) and disarms only the local panel state.
   * Returns { beforeUnload(ev, curPath), pageHide(curPath) } with a small
   * result object so the tests can assert what the browser hooks did.
   */
  function createLeaveGuard(nav, opts) {
    opts = opts || {};
    var isOpen = typeof opts.isOpen === 'function' ? opts.isOpen : function () { return false; };
    var onGuardedUnload = typeof opts.onGuardedUnload === 'function' ? opts.onGuardedUnload : function () {};

    function beforeUnload(ev, curPath) {
      if (nav.isSelfNavUnload(curPath)) {
        // The bot's own branch switch: no stop, no "Leave site?" prompt.
        return { self_nav: true, stopped: false, prompt: false };
      }
      if (!isOpen()) return { self_nav: false, stopped: false, prompt: false };
      try { onGuardedUnload('beforeunload'); } catch (e) {}
      if (ev) {
        try { ev.preventDefault(); } catch (e2) {}
        try { ev.returnValue = LEAVE_PROMPT; } catch (e3) {}
      }
      return { self_nav: false, stopped: true, prompt: true };
    }

    function pageHide(curPath) {
      if (nav.isSelfNavUnload(curPath)) {
        nav.endSelfNav();
        return { self_nav: true, stopped: false };
      }
      if (!isOpen()) return { self_nav: false, stopped: false };
      try { onGuardedUnload('pagehide'); } catch (e) {}
      return { self_nav: false, stopped: true };
    }

    return { beforeUnload: beforeUnload, pageHide: pageHide };
  }

  return {
    create: create,
    createLeaveGuard: createLeaveGuard,
    normPath: normPath,
    LEAVE_PROMPT: LEAVE_PROMPT,
    DEFAULT_DELAY_MS: DEFAULT_DELAY_MS,
    DEFAULT_SELF_NAV_TTL_MS: DEFAULT_SELF_NAV_TTL_MS,
  };
});
