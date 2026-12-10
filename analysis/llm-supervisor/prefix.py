import json, sys, pathlib, re, random, os
raw = pathlib.Path(sys.argv[1])
rows = [json.loads(l) for l in open(raw / "inference.jsonl", encoding="utf-8") if l.strip()]
def flat(req):
    s = req["system"] if isinstance(req["system"], str) else json.dumps(req["system"], ensure_ascii=False)
    m = req["messages"]
    parts = []
    for x in m:
        c = x["content"]
        parts.append(c if isinstance(c, str) else "".join(b.get("text", "") for b in c if isinstance(b, dict)))
    return s, parts
sys0, p0 = flat(rows[0]["request"])
print("system identical across calls:", all(flat(r["request"])[0] == sys0 for r in rows), "system chars:", len(sys0))
print("messages per call:", sorted({len(r["request"]["messages"]) for r in rows}))
texts = [flat(r["request"])[0] + "\n".join(flat(r["request"])[1]) for r in rows]
pre = os.path.commonprefix(texts)
print("common prefix chars:", len(pre), " median total chars:", sorted(len(t) for t in texts)[180], " share:", round(len(pre) / sorted(len(t) for t in texts)[180], 3))
print("prefix ends with:", repr(pre[-200:]))
# sanity check of the 'lose shipped-only' regex
pat = r"shipped[- ]only|would (also )?(permanently )?(lose|drop)|only v0 has|v0[- ]only|lose the (liquidation|shipped|atomic)"
notes = []
for f in sorted((raw / "decision").glob("E*.jsonl")):
    for line in open(f, encoding="utf-8"):
        if '"revision declined"' in line:
            o = json.loads(line); notes.append((f.stem, o["round"], o["state"]["notes"].replace("\n", " ")))
hits = [x for x in notes if re.search(pat, x[2], re.I)]
random.seed(1)
for e, r, t in random.sample(hits, 5):
    m = re.search(pat, t, re.I); print(f"- {e}/{r}: …{t[max(0, m.start()-90):m.end()+110]}…")
