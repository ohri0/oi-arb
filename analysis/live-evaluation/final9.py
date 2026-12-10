"""レビューの指摘の確かめ。python3 -I final9.py <raw dir>
a 清算（liquidate も含む） / b 正確な採点し直しでの「もしも」 / c 上位との点差の分解（荒れの小さい・大きい）
d 最初のブロックでの相手の最高入札 / e oi の自前契約の呼び出し / f noop の T / h P と超過損益 / l プラスの参加者の取り分"""
import json, csv, sys, pathlib, statistics as S, collections as C, math
raw = pathlib.Path(sys.argv[1]); ME = "oi"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json"))
ep = {e["s"]: e for e in st["epochs"]}
noop = {int(k): v for k, v in st["benchmarks"][0]["pnlByEpoch"].items()}
P = {a["id"]: {x["s"]: x["pnl"] for x in a["epochs"]} for a in st["agents"]}
W = {s: e["w"] for s, e in ep.items()}
sig = {s: e["sigma"] for s, e in ep.items()}
order = sorted(ep, key=lambda s: sig[s]); LOW = set(order[:30]); HIGH = set(order[30:])
LIQM = ("liquidationCall", "batchLiquidateTroves", "liquidateTroves", "liquidate")
SWAPM = ("swap", "exactInputSingle", "exchange")
# --- 採点の再現
def scores(extra):
    tot = C.Counter(); den = 0
    for s in ep:
        ps = {a: P[a][s] + (extra.get(s, 0) if a == ME else 0) for a in P}
        mu = sum(ps.values()) / len(ps); sd = math.sqrt(sum((v - mu) ** 2 for v in ps.values()) / len(ps))
        for a, v in ps.items(): tot[a] += (50 + 10 * (v - mu) / sd) * W[s]
        den += W[s]
    return {a: v / den for a, v in tot.items()}
base = scores({})
print("== b 正確な採点し直し（全員の平均と標準偏差を計算し直す）")
print("再現：oi", round(base[ME], 4), " 公式", [a["score"] for a in st["agents"] if a["id"] == ME][0])
def rank(sc, me_sc): return 1 + sum(1 for a, v in sc.items() if a != ME and v > me_sc)
f5 = json.load(open(raw.parent / "final5.json"))
waste = C.Counter({int(k): v for k, v in f5["save_follow"].items()}) + C.Counter({int(k): v for k, v in f5["save_liq"].items()})
R = {r["s"]: r for r in json.load(open(raw.parent / "final1.json"))}
allrev = {s: R[s]["tipfail"] for s in R}
cases = [("失敗した高い入札と清算をやめる", dict(waste)), ("revert のチップを全部なくす", allrev)]
for per in (200, 400): cases.append((f"荒れの小さい 30 本で +{per}", {s: per for s in LOW}))
for per in (1000, 2000): cases.append((f"荒れの大きい 30 本で +{per}", {s: per for s in HIGH}))
for name, ex in cases:
    sc = scores(ex); print(f"  {name}（計 +{sum(ex.values()):,.0f}）：{sc[ME]:.2f}（{rank(sc, sc[ME])} 位）")
print("== c 上位 5 体との点差の分解（重みつき）")
den = sum(W.values())
T = {a["id"]: {x["s"]: x["t"] for x in a["epochs"]} for a in st["agents"]}
for a in ["ActiveTK", "GopalTalaviya", "Zastava", "heicho", "Tomato"]:
    g = lambda ss: sum((T[a][s] - T[ME][s]) * W[s] for s in ss) / den
    print(f"  {a:14s} 差 {g(ep):+6.2f} = 荒れの小さい 30 本 {g(LOW):+6.2f} ＋ 大きい 30 本 {g(HIGH):+6.2f}（小さい側の割合 {g(LOW)/g(ep)*100:.0f}%）")
txper = C.defaultdict(list)
print("== a 清算 / d 最初のブロック / e 自前契約")
liq_n = liq_ok = 0; swap_n = swap_rev = 0; slots = []; first_rival = []
own_calls = C.Counter()
f7 = json.load(open(raw.parent / "final7.json"))
firstblocks = sorted({(x[0], x[1]) for x in f7["first"]})
for s, e in sorted(ep.items()):
    rd = raw / pathlib.Path(e["runDir"]).name
    rows = [r for r in csv.DictReader(open(rd / "blocks.csv")) if r["role"] == "agent"]
    callers = C.defaultdict(set)
    for r in rows: callers[r["to"].lower()].add(r["ownerId"])
    byb = C.defaultdict(list)
    cnt = C.Counter()
    for r in rows:
        byb[r["blockNumber"]].append(r); cnt[r["ownerId"]] += 1
        if r["method"] in LIQM:
            liq_n += 1; liq_ok += r["status"] == "success"
        if r["method"] in SWAPM:
            swap_n += 1; swap_rev += r["status"] != "success"
        if r["ownerId"] == ME and callers[r["to"].lower()] == {ME}:
            own_calls[(r["method"] or "(direct)", r["status"])] += 1
    for a, n in cnt.items(): txper[a].append(n)
    for b, rs in byb.items():
        lq = [r for r in rs if r["method"] in LIQM]
        if not any(r["ownerId"] == ME for r in lq): continue
        for proto in ("aave", "liquity"):
            grp = [r for r in lq if (r["method"] == "liquidationCall") == (proto == "aave")]
            mine = [r for r in grp if r["ownerId"] == ME]
            if not mine: continue
            best = max(int(r["priorityFeeWei"]) for r in mine)
            bid = {}
            for r in grp: bid[r["ownerId"]] = max(bid.get(r["ownerId"], 0), int(r["priorityFeeWei"]))
            rk = 1 + sum(1 for o, t in bid.items() if o != ME and t > best)
            wins = [(r["ownerId"], round(int(r["priorityFeeWei"]) / 1e9, 1), r["method"]) for r in grp if r["status"] == "success"]
            slots.append((s, int(b), proto, round(best / 1e9, 1), rk, len(bid), wins))
    for (fs, fb) in firstblocks:
        if fs != s: continue
        others = [int(r["priorityFeeWei"]) / 1e9 for r in byb[str(fb)] if r["ownerId"] != ME]
        first_rival.append((s, fb, max(others) if others else 0))
print(f"  清算：出された {liq_n} 件、成功 {liq_ok} 件（revert {100-liq_ok/liq_n*100:.1f}%）。DEX の売買（swap・exactInputSingle・exchange）の revert {swap_rev/swap_n*100:.1f}%（{swap_rev}/{swap_n}）")
for proto in ("aave", "liquity"):
    ss = [x for x in slots if x[2] == proto]
    wt = [w[1] for x in ss for w in x[6]]
    print(f"  {proto}: 枠 {len(ss)}、競った体数 {min(x[5] for x in ss)}〜{max(x[5] for x in ss)}、勝った入札 {min(wt)}〜{max(wt)}、oi {min(x[3] for x in ss)}〜{max(x[3] for x in ss)}、順番 {min(x[4] for x in ss)}〜{max(x[4] for x in ss)}、2 件以上成功した枠 {sum(1 for x in ss if len(x[6]) >= 2)}")
allr = [x[4] for x in slots]; print(f"  全 {len(slots)} 枠：順番 中央 {S.median(allr)}（{min(allr)}〜{max(allr)}）、競った体数 {min(x[5] for x in slots)}〜{max(x[5] for x in slots)}、2 件以上成功 {sum(1 for x in slots if len(x[6]) >= 2)}")
for x in slots: print("   ", f"E{x[0]} / block {x[1]} {x[2]} oi {x[3]} 順番 {x[4]}/{x[5]} 成功 {x[6]}")
fr = [x[2] for x in first_rival]
print(f"  最初のブロック {len(first_rival)} 個：相手の最高入札 中央 {S.median(fr):.1f}（{min(fr):.1f}〜{max(fr):.1f}）、24 gwei 以上 {sum(1 for v in fr if v >= 24)}、100 gwei 未満 {sum(1 for v in fr if v < 100)}、300 gwei 以上 {sum(1 for v in fr if v >= 300)}")
print("  oi の自前契約（oi しか呼ばない先）:", dict(own_calls), " 合計", sum(own_calls.values()), " revert", sum(v for (m, st_), v in own_calls.items() if st_ != "success"))
print("== f noop の T（各エポックの平均と標準偏差から）")
Tn = {s: 50 + 10 * (noop[s] - ep[s]["mu"]) / ep[s]["sigma"] for s in ep}
QUIET = [s for s in R if abs(R[s]["alpha"]) < 300]
print(f"  oi のもうけが ±300 未満の 40 本で noop の平均 T {S.mean(Tn[s] for s in QUIET):.2f}（oi {S.mean(T[ME][s] for s in QUIET):.2f}）／荒れの小さい 30 本で noop {S.mean(Tn[s] for s in LOW):.2f}（oi {S.mean(T[ME][s] for s in LOW):.2f}、Tomato {S.mean(T['Tomato'][s] for s in LOW):.2f}、Zastava {S.mean(T['Zastava'][s] for s in LOW):.2f}、J {S.mean(T['J'][s] for s in LOW):.2f}）")
print("== h P と超過損益")
six = [28, 16, 24, 10, 47, 35]
print(f"  E28：P(oi) {P[ME][28]:+,.0f}、P(noop) {noop[28]:+,.0f}、超過 {P[ME][28]-noop[28]:+,.0f}")
for nm, ss in [("6 本", six), ("16 本", [s for s in R if R[s]['alpha'] >= 1000]), ("全 60 本", list(ep))]:
    po = sum(P[ME][s] for s in ss); pa = sum(P['ActiveTK'][s] for s in ss); ao = sum(P[ME][s] - noop[s] for s in ss); aa = sum(P['ActiveTK'][s] - noop[s] for s in ss)
    print(f"  {nm}: P 合計 oi {po:+,.0f}・ActiveTK {pa:+,.0f}（比 {pa/po:.2f}）／超過 oi {ao:+,.0f}・ActiveTK {aa:+,.0f}（比 {aa/ao:.2f}）")
print("== l プラスの参加者の取り分")
al = {a: sum(P[a][s] - noop[s] for s in ep) for a in P}
four = ["ActiveTK", "GopalTalaviya", "Zeetio", "Tomato"]
pos = {a: v for a, v in al.items() if v > 0}; neg = {a: v for a, v in al.items() if v < 0}; zero = [a for a, v in al.items() if v == 0]
print(f"  プラス {len(pos)} 体 合計 {sum(pos.values()):+,.0f}、マイナス {len(neg)} 体 合計 {sum(neg.values()):+,.0f}、ちょうど 0 {len(zero)} 体。4 体 {sum(al[a] for a in four):+,.0f} はプラスの合計の {sum(al[a] for a in four)/sum(pos.values())*100:.1f}%、全体の {sum(al[a] for a in four)/sum(al.values())*100:.1f}%")
print("  heicho・Zastava の 1 エポックの取引 中央:", S.median(txper['heicho']), S.median(txper['Zastava']))
