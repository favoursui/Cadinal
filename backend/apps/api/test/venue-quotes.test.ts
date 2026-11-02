import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VenueQuotes, COMPARISON_TIMEOUT_MS } from '../src/services/venue-quotes.js';
import type { VenueQuote } from '../src/services/venue-quotes.js';
import { QwapQuotes, QuoteError } from '../src/adapters/qwap.js';
import type { QwapReader, Snapshot } from '../src/adapters/qwap.js';
import { QWAP } from '../src/adapters/qwap-registry.js';
import { QWAP_VENUE } from '../src/adapters/venue.js';
import { buildApp } from '../src/app.js';
const time = 1_800_000_000_000;
const cardinalRouter = '0x4444444444444444444444444444444444444444';
const wallet = '0x7777777777777777777777777777777777777777';
const request = { chainId: 19480, tokenIn: QWAP.tokens[1].address, tokenOut: QWAP.tokens[0].address, amountIn: '1000000', slippageBps: 50 };
const snapshot: Snapshot = { number: 42n, hash: `0x${'a'.repeat(64)}`, timestamp: BigInt(time/1000) };
const rpc: QwapReader = { chainId: async () => 19480, block: async () => snapshot, codeHash: async () => undefined, read: async () => { throw new Error('Unexpected read'); } };
function fixture(venue: string, amount: string): VenueQuote {
  return { venue, venueName: venue, router: venue === 'qwap' ? QWAP.router : cardinalRouter, chainId: 19480,
    tokenIn: request.tokenIn, tokenOut: request.tokenOut, amountIn: request.amountIn, amountOut: amount,
    minimumAmountOut: (BigInt(amount)*9950n/10000n).toString(), slippageBps: 50,
    path: [request.tokenIn, request.tokenOut], pool: wallet, pools: [wallet], routesChecked: 1, routesAvailable: 1,
    selectionBasis: 'highest-output-before-gas', alternatives: [], blockNumber: '42', blockHash: snapshot.hash,
    quotedAt: new Date(time).toISOString(), expiresAt: new Date(time+15000).toISOString(), executable: false,
    routeScope: 'direct-and-via-wqms', gasEstimate: null, priceImpactIncludingFeeBps: 30, poolFeeBps: 30, feeScope: 'per-hop' };
}
function adapter(value: VenueQuote) {
  return { venueId: value.venue, ready: () => true, quote: async (_request: typeof request, venue?: string, block?: Snapshot) => {
    assert.equal(venue, value.venue); if (block) assert.equal(block.hash, snapshot.hash);
    return structuredClone(value);
  } };
}
const code = (name: string) => (e: unknown) => e instanceof QuoteError && e.code === name;
test('ranks exact bigint outputs at a common snapshot with no preferred venue', async () => {
  const group = new VenueQuotes(rpc, [adapter(fixture('cardinal','9007199254740992')), adapter(fixture('qwap','9007199254740993'))], () => time);
  const result = await group.compare(request);
  assert.deepEqual(result.quotes.map(q => q.venue), ['qwap','cardinal']);
  assert.equal(result.coverage.complete, true);
  await assert.rejects(group.quote(request), code('VENUE_REQUIRED'));
  await assert.rejects(group.quote(request,'unknown'), code('UNSUPPORTED_VENUE'));
  assert.equal((await group.quote(request,'cardinal')).venue, 'cardinal');
});
test('partial failures remain visible and raw upstream details stay private', async () => {
  const broken = { venueId: 'cardinal', ready: () => false, quote: async () => { throw new Error('provider secret'); } };
  const result = await new VenueQuotes(rpc, [broken, adapter(fixture('qwap','2000'))], () => time).compare(request);
  assert.equal(result.quotes.length, 1);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.coverage.failures, [{ venue: 'cardinal', error: 'UPSTREAM_UNAVAILABLE' }]);
});
test('rejects mismatched quote context and expired quotes', async () => {
  const mismatch = fixture('cardinal','1000'); mismatch.blockHash = `0x${'b'.repeat(64)}`;
  const expired = fixture('qwap','2000'); expired.expiresAt = new Date(time).toISOString();
  const result = await new VenueQuotes(rpc, [adapter(mismatch),adapter(expired)], () => time).compare(request);
  assert.equal(result.quotes.length, 0);
  assert.deepEqual(result.coverage.failures.map(f=>f.error), ['QUOTE_CONTEXT_MISMATCH','QUOTE_EXPIRED']);
});
test('rejects comparison reorgs and duplicate registries', async () => {
  const one = adapter(fixture('qwap','2000'));
  assert.throws(()=> new VenueQuotes(rpc,[one,one]), /Duplicate/);
  const changed = { ...rpc, block: async (number?: bigint) => number === undefined ? snapshot : { ...snapshot, hash: `0x${'b'.repeat(64)}` as const } };
  await assert.rejects(new VenueQuotes(changed,[one],()=>time).compare(request), code('BLOCK_REORG'));
  assert.throws(() => new QwapQuotes(rpc,()=>time,{ ...QWAP_VENUE, router: '0x0000000000000000000000000000000000000000' }), /Invalid venue/);
});
test('bounds comparison work and times out unresolved snapshots', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const group = new VenueQuotes({ ...rpc, chainId: () => new Promise(()=>{}) },[adapter(fixture('qwap','2000'))],()=>time);
  const pending = Array.from({length:4},()=>group.compare(request));
  const asserted = Promise.all(pending.map(p=>assert.rejects(p,code('COMPARISON_TIMEOUT'))));
  await assert.rejects(group.compare(request),code('QUOTE_CAPACITY_EXCEEDED'));
  t.mock.timers.tick(COMPARISON_TIMEOUT_MS+1); await asserted;
});
test('API preserves a lower-priced selected exchange through allowance and simulation', async (t) => {
  let allowance = 0n;
  const group = new VenueQuotes(rpc,[adapter(fixture('cardinal','1000')),adapter(fixture('qwap','2000'))],()=>time);
  const app = await buildApp({ now:()=>time, quotes: group, execution: {
    chainId: async()=>19480, balance: async()=>1000000n,
    allowance: async (_token,_owner,spender)=>{ assert.equal(spender,cardinalRouter); return allowance; },
    simulate: async tx=>{ assert.equal(tx.to,cardinalRouter); return [1000000n,1000n]; },
    estimateGas: async()=>100000n, blockHash: async()=>snapshot.hash,
  } }); t.after(()=>app.close());
  const response = await app.inject({method:'POST',url:'/v1/quotes',payload:request});
  assert.equal(response.statusCode,200);
  const quotes = response.json().quotes;
  assert.equal(quotes[0].venue,'qwap'); assert.equal(quotes[0].bestAvailablePrice,true);
  assert.equal(quotes[1].bestAvailablePrice,false);
  const selected = quotes[1];
  const prepare = () => app.inject({method:'POST',url:'/v1/transactions/prepare',payload:{quoteId:selected.quoteId,wallet}});
  const needsApproval = await prepare();
  assert.equal(needsApproval.json().spender,cardinalRouter);
  assert.equal(needsApproval.json().transaction,null);
  allowance = 1000000n;
  const prepared = await prepare();
  assert.equal(prepared.statusCode,200); assert.equal(prepared.json().venue,'cardinal');
  assert.equal(prepared.json().transaction.to,cardinalRouter);
});
