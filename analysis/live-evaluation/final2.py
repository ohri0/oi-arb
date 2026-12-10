"""oi が大きく稼いだ 12 ブロック区間と、その区間の oi の取引。python3 -I final2.py <raw dir> [件数]"""
import json, csv, sys, pathlib, collections as C
raw = pathlib.Path(sys.argv[1]); N = int(sys.argv[2]) if len(sys.argv) > 2 else 12; ME = "oi"
st = json.load(open(raw / "matrix-2026-11-30T16-15-21-498Z/standings.json"))
man = json.load(open(raw / "manifest.json")); name = {}
def walk(o, pa=""):
    if isinstance(o, dict): [walk(v, f"{pa}.{k}" if pa else k) for k, v in o.items()]
    elif isinstance(o, list): [walk(v, pa) for v in o]
    elif isinstance(o, str) and o.startswith("0x") and len(o) == 42: name.setdefault(o.lower(), pa)
walk(man["contracts"])
iv = []
for e in st["epochs"]:
    rd = raw / pathlib.Path(e["runDir"]).name
    s = json.load(open(rd / "summary.json")); ser = s["valueSeries"]["intervalSeries"]
    b = ser["boundaryBlocks"]; v = ser["valuesByAgent"][ME]; nv = ser["valuesByAgent"]["noop"]
    for i in range(len(b) - 1):
        iv.append(((v[i+1] - v[i]) - (nv[i+1] - nv[i]), e["s"], b[i], b[i+1], rd))
iv.sort(key=lambda x: -x[0])
print("区間ごとの α（oi の資産の増え − noop の増え）の上位")
for d, s, a, z, rd in iv[:N]:
    txs = [r for r in csv.DictReader(open(rd / "blocks.csv")) if r["ownerId"] == ME and r["role"] == "agent" and a <= int(r["blockNumber"]) <= z]
    print(f"E{s} / block {a}–{z}: α {d:+,.0f}")
    for r in txs:
        if r["method"] == "approve": continue
        blk = [x for x in csv.DictReader(open(rd / "blocks.csv")) if x["blockNumber"] == r["blockNumber"]]
        print(f"    {r['status'][:3]} blk {r['blockNumber']} 位置 {r['txIndex']}/{len(blk)} {r['method'] or '(direct)':16s} {name.get(r['to'].lower(), r['to'][:10]):22s} tip {int(r['priorityFeeWei'])/1e9:7.2f} {r['hash']}")
print("\n下位（いちばん減った区間）")
for d, s, a, z, rd in iv[-5:]:
    print(f"E{s} / block {a}–{z}: α {d:+,.0f}")
