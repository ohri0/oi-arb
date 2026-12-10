#!/bin/zsh
# test 12: A-on (24) -> A-off (24) -> C (12), one after another (~12.6 min per run, ~12.6 h in all)
# test 13 was run the same way with scenarios-oi-arb-13 / roster-oi-arb-13 (12 runs).
cd "${ERIS_DIR:-$HOME/eris-agent-simulator}" || exit 1
export PATH="$PATH:$HOME/.foundry/bin"
for spec in "12a-tip:scenarios-oi-arb-12a:roster-oi-arb-12a-tip" "12a-notip:scenarios-oi-arb-12a:roster-oi-arb-12a-notip" "12c:scenarios-oi-arb-12c:roster-oi-arb-12c"; do
  name=${spec%%:*}; rest=${spec#*:}; sc=${rest%%:*}; ro=${rest#*:}
  echo "=== $name start $(date)"
  npm run backtest -- --scenarios local-test/$sc.yaml --agents local-test/$ro.yaml --agent-sandbox process > local-test/backtest-oi-arb-$name.log 2>&1
  echo "=== $name exit $? $(date) $(grep -o 'runs/matrix-[^/]*' local-test/backtest-oi-arb-$name.log | tail -1)"
done
