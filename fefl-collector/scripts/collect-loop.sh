#!/usr/bin/env bash
# One staggered collector. While games are live it collects every PERIOD seconds, offset by its slot so that
# several collectors together give an update every PERIOD/SLOTS seconds. Slot 0 also queues the next run early.
set -u
SLOT=${SLOT:-0}; SLOTS=${SLOTS:-1}; PERIOD=${PERIOD:-300}; RUN_SEC=${RUN_SEC:-3000}; PRE=${PRE:-360}
STEP=$((PERIOD / SLOTS)); T0=$(date +%s); END=$((T0 + RUN_SEC)); OKS=0; LIVE=0; DISP=0
git config user.name "fefl-collector"; git config user.email "actions@users.noreply.github.com"

publish() {
  git add data/fefl-stats.json 2>/dev/null || true
  git diff --cached --quiet && return 0
  git commit -q -m "data: FEFL stats $(date -u +'%Y-%m-%d %H:%M:%S') (slot $SLOT)"
  for i in 1 2 3 4; do
    if git pull -q --rebase -X theirs && git push -q; then return 0; fi
    git rebase --abort 2>/dev/null || true
    sleep $((RANDOM % 4 + 2))
  done
  echo "::warning::could not push the stats file this time"
}
run_once() {
  if npx tsx src/run.ts ${FORCE:-}; then OKS=$((OKS + 1)); else echo "::error::collector run failed (see the log above)"; fi
  FORCE=""
  publish
  LIVE=$(cat .collector-live 2>/dev/null || echo 0)
}

run_once   # immediate probe: also the first real collection if one is due
N=0; [ "$SLOT" = "0" ] && N=1
while [ "$LIVE" = "1" ]; do
  TARGET=$((T0 + SLOT * STEP + PERIOD * N)); N=$((N + 1))
  [ "$TARGET" -lt "$END" ] || break
  NOW=$(date +%s); [ "$TARGET" -gt "$NOW" ] && sleep $((TARGET - NOW))
  run_once
  if [ "$SLOT" = "0" ] && [ "$DISP" = "0" ] && [ "$LIVE" = "1" ] && [ "$(date +%s)" -ge $((END - PRE)) ]; then
    gh workflow run fefl-collect.yml && DISP=1 || echo "::warning::could not queue the next run; the 10-minute cron will start one"
  fi
done
echo "slot $SLOT finished: $OKS successful runs"
[ "$OKS" -gt 0 ] || { echo "::error::no collection run succeeded in this job"; exit 1; }
