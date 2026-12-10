"""最小構成の試験・seed を足した集計。python3 -I abl_agg_m.py <repo>
seed 319 は Mac の matrix（abl_agg.py と同じ読み方）、seed 320/321 は Modal の runs-modal/abl-m-<版>/lines.txt から読む。
lines.txt の 1 行：  s=1 <regime>#<seed>: noop=…  <agent>=<P>(T <T>) …
"""
import json, re, sys, pathlib, statistics as st

repo = pathlib.Path(sys.argv[1])
VS = sys.argv[2].split(",") if len(sys.argv) > 2 else ["v0", "v1", "v2", "v3", "v4"]
NAMES = {"v0": "1129", "v1": "最小構成", "v2": "資金づくりなし", "v3": "事件なし", "v4": "入札なし"}
ORDER = ["calm", "cex-drift", "informed-flow", "whale", "lending-incident", "crash",
         "depeg", "vuln", "spike", "depeg-persist", "cdp-incident", "launch"]

res = {v: {} for v in VS}  # res[v][(regime, seed)] = (T, P, rank)

# Mac の matrix（seed 319 は abl-progress.txt、320/321 は abl-m2-progress.txt。seed は epoch の値を使う）
mats = {v: (["matrix-2026-11-28T16-59-03-077Z"] if v == "v0" else []) for v in VS}
for pf in ["abl-progress.txt", "abl-m2-progress.txt"]:
    f = repo / "local-test" / pf
    if f.exists():
        for m in re.finditer(r"end\s+(v\d)(?:-\d+)? \(exit 0\) runs/(matrix-\S+)", f.read_text()):
            if m.group(1) in mats: mats[m.group(1)].append(m.group(2))
for v in VS:
    for m in mats[v]:
        for e in json.loads((repo / "runs" / m / "standings.json").read_text())["epochs"]:
            t = e["tByAgent"].get("oi-arb")
            if t is None:
                continue
            rank = 1 + sum(1 for a, x in e["tByAgent"].items() if a != "oi-arb" and x > t)
            res[v][(e["regime"], e["seed"])] = (t, e["mu"] + (t - 50) / 10 * e["sigma"], rank)

# seed 320/321（Modal）
pat = re.compile(r"([\w.-]+)=(-?[\d.]+)\(T (-?[\d.]+)\)")
for v in VS:
    f = repo / "runs-modal" / f"abl-m-{v}" / "lines.txt"
    if not f.exists():
        continue
    for line in f.read_text().splitlines():
        h = re.match(r"\s*s=1 ([\w-]+)#(\d+):", line)
        if not h or "FAILED" in line:
            continue
        ag = {a: (float(t), float(p)) for a, p, t in pat.findall(line)}
        if "oi-arb" not in ag:
            continue
        t, p = ag["oi-arb"]
        rank = 1 + sum(1 for a, (x, _) in ag.items() if a != "oi-arb" and x > t)
        res[v][(h.group(1), int(h.group(2)))] = (t, p, rank)

keys = sorted(set.intersection(*(set(res[v]) for v in VS)), key=lambda k: (ORDER.index(k[0]), k[1]))
print(f"5 版そろった場面：{len(keys)} 本（seed {sorted({k[1] for k in keys})}）\n")
print("| 場面 | " + " | ".join(NAMES[v] for v in VS) + " |")
print("|---|" + "---:|" * len(VS))
for g in ORDER:
    ks = [k for k in keys if k[0] == g]
    if not ks:
        continue
    cells = [f"{st.mean(res[v][k][0] for k in ks):.1f}（{sum(res[v][k][1] for k in ks) / len(ks):+,.0f}）" for v in VS]
    print(f"| {g} | " + " | ".join(cells) + " |")
print()
fp = sum(res["v0"][k][1] for k in keys)
for v in VS:
    ts = [res[v][k][0] for k in keys]
    sp = sum(res[v][k][1] for k in keys)
    wins = sum(1 for k in keys if res[v][k][2] == 1)
    # seed ごとの 1129 比（ばらつきを見る）
    per = []
    for s in sorted({k[1] for k in keys}):
        ks = [k for k in keys if k[1] == s]
        a, b = sum(res[v][k][1] for k in ks), sum(res["v0"][k][1] for k in ks)
        per.append(f"{s}:{a / b * 100:.0f}%" if b else f"{s}:-")
    print(f"{NAMES[v]}: 平均 T {st.mean(ts):.2f}, P 合計 {sp:+,.0f}（1129 の {sp / fp * 100:.0f}%、seed 別 {' '.join(per)}）, 1 位 {wins}/{len(keys)}")
