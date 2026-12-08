#!/usr/bin/env bash
# Benchmark matrix runner (see PRD §9.2). All knobs are env vars; defaults run the full PRD matrix.
# Smoke example (one cell, short windows):
#   ONLY_DURABILITY=strict SCENARIOS=s1 STRATEGIES=opening_lock ISOLATIONS="READ COMMITTED" \
#   VUS_LIST=10 WARMUP_SECONDS=2 STEADY_SECONDS=3 REPEAT_PRIMARY=0 ./scripts/run-matrix.sh
set -euo pipefail
cd "$(dirname "$0")/.."
exec pnpm exec tsx scripts/run-matrix.ts "$@"
