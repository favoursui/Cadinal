# Cadinal public testnet deployment preparation

Status: the AMM unsigned planner and local browser-wallet deployment page are implemented. The public deployer and three proposed multisig owners are recorded in [the Safe configuration](deployment/safe-owners.qms-testnet.json); the Safe has completed its two-owner control test; preserve the downloaded verification evidence. Follow [Safe testnet deployment](safe-testnet-deployment.md) first. The AMM factory and router still require wallet-approved deployment. The AMM planner rejects mainnet and contains no signing or broadcasting code. The separate localhost Safe tool asks the browser wallet to sign each user-approved transaction.

## Tower research and decision boundary

Reviewed Tower's official documentation on 2026-10-30:

- https://docs.tower.exchange/developer-console/api-reference/build-swap-tx documents unsigned approval/swap transactions through a TowerSwapExecutor.
- https://docs.tower.exchange/fundamentals/security states client-side wallet signing, manual code review, and third-party audits planned before mainnet. This is their published statement, not independently verified audit evidence.
- https://docs.tower.exchange/developer-console/api-reference/list-dex-routers describes an authenticated venue catalog. Its example contains conspicuous placeholder-style factory/quoter addresses; examples are not deployment provenance.

The reviewed pages do not establish Tower's actual factory fee authority, multisig owners/threshold, upgrade admin, or verified deployment procedure. Do not copy sample addresses into Cadinal's registry or infer that Tower has a particular multisig configuration. Cadinal currently uses direct selected-venue routers, whereas Tower documents an executor; adding an executor requires separate design and security review.

Our proposed fee-authority policy is a separate reviewed multisig, with protocol fees initially disabled. This is a Cadinal recommendation, not an assertion about Tower. Three public owners and a threshold of two have now been selected; the Safe deployment and two participating owners have been verified by the control-test tool; independent key custody remains a separate review. A deployed contract having code does not prove it is a safe multisig. Verify its implementation, owners, threshold, modules/guards, signer custody and chain deployment separately before release.

## Prepare a reviewable plan

Create a JSON configuration containing exactly `chainId` (19480), `deployer` (public EOA address), `feeAuthority` (separate public multisig address), and `nonce` (decimal string). No private keys, seed phrases or RPC overrides are accepted. The nonce must be safe for the RPC library's number representation and leave room for two sequential transactions.

```sh
npm run deployment:plan -- --config /path/to/public-config.json --out /path/to/new-plan.json
```

The command verifies the pinned upstream package versions/licenses and three creation-code hashes, then checks the fixed QMS testnet RPC chain ID and recent block. It verifies wrapped-native runtime identity, requires code at the nominated authority, rejects code at the deployer (only ordinary EOA CREATE supported), checks the configured nonce against both snapshot and pending nonce, rejects existing code at the predicted contract addresses, checks a nonzero gas balance, and rechecks the snapshot hash.

The result contains exact factory and router constructor calldata, predicted CREATE addresses, sequential nonces, authority, wrapped-native address, pinned creation-code hashes and block evidence. It refuses to overwrite an existing plan. Plans use the supplied public deployer and verified Safe addresses. `npm run test:deployment` validates deterministic planning and rejection of invalid configuration/artifact changes using clearly synthetic addresses locally.

This is a preflight, not deployment authorization or a complete funding check. Gas estimation/fees, signer review, multisig semantics, reproducible source verification, GPL release obligations and final wrapped-native behavior review remain outstanding. Runtime checks attest to one RPC snapshot; obtain independent evidence before broadcast. Any intervening deployer transaction changes predicted addresses. Regenerate and review the plan if nonce/network state changes. Submit factory first, verify its successful deployment and runtime/state, then submit the router at the planned next nonce. Do not submit the router after a failed factory deployment.

## Required post-deployment evidence

Before enabling Cadinal publicly, record receipts, actual deployed addresses, runtime hashes and independently verified source/compiler settings. Check factory feeToSetter equals the chosen authority, feeTo remains zero, allPairsLength starts at zero, router factory points to this factory, and router WETH getter equals verified WQMS. Prove factory/pair init-code compatibility and standard-token add/swap/remove behavior on testnet. Review initial pool tokens, liquidity and price separately; the planner creates no pools or liquidity.

Register addresses only after evidence is complete. Local-fork fixture addresses must not be promoted. Public testnet completion does not satisfy the separate mainnet release gates.

## Read-only post-deployment verification

After separately reviewed public testnet deployment, run:

```sh
npm run deployment:verify -- --plan /path/to/plan.json --factory-tx 0xFACTORY_TRANSACTION_HASH --router-tx 0xROUTER_TRANSACTION_HASH --out /path/to/new-evidence.json
```

The verifier reconstructs the entire core plan from pinned creation artifacts and the configured deployer/authority/nonce, rejecting modifications to calldata, predicted addresses, wrapped-native configuration or plan constraints. It checks both successful contract-creation transactions against the exact sender, nonce, zero value and constructor data. Each receipt must be canonical, have at least three confirmations at a fresh snapshot, and report the predicted address. The router transaction must follow factory creation.

At that snapshot, it compares each deployed runtime with the output of a read-only constructor simulation using the pinned creation data. The reviewed factory and Router02 constructors do not call external contracts; the latter embeds the factory and wrapped-native addresses in its runtime. This avoids treating every constructor-patched router as one universal runtime hash. The verifier records the resulting runtime hashes, verifies factory fee authority/zero fee recipient/zero initial pairs and router linkage, checks wrapped-native identity and authority code presence, then rechecks both receipt block hashes and the snapshot hash.

This is an initial, **pre-liquidity** verification step: any existing pool causes it to fail. It writes evidence with exclusive creation and never updates the API registry. Three confirmations are an application threshold, not finality. Runtime matching is not source reproduction, explorer verification, multisig-owner review, audit or mainnet approval; the output explicitly leaves those gates incomplete. State changes after verification require further review. Use an independently trusted RPC/source review before promoting a deployment.

### Local verification test

```sh
anvil --host 127.0.0.1 --port 18546 --chain-id 19480 --silent
npm run test:deployment-local
```

This integration test requires a localhost Anvil instance, uses unlocked local accounts without private keys, and restores its snapshot. It deploys a one-byte dummy STOP contract as both authority and wrapped-address fixture, followed by the exact pinned factory/router. The dummy is neither a multisig nor a wrapped token and must never be used as a public configuration. The test verifies actual creation transactions, runtime constructor comparison and initial state. It passed locally; no public deployment has occurred. Stop Anvil afterward.

`npm run check` includes the offline planner/verifier regression suites, covering tampered plans, wrong network, confirmation depth, missing or mismatched code, wrong transaction data, reverted creation, incorrect admin/linkage, existing pairs and reorgs. The current checks passed 75 backend tests and seven deployment-tool tests, plus type checking and compilation.

## Deploy through the local browser wallet page

With the reviewed AMM plan, original Safe plan, and successful control-test evidence:

```sh
npm run deployment:serve -- --plan contracts/artifacts/cadinal-amm-plan.json --safe-plan contracts/artifacts/cadinal-safe-plan.json --control-evidence /home/favour/Downloads/cadinal-safe-control-verification.json
```

Open `http://127.0.0.1:18742`. Connect the original funded deployer on QMS Testnet. Deploy the factory first and wait for its receipt, runtime, initial state, and three confirmations to verify. Then deploy the router. Click **Verify factory and router** and download `cadinal-amm-verification.json` before creating any pool.

The server only prepares unsigned transactions and reads chain state. Each preflight reconstructs the pinned plan, revalidates the Safe control transaction and current Safe configuration, checks nonce/balance/wrapped-native identity, simulates creation and estimates gas. Prepared transactions expire after 30 seconds before the wallet prompt. Wallet confirmation delays may still require a fresh attempt if the transaction is rejected; recover any uncertain submission by hash instead of resending. Browser reloads preserve submitted hashes and uncertain state. No private keys are requested.

Avoid unrelated deployer transactions between these two creations: they change the predicted addresses. A failed creation consumes a nonce and requires a newly reviewed recovery plan. No registry update, source verification, liquidity deposit, or protocol-fee activation is performed by this page. The factory's fee authority is assigned to the Safe by its constructor, while the initial protocol-fee recipient remains zero.

## Public Cadinal deployment status

Factory and router passed on-chain verification and both are fully source-verified on QMS Explorer. See `docs/evidence/cadinal-amm-testnet.json` and `docs/evidence/cadinal-amm-source-verification.json`. The original deployment evidence retains the limitations recorded at its creation; the separate source evidence records the later verification.

Reproduce the exact creation bytecode and regenerate explorer Standard JSON inputs:

```sh
npm run deployment:sources -- --plan contracts/artifacts/cadinal-amm-plan.json
```

This downloads checksum-verified Solidity compilers from the official solc-bin repository, verifies package sources where metadata is present, and requires exact pinned creation-bytecode hashes for both contracts. Artifacts and license copies are written under ignored `contracts/artifacts/source-verification/`. It does not submit to the explorer automatically. Factory: Solidity 0.5.16; router: 0.6.6; optimizer enabled, 999999 runs, Istanbul EVM.

Set `CADINAL_QUOTES_ENABLED=true` and restart the API to select the pinned public Cadinal adapter independently of QWAP. Swap and existing-pool deposit/withdrawal preparation still have their own flags. No addresses may be supplied through environment overrides. The selected initial pool is native QMS/USDC (internally WQMS/USDC), with proposed deposits of 20 QMS and 10 USDC. No seed transaction has been prepared or broadcast yet. The deployer needs those balances plus native gas before signing. The ordinary liquidity endpoint intentionally cannot initialize a pool.

## First QMS/USDC pool wallet tool

```sh
npm run pool:serve
```

Open `http://127.0.0.1:18743`. The fixed initial deposit is 20 native QMS and 10 USDC, with LP tokens sent to `0x3838043759e7036AfcAd3bA45Ad8b543dE6BbE51`. The wallet needs additional QMS for gas. Connect that wallet, approve exactly 10 USDC, wait for confirmation, and confirm the pool deposit. Existing sufficient allowance skips the approval. No private keys, address overrides, automatic signing or server broadcasts are supported.

The router wraps QMS, creates the WQMS/USDC pair, and adds liquidity in one transaction. Preparation rejects existing pools, insufficient balances/allowance, pending wallet transactions, wrong chain, stale blocks and runtime/linkage mismatches. Simulation must return the full requested token amounts and positive LP output. Both token minimums equal the full selected amounts. The on-chain deadline is two minutes; preparation expires after 15 seconds before the wallet prompt. LP output is an estimate, not an enforced minimum. Initial minimum liquidity is permanently locked by the standard V2 pair.

Recover any uncertain transaction using its hash; never repeat an uncertain deposit blindly. After three confirmations, verification checks exact calldata/value, the factory's PairCreated event, pair runtime/linkage, exact Mint amounts and LP transfer to the selected wallet. Download `cadinal-initial-pool-verification.json`. No ordinary API pool initialization capability is enabled by this one-off local tool.

`npm run test:pool-local` spawns a dedicated Anvil fork on 127.0.0.1:18549, refuses an occupied port, and uses fork-only impersonation. It approves and deposits solely on localhost, checks the complete flow, and stops the fork. The public RPC is used only as a read-only fork source; the real wallet never signs during this test.
