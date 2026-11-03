# Monitoring and incident response

The API exports Prometheus metrics and the repository supplies ten tested alert rules. Notification delivery is intentionally deferred. Neither a collector nor notification receivers are deployed by these files; rules only evaluate after a Prometheus-compatible collector loads them.

## Enable collection

1. Generate a dedicated random token locally, for example `openssl rand -hex 32`. Store it as the Railway API variable `METRICS_TOKEN` and as a secret in the collector. Do not commit it or put it in URLs. The API accepts 32–128 URL-safe characters; blank disables `/metrics`.
2. Start from [the collector example](../monitoring/prometheus.yml.example). Replace the target with the actual private service name and listening port. Mount [alerts.yml](../monitoring/alerts.yml) at `/etc/prometheus/alerts.yml` and the token as `/etc/prometheus/secrets/cardinal_metrics_token`, readable only by the collector. Requests require `Authorization: Bearer <token>`; missing or incorrect credentials return 401.
3. Keep collection on private networking. If collection crosses a public network, use HTTPS and restrict ingress. Never publish the collector UI without access control. Rotate the API and collector token together.
4. Verify the target is UP, `cardinal_ready` is 1, and both `cardinal_dependency_up` series are 1. Confirm rules are loaded and inspect their pending/firing states. A successful deployment health check alone does not establish continuous monitoring.
5. Before adding replicas, configure discovery of **each replica** with a stable, distinct `instance` label. Metrics are process-local; scraping a load-balanced service address mixes counters and can hide an unhealthy replica. The single-target example is suitable only for a single instance. Validate discovery against the actual hosting setup before scaling.

Keep the scrape job named `cardinal-api`, as used by the rules. The example scrapes and evaluates every 15 seconds with a five-second scrape timeout. Choose retention and persistent storage for the collector according to operational needs. A collector outage cannot reliably alert through that same collector: independently monitor the public `/health/ready` endpoint and collector availability when notification delivery is configured.

## Signals and thresholds

| Alert | Trigger and hold time |
| --- | --- |
| TargetDown | Failed or unauthorized scrape for 2 minutes |
| TargetsMissing | No target series for 5 minutes |
| NotReady | Cached readiness false for 2 minutes |
| DependencyFailed | Last completed RPC/Redis probe failed for 1 minute |
| DependencyProbeStale | Last completed probe older than 30 seconds for 1 minute |
| HighApiErrorRate | More than 5% HTTP 5xx, at least 5 failures in 5 minutes, sustained 5 minutes |
| PreparationFailures | At least 3 preparation HTTP 5xx in 5 minutes, sustained 2 minutes |
| RpcFailures | More than 10% RPC/coordination errors, at least 5 in 5 minutes, sustained 3 minutes |
| RpcBudgetSaturated | RPC admission rejections in a rolling 5-minute window, sustained 5 minutes |
| HighApiLatency | HTTP p95 above 5 seconds with traffic above 0.1 requests/second, sustained 10 minutes |

Actual rule names carry the `Cardinal` prefix. Thresholds are initial operating values; tune them after observing testnet traffic and provider capacity. Rolling windows mean an alert may remain active after a failure stops.

HTTP metrics count completed responses and use route templates, method groups and status codes. Health checks and scrapes are excluded. RPC metrics use an allowlist of method names and fixed outcomes; their duration includes budget admission and release. Dependency metrics represent the last completed background probe, while readiness also accounts for probe expiry and draining. A stuck initial probe may have no dependency sample yet; readiness still fails. Node process, memory, event-loop and garbage-collection metrics are included. Metrics contain no wallet addresses, transaction hashes, raw request paths, RPC URLs or error text.

Expected client errors (including slippage and insufficient funds) do not count as server errors. RPC revert responses can still count as RPC errors; investigate their cause before treating them as a provider outage. These rules do not establish swap success, settlement finality, contract safety or correctness of token prices.

## Incident runbook

- **Scrape down or targets missing:** inspect collector target discovery, API deployment status, network access, port and token configuration. A 401 usually means the collector credential differs from `METRICS_TOKEN`. Avoid copying credentials into logs or tickets.
- **Readiness or dependency failure/staleness:** inspect Railway restarts and sanitized logs, Redis reachability and provider status. Confirm chain 19480, fresh blocks and configured contract identity checks. Restore the dependency; do not bypass readiness or code checks. Redis failure must remain fail-closed in production.
- **RPC budget saturation:** compare request volume and provider quotas, check Redis health and identical budget settings across replicas. Investigate abuse and expensive routes. Raise limits only within provider capacity; do not disable shared admission control.
- **API errors or preparation failures:** identify the affected route and sanitized request IDs, compare with deployment timing and dependency signals. Roll back a faulty release. If needed, disable `SWAP_PREPARATION_ENABLED` and/or `LIQUIDITY_PREPARATION_ENABLED` and redeploy. These flags disable API preparation; they do not pause contracts or cancel already prepared/signed transactions. Never weaken simulations, slippage bounds or approval validation to restore availability.
- **Latency:** inspect process memory/CPU/event-loop metrics, RPC timing and admission rejections. Check ingress pressure and provider latency before scaling. Adding API replicas does not increase the provider's shared RPC allowance.

After recovery, verify fresh successful dependency probes, readiness, stable traffic and cleared alert states. Record the impact, cause and corrective action. Exercise provider loss, Redis loss, token rotation and recovery in the hosted testnet environment before public launch. Notification routing, escalation ownership and an end-to-end delivery drill remain pending.

## Verification

`npm run check` validates instrumentation, authentication and runtime wiring; set `TEST_REDIS_URL` to a disposable localhost Redis to exercise integration tests. `npm run test:alerts` requires Docker and uses a pinned Prometheus image to check syntax and simulate firing thresholds, hold times and client-error exclusions. It creates no monitoring service and sends no notifications. CI runs both checks.
