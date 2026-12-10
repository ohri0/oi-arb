/**
 * oi-arb-safe (2026-11-15 safety review): small helpers shared by agent.ts, pairArb.ts and liquidate.ts.
 * See local-test/reports/2026-11-15-safety/README.md for why each one exists.
 *
 * - One read budget per decide. Every awaited read already had its own 800-1,200 ms deadline, but they
 *   ran one after another (contract check, flash premium, quotes): up to ~3.6 s awaited in one block,
 *   on top of the observation, against the 5 s decide limit (runtime/decideTimeout.ts). A decide past
 *   5 s throws away the whole block -- hedge and liquidations included -- and reloads the worker, which
 *   also forgets the tip budget. Now all awaited reads in one decide share DECIDE_READ_BUDGET_MS.
 * - Reads that run off the hot path (competitor tips, Aave health factors) get a deadline too. Their
 *   "fetching" flags were cleared only when the promise settled, and the strategy's client waits up to
 *   120 s per request with retries (sdk/src/chain.ts), so one stuck request froze those reads for
 *   minutes and left decide acting on old values.
 * - Text this code puts into an action's `reason` is reduced to a short label: the action JSON is what
 *   the revision context shows the model (runtime/botMain.ts rememberDecision).
 * - (flag) Slippage tied to the edge over fair, so the bound the runtime puts on a swap cannot give
 *   away more than the trade was expected to make.
 */

export const READ_DEADLINE_MS = 1_200;
// All awaited reads of one decide together. 5 s is the hard limit; the observation and the sends need
// the rest.
export const DECIDE_READ_BUDGET_MS = 2_500;
// Below this much budget left, the optional flash quote is not started this block (the bundle goes).
export const MIN_BUDGET_FOR_QUOTES_MS = 400;
// Off-the-hot-path reads (not awaited by decide).
export const BACKGROUND_READ_DEADLINE_MS = 3_000;

let budgetEndsAt = Number.POSITIVE_INFINITY;

/** Start the shared read budget for this decide. */
export function startReadBudget(ms = DECIDE_READ_BUDGET_MS): void {
  budgetEndsAt = Date.now() + ms;
}

export function budgetLeftMs(): number {
  return Math.max(0, budgetEndsAt - Date.now());
}

/**
 * `p`, or a rejection after `ms` (and, when `useBudget`, no later than the decide's shared budget).
 * The underlying request is not cancelled; its late result or error is dropped.
 */
export function withDeadline<T>(p: Promise<T>, ms = READ_DEADLINE_MS, useBudget = true): Promise<T> {
  const limit = useBudget ? Math.min(ms, budgetLeftMs()) : ms;
  if (!(limit > 0)) {
    p.catch(() => undefined);
    return Promise.reject(new Error("read deadline: decide read budget spent"));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`read deadline ${Math.round(limit)} ms`)), limit);
  });
  return Promise.race([p, deadline]).finally(() => timer && clearTimeout(timer));
}

/** A symbol-like label: letters, digits and `._:/-` only, at most `max` characters. */
export function safeLabel(value: unknown, max = 16): string {
  const s = String(value ?? "").replace(/[^A-Za-z0-9._:/-]/g, "");
  return s.length > max ? s.slice(0, max) : s;
}

/** Printable ASCII only, one line, at most `max` characters (error messages kept for the logs). */
export function clipText(value: unknown, max = 120): string {
  const s = String(value ?? "").replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

// ---- (flag OI_SAFE_EDGE_SLIPPAGE=1) slippage tied to the edge over fair ----
//
// The runtime builds every registered swap's minimum output from the venue's own quote at send time
// times (1 - slippageBps) (sdk/src/protocols/uniswap.ts buildSwapData, balancer.ts buildSwapTx,
// curve.ts). Nothing ties it to fair: a fill can land `slippageBps` under the quote whatever the edge
// was. With the flag, the bound is cut to the edge the trade was decided on, minus EDGE_KEEP_BPS, so a
// fill that would lose against the fair price this trade was judged by reverts instead.
export const EDGE_KEEP_BPS = 10;
export const MIN_SLIPPAGE_BPS = 10;

/** Single leg: the gap to fair left after the venue's fee, minus what is kept. */
export function singleEdgeSlippageBps(gapAbs: number, feeBps: number, capBps: number): number {
  const edge = gapAbs * 10_000 - feeBps - EDGE_KEEP_BPS;
  return clampSlippage(Math.floor(edge), capBps);
}

/** Each leg of a 2-leg pair: half of the spread left after both venues' fees, minus what is kept. */
export function pairEdgeSlippageBps(spread: number, cheapFeeBps: number, richFeeBps: number, capBps: number): number {
  const edge = spread * 10_000 - cheapFeeBps - richFeeBps - EDGE_KEEP_BPS;
  return clampSlippage(Math.floor(edge / 2), capBps);
}

function clampSlippage(bps: number, capBps: number): number {
  if (!Number.isFinite(bps)) return MIN_SLIPPAGE_BPS;
  return Math.max(MIN_SLIPPAGE_BPS, Math.min(capBps, bps));
}
