#!/usr/bin/env bash
# Copy a list of match archives from the mirror proxy (tools/soloq/mirror-proxy.mjs) to this machine.
# Open the tunnel first: ssh -f -N -o ExitOnForwardFailure=yes -L 8791:127.0.0.1:8791 coding
#
#   tools/soloq/nn/fetch-mirror.sh <platform> <match-id list> <target dir> [proxy url]
#
# The run is resumable: archives already in <target dir>/matches are skipped. The proxy allows two
# tar streams at a time, so run one copy of this script.
set -euo pipefail

platform=${1:?platform, for example EUW1}
ids=${2:?file with one match ID per line}
target=${3:?target directory}
proxy=${4:-http://127.0.0.1:8791}
batch=2000

mkdir -p "$target/matches"
work=$(mktemp -d "$target/.fetch.XXXXXX")
trap 'rm -rf "$work"' EXIT

curl -sf --max-time 30 "$proxy/health" > /dev/null || { echo "The mirror proxy does not answer at $proxy" >&2; exit 1; }

find "$target/matches" -maxdepth 1 -name '*.json.gz' -printf '%f\n' | sed 's/\.json\.gz$//' | sort > "$work/have"
sort -u "$ids" | comm -23 - "$work/have" > "$work/todo"
echo "$(wc -l < "$work/todo") of $(sort -u "$ids" | wc -l) archives to fetch"
[ -s "$work/todo" ] || exit 0

split -l "$batch" "$work/todo" "$work/part."
for part in "$work"/part.*; do
  curl -sf --max-time 3600 -X POST --data-binary @"$part" "$proxy/v1/tar/$platform" | tar -xf - -C "$target/matches"
  echo "$(date -u +%H:%M:%S) fetched $(wc -l < "$part"), have $(find "$target/matches" -maxdepth 1 -name '*.json.gz' | wc -l)"
done
