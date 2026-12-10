"""本番 60 エポックの oi のまとめ。python3 -I final1.py <raw dir> > final1.txt
エポックごと：T・順位・P・α（noop との差）・取引数・失敗・チップ（ドル）・仕組みごとの成功数。"""
import json, csv, sys, pathlib, statistics as S, collections as C
raw = pathlib.Path(sys.argv[1]); ME = "oi"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json"))
man = json.load(open(raw / "manifest.json")); name = {}
def walk(o, pa=""):
    if isinstance(o, dict): [walk(v, f"{pa}.{k}" if pa else k) for k, v in o.items()]
    elif isinstance(o, list): [walk(v, pa) for v in o]
    elif isinstance(o, str) and o.startswith("0x") and len(o) == 42: name.setdefault(o.lower(), pa)
walk(man["contracts"])
noop = {int(k): v for k, v in st["benchmarks"][0]["pnlByEpoch"].items()}
me = {e["s"]: e for e in next(a for a in st["agents"] if a["id"] == ME)["epochs"]}
allag = st["agents"]
rows_out = []
tot = C.Counter()
for e in st["epochs"]:
    s = e["s"]; rd = raw / pathlib.Path(e["runDir"]).name
    summ = json.load(open(rd / "summary.json")); ag = {x["id"]: x for x in summ["agents"]}
    t = e["tByAgent"]; rank = 1 + sum(1 for k, v in t.items() if v > t[ME])
    eth = summ["finalFairPriceUsdcPerWeth"]
    rows = list(csv.DictReader(open(rd / "blocks.csv")))
    callers = C.defaultdict(set)
    for r in rows:
        if r["role"] == "agent": callers[r["to"].lower()].add(r["ownerId"])
    kinds = C.Counter(); n = C.Counter(); tip = 0; tipfail = 0; liq_all = 0
    for r in rows:
        if r["method"] in ("liquidationCall", "batchLiquidateTroves", "liquidateTroves", "liquidate") and r["status"] == "success": liq_all += 1
        if r["ownerId"] != ME or r["role"] != "agent": continue
        ok = r["status"] == "success"; n["ok" if ok else "fail"] += 1
        c = int(r["gasUsed"] or 0) * int(r["priorityFeeWei"] or 0) / 1e18 * eth; tip += c
        if not ok: tipfail += c
        to = r["to"].lower(); nm = name.get(to)
        if r["method"] == "approve": k = "approve"
        elif r["method"] in ("liquidationCall", "batchLiquidateTroves", "liquidateTroves", "liquidate"): k = "清算"
        elif r["method"] and "redeem" in r["method"].lower(): k = "償還"
        elif nm and nm.startswith("gmx"): k = "GMX"
        elif nm: k = "単発swap"
        elif callers[to] == {ME}: k = "自前契約"
        else: k = "共有の新契約"
        kinds[(k, ok)] += 1
    alpha = me[s]["pnl"] - noop[s]
    rows_out.append(dict(s=s, T=t[ME], rank=rank, P=me[s]["pnl"], alpha=alpha, ok=n["ok"], fail=n["fail"], tip=tip, tipfail=tipfail, liq_all=liq_all,
                         kinds={f"{k}{'' if ok else '×'}": v for (k, ok), v in sorted(kinds.items())}, top=max(t, key=t.get)))
for r in rows_out:
    print(f"E{r['s']:<2} T {r['T']:5.1f} 順位 {r['rank']:2d} α {r['alpha']:+8.0f} tx {r['ok']:3d}/{r['fail']:3d}× tip ${r['tip']:5.0f}(失敗${r['tipfail']:4.0f}) 清算成功(全体){r['liq_all']} 首位 {r['top']:14s} {r['kinds']}")
# 日ごと
print()
sched = {x["s"]: x["startsAt"][:10] for x in json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/matrix.json"))["schedule"]}
byday = C.defaultdict(list)
for r in rows_out: byday[sched[r["s"]]].append(r)
for d, rs in sorted(byday.items()):
    # その日終わりの順位（加重平均）
    last = max(r["s"] for r in rs)
    sc = {}
    for a in allag:
        ep = [x for x in a["epochs"] if x["s"] <= last]
        sc[a["id"]] = sum(x["t"] * x["w"] for x in ep) / sum(x["w"] for x in ep)
    rk = 1 + sum(1 for v in sc.values() if v > sc[ME])
    print(f"{d} E{min(r['s'] for r in rs)}–E{last}: 日の平均 T {S.mean(r['T'] for r in rs):.2f}, α 合計 {sum(r['alpha'] for r in rs):+,.0f}, その日終わりの順位 {rk}（{sc[ME]:.2f}）")
print()
print(f"合計：α {sum(r['alpha'] for r in rows_out):+,.0f}、成功 {sum(r['ok'] for r in rows_out)}、失敗 {sum(r['fail'] for r in rows_out)}、チップ ${sum(r['tip'] for r in rows_out):,.0f}（失敗分 ${sum(r['tipfail'] for r in rows_out):,.0f}）")
print("T の分布：", sorted(round(r['T'],1) for r in rows_out))
top = sorted(rows_out, key=lambda r: -r['alpha'])[:8]
print("α 上位：", [(f"E{r['s']}", round(r['alpha']), round(r['T'],1), r['rank']) for r in top])
print("1 位のエポック：", [f"E{r['s']}" for r in rows_out if r['rank'] == 1], " 3 位以内：", sum(1 for r in rows_out if r['rank'] <= 3))
json.dump(rows_out, open(raw.parent / "final1.json", "w"), ensure_ascii=False, indent=1)
