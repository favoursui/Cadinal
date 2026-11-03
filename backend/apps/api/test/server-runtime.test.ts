import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

test('production server becomes ready without quotes and exits cleanly on SIGTERM', { skip: !process.env.TEST_REDIS_URL, timeout: 15000 }, async t => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_REDIS_URL!).hostname));
  const rpc = createServer(async (request, reply) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { id, method } = JSON.parse(body) as { id: number; method: string };
    reply.setHeader('Content-Type', 'application/json');
    reply.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x4c18' : {
      number: '0x64', hash: `0x${'a'.repeat(64)}`, timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
      transactions: [], gasLimit: '0x1c9c380', gasUsed: '0x0',
    } }));
  });
  rpc.listen(0, '127.0.0.1'); await once(rpc, 'listening');
  t.after(() => new Promise<void>(resolve => { rpc.closeAllConnections(); rpc.close(() => resolve()); }));
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const marker = 'RPC_TEST_SECRET';
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/server.ts'], {
    env: { ...process.env, NODE_ENV: 'production', REDIS_URL: process.env.TEST_REDIS_URL!, HOST: '127.0.0.1', PORT: String(port),
      TRUST_PROXY_CIDRS: '', REDIS_KEY_PREFIX: 'cardinal-runtime-test:', CORS_ORIGIN: '', METRICS_TOKEN: 'runtime-test-metrics-token-0000000000',
      QMS_RPC_URL: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}/${marker}`, QMS_CHAIN_ID: '19480',
      QMS_EXPLORER_URL: 'https://testnet.qmsscan.io', QWAP_QUOTES_ENABLED: 'false', SWAP_PREPARATION_ENABLED: 'false', LIQUIDITY_PREPARATION_ENABLED: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += String(chunk); });
  child.stderr.on('data', chunk => { output += String(chunk); });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const started = Date.now();
  let ready = false;
  while (Date.now() - started < 8000 && child.exitCode === null) {
    try { ready = (await fetch(`http://127.0.0.1:${port}/health/ready`, { signal: AbortSignal.timeout(500) })).status === 200; }
    catch { /* Wait for the listener; no user quote is ever sent. */ }
    if (ready) break;
    await delay(50);
  }
  assert.ok(ready, 'server must become ready independently of trading flags and quote traffic');
  assert.equal((await fetch(`http://127.0.0.1:${port}/metrics`)).status, 401);
  const scrape = await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { authorization: 'Bearer runtime-test-metrics-token-0000000000' } });
  assert.equal(scrape.status, 200);
  const metrics = await scrape.text();
  assert.match(metrics, /cardinal_ready 1/);
  assert.match(metrics, /cardinal_dependency_up\{dependency="redis"\} 1/);
  assert.match(metrics, /cardinal_dependency_up\{dependency="rpc"\} 1/);
  assert.equal(metrics.includes(marker), false);
  child.kill('SIGTERM');
  const [code, signal] = await exited;
  assert.equal(code, 0); assert.equal(signal, null);
  assert.equal(output.includes(marker), false, 'logs must not include the RPC URL credential marker');
});
