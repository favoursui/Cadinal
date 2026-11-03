# Railway testnet deployment

This prepares the production-mode API for QMS testnet. It does not deploy contracts or enable mainnet. The repository does not create a Railway project, provision Redis, or publish a service automatically.

## Service setup

1. Connect the GitHub repository to a Railway service. Set **Root Directory** to `/` (repository root) and **Config File** to `/backend/railway.json`. The config file path is repository-relative even when a root directory is set. Leave custom build/start command overrides empty so the Dockerfile controls both.
2. Add a Redis service in the same Railway project/environment. Keep it private. In the API's variables, set `REDIS_URL=${{Redis.REDIS_URL}}` (adjust `Redis` to the actual case-sensitive service name). Use the private reference, not REDIS_PUBLIC_URL. Verify memory limits, `noeviction`, authentication and persistence before use; see operations.md.
3. Set the variables below. Let Railway supply PORT; the API and probe use it. Do not copy `.env` into an image or upload it as source.
4. Push the workflow and enable **Wait for CI** in Railway. Require the backend check on the deployment branch in GitHub. The workflow runs on pushes to `main`; change that branch in both systems if you deploy another branch.
5. After CI and deployment readiness succeed, configure the Railway HTTPS domain and the frontend origin. Start with one replica; validate requests, Redis sharing and RPC capacity before scaling.

| Variable | Setting |
| --- | --- |
| NODE_ENV | `production` (also set in the image) |
| HOST | `0.0.0.0` (also set in the image) |
| REDIS_URL | `${{Redis.REDIS_URL}}` |
| REDIS_KEY_PREFIX | `cardinal:qms-testnet:v1:`; identical across replicas |
| QMS_CHAIN_ID | `19480` |
| QMS_RPC_URL | Your QMS testnet provider URL; keep provider keys in Railway variables |
| QMS_EXPLORER_URL | `https://testnet.qmsscan.io` |
| CORS_ORIGIN | Exact HTTPS frontend origin, no trailing slash |
| QMS_RPC_MAX_CONCURRENT | `64` initially; tune to the provider contract |
| QMS_RPC_MAX_PER_SECOND | `100` initially; tune to the provider contract |
| QWAP_QUOTES_ENABLED | `true` after validating the testnet integration |
| SWAP_PREPARATION_ENABLED | `true` when unsigned testnet swap preparation is intended |
| LIQUIDITY_PREPARATION_ENABLED | `true` only when testnet deposits/withdrawals are intended |
| METRICS_TOKEN | Dedicated scrape secret; blank disables `/metrics`. See [monitoring setup](monitoring.md). |
| TRUST_PROXY_CIDRS | Only verified ingress peer IPs/CIDRs; see below |

## Proxy and readiness checks

Do not guess Railway proxy CIDRs or set trust-all. With TRUST_PROXY_CIDRS empty, forwarded headers are ignored and users behind the same proxy can share an IP limit. Before public launch, establish the ingress peer ranges/header-overwrite behavior for the actual service (with Railway support if needed), configure only those peers, then verify that separate clients get separate limits and spoofed forwarding headers cannot bypass them. This remains a deployment gate; this repository does not claim the live proxy configuration has been verified.

The config uses `/health/ready` with a 120-second deployment window. It gives the old deployment 20 seconds of overlap and a 20-second SIGTERM-to-SIGKILL drain window, longer than the API's 15-second shutdown deadline. Railway's readiness probe gates deployment; it is not continuous post-deployment monitoring. Enable the included [metrics and alert rules](monitoring.md), and set up independent uptime monitoring. Notification delivery remains deferred. Docker's liveness probe is also present for hosts that execute image HEALTHCHECK instructions.

## Image and CI verification

The Dockerfile pins the official Node base image by digest, installs from the lockfile, runs as `node`, and copies only production dependencies, compiled application code and the health script into the runtime. `.dockerignore` uses an allowlist so local env files, Git metadata, tests and contracts are not sent as build context. Update the base digest through a reviewed dependency update; it is not automatically refreshed for security fixes.

The GitHub workflow is at the repository root: `.github/workflows/backend.yml`. It uses pinned action commits, a pinned Foundry version and a disposable Redis service. It runs API/Redis tests, deployment-tool tests, alert-rule tests, compilation, Solidity tests, dependency auditing, a Docker build and a smoke test. It has read-only repository permissions and no Railway credentials or deployment steps. Hosted success and branch protection still need to be confirmed after pushing.

The container smoke test runs on Linux against local fixtures only:

```sh
# Run from the backend directory; Dockerfile and build context are at the repository root.
docker build -t cardinal-testnet ..
TEST_REDIS_URL=redis://127.0.0.1:16379 node scripts/test-container.mjs cardinal-testnet
```

It verifies a non-root process, read-only filesystem operation, exclusion of local secrets/test sources, startup/readiness with private Redis, the image health script and graceful SIGTERM. It does not contact QMS or submit transactions. Test prefixes expire automatically; no database flush is performed.

## Sources

- [Railway monorepo root and config paths](https://docs.railway.com/deployments/monorepo)
- [Railway configuration schema and deployment settings](https://docs.railway.com/config-as-code/reference)
- [Redis service variables](https://docs.railway.com/databases/redis)
- [Private networking](https://docs.railway.com/networking/private-networking)
- [Deployment health checks and their monitoring limits](https://docs.railway.com/deployments/healthchecks)
- [Wait for CI](https://docs.railway.com/deployments/github-autodeploys)
