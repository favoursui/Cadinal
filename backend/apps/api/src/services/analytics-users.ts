import { getAddress, keccak256, parseAbi, parseAbiItem, zeroAddress } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import type { Redis } from 'ioredis';
import type { VenueConfig } from '../adapters/venue.js';

const factoryAbi = parseAbi(['function getPair(address,address) view returns (address)']);
const swapEvent = parseAbiItem('event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)');
const burnEvent = parseAbiItem('event Burn(address indexed sender,uint256 amount0,uint256 amount1,address indexed to)');
const transferEvent = parseAbiItem('event Transfer(address indexed from,address indexed to,uint256 value)');
const pairAbi = parseAbi([
  'function factory() view returns (address)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function WETH() view returns (address)',
  'function WQMS() view returns (address)',
]);
const START_BLOCK: Record<string, bigint> = { qwap: 0n, cadinal: 356480n };
const RANGE = 2_000n;
const CHUNKS_PER_TICK = 3;
const REFRESH_MS = 5_000;
const PAIR_CACHE_MS = 60_000;
const LOCK_MS = 5 * 60_000;
const UNLOCK = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

type VenueState = { cursor: string; blockHash: Hex | null; pairs: Address[] };
type StoredState = { version: 1; venues: Record<string, VenueState> };
export type AnalyticsUsersSnapshot = {
  chainId: 19480;
  metric: 'unique_successful_swap_or_lp_wallets';
  status: 'indexing' | 'ready' | 'unavailable';
  totalUsers: string | null;
  venues: string[];
  indexedThrough: Record<string, string>;
  observedAt: string;
};

function same(a: string, b: string) { return a.toLowerCase() === b.toLowerCase(); }
function initialState(venues: readonly VenueConfig[]): StoredState {
  const state: Record<string, VenueState> = {};
  for (const venue of venues) state[venue.id] = {
    cursor: ((START_BLOCK[venue.id] ?? 0n) - 1n).toString(),
    blockHash: null, pairs: [],
  };
  return { version: 1, venues: state };
}
function validState(value: unknown, venues: readonly VenueConfig[]): value is StoredState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Partial<StoredState>;
  if (state.version !== 1 || !state.venues || typeof state.venues !== 'object') return false;
  return venues.every(venue => {
    const item = state.venues![venue.id];
    return !!item && typeof item.cursor === 'string' && /^-1$|^(0|[1-9][0-9]{0,30})$/.test(item.cursor) &&
      (item.blockHash === null || /^0x[0-9a-fA-F]{64}$/.test(item.blockHash)) &&
      Array.isArray(item.pairs) && item.pairs.length <= 496 && item.pairs.every(address => /^0x[0-9a-fA-F]{40}$/.test(address));
  });
}
function indexedAddress(topic: Hex | undefined): Address | undefined {
  if (!topic || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return undefined;
  const address = getAddress('0x' + topic.slice(-40));
  return same(address, zeroAddress) ? undefined : address;
}
function recipients(logs: readonly { topics: readonly Hex[] }[], index: number, excluded: Set<string>) {
  const found = new Map<string, Address>();
  for (const log of logs) {
    const address = indexedAddress(log.topics[index]);
    if (address && !excluded.has(address.toLowerCase())) found.set(address.toLowerCase(), address);
  }
  return [...found.values()];
}

export class UniqueUserIndexer {
  private readonly stateKey: string;
  private readonly usersKey: string;
  private readonly lockKey: string;
  private state: StoredState;
  private loaded = false;
  private running = false;
  private stopped = true;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastError = false;
  private observedAt = new Date(0).toISOString();
  private memoryUsers = new Set<string>();
  private pairCheckedAt = new Map<string, number>();
  private readonly excluded = new Set<string>();

  constructor(
    private readonly client: PublicClient,
    private readonly venues: readonly VenueConfig[],
    private readonly redis?: Redis,
    prefix = 'cadinal:qms-testnet:v1:',
    private readonly confirmations = 12n,
    private readonly now = Date.now,
  ) {
    if (venues.length > 4 || new Set(venues.map(venue => venue.id)).size !== venues.length ||
      venues.some(venue => START_BLOCK[venue.id] === undefined)) throw new Error('INVALID_ANALYTICS_VENUES');
    this.stateKey = prefix + 'analytics:users:state:v1';
    this.usersKey = prefix + 'analytics:users:set:v1';
    this.lockKey = prefix + 'analytics:users:lock';
    this.state = initialState(venues);
    for (const venue of venues) {
      this.excluded.add(venue.router.toLowerCase());
      if (venue.executor) this.excluded.add(venue.executor.address.toLowerCase());
    }
  }

  start() {
    if (!this.stopped || !this.venues.length) return;
    this.stopped = false;
    void this.pump();
  }
  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  async snapshot(): Promise<AnalyticsUsersSnapshot> {
    const indexedThrough = Object.fromEntries(this.venues.map(venue => [venue.id, this.state.venues[venue.id]?.cursor ?? '-1']));
    let unavailable = this.lastError || this.venues.length === 0;
    let ready = !unavailable && this.loaded;
    if (ready) {
      try {
        const head = await this.client.getBlockNumber();
        const target = head > this.confirmations ? head - this.confirmations : 0n;
        ready = this.venues.every(venue => BigInt(indexedThrough[venue.id] ?? '-1') >= target);
      } catch { ready = false; unavailable = true; }
    }
    let totalUsers: string | null = null;
    if (ready) {
      try { totalUsers = this.redis ? String(await this.redis.scard(this.usersKey)) : String(this.memoryUsers.size); }
      catch { ready = false; unavailable = true; totalUsers = null; }
    }
    return {
      chainId: 19480,
      metric: 'unique_successful_swap_or_lp_wallets',
      status: ready ? 'ready' : unavailable ? 'unavailable' : 'indexing',
      totalUsers: ready ? totalUsers : null,
      venues: this.venues.map(venue => venue.id).sort(),
      indexedThrough,
      observedAt: this.observedAt,
    };
  }

  private async loadState(force = false) {
    if (this.loaded && !force) return;
    if (this.redis) {
      const raw = await this.redis.get(this.stateKey);
      if (raw) {
        let parsed: unknown;
        try { parsed = JSON.parse(raw); } catch { throw new Error('ANALYTICS_STATE_INVALID'); }
        if (!validState(parsed, this.venues)) throw new Error('ANALYTICS_STATE_INVALID');
        this.state = parsed;
      } else {
        this.state = initialState(this.venues);
      }
    }
    this.loaded = true;
  }

  private async persist(users: readonly Address[]) {
    if (this.redis) {
      const transaction = this.redis.multi();
      for (let i = 0; i < users.length; i += 500) transaction.sadd(this.usersKey, ...users.slice(i, i + 500).map(user => user.toLowerCase()));
      transaction.set(this.stateKey, JSON.stringify(this.state));
      const result = await transaction.exec();
      if (!result || result.some(([error]) => error)) throw new Error('ANALYTICS_STORAGE_UNAVAILABLE');
    } else {
      for (const user of users) this.memoryUsers.add(user.toLowerCase());
    }
  }

  private async resetAfterReorg() {
    this.state = initialState(this.venues);
    if (this.redis) {
      const result = await this.redis.multi().del(this.usersKey).set(this.stateKey, JSON.stringify(this.state)).exec();
      if (!result || result.some(([error]) => error)) throw new Error('ANALYTICS_STORAGE_UNAVAILABLE');
    }
    else this.memoryUsers.clear();
  }

  private async validateCursor(item: VenueState) {
    const cursor = BigInt(item.cursor);
    if (cursor < 0n || !item.blockHash) return true;
    const block = await this.client.getBlock({ blockNumber: cursor });
    return block.hash?.toLowerCase() === item.blockHash.toLowerCase();
  }

  private async discoverPairs(venue: VenueConfig, blockNumber: bigint): Promise<Address[]> {
    const lastChecked = this.pairCheckedAt.get(venue.id) ?? 0;
    const current = this.state.venues[venue.id]!;
    if (this.now() - lastChecked < PAIR_CACHE_MS) return current.pairs;
    const checks = [
      { address: venue.router, hash: venue.routerHash },
      { address: venue.factory, hash: venue.factoryHash },
      ...venue.tokens.map(token => ({ address: token.address, hash: token.codeHash })),
    ];
    await Promise.all(checks.map(async item => {
      const code = await this.client.getCode({ address: item.address, blockNumber });
      if (!code || keccak256(code).toLowerCase() !== item.hash.toLowerCase()) throw new Error('ANALYTICS_IDENTITY_MISMATCH');
    }));
    const routerFactory = await this.client.readContract({ address: venue.router, abi: pairAbi, functionName: 'factory', blockNumber });
    const wrapped = await this.client.readContract({ address: venue.router, abi: pairAbi, functionName: venue.wrappedGetter, blockNumber });
    if (!same(routerFactory, venue.factory) || !same(wrapped, venue.tokens[0]!.address)) throw new Error('ANALYTICS_IDENTITY_MISMATCH');

    const pairs: Address[] = [];
    for (let i = 0; i < venue.tokens.length; i++) for (let j = i + 1; j < venue.tokens.length; j++) {
      const a = venue.tokens[i]!.address, b = venue.tokens[j]!.address;
      const pair = await this.client.readContract({ address: venue.factory, abi: factoryAbi, functionName: 'getPair', args: [a, b], blockNumber });
      if (same(pair, zeroAddress)) continue;
      const [code, factory, token0, token1] = await Promise.all([
        this.client.getCode({ address: pair, blockNumber }),
        this.client.readContract({ address: pair, abi: pairAbi, functionName: 'factory', blockNumber }),
        this.client.readContract({ address: pair, abi: pairAbi, functionName: 'token0', blockNumber }),
        this.client.readContract({ address: pair, abi: pairAbi, functionName: 'token1', blockNumber }),
      ]);
      const ordered = (same(token0, a) && same(token1, b)) || (same(token0, b) && same(token1, a));
      if (!code || !same(factory, venue.factory) || !ordered) throw new Error('ANALYTICS_PAIR_MISMATCH');
      pairs.push(getAddress(pair));
    }
    const unique = [...new Map(pairs.map(pair => [pair.toLowerCase(), pair])).values()];
    const previous = new Set(current.pairs.map(pair => pair.toLowerCase()));
    const next = new Set(unique.map(pair => pair.toLowerCase()));
    const changed = previous.size !== next.size || [...previous].some(pair => !next.has(pair));
    if (changed && BigInt(current.cursor) >= (START_BLOCK[venue.id] ?? 0n)) {
      current.cursor = ((START_BLOCK[venue.id] ?? 0n) - 1n).toString();
      current.blockHash = null;
    }
    current.pairs = unique;
    this.pairCheckedAt.set(venue.id, this.now());
    await this.persist([]);
    return unique;
  }

  private async advanceVenue(venue: VenueConfig, safeHead: bigint) {
    const item = this.state.venues[venue.id]!;
    if (item.blockHash && !(await this.validateCursor(item))) {
      await this.resetAfterReorg();
      return;
    }
    const start = START_BLOCK[venue.id] ?? 0n;
    const pairs = await this.discoverPairs(venue, safeHead);
    const cursor = BigInt(item.cursor);
    const fromBlock = cursor < start ? start : cursor + 1n;
    if (fromBlock > safeHead) return;
    const toBlock = fromBlock + RANGE - 1n > safeHead ? safeHead : fromBlock + RANGE - 1n;
    const excluded = new Set(this.excluded);
    for (const pair of pairs) excluded.add(pair.toLowerCase());
    let users: Address[] = [];
    if (pairs.length) {
      const [swaps, burns, mints, burnTransfers] = await Promise.all([
        this.client.getLogs({ address: pairs, fromBlock, toBlock, event: swapEvent }),
        this.client.getLogs({ address: pairs, fromBlock, toBlock, event: burnEvent }),
        this.client.getLogs({ address: pairs, fromBlock, toBlock, event: transferEvent, args: { from: zeroAddress } }),
        this.client.getLogs({ address: pairs, fromBlock, toBlock, event: transferEvent, args: { to: zeroAddress } }),
      ]);
      users = [
        ...recipients(swaps, 2, excluded),
        ...recipients(burns, 2, excluded),
        ...recipients(mints, 2, excluded),
        ...recipients(burnTransfers, 1, excluded),
      ];
    }
    const block = await this.client.getBlock({ blockNumber: toBlock });
    if (!block.hash) throw new Error('ANALYTICS_BLOCK_UNAVAILABLE');
    item.cursor = toBlock.toString();
    item.blockHash = block.hash;
    await this.persist([...new Map(users.map(user => [user.toLowerCase(), user])).values()]);
  }

  private async pump() {
    if (this.stopped || this.running) return;
    this.running = true;
    this.lastError = false;
    let lockToken: string | undefined;
    try {
      if (this.redis) {
        lockToken = this.now().toString() + '-' + Math.random().toString(36).slice(2);
        const acquired = await this.redis.set(this.lockKey, lockToken, 'PX', LOCK_MS, 'NX');
        if (acquired !== 'OK') return;
      }
      await this.loadState(true);
      const head = await this.client.getBlockNumber();
      const safeHead = head > this.confirmations ? head - this.confirmations : 0n;
      for (const venue of this.venues) {
        for (let i = 0; i < CHUNKS_PER_TICK && !this.stopped; i++) {
          const before = BigInt(this.state.venues[venue.id]!.cursor);
          await this.advanceVenue(venue, safeHead);
          if (BigInt(this.state.venues[venue.id]!.cursor) <= before) break;
        }
      }
      this.observedAt = new Date(this.now()).toISOString();
    } catch { this.lastError = true; }
    finally {
      if (this.redis && lockToken) {
        try { await this.redis.eval(UNLOCK, 1, this.lockKey, lockToken); } catch { this.lastError = true; }
      }
      this.running = false;
      if (!this.stopped) {
        this.timer = setTimeout(() => { void this.pump(); }, REFRESH_MS);
        this.timer.unref();
      }
    }
  }
}
