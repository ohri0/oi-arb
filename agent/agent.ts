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
 *
 * oi-arb-launch (2026-11-16, on by default since test 34; OI_ARB_LAUNCH=0 turns it off): launch capture in the `launch` regime
 * (launch.ts) -- confirm an environment listing's demand wave on its first buy, buy once ahead of its
 * next buy at the size the published wave distributions make best, sell the block after it stops.
 *
 * oi-arb-safe (2026-11-15 safety review, local-test/reports/2026-11-15-safety/): the same strategy with
 * safety fixes that do not change a normal block -- one shared read budget per decide (safety.ts), a
 * deadline on the off-path reads, an epoch budget for liquidation/redemption tips, stale Aave reads no
 * longer trigger liquidations, a timed-out contract search no longer deploys a second contract, and
 * labels in action reasons reduced to symbols -- plus two opt-in changes that can: OI_SAFE_EDGE_SLIPPAGE=1
 * (slippage tied to the edge over fair) and OI_SAFE_TIP_ROBUST=1 (one outlier block cannot set the bid).
 */
import type { AgentAction, AgentContext, AgentObservation } from "@eris/sdk";
import { marketViews, type MarketView } from "../lib/markets.js";
import { BALANCER, UNISWAP } from "@eris/sdk/constants.js";
import { marketFor } from "@eris/sdk/markets.js";
import { pairContract, planAtomicPair } from "./pairArb.js";
import { LIQ_TIP_FRAC, liquidationActions, liquidationBusy } from "./liquidate.js";
import { redemptionActions, redemptionBusy } from "./redeem.js";
import {
  BACKGROUND_READ_DEADLINE_MS,
  MIN_BUDGET_FOR_QUOTES_MS,
  budgetLeftMs,
  pairEdgeSlippageBps,
  safeLabel,
  singleEdgeSlippageBps,
  startReadBudget,
  withDeadline,
} from "./safety.js";
import { VULN_SWEEP, vulnSweepActions } from "./vulnSweep.js";
import { LAUNCH, launchActions } from "./launch.js";
import { FAIR_MAX_BPS, SIZE_TO_FAIR, fairSizeIn, refreshDepth } from "./sizeToFair.js";
import { borrowBuyActions, borrowSellActions, hedgeDebtWeth, hedgeSuppliedWeth } from "./borrowSell.js";

// Profitability margin (bps). 2-leg trades only when spread exceeds "both venue fees + this", and single-leg
// only when the fair gap exceeds "that venue's fee + this". Without it (gap < cost) it loses to fees and
// bleeds systematically (measured -1490 USDC on 2-leg and -1650 USDC on single-leg in a 60-block calm regime
// -> ignoring cost is a design bug). Also serves as a safety margin for expected slippage/price-impact.
const SAFETY_MARGIN_BPS = 50;
// Single legs only: the margin over the venue fee (default = SAFETY_MARGIN_BPS). Test 30 tries a smaller one,
// because depeg/depeg-persist lose to rivals that take 40-90 bps gaps the 50 bps margin skips.
const SINGLE_MARGIN_BPS = Number(process.env.OI_ARB_SINGLE_MARGIN_BPS ?? String(SAFETY_MARGIN_BPS));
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
const BIG_GAP_DRIFT_FRAC = Number(process.env.OI_ARB_BIG_GAP_DRIFT_FRAC ?? "0.3");
// (g, 2026-11-15 test 20) Big-gap single legs bid like the pairs (tipFor), never under SINGLE_TIP_FLOOR_WEI:
// ahead of the informed flow (0.10-0.20 gwei) and of the flat 0.3 gwei bidders seen on the practice chain.
// Over 4 matrices oi-arb's single legs in gap windows landed at txIndex ~15 and 21-37% reverted, against 0-2%
// for rival-tip03 (0.3 gwei) -- fill-edge report 2026-11-15. ~200k gas x 0.31 gwei is ~0.2 USD.
const SINGLE_TIP = process.env.OI_ARB_SINGLE_TIP !== "0";
const SINGLE_TIP_FLOOR_WEI = 310_000_000n;
const TIP_SINGLE_GAS = 200_000n;
// (g) A cross-venue bundle that expects less than a single leg's edge does not pre-empt it (spike#117: ~20 USD
// bundles went out while all three venues sat 10-19% under fair).
const PREFER_SINGLE = process.env.OI_ARB_PREFER_SINGLE !== "0";
// (g) made the default with BIG_GAP_DRIFT_FRAC 0.3 and HEDGE_MAX_COLLATERAL_FRAC 0.15 on 2026-11-15: test 20
// (6 regimes x seeds 121/122, frozen) +17k noop-relative P over spike/lending/crash, calm and cex-drift even.
// (j, 2026-11-15 quiet report, under test; OI_ARB_NET_BAND=1, off by default) The band reads the drift net of
// the GMX perp that has landed against it. In test 20 calm/cex-drift oi-arb sat at the band ~55-70% of the time,
// and in those blocks the drift was >= 50% hedged in 95% of cases; multi-arb took ~+210 (calm) / ~+295 (cex-drift)
// USDC per epoch of fill edge in exactly those blocks (local-test/reports/2026-11-15-quiet). For a leg below
// BIG_GAP_BPS that moves the base further off the basket, the room grows by the hedged part of the drift, but the
// spot drift itself never goes past NET_BAND_MAX_FRAC of the wallet. Only a landed perp counts (an order in
// flight does not), so when the hedge is capped (collateral) the room is the plain band again. Small legs are
// still gated in a fast market, so this only acts while the gate is open.
const NET_BAND = process.env.OI_ARB_NET_BAND === "1";
const NET_BAND_MAX_FRAC = Number(process.env.OI_ARB_NET_BAND_MAX_FRAC ?? "0.2");
// (r, 2026-11-16, flag, off by default) OI_ARB_BIG_NET_BAND=1: a big-gap leg (BIG_GAP_BPS) that moves a base
// further off the basket counts the drift net of the landed GMX perp against BIG_GAP_DRIFT_FRAC, the spot drift
// itself capped at BIG_SPOT_MAX_FRAC of the wallet. In crash#133 (test 38) the first spike filled the 0.3 band
// (WETH drift 23.5k, 16k of it hedged), and through the second spike (1875 bps) oi-arb sent 2 txs against
// max-profit-arb's 22.
const BIG_NET_BAND = process.env.OI_ARB_BIG_NET_BAND === "1";
const BIG_SPOT_MAX_FRAC = Number(process.env.OI_ARB_BIG_SPOT_MAX_FRAC ?? "0.5");
// (k, 2026-11-15 quiet report; default since test 22s: 64.58 vs 63.67, ahead in 9 of 12; OI_ARB_SMALL_TIP=0 turns it off) Single legs below BIG_GAP_BPS bid
// a flat SINGLE_TIP_FLOOR_WEI instead of the default fee, under the same cap as tipFor (tip x gas <= TIP_MAX_FRAC
// of the expected profit, the epoch budget). With the default 0.1 gwei they landed at txIndex ~14, behind the
// informed flow (0.15-0.2 gwei) that closes the same gap; the agents landing at txIndex 1-2 kept 10-15 bps more of
// a 30-150 bps gap (test 20 calm/cex-drift: net 30-50 bps -> 31 vs 16 bps, 50-80 -> 53 vs 41, 80-150 -> 89 vs 78).
const SMALL_TIP = process.env.OI_ARB_SMALL_TIP !== "0";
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
// Total USDC posted on GMX, across both bases, as a share of the starting wallet (~11.4k on ~76k, i.e.
// up to ~23k of perp; 0.1 until test 20, 2026-11-15). Collateral leaves the USDC the arbitrage sizes from, so this is also a cap on
// how much the hedge can starve the trades.
const HEDGE_MAX_COLLATERAL_FRAC = Number(process.env.OI_ARB_HEDGE_MAX_COLLATERAL_FRAC ?? "0.15");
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
// (2026-11-16, dev only) 4 -> 8. On the practice chain the coordinator's pass (which runs the GMX keeper) now
// takes ~5.5 s and covers 3-5 blocks (practice-intel 11/16, round_timing.blocksCaughtUp), so an order can take
// 3-6 blocks to execute; at 4 such an order was taken as cancelled and sent again (an over-hedge, trimmed only
// a few blocks later). Locally every order lands in 1-2 blocks or never (all 6 expiries in 40 runs were real
// cancellations), so 8 only delays the re-send after a real cancellation by 4 blocks.
const HEDGE_PENDING_TTL_BLOCKS = 8;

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
const TIP_MAX_FRAC = Number(process.env.OI_ARB_TIP_MAX_FRAC ?? "0.4"); // (1126f) was 0.05: tests 95-97, a copy bidding 40% took 11 of 12 event epochs
const TIP_MIN_SPREAD_BPS = Number(process.env.OI_ARB_TIP_MIN_SPREAD_BPS ?? "150");
const TIP_ABS_CAP_WEI = BigInt(Math.round(Number(process.env.OI_ARB_TIP_ABS_CAP_GWEI ?? "200") * 1e9)); // (1126f) was 8
// (m, 2026-11-16 rivals report, flag) OI_ARB_TIP_AT_CAP=1: when beating the competitors would take more than
// the cap, bid the cap instead of falling back to the default fee. On the practice chain roge-mega bids a
// flat 5.00 gwei in event windows: "5.00 + 0.01" is over the 5 gwei cap, and the old rule then sent 0.1 gwei,
// behind the background flow, in exactly the blocks worth the most.
// (2026-11-16) TIP_AT_CAP, cap 8 gwei and BUNDLE_FLOOR default on: test 33b vs 33a (with a 5 gwei rival) 62.68 vs 62.11, 5 of 6 regimes up, +1.6k total.
const TIP_AT_CAP = process.env.OI_ARB_TIP_AT_CAP !== "0";
// (m, flag) OI_ARB_BUNDLE_FLOOR=1: a 2-leg bundle under TIP_MIN_SPREAD_BPS bids a flat SINGLE_TIP_FLOOR_WEI
// (like SMALL_TIP for single legs) instead of the default 0.1 gwei, ahead of the 0.29-0.30 gwei regulars.
const BUNDLE_FLOOR = process.env.OI_ARB_BUNDLE_FLOOR !== "0";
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
// OI_ARB_TIP_LADDER=1 (2026-11-13, test 14): bid over the highest competitor tip that still fits under the
// cap, instead of over the highest tip seen. With the plain maximum, one big bidder in the window (e.g. 40
// gwei) puts every bid over the cap and the default 0.1 gwei goes out, behind the many senders at ~0.3 gwei
// seen on the practice chain (local-test/reports/2026-11-13-practice-intel/).
const TIP_LADDER = process.env.OI_ARB_TIP_LADDER === "1";
// Distinct competitor tips kept per block read (highest first).
const TIP_LEVELS_PER_BLOCK = 8;
// (2026-11-15 safety review) Liquidation and redemption tips had no epoch budget (they were priced with
// `budgeted = false`): each one is capped (LIQ_TIP_FRAC of its reward, TIP_ABS_CAP_WEI), but a run of
// re-sends -- a victim a rival already took, a read that stopped -- had no total. They now have their own
// budget, as large as the arbitrage's, so they never take from it and never bind in a normal epoch.
const LIQ_TIP_EPOCH_BUDGET_WEI = 50_000_000_000_000_000n;
// (2026-11-15 safety review, opt-in) OI_SAFE_TIP_ROBUST=1: the tip to beat is the second-highest of the
// per-block maxima in the window, not the highest, so one block with one outlier bid (a rival paying a
// couple of dollars for one swap at just under this agent's cap) does not set every bid for TIP_WINDOW
// blocks and burn the epoch budget. Off by default: it can land behind a bidder seen only once.
const TIP_ROBUST = process.env.OI_SAFE_TIP_ROBUST === "1";
// (2026-11-15 safety review, opt-in) OI_SAFE_EDGE_SLIPPAGE=1: each swap's slippage bound is cut to the edge
// over fair it was decided on (safety.ts). Off by default: tighter bounds revert more fills.
const EDGE_SLIPPAGE = process.env.OI_SAFE_EDGE_SLIPPAGE === "1";
// (q) funded big-gap buy (2026-11-16, on by default; OI_ARB_FUND_SELL=0 turns it off). In spike#126 the single leg that fired on a
// 600+ bps gap had ~500 USDC to spend: the rest sat in WBTC drift and GMX collateral. When a big-gap buy
// is held back by the USDC balance, sell a base the wallet holds above its basket on its richest venue in
// the same bundle and buy with the proceeds. Only when that sale costs (venue discount + fee) at most
// FUND_SELL_MAX_COST_BPS and a third of the buy's edge. Tests 36/37 (19 runs, seeds 126/131/132):
// 63.69 vs 62.49 and 63.73 vs 62.25, spike#126 +5.1k, cdp-incident#132 +1.9k, no regime worse.
const FUND_SELL = process.env.OI_ARB_FUND_SELL !== "0";
// (t, 2026-11-16, flag, off by default) OI_ARB_WIDE_SLIP=1: a single leg on a big gap keeps half of the edge
// left after the fee as its slippage bound, max(SINGLE_SLIPPAGE_BPS, (gap - fee - 10) / 2), at most
// WIDE_SLIP_MAX_BPS. Over 31 recorded runs 26 swaps in gap windows reverted on the 75 bps bound while the gap
// was still 11-17% open, because a higher bidder had moved the pool first (opportunity.md, revert kinds).
const WIDE_SLIP = process.env.OI_ARB_WIDE_SLIP === "1";
const WIDE_SLIP_MAX_BPS = 1000;
function wideSlippageBps(gapAbs: number, feeBps: number): number {
  const half = Math.floor((gapAbs * 10000 - feeBps - 10) / 2);
  return Math.max(SINGLE_SLIPPAGE_BPS, Math.min(WIDE_SLIP_MAX_BPS, half));
}
// (v, 2026-11-17, on by default; OI_ARB_DEEP_GAP=0 turns it off): a single leg on a gap of DEEP_GAP_BPS or more (the
// spike / crash / lending-incident jumps: 12-32% that never recover, recoverFrac 0) may carry the base up to
// DEEP_DRIFT_FRAC off the basket, spends up to DEEP_SIZE_BPS of the balance per block, and its funding sale
// may take the other base below its basket, down to DEEP_FUND_KEEP of it. In spike#140 the WETH pools sat
// 8-25% under fair for ~30 blocks while this agent had ~200 USDC: the pre-spike drift (+17k WETH, hedged)
// and GMX collateral held the rest, and FUND_SELL only sells a base held above its basket (WBTC was not).
// venue-arb / rival-tip03 each made +6.6k in that window, this agent +60.
// Tests 47/48 (Modal; spike/crash/lending/cdp x seeds 140-142, the other 8 regimes x seed 142): mean T
// 64.33 -> 67.28 and +21.7k over the 12 gap runs (spike +6..9 T each, crash#142 +9.0k), 59.40 -> 60.29 on the rest.
const DEEP_GAP = process.env.OI_ARB_DEEP_GAP !== "0";
const DEEP_GAP_BPS = Number(process.env.OI_ARB_DEEP_GAP_BPS ?? "1000");
const DEEP_DRIFT_FRAC = Number(process.env.OI_ARB_DEEP_DRIFT_FRAC ?? "0.7");
const DEEP_SIZE_BPS = Number(process.env.OI_ARB_DEEP_SIZE_BPS ?? "5000");
const DEEP_FUND_KEEP = Number(process.env.OI_ARB_DEEP_FUND_KEEP ?? "0.4");
// (w, 2026-11-17, on by default; OI_ARB_DEEP_TIP=0 turns it off): a deep leg's expected profit (the tip cap and the
// value floor) counts the size it wants (wantIn, what the funding sale tops it up to), not only the USDC on
// hand. In spike#140 the first jump block priced the leg at $98 off ~370 USDC on hand and bid 0.31 gwei, while
// the funded bundle that went out a block later moved 13.5k; a 5 gwei bidder takes the first block.
// With it the value floor bid 80 gwei (~$64 a swap; test 53: T -0.47), so TIP_VALUE_CAP_GWEI went 80 -> 10, enough
// to clear a 5-8 gwei rival. Tests 53x/54 (Modal, seeds 148-150): +12.6k over 20 runs; spike +4.8/+0.4/+8.6 T.
const DEEP_TIP = process.env.OI_ARB_DEEP_TIP !== "0";
const SELL_THROUGH = process.env.OI_ARB_SELL_THROUGH !== "0"; // test 61: on by default
const DEEP_FLOOR = process.env.OI_ARB_DEEP_FLOOR === "1";
const FUND_SELL_MAX_COST_BPS = Number(process.env.OI_ARB_FUND_SELL_MAX_COST_BPS ?? "80");
const FUND_SELL_HAIRCUT = 0.97; // the buy leg spends at most this share of the sale's quoted proceeds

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
  // (q) USDC a big-gap buy would have used at full size: the room and the size rule, ignoring the balance
  wantIn?: bigint;
  // (v) the gap is DEEP_GAP_BPS or more
  deep?: boolean;
};

// Module state. If the worker is recreated (after a decide timeout) both are rebuilt from the
// current block: the basket is re-captured, and single legs wait FAST_LOOKBACK_BLOCKS for history.
let start: { bases: Record<string, number>; walletUsdc: number } | undefined;
// The basket every official regime hands out (rules §4.2: 8 WETH + 0.4 WBTC + 25k USDC), and the epoch length.
const OFFICIAL_BASKET: Record<string, number> = { WETH: 8, WBTC: 0.4 };
const EPOCH_BLOCKS = 360;
const RELOAD_GRACE_BLOCKS = 10;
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
const tipSeen: Array<{ block: bigint; maxWei: bigint; levels: bigint[] }> = [];
let tipFetching = false;
// Tips sent this epoch (gas estimate x tip), against TIP_EPOCH_BUDGET_WEI.
let tipSpentWei = 0n;
// Liquidation and redemption tips this epoch, against LIQ_TIP_EPOCH_BUDGET_WEI.
let liqTipSpentWei = 0n;
// (k) Value floor (2026-11-15; default since test 23: OI_ARB_TIP_VALUE_FRAC=0 turns it off). The bid above
// is "just over the highest swap tip seen". A rival that has never bid before (a hacker that only wakes up for
// a whale or a liquidation) is not in that window, so a 1.2 gwei bid on a 4.2k USDC whale flash
// (whale#123, round 1736) loses to anyone at 1.3. With the floor, a pair/flash/liquidation expected to make at
// least TIP_VALUE_MIN_USD bids at least TIP_VALUE_FRAC of it, up to TIP_VALUE_CAP_WEI, out of its own budget.
// A rival then has to pay more than that to take it. Cost against today's field: ~2% of the big captures.
const TIP_VALUE_FRAC = Number(process.env.OI_ARB_TIP_VALUE_FRAC ?? "0.2"); // (1126f) was 0.02
const TIP_VALUE_MIN_USD = Number(process.env.OI_ARB_TIP_VALUE_MIN_USD ?? "300"); // (1126f) was 1000
const TIP_VALUE_CAP_WEI = BigInt(Math.round(Number(process.env.OI_ARB_TIP_VALUE_CAP_GWEI ?? "300") * 1e9)); // (1126f) was 24; (w) was 80
const TIP_VALUE_BUDGET_WEI = BigInt(Math.round(Number(process.env.OI_ARB_TIP_VALUE_BUDGET_ETH ?? "3") * 1e18)); // (1126f) was 0.5
let tipValueSpentWei = 0n;
// (aa, 2026-11-22 quiet report, flag; OI_ARB_SMALL_BID=1) A small single leg (under BIG_GAP_BPS) bids just over
// the highest competitor swap tip seen (like tipFor), up to SMALL_BID_FRAC of its expected profit and
// TIP_ABS_CAP_WEI, out of its own SMALL_BID_BUDGET (so the event budget is untouched). In 23 strong-field quiet
// runs stat-arb bid ~8 gwei, landed first (txIndex 1) and kept a 65 bps median edge on Uniswap WETH single legs
// (+634/run); oi-arb at a flat 0.31 gwei landed ~4th in the same blocks (21 bps, +132/run) and 15 fills behind
// it went negative (-192/run).
const SMALL_BID = process.env.OI_ARB_SMALL_BID !== "0"; // tests 64/65: 24 runs +11.2k, 19 up, dT +1.97
const SMALL_BID_FRAC = Number(process.env.OI_ARB_SMALL_BID_FRAC ?? "0.25");
const SMALL_BID_BUDGET_WEI = BigInt(Math.round(Number(process.env.OI_ARB_SMALL_BID_BUDGET_ETH ?? "0.04") * 1e18));
let smallBidSpentWei = 0n;

function smallBidTip(obs: AgentObservation, fee: string, expectedUsd: number, gas: bigint): { fee: string; log?: Record<string, unknown> } {
  const base = BigInt(fee);
  const ethUsd = obs.fairPriceUsdcPerWeth;
  const competitorWei = competitorTipWei();
  const want = competitorWei + TIP_STEP_WEI > SINGLE_TIP_FLOOR_WEI ? competitorWei + TIP_STEP_WEI : SINGLE_TIP_FLOOR_WEI;
  const byProfit = expectedUsd > 0 && ethUsd > 0 ? BigInt(Math.floor(((expectedUsd * SMALL_BID_FRAC) / ethUsd / Number(gas)) * 1e18)) : 0n;
  const capWei = byProfit < TIP_ABS_CAP_WEI ? byProfit : TIP_ABS_CAP_WEI;
  const log: Record<string, unknown> = { expectedUsd: Math.round(expectedUsd), competitorGwei: Number(competitorWei) / 1e9, capGwei: Number(capWei) / 1e9 };
  let bid = base;
  if (want <= base) log.skip = "default already ahead";
  else if (want > capWei) log.skip = "over the cap";
  else if (smallBidSpentWei + want * gas > SMALL_BID_BUDGET_WEI) log.skip = "small budget spent";
  else {
    bid = want;
    smallBidSpentWei += bid * gas;
  }
  log.bidGwei = Number(bid) / 1e9;
  log.smallSpentEth = Number(smallBidSpentWei) / 1e18;
  return { fee: bid.toString(), log };
}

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
  // A deadline, so a request that hangs does not hold `tipFetching` (and the tips) for minutes.
  withDeadline(
    ctx.publicClient.getBlock({ blockNumber: block, includeTransactions: true }),
    BACKGROUND_READ_DEADLINE_MS,
    false,
  )
    .then((b) => {
      let maxWei = 0n;
      const all = new Set<bigint>();
      for (const tx of b.transactions) {
        if (typeof tx === "string" || !tx.to || tx.from.toLowerCase() === self) continue;
        if (!targets.has(tx.to.toLowerCase()) || !SWAP_SELECTORS.has(tx.input.slice(0, 10))) continue;
        const tip = tx.maxPriorityFeePerGas ?? tx.gasPrice ?? 0n;
        if (tip > maxWei) maxWei = tip;
        all.add(tip);
      }
      const levels = [...all].sort((x, y) => (x > y ? -1 : x < y ? 1 : 0)).slice(0, TIP_LEVELS_PER_BLOCK);
      tipSeen.push({ block, maxWei, levels });
      while (tipSeen.length > TIP_WINDOW) tipSeen.shift();
    })
    .catch(() => undefined)
    .finally(() => {
      tipFetching = false;
    });
}

// The competitor tip to beat: the highest per-block maximum in the window, or with OI_SAFE_TIP_ROBUST the
// second-highest (one outlier block does not count).
function competitorTipWei(): bigint {
  const maxima = tipSeen.map((t) => t.maxWei).sort((x, y) => (x > y ? -1 : x < y ? 1 : 0));
  if (maxima.length === 0) return 0n;
  return TIP_ROBUST && maxima.length >= 2 ? maxima[1] : maxima[0];
}

// The tip for one pair: `fee` (the default) unless the spread is wide enough and a bid that beats the
// competitors fits under the cap and the epoch budget. `budget` picks the epoch budget it counts against:
// the arbitrage's, or the liquidations' and redemptions' (2026-11-15 safety review; they had none).
// Whatever the competitors bid, the result is never above min(maxFrac x expected profit, TIP_ABS_CAP_WEI)
// per unit of gas, and never takes a budget past its total.
function tipForCompetitors(
  obs: AgentObservation,
  fee: string,
  spreadBps: number,
  expectedUsd: number,
  gas: bigint,
  maxFrac = TIP_MAX_FRAC,
  budget: "arb" | "liq" = "arb",
  floorWei = TIP_FLOOR_WEI,
): { fee: string; log?: Record<string, unknown> } {
  if (!TIP_BID || spreadBps < TIP_MIN_SPREAD_BPS) return { fee };
  const base = BigInt(fee);
  const competitorWei = competitorTipWei();
  const ethUsd = obs.fairPriceUsdcPerWeth;
  const byProfit =
    expectedUsd > 0 && ethUsd > 0
      ? BigInt(Math.floor(((expectedUsd * maxFrac) / ethUsd / Number(gas)) * 1e18))
      : 0n;
  const capWei = byProfit < TIP_ABS_CAP_WEI ? byProfit : TIP_ABS_CAP_WEI;
  // The tip to beat: the highest one seen, or with the ladder the highest one that can still be beaten
  // under the cap (bidders above the cap are conceded; everyone below is still beaten).
  let beatWei = competitorWei;
  if (TIP_LADDER) {
    beatWei = 0n;
    for (const t of tipSeen)
      for (const level of t.levels)
        if (level + TIP_STEP_WEI <= capWei && level > beatWei) beatWei = level;
  }
  const want = beatWei + TIP_STEP_WEI > floorWei ? beatWei + TIP_STEP_WEI : floorWei;
  const log: Record<string, unknown> = {
    spreadBps: Math.round(spreadBps),
    expectedUsd: Math.round(expectedUsd),
    competitorGwei: Number(competitorWei) / 1e9,
    ...(TIP_LADDER ? { beatGwei: Number(beatWei) / 1e9 } : {}),
    capGwei: Number(capWei) / 1e9,
    seenBlocks: tipSeen.length,
  };
  const spent = budget === "arb" ? tipSpentWei : liqTipSpentWei;
  const total = budget === "arb" ? TIP_EPOCH_BUDGET_WEI : LIQ_TIP_EPOCH_BUDGET_WEI;
  let bid = base;
  if (want <= base) log.skip = "default already ahead";
  else if (want > capWei && !(TIP_AT_CAP && capWei > base && capWei >= floorWei)) log.skip = "over the cap";
  else if (spent + (want > capWei ? capWei : want) * gas > total) log.skip = "epoch budget spent";
  else {
    bid = want > capWei ? capWei : want;
    if (want > capWei) log.atCap = true;
  }
  if (bid !== base) {
    if (budget === "arb") tipSpentWei += bid * gas;
    else liqTipSpentWei += bid * gas;
  }
  log.bidGwei = Number(bid) / 1e9;
  log.spentEth = Number(budget === "arb" ? tipSpentWei : liqTipSpentWei) / 1e18;
  if (budget === "liq") log.budget = "liq";
  return { fee: bid.toString(), log };
}

// (k) The bid: the competitor-based one above, raised to the value floor when the prize is big enough
// (TIP_VALUE_*; its own budget, never counted against the arbitrage's or the liquidations').
// (ad, 2026-11-24 mirror match, flag OI_ARB_TIE_BUMP=1) A bid over the default gets TIE_BUMP_WEI on top, so a rival
// that lands on the same number (a round cap such as 8 or 10 gwei, or the same "highest seen + 0.01") is beaten
// instead of tied: in t71 (1123 against a 1122 twin) the twin took the whale flash at 10.00 = 10.00 (2168, 2190,
// 2215) and the vuln sweep at 13.73 = 13.73 (2161). Costs ~0.04 gwei x gas, under a cent.
const TIE_BUMP_WEI = process.env.OI_ARB_TIE_BUMP !== "0" ? 137_000_000n : 0n; // (1126: 37->137) tests 75/76: mirror +22.5k, normal field -1.8k (noise, no ties)
function withBump(t: { fee: string; log?: Record<string, unknown> }, fee: string): { fee: string; log?: Record<string, unknown> } {
  if (TIE_BUMP_WEI === 0n || !(BigInt(t.fee) > BigInt(fee))) return t;
  return { fee: (BigInt(t.fee) + TIE_BUMP_WEI).toString(), log: { ...(t.log ?? {}), bumpGwei: Number(TIE_BUMP_WEI) / 1e9 } };
}

export function tipFor(
  obs: AgentObservation,
  fee: string,
  spreadBps: number,
  expectedUsd: number,
  gas: bigint,
  maxFrac = TIP_MAX_FRAC,
  budget: "arb" | "liq" = "arb",
  floorWei = TIP_FLOOR_WEI,
): { fee: string; log?: Record<string, unknown> } {
  return withBump(tipForUnbumped(obs, fee, spreadBps, expectedUsd, gas, maxFrac, budget, floorWei), fee);
}

function tipForUnbumped(
  obs: AgentObservation,
  fee: string,
  spreadBps: number,
  expectedUsd: number,
  gas: bigint,
  maxFrac: number,
  budget: "arb" | "liq",
  floorWei: bigint,
): { fee: string; log?: Record<string, unknown> } {
  const r = tipForCompetitors(obs, fee, spreadBps, expectedUsd, gas, maxFrac, budget, floorWei);
  const ethUsd = obs.fairPriceUsdcPerWeth;
  if (!TIP_BID || spreadBps < TIP_MIN_SPREAD_BPS || !(TIP_VALUE_FRAC > 0) || !(expectedUsd >= TIP_VALUE_MIN_USD) || !(ethUsd > 0)) return r;
  const byValue = BigInt(Math.floor(((expectedUsd * TIP_VALUE_FRAC) / ethUsd / Number(gas)) * 1e18));
  const v = byValue < TIP_VALUE_CAP_WEI ? byValue : TIP_VALUE_CAP_WEI;
  if (v <= BigInt(r.fee) || tipValueSpentWei + v * gas > TIP_VALUE_BUDGET_WEI) return r;
  tipValueSpentWei += v * gas;
  return {
    fee: v.toString(),
    log: { ...(r.log ?? {}), kind: "value-floor", expectedUsd: Math.round(expectedUsd), bidGwei: Number(v) / 1e9, valueSpentEth: Number(tipValueSpentWei) / 1e18 },
  };
}

/** Test hook (local-test/safety-check.ts): the tip state, and a way to put competitor tips in it. */
export const __tipTest = {
  reset(): void {
    tipSeen.length = 0;
    tipSpentWei = 0n;
    liqTipSpentWei = 0n;
    tipValueSpentWei = 0n;
  },
  seen(block: bigint, maxWei: bigint): void {
    tipSeen.push({ block, maxWei, levels: [maxWei] });
    while (tipSeen.length > TIP_WINDOW) tipSeen.shift();
  },
  spent(): { arbWei: bigint; liqWei: bigint } {
    return { arbWei: tipSpentWei, liqWei: liqTipSpentWei };
  },
};

// (k) A flat bid for a small single leg: `wantWei` when it fits under the same cap and budget as tipFor,
// the default fee otherwise.
function flatTip(
  obs: AgentObservation,
  fee: string,
  expectedUsd: number,
  gas: bigint,
  wantWei: bigint,
): { fee: string; log?: Record<string, unknown> } {
  const base = BigInt(fee);
  if (!TIP_BID || wantWei <= base) return { fee };
  const ethUsd = obs.fairPriceUsdcPerWeth;
  const byProfit =
    expectedUsd > 0 && ethUsd > 0
      ? BigInt(Math.floor(((expectedUsd * TIP_MAX_FRAC) / ethUsd / Number(gas)) * 1e18))
      : 0n;
  const capWei = byProfit < TIP_ABS_CAP_WEI ? byProfit : TIP_ABS_CAP_WEI;
  const log: Record<string, unknown> = { expectedUsd: Math.round(expectedUsd), capGwei: Number(capWei) / 1e9 };
  let bid = base;
  if (wantWei > capWei) log.skip = "over the cap";
  else if (tipSpentWei + wantWei * gas > TIP_EPOCH_BUDGET_WEI) log.skip = "epoch budget spent";
  else {
    bid = wantWei;
    tipSpentWei += bid * gas;
  }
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
    round - hedgeLoadedRound(round) >= HEDGE_PENDING_TTL_BLOCKS &&
    !liquidationBusy(round) &&
    !redemptionBusy(round);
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
    // (y) WETH borrowed on Aave since the epoch began is a short like any other drift.
    // (z) WETH supplied to Aave by the borrow-buy is still held.
    const debt = view.base === "WETH" ? hedgeDebtWeth(obs) - hedgeSuppliedWeth(obs) : 0;
    const driftUsd = (held - debt - (start.bases[view.base] ?? held)) * view.fair;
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
      // Closing goes out even when the ETH check below fails: a stranded position is worse than a
      // failed send.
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
    if (!ethOk) continue;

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

// ---- (g) stale venue sections ----

// When a venue's read fails twice, the runtime serves that venue's last good section marked
// `stale: { block, error }` instead of skipping the block (runtime/read.ts, PR #333). Its prices and
// positions are then from an older block: an AMM price against this block's fair is a gap that may not
// exist, and a GMX position may be missing an order that has since landed (sending the same order twice).
// So a stale venue is left out for this block, as if it were not there. The hedge then waits a block.
export function withoutStaleVenues(
  obs: AgentObservation,
  ctx?: AgentContext,
): AgentObservation {
  const protocols = obs.protocols as Record<string, unknown> | undefined;
  if (!protocols) return obs;
  const stale = Object.keys(protocols).filter((id) => {
    const section = protocols[id] as { stale?: unknown } | null | undefined;
    return !!section && typeof section === "object" && section.stale !== undefined;
  });
  if (stale.length === 0) return obs;
  const kept: Record<string, unknown> = {};
  for (const id of Object.keys(protocols)) if (!stale.includes(id)) kept[id] = protocols[id];
  ctx?.log({ round: obs.round, reason: "stale venues skipped", state: { stale } });
  return { ...obs, protocols: kept as AgentObservation["protocols"] };
}

// (s, 2026-11-16) Swap first. Transactions from one sender land in nonce order, and ctx.submit goes out before
// the returned action, so a 0.1 gwei GMX hedge submitted ahead of a tipped swap held the swap behind it at
// the end of the block: 413 swaps over 31 recorded runs, 144 of them reverted (local-test/reports/
// 2026-11-16-research/opportunity.md, nonce drag). With this on, a submitted action that bids less than the
// returned one is held back and sent right after it; one that bids as much or more keeps its place.
// Default since 2026-11-17 (OI_ARB_SWAP_FIRST=0 turns it off): test 41 (local, 5 regimes x 2 seeds) 65.74 vs
// 65.64, dragged swaps 93 -> 0 and tipped-swap reverts 144 -> 91; test 43 (Modal, 12 regimes x seeds 135/136)
// mean T 67.40 vs 66.24, +22.4k USDC, better in 17 of 24.
const SWAP_FIRST = process.env.OI_ARB_SWAP_FIRST !== "0";

function feeOf(action: unknown, fallback: bigint): bigint {
  const f = (action as { maxPriorityFeePerGasWei?: unknown } | null)?.maxPriorityFeePerGasWei;
  try {
    return f === undefined || f === null ? fallback : BigInt(f as string);
  } catch {
    return fallback;
  }
}

export async function decide(
  rawObs: AgentObservation,
  ctx?: AgentContext,
): Promise<AgentAction | Record<string, unknown> | null> {
  if (!SWAP_FIRST || !ctx) return decideInner(rawObs, ctx);
  const held: Array<AgentAction | Record<string, unknown>> = [];
  const wrapped: AgentContext = { ...ctx, submit: (a) => held.push(a) };
  const action = await decideInner(rawObs, wrapped);
  const def = BigInt(rawObs.limits.defaultPriorityFeePerGasWei);
  const isTx = action !== null && (action as { type?: string }).type !== "noop";
  const mainFee = isTx ? feeOf(action, def) : -1n;
  const after: Array<AgentAction | Record<string, unknown>> = [];
  for (const a of held) {
    if (isTx && feeOf(a, def) < mainFee) after.push(a);
    else ctx.submit(a);
  }
  if (after.length === 0) return action;
  ctx.submit(action as AgentAction);
  for (const a of after) ctx.submit(a);
  return null;
}

async function decideInner(
  rawObs: AgentObservation,
  ctx?: AgentContext,
): Promise<AgentAction | Record<string, unknown> | null> {
  // One read budget for everything this decide awaits (safety.ts).
  startReadBudget();
  const obs = withoutStaleVenues(rawObs, ctx);
  const views = marketViews(obs);
  const round = obs.round;
  const moveBps = new Map<string, number | undefined>();
  for (const view of views) {
    moveBps.set(view.base, recentMoveBps(view.base, round, view.fair));
    recordFair(view.base, round, view.fair);
  }
  if (!start) {
    const bases: Record<string, number> = {};
    // (2026-11-13 red-team review) A decide timeout reloads the strategy in a new worker, and the old code
    // then took whatever it held mid-epoch as the basket: the drift read 0 and the hedge closed, leaving
    // the drift unhedged. In a scored epoch (obs.epoch is set) every official regime hands out the same
    // basket (rules §4.2), so a load well after the epoch's first block uses that instead.
    const midEpoch =
      obs.epoch !== undefined && obs.blocksRemaining !== undefined && obs.blocksRemaining < EPOCH_BLOCKS - RELOAD_GRACE_BLOCKS;
    for (const view of views)
      bases[view.base] =
        midEpoch && OFFICIAL_BASKET[view.base] !== undefined
          ? OFFICIAL_BASKET[view.base]
          : baseToFloat(BigInt(view.baseBalanceWei || "0"), view.baseDecimals);
    start = { bases, walletUsdc: obs.inventory.valueUsdc };
    if (midEpoch && ctx) ctx.log({ round: obs.round, reason: "reloaded mid-epoch: basket from the rules", state: { bases } });
  }
  const fee = obs.limits.defaultPriorityFeePerGasWei;

  // (n) launch capture (launch.ts; on by default, OI_ARB_LAUNCH=0 turns it off) before everything else: a sale
  // after a wave stops matters more than anything else this block, and an entry's tip lands ahead of
  // the wave only if it carries the wallet's lowest nonce (txs of one sender are mined in nonce order).
  // USDC it spends is not in this block's balance yet: the modules below see what is left, and the
  // arbitrage sits the block out.
  let obsAfterLaunch = obs;
  let launchSpent = 0n;
  let launchWethSold = 0n;
  if (LAUNCH && ctx) {
    try {
      const launch = await launchActions(obs, ctx);
      for (const action of launch.actions) ctx.submit(action);
      if (launch.actions.length > 0 || Object.keys(launch.state).length > 0)
        ctx.log({ round: obs.round, reason: "launch", state: { launch: launch.state } });
      launchSpent = launch.usdcSpent;
      launchWethSold = launch.wethSold;
    } catch (error) {
      ctx.log({ round: obs.round, reason: "launch error", state: { error: error instanceof Error ? error.message.split("\n")[0] : String(error) } });
    }
    if (launchSpent !== 0n || launchWethSold > 0n) {
      const left = BigInt(obs.balances.usdcUnits || "0") - launchSpent;
      const weth = BigInt(obs.balances.wethWei || "0") - launchWethSold;
      obsAfterLaunch = {
        ...obs,
        balances: { ...obs.balances, usdcUnits: (left > 0n ? left : 0n).toString(), wethWei: (weth > 0n ? weth : 0n).toString() },
      };
    }
  }

  // (h) liquidations first: a race won by whoever lands first (liquidate.ts)
  let usdcCommitted = launchSpent !== 0n || launchWethSold > 0n;
  if (ctx) {
    const liq = liquidationActions(obsAfterLaunch, ctx, fee, (expectedUsd, gas) =>
      tipFor(obs, fee, Number.POSITIVE_INFINITY, expectedUsd, gas, LIQ_TIP_FRAC, "liq"),
    );
    for (const action of liq.actions) ctx.submit(action);
    if (liq.actions.length > 0 || Object.keys(liq.state).length > 0)
      ctx.log({ round: obs.round, reason: "liquidation", state: { liq: liq.state } });
    // (i) Liquity redemptions when eUSD trades below par by more than the fee (redeem.ts)
    const red = redemptionActions(obsAfterLaunch, ctx, fee, (expectedUsd, gas) =>
      tipFor(obs, fee, Number.POSITIVE_INFINITY, expectedUsd, gas, LIQ_TIP_FRAC, "liq"),
    );
    for (const action of red.actions) ctx.submit(action);
    if (red.actions.length > 0 || Object.keys(red.state).length > 0)
      ctx.log({ round: obs.round, reason: "redemption", state: { redeem: red.state } });
    // USDC spent above is not in this block's balance yet: the arbs sit this block out rather than
    // size on money already committed (a buy leg short of USDC reverts and leaves the sell leg alone).
    usdcCommitted ||= [...liq.actions, ...red.actions].some(
      (a) => a.type === "rawBundle" || (a.type === "liquitySwapEusd" && a.tokenIn === "USDC"),
    );
    // (j) vuln pools (vulnSweep.ts; on by default, OI_ARB_VULN=0 turns it off): chunks under the skim threshold
    if (VULN_SWEEP && SHIPPED_RUNTIME && !usdcCommitted) {
      try {
        const vuln = await vulnSweepActions(obs, ctx, fee);
        for (const action of vuln.actions) ctx.submit(action);
        if (vuln.actions.length > 0 || Object.keys(vuln.state).length > 0)
          ctx.log({ round: obs.round, reason: "vuln sweep", state: { vuln: vuln.state } });
        if (vuln.usdcSpent > 0n) usdcCommitted = true;
      } catch (error) {
        ctx.log({ round: obs.round, reason: "vuln sweep error", state: { error: error instanceof Error ? error.message : String(error) } });
      }
    }
  }

  // (d) the hedge goes first and out of band: it has to keep closing through the endgame below
  let hedgeUsdcUnits = 0n;
  if (ctx) {
    const hedge = hedgeOrders(obsAfterLaunch, views, fee);
    for (const o of hedge.orders) {
      const g = o as { type?: string; collateral?: string; collateralAmount?: string };
      if (g.type === "gmxIncrease" && g.collateral === "USDC" && g.collateralAmount) hedgeUsdcUnits += BigInt(g.collateralAmount);
    }
    for (const order of hedge.orders) ctx.submit(order);
    if (hedge.orders.length > 0 || Object.keys(hedge.state).length > 0)
      ctx.log({ round: obs.round, reason: "gmx hedge", state: { hedge: hedge.state } });
  }

  // (y) borrowSell.ts (on by default; OI_ARB_BORROW_SELL=0 turns it off): in a deep down gap with the wallet's WETH spent,
  // supply USDC and borrow WETH on Aave; the next decide sells it with the deep single leg. The USDC supplied
  // is not in this block's balance yet, so the arbitrage sits the block out.
  if (ctx) {
    // (2026-11-24 final review) the USDC supply is sized on this block's balance: none when a liquidation, a
    // redemption or a vuln buy already spends it this block, and the GMX collateral sent above is taken off it
    const usdcNow = BigInt(obsAfterLaunch.balances.usdcUnits || "0");
    const obsForBorrow = hedgeUsdcUnits > 0n
      ? { ...obsAfterLaunch, balances: { ...obsAfterLaunch.balances, usdcUnits: (usdcNow > hedgeUsdcUnits ? usdcNow - hedgeUsdcUnits : 0n).toString() } }
      : obsAfterLaunch;
    let bs = usdcCommitted ? { actions: [] as AgentAction[], state: {} as Record<string, unknown> } : borrowSellActions(obsForBorrow, views, fee);
    // (z) borrow-buy (OI_ARB_BORROW_BUY=1): the mirror on a deep up gap, WETH supplied and USDC borrowed
    if (bs.actions.length === 0 && Object.keys(bs.state).length === 0) bs = borrowBuyActions(obsAfterLaunch, views, fee);
    for (const action of bs.actions) ctx.submit(action);
    if (bs.actions.length > 0 || Object.keys(bs.state).length > 0)
      ctx.log({ round: obs.round, reason: "aave borrow", state: { borrow: bs.state } });
    if (bs.actions.length > 0) return { type: "noop", reason: "collateral committed to an Aave borrow this block" };
  }

  // (e) the pair contract: deployed on the first block, then checked that its calls arrive
  let pairAddress: `0x${string}` | undefined;
  if (ctx && (ATOMIC_PAIR || BIG_FLASH) && SHIPPED_RUNTIME) {
    const pc = await pairContract(obs, ctx, fee);
    pairAddress = pc.address;
    if (pc.state.sent || pc.state.found || pc.state.lastCall || pc.state.paused || pc.state.error || pc.state.status !== "ready")
      ctx.log({ round: obs.round, reason: "pair contract", state: { pair: pc.state } });
  }

  // (aa) SELL_THROUGH (2026-11-22, on by default; OI_ARB_SELL_THROUGH=0 turns it off; test 61 with LIQ_FULL: 21 runs where a
  // liquidation went out +11.8k, mean T +1.14, cdp +5.0k): a liquidation or redemption commits USDC,
  // not the base, so a leg that sells the base still goes out this block. In lending / cdp / crash-down the
  // liquidation lands in the first block of the down gap, and this agent used to sit that block out: the
  // first gap trade came one round later in 64/74 lending, 46/56 cdp and 55/77 crash runs (median gap
  // 1,333-1,865 bps, expectedUsd 2.1-3.1k at that next round) while rivals took the first block.
  const launchCommitted = launchSpent !== 0n || launchWethSold > 0n;
  const sellOnly = SELL_THROUGH && usdcCommitted && !launchCommitted;
  if (usdcCommitted && !sellOnly) return { type: "noop", reason: launchCommitted ? "USDC committed to a launch entry this block" : "USDC committed to a liquidation or redemption this block" };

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
  if (sellOnly) bestTwo = null; // (aa) a 2-leg pair spends USDC
  // (f) competitor tips are read only in blocks that place no bid
  if (TIP_BID && ctx && !(bestTwo && bestTwo.spread * 10000 >= TIP_MIN_SPREAD_BPS)) readCompetitorTips(obs, ctx, views);
  if (SIZE_TO_FAIR && ctx) refreshDepth(obs, ctx, views);

  // Not enough of this decide's read budget left for the quotes: the bundle (safety.ts).
  if (bestTwo && pairAddress && ctx && budgetLeftMs() < MIN_BUDGET_FOR_QUOTES_MS) {
    ctx.log({ round: obs.round, reason: "pair as bundle", state: { pair: { skip: "read budget spent", leftMs: Math.round(budgetLeftMs()) } } });
    pairAddress = undefined;
  }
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
    // (j) the part of the drift a landed perp on the other side already offsets
    let hedgedUsdc = 0;
    if (NET_BAND) {
      const perpUsd = perpSignedUsd(gmxPositionOf(obs, view.base) ?? null);
      if (perpUsd * driftUsdc < 0) hedgedUsdc = Math.min(Math.abs(perpUsd), Math.abs(driftUsdc));
    }
    for (const venue of view.venues) {
      const gap = view.fair / venue.price - 1;
      const gapAbs = Math.abs(gap);
      const buyBase = gap > 0;
      const bigGap = BIG_GAP_BYPASS && gapAbs >= BIG_GAP_BPS / 10000;
      if (fast && !bigGap) continue;
      const deep = DEEP_GAP && bigGap && gapAbs >= DEEP_GAP_BPS / 10000;
      const bandUsdc = deep
        ? start.walletUsdc * DEEP_DRIFT_FRAC
        : bigGap
          ? start.walletUsdc * BIG_GAP_DRIFT_FRAC
          : driftCapUsdc;
      // (b) a leg is restoring when it moves a base that is noticeably off the basket back toward it
      const restoring =
        INVENTORY_MODE === "rebalance" &&
        Math.abs(driftUsdc) >= start.walletUsdc * REBALANCE_MIN_DRIFT_FRAC &&
        (buyBase ? driftUsdc < 0 : driftUsdc > 0);
      // Profitability line: a single swap toward fair pays that venue's fee, so only fire when gap exceeds
      // "fee + safety margin" (same idea as 2-leg). Fee-aware informed flow keeps deviations within the fee
      // band, so if the threshold is below the fee it keeps firing on in-band deviations every block and losing to fees.
      const margin = restoring
        ? Math.max(0, SINGLE_MARGIN_BPS - REBALANCE_DISCOUNT_BPS)
        : SINGLE_MARGIN_BPS;
      const singleLegCost = (venue.feeBps + margin) / 10000;
      if (gapAbs <= singleLegCost) continue;
      // A restoring leg that only clears the discounted line may undo the drift, not overshoot it.
      const clearsFullLine = gapAbs > (venue.feeBps + SINGLE_MARGIN_BPS) / 10000;
      let roomUsdc =
        restoring && !clearsFullLine
          ? Math.abs(driftUsdc)
          : buyBase
            ? bandUsdc - driftUsdc
            : bandUsdc + driftUsdc;
      // (j) a small leg further off the basket: the band on the unhedged drift, the spot drift capped
      const away = buyBase ? driftUsdc > 0 : driftUsdc < 0;
      if (NET_BAND && !bigGap && away && hedgedUsdc > 0) {
        const spotCapUsdc = Math.max(bandUsdc, start.walletUsdc * NET_BAND_MAX_FRAC);
        roomUsdc = Math.min(roomUsdc + hedgedUsdc, spotCapUsdc - Math.abs(driftUsdc));
      }
      // (r) a big-gap leg further off the basket: the band on the drift net of the landed perp, spot capped
      if (BIG_NET_BAND && bigGap && away) {
        const perpUsd = perpSignedUsd(gmxPositionOf(obs, view.base) ?? null);
        const hedged = perpUsd * driftUsdc < 0 ? Math.min(Math.abs(perpUsd), Math.abs(driftUsdc)) : 0;
        if (hedged > 0)
          roomUsdc = Math.max(roomUsdc, Math.min(roomUsdc + hedged, start.walletUsdc * BIG_SPOT_MAX_FRAC - Math.abs(driftUsdc)));
      }
      if (roomUsdc <= 0) continue;
      if (sellOnly && buyBase) continue; // (aa) USDC is committed this block
      const tokenIn = buyBase ? "USDC" : view.base;
      const cap = buyBase ? usdcBal : BigInt(view.baseBalanceWei || "0");
      if (cap <= 0n) continue;
      const sizeBps = deep
        ? DEEP_SIZE_BPS
        : Math.min(MAX_SIZE_BPS, Math.max(MIN_SIZE_BPS, Math.floor(gapAbs * GAP_GAIN)));
      let bySize = (cap * BigInt(sizeBps)) / 10000n;
      // (u) size by depth where it is known: the amount to the edge of the venue's fee band at fair
      const toFair = fairSizeIn(obs, view, venue, buyBase);
      if (toFair !== undefined) {
        const maxIn = (cap * BigInt(FAIR_MAX_BPS)) / 10000n;
        bySize = toFair < maxIn ? toFair : maxIn;
      }
      const byRoom = buyBase
        ? floatToBase(roomUsdc, 6)
        : floatToBase(roomUsdc / view.fair, view.baseDecimals);
      const amountIn = bySize < byRoom ? bySize : byRoom;
      if (amountIn <= 0n) continue;
      let wantIn: bigint | undefined;
      if (FUND_SELL && buyBase && bigGap) {
        const byStack = floatToBase((start.walletUsdc * sizeBps) / 10000, 6);
        wantIn = byStack < byRoom ? byStack : byRoom;
      }
      // Deep legs rank first, then restoring legs; within a class the widest gap wins.
      const better =
        !bestOne ||
        (deep && !bestOne.deep) ||
        (deep === !!bestOne.deep &&
          ((restoring && !bestOne.restoring) || (restoring === bestOne.restoring && gapAbs > bestOne.gapAbs)));
      if (better)
        bestOne = { base: view.base, venue, gapAbs, tokenIn, amountIn, restoring, wantIn, deep };
    }
  }

  // (g) what the best single leg expects to make: its size times the gap left after the venue fee
  let singleUsd = 0;
  if (bestOne) {
    const view = views.find((v) => v.base === bestOne!.base);
    const sizeIn =
      DEEP_TIP && FUND_SELL && bestOne.deep && bestOne.wantIn !== undefined && bestOne.wantIn > bestOne.amountIn
        ? bestOne.wantIn
        : bestOne.amountIn;
    const sizeUsd =
      bestOne.tokenIn === "USDC"
        ? Number(sizeIn) / 1e6
        : baseToFloat(sizeIn, view?.baseDecimals ?? 18) * (view?.fair ?? 0);
    singleUsd = sizeUsd * Math.max(0, bestOne.gapAbs - bestOne.venue.feeBps / 10000);
  }
  const bundleUsd = bestTwo ? (Number(bestTwo.usdcIn) / 1e6) * bestTwo.netEdge : 0;
  const singleFirst = PREFER_SINGLE && bestOne !== null && singleUsd > bundleUsd;

  if (bestTwo && !singleFirst) {
    // (f) expected profit: the buy leg's size times the net edge over both fees and the margin
    const expectedUsd = (Number(bestTwo.usdcIn) / 1e6) * bestTwo.netEdge;
    let tip = tipFor(obs, fee, bestTwo.spread * 10000, expectedUsd, TIP_BUNDLE_GAS);
    if (BUNDLE_FLOOR && BigInt(tip.fee) < SINGLE_TIP_FLOOR_WEI && bestTwo.spread * 10000 < TIP_MIN_SPREAD_BPS)
      tip = flatTip(obs, fee, expectedUsd, TIP_BUNDLE_GAS, SINGLE_TIP_FLOOR_WEI);
    if (tip.log && ctx) ctx.log({ round: obs.round, reason: "tip bid", state: { tip: { ...tip.log, kind: "bundle" } } });
    const withBase = (a: Record<string, unknown>): Record<string, unknown> =>
      bestTwo!.base === "WETH" ? a : { ...a, base: bestTwo!.base };
    const legSlippage = EDGE_SLIPPAGE
      ? pairEdgeSlippageBps(bestTwo.spread, bestTwo.cheap.feeBps, bestTwo.rich.feeBps, LEG_SLIPPAGE_BPS)
      : LEG_SLIPPAGE_BPS;
    const bundle = {
      type: "bundle",
      actions: [
        withBase({
          type: bestTwo.cheap.swapType,
          tokenIn: "USDC",
          amountIn: bestTwo.usdcIn.toString(),
          slippageBps: legSlippage,
        }),
        withBase({
          type: bestTwo.rich.swapType,
          tokenIn: bestTwo.base,
          amountIn: bestTwo.baseSell.toString(),
          slippageBps: legSlippage,
        }),
      ],
      maxPriorityFeePerGasWei: tip.fee,
    };
    return bundle;
  }

  if (!bestOne) {
    return {
      type: "noop",
      reason:
        (gated.length
          ? `no funded venue gap (fast market, single legs paused${BIG_GAP_BYPASS ? ` below ${BIG_GAP_BPS} bps` : ""}: ${gated.map((b) => safeLabel(b)).join(",")})`
          : "no funded venue gap") +
        (bundleGated.length ? ` (fast market, bundles paused: ${bundleGated.map((b) => safeLabel(b)).join(",")})` : ""),
    };
  }
  let singleFee = fee;
  if (SINGLE_TIP && bestOne.gapAbs >= BIG_GAP_BPS / 10000) {
    // (ac, 2026-11-23 lending report, flag OI_ARB_DEEP_FLOOR=1) a deep leg (DEEP_GAP_BPS) bids at least the cap:
    // "highest seen + 0.01" loses to adaptive-arb's 1.2x, and the tip window is not read in a run of bid blocks
    // (t67 lending 2160: bid 6.03 off a stale 6.02, adaptive-arb 7.20 took 2161, six reverts after).
    // The floor stays under the profit cap (a floor over it would fall back to the default fee).
    let floor = SINGLE_TIP_FLOOR_WEI;
    if (DEEP_FLOOR && bestOne.deep && obs.fairPriceUsdcPerWeth > 0 && singleUsd > 0) {
      const byProfit = BigInt(Math.floor(((singleUsd * TIP_MAX_FRAC) / obs.fairPriceUsdcPerWeth / Number(TIP_SINGLE_GAS)) * 1e18));
      const f = byProfit < TIP_ABS_CAP_WEI ? byProfit : TIP_ABS_CAP_WEI;
      if (f > floor) floor = f;
    }
    const tip = tipFor(obs, fee, bestOne.gapAbs * 10000, singleUsd, TIP_SINGLE_GAS, TIP_MAX_FRAC, "arb", floor);
    singleFee = tip.fee;
    if (tip.log && ctx) ctx.log({ round: obs.round, reason: "tip bid", state: { tip: { ...tip.log, kind: "single", ...(floor !== SINGLE_TIP_FLOOR_WEI ? { deepFloor: true } : {}) } } });
  }
  else if (SMALL_TIP) {
    // (k) small single legs: a flat bid over the informed flow, under the same cap
    let tip = flatTip(obs, fee, singleUsd, TIP_SINGLE_GAS, SINGLE_TIP_FLOOR_WEI);
    if (SMALL_BID) {
      // (aa) over the competitors when it fits; the flat floor otherwise
      const sb = smallBidTip(obs, fee, singleUsd, TIP_SINGLE_GAS);
      if (BigInt(sb.fee) > BigInt(tip.fee)) tip = { fee: sb.fee, log: { ...sb.log, kind2: "smallbid" } };
    }
    singleFee = tip.fee;
    if (tip.log && ctx) ctx.log({ round: obs.round, reason: "tip bid", state: { tip: { ...tip.log, kind: "small" } } });
  }
  const action: Record<string, unknown> = {
    type: bestOne.venue.swapType,
    tokenIn: bestOne.tokenIn,
    amountIn: bestOne.amountIn.toString(),
    maxPriorityFeePerGasWei: singleFee,
    slippageBps: EDGE_SLIPPAGE
      ? singleEdgeSlippageBps(bestOne.gapAbs, bestOne.venue.feeBps, SINGLE_SLIPPAGE_BPS)
      : WIDE_SLIP
        ? wideSlippageBps(bestOne.gapAbs, bestOne.venue.feeBps)
        : SINGLE_SLIPPAGE_BPS,
  };
  if (bestOne.base !== "WETH") action.base = bestOne.base;
  const funded = FUND_SELL ? fundedBuy(obs, views, moveBps, bestOne, action, singleFee, ctx) : null;
  if (funded) return funded;
  return action;
}

// (q) a big-gap buy short of USDC: sell an over-held base first in the same bundle, buy with both.
function fundedBuy(
  obs: AgentObservation,
  views: MarketView[],
  moveBps: Map<string, number | undefined>,
  leg: SingleLeg,
  buy: Record<string, unknown>,
  fee: string,
  ctx: AgentContext | undefined,
): AgentAction | null {
  if (!start || leg.tokenIn !== "USDC" || leg.wantIn === undefined) return null;
  const shortUsd = Number(leg.wantIn - leg.amountIn) / 1e6;
  if (shortUsd < 1000) return null;
  const edge = leg.gapAbs - leg.venue.feeBps / 10000;
  let best: { view: MarketView; venue: MarketView["venues"][number]; cost: number; sellUsd: number } | null = null;
  for (const view of views) {
    if (view.base === leg.base || !(view.fair > 0)) continue;
    const move = moveBps.get(view.base);
    if (move === undefined || move >= FAST_MOVE_BPS) continue; // its own fair may be stale
    const held = baseToFloat(BigInt(view.baseBalanceWei || "0"), view.baseDecimals);
    const floor = (start.bases[view.base] ?? held) * (leg.deep ? DEEP_FUND_KEEP : 1);
    const overUsd = (held - floor) * view.fair;
    if (overUsd < 1000) continue;
    for (const venue of view.venues) {
      if (!(venue.price > 0)) continue;
      const cost = Math.max(0, 1 - venue.price / view.fair) + venue.feeBps / 10000;
      if (cost * 10000 > FUND_SELL_MAX_COST_BPS || cost > edge / 3) continue;
      const sellUsd = Math.min(shortUsd, overUsd);
      if (!best || cost < best.cost || (cost === best.cost && sellUsd > best.sellUsd))
        best = { view, venue, cost, sellUsd };
    }
  }
  if (!best) return null;
  const sellBase = floatToBase(best.sellUsd / best.view.fair, best.view.baseDecimals);
  const held = BigInt(best.view.baseBalanceWei || "0");
  const sellAmt = sellBase < held ? sellBase : held;
  if (sellAmt <= 0n) return null;
  const proceedsUsd =
    baseToFloat(sellAmt, best.view.baseDecimals) * best.venue.price * (1 - best.venue.feeBps / 10000) * FUND_SELL_HAIRCUT;
  const buyIn = leg.amountIn + floatToBase(proceedsUsd, 6);
  const sell: Record<string, unknown> = {
    type: best.venue.swapType,
    tokenIn: best.view.base,
    amountIn: sellAmt.toString(),
    slippageBps: SINGLE_SLIPPAGE_BPS,
  };
  if (best.view.base !== "WETH") sell.base = best.view.base;
  if (ctx)
    ctx.log({
      round: obs.round,
      reason: "funded buy",
      state: {
        fund: {
          buyBase: leg.base,
          gapBps: Math.round(leg.gapAbs * 10000),
          ownUsdc: Number(leg.amountIn) / 1e6,
          wantUsdc: Number(leg.wantIn) / 1e6,
          sellBase: best.view.base,
          sellUsd: Math.round(best.sellUsd),
          costBps: Math.round(best.cost * 10000),
          ...(leg.deep ? { deep: true } : {}),
        },
      },
    });
  const { maxPriorityFeePerGasWei: _f, ...buyLeg } = buy;
  return {
    type: "bundle",
    actions: [sell, { ...buyLeg, amountIn: buyIn.toString() }],
    maxPriorityFeePerGasWei: fee,
  } as unknown as AgentAction;
}
