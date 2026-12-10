# Live evaluation: 60 epochs, 55 agents

Scripts that measure the live week from the raw run data, and their outputs. Each script takes the raw-data
folder (or this folder) as an argument, e.g. `python3 -I final1.py raw > final1.txt`.

| Script | What it computes |
|---|---|
| `final1.py` | Per-epoch summary for oi-arb: score, rank, excess P over the benchmark, transactions, tips |
| `final2.py` | The 12-block intervals where oi-arb gained the most, and its transactions there |
| `final3.py` | High bids (≥ 100 gwei): position in the block and who was ahead |
| `final4.py` | Field-wide bids and tips; first-block vs. follow-up high bids |
| `final5.py` | First counterfactuals, liquidation slots, and a breakdown of the top agents |
| `final6.py` | The scoring property (price of one point by dispersion) and same-interval comparison with the winner |
| `final7.py` | Extra checks for the report (first-block outcomes, follow-up reverts) |
| `final8.py` | Official P comparison with the winner; liquidation slot ranks; tips paid on failed liquidations |
| `final9.py` | Dispersion split, exact re-scoring of all 55 agents, gap decomposition against the top 5 |
| `final10.py` | Minimal top-up needed to reach each rank (binary search); first-block rival bids |
| `figs.py` | The three report figures (SVG) |
| `idlist.py` | The identifier list appended to the report |
| `md2html.py` | Markdown to print-ready HTML for the PDF |

Outputs: `final*.txt`, `final*.json`, `fig2*.json`.

## Definitions used

- **Excess P**: an agent's P (USDC) for the epoch minus the do-nothing benchmark's P. Subtracting the same
  amount from everyone leaves scores and ranks unchanged.
- **Low / high dispersion**: the 60 epochs split in half by the standard deviation of all agents' P (the
  denominator of the z-score). Low dispersion does not mean a quiet market.
- **First block / follow-up**: a ≥ 100 gwei trade with no such trade in the previous 3 blocks, or with one.
- **Re-scoring**: add an amount to oi-arb's P, recompute the mean, sd, scores and ranks of all 55 agents
  (the same computation reproduces the official 53.01).

## Raw data layout (not included)

```
raw/
  manifest.json                     contract addresses of the run
  matrix-<timestamp>/standings.json per-epoch standings, with each epoch's runDir
  matrix-<timestamp>/matrix.json
  <runDir>/summary.json             per-agent P, value series, counts
  <runDir>/blocks.csv               every included transaction: block, index, sender, priority fee, status
```
