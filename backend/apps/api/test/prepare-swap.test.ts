import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFunctionData } from 'viem';
import { QWAP } from '../src/adapters/qwap-registry.js';
import { QuoteError } from '../src/adapters/qwap.js';
import { QuoteStore } from '../src/services/quote-store.js';
import type { StoredQuote } from '../src/services/quote-store.js';
import { SwapPreparer, swapAbi, PREPARE_TIMEOUT_MS } from '../src/services/prepare-swap.js';
import type { ExecutionReader, UnsignedSwap } from '../src/services/prepare-swap.js';
import { tradeHistory } from '../src/services/trade-history.js';
import { buildApp } from '../src/app.js';

const time = 1_800_000_000_000;
const wallet = '0x7777777777777777777777777777777777777777';
const request = { chainId: 19480, tokenIn: QWAP.tokens[1].address, tokenOut: QWAP.tokens[0].address, amountIn: '1000000', slippageBps: 50 };
const quote: StoredQuote = {
  venue: 'qwap', venueName: 'QWAP', router: QWAP.router, chainId: 19480, tokenIn: request.tokenIn, tokenOut: request.tokenOut,
  amountIn: '1000000', amountOut: '2000000', minimumAmountOut: '1990000', slippageBps: 50,
  path: [request.tokenIn, request.tokenOut], pool: '0x3333333333333333333333333333333333333333', pools: ['0x3333333333333333333333333333333333333333'],
  routesChecked: 1, routesAvailable: 1, selectionBasis: 'highest-output-before-gas', alternatives: [],
  blockNumber: '42', blockHash: `0x${'a'.repeat(64)}`, quotedAt: new Date(time).toISOString(), expiresAt: new Date(time + 15000).toISOString(),
  executable: false, routeScope: 'direct-and-via-wqms', gasEstimate: null, priceImpactIncludingFeeBps: 30, poolFeeBps: 30, feeScope: 'per-hop',
};
function execution(overrides: Partial<ExecutionReader> = {}): ExecutionReader {
  return {
    chainId: async () => 19480,
    balance: async () => 1000000n,
    allowance: async (_token, owner, spender, block) => { assert.equal(owner, wallet); assert.equal(spender, QWAP.router); assert.equal(block, 42n); return 1000000n; },
    simulate: async () => [1000000n, 2000000n],
    estimateGas: async () => 100000n,
    blockHash: async () => quote.blockHash,
    ...overrides,
  };
}
function setup(overrides: Partial<ExecutionReader> = {}, fresh: StoredQuote = quote, now = () => time) {
  const store = new QuoteStore(now);
  const id = store.put(request, quote);
  const service = new SwapPreparer(store, { quote: async () => structuredClone(fresh) }, execution(overrides), now);
  return { service, id, store };
}
function errorCode(code: string) { return (e: unknown) => e instanceof QuoteError && e.code === code; }

test('prepares exact unsigned calldata only after sender-specific simulation', async () => {
  let simulated: UnsignedSwap | undefined;
  const { service, id } = setup({ simulate: async (tx, block) => { simulated = tx; assert.equal(block, 42n); return [1000000n, 2000000n]; } });
  const result = await service.prepare(id, wallet);
  assert.equal(result.status, 'prepared');
  if (result.status !== 'prepared') return assert.fail();
  assert.equal(result.transaction.chainId, 19480);
  assert.equal(result.transaction.from, wallet);
  assert.equal(result.transaction.to, QWAP.router);
  assert.equal(result.transaction.value, '0');
  assert.equal(result.transaction.gas, '170000');
  assert.deepEqual(result.gasPolicy, { marginBps: 2000, perHopBuffer: '50000' });
  assert.equal(simulated?.data, result.transaction.data);
  const decoded = decodeFunctionData({ abi: swapAbi, data: result.transaction.data });
  assert.deepEqual(decoded.args, [1000000n, 1990000n, quote.path, wallet, BigInt(time / 1000 + 120)]);
});
test('missing allowance yields exact approval instructions with no transaction', async () => {
  for (const allowance of [0n, 500000n]) {
    const { service, id } = setup({ allowance: async () => allowance, simulate: async () => { assert.fail('Must not simulate before allowance'); } });
    const result = await service.prepare(id, wallet);
    assert.equal(result.status, 'approval_required');
    if (result.status !== 'approval_required') return assert.fail();
    assert.equal(result.transaction, null);
    assert.equal(result.amount, '1000000');
    assert.equal(result.spender, QWAP.router);
    assert.equal(result.resetAllowanceFirst, allowance > 0n);
    assert.equal(result.refreshQuoteAfterApproval, true);
  }
});
test('rejects insufficient balance, wrong chain, bad simulation and reorg', async () => {
  const cases: [Partial<ExecutionReader>, string][] = [
    [{ balance: async () => 1n }, 'INSUFFICIENT_TOKEN_BALANCE'],
    [{ chainId: async () => 1 }, 'CHAIN_MISMATCH'],
    [{ simulate: async () => { throw new Error('private provider error'); } }, 'SIMULATION_FAILED'],
    [{ estimateGas: async () => { throw new Error('revert'); } }, 'SIMULATION_FAILED'],
    [{ simulate: async () => [1000000n, 1900000n] }, 'INVALID_SIMULATION'],
    [{ estimateGas: async () => 0n }, 'INVALID_SIMULATION'],
    [{ blockHash: async () => `0x${'b'.repeat(64)}` }, 'BLOCK_REORG'],
  ];
  for (const [overrides, code] of cases) {
    const { service, id } = setup(overrides);
    await assert.rejects(service.prepare(id, wallet), errorCode(code));
  }
});
test('rejects route/pool changes and does not weaken original minimum output', async () => {
  for (const fresh of [{ ...quote, path: [...quote.path].reverse() }, { ...quote, pools: [wallet] }] satisfies StoredQuote[]) {
    const { service, id } = setup({}, fresh);
    await assert.rejects(service.prepare(id, wallet), errorCode('ROUTE_CHANGED_REQUOTE'));
  }
  const moved = setup({}, { ...quote, amountOut: '1989999' });
  await assert.rejects(moved.service.prepare(moved.id, wallet), errorCode('PRICE_MOVED_REQUOTE'));
  const changed = setup({ simulate: async () => [1000000n, 1995000n] }, { ...quote, amountOut: '1995000', minimumAmountOut: '1985025' });
  const result = await changed.service.prepare(changed.id, wallet);
  assert.equal(result.status, 'prepared');
  if (result.status === 'prepared') assert.equal(result.minimumAmountOut, '1990000');
});
test('quote storage expires, evicts and isolates caller mutations', () => {
  let now = time;
  const store = new QuoteStore(() => now, 1);
  const mutable = structuredClone(quote);
  const id = store.put(request, mutable);
  mutable.path[0] = wallet;
  const returned = store.get(id);
  returned.quote.path[0] = wallet;
  assert.equal(store.get(id).quote.path[0], request.tokenIn);
  const next = store.put(request, quote);
  assert.throws(() => store.get(id), errorCode('QUOTE_EXPIRED_OR_UNKNOWN'));
  now += 15000;
  assert.throws(() => store.get(next), errorCode('QUOTE_EXPIRED_OR_UNKNOWN'));
});
test('rejects unknown quotes and invalid wallets before RPC', async () => {
  const { service, id } = setup({ chainId: async () => { assert.fail('No RPC allowed'); } });
  await assert.rejects(service.prepare('unknown', wallet), errorCode('QUOTE_EXPIRED_OR_UNKNOWN'));
  await assert.rejects(service.prepare(id, 'bad'), errorCode('INVALID_WALLET'));
  await assert.rejects(service.prepare(id, '0x0000000000000000000000000000000000000000'), errorCode('INVALID_WALLET'));
});
test('rejects quote expiry during simulation', async () => {
  let now = time;
  const { service, id } = setup({ simulate: async () => { now += 15000; return [1000000n, 2000000n]; } }, quote, () => now);
  await assert.rejects(service.prepare(id, wallet), errorCode('PREPARATION_EXPIRED'));
});
test('bounds concurrent preparation and enforces deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { service, id } = setup({ chainId: () => new Promise(() => {}) });
  const first = service.prepare(id, wallet), second = service.prepare(id, wallet);
  const assertions = Promise.all([assert.rejects(first, errorCode('PREPARATION_TIMEOUT')), assert.rejects(second, errorCode('PREPARATION_TIMEOUT'))]);
  await assert.rejects(service.prepare(id, wallet), errorCode('PREPARATION_CAPACITY_EXCEEDED'));
  t.mock.timers.tick(PREPARE_TIMEOUT_MS + 1);
  await assertions;
});
test('HTTP rejects caller-controlled execution fields and preparation is off by default', async (t) => {
  const app = await buildApp(); t.after(() => app.close());
  const payload = { quoteId: '12345678-1234-4234-8234-123456789abc', wallet };
  const disabled = await app.inject({ method: 'POST', url: '/v1/transactions/prepare', payload });
  assert.equal(disabled.statusCode, 503);
  assert.equal(disabled.json().error, 'TRANSACTION_PREPARATION_DISABLED');
  for (const patch of [{ recipient: wallet }, { data: '0x1234' }, { chainId: 1 }, { amountIn: '1000' }, { spender: wallet }]) {
    const res = await app.inject({ method: 'POST', url: '/v1/transactions/prepare', payload: { ...payload, ...patch } });
    assert.equal(res.statusCode, 400);
  }
});

test('approval instructions reject reorgs, missing blocks and expiry during the final block check', async () => {
  for (const blockHash of [null, `0x${'b'.repeat(64)}` as const]) {
    const {service,id}=setup({allowance:async()=>0n,blockHash:async()=>blockHash});
    await assert.rejects(service.prepare(id,wallet),errorCode('BLOCK_REORG'));
  }
  let now=time;
  const {service,id}=setup({allowance:async()=>0n,blockHash:async()=>{now+=15000;return quote.blockHash;}},quote,()=>now);
  await assert.rejects(service.prepare(id,wallet),errorCode('PREPARATION_EXPIRED'));
});
test('refresh cannot change approval token, output token, input amount, slippage or output bounds',async()=>{
  for(const change of [
    {tokenIn:wallet},{tokenOut:wallet},{amountIn:'999999'},{slippageBps:500},
    {amountOut:'0'},{amountOut:(1n<<256n).toString()},{minimumAmountOut:'0'},
    {minimumAmountOut:'1980000'},{minimumAmountOut:'2000001'},
  ] satisfies Partial<StoredQuote>[]) {
    const {service,id}=setup({chainId:async()=>{assert.fail('No wallet RPC before intent validation');}},{...quote,...change});
    await assert.rejects(service.prepare(id,wallet),errorCode('QUOTE_INTENT_MISMATCH'));
  }
});
test('both approval and transaction branches reject invalid, future and excessive expiry windows',async()=>{
  for(const allowance of [0n,1000000n])for(const change of [
    {expiresAt:'invalid'},{quotedAt:'invalid'},
    {expiresAt:new Date(time+15001).toISOString()},
    {quotedAt:new Date(time+1).toISOString()},
    {expiresAt:new Date(time).toISOString()},
  ]) {
    const {service,id}=setup({allowance:async()=>allowance,simulate:async()=>{assert.fail('No simulation of invalid expiry');}},{...quote,...change});
    await assert.rejects(service.prepare(id,wallet),errorCode('PREPARATION_EXPIRED'));
  }
});
test('quote store rejects malformed and already expired expiry timestamps',()=>{
  const store=new QuoteStore(()=>time);
  for(const expiresAt of ['invalid',new Date(time).toISOString(),new Date(time-1).toISOString()]) {
    assert.throws(()=>store.put(request,{...quote,expiresAt}),errorCode('QUOTE_EXPIRED_OR_UNKNOWN'));
  }
});

test('fee route refresh cannot replace executor, treasury, fee or switch to a direct router',async()=>{
  const fee = {executor:'0x4444444444444444444444444444444444444444' as const,codeHash:`0x${'c'.repeat(64)}` as const,treasury:wallet,
    bps:10,token:request.tokenIn,amount:'1000',netAmountIn:'999000',collection:'input' as const} as const;
  const initial: StoredQuote = {...quote,cadinalFee:fee};
  for(const fresh of [quote,{...initial,cadinalFee:{...fee,bps:20}},{...initial,cadinalFee:{...fee,treasury:QWAP.router}},{...initial,cadinalFee:{...fee,executor:QWAP.router}}]) {
    const store=new QuoteStore(()=>time);const id=store.put(request,initial);
    const service=new SwapPreparer(store,{quote:async()=>fresh},execution({chainId:async()=>assert.fail('No wallet RPC on changed fee terms')}),()=>time);
    await assert.rejects(service.prepare(id,wallet),errorCode('ROUTE_CHANGED_REQUOTE'));
  }
});

test('custom swap deadlines are encoded in calldata and bounded before RPC work', async () => {
  for (const seconds of [60, 120, 1800]) {
    const {service,id}=setup();
    const result=await service.prepare(id,wallet,seconds);
    assert.equal(result.status,'prepared');
    if(result.status!=='prepared')return assert.fail();
    const expected=BigInt(time/1000+seconds);
    assert.equal(result.deadline,expected.toString());
    const decoded=decodeFunctionData({abi:swapAbi,data:result.transaction.data});
    assert.equal(decoded.args[decoded.args.length-1],expected);
  }
  for(const seconds of [0,59,1801,120.5,NaN,Infinity]) {
    const {service,id}=setup();
    await assert.rejects(service.prepare(id,wallet,seconds),errorCode('INVALID_SWAP_DEADLINE'));
  }
});
test('HTTP rejects out-of-range swap deadlines', async t => {
  const app=await buildApp();t.after(()=>app.close());
  for(const seconds of [0,59,1801,120.5]) {
    const response=await app.inject({method:'POST',url:'/v1/transactions/prepare',payload:{quoteId:'11111111-1111-4111-8111-111111111111',wallet,deadlineSeconds:seconds}});
    assert.equal(response.statusCode,400);
  }
});

test('direct QWAP preparation retries a failed capture and never releases an untracked transaction', async t => {
  const { store, id } = setup();
  const trades = tradeHistory('postgres://localhost/unused', {} as Parameters<typeof tradeHistory>[1], 12n);
  t.after(() => trades.stop());
  let attempts = 0;
  trades.recordPreparation = async tx => {
    attempts++;
    assert.equal(tx.to, QWAP.router);
    if (attempts !== 2) throw new Error('Capture failed');
  };
  const app = await buildApp({ trades, now: () => time, quoteStore: store, execution: execution(),
    quotes: { ready: () => true, quote: async () => structuredClone(quote) } });
  t.after(() => app.close());
  const request = { method:'POST' as const, url:'/v1/transactions/prepare', payload:{ quoteId:id, wallet } };
  assert.equal((await app.inject(request)).json().status, 'prepared');
  assert.equal(attempts,2);
  const failed = await app.inject(request);
  assert.equal(failed.statusCode,503);
  assert.deepEqual(failed.json(), {error:'PREPARATION_UNAVAILABLE'});
});
