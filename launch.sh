#!/bin/sh
# Launch Layaview and open the viewer.
#   ./launch.sh [--port 4777] [--dir ~/.local/share/layaview] [--laya-endpoint URL]
# Uses the node on your PATH if it is 24 or later, else one installed by nvm or Homebrew (scripts/find-node.sh).
# Runs the pre-flight guard (node shots.ts guard) first; `npm run doctor` explains anything it blocks.
# LAYAVIEW_NO_OPEN=1 starts Layaview without opening a browser.
set -eu

here="$(dirname "$0")"
if ! node="$("$here/scripts/find-node.sh")"; then
  echo "Layaview needs Node 24 or later, and none was found on your PATH, in ~/.nvm or in Homebrew." >&2
  echo "Install it from https://nodejs.org/ or with: nvm install 24" >&2
  exit 1
fi
# The pre-flight guard blocks an unsafe start (a non-loopback bind, a Tailscale Funnel, a data folder others can read).
"$node" "$here/shots.ts" guard -- "$@" || exit 1

port=4777 previous=""
for argument in "$@"; do
  if [ "$previous" = "--port" ]; then port="$argument"; fi
  case "$argument" in --port=*) port="${argument#--port=}" ;; esac
  previous="$argument"
done

if [ -z "${LAYAVIEW_NO_OPEN:-}" ]; then
  case "$(uname)" in Darwin) opener=open ;; *) opener=xdg-open ;; esac
  if command -v "$opener" >/dev/null 2>&1; then (sleep 1; "$opener" "http://127.0.0.1:$port/" >/dev/null 2>&1 || true) & fi
fi
exec "$node" "$here/layaview.ts" "$@"
