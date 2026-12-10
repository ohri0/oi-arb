"""Test 13 (LLM revisions on): per scenario T/rank, revisions, decide latency, end state, tips, LLM prompt size.
usage: python3 final13.py <matrixDir> [agentId]"""
import csv, json, sys, statistics, collections
from datetime import datetime
mdir = sys.argv[1]; aid = sys.argv[2] if len(sys.argv) > 2 else "oi-arb"
M = json.load(open(f"{mdir}/matrix.json"))
ts = lambda s: datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000
allLat = []; tot = collections.Counter(); prompts = []; outs = []
for sc in M["scenarios"]:
    run = sc["runDir"]; key = f"{sc['regime'].split('/')[-1].replace('.yaml','')}#{sc['seed']}"
    ps = {a["id"]: a["pnlUsdc"] for a in sc["agents"]}
    mu = statistics.mean(ps.values()); sd = statistics.pstdev(ps.values())
    T = 50 + 10 * (ps[aid] - mu) / sd if sd else 50
    rank = sorted(ps, key=ps.get, reverse=True).index(aid) + 1
    # block head time = environment round_timing ts per block
    head = {}
    for l in open(f"{run}/events.jsonl"):
        j = json.loads(l)
        if j.get("type") == "round_timing": head[int(j["blockNumber"])] = ts(j["ts"])
    reasons = collections.Counter(); firstTs = {}; tipBids = 0; tipSkips = 0; lastHedge = None; flash = 0
    revs = []
    for l in open(f"{run}/agents/{aid}.jsonl"):
        j = json.loads(l); r = j.get("reason", "")
        if "round" in j and ("action" in j or r not in ("gmx hedge", "pair contract", "tip bid", "account valuation coverage")):
            rd = int(j["round"]); firstTs.setdefault(rd, ts(j["ts"]))
        if j.get("event") == "submitted":
            rd = int(j["blockSeen"]); firstTs.setdefault(rd, ts(j["ts"]))
            if j.get("actionType") == "rawTx": flash += 1
        if r.startswith("decide timeout") or r.startswith("decide error"): reasons[r[:14]] += 1
        if "revision" in r or "revert" in r.lower() or "rewrite" in r: revs.append((j.get("round"), r, j.get("state") or j.get("signals")))
        if r == "tip bid":
            if "skip" in j["state"]["tip"]: tipSkips += 1
            else: tipBids += 1
        if r == "gmx hedge": lastHedge = j["state"]["hedge"]
    lat = [firstTs[b] - head[b] for b in firstTs if b in head and firstTs[b] >= head[b]]
    allLat += lat
    llm = [json.loads(l) for l in open(f"{run}/agents/{aid}.llm.jsonl")]
    for c in llm:
        prompts.append(len(c["system"]) + len(c["context"])); outs.append(len(c["raw"]))
    applied = [c for c in llm if '"executorTs":null' not in c["raw"].replace(" ", "") and '"revertTo"' not in c["raw"]]
    openHedge = {b: (h["perp"], h["tokens"], h["collateral"]) for b, h in (lastHedge or {}).items() if h["perp"] or h["tokens"] or h["collateral"]}
    summ = json.load(open(f"{run}/summary.json"))
    unp = summ["valueSeries"]["unpricedHoldings"]
    a = [x for x in summ["agents"] if x["id"] == aid][0]
    print(f"{key:20s} P {ps[aid]:7.0f} T {T:5.1f} rank {rank}/5 | llm {len(llm)} nonNull {len(applied)} revLines {collections.Counter(r for _, r, _ in revs)} | "
          f"lat med {statistics.median(lat):.0f} max {max(lat):.0f} ms | to/err {dict(reasons)} | openHedge {openHedge} unpriced {len(unp)} rawTx {flash} | tips bid {tipBids} skip {tipSkips} | tx {a['includedTxCount']} rv {a['revertCount']}")
    tot["T"] += T; tot["n"] += 1; tot["llm"] += len(llm); tot["nonNull"] += len(applied)
print(f"mean T {tot['T']/tot['n']:.1f}; llm calls {tot['llm']}, non-null answers {tot['nonNull']}")
print(f"latency (block head -> first decision record) n={len(allLat)} median {statistics.median(allLat):.0f} p99 {sorted(allLat)[int(len(allLat)*0.99)]:.0f} max {max(allLat):.0f} ms")
print(f"prompt chars median {statistics.median(prompts):.0f} max {max(prompts)}; output chars median {statistics.median(outs):.0f} max {max(outs)}")
