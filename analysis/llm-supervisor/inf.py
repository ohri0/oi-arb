import json, sys, pathlib, collections as C, statistics as S, datetime as dt
raw = pathlib.Path(sys.argv[1])
rows = [json.loads(l) for l in open(raw / "inference.jsonl", encoding="utf-8") if l.strip()]
man = [l.rstrip("\n").split("\t") for l in open(raw / "manifest.tsv", encoding="utf-8")][1:]
starts = sorted((dt.datetime.fromisoformat(m[2].replace("Z", "+00:00")), m[0]) for m in man if m[2] != "-")
def epoch_of(ts):
    t = dt.datetime.fromisoformat(ts.replace("Z", "+00:00")); e = None
    for s, name in starts:
        if s <= t: e = name
    return e
dur = [r["durationMs"] for r in rows]
q = lambda xs, p: sorted(xs)[min(len(xs) - 1, int(p * len(xs)))]
print("calls", len(rows), "status", dict(C.Counter(r["status"] for r in rows)))
print("duration ms: min", min(dur), "median", S.median(dur), "mean", round(S.mean(dur)), "p90", q(dur, .9), "max", max(dur), " over 60s:", sum(d > 60000 for d in dur), " over 5min:", sum(d > 300000 for d in dur))
u = [r["response"].get("usage", {}) for r in rows]
for k in ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]:
    xs = [x.get(k, 0) or 0 for x in u]
    print(f"{k}: total {sum(xs):,} min {min(xs):,} median {S.median(xs):,} max {max(xs):,}")
print("thinking tokens total:", sum((x.get("output_tokens_details") or {}).get("thinking_tokens", 0) or 0 for x in u))
print("stop_reason:", dict(C.Counter(r["response"].get("stop_reason") for r in rows)))
print("max_tokens in request:", dict(C.Counter(r["request"].get("max_tokens") for r in rows)))
print("request keys:", dict(C.Counter(tuple(sorted(r["request"].keys())) for r in rows)))
per = C.Counter(epoch_of(r["ts"]) for r in rows)
print("calls per epoch:", dict(C.Counter(per.values())), "epochs:", len(per))
keys = C.Counter(); exe = C.Counter(); bad = 0
for r in rows:
    txt = "".join(c.get("text", "") for c in r["response"].get("content", []) if c.get("type") == "text")
    try:
        j = json.loads(txt); keys[tuple(sorted(j.keys()))] += 1; exe[repr(j.get("executorTs"))[:20]] += 1
    except Exception:
        bad += 1
print("answer JSON key sets:", dict(keys), "unparsable:", bad)
print("executorTs values:", dict(exe))
byday = C.Counter(r["ts"][:10] for r in rows)
print("calls per UTC day:", dict(sorted(byday.items())))
json.dump({"calls": len(rows), "dur": dur, "in": [x.get("input_tokens", 0) for x in u], "out": [x.get("output_tokens", 0) for x in u], "ts": [r["ts"] for r in rows]}, open(sys.argv[2], "w"))
