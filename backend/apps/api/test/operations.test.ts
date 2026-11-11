import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { ReadinessMonitor } from '../src/services/readiness.js';
import { readRuntimeConfig } from '../src/config/runtime.js';

test('readiness works without user traffic and probes do not consume public limits', async t => {
  let healthy = true;
  const app = await buildApp({ rateLimitMax: 1, readiness: () => healthy });
  t.after(() => app.close());
  for (let i = 0; i < 65; i++) {
    assert.equal((await app.inject('/health/live')).statusCode, 200);
    assert.equal((await app.inject('/health/ready')).statusCode, 200);
  }
  assert.equal((await app.inject('/v1/tokens')).statusCode, 200);
  assert.equal((await app.inject('/v1/tokens')).statusCode, 429);
  healthy = false;
  assert.equal((await app.inject('/health/ready')).statusCode, 503);
  assert.equal((await app.inject('/health/live')).statusCode, 200);
});

test('only an explicitly trusted proxy can supply distinct client IPs', async t => {
  const app = await buildApp({ rateLimitMax: 1, trustedProxies: ['10.0.0.2/32'] });
  t.after(() => app.close());
  const get = (remoteAddress: string, forwarded: string) => app.inject({ url: '/v1/tokens', remoteAddress, headers: { 'x-forwarded-for': forwarded } });
  assert.equal((await get('10.0.0.2', '192.0.2.1')).statusCode, 200);
  assert.equal((await get('10.0.0.2', '192.0.2.2')).statusCode, 200);
  assert.equal((await get('10.0.0.2', '192.0.2.1')).statusCode, 429);
  assert.equal((await get('10.0.0.3', '192.0.2.10')).statusCode, 200);
  assert.equal((await get('10.0.0.3', '192.0.2.11')).statusCode, 429);
  // An attacker-added leftmost entry cannot bypass the nearest untrusted hop.
  assert.equal((await get('10.0.0.2', '192.0.2.77, 192.0.2.1')).statusCode, 429);
});

test('readiness expires, recovers, and remains false while draining', async () => {
  let now = 100, fail = false;
  const monitor = new ReadinessMonitor(async () => { if (fail) throw new Error('private URL'); }, () => now);
  assert.equal(monitor.status(), false);
  await monitor.check(); assert.equal(monitor.status(), true);
  now += 26000; assert.equal(monitor.status(), false);
  await monitor.check(); assert.equal(monitor.status(), true);
  fail = true; await monitor.check(); assert.equal(monitor.status(), false);
  fail = false; await monitor.check(); assert.equal(monitor.status(), true);
  monitor.stop(); await monitor.check(); assert.equal(monitor.status(), false);
});

test('timed out health work cannot overlap or restore health after its deadline', async () => {
  let finish!: () => void, calls = 0;
  const monitor = new ReadinessMonitor(() => { calls++; return new Promise<void>(resolve => { finish = resolve; }); }, Date.now, 5);
  await monitor.check(); assert.equal(monitor.status(), false);
  await monitor.check(); assert.equal(calls, 1);
  finish(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(monitor.status(), false);
  monitor.stop();
});

test('production configuration requires Redis and explicit bounded proxy trust', () => {
  assert.throws(() => readRuntimeConfig({ NODE_ENV: 'production' }), /REDIS_REQUIRED/);
  for (const value of ['true', '*', '0.0.0.0/0', '::/0', '10.0.0.1/33', '10.0.0.1/24/1']) {
    assert.throws(() => readRuntimeConfig({ TRUST_PROXY_CIDRS: value }), /INVALID_TRUST_PROXY/);
  }
  assert.deepEqual(readRuntimeConfig({ TRUST_PROXY_CIDRS: '10.0.0.2/32,::1/128' }).trustedProxies, ['10.0.0.2/32', '::1/128']);
  assert.throws(() => readRuntimeConfig({ HOST: 'not-an-ip' }), /INVALID_HOST/);
  assert.throws(() => readRuntimeConfig({ REDIS_URL: 'https://secret.example' }), /INVALID_REDIS_URL/);
});

test('transaction confirmation environment count defaults to three and rejects invalid values', () => {
  assert.equal(readRuntimeConfig({}).transactionConfirmations, 3);
  assert.equal(readRuntimeConfig({QMS_TX_CONFIRMATIONS:'1'}).transactionConfirmations, 1);
  assert.equal(readRuntimeConfig({QMS_TX_CONFIRMATIONS:'1000'}).transactionConfirmations, 1000);
  for (const value of ['', '0', '-1', '1.5', 'NaN', ' 3', '1001']) {
    assert.throws(() => readRuntimeConfig({QMS_TX_CONFIRMATIONS:value}), /INVALID_QMS_TX_CONFIRMATIONS/);
  }
});
