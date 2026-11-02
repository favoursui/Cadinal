import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';

test('CORS permits the configured frontend and JSON preflight only', async t => {
  const app = await buildApp({ corsOrigin: 'https://app.example.com' });
  t.after(() => app.close());
  const response = await app.inject({ url: '/v1/tokens', headers: { origin: 'https://app.example.com' } });
  assert.equal(response.headers['access-control-allow-origin'], 'https://app.example.com');
  assert.equal(response.headers['access-control-allow-credentials'], undefined);
  const preflight = await app.inject({ method: 'OPTIONS', url: '/v1/quotes', headers: {
    origin: 'https://app.example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type',
  } });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers['access-control-allow-methods'], 'GET, POST');
  assert.equal(preflight.headers['access-control-allow-headers'], 'Content-Type');
  const untrusted = await app.inject({ url: '/v1/tokens', headers: { origin: 'https://untrusted.example.com' } });
  assert.notEqual(untrusted.headers['access-control-allow-origin'], 'https://untrusted.example.com');
  assert.notEqual(untrusted.headers['access-control-allow-origin'], '*');
});

test('CORS is disabled by default and rejects non-origin configuration', async t => {
  const app = await buildApp();
  t.after(() => app.close());
  const response = await app.inject({ url: '/health/live', headers: { origin: 'https://app.example.com' } });
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  for (const corsOrigin of ['*', 'null', 'https://example.com/path', 'https://example.com/', 'https://user:pass@example.com', 'https://a.example,https://b.example']) {
    await assert.rejects(buildApp({ corsOrigin }), { message: 'INVALID_CORS_ORIGIN' });
  }
});
