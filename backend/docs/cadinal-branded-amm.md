# Branded Cadinal factory, pools and router

This replacement makes newly deployed contracts appear as `CadinalFactory`, `CadinalPair`, and `CadinalRouter` after explorer source verification. New pool tokens report `Cadinal LP` / `CDNL-LP`. Old pools and historical transactions keep their existing names. WQMS and USDC remain their original assets; external QWAP routes retain their own identity.

The contracts derive from pinned Uniswap V2 sources with GPL attribution retained. No pricing, swap-fee, access-control, or liquidity-accounting formula was changed. LP name/symbol, contract/interface identifiers and error prefixes were renamed. The router's CREATE2 pair hash is generated from the new pair bytecode; using the previous hash would break swaps. The LP permit domain now uses `Cadinal LP`.

## Build and verification

From `qmsbackend/backend`:

```sh
npm run amm:build
npm run test:amm
npm run test:amm-local
```

The local rehearsal uses a private Anvil fork. It checks deployment receipts/runtime/linkage, modified-plan rejection, LP name/symbol/domain, actual CREATE2 pool address, native and ERC20 swaps, expired-deadline rejection, unauthorized fee configuration rejection, and full LP withdrawal. It preserves the existing public pool and sends no public transactions. These checks are not an independent security audit or mainnet approval.

## Deploy with the existing wallet

A prepared unsigned plan is saved at `contracts/artifacts/cadinal-branded-amm-plan.json`. Its deployer is `0x3838043759e7036AfcAd3bA45Ad8b543dE6BbE51`; fee authority is the existing verified 2-of-3 Safe `0xc62CB5254AD70faE291ad5Fc796065E8cFe69aAa`. Protocol fees start disabled (`feeTo = address(0)`).

```sh
npm run amm:serve -- \
  --plan contracts/artifacts/cadinal-branded-amm-plan.json \
  --safe-plan contracts/artifacts/cadinal-safe-plan.json \
  --control-evidence /home/favour/Downloads/cadp/cadinal-safe-control-verification.json
```

Open http://127.0.0.1:18745. Connect the deployer on QMS Testnet. Deploy factory, wait for verification, then deploy router. Each creation requires a separate wallet confirmation. Do not send unrelated deployer transactions between the steps: predicted addresses depend on sequential nonces. The page checks current nonce, funds, wrapped-token bytecode, Safe control evidence, exact transaction input, and canonical receipts. If submission is uncertain, recover its transaction hash instead of resending.

Click **Verify factory and router**, then download `cadinal-branded-amm-verification.json`. The page does not activate the API or move liquidity.

To regenerate a stale plan, create a new public config containing `chainId: 19480`, `deployer`, `feeAuthority`, and a current nonce as a decimal string; use a new output filename:

```sh
npm run amm:plan -- --config <public-config.json> --out <new-plan.json>
```

Never overwrite a plan with submitted transactions. Recover and verify those receipts first.

## Explorer source verification

Generated standard JSON inputs are under `contracts/artifacts/cadinal-amm/`:

- `CadinalFactory.standard-input.json`: Solidity **v0.5.16+commit.9c3226ce**, contract `contracts/CadinalFactory.sol:CadinalFactory`.
- `CadinalRouter.standard-input.json`: Solidity **v0.6.6+commit.6c089d02**, contract `contracts/CadinalRouter.sol:CadinalRouter`.
- `CadinalPair.standard-input.json`: Solidity **v0.5.16+commit.9c3226ce**, contract `contracts/CadinalPair.sol:CadinalPair`, once the first pair is created.

Use Solidity standard JSON verification and GPL-3.0 license selection. Optimizer (999999 runs), Istanbul EVM, complete source dependencies and the correct new pair hash are already in the files. Factory constructor takes the Safe address; router constructor takes the new factory and existing WQMS address. Pair has no constructor arguments. `CadinalERC20` is inherited by pairs and is not deployed separately.

## Liquidity migration and activation

Keep the current registry/router active until replacement deployment and source verification succeed. The current pool has traded since its initial 20 QMS / 10 USDC seed: fetch its current reserves and LP balance before preparing any withdrawal.

Withdraw the existing LP through a router pointing to the old factory, then explicitly approve/deposit into the new router. Review actual recovered amounts and the new starting price. Never transfer tokens directly to a router or pool to migrate. Deposits/withdrawals require wallet approvals and are separate from contract deployment.

Only after the new pool has verified reserves and LP ownership should both backend and frontend factory/router/runtime pins switch together. Preserve access to old positions for any LP holders who have not migrated. Recheck native swap, ERC20 swap, LP deposit and LP withdrawal against the activated addresses. Old approvals do not authorize the new router.
