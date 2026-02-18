// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IUniswapV3Pool {
    function flash(
        address recipient,
        uint256 amount0,
        uint256 amount1,
        bytes calldata data
    ) external;
}

interface IUniswapV2Pair {
    function swap(
        uint256 amount0Out,
        uint256 amount1Out,
        address to,
        bytes calldata data
    ) external;
    function token0() external view returns (address);
    function getReserves()
        external
        view
        returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);
}

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title ArbBot
/// @notice Executes triangular arbitrage across 3 Uniswap V2-style pools
///         funded by a Uniswap V3 flash loan.
contract ArbBot {
    address public immutable owner;

    /// @dev Set during executeArb to authenticate the V3 flash callback.
    address private _flashCaller;

    error NotOwner();
    error NotFlashPool();
    error InsufficientProfit();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    // ─── External ────────────────────────────────────────────────────────────

    /// @notice Kick off a flash-loan arbitrage.
    /// @param pools      3 V2 pool addresses [pool0, pool1, pool2]
    /// @param tokens     Token path of length 4: [A, B, C, A]
    /// @param feeNumerators Per-pool fee numerators out of 10000
    ///                   (e.g. 9970 for a 0.30% pool, 9975 for 0.25%)
    /// @param amountIn   Amount of token A to borrow
    /// @param minProfit  Minimum net profit required (reverts if not met)
    /// @param flashPool  Uniswap V3 pool to borrow from
    /// @param flashToken0 True when token A is token0 in the flash pool
    function executeArb(
        address[3] calldata pools,
        address[4] calldata tokens,
        uint256[3] calldata feeNumerators,
        uint256 amountIn,
        uint256 minProfit,
        address flashPool,
        bool flashToken0
    ) external onlyOwner {
        _flashCaller = flashPool;
        bytes memory data = abi.encode(pools, tokens, feeNumerators, amountIn, minProfit);

        if (flashToken0) {
            IUniswapV3Pool(flashPool).flash(address(this), amountIn, 0, data);
        } else {
            IUniswapV3Pool(flashPool).flash(address(this), 0, amountIn, data);
        }
    }

    /// @notice Called by the V3 pool after transferring the flash loan.
    function uniswapV3FlashCallback(
        uint256 fee0,
        uint256 fee1,
        bytes calldata data
    ) external {
        if (msg.sender != _flashCaller) revert NotFlashPool();
        _flashCaller = address(0);

        (
            address[3] memory pools,
            address[4] memory tokens,
            uint256[3] memory feeNumerators,
            uint256 amountIn,
            uint256 minProfit
        ) = abi.decode(data, (address[3], address[4], uint256[3], uint256, uint256));

        uint256 repayAmount = amountIn + fee0 + fee1;

        // Swap through all three pools
        uint256 amount = amountIn;
        for (uint256 i = 0; i < 3; i++) {
            amount = _swapV2(pools[i], tokens[i], amount, feeNumerators[i]);
        }

        if (amount < repayAmount + minProfit) revert InsufficientProfit();

        // Repay the V3 flash pool
        IERC20(tokens[0]).transfer(msg.sender, repayAmount);
        // Send profit to owner
        IERC20(tokens[0]).transfer(owner, amount - repayAmount);
    }

    // ─── Emergency rescue ────────────────────────────────────────────────────

    function rescueTokens(address token) external onlyOwner {
        uint256 bal = IERC20(token).balanceOf(address(this));
        IERC20(token).transfer(owner, bal);
    }

    receive() external payable {}

    function rescueETH() external onlyOwner {
        payable(owner).transfer(address(this).balance);
    }

    // ─── Internal ────────────────────────────────────────────────────────────

    /// @dev Execute a single V2 swap. Transfers `tokenIn` to the pool then
    ///      calls swap(), routing output back to this contract.
    /// @param feeNumerator  Pool fee expressed as numerator over 10000.
    ///                      Examples: 9970 (0.30%), 9975 (0.25%), 9900 (1%).
    function _swapV2(
        address pool,
        address tokenIn,
        uint256 amountIn,
        uint256 feeNumerator
    ) internal returns (uint256 amountOut) {
        IUniswapV2Pair pair = IUniswapV2Pair(pool);
        address token0 = pair.token0();
        (uint112 reserve0, uint112 reserve1, ) = pair.getReserves();

        bool zeroForOne = tokenIn == token0;
        (uint256 reserveIn, uint256 reserveOut) = zeroForOne
            ? (uint256(reserve0), uint256(reserve1))
            : (uint256(reserve1), uint256(reserve0));

        // Standard Uniswap V2 getAmountOut with configurable fee
        uint256 amountInWithFee = amountIn * feeNumerator;
        amountOut =
            (amountInWithFee * reserveOut) /
            (reserveIn * 10000 + amountInWithFee);

        IERC20(tokenIn).transfer(pool, amountIn);

        if (zeroForOne) {
            pair.swap(0, amountOut, address(this), "");
        } else {
            pair.swap(amountOut, 0, address(this), "");
        }
    }
}
