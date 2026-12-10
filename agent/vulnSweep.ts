/**
 * (j) vuln pools: buy the cheap base out of every pool the vuln factory spawns, rigged or not, in
 * chunks too small to be skimmed. On by default since test 23 (OI_ARB_VULN=0 turns it off). 2026-11-15
 * (local-test/reports/2026-11-15-vs-hackers).
 *
 * What the regime does (config/regimes/vuln.yaml, core/src/realtime/vulnPools.ts): twice per epoch the
 * environment's factory creates 4-6 constant-product pools (~2M USDC a side) whose base is quoted
 * 3-6% under fair. 50-70% of them are RiggedAMM: `swap` cuts the output by 30-60% when
 * amountIn > rugThreshold, and rugThreshold is 4-8% of the USDC every agent is funded with (25,000)
 * -- never under 1,000 USDC. Nobody but agents trades these pools, so whoever lands first takes the gap.
 * In the 5 vuln runs on record (2026-11-12) not one swap reached any of the 50 pools: ~10k USDC per
 * epoch (every pool closed to fair after the 0.3% fee) was left on the table by the whole field.
 *
 * Why no verification is needed: every swap here is at most CHUNK_UNITS (990 USDC, under the lowest
 * possible threshold), and carries a minOut that only a fill at least MIN_EDGE_BPS under fair passes.
 * A skim (>= 30%) or a pool someone else already drained fails that minOut and reverts; the loss is gas.
 * So rigged and honest pools are swept the same way, and a contract that is not what it says (organizer
 * changes the threshold, a pool that is neither) costs at most the tip on reverted chunks.
 *
 * Why pre-approval: the runtime estimates gas against `latest`; a swap whose approve is still pending
 * fails that estimate and goes out with the fixed 2M limit, so only ~4 swaps fit the 10M per-block
 * budget. The factory deploys with CREATE, so the pool addresses are the factory's next nonces: the
 * first block approves the next PREAPPROVE_SLOTS of them (no code there yet -- an ERC-20 approve does not
 * care), and the block the pools appear in can send ~40 swaps at ~110k gas each. Done in every epoch,
 * vuln or not (the factory and ERIS_VULN_* exist in all twelve regimes), so it tells nobody anything.
 * An approval can only be spent by a call from the pool itself, and both pool contracts only ever pull
 * `amountIn` from msg.sender inside `swap`.
 *
 * Only buys the base (USDC in). Selling the base into a rigged pool is always skimmed: its threshold is
 * in USDC units, and any wei amount of base is above it.
 */
import { encodeFunctionData, getContractAddress, type Address } from "viem";
import type { AgentAction, AgentContext, AgentObservation } from "@eris/sdk";
import { baseTokens, tokenInfo } from "@eris/sdk/markets.js";
import { PoolDiscovery, type PoolOpportunity } from "./poolDiscovery.js";
import { withDeadline } from "./safety.js";
import { erc20ApproveAbi, vulnAmmAbi } from "../lib/vulnAbi.js";
import { planVulnFlash, VULN_FLASH, vulnFlashContract, type FlashBook } from "./vulnFlash.js";

export const VULN_SWEEP = process.env.OI_ARB_VULN !== "0";
// Largest single swap, USDC units. Must stay under the lowest skim threshold (4% of 25,000 = 1,000 USDC).
const CHUNK_UNITS = BigInt(Math.round(Number(process.env.OI_ARB_VULN_CHUNK_USDC ?? "990") * 1e6));
// Each chunk must buy the base at least this far under fair (bps), after the pool fee. Also the minOut.
// The fair is a block late; calm moves ~20 bps a block at the median, so 60 leaves room.
const MIN_EDGE_BPS = Number(process.env.OI_ARB_VULN_MIN_EDGE_BPS ?? "60");
// Share of the USDC on hand one block may put into these pools. The rest is the hedge collateral and
// the arbitrage's working capital.
const BUDGET_FRAC = Number(process.env.OI_ARB_VULN_BUDGET_FRAC ?? "0.6");
// Swaps per block. Each is ~60k gas used, ~110k declared after the runtime's buffer: 40 is ~4.4M of the
// 10M per-block budget, leaving room for a pair, a hedge and a liquidation in the same block.
const MAX_SWAPS_PER_BLOCK = Number(process.env.OI_ARB_VULN_MAX_SWAPS ?? "40");
// Without the pre-approval the swaps behind an approve go out at the runtime's fixed 2M: keep to what fits.
const MAX_SWAPS_UNAPPROVED = 3;
const SWAP_GAS = 110_000n;
// With a flash call in the same block (vulnFlash.ts), the own-USDC chunks get what is left of the 10M
// per-block budget after it and this reserve (the hedge, a pair).
const BLOCK_GAS = 10_000_000;
const GAS_RESERVE = 2_000_000;
// Pools below this gap are not read as opportunities. The flash closes pools further than the 60 bps
// the own-USDC chunks need, so with it on the scan goes lower.
const SCAN_GAP_BPS = VULN_FLASH ? 40 : MIN_EDGE_BPS;
// Pool addresses approved ahead, and how much each (USDC units).
const PREAPPROVE_SLOTS = Number(process.env.OI_ARB_VULN_PREAPPROVE_SLOTS ?? "14");
const PREAPPROVE_UNITS = 60_000_000_000n; // 60k USDC
// Tip: this share of the expected gain, never above the cap. The pools are first come, first served in the
// block after they appear; the field's swap tips seen so far are 0.1-2.6 gwei and the env's ~1.4 gwei.
const TIP_FRAC = Number(process.env.OI_ARB_VULN_TIP_FRAC ?? "0.1");
const TIP_CAP_WEI = BigInt(Math.round(Number(process.env.OI_ARB_VULN_TIP_CAP_GWEI ?? "30") * 1e9));
// No new swaps this close to the bell (they could land after it).
const END_BLOCKS = 4;

type Sweep = { actions: AgentAction[]; state: Record<string, unknown>; usdcSpent: bigint };

let discovery: PoolDiscovery | undefined;
let preapproved: Set<string> | undefined; // lowercase pool addresses approved ahead (sent; landed or not)
let preapproveSent = false;
// Reading every pool's reserves costs a few round trips, and oi-arb's arbitrage loses fills to latency. A pool
// is only mispriced from the block it is funded until somebody (us) closes it, so the reserves are read every
// block while pools are new, and every RESCAN_EVERY blocks after that (fair moves can reopen a small gap).
const HOT_BLOCKS = 40;
const RESCAN_EVERY = 10;
let lastPoolCount = 0;
let lastNewPoolBlock = -1_000_000n;

function fairByBase(obs: AgentObservation): Record<string, number> {
  return { WETH: obs.fairPriceUsdcPerWeth, ...((obs.fairPricesUsd ?? {}) as Record<string, number>) };
}

// One pool's state for the local constant-product simulation (raw units).
type Book = {
  opp: PoolOpportunity;
  rBase: bigint;
  rUsdc: bigint;
  feeBps: bigint;
  baseUnit: number; // 10 ** decimals
  allowance: bigint;
  chunks: Array<{ amountIn: bigint; out: bigint; minOut: bigint }>;
};

// Output of the next chunk at the pool's current simulated reserves (same formula as SimpleAMM/RiggedAMM).
function quote(b: Book, amountIn: bigint): bigint {
  const inAfterFee = (amountIn * (10_000n - b.feeBps)) / 10_000n;
  return (b.rBase * inAfterFee) / (b.rUsdc + inAfterFee);
}

// Base units a chunk must at least return: the base bought at MIN_EDGE_BPS under fair.
function floorOut(b: Book, amountIn: bigint): bigint {
  const usd = Number(amountIn) / 1e6;
  const price = b.opp.fair * (1 - MIN_EDGE_BPS / 10_000);
  return BigInt(Math.ceil((usd / price) * b.baseUnit));
}

export async function vulnSweepActions(obs: AgentObservation, ctx: AgentContext, fee: string): Promise<Sweep> {
  const out: Sweep = { actions: [], state: {}, usdcSpent: 0n };
  const factory = process.env.ERIS_VULN_FACTORY as Address | undefined;
  if (!VULN_SWEEP || !factory) return out;
  const self = obs.agentAddress as Address;
  const usdc = tokenInfo("USDC");
  const bn = BigInt(obs.blockNumber);

  // 1) once: approve the factory's next pool addresses
  if (!preapproveSent) {
    preapproveSent = true;
    let nonce = 1n;
    try {
      nonce = BigInt(await withDeadline(ctx.publicClient.getTransactionCount({ address: factory })));
    } catch {
      // a contract's nonce starts at 1 (EIP-161); the first createPool uses it
    }
    preapproved = new Set();
    const txs = [];
    for (let i = 0; i < PREAPPROVE_SLOTS; i++) {
      const pool = getContractAddress({ from: factory, nonce: nonce + BigInt(i) });
      preapproved.add(pool.toLowerCase());
      txs.push({
        to: usdc.address,
        data: encodeFunctionData({ abi: erc20ApproveAbi, functionName: "approve", args: [pool, PREAPPROVE_UNITS] }),
      });
    }
    out.actions.push({ type: "rawBundle", txs, reason: "vuln: pre-approve the factory's next pools", maxPriorityFeePerGasWei: fee } as AgentAction);
    out.state.preapprove = { fromNonce: Number(nonce), slots: PREAPPROVE_SLOTS };
    return out; // its own block: the approvals have to land before any swap is estimated against them
  }

  if (obs.blocksRemaining !== undefined && obs.blocksRemaining <= END_BLOCKS) return out;

  // (j2) the flash contract: deployed early (or once a pool is listed), checked that its calls arrive
  let flashAddress: Address | undefined;
  if (VULN_FLASH) {
    const fc = await vulnFlashContract(obs, ctx, fee, (discovery?.poolCount() ?? 0) > 0);
    flashAddress = fc.address;
    if (Object.keys(fc.state).length > 0 && (fc.state.sent || fc.state.found || fc.state.lastFlash || fc.state.paused || fc.state.error || fc.state.status !== "ready"))
      out.state.flashContract = fc.state;
  }

  discovery ??= new PoolDiscovery({
    publicClient: ctx.publicClient,
    factory,
    fromBlock: BigInt(process.env.ERIS_VULN_FROM_BLOCK ?? "0"),
    usdcAddr: usdc.address,
    usdcDecimals: usdc.decimals,
    bases: baseTokens().map((t) => ({ symbol: t.symbol, address: t.address, decimals: t.decimals })),
  });
  await withDeadline(discovery.refresh(bn)); // (2026-11-24 final review) bounded like every other hot-path read
  if (discovery.poolCount() === 0) return out;
  if (discovery.poolCount() !== lastPoolCount) {
    lastPoolCount = discovery.poolCount();
    lastNewPoolBlock = bn;
  }
  if (bn - lastNewPoolBlock > BigInt(HOT_BLOCKS) && bn % BigInt(RESCAN_EVERY) !== 0n) return out;

  const fairs = fairByBase(obs);
  // Pools whose base is cheaper than fair by more than the fee + the edge (the fee is per pool; 30 bps in the regime).
  const opps = await withDeadline(discovery.findOpportunities(fairs, CHUNK_UNITS, SCAN_GAP_BPS));
  if (opps.length === 0) {
    out.state.pools = discovery.poolCount();
    return out;
  }
  const allowances = await withDeadline(Promise.all(
    opps.map((o) =>
      ctx.publicClient
        .readContract({ address: usdc.address, abi: erc20ApproveAbi, functionName: "allowance", args: [self, o.pool.address] })
        .then((a) => a as bigint)
        .catch(() => 0n),
    ),
  ));
  const decimals = new Map(baseTokens().map((t) => [t.symbol, t.decimals]));
  const books: Book[] = opps.map((opp, i) => ({
    opp,
    rBase: opp.reserveBase,
    rUsdc: opp.reserveUsdc,
    feeBps: BigInt(opp.pool.feeBps),
    baseUnit: 10 ** (decimals.get(opp.base) ?? 18),
    allowance: allowances[i],
    chunks: [],
  }));

  // (j2) the flash first: it is simulated against `latest`, which the own-USDC chunks below (same sender,
  // later nonces) do not touch before it lands. The chunks it takes come off the books.
  let maxSwaps = MAX_SWAPS_PER_BLOCK;
  if (flashAddress) {
    try {
      const fbooks: FlashBook[] = books.map((b) => ({
        pool: b.opp.pool.address,
        base: b.opp.base,
        baseAddr: b.opp.baseAddr,
        fair: b.opp.fair,
        baseUnit: b.baseUnit,
        feeBps: b.feeBps,
        rBase: b.rBase,
        rUsdc: b.rUsdc,
      }));
      const flash = await planVulnFlash({
        client: ctx.publicClient,
        self,
        address: flashAddress,
        books: fbooks,
        usdc: usdc.address,
        chunk: CHUNK_UNITS,
        ethUsd: obs.fairPriceUsdcPerWeth,
        fee,
        round: obs.round,
      });
      out.state.flash = flash.state;
      if (flash.action) {
        out.actions.push(flash.action as AgentAction);
        for (const t of flash.taken) {
          books[t.book].rBase -= t.out;
          books[t.book].rUsdc += t.amountIn;
        }
        const left = BLOCK_GAS - flash.declaredGas - GAS_RESERVE;
        maxSwaps = Math.max(0, Math.min(MAX_SWAPS_PER_BLOCK, Math.floor(left / Number(SWAP_GAS))));
      }
    } catch (error) {
      out.state.flash = { error: error instanceof Error ? error.message.slice(0, 120) : String(error) };
    }
  }

  // 2) greedy: the next chunk always goes to the pool where it buys the most base per dollar
  let budget = BigInt(Math.floor(Number(BigInt(obs.balances.usdcUnits || "0")) * BUDGET_FRAC));
  let swaps = 0;
  let expectedUsd = 0;
  for (;;) {
    if (swaps >= maxSwaps || budget < CHUNK_UNITS / 10n) break;
    const amountIn = budget < CHUNK_UNITS ? budget : CHUNK_UNITS;
    let best: { b: Book; got: bigint; gainUsd: number } | undefined;
    for (const b of books) {
      const spentHere = b.chunks.reduce((s, c) => s + c.amountIn, 0n);
      const approvedEnough = b.allowance >= spentHere + amountIn;
      if (!approvedEnough && b.chunks.length >= MAX_SWAPS_UNAPPROVED) continue;
      const got = quote(b, amountIn);
      if (got < floorOut(b, amountIn)) continue;
      const gainUsd = (Number(got) / b.baseUnit) * b.opp.fair - Number(amountIn) / 1e6;
      if (!best || gainUsd > best.gainUsd) best = { b, got, gainUsd };
    }
    if (!best) break;
    const { b, got } = best;
    b.chunks.push({ amountIn, out: got, minOut: floorOut(b, amountIn) });
    b.rBase -= got;
    b.rUsdc += amountIn;
    budget -= amountIn;
    swaps += 1;
    expectedUsd += best.gainUsd;
  }
  if (swaps === 0) {
    out.state.pools = discovery.poolCount();
    out.state.skip = "no chunk clears the edge or the budget";
    return out;
  }

  // 3) the tip: a share of the expected gain over the gas, capped
  const totalGas = SWAP_GAS * BigInt(swaps);
  const ethUsd = obs.fairPriceUsdcPerWeth;
  let tipWei = BigInt(fee);
  if (ethUsd > 0) {
    const byGain = BigInt(Math.floor(((expectedUsd * TIP_FRAC) / ethUsd / Number(totalGas)) * 1e18));
    const want = byGain < TIP_CAP_WEI ? byGain : TIP_CAP_WEI;
    if (want > tipWei) tipWei = want;
  }
  // (1126c) the same tie bump as agent.ts withBump: a twin pricing the same gain lands on the same number
  if (process.env.OI_ARB_TIE_BUMP !== "0" && tipWei > BigInt(fee)) tipWei += 137_000_000n;

  // 4) one bundle per pool: approve (only if the pre-approval does not cover it), then the chunks
  const perPool: Record<string, unknown>[] = [];
  for (const b of books) {
    if (b.chunks.length === 0) continue;
    const total = b.chunks.reduce((s, c) => s + c.amountIn, 0n);
    const txs: Array<{ to: string; data: string }> = [];
    if (b.allowance < total)
      txs.push({
        to: usdc.address,
        data: encodeFunctionData({ abi: erc20ApproveAbi, functionName: "approve", args: [b.opp.pool.address, total] }),
      });
    for (const c of b.chunks)
      txs.push({
        to: b.opp.pool.address,
        data: encodeFunctionData({ abi: vulnAmmAbi, functionName: "swap", args: [c.amountIn, c.minOut, usdc.address, self] }),
      });
    out.actions.push({
      type: "rawBundle",
      txs,
      reason: `vuln sweep ${b.opp.base} ${b.opp.pool.address.slice(0, 10)} gap ${b.opp.gapBps.toFixed(0)}bps`,
      maxPriorityFeePerGasWei: tipWei.toString(),
    } as AgentAction);
    out.usdcSpent += total;
    perPool.push({
      pool: b.opp.pool.address,
      base: b.opp.base,
      gapBps: Math.round(b.opp.gapBps),
      chunks: b.chunks.length,
      usdc: Number(total) / 1e6,
      approve: b.allowance < total,
      preapproved: preapproved?.has(b.opp.pool.address.toLowerCase()) ?? false,
    });
  }
  out.state.sweep = { pools: perPool, swaps, expectedUsd: Math.round(expectedUsd), tipGwei: Number(tipWei) / 1e9 };
  return out;
}
