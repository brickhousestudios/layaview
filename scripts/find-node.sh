#!/bin/sh
# Print the path of Node 24 or later: the node on PATH, else one installed by nvm or Homebrew. Exit 1 when none.
set -eu
new_enough() { [ -n "$1" ] && [ -x "$1" ] && [ "$("$1" -p 'Number(process.versions.node.split(".")[0]) >= 24' 2>/dev/null)" = "true" ]; }
node="$(command -v node 2>/dev/null || true)"
if new_enough "$node"; then echo "$node"; exit 0; fi
found=""
for candidate in "$HOME"/.nvm/versions/node/v*/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
  if new_enough "$candidate"; then found="$candidate"; fi
done
[ -n "$found" ] || exit 1
echo "$found"
