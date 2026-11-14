# Pool and LP position reads

`GET /v1/pools/:venue?tokenA=<address>&tokenB=<address>&wallet=<address>` reads one direct V2 pool. Wallet is optional; omitting it returns `position: null`. This is a read-only lookup, not discovery of all pools or a wallet portfolio index.

The public server enables QWAP pool reads with `QWAP_QUOTES_ENABLED=true`. Cadinal pool reads use the verified public testnet registry when `CADINAL_QUOTES_ENABLED=true`. Unknown venues and unsupported tokens return 422; a factory lookup with no pair returns 404. Disabled reads return 503. Caller-supplied routers, factories, RPC URLs and extra parameters are rejected.

The response identifies the venue, router, factory and pool, followed by canonical `token0`/`token1` metadata, `reserve0`, `reserve1`, `totalSupply`, snapshot number/hash and observation time. Input token order does not change canonical reserve order. Amounts and LP supply are decimal base-unit strings. An optional position contains `lpBalance`, `shareBps` (rounded down), and `estimatedAmount0`/`estimatedAmount1`, computed as `balance * reserve / totalSupply` with integer floor division. An empty, zero-supply pool returns zero estimates.

These are **pro-rata reserve estimates, not executable withdrawal quotes**. They exclude pending protocol-fee dilution and differences between reserves and actual token balances (including donations), and can change with later trades. They are neither guaranteed minimums nor USD valuations. They must not be used as transaction minimums or an external price oracle. Unsigned removal preparation is available behind a separate flag; see [withdrawal preparation](liquidity-removal.md). Deposits into existing pools are also available; see [deposit preparation](liquidity-addition.md).

Each request verifies the testnet chain, fresh block timestamp, pinned router/factory/token code hashes and router linkage. The pair must come from the verified factory and report matching factory/tokens. Reserves, LP supply and optional wallet balance are read at the same block; the canonical hash is checked again before returning. LP balance cannot exceed supply. Pair identity relies on the verified immutable factory's pair mapping, as in quote verification.

Pool reads share each adapter's four in-flight slots with quote reads, have a 20-second response deadline, retain capacity until underlying RPC work settles, and do not mark quote readiness successful. The HTTP route limits requests to 20/minute per IP, sets `Cache-Control: no-store`, and sanitizes upstream failures. Request limits are shared when Redis is configured; in-flight work limits remain process-local.

Validation covers exact integer rounding, token ordering, absent/empty pools, invalid supply/balance, identity failures, wrong chain, stale snapshots, reorgs, query restrictions, error sanitization and capacity retained after timeout. The local Cadinal fork harness compares returned LP balances and estimates against direct on-chain reads, then checks zero owned LP after withdrawal. Unit test directories remain ignored by Git under the existing repository policy; the fork harness is outside those directories.

Recorded local verification: QMS fork source block **240493** passed the LP position checks, both venue swaps and complete LP withdrawal. The harness restored its snapshot and the isolated Anvil instance was stopped. `npm run check` passed 49 tests, strict type checking and compilation. No public transaction was broadcast.

## Cadinal-only liquidity catalog

`GET /v1/liquidity/pools?wallet=<address>&cursor=0` enumerates supported ERC-20
pairs from the registered **Cadinal** adapter's reviewed token allowlist. It never
uses QWAP or another exchange as a fallback. The wallet parameter is optional.
The verified public Cadinal adapter is selected with `CADINAL_QUOTES_ENABLED=true`.
With that flag disabled, the API returns `configured: false` with an empty pool list.
This is an unavailable configuration, not evidence that a deployed factory is
empty. Public activation still requires deployment verification and a reviewed
registry entry with pinned router/factory/token runtime hashes; this endpoint
neither deploys contracts nor accepts addresses from the caller.

The response contains `chainId`, `venue: "cadinal"`, `configured`, `pools`,
`failures`, `partial`, `nextCursor`, `checkedPairs`, and `totalPairs`. Each pool
uses the existing snapshot/position response above and adds `poolFeeBps: 30`
for the supported V2 adapter. No USD prices, TVL valuations, volume, APR, or
claimable fee amounts are inferred. Each pool has its own verified block
snapshot; the catalog is not one atomic snapshot across all pools or pages.

One page attempts at most six distinct pairs sequentially. Follow `nextCursor`
until it is null to finish discovery; sum failure counts across all pages.
A missing pair (`NO_DIRECT_POOL`, 404) is omitted normally. A failed lookup is
recorded in `failures` as `{tokenA, tokenB, error}` and sets `partial: true`.
Do not interpret missing positions or an empty partial result as a zero balance.
Token/RPC/identity failures never become invented empty pools.

Catalog requests have a 25-second overall deadline, two in-flight scans per
process and a ten-request/minute HTTP limit (shared with Redis configured).
Timed-out scans stop launching new reads and retain capacity until outstanding
adapter work settles; the underlying adapter also retains its own RPC capacity.
Unsupported parameters, invalid wallets/cursors and zero wallet addresses are
rejected. Raw upstream errors are sanitized. Responses are not cached.
