/*
 * Broker adapter registry. One adapter = one broker. The Vest adapter is the
 * reference implementation in brokers/vest/. Set BROKER_ID to choose another
 * adapter folder under brokers/ (see docs/ADAPTERS.md).
 */
import * as vest from './vest/adapter.mjs';

export const BROKERS = { vest };

export const DEFAULT_BROKER_ID = 'vest';

export function listBrokers() {
  return Object.values(BROKERS).map((b) => ({ id: b.id, name: b.name, version: b.version, description: b.description }));
}

export function getBroker(id) {
  const key = String(id || process.env.BROKER_ID || DEFAULT_BROKER_ID).trim().toLowerCase();
  const found = BROKERS[key];
  if (!found) {
    throw new Error(`unknown broker adapter "${key}" (available: ${Object.keys(BROKERS).join(', ')})`);
  }
  return found;
}

export default { BROKERS, DEFAULT_BROKER_ID, listBrokers, getBroker };
