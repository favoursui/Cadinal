import { encodeFunctionData, erc20Abi, getAddress, keccak256, parseAbi, zeroAddress } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { CHAIN_ID, MAX_UINT256, NATIVE_QMS_ADDRESS } from '../../../../packages/core/src/quote.js';
import { QWAP } from '../adapters/qwap-registry.js';
import { QuoteError } from '../adapters/qwap.js';
import type { Snapshot } from '../adapters/qwap.js';
import { createConfiguredClient } from '../config/network.js';
import type { UnsignedSwap } from './prepare-swap.js';

export const wrappedAbi = parseAbi(['function deposit() payable', 'function withdraw(uint256 amount)']);
export interface NativeRequest { chainId: number; operation: 'wrap' | 'unwrap'; amount: string; wallet: string }
export interface NativeReader {
  chainId(): Promise<number>;
  block(number?: bigint): Promise<Snapshot>;
  codeHash(address: Address, block: bigint): Promise<Hex | undefined>;
  nativeBalance(owner: Address, block: bigint): Promise<bigint>;
  wrappedBalance(owner: Address, block: bigint): Promise<bigint>;
  gasPrice(): Promise<bigint>;
  simulate(tx: UnsignedSwap, block: bigint): Promise<void>;
  estimateGas(tx: UnsignedSwap, block: bigint): Promise<bigint>;
}
export function createNativeReader(client: PublicClient = createConfiguredClient()): NativeReader {
  return {
    chainId: () => client.getChainId(),
    block: async number => {
      const block = await client.getBlock(number === undefined ? {} : { blockNumber: number });
      if (block.number === null || !block.hash) throw new Error('PENDING_BLOCK');
      return { number: block.number, hash: block.hash, timestamp: block.timestamp };
    },
    codeHash: async (address, blockNumber) => { const code = await client.getCode({ address, blockNumber }); return code && code !== '0x' ? keccak256(code) : undefined; },
    nativeBalance: (address, blockNumber) => client.getBalance({ address, blockNumber }),
    wrappedBalance: (owner, blockNumber) => client.readContract({ address: QWAP.tokens[0].address, abi: erc20Abi, functionName: 'balanceOf', args: [owner], blockNumber }),
    gasPrice: () => client.getGasPrice(),
    simulate: async (tx, blockNumber) => {
      const result = await client.call({ ...tx, blockNumber });
      if (result.data && result.data !== '0x') throw new Error('UNEXPECTED_RETURN_DATA');
    },
    estimateGas: (tx, blockNumber) => client.estimateGas({ ...tx, blockNumber }),
  };
}
const uint = (n: bigint) => typeof n === 'bigint' && n >= 0n && n <= MAX_UINT256;
export class NativePreparer {
  private active = 0;
  constructor(private readonly rpc: NativeReader, private readonly now = Date.now) {}
  async prepare(request: NativeRequest) {
    if (request.chainId !== CHAIN_ID || !['wrap', 'unwrap'].includes(request.operation) ||
      !/^[1-9][0-9]{0,77}$/.test(request.amount) || BigInt(request.amount) > MAX_UINT256) throw new QuoteError('INVALID_NATIVE_REQUEST', 400);
    let account: Address;
    try { account = getAddress(request.wallet); } catch { throw new QuoteError('INVALID_WALLET', 400); }
    if (account === zeroAddress) throw new QuoteError('INVALID_WALLET', 400);
    if (this.active >= 2) throw new QuoteError('PREPARATION_CAPACITY_EXCEEDED');
    this.active++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = this.build(request, account).finally(() => { this.active--; });
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new QuoteError('PREPARATION_TIMEOUT')), 30_000); })]);
    } catch (error) {
      if (error instanceof QuoteError) throw error;
      throw new QuoteError('PREPARATION_UNAVAILABLE');
    } finally { clearTimeout(timer); }
  }
  private async build(request: NativeRequest, account: Address) {
    const started = this.now();
    if (await this.rpc.chainId() !== CHAIN_ID) throw new QuoteError('CHAIN_MISMATCH');
    const block = await this.rpc.block();
    const age = BigInt(Math.floor(this.now() / 1000)) - block.timestamp;
    if (age < -15n || age > 120n) throw new QuoteError('STALE_BLOCK');
    if (await this.rpc.codeHash(QWAP.tokens[0].address, block.number) !== QWAP.tokens[0].codeHash) throw new QuoteError('CONTRACT_IDENTITY_MISMATCH');
    const amount = BigInt(request.amount), wrap = request.operation === 'wrap';
    const results = await Promise.allSettled([this.rpc.nativeBalance(account, block.number),
      wrap ? Promise.resolve(0n) : this.rpc.wrappedBalance(account, block.number), this.rpc.gasPrice()]);
    const [nativeBalance, wrappedBalance, price] = results.map(result => { if (result.status === 'rejected') throw result.reason; return result.value; });
    if (nativeBalance === undefined || wrappedBalance === undefined || price === undefined || !uint(nativeBalance) || !uint(wrappedBalance) || !uint(price) || price === 0n) throw new QuoteError('INVALID_WALLET_STATE');
    if ((wrap ? nativeBalance : wrappedBalance) < amount) throw new QuoteError(wrap ? 'INSUFFICIENT_NATIVE_BALANCE' : 'INSUFFICIENT_TOKEN_BALANCE', 422);
    if (nativeBalance === 0n) throw new QuoteError('INSUFFICIENT_NATIVE_GAS', 422);
    const tx: UnsignedSwap = { account, to: QWAP.tokens[0].address, value: wrap ? amount : 0n,
      data: wrap ? encodeFunctionData({ abi: wrappedAbi, functionName: 'deposit' })
        : encodeFunctionData({ abi: wrappedAbi, functionName: 'withdraw', args: [amount] }) };
    const checks = await Promise.allSettled([this.rpc.simulate(tx, block.number), this.rpc.estimateGas(tx, block.number)]);
    const simulation = checks[0]!, estimate = checks[1]!;
    if (simulation.status === 'rejected' || estimate.status === 'rejected') throw new QuoteError('SIMULATION_FAILED', 422);
    if (!uint(estimate.value) || estimate.value === 0n || estimate.value > 5_000_000n) throw new QuoteError('INVALID_SIMULATION');
    const gas = (estimate.value * 120n + 99n) / 100n + 10_000n;
    if (price > MAX_UINT256 / 2n / gas) throw new QuoteError('INVALID_GAS_STATE');
    const gasPrice = price * 2n, reserve = gas * gasPrice;
    if (nativeBalance < tx.value + reserve) throw new QuoteError('INSUFFICIENT_NATIVE_GAS', 422);
    if ((await this.rpc.block(block.number)).hash !== block.hash) throw new QuoteError('BLOCK_REORG');
    if (this.now() - started >= 15_000) throw new QuoteError('PREPARATION_EXPIRED', 409);
    return { status: 'prepared' as const, operation: request.operation, chainId: CHAIN_ID,
      tokenIn: wrap ? NATIVE_QMS_ADDRESS : QWAP.tokens[0].address, tokenOut: wrap ? QWAP.tokens[0].address : NATIVE_QMS_ADDRESS,
      amountIn: request.amount, amountOut: request.amount, recipient: account, approvalRequired: false,
      expiresAt: new Date(started + 15_000).toISOString(), onchainDeadline: false,
      simulation: { blockNumber: block.number.toString(), blockHash: block.hash, gasEstimate: estimate.value.toString() },
      nativeGas: { symbol: 'QMS', gasPrice: gasPrice.toString(), reserve: reserve.toString(), recheckBeforeSigning: true },
      transaction: { chainId: CHAIN_ID, from: account, to: tx.to, data: tx.data, value: tx.value.toString(), gas: gas.toString(), gasPrice: gasPrice.toString() } };
  }
}
