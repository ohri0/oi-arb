"""高い入札（100 gwei 以上）の oi の取引：ブロックの何番目に入ったか、前にいたのは誰か。python3 -I final3.py <raw dir>"""
import json, csv, sys, pathlib, statistics as S, collections as C
raw = pathlib.Path(sys.argv[1]); ME = "oi"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json"))
L = []; ahead = C.Counter(); ahead_tip = C.defaultdict(list); gaslim = []
for e in st["epochs"]:
    rd = raw / pathlib.Path(e["runDir"]).name
    byb = C.defaultdict(list)
    for r in csv.DictReader(open(rd / "blocks.csv")): byb[r["blockNumber"]].append(r)
    for b, rs in byb.items():
        rs.sort(key=lambda r: int(r["txIndex"]))
        for r in rs:
            if r["ownerId"] != ME or r["role"] != "agent": continue
            tip = int(r["priorityFeeWei"]) / 1e9
            if tip < 100: continue
            i = int(r["txIndex"]); L.append((e["s"], b, i, len(rs), r["status"] == "success", tip, r["method"] or "(direct)", sum(int(x["gasUsed"] or 0) for x in rs)))
            for x in rs[:i]:
                if x["ownerId"] != ME: ahead[x["ownerId"]] += 1; ahead_tip[x["ownerId"]].append(int(x["priorityFeeWei"]) / 1e9)
print(f"100 gwei 以上の oi の取引：{len(L)} 件、成功 {sum(x[4] for x in L)}")
print(f"  位置 0〜1：{sum(1 for x in L if x[2] <= 1)} 件（成功 {sum(1 for x in L if x[2] <= 1 and x[4])}）、位置 2 以降：{sum(1 for x in L if x[2] > 1)} 件（成功 {sum(1 for x in L if x[2] > 1 and x[4])}）")
print(f"  ブロックの取引数 中央 {S.median(x[3] for x in L)}、ブロックのガス 中央 {S.median(x[7] for x in L)/1e6:.1f}M / 最大 {max(x[7] for x in L)/1e6:.1f}M")
print("  方法ごと（件数・成功）：", {m: (sum(1 for x in L if x[6] == m), sum(1 for x in L if x[6] == m and x[4])) for m in sorted({x[6] for x in L})})
print("  oi より前にいた相手（件数・入札の中央 gwei）：", [(k, v, round(S.median(ahead_tip[k]), 1)) for k, v in ahead.most_common(8)])
