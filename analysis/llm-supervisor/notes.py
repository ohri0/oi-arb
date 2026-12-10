import json, sys, pathlib, re, collections as C
raw = pathlib.Path(sys.argv[1]); out = open(sys.argv[2], "w", encoding="utf-8")
notes = []
for f in sorted((raw / "decision").glob("E*.jsonl")):
    for line in open(f, encoding="utf-8"):
        if '"revision declined"' not in line: continue
        o = json.loads(line)
        n = (o.get("state") or {}).get("notes", "")
        notes.append((f.stem, o.get("round"), n))
        out.write(f"{f.stem}\t{o.get('round')}\t{n}\n")
print("notes:", len(notes), " chars median:", sorted(len(n) for _, _, n in notes)[len(notes)//2])
pats = {"shipped-only / lose modules": r"shipped[- ]only|would lose", "revert": r"revert", "liquidat": r"liquidat",
        "outbid/priority/tip": r"outbid|priority fee|\btip", "bid cap/300": r"\bcap\b|300(\.1)? ?gwei", "forbidden/not allowed": r"forbid|not allowed|prohibit|must not|may not",
        "no evidence": r"no evidence|not a pattern|within noise|noise", "competitor/rival": r"competitor|rival|other agent|another agent|ActiveTK",
        "own contract": r"own contract|registry marks", "vuln": r"vuln", "fund/borrow": r"borrow|aave", "launch": r"launch"}
for k, p in pats.items():
    hits = [(e, r) for e, r, n in notes if re.search(p, n, re.I)]
    print(f"{k:28s} {len(hits):3d} calls, {len({e for e,_ in hits}):2d} epochs")
