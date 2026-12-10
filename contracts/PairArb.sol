// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

// PairArb (oi-arb, 2026-10-27): the two legs of a cross-venue pair in one transaction.
//
// oi-arb's 2-leg bundle is two transactions. In a fast market the sell leg can revert while the buy
// leg fills, leaving a one-sided position bought far above fair (cdp-incident#101: about -1,700 USDC).
// Here both legs run inside one call: buy the base on one venue, sell all of it on the other, and
// revert everything unless the quote token that comes back beats what went in by `minProfit`.
//
// - Only the deployer (the agent's own wallet) may call it: `run`, `runFlash`, `ping`, `sweep`.
//   `executeOperation` accepts only the Aave pool, only for a loan this contract started itself.
// - Nothing stays here. Every call ends by sending the whole balance of both tokens back to the
//   owner, in the same transaction; anything left in a contract the environment cannot value is
//   worth 0 at the end of the epoch.
// - Allowances are exact: the owner approves `amountIn` for `run`, and every venue approval made
//   here is the leg's amount and is reset to 0 after the swap.
// - `runFlash` borrows the quote token from Aave V3 (flashLoanSimple) instead of pulling it from the
//   owner, and repays amount + premium in the same transaction; the profit check includes the premium.

interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IAavePool {
    function flashLoanSimple(
        address receiverAddress,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16 referralCode
    ) external;
}

interface ISwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);
}

interface IBalancerVault {
    enum SwapKind {
        GIVEN_IN,
        GIVEN_OUT
    }

    struct SingleSwap {
        bytes32 poolId;
        SwapKind kind;
        address assetIn;
        address assetOut;
        uint256 amount;
        bytes userData;
    }

    struct FundManagement {
        address sender;
        bool fromInternalBalance;
        address recipient;
        bool toInternalBalance;
    }

    function swap(
        SingleSwap calldata singleSwap,
        FundManagement calldata funds,
        uint256 limit,
        uint256 deadline
    ) external payable returns (uint256);
}

interface ICurvePool {
    function exchange(uint256 i, uint256 j, uint256 dx, uint256 minDy) external;
}

contract PairArb {
    // venue: 0 = Uniswap V3 (target = SwapRouter, fee), 1 = Balancer V2 (target = Vault, poolId),
    // 2 = Curve (target = pool; i = index of the coin sold, j = index of the coin bought).
    struct Leg {
        uint8 venue;
        address target;
        bytes32 poolId;
        uint24 fee;
        uint256 i;
        uint256 j;
    }

    struct Pair {
        address quote; // the token that goes in and comes back (USDC)
        address base; // the token bought on `buy` and sold on `sell`
        uint256 amountIn; // quote units
        uint256 minProfit; // quote units, on top of amountIn (and the premium, for a flash)
        Leg buy;
        Leg sell;
    }

    // Lets the strategy tell its own contract from anything else at a scanned address.
    bytes32 public constant KIND = keccak256("oi-arb.PairArb.v1");

    address public immutable owner;
    address public immutable aavePool;
    // Successful calls of each kind. The strategy reads them to see that its calls arrive.
    uint256 public runs;
    uint256 public flashRuns;
    uint256 public pings;
    bool private inFlash;

    event Ran(bool flash, address base, uint256 amountIn, uint256 profit);
    // Lets the owner find its contract again from the logs after its strategy restarts.
    event Deployed(address indexed owner);

    modifier onlyOwner() {
        require(msg.sender == owner, "PairArb: not owner");
        _;
    }

    constructor(address _aavePool) {
        require(_aavePool != address(0), "PairArb: no pool");
        owner = msg.sender;
        aavePool = _aavePool;
        emit Deployed(msg.sender);
    }

    // A call that does nothing but arrive: the strategy's check that this contract is reachable.
    function ping() external onlyOwner {
        pings += 1;
    }

    function run(Pair calldata p) external onlyOwner {
        _pull(p.quote, p.amountIn);
        uint256 back = _roundTrip(p, p.amountIn);
        require(back >= p.amountIn + p.minProfit, "PairArb: below min profit");
        runs += 1;
        emit Ran(false, p.base, p.amountIn, back - p.amountIn);
        _sweep(p.quote);
        _sweep(p.base);
    }

    function runFlash(Pair calldata p) external onlyOwner {
        uint256 before = _balance(p.quote);
        inFlash = true;
        IAavePool(aavePool).flashLoanSimple(address(this), p.quote, p.amountIn, abi.encode(p), 0);
        inFlash = false;
        flashRuns += 1;
        emit Ran(true, p.base, p.amountIn, _balance(p.quote) - before);
        _sweep(p.quote);
        _sweep(p.base);
    }

    // Aave V3 flash-loan callback. Only for a loan runFlash started: the pool is the caller, this
    // contract is the initiator, and the flag is up. Anyone else's loan naming this receiver fails.
    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external returns (bool) {
        require(msg.sender == aavePool && initiator == address(this) && inFlash, "PairArb: not our loan");
        Pair memory p = abi.decode(params, (Pair));
        require(asset == p.quote && amount == p.amountIn, "PairArb: loan mismatch");
        uint256 back = _roundTrip(p, amount);
        require(back >= amount + premium + p.minProfit, "PairArb: below min profit");
        // The pool collects amount + premium with transferFrom once this returns.
        _approve(asset, aavePool, amount + premium);
        return true;
    }

    // Recovery only: every call above already sends everything back.
    function sweep(address token) external onlyOwner {
        _sweep(token);
    }

    // ---- internals ----

    function _roundTrip(Pair memory p, uint256 amountIn) internal returns (uint256) {
        uint256 baseBefore = _balance(p.base);
        _swap(p.buy, p.quote, p.base, amountIn);
        uint256 got = _balance(p.base) - baseBefore;
        require(got > 0, "PairArb: buy leg returned nothing");
        uint256 quoteBefore = _balance(p.quote);
        _swap(p.sell, p.base, p.quote, got);
        return _balance(p.quote) - quoteBefore;
    }

    // Minimum outputs are 0 on purpose: the round trip as a whole is checked against amountIn +
    // minProfit, which is the only bound that matters, and a per-leg bound would only add reverts.
    function _swap(Leg memory leg, address tokenIn, address tokenOut, uint256 amount) internal {
        _approve(tokenIn, leg.target, amount);
        if (leg.venue == 0) {
            ISwapRouter(leg.target).exactInputSingle(
                ISwapRouter.ExactInputSingleParams({
                    tokenIn: tokenIn,
                    tokenOut: tokenOut,
                    fee: leg.fee,
                    recipient: address(this),
                    deadline: block.timestamp,
                    amountIn: amount,
                    amountOutMinimum: 0,
                    sqrtPriceLimitX96: 0
                })
            );
        } else if (leg.venue == 1) {
            IBalancerVault(leg.target).swap(
                IBalancerVault.SingleSwap({
                    poolId: leg.poolId,
                    kind: IBalancerVault.SwapKind.GIVEN_IN,
                    assetIn: tokenIn,
                    assetOut: tokenOut,
                    amount: amount,
                    userData: ""
                }),
                IBalancerVault.FundManagement({
                    sender: address(this),
                    fromInternalBalance: false,
                    recipient: address(this),
                    toInternalBalance: false
                }),
                0,
                block.timestamp
            );
        } else if (leg.venue == 2) {
            ICurvePool(leg.target).exchange(leg.i, leg.j, amount, 0);
        } else {
            revert("PairArb: unknown venue");
        }
        _approve(tokenIn, leg.target, 0);
    }

    function _pull(address token, uint256 amount) internal {
        (bool ok, bytes memory data) =
            token.call(abi.encodeWithSelector(IERC20.transferFrom.selector, owner, address(this), amount));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "PairArb: pull failed");
    }

    function _sweep(address token) internal {
        uint256 bal = _balance(token);
        if (bal == 0) return;
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20.transfer.selector, owner, bal));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "PairArb: sweep failed");
    }

    function _approve(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20.approve.selector, spender, amount));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "PairArb: approve failed");
    }

    function _balance(address token) internal view returns (uint256) {
        return IERC20(token).balanceOf(address(this));
    }
}
