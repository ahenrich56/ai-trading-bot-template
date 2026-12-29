/*
 * Trade management tests (2026-12-23): the bot manages an open 5m trade.
 * A. Pure rules (lib/manage.mjs): invalid-setup exit (setup level failed /
 *    bias turned against), target move farther to the next real level (and the
 *    realism block), trailing take-profit behind structure (only after +1R AND
 *    5m trend agrees, ratchet only). Every decision has a stated cause.
 * B. Paper application: managed exit closes the paper call with outcome, R,
 *    result.managed, managed_exit and history; target/trail updates keep the
 *    stop unchanged; history carries saw + changed + reason.
 * C. Executor: modifyPositionTpSl moves ONLY the take-profit on the Vest page
 *    (never the stop, never Close/Flatten), and returns ok only on read-back.
 * D. Content script: manage request close / set_target, trailing exit level
 *    watch, and the management exit reason in the close record.
 * E. Server: on the 5m cycle the open Account A trade gets a close request
 *    (setup level failed) and the open paper take is closed by management;
 *    manage_result applies a set_target only on ok=true, keeps the old target
 *    on failure; the journal/executions records carry saw, change and reason.
 * Run: node tests/trade-manage.test.cjs
 */
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.mjs');
const RULES = path.join(ROOT, 'knowledge', 'rules.EXAMPLE.md');
const Risk = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'risk.js'));
const Engine = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'engine.js'));
const Executor = require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'executor.js'));
const ACCTA_ID = '00000000-0000-4000-8000-000000001001';
const BAR5 = 5 * 60000;
// Fixed clock: Thu 2026-12-17 13:32 ET, NDX market open -> NDX branch.
const FIXED_NOW = Date.parse('2026-12-17T18:32:10Z');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mkBars5(closes, opts) {
  const o = opts || {};
  const n = closes.length;
  const lastT = Math.floor(Date.now() / BAR5) * BAR5 - BAR5;
  return closes.map((c, i) => {
    const t = lastT - (n - 1 - i) * BAR5;
    const prev = i ? closes[i - 1] : c;
    const open = o.opens ? o.opens[i] : prev;
    const hi = o.highs ? o.highs[i] : Math.max(open, c) + 1;
    const lo = o.lows ? o.lows[i] : Math.min(open, c) - 1;
    return { t, o: open, h: hi, l: lo, c };
  });
}
function lastBarT() {
  return Math.floor(Date.now() / BAR5) * BAR5 - BAR5;
}

/* ---------------------------------------------------------------------------
 * A. Pure management rules
 * ------------------------------------------------------------------------- */
async function ruleTests() {
  const M = await import('file://' + path.join(ROOT, 'lib', 'manage.mjs').replace(/\\/g, '/'));
  let n = 0;
  const assertCause = (d) => {
    for (const ch of d.changes) {
      assert.ok(ch.reason_code && String(ch.reason_code).length > 0, 'change has a reason_code: ' + JSON.stringify(ch));
      assert.ok(ch.reason && String(ch.reason).length > 20, 'change has a stated reason: ' + JSON.stringify(ch));
      assert.ok(ch.saw && Number.isFinite(ch.saw.price) && Number.isFinite(ch.saw.atr), 'change carries what it saw');
    }
  };

  // 1) Invalid setup: last closed 5m bar closed back through the setup level.
  const levelFail = M.evaluateTradeManagement({
    side: 'long', entry: 27620, stop: 27570, target: 27770, setupLevel: 27625, setupType: 'round_100',
    bars5: mkBars5([27620, 27620, 27620, 27620, 27620, 27620, 27620, 27620, 27620, 27620, 27620, 27620, 27620, 27610], { opens: new Array(13).fill(27620).concat([27615]) }),
    price: 27610, atr: 20, openedAtMs: lastBarT() - BAR5,
  });
  assert.equal(levelFail.action, 'exit', 'setup level failed -> exit');
  assert.equal(levelFail.reason_code, 'setup_level_failed');
  assert.equal(levelFail.changes.length, 1, 'exit is the only change');
  assert.equal(levelFail.changes[0].exit_price, 27610);
  assert.equal(levelFail.saw.setup_level, 27625);
  assert.equal(levelFail.saw.last_closed_bar.c, 27610);
  assertCause(levelFail);
  n++;

  // Setup level held -> no exit.
  const held = M.evaluateTradeManagement({
    side: 'long', entry: 27620, stop: 27570, target: 27770, setupLevel: 27625,
    bars5: mkBars5(new Array(14).fill(27630)), price: 27630, atr: 20, openedAtMs: lastBarT() - BAR5,
  });
  assert.notEqual(held.action, 'exit', 'setup level held -> no exit');
  assert.equal(held.reason_code, 'no_change');
  n++;

  // Bar that closed before the trade opened cannot fail the setup.
  const beforeOpen = M.evaluateTradeManagement({
    side: 'long', entry: 27620, stop: 27570, target: 27770, setupLevel: 27625,
    bars5: mkBars5(new Array(14).fill(27610)), price: 27610, atr: 20, openedAtMs: lastBarT() + BAR5,
  });
  assert.notEqual(beforeOpen.action, 'exit', 'bar closed before entry -> no exit');
  n++;

  // 2) Bias turned against + last closed bar in loss -> exit.
  const desc = [27900, 27870, 27840, 27820, 27800, 27780, 27760, 27740, 27720, 27700, 27680, 27660, 27640, 27590];
  const bias = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27750, setupLevel: 27000,
    bars5: mkBars5(desc, { opens: desc.map((c, i) => (i ? desc[i - 1] : c)) }), price: 27590, atr: 20, openedAtMs: lastBarT() - BAR5,
  });
  assert.equal(bias.action, 'exit', 'bias turned against while in loss -> exit');
  assert.equal(bias.reason_code, 'bias_turned_against');
  assert.equal(bias.saw.trend_5m, 'down');
  assertCause(bias);
  n++;

  // Trend down but the trade is not in loss -> no bias exit.
  const descWin = [28400, 28350, 28300, 28250, 28200, 28150, 28100, 28050, 28000, 27950, 27900, 27850, 27800, 27650];
  const noBias = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27900, setupLevel: 27000,
    bars5: mkBars5(descWin), price: 27650, atr: 20, openedAtMs: lastBarT() - BAR5,
  });
  assert.notEqual(noBias.action, 'exit', 'trend against but not in loss -> no bias exit');
  n++;

  // 3) Target move farther: near target, trend agrees, last bar closed in favor,
  // next round-100 level is realistic -> move_target.
  const rise = [27500, 27520, 27540, 27560, 27580, 27600, 27620, 27640, 27660, 27680, 27700, 27720, 27740, 27745];
  const ext = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27750, originalTarget: 27750, setupLevel: 27000,
    bars5: mkBars5(rise, { opens: rise.map((c, i) => (i === rise.length - 1 ? 27730 : (i ? rise[i - 1] : c))) }),
    price: 27745, atr: 30, openedAtMs: lastBarT() - BAR5,
  });
  assert.equal(ext.action, 'move_target', 'near target + supports more -> move target');
  assert.equal(ext.reason_code, 'target_next_level');
  const extCh = ext.changes.find((c) => c.action === 'move_target');
  assert.ok(extCh, 'move_target change present');
  assert.equal(extCh.new_target, 27800, 'target moves to the next round-100 level');
  assert.equal(extCh.previous_target, 27750);
  assert.equal(ext.saw.stop, 27550, 'stop is never changed');
  assert.match(extCh.reason, /next real round-100 level is 27800/);
  assertCause(ext);
  n++;

  // Unrealistic next level (too far vs original target distance) -> no move.
  const blocked = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27640, originalTarget: 27640, setupLevel: 27000,
    bars5: mkBars5(rise, { opens: rise.map((c, i) => (i === rise.length - 1 ? 27730 : (i ? rise[i - 1] : c))) }),
    price: 27638, atr: 30, openedAtMs: lastBarT() - BAR5,
  });
  assert.notEqual(blocked.action, 'move_target', 'next level too far -> target not moved');
  assert.ok(!blocked.changes.some((c) => c.action === 'move_target'));
  assert.match(blocked.reason, /not realistic/, 'hold reason says why the target was not moved: ' + blocked.reason);
  n++;

  // Market does not support more (trend against) -> no move even near target.
  const noSupport = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27750, originalTarget: 27750, setupLevel: 27000,
    bars5: mkBars5(rise), price: 27745, atr: 30, trend5m: 'down', openedAtMs: lastBarT() - BAR5,
  });
  assert.notEqual(noSupport.action, 'move_target', 'trend against -> no target move');
  n++;

  // Last bar closed against the trade -> no move.
  const noFavor = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27750, originalTarget: 27750, setupLevel: 27000,
    bars5: mkBars5(rise, { opens: rise.map((c, i) => (i === rise.length - 1 ? 27749 : (i ? rise[i - 1] : c))) }),
    price: 27745, atr: 30, openedAtMs: lastBarT() - BAR5,
  });
  assert.notEqual(noFavor.action, 'move_target', 'bar closed red at the target -> no move');
  n++;

  // Short side: target moves DOWN to the next round-100 level.
  const fall = [27900, 27880, 27860, 27840, 27820, 27800, 27780, 27760, 27740, 27720, 27700, 27680, 27660, 27655];
  const extShort = M.evaluateTradeManagement({
    side: 'short', entry: 27800, stop: 27850, target: 27650, originalTarget: 27650, setupLevel: 28500,
    bars5: mkBars5(fall, { opens: fall.map((c, i) => (i === fall.length - 1 ? 27670 : (i ? fall[i - 1] : c))) }),
    price: 27655, atr: 30, openedAtMs: lastBarT() - BAR5,
  });
  assert.equal(extShort.action, 'move_target', 'short target moves farther down');
  assert.equal(extShort.changes[0].new_target, 27600);
  assert.equal(extShort.saw.stop, 27850);
  n++;

  // 4) Trailing take-profit behind structure: only after +1R AND trend agrees.
  // Last 3 closed bars lows: 27630, 27640, 27650; ATR 30 -> buffer 3 ->
  // structure 27630 - 3 = 27627 (already on the 0.25 tick).
  const trailLows = new Array(14).fill(null).map((_, i) => (i === 11 ? 27630 : i === 12 ? 27640 : i === 13 ? 27650 : 27560 - (13 - i) * 5));
  const trailBars = mkBars5(rise, { lows: trailLows, opens: rise.map((c, i) => (i ? rise[i - 1] : c)) });
  const trail = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27850, originalTarget: 27850, setupLevel: 27000,
    bars5: trailBars, price: 27670, atr: 30, openedAtMs: lastBarT() - BAR5,
  });
  assert.equal(trail.action, 'trail_target', 'after +1R with trend agreeing -> trail');
  assert.equal(trail.reason_code, 'trail_profit_lock');
  const trailCh = trail.changes.find((c) => c.action === 'trail_target');
  assert.ok(trailCh, 'trail_target change present');
  assert.equal(trailCh.new_exit_level, 27627, 'trail sits behind the last 3-bar structure minus 0.1xATR');
  assert.equal(trailCh.previous_exit_level, null);
  assert.equal(trail.saw.stop, 27550, 'stop unchanged by trailing');
  assert.equal(trail.saw.profit_r, 1.4);
  assertCause(trail);
  n++;

  // Below +1R: no trail.
  const belowArm = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27850, originalTarget: 27850, setupLevel: 27000,
    bars5: trailBars, price: 27630, atr: 30, openedAtMs: lastBarT() - BAR5,
  });
  assert.notEqual(belowArm.action, 'trail_target', 'below +1R -> no trailing');
  assert.ok(!belowArm.changes.some((c) => c.action === 'trail_target'));
  n++;

  // Trend disagrees: no trail even at +1.4R.
  const trailNoTrend = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27850, originalTarget: 27850, setupLevel: 27000,
    bars5: trailBars, price: 27670, atr: 30, trend5m: 'flat', openedAtMs: lastBarT() - BAR5,
  });
  assert.notEqual(trailNoTrend.action, 'trail_target', 'trend not agreeing -> no trailing');
  n++;

  // Ratchet: same structure and same previous trail level -> no move; a better
  // structure moves the trail up by at least one 0.25 tick.
  const trailSame = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27850, originalTarget: 27850, setupLevel: 27000,
    bars5: trailBars, price: 27670, atr: 30, openedAtMs: lastBarT() - BAR5, trailExitLevel: 27627,
  });
  assert.ok(!trailSame.changes.some((c) => c.action === 'trail_target'), 'trail never moves back or repeats');
  const trailLows2 = trailLows.slice();
  trailLows2[11] = 27645; trailLows2[12] = 27650; trailLows2[13] = 27655;
  const trailUp = M.evaluateTradeManagement({
    side: 'long', entry: 27600, stop: 27550, target: 27850, originalTarget: 27850, setupLevel: 27000,
    bars5: mkBars5(rise, { lows: trailLows2, opens: rise.map((c, i) => (i ? rise[i - 1] : c)) }),
    price: 27670, atr: 30, openedAtMs: lastBarT() - BAR5, trailExitLevel: 27627,
  });
  const upCh = trailUp.changes.find((c) => c.action === 'trail_target');
  assert.ok(upCh, 'higher structure ratchets the trail up: ' + trailUp.reason);
  assert.ok(upCh.new_exit_level > 27627, 'trail moves only in the trade direction');
  assert.equal(upCh.previous_exit_level, 27627);
  n++;

  // 5) Not enough data / never exits without cause.
  const noData = M.evaluateTradeManagement({ side: 'long', entry: 27600, stop: 27550, target: 27750 });
  assert.equal(noData.action, 'hold');
  assert.equal(noData.changes.length, 0);
  assert.match(noData.reason, /not enough data/);
  n++;

  // 6) Evidence helper counts managed vs baseline trades.
  const ev = M.managementEvidence([
    { loop: '5m_eval', paper_action: 'take', score_status: 'scored', outcome: 'loss', r_multiple: -0.2, managed_exit: { reason_code: 'setup_level_failed' }, manage: { history: [{ action: 'trail_target', result: 'applied' }] } },
    { loop: '5m_eval', paper_action: 'take', score_status: 'scored', outcome: 'win', r_multiple: 1.5 },
  ]);
  assert.equal(ev.managed_exits.setup_level_failed.calls, 1);
  assert.equal(ev.managed_exits.setup_level_failed.net_r, -0.2);
  assert.equal(ev.baseline_closed.calls, 1);
  assert.equal(ev.baseline_closed.net_r, 1.5);
  assert.equal(ev.trail_moves_applied, 1);
  n++;

  return n;
}

/* ---------------------------------------------------------------------------
 * B. Paper call application
 * ------------------------------------------------------------------------- */
async function paperApplyTests() {
  const M = await import('file://' + path.join(ROOT, 'lib', 'manage.mjs').replace(/\\/g, '/'));
  let n = 0;
  const baseCall = () => ({
    paper_id: 'paper-seed', alert_id: 'eval-5m-seed', loop: '5m_eval', strategy_name: '5m_engine',
    mode: 'paper', paper_action: 'take', decision_action: 'take', side: 'long',
    entry: 27620, stop: 27570, target: 27770, paper_lot: 0.1, risk_usd: 5, planned_r: 3,
    alert: { level_type: 'round_100', level_price: 27625, level_label: 'Round 100 (27600) touch, closed above' },
    decision_at_ms: Date.now() - 30 * 60000, expires_at_ms: Date.now() + 24 * 3600 * 1000,
    score_status: 'pending', outcome: null, r_multiple: null,
    snapshot: { market_context: { trend_5m: 'up', volatility: 'normal' } },
  });
  const exitDecision = {
    version: M.MANAGE_VERSION, action: 'exit', reason_code: 'setup_level_failed',
    reason: 'setup level failed: last closed 5m bar closed at 27610, below the setup level 27625',
    saw: { price: 27610, last_closed_bar_time: new Date(lastBarT()).toISOString(), trend_5m: 'down', atr: 20, entry: 27620, stop: 27570, target: 27770 },
    changes: [{ action: 'exit', reason_code: 'setup_level_failed', reason: 'setup level failed: last closed 5m bar closed at 27610, below the setup level 27625', exit_price: 27610, saw: { price: 27610, atr: 20 } }],
  };
  // Managed exit closes the paper call with outcome, R, managed flag and history.
  const r1 = M.applyManagementToPaperCall(baseCall(), exitDecision, Date.now());
  assert.equal(r1.changed, true);
  assert.equal(r1.write, true);
  const c1 = r1.call;
  assert.equal(c1.score_status, 'scored', 'managed exit closes the paper call');
  assert.equal(c1.outcome, 'loss');
  assert.equal(c1.r_multiple, -0.2, 'R = (27610 - 27620) / 50 pts stop distance');
  assert.equal(c1.result.managed, true);
  assert.equal(c1.result.exit_reason, 'manage_setup_level_failed');
  assert.equal(c1.result.exit_price, 27610);
  assert.equal(c1.managed_exit.reason_code, 'setup_level_failed');
  assert.equal(c1.stop, 27570, 'stop unchanged');
  assert.equal(c1.manage.setup_level, 27625);
  assert.equal(c1.manage.history.length, 1);
  assert.equal(c1.manage.history[0].action, 'exit');
  assert.equal(c1.manage.history[0].scope, 'paper');
  assert.ok(c1.manage.history[0].saw && c1.manage.history[0].reason);
  assert.equal(c1.manage.last_check.action, 'exit');
  assert.ok(c1.review && c1.review.failure_tag, 'auto-review added for the managed trade');
  assert.equal(r1.logs.length, 1);
  n++;

  // Target move farther on paper.
  const moveDecision = {
    version: M.MANAGE_VERSION, action: 'move_target', reason_code: 'target_next_level',
    reason: 'price 27745 is 5 pts from target 27750; next real round-100 level is 27800',
    saw: { price: 27745, trend_5m: 'up', atr: 30, entry: 27620, stop: 27570, target: 27770 },
    changes: [{ action: 'move_target', reason_code: 'target_next_level', reason: 'next real round-100 level 27800 is realistic', new_target: 27800, previous_target: 27770, saw: { price: 27745, atr: 30 } }],
  };
  const r2 = M.applyManagementToPaperCall(baseCall(), moveDecision, Date.now());
  assert.equal(r2.changed, true);
  assert.equal(r2.call.target, 27800, 'paper target moved to the next real level');
  assert.equal(r2.call.stop, 27570, 'stop unchanged');
  assert.equal(r2.call.score_status, 'pending', 'trade stays open after a target move');
  assert.equal(r2.call.manage.extensions, 1);
  assert.equal(r2.call.manage.target_source, 'managed_extend');
  assert.equal(r2.call.manage.history[0].action, 'move_target');
  assert.equal(r2.call.manage.history[0].changed.target_before, 27770);
  assert.equal(r2.call.manage.history[0].changed.target_after, 27800);
  assert.equal(r2.call.manage.history[0].changed.stop_unchanged, 27570);
  n++;

  // Trail on paper (exit level behind structure, stop untouched).
  const trailDecision = {
    version: M.MANAGE_VERSION, action: 'trail_target', reason_code: 'trail_profit_lock',
    reason: 'price 27670 is 1.4R in favor; structure low 27630 + buffer -> exit 27627',
    saw: { price: 27670, trend_5m: 'up', atr: 30, entry: 27620, stop: 27570, target: 27770, profit_r: 1 },
    changes: [{ action: 'trail_target', reason_code: 'trail_profit_lock', reason: 'trailing exit 27627 locks profit behind structure', new_exit_level: 27627, previous_exit_level: null, saw: { price: 27670, atr: 30 } }],
  };
  const r3 = M.applyManagementToPaperCall(baseCall(), trailDecision, Date.now());
  assert.equal(r3.changed, true);
  assert.equal(r3.call.manage.trail_exit_level, 27627);
  assert.equal(r3.call.stop, 27570, 'stop unchanged by trailing');
  assert.equal(r3.call.target, 27770, 'target unchanged by trailing');
  assert.equal(r3.call.score_status, 'pending');
  assert.equal(r3.call.manage.history[0].action, 'trail_target');
  n++;

  // Hold: the first check writes the manage block + last_check; an identical
  // hold does not write again (ledger stays small).
  const holdDecision = {
    version: M.MANAGE_VERSION, action: 'hold', reason_code: 'no_change',
    reason: 'no management action: setup level held, 0.2R',
    saw: { price: 27630, trend_5m: 'flat', atr: 20, entry: 27620, stop: 27570, target: 27770 },
    changes: [],
  };
  const h1 = M.applyManagementToPaperCall(baseCall(), holdDecision, Date.now());
  assert.equal(h1.changed, false);
  assert.equal(h1.write, true, 'first management check stores the manage block');
  assert.equal(h1.call.manage.last_check.action, 'hold');
  assert.equal(h1.call.stop, 27570);
  const h2 = M.applyManagementToPaperCall(h1.call, holdDecision, Date.now());
  assert.equal(h2.changed, false);
  assert.equal(h2.write, false, 'same hold does not rewrite the ledger');
  n++;

  return n;
}

/* ---------------------------------------------------------------------------
 * C. Executor modifyPositionTpSl with a fake Vest DOM
 * ------------------------------------------------------------------------- */
function makeEl(props) {
  const e = Object.assign({
    tagName: 'DIV', innerText: '', textContent: '', disabled: false, parentElement: null,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
    closest: () => null,
    focus() {}, scrollIntoView() {}, dispatchEvent() {}, click() {},
    querySelectorAll: () => [],
  }, props || {});
  let val = props && props.value !== undefined ? String(props.value) : '';
  Object.defineProperty(e, 'value', { get() { return val; }, set(v) { val = String(v); }, configurable: true });
  return e;
}

function makeVestDoc(ctl) {
  const tpField = makeEl({ tagName: 'INPUT', testid: 'edit-take-profit-input', value: '27770.00' });
  tpField.getAttribute = (n) => (n === 'data-testid' ? 'edit-take-profit-input' : null);
  const slField = makeEl({ tagName: 'INPUT', testid: 'edit-stop-loss-input', value: '27570.00' });
  slField.getAttribute = (n) => (n === 'data-testid' ? 'edit-stop-loss-input' : null);
  const saveBtn = makeEl({ tagName: 'BUTTON', innerText: 'Save' });
  saveBtn.click = () => { ctl.saved = { tp: tpField.value, sl: slField.value }; ctl.savedCount++; if (ctl.saveApplies !== false) ctl.rowText = 'NAS100-PERP Long 0.1 Close TP ' + tpField.value + ' SL ' + slField.value; };
  const editBtn = makeEl({ tagName: 'BUTTON', innerText: 'Edit TP/SL' });
  editBtn.click = () => { ctl.dialogOpen = true; ctl.editClicks = (ctl.editClicks || 0) + 1; };
  const row = makeEl({
    tagName: 'TR',
    querySelectorAll(sel) {
      if (/input/.test(sel)) return [];
      if (/button|role="button"/.test(sel)) return ctl.hasEditButton === false ? [] : [editBtn];
      return [];
    },
  });
  Object.defineProperty(row, 'innerText', { get() { return ctl.rowText; }, configurable: true });
  const dialog = makeEl({ tagName: 'DIV', role: 'dialog' });
  dialog.querySelectorAll = (sel) => {
    if (/^input$/.test(sel)) return ctl.dialogHasTp === false ? (ctl.dialogHasStop === false ? [] : [slField]) : (ctl.dialogHasStop === false ? [tpField] : [tpField, slField]);
    if (/button|role="button"/.test(sel)) return [saveBtn];
    return [];
  };
  const doc = {
    querySelectorAll(sel) {
      if (/table tbody tr/.test(sel)) return ctl.hasRow === false ? [] : [row];
      if (/role="dialog"/.test(sel)) return ctl.dialogOpen ? [dialog] : [];
      if (/^input$/.test(sel)) return ctl.dialogOpen ? (ctl.dialogHasTp === false ? [slField] : [tpField, slField]) : [];
      if (/button/.test(sel)) return ctl.dialogOpen ? [saveBtn] : (ctl.hasEditButton === false ? [] : [editBtn]);
      return [];
    },
    body: { innerText: 'NAS100-PERP Long 0.1 Close' },
  };
  return { doc, tpField, slField, saveBtn, editBtn, row, dialog };
}

function executorTests() {
  let n = 0;
  const run = async (ctl, opts) => {
    const dom = makeVestDoc(ctl);
    const win = {
      Event: function Event(type) { this.type = type; },
      HTMLInputElement: { prototype: {} },
      HTMLTextAreaElement: { prototype: {} },
      KeyboardEvent: function KeyboardEvent(type) { this.type = type; },
      PointerEvent: function PointerEvent(type) { this.type = type; },
      MouseEvent: function MouseEvent(type) { this.type = type; },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    };
    const ex = Executor.create({ document: dom.doc, window: win, sleep: async () => {} });
    const res = await ex.modifyPositionTpSl(Object.assign({ side: 'long', target: 27800, oldTarget: 27770 }, opts || {}));
    return { res, dom };
  };
  return (async () => {
    // 1) Happy path: TP field updated and saved, stop field untouched.
    const ctl1 = { rowText: 'NAS100-PERP Long 0.1 Close TP 27770.00 SL 27570.00', savedCount: 0 };
    const a = await run(ctl1);
    assert.equal(a.res.ok, true, 'TP move confirmed: ' + JSON.stringify(a.res));
    assert.equal(a.res.target, 27800);
    assert.equal(a.res.stop_unchanged, true);
    assert.equal(ctl1.editClicks, 1, 'edit control clicked once');
    assert.equal(ctl1.savedCount, 1, 'save clicked once');
    assert.equal(ctl1.saved.tp, '27800.00', 'take-profit field set to the new level');
    assert.equal(ctl1.saved.sl, '27570.00', 'stop-loss field untouched');
    n++;

    // 2) No position row -> clear failure, nothing changed.
    const ctl2 = { hasRow: false, rowText: '', savedCount: 0 };
    const b = await run(ctl2);
    assert.equal(b.res.ok, false);
    assert.match(b.res.error, /position row not found/);
    assert.equal(ctl2.savedCount, 0);
    n++;

    // 3) Row without an edit control -> failure, nothing changed.
    const ctl3 = { hasEditButton: false, rowText: 'NAS100-PERP Long 0.1 Close TP 27770.00 SL 27570.00', savedCount: 0 };
    const c = await run(ctl3);
    assert.equal(c.res.ok, false);
    assert.match(c.res.error, /no TP\/SL edit control/);
    n++;

    // 4) Edit form without a take-profit input -> failure (stop-only form is refused).
    const ctl4 = { rowText: 'NAS100-PERP Long 0.1 Close', dialogHasTp: false, dialogHasStop: true, savedCount: 0 };
    const d = await run(ctl4);
    assert.equal(d.res.ok, false);
    assert.match(d.res.error, /no take-profit input/);
    assert.equal(ctl4.savedCount, 0);
    n++;

    // 5) Save does not confirm the new value -> ok=false, old target kept.
    const ctl5 = { rowText: 'NAS100-PERP Long 0.1 Close', saveApplies: false, savedCount: 0 };
    const e = await run(ctl5);
    assert.equal(e.res.ok, false);
    assert.match(e.res.error, /not confirmed/);
    n++;

    // 6) Invalid target -> refused before touching the page.
    const ctl6 = { rowText: 'NAS100-PERP Long 0.1 Close', savedCount: 0 };
    const f = await run(ctl6, { target: 0 });
    assert.equal(f.res.ok, false);
    assert.match(f.res.error, /positive/);
    assert.equal(ctl6.savedCount, 0);
    n++;

    return n;
  })();
}

/* ---------------------------------------------------------------------------
 * D. Content script: manage request + trailing exit level
 * ------------------------------------------------------------------------- */
async function contentScriptTests() {
  const contentSrc = fs.readFileSync(path.join(ROOT, 'brokers', 'vest', 'extension', 'content.js'), 'utf8');
  const messages = [];
  const ctl = {
    flat: true,
    equity: 1040,
    historyRows: [],
    openOrderRows: [],
    closeCalls: 0,
    tpCalls: [],
    tpEditOk: true,
    selected: '1001',
    hasModify: true,
  };
  const mkExec = () => ({
    getSelectedAccountNumber: () => ctl.selected,
    selectAccount: async () => { ctl.selected = '1001'; return { ok: true, switched: true, account: '1001' }; },
    getPositionIndicators: () => ({ hasOpenPosition: ctl.flat, flattenEnabled: ctl.flat, inPositionsUsd: 0 }),
    flattenAll: async () => { throw new Error('Flatten All must never be clicked'); },
    getAccountText: () => '1001 Account 1001',
    isAccount42Selected: () => true,
    isTargetAccountSelected: () => true,
    getAccountEquityFromDom: () => ctl.equity,
    readTradeHistoryDom: () => ctl.historyRows,
    readOpenOrdersDom: () => ctl.openOrderRows,
    resetTicket() {},
    clickAccountTab: async () => true,
    tpslLevels: (side, stop, target) => Executor.ticketTpslLevels(side, stop, target),
    closeOwnPosition: async () => { ctl.closeCalls++; ctl.flat = false; return { ok: true, clicked: true, flatNow: true }; },
    modifyPositionTpSl: async (o) => { ctl.tpCalls.push(o); return ctl.tpEditOk ? { ok: true, applied: true, target: o.target, stop_unchanged: true } : { ok: false, available: false, error: 'no TP/SL edit control found on the position row (target not changed)' }; },
  });
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => 0,
    location: { pathname: '/trade/NAS100-PERP' },
    document: { readyState: 'complete', body: null, addEventListener() {}, querySelectorAll: () => [] },
    chrome: { runtime: { lastError: null, getURL: (p) => p, sendMessage(msg, cb) { messages.push(msg); setTimeout(() => cb({ ok: true, data: { ok: true } }), 0); } } },
    VestBotEngine: Engine,
    VestBotChart: {},
    VestBotRisk: Risk,
    VestBotNavGuard: require(path.join(ROOT, 'brokers', 'vest', 'extension', 'lib', 'navguard.js')),
    VestBotExecutor: { create: () => { const ex = mkExec(); if (!ctl.hasModify) delete ex.modifyPositionTpSl; return ex; } },
    addEventListener() {}, removeEventListener() {}, postMessage() {},
    __VEST_BOT_TEST__: true,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(contentSrc, sandbox, { filename: 'content.js' });
  const hook = sandbox.__VEST_BOT_TEST_HOOK__;
  assert.ok(hook && hook.handleLiveAManageRequest, 'content.js test hook exposes handleLiveAManageRequest');
  const reset = () => {
    messages.length = 0;
    ctl.flat = true; ctl.selected = '1001'; ctl.closeCalls = 0; ctl.tpCalls.length = 0; ctl.tpEditOk = true; ctl.hasModify = true;
    hook.setOpenTrade('1001', null);
    Object.assign(hook.state, {
      mounted: false,
      shadow: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null },
      host: null,
      power: true, running: false, armed: false, dryRun: true, paperMode: true, armedA: true,
      runtime: { armed: false, dry_run: true, paper_mode: true, stop_requested: false, stopped_reason: null, flatten_on_reconnect: false },
      liveA: null,
      openTrade: null,
      openTrades: {},
      closeConfirmCount: 0,
      serverOnline: true, heartbeatBusy: false, stopBusy: false, execBusy: false, intentBusy: false, manageBusy: false, manageReqBusy: false,
      processedManageReqIds: {},
      processedIntentIds: {},
      lastPrice: 27645,
      lastFeedAt: Date.now(),
      quote: { bid: 27644.5, ask: 27645.5, mid: 27645, at: Date.now() },
      netLog: [],
    });
  };
  const runtimeWith = (openTrade, manageRequest) => ({
    armed: false, dry_run: true, paper_mode: true, stop_requested: false, stopped_reason: null, flatten_on_reconnect: false,
    live_accounts: {
      '1002': { armed: false },
      '1001': { enabled: true, armed: true, open_trade: openTrade || null, manage_request: manageRequest || null },
    },
  });
  const openTrade = (journalId, extra) => Object.assign({
    live: true, account_number: '1001', account_id: ACCTA_ID, journal_id: journalId, paper_call_id: 'p-' + journalId,
    side: 'long', lots: 0.1, lot: 0.1, entry_price: 27620, stop: 27570, target: 27770,
    planned_risk_usd: 5, bracket_verified: true, opened_at: new Date(Date.now() - 600000).toISOString(),
  }, extra || {});
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let n = 0;

  // 1) Trailing exit level watch: price hits the trail -> close own position at
  // market, cause stored on the trade, Vest stop unchanged, manage_result sent.
  reset();
  hook.applyRuntime(runtimeWith(openTrade('live-1001-t1', { manage_exit_level: 27650, manage_exit_reason: { reason_code: 'trail_profit_lock', reason: 'trail behind structure after +1R' } })));
  const t1 = hook.getOpenTrade('1001');
  assert.ok(t1, 'open trade rehydrated from runtime');
  assert.equal(t1.manage_exit_level, 27650, 'trail exit level synced from runtime');
  await hook.manageOpenTrade('1001');
  assert.equal(ctl.closeCalls, 1, 'trail level hit -> closeOwnPosition called once');
  assert.equal(t1.manage_exit.reason_code, 'trail_exit', 'management exit cause stored before closing');
  assert.equal(t1.stop, 27570, 'Vest stop untouched');
  assert.match(t1.manage_exit.reason, /trailing exit level 27650/);
  const mr1 = messages.find((m) => m.body && m.body.event === 'manage_result' && m.body.action === 'trail_exit');
  assert.ok(mr1, 'manage_result trail_exit posted: ' + JSON.stringify(messages.map((m) => m.body && m.body.event)));
  assert.equal(mr1.body.ok, true, 'trail exit confirmed flat');
  n++;

  // Finalize uses the stated management cause, not manual_ui/closed_on_vest.
  t1.balance_before = 1000;
  ctl.equity = 1039.6;
  ctl.flat = false;
  ctl.openOrderRows = [];
  await hook.finalizeOpenTrade('closed_on_vest', '1001');
  const pc = messages.find((m) => m.body && m.body.event === 'position_closed');
  assert.ok(pc, 'position_closed posted after the managed close');
  assert.equal(pc.body.outcome.exit_reason, 'trail_exit', 'close record carries the management exit reason');
  assert.equal(pc.body.outcome.managed_exit.reason_code, 'trail_exit');
  assert.equal(pc.body.outcome.managed_exit.trail_level, 27650);
  assert.equal(pc.body.account_number, '1001');
  n++;

  // 2) Manage request close (invalid setup): close own position, keep the cause.
  reset();
  ctl.flat = true;
  hook.applyRuntime(runtimeWith(openTrade('live-1001-t2')));
  hook.applyRuntime(runtimeWith(openTrade('live-1001-t2'), { id: 'm-close-1', action: 'close', journal_id: 'live-1001-t2', reason_code: 'setup_level_failed', reason: 'setup level 27625 failed on the closed 5m bar', created_at: new Date().toISOString() }));
  await wait(120);
  const t2 = hook.getOpenTrade('1001');
  assert.equal(ctl.closeCalls, 1, 'manage close request closes own position');
  const mr2 = messages.find((m) => m.body && m.body.event === 'manage_result' && m.body.request_id === 'm-close-1');
  assert.ok(mr2, 'manage_result for close posted');
  assert.equal(mr2.body.ok, true);
  assert.equal(mr2.body.action, 'close');
  assert.equal(mr2.body.journal_id, 'live-1001-t2');
  assert.equal(t2.manage_exit.reason_code, 'setup_level_failed');
  assert.equal(t2.manage_exit.reason, 'setup level 27625 failed on the closed 5m bar');
  assert.equal(t2.stop, 27570, 'Vest stop never removed');
  n++;

  // 3) Manage request set_target ok: TP moved on the Vest page, stop untouched.
  reset();
  hook.applyRuntime(runtimeWith(openTrade('live-1001-t3')));
  hook.applyRuntime(runtimeWith(openTrade('live-1001-t3'), { id: 'm-tp-1', action: 'set_target', journal_id: 'live-1001-t3', new_target: 27800, new_stop: null, reason_code: 'target_next_level', reason: 'next real round-100 level 27800', created_at: new Date().toISOString() }));
  await wait(120);
  const t3 = hook.getOpenTrade('1001');
  assert.equal(ctl.tpCalls.length, 1, 'modifyPositionTpSl called once');
  assert.equal(ctl.tpCalls[0].target, 27800);
  assert.equal(ctl.tpCalls[0].stop, null, 'no stop change is requested');
  assert.equal(ctl.tpCalls[0].oldTarget, 27770);
  assert.equal(t3.target, 27800, 'local target updated after the page confirmed');
  assert.equal(t3.stop, 27570);
  const mr3 = messages.find((m) => m.body && m.body.event === 'manage_result' && m.body.request_id === 'm-tp-1');
  assert.ok(mr3, 'manage_result for set_target posted');
  assert.equal(mr3.body.ok, true);
  assert.equal(mr3.body.target, 27800);
  n++;

  // 4) Manage request set_target failed: old target kept, failure reported.
  reset();
  ctl.tpEditOk = false;
  hook.applyRuntime(runtimeWith(openTrade('live-1001-t4')));
  hook.applyRuntime(runtimeWith(openTrade('live-1001-t4'), { id: 'm-tp-2', action: 'set_target', journal_id: 'live-1001-t4', new_target: 27900, new_stop: null, reason_code: 'target_next_level', reason: 'next level', created_at: new Date().toISOString() }));
  await wait(120);
  const t4 = hook.getOpenTrade('1001');
  assert.equal(t4.target, 27770, 'old target kept when the Vest page did not confirm');
  assert.equal(t4.stop, 27570);
  const mr4 = messages.find((m) => m.body && m.body.event === 'manage_result' && m.body.request_id === 'm-tp-2');
  assert.ok(mr4);
  assert.equal(mr4.body.ok, false);
  assert.match(String(mr4.body.error), /no TP\/SL edit control/);
  n++;

  // 5) Trailing exit level NOT hit -> no close.
  reset();
  ctl.flat = true;
  hook.applyRuntime(runtimeWith(openTrade('live-1001-t5', { manage_exit_level: 27650 })));
  hook.state.quote = { bid: 27660.5, ask: 27661.5, mid: 27661, at: Date.now() };
  await hook.manageOpenTrade('1001');
  assert.equal(ctl.closeCalls, 0, 'trail level above price is not hit -> no close');
  assert.equal(hook.getOpenTrade('1001').stop, 27570);
  n++;

  // 6) Sim B milestone manage requests: trail_stop to breakeven, widening
  //    refused, close with a named cause. Route simB, Account B only.
  const simOpenTrade = () => ({
    live: true, route: 'simB', simB: true, account_number: '1002', account_id: Risk.ACCOUNT_ID, journal_id: 'simB-t1', paper_call_id: 'p-sim-t1',
    side: 'long', lots: 0.0172, lot: 0.0172, entry_price: 49535.3, stop: 49400.7, target: 50000,
    planned_risk_usd: 2.32, bracket_verified: true, opened_at: new Date(Date.now() - 600000).toISOString(),
  });
  assert.equal(typeof hook.handleSimBManageRequest, 'function', 'test hook exposes handleSimBManageRequest');
  reset();
  ctl.selected = '1002';
  hook.state.simB = { enabled: true, armed: true, floor_hit: false, manage_request: null };
  hook.setOpenTrade('1002', simOpenTrade());
  const okSimTrail = await hook.handleSimBManageRequest({ id: 'sim-m-trail-1', account_number: '1002', route: 'simB', simB: true, journal_id: 'simB-t1', action: 'trail_stop', new_stop: 49535.3, old_stop: 49400.7, reason_code: 'ai_move_stop_breakeven', reason: 'protect the sim trade at +0.5R', created_at: new Date().toISOString() });
  assert.equal(okSimTrail, true, 'sim B trail_stop applied');
  assert.equal(ctl.tpCalls.length, 1, 'sim B stop edit uses the page TP/SL path');
  assert.equal(ctl.tpCalls[0].stop, 49535.3, 'sim stop set to breakeven');
  assert.equal(ctl.tpCalls[0].oldStop, 49400.7);
  assert.equal(ctl.tpCalls[0].target, null, 'sim trail never changes the target');
  const stSim = hook.getOpenTrade('1002');
  assert.equal(stSim.stop, 49535.3, 'sim stop updated after the page confirmed');
  assert.equal(hook.getOpenTrade('1001'), null, 'Account A open trade never touched by a sim B request');
  const mrSim = messages.find((m) => m.body && m.body.event === 'manage_result' && m.body.request_id === 'sim-m-trail-1');
  assert.ok(mrSim, 'sim manage_result posted');
  assert.equal(mrSim.body.ok, true);
  assert.equal(mrSim.body.route, 'simB');
  assert.equal(mrSim.body.simB, true);
  assert.equal(mrSim.body.account_number, '1002');
  assert.equal(mrSim.body.stop, 49535.3);
  assert.equal(mrSim.body.journal_id, 'simB-t1');
  n++;
  const callsBeforeWide = ctl.tpCalls.length;
  const okSimWide = await hook.handleSimBManageRequest({ id: 'sim-m-wide-1', account_number: '1002', route: 'simB', simB: true, journal_id: 'simB-t1', action: 'trail_stop', new_stop: 49400, old_stop: 49535.3, reason_code: 'ai_trail_stop', reason: 'widen test', created_at: new Date().toISOString() });
  assert.equal(okSimWide, false, 'sim B widening stop refused');
  assert.equal(ctl.tpCalls.length, callsBeforeWide, 'Vest page not touched on a widening sim stop');
  assert.equal(hook.getOpenTrade('1002').stop, 49535.3, 'sim stop stays');
  const mrSimWide = messages.find((m) => m.body && m.body.event === 'manage_result' && m.body.request_id === 'sim-m-wide-1');
  assert.ok(mrSimWide && mrSimWide.body.ok === false, 'failed widening sim manage_result posted');
  assert.match(String(mrSimWide.body.error), /widen or remove/);
  n++;
  reset();
  ctl.selected = '1002';
  hook.state.simB = { enabled: true, armed: true, floor_hit: false, manage_request: null };
  hook.setOpenTrade('1002', simOpenTrade());
  const okSimClose = await hook.handleSimBManageRequest({ id: 'sim-m-close-1', account_number: '1002', route: 'simB', simB: true, journal_id: 'simB-t1', action: 'close', reason_code: 'ai_take_profit_early', reason: 'named cause: price hit the +1R milestone target', created_at: new Date().toISOString() });
  assert.equal(okSimClose, true, 'sim B close request closes the own position');
  assert.equal(ctl.closeCalls, 1, 'closeOwnPosition called once for the sim trade');
  const stSimClose = hook.getOpenTrade('1002');
  assert.equal(stSimClose.manage_exit.reason_code, 'ai_take_profit_early', 'named close cause stored on the sim trade');
  assert.equal(stSimClose.stop, 49400.7, 'Vest stop not removed');
  const mrSimClose = messages.find((m) => m.body && m.body.event === 'manage_result' && m.body.request_id === 'sim-m-close-1');
  assert.ok(mrSimClose, 'sim close manage_result posted');
  assert.equal(mrSimClose.body.ok, true);
  assert.equal(mrSimClose.body.action, 'close');
  assert.equal(mrSimClose.body.reason_code, 'ai_take_profit_early');
  assert.equal(mrSimClose.body.route, 'simB');
  assert.equal(mrSimClose.body.simB, true);
  assert.equal(mrSimClose.body.account_number, '1002');
  n++;
  // Finalize the sim close: position_closed carries route simB and the named cause.
  stSimClose.balance_before = 1000;
  ctl.equity = 1002.97;
  ctl.flat = false;
  ctl.openOrderRows = [];
  await hook.finalizeOpenTrade('closed_on_vest', '1002');
  const pcSim = messages.find((m) => m.body && m.body.event === 'position_closed');
  assert.ok(pcSim, 'sim position_closed posted');
  assert.equal(pcSim.body.route, 'simB');
  assert.equal(pcSim.body.simB, true);
  assert.equal(pcSim.body.account_number, '1002');
  assert.equal(pcSim.body.outcome.exit_reason, 'ai_take_profit_early', 'sim close record keeps the named cause');
  assert.equal(pcSim.body.outcome.managed_exit.reason_code, 'ai_take_profit_early');
  n++;

  return n;
}

/* ---------------------------------------------------------------------------
 * E. Server integration: 5m cycle management on live 1001 + paper
 * ------------------------------------------------------------------------- */
function klinesLoopRows(lastBar) {
  const lt5 = Math.floor(Date.now() / 300000) * 300000 - 300000;
  const rows = [];
  for (let i = 19; i >= 0; i--) {
    const t5 = lt5 - i * 300000;
    const [o, h, l, c] = i === 0 ? lastBar : [27610, 27614, 27606, 27610];
    rows.push([t5, o, h, l, c, 10]);
    for (let m = 1; m < 5; m++) rows.push([t5 + m * 60000, c, c + 0.1, c - 0.1, c, 10]);
  }
  return rows.reverse();
}

async function serverTests() {
  const realDateNow = Date.now;
  Date.now = function () { return FIXED_NOW; };
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    // Last closed 5m bar: closes at 27610, below the seeded setup level 27625.
    res.end(JSON.stringify({ data: klinesLoopRows([27615, 27622, 27608, 27610]) }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vest-manage-test-'));
  fs.copyFileSync(RULES, path.join(tmp, 'rules.md'));
  const preload = path.join(tmp, 'fixed-clock.cjs');
  fs.writeFileSync(preload, 'const fixed = ' + FIXED_NOW + '; Date.now = function () { return fixed; };\n');
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const dayKey = Risk.tradingDayKey(now);
  const seededCall = {
    paper_id: 'paper-eval-5m-seed1', alert_id: 'eval-5m-seed1', schema: 'vest-bot-paper-call-v1', mode: 'paper',
    strategy_name: '5m_engine', strategy_label: '5m engine', instrument: 'ndx', symbol: 'NDX-USD-PERP', data_symbol: 'NDX-USD-PERP', display_symbol: 'NAS100-PERP', test: false,
    decision_action: 'take', side: 'long', entry_type: 'market', entry: 27620, stop: 27570, target: 27770,
    lot_requested: 0.1, reason: 'seed take', decision_source: 'paper_5m_eval', decision_valid: true, decided_by: 'rules_engine',
    decision_at_ms: now - 30 * 60000, decision_at: iso(now - 30 * 60000),
    alert_created_at: iso(now - 30 * 60000), alert_created_at_ms: now - 30 * 60000, day_key: dayKey, ny_date: dayKey,
    price_at_decision: 27620, price_source: 'quote_mid', alert: { level_type: 'round_100', level_label: 'Round 100 (27600) touch, closed above', level_price: 27625, direction_hint: 'from below', atr_14: 20, close_price: 27620 },
    expires_at_ms: now + 24 * 3600 * 1000, expires_at: iso(now + 24 * 3600 * 1000),
    paper_action: 'take', paper_block_reasons: [], risk_cap_usd: 10, paper_lot: 0.1, risk_usd: 5, risk_multiplier: 1, risk_budget_usd: 5,
    confidence_reason: 'seed', fixed_risk_usd: 5, sizing_rule: 'fixed_risk_usd', planned_r: 3, score_status: 'pending', score_note: 'open', outcome: null, r_multiple: null, result: null,
    recorded_at: iso(now - 30 * 60000), updated_at: iso(now - 30 * 60000), loop: '5m_eval', bar_time_ms: now - 35 * 60000, bar_time: iso(now - 35 * 60000), bar_close_at: iso(now - 30 * 60000), eval_at_ms: now - 30 * 60000, eval_at: iso(now - 30 * 60000),
  };
  fs.writeFileSync(path.join(tmp, 'paper-calls.jsonl'), JSON.stringify(seededCall) + '\n');
  const seededJournal = {
    id: 'live-1001-seed', schema: 'vest-bot-journal-v3', stage: 3, kind: 'live_trade', live: true, test: false,
    account_number: '1001', account_id: ACCTA_ID, paper_call_id: 'paper-eval-5m-seed1',
    created_at: iso(now - 25 * 60000), created_at_ny: iso(now - 25 * 60000), saved_at: iso(now - 25 * 60000),
    symbol: 'NAS100-PERP', data_symbol: 'NDX-USD-PERP', level_type: 'live_5m_call',
    decision: { action: 'trade', side: 'long', stop: 27570, target: 27770, lot: 0.1, reason: 'seed' },
    execution: { status: 'open', live: true, account_number: '1001', account_id: ACCTA_ID, side: 'long', lots: 0.1, entry_price: 27620, stop: 27570, target: 27770, filled_at: iso(now - 25 * 60000) },
    outcome: null, reason: 'seed',
  };
  fs.writeFileSync(path.join(tmp, 'journal.jsonl'), JSON.stringify(seededJournal) + '\n');
  fs.writeFileSync(path.join(tmp, 'executions.jsonl'), '');
  const openTradeSeed = {
    live: true, account_number: '1001', account_id: ACCTA_ID, journal_id: 'live-1001-seed', paper_call_id: 'paper-eval-5m-seed1',
    side: 'long', lots: 0.1, lot: 0.1, entry_price: 27620, fees_usd: 0.03, stop: 27570, target: 27770, planned_risk_usd: 5,
    bracket_verified: true, stop_loss_ids: ['sl-seed'], take_profit_ids: ['tp-seed'], order_id: 'ord-seed', position_id: 'pos-seed',
    opened_at: iso(now - 25 * 60000), reason: 'seed take',
  };
  const writeRuntime = (extraA) => {
    const t = Date.now();
    const rt = Object.assign({
      armed: false, dry_run: true, paper_mode: true, engine_running: true, stop_requested: false,
      day_key: Risk.tradingDayKey(t), day_start_equity: 1000, trades_today: 0,
      account_snapshot: { account_number: '1002', account_id: Risk.ACCOUNT_ID, account_type: 'Funded', equity: 1000, starting_equity: 1000, max_drawdown_limit: 990, open_positions: 0, snapshot_at: iso(t), snapshot_fresh: false },
      last_quote: { bid: 27609.5, ask: 27610.5, mid: 27610, at: iso(t), at_ms: t, source: 'test_quote' },
      live_closed_journal_ids: [],
      liveA: Object.assign({
        enabled: true, armed: true, auto_disarmed: false,
        baseline_equity_usd: 1000, floor_equity_usd: 1000, drawdown_stop_usd: 0,
        drawdown_hit: false, stopped_reason: null, stopped_at: null,
        account_snapshot: { account_number: '1001', account_id: ACCTA_ID, account_type: 'Funded', equity: 1040, starting_equity: 1040, max_drawdown_limit: 1000, open_positions: 1, positions_known: true, snapshot_at: iso(t), snapshot_fresh: true, source: 'test 1001' },
        open_trade: openTradeSeed, open_risk_usd: 5, intent: null, pending_exit: null, flatten_request: null, manage_request: null,
        realized_pnl_usd: 0, trades_today: 1,
      }, extraA || {}),
    }, {});
    fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rt));
  };
  writeRuntime();
  const port = 7600 + Math.floor(Math.random() * 200);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--require', preload, SERVER], {
    cwd: ROOT,
    env: {
      ...process.env, VEST_BOT_DATA: tmp, VEST_BOT_PORT: String(port),
      VEST_BOT_KLINES_URL: `http://127.0.0.1:${stubPort}/klines`, VEST_BOT_REVIEW_DIR: tmp,
      VEST_BOT_CHAT_TIMEOUT_MS: '1500', VEST_BOT_MODEL_PROVIDER: '', VEST_BOT_PAPER_LOOP_TICK_MS: '600000',
    },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let logText = '';
  child.stdout.on('data', (d) => { logText += String(d); });
  child.stderr.on('data', (d) => { logText += String(d); });
  const api = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, data };
  };
  const readRt = () => JSON.parse(fs.readFileSync(path.join(tmp, 'runtime-state.json'), 'utf8'));
  const readJournal = () => fs.readFileSync(path.join(tmp, 'journal.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const readCalls = () => fs.readFileSync(path.join(tmp, 'paper-calls.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const readExecs = () => { const f = path.join(tmp, 'executions.jsonl'); if (!fs.existsSync(f)) return []; return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); };
  const seedCallLatest = (paperId) => readCalls().filter((c) => c.paper_id === paperId).pop();
  let n = 0;
  try {
    // Wait for the first 5m cycle to evaluate a new bar and run management.
    let st = null;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await api('GET', '/api/state');
        if (r.status === 200) st = r.data;
        const rtNow = fs.existsSync(path.join(tmp, 'runtime-state.json')) ? readRt() : null;
        if (st && rtNow && rtNow.liveA && rtNow.liveA.manage_request) break;
      } catch {}
      await sleep(150);
    }
    assert.ok(st, 'test server is up: ' + logText.slice(-400));

    // 1) Live Account A: setup level failed on the closed 5m bar -> close request.
    let rt = readRt();
    assert.ok(rt.liveA.manage_request, 'close request created for the open 1001 trade: ' + logText.slice(-500));
    assert.equal(rt.liveA.manage_request.action, 'close');
    assert.equal(rt.liveA.manage_request.journal_id, 'live-1001-seed');
    assert.equal(rt.liveA.manage_request.reason_code, 'setup_level_failed');
    assert.match(rt.liveA.manage_request.reason, /setup level failed/);
    assert.equal(rt.liveA.manage_request.saw.setup_level, 27625);
    assert.equal(rt.liveA.manage_request.saw.last_closed_bar.c, 27610);
    assert.equal(rt.liveA.open_trade.stop, 27570, 'stop unchanged');
    assert.equal(rt.liveA.open_trade.manage.setup_level, 27625, 'setup level taken from the paper call');
    assert.equal(rt.liveA.open_trade.manage.original_target, 27770);
    const stManage = st.live_accounts['1001'].manage_request;
    assert.ok(stManage && stManage.id === rt.liveA.manage_request.id, '/api/state exposes the pending manage request');
    assert.equal(st.live_accounts['1001'].trade_management.version, 'trade_manage_v1');
    n++;

    // 2) Journal + executions log what it saw, what it changed and why.
    let j = readJournal().find((x) => x.id === 'live-1001-seed');
    assert.ok(Array.isArray(j.management) && j.management.length >= 1, 'journal entry carries the management history');
    const jReq = j.management.find((x) => x.action === 'exit' && x.result === 'requested');
    assert.ok(jReq, 'exit request recorded in the journal management history');
    assert.equal(jReq.reason_code, 'setup_level_failed');
    assert.ok(jReq.saw && jReq.saw.last_closed_bar && jReq.saw.setup_level === 27625, 'management record carries saw');
    assert.equal(jReq.changed.exit_at_market, true);
    assert.equal(jReq.changed.stop, 27570);
    const liveExec = readExecs().find((e) => e.event === 'trade_managed' && e.scope === 'live' && e.action === 'exit');
    assert.ok(liveExec, 'trade_managed execution record written for the live exit');
    assert.equal(liveExec.reason_code, 'setup_level_failed');
    assert.ok(liveExec.reason && liveExec.saw);
    n++;

    // 3) Paper: the open pending take is closed by management with the cause.
    const pc = seedCallLatest('paper-eval-5m-seed1');
    assert.ok(pc, 'seeded paper call exists');
    assert.equal(pc.score_status, 'scored', 'managed paper exit is scored');
    assert.equal(pc.result.managed, true, 'paper result marked managed');
    assert.equal(pc.result.exit_reason, 'manage_setup_level_failed');
    assert.equal(pc.managed_exit.reason_code, 'setup_level_failed');
    assert.equal(pc.manage.setup_level, 27625);
    assert.equal(pc.manage.history.length, 1);
    assert.equal(pc.manage.history[0].action, 'exit');
    assert.ok(pc.manage.history[0].saw && pc.manage.history[0].changed);
    assert.equal(pc.stop, 27570, 'paper stop unchanged');
    assert.equal(pc.outcome, 'loss', 'exit at 27610 below entry 27620 -> loss');
    assert.equal(pc.r_multiple, -0.2, 'R = (27610 - 27620) / 50');
    const paperExec = readExecs().find((e) => e.event === 'trade_managed' && e.scope === 'paper' && e.paper_id === 'paper-eval-5m-seed1');
    assert.ok(paperExec, 'trade_managed execution record written for the paper call');
    assert.equal(paperExec.reason_code, 'setup_level_failed');
    n++;

    // 4) Extension confirms the close -> request cleared; the close record keeps management.
    const reqId = rt.liveA.manage_request.id;
    const mrClose = await api('POST', '/api/executions', { event: 'manage_result', live: true, account_number: '1001', journal_id: 'live-1001-seed', request_id: reqId, action: 'close', ok: true, reason_code: 'setup_level_failed', at: iso(Date.now()) });
    assert.equal(mrClose.status, 200, JSON.stringify(mrClose.data).slice(0, 200));
    rt = readRt();
    assert.equal(rt.liveA.manage_request, null, 'manage request cleared after the extension answered');
    j = readJournal().find((x) => x.id === 'live-1001-seed');
    assert.ok(j.management.some((x) => x.action === 'exit' && x.result === 'done'), 'journal records the close execution result');
    const closed = await api('POST', '/api/executions', {
      event: 'position_closed', live: true, account_number: '1001', journal_id: 'live-1001-seed', paper_call_id: 'paper-eval-5m-seed1',
      outcome: {
        closed: true, live: true, side: 'long', lot: 0.1, entry_price: 27620, exit_price: 27610, exit_reason: 'setup_level_failed',
        managed_exit: { reason_code: 'setup_level_failed', reason: 'setup level 27625 failed on the closed 5m bar' },
        fees_usd: 0.06, realized_pnl_usd: -1.0, pnl_usd: -1.06, closed_at: iso(Date.now()),
      },
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.data).slice(0, 300));
    rt = readRt();
    assert.equal(rt.liveA.open_trade, null, 'open trade cleared after the managed close');
    j = readJournal().find((x) => x.id === 'live-1001-seed');
    assert.equal(j.execution.status, 'closed');
    assert.equal(j.outcome.exit_reason, 'setup_level_failed');
    assert.equal(j.outcome.managed_exit.reason_code, 'setup_level_failed');
    assert.ok(Array.isArray(j.outcome.management) && j.outcome.management.length >= 2, 'final close record keeps the management history');
    n++;

    // 5) manage_result set_target: applied ONLY on ok=true; the stop stays.
    const seed2 = {
      id: 'live-1001-seed2', schema: 'vest-bot-journal-v3', stage: 3, kind: 'live_trade', live: true, test: false,
      account_number: '1001', account_id: ACCTA_ID, paper_call_id: 'paper-eval-5m-seed2',
      created_at: iso(Date.now()), created_at_ny: iso(Date.now()), saved_at: iso(Date.now()),
      symbol: 'NAS100-PERP', data_symbol: 'NDX-USD-PERP', level_type: 'live_5m_call',
      decision: { action: 'trade', side: 'long', stop: 27570, target: 27770, lot: 0.1, reason: 'seed2' },
      execution: { status: 'open', live: true, account_number: '1001', account_id: ACCTA_ID, side: 'long', lots: 0.1, entry_price: 27620, stop: 27570, target: 27770 },
      outcome: null, reason: 'seed2',
    };
    fs.appendFileSync(path.join(tmp, 'journal.jsonl'), JSON.stringify(seed2) + '\n');
    const tNow = Date.now();
    rt = readRt();
    rt.last_quote = { bid: 27749.5, ask: 27750.5, mid: 27750, at: iso(tNow), at_ms: tNow, source: 'test_quote' };
    rt.liveA.open_trade = Object.assign({}, openTradeSeed, { journal_id: 'live-1001-seed2', paper_call_id: 'paper-eval-5m-seed2', opened_at: iso(Date.now()) });
    rt.liveA.open_trade.manage = {
      version: 'trade_manage_v1', original_stop: 27570, original_target: 27770, setup_level: 27625, setup_type: 'round_100',
      target: 27770, target_source: 'initial', trail_exit_level: null, extensions: 0, failed_extensions: 0, checks: 0, history: [],
    };
    rt.liveA.manage_request = {
      id: 'req-target-1', account_number: '1001', journal_id: 'live-1001-seed2', paper_call_id: 'paper-eval-5m-seed2',
      action: 'set_target', new_target: 27800, new_stop: null, reason_code: 'target_next_level',
      reason: 'price 27750 is near target 27770; next round-100 level 27800 is realistic',
      saw: { price: 27750, target: 27770, atr: 30, trend_5m: 'up' }, created_at: iso(tNow), created_at_ms: tNow,
    };
    fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rt));
    const mrApply = await api('POST', '/api/executions', { event: 'manage_result', live: true, account_number: '1001', journal_id: 'live-1001-seed2', request_id: 'req-target-1', action: 'set_target', ok: true, target: 27800, at: iso(Date.now()) });
    assert.equal(mrApply.status, 200, JSON.stringify(mrApply.data).slice(0, 200));
    rt = readRt();
    assert.equal(rt.liveA.manage_request, null);
    assert.equal(rt.liveA.open_trade.target, 27800, 'target moved farther after the Vest page confirmed');
    assert.equal(rt.liveA.open_trade.stop, 27570, 'stop stays unchanged');
    assert.equal(rt.liveA.open_trade.manage.target_source, 'managed_extend');
    assert.equal(rt.liveA.open_trade.manage.extensions, 1);
    j = readJournal().find((x) => x.id === 'live-1001-seed2');
    const appliedH = j.management.find((x) => x.action === 'move_target' && x.result === 'applied');
    assert.ok(appliedH, 'journal records the applied target move');
    assert.equal(appliedH.changed.target_before, 27770);
    assert.equal(appliedH.changed.target_after, 27800);
    assert.equal(appliedH.changed.stop_unchanged, 27570);
    n++;

    // 6) Failed set_target keeps the old target and records the failure.
    rt = readRt();
    rt.liveA.manage_request = {
      id: 'req-target-2', account_number: '1001', journal_id: 'live-1001-seed2', action: 'set_target', new_target: 27900, new_stop: null,
      reason_code: 'target_next_level', reason: 'next level 27900', saw: { price: 27790, target: 27800, atr: 30, trend_5m: 'up' },
      created_at: iso(Date.now()), created_at_ms: Date.now(),
    };
    fs.writeFileSync(path.join(tmp, 'runtime-state.json'), JSON.stringify(rt));
    const mrFail = await api('POST', '/api/executions', { event: 'manage_result', live: true, account_number: '1001', journal_id: 'live-1001-seed2', request_id: 'req-target-2', action: 'set_target', ok: false, error: 'no TP/SL edit control found on the position row (target not changed)' });
    assert.equal(mrFail.status, 200);
    rt = readRt();
    assert.equal(rt.liveA.open_trade.target, 27800, 'old target kept on a failed Vest edit');
    assert.equal(rt.liveA.open_trade.stop, 27570);
    assert.equal(rt.liveA.open_trade.manage.failed_extensions, 1);
    j = readJournal().find((x) => x.id === 'live-1001-seed2');
    const failH = j.management.find((x) => x.action === 'move_target' && x.result === 'failed');
    assert.ok(failH, 'journal records the failed target move');
    assert.match(String(failH.error), /no TP\/SL edit control/);
    assert.match(logText, /TARGET MOVE FAILED/, 'server log states the failed target move');
    n++;

    return n;
  } finally {
    Date.now = realDateNow;
    try { child.kill(); } catch {}
    try { stub.close(); } catch {}
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

(async () => {
  const a = await ruleTests();
  const b = await paperApplyTests();
  const c = await executorTests();
  const d = await contentScriptTests();
  const e = await serverTests();
  console.log(`trade-manage.test.cjs: ${a} rule checks + ${b} paper-apply checks + ${c} executor checks + ${d} content checks + ${e} server checks passed`);
})().catch((err) => {
  console.error('trade-manage.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
