/**
 * (u, 2026-11-17, flag) Size a single leg by pool depth: the amount that moves the venue to the edge of its
 * fee band at the fair price, instead of a fixed share of the balance.
 *
 * Why: the single leg used `clamp(gap x 200,000, 250, 2,500)` bps of the balance and never looked at depth,
 * so the same 25% overshoots a thinned pool and leaves most of a deep one's gap to the next trader. Over 31
 * recorded runs, sizing to fair inside the drift band would have added ~1.5k USDC per normal-regime epoch
 * (local-test/reports/2026-11-16-research/opportunity.md, sizing_band).
 *
 * The constant-product closed form (Uniswap V3 within a range behaves like one with virtual reserves
 * x*y = L^2; the seeded LP is full-range, and a Balancer 50/50 pool is one):
 *   buy  base (venue below fair): push the mid m to m' = F(1-f); USDC in = Y(sqrt(m'/m) - 1)/(1-f)
 *   sell base (venue above fair): push the mid m to m' = F/(1-f); base in = X(sqrt(m/m') - 1)/(1-f)
 * with X = sqrt(k/m), Y = sqrt(k*m), k = X*Y in human units. Curve (twocrypto) is not constant-product and
 * keeps the old sizing.
 *
 * Uniswap's L is in the observation. Balancer's balances are not: they are read off the hot path once per
 * block (getPoolTokens) and used from the next decide on; a size from a read more than a few blocks old is
 * not used.
 */
import type { AgentContext, AgentObservation } from "@eris/sdk";
import { BALANCER } from "@eris/sdk/constants.js";
import { marketFor, tokenInfo } from "@eris/sdk/markets.js";
import { balancerVaultAbi } from "@eris/sdk/abis.js";
import type { Hex } from "viem";
import type { AgentVenue, MarketView } from "../lib/markets.js";
import { withDeadline } from "./safety.js";

// Off (OI_ARB_SIZE_TO_FAIR=1 turns it on). Tests 44/45 (local, 12 regimes x seeds
// 138/139) +8.9k USDC at 0.8, but test 46 (seeds 140/141) +0.56 / -1.48 points: neutral over 48 epochs.
export const SIZE_TO_FAIR = process.env.OI_ARB_SIZE_TO_FAIR === "1";
// Share of the to-fair amount actually sent: the trade lands a block after the read, and others trade the
// same gap in the same block.
const FAIR_FRAC = Number(process.env.OI_ARB_SIZE_TO_FAIR_FRAC ?? "0.8");
// Never more than this share of the token being spent in one leg.
export const FAIR_MAX_BPS = Number(process.env.OI_ARB_SIZE_TO_FAIR_MAX_BPS ?? "5000");
const BALANCER_FEE = 0.003;
const READ_MAX_AGE_BLOCKS = 3n;
const READ_DEADLINE_MS = 800;

type Reserves = { block: bigint; base: number; usdc: number };
const balancerReserves = new Map<string, Reserves>();
let fetching = false;

/** Start this block's Balancer balance reads (not awaited; used from the next decide). */
export function refreshDepth(obs: AgentObservation, ctx: AgentContext, views: MarketView[]): void {
  if (!SIZE_TO_FAIR || fetching) return;
  const block = BigInt(obs.blockNumber);
  const jobs: Array<{ base: string; poolId: Hex; baseAddr: string; usdcAddr: string; baseDec: number }> = [];
  for (const view of views) {
    if (!view.venues.some((v) => v.protocol === "balancer")) continue;
    const poolId = marketFor("balancer", view.base as never)?.balancer?.poolId as Hex | undefined;
    if (!poolId) continue;
    const prev = balancerReserves.get(view.base);
    if (prev && prev.block >= block) continue;
    jobs.push({
      base: view.base,
      poolId,
      baseAddr: tokenInfo(view.base as never).address.toLowerCase(),
      usdcAddr: tokenInfo("USDC" as never).address.toLowerCase(),
      baseDec: view.baseDecimals,
    });
  }
  if (jobs.length === 0) return;
  fetching = true;
  withDeadline(
    Promise.all(
      jobs.map((j) =>
        ctx.publicClient
          .readContract({ address: BALANCER.vault, abi: balancerVaultAbi, functionName: "getPoolTokens", args: [j.poolId], blockNumber: block })
          .then((r) => {
            const [tokens, balances] = r as unknown as [string[], bigint[]];
            let base: number | undefined;
            let usdc: number | undefined;
            tokens.forEach((t, i) => {
              const a = t.toLowerCase();
              if (a === j.baseAddr) base = Number(balances[i]) / 10 ** j.baseDec;
              if (a === j.usdcAddr) usdc = Number(balances[i]) / 1e6;
            });
            if (base && usdc && base > 0 && usdc > 0) balancerReserves.set(j.base, { block, base, usdc });
          }),
      ),
    ),
    READ_DEADLINE_MS,
    false,
  )
    .catch(() => undefined)
    .finally(() => {
      fetching = false;
    });
}

function uniswapLiquidity(obs: AgentObservation, base: string): string | undefined {
  const u = obs.protocols?.uniswap;
  if (!u) return undefined;
  return base === "WETH" ? u.pool?.liquidity : u.markets?.[`${base}/USDC`]?.liquidity;
}

/**
 * The amount of the token spent (USDC on a buy, the base on a sell) that moves this venue to the edge of
 * its fee band at fair, times FAIR_FRAC; undefined when the venue's depth is not known (Curve, a missing or
 * old read), 0 when the venue is already inside the band.
 */
export function fairSizeIn(obs: AgentObservation, view: MarketView, venue: AgentVenue, buyBase: boolean): bigint | undefined {
  if (!SIZE_TO_FAIR) return undefined;
  const F = view.fair;
  let k: number;
  let m: number;
  let f: number;
  if (venue.protocol === "uniswap") {
    const L = uniswapLiquidity(obs, view.base);
    if (!L) return undefined;
    const l = Number(L);
    if (!(l > 0)) return undefined;
    k = (l * l) / 10 ** (view.baseDecimals + 6);
    m = venue.price;
    f = venue.feeBps / 10000;
  } else if (venue.protocol === "balancer") {
    const r = balancerReserves.get(view.base);
    if (!r || BigInt(obs.blockNumber) - r.block > READ_MAX_AGE_BLOCKS) return undefined;
    k = r.base * r.usdc;
    m = r.usdc / r.base;
    f = BALANCER_FEE;
  } else return undefined;
  if (!(k > 0) || !(m > 0) || !(F > 0) || !(f >= 0 && f < 0.1)) return undefined;
  const g = 1 - f;
  if (buyBase) {
    const target = F * g;
    if (target <= m) return 0n;
    const usdcIn = (Math.sqrt(k * m) * (Math.sqrt(target / m) - 1)) / g;
    return BigInt(Math.max(0, Math.floor(usdcIn * FAIR_FRAC * 1e6)));
  }
  const target = F / g;
  if (target >= m) return 0n;
  const baseIn = (Math.sqrt(k / m) * (Math.sqrt(m / target) - 1)) / g;
  return BigInt(Math.max(0, Math.floor(baseIn * FAIR_FRAC * 10 ** view.baseDecimals)));
}
