import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Metrics, readMetricsToken } from '../src/services/metrics.js';
import { buildApp } from '../src/app.js';
import { createConfiguredClient } from '../src/config/network.js';
const token = 'test_metrics_secret_0123456789abcdef';

test('metrics are disabled without a token and reject weak configuration', async t => {
  const app = await buildApp({ metrics: new Metrics(() => true, false) }); t.after(() => app.close());
  assert.equal((await app.inject('/metrics')).statusCode, 404);
  for (const value of ['short', 'a'.repeat(129), 'a'.repeat(31) + ' ']) assert.throws(() => readMetricsToken({ METRICS_TOKEN: value }), /INVALID_METRICS_TOKEN/);
});

test('scrapes require a header token, bypass user quotas and do not leak request data', async t => {
  let ready = true;
  const metrics = new Metrics(() => ready, false);
  const app = await buildApp({ metrics, metricsToken: token, rateLimitMax: 100 }); t.after(() => app.close());
  assert.equal((await app.inject('/metrics')).statusCode, 401);
  assert.equal((await app.inject(`/metrics?token=${token}`)).statusCode, 401);
  assert.equal((await app.inject({ url: '/metrics', headers: { authorization: `Bearer ${'x'.repeat(32)}` } })).statusCode, 401);
  const sensitive = 'wallet-private-query-string';
  await app.inject(`/v1/transactions/${'a'.repeat(64)}?secret=${sensitive}`);
  for (let i = 0; i < 5; i++) await app.inject(`/unknown-${sensitive}-${i}`);
  const result = await app.inject({ url: '/metrics', headers: { authorization: `Bearer ${token}` } });
  assert.equal(result.statusCode, 200); assert.match(result.headers['content-type']!, /text\/plain/);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.match(result.body, /cardinal_ready 1/);
  assert.match(result.body, /route="unmatched"/);
  assert.match(result.body, /route="\/v1\/transactions\/:hash"/);
  assert.ok(!result.body.includes(sensitive)); assert.ok(!result.body.includes(token));
  assert.ok(!result.body.includes('a'.repeat(64)));
  ready = false;
  assert.match((await metrics.registry.metrics()), /cardinal_ready 0/);

  const limited = await buildApp({ metrics: new Metrics(() => true, false), metricsToken: token, rateLimitMax: 1 }); t.after(() => limited.close());
  await limited.inject('/v1/tokens');
  assert.equal((await limited.inject('/v1/tokens')).statusCode, 429);
  assert.equal((await limited.inject({ url: '/metrics', headers: { authorization: `Bearer ${token}` } })).statusCode, 200);
});

test('metrics classify dependency failures and RPC admission without recording secrets', async () => {
  const metrics = new Metrics(() => false, false);
  await assert.rejects(metrics.dependency('redis', async () => { throw new Error('redis://password-secret'); }));
  assert.match(await metrics.registry.metrics(), /cardinal_dependency_up\{dependency="redis"\} 0/);
  await metrics.dependency('redis', async () => 'PONG');
  assert.match(await metrics.registry.metrics(), /cardinal_dependency_up\{dependency="redis"\} 1/);
  const client = createConfiguredClient({ QMS_RPC_URL: 'https://provider.example/password-secret' }, { run: async () => { throw new Error('RPC_RATE_EXCEEDED'); } }, metrics);
  await assert.rejects(client.getChainId());
  await assert.rejects(metrics.rpc('user-supplied-method-secret', async () => { throw new Error('password-secret'); }));
  const text = await metrics.registry.metrics();
  assert.match(text, /method="eth_chainId",result="limited"/);
  assert.match(text, /method="other",result="error"/);
  assert.ok(!text.includes('password-secret')); assert.ok(!text.includes('user-supplied-method-secret'));
  const isolated = new Metrics(() => true, false);
  assert.ok(!(await isolated.registry.metrics()).includes('result="limited"'));
});
