import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TransactionTracker, STATUS_TIMEOUT_MS } from '../src/services/transaction-status.js';
import type { StatusReader, StatusReceipt } from '../src/services/transaction-status.js';
import type { Hex } from 'viem';
import { QuoteError } from '../src/adapters/qwap.js';
import { buildApp } from '../src/app.js';
const now = 1_800_000_000_000;
const hash: Hex = `0x${'a'.repeat(64)}`;
const blockHash: Hex = `0x${'b'.repeat(64)}`;
const changedHash: Hex = `0x${'c'.repeat(64)}`;
const receipt: StatusReceipt = { transactionHash: hash, blockNumber: 100n, blockHash, status: 'success' };
function reader(overrides: Partial<StatusReader> = {}): StatusReader {
  return { chainId: async () => 19480, receipt: async () => receipt,
    transaction: async () => ({ hash, blockNumber: null, blockHash: null }),
    head: async () => ({ number: 100n, timestamp: BigInt(now/1000) }),
    blockHash: async () => blockHash, ...overrides };
}
const errorCode = (code: string) => (e: unknown) => e instanceof QuoteError && e.code === code;
test('distinguishes pending and unknown without inventing replacements', async () => {
  const pending = await new TransactionTracker(reader({ receipt: async () => null }), () => now).status(hash);
  assert.equal(pending.status, 'pending');
  const missing = await new TransactionTracker(reader({ receipt: async () => null, transaction: async () => null }), () => now).status(hash);
  assert.equal(missing.status, 'not_found');
  assert.equal(missing.replacementDetection, 'unsupported');
});
test('reports confirmations and reverts without claiming finality', async () => {
  const tracker = new TransactionTracker(reader(), () => now);
  const included = await tracker.status(hash);
  assert.equal(included.status, 'confirming'); assert.equal(included.confirmations, '1');
  const confirmed = await new TransactionTracker(reader({ head: async () => ({ number: 102n, timestamp: BigInt(now/1000) }) }), () => now).status(hash);
  assert.equal(confirmed.status, 'confirmed'); assert.equal(confirmed.finalized, false);
  const reverted = await new TransactionTracker(reader({ receipt: async () => ({ ...receipt, status: 'reverted' }) }), () => now).status(hash);
  assert.equal(reverted.status, 'reverted'); assert.equal(reverted.confirmations, '1');
});
test('detects changed canonical inclusion and later re-inclusion', async () => {
  let current: StatusReceipt | null = receipt;
  let canonical = blockHash;
  const tracker = new TransactionTracker(reader({ receipt: async () => current, blockHash: async () => canonical }), () => now);
  await tracker.status(hash);
  current = null; canonical = changedHash;
  const orphan = await tracker.status(hash);
  assert.equal(orphan.status, 'reorged'); assert.equal(orphan.previousInclusion?.blockHash, blockHash);
  current = { ...receipt, blockHash: changedHash };
  const reIncluded = await tracker.status(hash);
  assert.equal(reIncluded.status, 'confirming'); assert.equal(reIncluded.reorgDetected, true);
});
test('receipt disappearance alone is not proof of a reorg', async () => {
  let current: StatusReceipt | null = receipt;
  const tracker = new TransactionTracker(reader({ receipt: async () => current }), () => now);
  await tracker.status(hash); current = null;
  await assert.rejects(tracker.status(hash), errorCode('INCONSISTENT_CHAIN_STATE'));
});
test('detects a reorg between canonical checks', async () => {
  let reads = 0;
  const tracker = new TransactionTracker(reader({ blockHash: async () => ++reads === 1 ? blockHash : changedHash }), () => now);
  assert.equal((await tracker.status(hash)).status, 'reorged');
});
test('rejects invalid receipts, stale chains and RPC inconsistencies', async () => {
  const cases: [Partial<StatusReader>, string][] = [
    [{ chainId: async () => 1 }, 'CHAIN_MISMATCH'],
    [{ receipt: async () => ({ ...receipt, transactionHash: changedHash }) }, 'INVALID_RECEIPT'],
    [{ receipt: async () => ({ ...receipt, blockNumber: 101n }) }, 'INCONSISTENT_CHAIN_STATE'],
    [{ blockHash: async () => null }, 'INCONSISTENT_CHAIN_STATE'],
    [{ head: async () => ({ number: 100n, timestamp: BigInt(now/1000)-121n }) }, 'STALE_CHAIN_STATE'],
    [{ receipt: async () => null, transaction: async () => ({ hash, blockNumber: 100n, blockHash }) }, 'INCONSISTENT_CHAIN_STATE'],
    [{ receipt: async () => { throw new Error('private RPC URL'); } }, 'STATUS_UNAVAILABLE'],
  ];
  for (const [overrides, code] of cases) await assert.rejects(new TransactionTracker(reader(overrides), () => now).status(hash), errorCode(code));
});
test('expires old observations rather than claiming durable history', async () => {
  let clock = now, current: StatusReceipt | null = receipt;
  const tracker = new TransactionTracker(reader({ receipt: async () => current, head: async () => ({ number: 100n, timestamp: BigInt(clock/1000) }) }), () => clock);
  await tracker.status(hash); clock += 30*60*1000; current = null;
  assert.equal((await tracker.status(hash)).status, 'pending');
});
test('deduplicates concurrent polls and bounds unresolved work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const tracker = new TransactionTracker(reader({ chainId: () => { calls++; return new Promise(() => {}); } }), () => now);
  const pending = [tracker.status(hash), tracker.status(hash), ...['d','e','f'].map(c => tracker.status(`0x${c.repeat(64)}`))];
  const assertions = Promise.all(pending.map(p => assert.rejects(p, errorCode('STATUS_TIMEOUT'))));
  await assert.rejects(tracker.status(`0x${'1'.repeat(64)}`), errorCode('STATUS_CAPACITY_EXCEEDED'));
  assert.equal(calls, 4);
  t.mock.timers.tick(STATUS_TIMEOUT_MS+1); await assertions;
});
test('HTTP validates hash, returns noncacheable status and supports disabled state', async (t) => {
  const previousExplorer = process.env.QMS_EXPLORER_URL;
  process.env.QMS_EXPLORER_URL = 'https://explorer.example/network/';
  t.after(() => { if (previousExplorer === undefined) delete process.env.QMS_EXPLORER_URL; else process.env.QMS_EXPLORER_URL = previousExplorer; });
  const app = await buildApp({ tracker: new TransactionTracker(reader(), () => now) }); t.after(() => app.close());
  const bad = await app.inject('/v1/transactions/invalid'); assert.equal(bad.statusCode, 400);
  const good = await app.inject(`/v1/transactions/${hash}`);
  assert.equal(good.statusCode, 200); assert.equal(good.json().status, 'confirming');
  assert.equal(good.headers['cache-control'], 'no-store');
  assert.equal(good.json().explorerUrl, `https://explorer.example/network/tx/${hash}`);
  assert.equal((await app.inject('/v1/capabilities')).json().explorerUrl, 'https://explorer.example/network');
  const token = (await app.inject('/v1/tokens')).json().tokens[0];
  assert.equal(token.explorerUrl, `https://explorer.example/network/token/${token.address}`);
  const disabled = await buildApp(); t.after(() => disabled.close());
  assert.equal((await disabled.inject(`/v1/transactions/${hash}`)).statusCode, 503);
});

test('configured confirmation threshold controls status and is returned to clients', async () => {
  const immediate = await new TransactionTracker(reader(), () => now, undefined, 1n).status(hash);
  assert.equal(immediate.status, 'confirmed');
  assert.equal(immediate.requiredConfirmations, '1');
  const waiting = await new TransactionTracker(reader(), () => now, undefined, 5n).status(hash);
  assert.equal(waiting.status, 'confirming');
  assert.equal(waiting.requiredConfirmations, '5');
  const enough = await new TransactionTracker(reader({head: async () => ({number:104n,timestamp:BigInt(now/1000)})}), () => now, undefined, 5n).status(hash);
  assert.equal(enough.status, 'confirmed');
  for (const invalid of [0n, -1n, 1001n]) assert.throws(() => new TransactionTracker(reader(), () => now, undefined, invalid), /INVALID_QMS_TX_CONFIRMATIONS/);
});
