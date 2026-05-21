#!/bin/bash
# Double-click this file in Finder to launch Quorum.
# Starts backend (port 4000) + frontend (port 5173) and opens both the
# facilitator UI and the live debug terminal in Chrome.

cd "$(dirname "$0")"

echo ""
echo "  Quorum"
echo "  ─────────────────────────────"
echo ""

# Kill anything still holding our ports — old hung processes are the #1 cause
# of "Safari can't connect" or stale-build behaviour.
echo "  Clearing ports 4000 and 5173..."
lsof -ti :4000 2>/dev/null | xargs kill -9 2>/dev/null
lsof -ti :5173 2>/dev/null | xargs kill -9 2>/dev/null

echo ""
echo "  Frontend:    http://localhost:5173"
echo "  Live trace:  http://localhost:4000/debug"
echo ""
echo "  Both will open in Chrome automatically (browser STT requires Chrome)."
echo "  Press Ctrl+C in this window to stop both servers."
echo ""

# Force Chrome — Safari's getUserMedia + Web Speech API support is too flaky
# for an exec demo. Falls back to the default browser if Chrome isn't installed.
open_in_chrome() {
  if open -a "Google Chrome" "$1" 2>/dev/null; then return 0; fi
  open "$1"
}

(
  # Wait for the frontend port to actually start serving before opening the
  # browser. Avoids the "Safari can't connect" race when launch fires too early.
  for i in $(seq 1 30); do
    if curl -s -o /dev/null -w "%{http_code}" "http://localhost:5173" | grep -qE "200|301|302"; then
      break
    fi
    sleep 1
  done
  open_in_chrome "http://localhost:5173"
  sleep 1
  open_in_chrome "http://localhost:4000/debug"
) &

npm run dev
