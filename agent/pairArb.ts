/**
 * (e) The 2-leg pair as one transaction, through this agent's own contract (contracts/PairArb.sol).
 *
 * The bundle is two transactions: in a fast market the sell leg can revert while the buy leg fills, and
 * the wallet is left holding the base bought far above fair (cdp-incident#101, about -1,700 USDC). The
 * contract runs both legs in one call and reverts the lot unless more USDC comes back than went in, so a
 * pair either completes at a profit or does not happen. Everything goes back to the wallet in the same
 * transaction; nothing is ever left in the contract.
 *
 * Optionally (`flash`) a pair the wallet's own sizing cannot fill is run on a flash loan from Aave instead:
 * only when the size that closes the gap is above what the wallet puts in, and only when the round trip
 * still clears the 0.05% premium by more than the self-funded pair would make.
 *
 * Or (`flashOnlyAbove`, 2026-10-27) the contract is used for big flash pairs only: the pair goes out as
 * the 2-leg bundle as before, unless the flash quote clears that much after the premium. Self-funded
 * calls reverted 77% of the time (seeds 107/108): they land at the end of the block after the flow and the
 * other arbs, and the round-trip check then throws away pairs the bundle fills at a profit against fair.
 * Flash pairs quoted at 100 USDC or more filled 24 of 29.
 *
 * Every path here fails closed into the 2-transaction bundle: no contract (not deployed yet, the deploy
 * did not land, the artifact is missing), a contract whose calls stop arriving, or a pair whose quote does
 * not clear its cost. The runtime refuses calls to an agent's own contract from a revised strategy
 * (runtime/rawTxGuard.ts), and a revised strategy runs as an executor with no `process`; agent.ts checks
 * that before it calls anything here.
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
import { AAVE, BALANCER, MULTICALL3, UNISWAP } from "@eris/sdk/constants.js";
import { marketFor, tokenInfo } from "@eris/sdk/markets.js";
import {
  balancerQueriesAbi,
  curveTricryptoAbi,
  erc20Abi,
  quoterV2Abi,
} from "@eris/sdk/abis.js";
import { readForgeArtifact } from "@eris/sdk/forge.js";
import type { AgentProtocol } from "../lib/markets.js";
import { budgetLeftMs, clipText, withDeadline } from "./safety.js";

const KIND = keccak256(toHex("oi-arb.PairArb.v1"));
const DEPLOYED_EVENT = parseAbiItem("event Deployed(address indexed owner)");
// How far back the deploy log is looked for after a restart. A run is a few hundred blocks.
const LOG_LOOKBACK_BLOCKS = 1000n;
// The deploy lands in a block or two; past this the contract is given up on for the run.
// (2026-11-16, test 29) The deploy can land late: at the start of a run the PairArb and VulnSweep deploys
// (1.2M + 1.7M gas) and the vuln pre-approvals queued for 11 blocks, one past the old 6-block timeout, and
// PairArb stayed off for the whole whale epoch (−8k). The search keeps going for DEPLOY_TIMEOUT_BLOCKS,
// every block for the first DEPLOY_FAST_BLOCKS and every DEPLOY_SLOW_EVERY blocks after. Never redeploys.
const DEPLOY_TIMEOUT_BLOCKS = 60;
const DEPLOY_FAST_BLOCKS = 12;
const DEPLOY_SLOW_EVERY = 3;
// No deploy this close to the end: it would not pay for itself.
const DEPLOY_MIN_BLOCKS_LEFT = 40;
// A sent call is judged after this many blocks: did it reach the chain at all?
const ATTEMPT_CHECK_BLOCKS = 3;
// Consecutive self-funded calls that never reached the chain (refused by the runtime, or never mined)
// before the contract is set aside, and for how long; the bundle is what ran before this contract
// existed. A call that reverted did reach the chain -- its exact approve landed and is still unspent --
// and is not a miss: reverting on a pair that stopped paying is the contract doing its job. A flash call
// has no approve to tell the two apart, so it is only counted when it succeeds.
const MAX_MISSES = 4;
const PAUSE_BLOCKS = 30;
// The contract reverts below this much profit on top of what went in (and the premium, on a flash).
const MIN_PROFIT_UNITS = 1_000_000n; // 1 USDC
// A flash call demands at least this share of its quoted net (2026-11-13 red-team review): whether a flash
// goes out, its size and its tip all follow from public state and this code, so a rival could move both
// venues to just above a 1 USDC floor ahead of it and take nearly all of a 500+ USDC quote.
const FLASH_MIN_PROFIT_SHARE_BPS = 2_500n;
// A pair whose quoted round trip makes less than this is not sent at all: it would most likely revert
// on any move before it lands, for less than the gas.
const MIN_QUOTED_PROFIT_UNITS = 2_000_000n; // 2 USDC
// Flash sizes tried, as multiples of the self-funded size, and the cap on the loan.
const FLASH_MULTIPLES = [1.5, 2, 3, 4, 6, 8, 12, 16];
const FLASH_MAX_UNITS = 200_000_000_000n; // 200k USDC
// The multiples are taken of at least this much (2026-11-15). The self-funded size is a share of the USDC
// on hand, and after a whale or a crash the single legs and the hedge collateral can leave only a few
// dollars of it: whale#120 quoted flash pairs of 15-40 USDC on a 1,185 bps spread for 14 blocks while the
// rivals took ~1.5k from that whale. A flash loan does not need the wallet, so its sizes must not either.
const FLASH_BASE_MIN_UNITS = 5_000_000_000n; // 5k USDC
// A flash pair must beat the self-funded one by this much after the premium.
const FLASH_MIN_GAIN_UNITS = 1_000_000n;

type ContractState =
  | { status: "unknown" }
  | { status: "deploying"; round: number; fromBlock: bigint }
  | { status: "ready"; address: Address }
  | { status: "paused"; address: Address; until: number }
  | { status: "off"; reason: string };

// Module state. A fresh worker (revision, revertTo, decide timeout) starts at "unknown" and finds the
// contract again from its Deployed log before it would deploy a second one.
let contract: ContractState = { status: "unknown" };
let attempt: { round: number; countBefore: bigint; approved?: bigint } | undefined;
let misses = 0;
let premiumBps: bigint | null | undefined;
let abi: Abi | undefined;

// The artifact ships inside this directory (out/PairArb.sol/PairArb.json, 2026-11-15). The operator's
// intake keeps only agents/<id>/ from the ZIP and its image has no repo-root out/, so the bundle's
// top-level copy (artifacts.json) never reaches the live-week container: read from there, it threw on
// every block and the flash pairs were off for the whole week. The repo-root out/ stays the fallback.
let artifact: { abi: Abi; bytecode: Hex } | undefined;
function pairArtifact(): { abi: Abi; bytecode: Hex } {
  if (artifact) return artifact;
  try {
    artifact = readForgeArtifact("PairArb", resolve(dirname(fileURLToPath(import.meta.url)), "out"));
  } catch {
    artifact = readForgeArtifact("PairArb");
  }
  return artifact;
}

function pairAbi(): Abi {
  return (abi ??= pairArtifact().abi);
}

function flashMinProfit(quotedNet: bigint): bigint {
  const share = (quotedNet * FLASH_MIN_PROFIT_SHARE_BPS) / 10_000n;
  return share > MIN_PROFIT_UNITS ? share : MIN_PROFIT_UNITS;
}

// (2026-11-13 red-team review) Anyone can emit `Deployed(owner = this agent)` from a contract of their own
// that answers KIND / owner / aavePool correctly, and the old search trusted the newest such log: a fake
// contract would then receive every flash call, and views that burn gas could hold decide past its 5 s.
// Only a log emitted by a contract-creation transaction this agent itself sent counts, the fake ones are
// never called, at most FIND_MAX_TXS creation candidates are checked per search, and the whole search has
// FIND_DEADLINE_MS (past it the pair goes out as the bundle this block).
const FIND_MAX_TXS = 6;
const FIND_DEADLINE_MS = 800;
// Every other read decide waits on gets a deadline too (2026-11-15, live-week review): the strategy's RPC
// client retries for up to minutes, the live gateway answers 429 past its per-key budget, and a decide
// past 5 s throws away the whole block (hedge and liquidations included) and restarts the worker.
// (2026-11-15 safety review) The deadlines now also share one budget per decide (safety.ts
// withDeadline / DECIDE_READ_BUDGET_MS): one after another they could add up to ~3.6 s.
const TIMED_OUT = "timeout" as const;

// `"timeout"` when the search did not finish in time: that is not "no contract", and the caller must not
// deploy a second one on it (2026-11-15 safety review: a slow log read after a worker reload used to
// look like "not found" and sent another deploy).
async function findContract(
  client: PublicClient,
  self: Address,
  fromBlock: bigint,
): Promise<Address | undefined | typeof TIMED_OUT> {
  const search = async (): Promise<Address | undefined> => {
    const logs = await client.getLogs({
      event: DEPLOYED_EVENT,
      args: { owner: self },
      fromBlock,
      toBlock: "latest",
    });
    const seen = new Set<string>();
    let checked = 0;
    for (let i = logs.length - 1; i >= 0 && checked < FIND_MAX_TXS; i--) {
      const log = logs[i];
      const hash = log.transactionHash;
      if (!hash || seen.has(hash)) continue;
      seen.add(hash);
      checked += 1;
      try {
        const tx = await client.getTransaction({ hash });
        // Our own contract creation: sent by this wallet, with no `to`.
        if (tx.from.toLowerCase() !== self.toLowerCase() || tx.to !== null) continue;
        const address = log.address as Address;
        const [kind, owner, pool] = await Promise.all([
          client.readContract({ address, abi: pairAbi(), functionName: "KIND" }),
          client.readContract({ address, abi: pairAbi(), functionName: "owner" }),
          client.readContract({ address, abi: pairAbi(), functionName: "aavePool" }),
        ]);
        if (
          kind === KIND &&
          String(owner).toLowerCase() === self.toLowerCase() &&
          String(pool).toLowerCase() === AAVE.Pool.toLowerCase()
        )
          return address;
      } catch {
        // not readable: keep looking
      }
    }
    return undefined;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = Math.min(FIND_DEADLINE_MS, budgetLeftMs());
  if (!(limit > 0)) return TIMED_OUT;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), limit);
  });
  try {
    return await Promise.race([search().catch(() => TIMED_OUT), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function successCount(client: PublicClient, address: Address): Promise<bigint> {
  const [runs, flashRuns] = await Promise.all([
    client.readContract({ address, abi: pairAbi(), functionName: "runs" }),
    client.readContract({ address, abi: pairAbi(), functionName: "flashRuns" }),
  ]);
  return (runs as bigint) + (flashRuns as bigint);
}

/**
 * Where the contract stands this block, deploying it (through ctx.submit) on the first block and
 * checking that the calls sent earlier arrived. Returns the address when a pair may go through it.
 */
export async function pairContract(
  obs: AgentObservation,
  ctx: AgentContext,
  fee: string,
): Promise<{ address?: Address; state: Record<string, unknown> }> {
  const client = ctx.publicClient;
  const self = ctx.address;
  const round = obs.round;
  const state: Record<string, unknown> = {};
  try {
    if (contract.status === "unknown") {
      const head = await withDeadline(client.getBlockNumber());
      const fromBlock = head > LOG_LOOKBACK_BLOCKS ? head - LOG_LOOKBACK_BLOCKS : 0n;
      const found = await findContract(client, self, fromBlock);
      if (found === TIMED_OUT) {
        // Not known yet: the bundle this block, and the search again next block.
        state.error = "contract search timed out";
        return { state: { ...state, status: contract.status } };
      }
      if (found) {
        contract = { status: "ready", address: found };
        state.found = found;
      }
      else if (obs.blocksRemaining !== undefined && obs.blocksRemaining < DEPLOY_MIN_BLOCKS_LEFT)
        contract = { status: "off", reason: "too late in the run to deploy" };
      else {
        let data: Hex;
        try {
          const { abi: deployAbi, bytecode } = pairArtifact();
          data = encodeDeployData({ abi: deployAbi, bytecode, args: [AAVE.Pool] as never });
        } catch (error) {
          // No artifact: off for the run, once, instead of a failed read and deploy on every block.
          contract = { status: "off", reason: `artifact: ${clipText(error instanceof Error ? error.message : error, 100)}` };
          state.status = contract.status;
          state.reason = contract.reason;
          return { state };
        }
        const deploy = { type: "rawTx" as const, tx: { data }, reason: "deploy PairArb", maxPriorityFeePerGasWei: fee };
        ctx.submit(deploy);
        contract = { status: "deploying", round, fromBlock: head };
        state.sent = "deploy";
      }
    } else if (contract.status === "deploying") {
      const age = round - contract.round;
      const searchNow = age <= DEPLOY_FAST_BLOCKS || age % DEPLOY_SLOW_EVERY === 0;
      const found = !searchNow ? undefined : await findContract(client, self, contract.fromBlock);
      if (found && found !== TIMED_OUT) {
        contract = { status: "ready", address: found };
        state.found = found;
      }
      else if (round - contract.round > DEPLOY_TIMEOUT_BLOCKS)
        contract = { status: "off", reason: `deploy not seen after ${DEPLOY_TIMEOUT_BLOCKS} blocks` };
    } else if (contract.status === "paused" && round >= contract.until) {
      contract = { status: "ready", address: contract.address };
      misses = 0;
    }

    if (contract.status === "ready" && attempt && round - attempt.round >= ATTEMPT_CHECK_BLOCKS) {
      const [now, allowance] = await withDeadline(Promise.all([
        successCount(client, contract.address),
        client.readContract({
          address: tokenInfo("USDC").address,
          abi: erc20Abi,
          functionName: "allowance",
          args: [self, contract.address],
        }) as Promise<bigint>,
      ]));
      const arrived =
        now > attempt.countBefore || (attempt.approved !== undefined && allowance === attempt.approved);
      if (arrived) misses = 0;
      else if (attempt.approved !== undefined) misses += 1;
      state.lastCall = now > attempt.countBefore ? "succeeded" : arrived ? "reverted" : "not seen";
      attempt = undefined;
      if (misses >= MAX_MISSES) {
        contract = { status: "paused", address: contract.address, until: round + PAUSE_BLOCKS };
        state.paused = `${MAX_MISSES} calls in a row did not arrive`;
      }
    }
  } catch (error) {
    // A read that failed this block is not a verdict on the contract: use the bundle this block.
    state.error = clipText(error instanceof Error ? error.message : error, 120);
    return { state: { ...state, status: contract.status } };
  }
  state.status = contract.status;
  if (contract.status === "off") state.reason = contract.reason;
  if (misses > 0) state.misses = misses;
  // One call in flight at a time: the next waits until the last one has been judged.
  if (contract.status !== "ready" || attempt) return { state };
  return { address: contract.address, state };
}

export type Leg = { venue: number; target: Address; poolId: Hex; fee: number; i: bigint; j: bigint };
const NO_POOL_ID = `0x${"0".repeat(64)}` as Hex;

// The contract's description of one venue leg. Only legs whose quote token is native USDC.
export function legFor(protocol: AgentProtocol, base: string, buyBase: boolean): Leg | undefined {
  const usdc = tokenInfo("USDC").address.toLowerCase();
  const market = marketFor(protocol, base);
  if (!market) return undefined;
  if (protocol === "uniswap" && market.uniswap) {
    if (tokenInfo(market.quote).address.toLowerCase() !== usdc) return undefined;
    return { venue: 0, target: UNISWAP.swapRouter, poolId: NO_POOL_ID, fee: market.uniswap.fee, i: 0n, j: 0n };
  }
  if (protocol === "balancer" && market.balancer) {
    if (market.balancer.stable.toLowerCase() !== usdc) return undefined;
    return { venue: 1, target: BALANCER.vault, poolId: market.balancer.poolId, fee: 0, i: 0n, j: 0n };
  }
  if (protocol === "curve" && market.curve) {
    const c = market.curve;
    if (c.stable.toLowerCase() !== usdc) return undefined;
    const [i, j] = buyBase ? [c.quoteIndex, c.baseIndex] : [c.baseIndex, c.quoteIndex];
    return { venue: 2, target: c.pool, poolId: NO_POOL_ID, fee: 0, i: BigInt(i), j: BigInt(j) };
  }
  return undefined;
}

// What `amountIn` buys (buyBase) or sells for on one venue right now, from the venue's own quoter.
// 0 when the quote fails, which the caller reads as "do not trade".
export async function quote(
  client: PublicClient,
  protocol: AgentProtocol,
  base: string,
  buyBase: boolean,
  amountIn: bigint,
): Promise<bigint> {
  if (amountIn <= 0n) return 0n;
  const baseAddr = tokenInfo(base).address;
  const usdc = tokenInfo("USDC").address;
  const [tokenIn, tokenOut] = buyBase ? [usdc, baseAddr] : [baseAddr, usdc];
  try {
    if (protocol === "uniswap") {
      const fee = marketFor("uniswap", base)?.uniswap?.fee;
      if (fee === undefined) return 0n;
      const data = encodeFunctionData({
        abi: quoterV2Abi,
        functionName: "quoteExactInputSingle",
        args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
      });
      const result = await client.call({ to: UNISWAP.quoterV2, data });
      const [out] = decodeFunctionResult({
        abi: quoterV2Abi,
        functionName: "quoteExactInputSingle",
        data: result.data ?? "0x",
      }) as readonly [bigint, ...unknown[]];
      return out;
    }
    if (protocol === "balancer") {
      const poolId = marketFor("balancer", base)?.balancer?.poolId;
      if (!poolId) return 0n;
      const zero = "0x0000000000000000000000000000000000000000" as Address;
      const data = encodeFunctionData({
        abi: balancerQueriesAbi,
        functionName: "querySwap",
        args: [
          { poolId, kind: 0, assetIn: tokenIn, assetOut: tokenOut, amount: amountIn, userData: "0x" },
          { sender: zero, fromInternalBalance: false, recipient: zero, toInternalBalance: false },
        ],
      });
      const result = await client.call({ to: BALANCER.queries, data });
      return decodeFunctionResult({
        abi: balancerQueriesAbi,
        functionName: "querySwap",
        data: result.data ?? "0x",
      }) as bigint;
    }
    const c = marketFor("curve", base)?.curve;
    if (!c) return 0n;
    const [i, j] = buyBase ? [c.quoteIndex, c.baseIndex] : [c.baseIndex, c.quoteIndex];
    return (await client.readContract({
      address: c.pool,
      abi: curveTricryptoAbi,
      functionName: "get_dy",
      args: [BigInt(i), BigInt(j), amountIn],
    })) as bigint;
  } catch {
    return 0n;
  }
}

// ---- (oi-arb, 2026-11-29, tests 101-104) many quotes in one eth_call ----
// `quote` reads go through viem's Multicall3 batcher, which splits at ~1 KB of calldata: a Balancer
// querySwap is ~400 bytes, so the vuln flash's 5 sizes x 3 venues x base came to ~9 eth_calls per block,
// each 5 tokens at the live RPC gateway (100 tokens/s per agent; the reference runtime alone uses ~75% of
// it in a vuln wave). One hand-built aggregate3 per call to quoteBatch is one eth_call. Same quoters, same
// calldata, same decoding as `quote`; a failed quote is 0n, as there.
const aggregate3Abi = [
  {
    type: "function",
    name: "aggregate3",
    stateMutability: "payable",
    inputs: [
      {
        name: "calls",
        type: "tuple[]",
        components: [
          { name: "target", type: "address" },
          { name: "allowFailure", type: "bool" },
          { name: "callData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      {
        name: "returnData",
        type: "tuple[]",
        components: [
          { name: "success", type: "bool" },
          { name: "returnData", type: "bytes" },
        ],
      },
    ],
  },
] as const;

export type QuoteRequest = { protocol: AgentProtocol; base: string; buyBase: boolean; amountIn: bigint };
type EncodedQuote = { target: Address; callData: Hex; decode: (data: Hex) => bigint };

function encodeQuote(q: QuoteRequest): EncodedQuote | undefined {
  if (q.amountIn <= 0n) return undefined;
  const baseAddr = tokenInfo(q.base).address;
  const usdc = tokenInfo("USDC").address;
  const [tokenIn, tokenOut] = q.buyBase ? [usdc, baseAddr] : [baseAddr, usdc];
  if (q.protocol === "uniswap") {
    const fee = marketFor("uniswap", q.base)?.uniswap?.fee;
    if (fee === undefined) return undefined;
    return {
      target: UNISWAP.quoterV2,
      callData: encodeFunctionData({
        abi: quoterV2Abi,
        functionName: "quoteExactInputSingle",
        args: [{ tokenIn, tokenOut, amountIn: q.amountIn, fee, sqrtPriceLimitX96: 0n }],
      }),
      decode: (data) =>
        (decodeFunctionResult({ abi: quoterV2Abi, functionName: "quoteExactInputSingle", data }) as readonly [bigint, ...unknown[]])[0],
    };
  }
  if (q.protocol === "balancer") {
    const poolId = marketFor("balancer", q.base)?.balancer?.poolId;
    if (!poolId) return undefined;
    const zero = "0x0000000000000000000000000000000000000000" as Address;
    return {
      target: BALANCER.queries,
      callData: encodeFunctionData({
        abi: balancerQueriesAbi,
        functionName: "querySwap",
        args: [
          { poolId, kind: 0, assetIn: tokenIn, assetOut: tokenOut, amount: q.amountIn, userData: "0x" },
          { sender: zero, fromInternalBalance: false, recipient: zero, toInternalBalance: false },
        ],
      }),
      decode: (data) => decodeFunctionResult({ abi: balancerQueriesAbi, functionName: "querySwap", data }) as bigint,
    };
  }
  const c = marketFor("curve", q.base)?.curve;
  if (!c) return undefined;
  const [i, j] = q.buyBase ? [c.quoteIndex, c.baseIndex] : [c.baseIndex, c.quoteIndex];
  return {
    target: c.pool,
    callData: encodeFunctionData({ abi: curveTricryptoAbi, functionName: "get_dy", args: [BigInt(i), BigInt(j), q.amountIn] }),
    decode: (data) => decodeFunctionResult({ abi: curveTricryptoAbi, functionName: "get_dy", data }) as bigint,
  };
}

/** `quote` for each request, in one Multicall3 aggregate3 eth_call. Throws only if that call fails. */
export async function quoteBatch(client: PublicClient, reqs: QuoteRequest[]): Promise<bigint[]> {
  const encoded = reqs.map(encodeQuote);
  const live = encoded.map((e, k) => (e ? k : -1)).filter((k) => k >= 0);
  const out: bigint[] = reqs.map(() => 0n);
  if (live.length === 0) return out;
  const multicall = (client.chain?.contracts?.multicall3?.address ?? MULTICALL3) as Address;
  const data = encodeFunctionData({
    abi: aggregate3Abi,
    functionName: "aggregate3",
    args: [live.map((k) => ({ target: encoded[k]!.target, allowFailure: true, callData: encoded[k]!.callData }))],
  });
  const result = await client.call({ to: multicall, data });
  const rows = decodeFunctionResult({ abi: aggregate3Abi, functionName: "aggregate3", data: result.data ?? "0x" }) as readonly {
    success: boolean;
    returnData: Hex;
  }[];
  live.forEach((k, n) => {
    const row = rows[n];
    if (!row || !row.success || row.returnData === "0x") return;
    try {
      out[k] = encoded[k]!.decode(row.returnData);
    } catch {
      out[k] = 0n;
    }
  });
  return out;
}

// USDC back from buying on `cheap` and selling all of it on `rich`, for each size (two batched stages).
async function roundTrips(
  client: PublicClient,
  base: string,
  cheap: AgentProtocol,
  rich: AgentProtocol,
  sizes: bigint[],
): Promise<bigint[]> {
  const bought = await Promise.all(sizes.map((s) => quote(client, cheap, base, true, s)));
  return Promise.all(bought.map((b) => quote(client, rich, base, false, b)));
}

export async function flashPremiumBps(client: PublicClient): Promise<bigint | null> {
  if (premiumBps !== undefined) return premiumBps;
  try {
    premiumBps = (await withDeadline(client.readContract({
      address: AAVE.Pool,
      abi: [parseAbiItem("function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)")],
      functionName: "FLASHLOAN_PREMIUM_TOTAL",
    }))) as bigint;
  } catch (error) {
    // A slow read is asked again next time; a reverted one means no flash loans this run.
    if (error instanceof Error && error.message.startsWith("read deadline")) return null;
    premiumBps = null;
  }
  return premiumBps;
}

const usd = (units: bigint): number => Math.round(Number(units) / 1e4) / 100;

/**
 * The pair through the contract: self-funded (approve exactly amountIn, then `run`) or, with `flash`,
 * on a flash loan when that is the only way to close the gap and it pays more. `skip` when the quoted
 * round trip does not clear MIN_QUOTED_PROFIT_UNITS: then no pair is sent this block at all -- the
 * bundle would have sent it and lost. With `flashOnlyAbove`, a flash pair below that net is not sent and
 * `bundle` tells the caller to send the 2-leg bundle instead; the self-funded call is never used.
 */
export async function planAtomicPair(args: {
  ctx: AgentContext;
  address: Address;
  base: string;
  cheap: AgentProtocol;
  rich: AgentProtocol;
  usdcIn: bigint;
  flash: boolean;
  flashOnlyAbove?: bigint;
  fee: string;
  round: number;
}): Promise<{ action?: Record<string, unknown>; bundle?: boolean; state: Record<string, unknown> }> {
  const { ctx, address, base, cheap, rich, usdcIn, flash, flashOnlyAbove, fee, round } = args;
  const client = ctx.publicClient;
  const buy = legFor(cheap, base, true);
  const sell = legFor(rich, base, false);
  const state: Record<string, unknown> = { base, buy: cheap, sell: rich };
  if (!buy || !sell)
    return { bundle: flashOnlyAbove !== undefined, state: { ...state, skip: "no contract leg for this venue" } };

  const premium = flash ? await flashPremiumBps(client) : null;
  const flashBase = usdcIn > FLASH_BASE_MIN_UNITS ? usdcIn : FLASH_BASE_MIN_UNITS;
  const flashSizes =
    premium === null
      ? []
      : [...new Set(FLASH_MULTIPLES.map((m) => (flashBase * BigInt(Math.round(m * 100))) / 100n))]
          .map((s) => (s > FLASH_MAX_UNITS ? FLASH_MAX_UNITS : s))
          .filter((s, i, all) => s > usdcIn && all.indexOf(s) === i);
  let backs: bigint[];
  let countBefore: bigint;
  try {
    [backs, countBefore] = await withDeadline(Promise.all([
      roundTrips(client, base, cheap, rich, [usdcIn, ...flashSizes]),
      successCount(client, address),
    ]));
  } catch (error) {
    // No quote in time: the bundle this block (or nothing, outside BIG_FLASH), as for a failed quote.
    const why = clipText(error instanceof Error ? error.message : error, 80);
    return { bundle: flashOnlyAbove !== undefined, state: { ...state, skip: `quote failed: ${why}` } };
  }
  const ownProfit = backs[0] - usdcIn;
  state.usdcIn = usd(usdcIn);
  state.quotedProfit = usd(ownProfit);

  let best: { size: bigint; net: bigint } | undefined;
  if (premium !== null)
    flashSizes.forEach((size, k) => {
      const cost = (size * premium + 9_999n) / 10_000n;
      const net = backs[k + 1] - size - cost;
      if (!best || net > best.net) best = { size, net };
    });
  const floor = ownProfit > 0n ? ownProfit : 0n;
  const useFlash =
    best !== undefined &&
    best.net >= (flashOnlyAbove ?? MIN_QUOTED_PROFIT_UNITS) &&
    best.net > floor + FLASH_MIN_GAIN_UNITS;
  if (best) state.flashBest = { usdcIn: usd(best.size), netAfterPremium: usd(best.net) };

  const pair = (amountIn: bigint, minProfit = MIN_PROFIT_UNITS) => ({
    quote: tokenInfo("USDC").address,
    base: tokenInfo(base).address,
    amountIn,
    minProfit,
    buy,
    sell,
  });
  if (useFlash && best) {
    attempt = { round, countBefore };
    state.sent = `flash ${usd(best.size)}`;
    return {
      action: {
        type: "rawTx",
        tx: { to: address, data: encodeFunctionData({ abi: pairAbi(), functionName: "runFlash", args: [pair(best.size, flashMinProfit(best.net))] }) },
        maxPriorityFeePerGasWei: fee,
      },
      state,
    };
  }
  if (flashOnlyAbove !== undefined) return { bundle: true, state: { ...state, skip: "flash below the big-pair net" } };
  if (ownProfit < MIN_QUOTED_PROFIT_UNITS) return { state: { ...state, skip: "quoted round trip below the minimum" } };
  attempt = { round, countBefore, approved: usdcIn };
  state.sent = `pair ${usd(usdcIn)}`;
  return {
    action: {
      type: "rawBundle",
      txs: [
        {
          to: tokenInfo("USDC").address,
          data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [address, usdcIn] }),
        },
        { to: address, data: encodeFunctionData({ abi: pairAbi(), functionName: "run", args: [pair(usdcIn)] }) },
      ],
      maxPriorityFeePerGasWei: fee,
    },
    state,
  };
}
