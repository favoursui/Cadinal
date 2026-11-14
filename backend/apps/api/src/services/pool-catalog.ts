import { isAddress, zeroAddress } from 'viem';
import { CHAIN_ID, isNativeQms } from '../../../../packages/core/src/quote.js';
import { QuoteError } from '../adapters/qwap.js';
import type { QwapQuotes } from '../adapters/qwap.js';

export type PoolCatalogAdapter = Pick<QwapQuotes, 'venueId' | 'pool'> & Partial<Pick<QwapQuotes, 'liquidityTokens'>>;
export const CATALOG_PAIR_PAGE_SIZE = 6;
export const CATALOG_TIMEOUT_MS = 25_000;
type Pool = Awaited<ReturnType<QwapQuotes['pool']>> & { poolFeeBps: 30 };

// Catalogs only reviewed Cadinal deployments. External venues are never a fallback.
export class PoolCatalog {
  private active = 0;
  constructor(private readonly adapter?: PoolCatalogAdapter) {}
  async list(wallet?: string, cursor = 0) {
    if (wallet !== undefined && (!isAddress(wallet) || wallet.toLowerCase() === zeroAddress)) throw new QuoteError('INVALID_WALLET', 400);
    if (!Number.isInteger(cursor) || cursor < 0 || cursor > 495) throw new QuoteError('INVALID_POOL_CURSOR', 400);
    const base = { chainId: CHAIN_ID, venue: 'cadinal' as const };
    if (!this.adapter || this.adapter.venueId !== 'cadinal') {
      return { ...base, configured: false, pools: [] as Pool[], failures: [], partial: false, nextCursor: null, checkedPairs: 0, totalPairs: 0 };
    }
    const tokens = this.adapter.liquidityTokens;
    if (!tokens || tokens.length < 2 || tokens.length > 32 ||
      tokens.some(token => !isAddress(token.address) || token.address.toLowerCase() === zeroAddress || isNativeQms(token.address)) ||
      new Set(tokens.map(token => token.address.toLowerCase())).size !== tokens.length) throw new QuoteError('POOL_CATALOG_UNAVAILABLE');
    const pairs: [string, string][] = [];
    for (let i = 0; i < tokens.length; i++) for (let j = i + 1; j < tokens.length; j++) pairs.push([tokens[i]!.address, tokens[j]!.address]);
    if (cursor > pairs.length) throw new QuoteError('INVALID_POOL_CURSOR', 400);
    if (this.active >= 2) throw new QuoteError('POOL_CATALOG_CAPACITY_EXCEEDED');
    this.active++;
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      const pools: Pool[] = [];
      const failures: { tokenA: string; tokenB: string; error: string }[] = [];
      const end = Math.min(cursor + CATALOG_PAIR_PAGE_SIZE, pairs.length);
      for (let i = cursor; i < end; i++) {
        if (expired) throw new QuoteError('POOL_CATALOG_TIMEOUT');
        const [tokenA, tokenB] = pairs[i]!;
        try {
          const pool = await this.adapter!.pool(tokenA, tokenB, wallet);
          // Defend catalog identity even when a custom adapter is injected in tests.
          if (pool.venue !== 'cadinal' || pool.chainId !== CHAIN_ID) throw new QuoteError('POOL_IDENTITY_MISMATCH');
          pools.push({ ...pool, poolFeeBps: 30 });
        } catch (error) {
          if (error instanceof QuoteError && error.code === 'NO_DIRECT_POOL' && error.status === 404) continue;
          failures.push({ tokenA, tokenB, error: error instanceof QuoteError && /^[A-Z_]{1,80}$/.test(error.code) ? error.code : 'POOL_READ_UNAVAILABLE' });
        }
      }
      if (expired) throw new QuoteError('POOL_CATALOG_TIMEOUT');
      return { ...base, configured: true, pools, failures, partial: failures.length > 0,
        nextCursor: end < pairs.length ? end : null, checkedPairs: end - cursor, totalPairs: pairs.length };
    })().finally(() => { this.active--; });
    try {
      return await Promise.race([work, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { expired = true; reject(new QuoteError('POOL_CATALOG_TIMEOUT')); }, CATALOG_TIMEOUT_MS);
      })]);
    } finally { clearTimeout(timer); }
  }
}
