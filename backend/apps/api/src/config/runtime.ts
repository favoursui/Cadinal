import { isIP } from 'node:net';

export function readRuntimeConfig(env: Record<string, string | undefined> = process.env) {
  const host = env.HOST ?? '127.0.0.1';
  if (!isIP(host)) throw new Error('INVALID_HOST');
  const trustedProxies = (env.TRUST_PROXY_CIDRS ?? '').split(',').map(value => value.trim()).filter(Boolean);
  for (const value of trustedProxies) {
    const [address, bits, extra] = value.split('/');
    const version = isIP(address ?? '');
    if (!version || extra !== undefined || (bits !== undefined && (!/^\d+$/.test(bits) || Number(bits) < 1 || Number(bits) > (version === 4 ? 32 : 128)))) {
      throw new Error('INVALID_TRUST_PROXY_CIDRS');
    }
  }
  const redisUrl = env.REDIS_URL || undefined;
  if (env.NODE_ENV === 'production' && !redisUrl) throw new Error('REDIS_REQUIRED_IN_PRODUCTION');
  if (redisUrl) {
    try {
      const url = new URL(redisUrl);
      if (!['redis:', 'rediss:'].includes(url.protocol) || !url.hostname || url.hash || url.search || /\s/.test(redisUrl)) throw new Error();
    } catch { throw new Error('INVALID_REDIS_URL'); }
  }
  const redisPrefix = env.REDIS_KEY_PREFIX ?? 'cadinal:qms-testnet:v1:';
  if (!/^[a-zA-Z0-9:_-]{1,80}:$/.test(redisPrefix)) throw new Error('INVALID_REDIS_KEY_PREFIX');
  const integer = (name: string, fallback: number, maximum: number) => {
    const value = env[name] ?? String(fallback);
    if (!/^[1-9][0-9]*$/.test(value) || Number(value) > maximum) throw new Error(`INVALID_${name}`);
    return Number(value);
  };
  const rpcLimits = {
    maxConcurrent: integer('QMS_RPC_MAX_CONCURRENT', 64, 1024),
    maxPerSecond: integer('QMS_RPC_MAX_PER_SECOND', 100, 10000),
  };
  return { host, trustedProxies, redisUrl, redisPrefix, rpcLimits, transactionConfirmations: integer('QMS_TX_CONFIRMATIONS', 3, 1000) };
}
