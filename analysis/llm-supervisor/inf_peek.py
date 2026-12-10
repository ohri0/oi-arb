import json, sys, pathlib, collections as C
p = pathlib.Path(sys.argv[1])
rows = [json.loads(l) for l in open(p, encoding="utf-8") if l.strip()]
print("calls:", len(rows))
o = rows[0]
for k, v in o.items():
    s = v if isinstance(v, (int, float)) or v is None else (json.dumps(v, ensure_ascii=False) if not isinstance(v, str) else v)
    s = str(s)
    print(f"  {k}: ({type(v).__name__}, len {len(s)}) {s[:160]!r}")
print("status:", C.Counter(r.get("status") for r in rows))
print("model:", C.Counter(r.get("model") for r in rows), "provider:", C.Counter(r.get("provider") for r in rows), "path:", C.Counter(r.get("path") for r in rows))
resp = rows[0]["response"]
print("response type:", type(resp).__name__)
txt = resp if isinstance(resp, str) else json.dumps(resp)
print("response head:", txt[:600])
print("response tail:", txt[-600:])
