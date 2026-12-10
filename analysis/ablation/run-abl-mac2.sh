#!/bin/zsh
# 最小構成の試験・seed 320/321（Mac、11/30〜12/1）。seed ごとに 1 本ずつ、2 本並べる。
cd ~/Documents/eris-agent-simulator || exit 1
P=local-test/abl-m2-progress.txt
run() { # lane port seed ver
  echo "[$(date '+%m/%d %H:%M')] start $4-$3" >> $P
  npm run backtest -- --scenarios local-test/scenarios-abl-m$3.yaml --agents local-test/roster-abl-$4.yaml --agent-sandbox process \
    --port $2 --state backtest/state-abl$1 > local-test/backtest-oi-arb-abl-$4-$3.log 2>&1
  echo "[$(date '+%m/%d %H:%M')] end   $4-$3 (exit $?) $(grep -o 'runs/matrix-[^ /]*' local-test/backtest-oi-arb-abl-$4-$3.log | tail -1)" >> $P
}
lane() { for v in v0 v1 v2 v3 v4; do run $1 $2 $3 $v; done; }
lane A 8741 320 & pa=$!
sleep 60
lane B 8761 321 & pb=$!
caffeinate -i -w $pa &
caffeinate -i -w $pb &
wait $pa $pb
echo "[$(date '+%m/%d %H:%M')] all done" >> $P
