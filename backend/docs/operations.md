# Production-grade QMS testnet operations

The network remains QMS testnet (19480). Production describes the service's deployment mode, not permission to transact on mainnet. Wallets sign/broadcast; no keys belong in this API.

## Required deployment settings

- Set NODE_ENV=production and REDIS_URL. Startup rejects missing Redis; it never silently falls back to memory in this mode. Use rediss:// for a remote TLS Redis service and store credentials in deployment secrets. Configure Redis authentication/ACLs and private network access.
- Use the same REDIS_KEY_PREFIX on every replica of a deployment, and distinct prefixes for independent environments. Do not share a prefix across incompatible releases. The default includes the network and schema version.
- HOST defaults to 127.0.0.1 for a same-host reverse proxy. Set HOST=0.0.0.0 in containers and restrict the API to the trusted ingress network. Set PORT explicitly if needed.
- TRUST_PROXY_CIDRS is a comma-separated list of the actual reverse-proxy IPs or CIDRs. Empty trusts none. Boolean values and /0 are rejected. The ingress must overwrite client-supplied forwarding headers. Do not add an entire client network as trusted.
- Set CORS_ORIGIN to the exact frontend origin. This is browser policy, not authentication or network access control.
- QMS_RPC_URL and QMS_EXPLORER_URL are loaded from environment; private RPC credentials must never be included in client-facing responses. Deployment planner/verifier scripts also load `.env` and use the same transport (timeouts, no retries, no redirects).

## State, limits and failures

Quotes have random IDs and Redis TTLs of at most 15 seconds. A quote created by one replica can be prepared by another. Expiry is checked again on retrieval. Storage failures reject requests rather than producing unverified transactions. Transaction inclusion observations have a 30-minute TTL; atomic writes prevent an older observation timestamp overwriting a newer one. Maintain synchronized host clocks. This history is not a durable portfolio or accounting index.

HTTP rate limits are shared in Redis. Use a dedicated Redis instance or reserved capacity with an explicit memory limit and `noeviction`: silently evicting limiter keys would weaken limits. Monitor memory, rejected writes, latency and connection errors. ACLs must allow the GET/SET/DEL, INCR/PEXPIRE/PTTL and scripting commands used by the state stores and rate limiter. Do not expose Redis publicly. Persistence/failover decisions must account for the loss of limiter windows and inclusion history after a Redis reset.

Per-service work limits remain local. In addition, every HTTP RPC request made by the running API (including startup and readiness checks) passes through a shared Redis admission budget. `QMS_RPC_MAX_CONCURRENT` defaults to 64 in-flight requests and `QMS_RPC_MAX_PER_SECOND` defaults to 100 admissions in a rolling one-second window. These are starting limits, not a statement about the provider's quota; tune them to your contract and load tests. Use identical limits and REDIS_KEY_PREFIX across all replicas that share this provider quota. Deployments with different prefixes have separate budgets.

Admission is atomic using Redis server time. Excess work is rejected immediately, without a waiting queue, provider retry or local fallback. HTTP requests retain their permit through response-body reading and release it on success, error or the 8-second HTTP timeout. Lease entries expire after 15 seconds so a dead process cannot hold capacity forever. Delayed admission acknowledgements are rejected before dispatch. If Redis is unavailable, no new RPC calls are sent. Conflicting replica policies fail closed until the previous policy expires after 15 seconds of inactivity; coordinate limit changes during rollout.

A lease is an availability control, not fencing at the provider: the provider may continue computing a request after its HTTP client disconnects, and a suspended process or Redis data loss can affect the bound. Do not evict budget keys. Configure ingress-wide abuse protection, provider failover, monitoring and actual-environment load tests before scaling. Standalone deployment and fork scripts do not join the running API budget and must have separately allocated provider capacity.

## Health and shutdown

`GET /health/live` checks the process. `GET /health/ready` returns cached background dependency health: correct RPC chain, recent block, configured QWAP runtime identities when quotes are enabled, and Redis reachability. Checks run every 10 seconds, have a 5-second response deadline, and expire after 25 seconds. Unfinished work retains its slot so probes cannot accumulate upstream requests. Probe endpoints are exempt from public user rate limits and perform no per-request RPC work. Restrict probe access at ingress.

No successful user quote is needed to become ready or stay ready. Readiness does not guarantee liquidity, wallet funds or successful execution. Startup validates the RPC chain and connects Redis; an initial connection failure exits, allowing the supervisor to retry. Runtime dependency failures cause readiness to fail and recover after successful checks.

SIGTERM/SIGINT mark readiness false, stop background probes and close the HTTP server. Shutdown has a 15-second hard deadline; the supervisor's termination grace period must exceed that. Clients interrupted during preparation must request a new quote. A dependency-check timeout does not cancel the underlying bounded RPC call.

## Verification

Run `npm ci` and `npm run check`. API and Solidity test sources must be committed along with the implementation; only generated outputs and secrets are ignored.

Run the Redis integration suite against a disposable localhost instance:

```sh
TEST_REDIS_URL=redis://127.0.0.1:16379 npm run check
```

The suite checks shared RPC concurrency/rate admission, stalled-body timeout release, expired-lease recovery, cross-instance quote preparation, TTL expiry, invalid stored data, shared rate limits, cross-instance reorg observations, and fail-closed disconnected clients. A server integration test also verifies production startup without quote traffic and graceful SIGTERM shutdown against a mock localhost RPC. Without TEST_REDIS_URL, Redis-dependent integration tests are explicitly skipped. It refuses remote Redis hosts and uses a unique namespace. It does not flush the Redis database.

Also run `npm run test:contracts` with the pinned compiler. Public-fork tests require their own isolated Anvil setup; they are not replaced by the above suites.

## Remaining release work

Enable and verify the included GitHub workflow and branch protection, deploy the Railway service and private Redis using [the hosting guide](railway.md), verify shutdown under load, deploy the collector using the included [metrics, alert rules and incident procedures](monitoring.md), configure notification delivery, and test provider outages and Redis recovery in the actual hosting environment. Public Cadinal contract deployment, fee-executor review/verification and registry enablement remain separate work. No mainnet release is implied by these changes.

### Cadinal spelling correction

Deploy the frontend and API together: sign-in statements, authentication cookie names,
fee-response fields, and application event names now use `Cadinal` / `cadinal`.
Existing sessions require a new sign-in. Frontend transaction history still reads the
legacy browser key and writes subsequent records under the corrected name.

Update monitoring dashboards and external rules to the `cadinal_` metric prefix.
Apply the updated Redis prefix configuration consistently to all API instances;
old quotes and authentication sessions are not migrated and must expire normally.
The Compose project is now `cadinal`: stop the previous project before starting it
on the same port, and explicitly migrate or reuse its Redis volume if preserving
stored data is required. Do not delete existing volumes as part of this rename.

Contract source names have changed. Rebuild contract artifacts and reverify any
executor deployment against its actual deployed bytecode before enabling fee routes.
Renaming source files does not rename or redeploy existing on-chain contracts.
Historical deployment evidence remains unchanged.
