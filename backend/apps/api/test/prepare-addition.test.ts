import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFunctionData } from 'viem';
import { AdditionPreparer, additionAbi } from '../src/services/prepare-addition.js';
import type { AdditionRequest } from '../src/services/prepare-addition.js';
import type { QwapQuotes } from '../src/adapters/qwap.js';
import type { ExecutionReader } from '../src/services/prepare-swap.js';
import { PREPARE_TIMEOUT_MS } from '../src/services/prepare-swap.js';
import { QWAP } from '../src/adapters/qwap-registry.js';
import { buildApp } from '../src/app.js';
const time = 1800000000000;
const wallet = '0x7777777777777777777777777777777777777777';
const pair = '0x3333333333333333333333333333333333333333';
const hash = `0x${'a'.repeat(64)}` as const;
const request: AdditionRequest = {chainId:19480,venue:'qwap',tokenA:QWAP.tokens[1].address,tokenB:QWAP.tokens[0].address,amountADesired:'300000',amountBDesired:'10000000000000000000',slippageBps:50,wallet};
const state: Awaited<ReturnType<QwapQuotes['pool']>> = {
  chainId:19480,venue:'qwap',venueName:'QWAP',pool:pair,factory:QWAP.factory,router:QWAP.router,
  token0:QWAP.tokens[0],token1:QWAP.tokens[1],reserve0:'100000000000000000000',reserve1:'2000000',totalSupply:'10000',
  position:{wallet,lpBalance:'0',shareBps:'0',estimatedAmount0:'0',estimatedAmount1:'0',estimateBasis:'pro-rata-reserves',executable:false},
  blockNumber:'42',blockHash:hash,observedAt:new Date(time).toISOString(),
};
function setup(overrides: Partial<ExecutionReader> = {}, pool = state, now = () => time) {
  const adapter = {venueId:'qwap',pool:async () => structuredClone(pool)};
  const rpc: ExecutionReader = {chainId:async()=>19480,
    balance:async(token,owner,block)=>{assert.equal(owner,wallet);assert.equal(block,42n);return token===QWAP.tokens[0].address?10000000000000000000n:300000n;},
    allowance:async(_token,owner,spender,block)=>{assert.equal(owner,wallet);assert.equal(spender,QWAP.router);assert.equal(block,42n);return 10000000000000000000n;},
    simulate:async()=>[10000000000000000000n,200000n,1000n],estimateGas:async()=>100000n,blockHash:async()=>hash,...overrides};
  return {adapter,rpc,service:new AdditionPreparer([adapter],rpc,now)};
}
test('deposit normalizes token order and preserves caps, minimums and recipient in calldata',async()=>{
  const {service}=setup({simulate:async(tx,block)=>{
    assert.equal(block,42n);assert.equal(tx.to,QWAP.router);assert.equal(tx.account,wallet);assert.equal(tx.value,0n);
    assert.deepEqual(decodeFunctionData({abi:additionAbi,data:tx.data}).args,[QWAP.tokens[0].address,QWAP.tokens[1].address,10000000000000000000n,300000n,9950000000000000000n,199000n,wallet,BigInt(time/1000+120)]);
    return [10000000000000000000n,200000n,1000n];
  }});
  const result=await service.prepare(request);
  assert.equal(result.status,'prepared');if(result.status!=='prepared')return assert.fail();
  assert.equal(result.amount1,'200000');assert.equal(result.amount1Desired,'300000');
  assert.equal(result.estimatedLiquidity,'1000');assert.equal(result.liquidityMinimumEnforced,false);assert.equal(result.transaction.gas,'170000');
  const forward=await setup().service.prepare({...request,tokenA:request.tokenB,tokenB:request.tokenA,amountADesired:request.amountBDesired,amountBDesired:request.amountADesired});
  assert.deepEqual(forward,result);
});
test('deposit handles the second token limiting branch with integer floor rounding',async()=>{
  const result=await setup({simulate:async()=>[5000000000000000000n,100000n,500n]}).service.prepare({...request,amountADesired:'100000'});
  assert.equal(result.status,'prepared');if(result.status!=='prepared')return assert.fail();
  assert.equal(result.amount0,'5000000000000000000');assert.equal(result.minimumAmount1,'99500');
  const rounded=await setup({simulate:async()=>[6n,2n,1n]}, {...state,reserve0:'10',reserve1:'3'}).service.prepare({...request,amountADesired:'2',amountBDesired:'11',slippageBps:0});
  assert.equal(rounded.status,'prepared');if(rounded.status==='prepared')assert.equal(rounded.amount0,'6');
});
test('deposit returns only missing approvals capped at requested budgets',async()=>{
  const result=await setup({allowance:async()=>1n,simulate:async()=>{assert.fail('No simulation before approvals');}}).service.prepare(request);
  assert.equal(result.status,'approval_required');if(result.status!=='approval_required')return assert.fail();
  assert.equal(result.approvals.length,2);assert.deepEqual(result.approvals.map(a=>a.amount),[request.amountBDesired,request.amountADesired]);
  assert.ok(result.approvals.every(a=>a.spender===QWAP.router&&a.resetAllowanceFirst));assert.equal(result.transaction,null);
  const one=await setup({allowance:async(token)=>token===QWAP.tokens[0].address?10000000000000000000n:0n}).service.prepare(request);
  assert.equal(one.status,'approval_required');if(one.status==='approval_required')assert.equal(one.approvals.length,1);
  await assert.rejects(setup({allowance:async()=>0n,blockHash:async()=>null}).service.prepare(request),/BLOCK_REORG/);
});
test('deposit rejects invalid budgets, initial pools, insufficient balances and reserve overflow',async()=>{
  for(const change of [{chainId:1},{amountADesired:'0'},{amountBDesired:(1n<<256n).toString()},{slippageBps:501},{tokenA:request.tokenB},{wallet:'bad'},{venue:'other'}])await assert.rejects(setup().service.prepare({...request,...change}));
  await assert.rejects(setup({}, {...state,totalSupply:'0',reserve0:'0',reserve1:'0'}).service.prepare(request),/POOL_INITIALIZATION_UNSUPPORTED/);
  await assert.rejects(setup({balance:async()=>1n}).service.prepare(request),/INSUFFICIENT_TOKEN_BALANCE/);
  await assert.rejects(setup({}, {...state,reserve0:((1n<<112n)-1n).toString(),reserve1:((1n<<112n)-1n).toString()}).service.prepare(request),/POOL_RESERVE_OVERFLOW/);
  await assert.rejects(setup().service.prepare({...request,amountBDesired:'1'}),/AMOUNT_TOO_SMALL/);
});
test('deposit rejects simulation mismatches, zero shares, wrong chain, reorg and expiry',async()=>{
  for(const [override,error] of [
    [{chainId:async()=>1},/CHAIN_MISMATCH/], [{simulate:async()=>{throw new Error('secret');}},/SIMULATION_FAILED/],
    [{simulate:async()=>[1n,1n,1n]},/INVALID_SIMULATION/], [{simulate:async()=>[10000000000000000000n,200000n,0n]},/INVALID_SIMULATION/],
    [{estimateGas:async()=>0n},/INVALID_SIMULATION/], [{blockHash:async()=>null},/BLOCK_REORG/], [{balance:async()=>-1n},/INVALID_WALLET_STATE/],
  ] as const)await assert.rejects(setup(override).service.prepare(request),error);
  let now=time;
  await assert.rejects(setup({simulate:async()=>{now+=15000;return [10000000000000000000n,200000n,1000n];}},state,()=>now).service.prepare(request),/PREPARATION_EXPIRED/);
});
test('deposit timeout retains capacity until underlying requests settle',async(t)=>{
  t.mock.timers.enable({apis:['setTimeout']});let release!: (n:number)=>void;
  const wait=new Promise<number>(resolve=>{release=resolve;});const {service}=setup({chainId:()=>wait});
  const checks=[service.prepare(request),service.prepare(request)].map(p=>assert.rejects(p,/PREPARATION_TIMEOUT/));
  t.mock.timers.tick(PREPARE_TIMEOUT_MS+1);await Promise.all(checks);
  await assert.rejects(service.prepare(request),/PREPARATION_CAPACITY_EXCEEDED/);
  release(1);await new Promise<void>(resolve=>setImmediate(resolve));
  await assert.rejects(service.prepare(request),/CHAIN_MISMATCH/);
});
test('deposit HTTP is default-off and rejects arbitrary recipients and non-string budgets',async()=>{
  const disabled=await buildApp();try{assert.equal((await disabled.inject({method:'POST',url:'/v1/liquidity/add/prepare',payload:request})).statusCode,503);}finally{await disabled.close();}
  const {adapter,rpc}=setup();const app=await buildApp({pools:[adapter],additionExecution:rpc,now:()=>time});
  try{
    for(const change of [{recipient:pair},{router:pair},{amountADesired:300000},{slippageBps:'50'},{data:'0x'}])assert.equal((await app.inject({method:'POST',url:'/v1/liquidity/add/prepare',payload:{...request,...change}})).statusCode,400);
    const result=await app.inject({method:'POST',url:'/v1/liquidity/add/prepare',payload:request});assert.equal(result.statusCode,200,result.body);assert.equal(result.headers['cache-control'],'no-store');
  }finally{await app.close();}
});
