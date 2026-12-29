/*
 * Ticket executor tests: TP/SL rounding to Vest's 0.25 price steps and the
 * field / validation checks, with a fake ticket DOM that enforces the
 * 0.25 step rule ("Price must be a multiple of 0.25") and disables submit
 * while TP/SL are invalid.
 * Run: node tests/executor.test.cjs
 */
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');

const Executor = require(path.join(__dirname, '..', 'brokers', 'vest', 'extension', 'lib', 'executor.js'));

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name);
    throw err;
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('PASS', name);
  } catch (err) {
    console.error('FAIL', name);
    throw err;
  }
}

function applyElValue(el, v) {
  const s = String(v);
  if (el.rejectTpsl) { el._raw = ''; return; }
  if (el.roundTo2 && s.trim() !== '' && Number.isFinite(Number(s))) {
    // Simulates Vest ticket fields that only keep 2 decimal places.
    el._raw = (Math.round(Number(s) * 100) / 100).toFixed(2);
  } else {
    el._raw = s;
  }
}

function makeEl(props) {
  const e = Object.assign({
    tagName: 'INPUT',
    innerText: '',
    textContent: '',
    disabled: false,
    parentElement: null,
    _raw: '',
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
    closest: () => null,
    focus() {},
    click() {},
    dispatchEvent() {},
  }, props || {});
  Object.defineProperty(e, 'value', {
    get() { return this._raw || ''; },
    set(v) { applyElValue(this, v); },
    configurable: true,
  });
  return e;
}

function makeEnv(opts) {
  const o = opts || {};
  const acctNum = String(o.accountNumber || '1002');
  const acctLabel = acctNum + ' Account ' + acctNum;
  const byId = {};
  const InputProto = {
    set value(v) { applyElValue(this, v); },
    get value() { return this._raw || ''; },
  };
  const TextAreaProto = { set value(v) { this._raw = String(v); }, get value() { return this._raw || ''; } };
  const win = {
    Event: function Event(type) { this.type = type; },
    HTMLInputElement: { prototype: InputProto },
    HTMLTextAreaElement: { prototype: TextAreaProto },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };
  const sizeEl = makeEl({ testid: 'size-input' });
  // Optional fake Vest size percent slider (Radix slider + % input) for the
  // slider sizing path and the small-size fallback case.
  const sliderState = { pct: 0, activeMode: 'amount' };
  const pctEl = makeEl({ tagName: 'INPUT', inputMode: 'decimal' });
  const sliderRoot = makeEl({ tagName: 'DIV' });
  const sliderThumb = makeEl({ tagName: 'SPAN' });
  const sliderWrap = makeEl({ tagName: 'DIV' });
  if (o.withSlider) {
    pctEl.dispatchEvent = function (ev) {
      if (ev && ev.type === 'input') {
        const n = parseInt(String(pctEl._raw || ''), 10);
        sliderState.pct = Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
        sliderState.activeMode = 'slider';
      }
      return true;
    };
    sizeEl.dispatchEvent = function (ev) {
      if (ev && ev.type === 'input') sliderState.activeMode = 'amount';
      return true;
    };
    sliderThumb.getAttribute = (n) => (n === 'aria-valuenow' ? String(sliderState.pct) : n === 'aria-valuemin' ? '0' : n === 'aria-valuemax' ? '100' : n === 'data-slot' ? 'slider-thumb' : null);
    sliderRoot.getAttribute = (n) => (n === 'data-slot' ? 'slider' : null);
    sliderRoot.querySelector = (sel) => (/slider-thumb|role="slider"/.test(String(sel)) ? sliderThumb : null);
    sliderRoot.parentElement = sliderWrap;
    sliderWrap.querySelector = (sel) => (/input/.test(String(sel)) ? pctEl : null);
  }
  const tpEl = makeEl({ testid: 'tpsl-input-tp', roundTo2: true, rejectTpsl: o.rejectTp === true });
  const slEl = makeEl({ testid: 'tpsl-input-sl', roundTo2: true, rejectTpsl: o.rejectSl === true });
  const tpslStep = Number(o.tpslStep) > 0 ? Number(o.tpslStep) : 0.25;
  function isQuarter(v) {
    const n = Number(v);
    return Number.isFinite(n) && Math.abs(n / tpslStep - Math.round(n / tpslStep)) < 1e-9;
  }
  function tpslInvalid(el) {
    if (String(el.value || '').trim() === '') return false;
    if (o.forceTpslInvalid) return true;
    return !isQuarter(el.value);
  }
  function ticketInvalid() { return tpslInvalid(tpEl) || tpslInvalid(slEl); }
  tpEl.getAttribute = (n) => (n === 'aria-invalid' ? (tpslInvalid(tpEl) ? 'true' : null) : null);
  slEl.getAttribute = (n) => (n === 'aria-invalid' ? (tpslInvalid(slEl) ? 'true' : null) : null);
  const submitLong = makeEl({ tagName: 'BUTTON' });
  const submitShort = makeEl({ tagName: 'BUTTON' });
  Object.defineProperty(submitLong, 'disabled', {
    get() { return o.submitDisabled === true || ticketInvalid(); },
    configurable: true,
  });
  Object.defineProperty(submitShort, 'disabled', {
    get() { return o.submitDisabled === true || ticketInvalid(); },
    configurable: true,
  });
  let previewReads = 0;
  const container = makeEl({ tagName: 'DIV' });
  Object.defineProperty(container, 'innerText', {
    get() {
      const amount = (o.withSlider && sliderState.activeMode === 'slider')
        ? (Number(o.equity) || 0) * 50 * sliderState.pct / 100
        : (Number(sizeEl.value) || 0);
      let ov = amount;
      if (typeof o.previewOrderValue === 'function') {
        previewReads++;
        ov = Number(o.previewOrderValue(amount, previewReads));
      }
      let extra = '';
      if (ticketInvalid()) extra += '\nPrice must be a multiple of ' + tpslStep + '\nRound';
      if (o.ticketMsg) extra += '\n' + o.ticketMsg;
      return acctLabel + '\nBuy/Long\nSell/Short\nOrder Value\n' + ov.toFixed(2) + '\nFee\n0.03' + extra;
    },
  });
  sizeEl.parentElement = container;
  if (o.withSlider) {
    container.querySelectorAll = (sel) => (/data-slot="slider"/.test(String(sel)) ? [sliderRoot] : []);
  }
  byId['size-input'] = sizeEl;
  byId['ordertype-tab-market'] = makeEl({ innerText: 'Market' });
  // Vest size unit control shapes:
  //  'select' (default, old ticket): [data-testid="size-unit-select"] showing USD
  //  'toggle' (new ticket, BTC-PERP 2026-12-26): [data-testid="size-unit-toggle"],
  //           one button that cycles USD <-> base asset label on each click;
  //           there is NO size-unit-select element.
  //  'none': neither control rendered (ticket shape changed again).
  const unitShape = o.unitShape || 'select';
  if (unitShape === 'toggle') {
    const baseLabel = String(o.unitBaseLabel || 'BTC-PERP');
    let curLabel = String(o.unitLabel || baseLabel);
    const toggleEl = makeEl({ tagName: 'BUTTON', innerText: curLabel, textContent: curLabel });
    toggleEl.clicks = [];
    toggleEl.click = function () {
      toggleEl.clicks.push(curLabel);
      if (o.unitToggleStuck === true) return;
      curLabel = curLabel === 'USD' ? baseLabel : 'USD';
      toggleEl.innerText = curLabel;
      toggleEl.textContent = curLabel;
    };
    byId['size-unit-toggle'] = toggleEl;
  } else if (unitShape !== 'none') {
    byId['size-unit-select'] = makeEl({ innerText: 'USD' });
  }
  byId['tpsl-input-tp'] = tpEl;
  byId['tpsl-input-sl'] = slEl;
  byId['tpsl-limit-switch'] = makeEl({ getAttribute: (n) => (n === 'aria-checked' ? 'false' : null) });
  byId['submit-long'] = submitLong;
  byId['submit-short'] = submitShort;
  byId['account-selector-trigger'] = makeEl({ innerText: acctLabel });
  const doc = {
    body: { innerText: acctLabel },
    querySelector(sel) {
      const m = String(sel).match(/data-testid="([^"]+)"/);
      return m ? (byId[m[1]] || null) : null;
    },
    querySelectorAll() { return []; },
  };
  const exec = Executor.create({ document: doc, window: win, sleep: () => Promise.resolve(), accountNumber: acctNum, instrument: o.instrument });
  return { exec, byId };
}

test('rounding direction: 0.25 steps; long stop up / target up, short stop down / target down', () => {
  const long = Executor.ticketTpslLevels('long', 28218.379465, 28337.743303);
  assert.equal(long.stop, 28218.5, 'long stop rounds UP to the next 0.25: never wider than intended risk');
  assert.equal(long.target, 28337.75, 'long target rounds UP: never closer than intended');
  assert.ok(long.stop >= 28218.379465 && long.stop - 28218.379465 < 0.25);
  assert.ok(long.target >= 28337.743303 && long.target - 28337.743303 < 0.25);
  const short = Executor.ticketTpslLevels('short', 26939.129, 26849.311);
  assert.equal(short.stop, 26939.0, 'short stop rounds DOWN to the previous 0.25: never wider than intended risk');
  assert.equal(short.target, 26849.25, 'short target rounds DOWN: never closer than intended');
  assert.ok(short.stop <= 26939.129 && 26939.129 - short.stop < 0.25);
  assert.ok(short.target <= 26849.311 && 26849.311 - short.target < 0.25);
  const exact = Executor.ticketTpslLevels('long', 28100.0, 28150.25);
  assert.equal(exact.stop, 28100, 'exact 0.25 stop unchanged');
  assert.equal(exact.target, 28150.25, 'exact 0.25 target unchanged');
  const failedTake = Executor.ticketTpslLevels('long', 28266.571429, 28375.767857);
  assert.equal(failedTake.stop, 28266.75, 'failed take stop 28266.571429 -> 28266.75');
  assert.equal(failedTake.target, 28376.0, 'failed take target 28375.767857 -> 28376.00');
});

(async () => {
  await testAsync('long ticket: 0.25-step TP/SL pass Vest validation and enable submit; payload and plan match', async () => {
    const env = makeEnv();
    const order = { side: 'long', lot: 0.0209, modelLot: 0.0209, entry_type: 'market', entry: null, stop: 28218.379465, target: 28337.743303, refPrice: 28266.125 };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(env.byId['tpsl-input-tp'].value, '28337.75', 'TP field holds rounded-up target (multiple of 0.25)');
    assert.equal(env.byId['tpsl-input-sl'].value, '28218.50', 'SL field holds rounded-up stop (multiple of 0.25)');
    assert.equal(env.byId['submit-long'].disabled, false, 'submit enabled after valid TP/SL');
    assert.equal(r.plan.tp_price, 28337.75);
    assert.equal(r.plan.sl_price, 28218.5);
    assert.equal(r.plan.target, 28337.743303, 'plan keeps full-precision target');
    assert.equal(r.plan.stop, 28218.379465, 'plan keeps full-precision stop');
    assert.equal(r.plan.payload.takeProfits[0].triggerPrice, '28337.75');
    assert.equal(r.plan.payload.stopLosses[0].triggerPrice, '28218.50');
    assert.equal(r.plan.payload.quantity, '0.0209', 'lot from the signal order');
    // Risk estimate still uses the real (unrounded) stop distance.
    const qty = Number(r.plan.payload.quantity);
    const realStopDist = Math.abs(order.refPrice - order.stop);
    const expectRisk = Math.round((qty * (realStopDist + 2) + qty * order.refPrice * 2 * 0.000025) * 1e6) / 1e6;
    assert.ok(Math.abs(r.plan.risk_estimate_usd - expectRisk) < 1e-9, 'risk ' + r.plan.risk_estimate_usd + ' = ' + expectRisk + ' from real stop distance');
    assert.ok(r.plan.risk_estimate_usd > 0, 'risk estimate is recorded as information');
  });

  await testAsync('ticket prepare does not reject an order for planned risk (no per-trade risk cap)', async () => {
    const env = makeEnv();
    const order = { side: 'long', lot: 0.05, modelLot: 0.05, entry_type: 'market', entry: null, stop: 28118.5, target: 28400, refPrice: 28266.125 };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.plan.risk_estimate_usd > 2, 'planned risk above the old $2 cap is allowed: ' + r.plan.risk_estimate_usd);
  });

  await testAsync('short ticket: 0.25-step TP/SL in the safe direction pass and enable submit', async () => {
    const env = makeEnv();
    const order = { side: 'short', lot: 0.025, modelLot: 0.025, entry_type: 'market', entry: null, stop: 26939.129, target: 26849.311, refPrice: 26900 };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(env.byId['tpsl-input-tp'].value, '26849.25');
    assert.equal(env.byId['tpsl-input-sl'].value, '26939.00');
    assert.equal(env.byId['submit-short'].disabled, false);
    assert.equal(r.plan.payload.takeProfits[0].triggerPrice, '26849.25');
    assert.equal(r.plan.payload.stopLosses[0].triggerPrice, '26939.00');
    assert.equal(r.plan.sl_price, 26939);
    assert.equal(r.plan.tp_price, 26849.25);
  });

  await testAsync('ticket 0.25 validation message is reported exactly (no retry)', async () => {
    const env = makeEnv({ forceTpslInvalid: true });
    const order = { side: 'long', lot: 0.0209, modelLot: 0.0209, entry_type: 'market', entry: null, stop: 28218.379465, target: 28337.743303, refPrice: 28266.125 };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, false);
    assert.match(r.error, /ticket validation rejected TP\/SL: Price must be a multiple of 0\.25/);
    assert.match(r.error, /tp=28337\.75, sl=28218\.50/);
  });

  await testAsync('field check fails with the exact field and values when the platform rejects SL', async () => {
    const env = makeEnv({ rejectSl: true });
    const order = { side: 'long', lot: 0.0209, modelLot: 0.0209, entry_type: 'market', entry: null, stop: 28218.379465, target: 28337.743303, refPrice: 28266.125 };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, false);
    assert.match(r.error, /TP\/SL fields did not accept values/);
    assert.match(r.error, /tp=28337\.75/);
    assert.match(r.error, /sl=\s*,/);
    assert.match(r.error, /want tp=28337\.75, sl=28218\.50/);
  });

  await testAsync('field check fails when TP keeps the wrong value', async () => {
    const env = makeEnv();
    // Platform ignores the TP input and shows a stale value.
    const tpEl = env.byId['tpsl-input-tp'];
    Object.defineProperty(tpEl, 'value', { get: () => '28337.74', set() {}, configurable: true });
    const order = { side: 'long', lot: 0.0209, modelLot: 0.0209, entry_type: 'market', entry: null, stop: 28218.379465, target: 28337.743303, refPrice: 28266.125 };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, false);
    assert.match(r.error, /tp=28337\.74/);
    assert.match(r.error, /want tp=28337\.75, sl=28218\.50/);
  });

  await testAsync('disabled submit reports the platform validation text when no input is invalid', async () => {
    const env = makeEnv({ submitDisabled: true, ticketMsg: 'Minimum order value is $10.00' });
    const order = { side: 'long', lot: 0.0209, modelLot: 0.0209, entry_type: 'market', entry: null, stop: 28218.379465, target: 28337.743303, refPrice: 28266.125 };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, false);
    assert.match(r.error, /submit button is disabled after filling ticket/);
    assert.match(r.error, /Minimum order value is \$10\.00/);
  });

  await testAsync('short preview >5% below intent is refused (no submit): raises amount twice then aborts', async () => {
    // Simulates the 05:50 fault: Amount USD $12,704.42 typed for 0.4536 lots, but
    // Vest preview stays capped at $1,240.84 / 0.0443 lots no matter the amount.
    const env = makeEnv({ previewOrderValue: () => 1240.84 });
    const order = { side: 'long', lot: 0.4536, modelLot: 0.4536, entry_type: 'market', entry: null, stop: 27966.25, target: 28073.5, refPrice: 28008 };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, false, 'short preview must refuse: ' + JSON.stringify(r));
    assert.equal(r.short_preview, true);
    assert.match(r.error, /preview quantity mismatch \(refused, no order sent\)/);
    assert.match(r.error, /still short after raising Amount USD/);
    assert.match(r.error, /0\.0443/);
    assert.match(r.error, /0\.4536/);
    assert.ok(r.ticket_context && r.ticket_context.preview_quantity === 0.0443, 'preview qty 0.0443 recorded: ' + JSON.stringify(r.ticket_context));
    assert.equal(r.ticket_context.correction.raised, 2, 'tried raising Amount USD twice');
    assert.equal(r.ticket_context.correction.history.length, 3, 'initial read + two raised reads');
    assert.ok(r.ticket_context.correction.history[1].amountUsd > r.ticket_context.correction.initialAmountUsd, 'raised amount on retry');
  });

  await testAsync('short preview caused by a transient low read is corrected by raising Amount USD', async () => {
    // Preview reads 51% of expected on every read: first read is 0.2314 lots
    // (49% below intent 0.4536), so the guard raises Amount USD and the next
    // preview gives ~0.4535 lots (within 5% of intent).
    const env = makeEnv({ previewOrderValue: (amount) => amount * 1.02 * 0.5 });
    const order = { side: 'long', lot: 0.4536, modelLot: 0.4536, entry_type: 'market', entry: null, stop: 27966.25, target: 28073.5, refPrice: 28008 };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, true, 'corrected preview accepted: ' + JSON.stringify(r));
    assert.ok(r.plan.expectedQuantity >= 0.4536 * 0.95 - 1e-9, 'preview qty within 5% of intent: ' + r.plan.expectedQuantity);
    assert.ok(r.plan.expectedQuantity <= 0.4536 + 1e-9, 'preview qty not above capped lot: ' + r.plan.expectedQuantity);
    assert.equal(r.plan.ticket_context.correction.raised, 1, 'raised Amount USD once');
    assert.ok(r.plan.ticket_context.amount_usd > r.plan.ticket_context.correction.initialAmountUsd, 'final amount is higher');
    assert.equal(r.plan.payload.quantity, String(r.plan.expectedQuantity), 'payload submits the corrected preview quantity');
  });

  await testAsync('slider path: percent = target order value / (50 x equity) x 100; preview lots match and are submitted', async () => {
    const refPrice = 28000;
    const equity = 1000;
    const floorPreview = (amount) => {
      const q = Math.floor((amount / refPrice) * 10000 + 1e-9) / 10000;
      return q * refPrice;
    };
    const env = makeEnv({ withSlider: true, equity, previewOrderValue: floorPreview });
    const lot = 0.4464; // 25% of 50 x 1000 = $12,500; $12,500 / 28,000 = 0.4464 lots
    const order = { side: 'long', lot, modelLot: lot, entry_type: 'market', entry: null, stop: 27944, target: 28100, refPrice, equity };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.plan.size_method, 'slider');
    assert.equal(r.plan.slider_percent, 25, '25% of 50x equity');
    assert.equal(r.plan.slider_method, 'percent_input');
    assert.equal(r.plan.slider_min_percent, 1);
    assert.equal(r.plan.slider_step_percent, 1);
    assert.equal(r.plan.ticket_context.size_method, 'slider');
    assert.equal(r.plan.ticket_context.slider_percent, 25);
    assert.equal(r.plan.target_lots, lot);
    assert.equal(r.plan.preview_lots, 0.4464);
    assert.equal(r.plan.preview_quantity, 0.4464);
    assert.equal(r.plan.amountUsd, null, 'slider path does not type Amount USD');
    assert.equal(r.plan.payload.quantity, '0.4464');
    assert.equal(r.plan.slider_attempts.length, 1);
    assert.equal(r.plan.slider_attempts[0].slider_percent, 25);
  });

  await testAsync('slider path: moves percent in 1% steps when preview is short and accepts within 5%', async () => {
    const refPrice = 28000;
    const equity = 1000;
    const lowPreview = (amount) => {
      const q = Math.floor(((amount * 0.9) / refPrice) * 10000 + 1e-9) / 10000;
      return q * refPrice;
    };
    const env = makeEnv({ withSlider: true, equity, previewOrderValue: lowPreview });
    const lot = 0.4464;
    const order = { side: 'long', lot, modelLot: lot, entry_type: 'market', entry: null, stop: 27944, target: 28100, refPrice, equity };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.plan.size_method, 'slider');
    assert.equal(r.plan.slider_percent, 27, 'stepped up 25% -> 26% -> 27% in 1% steps');
    assert.deepEqual(r.plan.slider_attempts.map((a) => a.slider_percent), [25, 26, 27]);
    assert.equal(r.plan.preview_lots, 0.4339);
    assert.ok(r.plan.preview_lots >= lot * 0.95 - 1e-9, 'preview within 5% of target');
    assert.ok(r.plan.preview_lots <= lot + 1e-9, 'preview not above target lot');
    assert.equal(r.plan.payload.quantity, '0.4339');
    assert.equal(r.plan.amountUsd, null);
  });

  await testAsync('small Account B room-cut size: 1% slider step cannot match; falls back to Amount USD and verifies preview', async () => {
    const refPrice = 28125;
    const equity = 1001.25;
    const lot = 0.142; // target value $3,993.75 = 7.978% of $50,062.50 buying power
    const floorPreview = (amount) => {
      const q = Math.floor((amount / refPrice) * 10000 + 1e-7) / 10000;
      return q * refPrice;
    };
    const env = makeEnv({ withSlider: true, equity, previewOrderValue: floorPreview });
    const order = { side: 'long', lot, modelLot: lot, entry_type: 'market', entry: null, stop: 27950, target: 28080, refPrice, equity };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.plan.size_method, 'amount_usd', 'slider cannot reach 15.86% with 1% steps without overshoot');
    assert.equal(r.plan.slider_percent, null);
    assert.equal(r.plan.slider_step_percent, 1);
    assert.equal(r.plan.slider_min_percent, 1);
    assert.equal(r.plan.slider_meta.target_percent, 7.98);
    assert.ok(/slider preview qty/.test(r.plan.slider_fallback_reason || ''), 'fallback reason recorded: ' + r.plan.slider_fallback_reason);
    assert.ok(r.plan.slider_attempts.length >= 2, 'tried both neighbouring percents');
    assert.ok(r.plan.slider_attempts.some((a) => a.slider_percent === 8 && a.previewQty > lot), '8% overshoots target lot');
    assert.ok(r.plan.slider_attempts.some((a) => a.slider_percent === 7 && a.previewQty < lot * 0.95), '7% is more than 5% short');
    assert.equal(r.plan.amountUsd, 3993.74, 'fallback types Amount USD for this order only');
    assert.equal(r.plan.target_lots, 0.142);
    assert.equal(r.plan.preview_lots, 0.1419, 'Vest floors Amount USD to 0.0001 lots');
    assert.equal(r.plan.preview_quantity, 0.1419);
    assert.ok(r.plan.preview_lots >= lot * 0.95 - 1e-9, 'fallback preview within 5% of target');
    assert.equal(r.plan.ticket_context.size_method, 'amount_usd');
    assert.equal(r.plan.payload.quantity, '0.1419');
  });

  await testAsync('slider minimum is 1%: a target below 1% falls back to Amount USD', async () => {
    const refPrice = 28000;
    const equity = 1001.25;
    const lot = 0.004; // $112 = 0.224% of $50,062.50
    const floorPreview = (amount) => {
      const q = Math.floor((amount / refPrice) * 10000 + 1e-7) / 10000;
      return q * refPrice;
    };
    const env = makeEnv({ withSlider: true, equity, previewOrderValue: floorPreview });
    const order = { side: 'long', lot, modelLot: lot, entry_type: 'market', entry: null, stop: 27990, target: 28020, refPrice, equity };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.plan.size_method, 'amount_usd');
    assert.match(r.plan.slider_fallback_reason, /below slider minimum 1%/, 'records that 1% is the smallest slider step: ' + r.plan.slider_fallback_reason);
    assert.equal(r.plan.slider_attempts.length, 0, 'slider not moved: 1% would overshoot the target');
    assert.equal(r.plan.amountUsd, 112);
    assert.equal(r.plan.preview_lots, 0.004);
    assert.equal(r.plan.payload.quantity, '0.004');
  });

  // ------------------------------------------------------------------
  // Vest size unit control shape (2026-12-26). The live BTC-PERP ticket no
  // longer has size-unit-select: it has a size-unit-toggle button that cycles
  // USD <-> BTC-PERP. These tests fail loudly if Vest changes the ticket again.
  // ------------------------------------------------------------------
  await testAsync('new ticket shape: size-unit-toggle clicked from BTC-PERP to USD (no size-unit-select) and BTC ticket prepares', async () => {
    const btcInstrument = { id: 'btc', data_symbol: 'BTC-PERP', display_symbol: 'BTC-PERP', tick_size: 0.1, price_decimals: 1, taker_fee_rate: 0.0001, leverage: 50, contract_size: 1, point_value_per_lot: 1 };
    const env = makeEnv({ unitShape: 'toggle', unitLabel: 'BTC-PERP', accountNumber: '1001', instrument: btcInstrument, tpslStep: 0.1 });
    assert.equal(env.byId['size-unit-select'], undefined, 'new ticket has no size-unit-select element');
    assert.equal(env.byId['size-unit-toggle'].innerText, 'BTC-PERP', 'unit starts on the base asset');
    const order = { side: 'short', lot: 0.0443, modelLot: 0.0443, entry_type: 'market', entry: null, stop: 48852.8, target: 48561.0, refPrice: 48761.0, equity: 1007.47 };
    const r = await env.exec.prepareTicket(order);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(env.byId['size-unit-toggle'].clicks, ['BTC-PERP'], 'toggle clicked exactly once to reach USD');
    assert.equal(env.byId['size-unit-toggle'].innerText, 'USD', 'unit ends on USD');
    assert.equal(r.plan.payload.symbol, 'BTC-PERP');
    assert.equal(r.plan.payload.side, 'short');
    assert.equal(r.plan.payload.quantity, '0.0443');
    assert.equal(Number(r.plan.payload.stopLosses[0].triggerPrice), 48852.8, 'BTC stop on a 0.1 tick');
    assert.equal(Number(r.plan.payload.takeProfits[0].triggerPrice), 48561, 'BTC target on a 0.1 tick');
  });

  await testAsync('new ticket shape: toggle already on USD needs no click; a different base label (NDX) also reaches USD', async () => {
    const r1 = await (async () => {
      const envUsd = makeEnv({ unitShape: 'toggle', unitLabel: 'USD' });
      const r = await envUsd.exec.prepareTicket({ side: 'long', lot: 0.0209, modelLot: 0.0209, entry_type: 'market', entry: null, stop: 28218.379465, target: 28337.743303, refPrice: 28266.125 });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(envUsd.byId['size-unit-toggle'].clicks, [], 'no click when the toggle already shows USD');
      return r;
    })();
    assert.equal(r1.ok, true);
    const envNdx = makeEnv({ unitShape: 'toggle', unitLabel: 'NAS100-PERP' });
    const r2 = await envNdx.exec.prepareTicket({ side: 'long', lot: 0.0209, modelLot: 0.0209, entry_type: 'market', entry: null, stop: 28218.379465, target: 28337.743303, refPrice: 28266.125 });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(envNdx.byId['size-unit-toggle'].innerText, 'USD', 'NDX base label cycle reaches USD');
    assert.equal(r2.plan.payload.symbol, 'NDX-USD-PERP', 'NDX payload symbol unchanged');
  });

  await testAsync('ticket-shape error: no size unit control names both testids and what is missing', async () => {
    const env = makeEnv({ unitShape: 'none' });
    const r = await env.exec.prepareTicket({ side: 'long', lot: 0.0209, modelLot: 0.0209, entry_type: 'market', entry: null, stop: 28218.379465, target: 28337.743303, refPrice: 28266.125 });
    assert.equal(r.ok, false);
    assert.match(r.error, /size unit control not found/);
    assert.match(r.error, /size-unit-select/);
    assert.match(r.error, /size-unit-toggle/);
    assert.match(r.error, /neither control is in the ticket DOM/);
  });

  await testAsync('ticket-shape error: size-unit-toggle that does not reach USD names the control and labels seen', async () => {
    const env = makeEnv({ unitShape: 'toggle', unitLabel: 'BTC-PERP', unitToggleStuck: true });
    const r = await env.exec.prepareTicket({ side: 'short', lot: 0.0443, modelLot: 0.0443, entry_type: 'market', entry: null, stop: 48852.8, target: 48561.0, refPrice: 48761.0, equity: 1007.47 });
    assert.equal(r.ok, false);
    assert.match(r.error, /size-unit-toggle/);
    assert.match(r.error, /did not reach USD/);
    assert.match(r.error, /BTC-PERP/);
  });

  await testAsync('ticket-shape error: missing size-input is named in the ready error', async () => {
    const env = makeEnv();
    delete env.byId['size-input'];
    const r = await env.exec.prepareTicket({ side: 'long', lot: 0.0209, modelLot: 0.0209, entry_type: 'market', entry: null, stop: 28218.379465, target: 28337.743303, refPrice: 28266.125 });
    assert.equal(r.ok, false);
    assert.match(r.error, /Vest ticket is not visible\/ready/);
    assert.match(r.error, /size-input missing/);
  });

  console.log(`\n${passed} executor ticket rounding tests passed.`);
})().catch((err) => {
  console.error('executor.test.cjs FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
