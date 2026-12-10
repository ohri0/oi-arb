# oi-arb チップ入札の検証と提出版 1029（2026-10-28〜29）

ローカル専用の記録です。提出 ZIP には入りません（local-test/ は ZIP の対象外）。

## 結論

| 項目 | 内容 |
|---|---|
| 提出するもの | **`~/Desktop/bundle-oi-arb-1029.zip`**（チップ入札が既定オン） |
| 前の版 | `~/Desktop/bundle-oi-arb-1028b.zip`（チップ入札なし）。そのまま残してある |
| 1028b との違い | `agents/oi-arb/agent.ts` と `agents/oi-arb/prompt.md` だけ（`code/diff-1028b-to-1029.patch`） |
| 判断の根拠 | テストAでチップ代を引いても P が +7,802（24本中17本でプラス）。最終確認テストで時間切れ・エラー・資産の残りなし |

| ZIP | sha256 |
|---|---|
| bundle-oi-arb-1029.zip | `16dd9235edd03fa7089bb6872c3d38b5e642e7ed01804d21de6044dc719994ef` |
| bundle-oi-arb-1028b.zip | `669dd42c7926e12237280e03f499dac976b39dcbcb3c6de5fc3b10962ca571e2` |

## 1. チップ入札の仕組み（`OI_ARB_TIP_BID`、既定オン、`=0` で切れる）

同じブロックの中では、チップ（priority fee）が高い取引ほど前に並びます。今まで oi-arb は 0.1 gwei で、
背景の informed flow（0.15〜0.2 gwei）の後ろ、ほかの裁定ボットと同じ列に並んでいました。

| 項目 | 動き |
|---|---|
| 入札するとき | 取引所どうしの値段のずれが 150 bps 以上のときだけ。それ以外は 0.1 gwei のまま |
| 金額 | 直近10ブロックで、ほかの人が取引所の swap に付けた最高のチップ + 0.01 gwei。最低 0.21 gwei |
| 相手のチップの読み方 | 入札しないブロックで、前のブロックを裏で読む（入札を遅らせない）。`obs.competition` は GMX keeper の 50 gwei に引っぱられるので使わない |
| 上限（変えない） | チップ × ガス ≤ 見込み利益の 5%、絶対上限 5 gwei、1エポックで 0.05 ETH まで。勝てる額が上限を超えたら 0.1 gwei で出す |
| prompt.md | 上限の式と上限の定数を緩めないこと、`TIP_BID` はオンからオフにしか変えないことを明記 |

## 2. テスト12：チップあり・なしの比較（全部 frozen）

| テスト | 内容 | matrix |
|---|---|---|
| A①（チップあり） | seed 114・115 × 12レジーム、oi-arb + noop・multi-arb・venue-arb | `runs/matrix-2026-10-28T00-33-42-909Z` |
| A②（チップなし） | 同じ | `runs/matrix-2026-10-28T05-34-11-222Z` |
| C（入札合戦） | seed 114 × 12レジーム、A① + adaptive-arb | `runs/matrix-2026-10-28T10-35-28-299Z` |

### テストAの結果（詳細は `outputs/test12-A-on-vs-off.txt`）

| 項目 | チップあり | チップなし |
|---|---|---|
| P の合計（チップ代込み） | 42,425 | 34,623 |
| T の平均 | 63.3 | 62.6 |
| 上乗せしたチップ代 | 0.0054 ETH（約16ドル、24本の合計） | — |
| 往復取引の片方だけ通った回数 | 5 | 11 |
| venue-arb より前に並べた割合 | 36.7% | 32.3% |
| multi-arb より前に並べた割合 | 42.4% | 36.2% |

- P の差は +7,802（1本平均 +325、標準偏差 762）。24本中17本でプラス（符号検定 p ≈ 0.06）。
- 一番悪くなったのは lending-incident#115 の T −7.3。ただし入札は5回・上乗せは 0.4 ドルで、同じプログラムを2つ並べたときの偶然のずれ（T で最大7.7）の範囲。同じレジームの seed 114 は T +2.0。

### テストCの結果（詳細は `outputs/test12-C-bidding-war.txt`）

| 項目 | 結果 |
|---|---|
| adaptive-arb のチップ | 40〜60 gwei |
| oi-arb の動き | 追いかけず、「上限超え」で見送って 0.1 gwei で出した |
| 上限を超えた入札 / 予算切れ | 0回 / 0回 |
| 1エポックで使った最大額 | 0.0042 ETH（上限 0.05 の約8%） |
| 順位 | 12本中10本で1位 |

`maxTip/profit` が 5% を少し超えて見える行は、集計が ETH を 3000 ドル固定で計算しているため（ボットは実際の価格で計算する）。

### 合格の目安

| 目安 | 判定 |
|---|---|
| A でチップ代を引いた P の増えがプラス | ◯（+7,802） |
| 大きく悪くなるレジームがない | ◯（最悪の −7.3 T はチップ以外の偶然のずれ） |
| C でチップ代が上限内 | ◯ |

## 3. テスト13：最終確認（LLM の書き換えオン、1029 のコード）

- matrix：`runs/matrix-2026-10-28T13-45-01-251Z`
- 詳細：`outputs/test13-final-check.txt`
- 出場：oi-arb 1体（テスト用コピー `oi-arb-cli`、frozen なし、`ERIS_IMPROVE_LOG_CALLS: "1"`）+ noop・multi-arb・venue-arb・adaptive-arb
- 条件：seed 116 × 12レジーム
- LLM の呼び出し：テスト中だけ claude-cli（サブスク版の Sonnet）。提出版の model は `claude-sonnet-5-5`

| レジーム | P | T | 順位 |
|---|---|---|---|
| calm | 126 | 63.6 | 1 |
| cex-drift | 2,506 | 56.9 | 2 |
| informed-flow | 989 | 60.4 | 2 |
| whale | 7,941 | 69.8 | 1 |
| lending-incident | 284 | 60.1 | 1 |
| crash | 1,978 | 69.2 | 1 |
| depeg | 1,365 | 65.4 | 1 |
| vuln | 972 | 65.2 | 1 |
| spike | 5,726 | 62.2 | 1 |
| depeg-persist | 736 | 67.4 | 1 |
| cdp-incident | −854 | 52.6 | 3 |
| launch | 1,248 | 65.3 | 1 |
| **平均** | | **63.2** | **1位が9本** |

| 確認したこと | 結果 |
|---|---|
| LLM の書き換え | 72回判断して、書き換えは0回（全部「変更なし」） |
| decide の時間 | ブロックから判断記録まで、中央値 29 ms・最大 457 ms（上限 5,000 ms）。ブロックを読む時間を含む上限値 |
| decide timeout / error | 0回 |
| 終了時のヘッジの閉じ忘れ | なし |
| 値段のつかない資産（unpricedHoldings） | 0件 |
| コントラクトに残った資産 | なし（フラッシュ4回すべて成功。PairArb は毎回全額を戻す作り） |
| ルール違反 | 0件 |

### 費用の目安（claude-sonnet-5-5：入力 $2・出力 $10、100万トークンあたり）

| 項目 | 値 |
|---|---|
| 1回の入力 | 約7.4万文字 ≒ 1.8〜1.9万トークン |
| 1回の出力（見える返答） | 約700文字 ≒ 200トークン |
| 本番360回 | 約 $14（Sonnet 5.5 が既定で行う見えない思考を含めると $15〜25 程度） |

トークン数は文字数からの見積もりです（claude-cli では正確な数が記録されない）。参照ランタイムは思考の設定もキャッシュも送りません。

## 4. 残っている注意点

- テスト13では LLM が一度も書き換えなかったので、書き換えたあとに上限の決まりが守られるかは、まだ実地で確かめていない（prompt.md には明記済み）。
- どのテストも1シナリオ1本なので、T は偶然で2〜3程度ずれうる。
- cdp-incident は前から弱い（往復取引の片方だけ通る問題）。

## 5. このフォルダの中身

| パス | 中身 |
|---|---|
| `README.md` | この報告書 |
| `code/1028b/` | 1028b の agent.ts・prompt.md（チップ入札を入れる前） |
| `code/1029/` | 1029 の agent.ts・prompt.md（提出版） |
| `code/diff-1028b-to-1029.patch` | 上の2つの差分 |
| `scripts/tip12.py` | チップあり・なしの比較集計（A/B と `--one`） |
| `scripts/final13.py` | 最終確認テストの集計 |
| `scripts/run12.sh` | テスト12を順番に回したスクリプト |
| `outputs/*.txt` | 上の集計を 2026-11-02 に実行し直した結果（前の報告と同じ数字） |

テストの設定ファイルとログは `local-test/` 直下にあります（`roster-oi-arb-12a-tip.yaml`・`-12a-notip`・`-12c`・`-13`、
`scenarios-oi-arb-12a.yaml`・`-12c`・`-13`、`backtest-oi-arb-12a-tip.log` など）。

### 集計のやり直し方（リポジトリの一番上で）

```sh
python3 local-test/reports/2026-10-28-tip-bidding/scripts/tip12.py runs/matrix-2026-10-28T00-33-42-909Z oi-arb-tip-frozen runs/matrix-2026-10-28T05-34-11-222Z oi-arb-notip-frozen
python3 local-test/reports/2026-10-28-tip-bidding/scripts/tip12.py --one runs/matrix-2026-10-28T10-35-28-299Z oi-arb-tip-frozen
python3 local-test/reports/2026-10-28-tip-bidding/scripts/final13.py runs/matrix-2026-10-28T13-45-01-251Z
```

`runs/` を消すと集計はやり直せません（結果の数字はこの README と `outputs/` に残っています）。
