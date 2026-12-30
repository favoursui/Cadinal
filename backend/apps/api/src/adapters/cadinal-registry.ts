import { QWAP } from './qwap-registry.js';
import type { VenueConfig } from './venue.js';

// First block with the pinned factory runtime on the reset QMS testnet.
export const CADINAL_FACTORY_BLOCK = 78_942n;

// QMS testnet block 223436. Both runtimes matched the Cadinal AMM testnet2 deployment plan.
// Runtime identities are pinned; callers cannot override contract addresses.
export const CADINAL_VENUE: VenueConfig = {
  id: 'cadinal', name: 'Cadinal', wrappedGetter: 'WETH',
  factory: '0x0EBd9c9523fBD5F4DaCC7c46EC56E7e4A215792a',
  router: '0x7f627910EcD3e89aAb79519C90Cb6CAa96e327c1',
  factoryHash: '0x5fad43fd93b2fa69bcfbaade36a9efad3aa62d24cdf038b1288f34542a3a449f',
  routerHash: '0x147eb2d0ac7320e60dcc5cf06be48dd9f6343502b05e76c6cac47d5bf8b19277',
  tokens: QWAP.tokens,
};
