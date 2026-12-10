# LLM supervisor: 360 reviews over the live week

The agent's decision log (one file per epoch) and the operators' inference record (every LLM call) were
analysed with the scripts here. The raw logs are not redistributed; the derived data is included:
`inf.json` (duration and tokens per call) and `notes.tsv` (the supervisor's note for each review).

## Findings

- **Revisions**: all 360 reviews (6 per epoch) ended in `revision declined`. Nothing was installed, rejected or
  reverted, and the running version stayed 0 in every epoch (first review `E1 / block 2874`, last `E60 / block 3196`).
- **Why it declined** (keyword search over the notes): "a revision would lose the contract-based modules"
  (liquidations, redemptions, vulnerable-pool sweeps, launches, atomic pairs) in 171 reviews; "not enough
  evidence / noise" in 171; fast market or event in 52; being outbid in 22 (a note can match several). 91 notes matched none of these.
- **The key case**: at `E8 / block 3102` the note classifies 13 reverts (including the high follow-up bids at
  blocks 3067–3069) as contested fills in a price spike, and declines because the rules accept only
  calm-market reverts on a small gap as evidence.
- **Per-block decisions**: no decide errors or timeouts over 60 epochs; one action rejected by the runtime
  (a GMX collateral withdrawal over the leverage cap); 2,614 transactions submitted.
- **Inference**: 360 calls, all HTTP 200 and `end_turn`. Response time min 3.5 s, median 6.0 s, p90 9.7 s,
  max 13.9 s. Input 21.3 M tokens in total (58–69 k per call), output 192 k (median 465 per call). No prompt
  caching was used, although about 86% of each request (by characters) was identical across all 360 calls.
- **Cost check**: the recorded tokens priced at 4 USD per million input and 20 USD per million output
  reproduce the API bill to the cent on each of the 7 days (89.19 USD in total).

## Scripts

Run with `python3 -I <script> raw/<agent>` after extracting the logs into `raw/`.

| Script | Purpose |
|---|---|
| `peek.py` | Count the kinds of lines in the decision logs |
| `rev.py` | Revision results per epoch |
| `notes.py`, `shownotes.py` | Extract and search the supervisor's notes |
| `classify.py` | Classify the reasons for declining; runtime errors and rejections |
| `inf_peek.py`, `inf.py` | Structure, durations and tokens of the inference calls (writes `inf.json`) |
| `prefix.py` | How much of each request is identical across calls |
