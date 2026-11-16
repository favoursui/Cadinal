import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFunctionData, zeroAddress } from 'viem';
import { NativePreparer, wrappedAbi } from '../src/services/prepare-native.js';
import type { NativeReader } from '../src/services/prepare-native.js';
import { SwapPreparer, swapAbi } from '../src/services/prepare-swap.js';
import type { ExecutionReader } from '../src/services/prepare-swap.js';
import { QuoteStore } from '../src/services/quote-store.js';
import type { StoredQuote } from '../src/services/quote-store.js';
import { CADINAL_VENUE } from '../src/adapters/cadinal-registry.js';
import { QWAP } from '../src/adapters/qwap-registry.js';
import { QuoteError } from '../src/adapters/qwap.js';
import { CHAIN_ID, NATIVE_QMS_ADDRESS } from '../../../packages/core/src/quote.js';
import { buildApp } from '../src/app.js';

const time = 1_800_000_000_000;
const wallet = '0x1111111111111111111111111111111111111111';
const block = { number: 42n, hash: `0x${'a'.repeat(64)}` as const, timestamp: BigInt(time / 1000) };
const fail = (code: string) => (e: unknown) => e instanceof QuoteError && e.code === code;
function nativeReader(overrides: Partial<NativeReader> = {}): NativeReader {
  return { chainId: async () => CHAIN_ID, block: async () => block, codeHash: async () => QWAP.tokens[0].codeHash,
    nativeBalance: async () => 10n ** 18n, wrappedBalance: async () => 10n ** 18n, gasPrice: async () => 10n,
    simulate: async () => {}, estimateGas: async () => 50_000n, ...overrides };
}
const request = { chainId: CHAIN_ID, operation: 'wrap' as const, amount: '1000000', wallet };

test('wrap and unwrap prepare exact caller transactions with no approval and reserve native gas', async () => {
  for (const operation of ['wrap', 'unwrap'] as const) {
    let calls = 0;
    const service = new NativePreparer(nativeReader({ simulate: async (tx, number) => {
      calls++; assert.equal(number, 42n); assert.equal(tx.account, wallet); assert.equal(tx.to, QWAP.tokens[0].address);
      const decoded = decodeFunctionData({ abi: wrappedAbi, data: tx.data });
      assert.equal(decoded.functionName, operation === 'wrap' ? 'deposit' : 'withdraw');
      if (decoded.functionName === 'withdraw') assert.equal(decoded.args[0], 1000000n);
      assert.equal(tx.value, operation === 'wrap' ? 1000000n : 0n);
    } }), () => time);
    const result = await service.prepare({ ...request, operation });
    assert.equal(calls, 1); assert.equal(result.approvalRequired, false);
    assert.equal(result.amountOut, request.amount); assert.equal(result.nativeGas.reserve, '1400000');
    assert.equal(result.transaction.gasPrice, '20'); assert.equal(result.transaction.gas, '70000');
    assert.equal(result.onchainDeadline, false); assert.equal(Date.parse(result.expiresAt), time + 15000);
  }
});

test('wrap preparation rejects invalid inputs, missing funds, changed identity and simulation failures', async () => {
  const cases: [Partial<NativeReader>, string][] = [
    [{ chainId: async () => 1 }, 'CHAIN_MISMATCH'],
    [{ codeHash: async () => undefined }, 'CONTRACT_IDENTITY_MISMATCH'],
    [{ nativeBalance: async () => 999999n }, 'INSUFFICIENT_NATIVE_BALANCE'],
    [{ nativeBalance: async () => 1000000n }, 'INSUFFICIENT_NATIVE_GAS'],
    [{ gasPrice: async () => 0n }, 'INVALID_WALLET_STATE'],
    [{ simulate: async () => { throw Error('revert'); } }, 'SIMULATION_FAILED'],
    [{ estimateGas: async () => 0n }, 'INVALID_SIMULATION'],
    [{ block: async number => number ? { ...block, hash: `0x${'b'.repeat(64)}` } : block }, 'BLOCK_REORG'],
    [{ block: async () => ({ ...block, timestamp: block.timestamp - 121n }) }, 'STALE_BLOCK'],
  ];
  for (const [overrides, code] of cases) await assert.rejects(new NativePreparer(nativeReader(overrides), () => time).prepare(request), fail(code));
  const service = new NativePreparer(nativeReader(), () => time);
  for (const amount of ['0', '-1', '1.5', (1n << 256n).toString()]) await assert.rejects(service.prepare({ ...request, amount }), fail('INVALID_NATIVE_REQUEST'));
  await assert.rejects(service.prepare({ ...request, wallet: zeroAddress }), fail('INVALID_WALLET'));
  await assert.rejects(new NativePreparer(nativeReader({ wrappedBalance: async () => 0n }), () => time).prepare({ ...request, operation: 'unwrap' }), fail('INSUFFICIENT_TOKEN_BALANCE'));
  await assert.rejects(new NativePreparer(nativeReader({ nativeBalance: async () => 0n }), () => time).prepare({ ...request, operation: 'unwrap' }), fail('INSUFFICIENT_NATIVE_GAS'));
});

test('wrap preparation keeps admission occupied until timed-out calls finish', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resolve!: (value: number) => void;
  const pending = new Promise<number>(r => { resolve = r; });
  const service = new NativePreparer(nativeReader({ chainId: () => pending }), () => time);
  const first = assert.rejects(service.prepare(request), fail('PREPARATION_TIMEOUT'));
  const second = assert.rejects(service.prepare(request), fail('PREPARATION_TIMEOUT'));
  t.mock.timers.tick(30001); await Promise.all([first, second]);
  await assert.rejects(service.prepare(request), fail('PREPARATION_CAPACITY_EXCEEDED'));
  resolve(1);
});

function swapSetup(nativeInput: boolean, overrides: Partial<ExecutionReader> = {}, modify?: (quote: StoredQuote) => void) {
  const input = nativeInput ? NATIVE_QMS_ADDRESS : QWAP.tokens[1].address;
  const output = nativeInput ? QWAP.tokens[1].address : NATIVE_QMS_ADDRESS;
  const path = nativeInput ? [QWAP.tokens[0].address, QWAP.tokens[1].address] : [QWAP.tokens[1].address, QWAP.tokens[0].address];
  const intent = { chainId: CHAIN_ID, tokenIn: input, tokenOut: output, amountIn: '1000000', slippageBps: 50 };
  const quote: StoredQuote = { ...intent, venue: 'qwap', venueName: 'QWAP', router: QWAP.router,
    amountOut: '2000000', minimumAmountOut: '1990000', path, pools: [wallet], pool: wallet, routesChecked: 1, routesAvailable: 1,
    selectionBasis: 'highest-output-before-gas', alternatives: [], blockNumber: '42', blockHash: block.hash,
    quotedAt: new Date(time).toISOString(), expiresAt: new Date(time+15000).toISOString(), executable: false,
    routeScope: 'direct-and-via-wqms', gasEstimate: null, priceImpactIncludingFeeBps: 30, poolFeeBps: 30, feeScope: 'per-hop' };
  modify?.(quote);
  const store = new QuoteStore(() => time), id = store.put(intent, quote);
  const rpc: ExecutionReader = { chainId: async () => CHAIN_ID, nativeBalance: async () => 10n ** 18n, gasPrice: async () => 10n,
    balance: async () => 1000000n, allowance: async () => 1000000n, simulate: async () => [1000000n, 2000000n],
    estimateGas: async () => 100000n, blockHash: async () => block.hash, ...overrides };
  return { service: new SwapPreparer(store, { quote: async () => structuredClone(quote) }, rpc, () => time), id };
}

test('native swap direction binds selector, value, recipient and wrapped path', async () => {
  for (const nativeInput of [true, false]) {
    const { service, id } = swapSetup(nativeInput, nativeInput ? { allowance: async () => { assert.fail('Native QMS must not use allowance'); }, balance: async () => { assert.fail('Native QMS must not read ERC20 balance'); } } : {});
    const result = await service.prepare(id, wallet);
    assert.equal(result.status, 'prepared'); if (result.status !== 'prepared') return assert.fail();
    const decoded = decodeFunctionData({ abi: swapAbi, data: result.transaction.data });
    assert.equal(decoded.functionName, nativeInput ? 'swapExactETHForTokens' : 'swapExactTokensForETH');
    assert.equal(result.transaction.value, nativeInput ? '1000000' : '0');
    assert.equal(result.transaction.to, QWAP.router); assert.equal(result.recipient, wallet);
    assert.equal(result.transaction.gasPrice, '20'); assert.equal(result.nativeGas?.reserve, '3400000');
    assert.ok(!result.path.includes(NATIVE_QMS_ADDRESS));
  }
});

test('native swaps reject inadequate gas, malformed path and unsupported executors', async () => {
  for (const nativeInput of [true, false]) {
    const { service, id } = swapSetup(nativeInput, { nativeBalance: async () => 1000000n });
    await assert.rejects(service.prepare(id, wallet), fail('INSUFFICIENT_NATIVE_GAS'));
    const bad = swapSetup(nativeInput, {}, q => { q.path[nativeInput ? 0 : 1] = NATIVE_QMS_ADDRESS; });
    await assert.rejects(bad.service.prepare(bad.id, wallet), fail('QUOTE_INTENT_MISMATCH'));
    const router = swapSetup(nativeInput, {}, q => { q.router = wallet; });
    await assert.rejects(router.service.prepare(router.id, wallet), fail('NATIVE_ROUTE_UNSUPPORTED'));
  }

});

test('native output still requires token approval while native input never does', async () => {
  const { service, id } = swapSetup(false, { allowance: async () => 0n, simulate: async () => { assert.fail(); } });
  const result = await service.prepare(id, wallet); assert.equal(result.status, 'approval_required');
  if (result.status === 'approval_required') assert.equal(result.token, QWAP.tokens[1].address);
});

test('HTTP lists native QMS separately and gates unsigned conversions', async t => {
  const disabled = await buildApp(); t.after(() => disabled.close());
  assert.equal((await disabled.inject({ method: 'POST', url: '/v1/native/prepare', payload: request })).statusCode, 503);
  const app = await buildApp({ nativeExecution: nativeReader(), now: () => time }); t.after(() => app.close());
  const tokens = (await app.inject('/v1/tokens')).json().tokens;
  const qms = tokens.find((token: { symbol: string }) => token.symbol === 'QMS');
  assert.equal(qms.isNative, true); assert.equal(qms.address, NATIVE_QMS_ADDRESS);
  assert.equal(tokens.find((token: { symbol: string }) => token.symbol === 'WQMS').isNative, false);
  const response = await app.inject({ method: 'POST', url: '/v1/native/prepare', payload: request });
  assert.equal(response.statusCode, 200); assert.equal(response.json().transaction.value, request.amount);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/native/prepare', payload: { ...request, recipient: wallet } })).statusCode, 400);
});


test('Cadinal native directions use the pinned router and reject QWAP substitution', async () => {
 for (const nativeInput of [true, false]) {
  const good = swapSetup(nativeInput, {}, q => { q.venue='cadinal'; q.router=CADINAL_VENUE.router; });
  const result=await good.service.prepare(good.id,wallet);
  assert.equal(result.status,'prepared');
  if(result.status==='prepared') { assert.equal(result.transaction.to,CADINAL_VENUE.router); assert.equal(result.transaction.value,nativeInput?'1000000':'0'); }
  const bad=swapSetup(nativeInput,{},q=>{q.venue='cadinal';q.router=QWAP.router;});
  await assert.rejects(bad.service.prepare(bad.id,wallet),fail('NATIVE_ROUTE_UNSUPPORTED'));
 }
});
