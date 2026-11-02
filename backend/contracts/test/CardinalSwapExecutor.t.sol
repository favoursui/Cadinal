// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;
import {CardinalAmmFixture, Token, TestToken} from "./CardinalAmm.t.sol";
import {CardinalSwapExecutor} from "../src/CardinalSwapExecutor.sol";

contract CardinalSwapExecutorTest is CardinalAmmFixture {
    CardinalSwapExecutor executor;
    address constant treasury = address(0xBEEF);
    function setUp() public override {
        super.setUp();
        executor = makeExecutor(address(router), 10);
    }
    function makeExecutor(address target, uint16 bps) internal returns (CardinalSwapExecutor) {
        address[] memory routers = new address[](1); routers[0] = target;
        address[] memory tokens = new address[](2); tokens[0] = address(a); tokens[1] = address(b);
        return new CardinalSwapExecutor(treasury, bps, routers, tokens);
    }
    function path() internal view returns (address[] memory route) {
        route = new address[](2); route[0] = address(a); route[1] = address(b);
    }
    function testFuzzExactFeeOutputAndNoRetainedAllowance(uint96 raw) public {
        uint256 gross = uint256(raw) % 1e22 + 1e18;
        uint256 fee = gross * 10 / 10000;
        uint256 expected = router.getAmountsOut(gross - fee, path())[1];
        uint256 beforeA = a.balanceOf(address(this)); uint256 beforeB = b.balanceOf(address(this));
        a.approve(address(executor), gross);
        uint256[] memory result = executor.swap(address(router), gross, expected, path(), block.timestamp);
        require(beforeA - a.balanceOf(address(this)) == gross, "GROSS_DEBIT");
        require(b.balanceOf(address(this)) - beforeB == expected && result[1] == expected, "NET_OUTPUT");
        require(a.balanceOf(treasury) == fee && result[0] == gross - fee, "EXACT_FEE");
        require(a.balanceOf(address(executor)) == 0 && b.balanceOf(address(executor)) == 0, "NO_RETAINED_FUNDS");
        require(a.allowance(address(executor), address(router)) == 0, "NO_ROUTER_ALLOWANCE");
        require(a.allowance(address(this), address(executor)) == 0, "NO_USER_ALLOWANCE");
    }
    function testSwapFailureRevertsFeeAndAllTokenMovements() public {
        uint256 gross = 1e20; a.approve(address(executor), gross);
        uint256 beforeA = a.balanceOf(address(this));
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        executor.swap(address(router), gross, type(uint256).max, path(), block.timestamp);
        require(a.balanceOf(address(this)) == beforeA && a.balanceOf(treasury) == 0, "ATOMIC_REVERT");
        require(a.balanceOf(address(executor)) == 0 && a.allowance(address(executor), address(router)) == 0, "NO_RESIDUE");
        require(a.allowance(address(this), address(executor)) == gross, "APPROVAL_NOT_CONSUMED");
    }
    function testUnsupportedRouterTokenAndRepeatedPathRejected() public {
        vm.expectRevert(bytes("ROUTER")); executor.swap(address(a), 1e18, 1, path(), block.timestamp);
        address[] memory route = path(); route[1] = address(new TestToken(18));
        vm.expectRevert(bytes("TOKEN")); executor.swap(address(router), 1e18, 1, route, block.timestamp);
        route[1] = address(a);
        vm.expectRevert(bytes("PATH")); executor.swap(address(router), 1e18, 1, route, block.timestamp);
    }
    function testDeadlineZeroMinimumAndZeroInputRejected() public {
        vm.expectRevert(bytes("LIMITS")); executor.swap(address(router), 1e18, 1, path(), block.timestamp - 1);
        vm.expectRevert(bytes("LIMITS")); executor.swap(address(router), 1e18, 0, path(), block.timestamp);
        vm.expectRevert(bytes("LIMITS")); executor.swap(address(router), 0, 1, path(), block.timestamp);
    }
    function testPreexistingDonationsCannotBeSweptBySwap() public {
        a.transfer(address(executor), 123);
        a.approve(address(executor), 1e20);
        executor.swap(address(router), 1e20, 1, path(), block.timestamp);
        require(a.balanceOf(address(executor)) == 123, "DONATION_NOT_SPENDABLE");
    }
    function testFeeCapAndOverflowSafeRounding() public {
        vm.expectRevert(bytes("FEE")); makeExecutor(address(router), 51);
        require(executor.feeFor(999) == 0 && executor.feeFor(1000) == 1, "DUST_ROUNDING");
        uint256 maximum = type(uint256).max;
        require(executor.feeFor(maximum) == maximum / 1000, "NO_FEE_OVERFLOW");
    }
    function testFeeTransferFailureRollsBackCompletedRouterSwap() public {
        FeeTestToken token = new FeeTestToken(treasury, false);
        token.approve(address(router), type(uint256).max);
        router.addLiquidity(address(token), address(b), 1e24, 1e12, 0, 0, address(this), block.timestamp);
        address[] memory routers = new address[](1); routers[0] = address(router);
        address[] memory tokens = new address[](2); tokens[0] = address(token); tokens[1] = address(b);
        CardinalSwapExecutor guarded = new CardinalSwapExecutor(treasury, 10, routers, tokens);
        uint256 beforeInput = token.balanceOf(address(this));
        uint256 beforeOutput = b.balanceOf(address(this));
        address pool = factory.getPair(address(token), address(b));
        uint256 poolInput = token.balanceOf(pool); uint256 poolOutput = b.balanceOf(pool);
        token.approve(address(guarded), 1e20);
        vm.expectRevert(bytes("TOKEN_CALL"));
        guarded.swap(address(router), 1e20, 1, tokens, block.timestamp);
        require(token.balanceOf(address(this)) == beforeInput && b.balanceOf(address(this)) == beforeOutput, "USER_ROLLBACK");
        require(token.balanceOf(pool) == poolInput && b.balanceOf(pool) == poolOutput, "POOL_ROLLBACK");
        require(token.balanceOf(treasury) == 0 && token.balanceOf(address(guarded)) == 0, "FEE_ROLLBACK");
        require(token.allowance(address(guarded), address(router)) == 0, "ALLOWANCE_ROLLBACK");
    }
    function testTransferTaxInputIsRejectedBeforeRouter() public {
        FeeTestToken token = new FeeTestToken(treasury, true);
        address[] memory routers = new address[](1); routers[0] = address(router);
        address[] memory tokens = new address[](2); tokens[0] = address(token); tokens[1] = address(b);
        CardinalSwapExecutor guarded = new CardinalSwapExecutor(treasury, 10, routers, tokens);
        token.approve(address(guarded), 1e20);
        uint256 beforeInput = token.balanceOf(address(this));
        vm.expectRevert(bytes("INPUT_TRANSFER"));
        guarded.swap(address(router), 1e20, 1, tokens, block.timestamp);
        require(token.balanceOf(address(this)) == beforeInput, "TAX_REVERT");
    }
    function testReentrantRouterCannotEnterExecutor() public {
        ReentrantExecutorRouter bad = new ReentrantExecutorRouter();
        CardinalSwapExecutor guarded = makeExecutor(address(bad), 10);
        a.approve(address(guarded), 1e20);
        vm.expectRevert(bytes("REENTRANCY")); guarded.swap(address(bad), 1e20, 1, path(), block.timestamp);
        require(a.balanceOf(treasury) == 0, "REENTRANCY_NO_FEE");
    }
}
contract ReentrantExecutorRouter {
    function swapExactTokensForTokens(uint256 amount, uint256 minimum, address[] calldata route, address, uint256 deadline) external returns (uint256[] memory) {
        return CardinalSwapExecutor(msg.sender).swap(address(this), amount, minimum, route, deadline);
    }
}

// Adversarial fixture only: false fee transfer, or taxed incoming transfer.
contract FeeTestToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address immutable rejected;
    bool immutable taxed;
    constructor(address target, bool tax) { rejected = target; taxed = tax; balanceOf[msg.sender] = 1e30; }
    function approve(address spender, uint256 amount) external returns (bool) { allowance[msg.sender][spender] = amount; return true; }
    function transfer(address to, uint256 amount) external returns (bool) {
        if (to == rejected) return false;
        balanceOf[msg.sender] -= amount; balanceOf[to] += amount; return true;
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (allowance[from][msg.sender] != type(uint256).max) allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount; balanceOf[to] += taxed ? amount - 1 : amount; return true;
    }
}
