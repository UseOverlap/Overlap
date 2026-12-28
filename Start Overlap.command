#!/bin/bash
cd "$(dirname "$0")" || exit 1
PORT=8787
# Find a free port, stopping an older Overlap server.py if it is still on 8787.
in_use() { lsof -ti tcp:$1 -sTCP:LISTEN >/dev/null 2>&1; }
if in_use $PORT; then
  for PID in $(lsof -ti tcp:$PORT -sTCP:LISTEN 2>/dev/null); do
    if ps -p "$PID" -o command= | grep -q "server.py"; then kill "$PID" 2>/dev/null; sleep 0.5; fi
  done
fi
while in_use $PORT && [ $PORT -lt 8807 ]; do PORT=$((PORT+1)); done
if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 is required. Install it from https://www.python.org/downloads/ and try again."
  read -r -p "Press Enter to close."
  exit 1
fi
URL="http://localhost:$PORT"
echo "Starting Overlap at $URL"
echo "Leave this window open while you use Overlap. Close it to stop."
( sleep 1
  if [ -d "/Applications/Google Chrome.app" ] || [ -d "$HOME/Applications/Google Chrome.app" ]; then
    open -a "Google Chrome" "$URL"
  else
    open "$URL"
  fi ) &
python3 server.py "$PORT"
