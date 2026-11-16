# Cadinal AMM contracts

Derived from Uniswap V2 core 1.0.1 and periphery 1.1.0-beta.0, licensed GPL-3.0-or-later. See LICENSE. Preserve upstream attribution when distributing this code.

Public contract identifiers and revert prefixes are branded Cadinal. LP metadata is Cadinal LP / CDNL-LP; the EIP-712 permit domain consequently uses Cadinal LP. AMM formulas, 0.30% pool swap fee, access controls, and router ABI retain upstream behavior.

Run `npm run amm:build` from backend. The builder checks every source against a narrowly defined transformation of pinned upstream packages and reproduces original creation hashes before compiling our contracts. The periphery library placeholder is replaced with the freshly compiled CadinalPair creation hash in the exported standard JSON. Do not compile the template library directly or use the old Uniswap pair hash.

Artifacts and complete explorer standard JSON inputs are generated under contracts/artifacts/cadinal-amm/. This is a new factory and pool ecosystem, not an upgrade of existing pools. Existing LP positions require explicit withdrawal and redeposit to migrate. No mainnet approval or independent audit is implied.
