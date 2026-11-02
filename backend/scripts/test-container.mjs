// Linux Docker smoke test. Uses only a disposable localhost Redis and mock RPC.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const image = process.argv[2];
if (!image || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(image)) throw new Error('Pass a locally built Docker image name');
const redis = process.env.TEST_REDIS_URL;
if (!redis || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(redis).hostname)) throw new Error('TEST_REDIS_URL must point to a disposable localhost Redis');
if (process.platform !== 'linux') throw new Error('This smoke test uses Linux Docker host networking');

execFileSync('docker', ['run', '--rm', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
  '--entrypoint', 'node', image, '--input-type=module', '-e', `
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
assert.notEqual(process.getuid(), 0);
assert.equal(process.env.NODE_ENV, 'production');
for (const path of ['.env', '.env.example', '.git', 'apps', 'contracts', 'dist/apps/api/test', 'node_modules/tsx']) assert.equal(existsSync(path), false, path);
assert.equal(existsSync('dist/apps/api/src/server.js'), true);
await import('ioredis');
`], { stdio: 'pipe', timeout: 30000 });

const rpc = createServer(async (request, response) => {
  let body = ''; for await (const chunk of request) body += chunk;
  const { id, method } = JSON.parse(body);
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x4c18' : {
    number: '0x64', hash: `0x${'a'.repeat(64)}`, timestamp: `0x${Math.floor(Date.now()/1000).toString(16)}`,
    transactions: [], gasLimit: '0x1c9c380', gasUsed: '0x0',
  } }));
});
rpc.listen(0, '127.0.0.1'); await once(rpc, 'listening');
const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
const port = reservation.address().port;
await new Promise(resolve => reservation.close(resolve));
const suffix = randomUUID();
const name = `cardinal-smoke-${suffix}`;
const environment = {
  PORT: String(port), HOST: '127.0.0.1', REDIS_URL: redis, REDIS_KEY_PREFIX: `container-test:${suffix}:`,
  QMS_RPC_URL: `http://127.0.0.1:${rpc.address().port}/test-secret-marker`, QMS_CHAIN_ID: '19480',
  QWAP_QUOTES_ENABLED: 'false', SWAP_PREPARATION_ENABLED: 'false', LIQUIDITY_PREPARATION_ENABLED: 'false',
};
const args = ['run', '--rm', '--name', name, '--network=host', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
  ...Object.entries(environment).flatMap(([key, value]) => ['--env', `${key}=${value}`]), image];
const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', chunk => { output += String(chunk); });
child.stderr.on('data', chunk => { output += String(chunk); });
const exited = once(child, 'exit');
try {
  let healthy = false;
  const started = Date.now();
  while (Date.now() - started < 20000 && child.exitCode === null) {
    try { healthy = (await fetch(`http://127.0.0.1:${port}/health/ready`, { signal: AbortSignal.timeout(1000) })).status === 200; }
    catch { /* Wait for container startup. */ }
    if (healthy) break;
    await delay(100);
  }
  assert.ok(healthy, 'production image must become ready without user quote traffic');
  execFileSync('docker', ['exec', name, 'node', 'scripts/healthcheck.mjs'], { stdio: 'pipe', timeout: 5000 });
  assert.equal((await fetch(`http://127.0.0.1:${port}/v1/capabilities`)).status, 200);
  execFileSync('docker', ['stop', '--time', '20', name], { stdio: 'pipe', timeout: 25000 });
  const [code] = await exited;
  assert.equal(code, 0, 'SIGTERM must exit cleanly');
  assert.equal(output.includes('test-secret-marker'), false);
  console.log('Container passed: non-root, read-only filesystem, no local secrets/tests, readiness, health probe and SIGTERM.');
} finally {
  // Remove only the uniquely named fixture created by this script.
  try { execFileSync('docker', ['rm', '--force', name], { stdio: 'pipe', timeout: 10000 }); } catch {}
  rpc.closeAllConnections(); await new Promise(resolve => rpc.close(resolve));
}
