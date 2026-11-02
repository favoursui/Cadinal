// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {CardinalAmmFixture, Token} from "./CardinalAmm.t.sol";

// Test-only governance addresses, never deployment recommendations.
contract CardinalFeeAccountingTest is CardinalAmmFixture {
    address constant treasury = address(0xBEEF);
    address constant replacement = address(0xCAFE);

    function enableFees() internal {
        factory.setFeeTo(treasury);
        // V2 establishes its growth baseline on the next liquidity action.
        addSmall();
        require(pair.kLast() > 0 && pair.balanceOf(treasury) == 0, "BASELINE");
    }

    function addSmall() internal {
        router.addLiquidity(address(a), address(b), 1e21, 1e9, 0, 0, address(this), block.timestamp);
    }

    function trade(uint256 amount, bool reverse) internal {
        address[] memory path = new address[](2);
        path[0] = reverse ? address(b) : address(a);
        path[1] = reverse ? address(a) : address(b);
        uint256 out = router.getAmountsOut(amount, path)[1];
        router.swapExactTokensForTokens(amount, out, path, address(this), block.timestamp);
    }

    // Binary search independent of the upstream Babylonian sqrt implementation.
    function sqrt(uint256 value) internal pure returns (uint256) {
        uint256 low;
        uint256 high = value < type(uint128).max ? value + 1 : uint256(1) << 128;
        while (high - low > 1) {
            uint256 mid = low + (high - low) / 2;
            if (mid <= value / mid) low = mid;
            else high = mid;
        }
        return low;
    }

    function pendingFeeShares() internal view returns (uint256) {
        (uint112 r0, uint112 r1,) = pair.getReserves();
        uint256 root = sqrt(uint256(r0) * r1);
        uint256 previous = sqrt(pair.kLast());
        return root > previous ? pair.totalSupply() * (root - previous) / (5 * root + previous) : 0;
    }

    function testAuthorityTransferRevokesPreviousAuthority() public {
        factory.setFeeToSetter(replacement);
        require(factory.feeToSetter() == replacement, "AUTHORITY_TRANSFER");
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.setFeeTo(treasury);
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.setFeeToSetter(address(this));
        vm.prank(replacement);
        factory.setFeeTo(treasury);
        require(factory.feeTo() == treasury, "NEW_AUTHORITY");
    }

    function testFuzzFeeMintingAndBurnDilution(uint64 raw, bool reverse, bool burn) public {
        enableFees();
        uint256 amount = uint256(raw) % 1e10 + 1e8;
        if (!reverse) amount *= 1e12;
        uint256 baseline = pair.kLast();
        trade(amount, reverse);
        require(pair.kLast() == baseline && pair.balanceOf(treasury) == 0, "NO_FEE_MINT_ON_SWAP");
        uint256 fee = pendingFeeShares();
        require(fee > 0, "FEE_FIXTURE_TOO_SMALL");
        uint256 supply = pair.totalSupply();
        if (burn) {
            uint256 liquidity = pair.balanceOf(address(this)) / 10;
            (uint112 r0, uint112 r1,) = pair.getReserves();
            uint256 before0 = Token(pair.token0()).balanceOf(address(this));
            uint256 before1 = Token(pair.token1()).balanceOf(address(this));
            pair.approve(address(router), liquidity);
            router.removeLiquidity(address(a), address(b), liquidity, 0, 0, address(this), block.timestamp);
            require(Token(pair.token0()).balanceOf(address(this)) - before0 == liquidity * r0 / (supply + fee), "DILUTED_REDEMPTION0");
            require(Token(pair.token1()).balanceOf(address(this)) - before1 == liquidity * r1 / (supply + fee), "DILUTED_REDEMPTION1");
            require(pair.totalSupply() == supply + fee - liquidity, "BURN_SUPPLY");
        } else {
            uint256 beforeLp = pair.balanceOf(address(this));
            addSmall();
            require(pair.totalSupply() == supply + fee + pair.balanceOf(address(this)) - beforeLp, "MINT_SUPPLY");
        }
        require(pair.balanceOf(treasury) == fee, "EXACT_FEE_SHARES");
        (uint112 n0, uint112 n1,) = pair.getReserves();
        require(pair.kLast() == uint256(n0) * n1, "UPDATED_BASELINE");
        require(pair.balanceOf(address(0)) == 1000, "LOCKED_MINIMUM");
    }

    function testDisableFeesResetsBaselineWithoutMintingAndReenableDoesNotBackcharge() public {
        enableFees();
        trade(1e22, false);
        require(pendingFeeShares() > 0, "PENDING_FEES");
        factory.setFeeTo(address(0));
        addSmall();
        require(pair.kLast() == 0 && pair.balanceOf(treasury) == 0, "DISABLED_FEE_RESET");
        trade(1e22, false);
        factory.setFeeTo(treasury);
        addSmall();
        require(pair.balanceOf(treasury) == 0 && pair.kLast() > 0, "NO_RETROACTIVE_FEES");
        trade(1e22, false);
        uint256 fee = pendingFeeShares();
        addSmall();
        require(fee > 0 && pair.balanceOf(treasury) == fee, "NEW_GROWTH_ONLY");
    }

    function testRecipientChangeRedirectsAccruedFeesAndTreasuryCanWithdraw() public {
        enableFees();
        trade(1e22, false);
        uint256 fee = pendingFeeShares();
        factory.setFeeTo(replacement);
        addSmall();
        require(pair.balanceOf(treasury) == 0 && pair.balanceOf(replacement) == fee, "RECIPIENT_AT_MINT_TIME");
        vm.prank(replacement);
        pair.approve(address(router), fee);
        vm.prank(replacement);
        router.removeLiquidity(address(a), address(b), fee, 0, 0, replacement, block.timestamp);
        require(a.balanceOf(replacement) > 0 && b.balanceOf(replacement) > 0, "TREASURY_EXIT");
        require(pair.balanceOf(replacement) == 0 && pair.balanceOf(address(0)) == 1000, "FEE_SHARES_BURNED");
    }

    function testFeeToggleWithoutLiquidityActionKeepsAccrualBaseline() public {
        enableFees();
        trade(1e22, false);
        uint256 baseline = pair.kLast();
        factory.setFeeTo(address(0));
        trade(1e22, false);
        require(pair.kLast() == baseline, "TOGGLE_DOES_NOT_RESET_PAIR");
        factory.setFeeTo(treasury);
        uint256 fee = pendingFeeShares();
        addSmall();
        require(fee > 0 && pair.balanceOf(treasury) == fee, "ACCRUAL_SURVIVES_TOGGLE");
    }

    function testLiquidityChangesWithoutSwapGrowthDoNotMintProtocolFees() public {
        enableFees();
        addSmall();
        uint256 liquidity = pair.balanceOf(address(this)) / 10;
        pair.approve(address(router), liquidity);
        router.removeLiquidity(address(a), address(b), liquidity, 0, 0, address(this), block.timestamp);
        require(pair.balanceOf(treasury) == 0, "NO_FEES_ON_PRINCIPAL");
    }
}
