import { QWAP_VENUE } from '../src/adapters/venue.js';
import { decodeFunctionData } from 'viem';
import { executorAbi } from '../src/services/prepare-swap.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QwapQuotes, QuoteError, QUOTE_TIMEOUT_MS } from '../src/adapters/qwap.js';
import type { QwapReader, Snapshot } from '../src/adapters/qwap.js';
import { QWAP } from '../src/adapters/qwap-registry.js';
import { buildApp } from '../src/app.js';

const time = 1_800_000_000_000;
const block: Snapshot = { number: 42n, hash: `0x${'a'.repeat(64)}`, timestamp: BigInt(time / 1000) };
const pair = '0x3333333333333333333333333333333333333333';
const request = { chainId: 19480, tokenIn: QWAP.tokens[1].address, tokenOut: QWAP.tokens[0].address, amountIn: '1000000', slippageBps: 50 };
const reserve0 = 2_000_000n * 10n ** 18n;
const reserve1 = 1_000_000n * 10n ** 6n;
const expected = 1_000_000n * 997n * reserve0 / (reserve1 * 1000n + 1_000_000n * 997n);
function reader(overrides: Partial<QwapReader> = {}): QwapReader {
  return {
    chainId: async () => 19480,
    block: async () => block,
    codeHash: async (address, number) => {
      assert.equal(number, 42n);
      if (address === QWAP.router) return QWAP.routerHash;
      if (address === QWAP.factory) return QWAP.factoryHash;
      return QWAP.tokens.find(t => t.address === address)?.codeHash;
    },
    read: async (address, method, _args, number) => {
      assert.equal(number, 42n, 'Every contract read must use the snapshot block');
      switch (method) {
        case 'factory': assert.ok([QWAP.router, pair].includes(address)); return QWAP.factory;
        case 'WQMS': return QWAP.tokens[0].address;
        case 'getPair': return pair;
        case 'token0': return QWAP.tokens[0].address;
        case 'token1': return QWAP.tokens[1].address;
        case 'getReserves': return [reserve0, reserve1, 100];
        case 'getAmountsOut': return [1_000_000n, expected];
        default: throw new Error('Unexpected read');
      }
    },
    ...overrides,
  };
}
function changedRead(method: string, value: unknown): QwapReader {
  const original = reader();
  return reader({ read: async (...args) => args[1] === method ? value : original.read(...args) });
}
async function fails(rpc: QwapReader, code: string) {
  const service = new QwapQuotes(rpc, () => time);
  await assert.rejects(service.quote(request), (e: unknown) => e instanceof QuoteError && e.code === code);
  assert.equal(service.ready(), false);
}
test('quotes pinned direct pool, preserves integer amounts and rounds minimum down', async () => {
  let now = time;
  const service = new QwapQuotes(reader(), () => now);
  const quote = await service.quote(request);
  assert.equal(quote.amountOut, expected.toString());
  assert.equal(quote.minimumAmountOut, (expected * 9950n / 10000n).toString());
  assert.equal(quote.executable, false);
  assert.equal(quote.blockHash, block.hash);
  assert.equal(quote.gasEstimate, null);
  assert.equal(quote.venue, 'qwap');
  assert.equal(service.ready(), true);
  now += 30_000;
  assert.equal(service.ready(), false);
});
test('rejects wrong network, missing bytecode and stale/future blocks', async () => {
  await fails(reader({ chainId: async () => 1 }), 'CHAIN_MISMATCH');
  await fails(reader({ codeHash: async () => undefined }), 'CONTRACT_IDENTITY_MISMATCH');
  await fails(reader({ block: async () => ({ ...block, timestamp: block.timestamp - 121n }) }), 'STALE_BLOCK');
  await fails(reader({ block: async () => ({ ...block, timestamp: block.timestamp + 16n }) }), 'STALE_BLOCK');
});
test('rejects untrusted pool identities and inconsistent reserves/quotes', async () => {
  await fails(changedRead('factory', pair), 'CONTRACT_IDENTITY_MISMATCH');
  await fails(changedRead('WQMS', pair), 'CONTRACT_IDENTITY_MISMATCH');
  await fails(changedRead('getPair', '0x0000000000000000000000000000000000000000'), 'NO_DIRECT_POOL');
  await fails(changedRead('token1', pair), 'INVALID_POOL');
  await fails(changedRead('getReserves', [-1n, reserve1, 100]), 'INVALID_RESERVES');
  await fails(changedRead('getReserves', [0n, reserve1, 100]), 'INSUFFICIENT_LIQUIDITY');
  await fails(changedRead('getAmountsOut', [1_000_000n, expected + 1n]), 'QUOTE_RESERVE_MISMATCH');
  await fails(changedRead('getAmountsOut', [2n, expected]), 'INVALID_QUOTE');
  await fails(changedRead('getAmountsOut', [1_000_000n, 0n]), 'INVALID_QUOTE');
});
test('detects a reorg during quote calculation', async () => {
  await fails(reader({ block: async (number) => number === undefined ? block : { ...block, hash: `0x${'b'.repeat(64)}` } }), 'BLOCK_REORG');
});
test('does not leak upstream errors', async () => {
  await fails(reader({ chainId: async () => { throw new Error('secret upstream credential'); } }), 'UPSTREAM_UNAVAILABLE');
});
test('rejects unlisted tokens without invoking RPC', async () => {
  let calls = 0;
  const service = new QwapQuotes(reader({ chainId: async () => { calls++; return 19480; } }));
  await assert.rejects(service.quote({ ...request, tokenIn: pair }), (e: unknown) => e instanceof QuoteError && e.code === 'UNSUPPORTED_TOKEN');
  assert.equal(calls, 0);
});
test('bounds concurrent quote work and releases capacity after failure', async () => {
  let release!: (chain: number) => void;
  const wait = new Promise<number>(resolve => { release = resolve; });
  const service = new QwapQuotes(reader({ chainId: () => wait }), () => time);
  const requests = Array.from({ length: 4 }, () => service.quote(request));
  const settled = Promise.allSettled(requests);
  await assert.rejects(service.quote(request), (e: unknown) => e instanceof QuoteError && e.code === 'QUOTE_CAPACITY_EXCEEDED');
  release(1);
  assert.ok((await settled).every(result => result.status === 'rejected'));
  await assert.rejects(service.quote(request), (e: unknown) => e instanceof QuoteError && e.code === 'CHAIN_MISMATCH');
});
test('quote deadline expires safely while unfinished work retains its slot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const service = new QwapQuotes(reader({ chainId: () => new Promise(() => {}) }));
  const pending = service.quote(request);
  const assertion = assert.rejects(pending, (e: unknown) => e instanceof QuoteError && e.code === 'QUOTE_TIMEOUT');
  t.mock.timers.tick(QUOTE_TIMEOUT_MS + 1);
  await assertion;
  assert.equal(service.ready(), false);
});
test('HTTP endpoint exposes one real-adapter quote and no execution data', async (t) => {
  const app = await buildApp({ quotes: new QwapQuotes(reader(), () => time) });
  t.after(() => app.close());
  assert.equal((await app.inject('/health/ready')).statusCode, 503);
  const res = await app.inject({ method: 'POST', url: '/v1/quotes', payload: request });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().quotes[0].amountOut, expected.toString());
  assert.equal(res.json().quotes[0].executable, false);
  assert.equal(res.json().quotes[0].data, undefined);
  // A successful quote does not replace independent dependency health checks.
  assert.equal((await app.inject('/health/ready')).statusCode, 503);
  const unsupported = await app.inject({ method: 'POST', url: '/v1/quotes', payload: { ...request, tokenIn: pair } });
  assert.equal(unsupported.statusCode, 422);
  const tokens = (await app.inject('/v1/tokens')).json();
  assert.equal(tokens.tokens.length, 6);
  const usdt = tokens.tokens.find((token: { symbol: string }) => token.symbol === 'USDT');
  assert.equal(usdt.address, '0x5D1386fC130143F92511bC2D18124D3E414ed429');
  assert.equal(usdt.decimals, 6);
  const wbtc = tokens.tokens.find((token: { symbol: string }) => token.symbol === 'WBTC');
  assert.equal(wbtc.address, '0x5eBfE302200a5b22E182a5C0D10444Fe44b2A678');
  assert.equal(wbtc.decimals, 8);
  assert.equal(tokens.tokens[0].codeHash, undefined);
});

const usdc = QWAP.tokens[1].address;
const wqms = QWAP.tokens[0].address;
const weth = QWAP.tokens[2].address;
const multiRequest = { ...request, tokenOut: weth };
function routeReader(options: { missingDirect?: boolean; missingBridge?: boolean; bridgeWins?: boolean; corruptIntermediate?: boolean; failDirect?: boolean; badBridgeCode?: boolean } = {}): QwapReader {
  const pools = [
    { address: '0x4444444444444444444444444444444444444444', a: usdc, b: weth, x: 100_000_000n, y: options.bridgeWins === false ? 800_000_000n : 100_000_000n },
    { address: '0x5555555555555555555555555555555555555555', a: usdc, b: wqms, x: 100_000_000n, y: 200_000_000n },
    { address: '0x6666666666666666666666666666666666666666', a: wqms, b: weth, x: 100_000_000n, y: 200_000_000n },
  ];
  const base = reader();
  return reader({
    codeHash: async (address, number) => options.badBridgeCode && address === wqms ? undefined : base.codeHash(address, number),
    read: async (address, method, args, number) => {
      assert.equal(number, 42n);
      if (method === 'getPair') {
        const p = pools.find(p => (p.a === args[0] && p.b === args[1]) || (p.a === args[1] && p.b === args[0]));
        if (p === pools[0] && options.failDirect) throw new Error('RPC failed');
        if (!p || (p === pools[0] && options.missingDirect) || (p === pools[2] && options.missingBridge)) return '0x0000000000000000000000000000000000000000';
        return p.address;
      }
      if (method === 'getAmountsOut') {
        const path = args[1] as string[];
        const amounts = [args[0] as bigint];
        for (let i = 0; i < path.length - 1; i++) {
          const p = pools.find(p => (p.a === path[i] && p.b === path[i+1]) || (p.b === path[i] && p.a === path[i+1]))!;
          const [x, y] = p.a === path[i] ? [p.x, p.y] : [p.y, p.x];
          const amount = amounts[i]!;
          amounts.push(amount * 997n * y / (x * 1000n + amount * 997n));
        }
        if (path.length === 3 && options.corruptIntermediate) amounts[1] = amounts[1]! + 1n;
        return amounts;
      }
      if (method === 'factory') return QWAP.factory;
      const p = pools.find(p => p.address === address);
      if (p) {
        if (method === 'token0') return p.a;
        if (method === 'token1') return p.b;
        if (method === 'getReserves') return [p.x, p.y, 100];
      }
      return base.read(address, method, args, number);
    },
  });
}
test('selects higher-output bridge route and retains direct alternative', async () => {
  const quote = await new QwapQuotes(routeReader(), () => time).quote(multiRequest);
  assert.deepEqual(quote.path, [usdc, wqms, weth]);
  assert.equal(quote.pools.length, 2);
  assert.equal(quote.pool, null);
  assert.equal(quote.routesChecked, 2);
  assert.equal(quote.routesAvailable, 2);
  assert.equal(quote.alternatives.length, 1);
  assert.ok(BigInt(quote.amountOut) > BigInt(quote.alternatives[0]!.amountOut));
  assert.equal(quote.selectionBasis, 'highest-output-before-gas');
  assert.equal(quote.feeScope, 'per-hop');
});
test('keeps direct route when it yields more output', async () => {
  const quote = await new QwapQuotes(routeReader({ bridgeWins: false }), () => time).quote(multiRequest);
  assert.deepEqual(quote.path, [usdc, weth]);
  assert.equal(quote.pools.length, 1);
});
test('supports reverse direction and validates reserve orientation at every hop', async () => {
  const quote = await new QwapQuotes(routeReader({ missingDirect: true }), () => time).quote({ ...multiRequest, tokenIn: weth, tokenOut: usdc });
  assert.deepEqual(quote.path, [weth, wqms, usdc]);
  assert.ok(BigInt(quote.amountOut) > 0n);
});
test('missing pools permit alternatives, but no pools returns NO_ROUTE', async () => {
  const bridge = await new QwapQuotes(routeReader({ missingDirect: true }), () => time).quote(multiRequest);
  assert.deepEqual(bridge.path, [usdc, wqms, weth]);
  assert.equal(bridge.routesAvailable, 1);
  const direct = await new QwapQuotes(routeReader({ missingBridge: true }), () => time).quote(multiRequest);
  assert.deepEqual(direct.path, [usdc, weth]);
  await assert.rejects(new QwapQuotes(routeReader({ missingDirect: true, missingBridge: true }), () => time).quote(multiRequest), (e: unknown) => e instanceof QuoteError && e.code === 'NO_ROUTE');
});
test('does not silently choose a winner after integrity or RPC failures', async () => {
  for (const [options, code] of [
    [{ corruptIntermediate: true }, 'QUOTE_RESERVE_MISMATCH'],
    [{ failDirect: true }, 'UPSTREAM_UNAVAILABLE'],
    [{ badBridgeCode: true }, 'CONTRACT_IDENTITY_MISMATCH'],
  ] as const) {
    await assert.rejects(new QwapQuotes(routeReader(options), () => time).quote(multiRequest), (e: unknown) => e instanceof QuoteError && e.code === code);
  }
});
test('wrapped native endpoint does not create a cyclic bridge route', async () => {
  const quote = await new QwapQuotes(reader(), () => time).quote(request);
  assert.equal(quote.routesChecked, 1);
  assert.deepEqual(quote.path, [usdc, wqms]);
});

test('HTTP quote ID binds preparation to the server-issued route', async (t) => {
  const app = await buildApp({
    now: () => time,
    quotes: new QwapQuotes(reader(), () => time),
    execution: {
      chainId: async () => 19480,
      balance: async () => 1000000n,
      allowance: async () => 1000000n,
      simulate: async () => [1000000n, expected],
      estimateGas: async () => 120000n,
      blockHash: async () => block.hash,
    },
  });
  t.after(() => app.close());
  const quoted = await app.inject({ method: 'POST', url: '/v1/quotes', payload: request });
  const quoteId = quoted.json().quotes[0].quoteId;
  assert.match(quoteId, /^[0-9a-f-]{36}$/);
  const result = await app.inject({ method: 'POST', url: '/v1/transactions/prepare', payload: { quoteId, wallet: pair } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().status, 'prepared');
  assert.equal(result.json().recipient, pair);
  assert.equal(result.json().transaction.to, QWAP.router);
  assert.equal(result.json().transaction.value, '0');
});

const lpWallet = '0x7777777777777777777777777777777777777777';
function poolReader(changes: Record<string, unknown> = {}): QwapReader {
  const original = reader();
  return reader({ read: async (...args) => {
    if (args[1] in changes) return changes[args[1]];
    if (args[1] === 'totalSupply') return 10003n;
    if (args[1] === 'balanceOf') { assert.deepEqual(args[2], [lpWallet]); assert.equal(args[3], 42n); return 3000n; }
    return original.read(...args);
  } });
}
test('LP positions use canonical token order and floor exact pro-rata reserve estimates', async () => {
  const adapter = new QwapQuotes(poolReader(), () => time);
  const result = await adapter.pool(request.tokenIn, request.tokenOut, lpWallet);
  assert.equal(result.token0.address, request.tokenOut);
  assert.equal(result.position?.estimatedAmount0, (reserve0 * 3000n / 10003n).toString());
  assert.equal(result.position?.estimatedAmount1, (reserve1 * 3000n / 10003n).toString());
  assert.equal(result.position?.shareBps, '2999');
  assert.equal(result.position?.executable, false);
  assert.equal(result.blockHash, block.hash);
  assert.equal((await adapter.pool(request.tokenOut, request.tokenIn)).position, null);
  assert.equal(adapter.ready(), false, 'Pool reads must not mark quotes ready');
});
test('pool reads reject malformed LP state, unknown tokens, stale blocks and reorgs', async () => {
  for (const changes of [{totalSupply: 2999n}, {totalSupply: -1n}, {balanceOf: '3000'}, {totalSupply: 0n, balanceOf: 0n}]) {
    await assert.rejects(new QwapQuotes(poolReader(changes), () => time).pool(request.tokenIn, request.tokenOut, lpWallet), /INVALID_LP_STATE/);
  }
  const adapter = new QwapQuotes(poolReader(), () => time);
  await assert.rejects(adapter.pool(lpWallet, request.tokenOut), /UNSUPPORTED_TOKEN/);
  await assert.rejects(adapter.pool(request.tokenIn, request.tokenIn), /INVALID_TOKEN_PAIR/);
  await assert.rejects(adapter.pool(request.tokenIn, request.tokenOut, '0x0000000000000000000000000000000000000000'), /INVALID_WALLET/);
  for (const [rpc, error] of [
    [reader({chainId: async () => 1}), /CHAIN_MISMATCH/],
    [reader({codeHash: async () => undefined}), /CONTRACT_IDENTITY_MISMATCH/],
    [{...poolReader(), block: async () => ({...block, timestamp: block.timestamp - 121n})}, /STALE_BLOCK/],
    [{...poolReader(), block: async (n?: bigint) => n === undefined ? block : {...block, hash: `0x${'b'.repeat(64)}` as const}}, /BLOCK_REORG/],
  ] as const) await assert.rejects(new QwapQuotes(rpc, () => time).pool(request.tokenIn, request.tokenOut), error);
});
test('empty pools return zero estimates and absent pools are distinguished', async () => {
  const empty = new QwapQuotes(poolReader({totalSupply: 0n, balanceOf: 0n, getReserves: [0n, 0n, 0]}), () => time);
  assert.equal((await empty.pool(request.tokenIn, request.tokenOut, lpWallet)).position?.estimatedAmount0, '0');
  await assert.rejects(new QwapQuotes(poolReader({getPair: '0x0000000000000000000000000000000000000000'}), () => time).pool(request.tokenIn, request.tokenOut), (error: unknown) => error instanceof QuoteError && error.status === 404);
});
test('pool API validates query and configured venues and sanitizes RPC failures', async () => {
  const url = `/v1/pools/qwap?tokenA=${request.tokenIn}&tokenB=${request.tokenOut}`;
  const app = await buildApp({pools: [new QwapQuotes(poolReader(), () => time)]});
  try {
    const result = await app.inject(`${url}&wallet=${lpWallet}`);
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().position.lpBalance, '3000');
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal((await app.inject(`${url}&router=${lpWallet}`)).statusCode, 400);
    assert.equal((await app.inject(`${url}&wallet=invalid`)).statusCode, 400);
    assert.equal((await app.inject(url.replace('/qwap?', '/cardinal?'))).statusCode, 422);
  } finally { await app.close(); }
  const disabled = await buildApp();
  try { assert.equal((await disabled.inject(url)).statusCode, 503); } finally { await disabled.close(); }
  const broken = await buildApp({pools: [new QwapQuotes(reader({chainId: async () => { throw new Error('private RPC details'); }}))]});
  try { assert.deepEqual((await broken.inject(url)).json(), {error: 'UPSTREAM_UNAVAILABLE'}); } finally { await broken.close(); }
});
test('pool deadlines retain shared quote capacity until RPC work settles', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let release!: (chain: number) => void;
  const blocked = new Promise<number>(resolve => { release = resolve; });
  const adapter = new QwapQuotes(reader({chainId: () => blocked}), () => time);
  const pending = Array.from({length: 4}, () => adapter.pool(request.tokenIn, request.tokenOut));
  const checks = pending.map(p => assert.rejects(p, /POOL_TIMEOUT/));
  t.mock.timers.tick(QUOTE_TIMEOUT_MS + 1);
  await Promise.all(checks);
  await assert.rejects(adapter.quote(request), /QUOTE_CAPACITY_EXCEEDED/);
  release(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  await assert.rejects(adapter.pool(request.tokenIn, request.tokenOut), /CHAIN_MISMATCH/);
});
test('quote timestamps share one clock sample so lifetime stays exactly fifteen seconds',async()=>{
  let now=time;
  const result=await new QwapQuotes(reader(),()=>now++).quote(request);
  assert.equal(Date.parse(result.expiresAt)-Date.parse(result.quotedAt),15000);
});

function walletReader(balance: unknown = 900719925474099312345n, allowance: unknown = 500n): QwapReader {
  const original=reader();
  return reader({read:async(...args)=>{
    if(args[1]==='balanceOf'||args[1]==='allowance') {
      assert.equal(args[0],request.tokenIn);assert.equal(args[3],42n);
      assert.deepEqual(args[2],args[1]==='balanceOf'?[lpWallet]:[lpWallet,QWAP.router]);
      return args[1]==='balanceOf'?balance:allowance;
    }
    return original.read(...args);
  }});
}
test('wallet reads preserve exact balances and router allowance at one verified snapshot',async()=>{
  const adapter=new QwapQuotes(walletReader(),()=>time);
  const result=await adapter.walletToken(request.tokenIn,lpWallet);
  assert.equal(result.balance,'900719925474099312345');assert.equal(result.allowance,'500');
  assert.equal(result.spender,QWAP.router);assert.equal(result.blockHash,block.hash);assert.equal(adapter.ready(),false);
  const zero=await new QwapQuotes(walletReader(0n,0n),()=>time).walletToken(request.tokenIn,lpWallet);
  assert.equal(zero.balance,'0');assert.equal(zero.allowance,'0');
});
test('wallet reads reject invalid inputs, identities, stale state, malformed values and reorgs',async()=>{
  const adapter=new QwapQuotes(walletReader(),()=>time);
  await assert.rejects(adapter.walletToken(request.tokenIn,'0x0000000000000000000000000000000000000000'),/INVALID_WALLET/);
  await assert.rejects(adapter.walletToken(lpWallet,lpWallet),/UNSUPPORTED_TOKEN/);
  for(const value of [-1n,1n<<256n,'100',100])await assert.rejects(new QwapQuotes(walletReader(value),()=>time).walletToken(request.tokenIn,lpWallet),/INVALID_WALLET_STATE/);
  await assert.rejects(new QwapQuotes(walletReader(0n,-1n),()=>time).walletToken(request.tokenIn,lpWallet),/INVALID_WALLET_STATE/);
  for(const [rpc,error] of [
    [{...walletReader(),chainId:async()=>1},/CHAIN_MISMATCH/],
    [{...walletReader(),codeHash:async()=>undefined},/CONTRACT_IDENTITY_MISMATCH/],
    [{...walletReader(),block:async()=>({...block,timestamp:block.timestamp-121n})},/STALE_BLOCK/],
    [{...walletReader(),block:async(n?:bigint)=>n===undefined?block:{...block,hash:`0x${'b'.repeat(64)}` as const}},/BLOCK_REORG/],
  ] as const)await assert.rejects(new QwapQuotes(rpc,()=>time).walletToken(request.tokenIn,lpWallet),error);
});
test('wallet HTTP binds allowance to registered venue and rejects caller spender or token lists',async()=>{
  const url=`/v1/wallets/${lpWallet}/qwap?token=${request.tokenIn}`;
  const app=await buildApp({wallets:[new QwapQuotes(walletReader(),()=>time)]});
  try {
    const result=await app.inject(url);assert.equal(result.statusCode,200,result.body);assert.equal(result.headers['cache-control'],'no-store');
    assert.deepEqual((await app.inject('/v1/capabilities')).json().operations.walletReads,{enabled:true,venues:['qwap']});
    assert.equal((await app.inject(`${url}&spender=${lpWallet}`)).statusCode,400);
    assert.equal((await app.inject(`${url}&token=${request.tokenOut}`)).statusCode,400);
    assert.equal((await app.inject(url.replace('/qwap?','/cardinal?'))).statusCode,422);
  }finally{await app.close();}
  const disabled=await buildApp();try{assert.equal((await disabled.inject(url)).statusCode,503);}finally{await disabled.close();}
  const broken=await buildApp({wallets:[new QwapQuotes(reader({chainId:async()=>{throw new Error('private provider details');}}))]});
  try{assert.deepEqual((await broken.inject(url)).json(),{error:'UPSTREAM_UNAVAILABLE'});}finally{await broken.close();}
});
test('wallet timeouts retain shared capacity until underlying RPC settles',async(t)=>{
  t.mock.timers.enable({apis:['setTimeout']});let release!: (n:number)=>void;
  const blocked=new Promise<number>(resolve=>{release=resolve;});
  const adapter=new QwapQuotes(reader({chainId:()=>blocked}),()=>time);
  const checks=Array.from({length:4},()=>assert.rejects(adapter.walletToken(request.tokenIn,lpWallet),/WALLET_READ_TIMEOUT/));
  t.mock.timers.tick(QUOTE_TIMEOUT_MS+1);await Promise.all(checks);
  await assert.rejects(adapter.quote(request),/QUOTE_CAPACITY_EXCEEDED/);
  release(1);await new Promise<void>(resolve=>setImmediate(resolve));
  await assert.rejects(adapter.walletToken(request.tokenIn,lpWallet),/CHAIN_MISMATCH/);
});

const executorConfig = { address: '0x4444444444444444444444444444444444444444' as const, codeHash: `0x${'c'.repeat(64)}` as const, treasury: lpWallet, feeBps: 10 } as const;
function feeReader(): QwapReader {
  const base = reader();
  return reader({
    codeHash: async (address, block) => address === executorConfig.address ? executorConfig.codeHash : base.codeHash(address, block),
    read: async (...args) => {
      const [,method,values] = args;
      if (method === 'feeBps') return 10;
      if (method === 'treasury') return lpWallet;
      if (method === 'routerCodeHashes') return QWAP.routerHash;
      if (method === 'tokenCodeHashes') return QWAP.tokens.find(t => t.address === values[0])?.codeHash;
      if (method === 'getAmountsOut') {
        const net = values[0] as bigint;
        assert.equal(net, 999000n);
        return [net, net * 997n * reserve0 / (reserve1 * 1000n + net * 997n)];
      }
      return base.read(...args);
    },
  });
}
test('executor quotes use net input, disclose input fee and prepare gross approval to executor', async () => {
  const adapter = new QwapQuotes(feeReader(), () => time, {...QWAP_VENUE, executor: executorConfig});
  const result = await adapter.quote(request);
  assert.equal(result.amountIn, '1000000');
  assert.equal(result.cardinalFee?.amount, '1000');
  assert.equal(result.cardinalFee?.netAmountIn, '999000');
  assert.ok(BigInt(result.amountOut) < expected);
  let allowance = 0n;
  const app = await buildApp({quotes:adapter,now:()=>time,execution:{
    chainId:async()=>19480,balance:async()=>1000000n,
    allowance:async(_token,_owner,spender)=>{assert.equal(spender,executorConfig.address);return allowance;},
    blockHash:async()=>block.hash,estimateGas:async()=>150000n,
    simulate:async(tx)=>{
      assert.equal(tx.to,executorConfig.address);
      const decoded = decodeFunctionData({abi:executorAbi,data:tx.data});
      assert.equal(decoded.args[0],QWAP.router);assert.equal(decoded.args[1],1000000n);
      assert.deepEqual(decoded.args[3],result.path);
      return [999000n,BigInt(result.amountOut)];
    },
  }});
  try {
    const quoteResponse = await app.inject({method:'POST',url:'/v1/quotes',payload:request});
    assert.equal(quoteResponse.statusCode,200,quoteResponse.body);
    const quoteId = quoteResponse.json().quotes[0].quoteId;
    const prepare = () => app.inject({method:'POST',url:'/v1/transactions/prepare',payload:{quoteId,wallet:lpWallet}});
    const approval = await prepare();assert.equal(approval.statusCode,200,approval.body);
    assert.equal(approval.json().spender,executorConfig.address);assert.equal(approval.json().amount,'1000000');
    allowance = 1000000n;
    const tx = await prepare();assert.equal(tx.statusCode,200,tx.body);assert.equal(tx.json().status,'prepared');
    assert.equal(tx.json().cardinalFee.treasury,lpWallet);
  } finally {await app.close();}
});
test('executor identity, immutable fee and router/token allowlists must match configuration',async()=>{
  const base = feeReader();
  for (const rpc of [
    {...base,codeHash:async()=>undefined},
    ...['feeBps','treasury','routerCodeHashes','tokenCodeHashes'].map(method=>({...base,read:async(...args: Parameters<QwapReader['read']>)=>args[1]===method?undefined:base.read(...args)})),
  ]) await assert.rejects(new QwapQuotes(rpc,()=>time,{...QWAP_VENUE,executor:executorConfig}).quote(request));
});


for (const index of [3, 4] as const) test(`${QWAP.tokens[index].symbol} quotes preserve base units and enforce its pinned runtime`, async () => {
  const token = QWAP.tokens[index];
  const amount = 10n ** BigInt(token.decimals);
  const reserveToken = 1_000n * amount;
  const output = amount * 997n * reserve0 / (reserveToken * 1000n + amount * 997n);
  const base = reader();
  const tokenReader = reader({ read: async (...args) => {
    if (args[1] === 'token1') return token.address;
    if (args[1] === 'getReserves') return [reserve0, reserveToken, 100];
    if (args[1] === 'getAmountsOut') return [amount, output];
    return base.read(...args);
  } });
  const input = { ...request, tokenIn: token.address, amountIn: amount.toString() };
  const quote = await new QwapQuotes(tokenReader, () => time).quote(input);
  assert.equal(quote.amountIn, amount.toString());
  assert.equal(quote.amountOut, output.toString());
  assert.deepEqual(quote.path, [token.address, QWAP.tokens[0].address]);
  const wrongCode = { ...tokenReader, codeHash: async (...args: Parameters<QwapReader['codeHash']>) => args[0] === token.address ? undefined : tokenReader.codeHash(...args) };
  await assert.rejects(new QwapQuotes(wrongCode, () => time).quote(input), error => error instanceof QuoteError && error.code === 'CONTRACT_IDENTITY_MISMATCH');
});

test('native quotes preserve QMS intent and only use WQMS in pool paths', async () => {
  const native = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
  const output = await new QwapQuotes(reader(), () => time).quote({ ...request, tokenOut: native });
  assert.equal(output.tokenOut, native); assert.equal(output.path.at(-1), QWAP.tokens[0].address);
  const amount = 10n ** 18n;
  const expectedOut = amount * 997n * reserve1 / (reserve0 * 1000n + amount * 997n);
  const input = await new QwapQuotes(changedRead('getAmountsOut', [amount, expectedOut]), () => time).quote({ ...request, tokenIn: native, tokenOut: QWAP.tokens[1].address, amountIn: amount.toString() });
  assert.equal(input.tokenIn, native); assert.equal(input.path[0], QWAP.tokens[0].address);
  assert.equal(input.amountOut, expectedOut.toString());
  await assert.rejects(new QwapQuotes(reader(), () => time).quote({ ...request, tokenIn: native }), error => error instanceof QuoteError && error.code === 'USE_WRAP_PREPARATION');
});

test('native wallet reads use eth_getBalance and return no ERC20 allowance', async () => {
  const native = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
  const wallet = '0x1111111111111111111111111111111111111111';
  const rpc = reader({ nativeBalance: async (owner, number) => { assert.equal(owner, wallet); assert.equal(number, 42n); return 123n; } });
  const result = await new QwapQuotes(rpc, () => time).walletToken(native, wallet);
  assert.equal(result.balance, '123'); assert.equal(result.token.symbol, 'QMS');
  assert.equal(result.allowance, null); assert.equal(result.spender, null); assert.equal(result.swapSpender, null);
});
