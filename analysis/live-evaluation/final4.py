"""場全体の入札・チップと、oi の高い入札が「最初のブロック」か「続き」か。python3 -I final4.py <raw dir>"""
import json, csv, sys, pathlib, statistics as S, collections as C
raw = pathlib.Path(sys.argv[1]); ME = "oi"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json"))
tipby = C.Counter(); first = C.Counter(); liq = C.Counter(); liqw = C.Counter(); pnl = C.Counter()
for a in st["agents"]:
    pnl[a["id"]] = sum(e["pnl"] for e in a["epochs"])
noop = sum(st["benchmarks"][0]["pnlByEpoch"].values())
for e in st["epochs"]:
    rd = raw / pathlib.Path(e["runDir"]).name
    eth = json.load(open(rd / "summary.json"))["finalFairPriceUsdcPerWeth"]
    hi = []
    for r in csv.DictReader(open(rd / "blocks.csv")):
        if r["role"] != "agent": continue
        tipby[r["ownerId"]] += int(r["gasUsed"] or 0) * int(r["priorityFeeWei"] or 0) / 1e18 * eth
        if r["method"] in ("liquidationCall", "batchLiquidateTroves", "liquidateTroves"):
            liq[r["ownerId"]] += 1
            if r["status"] == "success": liqw[r["ownerId"]] += 1
        if r["ownerId"] == ME and int(r["priorityFeeWei"]) >= 100e9 and r["method"] not in ("approve", "liquidationCall", "batchLiquidateTroves"):
            hi.append((int(r["blockNumber"]), r["status"] == "success"))
    blocks = sorted({b for b, _ in hi})
    for b, ok in hi:
        isfirst = not any(b - 3 <= x < b for x in blocks)
        first[(isfirst, ok)] += 1
tot = sum(tipby.values())
print(f"場全体のチップ {tot:,.0f} ドル。上位：", [(k, round(v)) for k, v in tipby.most_common(6)])
alpha = {k: v - noop for k, v in pnl.items()}
print(f"全参加者の α 合計 {sum(alpha.values()):+,.0f}（noop 除く 55 体）。チップ / (α 合計 + チップ) = {tot / (sum(alpha.values()) + tot) * 100:.0f}%")
print("oi の 100 gwei 以上の売買：最初のブロック 成功/失敗", first[(True, True)], first[(True, False)], "／ 続きのブロック", first[(False, True)], first[(False, False)])
print("清算：出した数 上位", liq.most_common(8), " 取れた数", liqw.most_common(8), " 合計取れた", sum(liqw.values()))
print("oi α", round(alpha["oi"]), " 順位（α）", 1 + sum(1 for v in alpha.values() if v > alpha["oi"]))
