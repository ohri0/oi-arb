/**
 * (j2) vuln pools on borrowed money (OI_ARB_VULN_FLASH=1; off by default). 2026-11-16
 * (local-test/reports/2026-11-16-vuln-flash).
 *
 * The chunk sweep (vulnSweep.ts) buys the cheap base with the wallet's own USDC, and that is the limit: it
 * spends ~60% of 25k USDC while closing every pool of an epoch takes 0.4-0.5M. Here the same chunks are
 * bought inside one transaction of this agent's own contract (contracts/VulnSweep.sol):
 *
 *   flash-borrow USDC from Aave -> buy chunks across the pools -> sell the base on Uniswap / Balancer /
 *   Curve -> repay the loan + premium, and revert the lot unless the USDC left beats the start by minProfit.
 *
 * Planning (one call per block while pools are hot):
 *   1. The chunks: greedy over the pools' constant-product books (same formula as the pools), the next
 *      chunk always into the pool where it buys the most base, while it still buys under fair.
 *   2. The venues: each venue's own quoter at a few sizes of the base this could buy; the base of a plan is
 *      split across the venues by marginal output on those curves.
 *   3. The size: the prefix of the chunk sequence whose estimated round trip (sell back - USDC in - premium)
 *      is largest, inside a gas cap.
 *   4. The check: the contract call itself, run as eth_call from the owner (it returns profit and gas), for
 *      that size and a smaller one. The better one is sent if it beats the tip by a margin.
 * Every chunk's minOut is the larger of a fair floor and 99% of what the book says it buys, so a skimmed
 * chunk (30-60%) or a pool someone already moved stops buying from that pool instead of buying above fair.
 *
 * Fails closed into the chunk sweep: no artifact, no contract (not deployed, deploy not seen), a read that
 * did not answer, or no plan that clears its cost -- the sweep then runs as it did before this file.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeFunctionResult,
  encodeDeployData,
  encodeFunctionData,
  keccak256,
  parseAbiItem,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import type { AgentContext, AgentObservation } from "@eris/sdk";
import { AAVE } from "@eris/sdk/constants.js";
import { readForgeArtifact } from "@eris/sdk/forge.js";
import type { AgentProtocol } from "../lib/markets.js";
import { flashPremiumBps, legFor, quoteBatch, type Leg } from "./pairArb.js";
import { clipText, withDeadline } from "./safety.js";

// Default ON since 2026-11-16 (tests 29/32: vuln +3.5k/epoch, 0 flash reverts; the deploy-wait fix keeps PairArb alive). OI_ARB_VULN_FLASH=0 turns it off.
export const VULN_FLASH = process.env.OI_ARB_VULN_FLASH !== "0";
// Deploy the contract early (the block after the pre-approvals) in every epoch, vuln or not: ~1.7M gas at
// the default tip is well under 1 USDC, and the first pools can then be closed the block they are seen.
// "0": deploy only once the factory has listed a pool.
const PREDEPLOY = process.env.OI_ARB_VULN_FLASH_PREDEPLOY !== "0";
// A chunk of the flash must buy the base at least this far under fair (bps, after the pool fee). Low:
// the round trip as a whole is what is checked, and the venue sale costs more than this anyway.
const FLASH_MIN_EDGE_BPS = Number(process.env.OI_ARB_VULN_FLASH_MIN_EDGE_BPS ?? "15");
// ... and at least this share of what the book says it buys (a pool moved since the read stops buying).
const CHUNK_KEEP_BPS = 9_900n;
// Each sell leg must return at least this share of the venue quote it was planned on.
const SELL_KEEP_BPS = 9_800;
// Estimated gas: base cost (flash loan, sweep, the first touch of each pool) + per chunk + per sell leg.
// Measured on local-test/vulnflash-check.ts: ~14.6k per further chunk into a pool already touched, ~0.55M
// for the loan + 3 sell legs. Only sizes the plan: the eth_call's gasUsed decides what is sent.
const GAS_BASE = 900_000;
const GAS_PER_CHUNK = Number(process.env.OI_ARB_VULN_FLASH_GAS_PER_CHUNK ?? "18000");
const GAS_PER_SELL = 170_000;
// The runtime declares 1.3x its estimate; this is the cap on that declared limit, so the rest of the
// 10M per-block budget stays for the hedge, a pair and a few own-USDC chunks.
const FLASH_GAS_CAP = Number(process.env.OI_ARB_VULN_FLASH_GAS_CAP ?? "6500000");
const GAS_DECLARED_MULT = 1.3;
// Venue quote points per base, as shares of the most base the chunk sequence could buy.
const QUOTE_POINTS = [0.125, 0.25, 0.5, 0.75, 1];
// Slices the base is split into across the venues.
const SPLIT_SLICES = 24;
// Not worth a transaction below this simulated profit (USDC).
const MIN_PROFIT_USD = Number(process.env.OI_ARB_VULN_FLASH_MIN_PROFIT_USD ?? "20");
// The contract reverts below this share of the simulated profit (or the tip it pays, if larger).
const MIN_PROFIT_SHARE = 0.3;
// Tip: this share of the simulated profit over the gas, capped.
const TIP_FRAC = Number(process.env.OI_ARB_VULN_FLASH_TIP_FRAC ?? "0.05");
const TIP_CAP_WEI = BigInt(Math.round(Number(process.env.OI_ARB_VULN_FLASH_TIP_CAP_GWEI ?? "30") * 1e9));
// A sent call is judged after this many blocks (success = flashRuns went up).
const CHECK_BLOCKS = 2;
// Consecutive calls that did not succeed before the flash is paused, and for how long.
const MAX_MISSES = 3;
const PAUSE_BLOCKS = 30;
// (2026-11-16, test 29) The deploy can land late: at the start of a run the PairArb and VulnSweep deploys
// (1.2M + 1.7M gas) and the vuln pre-approvals queued for 11 blocks, one past the old 6-block timeout, and
// PairArb stayed off for the whole whale epoch (−8k). The search keeps going for DEPLOY_TIMEOUT_BLOCKS,
// every block for the first DEPLOY_FAST_BLOCKS and every DEPLOY_SLOW_EVERY blocks after. Never redeploys.
const DEPLOY_TIMEOUT_BLOCKS = 60;
const DEPLOY_FAST_BLOCKS = 12;
const DEPLOY_SLOW_EVERY = 3;
const DEPLOY_MIN_BLOCKS_LEFT = 20;
const LOG_LOOKBACK_BLOCKS = 1000n;

const KIND = keccak256(toHex("oi-arb.VulnSweep.v1"));
const DEPLOYED_EVENT = parseAbiItem("event Deployed(address indexed owner)");

type ContractState =
  | { status: "unknown" }
  | { status: "deploying"; round: number; fromBlock: bigint }
  | { status: "ready"; address: Address }
  | { status: "paused"; address: Address; until: number }
  | { status: "off"; reason: string };

let contract: ContractState = { status: "unknown" };
let inFlight: { round: number; countBefore: bigint } | undefined;
let misses = 0;

let artifact: { abi: Abi; bytecode: Hex } | undefined;
function sweepArtifact(): { abi: Abi; bytecode: Hex } {
  if (artifact) return artifact;
  try {
    artifact = readForgeArtifact("VulnSweep", resolve(dirname(fileURLToPath(import.meta.url)), "out"));
  } catch {
    artifact = readForgeArtifact("VulnSweep");
  }
  return artifact;
}

async function findContract(client: PublicClient, self: Address, fromBlock: bigint): Promise<Address | undefined> {
  const logs = await client.getLogs({ event: DEPLOYED_EVENT, args: { owner: self }, fromBlock, toBlock: "latest" });
  const seen = new Set<string>();
  for (let i = logs.length - 1; i >= 0 && seen.size < 6; i--) {
    const log = logs[i];
    const hash = log.transactionHash;
    if (!hash || seen.has(hash)) continue;
    seen.add(hash);
    try {
      const tx = await client.getTransaction({ hash });
      if (tx.from.toLowerCase() !== self.toLowerCase() || tx.to !== null) continue;
      const address = log.address as Address;
      const abi = sweepArtifact().abi;
      const [kind, owner, pool] = await Promise.all([
        client.readContract({ address, abi, functionName: "KIND" }),
        client.readContract({ address, abi, functionName: "owner" }),
        client.readContract({ address, abi, functionName: "aavePool" }),
      ]);
      if (kind === KIND && String(owner).toLowerCase() === self.toLowerCase() && String(pool).toLowerCase() === AAVE.Pool.toLowerCase())
        return address;
    } catch {
      // not ours or not readable
    }
  }
  return undefined;
}

async function flashRuns(client: PublicClient, address: Address): Promise<bigint> {
  return (await client.readContract({ address, abi: sweepArtifact().abi, functionName: "flashRuns" })) as bigint;
}

/**
 * Where the contract stands this block; deploys it (through ctx.submit) when `wantDeploy`. Returns the
 * address when a flash may be sent this block (ready, nothing in flight).
 */
export async function vulnFlashContract(
  obs: AgentObservation,
  ctx: AgentContext,
  fee: string,
  poolsListed: boolean,
): Promise<{ address?: Address; state: Record<string, unknown> }> {
  const state: Record<string, unknown> = {};
  if (!VULN_FLASH) return { state };
  const client = ctx.publicClient;
  const self = ctx.address;
  const round = obs.round;
  try {
    if (contract.status === "unknown") {
      if (!PREDEPLOY && !poolsListed) return { state };
      const head = await withDeadline(client.getBlockNumber());
      const fromBlock = head > LOG_LOOKBACK_BLOCKS ? head - LOG_LOOKBACK_BLOCKS : 0n;
      const found = await withDeadline(findContract(client, self, fromBlock));
      if (found) {
        contract = { status: "ready", address: found };
        state.found = found;
      } else if (obs.blocksRemaining !== undefined && obs.blocksRemaining < DEPLOY_MIN_BLOCKS_LEFT) {
        contract = { status: "off", reason: "too late to deploy" };
      } else {
        let data: Hex;
        try {
          const { abi, bytecode } = sweepArtifact();
          data = encodeDeployData({ abi, bytecode, args: [AAVE.Pool] as never });
        } catch (error) {
          contract = { status: "off", reason: `artifact: ${clipText(error instanceof Error ? error.message : error, 100)}` };
          return { state: { status: "off", reason: contract.reason } };
        }
        ctx.submit({ type: "rawTx", tx: { data }, reason: "deploy VulnSweep", maxPriorityFeePerGasWei: fee } as never);
        contract = { status: "deploying", round, fromBlock: head };
        state.sent = "deploy";
      }
    } else if (contract.status === "deploying") {
      const age = round - contract.round;
      const searchNow = age <= DEPLOY_FAST_BLOCKS || age % DEPLOY_SLOW_EVERY === 0;
      const found = !searchNow ? undefined : await withDeadline(findContract(client, self, contract.fromBlock));
      if (found) {
        contract = { status: "ready", address: found };
        state.found = found;
      } else if (round - contract.round > DEPLOY_TIMEOUT_BLOCKS) {
        contract = { status: "off", reason: `deploy not seen after ${DEPLOY_TIMEOUT_BLOCKS} blocks` };
      }
    } else if (contract.status === "paused" && round >= contract.until) {
      contract = { status: "ready", address: contract.address };
      misses = 0;
    }
    if (contract.status === "ready" && inFlight) {
      const now = await withDeadline(flashRuns(client, contract.address));
      if (now > inFlight.countBefore) {
        misses = 0;
        state.lastFlash = "succeeded";
        inFlight = undefined;
      } else if (round - inFlight.round >= CHECK_BLOCKS) {
        misses += 1;
        state.lastFlash = "not seen succeeding";
        inFlight = undefined;
        if (misses >= MAX_MISSES) {
          contract = { status: "paused", address: contract.address, until: round + PAUSE_BLOCKS };
          state.paused = `${MAX_MISSES} flash calls in a row did not succeed`;
        }
      }
    }
  } catch (error) {
    return { state: { status: contract.status, error: clipText(error instanceof Error ? error.message : error, 120) } };
  }
  state.status = contract.status;
  if (contract.status === "off") state.reason = contract.reason;
  if (contract.status !== "ready" || inFlight) return { state };
  return { address: contract.address, state };
}

// ---- planning ----

/** One vuln pool as the planner sees it (raw units; the reserves are updated as chunks are planned). */
export type FlashBook = {
  pool: Address;
  base: string;
  baseAddr: Address;
  fair: number; // USDC per base
  baseUnit: number; // 10 ** decimals
  feeBps: bigint;
  rBase: bigint;
  rUsdc: bigint;
};

type Chunk = { book: number; amountIn: bigint; out: bigint; minOut: bigint };

function cpOut(rIn: bigint, rOut: bigint, feeBps: bigint, amountIn: bigint): bigint {
  const inAfterFee = (amountIn * (10_000n - feeBps)) / 10_000n;
  return (rOut * inAfterFee) / (rIn + inAfterFee);
}

function fairFloor(b: FlashBook, amountIn: bigint): bigint {
  const price = b.fair * (1 - FLASH_MIN_EDGE_BPS / 10_000);
  return BigInt(Math.ceil((Number(amountIn) / 1e6 / price) * b.baseUnit));
}

// The greedy chunk sequence for one base: each chunk into the pool where it buys the most base, while it
// still clears the fair floor. Works on copies of the reserves.
function chunkSequence(books: FlashBook[], idx: number[], chunk: bigint, maxChunks: number): Chunk[] {
  const r = idx.map((i) => ({ i, rBase: books[i].rBase, rUsdc: books[i].rUsdc }));
  const seq: Chunk[] = [];
  while (seq.length < maxChunks) {
    let best: { k: number; out: bigint; perUsd: number } | undefined;
    r.forEach((x, k) => {
      const b = books[x.i];
      const out = cpOut(x.rUsdc, x.rBase, b.feeBps, chunk);
      if (out < fairFloor(b, chunk)) return;
      const perUsd = (Number(out) / b.baseUnit) * b.fair;
      if (!best || perUsd > best.perUsd) best = { k, out, perUsd };
    });
    if (!best) break;
    const x = r[best.k];
    const keep = (best.out * CHUNK_KEEP_BPS) / 10_000n;
    const floor = fairFloor(books[x.i], chunk);
    seq.push({ book: x.i, amountIn: chunk, out: best.out, minOut: keep > floor ? keep : floor });
    x.rBase -= best.out;
    x.rUsdc += chunk;
  }
  return seq;
}

type VenueCurve = { protocol: AgentProtocol; leg: Leg; xs: bigint[]; ys: bigint[] };

// Piecewise-linear output of a venue curve through (0,0) and its quote points.
function curveOut(c: VenueCurve, x: bigint): bigint {
  if (x <= 0n) return 0n;
  let x0 = 0n;
  let y0 = 0n;
  for (let k = 0; k < c.xs.length; k++) {
    const x1 = c.xs[k];
    const y1 = c.ys[k];
    if (x <= x1) return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0 > 0n ? x1 - x0 : 1n);
    x0 = x1;
    y0 = y1;
  }
  // past the last point: extend the last segment's slope (an optimistic guess; the eth_call settles it)
  const n = c.xs.length;
  if (n < 2) return y0;
  const slope = ((c.ys[n - 1] - c.ys[n - 2]) * 1_000_000n) / (c.xs[n - 1] - c.xs[n - 2] > 0n ? c.xs[n - 1] - c.xs[n - 2] : 1n);
  return y0 + ((x - x0) * slope) / 1_000_000n;
}

// Split `amount` of base across the venues by marginal output. Returns per-venue amounts and the total out.
function split(curves: VenueCurve[], amount: bigint): { alloc: bigint[]; out: bigint } {
  const alloc = curves.map(() => 0n);
  if (amount <= 0n || curves.length === 0) return { alloc, out: 0n };
  const slice = amount / BigInt(SPLIT_SLICES);
  let left = amount;
  for (let s = 0; s < SPLIT_SLICES && left > 0n; s++) {
    const step = s === SPLIT_SLICES - 1 || slice === 0n ? left : slice;
    let best = 0;
    let bestGain = -1n;
    curves.forEach((c, v) => {
      const gain = curveOut(c, alloc[v] + step) - curveOut(c, alloc[v]);
      if (gain > bestGain) {
        bestGain = gain;
        best = v;
      }
    });
    alloc[best] += step;
    left -= step;
  }
  const out = curves.reduce((s, c, v) => s + curveOut(c, alloc[v]), 0n);
  return { alloc, out };
}

type GroupPlan = {
  base: string;
  baseAddr: Address;
  seq: Chunk[];
  curves: VenueCurve[];
};

// The contract's Plan for the first `n[g]` chunks of each group.
function buildPlan(books: FlashBook[], groups: GroupPlan[], counts: number[], usdc: Address, premiumBps: bigint, minProfit: bigint) {
  let loan = 0n;
  let estBack = 0n;
  const out: unknown[] = [];
  let sells = 0;
  groups.forEach((g, gi) => {
    const chunks = g.seq.slice(0, counts[gi]);
    if (chunks.length === 0) return;
    // consecutive chunks into the same pool with the same size and floor become one Buy
    const byPool = new Map<number, { amountIn: bigint; minOut: bigint; count: number }>();
    let baseTotal = 0n;
    for (const c of chunks) {
      loan += c.amountIn;
      baseTotal += c.out;
      const cur = byPool.get(c.book);
      // one floor per pool: the last (worst) chunk's, which every earlier chunk of that pool also clears
      if (cur) {
        cur.count += 1;
        cur.minOut = c.minOut;
      } else byPool.set(c.book, { amountIn: c.amountIn, minOut: c.minOut, count: 1 });
    }
    const buys = [...byPool.entries()].map(([i, b]) => ({
      pool: books[i].pool,
      chunk: b.amountIn,
      count: BigInt(b.count),
      minOutPerChunk: b.minOut,
    }));
    const { alloc } = split(g.curves, baseTotal);
    const legs = g.curves
      .map((c, v) => ({ c, amt: alloc[v] }))
      .filter((x) => x.amt > 0n);
    let assigned = 0;
    const sellRows = legs.map((x, k) => {
      const share = k === legs.length - 1 ? 10_000 - assigned : Number((x.amt * 10_000n) / baseTotal);
      assigned += share;
      const q = curveOut(x.c, x.amt);
      estBack += q;
      // floor: SELL_KEEP_BPS of the planned average price, in quote units per base unit * 1e18
      const minPxE18 = (q * 10n ** 18n * BigInt(SELL_KEEP_BPS)) / (x.amt * 10_000n);
      return { leg: x.c.leg, shareBps: share, minPxE18 };
    });
    sells += sellRows.length;
    out.push({ base: g.baseAddr, buys, sells: sellRows });
  });
  const premium = (loan * premiumBps + 9_999n) / 10_000n;
  return {
    plan: { quote: usdc, loan, minProfit, groups: out },
    loan,
    estNet: estBack - loan - premium,
    chunks: counts.reduce((s, n) => s + n, 0),
    sells,
  };
}

export type FlashResult = {
  action?: Record<string, unknown>;
  // Chunks the flash will take, per book index, for the caller to update its own books with.
  taken: Array<{ book: number; amountIn: bigint; out: bigint }>;
  declaredGas: number;
  state: Record<string, unknown>;
};

/**
 * Plan, check (eth_call) and build one flash call over `books`. `usdcAddr` is the borrowed token.
 */
export async function planVulnFlash(args: {
  client: PublicClient;
  self: Address;
  address: Address;
  books: FlashBook[];
  usdc: Address;
  chunk: bigint;
  ethUsd: number;
  fee: string;
  round: number;
}): Promise<FlashResult> {
  const { client, self, address, books, usdc, chunk, ethUsd, fee, round } = args;
  const none = (state: Record<string, unknown>): FlashResult => ({ taken: [], declaredGas: 0, state });
  const abi = sweepArtifact().abi;
  const premium = await flashPremiumBps(client);
  if (premium === null) return none({ skip: "no flash premium (flash loans off?)" });

  const maxChunks = Math.floor((FLASH_GAS_CAP / GAS_DECLARED_MULT - GAS_BASE - 6 * GAS_PER_SELL) / GAS_PER_CHUNK);
  // 1) chunk sequences per base
  const bases = [...new Set(books.map((b) => b.base))];
  const groups: GroupPlan[] = [];
  for (const base of bases) {
    const idx = books.map((b, i) => (b.base === base ? i : -1)).filter((i) => i >= 0);
    const seq = chunkSequence(books, idx, chunk, maxChunks);
    if (seq.length === 0) continue;
    const curves: VenueCurve[] = [];
    for (const protocol of ["uniswap", "balancer", "curve"] as AgentProtocol[]) {
      const leg = legFor(protocol, base, false);
      if (leg) curves.push({ protocol, leg, xs: [], ys: [] });
    }
    if (curves.length === 0) continue;
    groups.push({ base, baseAddr: books[idx[0]].baseAddr, seq, curves });
  }
  if (groups.length === 0) return none({ skip: "no chunk under the fair floor" });

  // 2) venue sell curves at a few sizes of the most base each group could buy
  try {
    // (2026-11-29, tests 101-104) one aggregate3 eth_call per base for all its venues and sizes
    // (pairArb.ts quoteBatch), instead of ~9 eth_calls a block through viem's 1 KB multicall chunks.
    await withDeadline(
      Promise.all(
        groups.map(async (g) => {
          const most = g.seq.reduce((s, c) => s + c.out, 0n);
          const xs = QUOTE_POINTS.map((f) => (most * BigInt(Math.round(f * 1000))) / 1000n).filter((x) => x > 0n);
          const reqs = g.curves.flatMap((c) => xs.map((x) => ({ protocol: c.protocol, base: g.base, buyBase: false, amountIn: x })));
          const all = await quoteBatch(client, reqs);
          g.curves.forEach((c, ci) => {
            const ys = all.slice(ci * xs.length, (ci + 1) * xs.length);
            // keep the points up to the first failed quote
            const k = ys.findIndex((y) => y <= 0n);
            c.xs = k < 0 ? xs : xs.slice(0, k);
            c.ys = k < 0 ? ys : ys.slice(0, k);
          });
        }),
      ),
    );
  } catch (error) {
    return none({ skip: `venue quotes: ${clipText(error instanceof Error ? error.message : error, 80)}` });
  }
  for (const g of groups) g.curves = g.curves.filter((c) => c.xs.length > 0);
  const live = groups.filter((g) => g.curves.length > 0);
  if (live.length === 0) return none({ skip: "no venue quote" });

  // 3) the size: per group, the prefix whose estimated net is largest; then fit the gas cap
  const best: number[] = live.map((g) => {
    let bestN = 0;
    let bestNet = 0n;
    let usdIn = 0n;
    let baseIn = 0n;
    g.seq.forEach((c, k) => {
      usdIn += c.amountIn;
      baseIn += c.out;
      const back = split(g.curves, baseIn).out;
      const net = back - usdIn - (usdIn * premium + 9_999n) / 10_000n;
      if (net > bestNet) {
        bestNet = net;
        bestN = k + 1;
      }
    });
    return bestN;
  });
  const sellLegs = live.reduce((s, g) => s + g.curves.length, 0);
  let total = best.reduce((s, n) => s + n, 0);
  if (total === 0) return none({ skip: "no size clears the venue sale", premiumBps: Number(premium) });
  const capChunks = Math.floor((FLASH_GAS_CAP / GAS_DECLARED_MULT - GAS_BASE - sellLegs * GAS_PER_SELL) / GAS_PER_CHUNK);
  const scaled = (f: number) => best.map((n) => Math.floor(n * f));
  let full = best;
  if (total > capChunks) full = scaled(capChunks / total);
  total = full.reduce((s, n) => s + n, 0);
  const candidates = [full, full.map((n) => Math.floor(n * 0.6))].filter((c) => c.some((n) => n > 0));

  // 4) simulate each candidate through the contract (eth_call from the owner)
  type Sim = { counts: number[]; profit: bigint; gasUsed: bigint; estNet: bigint; loan: bigint; chunks: number; sells: number; data: Hex };
  let sims: Array<Sim | undefined>;
  try {
    sims = await withDeadline(
      Promise.all(
        candidates.map(async (counts) => {
          const p = buildPlan(books, live, counts, usdc, premium, 1n);
          const data = encodeFunctionData({ abi, functionName: "runFlash", args: [p.plan] as never });
          try {
            const r = await client.call({ account: self, to: address, data });
            const [profit, gasUsed] = decodeFunctionResult({ abi, functionName: "runFlash", data: r.data ?? "0x" }) as readonly [bigint, bigint];
            return { counts, profit, gasUsed, estNet: p.estNet, loan: p.loan, chunks: p.chunks, sells: p.sells, data };
          } catch {
            return undefined;
          }
        }),
      ),
      1_500,
    );
  } catch (error) {
    return none({ skip: `simulation: ${clipText(error instanceof Error ? error.message : error, 80)}` });
  }
  const ok = sims.filter((s): s is Sim => s !== undefined);
  const state: Record<string, unknown> = {
    premiumBps: Number(premium),
    candidates: candidates.map((c, k) => ({
      chunks: c.reduce((s, n) => s + n, 0),
      simProfit: sims[k] ? Math.round(Number(sims[k]!.profit) / 1e4) / 100 : "reverted",
      estNet: sims[k] ? Math.round(Number(sims[k]!.estNet) / 1e4) / 100 : undefined,
    })),
  };
  // declared gas: the runtime's estimate x1.3 (+ intrinsic and calldata, which gasUsed leaves out)
  const estGasOf = (x: Sim) => Number(x.gasUsed) + 21_000 + (x.data.length / 2) * 16;
  const declaredOf = (x: Sim) => Math.ceil(Math.max(estGasOf(x) * GAS_DECLARED_MULT, estGasOf(x) + 50_000));
  const fits = ok.filter((x) => declaredOf(x) <= FLASH_GAS_CAP * 1.15);
  if (fits.length === 0) return none({ ...state, skip: ok.length === 0 ? "every candidate reverts in simulation" : "over the gas cap" });
  const pick = fits.reduce((a, b) => (b.profit > a.profit ? b : a));
  const profitUsd = Number(pick.profit) / 1e6;
  const estGas = estGasOf(pick);
  const declaredGas = declaredOf(pick);

  // tip: a share of the profit over the gas actually used, capped; never under the default
  let tipWei = BigInt(fee);
  if (ethUsd > 0) {
    const byGain = BigInt(Math.floor(((profitUsd * TIP_FRAC) / ethUsd / estGas) * 1e18));
    const want = byGain < TIP_CAP_WEI ? byGain : TIP_CAP_WEI;
    if (want > tipWei) tipWei = want;
  }
  // (ad) the same tie bump as agent.ts tipFor (OI_ARB_TIE_BUMP=1): a twin pricing the same profit lands on the same number
  if (process.env.OI_ARB_TIE_BUMP !== "0" && tipWei > BigInt(fee)) tipWei += 137_000_000n;
  const tipUsd = ethUsd > 0 ? (Number(tipWei) / 1e18) * estGas * ethUsd : 0;
  state.pick = { chunks: pick.chunks, loanUsd: Math.round(Number(pick.loan) / 1e6), simProfit: Math.round(profitUsd * 100) / 100, gasUsed: Number(pick.gasUsed), tipGwei: Number(tipWei) / 1e9, tipUsd: Math.round(tipUsd * 100) / 100 };
  if (profitUsd < MIN_PROFIT_USD || profitUsd < 3 * tipUsd) return none({ ...state, skip: "simulated profit below the minimum" });

  // the call actually sent: the same plan with a real minProfit
  const share = BigInt(Math.floor(profitUsd * MIN_PROFIT_SHARE * 1e6));
  const tipUnits = BigInt(Math.ceil(tipUsd * 1e6));
  const minProfit = share > tipUnits ? share : tipUnits;
  const final = buildPlan(books, live, pick.counts, usdc, premium, minProfit > 1_000_000n ? minProfit : 1_000_000n);
  const data = encodeFunctionData({ abi, functionName: "runFlash", args: [final.plan] as never });
  let countBefore = 0n;
  try {
    countBefore = await withDeadline(flashRuns(client, address));
  } catch {
    return none({ ...state, skip: "flashRuns read failed" });
  }
  inFlight = { round, countBefore };
  const taken: FlashResult["taken"] = [];
  live.forEach((g, gi) => {
    for (const c of g.seq.slice(0, pick.counts[gi])) taken.push({ book: c.book, amountIn: c.amountIn, out: c.out });
  });
  state.minProfit = Number(final.plan.minProfit) / 1e6;
  return {
    action: { type: "rawTx", tx: { to: address, data }, reason: "vuln flash sweep", maxPriorityFeePerGasWei: tipWei.toString() },
    taken,
    declaredGas,
    state,
  };
}
