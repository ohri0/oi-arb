"""順位に届く最小の追加額（荒れの小さい 30 本・大きい 30 本に同じ額を足す）、1 回目のブロックで oi が出した入札。python3 -I final10.py <raw dir>"""
import json, csv, sys, pathlib, math, statistics as S, collections as C
raw = pathlib.Path(sys.argv[1]); ME = "oi"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json"))
ep = {e["s"]: e for e in st["epochs"]}
P = {a["id"]: {x["s"]: x["pnl"] for x in a["epochs"]} for a in st["agents"]}
W = {s: e["w"] for s, e in ep.items()}
sig = {s: e["sigma"] for s, e in ep.items()}
order = sorted(ep, key=lambda s: sig[s]); LOW = order[:30]; HIGH = order[30:]
def score_rank(extra):
    tot = C.Counter(); den = 0
    for s in ep:
        ps = {a: P[a][s] + (extra.get(s, 0) if a == ME else 0) for a in P}
        mu = sum(ps.values()) / len(ps); sd = math.sqrt(sum((v - mu) ** 2 for v in ps.values()) / len(ps))
        for a, v in ps.items(): tot[a] += (50 + 10 * (v - mu) / sd) * W[s]
        den += W[s]
    sc = {a: v / den for a, v in tot.items()}
    return sc[ME], 1 + sum(1 for a, v in sc.items() if a != ME and v > sc[ME])
def minimal(ss, target):
    lo, hi = 0.0, 20000.0
    for _ in range(40):
        mid = (lo + hi) / 2
        if score_rank({s: mid for s in ss})[1] <= target: hi = mid
        else: lo = mid
    return hi
out = {}
for target in (5, 4, 3, 2):
    a = minimal(LOW, target); b = minimal(HIGH, target)
    out[target] = (a, b)
    print(f"{target} 位に届く最小：荒れの小さい 30 本 1 本 +{a:,.0f}（計 +{a*30:,.0f}）／大きい 30 本 1 本 +{b:,.0f}（計 +{b*30:,.0f}）比 {b/a:.2f}")
print("荒れの小さい 30 本 +800:", score_rank({s: 800 for s in LOW}))
json.dump({str(k): v for k, v in out.items()}, open(raw.parent / "final10.json", "w"))
# 1 回目のブロックで oi が出した最高の入札と相手の最高
f7 = json.load(open(raw.parent / "final7.json"))
fb = sorted({(x[0], x[1]) for x in f7["first"]})
rows = []
for s, b in fb:
    rd = raw / pathlib.Path(ep[s]["runDir"]).name
    rs = [r for r in csv.DictReader(open(rd / "blocks.csv")) if r["blockNumber"] == str(b)]
    mine = max(int(r["priorityFeeWei"]) for r in rs if r["ownerId"] == ME) / 1e9
    other = max(int(r["priorityFeeWei"]) for r in rs if r["ownerId"] != ME) / 1e9
    rows.append((s, b, round(mine, 1), round(other, 2)))
under = [r for r in rows if r[3] < 100]
print("1 回目のブロック", len(rows), " 相手の最高 最低", min(r[3] for r in rows), " 中央", S.median(r[3] for r in rows))
print("相手の最高が 100 未満の", len(under), "個での oi の入札:", sorted(r[2] for r in under), " うち 300 台", sum(1 for r in under if r[2] >= 300))
print([f"E{r[0]}/{r[1]} oi {r[2]} 相手 {r[3]}" for r in under])
# E54 は荒れの小さい側か
print("E54 の σ", round(sig[54]), "荒れの小さい側" if 54 in LOW else "大きい側", " 中央の境", round((sig[order[29]] + sig[order[30]]) / 2))
