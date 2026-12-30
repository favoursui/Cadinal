// Run against a dedicated empty PostgreSQL database, using an isolated schema.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import postgres from 'postgres';
import { encodeFunctionData, keccak256 } from 'viem';
import { QWAP_VENUE } from '../apps/api/src/adapters/venue.ts';
import { buildApp } from '../apps/api/src/app.ts';
import { swapAbi } from '../apps/api/src/services/prepare-swap.ts';
import { swapValuation } from '../apps/api/src/services/swap-valuation.ts';
import { tradeHistory } from '../apps/api/src/services/trade-history.ts';
import { CADINAL_FACTORY_BLOCK, CADINAL_VENUE } from '../apps/api/src/adapters/cadinal-registry.ts';

const url = new URL(process.env.TEST_DATABASE_URL);
const admin = postgres(url.href, {max:1});
const schema = 'analytics_test_' + randomUUID().replaceAll('-', '');
const pair = '0x' + '11'.repeat(20);
const wallet = '0x' + '22'.repeat(20);
assert.equal(CADINAL_FACTORY_BLOCK, 78942n);
const blockNumber = CADINAL_FACTORY_BLOCK;
const previousBlock = String(blockNumber - 1n);
const timestamp = BigInt(Math.floor(Date.now()/1000));
const token0 = CADINAL_VENUE.tokens.find(t => t.symbol === 'USDC').address;
const token1 = CADINAL_VENUE.tokens.find(t => t.symbol === 'WQMS').address;
let blockHash = '0x' + 'ab'.repeat(32);
const lpWallet = '0x' + '77'.repeat(20);
let sender = wallet;
let swaps = [1,2];
let logRequests = 0;
const rpc = {
  getBlockNumber: async () => blockNumber + 12n,
  getBlock: async () => ({hash:blockHash, timestamp}),
  getTransaction: async ({hash}) => ({hash, input:"0x1234", value:0n, blockNumber, from:hash.endsWith("aa") ? lpWallet : sender, to:CADINAL_VENUE.router}),
  getLogs: async ({event,fromBlock,toBlock}) => {
    assert.equal(fromBlock,blockNumber);
    assert.equal(toBlock,blockNumber);
    logRequests++;
    if (event.name === 'Mint') return swaps.length === 2 ? ['aa','bb'].map(id => ({address:pair,blockNumber,logIndex:5,
      transactionHash:'0x'+id.repeat(32),args:{amount0:3000000n,amount1:2n*10n**18n}})) : [];
    if (event.name === 'Burn') return swaps.length === 2 ? [{address:pair, blockNumber, transactionHash:'0x'+'aa'.repeat(32), logIndex:7,
      args:{amount0:1234567n,amount1:10n**18n}}] : [];
    return event.name === 'PairCreated' ? [{args:{pair,token0,token1}}] :
    swaps.map(n => ({address:pair, blockNumber, transactionHash:'0x' + String(n).repeat(64), logIndex:n,
      args:{amount0In:1000000n, amount1In:0n, amount0Out:0n, amount1Out:1n}}));
  },
};
let index;
let reader;
let app;
async function usersResponse() {
  const response = await app.inject({method:'GET', url:'/v1/analytics/users'});
  assert.equal(response.statusCode,200);
  const data = response.json();
  assert.equal(data.chainId,19480);
  assert.equal(data.metric,'unique_successful_swap_or_lp_wallets');
  return data;
}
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
  assert.deepEqual(snapshot, {status:'ready', swaps:'2', traders:'1', usdVolume:'2', usdVolume24h:'2', priced:'2',priced24h:'2',swaps24h:'2',stableVolume:'2', stableVolume24h:'2'});
  reader = tradeHistory(url.href, rpc, 12n);
  assert.deepEqual(await reader.snapshot(), snapshot, 'a separate API client should see committed readiness');
  app = await buildApp({trades:reader});
  const users = await usersResponse();
  assert.equal(users.status,'ready');
  assert.equal(users.totalUsers,'2');
  assert.deepEqual(users.indexedThrough,{cadinal:String(blockNumber)});
  assert.deepEqual(users.venues,['cadinal']);
  const prepared = {from:wallet, to:CADINAL_VENUE.router, data:'0x1234', value:'0'};
  await index.recordPreparation(prepared, '100', previousBlock);
  await index.recordPreparation(prepared, '100', previousBlock);
  const captured = () => admin`select expected_output from ${admin(schema)}.cadinal_prepared_quotes`;
  assert.deepEqual(Array.from(await captured()), [{expected_output:'100'}]);
  await index.recordPreparation(prepared, '99', String(blockNumber));
  assert.deepEqual(Array.from(await captured()), [{expected_output:null}], 'conflicting quotes cannot establish execution slippage');
  const withdrawn = await index.withdrawals();
  assert.equal(withdrawn.status,'ready');
  assert.deepEqual(Object.fromEntries(withdrawn.totals.map(t => [t.symbol,t.amount])),{USDC:'1.234567', WQMS:'1'});
  assert.equal((await index.users()).totalUsers,"2", "repeat LP and swap actions count once per wallet");
  const active = await index.dailyUsers(7,false,'USDC');
  assert.equal(active.buckets.reduce((sum,b) => sum + b.count,0),1);
  assert.ok((await index.dailyUsers(7,false,'WQMS')).buckets.every(b => b.count === 0));
  assert.equal((await index.dailyUsers(7,true)).buckets.at(-1).cumulative,2);
  assert.equal((await index.dailyUsers(7)).buckets.at(-1).count,2);
  const get = async path => {
    const response = await app.inject({method:'GET',url:'/v1/analytics/'+path});
    assert.equal(response.statusCode,200);
    return response.json();
  };
  assert.equal((await get('daily-users?series=traders')).buckets.at(-1).count,1);
  assert.equal((await get('daily-users?series=growth')).buckets.at(-1).count,2);
  assert.deepEqual(Object.fromEntries((await get('deposits')).totals.map(t=>[t.symbol,t.amount])),{USDC:'6',WQMS:'4'});
  assert.deepEqual((await get('fees?kind=pool&range=24h')).totals,[{symbol:'USDC',amount:'0.006'}]);
  assert.equal((await index.tradeCounts(7,'USDC')).buckets.at(-1).cumulative,2);
  assert.deepEqual((await index.topUsers(1)).users,[{wallet,usdVolumeRaw:'2000000',stableVolumeRaw:'2000000'}]);
  const history = await index.transactions('24H');
  assert.equal(history.buckets.reduce((sum,b) => sum + b.count,0),4,'deduplicate mint and burn in the same transaction');
  assert.equal(history.buckets.reduce((sum,b) => sum + b.swaps,0),2);
  assert.equal(history.buckets.reduce((sum,b) => sum + BigInt(b.usdVolumeRaw),0n),2000000n);
  assert.equal((await get('transactions?activity=swaps')).buckets.reduce((sum,b)=>sum+b.count,0),2);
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
  await index.recordPreparation({...prepared, from:sender}, '2', previousBlock);
  const recovered = await waitForSnapshot(value => value.status === 'ready' && value.swaps === '1');
  assert.deepEqual(recovered, {status:'ready', swaps:'1', traders:'1', usdVolume:'1', usdVolume24h:'1', priced:'1',priced24h:'1',swaps24h:'1',stableVolume:'1', stableVolume24h:'1'});
  assert.deepEqual((await index.topUsers(1)).users,[{wallet:sender,usdVolumeRaw:'1000000',stableVolumeRaw:'1000000'}]);
  assert.deepEqual(await index.withdrawals(),{status:"ready",totals:[]});
  assert.equal((await index.users()).totalUsers,"1", "reorg removes orphaned LP wallets");
  assert.deepEqual(await index.deposits(),{status:'ready',totals:[]});
  const measured = await index.slippage(7);
  assert.equal(measured.firstDay,Math.floor(Date.now()/86400000)-6);
  assert.deepEqual(measured.points,[{day:Number(timestamp/86400n), samples:1, percent:50}]);
  assert.deepEqual(await reader.snapshot(), recovered);
  await index.stop();
  index = undefined;
  await admin`update ${admin(schema)}.cadinal_trade_cursor set catching_up=true`;
  assert.equal((await reader.snapshot()).status,'delayed','keep confirmed counts visible after falling behind');
  await admin`update ${admin(schema)}.cadinal_trade_cursor set catching_up=false,checked_at=now() - interval '61 seconds'`;
  const delayed = await reader.snapshot();
  assert.equal(delayed.status,'delayed');
  assert.equal(delayed.swaps,'1');
  assert.ok(delayed.checkedAt);

  const stale = await usersResponse();
  assert.equal(stale.status,'delayed');
  assert.equal(stale.totalUsers,'1');
  assert.deepEqual(stale.indexedThrough,{cadinal:String(blockNumber)});
  const executor = '0x' + '44'.repeat(20);
  const code = '0x6000';
  const qwap = {...QWAP_VENUE, executor:{address:executor, codeHash:keccak256(code), treasury:sender, feeBps:10}};
  const swap = {address:executor, event:'SwapExecuted', transactionHash:'0x' + '55'.repeat(32),
    blockNumber, logIndex:1, args:{router:qwap.router, wallet, tokenIn:token0, tokenOut:token1,
      grossInput:2000000n, feeAmount:2000n, output:1n}};
  const events = [
    swap,
    {...swap, logIndex:2, args:{...swap.args, tokenIn:token1, tokenOut:token0,
      grossInput:10n**18n, feeAmount:10n**15n, output:500000n}},
    {...swap, address:pair, logIndex:3},
    {...swap, args:{...swap.args, router:CADINAL_VENUE.router}, logIndex:4},
    {event:'Swap', address:QWAP_VENUE.factory, transactionHash:'0x' + '66'.repeat(32),
      blockNumber, logIndex:5, args:{sender:qwap.router}},
  ];
  const executorRpc = {...rpc,
    getCode:async ({address}) => address === executor ? code : '0x',
    getLogs:async ({event,address,args}) => events.filter(log => log.event === event.name &&
      (!address || [address].flat().includes(log.address)) &&
      Object.entries(args ?? {}).every(([key,value]) => log.args[key] === value)),
  };
  index = tradeHistory(url.href, executorRpc, 12n, qwap);
  await index.start();
  assert.deepEqual(await waitForSnapshot(value => value.status === 'ready'),
    {status:'ready', swaps:'2', traders:'1', usdVolume:'2.498', usdVolume24h:'2.498', priced:'2',priced24h:'2',swaps24h:'2',stableVolume:'2.498', stableVolume24h:'2.498'});
  assert.equal((await index.users()).totalUsers,"1", "only attributed QWAP swaps count");
  const routed = await index.transactions('24H');
  assert.equal(routed.buckets.reduce((sum,b) => sum + b.count,0),1, 'two executor swaps share one transaction');
  for (const days of [1,7,30]) {
    const fees = await index.fees(days);
    assert.equal(fees.status,'ready');
    assert.deepEqual(Object.fromEntries(fees.totals.map(t => [t.symbol,t.amount])), {USDC:'0.002',WQMS:'0.001'});
  }
  // Replace stablecoin-only fixtures with a WBTC/WQMS swap and an unpriced trade.
  const bitcoin = CADINAL_VENUE.tokens.find(t => t.symbol === 'WBTC').address;
  const btcPool = '0x'+'88'.repeat(20);
  const unknown = '0x'+'99'.repeat(20);
  events.splice(0,events.length,
    {...swap,args:{...swap.args,tokenIn:bitcoin,tokenOut:token1,grossInput:100000002n,feeAmount:2n}},
    {...swap,logIndex:2,args:{...swap.args,tokenIn:unknown,tokenOut:token1}});
  executorRpc.getCode = async ({address}) => address === executor || address === CADINAL_VENUE.factory ? code : '0x';
  executorRpc.readContract = async ({functionName,args,blockNumber:height}) => {
    assert.equal(height,blockNumber-1n);
    if (functionName === 'getPair') return args[0] === bitcoin.toLowerCase() && args[1] === token0.toLowerCase() ? btcPool : '0x'+'00'.repeat(20);
    assert.equal(functionName,'getReserves');
    return [100000000n,50000000000n,0];
  };
  const getPrices = executorRpc.readContract;
  let failPrices = true;
  executorRpc.readContract = async args => {
    if (failPrices) throw new Error('Temporary historical RPC outage');
    return getPrices(args);
  };
  blockHash = '0x'+'de'.repeat(32);
  const pendingPrices = await waitForSnapshot(v => v.status === 'ready' && v.priced === '0');
  assert.equal(pendingPrices.swaps,'2','a reserve outage must not block confirmed counts');
  failPrices = false;
  const valued = await waitForSnapshot(v => v.status === 'ready' && v.priced === '1');
  assert.equal(valued.usdVolume,'50000');
  assert.equal(valued.swaps,'2');
  const pricedHistory = await index.transactions('24H');
  assert.equal(pricedHistory.buckets.reduce((sum,b) => sum+BigInt(b.usdVolumeRaw),0n),50000000000n);
  assert.equal((await index.topUsers(1)).users[0].usdVolumeRaw,'50000000000');
  await index.stop();
  const viaBridge = await swapValuation(executorRpc)(unknown,1n,token1,2n,blockNumber,
    {token:bitcoin,amount:100000000n});
  assert.equal(viaBridge,50000000000n,'use the verified intermediate leg if neither endpoint has a price');
  const directData = encodeFunctionData({abi:swapAbi,functionName:'swapExactETHForTokens',
    args:[1n,[token1,token0],wallet,timestamp+120n]});
  const directHash = '0x'+'91'.repeat(32);
  const unrelatedHash = '0x'+'92'.repeat(32);
  const nativeHash = '0x'+'93'.repeat(32);
  const unrelatedNative = '0x'+'94'.repeat(32);
  const nativeData = encodeFunctionData({abi:swapAbi,functionName:'swapExactTokensForETH',
    args:[1000000n,1n,[token0,token1],wallet,timestamp+120n]});
  const unmatched = '0x'+'95'.repeat(32);
  const inspected = new Set();
  const directRpc = {...rpc, getCode:async () => '0x',
    getTransaction:async ({hash}) => {
      inspected.add(hash);
      return {hash,blockNumber,to:QWAP_VENUE.router,from:hash === unrelatedHash ? lpWallet : wallet,
        input:hash === unmatched ? '0x12345678' : hash === nativeHash ? nativeData : directData,value:hash === nativeHash ? 0n : 10n**18n};
    },
    getLogs:async ({event,args}) => {
      if (event.name === 'Transfer') {
        assert.deepEqual(args.from,[wallet]);
        return [{transactionHash:nativeHash}];
      }
      if (event.name !== 'Swap' || args.sender !== QWAP_VENUE.router) return [];
      return [directHash,unrelatedHash,nativeHash,unrelatedNative,unmatched].flatMap(transactionHash => [2,1].map(logIndex => ({
        transactionHash,logIndex,args:{amount0Out:logIndex === 2 ? 2500000n : 100n,amount1Out:0n,
          to:[nativeHash,unrelatedNative].includes(transactionHash) ? QWAP_VENUE.router : wallet},
      })));
    },
  };
  index = tradeHistory(url.href,directRpc,12n,QWAP_VENUE);
  await reader.recordPreparation({from:wallet,to:QWAP_VENUE.router,data:directData,value:String(10n**18n)},'2600000',previousBlock);
  await reader.recordPreparation({from:wallet,to:QWAP_VENUE.router,data:nativeData,value:'0'},'2500000',previousBlock);
  await index.start();
  const direct = await waitForSnapshot(v => v.status === 'ready');
  assert.equal(direct.swaps,'2','both directions count once and unrelated QWAP trades are excluded');
  assert.deepEqual(inspected,new Set([directHash,unrelatedHash,nativeHash,unmatched]));
  assert.equal(direct.usdVolume,'3.5');
  assert.deepEqual((await index.users()).venues,['cadinal','qwap']);
  await index.stop();

  // Simulate an upgrade from a deployment with only the swap checkpoint.
  await admin`delete from ${admin(schema)}.cadinal_pool_cursor where scope like ${'%' + QWAP_VENUE.router}`;
  {
    index = tradeHistory(url.href,directRpc,12n,QWAP_VENUE);
    assert.equal((await index.users()).status,'indexing');
    const during = await index.transactions('24H');
    assert.equal(during.liquidityPending,true);
    assert.equal(during.buckets.reduce((sum,b)=>sum+b.swaps,0),2);
    await index.start();
    for (let i=0;i<50 && (await index.users()).status !== 'ready';i++) await delay(100);
    const users = await index.users();
    assert.equal((await index.snapshot()).swaps,'2');
    await index.stop();
    assert.equal(users.status,'ready');
  }

  // An old checkpoint above the reset chain must not suppress a new backfill.
  await admin`insert into ${admin(schema)}.cadinal_trade_cursor(scope,height,hash)
    values (${'19480:v7-direct:' + CADINAL_VENUE.factory + ':none'}, 356480, ${blockHash})`;
  const ranges = new Map();
  const historyRpc = {...rpc,
    getBlockNumber: async () => blockNumber + 205n + 12n,
    getLogs: async ({event,fromBlock,toBlock,args}) => {
      const name = args?.sender === QWAP_VENUE.router ? 'QwapSwap' : event.name;
      const windows = ranges.get(name) ?? [];
      windows.push([fromBlock,toBlock]);
      ranges.set(name, windows);
      return event.name === 'PairCreated' && fromBlock === blockNumber ? [{args:{pair,token0,token1}}] : [];
    },
  };
  // Force a canonical rescan under the corrected scope.
  blockHash = '0x' + 'ef'.repeat(32);
  index = tradeHistory(url.href, historyRpc, 12n, QWAP_VENUE);
  await index.start();
  await waitForSnapshot(v => v.status === 'ready' && v.swaps === '0');
  for (const event of ['PairCreated','Swap','QwapSwap','Mint','Burn']) {
    assert.deepEqual(ranges.get(event), [[78942n,79041n],[79042n,79141n],[79142n,79147n]], event);
  }
  assert.equal((await index.users()).indexedThrough.cadinal, '79147');
  console.log('PostgreSQL trade history checks passed');
} finally {
  await app?.close();
  await reader?.stop();
  await index?.stop();
  await admin`drop schema if exists ${admin(schema)} cascade`;
  await admin.end();
}
