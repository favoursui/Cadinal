# CadinalRouter

Derived from Uniswap V2 Router02, @uniswap/v2-periphery 1.1.0-beta.0. Original implementation: https://github.com/Uniswap/v2-periphery. Distributed under GPL-3.0-or-later; see LICENSE. Original comments and notices are retained. Supporting sources originate from @uniswap/v2-core and @uniswap/lib as resolved by that package.

The only source change is renaming the main contract declaration from UniswapV2Router02 to CadinalRouter and its source filename. Interfaces, revert messages and trading logic retain their upstream names and behavior. Do not rename dependencies or modify logic without a separate review.

This is a separate Solidity 0.6.6 build, not part of the Solidity 0.8.30 Foundry source tree. The build script verifies sources against the pinned upstream packages, reproduces the original creation bytecode, and checks that both renamed creation and runtime bytecode differ only in the compiler metadata trailer. It emits Standard JSON input for explorer verification.

The new deployment must use the existing Cadinal factory and WQMS. No pools or liquidity migrate. The old router remains valid. ERC-20 and LP approvals are specific to each router, so users may need fresh bounded approvals after activation. Registry activation happens only after deployment and source verification; preparing this build does not switch the app.
