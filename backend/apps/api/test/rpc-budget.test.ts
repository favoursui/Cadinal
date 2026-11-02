import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createRedis } from '../src/services/redis-state.js';
import { RedisRpcBudget, RPC_LEASE_MS } from '../src/services/rpc-budget.js';
import { createConfiguredClient } from '../src/config/network.js';
import { readRuntimeConfig } from '../src/config/runtime.js';

test('RPC budget settings reject invalid and unbounded limits', () => {
  for (const value of ['0', '-1', '1.5', 'Infinity', '1025', '']) {
    assert.throws(() => readRuntimeConfig({ QMS_RPC_MAX_CONCURRENT: value }), /INVALID_QMS_RPC_MAX_CONCURRENT/);
  }
  assert.throws(() => readRuntimeConfig({ QMS_RPC_MAX_PER_SECOND: '10001' }), /INVALID_QMS_RPC_MAX_PER_SECOND/);
  assert.deepEqual(readRuntimeConfig({}).rpcLimits, { maxConcurrent: 64, maxPerSecond: 100 });
});

test('RPC budget enforces shared concurrency, rate windows, crash expiry and fail-closed storage', { skip: !process.env.TEST_REDIS_URL }, async t => {
  const url = process.env.TEST_REDIS_URL!;
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname));
  const a = createRedis(url), b = createRedis(url);
  await Promise.all([a.connect(), b.connect()]);
  const prefix = `cardinal-rpc-test:${randomUUID()}:`;
  t.after(async () => {
    try { const keys = await b.keys(`${prefix}*`); if (keys.length) await b.del(...keys); }
    finally { a.disconnect(); b.disconnect(); }
  });
  const first = new RedisRpcBudget(a, prefix, { maxConcurrent: 2, maxPerSecond: 100 });
  const second = new RedisRpcBudget(b, prefix, { maxConcurrent: 2, maxPerSecond: 100 });
  let release!: () => void, active = 0, maximum = 0, rejected = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = Array.from({ length: 20 }, (_, index) => (index % 2 ? first : second).run(async () => {
    active++; maximum = Math.max(maximum, active);
    await gate; active--; return 'ok';
  }).catch(error => { rejected++; throw error; }));
  const settled = Promise.allSettled(pending);
  try {
    for (let i = 0; i < 100 && active < 2; i++) await delay(10);
    assert.equal(active, 2);
    for (let i = 0; i < 100 && rejected < 18; i++) await delay(10);
    assert.equal(rejected, 18);
    await assert.rejects(first.run(async () => 'unexpected'), /RPC_CONCURRENCY_EXCEEDED/);
    const inconsistent = new RedisRpcBudget(b, prefix, { maxConcurrent: 3, maxPerSecond: 100 });
    await assert.rejects(inconsistent.run(async () => 'unexpected'), /RPC_BUDGET_CONFIG_MISMATCH/);
  } finally { release(); }
  const outcomes = await settled;
  assert.equal(maximum, 2);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 2);
  assert.equal(await a.zcard(`${prefix}{rpc-budget}:leases`), 0);
  await assert.rejects(first.run(async () => { throw new Error('upstream failed'); }), /upstream failed/);
  assert.equal(await second.run(async () => 'recovered'), 'recovered');

  const rate = new RedisRpcBudget(a, `${prefix}rate:`, { maxConcurrent: 2, maxPerSecond: 2 });
  const otherRate = new RedisRpcBudget(b, `${prefix}rate:`, { maxConcurrent: 2, maxPerSecond: 2 });
  await rate.run(async () => 1); await otherRate.run(async () => 2);
  await assert.rejects(rate.run(async () => 3), /RPC_RATE_EXCEEDED/);
  await delay(1100);
  assert.equal(await otherRate.run(async () => 4), 4);

  // Simulate a crashed process's expired lease; Redis's own clock decides expiry.
  await a.zadd(`${prefix}{rpc-budget}:leases`, 0, 'expired-process');
  assert.equal(await second.run(async () => 'after-crash'), 'after-crash');
  assert.equal(await a.zcard(`${prefix}{rpc-budget}:leases`), 0);
  await assert.rejects(first.run(async () => {
    const ttl = await b.pttl(`${prefix}{rpc-budget}:leases`);
    assert.ok(ttl > 0 && ttl <= RPC_LEASE_MS);
    const ended = once(a, 'end'); a.disconnect(); await ended;
    return 'release must fail closed';
  }), /RPC_BUDGET_UNAVAILABLE/);
  assert.equal(await b.zcard(`${prefix}{rpc-budget}:leases`), 1, 'unknown releases retain their slot until expiry');
  let dispatched = false;
  await assert.rejects(first.run(async () => { dispatched = true; }), /RPC_BUDGET_UNAVAILABLE/);
  assert.equal(dispatched, false);
});

test('RPC transport holds permits through body reads and releases them on HTTP timeout', { skip: !process.env.TEST_REDIS_URL, timeout: 25000 }, async t => {
  const url = process.env.TEST_REDIS_URL!;
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname));
  const a = createRedis(url), b = createRedis(url);
  await Promise.all([a.connect(), b.connect()]);
  const prefix = `cardinal-transport-test:${randomUUID()}:`;
  t.after(async () => {
    try { const keys = await b.keys(`${prefix}*`); if (keys.length) await b.del(...keys); }
    finally { a.disconnect(); b.disconnect(); }
  });
  let received = 0;
  let respond!: () => void;
  let seen!: () => void;
  const arrived = new Promise<void>(resolve => { seen = resolve; });
  const open = new Set<ServerResponse>();
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const { id } = JSON.parse(body) as { id: number };
    received++;
    response.setHeader('Content-Type', 'application/json'); response.flushHeaders();
    open.add(response); response.on('close', () => open.delete(response));
    respond = () => response.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x4c18' }));
    seen();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { for (const response of open) response.destroy(); server.closeAllConnections(); server.close(() => resolve()); }));
  const env = { QMS_RPC_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  const one = createConfiguredClient(env, new RedisRpcBudget(a, prefix, { maxConcurrent: 1, maxPerSecond: 100 }));
  const two = createConfiguredClient(env, new RedisRpcBudget(b, prefix, { maxConcurrent: 1, maxPerSecond: 100 }));
  const pending = one.getChainId();
  // Attach immediately so an unexpected timeout cannot cause an unhandled rejection.
  const outcome = pending.then(value => ({ value }), error => ({ error }));
  await Promise.race([arrived, outcome.then(() => { throw new Error('RPC completed before reaching the test provider'); })]);
  t.diagnostic('first request reached provider');
  try {
    await assert.rejects(two.getChainId(), /RPC_CONCURRENCY_EXCEEDED/);
    t.diagnostic('competing request rejected');
    assert.equal(received, 1, 'rejected RPCs must not reach the HTTP provider');
    assert.equal(await b.zcard(`${prefix}{rpc-budget}:leases`), 1);
  } finally { respond(); }
  const result = await outcome;
  t.diagnostic('first response completed');
  assert.ok('value' in result); assert.equal(result.value, 19480);
  assert.equal(await a.zcard(`${prefix}{rpc-budget}:leases`), 0);
  // The next response intentionally stalls after its headers: HTTP timeout
  // must abort it and release the slot without retrying the provider.
  await assert.rejects(two.getChainId());
  t.diagnostic('stalled response timed out');
  assert.equal(received, 2);
  assert.equal(await a.zcard(`${prefix}{rpc-budget}:leases`), 0);
});
