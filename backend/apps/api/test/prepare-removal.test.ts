import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFunctionData } from 'viem';
import { RemovalPreparer, removalAbi } from '../src/services/prepare-removal.js';
import type { RemovalRequest } from '../src/services/prepare-removal.js';
import type { QwapQuotes } from '../src/adapters/qwap.js';
import type { ExecutionReader } from '../src/services/prepare-swap.js';
import { PREPARE_TIMEOUT_MS } from '../src/services/prepare-swap.js';
import { QWAP } from '../src/adapters/qwap-registry.js';
import { buildApp } from '../src/app.js';
const time = 1800000000000;
const wallet = '0x7777777777777777777777777777777777777777';
const pair = '0x3333333333333333333333333333333333333333';
const hash = `0x${'a'.repeat(64)}` as const;
const request: RemovalRequest = {chainId:19480,venue:'qwap',tokenA:QWAP.tokens[1].address,tokenB:QWAP.tokens[0].address,liquidity:'1000',slippageBps:50,wallet};
const state: Awaited<ReturnType<QwapQuotes['pool']>> = {
  chainId:19480,venue:'qwap',venueName:'QWAP',pool:pair,factory:QWAP.factory,router:QWAP.router,
  token0:QWAP.tokens[0],token1:QWAP.tokens[1],reserve0:'100000000000000000000',reserve1:'2000000',totalSupply:'10000',
  position:{wallet,lpBalance:'5000',shareBps:'5000',estimatedAmount0:'50000000000000000000',estimatedAmount1:'1000000',estimateBasis:'pro-rata-reserves',executable:false},
  blockNumber:'42',blockHash:hash,observedAt:new Date(time).toISOString(),
};
function setup(overrides: Partial<ExecutionReader> = {}, pool = state, now = () => time) {
  const adapter = {venueId:'qwap',pool:async () => structuredClone(pool)};
  const rpc: ExecutionReader = {chainId:async()=>19480,balance:async()=>5000n,
    allowance:async(token,owner,spender,block)=>{assert.equal(token,pair);assert.equal(owner,wallet);assert.equal(spender,QWAP.router);assert.equal(block,42n);return 1000n;},
    simulate:async()=>[10000000000000000000n,200000n],estimateGas:async()=>100000n,blockHash:async()=>hash,...overrides};
  return {adapter,rpc,service:new RemovalPreparer([adapter],rpc,now)};
}
test('withdrawal preserves venue and canonical tokens, exact LP amount, recipient and minima', async()=>{
  const {service}=setup({simulate:async(tx,block)=>{
    assert.equal(block,42n);assert.equal(tx.account,wallet);assert.equal(tx.to,QWAP.router);assert.equal(tx.value,0n);
    const decoded=decodeFunctionData({abi:removalAbi,data:tx.data});
    assert.deepEqual(decoded.args,[QWAP.tokens[0].address,QWAP.tokens[1].address,1000n,9950000000000000000n,199000n,wallet,BigInt(time/1000+120)]);
    return [10000000000000000000n,200000n];
  }});
  const result=await service.prepare(request);
  assert.equal(result.status,'prepared');
  if(result.status!=='prepared') return assert.fail();
  assert.equal(result.transaction.gas,'170000');assert.equal(result.minimumAmount1,'199000');
  assert.equal(result.amount1,'200000');assert.equal(result.expiresAt,new Date(time+15000).toISOString());
});
test('withdrawal returns exact LP approval instructions and rechecks snapshot before doing so', async()=>{
  for(const allowance of [0n,500n]) {
    const {service}=setup({allowance:async()=>allowance,simulate:async()=>{assert.fail('No simulation before approval');}});
    const result=await service.prepare(request);
    assert.equal(result.status,'approval_required');
    if(result.status!=='approval_required') return assert.fail();
    assert.equal(result.token,pair);assert.equal(result.amount,'1000');assert.equal(result.spender,QWAP.router);
    assert.equal(result.resetAllowanceFirst,allowance>0n);assert.equal(result.transaction,null);
  }
  await assert.rejects(setup({allowance:async()=>0n,blockHash:async()=>null}).service.prepare(request),/BLOCK_REORG/);
});
test('withdrawal fails closed on invalid input, wallet balance, tiny outputs and pool context', async()=>{
  for(const change of [{chainId:1},{liquidity:'0'},{liquidity:(1n<<256n).toString()},{slippageBps:501},{tokenA:request.tokenB},{wallet:'bad'},{venue:'cardinal'}]) {
    await assert.rejects(setup().service.prepare({...request,...change}));
  }
  await assert.rejects(setup().service.prepare({...request,liquidity:'5001'}),/INSUFFICIENT_LP_BALANCE/);
  await assert.rejects(setup({}, {...state,reserve1:'1'}).service.prepare(request),/AMOUNT_TOO_SMALL/);
  await assert.rejects(setup({}, {...state,venue:'cardinal'}).service.prepare(request),/INVALID_POOL/);
});
test('withdrawal rejects wrong chain, failed/invalid simulation, reorg and expired preparation', async()=>{
  for(const [override,error] of [
    [{chainId:async()=>1},/CHAIN_MISMATCH/],
    [{simulate:async()=>{throw new Error('private RPC data');}},/SIMULATION_FAILED/],
    [{simulate:async()=>[1n,1n]},/INVALID_SIMULATION/],
    [{estimateGas:async()=>0n},/INVALID_SIMULATION/],
    [{blockHash:async()=>null},/BLOCK_REORG/],
    [{allowance:async()=>-1n},/INVALID_WALLET_STATE/],
  ] as const) await assert.rejects(setup(override).service.prepare(request),error);
  let now=time;
  const {service}=setup({simulate:async()=>{now+=15000;return [10000000000000000000n,200000n];}},state,()=>now);
  await assert.rejects(service.prepare(request),/PREPARATION_EXPIRED/);
});
test('withdrawal timeout retains capacity until underlying work settles',async(t)=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let release!: (n:number)=>void;
  const wait=new Promise<number>(r=>{release=r;});
  const {service}=setup({chainId:()=>wait});
  const checks=[service.prepare(request),service.prepare(request)].map(p=>assert.rejects(p,/PREPARATION_TIMEOUT/));
  t.mock.timers.tick(PREPARE_TIMEOUT_MS+1);
  await Promise.all(checks);
  await assert.rejects(service.prepare(request),/PREPARATION_CAPACITY_EXCEEDED/);
  release(1);await new Promise<void>(resolve=>setImmediate(resolve));
  await assert.rejects(service.prepare(request),/CHAIN_MISMATCH/);
});
test('withdrawal HTTP endpoint is default-off and rejects caller destinations and coercion',async()=>{
  const disabled=await buildApp();
  try { assert.equal((await disabled.inject({method:'POST',url:'/v1/liquidity/remove/prepare',payload:request})).statusCode,503); } finally {await disabled.close();}
  const {adapter,rpc}=setup();
  const app=await buildApp({pools:[adapter],removalExecution:rpc,now:()=>time});
  try {
    for(const change of [{router:pair},{recipient:pair},{liquidity:1000},{slippageBps:'50'},{data:'0x'}])
      assert.equal((await app.inject({method:'POST',url:'/v1/liquidity/remove/prepare',payload:{...request,...change}})).statusCode,400);
    const result=await app.inject({method:'POST',url:'/v1/liquidity/remove/prepare',payload:request});
    assert.equal(result.statusCode,200,result.body);assert.equal(result.headers['cache-control'],'no-store');
  } finally {await app.close();}
});
