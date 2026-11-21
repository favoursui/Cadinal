import { createNativeReader } from './services/prepare-native.js';
import { Metrics, readMetricsToken } from './services/metrics.js';
import { RedisRpcBudget } from './services/rpc-budget.js';
import { readRuntimeConfig } from './config/runtime.js';
import { parseCorsOrigin } from './config/cors.js';
import { ReadinessMonitor } from './services/readiness.js';
import { createRedis, RedisQuoteStore, RedisTransactionHistory } from './services/redis-state.js';
import { configuredVenues } from './config/venues.js';
import { createAdditionReader } from './services/prepare-addition.js';
import { createConfiguredClient, readNetworkConfig, verifyConfiguredChain } from './config/network.js';
import { createRemovalReader } from './services/prepare-removal.js';
import { buildApp } from './app.js';
import { createQwapReader, QwapQuotes } from './adapters/qwap.js';
import { createExecutionReader } from './services/prepare-swap.js';
import { VenueQuotes } from './services/venue-quotes.js';
import { createStatusReader, TransactionTracker } from './services/transaction-status.js';
import { UniqueUserIndexer } from './services/analytics-users.js';
import { tradeHistory } from './services/trade-history.js';
async function start() {
  const venues = configuredVenues();
  if(process.env.WALLET_AUTH_ENABLED!==undefined&&!['true','false'].includes(process.env.WALLET_AUTH_ENABLED))throw new Error('INVALID_WALLET_AUTH_ENABLED');
  const port = process.env.PORT ?? '3001';
  if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid PORT');
  if (process.env.QWAP_QUOTES_ENABLED !== undefined && !['true', 'false'].includes(process.env.QWAP_QUOTES_ENABLED)) {
    throw new Error('QWAP_QUOTES_ENABLED must be true or false');
  }
  if (process.env.SWAP_PREPARATION_ENABLED !== undefined && !['true', 'false'].includes(process.env.SWAP_PREPARATION_ENABLED)) {
    throw new Error('SWAP_PREPARATION_ENABLED must be true or false');
  }
  if (process.env.SWAP_PREPARATION_ENABLED === 'true' && venues.length === 0) {
    throw new Error('Swap preparation requires an enabled quote venue');
  }
  if (process.env.LIQUIDITY_PREPARATION_ENABLED !== undefined && !['true', 'false'].includes(process.env.LIQUIDITY_PREPARATION_ENABLED)) {
    throw new Error('LIQUIDITY_PREPARATION_ENABLED must be true or false');
  }
  if (process.env.LIQUIDITY_PREPARATION_ENABLED === 'true' && venues.length === 0) {
    throw new Error('Liquidity preparation requires an enabled quote venue');
  }
  const runtime = readRuntimeConfig();
  const corsOrigin = process.env.CORS_ORIGIN ?? '';
  parseCorsOrigin(corsOrigin);
  const metricsToken = readMetricsToken();
  let readiness: ReadinessMonitor | undefined;
  const metrics = new Metrics(() => readiness?.status() ?? false);
  const network = readNetworkConfig();
  const redis = runtime.redisUrl ? createRedis(runtime.redisUrl) : undefined;
  const budget = redis ? new RedisRpcBudget(redis, runtime.redisPrefix, runtime.rpcLimits) : undefined;
  const rpcClient = createConfiguredClient(process.env, budget, metrics);
  const quoteReader = createQwapReader(rpcClient);
  const analyticsConfirmations = BigInt(Math.max(runtime.transactionConfirmations, 12));
  const analyticsUsers = new UniqueUserIndexer(rpcClient, venues, redis, runtime.redisPrefix, analyticsConfirmations);
  const trades = process.env.DATABASE_URL ? tradeHistory(process.env.DATABASE_URL, rpcClient, analyticsConfirmations, venues.find(v => v.id === 'qwap')) : undefined;
  const adapters = venues.map(venue => new QwapQuotes(quoteReader, Date.now, venue));
  readiness = new ReadinessMonitor(async () => {
    const checks = await Promise.allSettled([
      metrics.dependency('rpc', async () => {
        await verifyConfiguredChain(rpcClient, network.chainId);
        const block = await quoteReader.block();
        const age = BigInt(Math.floor(Date.now() / 1000)) - block.timestamp;
        if (age < -15n || age > 120n) throw new Error('STALE_RPC');
        if (venues.length > 0) {
          const identities = [...new Map(venues.flatMap(venue => [{ address: venue.router, codeHash: venue.routerHash },
            { address: venue.factory, codeHash: venue.factoryHash }, ...venue.tokens]).map(item => [item.address.toLowerCase(), item])).values()];
          const hashes = await Promise.allSettled(identities.map(async item => {
            if (await quoteReader.codeHash(item.address, block.number) !== item.codeHash) throw new Error('IDENTITY_MISMATCH');
          }));
          if (hashes.some(result => result.status === 'rejected')) throw new Error('IDENTITY_MISMATCH');
        }
      }),
      redis ? metrics.dependency('redis', async () => { if (await redis.ping() !== 'PONG') throw new Error('REDIS_UNAVAILABLE'); }) : Promise.resolve(),
    ]);
    if (checks.some(result => result.status === 'rejected')) throw new Error('DEPENDENCIES_UNAVAILABLE');
  });
  try {
    if (redis) await redis.connect();
    await verifyConfiguredChain(rpcClient, network.chainId);
    await trades?.start();
    await readiness.start();
    const app = await buildApp({ walletAuthEnabled: process.env.WALLET_AUTH_ENABLED === 'true', logger: true, metrics, ...(metricsToken ? { metricsToken } : {}), corsOrigin, trustedProxies: runtime.trustedProxies,
      readiness: () => readiness?.status() ?? false,
      ...(redis ? { redis, redisPrefix: runtime.redisPrefix, quoteStore: new RedisQuoteStore(redis, runtime.redisPrefix) } : {}),
      ...(process.env.LIQUIDITY_PREPARATION_ENABLED === 'true' ? { removalExecution: createRemovalReader(rpcClient), additionExecution: createAdditionReader(rpcClient) } : {}),
      tracker: new TransactionTracker(createStatusReader(rpcClient), Date.now, redis ? new RedisTransactionHistory(redis, runtime.redisPrefix) : undefined, BigInt(runtime.transactionConfirmations)),
      ...(trades ? { trades } : {}),
      analyticsUsers,
      ...(adapters.length > 0 ? { quotes: new VenueQuotes(quoteReader, adapters), pools: adapters, wallets: adapters } : {}),
      ...(process.env.SWAP_PREPARATION_ENABLED === 'true' ? { execution: createExecutionReader(rpcClient), nativeExecution: createNativeReader(rpcClient) } : {}),
    });
    app.addHook('onClose', async () => { analyticsUsers.stop(); await trades?.stop(); await readiness?.close(); redis?.disconnect(); });
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      readiness?.stop();
      analyticsUsers.stop();
      const deadline = setTimeout(() => { redis?.disconnect(); process.exit(1); }, 15000);
      deadline.unref();
      void app.close().catch(() => { process.exitCode = 1; }).finally(() => { clearTimeout(deadline); });
    };
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, shutdown);
    try { await app.listen({ port: Number(port), host: runtime.host }); analyticsUsers.start(); }
    catch (error) { await app.close(); throw error; }
  } catch (error) {
    analyticsUsers.stop();
    await trades?.stop();
    readiness.stop();
    redis?.disconnect();
    throw error;
  }

}
void start().catch(() => {
  // Provider exceptions may embed credentials; never print their URLs or causes.
  console.error('API startup failed. Check HOST, PORT, TRUST_PROXY_CIDRS, REDIS_URL, METRICS_TOKEN, RPC budget settings, CORS_ORIGIN, feature flags, QMS_RPC_URL, QMS_EXPLORER_URL and QMS_CHAIN_ID (supported: 19480).');
  process.exitCode = 1;
});
