// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

// VulnSweep (oi-arb-vflash, 2026-11-16): the vuln regime's cheap pools, closed on borrowed money.
//
// In `vuln` the organizer's factory (VulnPoolFactory) lists constant-product pools whose base is quoted
// 3-6% under fair. A RiggedAMM skims only when amountIn > rugThreshold (never under 1,000 USDC), so the
// strategy buys in chunks below that, each with a minOut that only a fill under fair passes. Closing every
// pool takes 0.4-0.5M USDC, far more than the wallet holds. This contract runs, in one transaction:
//
//   flash-borrow USDC from Aave V3 -> buy the base from the listed pools in small chunks -> sell all of
//   it on the main venues (Uniswap V3 / Balancer V2 / Curve) -> repay the loan + premium,
//
// and reverts the whole thing unless the USDC it ends with beats what it started with by `minProfit`.
//
// Safety, as PairArb:
// - Only the deployer (the agent's own wallet) may call `runFlash` and `sweep`. `executeOperation` accepts
//   only the Aave pool, only for a loan this contract started itself (initiator == this, flag up).
// - Every approval is exact (the chunks of one pool, one sell leg's amount, the repayment) and is set back
//   to 0 after use.
// - Every leg has a minimum: each chunk passes its minOut to the pool (and the base the pool actually
//   delivered is checked against it), each sell passes amount * minPx to the venue (and the USDC that came
//   back is checked against it).
// - A chunk the pool refuses (skimmed, or the gap already taken) stops buying from that pool; it does not
//   fail the transaction. The profit check at the end does.
// - Nothing stays here: the call ends by sending the whole balance of USDC and of every base it touched
//   back to the owner, in the same transaction.

interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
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

// SimpleAMM / RiggedAMM (contracts/SimpleAMM.sol, RiggedAMM.sol).
interface IVulnPool {
    function swap(uint256 amountIn, uint256 minOut, address tokenIn, address to) external returns (uint256 out);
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

contract VulnSweep {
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

    // Up to `count` swaps of `chunk` quote units into `pool`, each demanding `minOutPerChunk` base units.
    struct Buy {
        address pool;
        uint256 chunk;
        uint256 count;
        uint256 minOutPerChunk;
    }

    // `shareBps` of the base bought in the group (the last sell takes whatever is left), demanding
    // amount * minPxE18 / 1e18 quote units back.
    struct Sell {
        Leg leg;
        uint16 shareBps;
        uint256 minPxE18;
    }

    struct Group {
        address base;
        Buy[] buys;
        Sell[] sells;
    }

    struct Plan {
        address quote; // the borrowed token (USDC)
        uint256 loan; // quote units
        uint256 minProfit; // quote units, on top of the loan and the premium
        Group[] groups;
    }

    bytes32 public constant KIND = keccak256("oi-arb.VulnSweep.v1");

    address public immutable owner;
    address public immutable aavePool;
    uint256 public flashRuns;
    bool private inFlash;
    uint256 private quoteStart;

    event Swept(uint256 loan, uint256 profit);
    event GroupDone(address indexed base, uint256 bought, uint256 quoteBack);
    // Lets the owner find its contract again from the logs after its strategy restarts.
    event Deployed(address indexed owner);

    modifier onlyOwner() {
        require(msg.sender == owner, "VulnSweep: not owner");
        _;
    }

    constructor(address _aavePool) {
        require(_aavePool != address(0), "VulnSweep: no pool");
        owner = msg.sender;
        aavePool = _aavePool;
        emit Deployed(msg.sender);
    }

    /// Returns the profit (quote units) and the gas the call used inside this contract, so the owner can
    /// read both from an eth_call before sending.
    function runFlash(Plan calldata p) external onlyOwner returns (uint256 profit, uint256 gasUsed) {
        uint256 g0 = gasleft();
        require(p.loan > 0 && p.groups.length > 0, "VulnSweep: empty plan");
        uint256 before = _balance(p.quote);
        quoteStart = before;
        inFlash = true;
        IAavePool(aavePool).flashLoanSimple(address(this), p.quote, p.loan, abi.encode(p), 0);
        inFlash = false;
        // The pool took amount + premium with transferFrom; nothing should be left, but leave no allowance.
        _approve(p.quote, aavePool, 0);
        uint256 afterBal = _balance(p.quote);
        require(afterBal >= before + p.minProfit, "VulnSweep: below min profit");
        profit = afterBal - before;
        flashRuns += 1;
        emit Swept(p.loan, profit);
        _sweep(p.quote);
        for (uint256 k = 0; k < p.groups.length; k++) _sweep(p.groups[k].base);
        gasUsed = g0 - gasleft();
    }

    // Aave V3 flash-loan callback. Only for a loan runFlash started: the pool is the caller, this contract
    // is the initiator, and the flag is up. Anyone else's loan naming this receiver fails.
    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external returns (bool) {
        require(msg.sender == aavePool && initiator == address(this) && inFlash, "VulnSweep: not our loan");
        Plan memory p = abi.decode(params, (Plan));
        require(asset == p.quote && amount == p.loan, "VulnSweep: loan mismatch");
        for (uint256 k = 0; k < p.groups.length; k++) _group(p.quote, p.groups[k]);
        require(
            _balance(asset) >= quoteStart + amount + premium + p.minProfit,
            "VulnSweep: below min profit"
        );
        // The pool collects amount + premium with transferFrom once this returns.
        _approve(asset, aavePool, amount + premium);
        return true;
    }

    // Recovery only: runFlash already sends everything back.
    function sweep(address token) external onlyOwner {
        _sweep(token);
    }

    // ---- internals ----

    function _group(address quote, Group memory g) internal {
        require(g.base != quote, "VulnSweep: base is quote");
        uint256 baseBefore = _balance(g.base);
        for (uint256 k = 0; k < g.buys.length; k++) _buy(quote, g.base, g.buys[k]);
        uint256 bought = _balance(g.base) - baseBefore;
        if (bought == 0) return;
        require(g.sells.length > 0, "VulnSweep: no sell leg");
        uint256 left = bought;
        uint256 back;
        for (uint256 k = 0; k < g.sells.length; k++) {
            Sell memory s = g.sells[k];
            uint256 amt = k + 1 == g.sells.length ? left : (bought * s.shareBps) / 10_000;
            if (amt > left) amt = left;
            if (amt == 0) continue;
            left -= amt;
            back += _sell(s, g.base, quote, amt);
        }
        emit GroupDone(g.base, bought, back);
    }

    function _buy(address quote, address base, Buy memory b) internal {
        require(b.chunk > 0 && b.minOutPerChunk > 0, "VulnSweep: bad buy");
        uint256 baseBefore = _balance(base);
        uint256 quoteBefore = _balance(quote);
        _approve(quote, b.pool, b.chunk * b.count);
        uint256 filled;
        for (uint256 k = 0; k < b.count; k++) {
            try IVulnPool(b.pool).swap(b.chunk, b.minOutPerChunk, quote, address(this)) returns (uint256) {
                filled += 1;
            } catch {
                break; // skimmed, drained or out of quote: this pool is done
            }
        }
        _approve(quote, b.pool, 0);
        // Do not take the pool's word for it: what arrived and what left.
        require(_balance(base) - baseBefore >= filled * b.minOutPerChunk, "VulnSweep: short fill");
        require(quoteBefore - _balance(quote) <= filled * b.chunk, "VulnSweep: overspent");
    }

    function _sell(Sell memory s, address base, address quote, uint256 amount) internal returns (uint256 got) {
        uint256 minOut = (amount * s.minPxE18) / 1e18;
        require(minOut > 0, "VulnSweep: no sell floor");
        uint256 quoteBefore = _balance(quote);
        Leg memory leg = s.leg;
        _approve(base, leg.target, amount);
        if (leg.venue == 0) {
            ISwapRouter(leg.target).exactInputSingle(
                ISwapRouter.ExactInputSingleParams({
                    tokenIn: base,
                    tokenOut: quote,
                    fee: leg.fee,
                    recipient: address(this),
                    deadline: block.timestamp,
                    amountIn: amount,
                    amountOutMinimum: minOut,
                    sqrtPriceLimitX96: 0
                })
            );
        } else if (leg.venue == 1) {
            IBalancerVault(leg.target).swap(
                IBalancerVault.SingleSwap({
                    poolId: leg.poolId,
                    kind: IBalancerVault.SwapKind.GIVEN_IN,
                    assetIn: base,
                    assetOut: quote,
                    amount: amount,
                    userData: ""
                }),
                IBalancerVault.FundManagement({
                    sender: address(this),
                    fromInternalBalance: false,
                    recipient: address(this),
                    toInternalBalance: false
                }),
                minOut,
                block.timestamp
            );
        } else if (leg.venue == 2) {
            ICurvePool(leg.target).exchange(leg.i, leg.j, amount, minOut);
        } else {
            revert("VulnSweep: unknown venue");
        }
        _approve(base, leg.target, 0);
        got = _balance(quote) - quoteBefore;
        require(got >= minOut, "VulnSweep: sell below floor");
    }

    function _sweep(address token) internal {
        uint256 bal = _balance(token);
        if (bal == 0) return;
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20.transfer.selector, owner, bal));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "VulnSweep: sweep failed");
    }

    function _approve(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20.approve.selector, spender, amount));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "VulnSweep: approve failed");
    }

    function _balance(address token) internal view returns (uint256) {
        return IERC20(token).balanceOf(address(this));
    }
}
