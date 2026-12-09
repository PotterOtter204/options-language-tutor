#!/bin/zsh
# A Habla practice session without the microphone: the app's local backend with typed answers.
#   tools/habla_cli/run.sh [scene] [--play] [--activities N] [--accuracy P] [--seed N]
#                          [--intro before|after] [--pace …] [--challenge …] [--data DIR] [--quiet]
# See main.swift for what each option does and what the audit checks.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$HERE/../.."
OUT="${TMPDIR:-/tmp}/habla-cli"
if [[ ! -x "$OUT" || -n "$(find "$APP/Habla/Local" "$HERE/main.swift" -newer "$OUT" -print -quit)" ]]; then
  swiftc -swift-version 5 -O -o "$OUT" "$APP"/Habla/Local/*.swift "$HERE/main.swift"
fi
"$OUT" "$APP/Habla/Resources/Content" "$@"
