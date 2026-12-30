# Cadinal Exchange

Development foundation for a QMS DEX and exchange-by-exchange swap aggregator. TypeScript/Node.js API; planned Next.js frontend and Solidity/Foundry contracts.

This is not a functioning exchange or a mainnet-ready release. A read-only QWAP quote adapter (direct and via WQMS) is available, disabled by default. Unsigned testnet swap preparation is available behind a separate flag. Cadinal pools exist only in the local fork harness; signing/broadcast endpoints do not exist. Unavailable or invalid sources fail closed.

## Run locally

Use Node.js 22 and npm. From the repository root, run `cd backend`, then `npm ci` and `npm run dev`. All npm commands below run from `backend/`. The local environment file lives at `qms/.env`; npm scripts load `../.env`. For a new checkout, copy `backend/.env.example` to `.env` from the repository root, without overwriting an existing file. The API defaults to 127.0.0.1:3001; HOST accepts an explicit bind IP. Set PORT through the process environment or `.env` to change it. `npm run dev` and `npm start` load `.env` when present; existing process environment variables take precedence. Never provide private keys.

`npm run check` runs strict type checking, security-boundary tests and compilation. `npm start` runs the compiled API after a build. `npm run audit:dependencies` checks dependency advisories using the npm registry; it is not a code audit.

Example quote request:

```sh
curl -X POST http://127.0.0.1:3001/v1/quotes \
  -H 'Content-Type: application/json' \
  -d '{"chainId":19480,"tokenIn":"0x1111111111111111111111111111111111111111","tokenOut":"0x2222222222222222222222222222222222222222","amountIn":"1000000","slippageBps":50}'
```

These addresses are examples, not verified tokens. Expected result: 503 NO_VERIFIED_LIQUIDITY_ADAPTERS. `/health/live` returns 200; `/health/ready` reports cached background dependency checks, independently of quote traffic.

## Design and security

- [Architecture and implementation milestones](backend/docs/architecture.md)
- [Threat model and actual mitigation status](backend/docs/threat-model.md)
- [Mainnet release gates](backend/docs/mainnet-release.md)

Current controls include bounded bodies, non-coercing validation, testnet chain restriction, uint256 amount limits, rate limiting, security headers and sanitized errors. Redis-backed quotes, transaction observations, distributed request limits and shared RPC concurrency/rate budgets are available. Production ingress, monitoring, hosted CI, frontend security, mainnet execution review and contract audits still require deployment work. API and Solidity tests are included in version control; branch protection must be configured in the hosting service.

## Live testnet quotes

Run `QWAP_QUOTES_ENABLED=true npm run dev` to enable read-only QWAP quotes. Retrieve supported tokens with `GET /v1/tokens`. Native QMS and arbitrary token addresses are not supported. See [QWAP integration and verification evidence](backend/docs/qwap-integration.md) for a valid request, limitations, and the opt-in live smoke check. Quotes never include executable transactions.

## Unsigned testnet preparation

See [transaction preparation](backend/docs/transaction-preparation.md) for the quote-ID workflow, allowance handling, simulation checks, and limitations. Enable explicitly with `QWAP_QUOTES_ENABLED=true SWAP_PREPARATION_ENABLED=true npm run dev`. A successful response requires sufficient test-token balance and allowance. No backend operation signs or sends a transaction.

## Real-contract integration tests

`npm run test:fork` runs the approval, preparation, simulation and swap flow on a localhost-only Anvil fork. Start the fork as described in [fork testing](backend/docs/fork-testing.md). These tests never submit transactions to public QMS and restore the local snapshot afterward.

## Transaction tracking

`GET /v1/transactions/<hash>` reports pending, confirming, confirmed, reverted, reorged or not-found status on QMS testnet. Three confirmations are an application threshold, not finality. Replacement detection is not implemented. See [status semantics and limits](backend/docs/transaction-status.md).

## Cadinal pool prototype

The candidate AMM uses pinned, unmodified Uniswap V2 artifacts. `npm run test:contracts` runs local Foundry unit, fuzz and stateful invariant tests. See [contract setup](backend/contracts/README.md) and [AMM decision/provenance](backend/docs/cadinal-amm.md). No Cadinal pools are deployed publicly or included in live quotes yet.

## Exchange comparison

Quotes now carry separate IDs per venue and are ranked by output before gas. Selected-venue preparation preserves its router and approval spender. Public QMS currently exposes QWAP only; `npm run test:cadinal-fork` exercises separate Cadinal pools alongside QWAP locally. See [comparison behavior and limits](backend/docs/exchange-comparison.md).

## Pool and LP positions

Read a registered pool and optional wallet LP position with `GET /v1/pools/:venue?tokenA=<address>&tokenB=<address>&wallet=<address>`. QWAP reads use the quote enable flag. See [pool position semantics and limits](backend/docs/pool-positions.md).

## Unsigned liquidity withdrawals

`POST /v1/liquidity/remove/prepare` verifies owned LP shares, requests exact allowance when needed, and simulates a withdrawal before returning unsigned calldata. Enable separately with `LIQUIDITY_PREPARATION_ENABLED=true` alongside the quote flag. See [withdrawal preparation](backend/docs/liquidity-removal.md). Deposits into existing pools are also supported; see [deposit preparation](backend/docs/liquidity-addition.md).

## Frontend capability discovery

`GET /v1/capabilities` reports enabled operations, registered venue IDs and testnet execution restrictions without contacting RPC. Configuration is separate from live readiness. See [capability discovery](backend/docs/capabilities.md).

## Wallet balances

`GET /v1/wallets/:wallet/:venue?token=<address>` returns a registered token balance and allowance for that venue's router at one verified block. Enabled with the quote flag. See [wallet balances](backend/docs/wallet-balances.md).

## Cadinal swap fees

An experimental [swap executor](backend/docs/swap-executor.md) now supports an explicit input-token fee for registered V2 routes. Quotes and unsigned preparation account for the fee and executor spender. The local fork uses 0.10% for QWAP; the public server still uses direct QWAP execution with no Cadinal fee.

## Server network settings

Set `QMS_RPC_URL` and `QMS_CHAIN_ID` in the ignored `.env`. The example uses the public QMS RPC and chain `19480`; private provider URLs belong only in `.env` or deployment secrets. The server shares the configured RPC across all readers and checks its chain before listening. Other chain IDs are rejected because contract registries remain testnet-specific. When unset, settings default to the existing public testnet configuration. Deployment planning scripts also honor QMS_RPC_URL when provided in their process environment.

Set `CORS_ORIGIN` to the exact frontend origin, for example `https://app.example.com` or `http://localhost:3000` (no trailing slash or path). Blank or unset disables cross-origin browser access. Only GET/POST and the Content-Type request header are allowed; cookie credentials are disabled. CORS does not authenticate requests or restrict non-browser clients.

`QMS_EXPLORER_URL` configures the public HTTPS explorer base URL (default `https://testnet.qmsscan.io`). It is read by the shared network configuration and exposed as `QWAP.explorerUrl`; trailing slashes are removed. `/v1/capabilities` returns this base as `explorerUrl`; `/v1/tokens` includes a token `explorerUrl`, and `/v1/transactions/:hash` includes a transaction `explorerUrl`. These links use the environment value captured at startup. `npm run dev` and `npm start` load `.env`; Railway supplies the same variable through service settings. Restart the API after changing it.

## Production-grade testnet deployment

See [deployment operations](backend/docs/operations.md) for Redis requirements, trusted proxies, health checks, shutdown, integration tests and remaining launch work.

## Railway deployment

Use the [Railway setup guide](backend/docs/railway.md). The repository includes a non-root production Dockerfile, Railway deployment/readiness configuration and a GitHub Actions workflow with Redis, API, contract and container checks. Actual service variables, proxy trust, monitoring and branch protection must be configured in the hosting accounts.

Monitoring includes a protected Prometheus endpoint and tested alert rules. See [monitoring setup and incident response](backend/docs/monitoring.md); collector deployment and notification delivery remain pending.

## Docker Compose

From the `qms` repository root, use `docker compose up --build -d`. A root `.env` is required; for a fresh checkout copy `backend/.env.example` to `.env` without overwriting existing configuration.

Compose runs the API in production mode with a private Redis service and persistent named volume. It overrides HOST, the internal PORT and REDIS_URL for container networking. The root `.env` PORT selects the host port (default 3001); the API is exposed only on localhost. Redis has no published host port. The API needs a reachable QMS testnet RPC; a localhost RPC URL inside the container points to the container itself.

```sh
docker compose up --build -d
docker compose ps
docker compose logs --tail=100 api
curl -i http://localhost:3001/health/ready
docker compose down
```

The API inherits the image liveness health check. Check `/health/ready` separately for RPC/Redis readiness. `docker compose down` retains Redis data; `down -v` deletes it. Redis uses append-only persistence and a no-eviction policy so budget keys are not evicted under memory pressure. Monitor Redis memory and disk usage. This Compose setup is for a single host; Railway continues to use its Dockerfile and managed service variables. No monitoring collector or alert delivery is started by Compose.

### Trade analytics

On Railway, add PostgreSQL and reference its private DATABASE_URL in the API service. Redeploy the API. For Compose, set POSTGRES_PASSWORD to a random URL-safe password in the root .env and set DATABASE_URL to postgres://cadinal:<password>@postgres:5432/cadinal using that password. Start with docker compose --profile analytics up -d --build. Keep database credentials on the backend.

The API creates its analytics tables and resumes a confirmed QMS testnet backfill from block 78,942, the first block with the current Cadinal factory. Each log request covers at most 100 blocks. The scan uses separate checkpoints for each deployment and start block. Deploying the API starts the backfill automatically without clearing the database. GET /v1/analytics/trades reports indexing until caught up. The totals cover direct Cadinal router transactions with a Cadinal pair swap and verified QWAP executor events when configured. Direct QWAP swaps count only when they match a saved Cadinal preparation by wallet, router, calldata and native value. Preparations are retained for at least 30 days. With analytics enabled, the API retries a failed direct QWAP capture once and returns a preparation error if the record still cannot be saved. Unmatched QWAP trades are excluded. Total Traders counts distinct wallets within that coverage.

The pool index backfills Cadinal Mint, Burn and router Swap events using its own checkpoint. Existing trade history stays in place. User totals, first activity and daily active wallets include transaction senders who added or removed liquidity. Trader and asset metrics use swaps only. Transactions count distinct hashes across both sources. During a pool backfill, the transactions endpoint sets `liquidityPending` so the dashboard can use swap volume while withholding incomplete transaction counts. A delayed response includes the time of the last completed check. A first scan or invalidated checkpoint returns `indexing`.

Deposits and withdrawals are gross totals per listed token. The dashboard requests `/v1/analytics/fees?kind=pool` for estimated Cadinal pool fees, calculated on each hop's input. The default fees endpoint still reports executor routing fees. USD volume uses the stablecoin leg when available, then historical pool prices for the input, output or intermediate asset. Failed RPC reads are retried against the original block. Unpriced swaps count toward activity and are excluded from USD totals.

Run `npm run test:analytics` in `backend/` with `TEST_DATABASE_URL` pointing to a dedicated PostgreSQL test database.
