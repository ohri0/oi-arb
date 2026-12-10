/**
 * (n) Launch capture (OI_ARB_LAUNCH=1; off by default). The `launch` regime's new tokens
 * (config/regimes/launch.yaml, the simulator docs on new token listings).
 *
 * What the environment does: mid-run it lists 2-3 tokens, each in a thin full-range Uniswap V3 pool
 * against USDC (0.3%), published through the registry one block after creation. Per token, either a
 * dud (no buying at all) or a demand wave: a dedicated wallet buys a fixed USDC amount `b` every block
 * (its first buy lands the block after the registry entry), and after each buy stops for good with
 * probability 0.04 (at most 75 buys), or the first block it finds the pool above a secret per-token
 * ceiling (uniform on [1.5, 4] x the 1.00 USDC listing price). Then it holds 24-36 blocks and sells
 * back. Its trades go out at an ordinary fee (lognormal around 1.4 gwei) with a 3-6% slippage limit.
 * Tokens held at the bell are worth zero.
 *
 * The strategy is scripts/measureLaunchFrontRun.ts's "front-run" (+8.4k/epoch there against +3.7k for
 * launch-sniper): confirm a wave on its first buy, buy once at the size that maximises the expected
 * profit under the published stop and ceiling distributions, landing ahead of the wave's next buy, and
 * sell everything the block after the tape shows the wave stopped.
 *
 *  - Which pools: only verified environment listings (lib/launchSwap.ts launchPools), never our own.
 *  - Which buyer is the wave: the wave wallets are funded with 320k USDC (core LAUNCH_WAVE_USDC_UNITS,
 *    the most a wave that runs to the cap can spend); a participant starts with 25k USDC in a ~76k
 *    basket. A buyer holding at least WAVE_MIN_USDC whose buy is a wave-sized slice of the pool
 *    (b / seeded USDC in [0.9%, 4.5%]) is the wave; failing the balance read, a buyer that bought in two
 *    consecutive blocks. (Every wallet has the runtime's standing max approval to the router, so the
 *    allowance tells nothing.)
 *  - Is it still buying: a block with the wave's buy in the Swap logs. Our own entry usually reverts
 *    the wave's buy of that block (its 3-6% limit), and the wave then buys the missed amount in the
 *    next block, so a block with no buy but with the wave wallet's nonce advanced (a reverted buy) is
 *    still alive. No buy and no nonce change (or two blocks without a buy, or a sale by the wave) =
 *    stopped.
 *  - Entry: the block the wave's buy is seen (at most MAX_SEEN_BUYS into the wave), size from the
 *    model on the pool's state read from the Swap log, capped by BUDGET_FRAC of the USDC on hand split
 *    over the waves entered this block, minOut from the quoter, tip TIP_GWEI (over the wave's fee).
 *  - Exit: stopped wave, MAX_HOLD_BLOCKS, a position whose quote fell under STOP_LOSS_FRAC of its
 *    cost, a held token whose wave cannot be identified (restart), or EXIT_END_BLOCKS before the end.
 *    minOut from the quoter, same tip. Retried (fresh quote, wider limit) when the sale did not land.
 *
 * Safety: a sale approves the router for exactly the tokens sold (swapBundle). A buy sends no approve:
 * the wallet's standing USDC approval to the router (set up by the runtime for the Uniswap venue) covers
 * it, and an exact approve would overwrite that approval and leave the arbitrage's Uniswap legs without
 * one; only when the standing approval is short of the buy does it go out as swapBundle. No contracts; the
 * only contracts called are the environment's token, pool, quoter and router. Reads are bounded: per
 * block one getLogs over the watched pools (<= LOG_LOOKBACK blocks), at most MAX_ALLOWANCE_READS
 * allowance reads, and per open position one nonce, one balance and one quote, each under withDeadline.
 */
import { parseAbi, type Address, type PublicClient } from "viem";
import type { AgentAction, AgentContext, AgentObservation } from "@eris/sdk";
import { erc20Abi } from "@eris/sdk/abis.js";
import { TOKENS, UNISWAP } from "@eris/sdk/constants.js";
import {
  applySlippage,
  exactInputSingleTx,
  launchPools,
  launchTokenCodehash,
  poolFee,
  quoteLaunch,
  swapBundle,
  tokenBalance,
  type LaunchPool,
} from "../lib/launchSwap.js";
import { marketViews } from "../lib/markets.js";
import { withDeadline } from "./safety.js";

function envNum(name: string, fallback: number): number {
  const raw = typeof process !== "undefined" ? process.env[name] : undefined;
  if (raw === undefined || raw === "") return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? v : fallback;
}

// Default ON since 2026-11-16 (test 31b: launch +8.9k/epoch over noop vs ~1.1k without). OI_ARB_LAUNCH=0 turns it off.
export const LAUNCH = typeof process === "undefined" || process.env.OI_ARB_LAUNCH !== "0";
// Share of the USDC on hand the entries of one block may use together.
const BUDGET_FRAC = envNum("OI_ARB_LAUNCH_BUDGET_FRAC", 0.7);
// (funding) When the USDC on hand is short of what the model wants, the entry block first sells WETH
// for USDC on the venue with the best bid, at the same tip, so it lands just before the buys (nonce
// order). Up to FUND_WETH_FRAC of the WETH held and FUND_MAX_USD. launch#124 (test 31): the arbitrage
// had turned the USDC into +20k of WETH drift and the entry could size only 150 USDC into a 52-block
// wave. OI_ARB_LAUNCH_FUND_WETH=0 turns it off.
const FUND_WETH = typeof process !== "undefined" && process.env.OI_ARB_LAUNCH_FUND_WETH !== "0";
const FUND_WETH_FRAC = envNum("OI_ARB_LAUNCH_FUND_WETH_FRAC", 0.5);
const FUND_MAX_USD = envNum("OI_ARB_LAUNCH_FUND_MAX_USD", 20_000);
const FUND_SLIPPAGE_BPS = 50;
// The USDC a sale is counted on: its expected proceeds less this (slippage limit plus margin).
const FUND_HAIRCUT = 0.01;
// Hard cap per entry, USDC.
const MAX_ENTRY_USDC = envNum("OI_ARB_LAUNCH_MAX_USDC", 30_000);
// Expected profit an entry must clear, USDC (gas is ~$5 a round trip at the tip below).
const MIN_EV_USDC = envNum("OI_ARB_LAUNCH_MIN_EV_USDC", 40);
// Priority fee on entries and exits. The wave pays ~1.4 gwei (lognormal, sigma 0.35: 2.5 gwei at the
// 95th percentile, ~4 at 1 in 10,000); 6 gwei x ~250k gas is ~$4.5 at $3,000.
const TIP_WEI = BigInt(Math.round(envNum("OI_ARB_LAUNCH_TIP_GWEI", 12.37) * 1e9));
// (1126d) Entries (and the funding sale sent just before them, so the buys are not held behind it in nonce order)
// bid LAUNCH_TIP_EV_FRAC of the best entry's expected profit over LAUNCH_TIP_GAS, never under TIP_WEI, never over
// LAUNCH_TIP_CAP_WEI, plus 0.137 gwei: a flat number is a tie for any rival on the same number (t88: a twin at the same
// 6 gwei took the launch by arrival), and 12.38 beats it. At EV $2,500 that is the cap, ~$27 a buy against the EV.
const LAUNCH_TIP_EV_FRAC = envNum("OI_ARB_LAUNCH_TIP_EV_FRAC", 0.4); // (1126f) was 0.02; test 97: 0.4 took both launches from 0.2
const LAUNCH_TIP_GAS = 250_000;
const LAUNCH_TIP_CAP_WEI = BigInt(Math.round(envNum("OI_ARB_LAUNCH_TIP_CAP_GWEI", 1000) * 1e9));
const LAUNCH_TIP_BUMP_WEI = 137_000_000n;
function launchEntryTipWei(evUsd: number, ethUsd: number): bigint {
  let t = TIP_WEI;
  if (evUsd > 0 && ethUsd > 0) {
    const byEv = BigInt(Math.floor(((evUsd * LAUNCH_TIP_EV_FRAC) / ethUsd / LAUNCH_TIP_GAS) * 1e18));
    if (byEv > t) t = byEv;
  }
  if (t > LAUNCH_TIP_CAP_WEI) t = LAUNCH_TIP_CAP_WEI;
  return t + LAUNCH_TIP_BUMP_WEI;
}
const ENTRY_SLIPPAGE_BPS = envNum("OI_ARB_LAUNCH_ENTRY_SLIPPAGE_BPS", 300);
const EXIT_SLIPPAGE_BPS = envNum("OI_ARB_LAUNCH_EXIT_SLIPPAGE_BPS", 400);
const EXIT_RETRY_SLIPPAGE_BPS = envNum("OI_ARB_LAUNCH_EXIT_RETRY_SLIPPAGE_BPS", 1000);
// Enter at most this many wave buys in (the price climbs toward the ceiling; the model sizes for it).
const MAX_SEEN_BUYS = envNum("OI_ARB_LAUNCH_MAX_SEEN_BUYS", 4);
// A pool with no identified wave this many blocks after its registry entry is a dud.
const DUD_AFTER_BLOCKS = envNum("OI_ARB_LAUNCH_DUD_AFTER_BLOCKS", 6);
const MAX_HOLD_BLOCKS = envNum("OI_ARB_LAUNCH_MAX_HOLD_BLOCKS", 90);
const STOP_LOSS_FRAC = envNum("OI_ARB_LAUNCH_STOP_LOSS_FRAC", 0.7);
// No entries with fewer blocks than this left; everything is sold from EXIT_END_BLOCKS on.
const ENTRY_MIN_REMAINING = envNum("OI_ARB_LAUNCH_ENTRY_MIN_REMAINING", 60);
const EXIT_END_BLOCKS = envNum("OI_ARB_LAUNCH_EXIT_END_BLOCKS", 25);
const MAX_ENTRY_ATTEMPTS = 2;
// The published wave distributions (config/regimes/launch.yaml).
const STOP_PROB = envNum("OI_ARB_LAUNCH_STOP_PROB", 0.04);
const RAMP_CAP = envNum("OI_ARB_LAUNCH_RAMP_CAP", 75);
const LISTING_PRICE = 1.0;
const CEIL_LO = envNum("OI_ARB_LAUNCH_CEIL_LO", 1.5) * LISTING_PRICE;
const CEIL_HI = envNum("OI_ARB_LAUNCH_CEIL_HI", 4) * LISTING_PRICE;
const WAVE_CAP_PRICE = 10 * LISTING_PRICE;
const CEIL_POINTS = 12;
// A wave buy is b = waveUsdcMult [0.25, 1] x seeded USDC / 23.8: 1.05%-4.2% of the seeded side.
const WAVE_B_MIN_FRAC = 0.009;
const WAVE_B_MAX_FRAC = 0.045;
const POOL_FEE = 0.003;
const LOG_LOOKBACK = 3;
const MAX_BALANCE_READS = 6;
const DUST_USDC_UNITS = 1_000_000n;
// A wave wallet starts the window with 320k USDC and a wave that runs to the cap spends ~315k of it;
// by the time it can be confirmed (its first few buys) it holds far more than this.
const WAVE_MIN_USDC_UNITS = BigInt(Math.round(envNum("OI_ARB_LAUNCH_WAVE_MIN_USDC", 150_000) * 1e6));
const READ_MS = 900;

const swapEvent = parseAbi([
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
])[0];

type Position = {
  costUnits: bigint;
  sentBlock: number;
  enteredBlock: number;
  attempts: number;
  landed: boolean;
  orphan: boolean;
  exitSentBlock?: number;
  exitAttempts: number;
};

type Track = {
  pool: LaunchPool;
  key: string;
  fee?: number;
  createdBlock: number;
  lastScanned: number;
  sqrtPriceX96?: bigint;
  liquidity?: bigint;
  wave?: Address;
  waveBuyBlocks: number[];
  waveB?: number; // USDC per wave buy (the first one seen)
  priceBeforeLastWaveBuy?: number;
  waveSold: boolean;
  waveNonce?: number;
  quiet: number; // blocks in a row without a wave buy in the logs
  stopped: boolean;
  status: "watch" | "dud" | "entered" | "done";
  pos?: Position;
  // recipient -> blocks it bought in (wave candidates)
  buyers: Map<string, { blocks: number[]; lastUsdc: number }>;
};

const tracks = new Map<string, Track>();
// buyer -> whether it held a wave wallet's USDC when first checked
const waveLike = new Map<string, boolean>();

export type LaunchResult = {
  actions: AgentAction[];
  state: Record<string, unknown>;
  // USDC committed this block, net of what a WETH sale sent first brings in.
  usdcSpent: bigint;
  wethSold: bigint;
};

// ---- the front-run model (scripts/measureLaunchFrontRun.ts, on the live pool's state) ----

/** Constant-product view of a full-range V3 pool: x USDC, y tokens (virtual reserves). */
class CpPool {
  constructor(
    public x: number,
    public y: number,
  ) {}
  price(): number {
    return this.x / this.y;
  }
  buy(usdc: number): number {
    if (!(usdc > 0)) return 0;
    const dx = usdc * (1 - POOL_FEE);
    const ny = (this.x * this.y) / (this.x + dx);
    const out = this.y - ny;
    this.x += dx;
    this.y = ny;
    return out;
  }
  quoteSell(tokens: number): number {
    if (!(tokens > 0)) return 0;
    const dy = tokens * (1 - POOL_FEE);
    return this.x - (this.x * this.y) / (this.y + dy);
  }
}

/** P(the wave buys m more blocks after now), m = 0..cap-seen, memoryless with the published stop. */
export function remainingWeights(seenBuys: number, stopProb = STOP_PROB, cap = RAMP_CAP): number[] {
  const maxM = Math.max(0, cap - seenBuys);
  const q = 1 - stopProb;
  const out = Array.from({ length: maxM + 1 }, (_, m) => q ** m * stopProb);
  out[maxM] = q ** maxM;
  return out;
}

/** The ceiling as the published range says, given the wave last bought at `lo` or above it. */
export function ceilingPoints(lo: number, hi = CEIL_HI): number[] {
  if (!(hi > lo)) return [];
  return Array.from({ length: CEIL_POINTS }, (_, k) => Math.min(WAVE_CAP_PRICE, lo + ((hi - lo) * (k + 0.5)) / CEIL_POINTS));
}

/** Expected profit (USDC) of buying `size` now, ahead of the wave's next buy, and selling on its stop. */
export function frontRunValue(x: number, y: number, b: number, size: number, weights: number[], ceilings: number[]): number {
  if (ceilings.length === 0) return -size;
  let value = 0;
  for (const ceiling of ceilings) {
    const p = new CpPool(x, y);
    const tokens = p.buy(size);
    let ev = weights[0] * (p.quoteSell(tokens) - size);
    let capped = false;
    for (let m = 1; m < weights.length; m++) {
      if (!capped && p.price() > ceiling) capped = true;
      if (!capped) p.buy(b);
      ev += weights[m] * (p.quoteSell(tokens) - size);
    }
    value += ev / ceilings.length;
  }
  return value;
}

export function bestFrontRunSize(
  x: number,
  y: number,
  b: number,
  cap: number,
  weights: number[],
  ceilings: number[],
): { size: number; ev: number } {
  let best = { size: 0, ev: 0 };
  if (!(cap > 0) || !(b > 0)) return best;
  const step = Math.max(50, cap / 80);
  for (let size = step; size <= cap + 1e-9; size += step) {
    const ev = frontRunValue(x, y, b, size, weights, ceilings);
    if (ev > best.ev) best = { size, ev };
  }
  return best;
}

/**
 * Split `budget` over several waves confirmed in the same block: chunk by chunk to the wave whose
 * expected profit grows most from it, each never past `capEach`. One wave gets its best size.
 */
export function allocateFrontRun(
  waves: Array<{ x: number; y: number; b: number; weights: number[]; ceilings: number[] }>,
  budget: number,
  capEach: number,
): Array<{ size: number; ev: number }> {
  const out = waves.map(() => ({ size: 0, ev: 0 }));
  if (!(budget > 0) || waves.length === 0) return out;
  const step = Math.max(50, budget / 60);
  let left = budget;
  while (left >= step) {
    let bestI = -1;
    let bestGain = 0;
    let bestEv = 0;
    waves.forEach((w, i) => {
      const size = out[i].size + step;
      if (size > capEach + 1e-9) return;
      const ev = frontRunValue(w.x, w.y, w.b, size, w.weights, w.ceilings);
      if (ev - out[i].ev > bestGain) [bestI, bestGain, bestEv] = [i, ev - out[i].ev, ev];
    });
    if (bestI < 0) break;
    out[bestI] = { size: out[bestI].size + step, ev: bestEv };
    left -= step;
  }
  return out;
}

// ---- pool state from the Swap logs ----

/** USDC per token, and the virtual reserves (USDC, tokens) of the full-range position. */
export function poolView(
  sqrtPriceX96: bigint,
  liquidity: bigint,
  tokenIsToken0: boolean,
): { price: number; x: number; y: number } {
  const s = Number(sqrtPriceX96) / 2 ** 96; // sqrt(token1 raw / token0 raw)
  const L = Number(liquidity);
  const usdcRaw = tokenIsToken0 ? L * s : L / s;
  const tokenRaw = tokenIsToken0 ? L / s : L * s;
  const x = usdcRaw / 10 ** TOKENS.USDC.decimals;
  const y = tokenRaw / 1e18;
  return { price: x / y, x, y };
}

/** USDC side seeded at the listing price, from the pool's liquidity (full range, 18 vs 6 decimals). */
function seededUsdc(liquidity: bigint): number {
  // At price p (USDC/token) the USDC side is L * sqrt(p * 1e6 / 1e18) / 1e6 ... = L * sqrt(p) / 1e12.
  return (Number(liquidity) * Math.sqrt(LISTING_PRICE)) / 1e12;
}

function rd<T>(p: Promise<T>): Promise<T | undefined> {
  return withDeadline(p, READ_MS).then(
    (v) => v,
    () => undefined,
  );
}

function usdcUnits(n: number): bigint {
  return BigInt(Math.max(0, Math.floor(n * 1e6)));
}

export async function launchActions(obs: AgentObservation, ctx: AgentContext): Promise<LaunchResult> {
  const out: LaunchResult = { actions: [], state: {}, usdcSpent: 0n, wethSold: 0n };
  if (!LAUNCH) return out;
  // Nothing on the registry that could be a launch: no reads at all.
  const usdc = TOKENS.USDC.address.toLowerCase();
  const hasCandidate = (obs.registry?.entries ?? []).some(
    (e) => e.kind === "uniswapV3Pool" && !e.mine && (e.token0?.toLowerCase() === usdc || e.token1?.toLowerCase() === usdc),
  );
  if (!hasCandidate && tracks.size === 0) return out;

  const client = ctx.publicClient as PublicClient;
  const self = obs.agentAddress as Address;
  const block = Number(obs.blockNumber);
  const remaining = obs.blocksRemaining ?? Number.POSITIVE_INFINITY;
  const tip = TIP_WEI.toString();

  // Only the environment's listings. The codehash is computed once per process (cached promise).
  const codehash = await rd(launchTokenCodehash(client));
  const pools = launchPools(obs, { tokenCodehash: codehash ?? null }).filter((p) => !p.mine);

  // ---- new pools: one balance read each (a restart mid-position finds what it holds) ----
  const fresh = pools.filter((p) => !tracks.has(p.pool.toLowerCase()));
  if (fresh.length > 0) {
    const [balances, fees] = await Promise.all([
      Promise.all(fresh.map((p) => rd(tokenBalance(client, p.token, self)))),
      Promise.all(fresh.map((p) => rd(poolFee(client, p.pool)))),
    ]);
    fresh.forEach((p, i) => {
      const t: Track = {
        pool: p,
        key: p.pool.toLowerCase(),
        createdBlock: block,
        lastScanned: Math.max(p.registeredAtBlock - 1, block - LOG_LOOKBACK - 1),
        waveBuyBlocks: [],
        waveSold: false,
        quiet: 0,
        stopped: false,
        status: "watch",
        buyers: new Map(),
      };
      if (fees[i] !== undefined) t.fee = fees[i];
      const held = balances[i];
      if (held !== undefined && held > 0n) {
        t.status = "entered";
        t.pos = { costUnits: 0n, sentBlock: block, enteredBlock: block, attempts: MAX_ENTRY_ATTEMPTS, landed: true, orphan: true, exitAttempts: 0 };
      } else if (block > p.registeredAtBlock + DUD_AFTER_BLOCKS + RAMP_CAP) {
        t.status = "done"; // long past: nothing to do with it
      }
      tracks.set(t.key, t);
    });
  }

  // ---- logs of the pools still in play ----
  const live = [...tracks.values()].filter((t) => t.status === "watch" || t.status === "entered");
  for (const t of live)
    if (t.status === "watch" && !t.wave && block > t.pool.registeredAtBlock + DUD_AFTER_BLOCKS) t.status = "dud";
  const scan = live.filter((t) => t.status === "watch" || t.status === "entered");
  if (scan.length === 0) return out; // nothing in play: nothing to log either
  const fromBlock = Math.max(Math.min(...scan.map((t) => t.lastScanned + 1)), block - LOG_LOOKBACK);
  const logs =
    fromBlock > block
      ? undefined
      : await rd(
          client.getLogs({
            address: scan.map((t) => t.pool.pool),
            event: swapEvent,
            fromBlock: BigInt(fromBlock),
            toBlock: BigInt(block),
          }),
        );
  const boughtNow = new Set<string>();
  if (logs) {
    const sorted = [...logs].sort((a, b) =>
      a.blockNumber === b.blockNumber ? Number(a.logIndex ?? 0) - Number(b.logIndex ?? 0) : Number((a.blockNumber ?? 0n) - (b.blockNumber ?? 0n)),
    );
    for (const log of sorted) {
      const t = tracks.get(String(log.address).toLowerCase());
      const bn = Number(log.blockNumber ?? 0n);
      if (!t || bn <= t.lastScanned) continue;
      const args = log.args as { recipient?: Address; amount0?: bigint; amount1?: bigint; sqrtPriceX96?: bigint; liquidity?: bigint };
      const usdcDelta = (t.pool.tokenIsToken0 ? args.amount1 : args.amount0) ?? 0n;
      const recipient = (args.recipient ?? "").toLowerCase();
      const priceBefore = t.sqrtPriceX96 !== undefined && t.liquidity !== undefined ? poolView(t.sqrtPriceX96, t.liquidity, t.pool.tokenIsToken0).price : LISTING_PRICE;
      if (args.sqrtPriceX96 !== undefined) t.sqrtPriceX96 = args.sqrtPriceX96;
      if (args.liquidity !== undefined) t.liquidity = args.liquidity;
      if (recipient === self.toLowerCase()) continue;
      if (t.wave && recipient === t.wave.toLowerCase()) {
        if (usdcDelta > 0n) {
          if (!t.waveBuyBlocks.includes(bn)) t.waveBuyBlocks.push(bn);
          t.priceBeforeLastWaveBuy = priceBefore;
          if (bn === block) boughtNow.add(t.key);
        } else if (usdcDelta < 0n) t.waveSold = true;
        continue;
      }
      if (usdcDelta > 0n && !t.wave) {
        const usdcIn = Number(usdcDelta) / 1e6;
        const b = t.buyers.get(recipient) ?? { blocks: [], lastUsdc: usdcIn };
        if (!b.blocks.includes(bn)) b.blocks.push(bn);
        b.lastUsdc = usdcIn;
        t.buyers.set(recipient, b);
        (b as { priceBefore?: number }).priceBefore = priceBefore;
      }
    }
    for (const t of scan) t.lastScanned = block;
  }

  // ---- identify the wave wallet among the buyers (its USDC balance) ----
  const toCheck: Array<{ t: Track; who: string }> = [];
  for (const t of scan) {
    if (t.wave || t.liquidity === undefined) continue;
    const seeded = seededUsdc(t.liquidity);
    for (const [who, b] of t.buyers) {
      const frac = b.lastUsdc / seeded;
      const plausible = frac >= WAVE_B_MIN_FRAC && frac <= WAVE_B_MAX_FRAC;
      const known = waveLike.get(who);
      if (known === true && plausible) {
        setWave(t, who, b, block, boughtNow);
        break;
      }
      if (known === undefined && plausible && toCheck.length < MAX_BALANCE_READS) toCheck.push({ t, who });
    }
  }
  if (toCheck.length > 0) {
    const reads = await Promise.all(
      toCheck.map(({ who }) =>
        rd(
          client.readContract({
            address: TOKENS.USDC.address,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [who as Address],
            blockNumber: BigInt(block),
          }) as Promise<bigint>,
        ),
      ),
    );
    toCheck.forEach(({ t, who }, i) => {
      const v = reads[i];
      if (v !== undefined) waveLike.set(who, v >= WAVE_MIN_USDC_UNITS);
      if (t.wave) return;
      const b = t.buyers.get(who)!;
      const consecutive = b.blocks.some((x) => b.blocks.includes(x - 1));
      if (v !== undefined ? v >= WAVE_MIN_USDC_UNITS : consecutive) setWave(t, who, b, block, boughtNow);
    });
  }

  // ---- is each identified wave still buying (and what do the open positions hold) ----
  const withWave = scan.filter((t) => t.wave);
  const entered = scan.filter((t) => t.status === "entered");
  const [nonces, balanceReads] = await Promise.all([
    Promise.all(withWave.map((t) => rd(client.getTransactionCount({ address: t.wave!, blockNumber: BigInt(block) })))),
    Promise.all(entered.map((t) => rd(tokenBalance(client, t.pool.token, self)))),
  ]);
  withWave.forEach((t, i) => updateAlive(t, nonces[i], boughtNow.has(t.key), !!logs));
  // A wave we did not (or could no longer) enter: stop reading its pool.
  for (const t of scan)
    if (t.status === "watch" && t.wave && (t.stopped || t.waveBuyBlocks.length > MAX_SEEN_BUYS)) t.status = "done";

  // ---- exits first ----
  const exits: Array<{ t: Track; reason: string }> = [];
  let pendingCheck: boolean | undefined;
  const ourPending = async (): Promise<boolean> => {
    if (pendingCheck === undefined) {
      const [p, l] = await Promise.all([
        rd(client.getTransactionCount({ address: self, blockTag: "pending" })),
        rd(client.getTransactionCount({ address: self, blockTag: "latest" })),
      ]);
      pendingCheck = p === undefined || l === undefined ? true : p > l;
    }
    return pendingCheck;
  };
  for (let i = 0; i < entered.length; i++) {
    const t = entered[i];
    const pos = t.pos!;
    const held = balanceReads[i];
    if (held === undefined) continue; // cannot size a sale this block
    if (held === 0n) {
      if (pos.exitSentBlock !== undefined || pos.landed) {
        t.status = "done";
      } else if (block >= pos.sentBlock + 1 && !(await ourPending())) {
        // the entry did not land (reverted): back to watching, maybe one more try
        t.status = pos.attempts < MAX_ENTRY_ATTEMPTS && !t.stopped ? "watch" : "done";
        t.pos = pos.attempts < MAX_ENTRY_ATTEMPTS ? { ...pos } : undefined;
        ctx.log({ round: obs.round, reason: "launch entry did not land", state: { launch: { pool: short(t.key), attempts: pos.attempts } } });
      }
      continue;
    }
    pos.landed = true;
    let reason = "";
    if (remaining <= EXIT_END_BLOCKS) reason = "end";
    else if (t.stopped) reason = "wave stopped";
    else if (block - pos.enteredBlock >= MAX_HOLD_BLOCKS) reason = "max hold";
    else if (!t.wave && block >= pos.enteredBlock + 2) reason = "no wave identified";
    if (!reason && pos.costUnits > 0n && t.sqrtPriceX96 !== undefined && t.liquidity !== undefined) {
      const v = poolView(t.sqrtPriceX96, t.liquidity, t.pool.tokenIsToken0);
      const value = new CpPool(v.x, v.y).quoteSell(Number(held) / 1e18);
      if (value < (Number(pos.costUnits) / 1e6) * STOP_LOSS_FRAC) reason = "stop loss";
    }
    if (!reason) continue;
    if (pos.exitSentBlock !== undefined && block < pos.exitSentBlock + 2 && remaining > EXIT_END_BLOCKS && (await ourPending())) continue;
    exits.push({ t, reason });
  }
  if (exits.length > 0) {
    await ensureFees(client, exits.map((e) => e.t));
    const quotes = await Promise.all(
      exits.map(({ t }) => {
        const held = balanceReads[entered.indexOf(t)]!;
        return t.fee === undefined
          ? Promise.resolve(undefined)
          : rd(quoteLaunch(client, { tokenIn: t.pool.token, tokenOut: TOKENS.USDC.address, fee: t.fee, amountIn: held }));
      }),
    );
    exits.forEach(({ t, reason }, i) => {
      const pos = t.pos!;
      const held = balanceReads[entered.indexOf(t)]!;
      const quoted = quotes[i];
      if (quoted === undefined || t.fee === undefined) return;
      if (quoted < DUST_USDC_UNITS) {
        t.status = "done";
        ctx.log({ round: obs.round, reason: "launch position abandoned (dust)", state: { launch: { pool: short(t.key), quoted: quoted.toString() } } });
        return;
      }
      const slip = pos.exitAttempts > 0 || remaining <= EXIT_END_BLOCKS ? EXIT_RETRY_SLIPPAGE_BPS : EXIT_SLIPPAGE_BPS;
      pos.exitSentBlock = block;
      pos.exitAttempts += 1;
      out.actions.push(
        swapBundle({
          tokenIn: t.pool.token,
          tokenOut: TOKENS.USDC.address,
          fee: t.fee,
          recipient: self,
          amountIn: held,
          minOut: applySlippage(quoted, slip),
          reason: "launch exit",
          maxPriorityFeePerGasWei: tip,
        }) as AgentAction,
      );
      ctx.log({
        round: obs.round,
        reason: "launch exit",
        state: {
          launch: {
            pool: short(t.key),
            why: reason,
            held: held.toString(),
            quotedUsdc: Number(quoted) / 1e6,
            costUsdc: Number(pos.costUnits) / 1e6,
            heldBlocks: block - pos.enteredBlock,
            waveBuys: t.waveBuyBlocks.length,
            attempt: pos.exitAttempts,
          },
        },
      });
    });
  }

  // ---- entries: a wave that bought this block ----
  if (remaining > ENTRY_MIN_REMAINING) {
    const cands = scan.filter(
      (t) =>
        t.status === "watch" &&
        t.wave &&
        !t.stopped &&
        !t.waveSold &&
        boughtNow.has(t.key) &&
        t.waveBuyBlocks.length <= MAX_SEEN_BUYS &&
        (t.pos?.attempts ?? 0) < MAX_ENTRY_ATTEMPTS &&
        t.sqrtPriceX96 !== undefined &&
        t.liquidity !== undefined &&
        t.waveB !== undefined,
    );
    if (cands.length > 0) {
      const usdcBal = BigInt(obs.balances.usdcUnits || "0");
      const usdcAvail = (Number(usdcBal) / 1e6) * BUDGET_FRAC;
      // what a WETH sale could add (funding)
      let fund: { swapType: string; sellPx: number; usd: number } | undefined;
      if (FUND_WETH) {
        const weth = marketViews(obs).find((v) => v.base === "WETH");
        const wethHeld = Number(BigInt(obs.balances.wethWei || "0")) / 1e18;
        let best: { swapType: string; sellPx: number } | undefined;
        for (const v of weth?.venues ?? []) {
          const px = v.sellPrice ?? v.price * (1 - v.feeBps / 10_000);
          if (px > 0 && (!best || px > best.sellPx)) best = { swapType: v.swapType, sellPx: px };
        }
        if (best && wethHeld > 0) fund = { ...best, usd: Math.min(FUND_MAX_USD, wethHeld * FUND_WETH_FRAC * best.sellPx) * (1 - FUND_HAIRCUT) };
      }
      const budget = usdcAvail + (fund?.usd ?? 0);
      const models = cands.map((t) => {
        const v = poolView(t.sqrtPriceX96!, t.liquidity!, t.pool.tokenIsToken0);
        const lo = Math.max(CEIL_LO, t.priceBeforeLastWaveBuy ?? LISTING_PRICE);
        return { x: v.x, y: v.y, b: t.waveB!, weights: remainingWeights(t.waveBuyBlocks.length), ceilings: ceilingPoints(lo), price: v.price };
      });
      const sizes = allocateFrontRun(models, budget, MAX_ENTRY_USDC);
      const plans: Array<{ t: Track; size: number; ev: number; price: number }> = [];
      cands.forEach((t, i) => {
        const best = sizes[i];
        const price = models[i].price;
        if (best.size > 0 && best.ev >= MIN_EV_USDC) plans.push({ t, size: best.size, ev: best.ev, price });
        else ctx.log({ round: obs.round, reason: "launch entry skipped", state: { launch: { pool: short(t.key), size: best.size, ev: Math.round(best.ev), price, budget: Math.round(budget) } } });
      });
      if (plans.length > 0) {
        await ensureFees(client, plans.map((p) => p.t));
        const [quotes, standing] = await Promise.all([
          Promise.all(
            plans.map((p) =>
              p.t.fee === undefined
                ? Promise.resolve(undefined)
                : rd(quoteLaunch(client, { tokenIn: TOKENS.USDC.address, tokenOut: p.t.pool.token, fee: p.t.fee, amountIn: usdcUnits(p.size) })),
            ),
          ),
          rd(
            client.readContract({
              address: TOKENS.USDC.address,
              abi: erc20Abi,
              functionName: "allowance",
              args: [self, UNISWAP.swapRouter],
            }) as Promise<bigint>,
          ),
        ]);
        // What the standing approval still covers after the buys before this one.
        let allowanceLeft = standing ?? 0n;
        // Fund the shortfall over the USDC on hand from WETH, sent before the buys.
        const fundable = plans.filter((p, i) => quotes[i] !== undefined && quotes[i]! > 0n && p.t.fee !== undefined);
        const totalUsd = fundable.reduce((a, p) => a + p.size, 0);
        const needUsd = totalUsd - usdcAvail;
        const entryTip = launchEntryTipWei(
          fundable.reduce((m, p) => (p.ev > m ? p.ev : m), 0),
          obs.fairPriceUsdcPerWeth,
        ).toString();
        if (fund && needUsd > 1) {
          const wethWei = BigInt(Math.ceil((needUsd / (fund.sellPx * (1 - FUND_HAIRCUT))) * 1e18));
          out.wethSold = wethWei;
          out.usdcSpent -= usdcUnits(needUsd);
          out.actions.push({
            type: fund.swapType,
            tokenIn: "WETH",
            amountIn: wethWei.toString(),
            slippageBps: FUND_SLIPPAGE_BPS,
            maxPriorityFeePerGasWei: entryTip,
          } as unknown as AgentAction);
          ctx.log({ round: obs.round, reason: "launch funding", state: { launch: { wethSold: Number(wethWei) / 1e18, needUsd: Math.round(needUsd), venue: fund.swapType } } });
        }
        plans.forEach((p, i) => {
          const quoted = quotes[i];
          const fee = p.t.fee;
          if (quoted === undefined || quoted <= 0n || fee === undefined) return;
          const amountIn = usdcUnits(p.size);
          const t = p.t;
          t.status = "entered";
          t.pos = {
            costUnits: amountIn,
            sentBlock: block,
            enteredBlock: block,
            attempts: (t.pos?.attempts ?? 0) + 1,
            landed: false,
            orphan: false,
            exitAttempts: 0,
          };
          out.usdcSpent += amountIn;
          const swap = {
            tokenIn: TOKENS.USDC.address,
            tokenOut: t.pool.token,
            fee,
            recipient: self,
            amountIn,
            minOut: applySlippage(quoted, ENTRY_SLIPPAGE_BPS),
          };
          const covered = allowanceLeft >= amountIn;
          if (covered) allowanceLeft -= amountIn;
          out.actions.push(
            (covered
              ? { type: "rawTx", tx: exactInputSingleTx(swap), reason: "launch entry", maxPriorityFeePerGasWei: entryTip }
              : swapBundle({ ...swap, reason: "launch entry", maxPriorityFeePerGasWei: entryTip })) as AgentAction,
          );
          ctx.log({
            round: obs.round,
            reason: "launch entry",
            state: {
              launch: {
                pool: short(t.key),
                sizeUsdc: Math.round(p.size),
                ev: Math.round(p.ev),
                price: p.price,
                waveB: t.waveB,
                waveBuys: t.waveBuyBlocks.length,
                seededUsdc: Math.round(seededUsdc(t.liquidity!)),
                attempt: t.pos.attempts,
                approve: !covered,
              },
            },
          });
        });
      }
    }
  }

  out.state = { tracks: summary() };
  return out;
}

function setWave(t: Track, who: string, b: { blocks: number[]; lastUsdc: number }, block: number, boughtNow: Set<string>): void {
  t.wave = who as Address;
  t.waveB = b.lastUsdc;
  t.waveBuyBlocks = [...b.blocks].sort((x, y) => x - y);
  t.priceBeforeLastWaveBuy = (b as { priceBefore?: number }).priceBefore;
  if (b.blocks.includes(block)) boughtNow.add(t.key);
  t.buyers.clear();
}

function updateAlive(t: Track, nonce: number | undefined, boughtThisBlock: boolean, logsRead: boolean): void {
  if (!t.wave) return;
  const prev = t.waveNonce;
  if (nonce !== undefined) t.waveNonce = nonce;
  if (!logsRead) return; // nothing new known
  if (t.waveSold) {
    t.stopped = true;
    return;
  }
  if (boughtThisBlock) {
    t.quiet = 0;
    return;
  }
  t.quiet += 1;
  // No buy this block. A reverted buy (ours landed ahead and moved the price past its limit) still
  // advances the wave wallet's nonce, and the wave buys the missed amount next block.
  const advanced = nonce !== undefined && prev !== undefined && nonce > prev;
  if (t.quiet >= 2 || (nonce !== undefined && prev !== undefined && !advanced)) t.stopped = true;
}

async function ensureFees(client: PublicClient, ts: Track[]): Promise<void> {
  const need = ts.filter((t) => t.fee === undefined);
  if (need.length === 0) return;
  const fees = await Promise.all(need.map((t) => rd(poolFee(client, t.pool.pool))));
  need.forEach((t, i) => {
    if (fees[i] !== undefined) t.fee = fees[i];
  });
}

function short(addr: string): string {
  return addr.slice(0, 10);
}

function summary(): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  for (const t of tracks.values())
    s[short(t.key)] = {
      st: t.status,
      wave: t.wave ? short(t.wave) : undefined,
      buys: t.waveBuyBlocks.length,
      quiet: t.quiet,
      stopped: t.stopped || undefined,
    };
  return s;
}
