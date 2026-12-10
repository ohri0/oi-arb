"""レポートの裏づけの追加集計。python3 -I final7.py <raw dir> > final7.txt
1 清算の勝者と入札額 / 2 続くブロックで revert した高い入札の前にいた相手 / 3 最初のブロック・続くブロックの一覧
4 ActiveTK と oi の区間ごとの α の符号 / 5 毎ブロック型の取り分 / 6 LLM が入札の値を変えた形跡（定数の連続性）"""
import json, csv, sys, pathlib, statistics as S, collections as C
raw = pathlib.Path(sys.argv[1]); ME = "oi"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json"))
ep = {e["s"]: e for e in st["epochs"]}
noop = {int(k): v for k, v in st["benchmarks"][0]["pnlByEpoch"].items()}
LIQ = ("liquidationCall", "batchLiquidateTroves", "liquidateTroves", "liquidate")
liq_win = []; liq_oi = []; liq_all = 0
follow = []; first = []
txper = C.defaultdict(list)
tipvals = C.defaultdict(C.Counter); hedge_tip = C.Counter(); oi_methods_by_day = C.defaultdict(C.Counter)
ivals = C.defaultdict(list)
sched = {x["s"]: x["startsAt"][:10] for x in json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/matrix.json"))["schedule"]}
for s, e in sorted(ep.items()):
    rd = raw / pathlib.Path(e["runDir"]).name
    rows = list(csv.DictReader(open(rd / "blocks.csv")))
    byb = C.defaultdict(list)
    cnt = C.Counter()
    for r in rows:
        byb[r["blockNumber"]].append(r)
        if r["role"] == "agent": cnt[r["ownerId"]] += 1
    for a, n in cnt.items(): txper[a].append(n)
    for b in byb.values(): b.sort(key=lambda r: int(r["txIndex"]))
    hb = sorted({int(r["blockNumber"]) for r in rows if r["ownerId"] == ME and r["role"] == "agent" and int(r["priorityFeeWei"]) >= 100e9 and r["method"] not in ("approve",) + LIQ})
    for r in rows:
        if r["role"] != "agent": continue
        if r["method"] in LIQ:
            liq_all += 1
            if r["status"] == "success": liq_win.append((s, int(r["blockNumber"]), r["ownerId"], int(r["priorityFeeWei"]) / 1e9))
            if r["ownerId"] == ME: liq_oi.append((s, int(r["blockNumber"]), int(r["priorityFeeWei"]) / 1e9, r["status"]))
        if r["ownerId"] != ME: continue
        tip = int(r["priorityFeeWei"]) / 1e9
        tipvals[s][round(tip, 2)] += 1
        if r["method"] == "multicall" and abs(tip - 0.10) < 0.005: hedge_tip[s] += 1
        oi_methods_by_day[sched[s]][r["method"] or "(direct)"] += 1
        if tip >= 100 and r["method"] not in ("approve",) + LIQ:
            b = int(r["blockNumber"]); isfirst = not any(b - 3 <= x < b for x in hb)
            blk = byb[r["blockNumber"]]; i = int(r["txIndex"])
            ahead = [x for x in blk if int(x["txIndex"]) < i and x["ownerId"] != ME and x["role"] == "agent"]
            mx = max(ahead, key=lambda x: int(x["priorityFeeWei"])) if ahead else None
            rec = (s, b, i, len(blk), r["status"] == "success", round(tip, 2), r["hash"], (mx["ownerId"], int(mx["priorityFeeWei"]) / 1e9) if mx else None)
            (first if isfirst else follow).append(rec)
    sm = json.load(open(rd / "summary.json")); ser = sm["valueSeries"]["intervalSeries"]; vb = ser["valuesByAgent"]
    for a in ("ActiveTK", ME, "GopalTalaviya", "Tomato"):
        for i in range(len(ser["boundaryBlocks"]) - 1):
            ivals[a].append((vb[a][i+1] - vb[a][i]) - (vb["noop"][i+1] - vb["noop"][i]))
print("== 1 清算")
print(f"出された清算 {liq_all} 件、成功 {len(liq_win)} 件。成功の入札 gwei 中央 {S.median(x[3] for x in liq_win):.1f}（{min(x[3] for x in liq_win):.1f}〜{max(x[3] for x in liq_win):.1f}）")
print("  成功の一覧:", [(f"E{s}", b, o, round(t, 1)) for s, b, o, t in liq_win])
print(f"  oi の清算 {len(liq_oi)} 件、入札 {min(x[2] for x in liq_oi):.1f}〜{max(x[2] for x in liq_oi):.1f} gwei、成功 {sum(1 for x in liq_oi if x[3]=='success')}")
print("  oi が出した回:", sorted({f'E{s}' for s, *_ in liq_oi}, key=lambda x: int(x[1:])))
# 同じブロックで oi が負けた清算の勝者
win_by = {(s, b): (o, t) for s, b, o, t in liq_win}
same = [(f"E{s}", b, t, win_by.get((s, b))) for s, b, t, st_ in liq_oi if (s, b) in win_by]
print("  oi と同じブロックでの成功:", same[:20])
print("== 2 続くブロックの高い入札")
fr = [x for x in follow if not x[4]]
print(f"続くブロック {len(follow)} 件（成功 {sum(x[4] for x in follow)}）、revert {len(fr)} 件。revert の位置 中央 {S.median(x[2] for x in fr)}")
ah = [x[7][1] for x in fr if x[7]]
print(f"  revert したとき前にいた最高の入札 gwei 中央 {S.median(ah):.1f}（{min(ah):.1f}〜{max(ah):.1f}）、oi より高かった割合 {sum(1 for x in fr if x[7] and x[7][1] > x[5]) }/{len(fr)}")
print("  前にいた最高の相手:", C.Counter(x[7][0] for x in fr if x[7]).most_common(8))
print("== 3 一覧")
print("最初のブロック:", [(f"E{s}", b, f"{i}/{n}", "ok" if ok else "rev") for s, b, i, n, ok, tip, h, m in first])
print("続くブロック:", [(f"E{s}", b, f"{i}/{n}", "ok" if ok else "rev") for s, b, i, n, ok, tip, h, m in follow])
print("最初のブロックの位置 0〜1:", sum(1 for x in first if x[2] <= 1), "/", len(first))
print("== 4 区間の符号")
for a, v in ivals.items():
    pos = sum(1 for x in v if x > 50); neg = sum(1 for x in v if x < -50); tot = sum(v)
    top = sorted(v, reverse=True); share = sum(top[:int(len(v) * 0.05)]) / tot if tot else 0
    print(f"{a:14s} 区間 {len(v)}：+50 超 {pos}、−50 未満 {neg}、負の合計 {sum(x for x in v if x < 0):+,.0f}、合計 {tot:+,.0f}、上位 5% 区間の取り分 {share*100:.0f}%")
print("== 5 毎ブロック型の取り分")
alpha = {a["id"]: sum(x["pnl"] - noop[x["s"]] for x in a["epochs"]) for a in st["agents"]}
med = {a: S.median(v) for a, v in txper.items()}
pb = [a for a, m in med.items() if m >= 300]
print("1 エポック中央 300 件以上:", [(a, med[a], round(alpha[a])) for a in pb])
print(f"その α 合計 {sum(alpha[a] for a in pb):+,.0f} / 全体 {sum(alpha.values()):+,.0f} = {sum(alpha[a] for a in pb)/sum(alpha.values())*100:.0f}%")
pos_total = sum(v for v in alpha.values() if v > 0)
print(f"プラスの α だけの合計 {pos_total:+,.0f}、毎ブロック型の割合 {sum(alpha[a] for a in pb)/pos_total*100:.0f}%")
print("== 6 定数の連続性（oi）")
has300 = [s for s in sorted(ep) if any(abs(k - 300.14) < 0.01 for k in tipvals[s])]
print("300.14 gwei が出たエポック:", has300)
print("保険（multicall 0.10 gwei）が出なかったエポック:", [s for s in sorted(ep) if hedge_tip[s] == 0])
other_caps = sorted({k for s in ep for k in tipvals[s] if k > 300.2})
print("300.14 より高い入札:", other_caps)
for d, c in sorted(oi_methods_by_day.items()): print(d, dict(c.most_common(8)))
json.dump(dict(first=first, follow=follow, liq_win=liq_win, liq_oi=liq_oi), open(raw.parent / "final7.json", "w"))
