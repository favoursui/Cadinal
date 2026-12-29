import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { QWAP } from '../src/adapters/qwap-registry.js';
import type { StoredQuote } from '../src/services/quote-store.js';
import type { ExecutionReader } from '../src/services/prepare-swap.js';
import { createRedis, RedisQuoteStore, RedisTransactionHistory } from '../src/services/redis-state.js';
import { TransactionTracker } from '../src/services/transaction-status.js';
import type { StatusReader } from '../src/services/transaction-status.js';
import { buildApp } from '../src/app.js';
const time = Date.now();
const wallet = '0x7777777777777777777777777777777777777777';
const request = { chainId: 19480, tokenIn: QWAP.tokens[1].address, tokenOut: QWAP.tokens[0].address, amountIn: '1000000', slippageBps: 50 };
const quote: StoredQuote = {
  venue: 'qwap', venueName: 'QWAP', router: QWAP.router, chainId: 19480, tokenIn: request.tokenIn, tokenOut: request.tokenOut,
  amountIn: '1000000', amountOut: '2000000', minimumAmountOut: '1990000', slippageBps: 50,
  path: [request.tokenIn, request.tokenOut], pool: '0x3333333333333333333333333333333333333333', pools: ['0x3333333333333333333333333333333333333333'],
  routesChecked: 1, routesAvailable: 1, selectionBasis: 'highest-output-before-gas', alternatives: [],
  blockNumber: '42', blockHash: `0x${'a'.repeat(64)}`, quotedAt: new Date(time).toISOString(), expiresAt: new Date(time + 15000).toISOString(),
  executable: false, routeScope: 'direct-and-via-wqms', gasEstimate: null, priceImpactIncludingFeeBps: 30, poolFeeBps: 30, feeScope: 'per-hop',
};
function execution(overrides: Partial<ExecutionReader> = {}): ExecutionReader {
  return {
    chainId: async () => 19480,
    balance: async () => 1000000n,
    allowance: async (_token, owner, spender, block) => { assert.equal(owner, wallet); assert.equal(spender, QWAP.router); assert.equal(block, 42n); return 1000000n; },
    simulate: async () => [1000000n, 2000000n],
    estimateGas: async () => 100000n,
    blockHash: async () => quote.blockHash,
    ...overrides,
  };
}

test('Redis: cross-instance preparation, expiry, shared rate limits, history and fail-closed outages', { skip: !process.env.TEST_REDIS_URL }, async t => {
  const url = process.env.TEST_REDIS_URL!;
  // Integration tests must never point at a public or production Redis service.
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname));
  const a = createRedis(url), b = createRedis(url);
  const prefix = `cadinal-test:${randomUUID()}:`;
  await Promise.all([a.connect(), b.connect()]);
  t.after(async () => {
    try { const keys = await a.keys(`${prefix}*`); if (keys.length) await a.del(...keys); }
    finally { a.disconnect(); b.disconnect(); }
  });
  const first = new RedisQuoteStore(a, prefix), second = new RedisQuoteStore(b, prefix);
  const source = { quote: async () => {
    const quotedAt = Date.now();
    return { ...quote, quotedAt: new Date(quotedAt).toISOString(), expiresAt: new Date(quotedAt + 15000).toISOString() };
  }, ready: () => true };
  const appA = await buildApp({ quoteStore: first, quotes: source });
  const appB = await buildApp({ quoteStore: second, quotes: source, execution: execution() });
  t.after(async () => { await appA.close(); await appB.close(); });
  const issued = await appA.inject({ method: 'POST', url: '/v1/quotes', payload: request });
  assert.equal(issued.statusCode, 200);
  const quoteId = issued.json().quotes[0].quoteId;
  const prepared = await appB.inject({ method: 'POST', url: '/v1/transactions/prepare', payload: { quoteId, wallet } });
  assert.equal(prepared.statusCode, 200); assert.equal(prepared.json().status, 'prepared');
  const expiryId = await first.put(request, { ...quote, expiresAt: new Date(Date.now() + 200).toISOString() });
  assert.ok(await a.pttl(`${prefix}quote:${expiryId}`) > 0);
  await delay(300);
  await assert.rejects(second.get(expiryId), /QUOTE_EXPIRED_OR_UNKNOWN/);
  await a.set(`${prefix}quote:${quoteId}`, 'not-json', 'PX', 5000);
  await assert.rejects(second.get(quoteId), /QUOTE_STORAGE_INVALID/);

  const limitA = await buildApp({ redis: a, redisPrefix: prefix, rateLimitMax: 1, readiness: () => true });
  const limitB = await buildApp({ redis: b, redisPrefix: prefix, rateLimitMax: 1, readiness: () => true });
  t.after(async () => { await limitA.close(); await limitB.close(); });
  assert.equal((await limitA.inject('/v1/tokens')).statusCode, 200);
  assert.equal((await limitB.inject('/v1/tokens')).statusCode, 429);
  assert.equal((await limitB.inject('/health/ready')).statusCode, 200);

  const historyA = new RedisTransactionHistory(a, prefix), historyB = new RedisTransactionHistory(b, prefix);
  const hash = `0x${'d'.repeat(64)}` as const;
  const blockHash = quote.blockHash;
  const changedHash = `0x${'e'.repeat(64)}` as const;
  const statusRpc: StatusReader = {
    chainId: async () => 19480, head: async () => ({ number: 42n, timestamp: BigInt(Math.floor(Date.now()/1000)) }),
    receipt: async () => ({ transactionHash: hash, blockNumber: 42n, blockHash, status: 'success' }),
    blockHash: async () => blockHash, transaction: async () => null,
  };
  await new TransactionTracker(statusRpc, Date.now, historyA).status(hash);
  const reorg = await new TransactionTracker({ ...statusRpc, receipt: async () => null, blockHash: async () => changedHash }, Date.now, historyB).status(hash);
  assert.equal(reorg.status, 'reorged');
  await historyA.put(hash, { blockNumber: 45n, blockHash }, time + 100000);
  await historyB.put(hash, { blockNumber: 44n, blockHash: changedHash }, time);
  assert.equal((await historyA.get(hash))?.blockNumber, 45n);
  assert.ok(await a.pttl(`${prefix}transaction:${hash}`) > 0);

  const ended = once(b, 'end');
  b.disconnect();
  await ended;
  await assert.rejects(second.get(quoteId), /QUOTE_STORAGE_UNAVAILABLE/);
  await assert.rejects(historyB.get(hash), /STATUS_STORAGE_UNAVAILABLE/);
  assert.equal((await limitB.inject('/v1/tokens')).statusCode, 500);
  assert.equal((await limitB.inject('/health/live')).statusCode, 200);
  await b.connect();
  assert.equal((await limitB.inject('/v1/tokens')).statusCode, 429);
  assert.equal((await historyB.get(hash))?.blockNumber, 45n);
});

test('quotes and prepared swaps expose the issuing clock and processing time to the browser', async t => {
  const origin = 'https://app.example.com';
  const app = await buildApp({
    corsOrigin: origin, now: () => time,
    quotes: { quote: async () => { await delay(12); return quote; }, ready: () => true }, execution: execution(),
  });
  t.after(() => app.close());
  const headers = { origin };
  const issued = await app.inject({ method: 'POST', url: '/v1/quotes', headers, payload: request });
  assert.equal(issued.statusCode, 200);
  const prepared = await app.inject({ method: 'POST', url: '/v1/transactions/prepare', headers,
    payload: { quoteId: issued.json().quotes[0].quoteId, wallet } });
  assert.ok(Number(issued.headers['x-cadinal-processing-ms']) >= 5);
  for (const reply of [issued, prepared]) {
    assert.equal(reply.statusCode, 200);
    assert.equal(Number(reply.headers['x-cadinal-time-ms']), time);
    assert.match(String(reply.headers['x-cadinal-processing-ms']), /^\d+$/);
    const exposed = String(reply.headers['access-control-expose-headers']).toLowerCase().split(/,\s*/);
    assert.ok(exposed.includes('x-cadinal-time-ms') && exposed.includes('x-cadinal-processing-ms'));
  }
});
