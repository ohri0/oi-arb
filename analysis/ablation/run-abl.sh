#!/bin/zsh
# 最小構成の試験（2026-11-30）。2 本ずつ並べて回す。
cd ~/Documents/eris-agent-simulator || exit 1
for s in A B; do
  [ -d backtest/state-abl$s ] || cp -R backtest/state-b backtest/state-abl$s
done

run() { # lane port scenarios roster tag
  echo "[$(date '+%m/%d %H:%M')] start $5" >> local-test/abl-progress.txt
  npm run backtest -- --scenarios local-test/$3 --agents local-test/$4 --agent-sandbox process \
    --port $2 --state backtest/state-abl$1 > local-test/backtest-oi-arb-abl-$5.log 2>&1
  echo "[$(date '+%m/%d %H:%M')] end   $5 (exit $?) $(grep -o 'runs/matrix-[^ /]*' local-test/backtest-oi-arb-abl-$5.log | tail -1)" >> local-test/abl-progress.txt
}

laneA() {
  run A 8741 scenarios-abl-v0.yaml roster-abl-v0.yaml v0
  run A 8741 scenarios-abl-12.yaml roster-abl-v1.yaml v1
  run A 8741 scenarios-abl-12.yaml roster-abl-v3.yaml v3
}
laneB() {
  run B 8761 scenarios-abl-12.yaml roster-abl-v2.yaml v2
  run B 8761 scenarios-abl-12.yaml roster-abl-v4.yaml v4
}

laneA & pa=$!
sleep 60
laneB & pb=$!
caffeinate -i -w $pa &
caffeinate -i -w $pb &
wait $pa $pb
echo "[$(date '+%m/%d %H:%M')] all done" >> local-test/abl-progress.txt
