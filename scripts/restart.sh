#!/bin/bash
# Restart helper. Uses a pidfile so we never pkill by a pattern that also
# matches this very command line.
cd /mnt/work/davx
PORT="${1:-8787}"

stop() {
  local name="$1"
  local f="/tmp/$name.pid"
  if [ -f "$f" ]; then
    kill -9 "$(cat "$f")" 2>/dev/null
    rm -f "$f"
  fi
}

stop app
stop mock
sleep 1

setsid node mock/webdav-server.js </dev/null >/tmp/mock.log 2>&1 &
echo $! > /tmp/mock.pid
setsid node server/index.js </dev/null >/tmp/app.log 2>&1 &
echo $! > /tmp/app.pid

for i in $(seq 1 40); do
  if curl -s -o /dev/null "http://127.0.0.1:$PORT/"; then break; fi
  sleep 0.25
done
echo "app:  $(head -1 /tmp/app.log)"
echo "mock: $(head -1 /tmp/mock.log)"
