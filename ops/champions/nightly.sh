#!/usr/bin/env bash
# Builds the champion statistics from every collected game and publishes them. See tools/champions/README.md.
# Runs from its own checkout, which rift-delta-champion-stats.service moves to origin/main first, so
# the data always has the format that the deployed page reads.
set -euo pipefail

code=$(cd "$(dirname "$0")/../.." && pwd)
config="$code/ops/champions/nightly.json"
build=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).outputDir' "$config")
tsx="$code/node_modules/.bin/tsx"

cd "$code"
"$tsx" tools/champions/windows.ts "$config" --workers "${CHAMPION_WORKERS:-2}"
# The Railway CLI finds its project from the directory that was linked to it.
cd "${RAILWAY_DIR:-/home/codex/work/rift-delta}"
"${RAILWAY_BIN:-$HOME/.railway/bin/railway}" run -s web -- "$tsx" "$code/tools/champions/upload.ts" "$build" "$@"
