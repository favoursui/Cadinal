# CadinalRouter replacement on QMS testnet

The renamed router reuses the existing factory, WQMS and pools. It does not migrate LP positions or alter factory administration. The existing router stays active until the new deployment and source verification are complete.

Sources and GPL notices are in `contracts/cadinal-router/`. The Solidity 0.6.6 build verifies the exact upstream sources, reproduces the pinned original creation bytecode, compares ABIs, and proves that executable creation/runtime bytecode only differs in metadata. Optimizer: 999999 runs; EVM: Istanbul.

```sh
npm run router:build
npm run test:router-local
npm run router:plan -- contracts/artifacts/cadinal-router-plan.json
npm run router:serve -- contracts/artifacts/cadinal-router-plan.json
```

Open http://127.0.0.1:18744 and connect the original funded deployer. Approve one zero-value contract creation. The page verifies sender, nonce, constructor data, receipt, runtime, router linkage and existing factory/pool configuration after three confirmations. Download `cadinal-router-verification.json`. If submission is uncertain, recover its transaction hash rather than resending. Existing plans are never overwritten. An intervening deployer transaction invalidates the prepared CREATE address.

The local fork rehearsal sends only to its dedicated Anvil instance and verifies deployment, a native swap, deposit and withdrawal using the existing public pool state. It does not request private keys or broadcast through the public RPC.

After deployment, submit `contracts/artifacts/cadinal-router/CadinalRouter.standard-input.json` to the explorer using the exact compiler and constructor arguments (existing factory and WQMS). Verify the new runtime and then update both backend and frontend router pins together. The old router approvals do not transfer: users approve the new router as needed. Never change the factory or recreate pools for this rename. Contract name changes do not constitute a new audit or mainnet approval.

## Activated testnet router

This historical router was first activated at `0xFa4eaa0C403E55d70aba03fc9c0066732Aff3d33` with runtime hash `0x178cbadccd90eeb8185aef8caab924eb3d6e1890b22dd03bef7b1c07aa1c2620`. The active replacement is the source-verified branded CadinalFactory/CadinalRouter recorded in `docs/evidence/cadinal-branded-amm-testnet.json`. Historical evidence for the original router is retained. Deploy these backend and frontend revisions together; a client with stale pins must refresh before using the replacement. Existing approvals to `0x7f627910EcD3e89aAb79519C90Cb6CAa96e327c1` remain on-chain and are not migrated or revoked automatically. New approvals must be bounded to the intended amount and target the new router.
