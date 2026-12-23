#!/usr/bin/env bash
# One collection, then publish it. Exit 0 ONLY when a freshly verified export reached both places (or nothing was due).
# Notifications are NOT sent here: they come from one place only, the live loop.
set -uo pipefail
cd "$(dirname "$0")/.."
work=snap-out; rm -rf "$work"; mkdir -p "$work"
new="$work/new-stats.json"; prev="$work/prev-stats.json"
die() { echo "::error title=FEFL collector::$1"; exit "${2:-1}"; }

# Baseline = the last PUBLISHED export. If it exists but cannot be read, stop: an older copy must never stand in for it.
git ls-remote --exit-code --heads origin data-publish >/dev/null 2>&1; found=$?
if [ "$found" = 0 ]; then
  git fetch -q --depth 1 origin data-publish || die "could not download the last published export"
  git show FETCH_HEAD:fefl-stats.json > "$prev" && [ -s "$prev" ] || die "data-publish has no readable fefl-stats.json"
  git show FETCH_HEAD:snap.json > "$work/snap.json" 2>/dev/null || rm -f "$work/snap.json"
elif [ "$found" = 2 ]; then
  cp data/fefl-stats.json "$prev" 2>/dev/null || true   # very first run only
else
  die "could not reach GitHub to find the last published export"
fi

(cd fefl-collector && PREV_FILE="../$prev" OUT_FILE="../$new" npx tsx src/run.ts --force); code=$?
case $code in
  0) ;;
  3) die "export refused by the integrity check, the previous one stays live (reason in the log above)" 3 ;;
  75) die "another collector held the database lock, nothing collected" 75 ;;
  *) die "collection failed (exit $code), nothing published" "$code" ;;
esac
[ -s "$new" ] || { echo "::notice::nothing was due, nothing to publish"; exit 0; }
cp "$new" data/fefl-stats.json
failed=0

if [ -n "${LIVE_URL:-}" ]; then
  ok=0
  for i in 1 2 3; do
    http=$(curl -sS -m 30 -o "$work/worker.txt" -w '%{http_code}' -X PUT "${LIVE_URL%/}/publish?kind=stats&run=${GITHUB_RUN_ID:-local}" -H "x-key: ${PUBLISH_KEY:-}" --data-binary @"$new") || http=000
    echo "Worker: HTTP $http $(head -c 200 "$work/worker.txt" 2>/dev/null)"
    case $http in 2*) ok=1; break ;; esac
    [ "$i" = 3 ] || sleep "${RETRY_S:-10}"
  done
  [ "$ok" = 1 ] || { echo "::error title=FEFL collector::the Worker did not accept the export (HTTP $http)"; failed=1; }
fi

d=$(mktemp -d); cp "$new" "$d/fefl-stats.json"; cp "$work/snap.json" "$d/" 2>/dev/null || true
remote="${PUBLISH_REMOTE:-https://x-access-token:${GH_PUSH_TOKEN:-}@github.com/${GITHUB_REPOSITORY:-}.git}"
( cd "$d" && git init -q -b data-publish && git config user.name fefl-collector && git config user.email actions@users.noreply.github.com \
  && git add -A && git commit -qm stats && { git push -q -f "$remote" data-publish || { sleep "${RETRY_S:-10}"; git push -q -f "$remote" data-publish; }; } ) \
  || { echo "::error title=FEFL collector::could not push the data-publish branch"; failed=1; }
exit $failed
