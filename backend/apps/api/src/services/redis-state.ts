import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { QuoteRequest } from '../../../../packages/core/src/quote.js';
import { validateQuote } from '../../../../packages/core/src/quote.js';
import { QuoteError } from '../adapters/qwap.js';
import type { QuoteRecord, QuoteRepository, StoredQuote } from './quote-store.js';
import type { Inclusion, TransactionHistory } from './transaction-status.js';
import type { Hex } from 'viem';

export function createRedis(url: string) {
  const redis = new Redis(url, {
    lazyConnect: true, enableOfflineQueue: false, connectTimeout: 3000,
    commandTimeout: 2000, maxRetriesPerRequest: 1,
    retryStrategy: attempt => Math.min(attempt * 250, 3000),
  });
  // Never allow provider errors (which can contain credentials) onto stderr.
  redis.on('error', () => {});
  return redis;
}

export class RedisQuoteStore implements QuoteRepository {
  constructor(private readonly redis: Redis, private readonly prefix: string, private readonly now = Date.now) {}
  async put(request: QuoteRequest, quote: StoredQuote) {
    const ttl = Date.parse(quote.expiresAt) - this.now();
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > 15000) throw new QuoteError('QUOTE_EXPIRED_OR_UNKNOWN', 409);
    const id = randomUUID();
    try {
      const result = await this.redis.set(`${this.prefix}quote:${id}`, JSON.stringify({ request, quote }), 'PX', ttl, 'NX');
      if (result !== 'OK') throw new Error('QUOTE_WRITE_FAILED');
    } catch { throw new QuoteError('QUOTE_STORAGE_UNAVAILABLE'); }
    return id;
  }
  async get(id: string): Promise<QuoteRecord> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new QuoteError('QUOTE_EXPIRED_OR_UNKNOWN', 409);
    let raw: string | null;
    try { raw = await this.redis.get(`${this.prefix}quote:${id}`); }
    catch { throw new QuoteError('QUOTE_STORAGE_UNAVAILABLE'); }
    if (!raw) throw new QuoteError('QUOTE_EXPIRED_OR_UNKNOWN', 409);
    try {
      const record = JSON.parse(raw) as QuoteRecord;
      if (!record.request || !record.quote || !validateQuote(record.request) ||
        !Array.isArray(record.quote.path) || !Array.isArray(record.quote.pools) || typeof record.quote.venue !== 'string') throw new Error();
      const expires = Date.parse(record.quote.expiresAt);
      if (!Number.isFinite(expires)) throw new Error();
      if (expires <= this.now()) throw new QuoteError('QUOTE_EXPIRED_OR_UNKNOWN', 409);
      return record;
    } catch (error) {
      if (error instanceof QuoteError) throw error;
      throw new QuoteError('QUOTE_STORAGE_INVALID');
    }
  }
}

// Prevent a slower instance's observation from overwriting a newer one.
const recordObservation = `
local previous = redis.call('GET', KEYS[1])
if previous then
  local decoded = cjson.decode(previous)
  if tonumber(decoded.observedAt) > tonumber(ARGV[2]) then return 0 end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', 1800000)
return 1
`;
export class RedisTransactionHistory implements TransactionHistory {
  constructor(private readonly redis: Redis, private readonly prefix: string) {}
  async get(hash: Hex) {
    try {
      const raw = await this.redis.get(`${this.prefix}transaction:${hash}`);
      if (!raw) return undefined;
      const value = JSON.parse(raw) as { blockNumber: string; blockHash: Hex; observedAt: number };
      if (!/^[0-9]{1,78}$/.test(value.blockNumber) || !/^0x[0-9a-fA-F]{64}$/.test(value.blockHash) || !Number.isFinite(value.observedAt)) throw new Error();
      return { blockNumber: BigInt(value.blockNumber), blockHash: value.blockHash };
    } catch { throw new QuoteError('STATUS_STORAGE_UNAVAILABLE'); }
  }
  async put(hash: Hex, inclusion: Inclusion, observedAt: number) {
    try {
      await this.redis.eval(recordObservation, 1, `${this.prefix}transaction:${hash}`,
        JSON.stringify({ blockNumber: inclusion.blockNumber.toString(), blockHash: inclusion.blockHash, observedAt }), observedAt);
    } catch { throw new QuoteError('STATUS_STORAGE_UNAVAILABLE'); }
  }
}
