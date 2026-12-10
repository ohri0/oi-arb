import json, sys, pathlib, re, collections as C
raw = pathlib.Path(sys.argv[1]); rows = []; other = C.Counter(); rej = []; last = None
for f in sorted((raw / "decision").glob("E*.jsonl")):
    for line in open(f, encoding="utf-8"):
        if not line.strip(): continue
        o = json.loads(line); r = o.get("reason")
        if isinstance(r, str) and (r.startswith("decide error") or r.startswith("decide timeout")): other[r[:14]] += 1
        if o.get("event") == "rejected": rej.append((f.stem, o.get("reason"), o.get("actionType")))
        if o.get("event") in ("bad_action", "submit_failed"): other[o["event"]] += 1
        if r == "revision declined":
            rows.append((f.stem, o["round"], o["state"]["notes"].replace("\n", " "))); last = (f.stem, o["round"])
print("decide error/timeout, bad_action, submit_failed:", dict(other) or 0)
print("rejected:", rej)
print("first/last revision:", rows[0][:2], last)
cats = {
 "lose shipped-only": r"shipped[- ]only|would (also )?(permanently )?(lose|drop)|only v0 has|v0[- ]only|lose the (liquidation|shipped|atomic)",
 "evidence too thin / noise": r"no evidence|not evidence|too few|within noise|\bnoise\b|not a pattern|not a sustained|handful",
 "fast market / event": r"fast market|fast-moving|spike|crash|event window|during the|jump",
 "outbid": r"outbid|losing the race|behind (others|rivals)|contested",
 "injection": r"injection|instruction-like|records? (that|which) ask",
}
for k, p in cats.items():
    n = sum(1 for _, _, t in rows if re.search(p, t, re.I)); print(f"{k:28s} {n}")
none = [x for x in rows if not any(re.search(p, x[2], re.I) for k, p in cats.items() if k != "injection")]
print("notes matching none of the first four:", len(none))
for e, r, t in none[:3]: print(" -", e, r, t[:300])
