import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { QwapQuotes } from '../src/adapters/qwap.js';
import type { QwapReader } from '../src/adapters/qwap.js';
import { QWAP_VENUE } from '../src/adapters/venue.js';
import { VenueQuotes } from '../src/services/venue-quotes.js';
import { createExecutionReader } from '../src/services/prepare-swap.js';
import { createStatusReader, TransactionTracker } from '../src/services/transaction-status.js';
const noRpc = async (): Promise<never> => { assert.fail('Discovery must not read chain state'); };
const rpc: QwapReader = { chainId:noRpc,block:noRpc,codeHash:noRpc,read:noRpc };
const qwap = () => new QwapQuotes(rpc);

test('capabilities report disabled trading, testnet and execution restrictions without RPC',async(t)=>{
  const app=await buildApp();t.after(()=>app.close());
  const result=await app.inject('/v1/capabilities');
  assert.equal(result.statusCode,200);assert.equal(result.headers['cache-control'],'no-store');
  const body=result.json();assert.equal(body.chainId,19480);assert.equal(body.testnet,true);
  for(const operation of Object.values(body.operations) as {enabled:boolean}[])assert.equal(operation.enabled,false);
  assert.deepEqual(body.operations.quotes.venues,[]);
  assert.equal(body.restrictions.serverSigning,false);assert.equal(body.restrictions.serverBroadcasting,false);
  assert.equal(body.restrictions.poolCreation,false);assert.equal(body.restrictions.liquidityMinimumEnforced,false);
  assert.equal(body.availability.basis,'configuration');
});
test('read-only QWAP capabilities do not imply readiness or enable execution',async(t)=>{
  const adapter=qwap();const app=await buildApp({quotes:new VenueQuotes(rpc,[adapter]),pools:[adapter],tracker:new TransactionTracker(createStatusReader())});t.after(()=>app.close());
  const body=(await app.inject('/v1/capabilities')).json();
  assert.deepEqual(body.operations.quotes,{enabled:true,venues:['qwap']});
  assert.deepEqual(body.operations.poolReads,{enabled:true,venues:['qwap']});
  assert.deepEqual(body.operations.swapPreparation,{enabled:false,venues:[]});
  assert.equal(body.operations.liquidityAddition.enabled,false);assert.equal(body.operations.transactionTracking.enabled,true);
  assert.equal((await app.inject('/health/ready')).statusCode,503);
  assert.ok(!JSON.stringify(body).includes('rpc.testnet'));
});
test('operation venue lists follow independent registries and enablement',async(t)=>{
  const adapter=qwap();
  const cardinal=new QwapQuotes(rpc,Date.now,{...QWAP_VENUE,id:'cardinal',name:'Local Cardinal fixture'});
  const group=new VenueQuotes(rpc,[adapter,cardinal]);
  const app=await buildApp({quotes:group,pools:[cardinal],execution:createExecutionReader(),additionExecution:createExecutionReader()});t.after(()=>app.close());
  const body=(await app.inject('/v1/capabilities')).json();
  assert.deepEqual(body.operations.swapPreparation,{enabled:true,venues:['cardinal','qwap']});
  assert.deepEqual(body.operations.liquidityAddition,{enabled:true,venues:['cardinal']});
  assert.deepEqual(body.operations.liquidityRemoval,{enabled:false,venues:[]});
  assert.deepEqual(body.operations.poolReads,{enabled:true,venues:['cardinal']});
  const ids=group.venueIds as string[];ids.push('unregistered');
  assert.deepEqual(group.venueIds,['qwap','cardinal']);
  body.operations.quotes.venues.push('unregistered');
  assert.deepEqual((await app.inject('/v1/capabilities')).json().operations.quotes.venues,['cardinal','qwap']);
});
test('single adapters expose their ID and custom sources without metadata remain unknown',async(t)=>{
  const adapter=qwap();const app=await buildApp({quotes:adapter});t.after(()=>app.close());
  assert.deepEqual((await app.inject('/v1/capabilities')).json().operations.quotes.venues,['qwap']);
  const custom=await buildApp({quotes:{quote:noRpc,ready:()=>false},execution:createExecutionReader()});t.after(()=>custom.close());
  const body=(await custom.inject('/v1/capabilities')).json();
  assert.deepEqual(body.operations.quotes,{enabled:true,venues:null});
  assert.deepEqual(body.operations.swapPreparation,{enabled:true,venues:null});
});
