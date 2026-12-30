import { parseAbi, zeroAddress, type Address, type PublicClient } from 'viem';
import { CADINAL_VENUE } from '../adapters/cadinal-registry.js';
import { QWAP_VENUE } from '../adapters/venue.js';

const abi = parseAbi([
  'function getPair(address,address) view returns (address)',
  'function getReserves() view returns (uint112,uint112,uint32)',
]);
const stable = CADINAL_VENUE.tokens.filter(t => ['USDC','USDT'].includes(t.symbol) && t.decimals === 6);
const wrapped = CADINAL_VENUE.tokens.find(t => t.symbol === 'WQMS')!.address.toLowerCase();
const minimumDepth = 1000n * 1000000n;
type Rate = {usd:bigint; units:bigint; depth:bigint};

// One cache per indexer chunk. Ratios operate on raw token units and micro-USD.
export function swapValuation(rpc: PublicClient) {
  const rates = new Map<string, Rate | null>();
  async function rate(token:string, block:bigint): Promise<Rate | null> {
    if (stable.some(t => t.address.toLowerCase() === token)) return {usd:1n, units:1n, depth:0n};
    const key = block + ':' + token;
    if (rates.has(key)) return rates.get(key)!;
    let best: Rate | null = null;
    const bases = stable.map(t => t.address.toLowerCase());
    if (token !== wrapped) bases.push(wrapped);
    for (const factory of [CADINAL_VENUE.factory,QWAP_VENUE.factory]) {
      const code = await rpc.getCode({address:factory,blockNumber:block});
      if (!code || code === '0x') continue;
      for (const base of bases) {
        const pair = await rpc.readContract({address:factory, abi, functionName:'getPair', args:[token as Address,base as Address], blockNumber:block});
        if (pair === zeroAddress) continue;
        const [r0,r1] = await rpc.readContract({address:pair,abi,functionName:'getReserves',blockNumber:block});
        const [units,quote] = token < base ? [r0,r1] : [r1,r0];
        if (!units || !quote) continue;
        const anchor = await rate(base,block);
        if (!anchor) continue;
        const usd = quote * anchor.usd / anchor.units;
        const depth = base === wrapped && anchor.depth < usd ? anchor.depth : usd;
        if (depth >= minimumDepth && (!best || depth > best.depth)) best = {usd,units,depth};
      }
    }
    rates.set(key,best);
    return best;
  }
  return async (input:string, amountIn:bigint, output:string, amountOut:bigint, swapBlock:bigint,
    bridge?: {token:string; amount:bigint}) => {
    const legs: [string,bigint][] = [[input,amountIn],[output,amountOut]];
    // A two-hop trade can have shallow endpoint pools but a liquid WQMS leg.
    if (bridge && bridge.amount > 0n) legs.push([bridge.token,bridge.amount]);
    for (const [token,amount] of legs) {
      const price = await rate(token.toLowerCase(), swapBlock-1n);
      if (price) return amount * price.usd / price.units;
    }
    return null;
  };
}
