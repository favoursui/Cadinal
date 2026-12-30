import { analyticsRangeEnd } from './analytics-range.js';
import { swapAbi } from './prepare-swap.js';
import { swapValuation } from './swap-valuation.js';
import postgres from 'postgres';
import type { Hex } from 'viem';
import { decodeFunctionData, formatUnits, keccak256, parseAbiItem, type Address, type PublicClient } from 'viem';
import { CADINAL_FACTORY_BLOCK, CADINAL_VENUE as venue } from '../adapters/cadinal-registry.js';
import type { VenueConfig } from '../adapters/venue.js';

const created = parseAbiItem('event PairCreated(address indexed token0,address indexed token1,address pair,uint256 count)');
const mint = parseAbiItem('event Mint(address indexed sender,uint256 amount0,uint256 amount1)');
const burn = parseAbiItem('event Burn(address indexed sender,uint256 amount0,uint256 amount1,address indexed to)');
const transferred = parseAbiItem('event Transfer(address indexed from,address indexed to,uint256 value)');
const swapped = parseAbiItem('event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)');
type PoolSwap = {
  address: Address; transactionHash: Hex; logIndex: number; blockNumber: bigint;
  args: {amount0In: bigint; amount1In: bigint};
};
const executed = parseAbiItem('event SwapExecuted(address indexed wallet,address indexed router,address indexed tokenIn,address tokenOut,uint256 grossInput,uint256 feeAmount,uint256 output)');

// Both registry stablecoins use six decimals. Prefer the input on stable-to-stable swaps.
const stablecoins = new Set(venue.tokens.filter(t => ['USDC', 'USDT'].includes(t.symbol) && t.decimals === 6).map(t => t.address.toLowerCase()));
function stableVolume(input: string, amountIn: bigint, output: string, amountOut: bigint) {
  if (stablecoins.has(input.toLowerCase())) return amountIn;
  if (stablecoins.has(output.toLowerCase())) return amountOut;
  return null;
}

export function tradeHistory(url: string, rpc: PublicClient, confirmations: bigint, qwap?: VenueConfig) {
  const db = postgres(url, { max: 3, connect_timeout: 5 });
  const quoteScope = '19480:v5:' + venue.factory + ':' + (qwap?.executor?.address ?? 'none');
  const directQwap = qwap && !qwap.executor ? qwap : undefined;
  // Rebuild only derived state when the scan boundary changes. Keep the original
  // preparation scope so previously captured QWAP calls can still be attributed.
  const scope = [quoteScope, 'history', CADINAL_FACTORY_BLOCK, directQwap?.router ?? 'no-direct'].join(':');
  let timer: ReturnType<typeof setTimeout>;
  let closing = false;
  let running: Promise<void> | undefined;
  // A completed checkpoint can still be displayed during an RPC outage, with
  // an explicit warning. Never publish an initial backfill or a divergent LP cursor.
  function readConfirmed<T extends object>(read: (sql: postgres.TransactionSql, height: string, checked: Date, poolsReady: boolean) => Promise<T>, needsPools = false) {
    return db.begin('isolation level repeatable read read only', async sql => {
      const [cursor] = await sql`select t.height,t.checked_at,t.catching_up or t.checked_at <= now() - interval '60 seconds' as delayed,
        p.height as pool_height,p.hash=t.hash as aligned
        from cadinal_trade_cursor t left join cadinal_pool_cursor p using(scope) where t.scope=${scope}`;
      const poolsReady = cursor?.aligned && cursor.pool_height === cursor.height;
      if (!cursor?.checked_at || (needsPools && !poolsReady)) {
        return {status:'indexing', lastScannedBlock:(needsPools ? cursor?.pool_height : cursor?.height) ?? null};
      }
      const result = await read(sql, String(cursor.height), cursor.checked_at, poolsReady);
      return cursor.delayed ? {...result, status:'delayed', checkedAt:cursor.checked_at.toISOString()} : result;
    });
  }

  // The pool checkpoint is independent so upgrading older withdrawal-only
  // installations never discards attributed swaps or replays expired quotes.
  async function indexPools(sql: postgres.TransactionSql, tradeHeight: bigint, scanned?: {
    fromBlock: bigint; toBlock: bigint; swaps: readonly PoolSwap[];
  }) {
    const [cursor] = await sql`select height, hash from cadinal_pool_cursor where scope=${scope}`;
    if (cursor && (await rpc.getBlock({blockNumber:BigInt(cursor.height)})).hash !== cursor.hash) {
      await sql`delete from cadinal_pool_events where scope=${scope}`;
      await sql`delete from cadinal_pool_cursor where scope=${scope}`;
      return true;
    }
    const fromBlock = cursor ? BigInt(cursor.height) + 1n : CADINAL_FACTORY_BLOCK;
    if (fromBlock > tradeHeight) return false;
    const toBlock = analyticsRangeEnd(fromBlock, tradeHeight);
    const anchor = await rpc.getBlock({blockNumber:toBlock});
    const pairs = await sql`select address from cadinal_trade_pairs where scope=${scope}`;
    if (pairs.length) {
      const range = {fromBlock,toBlock,address:pairs.map(p => p.address as Address),strict:true} as const;
      const [withdrawals, deposits, swaps] = await Promise.all([
        rpc.getLogs({...range,event:burn}), rpc.getLogs({...range,event:mint}),
        scanned?.fromBlock === fromBlock && scanned.toBlock === toBlock
          ? scanned.swaps : rpc.getLogs({...range,event:swapped,args:{sender:venue.router}}),
      ]);
      const senders = new Map<string,string>();
      const timestamps = new Map<bigint,string>([[toBlock,String(anchor.timestamp)]]);
      for (const [kind, logs] of [['deposit',deposits],['withdrawal',withdrawals],['swap',swaps]] as const) {
        for (const log of logs) {
          const hash = log.transactionHash;
          if (kind !== 'swap' && !senders.has(hash)) {
            const tx = await rpc.getTransaction({hash});
            senders.set(hash, tx.from.toLowerCase());
          }
          if (!timestamps.has(log.blockNumber)) {
            timestamps.set(log.blockNumber,String((await rpc.getBlock({blockNumber:log.blockNumber})).timestamp));
          }
          // Swap rows hold each hop's inputs solely for the Cadinal pool fee estimate.
          const amount0 = 'amount0In' in log.args ? log.args.amount0In : log.args.amount0;
          const amount1 = 'amount1In' in log.args ? log.args.amount1In : log.args.amount1;
          await sql`insert into cadinal_pool_events(scope,hash,event_index,kind,pair,wallet,block_time,amount0,amount1)
            values (${scope},${hash},${log.logIndex},${kind},${log.address.toLowerCase()},${senders.get(hash) ?? null},
              ${timestamps.get(log.blockNumber)!},${String(amount0)},${String(amount1)}) on conflict do nothing`;
        }
      }
    }
    if ((await rpc.getBlock({blockNumber:toBlock})).hash !== anchor.hash) throw new Error('Chain changed');
    await sql`insert into cadinal_pool_cursor(scope,height,hash) values (${scope},${String(toBlock)},${anchor.hash})
      on conflict(scope) do update set height=excluded.height,hash=excluded.hash`;
    return toBlock < tradeHeight;
  }

  // A failed historical reserve read must not stop indexing unrelated swaps.
  // Recheck against the original pre-swap block, never today's price.
  async function retryPrice(sql: postgres.TransactionSql) {
    const [row] = await sql`select hash,event_index,input_asset,input_amount,output_asset,output_amount,
      price_block,bridge_token,bridge_amount from cadinal_trade_events
      where scope=${scope} and price_retry_at <= now() order by price_retry_at limit 1`;
    if (!row) return;
    try {
      const usd = await swapValuation(rpc)(row.input_asset,BigInt(row.input_amount),row.output_asset,
        BigInt(row.output_amount),BigInt(row.price_block),
        row.bridge_token ? {token:row.bridge_token,amount:BigInt(row.bridge_amount)} : undefined);
      await sql`update cadinal_trade_events set usd_volume=${usd?.toString() ?? null},price_retry_at=null
        where scope=${scope} and hash=${row.hash} and event_index=${row.event_index}`;
    } catch {
      await sql`update cadinal_trade_events set price_retry_at=now()+interval '5 minutes'
        where scope=${scope} and hash=${row.hash} and event_index=${row.event_index}`;
    }
  }
  async function tick() {
    return db.begin(async sql => {
      const [lock] = await sql`select pg_try_advisory_xact_lock(19480, 176) as acquired`;
      if (!lock?.acquired) return;

      const head = await rpc.getBlockNumber() - confirmations;
      const [checkpoint] = await sql`select height, hash from cadinal_trade_cursor where scope=${scope}`;
      if (head < CADINAL_FACTORY_BLOCK || (checkpoint && BigInt(checkpoint.height) > head)) {
        await sql`update cadinal_trade_cursor set checked_at=null where scope=${scope}`;
        return;
      }
      if (checkpoint && (await rpc.getBlock({blockNumber: BigInt(checkpoint.height)})).hash !== checkpoint.hash) {
        await sql`delete from cadinal_trade_cursor where scope=${scope}`;
        await sql`delete from cadinal_pool_cursor where scope=${scope}`;
        await sql`delete from cadinal_pool_events where scope=${scope}`;
        await sql`delete from cadinal_trade_pairs where scope=${scope}`;
        await sql`delete from cadinal_trade_events where scope=${scope}`;
        return;
      }
      await retryPrice(sql);
      if (checkpoint) {
        await sql`delete from cadinal_prepared_quotes where scope=${quoteScope}
          and recorded_at < now() - interval '30 days' and quote_block < ${checkpoint.height}
          and exists (select 1 from cadinal_trade_cursor where scope=${scope} and checked_at is not null and not catching_up)`;
      }
      const fromBlock = checkpoint ? BigInt(checkpoint.height) + 1n : CADINAL_FACTORY_BLOCK;
      if (fromBlock > head) {
        const behind = await indexPools(sql,head);
        await sql`update cadinal_trade_cursor set checked_at=clock_timestamp(),catching_up=false where scope=${scope}`;
        return behind;
      }
      const toBlock = analyticsRangeEnd(fromBlock, head);
      const anchor = await rpc.getBlock({blockNumber: toBlock});
      const range = {fromBlock, toBlock, strict: true} as const;
      for (const log of await rpc.getLogs({...range, address: venue.factory, event: created})) {
        await sql`insert into cadinal_trade_pairs(scope,address,token0,token1) values (${scope}, ${log.args.pair}, ${log.args.token0}, ${log.args.token1}) on conflict do nothing`;
      }
      const pairs = await sql`select address,token0,token1 from cadinal_trade_pairs where scope=${scope}`;
      const timestamps = new Map<bigint, string>();
      const estimate = swapValuation(rpc);
      async function record(hash: string, index: number, wallet: string, route: string, blockNumber: bigint, asset: string, amountIn: bigint, output: string, amountOut: bigint, fee?: {token: Address; amount: bigint},
        bridge?: {token: string; amount: bigint}) {
        const volume = stableVolume(asset, amountIn, output, amountOut);
        let usd = volume;
        let retry = false;
        if (usd === null) {
          try { usd = await estimate(asset,amountIn,output,amountOut,blockNumber,bridge); }
          catch { retry = true; }
        }
        let timestamp = timestamps.get(blockNumber);
        if (!timestamp) {
          timestamp = String((await rpc.getBlock({blockNumber})).timestamp);
          timestamps.set(blockNumber, timestamp);
        }
        await sql`insert into cadinal_trade_events(scope,hash,event_index,wallet,venue,block_time,
          stable_volume,usd_volume,input_amount,output_asset,output_amount,input_asset,fee_token,fee_amount,
          price_block,bridge_token,bridge_amount,price_retry_at)
          values (${scope},${hash},${index},${wallet.toLowerCase()},${route},${timestamp},
            ${volume?.toString() ?? null},${usd?.toString() ?? null},${String(amountIn)},${output.toLowerCase()},
            ${String(amountOut)},${asset.toLowerCase()},${fee?.token.toLowerCase() ?? null},${fee?.amount.toString() ?? null},
            ${String(blockNumber)},${bridge?.token ?? null},${bridge?.amount.toString() ?? null},
            case when ${retry} then now() end) on conflict do nothing`;
      }
      async function matchOutput(hash: string, index: number, tx: {from:Address; to:Address | null; input:Hex; value:bigint; blockNumber:bigint}, output: bigint) {
        if (!tx.to) return;
        await sql`update cadinal_trade_events e set expected_out=q.expected_output, actual_out=${String(output)}
          from cadinal_prepared_quotes q where e.scope=${scope} and e.hash=${hash} and e.event_index=${index}
          and q.scope=${quoteScope} and q.wallet=e.wallet and q.wallet=${tx.from.toLowerCase()}
          and q.target=${tx.to.toLowerCase()} and q.native_value=${String(tx.value)}
          and q.calldata_hash=${keccak256(tx.input)} and q.quote_block < ${String(tx.blockNumber)}
          and q.expected_output > 0`;
      }
      const poolSwaps: PoolSwap[] = [];
      if (pairs.length) {
        const logs = await rpc.getLogs({...range,address: pairs.map(p => p.address as Address),event: swapped,args:{sender:venue.router}});
        const metadata = new Map(pairs.map(pair => [pair.address.toLowerCase(), pair]));
        const trades = new Map<string, {first: typeof logs[number]; last: typeof logs[number]}>();
        for (const log of logs) {
          poolSwaps.push(log);
          const trade = trades.get(log.transactionHash);
          if (!trade) trades.set(log.transactionHash, {first:log,last:log});
          else {
            if (log.logIndex < trade.first.logIndex) trade.first = log;
            if (log.logIndex > trade.last.logIndex) trade.last = log;
          }
        }
        for (const {first,last} of trades.values()) {
          const tx = await rpc.getTransaction({hash:first.transactionHash});
          if (tx.to?.toLowerCase() !== venue.router.toLowerCase()) continue;
          const input = metadata.get(first.address.toLowerCase())!;
          const output = metadata.get(last.address.toLowerCase())!;
          const asset = first.args.amount0In ? input.token0 : input.token1;
          await record(tx.hash,-1,tx.from,'cadinal',tx.blockNumber,asset,first.args.amount0In + first.args.amount1In,
            last.args.amount0Out ? output.token0 : output.token1,last.args.amount0Out + last.args.amount1Out,
            undefined, first === last ? undefined : {
              token: first.args.amount0Out ? input.token0 : input.token1,
              amount: first.args.amount0Out + first.args.amount1Out,
            });
          await matchOutput(tx.hash, -1, tx, last.args.amount0Out + last.args.amount1Out);
        }
      }
      if (directQwap) {
        // Direct router events are shared with every QWAP client. Only attribute exact
        // Cadinal preparations. Skip historical ranges before the first preparation.
        const router = directQwap.router;
        const [candidate] = await sql`select 1 from cadinal_prepared_quotes
          where scope=${quoteScope} and target=${router.toLowerCase()} and quote_block < ${String(toBlock)} limit 1`;
        if (candidate) {
          const firstBlock = fromBlock === toBlock ? anchor : await rpc.getBlock({blockNumber:fromBlock});
          // Prepared transactions expire within 30 minutes of simulation.
          const preparations = await sql`select wallet, calldata_hash, native_value, quote_block from cadinal_prepared_quotes
            where scope=${quoteScope} and target=${router.toLowerCase()} and quote_block < ${String(toBlock)}
            and recorded_at >= to_timestamp(${String(firstBlock.timestamp)}) - interval '1 hour'`;
          if (preparations.length) {
            const fingerprints = new Map(preparations.map(p => [
              [p.wallet,p.calldata_hash,p.native_value].join(':'), BigInt(p.quote_block),
            ]));
            const logs = await rpc.getLogs({...range,event:swapped,args:{sender:router}});
            const lastHop = new Map<Hex,typeof logs[number]>();
            for (const log of logs) {
              const previous = lastHop.get(log.transactionHash);
              if (!previous || previous.logIndex < log.logIndex) lastHop.set(log.transactionHash,log);
            }
            // Token outputs go straight to the prepared wallet. For native QMS outputs
            // the router unwraps WQMS, so identify candidates by the input transfer.
            // These filters only reduce RPC reads. The full fingerprint below is mandatory.
            const wallets = new Set(preparations.map(p => String(p.wallet).toLowerCase()));
            const tokenSenders = [...new Set(preparations.filter(p => BigInt(p.native_value) === 0n)
              .map(p => p.wallet as Address))];
            const tokenInputs = new Set<Hex>();
            if ([...lastHop.values()].some(log => log.args.to.toLowerCase() === router.toLowerCase())) {
              for (let i = 0; i < tokenSenders.length; i += 50) {
                const transfers = await rpc.getLogs({...range, event:transferred,
                  address:directQwap.tokens.map(token => token.address), args:{from:tokenSenders.slice(i,i+50)}});
                for (const transfer of transfers) tokenInputs.add(transfer.transactionHash);
              }
            }
            for (const [hash,log] of lastHop) {
              if (!wallets.has(log.args.to.toLowerCase()) && !tokenInputs.has(hash)) continue;
              const tx = await rpc.getTransaction({hash});
              if (tx.to?.toLowerCase() !== router.toLowerCase()) continue;
              const key = [tx.from.toLowerCase(),keccak256(tx.input),tx.value].join(':');
              const preparedAt = fingerprints.get(key);
              if (preparedAt === undefined || tx.blockNumber <= preparedAt) continue;
              const call = decodeFunctionData({abi:swapAbi,data:tx.input});
              const native = call.functionName === 'swapExactETHForTokens';
              const path = native ? call.args[1] : call.args[2];
              const amountIn = native ? tx.value : call.args[0];
              const amountOut = log.args.amount0Out + log.args.amount1Out;
              await record(hash,-1,tx.from,'qwap',tx.blockNumber,path[0]!,amountIn,path[path.length-1]!,amountOut,
                undefined, path.length === 3 ? {token:path[1]!, amount:log.args.amount0In + log.args.amount1In} : undefined);
              await matchOutput(hash,-1,tx,amountOut);
            }
          }
        }
      }
      if (qwap?.executor) {
        const code = await rpc.getCode({address:qwap.executor.address,blockNumber:toBlock});
        if (code && code !== '0x') {
          if (keccak256(code) !== qwap.executor.codeHash) throw new Error('Executor identity mismatch');
          for (const log of await rpc.getLogs({...range,address:qwap.executor.address,event:executed,args:{router:qwap.router}})) {
            await record(log.transactionHash,log.logIndex,log.args.wallet,'qwap',log.blockNumber,
              log.args.tokenIn, log.args.grossInput - log.args.feeAmount, log.args.tokenOut, log.args.output, {token: log.args.tokenIn, amount: log.args.feeAmount});
            const tx = await rpc.getTransaction({hash:log.transactionHash});
            if (tx.to?.toLowerCase() === qwap.executor.address.toLowerCase()) {
              await matchOutput(log.transactionHash, log.logIndex, tx, log.args.output);
            }
          }
        }
      }
      const poolsBehind = await indexPools(sql,toBlock,{fromBlock,toBlock,swaps:poolSwaps});
      if ((await rpc.getBlock({blockNumber:toBlock})).hash !== anchor.hash) throw new Error('Chain changed');
      // Never show initial backfill totals. After the first completed scan, mark
      // subsequent catch-up windows as delayed until we reach the confirmed head.
      await sql`insert into cadinal_trade_cursor(scope,height,hash,checked_at,catching_up)
        values (${scope},${String(toBlock)},${anchor.hash},case when ${toBlock === head} then clock_timestamp() end,${toBlock < head})
        on conflict(scope) do update set height=excluded.height, hash=excluded.hash,
          checked_at=coalesce(excluded.checked_at,cadinal_trade_cursor.checked_at), catching_up=excluded.catching_up`;
      return poolsBehind || toBlock < head;
    });
  }
  function poll() {
    running = tick().catch((error: unknown) => {
      console.warn('Trade analytics indexing delayed', error instanceof Error ? error.name : 'UnknownError');
      return false;
    }).then(behind => {
      if (!closing) timer = setTimeout(poll, behind ? 100 : 5000);
    });
  }
  function poolTotals(kind: 'deposit' | 'withdrawal' | 'swap', days?: number) {
    return readConfirmed(async sql => {
      const since = days ? Math.floor(Date.now() / 1000) - days * 86400 : 0;
      const rows = await sql`select lower(side.token) as token,sum(side.amount)::text as raw
        from cadinal_pool_events e join cadinal_trade_pairs p on e.scope=p.scope and e.pair=lower(p.address)
        cross join lateral (values (p.token0,e.amount0),(p.token1,e.amount1)) side(token,amount)
        where e.scope=${scope} and e.kind=${kind} and e.block_time >= ${since} and side.amount > 0
        group by lower(side.token) order by lower(side.token)`;
      const totals = rows.flatMap(row => {
        const token = venue.tokens.find(t => t.address.toLowerCase() === row.token);
        if (!token) return [];
        // CadinalPair adjusts each hop's inputs by 3/1000. Aggregate before rounding.
        const amount = kind === 'swap' ? BigInt(row.raw) * 3n / 1000n : BigInt(row.raw);
        return [{symbol:token.symbol,amount:formatUnits(amount,token.decimals)}];
      });
      return {status:'ready',totals};
    }, true);
  }

  return {
    async start() {
      await db.begin(async sql => {
        await sql`select pg_advisory_xact_lock(19480,176)`;
        await sql`create table if not exists cadinal_trade_cursor(scope text primary key,height bigint not null, hash text not null)`;
        await sql`alter table cadinal_trade_cursor add column if not exists checked_at timestamptz,
          add column if not exists catching_up boolean not null default false`;
        await sql`create table if not exists cadinal_trade_pairs(scope text,address text,primary key(scope,address))`;
        await sql`create table if not exists cadinal_trade_events(scope text,hash text,event_index integer,wallet text not null,venue text not null,primary key(scope,hash,event_index))`;
        await sql`alter table cadinal_trade_events add column if not exists block_time bigint`;
        await sql`alter table cadinal_trade_events add column if not exists fee_token text, add column if not exists fee_amount numeric(78,0)`;
        await sql`alter table cadinal_trade_pairs add column if not exists token0 text, add column if not exists token1 text`;
        await sql`alter table cadinal_trade_events add column if not exists stable_volume numeric(78,0), add column if not exists input_asset text`;
        await sql`alter table cadinal_trade_events add column if not exists usd_volume numeric,
          add column if not exists input_amount numeric(78,0), add column if not exists output_asset text,
          add column if not exists output_amount numeric(78,0)`;
        await sql`alter table cadinal_trade_events add column if not exists expected_out numeric(78,0), add column if not exists actual_out numeric(78,0)`;
        await sql`alter table cadinal_trade_events add column if not exists price_block bigint,
          add column if not exists bridge_token text, add column if not exists bridge_amount numeric(78,0),
          add column if not exists price_retry_at timestamptz`;
        await sql`create index if not exists cadinal_price_retry on cadinal_trade_events(scope,price_retry_at)
          where price_retry_at is not null`;
        await sql`update cadinal_trade_events set usd_volume=stable_volume
          where scope=${scope} and stable_volume is not null and usd_volume is distinct from stable_volume`;
        await sql`create table if not exists cadinal_pool_cursor(scope text primary key,height bigint not null,hash text not null)`;
        await sql`create table if not exists cadinal_pool_events(
          scope text not null, hash text not null, event_index integer not null, kind text not null,
          pair text not null, wallet text, block_time bigint not null,
          amount0 numeric(78,0) not null, amount1 numeric(78,0) not null, primary key(scope,hash,event_index))`;
        await sql`create index if not exists cadinal_pool_time on cadinal_pool_events(scope,kind,block_time)`;
        await sql`create table if not exists cadinal_prepared_quotes (
          scope text not null, wallet text not null, target text not null, calldata_hash text not null,
          native_value numeric(78,0) not null, expected_output numeric(78,0), quote_block bigint not null,
          recorded_at timestamptz not null default now(),
          primary key(scope,wallet,target,calldata_hash,native_value)
        )`;
        await sql`create index if not exists cadinal_prepared_quotes_time on cadinal_prepared_quotes(recorded_at)`;
        await sql`create index if not exists cadinal_trade_time on cadinal_trade_events(scope, block_time)`;
      });
      poll();
    },
    async recordPreparation(tx: {from:string; to:string; data:Hex; value:string}, output:string, block:string) {
      await db`insert into cadinal_prepared_quotes(scope,wallet,target,calldata_hash,native_value,expected_output,quote_block)
        values (${quoteScope},${tx.from.toLowerCase()},${tx.to.toLowerCase()},${keccak256(tx.data)},${tx.value},${output},${block})
        on conflict(scope,wallet,target,calldata_hash,native_value) do update set
          expected_output=case when cadinal_prepared_quotes.expected_output=excluded.expected_output
            then excluded.expected_output else null end,
          quote_block=least(cadinal_prepared_quotes.quote_block,excluded.quote_block),
          recorded_at=greatest(cadinal_prepared_quotes.recorded_at,excluded.recorded_at)`;
    },
    async users() {
      const venues = qwap ? ['cadinal','qwap'] : ['cadinal'];
      const base = {chainId:19480, metric:'unique_successful_swap_or_lp_wallets', venues};
      const result = await readConfirmed(async (sql, height, checked) => {
        const [row] = await sql`select count(*)::text as users from (
          select wallet from cadinal_trade_events where scope=${scope}
          union select wallet from cadinal_pool_events where scope=${scope} and kind in ('deposit','withdrawal')
        ) participants`;
        return {status:'ready',totalUsers:row!.users,observedAt:checked.toISOString(),
          indexedThrough:Object.fromEntries(venues.map(id => [id,height]))};
      }, true);
      return {...base,totalUsers:null,indexedThrough:{},...result};
    },
    deposits: () => poolTotals('deposit'),
    withdrawals: () => poolTotals('withdrawal'),
    poolFees: (days:number) => poolTotals('swap',days),
    async slippage(days: number) {
      return readConfirmed(async sql => {
        const firstDay = Math.floor(Date.now()/86400000) - days + 1;
        const rows = await sql`select block_time / 86400 as day, count(*) as samples,
          avg((expected_out - actual_out) * 100 / expected_out)::float8 as percent
          from cadinal_trade_events where scope=${scope} and block_time >= ${firstDay*86400}
          and expected_out > 0 and actual_out is not null group by 1 order by 1`;
        return {status:'ready', firstDay, points:rows.map(row => ({day:Number(row.day), percent:Number(row.percent), samples:Number(row.samples)}))};
      });
    },
    async fees(days: number) {
      if (!qwap?.executor) return {status:'disabled'};
      return readConfirmed(async sql => {
        const since = Math.floor(Date.now() / 1000) - days * 86400;
        const rows = await sql`select fee_token, sum(fee_amount)::text as amount from cadinal_trade_events
          where scope=${scope} and block_time >= ${since} and fee_amount > 0 group by fee_token order by fee_token`;
        const totals = rows.map(row => {
          const token = qwap.tokens.find(item => item.address.toLowerCase() === row.fee_token);
          if (!token) throw new Error('UNRECOGNIZED_FEE_TOKEN');
          return {symbol:token.symbol, amount:formatUnits(BigInt(row.amount), token.decimals)};
        });
        return {status:'ready', totals};
      });
    },
    async topUsers(page: number) {
      return readConfirmed(async sql => {
        const rows = await sql`select wallet, sum(usd_volume)::text as volume, sum(stable_volume)::text as stable
          from cadinal_trade_events where scope=${scope} and usd_volume > 0
          group by wallet order by sum(usd_volume) desc, wallet asc
          limit 11 offset ${(page - 1) * 10}`;
        return {status:'ready', hasNext:rows.length > 10, users:rows.slice(0,10).map(row => ({
          wallet:row.wallet, usdVolumeRaw:row.volume,stableVolumeRaw:row.stable ?? "0",
        }))};
      });
    },
    async tradeCounts(days: number, symbol?: string) {
      return readConfirmed(async sql => {
        const today = Math.floor(Date.now() / 86400000);
        const first = today - days + 1;
        const asset = venue.tokens.find(token => token.symbol === symbol);
        const rows = await sql`select greatest(block_time / 86400, ${first - 1}::bigint) as day, count(*)::text as trades
          from cadinal_trade_events where scope=${scope} and block_time < ${(today+1)*86400}
          ${asset ? sql`and input_asset=${asset.address.toLowerCase()}` : sql``} group by 1`;
        const counts = new Map(rows.map(row => [Number(row.day), Number(row.trades)]));
        let cumulative = counts.get(first - 1) ?? 0;
        return {status:'ready', buckets:Array.from({length:days}, (_,index) => {
          const day = first + index;
          const count = counts.get(day) ?? 0;
          cumulative += count;
          return {start:day*86400, count, cumulative};
        })};
      });
    },
    async dailyUsers(days: number, growth = false, symbol?: string, tradersOnly = false) {
      const includePools = !tradersOnly && !symbol;
      return readConfirmed(async sql => {
        const today = Math.floor(Date.now() / 86400000);
        const first = today - days + 1;
        const token = venue.tokens.find(item => item.symbol === symbol);
        if (symbol !== undefined && !token) throw new Error('UNKNOWN_ANALYTICS_ASSET');
        const since = growth ? 0 : first * 86400;
        const until = (today + 1) * 86400;
        const activity = sql`select wallet,block_time from cadinal_trade_events
          where scope=${scope} and block_time >= ${since} and block_time < ${until}
          ${token ? sql`and input_asset=${token.address.toLowerCase()}` : sql``}
          ${includePools ? sql`union all select wallet,block_time from cadinal_pool_events
            where scope=${scope} and kind in ('deposit','withdrawal')
            and block_time >= ${since} and block_time < ${until}` : sql``}`;
        const rows = growth
          ? await sql`select greatest(first_day, ${first-1}::bigint) as day, count(*)::text as users
              from (select min(block_time)/86400 as first_day from (${activity}) a group by wallet) first_seen group by 1`
          : await sql`select block_time/86400 as day, count(distinct wallet)::text as users from (${activity}) a group by 1`;
        const counts = new Map(rows.map(row => [Number(row.day),Number(row.users)]));
        let cumulative = counts.get(first - 1) ?? 0;
        return {status:'ready', buckets:Array.from({length:days}, (_,index) => {
          const day = first + index;
          const count = counts.get(day) ?? 0;
          cumulative += count;
          return {start:day*86400,count,...(growth ? {cumulative} : {})};
        })};
      }, includePools);
    },
    async transactions(range: string, dates?: {start:number; end:number}, swapsOnly = false) {
      return readConfirmed(async (sql, _height, _checked, poolsReady) => {
        const days: Record<string, number> = {'24H':1,'7D':7,'30D':30,'90D':90,'1Y':365};
        const end = Math.min(dates?.end ?? Infinity, Math.floor(Date.now() / 1000) + 1);
        let start = dates?.start ?? (end - (days[range] ?? 1) * 86400);
        const activity = sql`select hash,block_time,usd_volume,stable_volume,true as is_swap
          from cadinal_trade_events where scope=${scope}
          ${swapsOnly || !poolsReady ? sql`` : sql`union all select hash,block_time,null,null,false
            from cadinal_pool_events where scope=${scope} and kind in ('deposit','withdrawal')`}`;
        if (range === 'ALL') {
          const [first] = await sql`select min(block_time) as oldest from (${activity}) a`;
          start = Number(first?.oldest ?? start);
        }
        const width = Math.max(1, Math.ceil((end - start) / 24));
        const rows = await sql`select (block_time - ${start}::bigint) / ${width}::bigint as bucket, count(distinct hash)::text as count,
          coalesce(sum(usd_volume),0)::text as usd, count(usd_volume) as priced,count(*) filter(where is_swap) as swaps, coalesce(sum(stable_volume), 0)::text as volume_raw
          from (${activity}) a where block_time >= ${start} and block_time < ${end} group by 1`;
        const byBucket = new Map(rows.map(row => [Number(row.bucket), row]));
        const buckets = Array.from({length: Math.ceil((end-start)/width)}, (_,i) => {
          const row = byBucket.get(i);
          return {start:start+i*width, count:Number(row?.count ?? 0), priced:Number(row?.priced ?? 0),swaps:Number(row?.swaps ?? 0),usdVolumeRaw:String(row?.usd ?? 0),stableVolumeRaw:String(row?.volume_raw ?? 0)};
        });
        return {status:'ready', liquidityPending:!swapsOnly && !poolsReady, buckets};
      });
    },
    async snapshot() {
      return readConfirmed(async sql => {
        const [row] = await sql`select count(*)::text as swaps,count(distinct wallet)::text as traders,
          coalesce(sum(usd_volume),0)::text as usd,count(usd_volume)::text as priced,
          coalesce(sum(usd_volume) filter(where block_time >= extract(epoch from now())-86400),0)::text as usd_daily,
          count(usd_volume) filter(where block_time >= extract(epoch from now())-86400)::text as priced_daily,
          count(*) filter(where block_time >= extract(epoch from now())-86400)::text as swaps_daily,
          coalesce(sum(stable_volume),0)::text as volume,
          coalesce(sum(stable_volume) filter (where block_time >= extract(epoch from now()) - 86400),0)::text as daily
          from cadinal_trade_events where scope=${scope}`;
        return {status:'ready',swaps:row!.swaps,traders:row!.traders, usdVolume:formatUnits(BigInt(row!.usd),6),usdVolume24h:formatUnits(BigInt(row!.usd_daily),6),priced:row!.priced,priced24h:row!.priced_daily,swaps24h:row!.swaps_daily, stableVolume:formatUnits(BigInt(row!.volume),6), stableVolume24h:formatUnits(BigInt(row!.daily),6)};
      });
    },
    async stop() {closing = true; clearTimeout(timer); await running; await db.end();}
  };
}
