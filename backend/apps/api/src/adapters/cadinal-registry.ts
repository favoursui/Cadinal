import { QWAP } from './qwap-registry.js';
import type { VenueConfig } from './venue.js';

// QMS testnet deployment evidence: docs/evidence/cadinal-amm-testnet.json.
// Runtime identities are pinned; callers cannot override contract addresses.
export const CADINAL_VENUE: VenueConfig = {
  id: 'cadinal', name: 'Cadinal', wrappedGetter: 'WETH',
  factory: '0x0EBd9c9523fBD5F4DaCC7c46EC56E7e4A215792a',
  router: '0x7f627910EcD3e89aAb79519C90Cb6CAa96e327c1',
  factoryHash: '0xbab145d02e7005f0d84c6c1639d39b799b0ea16df99ebbdaf5a14d9da820b4e0',
  routerHash: '0xfe6b4e4f084ddbdc5b18047c0fb309bfbedb9940fd9de5b46fedcf99ff444899',
  tokens: QWAP.tokens,
};
