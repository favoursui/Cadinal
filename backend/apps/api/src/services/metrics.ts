import { createHash, timingSafeEqual } from 'node:crypto';
import { Registry, Counter, Histogram, Gauge, collectDefaultMetrics } from '@prometheus-io/client';

const methods = new Set(['GET', 'POST', 'OPTIONS', 'HEAD']);
const rpcMethods = new Set(['eth_chainId', 'eth_getBalance', 'eth_gasPrice', 'eth_getBlockByNumber', 'eth_call', 'eth_estimateGas', 'eth_getCode', 'eth_getTransactionReceipt', 'eth_getTransactionByHash']);
export function readMetricsToken(env: Record<string, string | undefined> = process.env) {
  const token = env.METRICS_TOKEN;
  if (!token) return undefined;
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error('INVALID_METRICS_TOKEN');
  return token;
}
export function authorizedMetrics(header: string | undefined, token: string) {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(header ?? ''), digest(`Bearer ${token}`));
}

/** No wallet addresses, URLs, raw paths, error messages or user-supplied labels. */
export class Metrics {
  readonly registry = new Registry();
  private readonly requests = new Counter({ name: 'cardinal_http_requests_total', help: 'Completed HTTP requests by route template.', labelNames: ['method', 'route', 'status'], registers: [this.registry] });
  private readonly duration = new Histogram({ name: 'cardinal_http_duration_seconds', help: 'HTTP response duration.', labelNames: ['method', 'route'], buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 20, 30, 45], registers: [this.registry] });
  private readonly rpcCalls = new Counter({ name: 'cardinal_rpc_requests_total', help: 'RPC calls including admission failures.', labelNames: ['method', 'result'], registers: [this.registry] });
  private readonly rpcDuration = new Histogram({ name: 'cardinal_rpc_duration_seconds', help: 'RPC duration including budget admission and release.', labelNames: ['method'], buckets: [0.01, 0.1, 0.5, 1, 2, 5, 8, 12], registers: [this.registry] });
  private readonly dependencyUp = new Gauge({ name: 'cardinal_dependency_up', help: 'Last completed dependency probe result.', labelNames: ['dependency'], registers: [this.registry] });
  private readonly dependencyChecked = new Gauge({ name: 'cardinal_dependency_checked_timestamp_seconds', help: 'Last completed dependency probe timestamp.', labelNames: ['dependency'], registers: [this.registry] });
  private readonly dependencyDuration = new Histogram({ name: 'cardinal_dependency_duration_seconds', help: 'Dependency probe duration.', labelNames: ['dependency'], buckets: [0.01, 0.1, 0.5, 1, 2, 5, 10, 20, 30], registers: [this.registry] });
  constructor(readiness: () => boolean, defaults = true) {
    new Gauge({ name: 'cardinal_ready', help: 'Cached readiness, including expiry and draining state.', registers: [this.registry], collect() { this.set(readiness() ? 1 : 0); } });
    if (defaults) collectDefaultMetrics({ register: this.registry, prefix: 'cardinal_' });
  }
  http(method: string, route: string, status: number, seconds: number) {
    const labels = { method: methods.has(method) ? method : 'OTHER', route };
    this.requests.inc({ ...labels, status: String(status) });
    this.duration.observe(labels, seconds);
  }
  async rpc<T>(method: string, work: () => Promise<T>): Promise<T> {
    const name = rpcMethods.has(method) ? method : 'other';
    const start = performance.now();
    let result = 'success';
    try { return await work(); }
    catch (error) {
      const message = error instanceof Error ? error.message : '';
      result = message === 'RPC_CONCURRENCY_EXCEEDED' || message === 'RPC_RATE_EXCEEDED' ? 'limited'
        : ['RPC_BUDGET_UNAVAILABLE', 'RPC_BUDGET_CONFIG_MISMATCH', 'RPC_ADMISSION_EXPIRED'].includes(message) ? 'coordination_error' : 'error';
      throw error;
    } finally {
      this.rpcCalls.inc({ method: name, result });
      this.rpcDuration.observe({ method: name }, (performance.now() - start) / 1000);
    }
  }
  async dependency<T>(dependency: 'rpc' | 'redis', work: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try { const value = await work(); this.dependencyUp.set({ dependency }, 1); return value; }
    catch (error) { this.dependencyUp.set({ dependency }, 0); throw error; }
    finally {
      this.dependencyChecked.set({ dependency }, Date.now() / 1000);
      this.dependencyDuration.observe({ dependency }, (performance.now() - start) / 1000);
    }
  }
}
