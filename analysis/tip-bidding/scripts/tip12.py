"""Tip-bidding A/B: per scenario, P and T of one oi-arb in two matrices that differ only in that agent.
Also, per run: tips paid (ETH and USD at ETH_USD), the part above the 0.1 gwei default, the tip on reverted
txs, bundles / half-filled / both reverted, `tip bid` log lines (bid vs skip reasons), and the head-to-head
order (first tx index) against venue-arb and multi-arb in blocks where both landed txs.
usage: python3 tip12.py <matrixOn> <agentOn> <matrixOff> <agentOff>
       python3 tip12.py --one <matrix> <agent>   (one matrix: tips, caps, rivals' tips)
Run from the repo root (runDir paths in matrix.json are relative to it)."""
import csv, json, sys, statistics
from collections import defaultdict, Counter

ETH_USD = 3000.0
DEFAULT = 100_000_000  # 0.1 gwei


def scores(m):
    out = {}
    for sc in m["scenarios"]:
        if not sc.get("agents"):
            continue
        ps = {a["id"]: a["pnlUsdc"] for a in sc["agents"]}
        mu = statistics.mean(ps.values()); sd = statistics.pstdev(ps.values())
        T = {k: 50 + 10 * (v - mu) / sd if sd > 0 else 50 for k, v in ps.items()}
        out[f"{sc['regime'].split('/')[-1].replace('.yaml','')}#{sc['seed']}"] = (sc, ps, T)
    return out


def run_stats(run, aid):
    rows = list(csv.DictReader(open(f"{run}/blocks.csv")))
    st = defaultdict(float)
    first = defaultdict(dict)  # block -> owner -> min txIndex
    rivals = Counter(); rivaltip = defaultdict(float)
    for r in rows:
        if r["role"] != "agent":
            continue
        own = r["ownerId"]; bn = int(r["blockNumber"]); ix = int(r["txIndex"])
        if ix < first[bn].get(own, 1 << 30):
            first[bn][own] = ix
        tip = int(r["priorityFeeWei"] or 0); gas = int(r["gasUsed"] or 0)
        if own == aid:
            eth = tip * gas / 1e18
            st["tipEth"] += eth
            st["extraEth"] += max(0, tip - DEFAULT) * gas / 1e18
            st["tx"] += 1
            if r["status"] != "success":
                st["rv"] += 1; st["rvTipEth"] += eth
            if tip > DEFAULT:
                st["bidTx"] += 1
        else:
            rivaltip[own] = max(rivaltip[own], tip / 1e9)
    for rv in ("venue-arb", "multi-arb"):
        w = l = 0
        for bn, owners in first.items():
            if aid in owners and rv in owners:
                if owners[aid] < owners[rv]: w += 1
                else: l += 1
        st[f"first_{rv}"] = w; st[f"after_{rv}"] = l
    # bundles from the agent's own submissions
    status = {r["hash"]: r["status"] for r in rows}
    byb = defaultdict(list); bids = Counter(); caps = []
    for line in open(f"{run}/agents/{aid}.jsonl"):
        j = json.loads(line)
        if j.get("event") == "submitted" and j.get("bundleId") and j.get("actionType") != "rawTx":
            byb[j["bundleId"]].append(status.get(j["hash"]))
        if j.get("reason") == "tip bid":
            t = j["state"]["tip"]
            bids[t.get("skip", "bid")] += 1
            if "skip" not in t:
                caps.append(t)
    for legs in byb.values():
        st["bundle"] += 1
        if legs.count("success") == 1: st["half"] += 1
        if legs.count("success") == 0: st["bothrv"] += 1
    return st, bids, caps, rivaltip


def ab(mon, aon, moff, aoff):
    A = scores(json.load(open(f"{mon}/matrix.json"))); B = scores(json.load(open(f"{moff}/matrix.json")))
    keys = [k for k in A if k in B]
    print(f"{'scenario':22s}{'P on':>8s}{'P off':>8s}{'dP':>8s}{'T on':>6s}{'T off':>6s}{'dT':>6s} | {'tip$':>6s}{'extra$':>7s}{'rv$':>5s} {'bidtx':>5s} | {'bnd':>4s}{'half':>5s} vs {'bnd':>4s}{'half':>5s} | first-vs-venue on/off  first-vs-multi on/off | bids/skips")
    tot = defaultdict(float); worst = []; dps = []
    for k in keys:
        sa, pa, ta = A[k]; sb, pb, tb = B[k]
        s1, b1, _, _ = run_stats(sa["runDir"], aon); s2, _, _, _ = run_stats(sb["runDir"], aoff)
        dP = pa[aon] - pb[aoff]; dT = ta[aon] - tb[aoff]
        worst.append((dT, k)); dps.append(dP)
        for n, v in (("Pon", pa[aon]), ("Poff", pb[aoff]), ("dP", dP), ("Ton", ta[aon]), ("Toff", tb[aoff]),
                     ("tip", s1["tipEth"] * ETH_USD), ("extra", s1["extraEth"] * ETH_USD), ("rvtip", s1["rvTipEth"] * ETH_USD),
                     ("bidtx", s1["bidTx"]), ("b1", s1["bundle"]), ("h1", s1["half"]), ("b2", s2["bundle"]), ("h2", s2["half"]),
                     ("fv1", s1["first_venue-arb"]), ("av1", s1["after_venue-arb"]), ("fv2", s2["first_venue-arb"]), ("av2", s2["after_venue-arb"]),
                     ("fm1", s1["first_multi-arb"]), ("am1", s1["after_multi-arb"]), ("fm2", s2["first_multi-arb"]), ("am2", s2["after_multi-arb"]),
                     ("extraEth", s1["extraEth"])):
            tot[n] += v
        bs = " ".join(f"{n}:{c}" for n, c in b1.most_common())
        print(f"{k:22s}{pa[aon]:8.0f}{pb[aoff]:8.0f}{dP:8.0f}{ta[aon]:6.1f}{tb[aoff]:6.1f}{dT:6.1f} | {s1['tipEth']*ETH_USD:6.1f}{s1['extraEth']*ETH_USD:7.1f}{s1['rvTipEth']*ETH_USD:5.1f} {s1['bidTx']:5.0f} | {s1['bundle']:4.0f}{s1['half']:5.0f} vs {s2['bundle']:4.0f}{s2['half']:5.0f} | {s1['first_venue-arb']:3.0f}-{s1['after_venue-arb']:<3.0f} {s2['first_venue-arb']:3.0f}-{s2['after_venue-arb']:<3.0f}   {s1['first_multi-arb']:3.0f}-{s1['after_multi-arb']:<3.0f} {s2['first_multi-arb']:3.0f}-{s2['after_multi-arb']:<3.0f} | {bs}")
    n = len(keys)
    print(f"{'TOTAL/mean':22s}{tot['Pon']:8.0f}{tot['Poff']:8.0f}{tot['dP']:8.0f}{tot['Ton']/n:6.1f}{tot['Toff']/n:6.1f}{(tot['Ton']-tot['Toff'])/n:6.1f} | {tot['tip']:6.1f}{tot['extra']:7.1f}{tot['rvtip']:5.1f} {tot['bidtx']:5.0f} | {tot['b1']:4.0f}{tot['h1']:5.0f} vs {tot['b2']:4.0f}{tot['h2']:5.0f} | {tot['fv1']:3.0f}-{tot['av1']:<3.0f} {tot['fv2']:3.0f}-{tot['av2']:<3.0f}   {tot['fm1']:3.0f}-{tot['am1']:<3.0f} {tot['fm2']:3.0f}-{tot['am2']:<3.0f}")
    # (the first version of this line counted dT>0 under the label dP>0; both are printed now)
    print(f"scenarios {n}, dP>0 in {sum(1 for d in dps if d > 0)}, dT>0 in {sum(1 for d, _ in worst if d > 0)}; worst dT: " + ", ".join(f"{k} {d:.1f}" for d, k in sorted(worst)[:4]))
    print(f"extra tips {tot['extraEth']:.4f} ETH total, max per scenario see column extra$")


def one(mdir, aid):
    M = scores(json.load(open(f"{mdir}/matrix.json")))
    for k, (sc, ps, T) in M.items():
        s, b, caps, rt = run_stats(sc["runDir"], aid)
        over = [c for c in caps if c["bidGwei"] > c["capGwei"] + 1e-9]
        # tip/profit at the fixed ETH_USD; the agent uses the live fair price, so crash-like runs read high here
        frac = max((c["bidGwei"] * (300_000 if c["kind"] == "bundle" else 450_000) / 1e9 * ETH_USD / max(c["expectedUsd"], 1e-9) for c in caps), default=0)
        print(f"{k:22s} P {ps[aid]:8.0f} T {T[aid]:5.1f} | tips {s['tipEth']:.4f} ETH (extra {s['extraEth']:.4f}, reverted {s['rvTipEth']:.4f}) bidtx {s['bidTx']:.0f} | "
              f"bids over cap {len(over)} maxTip/profit {frac:.3f} maxSpent {max((c['spentEth'] for c in caps), default=0):.4f} | "
              + " ".join(f"{n}:{c}" for n, c in b.most_common()) + " | rival max tip gwei " + " ".join(f"{o}:{v:.2f}" for o, v in sorted(rt.items())))


if __name__ == "__main__":
    if sys.argv[1] == "--one":
        one(sys.argv[2], sys.argv[3])
    else:
        ab(*sys.argv[1:5])
