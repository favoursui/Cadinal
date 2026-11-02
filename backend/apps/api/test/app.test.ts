import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { MAX_UINT256 } from '../../../packages/core/src/quote.js';
const valid = { chainId: 19480, tokenIn: '0x1111111111111111111111111111111111111111', tokenOut: '0x2222222222222222222222222222222222222222', amountIn: '1000000', slippageBps: 50 };
test('rejects unsafe quote inputs', async (t) => {
  const app = await buildApp({ rateLimitMax: 100 }); t.after(() => app.close());
  for (const patch of [
    { chainId: 1 }, { chainId: '19480' }, { amountIn: 1 }, { amountIn: '-1' }, { amountIn: '1e18' },
    { amountIn: '0' }, { amountIn: '1.5' }, { amountIn: (MAX_UINT256 + 1n).toString() },
    { slippageBps: 501 }, { slippageBps: -1 }, { slippageBps: 0.5 }, { tokenOut: valid.tokenIn },
    { tokenIn: '0x0000000000000000000000000000000000000000' }, { tokenIn: 'invalid' },
    { rpcUrl: 'http://169.254.169.254' }, { recipient: valid.tokenIn },
  ]) {
    const res = await app.inject({ method: 'POST', url: '/v1/quotes', payload: { ...valid, ...patch } });
    assert.equal(res.statusCode, 400, JSON.stringify(patch));
  }
});
test('fails closed and distinguishes readiness from liveness', async (t) => {
  const app = await buildApp(); t.after(() => app.close());
  const res = await app.inject({ method: 'POST', url: '/v1/quotes', payload: valid });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json(), { error: 'NO_VERIFIED_LIQUIDITY_ADAPTERS', quotes: [] });
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal((await app.inject('/health/live')).statusCode, 200);
  assert.equal((await app.inject('/health/ready')).statusCode, 503);
});
test('caps bodies and returns sanitized errors', async (t) => {
  const app = await buildApp(); t.after(() => app.close());
  const res = await app.inject({ method: 'POST', url: '/v1/quotes', payload: { ...valid, amountIn: '1'.repeat(5000) } });
  assert.equal(res.statusCode, 413);
  assert.deepEqual(res.json(), { error: 'REQUEST_REJECTED' });
});
test('forwarded IP spoofing cannot bypass rate limit', async (t) => {
  const app = await buildApp({ rateLimitMax: 2 }); t.after(() => app.close());
  for (let i = 0; i < 3; i++) {
    const res = await app.inject({ url: '/v1/tokens', headers: { 'x-forwarded-for': `192.0.2.${i}` } });
    assert.equal(res.statusCode, i === 2 ? 429 : 200);
  }
});
