# oi-arb — an LLM-supervised arbitrage agent for a simulated DeFi market

oi-arb is a cross-venue arbitrage agent for a multi-agent DeFi market simulator
([eris-agent-simulator](https://github.com/NyxFoundation/eris-agent-simulator), MIT).
Every block, deterministic TypeScript reads the chain, prices the gaps between venues and a reference price,
sizes the trade, bids a priority fee for block position and submits. An LLM supervisor reads the logs every
60 blocks and may revise the strategy, under rules written to stop it from over-correcting.

It ran for a week (60 one-epoch runs) against 54 other agents and finished **6th of 55** (mean score 53.01).
The post-mortem below measures every transaction of all 55 agents to find out why it was not higher.

## Results at a glance

| | |
|---|---|
| Rank | 6th of 55, mean score 53.01 over 60 epochs (score = per-epoch z-score, 50 + 10·(P − mean)/sd, later epochs weighted up to 1.5×) |
| Stability | lowest epoch 43.85 and score sd 6.33, both the best among the top 10 (4 of the top 10 had an epoch below 30) |
| Profit | +53.0k USD over a do-nothing benchmark; 93% of it came from 16 epochs |
| Block position | 28 of 31 high bids (≥ 100 gwei, after a pause of 3+ blocks) succeeded, 26 of them at position 0–1 of the block |
| LLM supervisor | 360 reviews, all declined to revise; 0 errors or timeouts, median response 6.0 s |
| Cost | LLM API 89.19 USD for the week; priority fees about 10.8k USD; about 2,600 one-epoch simulations for validation |

## What the post-mortem found

Winning the head of the block worked, but the gap to the top came from elsewhere.

1. **The scoring priced points differently.** Per-epoch z-scores make one dollar in a low-dispersion epoch
   worth about 4× a dollar in a high-dispersion one. Re-scoring all 55 agents shows that +3.7k USD spread over
   the 30 low-dispersion epochs would have lifted oi-arb to 5th; the same rank needed +15.8k in the other 30.
2. **The winners traded by volume, not by bidding.** The 1st-place agent called its own contract in 359–360 of
   360 blocks with tips of about 0.4 USD each. In the six epochs where oi-arb earned the most, it made 3.7× as
   much excess profit with 24× the transactions and lower total tips.
3. **Conspicuous failures barely mattered.** Follow-up high bids reverted 23 of 29 times and liquidations went
   0 for 35, yet refunding every reverted tip moves the mean score only from 53.01 to 53.67, still 6th.
4. **The LLM saw the weakness but was not allowed to fix it.** It correctly diagnosed the reverted follow-up bids
   as being outbid in a fast market, then declined because the evidence rules only accepted calm-market reverts
   (and any revision would have dropped the contract-based modules). The guardrails blocked every risky change,
   and also the one useful change.

The full write-up (Japanese, 10 pages) is in [`report/`](report/), with every claim tied to an epoch and a block
or transaction hash.

## How the agent works

- **Per block (TypeScript, no LLM in the loop):** observe → find gaps → size → bid → send, within a 5 s budget
  (reads are batched to finish in about 2.5 s).
- **Strategies:** two-venue pairs (flash loans for big gaps), single-leg trades back to the reference price with
  an inventory band, a GMX perp hedge against inventory drift, priority-fee bidding, events (Aave and Liquity
  liquidations, Liquity redemptions, token launches, sweeps of designated vulnerable pools), and funding
  (selling the other asset or borrowing on Aave when a gap exceeds 10%).
- **Bidding:** highest rival tip of the last 10 blocks + 0.01 gwei (floor 0.21) + 0.137 gwei to avoid ties,
  capped at 40% of the expected profit and 200 gwei; opportunities worth 300 USD or more may bid 20% up to 300 gwei.
- **Contracts:** `PairArb.sol` executes both legs of a pair in one transaction so a half-filled position cannot
  be left behind; `VulnSweep.sol` batches the sweep of designated vulnerable pools.
- **LLM supervisor:** Claude Opus 5.5 via the Anthropic API, six reviews per epoch. The default answer is
  "no change", and the prompt forbids lowering bid caps or liquidation thresholds.

## Repository layout

| Path | Contents |
|---|---|
| [`agent/`](agent/) | The submitted agent (`agent.ts`, `prompt.md` for the LLM supervisor, strategy modules, compiled contract artifacts in `out/`) |
| [`contracts/`](contracts/) | `PairArb.sol`, `VulnSweep.sol` |
| [`report/`](report/) | The post-mortem report (PDF and Markdown, Japanese) and its figures |
| [`analysis/live-evaluation/`](analysis/live-evaluation/) | Scripts and outputs that measure the 60 live epochs (ranks, bids, re-scoring, figures) |
| [`analysis/llm-supervisor/`](analysis/llm-supervisor/) | Analysis of the supervisor's 360 reviews and inference calls |
| [`analysis/ablation/`](analysis/ablation/) | Ablation study: which parts of the strategy carry the score (36 runs) |
| [`analysis/tip-bidding/`](analysis/tip-bidding/) | An earlier A/B test of priority-fee bidding |

## Running it

The agent runs inside eris-agent-simulator.

```sh
S=~/eris-agent-simulator            # a clone of NyxFoundation/eris-agent-simulator
cp -R agent $S/example/agents/oi-arb
cp contracts/*.sol $S/contracts/
cd $S && npm run backtest -- --scenarios <scenario yaml> --agents <roster yaml> --agent-sandbox process
```

The ablation configs in `analysis/ablation/config/` are examples of scenario and roster files.

**Data.** The analysis scripts read raw run data (per-run `summary.json` and `blocks.csv` from the simulator's
public results dashboard, and the agent's own decision log and inference record, provided by the operators on
request). That data is not redistributed here; the scripts expect it under a `raw/` folder, and their outputs
(`*.txt`, `*.json`) are included.

---

## 日本語の概要

oi-arb は、DeFi の市場シミュレーター（eris-agent-simulator）で動く裁定エージェントです。
毎ブロックの判断は TypeScript で行い、LLM は 60 ブロックごとに成績を読んで戦略を直すかを決めます。
54 体の相手と 1 週間（60 エポック）戦い、55 体中 6 位（平均得点 53.01）でした。

全 55 体の全取引を数え直すと、上位との差はブロックの先頭の取り合いではなく、
採点のしかた（荒れの小さい回の 1 点は約 4 分の 1 の値段）と、1 位の取引の回数から生まれていました。
LLM は弱点を正しく読み取っていましたが、自分で決めた証拠の決まりのせいで、360 回すべて改訂を見送りました。

くわしくは [`report/oi-arb-report.pdf`](report/oi-arb-report.pdf)（日本語、10 ページ）をご覧ください。
