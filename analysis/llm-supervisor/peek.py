import json, sys, collections as C, pathlib
raw = pathlib.Path(sys.argv[1])
kinds = C.Counter(); keys = C.Counter(); reasons = C.Counter()
for f in sorted((raw / "decision").glob("E*.jsonl")):
    for line in open(f, encoding="utf-8"):
        line = line.strip()
        if not line: continue
        o = json.loads(line)
        k = o.get("kind", "-") + ":" + str(o.get("event", "-"))
        kinds[k] += 1
        keys[tuple(sorted(o.keys()))] += 1
        r = o.get("reason")
        if isinstance(r, str):
            reasons[r.split(":")[0][:40]] += 1
print("line kinds:", kinds.most_common(20))
print("key sets:"); [print("  ", n, ks) for ks, n in keys.most_common(12)]
print("reason heads:"); [print("  ", n, r) for r, n in reasons.most_common(40)]
