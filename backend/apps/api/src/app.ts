import { PoolCatalog, type PoolCatalogAdapter } from './services/pool-catalog.js';
import { registerWalletAuth, redisAuthStore } from './services/wallet-auth.js';
import { NativePreparer } from './services/prepare-native.js';
import type { NativeReader, NativeRequest } from './services/prepare-native.js';
import { authorizedMetrics, readMetricsToken } from './services/metrics.js';
import { createExplorerLinks } from './config/explorer-links.js';
import type { Metrics } from './services/metrics.js';
import type { FastifyRequest } from 'fastify';
import { AdditionPreparer } from './services/prepare-addition.js';
import type { AdditionRequest } from './services/prepare-addition.js';
import { RemovalPreparer } from './services/prepare-removal.js';
import type { RemovalRequest } from './services/prepare-removal.js';
import Fastify, { LogController } from 'fastify';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import { parseCorsOrigin } from './config/cors.js';
import rateLimit from '@fastify/rate-limit';
import { CHAIN_ID, validateQuote, NATIVE_QMS_ADDRESS } from '../../../packages/core/src/quote.js';
import type { QuoteRequest } from '../../../packages/core/src/quote.js';
import { QuoteError } from './adapters/qwap.js';
import type { QwapQuotes } from './adapters/qwap.js';
import type { QuoteSource } from './services/venue-quotes.js';
import { QWAP } from './adapters/qwap-registry.js';
import { QuoteStore } from './services/quote-store.js';
import type { QuoteRepository } from './services/quote-store.js';
import type { Redis } from 'ioredis';
import { SwapPreparer } from './services/prepare-swap.js';
import type { ExecutionReader } from './services/prepare-swap.js';
import type { tradeHistory } from './services/trade-history.js';
import type { TransactionTracker } from './services/transaction-status.js';
type DateQuery = {range?:string; from?:string; to?:string};
function customDates({range,from,to}: DateQuery) {
  if (from === undefined && to === undefined) return undefined;
  function valid(value: unknown): value is string {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === value;
  }
  if (range !== undefined || !valid(from) || !valid(to) || from > to || to > new Date().toISOString().slice(0,10)) return null;
  return {start:Date.parse(from)/1000,end:Date.parse(to)/1000+86400};
}
export interface AppOptions {
  walletAuthEnabled?: boolean;
  metrics?: Metrics;
  metricsToken?: string;
  readiness?: () => boolean;
  trustedProxies?: string[];
  redis?: Redis;
  redisPrefix?: string;
  quoteStore?: QuoteRepository;
  corsOrigin?: string;
  logger?: boolean;
  rateLimitMax?: number;
  quotes?: QuoteSource;
  wallets?: readonly Pick<QwapQuotes, 'venueId' | 'walletToken'>[];
  pools?: readonly PoolCatalogAdapter[];
  execution?: ExecutionReader;
  nativeExecution?: NativeReader;
  removalExecution?: ExecutionReader;
  additionExecution?: ExecutionReader;
  tracker?: TransactionTracker;
  trades?: Omit<ReturnType<typeof tradeHistory>, 'start' | 'stop'>;
  now?: () => number;
}

export async function buildApp(options: AppOptions = {}) {
  const explorer = createExplorerLinks();
  const metricsToken = readMetricsToken({ METRICS_TOKEN: options.metricsToken });
  const corsOrigin = parseCorsOrigin(options.corsOrigin);
  if(options.walletAuthEnabled&&(!options.redis||!corsOrigin))throw new Error('AUTH_REQUIRES_REDIS_AND_ORIGIN');
  const wallets = new Map((options.wallets ?? []).map(adapter => [adapter.venueId, adapter]));
  if (wallets.size !== (options.wallets?.length ?? 0) || wallets.size > 4) throw new Error('Invalid wallet adapter registry');
  const pools = new Map((options.pools ?? []).map(adapter => [adapter.venueId, adapter]));
  if (pools.size !== (options.pools?.length ?? 0) || pools.size > 4) throw new Error('Invalid pool adapter registry');
  const catalog = new PoolCatalog(pools.get('cadinal'));
  if (options.execution && !options.quotes) throw new Error('Transaction preparation requires quotes');
  const addition = options.additionExecution ? new AdditionPreparer(options.pools ?? [], options.additionExecution, options.now) : undefined;
  const removal = options.removalExecution ? new RemovalPreparer(options.pools ?? [], options.removalExecution, options.now) : undefined;
  const nativePreparer = options.nativeExecution ? new NativePreparer(options.nativeExecution, options.now) : undefined;
  const store = options.quoteStore ?? new QuoteStore(options.now);
  const preparer = options.execution && options.quotes ? new SwapPreparer(store, options.quotes, options.execution, options.now) : undefined;
  // Configuration discovery must not perform RPC calls or imply live liquidity.
  const quoteVenues = options.quotes ? options.quotes.venueIds ? [...options.quotes.venueIds].sort() : null : [];
  const poolVenues = [...pools.keys()].sort();
  const capabilities = {
    apiVersion: 'v1', chainId: CHAIN_ID, testnet: true, explorerUrl: explorer.baseUrl,
    operations: {
      walletSignIn: { enabled: !!options.walletAuthEnabled },
      quotes: { enabled: !!options.quotes, venues: quoteVenues },
      swapPreparation: { enabled: !!preparer, venues: preparer ? quoteVenues : [] },
      walletReads: { enabled: wallets.size > 0, venues: [...wallets.keys()].sort() },
      poolReads: { enabled: pools.size > 0, venues: poolVenues },
      liquidityAddition: { enabled: !!addition, venues: addition ? poolVenues : [] },
      liquidityRemoval: { enabled: !!removal, venues: removal ? poolVenues : [] },
      transactionTracking: { enabled: !!options.tracker },
      analyticsUsers: { enabled: !!options.trades, metric: 'unique_successful_swap_or_lp_wallets' },
      nativeWrapping: { enabled: !!nativePreparer, operations: ['wrap', 'unwrap'] },
    },
    restrictions: {
      unsignedTransactionsOnly: true, serverSigning: false, serverBroadcasting: false,
      nativeTokenOperations: !!nativePreparer || !!options.execution?.nativeBalance, nativeLiquidity: false, nativeFeeExecutor: false, poolCreation: false, splitRouting: false,
      liquidityAdditionRequiresExistingPool: true, liquidityMinimumEnforced: false,
      quoteRanking: 'output-before-gas', maxSlippageBps: 500,
    },
    availability: { basis: 'configuration', readinessPath: '/health/ready', readinessScope: 'dependencies' },
  };
  const app = Fastify({
    logger: options.logger ? { redact: ['req.headers.authorization', 'req.headers.cookie'] } : false,
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: options.trustedProxies?.length ? options.trustedProxies : false, bodyLimit: 4096,
    requestTimeout: 10000, connectionTimeout: 45000,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  });
  const started = new WeakMap<FastifyRequest, number>();
  app.addHook('onRequest', async request => { started.set(request, performance.now()); });
  const elapsedMs = (request: FastifyRequest) => Math.max(0, performance.now() - (started.get(request) ?? performance.now()));
  if (options.metrics) {
    app.addHook('onResponse', async (request, reply) => {
      const route = request.routeOptions.url ?? 'unmatched';
      if (route === '/metrics' || route.startsWith('/health/')) return;
      options.metrics!.http(request.method, route, reply.statusCode, elapsedMs(request) / 1000);
    });
  }
  await app.register(helmet);
  await app.register(rateLimit, { max: options.rateLimitMax ?? 60, timeWindow: '1 minute', ...(options.redis ? { redis: options.redis, nameSpace: `${options.redisPrefix ?? 'cadinal:qms-testnet:v1:'}rate:` } : {}), skipOnError: false });
  await app.register(cors, { origin: corsOrigin ?? false, methods: ['GET', 'POST'], allowedHeaders: ['Content-Type'], exposedHeaders: ['X-Cadinal-Time-Ms', 'X-Cadinal-Processing-Ms'], credentials: false, strictPreflight: true });
  app.addHook('onSend', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const route = request.routeOptions.url;
    if (request.method === 'POST' && (route === '/v1/quotes' || route?.endsWith('/prepare'))) {
      // Use the same clock as the quote issuer. A proxy may supply its own Date header.
      reply.header('X-Cadinal-Time-Ms', (options.now ?? Date.now)());
      reply.header('X-Cadinal-Processing-Ms', Math.floor(elapsedMs(request)));
    }
  });
  app.setErrorHandler((error, request, reply) => {
    const err = error as { statusCode?: number };
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    request.log.warn({ status, requestId: request.id }, 'Request failed');
    void reply.code(status).send({ error: status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_REJECTED' });
  });
  if(options.walletAuthEnabled)registerWalletAuth(app,redisAuthStore(options.redis!),corsOrigin!,options.redisPrefix??'cadinal:qms-testnet:v1:',options.now);
  if (options.metrics && metricsToken) app.get('/metrics', { config: { rateLimit: false } }, async (request, reply) => {
    if (!authorizedMetrics(request.headers.authorization, metricsToken)) return reply.code(401).send({ error: 'UNAUTHORIZED' });
    return reply.type(options.metrics!.registry.contentType).send(await options.metrics!.registry.metrics());
  });
  app.get('/', async () => ({ message: 'you probably shouldnt be here.', status: 'OK' }));
  app.get('/health/live', { config: { rateLimit: false } }, async () => ({ status: 'ok', chainId: CHAIN_ID }));
  app.get('/v1/capabilities', async () => capabilities);
  app.get<{ Querystring: { range?: string; asset?: string } }>('/v1/analytics/trade-counts', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const days = new Map([['D',1],['W',7],['M',30],['Y',365]]).get(request.query.range ?? 'M');
    const asset = request.query.asset;
    if (!days || (asset !== undefined && !['USDC','USDT','WQMS','WETH','WBTC'].includes(asset))) return reply.code(400).send({error:'INVALID_TRADE_FILTER'});
    if (!options.trades) return reply.code(503).send({error:'ANALYTICS_NOT_CONFIGURED'});
    return options.trades.tradeCounts(days, asset);
  });
  app.get<{ Querystring: { page?: string } }>('/v1/analytics/top-users', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const page = request.query.page ?? '1';
    if (typeof page !== 'string' || !/^[1-9][0-9]{0,7}$/.test(page)) return reply.code(400).send({error:'INVALID_PAGE'});
    if (!options.trades) return reply.code(503).send({error:'ANALYTICS_NOT_CONFIGURED'});
    return options.trades.topUsers(Number(page));
  });
  app.get<{ Querystring: { range?: string; series?: string; asset?: string } }>('/v1/analytics/daily-users', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const days = new Map([['D',1], ['W',7], ['M',30], ['Y',365]]).get(request.query.range ?? 'M');
    if (!days) return reply.code(400).send({error:'INVALID_RANGE'});
    if (!options.trades) return reply.code(503).send({error:'ANALYTICS_NOT_CONFIGURED'});
    const series = request.query.series ?? 'active';
    if (series !== 'active' && series !== 'growth' && series !== 'traders') return reply.code(400).send({error:'INVALID_SERIES'});
    const asset = request.query.asset;
    if (asset !== undefined && (series === 'growth' || !['WQMS','USDC','USDT','WBTC','WETH'].includes(asset))) {
      return reply.code(400).send({error:'INVALID_ASSET'});
    }
    return options.trades.dailyUsers(days, series === 'growth', asset, series === 'traders');
  });
  app.get('/v1/analytics/deposits', { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (_request, reply) => {
    if (!options.trades) return reply.code(503).send({error:'ANALYTICS_NOT_CONFIGURED'});
    return options.trades.deposits();
  });
  app.get('/v1/analytics/withdrawals', { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (_request, reply) => {
    if (!options.trades) return reply.code(503).send({error:'ANALYTICS_NOT_CONFIGURED'});
    return options.trades.withdrawals();
  });
  app.get<{ Querystring: { range?: string } }>('/v1/analytics/slippage', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const days = new Map([['D',1],['W',7],['M',30],['Y',365]]).get(request.query.range ?? 'M');
    if (!days) return reply.code(400).send({error:'INVALID_RANGE'});
    if (!options.trades) return reply.code(503).send({error:'ANALYTICS_NOT_CONFIGURED'});
    return options.trades.slippage(days);
  });
  app.get<{ Querystring: { range?: string; kind?: string } }>('/v1/analytics/fees', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const periods = new Map([['24h', 1], ['7d', 7], ['30d', 30]]);
    const days = periods.get(request.query.range ?? '24h');
    if (!days) return reply.code(400).send({error:'INVALID_RANGE'});
    if (!options.trades) return reply.code(503).send({error:'ANALYTICS_NOT_CONFIGURED'});
    if (request.query.kind === 'pool') return options.trades.poolFees(days);
    if (request.query.kind !== undefined) return reply.code(400).send({error:'INVALID_FEE_KIND'});
    return options.trades.fees(days);
  });
  app.get<{ Querystring: DateQuery & { activity?: string } }>('/v1/analytics/transactions', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const swapsOnly = request.query.activity === 'swaps';
    if (!swapsOnly && request.query.activity !== undefined) return reply.code(400).send({error:'INVALID_ACTIVITY'});
    const dates = customDates(request.query);
    if (dates === null) return reply.code(400).send({error:'INVALID_RANGE'});
    if (dates) {
      if (!options.trades) return reply.code(503).send({error:'ANALYTICS_NOT_CONFIGURED'});
      return options.trades.transactions('CUSTOM', dates, swapsOnly);
    }
    const range = request.query.range ?? '24H';
    if (!['24H','7D','30D','90D','1Y','ALL'].includes(range)) return reply.code(400).send({error:'INVALID_RANGE'});
    if (!options.trades) return reply.code(503).send({error:'ANALYTICS_NOT_CONFIGURED'});
    return options.trades.transactions(range, undefined, swapsOnly);
  });
  app.get('/v1/analytics/trades', { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (_request, reply) => {
    if (!options.trades) return reply.code(503).send({error: 'ANALYTICS_NOT_CONFIGURED'});
    return options.trades.snapshot();
  });
  app.get('/v1/analytics/users', { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (_request, reply) => {
    if (!options.trades) return reply.code(503).send({ error: 'ANALYTICS_NOT_CONFIGURED' });
    return options.trades.users();
  });
  app.get('/health/ready', { config: { rateLimit: false } }, async (_request, reply) => options.readiness?.()
    ? { status: 'ok', scope: 'dependencies' }
    : reply.code(503).send({ status: 'not_ready', reason: 'DEPENDENCIES_UNAVAILABLE' }));
  app.get('/v1/tokens', async () => ({ chainId: CHAIN_ID, tokens: [...QWAP.tokens.map(({ address, symbol, decimals }) => ({ address, symbol, decimals, isNative: false, testnet: true, explorerUrl: explorer.token(address) })), { address: NATIVE_QMS_ADDRESS, symbol: 'QMS', decimals: 18, isNative: true, testnet: true, explorerUrl: explorer.baseUrl }] }));
  app.get<{ Params: { wallet: string; venue: string }; Querystring: { token: string } }>('/v1/wallets/:wallet/:venue', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      params: { type: 'object', additionalProperties: false, required: ['wallet', 'venue'], properties: {
        wallet: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }, venue: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' },
      } },
      querystring: { type: 'object', additionalProperties: false, required: ['token'], properties: {
        token: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
      } },
    },
  }, async (request, reply) => {
    if (!wallets.size) return reply.code(503).send({ error: 'WALLET_READS_DISABLED' });
    const adapter = wallets.get(request.params.venue);
    if (!adapter) return reply.code(422).send({ error: 'UNSUPPORTED_VENUE' });
    try { return await adapter.walletToken(request.query.token, request.params.wallet); }
    catch (error) {
      if (error instanceof QuoteError) return reply.code(error.status).send({ error: error.code });
      throw error;
    }
  });
  app.get<{ Querystring: { wallet?: string; cursor?: string } }>('/v1/liquidity/pools', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { querystring: { type: 'object', additionalProperties: false, properties: {
      wallet: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
      cursor: { type: 'string', pattern: '^(0|[1-9][0-9]{0,2})$' },
    } } },
  }, async (request, reply) => {
    try { return await catalog.list(request.query.wallet, request.query.cursor === undefined ? 0 : Number(request.query.cursor)); }
    catch (error) {
      if (error instanceof QuoteError) return reply.code(error.status).send({ error: error.code });
      throw error;
    }
  });
  app.get<{ Params: { venue: string }; Querystring: { tokenA: string; tokenB: string; wallet?: string } }>('/v1/pools/:venue', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      params: { type: 'object', additionalProperties: false, required: ['venue'], properties: { venue: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' } } },
      querystring: { type: 'object', additionalProperties: false, required: ['tokenA', 'tokenB'], properties: {
        tokenA: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }, tokenB: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
        wallet: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
      } },
    },
  }, async (request, reply) => {
    if (!pools.size) return reply.code(503).send({ error: 'POOL_READS_DISABLED' });
    const adapter = pools.get(request.params.venue);
    if (!adapter) return reply.code(422).send({ error: 'UNSUPPORTED_VENUE' });
    try { return await adapter.pool(request.query.tokenA, request.query.tokenB, request.query.wallet); }
    catch (error) {
      if (error instanceof QuoteError) return reply.code(error.status).send({ error: error.code });
      throw error;
    }
  });
  app.post<{ Body: NativeRequest }>('/v1/native/prepare', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', additionalProperties: false, required: ['chainId', 'operation', 'amount', 'wallet'], properties: {
      chainId: { type: 'integer', const: CHAIN_ID }, operation: { type: 'string', enum: ['wrap', 'unwrap'] },
      amount: { type: 'string', pattern: '^[1-9][0-9]{0,77}$' }, wallet: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
    } } },
  }, async (request, reply) => {
    if (!nativePreparer) return reply.code(503).send({ error: 'NATIVE_PREPARATION_DISABLED' });
    try { return await nativePreparer.prepare(request.body); }
    catch (error) { if (error instanceof QuoteError) return reply.code(error.status).send({ error: error.code }); throw error; }
  });
  app.post<{ Body: QuoteRequest }>('/v1/quotes', {
    schema: { body: {
      type: 'object', additionalProperties: false,
      required: ['chainId', 'tokenIn', 'tokenOut', 'amountIn', 'slippageBps'],
      properties: {
        chainId: { type: 'integer', const: CHAIN_ID },
        tokenIn: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
        tokenOut: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
        amountIn: { type: 'string', pattern: '^[1-9][0-9]{0,77}$' },
        slippageBps: { type: 'integer', minimum: 0, maximum: 500 },
      },
    } },
  }, async (request, reply) => {
    if (!validateQuote(request.body)) return reply.code(400).send({ error: 'INVALID_QUOTE_REQUEST' });
    if (!options.quotes) return reply.code(503).send({ error: 'NO_VERIFIED_LIQUIDITY_ADAPTERS', quotes: [] });
    try {
      const result = options.quotes.compare
        ? await options.quotes.compare(request.body)
        : { quotes: [await options.quotes.quote(request.body)], coverage: { venues: ['qwap'], routeScope: 'direct-and-via-wqms', complete: true } };
      const quotes = await Promise.all(result.quotes.map(async (quote, index) => ({ ...quote, quoteId: await store.put(request.body, quote), bestAvailablePrice: index === 0 })));
      if (!quotes.length) return reply.code(503).send({ error: 'NO_AVAILABLE_QUOTES', ...result });
      return { quotes, coverage: result.coverage, ranking: 'output-before-gas' };
    } catch (error) {
      if (error instanceof QuoteError) return reply.code(error.status).send({ error: error.code, quotes: [] });
      throw error;
    }
  });
  app.post<{ Body: AdditionRequest }>('/v1/liquidity/add/prepare', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: {
      type: 'object', additionalProperties: false,
      required: ['chainId', 'venue', 'tokenA', 'tokenB', 'amountADesired', 'amountBDesired', 'slippageBps', 'wallet'],
      properties: {
        chainId: { type: 'integer', const: CHAIN_ID }, venue: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' },
        tokenA: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }, tokenB: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
        wallet: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
        amountADesired: { type: 'string', pattern: '^[1-9][0-9]{0,77}$' }, amountBDesired: { type: 'string', pattern: '^[1-9][0-9]{0,77}$' }, slippageBps: { type: 'integer', minimum: 0, maximum: 500 },
      },
    } },
  }, async (request, reply) => {
    if (!addition) return reply.code(503).send({ error: 'LIQUIDITY_PREPARATION_DISABLED' });
    try { return await addition.prepare(request.body); }
    catch (error) {
      if (error instanceof QuoteError) return reply.code(error.status).send({ error: error.code });
      throw error;
    }
  });
  app.post<{ Body: RemovalRequest }>('/v1/liquidity/remove/prepare', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: {
      type: 'object', additionalProperties: false,
      required: ['chainId', 'venue', 'tokenA', 'tokenB', 'liquidity', 'slippageBps', 'wallet'],
      properties: {
        chainId: { type: 'integer', const: CHAIN_ID }, venue: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' },
        tokenA: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }, tokenB: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
        wallet: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
        liquidity: { type: 'string', pattern: '^[1-9][0-9]{0,77}$' }, slippageBps: { type: 'integer', minimum: 0, maximum: 500 },
      },
    } },
  }, async (request, reply) => {
    if (!removal) return reply.code(503).send({ error: 'LIQUIDITY_PREPARATION_DISABLED' });
    try { return await removal.prepare(request.body); }
    catch (error) {
      if (error instanceof QuoteError) return reply.code(error.status).send({ error: error.code });
      throw error;
    }
  });
  app.post<{ Body: { quoteId: string; wallet: string; deadlineSeconds?: number } }>('/v1/transactions/prepare', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['quoteId', 'wallet'],
      properties: {
        quoteId: { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' },
        deadlineSeconds: { type: 'integer', minimum: 60, maximum: 1800 },
        wallet: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
      },
    } },
  }, async (request, reply) => {
    if (!preparer) return reply.code(503).send({ error: 'TRANSACTION_PREPARATION_DISABLED' });
    try {
      const result = await preparer.prepare(request.body.quoteId, request.body.wallet, request.body.deadlineSeconds);
      if (result.status === 'prepared' && options.trades) {
        const capture = () => options.trades!.recordPreparation(result.transaction, result.quotedAmountOut, String(result.simulation.blockNumber));
        try {
          await capture();
        } catch {
          request.log.warn('Analytics quote capture unavailable');
          // A direct QWAP transaction has no on-chain Cadinal marker. Persist its
          // exact intent before releasing it when analytics is configured.
          if (result.transaction.to.toLowerCase() === QWAP.router.toLowerCase()) {
            try { await capture(); }
            catch { return reply.code(503).send({error:'PREPARATION_UNAVAILABLE'}); }
          }
        }
      }
      return result;
    }
    catch (error) {
      if (error instanceof QuoteError) return reply.code(error.status).send({ error: error.code });
      throw error;
    }
  });
  app.get<{ Params: { hash: string } }>('/v1/transactions/:hash', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { params: { type: 'object', additionalProperties: false, required: ['hash'], properties: {
      hash: { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' },
    } } },
  }, async (request, reply) => {
    if (!options.tracker) return reply.code(503).send({ error: 'TRANSACTION_TRACKING_DISABLED' });
    try {
      const status = await options.tracker.status(request.params.hash);
      return { ...status, explorerUrl: explorer.transaction(status.hash) };
    }
    catch (error) {
      if (error instanceof QuoteError) return reply.code(error.status).send({ error: error.code });
      throw error;
    }
  });
  return app;
}
