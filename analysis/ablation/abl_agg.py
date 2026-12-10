"""最小構成の試験の集計。python3 -I abl_agg.py <repo>
各版の oi-arb の T・P（noop との差ではなく、その場の P）・順位を場面ごとに並べる。
P は standings の T から戻す：P = mu + (T - 50) / 10 * sigma。
"""
import json, re, sys, pathlib

repo = pathlib.Path(sys.argv[1])
prog = (repo / "local-test/abl-progress.txt").read_text()
mats = {m.group(1): m.group(2) for m in re.finditer(r"end\s+(v\d) \(exit \d+\) runs/(matrix-\S+)", prog)}
OLD_V0 = "matrix-2026-11-28T16-59-03-077Z"
ORDER = ["calm", "cex-drift", "informed-flow", "whale", "lending-incident", "crash",
         "depeg", "vuln", "spike", "depeg-persist", "cdp-incident", "launch"]
NAMES = {"v0": "1129 そのまま", "v1": "最小構成", "v2": "資金づくりなし", "v3": "事件なし", "v4": "入札なし"}


def load(matrix):
    st = json.loads((repo / "runs" / matrix / "standings.json").read_text())
    out = {}
    for e in st["epochs"]:
        t = e["tByAgent"].get("oi-arb")
        if t is None:
            continue
        p = e["mu"] + (t - 50) / 10 * e["sigma"]
        rank = 1 + sum(1 for a, v in e["tByAgent"].items() if a != "oi-arb" and v > t)
        best_other = max((v, a) for a, v in e["tByAgent"].items() if a != "oi-arb")
        out[e["regime"]] = dict(T=t, P=p, rank=rank, other=best_other)
    return out


res = {}
for v in ["v0", "v1", "v2", "v3", "v4"]:
    r = {}
    if v == "v0":
        r.update(load(OLD_V0))
    if v in mats:
        r.update(load(mats[v]))
    res[v] = r

vs = [v for v in res if res[v]]
print("| 場面 | " + " | ".join(NAMES[v] for v in vs) + " |")
print("|---|" + "---:|" * len(vs))
for g in ORDER:
    cells = []
    for v in vs:
        x = res[v].get(g)
        cells.append(f"{x['T']:.1f}（{x['rank']}位, {x['P']:+,.0f}）" if x else "—")
    print(f"| {g} | " + " | ".join(cells) + " |")
print()
full = res["v0"]
for v in vs:
    common = [g for g in ORDER if g in res[v] and g in full]
    if not common:
        continue
    mt = sum(res[v][g]["T"] for g in common) / len(common)
    sp = sum(res[v][g]["P"] for g in common)
    fp = sum(full[g]["P"] for g in common)
    wins = sum(1 for g in common if res[v][g]["rank"] == 1)
    print(f"{NAMES[v]}: {len(common)} 場面, 平均 T {mt:.2f}, P 合計 {sp:+,.0f}（1129 の {sp / fp * 100 if fp else float('nan'):.0f}%）, 1 位 {wins}")
