// (h) Liquidations (2026-11-13; OI_ARB_LIQUIDATE=0 turns them off).
//
// Since the 11/10 update every official regime stages the same victim cohort before the first block
// (ADR 0029 Amendment 2): two Aave accounts at HF 1.10 (5 WETH supplied, USDC borrowed) and two Liquity
// Troves at ICR 1.20. The environment hands their addresses to every agent (ERIS_LIQUIDATION_VICTIMS /
// ERIS_LIQUITY_VICTIMS). They break on a fall of ~9% (Aave) or ~8% (Liquity): crash's downward gaps,
// lending-incident and cdp-incident, now and then the random walk. Liquidating is first come first
// served, so this runs early in decide and bids a tip over the competitors it can afford to beat.
//
// Aave: the account data is read off the hot path (not awaited, once per block), and the health factor
// is carried forward to this block by the move of the WETH fair price since the read (the collateral is
// WETH, the debt USDC, so HF scales with the WETH price). When it is under 1 the liquidation goes out as
// approve(exact) + liquidationCall in one bundle. A wrong guess reverts and costs only the gas tip.
// The WETH seized is sold back to USDC once the victim's debt is seen to have dropped: holding it would
// be a directional position this strategy does not want.
//
// Liquity: the observation names the riskiest Trove and its ICR. Under the MCR, the victims (and that
// Trove) go to liquidateTroves; Troves that are not liquidatable are skipped by the contract. The
// caller earns the gas compensation (200 eUSD) and 0.5% of the collateral per Trove.
import { encodeFunctionData, erc20Abi, parseAbi, type Address } from "viem";
import type { AgentContext, AgentObservation } from "@eris/sdk";
import { AAVE, TOKENS } from "@eris/sdk/constants.js";
import { BACKGROUND_READ_DEADLINE_MS, withDeadline } from "./safety.js";

export const LIQUIDATE = process.env.OI_ARB_LIQUIDATE !== "0";
// No new liquidation this close to the end: the seized WETH could not be sold back in time.
const LIQ_END_BLOCKS = 10;
// Below this predicted HF the liquidation goes out. (1126e) was 0.998: an account hovering at HF 0.999 for
// 20 blocks (launch#302, vuln#303) went to the rival liquidator at 0.1 gwei while this one waited. Test 94
// (24 liquidation regimes, seeds 300-303 against t92d): liquidations won 30 -> 35, the rival's 7 -> 3, reverts 5 -> 6.
const AAVE_TRIGGER_HF = Number(process.env.OI_ARB_LIQ_TRIGGER_HF ?? "1.0");
// Aave lets the whole debt be repaid under this HF, half of it above (CLOSE_FACTOR_HF_THRESHOLD).
const FULL_CLOSE_HF = 0.95;
// Liquidation bonus on WETH collateral (Arbitrum's 5%), for the expected profit the tip is capped by.
const AAVE_BONUS = 0.05;
// Share of the USDC on hand one liquidation may use.
const MAX_USDC_SHARE = 0.9;
// After a send, wait this many blocks before sending for the same victim again.
const RESEND_BLOCKS = 2;
// Liquity caller reward per Trove: 200 eUSD + 0.5% of the collateral (only used for the tip cap).
const LIQUITY_REWARD_USD = 250;
// Share of the expected reward the tip may take: a liquidation is winner-takes-all.
export const LIQ_TIP_FRAC = Number(process.env.OI_ARB_LIQ_TIP_FRAC ?? "0.6"); // (1126f) was 0.2
// Gas the tip is paid on.
export const AAVE_LIQ_GAS = 450_000n;
export const LIQUITY_LIQ_GAS = 900_000n;
// (2026-11-15 safety review) An Aave read older than this many blocks does not trigger a liquidation.
// Reads are started every block; when they stop arriving (RPC trouble, 429) the HF carried forward by the
// WETH price alone does not know that a rival has already liquidated the victim, and the old code kept
// re-sending a tipped liquidation every RESEND_BLOCKS that could only revert.
const AAVE_READ_MAX_AGE_BLOCKS = 4n;
// (2026-11-15 safety review) Cost of turning the seized WETH back into USDC (venue fee + the sale's
// slippage bound), and the least a liquidation must clear after it and the tip. With the 5% bonus and the
// tip capped at LIQ_TIP_FRAC of it, this never binds today; it is the explicit check that it pays.
const AAVE_EXIT_COST = 0.013;
const MIN_LIQ_NET_USD = 1;

const poolAbi = parseAbi([
  "function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)",
  "function liquidationCall(address collateralAsset, address debtAsset, address user, uint256 debtToCover, bool receiveAToken)",
  "event LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed user, uint256 debtToCover, uint256 liquidatedCollateralAmount, address liquidator, bool receiveAToken)",
]);

function addresses(name: string): Address[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is Address => /^0x[0-9a-fA-F]{40}$/.test(s));
}
const LIQ_FULL = process.env.OI_ARB_LIQ_FULL !== "0"; // test 61: on by default
const LIQ_SELL_TIP = process.env.OI_ARB_LIQ_SELL_TIP === "1";
const LIQ_SELL_STAKE = Number(process.env.OI_ARB_LIQ_SELL_STAKE ?? "0.02");
const AAVE_VICTIMS = addresses("ERIS_LIQUIDATION_VICTIMS");
const LIQUITY_VICTIMS = addresses("ERIS_LIQUITY_VICTIMS");

type AaveRead = {
  block: bigint;
  hf: number; // 1e18-scaled HF as a number
  debtUsd: number; // the base currency is USD with 8 decimals
  collUsd: number;
  fairAtRead: number; // WETH fair when the read was started
};
// Kept on globalThis like the hedge's record (it lives as long as the worker).
type LiqState = {
  reads: Record<string, AaveRead | undefined>;
  fetching: boolean;
  sentRound: Record<string, number | undefined>;
  // A sent Aave liquidation waiting to be seen: the debt before it and the WETH it should seize.
  pending: Record<string, { round: number; block: bigint } | undefined>;
  // WETH (wei) seized and not sold yet.
  toSellWei: bigint;
  lastSaleRound?: number;
  won?: number;
};
function liqState(): LiqState {
  const g = globalThis as unknown as Record<string, LiqState>;
  return (g.__oiArbLiquidation ??= {
    reads: {},
    fetching: false,
    sentRound: {},
    pending: {},
    toSellWei: 0n,
  });
}

function refreshAave(obs: AgentObservation, ctx: AgentContext): void {
  const st = liqState();
  if (st.fetching || AAVE_VICTIMS.length === 0) return;
  st.fetching = true;
  const fair = obs.fairPriceUsdcPerWeth;
  const block = BigInt(obs.blockNumber);
  const self = ctx.address.toLowerCase();
  // Every read has a deadline so `fetching` is cleared even when a request hangs (safety.ts).
  const reads = AAVE_VICTIMS.map((victim) =>
    withDeadline(
      ctx.publicClient.readContract({ address: AAVE.Pool as Address, abi: poolAbi, functionName: "getUserAccountData", args: [victim], blockNumber: block }),
      BACKGROUND_READ_DEADLINE_MS,
      false,
    )
      .then((r) => {
        const acc = r as readonly bigint[];
        st.reads[victim.toLowerCase()] = {
          block,
          hf: Number(acc[5]) / 1e18,
          debtUsd: Number(acc[1]) / 1e8,
          collUsd: Number(acc[0]) / 1e8,
          fairAtRead: fair,
        };
      })
      .catch(() => undefined),
  );
  // (2026-11-13 red-team review) A sent liquidation counts as ours only from Aave's own record of it with
  // this wallet as the liquidator: a rival landing first also lowers the victim's debt, and selling WETH
  // on that would sell our own basket. The amount sold is the collateral the record says we received.
  const landed = Object.entries(st.pending).map(([victim, pend]) =>
    !pend
      ? Promise.resolve()
      : withDeadline(
          ctx.publicClient.getLogs({
            address: AAVE.Pool as Address,
            event: poolAbi.find((x) => x.type === "event" && x.name === "LiquidationCall") as never,
            args: { user: victim as Address } as never,
            fromBlock: pend.block,
            toBlock: block,
          }),
          BACKGROUND_READ_DEADLINE_MS,
          false,
        )
          .then((logs) => {
            for (const log of logs as unknown as Array<{ args: { liquidator?: string; liquidatedCollateralAmount?: bigint } }>) {
              if (log.args.liquidator?.toLowerCase() !== self) continue;
              st.toSellWei += log.args.liquidatedCollateralAmount ?? 0n;
              st.pending[victim] = undefined;
              st.won = (st.won ?? 0) + 1;
            }
          })
          .catch(() => undefined),
  );
  void Promise.all([...reads, ...landed]).finally(() => {
    st.fetching = false;
  });
}

export type TipFn = (expectedUsd: number, gas: bigint) => { fee: string; log?: Record<string, unknown> };

/**
 * The liquidation transactions to send this block (through ctx.submit, out of band like the hedge),
 * and what was looked at.
 */
export function liquidationActions(
  obs: AgentObservation,
  ctx: AgentContext,
  fee: string,
  tip: TipFn,
): { actions: Record<string, unknown>[]; state: Record<string, unknown> } {
  const actions: Record<string, unknown>[] = [];
  const state: Record<string, unknown> = {};
  if (!LIQUIDATE) return { actions, state };
  const st = liqState();
  const round = obs.round;
  const fair = obs.fairPriceUsdcPerWeth;
  const remaining = obs.blocksRemaining;
  const mayStart = remaining === undefined || remaining > LIQ_END_BLOCKS;
  let usdcLeft = BigInt(obs.balances.usdcUnits || "0");

  // ---- Aave ----
  for (const victim of AAVE_VICTIMS) {
    const key = victim.toLowerCase();
    const read = st.reads[key];
    const pend = st.pending[key];
    // Landing is confirmed in refreshAave from Aave's LiquidationCall record; past this it was lost.
    if (pend && round - pend.round > 6) st.pending[key] = undefined;
    if (!read || read.debtUsd <= 0 || !(read.fairAtRead > 0)) continue;
    // (2026-11-22) HF 0 is an account with no collateral left (bad debt): nothing to seize. crash#188 (t61) sent
    // 118 liquidations at a $142 remainder, one every RESEND_BLOCKS to the bell.
    if (!(read.hf > 0)) continue;
    const age = BigInt(obs.blockNumber) - read.block;
    if (age > AAVE_READ_MAX_AGE_BLOCKS) {
      if (read.hf * (fair / read.fairAtRead) < 1.05)
        state[`aave:${key.slice(0, 8)}`] = { stale: Number(age), readHf: +read.hf.toFixed(4) };
      continue;
    }
    const predHf = read.hf * (fair / read.fairAtRead);
    if (predHf < 1.05) state[`aave:${key.slice(0, 8)}`] = { hf: +predHf.toFixed(4), readHf: +read.hf.toFixed(4), debt: Math.round(read.debtUsd) };
    if (!mayStart || predHf >= AAVE_TRIGGER_HF) continue;
    const last = st.sentRound[key];
    if (last !== undefined && round - last < RESEND_BLOCKS) continue;
    // (2026-11-22, flag; OI_ARB_LIQ_FULL=1) ask for the whole debt: Aave caps debtToCover at what its close factor
    // allows when the call lands (100% under HF 0.95, else 50%), and the HF at landing is often lower than the
    // predicted one in a falling market. crash#158 (t58a): predicted 0.99, sent 50%, HF 0.90 on landing, and the
    // rival liquidator took the other half in the same block with uint max. The approve covers the same amount.
    const closeFrac = LIQ_FULL || predHf < FULL_CLOSE_HF ? 1 : 0.5;
    let units = BigInt(Math.floor(read.debtUsd * closeFrac * 1e6));
    const room = BigInt(Math.floor(Number(usdcLeft) * MAX_USDC_SHARE));
    if (units > room) units = room;
    if (units < 100_000_000n) continue; // under 100 USDC is not worth a race
    const repayUsd = Number(units) / 1e6;
    // Checked before the tip is priced (pricing it counts it against the budget): the most the tip may
    // take is LIQ_TIP_FRAC of the bonus.
    const netUsd = repayUsd * (AAVE_BONUS * (1 - LIQ_TIP_FRAC) - AAVE_EXIT_COST);
    if (!(netUsd >= MIN_LIQ_NET_USD)) {
      state[`aave:${key.slice(0, 8)}`] = { skip: "does not pay after exit and tip", netUsd: +netUsd.toFixed(2) };
      continue;
    }
    const t = tip(repayUsd * AAVE_BONUS, AAVE_LIQ_GAS);
    actions.push({
      type: "rawBundle",
      txs: [
        {
          to: TOKENS.USDC.address,
          data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [AAVE.Pool as Address, units] }),
        },
        {
          to: AAVE.Pool,
          data: encodeFunctionData({
            abi: poolAbi,
            functionName: "liquidationCall",
            args: [TOKENS.WETH.address as Address, TOKENS.USDC.address as Address, victim, units, false],
          }),
        },
      ],
      reason: `liquidate aave ${victim} (predicted hf ${predHf.toFixed(4)})`,
      maxPriorityFeePerGasWei: t.fee,
    });
    st.sentRound[key] = round;
    st.pending[key] = { round, block: BigInt(obs.blockNumber) };
    usdcLeft -= units;
    state[`aave:${key.slice(0, 8)}`] = { sent: Math.round(repayUsd), hf: +predHf.toFixed(4), tip: t.log ?? { gwei: Number(t.fee) / 1e9 } };
  }

  // Sell the seized WETH (never more than the wallet holds).
  if (st.toSellWei > 0n) {
    const weth = BigInt(obs.balances.wethWei || "0");
    const amount = st.toSellWei < weth ? st.toSellWei : weth;
    if (amount > 10n ** 15n) {
      // (ab, 2026-11-23 lending report, flag OI_ARB_LIQ_SELL_TIP=1) the sale went out at the default 0.1 gwei and
      // lost the race to the rival liquidator dumping its own seizure (t62 lending 2255: 0.10 gwei at i24 reverted,
      // the old run's same sale filled +2.4k). Priced like a liquidation on LIQ_SELL_STAKE of the sale's value.
      let saleFee = fee;
      if (LIQ_SELL_TIP && obs.fairPriceUsdcPerWeth > 0) {
        const t = tip(((Number(amount) / 1e18) * obs.fairPriceUsdcPerWeth) * LIQ_SELL_STAKE, 200_000n);
        saleFee = t.fee;
        state.sellTip = t.log ?? { gwei: Number(t.fee) / 1e9 };
      }
      actions.push({
        type: "swap",
        tokenIn: "WETH",
        amountIn: amount.toString(),
        slippageBps: 100,
        maxPriorityFeePerGasWei: saleFee,
        reason: "sell WETH seized in a liquidation",
      });
      state.sellWeth = Number(amount) / 1e18;
      st.lastSaleRound = round;
    }
    st.toSellWei = 0n;
  }

  // ---- Liquity ----
  const liquity = (obs.protocols as Record<string, unknown> | undefined)?.liquity as
    | { mcr?: number; riskiestTrove?: { owner: string; icr: number } }
    | undefined;
  const riskiest = liquity?.riskiestTrove;
  if (mayStart && liquity && riskiest && typeof liquity.mcr === "number" && riskiest.icr < liquity.mcr) {
    const last = st.sentRound.liquity;
    if (last === undefined || round - last >= RESEND_BLOCKS) {
      const borrowers = [...new Set([riskiest.owner, ...LIQUITY_VICTIMS].map((a) => a.toLowerCase()))];
      const t = tip(LIQUITY_REWARD_USD * borrowers.length, LIQUITY_LIQ_GAS);
      actions.push({
        type: "liquityLiquidate",
        borrowers,
        maxPriorityFeePerGasWei: t.fee,
        reason: `liquidate liquity troves (riskiest icr ${riskiest.icr.toFixed(4)})`,
      });
      st.sentRound.liquity = round;
      state.liquity = { sent: borrowers.length, icr: +riskiest.icr.toFixed(4), tip: t.log ?? { gwei: Number(t.fee) / 1e9 } };
    }
  } else if (riskiest && typeof liquity?.mcr === "number" && riskiest.icr < liquity.mcr + 0.05) {
    state.liquity = { icr: +riskiest.icr.toFixed(4) };
  }

  // The next block's read (after deciding, so it never delays this block's sends).
  refreshAave(obs, ctx);
  return { actions, state };
}

/**
 * True while a liquidation is in flight or its WETH was just sold: the hedge then opens nothing, so it
 * does not short the seized WETH that the sale is about to remove anyway.
 */
export function liquidationBusy(round: number): boolean {
  if (!LIQUIDATE) return false;
  const st = liqState();
  if (st.toSellWei > 0n) return true;
  if (Object.values(st.pending).some((p) => p !== undefined)) return true;
  return st.lastSaleRound !== undefined && round - st.lastSaleRound <= 3;
}
