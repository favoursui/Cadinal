# Cadinal fee-authority multisig on QMS testnet

The selected configuration is three owner addresses and a threshold of two, recorded in [safe-owners.qms-testnet.json](deployment/safe-owners.qms-testnet.json). The original wallet is the deployer and one owner. These are public addresses; the files contain no recovery phrases or private keys. Address validation does not prove signing access or independent key custody.

This workflow uses unmodified SafeL2 1.4.1 contracts from `@safe-global/safe-contracts@1.4.1-2`, pinned to archive SHA512 and creation/runtime hashes. The package git revision is `aa14911666deb13cdbbe37c37253a55918525437`; compiler 0.7.6, optimizer disabled. SafeL2 and factory runtime hashes match the official Safe deployment registry. The package includes its LGPL license; the downloaded archive and license remain in ignored `contracts/artifacts/`. This is a custom deployment, not a canonical Safe network registration or a claim of support in the hosted Safe website.

The three transactions are: deploy the locked implementation, deploy the proxy factory, then call `createChainSpecificProxyWithNonce` with a nonempty initializer. The proxy is created and initialized atomically with exactly three owners, threshold two, no setup delegate call, no modules, no guard, no fallback handler, and no setup payment. There is no intermediate uninitialized wallet. The Safe implementation and proxy factory are not the eventual fee-authority address; the initialized Safe proxy is.

## Prepare

From `qmsbackend/backend`, using Node22 and the system `tar` command:

```sh
npm run safe:artifacts
npm run test:safe
npm run safe:plan -- --config docs/deployment/safe-owners.qms-testnet.json --out contracts/artifacts/cadinal-safe-plan.json
```

`safe:artifacts` downloads only the pinned package archive, verifies its integrity, and extracts specific artifacts. It installs no dependencies and runs no package lifecycle scripts. The planner reads the RPC configuration from `qmsbackend/.env`, requires chain19480, verifies the three owner accounts have no deployed/delegated code, and reads a fresh deployer nonce. It checks balance, address collisions, first-step simulation and gas funding. The third transaction cannot be simulated until the two dependencies exist, so the plan explicitly leaves that check incomplete.

An existing plan is never overwritten. If the deployer has already sent unrelated transactions, generate a new plan at a new path and review its changed addresses. Do not regenerate a plan blindly halfway through deployment: recover and verify any existing transactions first. The three deployer transactions require consecutive nonces. Funding sufficiency for all steps is checked per step, not promised from the initial balance.

## Review and sign in your wallet

```sh
npm run safe:serve -- --plan contracts/artifacts/cadinal-safe-plan.json
```

Open `http://127.0.0.1:18741`. Use the funded deployer wallet on QMS Testnet. The page shows all owners, threshold, predicted contracts and each deployment step. Each button runs a fresh preflight and opens a separate wallet confirmation. Review the native gas budget and transaction details in the wallet. The page never requests private keys or seed phrases and does not connect/sign automatically.

The server binds only to127.0.0.1, accepts same-origin verification requests, and has no signing or broadcast capability. Browser signing sends only the reconstructed deployment payload. Keep this tool local; it is not a public website or part of the deployed API. Stop it with Ctrl+C afterward.

Wait for each transaction's successful receipt and three confirmations before the next step. Hashes are displayed and stored under the plan in this browser. Copy them separately. If a wallet response is uncertain or the page was closed, recover the hash from wallet activity using the recovery field. Never resend an uncertain transaction blindly. A reverted transaction consumes its nonce and requires a reviewed recovery plan; the tool intentionally stops.

## Verify before assigning authority

The page's final verification checks all three transactions, canonical receipts, pinned runtimes, singleton pointer, exact owners/threshold, initial Safe nonce zero, empty module list and zero guard/fallback storage. Download its JSON evidence. Alternatively:

```sh
npm run safe:verify -- --plan contracts/artifacts/cadinal-safe-plan.json --singleton-tx 0xIMPLEMENTATION_TX --factory-tx 0xPROXY_FACTORY_TX --safe-tx 0xSAFE_CREATION_TX --out contracts/artifacts/cadinal-safe-evidence.json
```

These are initial-state checks: run them before executing any Safe transaction. Verification does not change Cadinal's API registry, AMM deployment config, fee recipient, or fee authority. Do not treat the predicted address as deployed or use the singleton/factory as fee authority.

Before assigning the Safe authority, complete source verification and establish an ongoing signing/execution workflow on QMS. Prove that the actual owner wallets can sign and execute a harmless two-owner transaction and that one signature is rejected. This deployment page does not provide ongoing Safe transaction management. No hosted Safe UI or transaction-service integration is assumed. Public owner custody and operational signing remain unverified until that real-wallet test is recorded. A local synthetic-wallet rehearsal does not prove access to the supplied owner keys.

After that gate, put the verified Safe proxy address into the AMM planner's `feeAuthority`, obtain a new deployer nonce, and follow [testnet deployment](testnet-deployment.md). Protocol fees remain disabled initially. LP deposits/withdrawals and ordinary swaps do not require multisig approval.

## Local rehearsal

```sh
anvil --host 127.0.0.1 --port 18548 --chain-id 19480 --silent
# Another terminal, from backend:
npm run test:safe-local
```

The rehearsal only connects to this fixed localhost endpoint, verifies Anvil and chain identity, uses synthetic unlocked local accounts, and restores its snapshot. It tests all three deployments, per-step preflight, final verification, rejection of one signature and execution with two signatures. It never accepts a public RPC URL or private key. Stop the Anvil process afterward.

Sources: [Safe tagged contracts](https://github.com/safe-global/safe-smart-account/tree/aa14911666deb13cdbbe37c37253a55918525437), [Safe SDK custom-network configuration](https://docs.safe.global/reference-sdk-protocol-kit/initialization/init), [Safe1.4.1 deployments](https://github.com/safe-global/safe-deployments/tree/main/src/assets/v1.4.1).

## Test the deployed Safe with two real owners

Keep the original deployment evidence. Start the local tool with it:

```sh
npm run safe:serve -- --plan contracts/artifacts/cadinal-safe-plan.json --evidence /home/favour/Downloads/cadinal-safe-verification.json
```

Open `http://127.0.0.1:18741/control`.

1. Connect one configured owner and sign the fixed test message.
2. Switch to a different configured owner, reconnect, and sign the same message. If using separate browser profiles or devices, export and import the signature JSON using the page.
3. Connect the original funded deployer and execute the test. Only this submission costs gas; the two message signatures do not.
4. Wait for verification and download the control verification evidence.

The test sends zero native currency with empty calldata to the original deployer. It changes no owners, thresholds, allowances, or fee settings. The server verifies both signatures, simulates rejection of one signature, and checks the successful on-chain Safe execution with three confirmations. The Safe nonce advances from zero to one: initial deployment verification is expected to stop passing afterward. Recover an uncertain transaction by its hash; do not repeat it blindly.

Successful evidence marks operational signing validated for the two participating owners only. It does not certify independent key custody, third-owner access, audits, or mainnet readiness. Fee authority remains inactive, and this fixed test is not a general Safe transaction manager.
