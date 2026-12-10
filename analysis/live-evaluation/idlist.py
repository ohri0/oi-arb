"""レポート末尾の「実行ログの識別子の一覧」を作る。python3 -I idlist.py <live-final dir> > idlist.md"""
import json, csv, sys, pathlib, collections as C
d = pathlib.Path(sys.argv[1]); raw = d / "raw"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json")); ep = {e["s"]: e for e in st["epochs"]}
R = {r["s"]: r for r in json.load(open(d / "final1.json"))}
f7 = json.load(open(d / "final7.json"))
EVENT = sorted(s for s, r in R.items() if r["alpha"] >= 1000); QUIET = sorted(s for s, r in R.items() if abs(r["alpha"]) < 300)
OTHER = sorted(set(ep) - set(EVENT) - set(QUIET))
E = lambda xs: "・".join(f"`E{s}`" for s in xs)
def hashes(s, b, cond):
    rd = raw / pathlib.Path(ep[s]["runDir"]).name
    return [r for r in csv.DictReader(open(rd / "blocks.csv")) if r["blockNumber"] == str(b) and cond(r)]
out = ["## 実行ログの識別子の一覧", "", "（字数に含まない。tx は各エポックの `/runs/<runId>/blocks.csv` にある。区間・位置は「ブロック内の順番 / 件数」）", ""]
out.append(f"- 最終成績：`E1`〜`E60`（55 体中 6 位・平均得点 53.01）。最高 `E54`（T 81.5・2 位）、最低 `E3`（T 43.85）。")
out.append(f"- oi の超過損益が 1,000 ドル以上の 16 本：{E(EVENT)}")
out.append(f"- oi の超過損益が ±300 ドル未満の 40 本：{E(QUIET)}")
out.append(f"- そのほか（4 本）：{E(OTHER)}")
sig = {s: e["sigma"] for s, e in ep.items()}; od = sorted(ep, key=lambda s: sig[s])
out.append(f"- 荒れの小さい 30 本（各エポックの標準偏差 σ が小さい順に半分）：{E(sorted(od[:30]))}")
out.append(f"- 荒れの大きい 30 本：{E(sorted(od[30:]))}")
out.append(f"- 図 3 の 6 本：{E([28, 16, 24, 10, 47, 35])}。評価区間の 6 区間：`E28 / block 3051–3063`・`E24 / block 2965–2977`・`E10 / block 3084–3096`・`E16 / block 3019–3031`・`E47 / block 3065–3077`・`E35 / block 3042–3054`")
fl = "、".join(f"`E{x[0]} / block {x[1]}`（{x[2]}/{x[3]}{'' if x[4] else '・revert'}）" for x in f7["first"])
out.append(f"- 1 回目のブロックの 100 gwei 以上の売買（31 件、成功 28）：{fl}")
fo = "、".join(f"`E{x[0]} / block {x[1]}`（{x[2]}/{x[3]}{'' if x[4] else '・revert'}）" for x in f7["follow"])
out.append(f"- 続くブロックの 100 gwei 以上の売買（29 件、成功 6）：{fo}")
out.append("- 代表的な取引：")
for s, b, label in [(28, 3057, "79 件中 0・1 番目、300.14 gwei"), (16, 3026, "86 件中 0・1 番目"), (10, 3085, "78 件中 0・1 番目"), (4, 3013, "109 件中 0 番目")]:
    for r in hashes(s, b, lambda r: r["ownerId"] == "oi" and r["role"] == "agent" and int(r["priorityFeeWei"]) >= 100e9 and r["status"] == "success" and r["method"] not in ("approve", "liquidationCall")):
        out.append(f"  - `E{s} / tx {r['hash']}`（block {b}・{r['txIndex']} 番目・{r['method'] or '(direct)'}・{label}）")
for r in hashes(28, 3057, lambda r: r["ownerId"] == "ActiveTK"):
    out.append(f"  - 同じブロックの 1 位：`E28 / tx {r['hash']}`（ActiveTK・block 3057・{r['txIndex']} 番目・{int(r['priorityFeeWei'])/1e9:.1f} gwei・{'成功' if r['status'] == 'success' else 'revert'}）")
for r in hashes(28, 3059, lambda r: r["ownerId"] == "oi" and r["role"] == "agent" and r["status"] != "success"):
    out.append(f"  - 続くブロックの revert：`E28 / tx {r['hash']}`（block 3059・{r['txIndex']} 番目・300.14 gwei）")
out.append("- 資金づくり（Aave の supply・borrow、4 本）：")
fund = []
for s in (10, 16, 24, 30):
    rd = raw / pathlib.Path(ep[s]["runDir"]).name
    for r in csv.DictReader(open(rd / "blocks.csv")):
        if r["ownerId"] == "oi" and r["method"] in ("supply", "borrow"): fund.append(f"`E{s} / tx {r['hash']}`（block {r['blockNumber']}・{r['method']}）")
out.append("  - " + "、".join(fund))
lw = C.defaultdict(list)
for (s, b) in sorted({(x[0], x[1]) for x in f7["liq_win"]}):
    rd = raw / pathlib.Path(ep[s]["runDir"]).name
    for r in csv.DictReader(open(rd / "blocks.csv")):
        if r["blockNumber"] == str(b) and r["status"] == "success" and r["method"] in ("liquidationCall", "batchLiquidateTroves", "liquidateTroves", "liquidate"):
            lw[(s, b)].append(f"{'Aave' if r['method'] == 'liquidationCall' else 'Liquity'}：{r['ownerId']} {int(r['priorityFeeWei'])/1e9:.1f}")
lo = sorted({(s, b) for s, b, t, st_ in f7["liq_oi"]})
out.append("- 清算で oi が加わった 13 ブロック（Aave 13 枠・Liquity 9 枠の計 22 枠。成功した清算の仕組み・参加者・入札 gwei）：" + "、".join(f"`E{s} / block {b}`（{'・'.join(lw.get((s, b), ['成功なし']))}）" for s, b in lo))
for r in hashes(4, 3013, lambda r: r["ownerId"] == "oi" and r["method"] == "liquidationCall"):
    out.append(f"  - oi の清算の例：`E4 / tx {r['hash']}`（{r['txIndex']} 番目・{int(r['priorityFeeWei'])/1e9:.2f} gwei・revert）")
cap = [s for s in sorted(ep) if any(r[0] == s for r in f7["first"] + f7["follow"]) ]
out.append("- 入札の上限 300.14 gwei が出たエポック（18 本）：" + E([4, 8, 10, 13, 16, 22, 24, 27, 28, 29, 30, 32, 35, 37, 40, 46, 47, 50]))
for r in hashes(54, 2947, lambda r: r["ownerId"] == "oi" and r["status"] == "success" and r["txIndex"] == "17"):
    out.append(f"- 新しいプールの掃除（最高の回）：`E54 / block 2941–2953`、`E54 / tx {r['hash']}`（block 2947）")
# 12/11 に運営から開示を受けた判断ログと推論記録（集計は ../2026-12-11-decision-logs の rev.py・classify.py・inf.py）
out.append("- 判断ログと推論記録（運営が開示）：改訂の見送り 360 回（各エポック 6 回）。最初 `E1 / block 2874`、最後 `E60 / block 3196`。続くブロックの高い入札を含む revert を見送った判断 `E8 / block 3102`（その前の区間 `E8 / block 3042–3102`）。推論記録は seq 1〜360（すべて status 200）")
print("\n".join(out))
