# 最小構成の試験（2026-11-30、Mac）

レポート §5.2 の 4 章「最終成績の大部分を再現できる最小構成」のための試験。下書き draft.md の 4 章に要約を入れた。

## 条件
- 提出版 1129（example/agents/oi-arb-zip、ZIP と同じ中身）。LLM の見直しは止める（ERIS_AGENT_FROZEN=1）。
- 場：noop＋roster-zipsmoke-1129.yaml の 21 体＋oi-arb（23 体）。名簿は roster-abl-v0〜v4.yaml。
- 場面：公式 12 レジーム × seed 319（scenarios-abl-12.yaml）。v0 は 4 場面だけ新しく回し（scenarios-abl-v0.yaml）、
  残り 8 場面は同じ名簿・同じ場面キーの runs/matrix-2026-11-28T16-59-03-077Z を使った。場の noop の成績が一致することを確認。
- 止め方（すべて OI_ARB_ を頭につけて "0"）：
  - 資金づくり：FUND_SELL・DEEP_GAP・DEEP_TIP・BORROW_SELL・BORROW_BUY
  - 事件：LIQUIDATE・REDEEM・VULN・VULN_FLASH・LAUNCH
  - 入札：TIP_BID・SMALL_BID・SMALL_TIP・SINGLE_TIP・BUNDLE_FLOOR・TIP_AT_CAP・TIE_BUMP
  - v1（最小構成）＝ 3 つすべて＋BIG_FLASH、v2 ＝ 資金づくり、v3 ＝ 事件、v4 ＝ 入札

## 実行の記録（すべて exit 0）
| 版 | matrix |
|---|---|
| v0 | runs/matrix-2026-11-29T15-14-45-299Z（＋ 11/28 の matrix-2026-11-28T16-59-03-077Z） |
| v1 | runs/matrix-2026-11-29T16-06-43-350Z |
| v2 | runs/matrix-2026-11-29T15-15-44-251Z |
| v3 | runs/matrix-2026-11-29T18-44-49-438Z |
| v4 | runs/matrix-2026-11-29T17-54-13-512Z |

ログは local-test/backtest-oi-arb-abl-<版>.log、進み具合は abl-progress.txt。回し方は run-abl.sh、集計は
`python3 -I local-test/reports/2026-11-30-ablation/abl_agg.py .`（リポジトリの一番上で）。

## 結果
場面ごとの表（T（順位, P））と合計は result.md。

| 版 | 平均 T | P 合計 | 1129 比 | 1 位 |
|---|---:|---:|---:|---:|
| 1129 | 68.91 | +59,741 | 100% | 8 |
| 最小構成 | 54.73 | +10,766 | 18% | 0 |
| 資金づくりなし | 65.98 | +45,127 | 76% | 7 |
| 事件なし | 63.07 | +38,230 | 64% | 8 |
| 入札なし | 63.02 | +40,633 | 68% | 3 |

## わかったこと
- 大部分を再現できる小さな芯はない。3 つのまとまりは別々の場面で、ほぼ足し算で効く（1 つずつの落ち幅の合計 92 ポイント、全部止めて 82 ポイント）。
- 事件 → vuln・launch、入札 → whale・1 位の数、資金づくり → crash・spike。
- 静かな場面（calm・cex-drift・informed-flow）は最小構成でも差 1〜6 点。
- seed 1 つなので、1 場面ずつの差（例：spike で「事件なし」＞1129）は雑音を含む。

## 追加：seed 320・321（2026-11-30〜12-01、Mac）
Modal が使えなくなったので Mac で 2 列（ポート 8741 が seed 320、8761 が seed 321）に並べて回した。各版 12 場面 × 2 seed、v0 も新しく回した。
場面は local-test/scenarios-abl-m320.yaml・scenarios-abl-m321.yaml。回し方は run-abl-mac2.sh、進み具合は abl-m2-progress.txt（すべて exit 0、12/1 03:24 に完了）。

| 版 | seed 320 | seed 321 |
|---|---|---|
| v0 | runs/matrix-2026-11-30T05-17-40-299Z | runs/matrix-2026-11-30T05-18-39-945Z |
| v1 | runs/matrix-2026-11-30T07-55-11-393Z | runs/matrix-2026-11-30T07-56-59-473Z |
| v2 | runs/matrix-2026-11-30T10-32-46-332Z | runs/matrix-2026-11-30T10-35-21-294Z |
| v3 | runs/matrix-2026-11-30T13-11-09-659Z | runs/matrix-2026-11-30T13-12-22-624Z |
| v4 | runs/matrix-2026-11-30T15-47-05-949Z | runs/matrix-2026-11-30T15-48-26-821Z |

集計：`python3 -I local-test/reports/2026-11-30-ablation/abl_agg_m.py .`（結果は result-3seed.md）。

| 版 | 平均 T | P 合計（36 本） | 1129 比（seed 319 / 320 / 321） | 1 位 |
|---|---:|---:|---:|---:|
| 1129 | 68.66 | +182,250 | 100% | 22 |
| 最小構成 | 53.34 | +19,626 | 11%（18 / 6 / 9） | 1 |
| 資金づくりなし | 66.35 | +142,070 | 78%（76 / 85 / 71） | 22 |
| 事件なし | 62.71 | +114,990 | 63%（64 / 53 / 75） | 17 |
| 入札なし | 62.56 | +116,676 | 64%（68 / 69 / 52） | 12 |

- seed を 3 つにしても結論は同じ。最小構成は 11%、落ち幅の合計 95 ポイント 対 全部止めて 89 ポイントで、ほぼ足し算。
- spike で「事件なし」＞1129 は 3 seed でも残った（1 本あたり +20.5k 対 +18.0k）。
- draft.md の 4 章を 3 seed の数字に差し替えた（12/1）。差し替え前は final-report/draft.bak-2026-12-01.md。
