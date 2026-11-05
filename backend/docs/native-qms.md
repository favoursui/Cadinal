# Native QMS on testnet

QMS pays gas. WQMS is its ERC-20 wrapper and cannot pay gas. Both use 18 decimals. The API identifies QMS with `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE`; this is a sentinel, never a contract to approve or call. `/v1/tokens` exposes `isNative`.

With `QWAP_QUOTES_ENABLED=true`, native quotes and wallet balance reads are enabled. Pass the sentinel as a quote endpoint or wallet token. Quote paths use WQMS internally while tokenIn/tokenOut retain the requested native asset. Native wallet balances use eth_getBalance; allowance and spender are null.

With `SWAP_PREPARATION_ENABLED=true`, QMS-input swaps prepare the pinned QWAP router's payable swapExactETHForTokens with value equal to amountIn and no token approval. Token-to-QMS swaps use swapExactTokensForETH, value zero, and require the input token's allowance. Both use the normal quote ID and `/v1/transactions/prepare` flow. Native fee-executor routes and native liquidity deposits/withdrawals are unsupported.

## Wrap and unwrap

QMS/WQMS conversions bypass swap quotes. POST `/v1/native/prepare`:

```json
{"chainId":19480,"operation":"wrap","amount":"1000000000000000000","wallet":"<connected public wallet address>"}
```

Use operation `unwrap` for the reverse direction. Amounts are positive base-unit integer strings. The API prepares WQMS deposit() with native value, or withdraw(amount) with zero value. Output is 1:1, with no swap fee, slippage, or approval. Network gas still applies.

Preparation verifies chain and pinned wrapper runtime, balances, simulation, gas estimation, block freshness and canonical block hash. It returns an unsigned transaction only. The client must reject preparations after expiresAt (15 seconds); the wrapper contract has no on-chain deadline, explicitly reported as onchainDeadline:false.

Native preparations require sufficient QMS for transaction value plus the buffered gas limit multiplied by twice the observed gas price. The response includes gasPrice and nativeGas.reserve. Unwrap and token-to-QMS swaps still need QMS upfront; their proceeds cannot fund that transaction's gas. This estimate is not a reservation or an automatic MAX calculation. Recheck gas, account, chain, amount and transaction intent immediately before signing.

## Validation and UI scope

The frontend lists QMS separately, defaults to QMS input, and shows a dedicated 1:1 wrap/unwrap view. Wallet connection, live balances and submission remain pending; the UI does not yet execute these backend operations.

Unit/API tests cover native quotes, balances, encoding, gas funding, invalid state and preparation limits. A local Anvil fork harness exercises actual prepared wrap, unwrap, QMS-to-USDC and USDC-to-QMS transactions, including exact ERC-20 approval. It checks localhost Anvil and fork chain identity before signing, and restores a snapshot afterward. No public transaction is broadcast by this harness.

Start an isolated fork in a separate terminal:

```sh
anvil --fork-url https://rpc.testnet.qms.finance --port 18546 --host 127.0.0.1 --chain-id 19480
```

Then run `npm run test:native-fork` from backend. Evidence is written to `/tmp/cardinal-native-fork-evidence.json`. Router ABI provenance is recorded in `evidence/native-router.json`; explorer verification and successful tests do not constitute a security audit.
