// (i) Liquity redemption arbitrage (2026-11-13; OI_ARB_REDEEM=0 turns it off).
//
// eUSD can always be redeemed for $1 of ETH (minus the redemption fee) against the riskiest Trove. So
// when the Curve eUSD/USDC pool trades it below par by more than every cost, there is a closed loop
// that does not depend on where the price goes:
//
//   buy      USDC -> eUSD on the pool (liquitySwapEusd)
//   redeem   eUSD -> native ETH at the oracle price, minus redemptionRateBps (liquityRedeem)
//   unwind   wrap the ETH (rawTx WETH.deposit) and sell it back to USDC (swap), because ETH is a price bet
//
// Only cdp-incident opens a discount (the environment sells eUSD into the pool during the crash). In the
// other regimes eUSD sits at par: the check that keeps this module idle is a few comparisons on the
// observation, no RPC read.
//
// Costs taken into account, as in example/agents/redemption-arb:
//   - the redemption fee, and its rise from our own redemption: Liquity raises baseRate by
//     redeemed / supply / 2 *before* charging the fee, so redeeming E pays redemptionRateBps + E/(2S)
//   - the exit: selling the ETH back on Uniswap (EXIT_COST_BPS)
//   - the pool impact of the buy: buying closes the discount roughly IMPACT_CONVEXITY x the share of the
//     pool's imbalance it removes (measured by redemption-arb on the deployed pool)
//   - a safety margin for the discount being measured at probe size and for other redeemers
//
// The redeemed ETH is wrapped and sold in the same block when the wallet already holds that much WETH
// (the sale uses the basket's WETH, the deposit puts it back), so the ETH is held one block less than in
// the reference agent and the WETH holding never moves. Otherwise the WETH is sold the block after.
import type { AgentContext, AgentObservation } from "@eris/sdk";
import { TOKENS } from "@eris/sdk/constants.js";
import type { TipFn } from "./liquidate.js";

export const REDEEM = process.env.OI_ARB_REDEEM !== "0";

// Edge demanded on top of every known cost before buying (the reference's 20).
const SAFETY_BPS = Number(process.env.OI_ARB_REDEEM_SAFETY_BPS ?? "20");
// Cost of turning redeemed ETH back into USDC, in bps of notional (the reference's 35).
const EXIT_COST_BPS = Number(process.env.OI_ARB_REDEEM_EXIT_BPS ?? "35");
// Edge left over at redeem time before redeeming instead of holding (fee estimates move under other
// redeemers; the maxFeeBps on the redemption is the hard bound).
const REDEEM_MARGIN_BPS = 10;
// How much faster than proportional the discount closes as the buy removes the pool's imbalance.
const IMPACT_CONVEXITY = 1.5;
// Share of the USDC on hand one buy may use: the arbitrage needs the rest, most of all during the crash
// this trade comes with.
const BUY_FRAC = Number(process.env.OI_ARB_REDEEM_BUY_FRAC ?? "0.3");
// Never more than this share of the pool's eUSD in one buy.
const MAX_POOL_SHARE = 0.1;
// eUSD supply used for the fee rise when the observation has no total debt (genesis Trove 350k).
const FALLBACK_SUPPLY_EUSD = 350_000;
// No new buy this close to the end: the cycle (buy, redeem, wrap and sell) takes ~6 blocks.
const START_END_BLOCKS = 15;
// No step at all in the last blocks: the tx could land after the bell. Whatever is held then is
// scored anyway (eUSD by selling it into the pool, ETH at fair).
const STOP_END_BLOCKS = 3;
// After a send, the blocks to wait for it to show in the balances before taking it as failed.
const BUY_TIMEOUT = 4;
const REDEEM_TIMEOUT = 6;
// Gas the tip is paid on (Curve exchange).
const BUY_GAS = 300_000n;
const SLIPPAGE_BPS = 100;
// Dust floors.
const MIN_BUY_USDC = 500_000_000n; // 500 USDC
const MIN_PROFIT_USD = 5;
const MIN_EUSD_WEI = 200n * 10n ** 18n;
const MIN_ETH_WEI = 10n ** 16n; // 0.01 ETH
// Native ETH always kept for gas (the observation's suggestedGasReserveWei when there is one).
const GAS_RESERVE_WEI = 5n * 10n ** 16n;

type RedeemState = {
  // A buy sent and not yet seen in the eUSD balance.
  buy?: { round: number; usdcIn: bigint; eusdBefore: bigint };
  // A sale of eUSD into the pool sent and not yet seen.
  sell?: { round: number; eusdBefore: bigint };
  // A redemption sent and not yet seen: the eUSD it burns and the native ETH before it.
  redeem?: { round: number; eusdIn: bigint; eusdBefore: bigint; ethBefore: bigint };
  // eUSD in the wallet came from our own buy (not, say, a liquidation's gas compensation).
  ownsEusd: boolean;
  // Native ETH a landed redemption paid, not wrapped yet.
  ethOwedWei: bigint;
  // WETH wrapped from it and not sold yet, and the round it was wrapped.
  wethToSellWei: bigint;
  wrapRound?: number;
  // Last round this module sent anything.
  lastSendRound?: number;
};
function redeemState(): RedeemState {
  const g = globalThis as unknown as Record<string, RedeemState>;
  return (g.__oiArbRedemption ??= { ownsEusd: false, ethOwedWei: 0n, wethToSellWei: 0n });
}

function pending(st: RedeemState): boolean {
  return !!(st.buy || st.sell || st.redeem) || st.ethOwedWei > 0n || st.wethToSellWei > 0n;
}

type LiquityView = {
  marketQuoted: boolean;
  discountBps: number;
  marketSellPriceUsdc?: number;
  marketBuyPriceUsdc?: number;
  redemptionRateBps: number;
  tcr: number;
  mcr: number;
  totalDebtEusdWei: string;
  eusdBalanceWei: string;
  poolReserves?: { eusd: string; usdc: string };
  suggestedGasReserveWei?: string;
  ethBalanceWei?: string;
};

function minBI(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

// The discount a buy pays and a sale receives, at probe size (the pool fee included). The mid when the
// one-sided price is missing.
function buyDiscountBps(l: LiquityView): number {
  return l.marketBuyPriceUsdc && l.marketBuyPriceUsdc > 0 ? (1 - l.marketBuyPriceUsdc) * 10_000 : l.discountBps;
}
function sellDiscountBps(l: LiquityView): number {
  return l.marketSellPriceUsdc && l.marketSellPriceUsdc > 0 ? (1 - l.marketSellPriceUsdc) * 10_000 : l.discountBps;
}

// Fee rise per eUSD redeemed, in bps: baseRate goes up by redeemed / supply / 2 before the fee is taken.
function feeSlopeBps(l: LiquityView): number {
  const supply = Number(BigInt(l.totalDebtEusdWei || "0")) / 1e18;
  return 10_000 / (2 * (supply > 1_000 ? supply : FALLBACK_SUPPLY_EUSD));
}

// How far the pool is from balanced, in USDC (half the difference of the legs, as in the reference).
function imbalanceUsd(l: LiquityView): number {
  if (!l.poolReserves) return 0;
  const eusd = Number(BigInt(l.poolReserves.eusd)) / 1e18;
  const usdc = Number(BigInt(l.poolReserves.usdc)) / 1e6;
  return eusd > usdc ? (eusd - usdc) / 2 : 0;
}

// The eUSD to redeem out of `held` now: as much as keeps fee + exit under what the pool pays, with the
// fee's rise from this redemption counted. 0 when no amount clears it.
function redeemAmount(l: LiquityView, held: bigint): bigint {
  const room = sellDiscountBps(l) - l.redemptionRateBps - EXIT_COST_BPS - REDEEM_MARGIN_BPS;
  if (room <= 0) return 0n;
  const maxEusd = BigInt(Math.floor(room / feeSlopeBps(l))) * 10n ** 18n;
  return minBI(held, maxEusd);
}

/**
 * The buy: size and expected profit. Profit at size X (USDC) is X x (d - aX/2 - r - bX - exit - safety)
 * with a the discount's fall per USDC bought and b the fee's rise per eUSD redeemed, so the best size is
 * (d - r - exit - safety) / (a + 2b). Capped by the USDC share, the pool share, and by what still leaves
 * the post-buy discount clear of the redemption threshold (else the loop never closes).
 */
function planBuy(l: LiquityView, usdcUnits: bigint): { usdcIn: bigint; edgeBps: number; profitUsd: number } | null {
  const d = buyDiscountBps(l);
  const room = d - l.redemptionRateBps - EXIT_COST_BPS - SAFETY_BPS;
  if (room <= 0) return null;
  const imb = imbalanceUsd(l);
  if (imb <= 0 || !l.poolReserves) return null; // no reserves, no impact model: stay out
  const a = (IMPACT_CONVEXITY * d) / imb;
  const b = feeSlopeBps(l);
  let size = room / (a + 2 * b);
  const redeemRoom = sellDiscountBps(l) - l.redemptionRateBps - EXIT_COST_BPS - REDEEM_MARGIN_BPS;
  size = Math.min(size, redeemRoom > 0 ? redeemRoom / (a + b) : 0);
  size = Math.min(size, (Number(usdcUnits) / 1e6) * BUY_FRAC);
  size = Math.min(size, (Number(BigInt(l.poolReserves.eusd)) / 1e18) * MAX_POOL_SHARE);
  if (!(size > 0)) return null;
  const usdcIn = BigInt(Math.floor(size)) * 1_000_000n;
  const edgeBps = room - (a / 2 + b) * size;
  const profitUsd = (size * edgeBps) / 10_000;
  if (usdcIn < MIN_BUY_USDC || edgeBps <= 0 || profitUsd < MIN_PROFIT_USD) return null;
  return { usdcIn, edgeBps, profitUsd };
}

/**
 * The redemption-arbitrage transactions to send this block (through ctx.submit, out of band like the
 * liquidations), and what was looked at.
 */
export function redemptionActions(
  obs: AgentObservation,
  _ctx: AgentContext,
  fee: string,
  tip: TipFn,
): { actions: Record<string, unknown>[]; state: Record<string, unknown> } {
  const actions: Record<string, unknown>[] = [];
  const state: Record<string, unknown> = {};
  if (!REDEEM) return { actions, state };
  const st = redeemState();
  const round = obs.round;
  const l = (obs.protocols as Record<string, unknown> | undefined)?.liquity as LiquityView | undefined;

  // Idle: nothing of ours in flight and nothing worth doing. The common case, all from the observation.
  if (!pending(st)) {
    if (!l || !l.marketQuoted) return { actions, state };
    const eusd = BigInt(l.eusdBalanceWei || "0");
    const opening = buyDiscountBps(l) - l.redemptionRateBps - EXIT_COST_BPS - SAFETY_BPS > 0;
    const redeemable = eusd >= MIN_EUSD_WEI && redeemAmount(l, eusd) >= MIN_EUSD_WEI;
    const sellable = st.ownsEusd && eusd >= MIN_EUSD_WEI && sellDiscountBps(l) <= 0;
    if (!opening && !redeemable && !sellable) {
      if (st.ownsEusd && eusd < MIN_EUSD_WEI) st.ownsEusd = false;
      return { actions, state };
    }
  }

  const remaining = obs.blocksRemaining;
  if (remaining !== undefined && remaining <= STOP_END_BLOCKS) return { actions, state };
  const mayStart = remaining === undefined || remaining > START_END_BLOCKS;
  const ethWei = BigInt(obs.balances.ethWei || l?.ethBalanceWei || "0");
  const wethWei = BigInt(obs.balances.wethWei || "0");
  const usdcUnits = BigInt(obs.balances.usdcUnits || "0");
  const eusd = BigInt(l?.eusdBalanceWei || "0");
  const canSell = obs.enabledProtocols?.includes("uniswap") ?? true;

  // 1. What landed since the last block.
  if (st.buy) {
    if (l && eusd >= st.buy.eusdBefore + (st.buy.usdcIn * 10n ** 12n) / 2n) {
      state.bought = Number(eusd - st.buy.eusdBefore) / 1e18;
      st.ownsEusd = true;
      st.buy = undefined;
    } else if (round - st.buy.round > BUY_TIMEOUT) {
      state.buyLost = true; // reverted (slippage) or never mined
      st.buy = undefined;
    }
  }
  if (st.sell) {
    if (l && eusd * 2n < st.sell.eusdBefore) st.sell = undefined;
    else if (round - st.sell.round > BUY_TIMEOUT) {
      state.sellLost = true;
      st.sell = undefined;
    }
  }
  if (st.redeem) {
    const r = st.redeem;
    const landed = (l && eusd + r.eusdIn / 2n <= r.eusdBefore) || ethWei >= r.ethBefore + MIN_ETH_WEI;
    if (landed) {
      const gained = ethWei > r.ethBefore ? ethWei - r.ethBefore : 0n;
      st.ethOwedWei += gained;
      state.redeemed = { eth: Number(gained) / 1e18 };
      st.redeem = undefined;
    } else if (round - r.round > REDEEM_TIMEOUT) {
      state.redeemLost = true; // e.g. another redemption pushed the fee over maxFeeBps
      st.redeem = undefined;
    }
  }

  // 2. Wrap the redeemed ETH and sell it. In the same block when the wallet's WETH covers the sale.
  let wrappedWei = 0n;
  if (st.ethOwedWei > 0n) {
    const reserveRaw = BigInt(l?.suggestedGasReserveWei || "0");
    const reserve = reserveRaw > GAS_RESERVE_WEI ? reserveRaw : GAS_RESERVE_WEI;
    const free = ethWei > reserve ? ethWei - reserve : 0n;
    const wrap = minBI(st.ethOwedWei, free);
    if (wrap >= MIN_ETH_WEI) {
      actions.push({
        type: "rawTx",
        tx: { to: TOKENS.WETH.address, data: "0xd0e30db0", value: wrap.toString() }, // WETH9.deposit()
        maxPriorityFeePerGasWei: fee,
        reason: "wrap ETH from a liquity redemption",
      });
      if (canSell && wethWei >= wrap) {
        actions.push({
          type: "swap",
          tokenIn: "WETH",
          amountIn: wrap.toString(),
          slippageBps: SLIPPAGE_BPS,
          maxPriorityFeePerGasWei: fee,
          reason: "sell ETH from a liquity redemption",
        });
        state.wrapSell = Number(wrap) / 1e18;
      } else {
        if (canSell) st.wethToSellWei += wrap;
        st.wrapRound = round;
        state.wrap = Number(wrap) / 1e18;
      }
      wrappedWei = wrap;
      st.lastSendRound = round;
    }
    // Under the dust floor (or the gas reserve) the rest stays as native ETH, scored at fair.
    st.ethOwedWei = 0n;
  } else if (st.wethToSellWei > 0n) {
    // 3. WETH wrapped last block: sell it once it shows (never more than the wallet holds).
    const amount = minBI(st.wethToSellWei, wethWei);
    if (wethWei >= st.wethToSellWei || st.wrapRound === undefined || round - st.wrapRound >= 2) {
      if (amount >= MIN_ETH_WEI) {
        actions.push({
          type: "swap",
          tokenIn: "WETH",
          amountIn: amount.toString(),
          slippageBps: SLIPPAGE_BPS,
          maxPriorityFeePerGasWei: fee,
          reason: "sell WETH from a liquity redemption",
        });
        state.sell = Number(amount) / 1e18;
        st.lastSendRound = round;
      }
      st.wethToSellWei = 0n;
    }
  }

  if (!l || !l.marketQuoted || st.buy || st.sell || st.redeem) return { actions, state };
  if (eusd < MIN_EUSD_WEI) st.ownsEusd = false;
  // Liquity refuses redemptions while TCR is under MCR.
  if (l.tcr < l.mcr) {
    state.tcrUnderMcr = +l.tcr.toFixed(4);
    return { actions, state };
  }

  // 4. eUSD in hand: redeem as much as beats selling it into the pool; sell it if the pool pays par or
  //    more; otherwise hold (the pool is still under par but not by enough to pay the fee and exit).
  if (eusd >= MIN_EUSD_WEI) {
    const amount = redeemAmount(l, eusd);
    const sellDisc = sellDiscountBps(l);
    if (amount >= MIN_EUSD_WEI) {
      // The fee at which redeeming and selling into the pool pay the same. A redemption ahead of ours
      // that pushes the fee past it makes ours revert instead of losing to the pool.
      const maxFeeBps = Math.min(10_000, Math.max(50, Math.floor(sellDisc - EXIT_COST_BPS)));
      actions.push({
        type: "liquityRedeem",
        amountEusdWei: amount.toString(),
        maxFeeBps,
        maxPriorityFeePerGasWei: fee,
        reason: `redeem eUSD (pool ${sellDisc.toFixed(0)}bps under par, fee ${l.redemptionRateBps.toFixed(0)}bps)`,
      });
      // The ETH wrapped this block leaves the balance too: take it out of the "before".
      st.redeem = { round, eusdIn: amount, eusdBefore: eusd, ethBefore: ethWei - wrappedWei };
      st.lastSendRound = round;
      state.redeem = { eusd: Math.round(Number(amount) / 1e18), sellDiscBps: +sellDisc.toFixed(1), feeBps: +l.redemptionRateBps.toFixed(1), maxFeeBps };
    } else if (sellDisc <= 0 && st.ownsEusd) {
      // Only eUSD this module bought: the 200 eUSD a Liquity liquidation pays is left alone at par.
      actions.push({
        type: "liquitySwapEusd",
        tokenIn: "EUSD",
        amountIn: eusd.toString(),
        slippageBps: SLIPPAGE_BPS,
        maxPriorityFeePerGasWei: fee,
        reason: "sell eUSD: the pool pays par or more",
      });
      st.sell = { round, eusdBefore: eusd };
      st.lastSendRound = round;
      state.sellEusd = Math.round(Number(eusd) / 1e18);
    } else {
      state.holdEusd = { eusd: Math.round(Number(eusd) / 1e18), sellDiscBps: +sellDisc.toFixed(1), feeBps: +l.redemptionRateBps.toFixed(1) };
    }
    return { actions, state };
  }

  // 5. A new buy into the discount.
  if (!mayStart) return { actions, state };
  const plan = planBuy(l, usdcUnits);
  if (!plan) {
    state.noBuy = { discBps: +buyDiscountBps(l).toFixed(1), feeBps: +l.redemptionRateBps.toFixed(1) };
    return { actions, state };
  }
  const t = tip(plan.profitUsd, BUY_GAS);
  // Slippage under the edge: a fill worse than that is a loss, so it should revert instead.
  const slippageBps = Math.max(10, Math.min(SLIPPAGE_BPS, Math.floor(plan.edgeBps / 2)));
  actions.push({
    type: "liquitySwapEusd",
    tokenIn: "USDC",
    amountIn: plan.usdcIn.toString(),
    slippageBps,
    maxPriorityFeePerGasWei: t.fee,
    reason: `buy eUSD ${buyDiscountBps(l).toFixed(0)}bps under par to redeem`,
  });
  st.buy = { round, usdcIn: plan.usdcIn, eusdBefore: eusd };
  st.lastSendRound = round;
  state.buy = {
    usdc: Number(plan.usdcIn) / 1e6,
    discBps: +buyDiscountBps(l).toFixed(1),
    feeBps: +l.redemptionRateBps.toFixed(1),
    edgeBps: +plan.edgeBps.toFixed(1),
    profitUsd: Math.round(plan.profitUsd),
    tip: t.log ?? { gwei: Number(t.fee) / 1e9 },
  };
  return { actions, state };
}

/**
 * True while eUSD or ETH from this trade is in flight or waiting to be sold, and for a few blocks after
 * the last send: the hedge then opens nothing, so it does not hedge WETH that the sale is about to remove.
 */
export function redemptionBusy(round: number): boolean {
  if (!REDEEM) return false;
  const st = redeemState();
  if (pending(st)) return true;
  return st.lastSendRound !== undefined && round - st.lastSendRound <= 3;
}
