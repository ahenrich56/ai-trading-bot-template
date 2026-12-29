/*
 * Vest Markets reference broker adapter.
 *
 * This folder is the reference implementation for one broker. It holds the
 * broker-specific parts of the bot:
 *   - adapter.mjs          this file: broker metadata, page URLs, kline source,
 *                          execution assumptions and example account config
 *   - extension/           the Chrome MV3 extension that reads the signed-in
 *                          Vest page and drives its own order ticket
 *
 * The shared server (server.mjs + lib/) never holds broker credentials and
 * never sends an order by itself. Live orders only happen inside the Vest
 * page's own ticket UI in extension/lib/executor.js.
 *
 * Copy this folder to brokers/<your-broker>/ to plug in another broker, then
 * set BROKER_ID=<your-broker>. See docs/ADAPTERS.md for the contract.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const id = 'vest';
export const name = 'Vest Markets (reference adapter)';
export const version = '1.0.0';
export const description =
  'Vest Markets perpetuals on next.vestmarkets.com: public klines for candles, signed-in page snapshots for accounts/quotes, and DOM order-ticket automation through the bundled Chrome extension.';

/* Markets the adapter knows about. The server paper loop and the extension
 * branch switch use these paths and symbols. */
export const page = {
  origin: 'https://next.vestmarkets.com',
  markets: {
    ndx: { path: '/trade/NAS100-PERP', label: 'NAS100-PERP' },
    btc: { path: '/trade/BTC-PERP', label: 'BTC-PERP' },
  },
};

/* Public candle endpoint. Override with VEST_BOT_KLINES_URL for a mock or a
 * different gateway (tests point this at a local stub). */
export const klines = {
  baseUrl: process.env.VEST_BOT_KLINES_URL || 'https://api-gateway.hz.vestmarkets.com/v2/klines',
  symbols: { ndx: 'NDX-USD-PERP', btc: 'BTC-PERP' },
  intervals: ['1m', '5m', '15m'],
};

/* How this adapter executes orders. mode "browser-extension" means the local
 * server has no order endpoint: the extension fills the broker's own ticket in
 * the signed-in browser tab (see brokers/vest/extension/). */
export const execution = {
  mode: 'browser-extension',
  extensionDir: path.join(__dirname, 'extension'),
  extensionManifest: path.join(__dirname, 'extension', 'manifest.json'),
  localServerUrl: 'http://127.0.0.1:5288',
  leverage: 50,
  lotStep: 0.0001,
  minLot: 0.0001,
  priceStepNdx: 0.25,
  priceStepBtc: 0.1,
};

/* Example account identifiers for the two-account reference setup.
 * These are PLACEHOLDERS, not real accounts. Replace them with your own
 * broker account IDs before any live use. The live arming gate compares the
 * selected ticket account against these IDs (extension/lib/risk.js). */
export const accounts = {
  primary: {
    role: 'primary',
    number: '1001',
    id: '00000000-0000-4000-8000-000000001001',
    accountType: 'Funded',
    note: 'Example primary account used by the paper-copied live route and the AI entry filter.',
  },
  secondary: {
    role: 'secondary',
    number: '1002',
    id: '00000000-0000-4000-8000-000000001002',
    accountType: 'Funded',
    note: 'Example secondary account with the legacy 20% power size rule and $995 example floor.',
  },
};

/* Risk defaults used by the reference adapter. These are example values from
 * the Vest reference setup; change them in extension/lib/risk.js for your own
 * account rules. Risk logic itself is tested in tests/stage23.test.cjs. */
export const riskDefaults = {
  liveEquityFloorUsd: 995,
  simBFloorUsd: 990,
  fixedRiskUsd: 5,
  ndxTakerFeeRate: 0.000025,
  btcTakerFeeRate: 0.0001,
  ndxSymbol: 'NDX-USD-PERP',
  btcSymbol: 'BTC-PERP',
};

/* Broker contract functions used by shared code. */

export function klinesUrl({ symbol = klines.symbols.ndx, interval = '1m', limit = 500 } = {}) {
  const base = String(process.env.VEST_BOT_KLINES_URL || klines.baseUrl).replace(/\/+$/, '');
  const n = Math.max(1, Math.min(1000, Number(limit) || 500));
  return `${base}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${n}`;
}

/* Map a page path to its branch id (ndx | btc), or null. */
export function marketForPath(pathname) {
  const p = String(pathname || '').split('?')[0];
  for (const [key, m] of Object.entries(page.markets)) {
    if (p === m.path) return key;
  }
  return null;
}

/* Map a data symbol to its branch id (ndx | btc), or null. */
export function marketForSymbol(symbol) {
  const up = String(symbol || '').trim().toUpperCase();
  for (const [key, s] of Object.entries(klines.symbols)) {
    if (up === s.toUpperCase()) return key;
  }
  return null;
}

export default { id, name, version, description, page, klines, execution, accounts, riskDefaults, klinesUrl, marketForPath, marketForSymbol };
