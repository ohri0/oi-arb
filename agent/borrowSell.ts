/**
 * (y, 2026-11-18, on by default; OI_ARB_BORROW_SELL=0 turns it off) Borrow WETH on Aave to keep selling into a deep
 * down gap. Tests 58c/58d/58e (Modal, 23-agent field, crash / lending-incident / cdp-incident x seeds 157-170): over the 20
 * runs where a borrow landed +42.0k USDC (17 positive); the runs where it did not fire moved -3.7k (noise).
 *
 * Why: in a down gap (crash, lending-incident, cdp-incident) the pools sit 10-20% above fair for ~30
 * blocks and the deep single leg sells half the WETH held each time. The basket's 8 WETH is gone within
 * a few blocks (crash#155 in test 57a: a 1,742 bps gap with $88 of expected profit left, the wallet's
 * WETH 18.5k below its basket), and the rest of the gap goes to whoever still holds WETH.
 *
 * What: while a WETH venue is DEEP_GAP_BPS or more above fair and the wallet holds less than
 * TRIGGER_USD of WETH, supply USDC to Aave and borrow WETH worth BORROW_LTV of it (two txs, one block,
 * nonce order). The next decide sees the WETH in the wallet and the deep single leg sells it as usual.
 * The debt is valued at the Aave oracle (rules §4.1: Aave accounts are valued at the reference price),
 * so the sale books the gap like any other.
 *
 * Exposure: the borrowed WETH, once sold, is a short of the same size; hedgeDebtWeth() is subtracted
 * from the hedge's drift so the GMX hedge covers it like any other drift. Health: USDC collateral
 * against WETH debt at BORROW_LTV 0.5 sits at HF ~1.6 (threshold ~0.8); a further +22% gap leaves ~1.3.
 * No borrow when the current HF is under MIN_HF (1.5), none in the last END_BLOCKS blocks, at most MAX_USD
 * of debt per epoch, and one borrow in flight at a time (the next waits until the debt shows up).
 */
import { encodeFunctionData } from "viem";
import type { AgentAction, AgentObservation } from "@eris/sdk";
import { AAVE } from "@eris/sdk/constants.js";
import { tokenInfo } from "@eris/sdk/markets.js";
import { erc20ApproveAbi } from "../lib/vulnAbi.js";
import type { MarketView } from "../lib/markets.js";

export const BORROW_SELL = process.env.OI_ARB_BORROW_SELL !== "0";
const GAP_BPS = Number(process.env.OI_ARB_BORROW_GAP_BPS ?? "1000");
const TRIGGER_USD = Number(process.env.OI_ARB_BORROW_TRIGGER_USD ?? "3000");
const BORROW_LTV = Number(process.env.OI_ARB_BORROW_LTV ?? "0.5");
const MAX_USD = Number(process.env.OI_ARB_BORROW_MAX_USD ?? "20000");
const STEP_USD = Number(process.env.OI_ARB_BORROW_STEP_USD ?? "10000");
const MIN_USDC = 2000;
const MIN_HF = 1.5; // one step at LTV 0.5 on USDC leaves ~1.71 (t58s); a further +22% gap ~1.4
const END_BLOCKS = 10;
const WAIT_BLOCKS = 4;

let debtAtStart: bigint | undefined;
// (2026-11-19) A decide timeout or a revision loads this module in a new worker, which used to take the
// debt it found mid-epoch as the epoch's starting debt: the hedge then stopped counting the borrowed
// WETH (an unhedged short of up to MAX_USD) and the per-epoch cap started over. In a scored epoch
// (obs.epoch is set) every official regime starts with no Aave debt (rules §4.2), so a load well after
// the first block counts from zero, as agent.ts does for the basket.
const EPOCH_BLOCKS = 360;
const RELOAD_GRACE_BLOCKS = 10;
function initDebtAtStart(obs: AgentObservation, d: bigint): void {
  if (debtAtStart !== undefined) return;
  const midEpoch =
    obs.epoch !== undefined && obs.blocksRemaining !== undefined && obs.blocksRemaining < EPOCH_BLOCKS - RELOAD_GRACE_BLOCKS;
  debtAtStart = midEpoch ? 0n : d;
}
let pending: { round: number; debtBefore: bigint; want: bigint } | undefined;

function debtWei(obs: AgentObservation): bigint | undefined {
  const a = obs.protocols?.aave;
  if (!a || a.stale) return undefined;
  const d = a.borrowed?.WETH;
  return d === undefined ? undefined : BigInt(d);
}

/** WETH debt taken on since the epoch began, in WETH (0 when off or unknown). */
// (2026-11-24 final review) A block whose Aave read failed (stale) used to count no debt and no supply: the
// hedge then saw the borrowed/supplied WETH vanish and flipped its short for a block. The last good value stands in.
let lastDebtWeth = 0;
let lastSuppliedWeth = 0;

export function hedgeDebtWeth(obs: AgentObservation): number {
  if (!BORROW_SELL) return 0;
  const d = debtWei(obs);
  if (d === undefined) return lastDebtWeth;
  initDebtAtStart(obs, d);
  const extra = d - debtAtStart!;
  lastDebtWeth = extra > 0n ? Number(extra) / 1e18 : 0;
  return lastDebtWeth;
}

// (2026-11-24 final review) A supply that landed while its borrow failed (gas, liquidity) left collateral with no
// debt, and the retry supplied again each time. When the collateral already on Aave covers the step with the
// account staying near BORROW_LTV ((available + debt) >= 1.5 x (debt + step), base units of 1e8 USD), only the
// borrow goes out.
function borrowOnly(a: { availableBorrowsBase?: string; totalDebtBase?: string }, borrowUsd: number): boolean {
  const avail = Number(BigInt(a.availableBorrowsBase || "0")) / 1e8;
  const debtUsd = Number(BigInt(a.totalDebtBase || "0")) / 1e8;
  return avail >= borrowUsd && avail + debtUsd >= 1.5 * (debtUsd + borrowUsd);
}

export function borrowSellActions(
  obs: AgentObservation,
  views: MarketView[],
  fee: string,
): { actions: AgentAction[]; state: Record<string, unknown> } {
  const none = { actions: [] as AgentAction[], state: {} as Record<string, unknown> };
  if (!BORROW_SELL) return none;
  const a = obs.protocols?.aave;
  const debt = debtWei(obs);
  if (!a || debt === undefined) return none;
  initDebtAtStart(obs, debt);
  const view = views.find((v) => v.base === "WETH");
  if (!view || !(view.fair > 0)) return none;
  const top = Math.max(...view.venues.map((v) => v.price));
  const gapBps = (top / view.fair - 1) * 10000;
  if (!(gapBps >= GAP_BPS)) return none;

  const state: Record<string, unknown> = { gapBps: Math.round(gapBps) };
  if (pending) {
    // (2026-11-22 review) interest alone moves the debt up a few wei a block; count it landed only at 90% of the step
    if (debt >= pending.debtBefore + (pending.want * 9n) / 10n || obs.round - pending.round > WAIT_BLOCKS) pending = undefined;
    else return { actions: [], state: { ...state, skip: "in flight" } };
  }
  const remaining = obs.blocksRemaining;
  if (remaining !== undefined && remaining <= END_BLOCKS) return { actions: [], state: { ...state, skip: "endgame" } };
  const wethHeld = Number(BigInt(view.baseBalanceWei || "0")) / 1e18;
  if (wethHeld * view.fair >= TRIGGER_USD) return none;
  const hf = Number(BigInt(a.healthFactor || "0")) / 1e18;
  if (BigInt(a.totalDebtBase || "0") > 0n && !(hf >= MIN_HF)) return { actions: [], state: { ...state, skip: "health", hf } };
  const takenUsd = (Number(debt - debtAtStart!) / 1e18) * view.fair;
  const roomUsd = MAX_USD - takenUsd;
  const usdc = Number(BigInt(obs.balances.usdcUnits || "0")) / 1e6;
  if (usdc < MIN_USDC || roomUsd < 1000) return { actions: [], state: { ...state, skip: usdc < MIN_USDC ? "usdc" : "max", usdc: Math.round(usdc), takenUsd: Math.round(takenUsd) } };
  const borrowUsd = Math.min(STEP_USD, roomUsd, usdc * 0.9 * BORROW_LTV);
  const supplyUsd = borrowUsd / BORROW_LTV;
  const supplyUnits = BigInt(Math.floor(supplyUsd * 1e6));
  const borrowWei = BigInt(Math.floor((borrowUsd / view.fair) * 1e18));
  if (supplyUnits <= 0n || borrowWei <= 0n) return none;
  pending = { round: obs.round, debtBefore: debt, want: borrowWei };
  if (borrowOnly(a, borrowUsd))
    return {
      actions: [{ type: "aaveBorrow", asset: "WETH", amount: borrowWei.toString(), maxPriorityFeePerGasWei: fee }] as AgentAction[],
      state: { ...state, borrowOnly: true, borrowUsd: Math.round(borrowUsd), wethHeld: Number(wethHeld.toFixed(3)), takenUsd: Math.round(takenUsd) },
    };
  return {
    // The Aave Pool has no allowance on this wallet's USDC (test 58: every supply reverted "insufficient
    // allowance"): an exact approve goes first, then supply and borrow, in nonce order in one block. The two
    // later ones fail their estimate against latest and go out with the runtime's fixed dependent-tx gas.
    actions: [
      {
        type: "rawTx",
        tx: {
          to: tokenInfo("USDC" as never).address,
          data: encodeFunctionData({ abi: erc20ApproveAbi, functionName: "approve", args: [AAVE.Pool, supplyUnits] }),
        },
        maxPriorityFeePerGasWei: fee,
      },
      { type: "aaveSupply", asset: "USDC", amount: supplyUnits.toString(), maxPriorityFeePerGasWei: fee },
      { type: "aaveBorrow", asset: "WETH", amount: borrowWei.toString(), maxPriorityFeePerGasWei: fee },
    ] as AgentAction[],
    state: { ...state, supplyUsd: Math.round(supplyUsd), borrowUsd: Math.round(borrowUsd), wethHeld: Number(wethHeld.toFixed(3)), takenUsd: Math.round(takenUsd) },
  };
}

// ---- (z) borrow-buy: the mirror for a deep UP gap (2026-11-22, flag; OI_ARB_BORROW_BUY=1 turns it on) ----
//
// Why: in a spike (and the half of crash jumps that go up, flipProb 0.5) the WETH pools sit 10-30% under
// fair for ~30 blocks and the deep single leg buys with USDC. The wallet's USDC is gone within a few blocks:
// over the recorded runs 56 deep WETH buys were still 15-25k USDC short after FUND_SELL had sold the WBTC
// (spike#154 25.8k, crash#161 23.8k, spike#171 16.1k), and the rest of the gap went to whoever still had USDC.
//
// What: while a WETH venue is GAP_BPS or more under fair and the wallet holds less than TRIGGER_USD of
// USDC, supply WETH to Aave and borrow USDC worth BORROW_LTV of it (approve, supply, borrow; one block,
// nonce order). The next decide sees the USDC and the deep single leg buys WETH with it as usual.
//
// Exposure: the supplied WETH is still this wallet's (rules §4.1: Aave accounts are valued at the
// reference price), so hedgeSuppliedWeth() adds it back to the hedge's drift; the USDC debt is no base
// exposure. Health: WETH collateral against USDC debt at BORROW_LTV 0.5 sits at HF ~1.6; a further
// -22% jump leaves ~1.3. Same guards as the sell side: MIN_HF, END_BLOCKS, MAX_USD, one in flight.
export const BORROW_BUY = process.env.OI_ARB_BORROW_BUY !== "0"; // tests 60/60m: on by default (21/21 fired runs positive)
const MIN_WETH_USD = 4000;
// The buy side's own per-epoch cap (test 63): the 20k cap stopped it in all 12 spike runs of test 60m while the gap was still open.
const BUY_MAX_USD = Number(process.env.OI_ARB_BORROW_BUY_MAX_USD ?? "40000"); // tests 63/63m: 14 of 15 runs that went past 20k up, +46k

let usdcDebtAtStart: bigint | undefined;
let suppliedWethAtStart: bigint | undefined;
let pendingBuy: { round: number; debtBefore: bigint; want: bigint } | undefined;

function midEpochLoad(obs: AgentObservation): boolean {
  return obs.epoch !== undefined && obs.blocksRemaining !== undefined && obs.blocksRemaining < EPOCH_BLOCKS - RELOAD_GRACE_BLOCKS;
}

function aaveAmount(obs: AgentObservation, side: "supplied" | "borrowed", asset: "WETH" | "USDC"): bigint | undefined {
  const a = obs.protocols?.aave;
  if (!a || a.stale) return undefined;
  const v = a[side]?.[asset];
  return v === undefined ? 0n : BigInt(v);
}

/** WETH supplied to Aave since the epoch began, in WETH (0 when off or unknown). */
export function hedgeSuppliedWeth(obs: AgentObservation): number {
  if (!BORROW_BUY) return 0;
  const s = aaveAmount(obs, "supplied", "WETH");
  if (s === undefined) return lastSuppliedWeth;
  if (suppliedWethAtStart === undefined) suppliedWethAtStart = midEpochLoad(obs) ? 0n : s;
  const extra = s - suppliedWethAtStart;
  lastSuppliedWeth = extra > 0n ? Number(extra) / 1e18 : 0;
  return lastSuppliedWeth;
}

export function borrowBuyActions(
  obs: AgentObservation,
  views: MarketView[],
  fee: string,
): { actions: AgentAction[]; state: Record<string, unknown> } {
  const none = { actions: [] as AgentAction[], state: {} as Record<string, unknown> };
  if (!BORROW_BUY) return none;
  const a = obs.protocols?.aave;
  const debt = aaveAmount(obs, "borrowed", "USDC");
  if (!a || debt === undefined) return none;
  if (usdcDebtAtStart === undefined) usdcDebtAtStart = midEpochLoad(obs) ? 0n : debt;
  hedgeSuppliedWeth(obs); // fixes its baseline on the same block
  const view = views.find((v) => v.base === "WETH");
  if (!view || !(view.fair > 0)) return none;
  const bottom = Math.min(...view.venues.map((v) => v.price).filter((p) => p > 0));
  const gapBps = (1 - bottom / view.fair) * 10000;
  if (!(gapBps >= GAP_BPS)) return none;

  const state: Record<string, unknown> = { gapBps: Math.round(gapBps) };
  if (pendingBuy) {
    if (debt >= pendingBuy.debtBefore + (pendingBuy.want * 9n) / 10n || obs.round - pendingBuy.round > WAIT_BLOCKS) pendingBuy = undefined;
    else return { actions: [], state: { ...state, skip: "in flight" } };
  }
  const remaining = obs.blocksRemaining;
  if (remaining !== undefined && remaining <= END_BLOCKS) return { actions: [], state: { ...state, skip: "endgame" } };
  const usdc = Number(BigInt(obs.balances.usdcUnits || "0")) / 1e6;
  if (usdc >= TRIGGER_USD) return none;
  const hf = Number(BigInt(a.healthFactor || "0")) / 1e18;
  if (BigInt(a.totalDebtBase || "0") > 0n && !(hf >= MIN_HF)) return { actions: [], state: { ...state, skip: "health", hf } };
  const takenUsd = Number(debt - usdcDebtAtStart) / 1e6;
  const roomUsd = BUY_MAX_USD - takenUsd;
  const wethHeld = Number(BigInt(view.baseBalanceWei || "0")) / 1e18;
  const wethUsd = wethHeld * view.fair;
  if (wethUsd < MIN_WETH_USD || roomUsd < 1000)
    return { actions: [], state: { ...state, skip: wethUsd < MIN_WETH_USD ? "weth" : "max", wethUsd: Math.round(wethUsd), takenUsd: Math.round(takenUsd) } };
  const liquidity = a.poolLiquidity?.USDC !== undefined ? Number(BigInt(a.poolLiquidity.USDC)) / 1e6 : Infinity;
  const borrowUsd = Math.min(STEP_USD, roomUsd, wethUsd * 0.9 * BORROW_LTV, liquidity * 0.9);
  if (borrowUsd < 1000) return { actions: [], state: { ...state, skip: "liquidity", liquidity: Math.round(liquidity) } };
  const supplyWei = BigInt(Math.floor((borrowUsd / BORROW_LTV / view.fair) * 1e18));
  const borrowUnits = BigInt(Math.floor(borrowUsd * 1e6));
  if (supplyWei <= 0n || borrowUnits <= 0n) return none;
  pendingBuy = { round: obs.round, debtBefore: debt, want: borrowUnits };
  if (borrowOnly(a, borrowUsd))
    return {
      actions: [{ type: "aaveBorrow", asset: "USDC", amount: borrowUnits.toString(), maxPriorityFeePerGasWei: fee }] as AgentAction[],
      state: { ...state, side: "buy", borrowOnly: true, borrowUsd: Math.round(borrowUsd), usdc: Math.round(usdc), takenUsd: Math.round(takenUsd) },
    };
  return {
    actions: [
      {
        type: "rawTx",
        tx: {
          to: tokenInfo("WETH" as never).address,
          data: encodeFunctionData({ abi: erc20ApproveAbi, functionName: "approve", args: [AAVE.Pool, supplyWei] }),
        },
        maxPriorityFeePerGasWei: fee,
      },
      { type: "aaveSupply", asset: "WETH", amount: supplyWei.toString(), maxPriorityFeePerGasWei: fee },
      { type: "aaveBorrow", asset: "USDC", amount: borrowUnits.toString(), maxPriorityFeePerGasWei: fee },
    ] as AgentAction[],
    state: { ...state, side: "buy", supplyUsd: Math.round(borrowUsd / BORROW_LTV), borrowUsd: Math.round(borrowUsd), usdc: Math.round(usdc), takenUsd: Math.round(takenUsd) },
  };
}

