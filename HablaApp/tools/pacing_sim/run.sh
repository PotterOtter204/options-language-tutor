#!/bin/zsh
# Simulated learner for the pacing constants.
#   tools/pacing_sim/run.sh <scene> <days> <activities per day> <skill 0..1> [challenge] [pace]
# SIM_VERBOSE=1 prints every activity.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$HERE/../.."
OUT="${TMPDIR:-/tmp}/habla-pacing-sim"
swiftc -swift-version 5 -O -o "$OUT" "$APP"/Habla/Local/*.swift "$HERE/main.swift"
"$OUT" "$APP/Habla/Resources/Content" "$@"
