import json, sys, collections as C, pathlib
raw = pathlib.Path(sys.argv[1])
per = C.Counter(); stkeys = C.Counter(); samples = []; resumed = []
for f in sorted((raw / "decision").glob("E*.jsonl")):
    ep = f.stem
    for line in open(f, encoding="utf-8"):
        if not line.strip(): continue
        o = json.loads(line)
        r = o.get("reason")
        if not isinstance(r, str): continue
        if r.startswith("revision"):
            per[(ep, r)] += 1
            st = o.get("state")
            if isinstance(st, dict): stkeys[tuple(sorted(st.keys()))] += 1
            if r == "revision declined" and len(samples) < 4 and ep in ("E01", "E28", "E54", "E60"):
                samples.append((ep, o.get("round"), json.dumps(st, ensure_ascii=False)[:700]))
            if r.startswith("revision_resum") and len(resumed) < 2:
                resumed.append((ep, json.dumps(o, ensure_ascii=False)[:500]))
eps = sorted({e for e, _ in per})
print("epochs with revision lines:", len(eps))
print("declined per epoch:", sorted(C.Counter(per[(e, "revision declined")] for e in eps).items()))
print("all revision reasons:", C.Counter(r for (_, r) in per.elements()))
print("state key sets:", stkeys.most_common(5))
for s in samples: print("\n--", s[0], "round", s[1], "\n", s[2])
for s in resumed: print("\n== resumed", s[0], s[1])
