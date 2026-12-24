#!/usr/bin/env bash
# Moves this checkout to the commit that the live site runs, so the published data always fits the live page.
set -euo pipefail

cd "$(dirname "$0")/../.."
commit=$(curl --fail --silent --show-error --max-time 30 --retry 3 https://rift-delta.lab4code.com/api/live \
  | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).commit')
[[ $commit =~ ^[0-9a-f]{40}$ ]] || { echo "The live site reports no commit." >&2; exit 1; }
git fetch --quiet origin main
git merge-base --is-ancestor "$commit" origin/main || { echo "Live commit $commit is not on main." >&2; exit 1; }
# An older live commit has no nightly job. Moving there would remove these scripts for every later night.
git cat-file -e "$commit:ops/champions/checkout-deployed.sh" || { echo "Live commit $commit cannot publish these statistics." >&2; exit 1; }
# A manual run may be building from this checkout.
lock=/home/codex/work/rift-delta/data/derived/champions/live/nightly.lock
mkdir -p "$(dirname "$lock")"
exec 9>"$lock"
flock --nonblock 9 || { echo 'Another run is still going.' >&2; exit 1; }
git checkout --quiet --detach "$commit"
pnpm install --frozen-lockfile --prefer-offline --silent
echo "Using $commit"
