#!/usr/bin/env bash
# Builds the champion statistics from every collected game and publishes them. See tools/champions/README.md.
# Usage: nightly.sh [--no-build] [--dry-run] [--force]
set -euo pipefail

code=$(cd "$(dirname "$0")/../.." && pwd)
config="$code/ops/champions/nightly.json"
build=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).outputDir' "$config")
tsx="$code/node_modules/.bin/tsx"

run_build=1
upload_flags=()
for flag in "$@"; do
  case $flag in
    --no-build) run_build=0 ;;
    --dry-run | --force) upload_flags+=("$flag") ;;
    *) echo "Unknown option $flag. Use --no-build, --dry-run or --force." >&2; exit 2 ;;
  esac
done

# Two runs at once could damage the game store or publish a mix of both builds.
mkdir -p "$(dirname "$build")"
exec 9>"$(dirname "$build")/nightly.lock"
flock --nonblock 9 || { echo 'Another run is still going.' >&2; exit 1; }

cd "$code"
if [ "$run_build" = 1 ]; then
  "$tsx" tools/champions/windows.ts "$config" --workers "${CHAMPION_WORKERS:-2}"
fi
# The Railway CLI finds its project from the directory that was linked to it.
cd "${RAILWAY_DIR:-/home/codex/work/rift-delta}"
"${RAILWAY_BIN:-$HOME/.railway/bin/railway}" run -s web -- "$tsx" "$code/tools/champions/upload.ts" "$build" "${upload_flags[@]}"
