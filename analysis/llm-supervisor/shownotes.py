import json, sys, pathlib, re
raw = pathlib.Path(sys.argv[1]); rows = []
for f in sorted((raw / "decision").glob("E*.jsonl")):
    for line in open(f, encoding="utf-8"):
        if '"revision declined"' in line:
            o = json.loads(line); rows.append((f.stem, o.get("round"), (o.get("state") or {}).get("notes", "").replace("\n", " ")))
def show(title, pat, k, w=520, skip=0):
    hits = [r for r in rows if re.search(pat, r[2], re.I)]
    print(f"\n##### {title}: {len(hits)}")
    for e, rd, n in hits[skip:skip + k]:
        m = re.search(pat, n, re.I); s = max(0, m.start() - 220)
        print(f"- {e} r{rd}: …{n[s:s+w]}…")
args = sys.argv[2:]
show(args[0], args[1], int(args[2]), skip=int(args[3]) if len(args) > 3 else 0)
