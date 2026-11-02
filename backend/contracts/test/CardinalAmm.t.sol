// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

// Local test harness only. Production factory/pair/router bytecode comes unchanged
// from the pinned GPL-3.0-or-later upstream packages, not from this contract.
interface Vm {
    function readFile(string calldata) external view returns (string memory);
    function parseJsonBytes(string calldata, string calldata) external pure returns (bytes memory);
    function expectRevert(bytes calldata) external;
    function prank(address) external;
}

interface Token {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

interface Factory {
    function createPair(address, address) external returns (address);
    function getPair(address, address) external view returns (address);
    function feeTo() external view returns (address);
    function feeToSetter() external view returns (address);
    function setFeeTo(address) external;
    function setFeeToSetter(address) external;
}

interface Pair is Token {
    function kLast() external view returns (uint256);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function factory() external view returns (address);
    function totalSupply() external view returns (uint256);
    function getReserves() external view returns (uint112, uint112, uint32);
    function mint(address) external returns (uint256);
    function burn(address) external returns (uint256, uint256);
    function swap(uint256, uint256, address, bytes calldata) external;
}

interface Router {
    function factory() external view returns (address);
    function WETH() external view returns (address);
    function addLiquidity(address, address, uint256, uint256, uint256, uint256, address, uint256)
        external
        returns (uint256, uint256, uint256);
    function removeLiquidity(address, address, uint256, uint256, uint256, address, uint256)
        external
        returns (uint256, uint256);
    function getAmountsOut(uint256, address[] calldata) external view returns (uint256[] memory);
    function swapExactTokensForTokens(uint256, uint256, address[] calldata, address, uint256)
        external
        returns (uint256[] memory);
}

contract TestToken {
    string public name = "Local test token";
    string public symbol = "TEST";
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(uint8 d) {
        decimals = d;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (allowance[from][msg.sender] != type(uint256).max) allowance[from][msg.sender] -= amount;
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) internal {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

abstract contract CardinalAmmFixture {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    Factory factory;
    Router router;
    Pair pair;
    TestToken a;
    TestToken b;
    bytes pairCode;

    function deploy(bytes memory code, bytes memory args) internal returns (address deployed) {
        bytes memory init = abi.encodePacked(code, args);
        assembly { deployed := create(0, add(init, 32), mload(init)) }
        require(deployed != address(0), "DEPLOY_FAILED");
    }

    function setUp() public virtual {
        string memory artifacts = vm.readFile("artifacts/upstream.json");
        pairCode = vm.parseJsonBytes(artifacts, ".UniswapV2Pair");
        factory = Factory(deploy(vm.parseJsonBytes(artifacts, ".UniswapV2Factory"), abi.encode(address(this))));
        a = new TestToken(18);
        b = new TestToken(6);
        router = Router(
            deploy(vm.parseJsonBytes(artifacts, ".UniswapV2Router02"), abi.encode(address(factory), address(a)))
        );
        a.mint(address(this), 1e30);
        b.mint(address(this), 1e24);
        a.approve(address(router), type(uint256).max);
        b.approve(address(router), type(uint256).max);
        router.addLiquidity(address(a), address(b), 1e24, 1e12, 1e24, 1e12, address(this), block.timestamp);
        pair = Pair(factory.getPair(address(a), address(b)));
    }
}

contract CardinalAmmTest is CardinalAmmFixture {
    function testCreationAndAddressDerivation() public view {
        require(router.factory() == address(factory) && router.WETH() == address(a), "ROUTER_CONFIG");
        require(factory.getPair(address(b), address(a)) == address(pair), "PAIR_ORDER");
        bytes32 salt = keccak256(abi.encodePacked(pair.token0(), pair.token1()));
        address predicted = address(
            uint160(uint256(keccak256(abi.encodePacked(hex"ff", address(factory), salt, keccak256(pairCode)))))
        );
        require(predicted == address(pair), "INIT_CODE_HASH");
        require(pair.factory() == address(factory), "PAIR_FACTORY");
        require(pair.balanceOf(address(0)) == 1000, "MINIMUM_LIQUIDITY");
        require(factory.feeTo() == address(0), "FEES_DISABLED");
    }

    function testRejectDuplicateAndZeroTokenPairs() public {
        vm.expectRevert(bytes("UniswapV2: PAIR_EXISTS"));
        factory.createPair(address(a), address(b));
        vm.expectRevert(bytes("UniswapV2: ZERO_ADDRESS"));
        factory.createPair(address(0), address(b));
        vm.expectRevert(bytes("UniswapV2: IDENTICAL_ADDRESSES"));
        factory.createPair(address(a), address(a));
    }

    function testFeeAuthorityCannotBeChangedByStranger() public {
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        vm.prank(address(123));
        factory.setFeeTo(address(123));
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        vm.prank(address(123));
        factory.setFeeToSetter(address(123));
    }

    function testRemoveLiquidityAndLockedDust() public {
        uint256 liquidity = pair.balanceOf(address(this));
        pair.approve(address(router), liquidity);
        uint256 beforeA = a.balanceOf(address(this));
        uint256 beforeB = b.balanceOf(address(this));
        (uint256 outA, uint256 outB) =
            router.removeLiquidity(address(a), address(b), liquidity, 0, 0, address(this), block.timestamp);
        require(
            a.balanceOf(address(this)) - beforeA == outA && b.balanceOf(address(this)) - beforeB == outB, "LP_OUTPUTS"
        );
        require(outA > 0 && outB > 0 && pair.totalSupply() == 1000, "LP_REDEMPTION");
        require(pair.balanceOf(address(this)) == 0, "LP_BURN");
    }

    function testSwapDeadlineAndMinimum() public {
        address[] memory path = new address[](2);
        path[0] = address(a);
        path[1] = address(b);
        vm.expectRevert(bytes("UniswapV2Router: EXPIRED"));
        router.swapExactTokensForTokens(1e18, 0, path, address(this), block.timestamp - 1);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        router.swapExactTokensForTokens(1e18, type(uint256).max, path, address(this), block.timestamp);
    }

    function testReentrancyIsRejectedDuringFlashSwap() public {
        ReentrantBorrower borrower = new ReentrantBorrower(pair);
        vm.expectRevert(bytes("UniswapV2: LOCKED"));
        borrower.attack();
    }

    function testFuzzSwapConservesInputsAndIncreasesProduct(uint96 raw) public {
        uint256 amount = uint256(raw) % 1e22 + 1e18;
        address[] memory path = new address[](2);
        path[0] = address(a);
        path[1] = address(b);
        uint256 expected = router.getAmountsOut(amount, path)[1];
        uint256 beforeA = a.balanceOf(address(this));
        uint256 beforeB = b.balanceOf(address(this));
        (uint112 r0, uint112 r1,) = pair.getReserves();
        uint256 product = uint256(r0) * r1;
        router.swapExactTokensForTokens(amount, expected, path, address(this), block.timestamp);
        require(beforeA - a.balanceOf(address(this)) == amount, "INPUT_DEBIT");
        require(b.balanceOf(address(this)) - beforeB == expected, "OUTPUT_CREDIT");
        (r0, r1,) = pair.getReserves();
        require(uint256(r0) * r1 >= product, "PRODUCT_DECREASED");
    }

    function testFuzzDepositWithdrawCannotCreateTokens(uint96 raw) public {
        uint256 amountB = uint256(raw) % 1e10 + 1000;
        uint256 amountA = amountB * 1e12;
        uint256 beforeA = a.balanceOf(address(this));
        uint256 beforeB = b.balanceOf(address(this));
        (,, uint256 liquidity) = router.addLiquidity(
            address(a), address(b), amountA, amountB, amountA, amountB, address(this), block.timestamp
        );
        pair.approve(address(router), liquidity);
        router.removeLiquidity(address(a), address(b), liquidity, 0, 0, address(this), block.timestamp);
        require(a.balanceOf(address(this)) <= beforeA && b.balanceOf(address(this)) <= beforeB, "FREE_TOKENS");
        require(
            beforeA - a.balanceOf(address(this)) <= 1e12 && beforeB - b.balanceOf(address(this)) <= 1, "EXCESS_ROUNDING"
        );
    }
}

contract ReentrantBorrower {
    Pair immutable pair;

    constructor(Pair p) {
        pair = p;
    }

    function attack() external {
        pair.swap(1, 0, address(this), hex"01");
    }

    function uniswapV2Call(address, uint256, uint256, bytes calldata) external {
        require(msg.sender == address(pair));
        pair.swap(1, 0, address(this), "");
    }
}

contract LiquidityHandler {
    Pair public immutable pair;
    Token public immutable token0;
    Token public immutable token1;

    constructor(Pair p) {
        pair = p;
        token0 = Token(p.token0());
        token1 = Token(p.token1());
    }

    function add(uint96 raw) external {
        (uint112 r0, uint112 r1,) = pair.getReserves();
        uint256 amount0 = uint256(raw) % (uint256(r0) / 100 + 1) + 1;
        uint256 amount1 = amount0 * r1 / r0;
        uint256 supply = pair.totalSupply();
        if (
            amount1 == 0 || amount0 * supply / r0 == 0 || amount1 * supply / r1 == 0
                || token0.balanceOf(address(this)) < amount0 || token1.balanceOf(address(this)) < amount1
        ) return;
        require(token0.transfer(address(pair), amount0) && token1.transfer(address(pair), amount1));
        pair.mint(address(this));
    }

    function remove(uint16 raw) external {
        uint256 held = pair.balanceOf(address(this));
        uint256 liquidity = held * (uint256(raw) % 10000 + 1) / 10000;
        if (liquidity == 0) return;
        (uint112 r0, uint112 r1,) = pair.getReserves();
        uint256 supply = pair.totalSupply();
        if (liquidity * r0 / supply == 0 || liquidity * r1 / supply == 0) return;
        pair.transfer(address(pair), liquidity);
        pair.burn(address(this));
    }

    function swap(uint96 raw, bool reverse) external {
        (uint112 r0, uint112 r1,) = pair.getReserves();
        uint256 reserveIn = reverse ? r1 : r0;
        uint256 reserveOut = reverse ? r0 : r1;
        uint256 amount = uint256(raw) % (reserveIn / 100 + 1) + 1;
        uint256 output = amount * 997 * reserveOut / (reserveIn * 1000 + amount * 997);
        Token input = reverse ? token1 : token0;
        if (output == 0 || input.balanceOf(address(this)) < amount) return;
        input.transfer(address(pair), amount);
        pair.swap(reverse ? output : 0, reverse ? 0 : output, address(this), "");
        (uint112 n0, uint112 n1,) = pair.getReserves();
        require(uint256(n0) * n1 >= uint256(r0) * r1, "SWAP_PRODUCT_DECREASED");
    }
}

contract CardinalAmmInvariantTest is CardinalAmmFixture {
    LiquidityHandler handler;

    function setUp() public override {
        super.setUp();
        handler = new LiquidityHandler(pair);
        a.mint(address(handler), 1e30);
        b.mint(address(handler), 1e24);
    }

    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](1);
        targets[0] = address(handler);
    }

    // Explicit empty filters avoid relying on missing-method fallback behavior.
    struct FuzzSelector {
        address addr;
        bytes4[] selectors;
    }

    struct FuzzArtifactSelector {
        string artifact;
        bytes4[] selectors;
    }

    struct FuzzInterface {
        address addr;
        string[] artifacts;
    }

    function targetArtifactSelectors() public pure returns (FuzzArtifactSelector[] memory) {
        return new FuzzArtifactSelector[](0);
    }

    function targetArtifacts() public pure returns (string[] memory) {
        return new string[](0);
    }

    function excludeArtifacts() public pure returns (string[] memory) {
        return new string[](0);
    }

    function targetSenders() public pure returns (address[] memory) {
        return new address[](0);
    }

    function excludeSenders() public pure returns (address[] memory) {
        return new address[](0);
    }

    function excludeContracts() public pure returns (address[] memory) {
        return new address[](0);
    }

    function targetInterfaces() public pure returns (FuzzInterface[] memory) {
        return new FuzzInterface[](0);
    }

    function targetSelectors() public pure returns (FuzzSelector[] memory) {
        return new FuzzSelector[](0);
    }

    function excludeSelectors() public pure returns (FuzzSelector[] memory) {
        return new FuzzSelector[](0);
    }

    function invariantReservesMatchBalances() public view {
        (uint112 r0, uint112 r1,) = pair.getReserves();
        require(r0 == Token(pair.token0()).balanceOf(address(pair)), "RESERVE0_MISMATCH");
        require(r1 == Token(pair.token1()).balanceOf(address(pair)), "RESERVE1_MISMATCH");
    }

    function invariantLpSupplyAndMinimumLiquidity() public view {
        require(pair.balanceOf(address(0)) == 1000, "LOCKED_LIQUIDITY");
        require(
            pair.totalSupply() == pair.balanceOf(address(this)) + pair.balanceOf(address(handler)) + 1000, "LP_SUPPLY"
        );
    }

    function invariantTokenSupplyConserved() public view {
        require(
            a.totalSupply() == a.balanceOf(address(this)) + a.balanceOf(address(handler)) + a.balanceOf(address(pair)),
            "TOKEN_A_SUPPLY"
        );
        require(
            b.totalSupply() == b.balanceOf(address(this)) + b.balanceOf(address(handler)) + b.balanceOf(address(pair)),
            "TOKEN_B_SUPPLY"
        );
    }
}
