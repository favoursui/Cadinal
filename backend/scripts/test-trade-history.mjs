// Run against a dedicated empty PostgreSQL database, using an isolated schema.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import postgres from 'postgres';
import { tradeHistory } from '../apps/api/src/services/trade-history.ts';
import { CADINAL_VENUE } from '../apps/api/src/adapters/cadinal-registry.ts';

const url = new URL(process.env.TEST_DATABASE_URL);
const admin = postgres(url.href, {max:1});
const schema = 'analytics_test_' + randomUUID().replaceAll('-', '');
const pair = '0x' + '11'.repeat(20);
const wallet = '0x' + '22'.repeat(20);
const blockNumber = 356480n;
const timestamp = BigInt(Math.floor(Date.now()/1000));
const token0 = CADINAL_VENUE.tokens.find(t => t.symbol === 'USDC').address;
const token1 = CADINAL_VENUE.tokens.find(t => t.symbol === 'WQMS').address;
let blockHash = '0x' + 'ab'.repeat(32);
let sender = wallet;
let swaps = [1,2];
let logRequests = 0;
const rpc = {
  getBlockNumber: async () => blockNumber + 12n,
  getBlock: async () => ({hash:blockHash, timestamp}),
  getTransaction: async ({hash}) => ({hash, blockNumber, from:sender, to:CADINAL_VENUE.router}),
  getLogs: async ({event}) => {
    logRequests++;
    return event.name === 'PairCreated' ? [{args:{pair,token0,token1}}] :
    swaps.map(n => ({address:pair, transactionHash:'0x' + String(n).repeat(64), logIndex:n,
      args:{amount0In:1000000n, amount1In:0n, amount0Out:0n, amount1Out:1n}}));
  },
};
let index;
let reader;
async function waitForSnapshot(matches) {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    const snapshot = await index.snapshot();
    if (matches(snapshot)) return snapshot;
    await delay(100);
  }
  assert.fail('Timed out waiting for the expected analytics snapshot');
}
try {
  await admin`create schema ${admin(schema)}`;
  url.searchParams.set('options', '-csearch_path=' + schema);
  index = tradeHistory(url.href, rpc, 12n);
  await index.start();
  const snapshot = await waitForSnapshot(value => value.status === "ready");
  assert.deepEqual(snapshot, {status:'ready', swaps:'2', traders:'1', stableVolume:'2', stableVolume24h:'2'});
  reader = tradeHistory(url.href, rpc, 12n);
  assert.deepEqual(await reader.snapshot(), snapshot, 'a separate API client should see committed readiness');
  const active = await index.dailyUsers(7,false,'USDC');
  assert.equal(active.buckets.reduce((sum,b) => sum + b.count,0),1);
  assert.ok((await index.dailyUsers(7,false,'WQMS')).buckets.every(b => b.count === 0));
  assert.equal((await index.dailyUsers(7,true)).buckets.at(-1).cumulative,1);
  assert.equal((await index.tradeCounts(7,'USDC')).buckets.at(-1).cumulative,2);
  assert.deepEqual((await index.topUsers(1)).users,[{wallet,stableVolumeRaw:'2000000'}]);
  const history = await index.transactions('24H');
  assert.equal(history.buckets.reduce((sum,b) => sum + b.count,0),2);
  assert.deepEqual(await index.fees(1),{status:'disabled'});
  const requestsBeforeRestart = logRequests;
  await index.stop();
  index = tradeHistory(url.href, rpc, 12n);
  await index.start();
  assert.deepEqual(await waitForSnapshot(value => value.status === 'ready'), snapshot);
  assert.equal(logRequests, requestsBeforeRestart, 'restart should resume the saved checkpoint');

  blockHash = '0x' + 'cd'.repeat(32);
  sender = '0x' + '33'.repeat(20);
  swaps = [3];
  const recovered = await waitForSnapshot(value => value.status === 'ready' && value.swaps === '1');
  assert.deepEqual(recovered, {status:'ready', swaps:'1', traders:'1', stableVolume:'1', stableVolume24h:'1'});
  assert.deepEqual((await index.topUsers(1)).users,[{wallet:sender,stableVolumeRaw:'1000000'}]);
  assert.deepEqual(await reader.snapshot(), recovered);
  await index.stop();
  index = undefined;
  await admin`update ${admin(schema)}.cadinal_trade_cursor set checked_at=now() - interval '61 seconds'`;
  assert.deepEqual(await reader.snapshot(), {status:'indexing'});
  console.log('PostgreSQL trade history checks passed');
} finally {
  await reader?.stop();
  await index?.stop();
  await admin`drop schema if exists ${admin(schema)} cascade`;
  await admin.end();
}
