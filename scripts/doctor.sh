#!/bin/sh
# Run the Layaview doctor, even on a machine without Node 24: it never loads the model.
#   scripts/doctor.sh [--json] [--dir DIR] [--port 4777] [--laya-port 4778]
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
if node="$("$ROOT/scripts/find-node.sh")"; then exec "$node" "$ROOT/doctor.ts" "$@"; fi
# No Node 24: an older Node that can strip types (22.6+) still runs the doctor, which then reports Node as the failure.
if command -v node >/dev/null 2>&1 && node --experimental-strip-types --no-warnings "$ROOT/doctor.ts" "$@"; then exit 0; fi
if command -v node >/dev/null 2>&1 && [ "$(node -p 'const [a, b] = process.versions.node.split(".").map(Number); a > 22 || (a === 22 && b >= 6)' 2>/dev/null)" = "true" ]; then exit 1; fi
echo "FAIL  Node.js 24 or later not found (found: $(node --version 2>/dev/null || echo none))"
echo "      fix: Install Node 24: nvm install 24, brew install node@24, or https://nodejs.org/ - then run scripts/doctor.sh again."
exit 1
