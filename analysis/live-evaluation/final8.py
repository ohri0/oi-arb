"""公式の P（エポックごと）で oi と ActiveTK を比べる。清算の枠ごとの順位と、失敗した清算に払われたチップ。python3 -I final8.py <raw dir>"""
import json, csv, sys, pathlib, statistics as S, collections as C
raw = pathlib.Path(sys.argv[1]); ME = "oi"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json"))
ep = {e["s"]: e for e in st["epochs"]}
noop = {int(k): v for k, v in st["benchmarks"][0]["pnlByEpoch"].items()}
P = {a["id"]: {x["s"]: x["pnl"] for x in a["epochs"]} for a in st["agents"]}
R = {r["s"]: r for r in json.load(open(raw.parent / "final1.json"))}
EVENT = sorted(s for s, r in R.items() if r["alpha"] >= 1000); QUIET = sorted(s for s, r in R.items() if abs(r["alpha"]) < 300)
OTHER = sorted(set(ep) - set(EVENT) - set(QUIET))
LIQ = ("liquidationCall", "batchLiquidateTroves", "liquidateTroves")
tips = C.defaultdict(C.Counter); ntx = C.defaultdict(C.Counter); liq_fail_tip = 0; liq_rank = []
for s, e in ep.items():
    rd = raw / pathlib.Path(e["runDir"]).name
    eth = json.load(open(rd / "summary.json"))["finalFairPriceUsdcPerWeth"]
    byb = C.defaultdict(list)
    for r in csv.DictReader(open(rd / "blocks.csv")):
        if r["role"] != "agent": continue
        c = int(r["gasUsed"] or 0) * int(r["priorityFeeWei"] or 0) / 1e18 * eth
        tips[r["ownerId"]][s] += c; ntx[r["ownerId"]][s] += 1
        if r["method"] in LIQ:
            byb[r["blockNumber"]].append(r)
            if r["status"] != "success": liq_fail_tip += c
    for b, rs in byb.items():
        if not any(r["ownerId"] == ME for r in rs): continue
        for proto in ("aave", "liquity"):
            grp = [r for r in rs if (r["method"] == "liquidationCall") == (proto == "aave")]
            mine = [r for r in grp if r["ownerId"] == ME]
            if not mine: continue
            best = max(int(r["priorityFeeWei"]) for r in mine)
            bidders = {}
            for r in grp: bidders[r["ownerId"]] = max(bidders.get(r["ownerId"], 0), int(r["priorityFeeWei"]))
            rank = 1 + sum(1 for o, t in bidders.items() if o != ME and t > best)
            wins = [(r["ownerId"], round(int(r["priorityFeeWei"]) / 1e9, 1)) for r in grp if r["status"] == "success"]
            liq_rank.append((s, int(b), proto, round(best / 1e9, 1), rank, len(bidders), wins))
def a(agent, ss): return sum(P[agent][s] - noop[s] for s in ss)
def t(agent, ss): return sum(tips[agent][s] for s in ss)
def n(agent, ss): return sum(ntx[agent][s] for s in ss)
print("== 公式の P で：oi が最も稼いだ 6 本")
six = [28, 16, 24, 10, 47, 35]
for s in six:
    print(f"E{s}: oi {P[ME][s]-noop[s]:+8,.0f}（tx {ntx[ME][s]}・チップ {tips[ME][s]:,.0f}）  ActiveTK {P['ActiveTK'][s]-noop[s]:+8,.0f}（tx {ntx['ActiveTK'][s]}・チップ {tips['ActiveTK'][s]:,.0f}）  T oi {[x['t'] for x in next(q for q in st['agents'] if q['id']==ME)['epochs'] if x['s']==s][0]:.1f}")
print(f"6 本の合計：oi {a(ME, six):+,.0f}（チップ {t(ME, six):,.0f}）ActiveTK {a('ActiveTK', six):+,.0f}（チップ {t('ActiveTK', six):,.0f}）倍率 {a('ActiveTK', six)/a(ME, six):.2f}")
for nm, ss in [("事件 16 本", EVENT), ("静か 40 本", QUIET), ("残り 4 本", OTHER), ("全 60 本", sorted(ep))]:
    print(f"{nm}: oi {a(ME, ss):+,.0f}（tx {n(ME, ss)}・チップ {t(ME, ss):,.0f}）  ActiveTK {a('ActiveTK', ss):+,.0f}（tx {n('ActiveTK', ss)}・チップ {t('ActiveTK', ss):,.0f}）")
print("事件 16 本:", EVENT); print("静か 40 本:", QUIET); print("残り:", OTHER)
print("== 清算")
print(f"失敗した清算に払われたチップ（場全体）{liq_fail_tip:,.0f} ドル")
for x in liq_rank: print(" ", f"E{x[0]} / block {x[1]} {x[2]}: oi {x[3]} gwei、{x[5]} 体中 {x[4]} 番目の入札。成功: {x[6]}")
ar = [x[4] for x in liq_rank]
print("oi の入札の順番 中央", S.median(ar), "範囲", min(ar), max(ar), " 入札した体数 中央", S.median(x[5] for x in liq_rank))
aw = [w[1] for x in liq_rank if x[2] == 'aave' for w in x[6]]; lw = [w[1] for x in liq_rank if x[2] == 'liquity' for w in x[6]]
ao = [x[3] for x in liq_rank if x[2] == 'aave']; lo = [x[3] for x in liq_rank if x[2] == 'liquity']
print(f"Aave：勝った入札 {min(aw)}〜{max(aw)}、oi {min(ao)}〜{max(ao)} ／ Liquity：勝った入札 {min(lw) if lw else '-'}〜{max(lw) if lw else '-'}、oi {min(lo)}〜{max(lo)}")
