import { createConfiguredClient } from '../config/network.js';
import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, erc20Abi, getAddress, parseAbi, zeroAddress } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { CHAIN_ID, MAX_UINT256, isNativeQms } from '../../../../packages/core/src/quote.js';
import { QWAP } from '../adapters/qwap-registry.js';
import { CADINAL_VENUE } from '../adapters/cadinal-registry.js';
import { QuoteError } from '../adapters/qwap.js';
import type { QwapQuotes } from '../adapters/qwap.js';
import type { QuoteRecord, QuoteRepository } from './quote-store.js';

export const swapAbi = parseAbi([
  'function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,address[] path,address to,uint256 deadline) returns (uint256[] amounts)',
  'function swapExactETHForTokens(uint256 amountOutMin,address[] path,address to,uint256 deadline) payable returns (uint256[] amounts)',
  'function swapExactTokensForETH(uint256 amountIn,uint256 amountOutMin,address[] path,address to,uint256 deadline) returns (uint256[] amounts)',
]);
export const executorAbi = parseAbi(['function swap(address router,uint256 amountIn,uint256 minimumOut,address[] path,uint256 deadline) returns (uint256[] amounts)']);
export interface UnsignedSwap { account: Address; to: Address; data: Hex; value: bigint }
export interface ExecutionReader {
  chainId(): Promise<number>;
  nativeBalance?(owner: Address, block: bigint): Promise<bigint>;
  gasPrice?(): Promise<bigint>;
  balance(token: Address, owner: Address, block: bigint): Promise<bigint>;
  allowance(token: Address, owner: Address, spender: Address, block: bigint): Promise<bigint>;
  simulate(tx: UnsignedSwap, block: bigint): Promise<readonly bigint[]>;
  estimateGas(tx: UnsignedSwap, block: bigint): Promise<bigint>;
  blockHash(block: bigint): Promise<Hex | null>;
}
export function createExecutionReader(client: PublicClient = createConfiguredClient()): ExecutionReader {
  return {
    chainId: () => client.getChainId(),
    nativeBalance: (address, blockNumber) => client.getBalance({ address, blockNumber }),
    gasPrice: () => client.getGasPrice(),
    balance: (address, owner, blockNumber) => client.readContract({ address, abi: erc20Abi, functionName: 'balanceOf', args: [owner], blockNumber }),
    allowance: (address, owner, spender, blockNumber) => client.readContract({ address, abi: erc20Abi, functionName: 'allowance', args: [owner, spender], blockNumber }),
    simulate: async (tx, blockNumber) => {
      const result = await client.call({ ...tx, blockNumber });
      if (!result.data) throw new Error('Missing simulation result');
      // All supported swap entrypoints return the same uint256[] ABI shape.
      return decodeFunctionResult({ abi: swapAbi, functionName: 'swapExactTokensForTokens', data: result.data });
    },
    estimateGas: (tx, blockNumber) => client.estimateGas({ ...tx, blockNumber }),
    blockHash: async blockNumber => (await client.getBlock({ blockNumber })).hash,
  };
}
function samePath(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((address, i) => address.toLowerCase() === b[i]?.toLowerCase());
}
function isUint(n: bigint) { return typeof n === 'bigint' && n >= 0n && n <= MAX_UINT256; }
export const PREPARE_TIMEOUT_MS = 30_000;
// A V2 pool can initialize both price accumulators in the next block even if
// the snapshot simulation skipped that update. Reserve extra gas per hop.
export const V2_NEXT_BLOCK_GAS_BUFFER = 50_000n;
export class SwapPreparer {
  private active = 0;
  constructor(private readonly store: QuoteRepository, private readonly quotes: Pick<QwapQuotes, 'quote'>,
    private readonly rpc: ExecutionReader, private readonly now = Date.now) {}
  async prepare(quoteId: string, wallet: string, deadlineSeconds = 120) {
    if (!Number.isInteger(deadlineSeconds) || deadlineSeconds < 60 || deadlineSeconds > 1800) throw new QuoteError('INVALID_SWAP_DEADLINE', 400);
    let account: Address;
    try { account = getAddress(wallet); } catch { throw new QuoteError('INVALID_WALLET', 400); }
    if (account === zeroAddress) throw new QuoteError('INVALID_WALLET', 400);
    const original = await this.store.get(quoteId);
    if (this.active >= 2) throw new QuoteError('PREPARATION_CAPACITY_EXCEEDED');
    this.active++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = this.build(original, account, quoteId, deadlineSeconds).finally(() => { this.active--; });
    try {
      return await Promise.race([work, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new QuoteError('PREPARATION_TIMEOUT')), PREPARE_TIMEOUT_MS);
      })]);
    } catch (error) {
      if (error instanceof QuoteError) throw error;
      throw new QuoteError('PREPARATION_UNAVAILABLE');
    } finally { clearTimeout(timer); }
  }
  private async build(original: QuoteRecord, account: Address, quoteId: string, deadlineSeconds: number) {
    const started = this.now();
    const nativeInput = isNativeQms(original.request.tokenIn), nativeOutput = isNativeQms(original.request.tokenOut);
    const native = nativeInput || nativeOutput;
    const pathToken = (address: string) => isNativeQms(address) ? QWAP.tokens[0].address : address;
    const fresh = await this.quotes.quote(original.request, original.quote.venue);
    if (fresh.chainId !== CHAIN_ID || fresh.venue !== original.quote.venue || fresh.router !== original.quote.router ||
      JSON.stringify(fresh.cadinalFee) !== JSON.stringify(original.quote.cadinalFee) ||
      !samePath(fresh.path, original.quote.path) || !samePath(fresh.pools, original.quote.pools)) {
      throw new QuoteError('ROUTE_CHANGED_REQUOTE', 409);
    }
    const nativeRouter = fresh.venue === 'qwap' ? QWAP.router : fresh.venue === 'cadinal' ? CADINAL_VENUE.router : undefined;
    if (native && (nativeInput && nativeOutput || !nativeRouter || fresh.router.toLowerCase() !== nativeRouter.toLowerCase() || fresh.cadinalFee || original.quote.cadinalFee)) {
      throw new QuoteError('NATIVE_ROUTE_UNSUPPORTED', 422);
    }
    for (const quote of [original.quote, fresh]) {
      if (quote.chainId !== original.request.chainId ||
        quote.tokenIn.toLowerCase() !== original.request.tokenIn.toLowerCase() ||
        quote.tokenOut.toLowerCase() !== original.request.tokenOut.toLowerCase() ||
        quote.amountIn !== original.request.amountIn || quote.slippageBps !== original.request.slippageBps ||
        quote.path.length < 2 || quote.path.length > 3 || quote.pools.length !== quote.path.length - 1 ||
        quote.path[0]?.toLowerCase() !== pathToken(original.request.tokenIn).toLowerCase() ||
        quote.path.at(-1)?.toLowerCase() !== pathToken(original.request.tokenOut).toLowerCase() ||
        ![quote.amountOut, quote.minimumAmountOut].every(value => /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) <= MAX_UINT256)) {
        throw new QuoteError('QUOTE_INTENT_MISMATCH', 409);
      }
    }
    const originalMinimum = BigInt(original.quote.minimumAmountOut);
    if (BigInt(fresh.amountOut) < originalMinimum) throw new QuoteError('PRICE_MOVED_REQUOTE', 409);
    if ([original.quote, fresh].some(quote => BigInt(quote.minimumAmountOut) !==
      BigInt(quote.amountOut) * BigInt(10000 - original.request.slippageBps) / 10000n)) {
      throw new QuoteError('QUOTE_INTENT_MISMATCH', 409);
    }
    const minimum = BigInt(fresh.minimumAmountOut) > originalMinimum ? BigInt(fresh.minimumAmountOut) : originalMinimum;
    const amount = BigInt(original.request.amountIn);
    const fee = fresh.cadinalFee;
    let swapAmount = amount;
    const spender = fee?.executor ?? fresh.router;
    if (fee) {
      if (!Number.isInteger(fee.bps) || fee.bps < 1 || fee.bps > 50 || fee.collection !== 'input' ||
        getAddress(fee.executor) === zeroAddress || getAddress(fee.treasury) === zeroAddress ||
        fee.token.toLowerCase() !== fresh.tokenIn.toLowerCase() ||
        !/^[0-9]+$/.test(fee.amount) || !/^[1-9][0-9]*$/.test(fee.netAmountIn) ||
        BigInt(fee.amount) !== amount * BigInt(fee.bps) / 10000n || BigInt(fee.netAmountIn) !== amount - BigInt(fee.amount)) throw new QuoteError('QUOTE_INTENT_MISMATCH', 409);
      swapAmount = BigInt(fee.netAmountIn);
    }
    const block = BigInt(fresh.blockNumber);
    if (await this.rpc.chainId() !== CHAIN_ID) throw new QuoteError('CHAIN_MISMATCH');
    if (native && (!this.rpc.nativeBalance || !this.rpc.gasPrice)) throw new QuoteError('NATIVE_EXECUTION_UNAVAILABLE');
    const values = await Promise.allSettled([
      nativeInput ? this.rpc.nativeBalance!(account, block) : this.rpc.balance(getAddress(fresh.tokenIn), account, block),
      nativeInput ? Promise.resolve(MAX_UINT256) : this.rpc.allowance(getAddress(fresh.tokenIn), account, spender, block),
    ]);
    const [balance, allowance] = values.map(value => {
      if (value.status === 'rejected') throw value.reason;
      return value.value;
    });
    if (balance === undefined || allowance === undefined || !isUint(balance) || !isUint(allowance)) throw new QuoteError('INVALID_WALLET_STATE');
    const ensureFresh = () => {
      const expires = Date.parse(fresh.expiresAt), quoted = Date.parse(fresh.quotedAt);
      if (!Number.isFinite(expires) || !Number.isFinite(quoted) || expires <= quoted || expires - quoted > 15000 ||
        quoted > this.now() || this.now() >= expires || this.now() - started >= PREPARE_TIMEOUT_MS) throw new QuoteError('PREPARATION_EXPIRED', 409);
    };
    ensureFresh();
    if (balance < amount) throw new QuoteError(nativeInput ? 'INSUFFICIENT_NATIVE_BALANCE' : 'INSUFFICIENT_TOKEN_BALANCE', 422);
    if (allowance < amount) {
      if (await this.rpc.blockHash(block) !== fresh.blockHash) throw new QuoteError('BLOCK_REORG');
      ensureFresh();
      // Instructions only. No approval calldata or unlimited allowance is returned.
      return { status: 'approval_required' as const, quoteId, venue: fresh.venue, chainId: CHAIN_ID,
        ...(fee ? { cadinalFee: fee } : {}),
        token: fresh.tokenIn, owner: account, spender, amount: amount.toString(),
        currentAllowance: allowance.toString(), resetAllowanceFirst: allowance > 0n,
        refreshQuoteAfterApproval: true, transaction: null };
    }
    const deadline = BigInt(Math.floor(this.now() / 1000) + deadlineSeconds);
    const path = fresh.path.map(address => getAddress(address));
    const tx: UnsignedSwap = { account, to: spender, value: nativeInput ? amount : 0n,
      data: fee
        ? encodeFunctionData({ abi: executorAbi, functionName: 'swap', args: [fresh.router, amount, minimum, path, deadline] })
        : nativeInput
          ? encodeFunctionData({ abi: swapAbi, functionName: 'swapExactETHForTokens', args: [minimum, path, account, deadline] })
          : encodeFunctionData({ abi: swapAbi, functionName: nativeOutput ? 'swapExactTokensForETH' : 'swapExactTokensForTokens', args: [amount, minimum, path, account, deadline] }) };
    // Decode the exact payload, including the selected downstream router.
    if (fee) {
      const decoded = decodeFunctionData({ abi: executorAbi, data: tx.data });
      if (decoded.functionName !== 'swap' || decoded.args[0].toLowerCase() !== fresh.router.toLowerCase() || decoded.args[1] !== amount ||
        decoded.args[2] !== minimum || !samePath(decoded.args[3], original.quote.path) || decoded.args[4] !== deadline) throw new QuoteError('TRANSACTION_INTENT_MISMATCH');
    } else if (nativeInput) {
      const decoded = decodeFunctionData({ abi: swapAbi, data: tx.data });
      if (decoded.functionName !== 'swapExactETHForTokens' || decoded.args[0] !== minimum || !samePath(decoded.args[1], original.quote.path) || decoded.args[2] !== account || decoded.args[3] !== deadline || tx.value !== amount) throw new QuoteError('TRANSACTION_INTENT_MISMATCH');
    } else {
      const decoded = decodeFunctionData({ abi: swapAbi, data: tx.data });
      if (decoded.functionName !== (nativeOutput ? 'swapExactTokensForETH' : 'swapExactTokensForTokens') || decoded.args[0] !== amount || decoded.args[1] !== minimum ||
        !samePath(decoded.args[2], original.quote.path) || decoded.args[3] !== account || decoded.args[4] !== deadline) throw new QuoteError('TRANSACTION_INTENT_MISMATCH');
    }
    let simulated: readonly bigint[];
    let gas: bigint;
    try {
      const results = await Promise.allSettled([this.rpc.simulate(tx, block), this.rpc.estimateGas(tx, block)]);
      const call = results[0]!, estimate = results[1]!;
      if (call.status === 'rejected' || estimate.status === 'rejected') throw new Error('Simulation failed');
      simulated = call.value; gas = estimate.value;
    } catch { throw new QuoteError('SIMULATION_FAILED', 422); }
    if (simulated.length !== path.length || simulated[0] !== swapAmount || simulated.some(n => !isUint(n) || n === 0n) ||
      simulated.at(-1) !== BigInt(fresh.amountOut) || simulated.at(-1)! < minimum || !isUint(gas) || gas === 0n || gas > 5_000_000n) {
      throw new QuoteError('INVALID_SIMULATION');
    }
    const gasLimit = (gas * 120n + 99n) / 100n + V2_NEXT_BLOCK_GAS_BUFFER * BigInt(path.length - 1);
    let nativeGas: { gasPrice: string; reserve: string } | undefined;
    if (native) {
      const results = await Promise.allSettled([this.rpc.nativeBalance!(account, block), this.rpc.gasPrice!()]);
      const [available, price] = results.map(r => { if (r.status === 'rejected') throw r.reason; return r.value; });
      if (available === undefined || price === undefined || !isUint(available) || !isUint(price) || price === 0n || price > MAX_UINT256 / 2n / gasLimit) throw new QuoteError('INVALID_GAS_STATE');
      const gasPrice = price * 2n, reserve = gasLimit * gasPrice;
      if (available < tx.value + reserve) throw new QuoteError('INSUFFICIENT_NATIVE_GAS', 422);
      nativeGas = { gasPrice: gasPrice.toString(), reserve: reserve.toString() };
    }
    if (await this.rpc.blockHash(block) !== fresh.blockHash) throw new QuoteError('BLOCK_REORG');
    ensureFresh();
    return { status: 'prepared' as const, quoteId, venue: fresh.venue, chainId: CHAIN_ID,
      ...(fee ? { cadinalFee: fee } : {}),
      recipient: account, amountIn: amount.toString(), quotedAmountOut: fresh.amountOut,
      minimumAmountOut: minimum.toString(), path, pools: fresh.pools,
      deadline: deadline.toString(), expiresAt: fresh.expiresAt,
      simulation: { blockNumber: fresh.blockNumber, blockHash: fresh.blockHash, gasEstimate: gas.toString() },
      ...(nativeGas ? { nativeGas: { ...nativeGas, symbol: 'QMS', recheckBeforeSigning: true } } : {}),
      gasPolicy: { marginBps: 2000, perHopBuffer: V2_NEXT_BLOCK_GAS_BUFFER.toString() },
      transaction: { chainId: CHAIN_ID, from: account, to: tx.to, data: tx.data, value: tx.value.toString(), gas: gasLimit.toString(), ...(nativeGas ? { gasPrice: nativeGas.gasPrice } : {}) },
    };
  }
}
