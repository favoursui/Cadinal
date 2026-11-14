import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Address, Hex } from 'viem';
import { buildApp } from '../src/app.js';
import { QuoteError } from '../src/adapters/qwap.js';
import { PoolCatalog, CATALOG_TIMEOUT_MS } from '../src/services/pool-catalog.js';
import type { PoolCatalogAdapter } from '../src/services/pool-catalog.js';
const wallet: Address = `0x${'7'.repeat(40)}`;
const address = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
function adapter(venueId = 'cadinal', count = 3) {
  const tokens = Array.from({ length: count }, (_, i) => ({ address: address(i + 1), symbol: `T${i}`, decimals: 18 }));
  const calls: [string, string, string | undefined][] = [];
  const pool: PoolCatalogAdapter['pool'] = async (tokenA, tokenB, owner) => {
    calls.push([tokenA, tokenB, owner]);
    return { chainId: 19480, venue: venueId, venueName: 'Cadinal', pool: address(100), factory: address(101), router: address(102),
      token0: tokens.find(t => t.address === tokenA)!, token1: tokens.find(t => t.address === tokenB)!,
      reserve0: '1000', reserve1: '2000', totalSupply: '100',
      position: owner ? { wallet: owner as Address, lpBalance: '10', shareBps: '1000', estimatedAmount0: '100', estimatedAmount1: '200', estimateBasis: 'pro-rata-reserves', executable: false } : null,
      blockNumber: '42', blockHash: `0x${'a'.repeat(64)}` as Hex, observedAt: new Date(1800000000000).toISOString(),
    };
  };
  return { venueId, liquidityTokens: tokens, pool, calls };
}
test('catalog is empty and unconfigured when Cadinal is absent, never falls back to QWAP', async t => {
  for (const pools of [[], [adapter('qwap')]]) {
    const app = await buildApp({ pools }); t.after(() => app.close());
    const response = await app.inject('/v1/liquidity/pools');
    assert.equal(response.statusCode, 200);
    const data = response.json();
    assert.equal(data.chainId, 19480); assert.equal(data.venue, 'cadinal'); assert.equal(data.configured, false);
    assert.deepEqual(data.pools, []); assert.deepEqual(data.failures, []); assert.equal(data.partial, false);
    assert.equal(data.nextCursor, null); assert.equal(pools[0]?.calls.length ?? 0, 0);
  }
});
test('catalog reads only trusted Cadinal token pairs sequentially and includes wallet positions', async t => {
  const cadinal = adapter(), qwap = adapter('qwap');
  const app = await buildApp({ pools: [qwap, cadinal] }); t.after(() => app.close());
  const response = await app.inject(`/v1/liquidity/pools?wallet=${wallet}`);
  assert.equal(response.statusCode, 200);
  const data = response.json();
  assert.equal(data.configured, true); assert.equal(data.pools.length, 3); assert.equal(data.totalPairs, 3);
  assert.equal(data.checkedPairs, 3); assert.equal(data.nextCursor, null); assert.equal(data.partial, false);
  assert.equal(data.pools[0].poolFeeBps, 30); assert.equal(data.pools[0].position.wallet, wallet);
  assert.equal(cadinal.calls.length, 3); assert.equal(qwap.calls.length, 0);
  assert.equal(response.headers['cache-control'], 'no-store');
});
test('missing pairs are omitted but failed reads remain explicit, with sanitized errors', async () => {
  const fixture = adapter(); let attempt = 0;
  const catalog = new PoolCatalog({ ...fixture, pool: async (...args) => {
    attempt++;
    if (attempt === 1) throw new QuoteError('NO_DIRECT_POOL', 404);
    if (attempt === 2) throw new Error('secret-provider-url');
    return fixture.pool(...args);
  } });
  const result = await catalog.list();
  assert.equal(result.pools.length, 1); assert.equal(result.partial, true); assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]!.error, 'POOL_READ_UNAVAILABLE');
  assert.equal(JSON.stringify(result).includes('secret-provider-url'), false);
  const failed = await new PoolCatalog({ ...fixture, pool: async () => { throw new QuoteError('BLOCK_REORG'); } }).list();
  assert.equal(failed.pools.length, 0); assert.equal(failed.partial, true); assert.equal(failed.failures.length, 3);
});
test('catalog paginates a bounded six pairs and rejects invalid wallets, cursors and extra parameters', async t => {
  const fixture = adapter('cadinal', 5); const catalog = new PoolCatalog(fixture);
  const page = await catalog.list(); assert.equal(page.pools.length, 6); assert.equal(page.nextCursor, 6);
  const last = await catalog.list(undefined, 6); assert.equal(last.pools.length, 4); assert.equal(last.nextCursor, null);
  const app = await buildApp({ pools: [fixture] }); t.after(() => app.close());
  for (const query of ['wallet=bad', `wallet=${address(0)}`, 'cursor=-1', 'cursor=1.5', 'cursor=999', 'venue=qwap', 'tokenA=bad']) {
    assert.equal((await app.inject(`/v1/liquidity/pools?${query}`)).statusCode, 400, query);
  }
});
test('catalog rejects incorrect returned venue and missing trusted token metadata', async () => {
  const fixture = adapter();
  const result = await new PoolCatalog({ ...fixture, pool: adapter('qwap').pool }).list();
  assert.equal(result.pools.length, 0); assert.equal(result.partial, true);
  assert.ok(result.failures.every(f => f.error === 'POOL_IDENTITY_MISMATCH'));
  await assert.rejects(new PoolCatalog({ venueId: 'cadinal', pool: fixture.pool }).list(), /POOL_CATALOG_UNAVAILABLE/);
});
test('timed-out scans keep capacity until pending reads settle and do not start more pairs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = adapter(); const releases: (() => void)[] = [];
  const catalog = new PoolCatalog({ ...fixture, pool: async (...args) => {
    await new Promise<void>(resolve => releases.push(resolve)); return fixture.pool(...args);
  } });
  const one = catalog.list(), two = catalog.list();
  const checks = [assert.rejects(one, /POOL_CATALOG_TIMEOUT/), assert.rejects(two, /POOL_CATALOG_TIMEOUT/)];
  await assert.rejects(catalog.list(), /POOL_CATALOG_CAPACITY_EXCEEDED/);
  t.mock.timers.tick(CATALOG_TIMEOUT_MS); await Promise.all(checks);
  await assert.rejects(catalog.list(), /POOL_CATALOG_CAPACITY_EXCEEDED/);
  releases.forEach(release => release());
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(fixture.calls.length, 2);
  assert.equal((await catalog.list(undefined, 3)).pools.length, 0);
});
