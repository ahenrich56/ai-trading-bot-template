/*
 * Vest Opening Bot - Stage 1 alert chart renderer.
 * Draws one dark trading-style chart onto a canvas:
 *   - candles from the real Vest klines for one timeframe
 *   - active FVG zones as shaded boxes
 *   - pre-market high/low and round-100 levels
 *   - the alert level highlighted in yellow
 * No external libraries, no network. Works in the browser (content script)
 * and exposes VestBotChart.drawAlertChart(canvas, options).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VestBotChart = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var W = 1280;
  var H = 740;
  var PAD_L = 72;
  var PAD_R = 122;
  var PAD_T = 116;
  var PAD_B = 64;

  var C = {
    bg: '#080c11',
    panel: '#0c1219',
    plot: '#0a1017',
    grid: '#16202b',
    gridStrong: '#1e2b3a',
    border: '#223041',
    text: '#e6edf5',
    sub: '#9fb0c3',
    muted: '#63758a',
    axis: '#8b9bb0',
    up: '#22c55e',
    down: '#f43f5e',
    upWick: '#1f9d55',
    downWick: '#c5304c',
    fvgBullFill: 'rgba(56, 189, 248, 0.13)',
    fvgBullLine: 'rgba(56, 189, 248, 0.65)',
    fvgBearFill: 'rgba(244, 114, 182, 0.13)',
    fvgBearLine: 'rgba(244, 114, 182, 0.65)',
    premarket: '#a78bfa',
    round: '#5f7186',
    alert: '#facc15',
    alertInk: '#1a1503',
    test: '#fb923c',
  };

  var UI_FONT = '"Segoe UI", "Inter", Arial, sans-serif';
  var MONO_FONT = '"Consolas", "Courier New", monospace';

  var nyFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function nyParts(ms) {
    var o = {};
    var parts = nyFmt.formatToParts(new Date(ms));
    for (var i = 0; i < parts.length; i++) o[parts[i].type] = parts[i].value;
    return {
      y: Number(o.year),
      m: Number(o.month),
      d: Number(o.day),
      H: Number(o.hour) % 24,
      M: Number(o.minute),
      S: Number(o.second),
      dateKey: o.year + '-' + o.month + '-' + o.day,
      hhmm: pad2(Number(o.hour) % 24) + ':' + o.minute,
    };
  }

  function fmtNY(ms, withDate) {
    if (ms == null || !isFinite(Number(ms))) return '—';
    var p = nyParts(Number(ms));
    return (withDate ? p.dateKey + ' ' : '') + p.hhmm + ' NY';
  }

  function fmtPrice(v) {
    var n = Number(v);
    if (!isFinite(n)) return '—';
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
  }

  function fmtAxisPrice(v) {
    return Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  }

  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function niceStep(range, targetTicks) {
    var raw = range / Math.max(1, targetTicks);
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var norm = raw / pow;
    var step;
    if (norm <= 1) step = 1;
    else if (norm <= 2) step = 2;
    else if (norm <= 2.5) step = 2.5;
    else if (norm <= 5) step = 5;
    else step = 10;
    return step * pow;
  }

  function tag(ctx, x, y, text, bg, fg, font, align) {
    ctx.font = font;
    var tw = ctx.measureText(text).width;
    var padX = 7;
    var w = tw + padX * 2;
    var h = 20;
    var tx = align === 'right' ? x - w : x;
    roundRect(ctx, tx, y - h / 2, w, h, 4);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, tx + padX, y + 0.5);
    return { x: tx, y: y - h / 2, w: w, h: h };
  }

  /*
   * options = {
   *   timeframe: '1m' | '5m' | '15m',
   *   bars: [{t,o,h,l,c,v}] ascending, closed,
   *   levels: from VestBotEngine.buildChartLevels,
   *   alert: {price, zone, level_type, level_label, test, close, close_ny, fired_at_ny},
   *   settings: {fvg_atr_multiple, ...},
   *   generated_at: ISO string or ms,
   * }
   */
  function drawAlertChart(canvas, options) {
    var opts = options || {};
    var bars = (opts.bars || []).filter(function (b) {
      return b && isFinite(b.t) && isFinite(b.o) && isFinite(b.h) && isFinite(b.l) && isFinite(b.c);
    });
    var tf = opts.timeframe || '1m';
    var tfMs = tf === '15m' ? 15 * 60000 : tf === '5m' ? 5 * 60000 : 60000;
    var levels = (opts.levels || []).slice();
    var alert = opts.alert || null;
    var settings = opts.settings || {};
    var genMs = opts.generated_at != null ? new Date(opts.generated_at).getTime() : Date.now();
    if (!isFinite(genMs)) genMs = Date.now();

    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext('2d');

    // Background
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, W, H);

    // ----- Header -----
    var n = bars.length;
    var tfUpper = tf.toUpperCase();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = C.text;
    ctx.font = '700 21px ' + UI_FONT;
    ctx.fillText('VEST NAS100-PERP  ·  ' + tfUpper, 24, 31);
    ctx.fillStyle = C.sub;
    ctx.font = '13px ' + UI_FONT;
    var alertLabel = alert ? alert.level_label || alert.level_type || 'alert' : 'alert';
    var alertTime = alert ? alert.close_ny || alert.fired_at_ny || '' : '';
    ctx.fillText(
      (alert && alert.test ? 'FORCED TEST ALERT' : 'ALERT') +
        '  ·  ' +
        alertLabel +
        (alertTime ? '  ·  ' + alertTime : '') +
        '  ·  ' + n + ' closed bars',
      24,
      53
    );
    if (opts.title_note) {
      ctx.fillStyle = C.muted;
      ctx.font = '12px ' + UI_FONT;
      ctx.fillText(String(opts.title_note).slice(0, 130), 24, 71);
    }

    // Top-right summary
    if (alert) {
      ctx.textAlign = 'right';
      ctx.fillStyle = C.alert;
      ctx.font = '700 16px ' + MONO_FONT;
      ctx.fillText('ALERT LEVEL  ' + fmtPrice(alert.price), W - 24, 31);
      ctx.fillStyle = C.sub;
      ctx.font = '12px ' + UI_FONT;
      var closeTxt = alert.close != null ? '  ·  candle close ' + fmtPrice(alert.close) : '';
      ctx.fillText((alert.test ? 'test · not a live touch' : 'yellow line = alert level') + closeTxt, W - 24, 51);
    }

    // Legend
    var lx = 24;
    var ly = 94;
    function legend(color, text, lineStyle) {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 2;
      if (lineStyle === 'dash') {
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(lx, ly);
        ctx.lineTo(lx + 18, ly);
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (lineStyle === 'dot') {
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(lx, ly);
        ctx.lineTo(lx + 18, ly);
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        ctx.fillRect(lx, ly - 4, 18, 8);
      }
      ctx.font = '12px ' + UI_FONT;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = C.sub;
      ctx.fillText(text, lx + 24, ly + 1);
      lx += 24 + ctx.measureText(text).width + 16;
      ctx.restore();
    }
    legend(C.fvgBullFill.replace('0.13', '0.85'), 'FVG bullish', 'box');
    legend(C.fvgBearFill.replace('0.13', '0.85'), 'FVG bearish', 'box');
    legend(C.premarket, 'Pre-market H/L', 'dash');
    legend(C.round, 'Round 100', 'dot');
    legend(C.alert, 'Alert level', 'line');

    if (n < 1) {
      ctx.fillStyle = C.sub;
      ctx.font = '14px ' + UI_FONT;
      ctx.textAlign = 'center';
      ctx.fillText('No closed bars available for this timeframe.', W / 2, H / 2);
      return canvas;
    }

    // ----- Price range -----
    var lo = Infinity;
    var hi = -Infinity;
    for (var i = 0; i < n; i++) {
      if (bars[i].l < lo) lo = bars[i].l;
      if (bars[i].h > hi) hi = bars[i].h;
    }
    // Keep the alert level and pre-market lines in view.
    for (var l = 0; l < levels.length; l++) {
      var lv = levels[l];
      if (lv.kind === 'premarket_high' || lv.kind === 'premarket_low') {
        if (isFinite(lv.price)) {
          lo = Math.min(lo, lv.price);
          hi = Math.max(hi, lv.price);
        }
      }
    }
    if (alert) {
      if (isFinite(alert.price)) {
        lo = Math.min(lo, alert.price);
        hi = Math.max(hi, alert.price);
      }
      if (alert.zone) {
        if (isFinite(alert.zone.low)) lo = Math.min(lo, alert.zone.low);
        if (isFinite(alert.zone.high)) hi = Math.max(hi, alert.zone.high);
      }
    }
    if (!(hi > lo)) {
      hi = lo + 1;
      lo = lo - 1;
    }
    var span = hi - lo;
    lo -= span * 0.06;
    hi += span * 0.06;
    var range = hi - lo;

    var plotX = PAD_L;
    var plotY = PAD_T;
    var plotW = W - PAD_L - PAD_R;
    var plotH = H - PAD_T - PAD_B;
    var step = plotW / n;

    function yOf(v) {
      return plotY + ((hi - v) / range) * plotH;
    }
    function xCenter(i) {
      return plotX + (i + 0.5) * step;
    }
    function inView(v) {
      return v >= lo && v <= hi;
    }

    // Plot background
    ctx.fillStyle = C.plot;
    ctx.fillRect(plotX, plotY, plotW, plotH);

    // Horizontal grid + price axis
    var pStep = niceStep(range, 7);
    var firstP = Math.ceil(lo / pStep) * pStep;
    ctx.font = '12px ' + MONO_FONT;
    ctx.textBaseline = 'middle';
    for (var pr = firstP; pr <= hi + pStep * 0.001; pr += pStep) {
      var py = yOf(pr);
      if (py < plotY - 1 || py > plotY + plotH + 1) continue;
      ctx.strokeStyle = C.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plotX, Math.round(py) + 0.5);
      ctx.lineTo(plotX + plotW, Math.round(py) + 0.5);
      ctx.stroke();
      ctx.fillStyle = C.axis;
      ctx.textAlign = 'left';
      ctx.fillText(fmtAxisPrice(pr), plotX + plotW + 10, py);
    }

    // Vertical grid + time axis
    var tickCount = Math.min(7, Math.max(2, Math.floor(plotW / 150)));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    var lastDateKey = null;
    for (var ti = 0; ti < tickCount; ti++) {
      var bi = Math.round((ti / (tickCount - 1)) * (n - 1));
      var bx = xCenter(bi);
      ctx.strokeStyle = C.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(bx) + 0.5, plotY);
      ctx.lineTo(Math.round(bx) + 0.5, plotY + plotH);
      ctx.stroke();
      var p = nyParts(bars[bi].t);
      ctx.fillStyle = C.axis;
      ctx.font = '12px ' + MONO_FONT;
      ctx.fillText(p.hhmm, bx, plotY + plotH + 12);
      if (ti === 0 || p.dateKey !== lastDateKey) {
        ctx.fillStyle = C.muted;
        ctx.font = '11px ' + UI_FONT;
        ctx.fillText(p.dateKey.slice(5), bx, plotY + plotH + 27);
        lastDateKey = p.dateKey;
      }
    }

    // Plot clip
    ctx.save();
    ctx.beginPath();
    ctx.rect(plotX, plotY, plotW, plotH);
    ctx.clip();

    // Helper: x where a 1m-zone created at createdBarT starts on this chart.
    // It starts at the first visible bar that closes at or after creation.
    function zoneStartX(createdBarT) {
      if (createdBarT == null) return plotX;
      var idx = -1;
      for (var k = 0; k < n; k++) {
        if (bars[k].t + tfMs >= createdBarT) {
          idx = k;
          break;
        }
      }
      if (idx < 0) return plotX + plotW;
      return plotX + Math.max(0, idx - 0.5) * step;
    }

    // 1. FVG boxes
    var fvgLevels = levels.filter(function (x) {
      return x.kind === 'fvg';
    });
    var fvgLabels = [];
    for (var fi = 0; fi < fvgLevels.length; fi++) {
      var z = fvgLevels[fi];
      if (!(z.high > z.low)) continue;
      if (z.high < lo || z.low > hi) continue;
      var zx1 = Math.max(plotX, zoneStartX(z.created_bar_time));
      var zx2 = plotX + plotW;
      if (zx2 - zx1 < 2) continue;
      var zy1 = Math.max(plotY, Math.min(plotY + plotH, yOf(z.high)));
      var zy2 = Math.max(plotY, Math.min(plotY + plotH, yOf(z.low)));
      var bull = z.dir === 'bullish';
      ctx.fillStyle = bull ? C.fvgBullFill : C.fvgBearFill;
      ctx.fillRect(zx1, zy1, zx2 - zx1, zy2 - zy1);
      ctx.strokeStyle = bull ? C.fvgBullLine : C.fvgBearLine;
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(zx1) + 0.5, Math.round(zy1) + 0.5, Math.max(1, Math.round(zx2 - zx1) - 1), Math.max(1, Math.round(zy2 - zy1) - 1));
      if (Math.abs(zy2 - zy1) >= 14) {
        fvgLabels.push({ x: zx1 + 4, y: (zy1 + zy2) / 2, bull: bull });
      }
    }

    // 2. Round 100 levels
    for (var ri = 0; ri < levels.length; ri++) {
      var rl = levels[ri];
      if (rl.kind !== 'round_100' || !isFinite(rl.price) || !inView(rl.price)) continue;
      var ry = yOf(rl.price);
      ctx.save();
      ctx.strokeStyle = C.round;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 4]);
      ctx.beginPath();
      ctx.moveTo(plotX, Math.round(ry) + 0.5);
      ctx.lineTo(plotX + plotW, Math.round(ry) + 0.5);
      ctx.stroke();
      ctx.restore();
      if (!(alert && isFinite(alert.price) && Math.abs(rl.price - alert.price) < range * 0.018)) {
        ctx.font = '11px ' + MONO_FONT;
        ctx.fillStyle = C.muted;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'bottom';
        ctx.fillText('100 · ' + fmtAxisPrice(rl.price), plotX + plotW - 6, ry - 3);
      }
    }

    // 3. Pre-market high/low
    for (var pi = 0; pi < levels.length; pi++) {
      var pl = levels[pi];
      if (pl.kind !== 'premarket_high' && pl.kind !== 'premarket_low') continue;
      if (!isFinite(pl.price) || !inView(pl.price)) continue;
      var pmy = yOf(pl.price);
      ctx.save();
      ctx.strokeStyle = C.premarket;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      ctx.moveTo(plotX, Math.round(pmy) + 0.5);
      ctx.lineTo(plotX + plotW, Math.round(pmy) + 0.5);
      ctx.stroke();
      ctx.restore();
      var pmText = (pl.kind === 'premarket_high' ? 'PM HIGH  ' : 'PM LOW  ') + fmtPrice(pl.price);
      var pmOnRight = pmy < plotY + 38;
      tag(
        ctx,
        plotX + plotW - 8,
        pmOnRight ? pmy + 16 : pmy - 16,
        pmText,
        'rgba(88, 66, 160, 0.92)',
        '#f3eeff',
        '600 11px ' + MONO_FONT,
        'right'
      );
    }

    // 4. Candles
    var bodyW = Math.max(1.5, Math.min(15, step * 0.64));
    for (var ci = 0; ci < n; ci++) {
      var b = bars[ci];
      var cx = xCenter(ci);
      var up = b.c >= b.o;
      var color = up ? C.up : C.down;
      var wickColor = up ? C.upWick : C.downWick;
      var yHigh = yOf(b.h);
      var yLow = yOf(b.l);
      var yOpen = yOf(b.o);
      var yClose = yOf(b.c);

      ctx.strokeStyle = wickColor;
      ctx.lineWidth = Math.max(1, Math.min(1.6, step * 0.12));
      ctx.beginPath();
      ctx.moveTo(Math.round(cx) + 0.5, yHigh);
      ctx.lineTo(Math.round(cx) + 0.5, yLow);
      ctx.stroke();

      var top = Math.min(yOpen, yClose);
      var hgt = Math.abs(yClose - yOpen);
      if (hgt < 1) hgt = 1;
      ctx.fillStyle = color;
      ctx.fillRect(cx - bodyW / 2, top, bodyW, hgt);
    }

    // FVG labels on top of the candles so they stay readable.
    for (var fl = 0; fl < fvgLabels.length; fl++) {
      var flb = fvgLabels[fl];
      tag(
        ctx,
        flb.x,
        flb.y,
        flb.bull ? 'FVG BULL' : 'FVG BEAR',
        'rgba(8, 12, 17, 0.82)',
        flb.bull ? C.fvgBullLine : C.fvgBearLine,
        '700 10px ' + UI_FONT
      );
    }

    // 5. Alert zone + yellow alert level (always on top of candles)
    if (alert) {
      if (alert.zone) {
        var azx1 = Math.max(plotX, zoneStartX(alert.created_bar_time != null ? alert.created_bar_time : null));
        // For an FVG alert, start the yellow zone at its first touched alert bar;
        // for the forced test there is no created time, so span the plot.
        if (alert.created_bar_time == null) azx1 = plotX;
        var azx2 = plotX + plotW;
        var azy1 = Math.max(plotY, Math.min(plotY + plotH, yOf(alert.zone.high)));
        var azy2 = Math.max(plotY, Math.min(plotY + plotH, yOf(alert.zone.low)));
        if (azy2 > azy1) {
          ctx.fillStyle = 'rgba(250, 204, 21, 0.12)';
          ctx.fillRect(azx1, azy1, azx2 - azx1, azy2 - azy1);
          ctx.save();
          ctx.strokeStyle = 'rgba(250, 204, 21, 0.8)';
          ctx.lineWidth = 1.2;
          ctx.setLineDash([6, 4]);
          ctx.strokeRect(Math.round(azx1) + 0.5, Math.round(azy1) + 0.5, Math.max(1, azx2 - azx1 - 1), Math.max(1, azy2 - azy1 - 1));
          ctx.restore();
        }
      }
      if (isFinite(alert.price) && inView(alert.price)) {
        var ay = yOf(alert.price);
        ctx.save();
        ctx.strokeStyle = C.alert;
        ctx.lineWidth = 2.6;
        ctx.shadowColor = 'rgba(250, 204, 21, 0.55)';
        ctx.shadowBlur = 8;
        ctx.beginPath();
        ctx.moveTo(plotX, Math.round(ay) + 0.5);
        ctx.lineTo(plotX + plotW, Math.round(ay) + 0.5);
        ctx.stroke();
        ctx.restore();
        // Alert badge inside plot, top-left if the line is too close to top.
        var atY = Math.max(plotY + 16, Math.min(plotY + plotH - 16, ay - 20));
        var aTag = tag(
          ctx,
          plotX + plotW - 10,
          atY,
          (alert.test ? 'TEST · ' : 'ALERT · ') + fmtPrice(alert.price),
          C.alert,
          C.alertInk,
          '700 12px ' + MONO_FONT,
          'right'
        );
        if (Math.abs(atY - ay) > 26) {
          ctx.save();
          ctx.strokeStyle = C.alert;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(aTag.x + aTag.w / 2, atY + 10);
          ctx.lineTo(aTag.x + aTag.w / 2, ay);
          ctx.stroke();
          ctx.restore();
        }
      }
      // Mark the alert candle with a small yellow triangle above its high (last bar on 1m).
      if (tf === '1m') {
        var lastB = bars[n - 1];
        var mx = xCenter(n - 1);
        var my = Math.max(plotY + 8, yOf(lastB.h) - 14);
        ctx.fillStyle = C.alert;
        ctx.beginPath();
        ctx.moveTo(mx, my + 7);
        ctx.lineTo(mx - 5, my - 2);
        ctx.lineTo(mx + 5, my - 2);
        ctx.closePath();
        ctx.fill();
      }
    }

    ctx.restore(); // end plot clip

    // Plot border
    ctx.strokeStyle = C.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(plotX + 0.5, plotY + 0.5, plotW - 1, plotH - 1);

    // Price axis background strip
    ctx.fillStyle = C.bg;
    ctx.fillRect(plotX + plotW + 1, plotY, PAD_R - 2, plotH + 1);
    // Redraw axis labels over the strip
    ctx.font = '12px ' + MONO_FONT;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (var pr2 = firstP; pr2 <= hi + pStep * 0.001; pr2 += pStep) {
      var py2 = yOf(pr2);
      if (py2 < plotY - 1 || py2 > plotY + plotH + 1) continue;
      ctx.fillStyle = C.axis;
      ctx.fillText(fmtAxisPrice(pr2), plotX + plotW + 10, py2);
    }
    // Yellow alert tag on the price axis
    if (alert && isFinite(alert.price) && inView(alert.price)) {
      var ay2 = Math.max(plotY + 11, Math.min(plotY + plotH - 11, yOf(alert.price)));
      roundRect(ctx, plotX + plotW + 4, ay2 - 10, PAD_R - 12, 20, 4);
      ctx.fillStyle = C.alert;
      ctx.fill();
      ctx.fillStyle = C.alertInk;
      ctx.font = '700 12px ' + MONO_FONT;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(fmtPrice(alert.price), plotX + plotW + 10, ay2 + 0.5);
    }

    // ----- Footer -----
    ctx.fillStyle = C.muted;
    ctx.font = '11px ' + UI_FONT;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    var mult = settings.fvg_atr_multiple != null ? settings.fvg_atr_multiple : 0.5;
    ctx.fillText(
      'Vest klines NDX-USD-PERP · read-only Stage 1 · FVG min gap ' + mult + '×ATR(14) · lines: pre-market / round 100 / FVG / alert',
      24,
      H - 16
    );
    ctx.textAlign = 'right';
    ctx.fillText('drawn ' + fmtNY(genMs, true), W - 24, H - 16);

    return canvas;
  }

  return {
    WIDTH: W,
    HEIGHT: H,
    drawAlertChart: drawAlertChart,
    fmtPrice: fmtPrice,
  };
});
