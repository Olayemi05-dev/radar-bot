#!/bin/bash
# Restart Radar Bot cleanly.
#
# Telegram long polling holds a getUpdates request open for up to 30s, so
# killing the old process and starting a new one immediately makes both
# poll at once — Telegram answers the loser with "Conflict: terminated by
# other getUpdates request". Wait for the old process to actually exit
# first (up to 40s), then start the new one.
#
# Usage: ./restart-bot.sh
#   Exit 0, prints "radar-bot: restarted (pid N)" when the new bot is up.
#   Exit 1 when the old process would not exit or the new one did not start.
set -u
cd "$(dirname "$0")"

if pgrep -fx "node src/main.ts" >/dev/null 2>&1; then
  pkill -fx "node src/main.ts"
  for _ in $(seq 1 40); do
    pgrep -fx "node src/main.ts" >/dev/null 2>&1 || break
    sleep 1
  done
  if pgrep -fx "node src/main.ts" >/dev/null 2>&1; then
    echo "radar-bot: old process did not exit, aborting restart" >&2
    exit 1
  fi
fi

nohup ./run-bot.sh > bot.log 2>&1 &
sleep 8
if pgrep -fx "node src/main.ts" >/dev/null 2>&1; then
  echo "radar-bot: restarted (pid $(pgrep -fx 'node src/main.ts' | head -1))"
  tail -3 bot.log
  exit 0
fi

echo "radar-bot: restart failed — see bot.log" >&2
tail -5 bot.log >&2
exit 1
