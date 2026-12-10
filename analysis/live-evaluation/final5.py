"""「もしも」の計算と、清算・上位の解剖。python3 -I final5.py <raw dir>"""
import json, csv, sys, pathlib, statistics as S, collections as C
raw = pathlib.Path(sys.argv[1]); ME = "oi"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json"))
noop = {int(k): v for k, v in st["benchmarks"][0]["pnlByEpoch"].items()}
ep = {e["s"]: e for e in st["epochs"]}
AG = {a["id"]: {x["s"]: x for x in a["epochs"]} for a in st["agents"]}
R = {r["s"]: r for r in json.load(open(raw.parent / "final1.json"))}
EVENT = {s for s, r in R.items() if r["alpha"] >= 1000}; QUIET = {s for s, r in R.items() if abs(r["alpha"]) < 300}
save_follow = C.Counter(); save_liq = C.Counter(); save_follow_ok_tip = 0
liq_tip = C.Counter(); tipsby = C.defaultdict(C.Counter); txs = C.defaultdict(C.Counter); rev = C.defaultdict(C.Counter)
for s, e in ep.items():
    rd = raw / pathlib.Path(e["runDir"]).name
    eth = json.load(open(rd / "summary.json"))["finalFairPriceUsdcPerWeth"]
    hi_blocks = []; rows = list(csv.DictReader(open(rd / "blocks.csv")))
    for r in rows:
        if r["role"] != "agent": continue
        o = r["ownerId"]; c = int(r["gasUsed"] or 0) * int(r["priorityFeeWei"] or 0) / 1e18 * eth
        tipsby[o][s] += c; txs[o][s] += 1
        if r["status"] != "success": rev[o][s] += 1
        if r["method"] in ("liquidationCall", "batchLiquidateTroves", "liquidateTroves"): liq_tip[o] += c
        if o == ME and int(r["priorityFeeWei"]) >= 100e9 and r["method"] not in ("approve", "liquidationCall", "batchLiquidateTroves"):
            hi_blocks.append(int(r["blockNumber"]))
    hb = sorted(set(hi_blocks))
    for r in rows:
        if r["ownerId"] != ME or r["role"] != "agent": continue
        c = int(r["gasUsed"] or 0) * int(r["priorityFeeWei"] or 0) / 1e18 * eth
        if r["method"] in ("liquidationCall", "batchLiquidateTroves") and r["status"] != "success": save_liq[s] += c
        if int(r["priorityFeeWei"]) >= 100e9 and r["method"] not in ("approve", "liquidationCall", "batchLiquidateTroves"):
            b = int(r["blockNumber"])
            if any(b - 3 <= x < b for x in hb):
                if r["status"] != "success": save_follow[s] += c
                else: save_follow_ok_tip += c
def score(agent, extra):
    num = den = 0
    for s, e in ep.items():
        t = AG[agent][s]["t"] + (10 * extra.get(s, 0) / e["sigma"] if agent == ME else 0)
        num += t * e["w"]; den += e["w"]
    return num / den
base = {a: score(a, {}) for a in AG}
def rank(sc): return 1 + sum(1 for a, v in base.items() if a != ME and v > sc)
print(f"いまの oi：{base[ME]:.2f}（{rank(base[ME])} 位）。2〜5 位：", sorted(((round(v, 2), a) for a, v in base.items()), reverse=True)[1:6])
for name, sv in [("続くブロックの高い入札をやめる（revert 分のチップが浮く）", save_follow),
                 ("負けた清算を出さない", save_liq),
                 ("両方", C.Counter(save_follow) + C.Counter(save_liq))]:
    sc = score(ME, sv); print(f"もしも {name}：+{sum(sv.values()):,.0f} ドル → {sc:.2f}（{rank(sc)} 位）")
print(f"  （続くブロックで成功した高い入札のチップ {save_follow_ok_tip:,.0f} ドル。この分のもうけは失う可能性がある）")
# 清算の勝者の損得
print("清算に払ったチップ 上位：", [(k, round(v)) for k, v in liq_tip.most_common(6)])
def alpha(a, ss): return sum(AG[a][s]["pnl"] - noop[s] for s in ss)
allS = set(ep)
for a in ["ActiveTK", "GopalTalaviya", "Zastava", "heicho", "Tomato", ME, "biborabo", "J", "Doraking"]:
    n = sum(txs[a].values()); rv = sum(rev[a].values()); tp = sum(tipsby[a].values())
    print(f"{a:14s} 最終 {base[a]:.2f} α {alpha(a, allS):+9,.0f}（静か40本 {alpha(a, QUIET):+9,.0f}・事件16本 {alpha(a, EVENT):+9,.0f}・残り {alpha(a, allS - QUIET - EVENT):+8,.0f}） tx {n:6d} revert {rv/n*100:4.1f}% チップ {tp:8,.0f} α/tx {alpha(a, allS)/n:7.1f}")
json.dump(dict(save_follow=save_follow, save_liq=save_liq), open(raw.parent / "final5.json", "w"))
