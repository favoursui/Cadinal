import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

export const RPC_TIMEOUT_MS = 8000;
// Includes the HTTP deadline, Redis command latency and a safety margin.
export const RPC_LEASE_MS = 15000;
export interface RpcBudget { run<T>(work: () => Promise<T>): Promise<T> }
export interface RpcBudgetLimits { maxConcurrent: number; maxPerSecond: number }

const acquire = `
local policy = redis.call('GET', KEYS[3])
if policy and policy ~= ARGV[4] then return -2 end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now - 1000)
redis.call('SET', KEYS[3], ARGV[4], 'PX', ARGV[5])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then return 0 end
if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[2]) then return -1 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[5]), ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
redis.call('ZADD', KEYS[2], now, ARGV[3])
redis.call('PEXPIRE', KEYS[2], 1000)
return 1
`;

/** Atomic admission across replicas. No waiting queue and no local fallback. */
export class RedisRpcBudget implements RpcBudget {
  private readonly keys: [string, string, string];
  constructor(private readonly redis: Redis, prefix: string, private readonly limits: RpcBudgetLimits) {
    if (!Number.isInteger(limits.maxConcurrent) || limits.maxConcurrent < 1 || limits.maxConcurrent > 1024 ||
      !Number.isInteger(limits.maxPerSecond) || limits.maxPerSecond < 1 || limits.maxPerSecond > 10000) {
      throw new Error('INVALID_RPC_BUDGET');
    }
    // Hash tags keep the script's keys in one slot on Redis Cluster.
    this.keys = [`${prefix}{rpc-budget}:leases`, `${prefix}{rpc-budget}:requests`, `${prefix}{rpc-budget}:policy`];
  }
  async run<T>(work: () => Promise<T>): Promise<T> {
    const id = randomUUID();
    const started = performance.now();
    let result: unknown;
    try {
      result = await this.redis.eval(acquire, 3, ...this.keys, this.limits.maxConcurrent,
        this.limits.maxPerSecond, id, `${this.limits.maxConcurrent}:${this.limits.maxPerSecond}`, RPC_LEASE_MS);
    } catch { throw new Error('RPC_BUDGET_UNAVAILABLE'); }
    if (result === -2) throw new Error('RPC_BUDGET_CONFIG_MISMATCH');
    if (result === 0) throw new Error('RPC_CONCURRENCY_EXCEEDED');
    if (result === -1) throw new Error('RPC_RATE_EXCEEDED');
    if (result !== 1) throw new Error('RPC_BUDGET_UNAVAILABLE');
    try {
      // A delayed admission acknowledgement must not start work on an old lease.
      if (performance.now() - started >= RPC_LEASE_MS - RPC_TIMEOUT_MS - 2000) throw new Error('RPC_ADMISSION_EXPIRED');
      return await work();
    } finally {
      try { await this.redis.zrem(this.keys[0], id); }
      catch { throw new Error('RPC_BUDGET_UNAVAILABLE'); }
    }
  }
}
