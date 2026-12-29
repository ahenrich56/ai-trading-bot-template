/*
 * Instrument switch for the Vest paper loop (Account A, paper mode only).
 *
 * The paper bot default is NAS100-PERP (NDX-USD-PERP, the original setup).
 * A different instrument can be selected for the paper loop without touching
 * the NDX/NAS100 live-alert config or the extension:
 *
 *   1. data/instrument.json  ->  {"instrument":"btc","since":"...","note":"..."}
 *      or run the CLI: node lib/instrument.mjs btc
 *      or set env VEST_BOT_INSTRUMENT=btc (env wins over the file).
 *   2. Restart the server (node server.mjs).
 *   3. Restore NDX: node lib/instrument.mjs ndx  (or delete the file) and restart.
 *
 * Precedence: env VEST_BOT_INSTRUMENT > data/instrument.json > default 'ndx'.
 * Paper only: this never changes the live order symbol in brokers/vest/extension/lib/risk.js.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DATA_ROOT = path.resolve(process.env.VEST_BOT_DATA || path.join(PROJECT_ROOT, 'data'));

export const DEFAULT_INSTRUMENT_ID = 'ndx';
export const INSTRUMENT_FILE = 'instrument.json';

export const INSTRUMENTS = {
  ndx: {
    id: 'ndx',
    label: 'NAS100-PERP',
    display_symbol: 'NAS100-PERP',
    data_symbol: 'NDX-USD-PERP',
    asset: 'index',
    hours: 'market week',
    round_step: 100,
    // Premarket high/low: same NY day, built 04:00-09:30 ET, used 04:00-16:00 ET.
    session_levels: 'premarket',
    // Vest /v3/exchangeInfo takerFee for NDX-USD-PERP.
    taker_fee_rate: 0.000025,
    slippage_buffer_points: 2,
    tick_size: 0.25,
    price_decimals: 2,
    leverage: 50,
    lot_step: 0.0001,
    min_lot: 0.0001,
    max_lot: 1000,
    contract_size: 1,
    point_value_per_lot: 1,
    sizing_rule: 'room_fraction',
    target_rule: 'round_25_min_0_5r',
    target_rule_label: 'round 25 (min 0.5R)',
    // Bar ids stay eval-5m-<barT> so the existing NDX ledger keeps its ids.
    id_prefix: '',
    note: 'Original NAS100 setup: round-100 touch, 5m FVG retest, premarket high/low.',
  },
  btc: {
    id: 'btc',
    label: 'BTC-PERP',
    display_symbol: 'BTC-PERP',
    data_symbol: 'BTC-PERP',
    asset: 'crypto',
    hours: '24/7',
    // Vest BTC-PERP (Vest BTC Perpetual Future, quote USDC, asset crypto).
    // Confirmed from /v3/exchangeInfo and /v2/klines?symbol=BTC-PERP.
    round_step: 500,
    round_steps: [500, 1000],
    // Crypto has no premarket: the third setup uses the session (prior UTC day) high/low.
    session_levels: 'prior_day',
    taker_fee_rate: 0.0001,
    maker_fee_rate: 0,
    slippage_buffer_points: 2,
    tick_size: 0.1,
    price_decimals: 1,
    leverage: 50,
    lot_step: 0.0001,
    min_lot: 0.0001,
    max_lot: 1000,
    contract_size: 1,
    point_value_per_lot: 1,
    fee_per_side: 0.0001,
    sizing_rule: 'power_25_percent_room_cut',
    sizing_power_percent: 25,
    target_rule: 'round_500_min_0_5r_tick_0_1',
    target_rule_label: 'round 500/1000 level (min 0.5R, tick 0.1)',
    setup_profile: 'btc-round500-v1',
    id_prefix: 'btc-',
    note: 'BTC-PERP branch (NDX closed): round-500/1000 levels, 5m FVG retest, session high/low (prior UTC day). 24/7. One BTC position at a time. 50x, taker 0.0001 per side, 25% of 50x equity cut to room.',
  },
};

export function resolveInstrument(id) {
  const key = String(id === undefined || id === null ? '' : id).trim().toLowerCase();
  if (!key) return null;
  const found = INSTRUMENTS[key];
  if (found) return { ...found };
  // Accept symbol aliases such as "BTC-PERP" or "NDX-USD-PERP".
  const up = key.toUpperCase();
  for (const inst of Object.values(INSTRUMENTS)) {
    if (up === inst.id.toUpperCase() || up === inst.data_symbol || up === inst.display_symbol) return { ...inst };
  }
  return null;
}

function readInstrumentFile(dataRoot) {
  const file = path.join(dataRoot, INSTRUMENT_FILE);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const id = parsed && typeof parsed === 'object' ? (parsed.instrument || parsed.id || parsed.symbol) : parsed;
    return { id: id ? String(id) : '', file, raw: parsed };
  } catch (err) {
    return { id: '', file, raw: null, missing: !err || err.code === 'ENOENT' };
  }
}

/* Active paper-loop instrument for the server. Never throws: unknown values
 * fall back to NDX and keep the reason in `source`. */
export function loadInstrument(dataRoot) {
  const root = dataRoot || DEFAULT_DATA_ROOT;
  const envId = process.env.VEST_BOT_INSTRUMENT;
  if (envId && String(envId).trim()) {
    const inst = resolveInstrument(envId);
    if (inst) return { ...inst, source: 'env:VEST_BOT_INSTRUMENT', configured_at: null, file: path.join(root, INSTRUMENT_FILE) };
    const fb = resolveInstrument(DEFAULT_INSTRUMENT_ID);
    return { ...fb, source: 'env:VEST_BOT_INSTRUMENT (unknown "' + String(envId).slice(0, 40) + '", default ndx)', configured_at: null, file: path.join(root, INSTRUMENT_FILE) };
  }
  const fromFile = readInstrumentFile(root);
  if (fromFile.id) {
    const inst = resolveInstrument(fromFile.id);
    if (inst) {
      return {
        ...inst,
        source: 'file:' + INSTRUMENT_FILE,
        configured_at: fromFile.raw && typeof fromFile.raw === 'object' ? (fromFile.raw.since || null) : null,
        note_override: fromFile.raw && typeof fromFile.raw === 'object' && fromFile.raw.note ? String(fromFile.raw.note).slice(0, 300) : null,
        file: fromFile.file,
      };
    }
    const fb = resolveInstrument(DEFAULT_INSTRUMENT_ID);
    return { ...fb, source: 'file:' + INSTRUMENT_FILE + ' (unknown "' + String(fromFile.id).slice(0, 40) + '", default ndx)', configured_at: null, file: fromFile.file };
  }
  const fb = resolveInstrument(DEFAULT_INSTRUMENT_ID);
  return { ...fb, source: fromFile.missing ? 'default ndx (no ' + INSTRUMENT_FILE + ')' : 'default ndx (invalid ' + INSTRUMENT_FILE + ')', configured_at: null, file: fromFile.file };
}

export function saveInstrument(dataRoot, id, extra) {
  const inst = resolveInstrument(id);
  if (!inst) throw new Error('unknown instrument: ' + String(id) + ' (use one of: ' + Object.keys(INSTRUMENTS).join(', ') + ')');
  const root = dataRoot || DEFAULT_DATA_ROOT;
  fs.mkdirSync(root, { recursive: true });
  const payload = {
    instrument: inst.id,
    symbol: inst.data_symbol,
    display_symbol: inst.display_symbol,
    asset: inst.asset,
    hours: inst.hours,
    since: new Date().toISOString(),
    note: extra || inst.note,
  };
  const file = path.join(root, INSTRUMENT_FILE);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return { file, payload, instrument: inst };
}

export function instrumentForSymbol(symbol) {
  const up = String(symbol || '').trim().toUpperCase();
  if (!up) return null;
  for (const inst of Object.values(INSTRUMENTS)) {
    if (up === inst.data_symbol || up === inst.display_symbol) return { ...inst };
  }
  if (up.includes('BTC')) return { ...INSTRUMENTS.btc };
  if (up.includes('NDX') || up.includes('NAS100')) return { ...INSTRUMENTS.ndx };
  return null;
}

/* CLI: node lib/instrument.mjs btc|ndx|status [--data <dir>] [--note "..."] */
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  let dataRoot = DEFAULT_DATA_ROOT;
  let note = null;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--data' && args[i + 1]) { dataRoot = path.resolve(args[++i]); continue; }
    if (args[i] === '--note' && args[i + 1]) { note = args[++i]; continue; }
    rest.push(args[i]);
  }
  const cmd = (rest[0] || 'status').toLowerCase();
  if (cmd === 'status') {
    const cur = loadInstrument(dataRoot);
    console.log(JSON.stringify({ active: cur.id, data_symbol: cur.data_symbol, display_symbol: cur.display_symbol, source: cur.source, configured_at: cur.configured_at, file: cur.file }, null, 2));
  } else {
    try {
      const saved = saveInstrument(dataRoot, cmd, note);
      console.log('paper loop instrument set to ' + saved.instrument.id + ' (' + saved.instrument.data_symbol + ').');
      console.log('Wrote ' + saved.file);
      console.log('Restart the server to apply: stop node server.mjs, then start it again.');
    } catch (err) {
      console.error(String((err && err.message) || err));
      process.exitCode = 1;
    }
  }
}
