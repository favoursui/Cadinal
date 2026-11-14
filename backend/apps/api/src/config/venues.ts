import { CADINAL_VENUE } from '../adapters/cadinal-registry.js';
import { QWAP_VENUE } from '../adapters/venue.js';
import type { VenueConfig } from '../adapters/venue.js';

export function configuredVenues(env: NodeJS.ProcessEnv = process.env): VenueConfig[] {
  for (const key of ['QWAP_QUOTES_ENABLED', 'CADINAL_QUOTES_ENABLED']) {
    if (env[key] !== undefined && !['true', 'false'].includes(env[key]!)) throw new Error(`${key} must be true or false`);
  }
  return [...(env.QWAP_QUOTES_ENABLED === 'true' ? [QWAP_VENUE] : []),
    ...(env.CADINAL_QUOTES_ENABLED === 'true' ? [CADINAL_VENUE] : [])];
}
