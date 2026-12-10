"""採点の性質（静かな回は 1 点が安い）と、大きな区間での ActiveTK と oi。python3 -I final6.py <raw dir>"""
import json, csv, sys, pathlib, statistics as S, collections as C
raw = pathlib.Path(sys.argv[1]); ME = "oi"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json"))
noop = {int(k): v for k, v in st["benchmarks"][0]["pnlByEpoch"].items()}
ep = {e["s"]: e for e in st["epochs"]}
AG = {a["id"]: {x["s"]: x for x in a["epochs"]} for a in st["agents"]}
R = {r["s"]: r for r in json.load(open(raw.parent / "final1.json"))}
EVENT = sorted(s for s, r in R.items() if r["alpha"] >= 1000); QUIET = sorted(s for s, r in R.items() if abs(r["alpha"]) < 300)
sq = [ep[s]["sigma"] for s in QUIET]; se = [ep[s]["sigma"] for s in EVENT]
print(f"標準偏差 σ の中央：静か {S.median(sq):,.0f} ドル（1 点 = {S.median(sq)/10:,.0f} ドル）、事件 {S.median(se):,.0f} ドル（1 点 = {S.median(se)/10:,.0f} ドル）")
def score(agent, extra):
    num = den = 0
    for s, e in ep.items():
        t = AG[agent][s]["t"] + (10 * extra.get(s, 0) / e["sigma"] if agent == ME else 0)
        num += t * e["w"]; den += e["w"]
    return num / den
base = {a: score(a, {}) for a in AG}
def rank(sc): return 1 + sum(1 for a, v in base.items() if a != ME and v > sc)
for per in (100, 200, 400, 800):
    sc = score(ME, {s: per for s in QUIET}); print(f"もしも 静かな 40 本で 1 本 +{per} ドルずつ多く稼げたら：{sc:.2f}（{rank(sc)} 位）")
for per in (2000, 5000):
    sc = score(ME, {s: per for s in EVENT}); print(f"もしも 事件の 16 本で 1 本 +{per} ドルずつ多く稼げたら：{sc:.2f}（{rank(sc)} 位）")
# 各者の T の稼ぎ方：静か/事件での平均 T
for a in ["ActiveTK", "GopalTalaviya", "Zastava", "heicho", "Tomato", ME]:
    print(f"{a:14s} 平均 T 静か {S.mean(AG[a][s]['t'] for s in QUIET):5.1f} 事件 {S.mean(AG[a][s]['t'] for s in EVENT):5.1f}")
# 大きな区間：oi と ActiveTK・GopalTalaviya
for s, a0, a1 in [(28, 3051, 3063), (24, 2965, 2977), (10, 3084, 3096), (16, 3019, 3031), (47, 3065, 3077), (35, 3042, 3054)]:
    rd = raw / pathlib.Path(ep[s]["runDir"]).name; sm = json.load(open(rd / "summary.json")); ser = sm["valueSeries"]["intervalSeries"]
    b = ser["boundaryBlocks"]; i = b.index(a0); eth = sm["finalFairPriceUsdcPerWeth"]
    d = lambda ag: (ser["valuesByAgent"][ag][i+1] - ser["valuesByAgent"][ag][i]) - (ser["valuesByAgent"]["noop"][i+1] - ser["valuesByAgent"]["noop"][i])
    rows = [r for r in csv.DictReader(open(rd / "blocks.csv")) if a0 <= int(r["blockNumber"]) <= a1 and r["role"] == "agent"]
    def info(ag):
        rs = [r for r in rows if r["ownerId"] == ag]
        return len(rs), sum(int(r["gasUsed"] or 0) * int(r["priorityFeeWei"] or 0) / 1e18 * eth for r in rs)
    top = sorted(((d(ag), ag) for ag in ser["valuesByAgent"] if ag != "noop"), reverse=True)[:4]
    print(f"E{s} / block {a0}–{a1}: 上位 " + ", ".join(f"{ag} {v:+,.0f}（tx {info(ag)[0]}・チップ {info(ag)[1]:,.0f}）" for v, ag in top))
