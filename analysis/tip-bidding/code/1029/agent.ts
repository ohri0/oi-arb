/**
 * oi-arb: multi-arb (base-agnostic cross-venue arbitrage, ADR 0013) with three changes, each made
 * from what the backtest logs showed rather than from a guess.
 *
 * Unchanged from multi-arb:
 *   1) 2-leg delta-neutral arbitrage first: when the cross-venue spread for some base exceeds both
 *      venue fees + SAFETY_MARGIN_BPS, buy on the cheapest venue and sell on the richest as one bundle.
 *   2) Otherwise a single-leg swap that pulls the (base, venue) most deviated from fair back toward fair.
 *   Same thresholds, same sizing (2.5%..25% of the balance, scaled by the edge), same slippage bounds.
 *
 * What changed, and why (backtest 2026-10-24, 6 regimes x seed 101):
 *   a) Fast-market gate. The fair price arrives one block late, so when it is moving fast the "gap"
 *      a single-leg trade fires on is partly the move the oracle has not caught up with yet. oi-safe's
 *      fills decided while fair moved >= 200 bps over 3 blocks lost -172 USDC 10 blocks later, and its
 *      reverts (40-50% of txs in crash / spike / lending) all came from those windows. The gate is set
 *      well above normal: in calm the per-block fair move is ~20 bps at the median and 43 bps at the
 *      worst, so it never fires there. Only single legs are gated by default -- the 2-leg bundle never
 *      reads fair, so the late oracle cannot pick it off *if both legs fill*.
 *      OI_ARB_GATE_BUNDLES=1 gates bundles too (under test, 2026-10-26). The two legs are separate txs:
 *      in cdp-incident#101 WETH fell 13% in a few blocks, the sell leg on the "rich" venue reverted
 *      (another arb had already pulled it down) while the buy leg filled, four blocks running
 *      (1730-1733), leaving WETH bought ~13% over fair: about -1,700 USDC, the only run of 24 whose
 *      trades lost at the fill. Half-filled bundles came in fast regimes (cdp-incident 7+3, whale 6+4).
 *      Single legs on gaps >= BIG_GAP_BPS go through the gate, with a wider band for those legs only
 *      (default since 2026-10-26; OI_ARB_BIG_GAP_BYPASS=0 turns it off; see BIG_GAP_*).
 *   b) Inventory band. multi-arb's trades made money at the fill in every regime (calm: +2195 USDC),
 *      but the single legs walked the wallet away from its starting basket (calm: 7.1 WETH long) and
 *      the market's move on that one-sided holding cost more than the trades made (calm: -2499,
 *      alpha -314). Single legs now keep each base within MAX_DRIFT_FRAC of the starting holding, as a
 *      share of the starting wallet value. A leg that moves back toward the basket is never blocked.
 *      The default, "rebalance", also prefers those legs and lets them fire on a slightly smaller gap
 *      (see REBALANCE_*). It won over "cap" (band only; OI_ARB_INVENTORY_MODE=cap) in 9 of 12 backtest
 *      scenarios (6 regimes x 2 seeds, both frozen): score 57.2 vs 48.1. Undoing drift early frees
 *      band room, so it kept 1.75x the trade edge (+18.8k vs +10.7k USDC) for similar drift (-11.2k vs -9.1k).
 *   c) Endgame. No new transactions in the last END_QUIET_BLOCKS blocks of the epoch: a tx sent then
 *      can land after the bell, and every spot holding is valued at fair anyway, so there is nothing to
 *      unwind.
 *   d) GMX hedge (default since 2026-10-27; OI_ARB_GMX_HEDGE=0 turns it off). The band bounds
 *      the drift but does not pay for it: drift was the largest loss in every backtest (-20.0k over 12
 *      fast and calm runs with big-gap legs on). Once a base is HEDGE_OPEN_USD off the basket, a perp
 *      on GMX takes the opposite side so the market's move on the drift is offset; see HEDGE_*.
 *   e) Pair in one transaction (OI_ARB_ATOMIC_PAIR=1; off by default, under test since 2026-10-27). The
 *      bundle's two legs go through this agent's own contract (contracts/PairArb.sol, pairArb.ts) as one
 *      call that reverts unless it makes money, so a half-filled pair cannot happen. OI_ARB_FLASH_PAIR=1
 *      also lets a pair the wallet's sizing cannot fill run on an Aave flash loan. Whenever the contract
 *      is not usable -- a revised strategy may not call it -- the pair goes out as the bundle, as before.
 *      By default (since 2026-10-27; OI_ARB_BIG_FLASH=0 turns it off) the contract is used for big flash
 *      pairs only: the bundle as before, and a flash loan when its quote clears
 *      OI_ARB_BIG_FLASH_MIN_USDC (500 by default).
 *   f) Tip bidding (default since 2026-10-28; OI_ARB_TIP_BID=0 turns it off). On a wide spread the
 *      pair and the flash call bid just over the competitors' swap tips, under a cap: 5% of the expected
 *      profit, 5 gwei, 0.05 ETH per epoch. See TIP_*.
 */
import type { AgentAction, AgentContext, AgentObservation } from "@eris/sdk";
import { marketViews, type MarketView } from "../lib/markets.js";
import { BALANCER, UNISWAP } from "@eris/sdk/constants.js";
import { marketFor } from "@eris/sdk/markets.js";
import { pairContract, planAtomicPair } from "./pairArb.js";

// Profitability margin (bps). 2-leg trades only when spread exceeds "both venue fees + this", and single-leg
// only when the fair gap exceeds "that venue's fee + this". Without it (gap < cost) it loses to fees and
// bleeds systematically (measured -1490 USDC on 2-leg and -1650 USDC on single-leg in a 60-block calm regime
// -> ignoring cost is a design bug). Also serves as a safety margin for expected slippage/price-impact.
const SAFETY_MARGIN_BPS = 50;
const MIN_SIZE_BPS = 250;
const MAX_SIZE_BPS = 2500;
const SPREAD_GAIN = 200_000; // linear gain from spread -> size
const GAP_GAIN = 200_000;
const LEG_SLIPPAGE_BPS = 120; // slightly loose for 2-leg to account for cross-venue movement
const SINGLE_SLIPPAGE_BPS = 75;

// (a) Skip new single legs on a base whose fair moved this much within the last FAST_LOOKBACK_BLOCKS.
const FAST_MOVE_BPS = 200;
const FAST_LOOKBACK_BLOCKS = 3;
// (a, bundles) Whether the same gate also pauses 2-leg bundles on that base.
const GATE_BUNDLES = process.env.OI_ARB_GATE_BUNDLES === "1";
// (b) How far a base may drift from the starting holding through single legs, as a share of the
// starting wallet value. multi-arb reached ~28% (7 WETH on a ~76k wallet); oi-safe ran at 5%.
const MAX_DRIFT_FRAC = 0.1;
// (b, rebalance mode) A leg back toward the basket counts as restoring once the base is this far off
// it (smaller drift is noise from the 2-leg residue). Restoring legs win over other single legs and
// may fire on a margin this much smaller than SAFETY_MARGIN_BPS -- never below the venue fee itself.
// Their size is capped at the drift they undo, so the discount cannot carry the wallet past the basket.
const REBALANCE_MIN_DRIFT_FRAC = 0.02;
const REBALANCE_DISCOUNT_BPS = 20;
// (a+b, big gaps) On by default; OI_ARB_BIG_GAP_BYPASS=0 turns it off. A single leg whose gap is at least
// BIG_GAP_BPS fires even while the fast-market gate is closed, and may carry the base up to
// BIG_GAP_DRIFT_FRAC off the basket instead of MAX_DRIFT_FRAC.
// Why: over 10 fast-regime runs venue-arb (no gate, no band) made 42.6k of its 48.9k fill edge on gaps
// >= 200 bps, 29.1k of it on fills decided in a fast market -- the part the gate makes oi-arb skip (+0.6k).
// Fair moved against those fills afterwards (-10.1k over the next 10 blocks), but they stayed net positive:
// in a crash the venues lag fair by whole percents, which is more than the late oracle takes back.
// Gaps under 30 bps lost money for both agents, so only big gaps get through; the bar for smaller ones is
// unchanged. Still fail closed while there is no history (move === undefined).
// Why 2x the band: venue-arb's crash drift reached -8.3k with no band at all; 0.2 of the wallet (~15k)
// lets a run of big-gap legs in one direction go on for a few blocks without leaving the drift unbounded.
// Getting back: with rebalance mode the extra drift is undone by the existing restoring legs (they rank
// first and fire on the discounted line, sized to the drift and no further). Those are ordinary single
// legs, so they wait for the gate to reopen unless their own gap is big -- buying back into the crash at a
// small gap is exactly the pick-off the gate exists for. Until then the band blocks further legs in the
// same direction, because the room is measured against MAX_DRIFT_FRAC again for anything below BIG_GAP_BPS.
// Made the default on 2026-10-26: on new seeds 103/104 x 6 fast and calm regimes (frozen vs frozen) it
// scored 57.43 against 49.13 without it, ahead in 10 of 12 scenarios, with the spread of T nearly halved
// (4.35 vs 8.25). Fast-market fill edge went from +0.6k to +12.8k, drift from -13.8k to -20.0k.
const BIG_GAP_BYPASS = process.env.OI_ARB_BIG_GAP_BYPASS !== "0";
const BIG_GAP_BPS = 200;
const BIG_GAP_DRIFT_FRAC = 0.2;
// (c) No new transactions once this few blocks remain.
const END_QUIET_BLOCKS = 6;

// (d) GMX hedge. A perp opposite each base's drift (held - basket, the same figure the band reads).
// Why: replaying a 2-block-late perp against the drift on 34 recorded runs removed ~90% of it, for a
// 0.04-0.06% position fee on each side. Only the drift is hedged -- never more than it, never in its
// direction -- so the perp cannot become a position of its own.
// Made the default on 2026-10-27: on new seeds 105/106 x crash/spike/lending/cdp/cex-drift/calm (frozen vs
// frozen) it scored 58.83 against 51.13 without it, ahead in 10 of 12 scenarios. The perp offset 13.4k of
// the 16.5k drift for ~1k of GMX fees; all 550 GMX txs succeeded and no position was open at the end.
const GMX_HEDGE = process.env.OI_ARB_GMX_HEDGE !== "0";
// Open (or grow) once a base is this far off the basket, in USD. Smaller drift is the 2-leg residue
// and the restoring legs' job; a hedge on it would pay two position fees to offset a few dollars.
const HEDGE_OPEN_USD = 3000;
// Close once the drift is back under this. The gap to HEDGE_OPEN_USD keeps a drift sitting near the
// line from opening and closing every block (each round trip pays the fee twice).
const HEDGE_CLOSE_USD = 1500;
// Resize only when the perp is this far from where it should be, for the same reason.
const HEDGE_STEP_USD = 1500;
// Perp size / USDC collateral. At 2x the hedge is liquidated only on a ~45% move against it, which no
// regime has shown (the worst crash was ~13% in a few blocks). GMX cannot see that the spot drift
// offsets the perp, so it liquidates on the perp's own numbers; a higher leverage would make that real.
const HEDGE_LEVERAGE = 2;
// Total USDC posted on GMX, across both bases, as a share of the starting wallet (~7.6k on ~76k, i.e.
// up to ~15k of perp). Collateral leaves the USDC the arbitrage sizes from, so this is also a cap on
// how much the hedge can starve the trades.
const HEDGE_MAX_COLLATERAL_FRAC = 0.1;
// One order's collateral may use at most this share of the USDC on hand: the spot leg sent in the
// same block sizes off the same balance (at most 25% of it), so both together stay inside it.
const HEDGE_MAX_USDC_SHARE = 0.5;
// Every GMX order carries a 0.03 ETH execution fee (almost all refunded); keep gas on top of it.
const HEDGE_MIN_ETH_WEI = 50_000_000_000_000_000n;
// From this many blocks before the end no hedge is opened or grown, and every open one is closed. A
// GMX order needs a block to be mined and another for the keeper to execute it; an order still in the
// OrderVault at the bell is worth 0, collateral included, so the close starts with room for retries.
const HEDGE_END_BLOCKS = 15;
// No hedge is opened or grown once this few blocks remain (shrinking and closing go on). One opened later
// is closed again at HEDGE_END_BLOCKS a few blocks after it lands, paying both fees for almost no cover:
// the smoke run opened one 16 blocks before the end and closed it two blocks later.
const HEDGE_LAST_OPEN_BLOCKS = 30;
// GMX orders execute in two steps (create, then the keeper's execute), so a position shows up in the
// observation a couple of blocks after the order is sent. Until it does, nothing more is sent for that
// base: sizing off the observation alone re-sends the same order and doubles the hedge. After this
// many blocks without a change the order is taken as cancelled (GMX refunds it) and the hedge resumes.
const HEDGE_PENDING_TTL_BLOCKS = 4;

// (e) Pair in one transaction through PairArb, and flash loans for pairs the wallet cannot fund. Both
// need the contract, and only the strategy the participant shipped may deploy or call it: the runtime
// refuses both from a revised strategy (runtime/rawTxGuard.ts). A revision runs as an executor in a vm
// context that has no `process`, so SHIPPED_RUNTIME is false there and the pair goes out as the bundle.
const ATOMIC_PAIR = process.env.OI_ARB_ATOMIC_PAIR === "1";
const FLASH_PAIR = ATOMIC_PAIR && process.env.OI_ARB_FLASH_PAIR === "1";
// Big flash pairs only, the bundle otherwise (default since 2026-10-27; OI_ARB_BIG_FLASH=0 turns it off,
// and ATOMIC_PAIR replaces it). Seeds 107/108: the self-funded call reverted 77% of the time and cost 3.3
// points; flash pairs quoted at 100 USDC or more filled 24 of 29. Seeds 109/110: 58.10 against 53.13,
// +25 points in whale and level elsewhere. The net was raised from 100 to 500 USDC on 2026-10-28: over
// seeds 109-111 quotes of 500 or more filled 13 of 13, those of 100-500 only 22 of 39, and a reverted flash
// gives up that block's bundle (vuln#111 lost 8.7 points on two such reverts; whale's gain came from 500+).
const BIG_FLASH = !ATOMIC_PAIR && process.env.OI_ARB_BIG_FLASH !== "0";
const BIG_FLASH_MIN_UNITS = BigInt(Math.round(Number(process.env.OI_ARB_BIG_FLASH_MIN_USDC ?? "500") * 1e6));
// Below this venue spread the flash quote is not even taken: quoting costs a block's bundle its place
// (spike#109/110: the bundle landed 1-1.5 places later and lost 6-9 points with no flash sent). Over 360
// quotes at seeds 107-110, none under 180 bps of spread reached 100 USDC (the best was 70 at 160-180).
// Raised from 160 to 400 bps on 2026-10-28: a quote still delays the bundle by 10-20 ms, and at seed 112
// the twin without quotes landed first in 93 of 101 quoted blocks (lending-incident -13, vuln -9, crash -7
// with no flash sent). Over 411 quotes at seeds 109-112, all 17 that reached 500 USDC had 584 bps or more,
// none of the 394 under 500 bps did.
const BIG_FLASH_MIN_SPREAD_BPS = Number(process.env.OI_ARB_BIG_FLASH_MIN_SPREAD_BPS ?? "400");
const SHIPPED_RUNTIME = typeof process !== "undefined";

// (f) Tip bidding (default since 2026-10-28; OI_ARB_TIP_BID=0 turns it off). Within a block txs are
// ordered by tip, equal tips by arrival. Every agent at seed 112 sent 0.1 gwei and the informed flow
// 0.15-0.2, so a bundle landed behind the flow and level with the other arbs. On a wide spread the pair
// and the flash call bid just over the highest tip other senders put on venue swaps, never under
// TIP_FLOOR_WEI (ahead of the flow). obs.competition is not used: its maximum is the GMX keeper's 50 gwei
// in ~60% of blocks. THE CAP: tip x gas <= TIP_MAX_FRAC of the expected profit, never above TIP_ABS_CAP_WEI,
// and no more than TIP_EPOCH_BUDGET_WEI over the epoch. When the competitors are above the cap the
// default fee goes out instead: paying more and still landing behind is the worst case.
const TIP_BID = process.env.OI_ARB_TIP_BID !== "0";
const TIP_MAX_FRAC = Number(process.env.OI_ARB_TIP_MAX_FRAC ?? "0.05");
const TIP_MIN_SPREAD_BPS = Number(process.env.OI_ARB_TIP_MIN_SPREAD_BPS ?? "150");
const TIP_ABS_CAP_WEI = 5_000_000_000n;
const TIP_EPOCH_BUDGET_WEI = 50_000_000_000_000_000n;
const TIP_FLOOR_WEI = 210_000_000n;
const TIP_STEP_WEI = 10_000_000n;
// Gas the tip is paid on: two legs of ~134k, the flash call ~410k (seeds 109-113), with some room.
const TIP_BUNDLE_GAS = 300_000n;
const TIP_FLASH_GAS = 450_000n;
// Competitor tips come from the last TIP_WINDOW blocks read, and only from swaps (Uniswap
// exactInputSingle, Balancer swap, Curve exchange) on the venues this agent trades on.
const TIP_WINDOW = 10;
const SWAP_SELECTORS = new Set(["0x414bf389", "0x52bbbe29", "0x3df02124", "0x5b41b908"]);

type InventoryMode = "cap" | "rebalance";
const INVENTORY_MODE: InventoryMode =
  process.env.OI_ARB_INVENTORY_MODE === "cap" ? "cap" : "rebalance";

// Convert a base amount (base units) to a number by dividing by decimals (for USD conversion; an estimate is enough).
function baseToFloat(amountBaseWei: bigint, decimals: number): number {
  return Number(amountBaseWei) / 10 ** decimals;
}
function floatToBase(amount: number, decimals: number): bigint {
  return BigInt(Math.max(0, Math.floor(amount * 10 ** decimals)));
}

type TwoLeg = {
  base: string;
  spread: number;
  cheap: MarketView["venues"][number];
  rich: MarketView["venues"][number];
  usdcIn: bigint;
  baseSell: bigint;
  netEdge: number;
};

type SingleLeg = {
  base: string;
  venue: MarketView["venues"][number];
  gapAbs: number;
  tokenIn: string;
  amountIn: bigint;
  restoring: boolean;
};

// Module state. If the worker is recreated (after a decide timeout) both are rebuilt from the
// current block: the basket is re-captured, and single legs wait FAST_LOOKBACK_BLOCKS for history.
let start: { bases: Record<string, number>; walletUsdc: number } | undefined;
const fairHistory = new Map<string, Array<{ round: number; fair: number }>>();

// Largest fair move (bps) over the last FAST_LOOKBACK_BLOCKS, or undefined while there is not yet
// enough history to tell -- which the caller treats as fast (fail closed).
function recentMoveBps(base: string, round: number, fair: number): number | undefined {
  const hist = fairHistory.get(base) ?? [];
  const window = hist.filter((h) => h.round < round && h.round >= round - FAST_LOOKBACK_BLOCKS);
  if (!hist.some((h) => h.round <= round - FAST_LOOKBACK_BLOCKS)) return undefined;
  let worst = 0;
  for (const h of window) worst = Math.max(worst, Math.abs(fair / h.fair - 1) * 10_000);
  return worst;
}

function recordFair(base: string, round: number, fair: number): void {
  const hist = fairHistory.get(base) ?? [];
  if (hist.length === 0 || hist[hist.length - 1].round < round) hist.push({ round, fair });
  while (hist.length > FAST_LOOKBACK_BLOCKS + 2) hist.shift();
  fairHistory.set(base, hist);
}

// ---- (f) tip bidding ----

// Highest competitor swap tip per block read, newest last. Read off the hot path: the block is fetched
// without awaiting it, and only in blocks where no bid goes out, so it never delays a bid (a quote's 10-20
// ms already cost blocks at seed 112). In a run of bid blocks the last values read are used.
const tipSeen: Array<{ block: bigint; maxWei: bigint }> = [];
let tipFetching = false;
// Tips sent this epoch (gas estimate x tip), against TIP_EPOCH_BUDGET_WEI.
let tipSpentWei = 0n;

function venueTargets(views: MarketView[]): Set<string> {
  const targets = new Set([UNISWAP.swapRouter.toLowerCase(), BALANCER.vault.toLowerCase()]);
  for (const view of views) {
    const pool = marketFor("curve", view.base)?.curve?.pool;
    if (pool) targets.add(pool.toLowerCase());
  }
  return targets;
}

function readCompetitorTips(obs: AgentObservation, ctx: AgentContext, views: MarketView[]): void {
  const block = BigInt(obs.blockNumber);
  if (tipFetching || tipSeen.some((t) => t.block === block)) return;
  tipFetching = true;
  const self = obs.agentAddress.toLowerCase();
  const targets = venueTargets(views);
  ctx.publicClient
    .getBlock({ blockNumber: block, includeTransactions: true })
    .then((b) => {
      let maxWei = 0n;
      for (const tx of b.transactions) {
        if (typeof tx === "string" || !tx.to || tx.from.toLowerCase() === self) continue;
        if (!targets.has(tx.to.toLowerCase()) || !SWAP_SELECTORS.has(tx.input.slice(0, 10))) continue;
        const tip = tx.maxPriorityFeePerGas ?? tx.gasPrice ?? 0n;
        if (tip > maxWei) maxWei = tip;
      }
      tipSeen.push({ block, maxWei });
      while (tipSeen.length > TIP_WINDOW) tipSeen.shift();
    })
    .catch(() => undefined)
    .finally(() => {
      tipFetching = false;
    });
}

// The tip for one pair: `fee` (the default) unless the spread is wide enough and a bid that beats the
// competitors fits under the cap and the epoch budget.
function tipFor(
  obs: AgentObservation,
  fee: string,
  spreadBps: number,
  expectedUsd: number,
  gas: bigint,
): { fee: string; log?: Record<string, unknown> } {
  if (!TIP_BID || spreadBps < TIP_MIN_SPREAD_BPS) return { fee };
  const base = BigInt(fee);
  const competitorWei = tipSeen.reduce((m, t) => (t.maxWei > m ? t.maxWei : m), 0n);
  const want = competitorWei + TIP_STEP_WEI > TIP_FLOOR_WEI ? competitorWei + TIP_STEP_WEI : TIP_FLOOR_WEI;
  const ethUsd = obs.fairPriceUsdcPerWeth;
  const byProfit =
    expectedUsd > 0 && ethUsd > 0
      ? BigInt(Math.floor(((expectedUsd * TIP_MAX_FRAC) / ethUsd / Number(gas)) * 1e18))
      : 0n;
  const capWei = byProfit < TIP_ABS_CAP_WEI ? byProfit : TIP_ABS_CAP_WEI;
  const log: Record<string, unknown> = {
    spreadBps: Math.round(spreadBps),
    expectedUsd: Math.round(expectedUsd),
    competitorGwei: Number(competitorWei) / 1e9,
    capGwei: Number(capWei) / 1e9,
    seenBlocks: tipSeen.length,
  };
  let bid = base;
  if (want <= base) log.skip = "default already ahead";
  else if (want > capWei) log.skip = "over the cap";
  else if (tipSpentWei + want * gas > TIP_EPOCH_BUDGET_WEI) log.skip = "epoch budget spent";
  else bid = want;
  if (bid !== base) tipSpentWei += bid * gas;
  log.bidGwei = Number(bid) / 1e9;
  log.spentEth = Number(tipSpentWei) / 1e18;
  return { fee: bid.toString(), log };
}

// ---- (d) GMX hedge ----

// A sent order that has not shown up in the observation yet, per base. Kept on globalThis so that it lives
// as long as the worker does. It does not outlive the worker: a revision, a `revertTo` or a decide timeout
// loads the strategy into a new worker (runtime/strategyRunner.ts), and an order still in flight is then
// forgotten. Hence HEDGE_PENDING_TTL_BLOCKS of warm-up after every load (hedgeLoadedRound), during which
// nothing is opened or grown: forgetting an increase in flight is exactly how the same order goes out twice.
type HedgePending = {
  round: number;
  // The position as observed when the order was sent; any change to it means the order landed.
  sizeInTokensBefore: string;
  isLongBefore: boolean | undefined;
  // USDC posted with an increase (units), counted against HEDGE_MAX_COLLATERAL_FRAC until it lands.
  collateralUnits: bigint;
};
const HEDGE_PENDING_KEY = "__oiArbHedgePending";
function hedgePending(): Record<string, HedgePending | undefined> {
  const g = globalThis as unknown as Record<string, Record<string, HedgePending | undefined>>;
  return (g[HEDGE_PENDING_KEY] ??= {});
}
const HEDGE_LOADED_KEY = "__oiArbHedgeLoadedRound";
// The first round this worker decided on.
function hedgeLoadedRound(round: number): number {
  const g = globalThis as unknown as Record<string, number>;
  return (g[HEDGE_LOADED_KEY] ??= round);
}

type GmxPosition = NonNullable<
  NonNullable<NonNullable<AgentObservation["protocols"]>["gmx"]>["position"]
>;

// This account's position on the base's GMX market. WETH sits at the top level of the observation, other
// bases under markets["<base>/USDC"]. null = the market exists and nothing is open; undefined = no market.
function gmxPositionOf(obs: AgentObservation, base: string): GmxPosition | null | undefined {
  const gmx = obs.protocols?.gmx;
  if (!gmx) return undefined;
  if (base === "WETH") return gmx.position ?? null;
  const market = gmx.markets?.[`${base}/USDC`];
  if (!market) return undefined;
  return market.position ?? null;
}

// Signed perp notional in USD (positive = long), at the size GMX books it.
function perpSignedUsd(pos: GmxPosition | null): number {
  if (!pos) return 0;
  const size = Number(pos.sizeUsd) / 1e30;
  return pos.isLong ? size : -size;
}

// USD to GMX's 1e30 scale, through an integer number of micro-dollars so the string stays exact.
function usdTo1e30(usd: number): string {
  return (BigInt(Math.max(0, Math.floor(usd * 1e6))) * 10n ** 24n).toString();
}

// Where the perp should be for a given drift. It only ever leans against the drift and never exceeds it:
// past HEDGE_OPEN_USD it matches the drift, under HEDGE_CLOSE_USD (or once the drift has turned to the
// perp's side) it is closed, and in between it keeps what is already on, trimmed to the drift.
function hedgeTargetUsd(driftUsd: number, currentUsd: number): number {
  const want = -driftUsd;
  if (Math.abs(driftUsd) >= HEDGE_OPEN_USD) return want;
  if (Math.abs(driftUsd) < HEDGE_CLOSE_USD || currentUsd * want <= 0) return 0;
  return Math.sign(want) * Math.min(Math.abs(currentUsd), Math.abs(want));
}

// The GMX orders to send this block (at most one per base), sent through ctx.submit as transactions of
// their own: GMX orders cannot go in a bundle. Closing is always allowed -- with the hedge switched off, in
// the endgame, or when the drift is gone -- so a position can never be stranded by a later change here.
function hedgeOrders(
  obs: AgentObservation,
  views: MarketView[],
  fee: string,
): { orders: Record<string, unknown>[]; state: Record<string, unknown> } {
  const orders: Record<string, unknown>[] = [];
  const state: Record<string, unknown> = {};
  if (!start || !obs.protocols?.gmx) return { orders, state };
  const pending = hedgePending();
  const round = obs.round;
  const remaining = obs.blocksRemaining;
  const closing = !GMX_HEDGE || (remaining !== undefined && remaining <= HEDGE_END_BLOCKS);
  const mayOpen =
    (remaining === undefined || remaining > HEDGE_LAST_OPEN_BLOCKS) &&
    round - hedgeLoadedRound(round) >= HEDGE_PENDING_TTL_BLOCKS;
  const ethOk = BigInt(obs.balances.ethWei || "0") >= HEDGE_MIN_ETH_WEI;
  const usdcBal = BigInt(obs.balances.usdcUnits || "0");

  // Collateral already on GMX (landed positions plus increases still in flight), across both bases.
  let postedUnits = 0n;
  for (const view of views) {
    const pos = gmxPositionOf(obs, view.base);
    if (pos && pos.collateral === "USDC") postedUnits += BigInt(pos.collateralAmount);
    postedUnits += pending[view.base]?.collateralUnits ?? 0n;
  }
  const capUnits = BigInt(Math.floor(start.walletUsdc * HEDGE_MAX_COLLATERAL_FRAC * 1e6));

  for (const view of views) {
    const pos = gmxPositionOf(obs, view.base);
    if (pos === undefined) continue; // no GMX market for this base
    const currentUsd = perpSignedUsd(pos);
    const held = baseToFloat(BigInt(view.baseBalanceWei || "0"), view.baseDecimals);
    const driftUsd = (held - (start.bases[view.base] ?? held)) * view.fair;
    const entry: Record<string, unknown> = {
      drift: Math.round(driftUsd),
      perp: Math.round(currentUsd),
      tokens: pos ? (pos.isLong ? 1 : -1) * (Number(pos.sizeInTokens) / 10 ** view.baseDecimals) : 0,
      collateral: pos ? Number(pos.collateralAmount) / (pos.collateral === "USDC" ? 1e6 : 10 ** view.baseDecimals) : 0,
      pnl: pos ? Math.round(pos.pnlUsd) : 0,
    };
    if (pos || pending[view.base] || (GMX_HEDGE && Math.abs(driftUsd) >= HEDGE_CLOSE_USD))
      state[view.base] = entry;

    // One order at a time per base: wait until the last one shows up (or is given up on).
    const p = pending[view.base];
    if (p) {
      const landed =
        (pos?.sizeInTokens ?? "0") !== p.sizeInTokensBefore || pos?.isLong !== p.isLongBefore;
      if (!landed && round - p.round < HEDGE_PENDING_TTL_BLOCKS) {
        entry.inFlight = round - p.round;
        continue;
      }
      if (!landed) entry.expired = true;
      pending[view.base] = undefined;
    }
    if (!ethOk) continue;

    const targetUsd = closing ? 0 : hedgeTargetUsd(driftUsd, currentUsd);
    const remember = (collateralUnits: bigint): void => {
      pending[view.base] = {
        round,
        sizeInTokensBefore: pos?.sizeInTokens ?? "0",
        isLongBefore: pos?.isLong,
        collateralUnits,
      };
    };
    const withBase = (a: Record<string, unknown>): Record<string, unknown> =>
      view.base === "WETH" ? a : { ...a, base: view.base };

    // Close the whole position: nothing to hedge, the endgame, or it leans the wrong way now. The full size
    // and the full collateral, so GMX settles everything back to the wallet in one order.
    if (pos && (targetUsd === 0 || Math.sign(targetUsd) !== Math.sign(currentUsd))) {
      orders.push(
        withBase({
          type: "gmxDecrease",
          isLong: pos.isLong,
          collateral: pos.collateral,
          collateralDeltaAmount: pos.collateralAmount,
          sizeDeltaUsd: pos.sizeUsd,
          maxPriorityFeePerGasWei: fee,
        }),
      );
      remember(0n);
      entry.sent = closing ? "close (endgame)" : "close";
      continue;
    }
    // Only this code's own positions (USDC collateral) are resized; anything else is only ever closed.
    if (closing || (pos && pos.collateral !== "USDC")) continue;

    const diffUsd = Math.abs(targetUsd) - Math.abs(currentUsd);
    if (pos && diffUsd <= -HEDGE_STEP_USD) {
      // Shrink toward the drift, taking collateral back in proportion so the leverage stays where it was.
      const sizeUsd = -diffUsd;
      const frac = Math.min(1, sizeUsd / Math.abs(currentUsd));
      const collateralDelta = (BigInt(pos.collateralAmount) * BigInt(Math.round(frac * 10_000))) / 10_000n;
      orders.push(
        withBase({
          type: "gmxDecrease",
          isLong: pos.isLong,
          collateral: pos.collateral,
          collateralDeltaAmount: collateralDelta.toString(),
          sizeDeltaUsd: usdTo1e30(sizeUsd),
          maxPriorityFeePerGasWei: fee,
        }),
      );
      remember(0n);
      entry.sent = `shrink ${Math.round(sizeUsd)}`;
      continue;
    }
    if (diffUsd >= HEDGE_STEP_USD && mayOpen) {
      // Open or grow, within the collateral cap and the share of the USDC on hand.
      const roomUnits = capUnits - postedUnits;
      const shareUnits = BigInt(Math.floor(Number(usdcBal) * HEDGE_MAX_USDC_SHARE));
      const maxUnits = roomUnits < shareUnits ? roomUnits : shareUnits;
      const sizeUsd = Math.min(diffUsd, (Number(maxUnits) / 1e6) * HEDGE_LEVERAGE);
      if (sizeUsd < HEDGE_STEP_USD) {
        entry.blocked = roomUnits < shareUnits ? "collateral cap" : "usdc";
        continue;
      }
      const collateralUnits = BigInt(Math.floor((sizeUsd / HEDGE_LEVERAGE) * 1e6));
      orders.push(
        withBase({
          type: "gmxIncrease",
          isLong: targetUsd > 0,
          collateral: "USDC",
          collateralAmount: collateralUnits.toString(),
          sizeDeltaUsd: usdTo1e30(sizeUsd),
          maxPriorityFeePerGasWei: fee,
        }),
      );
      remember(collateralUnits);
      postedUnits += collateralUnits;
      entry.sent = `${targetUsd > 0 ? "long" : "short"} +${Math.round(sizeUsd)}`;
    }
  }
  return { orders, state };
}

export async function decide(
  obs: AgentObservation,
  ctx?: AgentContext,
): Promise<AgentAction | Record<string, unknown> | null> {
  const views = marketViews(obs);
  const round = obs.round;
  const moveBps = new Map<string, number | undefined>();
  for (const view of views) {
    moveBps.set(view.base, recentMoveBps(view.base, round, view.fair));
    recordFair(view.base, round, view.fair);
  }
  if (!start) {
    const bases: Record<string, number> = {};
    for (const view of views)
      bases[view.base] = baseToFloat(BigInt(view.baseBalanceWei || "0"), view.baseDecimals);
    start = { bases, walletUsdc: obs.inventory.valueUsdc };
  }
  const fee = obs.limits.defaultPriorityFeePerGasWei;

  // (d) the hedge goes first and out of band: it has to keep closing through the endgame below
  if (ctx) {
    const hedge = hedgeOrders(obs, views, fee);
    for (const order of hedge.orders) ctx.submit(order);
    if (hedge.orders.length > 0 || Object.keys(hedge.state).length > 0)
      ctx.log({ round: obs.round, reason: "gmx hedge", state: { hedge: hedge.state } });
  }

  // (e) the pair contract: deployed on the first block, then checked that its calls arrive
  let pairAddress: `0x${string}` | undefined;
  if (ctx && (ATOMIC_PAIR || BIG_FLASH) && SHIPPED_RUNTIME) {
    const pc = await pairContract(obs, ctx, fee);
    pairAddress = pc.address;
    if (pc.state.sent || pc.state.found || pc.state.lastCall || pc.state.paused || pc.state.error || pc.state.status !== "ready")
      ctx.log({ round: obs.round, reason: "pair contract", state: { pair: pc.state } });
  }

  // (c) endgame
  const remaining = obs.blocksRemaining;
  if (remaining !== undefined && remaining <= END_QUIET_BLOCKS)
    return { type: "noop", reason: `endgame: ${remaining} blocks left, holding` };

  // The balance is the capital. With the per-order caps gone, `sizeBps` is the whole of this
  // agent's sizing decision: a fraction of the stack, scaled by how good the edge looks.
  const usdcBal = BigInt(obs.balances.usdcUnits || "0");

  // ---- 1) 2-leg cross-venue arbitrage (pick the base with the largest cross-venue spread) ----
  let bestTwo: TwoLeg | null = null;
  const bundleGated: string[] = [];
  for (const view of views) {
    if (view.venues.length < 2) continue;
    // (a, bundles) a leg that reverts in a fast market leaves the other one as a one-sided position
    const move = moveBps.get(view.base);
    if (GATE_BUNDLES && (move === undefined || move >= FAST_MOVE_BPS)) {
      bundleGated.push(view.base);
      continue;
    }
    let cheap = view.venues[0];
    let rich = view.venues[0];
    for (const v of view.venues) {
      if (v.price < cheap.price) cheap = v;
      if (v.price > rich.price) rich = v;
    }
    if (cheap.price <= 0 || rich.price <= 0) continue;
    const spread = rich.price / cheap.price - 1;
    // Round-trip profitability: only when spread exceeds buy-venue fee + sell-venue fee + safety margin.
    const roundtripCost =
      (cheap.feeBps + rich.feeBps + SAFETY_MARGIN_BPS) / 10000;
    if (spread <= roundtripCost) continue;
    // USDC size of the buy leg (proportional to net edge = spread - cost; bet small on marginal spreads).
    if (usdcBal <= 0n) continue;
    const netEdge = spread - roundtripCost;
    const sizeBps = Math.min(
      MAX_SIZE_BPS,
      Math.max(MIN_SIZE_BPS, Math.floor(netEdge * SPREAD_GAIN)),
    );
    const usdcIn = (usdcBal * BigInt(sizeBps)) / 10000n;
    if (usdcIn <= 0n) continue;
    // Approx. buy-output base = (USDCin / cheapPrice). The sell leg is 98% of that (floor/slippage margin).
    const boughtBase = baseToFloat(usdcIn, 6) / cheap.price;
    const baseSell = floatToBase(boughtBase * 0.98, view.baseDecimals);
    if (baseSell <= 0n) continue;
    if (!bestTwo || spread > bestTwo.spread)
      bestTwo = { base: view.base, spread, cheap, rich, usdcIn, baseSell, netEdge };
  }
  // (f) competitor tips are read only in blocks that place no bid
  if (TIP_BID && ctx && !(bestTwo && bestTwo.spread * 10000 >= TIP_MIN_SPREAD_BPS)) readCompetitorTips(obs, ctx, views);

  if (bestTwo && pairAddress && ctx && (!BIG_FLASH || bestTwo.spread * 10000 >= BIG_FLASH_MIN_SPREAD_BPS)) {
    // (e) one transaction that reverts unless it makes money; when its quote does not, no pair at all
    // (BIG_FLASH: the bundle below instead)
    const plan = await planAtomicPair({
      ctx,
      address: pairAddress,
      base: bestTwo.base,
      cheap: bestTwo.cheap.protocol,
      rich: bestTwo.rich.protocol,
      usdcIn: bestTwo.usdcIn,
      flash: FLASH_PAIR || BIG_FLASH,
      flashOnlyAbove: BIG_FLASH ? BIG_FLASH_MIN_UNITS : undefined,
      fee,
      round: obs.round,
    });
    ctx.log({
      round: obs.round,
      reason: plan.action ? "pair atomic" : plan.bundle ? "pair as bundle" : "pair atomic skipped",
      state: { pair: plan.state },
    });
    if (plan.action) {
      const net = (plan.state.flashBest as { netAfterPremium?: number } | undefined)?.netAfterPremium ?? 0;
      const tip = tipFor(obs, fee, bestTwo.spread * 10000, net, TIP_FLASH_GAS);
      if (tip.log) ctx.log({ round: obs.round, reason: "tip bid", state: { tip: { ...tip.log, kind: "flash" } } });
      return { ...plan.action, maxPriorityFeePerGasWei: tip.fee };
    }
    if (!plan.bundle) bestTwo = null;
  }

  if (bestTwo) {
    // (f) expected profit: the buy leg's size times the net edge over both fees and the margin
    const expectedUsd = (Number(bestTwo.usdcIn) / 1e6) * bestTwo.netEdge;
    const tip = tipFor(obs, fee, bestTwo.spread * 10000, expectedUsd, TIP_BUNDLE_GAS);
    if (tip.log && ctx) ctx.log({ round: obs.round, reason: "tip bid", state: { tip: { ...tip.log, kind: "bundle" } } });
    const withBase = (a: Record<string, unknown>): Record<string, unknown> =>
      bestTwo!.base === "WETH" ? a : { ...a, base: bestTwo!.base };
    const bundle = {
      type: "bundle",
      actions: [
        withBase({
          type: bestTwo.cheap.swapType,
          tokenIn: "USDC",
          amountIn: bestTwo.usdcIn.toString(),
          slippageBps: LEG_SLIPPAGE_BPS,
        }),
        withBase({
          type: bestTwo.rich.swapType,
          tokenIn: bestTwo.base,
          amountIn: bestTwo.baseSell.toString(),
          slippageBps: LEG_SLIPPAGE_BPS,
        }),
      ],
      maxPriorityFeePerGasWei: tip.fee,
    };
    return bundle;
  }

  // ---- 2) single-leg fallback (pull the (base, venue) most deviated from fair back toward fair) ----
  const driftCapUsdc = start.walletUsdc * MAX_DRIFT_FRAC;
  let bestOne: SingleLeg | null = null;
  const gated: string[] = [];
  for (const view of views) {
    // (a) the late oracle makes a fast market's gap partly a move that has not reached fair yet
    const move = moveBps.get(view.base);
    const fast = move === undefined || move >= FAST_MOVE_BPS;
    if (fast) gated.push(view.base);
    // (a+b, big gaps) only a base with history can let its big gaps through
    if (fast && !(BIG_GAP_BYPASS && move !== undefined)) continue;
    const held = baseToFloat(BigInt(view.baseBalanceWei || "0"), view.baseDecimals);
    const driftUsdc = (held - (start.bases[view.base] ?? held)) * view.fair;
    for (const venue of view.venues) {
      const gap = view.fair / venue.price - 1;
      const gapAbs = Math.abs(gap);
      const buyBase = gap > 0;
      const bigGap = BIG_GAP_BYPASS && gapAbs >= BIG_GAP_BPS / 10000;
      if (fast && !bigGap) continue;
      const bandUsdc = bigGap ? start.walletUsdc * BIG_GAP_DRIFT_FRAC : driftCapUsdc;
      // (b) a leg is restoring when it moves a base that is noticeably off the basket back toward it
      const restoring =
        INVENTORY_MODE === "rebalance" &&
        Math.abs(driftUsdc) >= start.walletUsdc * REBALANCE_MIN_DRIFT_FRAC &&
        (buyBase ? driftUsdc < 0 : driftUsdc > 0);
      // Profitability line: a single swap toward fair pays that venue's fee, so only fire when gap exceeds
      // "fee + safety margin" (same idea as 2-leg). Fee-aware informed flow keeps deviations within the fee
      // band, so if the threshold is below the fee it keeps firing on in-band deviations every block and losing to fees.
      const margin = restoring
        ? Math.max(0, SAFETY_MARGIN_BPS - REBALANCE_DISCOUNT_BPS)
        : SAFETY_MARGIN_BPS;
      const singleLegCost = (venue.feeBps + margin) / 10000;
      if (gapAbs <= singleLegCost) continue;
      // A restoring leg that only clears the discounted line may undo the drift, not overshoot it.
      const clearsFullLine = gapAbs > (venue.feeBps + SAFETY_MARGIN_BPS) / 10000;
      const roomUsdc =
        restoring && !clearsFullLine
          ? Math.abs(driftUsdc)
          : buyBase
            ? bandUsdc - driftUsdc
            : bandUsdc + driftUsdc;
      if (roomUsdc <= 0) continue;
      const tokenIn = buyBase ? "USDC" : view.base;
      const cap = buyBase ? usdcBal : BigInt(view.baseBalanceWei || "0");
      if (cap <= 0n) continue;
      const sizeBps = Math.min(
        MAX_SIZE_BPS,
        Math.max(MIN_SIZE_BPS, Math.floor(gapAbs * GAP_GAIN)),
      );
      const bySize = (cap * BigInt(sizeBps)) / 10000n;
      const byRoom = buyBase
        ? floatToBase(roomUsdc, 6)
        : floatToBase(roomUsdc / view.fair, view.baseDecimals);
      const amountIn = bySize < byRoom ? bySize : byRoom;
      if (amountIn <= 0n) continue;
      // Restoring legs rank ahead of the rest; within a class the widest gap wins.
      const better =
        !bestOne ||
        (restoring && !bestOne.restoring) ||
        (restoring === bestOne.restoring && gapAbs > bestOne.gapAbs);
      if (better)
        bestOne = { base: view.base, venue, gapAbs, tokenIn, amountIn, restoring };
    }
  }

  if (!bestOne) {
    return {
      type: "noop",
      reason:
        (gated.length
          ? `no funded venue gap (fast market, single legs paused${BIG_GAP_BYPASS ? ` below ${BIG_GAP_BPS} bps` : ""}: ${gated.join(",")})`
          : "no funded venue gap") +
        (bundleGated.length ? ` (fast market, bundles paused: ${bundleGated.join(",")})` : ""),
    };
  }
  const action: Record<string, unknown> = {
    type: bestOne.venue.swapType,
    tokenIn: bestOne.tokenIn,
    amountIn: bestOne.amountIn.toString(),
    maxPriorityFeePerGasWei: fee,
    slippageBps: SINGLE_SLIPPAGE_BPS,
  };
  if (bestOne.base !== "WETH") action.base = bestOne.base;
  return action;
}
