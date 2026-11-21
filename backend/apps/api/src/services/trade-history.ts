import postgres from 'postgres';
import { keccak256, parseAbiItem, type Address, type PublicClient } from 'viem';
import { CADINAL_VENUE as venue } from '../adapters/cadinal-registry.js';
import type { VenueConfig } from '../adapters/venue.js';

const created = parseAbiItem('event PairCreated(address indexed token0,address indexed token1,address pair,uint256 count)');
const swapped = parseAbiItem('event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)');
const executed = parseAbiItem('event SwapExecuted(address indexed wallet,address indexed router,address indexed tokenIn,address tokenOut,uint256 grossInput,uint256 feeAmount,uint256 output)');

export function tradeHistory(url: string, rpc: PublicClient, confirmations: bigint, qwap?: VenueConfig) {
  const db = postgres(url, { max: 3, connect_timeout: 5 });
  const scope = '19480:v2:' + venue.factory + ':' + (qwap?.executor?.address ?? 'none');
  let timer: ReturnType<typeof setTimeout>;
  let closing = false;
  let running: Promise<void> | undefined;
  let fresh = 0;
  async function tick() {
    await db.begin(async sql => {
      const [lock] = await sql`select pg_try_advisory_xact_lock(19480, 176) as acquired`;
      if (!lock?.acquired) return;
      const head = await rpc.getBlockNumber() - confirmations;
      if (head < 356480n) return;
      const [checkpoint] = await sql`select height, hash from cadinal_trade_cursor where scope=${scope}`;
      if (checkpoint && (await rpc.getBlock({blockNumber: BigInt(checkpoint.height)})).hash !== checkpoint.hash) {
        await sql`delete from cadinal_trade_cursor where scope=${scope}`;
        await sql`delete from cadinal_trade_pairs where scope=${scope}`;
        await sql`delete from cadinal_trade_events where scope=${scope}`;
        fresh = 0;
        return;
      }
      const fromBlock = checkpoint ? BigInt(checkpoint.height) + 1n : 356480n;
      if (fromBlock > head) { fresh = Date.now(); return; }
      const toBlock = head < fromBlock + 999n ? head : fromBlock + 999n;
      const anchor = await rpc.getBlock({blockNumber: toBlock});
      const range = {fromBlock, toBlock, strict: true} as const;
      for (const log of await rpc.getLogs({...range, address: venue.factory, event: created})) {
        await sql`insert into cadinal_trade_pairs values (${scope}, ${log.args.pair}) on conflict do nothing`;
      }
      const pairs = await sql`select address from cadinal_trade_pairs where scope=${scope}`;
      const timestamps = new Map<bigint, string>();
      async function record(hash: string, index: number, wallet: string, route: string, blockNumber: bigint) {
        let timestamp = timestamps.get(blockNumber);
        if (!timestamp) {
          timestamp = String((await rpc.getBlock({blockNumber})).timestamp);
          timestamps.set(blockNumber, timestamp);
        }
        await sql`insert into cadinal_trade_events(scope,hash,event_index,wallet,venue,block_time) values (${scope},${hash},${index},${wallet.toLowerCase()},${route},${timestamp}) on conflict do nothing`;
      }
      if (pairs.length) {
        const logs = await rpc.getLogs({...range,address: pairs.map(p => p.address as Address),event: swapped,args:{sender:venue.router}});
        for (const hash of new Set(logs.map(log => log.transactionHash))) {
          const tx = await rpc.getTransaction({hash});
          if (tx.to?.toLowerCase() === venue.router.toLowerCase()) await record(hash, -1, tx.from, 'cadinal', tx.blockNumber);
        }
      }
      if (qwap?.executor) {
        const code = await rpc.getCode({address:qwap.executor.address,blockNumber:toBlock});
        if (code && code !== '0x') {
          if (keccak256(code) !== qwap.executor.codeHash) throw new Error('Executor identity mismatch');
          for (const log of await rpc.getLogs({...range,address:qwap.executor.address,event:executed,args:{router:qwap.router}})) {
            await record(log.transactionHash,log.logIndex,log.args.wallet,'qwap',log.blockNumber);
          }
        }
      }
      if ((await rpc.getBlock({blockNumber:toBlock})).hash !== anchor.hash) throw new Error('Chain changed');
      await sql`insert into cadinal_trade_cursor values (${scope},${String(toBlock)},${anchor.hash}) on conflict(scope) do update set height=excluded.height, hash=excluded.hash`;
      if (toBlock === head) fresh = Date.now();
    });
  }
  function poll() {
    running = tick().catch(() => {fresh = 0; console.warn('Trade analytics indexing delayed');}).finally(() => {
      if (!closing) timer = setTimeout(poll, 5000);
    });
  }
  return {
    async start() {
      await db.begin(async sql => {
        await sql`select pg_advisory_xact_lock(19480,176)`;
        await sql`create table if not exists cadinal_trade_cursor(scope text primary key,height bigint not null, hash text not null)`;
        await sql`create table if not exists cadinal_trade_pairs(scope text,address text,primary key(scope,address))`;
        await sql`create table if not exists cadinal_trade_events(scope text,hash text,event_index integer,wallet text not null,venue text not null,primary key(scope,hash,event_index))`;
        await sql`alter table cadinal_trade_events add column if not exists block_time bigint`;
        await sql`create index if not exists cadinal_trade_time on cadinal_trade_events(scope, block_time)`;
      });
      poll();
    },
    async transactions(range: string) {
      if (Date.now() - fresh > 60000) return { status: 'indexing' };
      const days: Record<string, number> = {'24H':1,'7D':7,'30D':30,'90D':90,'1Y':365};
      const end = Math.floor(Date.now() / 1000) + 1;
      let start = end - (days[range] ?? 1) * 86400;
      if (range === 'ALL') {
        const [first] = await db`select min(block_time) as oldest from cadinal_trade_events where scope=${scope}`;
        start = Number(first?.oldest ?? start);
      }
      const width = Math.max(1, Math.ceil((end - start) / 24));
      const rows = await db`select (block_time - ${start}::bigint) / ${width}::bigint as bucket, count(distinct hash)::text as count
        from cadinal_trade_events where scope=${scope} and block_time >= ${start} and block_time < ${end} group by 1`;
      const counts = new Map(rows.map(row => [Number(row.bucket), Number(row.count)]));
      const buckets = Array.from({length: Math.ceil((end-start)/width)}, (_,i) => ({start:start+i*width,count:counts.get(i) ?? 0}));
      return {status:'ready', buckets};
    },
    async snapshot() {
      if (Date.now()-fresh > 60000) return {status:'indexing'};
      const [row] = await db`select count(*)::text as swaps,count(distinct wallet)::text as traders from cadinal_trade_events where scope=${scope}`;
      return {status:'ready',swaps:row!.swaps,traders:row!.traders};
    },
    async stop() {closing = true; clearTimeout(timer); await running; await db.end();}
  };
}
